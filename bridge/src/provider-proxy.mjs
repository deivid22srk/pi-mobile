// provider-proxy.mjs — failover de várias API keys p/ o mesmo provedor.
//
// Provedor criado pelo app com 2+ chaves (ou já migrado) aponta no
// models.json p/ http://127.0.0.1:<porta-ponte>/proxy/<providerId> com uma
// apiKey dummy (token gerado por provedor). As chaves reais ficam só aqui:
// <stateDir>/provider-keys.json (0600), nunca logadas nem devolvidas em GET.
// O Pi chama o proxy; o proxy repassa p/ a baseUrl real injetando a chave
// da vez e, em 401/403/408/429/5xx ou erro de conexão ANTES de entregar
// qualquer byte ao Pi, tenta a próxima chave. Depois que o corpo começa a
// streamar não há troca no meio (o Pi já recebeu parte da resposta).
//
// Segurança:
//  - rota /proxy só aceita loopback E o token dummy do provedor
//    (Authorization Bearer, x-api-key, x-goog-api-key ou ?key=, conforme o
//    SDK que o Pi usa p/ cada api) — não vira relay aberto na LAN;
//  - upstream é só a baseUrl configurada; redirect não é seguido
//    (redirect:"manual"), então não há SSRF p/ host arbitrário;
//  - log só com providerId, índice da chave e status — nunca a chave.

import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { HttpError, isPlainObject, timingSafeEqualStr } from "./util.mjs";

export const MAX_PROVIDER_KEYS = 10;

const FAILOVER_STATUSES = new Set([401, 402, 403, 408, 429]);
const BODY_LIMIT = 100 * 1024 * 1024;
const HEADER_TIMEOUT_MS = 120_000;
const TOTAL_DEADLINE_MS = 180_000; // teto somando tentativas

function isFailoverStatus(status) {
  return FAILOVER_STATUSES.has(status) || (status >= 500 && status <= 599);
}

function cooldownMsFor(status, headers, now) {
  if (status === 429) {
    const retryAfter = headers?.get?.("retry-after");
    if (retryAfter) {
      const seconds = Number(retryAfter);
      if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.min(seconds * 1000, 15 * 60_000);
      }
      const at = Date.parse(retryAfter);
      if (Number.isFinite(at)) return Math.min(Math.max(at - now, 0), 15 * 60_000);
    }
    return 60_000;
  }
  if (status === 401 || status === 402 || status === 403) return 10 * 60_000; // chave ruim/sem saldo
  return 30_000;
}

export function generateProxyToken() {
  return `pi-proxy-${randomBytes(24).toString("base64url")}`;
}

