// pi-packages.mjs — packages do Pi pelo app (Settings › Packages).
//
// Instalados: leitura de <agentDir>/settings.json (declarações pessoais,
// docs/packages.md). Catálogo: busca no registry do npm pela keyword
// `pi-package` (a mesma que alimenta pi.dev/packages), com cache e timeout.
// Instalar/remover: `pi install|remove <source>` como subprocesso SEM
// shell, source validado por allowlist (flag/metacaractere recusados).
//
// Package executa código de terceiros no host — a confirmação explícita é
// da UI do app; aqui a fronteira é: só endpoints autenticados, source
// validado, argv sem shell, timeout e saída truncada.

import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { HttpError, isPlainObject } from "./util.mjs";

const SOURCE_CHARSET = /^[A-Za-z0-9@%_+=:,./~^-]+$/;
const NPM_NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const OUTPUT_LIMIT = 4000;
const CATALOG_CACHE_MS = 10 * 60_000;
const CATALOG_TIMEOUT_MS = 8_000;

function packageError(message, status = 400, extra = {}) {
  return new HttpError(status, "InvalidRequestError", message, {
    kind: "pi_package",
    ...extra,
  });
}

/**
 * Valida um source de package. Aceita npm:<nome>[@versão],
 * git:<host>/<caminho>[@ref], https://<host>/<caminho>[.git] e caminho
 * local (./ ../ / ~/) sem espaços. Recusa flags (-...), metacaracteres de
 * shell e qualquer coisa fora da allowlist. Retorna o source trimado.
 */
