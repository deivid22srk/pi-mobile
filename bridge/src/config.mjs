// config.mjs — flags/env da ponte, credenciais/pairing e descoberta de URLs.
// Zero dependências (só node:*).
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sha256Hex, timingSafeEqualStr } from "./util.mjs";

// ---------------------------------------------------------------------------
// Flags
// ---------------------------------------------------------------------------

const VALUE_FLAGS = new Map([
  ["--host", "host"],
  ["--port", "port"],
  ["--pi-bin", "piBin"],
  ["--agent-dir", "agentDir"],
  ["--session-dir", "sessionDir"],
  ["--state-dir", "stateDir"],
  ["--tmp-dir", "tmpDir"],
  ["--cwd", "cwd"],
  ["--password", "password"],
  ["--extension", "extension"],
  ["--heartbeat-ms", "heartbeatMs"],
]);

const BOOLEAN_FLAGS = new Map([
  ["--pair", "pair"],
  ["--install", "install"],
  ["--no-pair", "noPair"],
  ["--help", "help"],
  ["-h", "help"],
  ["--version", "version"],
  ["--approve", "approve"],
  ["--no-approve", "approve"],
]);

/**
 * Parse cru das flags. Aceita `--flag valor` e `--flag=valor`.
 * `--extension` repetido: vale o último (só um é aceito).
 * `--approve`/`--no-approve` gravam approve=true/false; ausentes = undefined.
 * Flag desconhecida ou argumento posicional -> throw Error.
 */
export function parseArgs(argv = []) {
  const out = {};
  const args = [...argv];
  for (let i = 0; i < args.length; i += 1) {
    const raw = String(args[i]);
    if (!raw.startsWith("-") || raw === "-") {
      throw new Error(`Unexpected argument: ${raw}`);
    }
    const eq = raw.indexOf("=");
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inlineValue = eq === -1 ? undefined : raw.slice(eq + 1);

    if (VALUE_FLAGS.has(flag)) {
      let value = inlineValue;
      if (value === undefined) {
        i += 1;
        if (i >= args.length) throw new Error(`Missing value for ${flag}`);
        value = String(args[i]);
      }
      out[VALUE_FLAGS.get(flag)] = value;
      continue;
    }
    if (BOOLEAN_FLAGS.has(flag)) {
      let value = flag !== "--no-approve";
      if (inlineValue !== undefined) {
        if (inlineValue === "true" || inlineValue === "1") value = true;
        else if (inlineValue === "false" || inlineValue === "0") value = false;
        else throw new Error(`Invalid boolean value for ${flag}: ${inlineValue}`);
        if (flag === "--no-approve") value = !value;
      }
      out[BOOLEAN_FLAGS.get(flag)] = value;
      continue;
    }
    throw new Error(`Unknown flag: ${flag}`);
  }
  return out;
}

function expandHome(p) {
  if (typeof p !== "string") return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function parsePort(value, source) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`Invalid port from ${source}: ${value}`);
  }
  return n;
}