function isLoopback(address) {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

/** Chaves reais dos provedores migrados p/ proxy. Arquivo 0600 no stateDir. */
export class ProviderKeyStore {
  constructor(stateDir) {
    this.path = join(stateDir, "provider-keys.json");
    this._cache = null; // {providers: {id: entry}} | null = não lido
    this._chain = Promise.resolve();
  }

  async _load() {
    if (this._cache) {
      // Arquivo mudou por fora (usuário corrigiu/quebrou): relê.
      const info = await stat(this.path).catch(() => null);
      const stamp = info ? `${info.mtimeMs}:${info.size}` : "ausente";
      if (stamp === this._stamp) return this._cache;
      this._cache = null;
    }
    let doc = { providers: {} };
    try {
      const parsed = JSON.parse(await readFile(this.path, "utf8"));
      // Forma errada também é corrompido: nunca sobrescrever em silêncio
      // o que o usuário editou à mão no host.
      if (!isPlainObject(parsed) || !isPlainObject(parsed.providers)) {
        this._corrupt = true;
        return { providers: {} };
      }
      doc = parsed;
    } catch (err) {
      if (err?.code !== "ENOENT") {
        // Corrompido: leitura devolve vazio (proxy recusa) sem cachear —
        // se o usuário corrigir o arquivo, a próxima leitura pega. Escrita
        // é recusada em set() até lá (nunca sobrescreve o arquivo dele).
        this._corrupt = true;
        return { providers: {} };
      }
    }
    this._corrupt = false;
    // Saneamento: entrada forjada/incompleta não vira upstream.
    for (const [id, entry] of Object.entries(doc.providers)) {
      let baseOk = false;
      try {
        const u = new URL(entry?.baseUrl);
        baseOk = (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;
      } catch { /* baseUrl inválida */ }
      if (!isPlainObject(entry) || !baseOk
        || typeof entry.token !== "string" || entry.token === ""
        || !Array.isArray(entry.keys)
        || entry.keys.length === 0 || entry.keys.length > MAX_PROVIDER_KEYS
        || entry.keys.some((k) => typeof k !== "string" || k === "" || k.length > 500)) {
        // Entrada inválida não é purgada em silêncio: arquivo é do usuário.
        this._corrupt = true;
        return { providers: {} };
      }
    }
    this._cache = doc;
    const info = await stat(this.path).catch(() => null);
    this._stamp = info ? `${info.mtimeMs}:${info.size}` : "ausente";
    return doc;
  }

  /** Lança HttpError PT-BR se o arquivo de chaves está corrompido. */
  async assertHealthy() {
    await this._load();
    if (this._corrupt) {
      throw new HttpError(500, "InternalError", "O arquivo de chaves do provedor (provider-keys.json) está corrompido no host da ponte; corrija ou apague-o no host.");
    }
  }

  async get(providerId) {
    const doc = await this._load();
    return doc.providers[providerId] ?? null;
  }

  async keyCount(providerId) {
    const entry = await this.get(providerId);
    return entry ? entry.keys.length : 0;
  }

  async set(providerId, entry) {
    return this._mutate(async () => {
      const doc = await this._load();
      if (this._corrupt) {
        throw new HttpError(500, "InternalError", "O arquivo de chaves do provedor (provider-keys.json) está corrompido no host da ponte; corrija ou apague-o no host.");
      }
      doc.providers[providerId] = entry;
      try {
        await this._save(doc);
      } catch (err) {
        this._cache = null; // memória não diverge do disco
        throw err;
      }
    });
  }

  async ids() {
    const doc = await this._load();
    return Object.keys(doc.providers);
  }

  async delete(providerId) {
    return this._mutate(async () => {
      const doc = await this._load();
      if (this._corrupt) {
        throw new HttpError(500, "InternalError", "O arquivo de chaves do provedor (provider-keys.json) está corrompido no host da ponte; corrija ou apague-o no host.");
      }
      if (!(providerId in doc.providers)) return;
      delete doc.providers[providerId];
      try {
        await this._save(doc);
      } catch (err) {
        this._cache = null;
        throw err;
      }
    });
  }

  async _save(doc) {
    const dir = dirname(this.path);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.provider-keys.json.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, this.path);
    await chmod(this.path, 0o600).catch(() => {});
    this._cache = doc;
    const info = await stat(this.path).catch(() => null);
    this._stamp = info ? `${info.mtimeMs}:${info.size}` : "ausente";
  }

  _mutate(fn) {
    const result = this._chain.then(fn, fn);
    this._chain = result.catch(() => {});
    return result;
  }
}

export class ProviderProxy {
  constructor({ keyStore, log = () => {}, fetchImpl = fetch, now = () => Date.now() } = {}) {
    this.keyStore = keyStore;
    this.log = log;
    this.fetchImpl = fetchImpl;
    this.now = now;
    // providerId -> {cursor, health: [{cooldownUntil, failures, lastStatus}]}
    this._state = new Map();
  }

  _stateFor(providerId, keys) {
    const keyCount = keys.length;
    // Fingerprint (sem guardar chave): trocar as chaves reseta cooldown.
    const fingerprint = createHash("sha256").update(keys.join("\0")).digest("hex");
    let state = this._state.get(providerId);
    if (!state || state.fingerprint !== fingerprint) {
      state = {
        cursor: 0,
        fingerprint,
        health: Array.from({ length: keyCount }, () => ({
          cooldownUntil: 0, failures: 0, lastStatus: null,
        })),
      };
      this._state.set(providerId, state);
    }
    return state;
  }

  _order(state) {
    const now = this.now();
    const indexes = state.health.map((_, i) => i);
    const rotated = indexes.map((_, i) => indexes[(state.cursor + i) % indexes.length]);
    // Cooldown ordena, não exclui: prontas primeiro; se todas as prontas
    // falharem, as em cooldown ainda tentam (Retry-After é estimativa).
    const ready = rotated.filter((i) => state.health[i].cooldownUntil <= now);
    const cooling = rotated
      .filter((i) => state.health[i].cooldownUntil > now)
      .sort((a, b) => state.health[a].cooldownUntil - state.health[b].cooldownUntil);
    return [...ready, ...cooling];
  }

  _presentedToken(req, url) {
    const auth = req.headers.authorization ?? "";
    const bearer = /^Bearer\s+(.+)$/i.exec(auth);
    if (bearer) return bearer[1].trim();
    if (typeof req.headers["x-api-key"] === "string") return req.headers["x-api-key"];
    if (typeof req.headers["x-goog-api-key"] === "string") return req.headers["x-goog-api-key"];
    return url.searchParams.get("key") ?? "";
  }

  async handle(req, res, providerId, restPath, url) {
    const sendJson = (status, value) => {
      const body = JSON.stringify(value);
      res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
      res.end(body);
    };
    if (!isLoopback(req.socket?.remoteAddress)) {
      sendJson(403, { error: { message: "Provider proxy is loopback only" } });
      return;
    }
    const entry = await this.keyStore.get(providerId);
    if (!entry) {
      sendJson(404, { error: { message: "Unknown provider" } });
      return;
    }
    if (!timingSafeEqualStr(this._presentedToken(req, url), entry.token)) {
      sendJson(401, { error: { message: "Invalid provider proxy token" } });
      return;
    }

    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        sendJson(413, { error: { message: "Request body too large" } });
        return;
      }
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);

    if (/[?#]/.test(restPath) || restPath.split("/").some((seg) => seg === ".." || seg === "." || seg.includes("\\"))) {
      sendJson(400, { error: { message: "Invalid provider path" } });
      return;
    }
    const search = new URLSearchParams(url.searchParams);
    search.delete("key"); // token dummy nunca vai p/ o upstream
    const query = search.toString();
    const upstreamUrl = `${entry.baseUrl}/${restPath}${query ? `?${query}` : ""}`;
    // Invariante: upstream fica sob a baseUrl configurada (mesmo host+path).
    const basePath = new URL(entry.baseUrl).pathname.replace(/\/+$/, "");
    if (!new URL(upstreamUrl).pathname.startsWith(`${basePath}/`)) {
      sendJson(400, { error: { message: "Invalid provider path" } });
      return;
    }

    const state = this._stateFor(providerId, entry.keys);
    const order = this._order(state);
    if (order.length > 0) state.cursor = (order[0] + 1) % state.health.length;
    const deadline = this.now() + TOTAL_DEADLINE_MS;
    let lastError = null;

    for (let attempt = 0; attempt < order.length; attempt += 1) {
      const index = order[attempt];
      const isLast = attempt === order.length - 1;
      const headers = this._upstreamHeaders(req, entry, entry.keys[index]);
      const controller = new AbortController();
      const remaining = deadline - this.now();
      if (remaining <= 0) break;
      const budget = Math.min(HEADER_TIMEOUT_MS, remaining);
      const timer = setTimeout(() => controller.abort(), budget);
      timer.unref?.();
      // Cliente (Pi) desistiu: aborta o upstream junto.
      const onClose = () => controller.abort();
      res.once("close", onClose);
      let upstream;
      try {
        upstream = await this._fetchUpstream(upstreamUrl, {
          method: req.method,
          headers,
          body: body.length > 0 && req.method !== "GET" && req.method !== "HEAD" ? body : undefined,
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        res.removeListener("close", onClose);
        if (err?.hostError) {
          // Erro do host (redirect cross-origin/loop): trocar de chave não
          // resolve — sem failover, sem cooldown, mensagem honesta.
          this.log("provider-proxy-host-error", { provider: providerId });
          if (!res.headersSent && !res.destroyed) {
            sendJson(502, { error: { message: err.message, type: "provider_proxy_host_error" } });
          }
          return;
        }
        lastError = err;
        this._markFailure(providerId, state, index, 0, 30_000);
        this.log("provider-proxy-failover", { provider: providerId, keyIndex: index, status: 0 });
        if (res.destroyed) return;
        continue;
      }
      clearTimeout(timer); // headers chegaram; stream pode durar o turno todo

      if (isFailoverStatus(upstream.status) && !isLast) {
        const cooldown = cooldownMsFor(upstream.status, upstream.headers, this.now());
        this._markFailure(providerId, state, index, upstream.status, cooldown);
        this.log("provider-proxy-failover", { provider: providerId, keyIndex: index, status: upstream.status });
        res.removeListener("close", onClose);
        await upstream.body?.cancel().catch(() => {});
        continue;
      }

      // Sucesso (ou erro final honesto da última chave): passthrough.
      if (upstream.status >= 200 && upstream.status < 300) {
        // Round-robin: distribui carga (subagentes paralelos) entre chaves.
        state.cursor = (index + 1) % state.health.length;
        state.health[index] = { cooldownUntil: 0, failures: 0, lastStatus: upstream.status };
      } else if (isFailoverStatus(upstream.status)) {
        this._markFailure(providerId, state, index, upstream.status,
          cooldownMsFor(upstream.status, upstream.headers, this.now()));
      }
      await this._passthrough(res, upstream, controller, onClose);
      return;
    }

    // Todas as chaves falharam na conexão: erro honesto, sem vazar chave.
    this.log("provider-proxy-exhausted", { provider: providerId, keys: entry.keys.length });
    if (!res.headersSent && !res.destroyed) {
      sendJson(502, {
        error: {
          message: `Todas as ${entry.keys.length} chaves do provedor falharam (conexão). Último erro: ${String(lastError?.message ?? lastError ?? "desconhecido").slice(0, 200)}`,
          type: "provider_proxy_exhausted",
        },
      });
    }
  }

  /**
   * Redirect só same-origin, seguido aqui dentro reinjetando a mesma chave:
   * devolver 3xx ao Pi faria o SDK seguir direto ao upstream com o token
   * dummy, furando o failover. Cross-origin vira erro honesto (502).
   */
  async _fetchUpstream(url, options) {
    let current = url;
    let { method, body } = options;
    for (let hop = 0; hop <= 3; hop += 1) {
      const res = await this.fetchImpl(current, {
        method, headers: options.headers, body,
        redirect: "manual", signal: options.signal,
      });
      if (![301, 302, 303, 307, 308].includes(res.status)) return res;
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location || hop === 3) {
        throw Object.assign(
          new Error(`Provedor redirecionou demais ou sem destino (${res.status})`),
          { hostError: true },
        );
      }
      let next;
      try {
        next = new URL(location, current);
      } catch {
        throw Object.assign(
          new Error("Provedor redirecionou para um destino inválido."),
          { hostError: true },
        );
      }
      if (next.origin !== new URL(current).origin) {
        throw Object.assign(
          new Error("Provedor redirecionou para outro host; não seguido por segurança. Confira a URL base (http x https)."),
          { hostError: true },
        );
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
      }
      current = next.toString();
    }
    throw Object.assign(new Error("Provedor redirecionou demais"), { hostError: true });
  }

  _markFailure(providerId, state, index, status, cooldownMs) {
    const h = state.health[index];
    h.failures += 1;
    h.lastStatus = status;
    h.cooldownUntil = this.now() + cooldownMs;
    // Próxima request começa depois da chave que caiu.
    state.cursor = (index + 1) % state.health.length;
  }

  _upstreamHeaders(req, entry, key) {
    const headers = {};
    const skip = new Set([
      "host", "content-length", "connection", "authorization",
      "x-api-key", "x-goog-api-key", "accept-encoding",
      "transfer-encoding", "te", "trailer", "keep-alive",
      "proxy-authorization", "proxy-connection", "upgrade",
    ]);
    // Headers nomeados no Connection também são hop-by-hop.
    for (const name of String(req.headers.connection ?? "").split(",")) {
      const trimmed = name.trim().toLowerCase();
      if (trimmed) skip.add(trimmed);
    }
    for (const [name, value] of Object.entries(req.headers)) {
      if (skip.has(name) || value === undefined) continue;
      headers[name] = value;
    }
    if (entry.api === "anthropic-messages") {
      headers["x-api-key"] = key;
      if (!headers["anthropic-version"]) headers["anthropic-version"] = "2023-06-01";
    } else if (entry.api === "google-generative-ai") {
      headers["x-goog-api-key"] = key;
    } else {
      headers.authorization = `Bearer ${key}`;
    }
    return headers;
  }

  async _passthrough(res, upstream, controller, onClose) {
    const headers = {};
    const skip = new Set([
      "content-length", "content-encoding", "transfer-encoding", "connection",
      "keep-alive", "te", "trailer", "upgrade", "proxy-authenticate", "proxy-connection",
      "proxy-authorization",
    ]);
    for (const name of (upstream.headers.get("connection") ?? "").split(",")) {
      const trimmed = name.trim().toLowerCase();
      if (trimmed) skip.add(trimmed);
    }
    upstream.headers.forEach((value, name) => {
      // fetch já descomprimiu; content-length/encoding originais mentiriam.
      if (skip.has(name)) return;
      headers[name] = value;
    });
    res.writeHead(upstream.status, headers);
    if (!upstream.body) {
      res.removeListener("close", onClose);
      res.end();
      return;
    }
    const reader = upstream.body.getReader();
    try {
      for (;;) {
        let idleTimer;
        const { value, done } = await Promise.race([
          reader.read(),
          new Promise((_, reject) => {
            idleTimer = setTimeout(() => {
              controller.abort();
              reject(new Error("upstream idle"));
            }, 5 * 60_000);
            idleTimer.unref?.();
          }),
        ]).finally(() => clearTimeout(idleTimer));
        if (done) break;
        if (res.destroyed) {
          controller.abort();
          break;
        }
        if (!res.write(Buffer.from(value))) {
          await new Promise((resolve) => {
            const done = () => { res.removeListener("drain", done); res.removeListener("close", done); resolve(); };
            res.once("drain", done);
            res.once("close", done); // disconnect não emite drain
          });
          if (res.destroyed) { controller.abort(); break; }
        }
      }
      if (!res.destroyed) res.end();
    } catch {
      // Stream quebrou no meio: já houve byte entregue, sem failover.
      res.destroy();
    } finally {
      res.removeListener("close", onClose);
    }
  }
}
