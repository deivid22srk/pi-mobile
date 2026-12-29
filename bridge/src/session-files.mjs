// session-files.mjs — leitura dos arquivos de sessão do Pi (~/.pi/agent/sessions).
//
// Formato (PI-PROTOCOL.md §3, docs/session-format.md do pacote):
//   <sessionDir>/--<cwd codificado>--/<ISO com ':' e '.' -> '-'>_<session-id>.jsonl
// Primeira linha = header {type:"session",id,cwd,timestamp,parentSession?};
// demais linhas = entries de uma árvore id/parentId (branch ativa = leaf->raiz).
//
// Zero dependências (só node:* + ./util.mjs). Nada aqui escreve em disco.

import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isPlainObject, isoToMs, truncate } from "./util.mjs";

/** Arquivos maiores que isto são pulados no scan (contados em map.skippedLarge). */
export const MAX_SESSION_FILE_BYTES = 64 * 1024 * 1024;

/**
 * Nome do diretório de sessões de um cwd, idêntico ao Pi
 * (session-manager: `--${cwd.replace(/^[/\\]/,"").replace(/[/\\:]/g,"-")}--`).
 * cwd "/" -> "----"; "C:\\proj" -> "--C--proj--".
 */
export function encodeSessionDirName(cwd) {
  const s = typeof cwd === "string" ? cwd : String(cwd ?? "");
  return `--${s.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/**
 * Path onde o Pi gravaria uma sessão nova (p/ sessões criadas pela ponte antes
 * do arquivo existir). Nome real confirmado no dist do pacote:
 * `${new Date().toISOString().replace(/[:.]/g,"-")}_${sessionId}.jsonl`
 * (ex.: 2026-12-29T09-44-00-000Z_<id>.jsonl) dentro de encodeSessionDirName(cwd).
 */
export function sessionFileFor(sessionDir, cwd, id, createdMs) {
  const ms = Number.isFinite(createdMs) ? createdMs : Date.now();
  const fileTimestamp = new Date(ms).toISOString().replace(/[:.]/g, "-");
  return join(sessionDir, encodeSessionDirName(cwd), `${fileTimestamp}_${id}.jsonl`);
}

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (isPlainObject(block) && block.type === "text" && typeof block.text === "string") {
      out += block.text;
    }
  }
  return out;
}

function usageCostTotal(usage) {
  if (!isPlainObject(usage) || !isPlainObject(usage.cost)) return 0;
  const total = usage.cost.total;
  return typeof total === "number" && Number.isFinite(total) ? total : 0;
}

/**
 * Parseia o texto JSONL de uma sessão. Retorna null se a primeira linha
 * não-vazia não for um header {type:"session", id, cwd} válido.
 *
 * record = {
 *   id, file, cwd, parentSessionFile|null, createdMs, entries, corruptLines,
 *   name|null (último session_info; clear explícito volta p/ null),
 *   firstUserText ("" se nenhum), messageCount (entries type:"message",
 *   mesma semântica do SessionInfo do Pi), lastModel|null
 *   {provider, modelId, thinkingLevel?}, costTotal (USD; assistant +
 *   toolResult + compaction/branch_summary/usage entries),
 *   updatedMs = max(mtimeMs passado, timestamps de entry/mensagem, createdMs),
 *   mtimeMs (o passado, ou null), searchText (nome + 1ª msg + textos user, 8k)
 * }
 */
export function parseSessionText(text, filePath, mtimeMs = null) {
  if (typeof text !== "string") return null;
  const lines = text.split("\n");

  let header = null;
  let headerIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line === "") continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return null;
    }
    if (
      !isPlainObject(parsed) ||
      parsed.type !== "session" ||
      typeof parsed.id !== "string" ||
      parsed.id === "" ||
      typeof parsed.cwd !== "string"
    ) {
      return null;
    }
    header = parsed;
    headerIndex = i;
    break;
  }
  if (!header) return null;

  const createdMs = isoToMs(header.timestamp) ?? 0;
  const entries = [];
  let corruptLines = 0;
  for (let i = headerIndex + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line === "") continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      corruptLines += 1;
      continue;
    }
    if (!isPlainObject(parsed) || typeof parsed.type !== "string") {
      corruptLines += 1;
      continue;
    }
    entries.push(parsed);
  }

  let name = null;
  let firstUserText = "";
  let messageCount = 0;
  let costTotal = 0;
  let updatedMs = createdMs;
  if (typeof mtimeMs === "number" && Number.isFinite(mtimeMs)) {
    updatedMs = Math.max(updatedMs, mtimeMs);
  }

  // Modelo/thinking correntes em ordem de append (o último vence).
  let modelProvider = null;
  let modelId = null;
  let thinkingLevel = null;
  const userTexts = [];

  for (const entry of entries) {
    const entryMs = isoToMs(entry.timestamp);
    if (entryMs !== null) updatedMs = Math.max(updatedMs, entryMs);

    switch (entry.type) {
      case "session_info":
        // Último vence, inclusive clear explícito (name ausente/vazio -> null).
        name = typeof entry.name === "string" && entry.name.trim() !== "" ? entry.name.trim() : null;
        break;
      case "model_change":
        if (typeof entry.provider === "string" && typeof entry.modelId === "string") {
          modelProvider = entry.provider;
          modelId = entry.modelId;
        }
        break;
      case "thinking_level_change":
        if (typeof entry.thinkingLevel === "string") thinkingLevel = entry.thinkingLevel;
        break;
      case "compaction":
      case "branch_summary":
      case "usage":
        costTotal += usageCostTotal(entry.usage);
        break;
      case "message": {
        messageCount += 1;
        const msg = entry.message;
        if (!isPlainObject(msg)) break;
        if (typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)) {
          updatedMs = Math.max(updatedMs, msg.timestamp);
        }
        if (msg.role === "user") {
          const t = textOfContent(msg.content);
          if (t !== "") {
            if (firstUserText === "") firstUserText = t;
            userTexts.push(t);
          }
        } else if (msg.role === "assistant") {
          costTotal += usageCostTotal(msg.usage);
          if (typeof msg.provider === "string" && typeof msg.model === "string") {
            modelProvider = msg.provider;
            modelId = msg.model;
          }
          if (typeof msg.thinkingLevel === "string") thinkingLevel = msg.thinkingLevel;
        } else if (msg.role === "toolResult") {
          costTotal += usageCostTotal(msg.usage);
        }
        break;
      }
      default:
        break;
    }
  }

  let lastModel = null;
  if (modelProvider !== null && modelId !== null) {
    lastModel = { provider: modelProvider, modelId };
    if (thinkingLevel !== null) lastModel.thinkingLevel = thinkingLevel;
  }

  const searchText = truncate(
    [name ?? "", firstUserText, ...userTexts].filter((s) => s !== "").join(" "),
    8192,
  );

  return {
    id: header.id,
    file: filePath,
    cwd: header.cwd,
    parentSessionFile:
      typeof header.parentSession === "string" && header.parentSession !== ""
        ? header.parentSession
        : null,
    createdMs,
    entries,
    corruptLines,
    name,
    firstUserText,
    messageCount,
    lastModel,
    costTotal,
    updatedMs,
    mtimeMs: typeof mtimeMs === "number" && Number.isFinite(mtimeMs) ? mtimeMs : null,
    searchText,
  };
}

/**
 * Entries da branch ativa em ordem cronológica: leaf = última entry appendada,
 * caminho leaf -> raiz via parentId invertido. Se a árvore estiver quebrada
 * (entry sem id, parentId apontando p/ id inexistente, ciclo), degrada para a
 * ordem do arquivo inteira — nunca lança.
 */
export function activeEntries(record) {
  const entries = record && Array.isArray(record.entries) ? record.entries : [];
  if (entries.length === 0) return [];

  const byId = new Map();
  for (const entry of entries) {
    if (typeof entry.id !== "string" || entry.id === "") return entries.slice();
    byId.set(entry.id, entry);
  }

  const path = [];
  const seen = new Set();
  let current = entries[entries.length - 1];
  while (current) {
    if (seen.has(current.id)) return entries.slice();
    seen.add(current.id);
    path.push(current);
    const parentId = current.parentId;
    if (parentId === null || parentId === undefined) break;
    const parent = byId.get(parentId);
    if (!parent) return entries.slice();
    current = parent;
  }
  return path.reverse();
}

/**
 * Varre sessionDir/*\/*.jsonl e também *.jsonl direto em sessionDir.
 * Retorna Map<sessionId, record> (dedupe por id: fica o maior updatedMs).
 * Diretório inexistente/ilegível -> Map vazio, nunca lança.
 * Arquivos >64MiB são pulados e contados em map.skippedLarge; ilegíveis ou
 * sem header válido em map.skippedInvalid. record.mtimeMs vem do stat e
 * updatedMs = max(mtime, último timestamp).
 */
// Cache de parse por (arquivo, mtime, tamanho): refresh repetido não relê
// nem reparseia histórico que não mudou. Record é tratado como imutável.
const _scanCache = new Map();

export async function scanSessions(sessionDir) {
  const records = new Map();
  records.skippedLarge = 0;
  records.skippedInvalid = 0;
  if (typeof sessionDir !== "string" || sessionDir === "") return records;

  let top;
  try {
    top = await readdir(sessionDir, { withFileTypes: true });
  } catch {
    return records;
  }

  const files = [];
  const subdirs = [];
  for (const dirent of top) {
    if (dirent.isDirectory()) subdirs.push(join(sessionDir, dirent.name));
    else if (dirent.isFile() && dirent.name.endsWith(".jsonl")) {
      files.push(join(sessionDir, dirent.name));
    }
  }
  await Promise.all(
    subdirs.map(async (dir) => {
      let inner;
      try {
        inner = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const dirent of inner) {
        if (dirent.isFile() && dirent.name.endsWith(".jsonl")) {
          files.push(join(dir, dirent.name));
        }
      }
    }),
  );

  const BATCH = 16;
  for (let i = 0; i < files.length; i += BATCH) {
    const batch = files.slice(i, i + BATCH);
    const parsed = await Promise.all(
      batch.map(async (file) => {
        try {
          const st = await stat(file);
          if (st.size > MAX_SESSION_FILE_BYTES) return { file, tooLarge: true };
          const hit = _scanCache.get(file);
          if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
            return { file, record: hit.record };
          }
          const text = await readFile(file, "utf8");
          const record = parseSessionText(text, file, st.mtimeMs);
          if (record) record.fileSize = st.size;
          if (_scanCache.size > 1000) _scanCache.clear();
          _scanCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, record });
          return { file, record };
        } catch {
          return { file, record: null };
        }
      }),
    );
    for (const item of parsed) {
      if (item.tooLarge) {
        records.skippedLarge += 1;
        continue;
      }
      if (!item.record) {
        records.skippedInvalid += 1;
        continue;
      }
      const existing = records.get(item.record.id);
      if (!existing || item.record.updatedMs > existing.updatedMs) {
        records.set(item.record.id, item.record);
      }
    }
  }
  return records;
}
