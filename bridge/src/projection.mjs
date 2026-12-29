// projection.mjs — projeção Pi -> wire OpenCode V2 (WIRE-CONTRACT.md).
//
// Tudo puro, sem IO. Regras do decoder que moldam este arquivo:
//  - opcional ausente = omitido (null em campo com default derruba a resposta);
//  - tempos são epoch ms (número);
//  - tokens completo ou omitido; model {id,providerID,variant?} bem-formado ou omitido;
//  - tool sem resultado: "running" se a sessão está busy (ou ctx.runningToolIds
//    contém o call), senão status "error" com error {type:"aborted",
//    message:"Tool did not finish"} — toolCall persistido sem toolResult numa
//    sessão idle foi interrompido, não concluído ("completed" mentiria p/ a UI).

import { isPlainObject, isoToMs, sha256Hex, stableProjectId, truncate } from "./util.mjs";

/** Variants de thinking do Pi, na ordem de exibição. */
export const THINKING_VARIANTS = Object.freeze([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

function isNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function nonEmptyString(v) {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

const DNS_FAILURE_RE = /ENOTFOUND|EAI_AGAIN|getaddrinfo|cannot resolve|name or service not known|nodename nor servname|temporary failure in name resolution/i;
export const DNS_HINT = "Dica: isso é falha de DNS ao resolver o endereço do provedor — VPN/Tailscale (MagicDNS) pode estar interceptando. Teste desligar o MagicDNS ou a VPN, ou trocar o DNS, e tentar de novo.";

/**
 * Erro do provedor com dica curta quando é falha de resolução DNS
 * (ex.: "502 ENOTFOUND api.exemplo.com" cru e repetido não diz o que
 * fazer). O erro original nunca é escondido; dica entra uma vez só.
 */
export function withDnsHint(message) {
  const text = typeof message === "string" ? message : String(message ?? "");
  if (!DNS_FAILURE_RE.test(text) || text.includes("MagicDNS")) return text;
  return `${text}\n\n${DNS_HINT}`;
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

/**
 * SessionPayload wire (Parte2 §3.1).
 * input: {id, cwd, title?, createdMs, updatedMs, parentID?,
 *         model?{id,providerID,variant?}, agent?, cost?, archivedMs?,
 *         busyMs?, idleMs?, viewedMs?, revertMessageID?}
 * projectID = stableProjectId(cwd); time.updated sempre número; opcionais
 * ausentes omitidos (nunca null); parentID omitido se raiz; title trimado,
 * omitido se vazio.
 */
export function projectSession(input) {
  const src = isPlainObject(input) ? input : {};
  const cwd = typeof src.cwd === "string" ? src.cwd : "";
  const updated = isNum(src.updatedMs) ? src.updatedMs : isNum(src.createdMs) ? src.createdMs : 0;

  const time = { updated };
  if (isNum(src.createdMs)) time.created = src.createdMs;
  if (isNum(src.busyMs)) time.busy = src.busyMs;
  if (isNum(src.idleMs)) time.idle = src.idleMs;
  if (isNum(src.viewedMs)) time.viewed = src.viewedMs;
  if (isNum(src.archivedMs)) time.archived = src.archivedMs;

  const out = {
    id: src.id,
    projectID: stableProjectId(cwd),
    time,
    location: { directory: cwd },
  };

  const title = typeof src.title === "string" ? src.title.trim() : "";
  if (title !== "") out.title = title;

  const parentID = nonEmptyString(src.parentID);
  if (parentID) out.parentID = parentID;

  if (isPlainObject(src.model) && nonEmptyString(src.model.id) && nonEmptyString(src.model.providerID)) {
    out.model = { id: src.model.id, providerID: src.model.providerID };
    const variant = nonEmptyString(src.model.variant);
    if (variant) out.model.variant = variant;
  }

  const agent = nonEmptyString(src.agent);
  if (agent) out.agent = agent;

  if (isNum(src.cost)) out.cost = src.cost;

  const revertMessageID = nonEmptyString(src.revertMessageID);
  if (revertMessageID) out.revert = { messageID: revertMessageID };

  return out;
}

/**
 * Patch unificado p/ metadata.files da tool edit.
 * Ordem: details.patch -> details.diff -> gerado de args.edits[]
 * (ou legado args.oldText/newText) como ---/+++ com linhas -/+ por edição.
 * Sem nada utilizável -> null.
 */
export function diffPatchForEdit(args, details) {
  if (isPlainObject(details)) {
    if (typeof details.patch === "string" && details.patch !== "") return details.patch;
    if (typeof details.diff === "string" && details.diff !== "") return details.diff;
  }
  if (!isPlainObject(args)) return null;

  let edits = null;
  if (Array.isArray(args.edits) && args.edits.length > 0) {
    edits = args.edits.filter(
      (e) => isPlainObject(e) && (typeof e.oldText === "string" || typeof e.newText === "string"),
    );
  } else if (typeof args.oldText === "string" || typeof args.newText === "string") {
    edits = [{ oldText: args.oldText ?? "", newText: args.newText ?? "" }];
  }
  if (!edits || edits.length === 0) return null;

  const path = typeof args.path === "string" && args.path !== "" ? args.path : "file";
  const lines = [`--- a/${path}`, `+++ b/${path}`];
  edits.forEach((edit, i) => {
    lines.push(`@@ edit ${i + 1} @@`);
    for (const line of String(edit.oldText ?? "").split("\n")) lines.push(`-${line}`);
    for (const line of String(edit.newText ?? "").split("\n")) lines.push(`+${line}`);
  });
  return lines.join("\n");
}

const MIME_BY_EXT = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  avif: "image/avif",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  html: "text/html",
  csv: "text/csv",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  zip: "application/zip",
  kt: "text/x-kotlin",
  kts: "text/x-kotlin",
  ts: "text/typescript",
  tsx: "text/typescript",
  js: "text/javascript",
  mjs: "text/javascript",
  py: "text/x-python",
  rs: "text/rust",
  go: "text/x-go",
  java: "text/x-java",
  c: "text/x-c",
  h: "text/x-c",
  cpp: "text/x-c++",
  sh: "text/x-shellscript",
  yml: "text/yaml",
  yaml: "text/yaml",
  toml: "text/toml",
};

function mimeFromName(name) {
  if (typeof name !== "string") return null;
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return null;
  return MIME_BY_EXT[name.slice(dot + 1).toLowerCase()] ?? null;
}

function basenameOf(pathish) {
  const clean = String(pathish ?? "").replace(/[?#].*$/, "").replace(/\/+$/, "");
  const slash = clean.lastIndexOf("/");
  return slash >= 0 ? clean.slice(slash + 1) : clean;
}

function parseDataUri(uri) {
  // data:[<mime>][;base64],<payload>
  const comma = uri.indexOf(",");
  if (comma < 0) return null;
  const header = uri.slice(5, comma);
  const payload = uri.slice(comma + 1);
  const isBase64 = /(^|;)base64$/i.test(header) || header.toLowerCase().includes(";base64");
  const mime = header.split(";")[0].trim() || "text/plain";
  let data;
  if (isBase64) {
    data = payload.replace(/\s+/g, "");
  } else {
    try {
      data = Buffer.from(decodeURIComponent(payload), "utf8").toString("base64");
    } catch {
      return null;
    }
  }
  return { data, mime };
}

/**
 * Converte um files[] do request do prompt p/ FilePayload de leitura (§7.5).
 *  - data URI  -> {data, mime, name?} (NUNCA ecoa uri:"data:..." — imagem some)
 *  - media:<hash> -> {uri, mime inferido do name (omitido se desconhecido), name?}
 *  - file:// ou path -> {name, mime? inferido, mention?} (path vai em
 *    metadata.attachments no fluxo normal; aqui só o chip/menção)
 *  - mention presente -> sempre preservado (mention ⇒ não é anexo, sem chip duplicado)
 */
export function filePayloadFromPromptFile(file) {
  const src = isPlainObject(file) ? file : {};
  const uri = typeof src.uri === "string" ? src.uri : "";
  const name = nonEmptyString(src.name);
  const mention = src.mention !== undefined && src.mention !== null ? src.mention : undefined;

  let out;
  if (uri.startsWith("data:")) {
    const parsed = parseDataUri(uri);
    if (parsed) {
      out = { data: parsed.data, mime: parsed.mime };
    } else {
      out = {};
    }
  } else if (uri.startsWith("media:")) {
    out = { uri };
    const mime = mimeFromName(name);
    if (mime) out.mime = mime;
  } else {
    out = {};
    const mime = mimeFromName(name ?? basenameOf(uri));
    if (mime) out.mime = mime;
  }

  const finalName = name ?? (uri !== "" && !uri.startsWith("data:") && !uri.startsWith("media:")
    ? basenameOf(uri) || null
    : null);
  if (finalName) out.name = finalName;
  if (mention !== undefined) out.mention = mention;
  return out;
}

/**
 * Imagens inline do prompt p/ o RPC do Pi: só data URI image/* base64.
 * media:<hash> não tem bytes aqui (a ponte resolve antes, se quiser) e
 * arquivos não-imagem ficam p/ promptFileNotes.
 */
export function extractPromptImages(files) {
  if (!Array.isArray(files)) return [];
  const images = [];
  for (const file of files) {
    if (!isPlainObject(file) || typeof file.uri !== "string") continue;
    if (!file.uri.startsWith("data:")) continue;
    const parsed = parseDataUri(file.uri);
    if (!parsed || !parsed.mime.startsWith("image/")) continue;
    images.push({ type: "image", data: parsed.data, mimeType: parsed.mime });
  }
  return images;
}

/**
 * Linhas de texto p/ anexar ao prompt do Pi nomeando os arquivos que NÃO vão
 * como imagem (o Pi só recebe imagem inline; o resto precisa de caminho/nome
 * p/ a ferramenta read). Imagem data URI é pulada (vai em extractPromptImages).
 */
export function promptFileNotes(files) {
  if (!Array.isArray(files)) return [];
  const notes = [];
  for (const file of files) {
    if (!isPlainObject(file)) continue;
    const uri = typeof file.uri === "string" ? file.uri : "";
    if (uri.startsWith("data:")) {
      const parsed = parseDataUri(uri);
      if (parsed && parsed.mime.startsWith("image/")) continue;
      const label = nonEmptyString(file.name) ?? "attachment";
      notes.push(`Attached file: \`${label}\`${parsed ? ` (${parsed.mime})` : ""}`);
      continue;
    }
    if (uri.startsWith("file://")) {
      let path = uri.slice("file://".length);
      try {
        path = decodeURIComponent(path);
      } catch {
        /* mantém cru */
      }
      notes.push(`Attached file: \`${path}\``);
      continue;
    }
    if (uri !== "") {
      notes.push(`Attached file: \`${uri}\``);
      continue;
    }
    const label = nonEmptyString(file.name);
    if (label) notes.push(`Attached file: \`${label}\``);
  }
  return notes;
}

/** Item de GET /api/model (Parte1 §3.1). Nunca anuncia "audio". */
export function projectModel(piModel) {
  const src = isPlainObject(piModel) ? piModel : {};
  const id = typeof src.id === "string" ? src.id : "";
  const providerID = typeof src.provider === "string" ? src.provider : "";

  let input = Array.isArray(src.input)
    ? src.input.filter((v) => typeof v === "string" && v !== "" && v !== "audio")
    : [];
  if (input.length === 0) input = ["text"];

  const out = {
    modelID: id,
    providerID,
    name: nonEmptyString(src.name) ?? id,
    enabled: true,
    status: "active",
    capabilities: { input },
  };
  if (isNum(src.contextWindow) && src.contextWindow > 0) {
    out.limit = { context: Math.trunc(src.contextWindow) };
  }
  if (src.reasoning === true) {
    out.variants = THINKING_VARIANTS.map((variantId) => ({ id: variantId }));
  }
  return out;
}

/** Item de GET /api/agent (Parte1 §4.1). mode default "subagent". */
export function projectAgent(name, description, mode) {
  const agentName = typeof name === "string" ? name : "";
  const out = {
    id: agentName,
    name: agentName,
    mode: nonEmptyString(mode) ?? "subagent",
  };
  const desc = nonEmptyString(description);
  if (desc) out.description = desc.trim();
  return out;
}

// ---------------------------------------------------------------------------
// Mensagens
// ---------------------------------------------------------------------------

function tokensFromUsage(usage) {
  if (!isPlainObject(usage)) return null;
  const n = (v) => (isNum(v) ? v : 0);
  return {
    input: n(usage.input),
    output: n(usage.output),
    reasoning: n(usage.reasoning),
    cache: { read: n(usage.cacheRead), write: n(usage.cacheWrite) },
  };
}

function modelRef(provider, model, thinkingLevel) {
  if (!nonEmptyString(provider) || !nonEmptyString(model)) return null;
  const ref = { id: model, providerID: provider };
  // "off" não é variant conhecida do wire (o default); omitir = default.
  if (nonEmptyString(thinkingLevel) && thinkingLevel !== "off") ref.variant = thinkingLevel;
  return ref;
}

function toolContentParts(content) {
  if (!Array.isArray(content)) return [];
  const parts = [];
  for (const block of content) {
    if (!isPlainObject(block)) continue;
    if (block.type === "text" && typeof block.text === "string" && block.text !== "") {
      parts.push({ type: "text", text: block.text });
    } else if (
      block.type === "image" &&
      typeof block.data === "string" &&
      typeof block.mimeType === "string"
    ) {
      parts.push({
        type: "file",
        mime: block.mimeType,
        uri: `data:${block.mimeType};base64,${block.data}`,
      });
    }
  }
  return parts;
}

function mapSubagentStatus(status) {
  if (status === "running" || status === "pending") return "running";
  if (status === "completed") return "completed";
  if (status === "failed" || status === "aborted" || status === "error") return "error";
  return typeof status === "string" && status !== "" ? status : null;
}

function toolMetadata(block, result, ctx) {
  const metadata = {};
  const args = isPlainObject(block.arguments) ? block.arguments : {};
  const details = result && isPlainObject(result.details) ? result.details : null;
  const name = typeof block.name === "string" ? block.name : "";

  if (details && typeof details.title === "string" && details.title !== "") {
    metadata.title = details.title;
  }

  if (name === "edit" || name === "write") {
    const patch = diffPatchForEdit(args, details);
    if (patch) {
      metadata.files = [
        { file: typeof args.path === "string" ? args.path : "", patch },
      ];
    }
  }

  if (name === "bash" || name === "powershell") {
    const exit = details ? (isNum(details.exit) ? details.exit : isNum(details.exitCode) ? details.exitCode : null) : null;
    if (exit !== null) metadata.exit = exit;
  }

  if (name === "subagent" || name === "task") {
    const meta = ctx.toolMeta && typeof block.id === "string" ? ctx.toolMeta.get(block.id) : null;
    if (isPlainObject(meta)) {
      if (nonEmptyString(meta.childSessionID)) metadata.sessionID = meta.childSessionID;
      const status = mapSubagentStatus(meta.status);
      if (status) metadata.status = status;
      const title = nonEmptyString(meta.task) ?? nonEmptyString(meta.agent);
      if (title) metadata.title = truncate(title, 200);
      if (nonEmptyString(meta.agent)) metadata.agent = meta.agent;
    } else if (details && Array.isArray(details.results) && details.results.length > 0) {
      // Extensão subagent do Pi: details.results[] = SingleResult[].
      const first = details.results[0];
      if (isPlainObject(first)) {
        const status = mapSubagentStatus(first.status ?? first.progress?.status)
          ?? (typeof first.exitCode === "number" ? (first.exitCode === 0 && !first.error ? "completed" : "error") : null);
        if (status) metadata.status = status;
        if (nonEmptyString(first.agent)) metadata.agent = first.agent;
        const title =
          nonEmptyString(first.sessionName) ??
          (nonEmptyString(first.task) !== "[prompt redacted]" ? nonEmptyString(first.task) : null) ??
          (typeof args.task === "string" && args.task !== "" ? args.task : null) ??
          nonEmptyString(first.agent);
        if (title) metadata.title = truncate(title, 200);
      }
    } else if (typeof args.task === "string" && args.task !== "") {
      metadata.title = truncate(args.task, 200);
    }
  }

  return Object.keys(metadata).length > 0 ? metadata : null;
}

function projectToolPart(block, result, ctx) {
  const state = {
    status: "completed",
    input:
      isPlainObject(block.arguments) || typeof block.arguments === "string"
        ? block.arguments
        : {},
  };

  if (result) {
    const content = toolContentParts(result.content);
    if (content.length > 0) state.content = content;
    if (result.isError === true) {
      state.status = "error";
      const message = textOfContent(result.content).trim();
      state.error = {
        type: "tool.execution",
        message: message !== "" ? truncate(message, 2000) : "Tool failed",
      };
    }
  } else {
    const runningIds = ctx.runningToolIds;
    const isRunning =
      ctx.busy === true ||
      (runningIds instanceof Set && runningIds.has(block.id)) ||
      (Array.isArray(runningIds) && runningIds.includes(block.id));
    if (isRunning) {
      state.status = "running";
    } else {
      // Persistido sem resultado e sessão idle: interrompido, não concluído.
      state.status = "error";
      state.error = { type: "aborted", message: "Tool did not finish" };
    }
  }

  const metadata = toolMetadata(block, result, ctx);
  if (metadata) state.metadata = metadata;

  return {
    type: "tool",
    id: typeof block.id === "string" ? block.id : "unknown",
    name: typeof block.name === "string" && block.name !== "" ? block.name : "tool",
    state,
  };
}

function entryTimestampMs(entry, msg) {
  if (msg && isNum(msg.timestamp)) return msg.timestamp;
  return isoToMs(entry && entry.timestamp);
}

/**
 * Entries da branch ativa -> MessagePayload[] cronológico (Parte2 §7.2-7.5).
 *
 * ctx: {
 *   sessionID?,
 *   promptMeta?: Map<messageID, {text?, metadata?, files?, agents?, skills?}>
 *     eco do prompt admitido pela ponte (metadata verbatim; files já em
 *     formato de leitura; text = texto original do prompt),
 *   userIdByEntryId?: Map<entryId, messageID> id do cliente p/ user admitida,
 *   toolMeta?: Map<toolCallId, {childSessionID, agent, task, status}>,
 *   busy?: boolean, idle?: boolean, runningToolIds?: Set|Array
 * }
 *
 * ID estável: "msg_" + entry.id (user mapeada mantém o id do cliente).
 * toolResult não vira mensagem: funde no assistant que chamou; órfão é omitido.
 * system/custom/label/session_info/context_edit/usage/thinking_level_change
 * são omitidos; custom_message display:false é omitido.
 */
export function projectMessages(entries, ctx = {}) {
  const context = isPlainObject(ctx) ? ctx : {};
  const list = Array.isArray(entries) ? entries : [];

  // toolResult por toolCallId (último vence; ids são únicos na prática).
  const resultsByCallId = new Map();
  for (const entry of list) {
    if (!isPlainObject(entry) || entry.type !== "message") continue;
    const msg = entry.message;
    if (isPlainObject(msg) && msg.role === "toolResult" && typeof msg.toolCallId === "string") {
      resultsByCallId.set(msg.toolCallId, msg);
    }
  }

  const out = [];
  let previousModel = null;

  const idFor = (entry, index) => {
    if (typeof context.idForEntry === "function") {
      const custom = context.idForEntry(entry, index);
      if (typeof custom === "string" && custom !== "") return custom;
    }
    if (entry && typeof entry.id === "string" && entry.id !== "") return `msg_${entry.id}`;
    const seed = `${context.sessionID ?? ""}|${index}|${entry?.type ?? ""}|${entry?.timestamp ?? ""}`;
    return `msg_${sha256Hex(seed).slice(0, 16)}`;
  };

  list.forEach((entry, index) => {
    if (!isPlainObject(entry)) return;
    const id = idFor(entry, index);

    if (entry.type === "model_change") {
      const model = modelRef(entry.provider, entry.modelId, null);
      if (model) {
        const msg = { id, type: "model-switched", model };
        if (previousModel && (previousModel.id !== model.id || previousModel.providerID !== model.providerID)) {
          msg.previous = previousModel;
        }
        out.push(msg);
        previousModel = model;
      }
      return;
    }

    if (entry.type === "compaction") {
      const msg = {
        id,
        type: "compaction",
        status: "completed",
        summary: typeof entry.summary === "string" ? entry.summary : "",
      };
      const tokens = tokensFromUsage(entry.usage);
      if (tokens) msg.tokens = tokens;
      if (isNum(entry.tokensBefore)) msg.metadata = { tokensBefore: entry.tokensBefore };
      out.push(msg);
      return;
    }

    if (entry.type === "branch_summary") {
      // Decisão: synthetic (não compaction — não houve compactação do contexto
      // atual; é um aviso de branch abandonada) com description truncada.
      const summary = typeof entry.summary === "string" ? entry.summary : "";
      out.push({
        id,
        type: "synthetic",
        description: truncate(`Branch summary: ${summary}`, 500),
        metadata: { source: "branch" },
      });
      return;
    }

    if (entry.type === "custom_message") {
      if (entry.display === false) return;
      const text = textOfContent(entry.content);
      if (text === "") return;
      const metadata = { source: "custom" };
      if (typeof entry.customType === "string") metadata.customType = entry.customType;
      out.push({ id, type: "synthetic", description: truncate(text, 2000), metadata });
      return;
    }

    if (entry.type !== "message") return; // custom/label/session_info/... omitidos

    const msg = entry.message;
    if (!isPlainObject(msg) || typeof msg.role !== "string") return;
    const ts = entryTimestampMs(entry, msg);

    switch (msg.role) {
      case "system":
      case "toolResult":
        return; // system nunca; toolResult fundido no assistant

      case "user": {
        const mappedId =
          context.userIdByEntryId && typeof entry.id === "string"
            ? context.userIdByEntryId.get(entry.id)
            : null;
        const messageId = typeof mappedId === "string" && mappedId !== "" ? mappedId : id;
        const meta =
          context.promptMeta instanceof Map
            ? (context.promptMeta.get(messageId) ?? context.promptMeta.get(id) ?? null)
            : null;

        const wire = { id: messageId, type: "user" };
        if (isPlainObject(meta) && typeof meta.text === "string") {
          wire.text = meta.text;
        } else {
          wire.text = textOfContent(msg.content);
        }

        if (isPlainObject(meta) && isPlainObject(meta.metadata)) {
          wire.metadata = meta.metadata; // verbatim
        }

        let files = null;
        if (isPlainObject(meta) && Array.isArray(meta.files) && meta.files.length > 0) {
          files = meta.files;
        } else if (Array.isArray(msg.content)) {
          const images = [];
          for (const block of msg.content) {
            if (
              isPlainObject(block) &&
              block.type === "image" &&
              typeof block.data === "string" &&
              typeof block.mimeType === "string"
            ) {
              const file = { data: block.data, mime: block.mimeType };
              if (nonEmptyString(block.name)) file.name = block.name;
              images.push(file);
            }
          }
          if (images.length > 0) files = images;
        }
        if (files) wire.files = files;

        // agents/skills não são lidos pelo decoder de user; ecoados p/ completude.
        if (isPlainObject(meta)) {
          if (Array.isArray(meta.agents) && meta.agents.length > 0) wire.agents = meta.agents;
          if (Array.isArray(meta.skills) && meta.skills.length > 0) wire.skills = meta.skills;
        }
        out.push(wire);
        return;
      }

      case "assistant": {
        const wire = { id, type: "assistant" };
        const parts = [];
        const blocks = Array.isArray(msg.content)
          ? msg.content
          : typeof msg.content === "string" && msg.content !== ""
            ? [{ type: "text", text: msg.content }]
            : [];
        for (const block of blocks) {
          if (!isPlainObject(block)) continue;
          if (block.type === "text" && typeof block.text === "string" && block.text.trim() !== "") {
            parts.push({ type: "text", text: block.text });
          } else if (
            block.type === "thinking" &&
            typeof block.thinking === "string" &&
            block.thinking.trim() !== ""
          ) {
            parts.push({ type: "reasoning", text: block.thinking });
          } else if (block.type === "toolCall") {
            const result =
              typeof block.id === "string" ? (resultsByCallId.get(block.id) ?? null) : null;
            parts.push(projectToolPart(block, result, context));
          }
        }
        if (parts.length > 0) wire.content = parts;

        if (msg.stopReason === "error") {
          wire.error = {
            type: "provider.error",
            message: withDnsHint(nonEmptyString(msg.errorMessage) ?? "Provider error"),
          };
        } else if (msg.stopReason === "aborted") {
          wire.error = {
            type: "aborted",
            message: nonEmptyString(msg.errorMessage) ?? "Aborted",
          };
        }

        const tokens = tokensFromUsage(msg.usage);
        if (tokens) wire.tokens = tokens;

        const model = modelRef(msg.provider, msg.model, msg.thinkingLevel);
        if (model) {
          wire.model = model;
          previousModel = model;
        }

        if (ts !== null) wire.time = { created: ts, completed: ts };
        out.push(wire);
        return;
      }

      case "bashExecution": {
        const wire = {
          id,
          type: "shell",
          shellID: id,
          status: msg.cancelled === true ? "killed" : "exited",
          command: typeof msg.command === "string" ? msg.command : "",
          output: { output: typeof msg.output === "string" ? msg.output : "" },
        };
        if (isNum(msg.exitCode)) wire.exit = msg.exitCode;
        out.push(wire);
        return;
      }

      case "custom": {
        if (msg.display === false) return;
        const text = textOfContent(msg.content);
        if (text === "") return;
        const metadata = { source: "custom" };
        if (typeof msg.customType === "string") metadata.customType = msg.customType;
        out.push({ id, type: "synthetic", description: truncate(text, 2000), metadata });
        return;
      }

      case "branchSummary": {
        const summary = typeof msg.summary === "string" ? msg.summary : "";
        out.push({
          id,
          type: "synthetic",
          description: truncate(`Branch summary: ${summary}`, 500),
          metadata: { source: "branch" },
        });
        return;
      }

      case "compactionSummary": {
        const wire = {
          id,
          type: "compaction",
          status: "completed",
          summary: typeof msg.summary === "string" ? msg.summary : "",
        };
        if (isNum(msg.tokensBefore)) wire.metadata = { tokensBefore: msg.tokensBefore };
        out.push(wire);
        return;
      }

      default:
        return; // role desconhecida: omitida
    }
  });

  return out;
}

/**
 * Transcript de um SingleResult da extensão subagent (PI-PROTOCOL §4.2):
 * result.messages são AgentMessage crus, sem entries. IDs sintéticos estáveis
 * msg_sub_<hash>_<i> (hash de agent+task+1ª mensagem); tool calls/results
 * fundidos igual ao transcript principal. A primeira user é a task — se o
 * transcript não trouxer user nenhuma, uma é sintetizada com result.task.
 * status "running"/"pending" => tools sem resultado ficam "running".
 */
export const PROMPT_REDACTED = "[prompt redacted]";

/**
 * Normaliza um resultado de subagente dos dois formatos reais:
 *  - extensão embutida: {agent, task, status, messages[], usage, errorMessage}
 *  - package pi-subagents: Details.results[] SingleResult compactado no
 *    final (task="[prompt redacted]", messages removido) com finalOutput,
 *    toolCalls[{text}], sessionFile, exitCode, error, sessionName e
 *    progress{status,recentTools,recentOutput,sessionFile}; durante o run
 *    os updates trazem details.progress[] AgentProgress.
 * fallbackTask = task real vinda dos argumentos da tool call do pai.
 */
export function normalizeSubagentResult(result, fallbackTask = "", { partial = false } = {}) {
  const src = isPlainObject(result) ? result : {};
  const progress = isPlainObject(src.progress) ? src.progress : {};
  const rawTask = nonEmptyString(src.task) ?? nonEmptyString(progress.task);
  const task = rawTask && rawTask !== PROMPT_REDACTED ? rawTask
    : (nonEmptyString(fallbackTask) ?? "");
  const status = src.status ?? progress.status
    ?? (typeof src.exitCode === "number"
      ? (src.exitCode === 0 && !src.error ? "completed" : "failed")
      : (partial ? "running" : "completed"));
  return {
    agent: nonEmptyString(src.agent) ?? nonEmptyString(progress.agent) ?? "subagent",
    task,
    sessionName: nonEmptyString(src.sessionName) ?? nonEmptyString(progress.sessionName),
    status,
    messages: Array.isArray(src.messages) ? src.messages.filter(isPlainObject) : [],
    finalOutput: nonEmptyString(src.finalOutput),
    toolCalls: Array.isArray(src.toolCalls)
      ? src.toolCalls.filter((t) => isPlainObject(t) && nonEmptyString(t.text)).map((t) => t.text)
      : [],
    recentTools: Array.isArray(progress.recentTools)
      ? progress.recentTools.filter(isPlainObject).map((t) => [t.tool, typeof t.args === "string" ? t.args : (t.args ? JSON.stringify(t.args) : "")].filter(Boolean).join(" "))
      : [],
    recentOutput: Array.isArray(progress.recentOutput)
      ? progress.recentOutput.filter((l) => typeof l === "string" && l.trim() !== "")
      : [],
    sessionFile: nonEmptyString(src.sessionFile) ?? nonEmptyString(progress.sessionFile),
    error: nonEmptyString(src.error) ?? nonEmptyString(src.errorMessage) ?? nonEmptyString(progress.error),
    usage: isPlainObject(src.usage) ? src.usage : null,
    model: nonEmptyString(src.model) ?? nonEmptyString(progress.model),
    cwd: nonEmptyString(src.cwd),
    startedAt: isNum(src.startedAt) ? src.startedAt : null,
    endedAt: isNum(src.endedAt) ? src.endedAt : null,
  };
}

export function subagentTitle(norm) {
  if (norm.sessionName) return truncate(norm.sessionName.replace(/\s+/g, " "), 100);
  const excerpt = norm.task.replace(/\s+/g, " ").trim();
  return excerpt ? `${norm.agent}: ${truncate(excerpt, 80)}` : norm.agent;
}

export function projectSubagentMessages(result, ctx = {}) {
  const norm = normalizeSubagentResult(result, ctx.fallbackTask ?? "");
  const context = isPlainObject(ctx) ? { ...ctx } : {};
  let messages = norm.messages;
  if (messages.length === 0) {
    // pi-subagents compactado: sem messages. Mostra o que é real —
    // tarefa, ferramentas executadas, saída recente (running) e o
    // resultado final/erro — sem inventar transcript.
    messages = [];
    if (norm.task) messages.push({ role: "user", content: norm.task, timestamp: 0 });
    const tools = norm.toolCalls.length ? norm.toolCalls : norm.recentTools;
    if (tools.length) {
      messages.push({
        role: "assistant",
        content: [{ type: "text", text: `Ferramentas executadas pelo subagente:\n${tools.map((t) => `- ${t}`).join("\n")}` }],
        timestamp: 0,
      });
    }
    if ((norm.status === "running" || norm.status === "pending") && norm.recentOutput.length) {
      messages.push({
        role: "assistant",
        content: [{ type: "text", text: norm.recentOutput.join("\n") }],
        timestamp: 0,
      });
    }
    if (norm.finalOutput) {
      messages.push({ role: "assistant", content: [{ type: "text", text: norm.finalOutput }], timestamp: 0 });
    } else if (norm.error && norm.status !== "running" && norm.status !== "pending") {
      messages.push({ role: "assistant", content: [{ type: "text", text: `Erro do subagente: ${norm.error}` }], timestamp: 0 });
    }
  } else {
    const hasUser = messages.some((m) => m.role === "user");
    if (!hasUser && norm.task) {
      messages = [{ role: "user", content: norm.task, timestamp: 0 }, ...messages];
    }
  }
  const entries = messages.map((message) => ({
    type: "message",
    timestamp: isNum(message.timestamp) && message.timestamp > 0 ? new Date(message.timestamp).toISOString() : undefined,
    message,
  }));
  const seed = `${norm.agent}|${norm.task}|${JSON.stringify(messages[0] ?? null)}`;
  const hash = sha256Hex(seed).slice(0, 12);
  context.idForEntry = (_entry, index) => `msg_sub_${hash}_${index}`;
  if (context.busy === undefined) {
    context.busy = norm.status === "running" || norm.status === "pending";
  }
  return projectMessages(entries, context);
}
