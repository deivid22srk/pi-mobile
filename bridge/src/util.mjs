// util.mjs — helpers puros da ponte Pi Mobile. Zero dependências (só node:*).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** Erro HTTP com tag estável para o corpo de erro wire ({_tag: tag, ...}). */
export class HttpError extends Error {
  constructor(status, tag, message, extra = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.tag = tag;
    this.extra = extra && typeof extra === "object" ? extra : {};
  }
}

export function nowMs() {
  return Date.now();
}

/** ISO 8601 -> epoch ms, ou null se inválido/ausente. Nunca lança. */
export function isoToMs(iso) {
  if (typeof iso !== "string" || iso.length === 0) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

const ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

let _idPool = null;
let _idPoolAt = 0;

/** `${prefix}_` + 20 chars [A-Za-z0-9]; pool de randomBytes (caminho quente do SSE). */
export function randomId(prefix) {
  if (!_idPool || _idPoolAt + 20 > _idPool.length) {
    _idPool = randomBytes(1024);
    _idPoolAt = 0;
  }
  let suffix = "";
  for (let i = 0; i < 20; i += 1) {
    suffix += ID_ALPHABET[_idPool[_idPoolAt + i] % ID_ALPHABET.length];
  }
  _idPoolAt += 20;
  return `${prefix}_${suffix}`;
}

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function base64urlEncode(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
  return buf.toString("base64url");
}

export function base64urlDecode(str) {
  return Buffer.from(String(str), "base64url");
}

/** Cursor opaco de paginação: base64url(JSON). */
export function encodeCursor(obj) {
  return base64urlEncode(JSON.stringify(obj));
}

/** Inverso de encodeCursor. Entrada inválida -> null. Nunca lança. */
export function decodeCursor(str) {
  if (typeof str !== "string" || str.length === 0) return null;
  try {
    const parsed = JSON.parse(base64urlDecode(str).toString("utf8"));
    return parsed !== null && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** Inteiro truncado e clampado em [min, max]; valor não-finito -> def (também clampado). */
export function clampInt(v, def, min, max) {
  const n = Number(v);
  const base = Number.isFinite(n) ? Math.trunc(n) : def;
  return Math.min(max, Math.max(min, base));
}

export function isPlainObject(v) {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function asString(v, def = "") {
  return typeof v === "string" ? v : def;
}

/** Corta para no máximo `max` caracteres (sem reticências; comprimento final <= max). */
export function truncate(str, max) {
  const s = typeof str === "string" ? str : String(str ?? "");
  if (!Number.isFinite(max) || max <= 0) return "";
  return s.length <= max ? s : s.slice(0, Math.trunc(max));
}

/**
 * Comparação de strings em tempo constante. Compara os SHA-256 dos dois lados
 * para não vazar nem o comprimento nem a posição da primeira diferença.
 */
export function timingSafeEqualStr(a, b) {
  const ha = createHash("sha256").update(String(a ?? ""), "utf8").digest();
  const hb = createHash("sha256").update(String(b ?? ""), "utf8").digest();
  return timingSafeEqual(ha, hb);
}

/** ID estável de projeto a partir do diretório canônico. */
export function stableProjectId(directory) {
  return `prj_${sha256Hex(String(directory)).slice(0, 16)}`;
}