function parsePositiveInt(value, source) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid value from ${source}: ${value}`);
  }
  return n;
}

/**
 * Config completo. Precedência: flag > env > default.
 *
 * approve: default null = NÃO passar --approve/--no-approve ao pi, deixando o
 * trust do Pi decidir (decisão salva/defaultProjectTrust). --approve e
 * --no-approve forçam; PI_BRIDGE_APPROVE=1/true ou 0/false também.
 *
 * extensionPath é sempre a extensão subagent embutida da ponte;
 * --extension (um só) entra em extraExtensions, somando-se a ela.
 */
export function resolveConfig(argv = [], env = process.env) {
  const flags = parseArgs(argv);

  const agentDir = expandHome(
    flags.agentDir ?? env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent"),
  );
  const sessionDir = expandHome(
    flags.sessionDir ?? env.PI_CODING_AGENT_SESSION_DIR ?? path.join(agentDir, "sessions"),
  );
  const stateDir = expandHome(
    flags.stateDir ?? env.PI_BRIDGE_STATE_DIR ?? path.join(agentDir, "pi-mobile-bridge"),
  );
  const tmpDir = expandHome(
    flags.tmpDir ?? env.PI_BRIDGE_TMP_DIR ?? path.join(os.tmpdir(), "pi-mobile-bridge"),
  );

  let approve = null;
  if (env.PI_BRIDGE_APPROVE === "1" || env.PI_BRIDGE_APPROVE === "true") approve = true;
  else if (env.PI_BRIDGE_APPROVE === "0" || env.PI_BRIDGE_APPROVE === "false") approve = false;
  if (flags.approve !== undefined) approve = flags.approve;

  const extensionPath = fileURLToPath(
    new URL("../extensions/subagent/index.ts", import.meta.url),
  );

  return {
    host: flags.host ?? env.PI_BRIDGE_HOST ?? "0.0.0.0",
    port:
      flags.port !== undefined
        ? parsePort(flags.port, "--port")
        : env.PI_BRIDGE_PORT !== undefined
          ? parsePort(env.PI_BRIDGE_PORT, "PI_BRIDGE_PORT")
          : 49374,
    piBin: expandHome(flags.piBin ?? env.PI_BIN ?? "pi"),
    agentDir,
    sessionDir,
    stateDir,
    tmpDir,
    defaultCwd: flags.cwd !== undefined ? expandHome(flags.cwd) : process.cwd(),
    password: flags.password ?? env.PI_BRIDGE_PASSWORD ?? null,
    approve,
    extensionPath,
    extraExtensions: flags.extension !== undefined ? [expandHome(flags.extension)] : [],
    heartbeatMs:
      flags.heartbeatMs !== undefined
        ? parsePositiveInt(flags.heartbeatMs, "--heartbeat-ms")
        : 15000,
    pair: flags.pair === true,
    install: flags.install === true,
    noPair: flags.noPair === true,
    help: flags.help === true,
    version: flags.version === true,
    hostname: os.hostname(),
  };
}

// ---------------------------------------------------------------------------
// Credenciais e pairing
// ---------------------------------------------------------------------------

const TOKEN_RE = /^[0-9]{10,}\.[A-Za-z0-9_-]{20,}$/;
const TOKEN_TTL_SECONDS = 10 * 365 * 24 * 60 * 60; // ~10 anos; vira a senha Basic do app

function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // diretório já existente de outro dono/permissão: a escrita abaixo decide
  }
}

/** Escrita atômica (tmp no mesmo dir + rename) com permissão 0600. */
function writePrivateJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // mode do writeFileSync já cobre o caso normal
  }
  renameSync(tmp, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // idem
  }
}

function readJsonFile(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export class CredentialStore {
  constructor(stateDir) {
    this.stateDir = stateDir;
    this.credentialsPath = path.join(stateDir, "credentials.json");
    this.pairingPath = path.join(stateDir, "pairing.json");
    this._redeemLock = false;
  }

  /**
   * Token persistente da ponte (senha Basic do app), formato
   * `<expiryEpochSegundos>.<base64url(32 bytes)>`. Reusa o existente se o
   * formato é válido e não expirou; senão gera e grava (0600, dir 0700).
   */
  ensureToken() {
    ensurePrivateDir(this.stateDir);
    const existing = readJsonFile(this.credentialsPath);
    if (existing && typeof existing.token === "string" && TOKEN_RE.test(existing.token)) {
      const expiry = Number(existing.token.slice(0, existing.token.indexOf(".")));
      if (Number.isFinite(expiry) && expiry > Math.floor(Date.now() / 1000)) {
        return existing.token;
      }
    }
    const expiry = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS;
    const token = `${expiry}.${randomBytes(32).toString("base64url")}`;
    writePrivateJsonAtomic(this.credentialsPath, { token, createdAt: Date.now() });
    return token;
  }

  /**
   * Novo código de pairing de uso único (24 chars base64url). Só o HASH
   * sha256 + expiração (epoch ms) vão ao disco — o código cru nunca persiste.
   */
  createPairingCode(ttlMs = 10 * 60 * 1000) {
    const code = randomBytes(18).toString("base64url"); // 18 bytes = 24 chars, sem padding
    const expiresAt = Date.now() + ttlMs;
    writePrivateJsonAtomic(this.pairingPath, { hash: sha256Hex(code), expiresAt });
    return { code, expiresAt };
  }

  /**
   * Resgata o código: true uma única vez. Lê pairing.json do disco a cada
   * chamada (um `--pair` de outro processo funciona sem reiniciar a ponte),
   * compara o hash em tempo constante, checa expiração e consome apagando o
   * arquivo antes de retornar true. Código errado NÃO consome (o app dispara
   * o resgate em paralelo para todas as origens; só o código certo gasta).
   * Expirado -> false e limpa o arquivo.
   */
  redeemPairingCode(code) {
    if (typeof code !== "string" || code.length === 0) return false;
    // Lock síncrono em memória: todo o método é síncrono, então nenhum outro
    // redeem deste processo intercala; a flag torna isso explícito e à prova
    // de reentrância. Entre processos, quem apaga o arquivo primeiro vence.
    if (this._redeemLock) return false;
    this._redeemLock = true;
    try {
      const stored = readJsonFile(this.pairingPath);
      if (!stored || typeof stored.hash !== "string" || typeof stored.expiresAt !== "number") {
        return false;
      }
      if (Date.now() > stored.expiresAt) {
        this._removePairingFile();
        return false;
      }
      if (!timingSafeEqualStr(sha256Hex(code), stored.hash)) return false;
      // Relê antes de consumir: se outro processo já consumiu ou um código
      // novo substituiu este, não gasta o arquivo alheio.
      const reread = readJsonFile(this.pairingPath);
      if (!reread || reread.hash !== stored.hash) return false;
      try {
        unlinkSync(this.pairingPath);
      } catch {
        return false; // outro processo apagou primeiro: ele venceu
      }
      return true;
    } finally {
      this._redeemLock = false;
    }
  }

  _removePairingFile() {
    try {
      unlinkSync(this.pairingPath);
    } catch {
      // já removido
    }
  }
}

// ---------------------------------------------------------------------------
// Descoberta de URLs e payload de pairing
// ---------------------------------------------------------------------------

function isTailscaleCgnat(ip) {
  const [a, b] = ip.split(".").map(Number);
  return a === 100 && b >= 64 && b <= 127; // 100.64.0.0/10
}

function isPrivateLan(ip) {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) // link-local
  );
}

function formatHost(host) {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/**
 * Origens http://ip:porta em que a ponte atende.
 * Host específico (≠ 0.0.0.0/::) -> só ele. Senão: todas as interfaces IPv4
 * não-internas + hostname .local (mDNS) por último.
 * Ordem: LAN privada primeiro, depois Tailscale (CGNAT 100.64/10), depois o
 * resto — o app tenta todas em paralelo no pairing, mas a ordem decide a
 * preferência de exibição/corrida de endereços. Sem duplicatas.
 */
export function discoverUrls(host, port) {
  if (host && host !== "0.0.0.0" && host !== "::" && host !== "*") {
    return [`http://${formatHost(host)}:${port}`];
  }
  const lan = [];
  const tailscale = [];
  const other = [];
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces).sort()) {
    for (const addr of interfaces[name] ?? []) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      if (isTailscaleCgnat(addr.address)) tailscale.push(addr.address);
      else if (isPrivateLan(addr.address)) lan.push(addr.address);
      else other.push(addr.address);
    }
  }
  const urls = [...lan, ...tailscale, ...other].map((ip) => `http://${ip}:${port}`);
  const hostname = os.hostname();
  if (hostname) {
    const localName = hostname.endsWith(".local") ? hostname : `${hostname}.local`;
    urls.push(`http://${localName}:${port}`);
  }
  return [...new Set(urls)];
}

/** JSON que o app aceita colar/escanear: {"code":...,"urls":[...],"name":...}. */
export function pairingPayload(code, urls, name) {
  const payload = { code, urls: [...urls] };
  if (name) payload.name = name;
  return JSON.stringify(payload);
}

/**
 * Links de pairing: {json, deepLink, directLinks[]}.
 * deepLink = opencode://pair?code=..&url=..&url=..[&name=..]
 * directLinks = http://host/auth/connect/<code> por origem.
 * O objeto também se imprime como o deepLink (toString não-enumerável).
 */
export function pairingLink(code, urls, name) {
  const params = [`code=${encodeURIComponent(code)}`];
  for (const url of urls) params.push(`url=${encodeURIComponent(url)}`);
  if (name) params.push(`name=${encodeURIComponent(name)}`);
  const deepLink = `opencode://pair?${params.join("&")}`;
  const directLinks = urls.map(
    (url) => `${String(url).replace(/\/+$/, "")}/auth/connect/${encodeURIComponent(code)}`,
  );
  const result = { json: pairingPayload(code, urls, name), deepLink, directLinks };
  Object.defineProperty(result, "toString", {
    value: () => deepLink,
    enumerable: false,
  });
  return result;
}