export function validatePackageSource(raw) {
  const source = typeof raw === "string" ? raw.trim() : "";
  if (!source) throw packageError("Informe o package (ex.: npm:pi-subagents).");
  if (source.length > 300) throw packageError("Source de package longo demais.");
  if (source.startsWith("-")) {
    throw packageError("Source de package não pode começar com \"-\" (parece uma flag).");
  }
  if (!SOURCE_CHARSET.test(source)) {
    throw packageError("Source de package com caracteres não permitidos. Use npm:<nome>, git:<host>/<repo>, uma URL https de git ou um caminho local sem espaços.");
  }
  if (source.startsWith("npm:")) {
    const spec = source.slice(4);
    const at = spec.lastIndexOf("@");
    const name = at > 0 ? spec.slice(0, at) : spec;
    const version = at > 0 ? spec.slice(at + 1) : "";
    if (!NPM_NAME.test(name)) {
      throw packageError(`Nome de package npm inválido: "${name}".`);
    }
    if (at > 0 && !/^[A-Za-z0-9.+^~<>=|-]+$/.test(version)) {
      throw packageError(`Versão inválida no source: "${version}".`);
    }
    return source;
  }
  if (source.startsWith("git:")) {
    const rest = source.slice(4).replace(/^https?:\/\//, "");
    if (!/^[\w.-]+\/[\w./@~-]+$/.test(rest) || rest.includes("..")) {
      throw packageError("Source git inválido. Exemplo: git:github.com/usuario/repo");
    }
    return source;
  }
  if (source.startsWith("https://")) {
    let url;
    try { url = new URL(source); } catch { throw packageError("URL de package inválida."); }
    if (url.username || url.password) {
      throw packageError("Não coloque usuário/senha na URL do package.");
    }
    if (url.search || url.hash) {
      throw packageError("URL de package não pode ter query nem fragmento.");
    }
    if (!url.hostname || url.pathname.split("/").filter(Boolean).length < 2) {
      throw packageError("URL de package precisa apontar para um repositório (ex.: https://github.com/usuario/repo).");
    }
    return source;
  }
  if (source.startsWith("./") || source.startsWith("../") || source.startsWith("/") || source.startsWith("~/")) {
    if (source === "./" || source === "../" || source === "/") {
      throw packageError("Caminho local de package inválido.");
    }
    return source;
  }
  throw packageError("Source não reconhecido. Use npm:<nome>, git:<host>/<repo>, uma URL https de git ou um caminho local (./pacote).");
}

/** Nome de exibição derivado do source (sem versão/ref). */
export function packageDisplayName(source) {
  const s = String(source ?? "");
  if (s.startsWith("npm:")) {
    const spec = s.slice(4);
    const at = spec.lastIndexOf("@");
    return at > 0 ? spec.slice(0, at) : spec;
  }
  const path = s.replace(/^git:/, "").replace(/^https?:\/\//, "").replace(/\.git$/, "");
  const at = path.lastIndexOf("@");
  const clean = at > path.lastIndexOf("/") ? path.slice(0, at) : path;
  return basename(clean.replace(/\/+$/, "")) || s;
}

export class PiPackageStore {
  constructor(config, { fetchImpl = globalThis.fetch } = {}) {
    this.config = config;
    this.settingsPath = join(config.agentDir, "settings.json");
    this._fetch = fetchImpl;
    this._catalogCache = new Map(); // query -> {at, packages}
    this._chain = Promise.resolve(); // install/remove serializados
  }

  /** Instalados (declarações pessoais em settings.json). */
  async listInstalled() {
    let raw;
    try {
      raw = await readFile(this.settingsPath, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return [];
      throw packageError("Não consegui ler o settings.json no host do Pi.", 500);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw packageError("O settings.json no host do Pi está com JSON inválido; corrija-o no host.", 500);
    }
    const entries = isPlainObject(parsed) && Array.isArray(parsed.packages) ? parsed.packages : [];
    const out = [];
    for (const entry of entries) {
      const source = typeof entry === "string"
        ? entry
        : isPlainObject(entry) && typeof entry.source === "string" ? entry.source : null;
      if (!source) continue;
      out.push({ source, name: packageDisplayName(source), scope: "personal" });
    }
    return out;
  }

  /**
   * Catálogo da galeria via registry do npm (keyword pi-package).
   * Cache 10 min por busca; offline/erro vira 502 honesto, nunca lista
   * inventada. `q` filtra por texto além da keyword.
   */
  async searchCatalog(query = "") {
    const q = String(query ?? "").trim().slice(0, 100);
    const cached = this._catalogCache.get(q);
    if (cached && Date.now() - cached.at < CATALOG_CACHE_MS) return cached.packages;
    const text = q ? `keywords:pi-package ${q}` : "keywords:pi-package";
    const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(text)}&size=25`;
    let response;
    try {
      response = await this._fetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
      });
    } catch {
      throw packageError("Não consegui buscar packages no npm. O host do Pi está sem internet ou o registry não respondeu; tente de novo.", 502);
    }
    if (!response?.ok) {
      throw packageError(`O registry do npm respondeu HTTP ${response?.status ?? "?"} ao buscar packages; tente de novo.`, 502);
    }
    let body;
    try {
      body = await response.json();
    } catch {
      throw packageError("O registry do npm devolveu uma resposta ilegível ao buscar packages.", 502);
    }
    const objects = Array.isArray(body?.objects) ? body.objects : [];
    const packages = [];
    for (const item of objects) {
      const pkg = isPlainObject(item?.package) ? item.package : null;
      if (!pkg || typeof pkg.name !== "string" || !NPM_NAME.test(pkg.name)) continue;
      const keywords = Array.isArray(pkg.keywords) ? pkg.keywords : [];
      if (!keywords.includes("pi-package")) continue; // só a galeria do Pi
      packages.push({
        name: pkg.name,
        source: `npm:${pkg.name}`,
        version: typeof pkg.version === "string" ? pkg.version : null,
        description: typeof pkg.description === "string" ? pkg.description.slice(0, 300) : null,
        updatedAt: typeof pkg.date === "string" ? pkg.date : null,
        url: typeof pkg.links?.npm === "string" ? pkg.links.npm : null,
      });
    }
    this._catalogCache.set(q, { at: Date.now(), packages });
    while (this._catalogCache.size > 32) {
      this._catalogCache.delete(this._catalogCache.keys().next().value);
    }
    return packages;
  }

  async install(rawSource) {
    const source = validatePackageSource(rawSource);
    return this._mutate(() => this._runPi(["install", source], 180_000, source));
  }

  async remove(rawSource) {
    const source = validatePackageSource(rawSource);
    return this._mutate(() => this._runPi(["remove", source], 60_000, source));
  }

  // -- internos -------------------------------------------------------------

  _mutate(fn) {
    const run = () => fn();
    const result = this._chain.then(run, run);
    this._chain = result.catch(() => {});
    return result;
  }

  _runPi(args, timeoutMs, source) {
    return new Promise((resolve, reject) => {
      const env = {
        ...process.env,
        PI_CODING_AGENT_DIR: this.config.agentDir,
        PI_CODING_AGENT_SESSION_DIR: this.config.sessionDir,
      };
      delete env.PI_BRIDGE_PASSWORD;
      let child;
      try {
        child = spawn(this.config.piBin, args, {
          cwd: this.config.defaultCwd,
          env,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch {
        reject(packageError(`Não consegui executar o Pi (${this.config.piBin}) no host.`, 502));
        return;
      }
      let output = "";
      const append = (chunk) => {
        output = (output + chunk.toString("utf8")).slice(-OUTPUT_LIMIT * 2);
      };
      child.stdout.on("data", append);
      child.stderr.on("data", append);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 3_000).unref?.();
      }, timeoutMs);
      timer.unref?.();
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(packageError(
          err?.code === "ENOENT"
            ? `O Pi (${this.config.piBin}) não foi encontrado no PATH do host da ponte.`
            : `Falha ao executar o Pi no host: ${err?.code ?? "erro"}.`,
          502,
        ));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const tail = output.trim().slice(-OUTPUT_LIMIT);
        if (timedOut) {
          reject(packageError(`A operação demorou demais e foi cancelada (${source}).`, 504, { output: tail }));
        } else if (code === 0) {
          resolve({ source, output: tail });
        } else {
          reject(packageError(
            `O Pi recusou a operação (código ${code ?? "?"}): ${tail.split("\n").filter(Boolean).at(-1) ?? "sem detalhes"}`,
            502,
            { output: tail },
          ));
        }
      });
    });
  }
}
