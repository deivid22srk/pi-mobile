#!/usr/bin/env node
// fake-pi.mjs — Pi falso determinístico que imita `pi --mode rpc` (Pi 1.12.0).
//
// Zero dependências, Node ESM. Fala JSONL (framing só-LF) em stdin/stdout,
// persiste sessões no formato real do Pi (header v3 + entries id/parentId)
// e responde de forma determinística guiada por marcadores no texto do
// prompt (ver README.md). NÃO executa ferramentas de verdade: bash/edit/
// subagent são simulados com os mesmos shapes de evento/details do Pi real.
//
// Referência de shapes: PI-PROTOCOL.md §2 (RPC), §3.2 (arquivo de sessão),
// §4.2 (details do subagent).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write("1.12.0-fake\n");
  process.exit(0);
}
if (argv.includes("--help") || argv.includes("-h")) {
  process.stdout.write(
    "pi (fake) — imita `pi --mode rpc` para testes da ponte Pi Mobile.\n",
  );
  process.exit(0);
}

const args = {
  mode: null,
  session: null,
  sessionId: null,
  sessionDir: null,
  agentDir: null,
  extensions: [],
  model: null,
  provider: null,
  thinking: null,
  name: null,
  approve: null,
  noSession: false,
  fork: null,
};
const VALUE_FLAGS = {
  "--mode": "mode",
  "--session": "session",
  "--session-id": "sessionId",
  "--session-dir": "sessionDir",
  "--agent-dir": "agentDir",
  "--model": "model",
  "--provider": "provider",
  "--thinking": "thinking",
  "--name": "name",
  "-n": "name",
  "--fork": "fork",
};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--extension" || a === "-e") {
    if (i + 1 < argv.length) args.extensions.push(argv[++i]);
  } else if (a in VALUE_FLAGS) {
    if (i + 1 < argv.length) args[VALUE_FLAGS[a]] = argv[++i];
  } else if (a === "--approve" || a === "-a") args.approve = true;
  else if (a === "--no-approve" || a === "-na") args.approve = false;
  else if (a === "--no-session") args.noSession = true;
  // qualquer outra flag é aceita e ignorada (tolerância com a CLI real)
}

// ---------------------------------------------------------------------------
// Constantes / env
// ---------------------------------------------------------------------------

const NO_MODELS = process.env.FAKE_PI_NO_MODELS === "1";
const DELAY_MS = (() => {
  const n = Number.parseInt(process.env.FAKE_PI_DELAY_MS ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : 400;
})();
const LOG_PATH = process.env.FAKE_PI_LOG || null;
// FAKE_PI_GOAL=1: imita o pi-goal-x (comandos goal/goal-pause/... de
// extensão). FAKE_PI_GOAL_FILE aponta o active_goal_*.md que pause/resume
// reescrevem e clear apaga (+ entry pi-goal-focus null), como o real.
// Clear pede ctx.ui.confirm e só apaga/desfoca após a resposta; clear de
// goal complete é só notify (o pi-goal-x desfocou no load, sem appendar
// foco null) — quem desfoca de verdade é o goal-unfocus.
const GOAL_ENABLED = process.env.FAKE_PI_GOAL === "1";
const GOAL_FILE = process.env.FAKE_PI_GOAL_FILE || null;
const GOAL_COMMANDS = ["goal", "goal-pause", "goal-resume", "goal-clear", "goal-unfocus"];

const FAKE_MODEL = {
  id: "fake-1",
  name: "Fake One",
  provider: "fake",
  api: "openai-completions",
  baseUrl: "http://127.0.0.1",
  reasoning: true,
  input: ["text", "image"],
  contextWindow: 128000,
  maxTokens: 8192,
  cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
};
const ALL_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
const DEFAULT_TEXT = "Olá do Pi falso.";
const DEFAULT_CHUNKS = ["Olá ", "do Pi ", "falso."];

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------

const agentDir =
  args.agentDir ||
  process.env.PI_CODING_AGENT_DIR ||
  path.join(os.homedir(), ".pi", "agent");
const sessionDir =
  args.sessionDir ||
  process.env.PI_CODING_AGENT_SESSION_DIR ||
  path.join(agentDir, "sessions");

const S = {
  cwd: process.cwd(),
  sessionId: null,
  sessionFile: null, // null = --no-session
  sessionName: undefined,
  entries: [], // todas as entries (sem header), ordem de append
  leafId: null,
  entryCounter: 0,
  model: null,
  thinkingLevel: "medium",
  steeringMode: "all",
  followUpMode: "one-at-a-time",
  autoCompactionEnabled: true,
  autoRetryEnabled: true,
  streaming: false,
  compacting: false,
  queues: { steering: [], followUp: [] },
  currentRun: null, // {aborted, sleepResolvers:Set}
  loopPromise: null,
  pendingUI: new Map(), // id -> resolve(responseObj)
  stdinClosed: false,
  toolCallCounter: 0,
  uiCounter: 0,
  extensions: args.extensions,
  approve: args.approve,
};

function initialModel() {
  if (NO_MODELS) return null;
  if (args.model || args.provider) {
    const id = args.model || FAKE_MODEL.id;
    const provider = args.provider || FAKE_MODEL.provider;
    if (id === FAKE_MODEL.id && provider === FAKE_MODEL.provider)
      return { ...FAKE_MODEL };
    // Tolera ser spawnado com provider/modelo de outra config (ex.: o
    // models.json do mock): adota o id/provider pedidos com o template fake.
    return { ...FAKE_MODEL, id, name: id, provider };
  }
  return { ...FAKE_MODEL };
}
S.model = initialModel();
if (args.thinking && ALL_THINKING_LEVELS.includes(args.thinking))
  S.thinkingLevel = args.thinking;
if (args.name) S.sessionName = args.name;

function availableModels() {
  if (NO_MODELS) return [];
  const models = [{ ...FAKE_MODEL, cost: { ...FAKE_MODEL.cost } }];
  // Como o Pi real: providers do models.json do agent dir entram no catálogo.
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(args.agentDir, "models.json"), "utf8"));
    for (const [provider, def] of Object.entries(doc.providers ?? {})) {
      for (const m of def.models ?? []) {
        models.push({ id: m.id, name: m.name ?? m.id, provider, api: def.api, input: ["text"], cost: m.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
      }
    }
  } catch { /* sem models.json: só o fake */ }
  return models;
}
function availableThinkingLevels() {
  return S.model?.reasoning
    ? ["off", "minimal", "low", "medium", "high"]
    : ["off"];
}

// ---------------------------------------------------------------------------
// IO de protocolo
// ---------------------------------------------------------------------------

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
function respond(cmd, success, data, error) {
  const r = { type: "response", command: cmd.type, success };
  if (cmd.id !== undefined) r.id = cmd.id;
  if (success && data !== undefined) r.data = data;
  if (!success) r.error = error ?? "error";
  emit(r);
}
function logCommand(rawLine, parsed) {
  if (!LOG_PATH) return;
  try {
    const line = parsed ? rawLine : JSON.stringify({ unparsed: rawLine });
    fs.appendFileSync(LOG_PATH, line + "\n");
  } catch {
    // log é só para asserts; nunca derruba o fake
  }
}

// ---------------------------------------------------------------------------
// Sessão em disco (formato real: header v3 + entries id/parentId)
// ---------------------------------------------------------------------------

function encodeCwd(cwd) {
  const stripped = cwd.replace(/^[/\\]+/, "");
  return "--" + stripped.replace(/[/\\:]/g, "-") + "--";
}
function isoNow() {
  return new Date().toISOString();
}
function nextEntryId() {
  const existing = new Set(S.entries.map((e) => e.id));
  let id;
  do {
    S.entryCounter += 1;
    id = S.entryCounter.toString(16).padStart(8, "0");
  } while (existing.has(id));
  return id;
}

function appendEntry(type, fields) {
  const entry = {
    type,
    id: nextEntryId(),
    parentId: S.leafId,
    timestamp: isoNow(),
    ...fields,
  };
  S.entries.push(entry);
  S.leafId = entry.id;
  if (S.sessionFile) fs.appendFileSync(S.sessionFile, JSON.stringify(entry) + "\n");
  return entry;
}
function appendMessage(message) {
  return appendEntry("message", { message });
}

/** Entries da branch ativa (leaf -> raiz, invertido). */
function branchEntries() {
  const byId = new Map(S.entries.map((e) => [e.id, e]));
  const chain = [];
  let cur = S.leafId ? byId.get(S.leafId) : null;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : null;
  }
  return chain.reverse();
}
function branchMessages() {
  return branchEntries()
    .filter((e) => e.type === "message")
    .map((e) => e.message);
}

function createSession({ id, parentSession, copyEntries = [] } = {}) {
  S.sessionId = id || crypto.randomUUID();
  S.entries = [];
  S.leafId = null;
  S.entryCounter = 0;
  if (args.noSession) {
    S.sessionFile = null;
  } else {
    const dir = path.join(sessionDir, encodeCwd(S.cwd));
    fs.mkdirSync(dir, { recursive: true });
    const ts = isoNow().replace(/[:.]/g, "-");
    S.sessionFile = path.join(dir, `${ts}_${S.sessionId}.jsonl`);
    const header = {
      type: "session",
      version: 3,
      id: S.sessionId,
      timestamp: isoNow(),
      cwd: S.cwd,
    };
    if (parentSession) header.parentSession = parentSession;
    fs.writeFileSync(S.sessionFile, JSON.stringify(header) + "\n");
  }
  for (const e of copyEntries) {
    S.entries.push(e);
    S.leafId = e.id;
    const n = Number.parseInt(e.id, 16);
    if (Number.isFinite(n) && n > S.entryCounter) S.entryCounter = n;
    if (S.sessionFile) fs.appendFileSync(S.sessionFile, JSON.stringify(e) + "\n");
  }
}

function loadSessionFile(file) {
  const lines = fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "");
  if (lines.length === 0) throw new Error(`Empty session file: ${file}`);
  const header = JSON.parse(lines[0]);
  S.sessionId = header.id;
  S.cwd = header.cwd || S.cwd;
  S.sessionFile = args.noSession ? null : file;
  S.entries = lines.slice(1).map((l) => JSON.parse(l));
  S.leafId = S.entries.length ? S.entries[S.entries.length - 1].id : null;
  S.entryCounter = 0;
  S.sessionName = undefined;
  for (const e of S.entries) {
    const n = Number.parseInt(e.id, 16);
    if (Number.isFinite(n) && n > S.entryCounter) S.entryCounter = n;
    if (e.type === "session_info") S.sessionName = e.name || undefined;
    if (e.type === "thinking_level_change") S.thinkingLevel = e.thinkingLevel;
    if (e.type === "model_change" && !NO_MODELS) {
      S.model =
        e.provider === FAKE_MODEL.provider && e.modelId === FAKE_MODEL.id
          ? { ...FAKE_MODEL }
          : { ...FAKE_MODEL, id: e.modelId, name: e.modelId, provider: e.provider };
    }
  }
  return header;
}

function findSessionFileById(id) {
  if (!fs.existsSync(sessionDir)) return null;
  for (const sub of fs.readdirSync(sessionDir)) {
    const dir = path.join(sessionDir, sub);
    let files;
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (f.endsWith(".jsonl") && f.includes(id)) return path.join(dir, f);
    }
  }
  return null;
}

function idFromSessionPath(p) {
  const base = path.basename(p, ".jsonl");
  const idx = base.indexOf("_");
  return idx >= 0 ? base.slice(idx + 1) : null;
}

// Inicialização da sessão a partir dos args.
(function initSession() {
  if (args.fork) {
    // --fork <path|id>: nova sessão no cwd atual copiando a branch da origem.
    const src =
      fs.existsSync(args.fork) ? args.fork : findSessionFileById(args.fork);
    if (src) {
      const keepCwd = S.cwd;
      loadSessionFile(src);
      const copied = branchEntries();
      S.cwd = keepCwd;
      createSession({ parentSession: src, copyEntries: copied });
    } else {
      createSession({});
    }
  } else if (args.session) {
    if (fs.existsSync(args.session)) {
      loadSessionFile(args.session);
    } else {
      const byId = !args.session.includes("/") && !args.session.endsWith(".jsonl")
        ? findSessionFileById(args.session)
        : null;
      if (byId) loadSessionFile(byId);
      else createSession({ id: args.sessionId || idFromSessionPath(args.session) || undefined });
    }
  } else if (args.sessionId) {
    const existing = findSessionFileById(args.sessionId);
    if (existing) loadSessionFile(existing);
    else createSession({ id: args.sessionId });
  } else {
    createSession({});
  }
  if (args.name) {
    S.sessionName = args.name;
    appendEntry("session_info", { name: args.name });
  }
})();

// ---------------------------------------------------------------------------
// Mensagens / usage
// ---------------------------------------------------------------------------

function zeroUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}
function fakeUsage(input = 10, output = 5) {
  const c = (S.model || FAKE_MODEL).cost;
  const cost = {
    input: (input * c.input) / 1e6,
    output: (output * c.output) / 1e6,
    cacheRead: 0,
    cacheWrite: 0,
  };
  cost.total = cost.input + cost.output;
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost,
  };
}
function assistantBase(content, stopReason, extra = {}) {
  return {
    role: "assistant",
    content,
    api: S.model?.api || "openai-completions",
    provider: S.model?.provider || "unknown",
    model: S.model?.id || "unknown",
    usage: fakeUsage(),
    stopReason,
    timestamp: Date.now(),
    ...extra,
  };
}
function textOfUserMessage(msg) {
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content))
    return msg.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");
  return "";
}
function chunkText(text) {
  if (text === DEFAULT_TEXT) return [...DEFAULT_CHUNKS];
  if (text.length <= 3) return [text];
  let a = Math.floor(text.length / 3);
  let b = Math.floor((2 * text.length) / 3);
  while (a < text.length && text[a - 1] !== " ") a++;
  while (b < text.length && text[b - 1] !== " ") b++;
  if (a >= b || b >= text.length) {
    a = Math.floor(text.length / 3);
    b = Math.floor((2 * text.length) / 3);
  }
  return [text.slice(0, a), text.slice(a, b), text.slice(b)].filter(
    (c) => c !== "",
  );
}

// ---------------------------------------------------------------------------
// Extension UI
// ---------------------------------------------------------------------------

function uiRequest(method, fields, { wait = true } = {}) {
  S.uiCounter += 1;
  const id = `ui-${S.uiCounter}`;
  emit({ type: "extension_ui_request", id, method, ...fields });
  if (!wait) return Promise.resolve({ cancelled: true });
  return new Promise((resolve) => S.pendingUI.set(id, resolve));
}
function cancelPendingUI() {
  for (const resolve of S.pendingUI.values()) resolve({ cancelled: true });
  S.pendingUI.clear();
}

// ---------------------------------------------------------------------------
// Motor de run (prompt determinístico por marcadores)
// ---------------------------------------------------------------------------

function sleepAbortable(ms) {
  if (!S.currentRun || S.currentRun.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const run = S.currentRun;
    const timer = setTimeout(() => {
      run.sleepResolvers.delete(wake);
      resolve(true);
    }, ms);
    const wake = () => {
      clearTimeout(timer);
      resolve(false);
    };
    run.sleepResolvers.add(wake);
  });
}

/** Streama um assistant só-texto. Retorna a mensagem final persistida. */
async function streamAssistantText(finalText, { slow = false } = {}) {
  const partial = assistantBase([], "pending", { usage: zeroUsage() });
  emit({ type: "message_start", message: partial });
  emit({
    type: "message_update",
    usage: zeroUsage(),
    assistantMessageEvent: { type: "text_start", contentIndex: 0 },
  });
  let acc = "";
  const chunks = chunkText(finalText);
  for (let i = 0; i < chunks.length; i++) {
    if (slow && i > 0) {
      const ok = await sleepAbortable(DELAY_MS);
      if (!ok) break;
    }
    if (S.currentRun?.aborted) break;
    acc += chunks[i];
    emit({
      type: "message_update",
      usage: zeroUsage(),
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: chunks[i],
      },
    });
  }
  const aborted = Boolean(S.currentRun?.aborted) && acc !== finalText;
  const usage = aborted ? fakeUsage(10, 2) : fakeUsage();
  emit({
    type: "message_update",
    usage,
    assistantMessageEvent: { type: "text_end", contentIndex: 0, content: acc },
  });
  const message = assistantBase(
    acc === "" ? [] : [{ type: "text", text: acc }],
    aborted ? "aborted" : "stop",
    aborted ? { usage, errorMessage: "Aborted" } : { usage },
  );
  appendMessage(message);
  emit({ type: "message_end", message });
  return message;
}

function subagentMessages(agent, task, phase) {
  const user = { role: "user", content: `Task: ${task}`, timestamp: Date.now() };
  const inner = (content, stopReason = "stop") => ({
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "fake",
    model: "fake-1",
    usage: fakeUsage(20, 10),
    stopReason,
    timestamp: Date.now(),
  });
  if (phase === "running") {
    const progress =
      agent === "scout" ? "Investigando X..." : "Trabalhando em Y...";
    return [user, inner([{ type: "text", text: progress }])];
  }
  const finalText =
    agent === "scout"
      ? "Investigação pronta: X encontrado."
      : "Implementação pronta: Y feito.";
  const callId = `call_sub_${agent}`;
  return [
    user,
    inner([
      {
        type: "toolCall",
        id: callId,
        name: "bash",
        arguments: { command: "echo interno" },
      },
    ], "toolUse"),
    {
      role: "toolResult",
      toolCallId: callId,
      toolName: "bash",
      content: [{ type: "text", text: "interno\n" }],
      isError: false,
      timestamp: Date.now(),
    },
    inner([{ type: "text", text: finalText }]),
  ];
}

function subagentDetails(mode, phase, startedAt) {
  const specs =
    mode === "parallel"
      ? [
          { agent: "scout", task: "investigar X" },
          { agent: "worker", task: "implementar Y" },
        ]
      : [{ agent: "scout", task: "investigar X" }];
  return {
    mode,
    isError: false,
    results: specs.map(({ agent, task }) => {
      const done = phase === "completed";
      const result = {
        agent,
        agentSource: "bundled",
        task,
        status: done ? "completed" : "running",
        exitCode: done ? 0 : null,
        messages: subagentMessages(agent, task, phase),
        stderr: "",
        usage: {
          input: 20,
          output: done ? 10 : 5,
          cacheRead: 0,
          cacheWrite: 0,
          cost: 0.00004,
          contextTokens: 30,
          turns: done ? 2 : 1,
        },
        model: "fake/fake-1",
        startedAt,
        endedAt: done ? Date.now() : null,
      };
      if (done) result.stopReason = "stop";
      return result;
    }),
  };
}

/**
 * Texto intermediário + tool call na MESMA mensagem assistant, duas vezes,
 * depois texto final (o padrão real "falo, trabalho, falo, trabalho").
 * content = [text, toolCall]; eventos text_* contentIndex 0 e
 * toolcall_* contentIndex 1, como o Pi real emite.
 */
async function runInterleavedFlow() {
  const generated = [];
  const steps = [
    { text: "Primeiro vou verificar o estado.", command: "echo um", output: "um\n" },
    { text: "Agora vou conferir de novo.", command: "echo dois", output: "dois\n" },
  ];
  for (const step of steps) {
    S.toolCallCounter += 1;
    const toolCallId = `call_${S.toolCallCounter}`;
    const toolCall = {
      type: "toolCall",
      id: toolCallId,
      name: "bash",
      arguments: { command: step.command },
    };
    const partial = assistantBase([], "pending", { usage: zeroUsage() });
    emit({ type: "message_start", message: partial });
    emit({
      type: "message_update",
      usage: zeroUsage(),
      assistantMessageEvent: { type: "text_start", contentIndex: 0 },
    });
    for (const chunk of chunkText(step.text)) {
      emit({
        type: "message_update",
        usage: zeroUsage(),
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: chunk },
      });
    }
    emit({
      type: "message_update",
      usage: zeroUsage(),
      assistantMessageEvent: { type: "text_end", contentIndex: 0, content: step.text },
    });
    emit({
      type: "message_update",
      usage: zeroUsage(),
      assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, id: toolCallId, toolName: "bash" },
    });
    emit({
      type: "message_update",
      usage: fakeUsage(),
      assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall },
    });
    const turn = assistantBase([{ type: "text", text: step.text }, toolCall], "toolUse");
    appendMessage(turn);
    generated.push(turn);
    emit({ type: "message_end", message: turn });

    emit({ type: "tool_execution_start", toolCallId, toolName: "bash", args: toolCall.arguments });
    const result = { content: [{ type: "text", text: step.output }], details: {} };
    emit({
      type: "tool_execution_end",
      toolCallId,
      toolName: "bash",
      result,
      isError: false,
      durationMs: 1,
    });
    const toolResult = {
      role: "toolResult",
      toolCallId,
      toolName: "bash",
      content: result.content,
      details: {},
      isError: false,
      timestamp: Date.now(),
    };
    appendMessage(toolResult);
    generated.push(toolResult);
    emit({ type: "message_start", message: toolResult });
    emit({ type: "message_end", message: toolResult });
    emit({ type: "turn_end", message: turn, toolResults: [toolResult] });
    emit({ type: "turn_start" });
  }
  const final = await streamAssistantText("Pronto, terminei.");
  emit({ type: "turn_end", message: final, toolResults: [] });
  generated.push(final);
  return generated;
}

/** Um turno com tool call + resultado, depois turno final de texto. */
async function runToolFlow({ toolName, toolArgs, updates, result, finalText, slow }) {
  S.toolCallCounter += 1;
  const toolCallId = `call_${S.toolCallCounter}`;
  const toolCall = {
    type: "toolCall",
    id: toolCallId,
    name: toolName,
    arguments: toolArgs,
  };
  const partial = assistantBase([], "pending", { usage: zeroUsage() });
  emit({ type: "message_start", message: partial });
  emit({
    type: "message_update",
    usage: zeroUsage(),
    assistantMessageEvent: {
      type: "toolcall_start",
      contentIndex: 0,
      id: toolCallId,
      toolName,
    },
  });
  const argsJson = JSON.stringify(toolArgs);
  const mid = Math.ceil(argsJson.length / 2);
  for (const delta of [argsJson.slice(0, mid), argsJson.slice(mid)]) {
    if (delta === "") continue;
    emit({
      type: "message_update",
      usage: zeroUsage(),
      assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta },
    });
  }
  emit({
    type: "message_update",
    usage: fakeUsage(),
    assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall },
  });
  const turn1 = assistantBase([toolCall], "toolUse");
  appendMessage(turn1);
  emit({ type: "message_end", message: turn1 });

  emit({ type: "tool_execution_start", toolCallId, toolName, args: toolArgs });
  for (const partialResult of updates) {
    emit({
      type: "tool_execution_update",
      toolCallId,
      toolName,
      args: toolArgs,
      partialResult,
    });
  }
  if (slow) await sleepAbortable(DELAY_MS);
  emit({
    type: "tool_execution_end",
    toolCallId,
    toolName,
    result,
    isError: false,
    durationMs: 1,
  });
  const toolResult = {
    role: "toolResult",
    toolCallId,
    toolName,
    content: result.content,
    ...(result.details !== undefined ? { details: result.details } : {}),
    isError: false,
    timestamp: Date.now(),
  };
  appendMessage(toolResult);
  emit({ type: "message_start", message: toolResult });
  emit({ type: "message_end", message: toolResult });
  emit({ type: "turn_end", message: turn1, toolResults: [toolResult] });

  emit({ type: "turn_start" });
  const final = await streamAssistantText(finalText, { slow });
  emit({ type: "turn_end", message: final, toolResults: [] });
  return [turn1, toolResult, final];
}

async function runOnce(item) {
  const text = item.expandedText;
  const slow = text.includes("SLOW");
  const images = item.images || [];
  const generated = [];

  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  const userMessage =
    images.length > 0
      ? {
          role: "user",
          content: [
            { type: "text", text },
            ...images.map((img) => ({
              type: "image",
              data: img.data,
              mimeType: img.mimeType,
            })),
          ],
          timestamp: Date.now(),
        }
      : { role: "user", content: text, timestamp: Date.now() };
  appendMessage(userMessage);
  generated.push(userMessage);
  emit({ type: "message_start", message: userMessage });
  emit({ type: "message_end", message: userMessage });

  const withImages = (t) =>
    images.length > 0 ? `${t} recebi ${images.length} imagem(ns)` : t;

  if (text.includes("NOTIFY")) {
    await uiRequest("notify", { message: "Aviso falso", notifyType: "info" }, { wait: false });
    await uiRequest("setStatus", { statusKey: "fake", statusText: "trabalhando" }, { wait: false });
    await uiRequest(
      "setWidget",
      { widgetKey: "fake", widgetLines: ["linha 1", "linha 2"], widgetPlacement: "aboveEditor" },
      { wait: false },
    );
    await uiRequest("setTitle", { title: "Pi falso" }, { wait: false });
    await uiRequest("set_editor_text", { text: "texto do editor" }, { wait: false });
  }

  let assistantMessages;
  if (text.includes("ASK_CONFIRM")) {
    const resp = await uiRequest("confirm", {
      title: "Permitir bash?",
      message: "echo oi",
    });
    const finalText = withImages(resp.confirmed ? "confirmado" : "negado");
    const m = await streamAssistantText(finalText, { slow });
    emit({ type: "turn_end", message: m, toolResults: [] });
    assistantMessages = [m];
  } else if (text.includes("ASK_SELECT")) {
    const resp = await uiRequest("select", {
      title: "Escolha uma cor",
      options: ["Azul", "Verde"],
    });
    const finalText = withImages(
      resp.cancelled || resp.value === undefined
        ? "cancelado"
        : `Você escolheu: ${resp.value}`,
    );
    const m = await streamAssistantText(finalText, { slow });
    emit({ type: "turn_end", message: m, toolResults: [] });
    assistantMessages = [m];
  } else if (text.includes("ASK_INPUT")) {
    const resp = await uiRequest("input", {
      title: "Digite algo",
      placeholder: "seu texto aqui",
    });
    const finalText = withImages(
      resp.cancelled || resp.value === undefined
        ? "cancelado"
        : `Você digitou: ${resp.value}`,
    );
    const m = await streamAssistantText(finalText, { slow });
    emit({ type: "turn_end", message: m, toolResults: [] });
    assistantMessages = [m];
  } else if (text.includes("ASK_EDITOR")) {
    const resp = await uiRequest("editor", {
      title: "Edite o texto",
      prefill: "texto inicial",
    });
    const finalText = withImages(
      resp.cancelled || resp.value === undefined
        ? "cancelado"
        : `Editor: ${resp.value}`,
    );
    const m = await streamAssistantText(finalText, { slow });
    emit({ type: "turn_end", message: m, toolResults: [] });
    assistantMessages = [m];
  } else if (text.includes("FAIL")) {
    const partial = assistantBase([], "pending", { usage: zeroUsage() });
    emit({ type: "message_start", message: partial });
    const m = assistantBase([], "error", {
      usage: zeroUsage(),
      errorMessage: "provider exploded",
    });
    appendMessage(m);
    emit({ type: "message_end", message: m });
    emit({ type: "turn_end", message: m, toolResults: [] });
    assistantMessages = [m];
  } else if (text.includes("SUBAGENT_PARALLEL") || text.includes("USE_SUBAGENT")) {
    const parallel = text.includes("SUBAGENT_PARALLEL");
    const mode = parallel ? "parallel" : "single";
    const startedAt = Date.now();
    const toolArgs = parallel
      ? {
          tasks: [
            { agent: "scout", task: "investigar X" },
            { agent: "worker", task: "implementar Y" },
          ],
        }
      : { agent: "scout", task: "investigar X" };
    const finalInner = parallel
      ? "Investigação pronta: X encontrado.\n\nImplementação pronta: Y feito."
      : "Investigação pronta: X encontrado.";
    const completedDetails = subagentDetails(mode, "completed", startedAt);
    assistantMessages = await runToolFlow({
      toolName: "subagent",
      toolArgs,
      updates: [
        {
          content: [{ type: "text", text: "(running...)" }],
          details: subagentDetails(mode, "running", startedAt),
        },
        {
          content: [{ type: "text", text: finalInner }],
          details: completedDetails,
        },
      ],
      result: {
        content: [{ type: "text", text: finalInner }],
        details: completedDetails,
      },
      finalText: withImages(
        parallel ? "Subagentes concluíram." : "Subagente concluiu: investigação pronta.",
      ),
      slow,
    });
  } else if (text.includes("USE_EDIT")) {
    assistantMessages = await runToolFlow({
      toolName: "edit",
      toolArgs: {
        path: "a.txt",
        edits: [{ oldText: "velho", newText: "novo" }],
      },
      updates: [],
      result: {
        content: [{ type: "text", text: "Editado a.txt: velho -> novo" }],
        details: {
          diff: "--- a.txt\n-velho\n+novo",
          patch: "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-velho\n+novo\n",
          firstChangedLine: 1,
        },
      },
      finalText: withImages("Editei a.txt."),
      slow,
    });
  } else if (text.includes("INTERLEAVED")) {
    assistantMessages = await runInterleavedFlow();
  } else if (text.includes("USE_TOOL")) {
    assistantMessages = await runToolFlow({
      toolName: "bash",
      toolArgs: { command: "echo oi" },
      updates: [{ content: [{ type: "text", text: "oi\n" }], details: {} }],
      result: { content: [{ type: "text", text: "oi\n" }], details: {} },
      finalText: withImages("Resultado: oi"),
      slow,
    });
  } else {
    const base = item.expandedFromSlash ? `Eco: ${text}` : DEFAULT_TEXT;
    const m = await streamAssistantText(withImages(base), { slow });
    emit({ type: "turn_end", message: m, toolResults: [] });
    assistantMessages = [m];
  }

  generated.push(...assistantMessages);
  const aborted = assistantMessages.some((m) => m.stopReason === "aborted");
  emit({ type: "agent_end", messages: generated, willRetry: false });
  return { aborted };
}

function emitQueueUpdate() {
  emit({
    type: "queue_update",
    steering: S.queues.steering.map((i) => i.text),
    followUp: S.queues.followUp.map((i) => i.text),
  });
}
function pendingCount() {
  return S.queues.steering.length + S.queues.followUp.length;
}

/** Roda item + fila (steer antes de followUp) até esvaziar; emite settled. */
function startLoop(firstItem) {
  S.streaming = true;
  S.loopPromise = (async () => {
    let item = firstItem;
    let lastAborted = false;
    while (item) {
      S.currentRun = { aborted: false, sleepResolvers: new Set() };
      const { aborted } = await runOnce(item);
      lastAborted = aborted;
      S.currentRun = null;
      item = S.queues.steering.shift() || S.queues.followUp.shift() || null;
      if (item) emitQueueUpdate();
    }
    S.streaming = false;
    emit({ type: "agent_settled", aborted: lastAborted });
    if (S.stdinClosed) process.exit(0);
  })();
  return S.loopPromise;
}

// ---------------------------------------------------------------------------
// Slash commands falsos
// ---------------------------------------------------------------------------

const SLASH_COMMANDS = [
  {
    name: "skill:fake-skill",
    description: "Skill falsa para testes",
    source: "skill",
    sourceInfo: {
      path: "/fake/skills/fake-skill/SKILL.md",
      source: "local",
      scope: "user",
      origin: "top-level",
    },
  },
  {
    name: "fake-template",
    description: "Template falso para testes",
    source: "prompt",
    sourceInfo: {
      path: "/fake/prompts/fake-template.md",
      source: "local",
      scope: "user",
      origin: "top-level",
    },
  },
  {
    name: "fake-ext",
    description: "Comando de extensão falso para testes",
    source: "extension",
    sourceInfo: {
      path: "/fake/extensions/fake-ext.ts",
      source: "local",
      scope: "user",
      origin: "top-level",
    },
  },
  ...(GOAL_ENABLED
    ? GOAL_COMMANDS.map((name) => ({
        name,
        description: `Comando ${name} falso (pi-goal-x)`,
        source: "extension",
        sourceInfo: {
          path: "/fake/extensions/pi-goal-x.ts",
          source: "local",
          scope: "user",
          origin: "top-level",
        },
      }))
    : []),
];

/** Classifica a mensagem: extensão (handled), skill/template (expande) ou normal. */
function classifyMessage(message) {
  const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(message.trim());
  if (!m) return { kind: "normal", expandedText: message };
  const [, name, rest = ""] = m;
  if (name === "fake-ext") return { kind: "extension", args: rest };
  if (GOAL_ENABLED && GOAL_COMMANDS.includes(name))
    return { kind: "extension", args: rest, goalCommand: name };
  if (name === "skill:fake-skill")
    return {
      kind: "expanded",
      expandedText: `[skill:fake-skill] ${rest}`.trim(),
    };
  if (name === "fake-template")
    return {
      kind: "expanded",
      expandedText: `[template:fake-template] ${rest}`.trim(),
    };
  return { kind: "normal", expandedText: message };
}

// ---------------------------------------------------------------------------
// Comandos RPC
// ---------------------------------------------------------------------------

function getState() {
  const state = {
    thinkingLevel: S.thinkingLevel,
    isStreaming: S.streaming,
    isCompacting: S.compacting,
    steeringMode: S.steeringMode,
    followUpMode: S.followUpMode,
    sessionId: S.sessionId,
    autoCompactionEnabled: S.autoCompactionEnabled,
    messageCount: branchMessages().length,
    pendingMessageCount: pendingCount(),
  };
  if (S.model) state.model = S.model;
  if (S.sessionFile) state.sessionFile = S.sessionFile;
  if (S.sessionName) state.sessionName = S.sessionName;
  return state;
}

function sessionStats() {
  const messages = branchMessages();
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let cost = 0;
  let userMessages = 0;
  let assistantMessages = 0;
  let toolCalls = 0;
  let toolResults = 0;
  let lastAssistant = null;
  for (const msg of messages) {
    if (msg.role === "user") userMessages++;
    if (msg.role === "assistant") {
      assistantMessages++;
      lastAssistant = msg;
      if (Array.isArray(msg.content))
        toolCalls += msg.content.filter((b) => b.type === "toolCall").length;
    }
    if (msg.role === "toolResult") toolResults++;
    if (msg.usage) {
      tokens.input += msg.usage.input || 0;
      tokens.output += msg.usage.output || 0;
      tokens.cacheRead += msg.usage.cacheRead || 0;
      tokens.cacheWrite += msg.usage.cacheWrite || 0;
      cost += msg.usage.cost?.total || 0;
    }
  }
  tokens.total =
    tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  const stats = {
    sessionId: S.sessionId,
    userMessages,
    assistantMessages,
    toolCalls,
    toolResults,
    totalMessages: messages.length,
    tokens,
    cost,
  };
  if (S.sessionFile) stats.sessionFile = S.sessionFile;
  if (S.model) {
    const ctxTokens = lastAssistant?.usage?.totalTokens ?? 0;
    stats.contextUsage = {
      tokens: ctxTokens,
      contextWindow: S.model.contextWindow,
      percent: (ctxTokens / S.model.contextWindow) * 100,
    };
  }
  return stats;
}

async function handlePromptLike(cmd, kind) {
  // kind: 'prompt' | 'steer' | 'follow_up'
  const message = typeof cmd.message === "string" ? cmd.message : "";
  const classified = classifyMessage(message);
  if (classified.kind === "extension") {
    if (kind !== "prompt") {
      respond(cmd, false, undefined, "Extension commands must be sent via prompt");
      return;
    }
    // Marcadores do /fake-ext p/ testes da ponte: FAIL_FAST erra na hora,
    // FAIL_LATE erra após 700ms (depois do ack curto da ponte) e
    // RELEASE_QUEUE solta um prompt segurado por HOLD_QUEUE.
    if (!classified.goalCommand && classified.args.includes("FAIL_FAST")) {
      respond(cmd, false, undefined, "fake-ext explodiu rápido");
      return;
    }
    if (!classified.goalCommand && classified.args.includes("FAIL_LATE")) {
      await new Promise((r) => setTimeout(r, 700));
      respond(cmd, false, undefined, "fake-ext explodiu tarde");
      return;
    }
    if (!classified.goalCommand && classified.args.includes("RELEASE_QUEUE") && !S.streaming) {
      const next = S.queues.steering.shift() || S.queues.followUp.shift();
      if (next) {
        emitQueueUpdate();
        startLoop(next);
      }
    }
    if (classified.goalCommand && GOAL_FILE) {
      // Efeito em disco do pi-goal-x: pause/resume reescrevem o status do
      // arquivo do pool; clear arquiva (some do pool) e desfoca a sessão,
      // mas só depois do ctx.ui.confirm; unfocus só appenda foco null.
      try {
        if (classified.goalCommand === "goal-unfocus") {
          appendEntry("custom", {
            customType: "pi-goal-focus",
            data: { version: 1, focusedGoalId: null, reason: "unfocused" },
          });
        } else if (classified.goalCommand === "goal-clear") {
          const text = fs.readFileSync(GOAL_FILE, "utf8");
          const status = /"status":\s*"([^"]*)"/.exec(text)?.[1];
          if (status !== "complete") {
            const resp = await uiRequest("confirm", {
              title: "Limpar goal?",
              message: "Arquivar o goal atual e desfocar a sessão?",
            });
            if (resp.confirmed) {
              fs.rmSync(GOAL_FILE, { force: true });
              appendEntry("custom", {
                customType: "pi-goal-focus",
                data: { version: 1, focusedGoalId: null, reason: "cleared" },
              });
            }
          }
          // complete: pi-goal-x já desfocou no load; clear vira notify
          // sem appendar foco null (o trap que prende o painel).
        } else if (classified.goalCommand !== "goal") {
          const status = classified.goalCommand === "goal-pause" ? "paused" : "active";
          const text = fs.readFileSync(GOAL_FILE, "utf8");
          fs.writeFileSync(GOAL_FILE, text.replace(/"status":\s*"[^"]*"/, `"status": "${status}"`));
        }
      } catch { /* fixture de goal ausente: comando vira notify só */ }
    }
    await uiRequest(
      "notify",
      { message: `Comando ${classified.goalCommand ?? "fake-ext"} executado: ${classified.args}`.trim(), notifyType: "info" },
      { wait: false },
    );
    respond(cmd, true, { disposition: "handled" });
    return;
  }
  const item = {
    text: message,
    expandedText: classified.expandedText,
    expandedFromSlash: classified.kind === "expanded",
    images: Array.isArray(cmd.images) ? cmd.images : [],
  };
  // HOLD_QUEUE: steer/follow_up enfileira sem agent_start (como um prompt
  // atrás de um handler de extensão pendente no Pi real); só roda quando
  // /fake-ext RELEASE_QUEUE solta a fila.
  if (!S.streaming && kind !== "prompt" && message.includes("HOLD_QUEUE")) {
    S.queues[kind === "steer" ? "steering" : "followUp"].push(item);
    emitQueueUpdate();
    respond(cmd, true, { disposition: "queued" });
    return;
  }
  if (S.streaming) {
    const behavior =
      kind === "steer"
        ? "steer"
        : kind === "follow_up"
          ? "followUp"
          : cmd.streamingBehavior;
    if (behavior !== "steer" && behavior !== "followUp") {
      respond(
        cmd,
        false,
        undefined,
        "Agent is already streaming; specify streamingBehavior (steer or followUp)",
      );
      return;
    }
    S.queues[behavior === "steer" ? "steering" : "followUp"].push(item);
    emitQueueUpdate();
    respond(cmd, true, { disposition: "queued" });
    return;
  }
  if (kind === "prompt") {
    respond(cmd, true, { disposition: "started" });
    startLoop(item);
  } else {
    // steer/follow_up com agente idle: enfileira e roda em seguida.
    S.queues[kind === "steer" ? "steering" : "followUp"].push(item);
    emitQueueUpdate();
    respond(cmd, true, { disposition: "queued" });
    const next = S.queues.steering.shift() || S.queues.followUp.shift();
    emitQueueUpdate();
    startLoop(next);
  }
}

async function handleCommand(cmd) {
  switch (cmd.type) {
    case "get_state":
      respond(cmd, true, getState());
      return;
    case "get_messages":
      respond(cmd, true, { messages: branchMessages() });
      return;
    case "get_available_models": {
      // Snapshot na chegada do comando (mundo da subida do processo);
      // FAKE_PI_CATALOG_DELAY_MS segura a resposta p/ testar race de cache.
      const models = availableModels();
      const delay = Number.parseInt(process.env.FAKE_PI_CATALOG_DELAY_MS ?? "", 10);
      if (delay > 0) setTimeout(() => respond(cmd, true, { models }), delay);
      else respond(cmd, true, { models });
      return;
    }
    case "set_model": {
      const found = availableModels().find(
        (m) => m.provider === cmd.provider && m.id === cmd.modelId,
      );
      if (!found) {
        respond(
          cmd,
          false,
          undefined,
          `Model not found: ${cmd.provider}/${cmd.modelId}`,
        );
        return;
      }
      S.model = found;
      appendEntry("model_change", { provider: found.provider, modelId: found.id });
      respond(cmd, true, found);
      return;
    }
    case "cycle_model":
      // Só há um modelo falso: como no Pi real, retorna null.
      respond(cmd, true, null);
      return;
    case "set_thinking_level": {
      if (!ALL_THINKING_LEVELS.includes(cmd.level)) {
        respond(cmd, false, undefined, `Invalid thinking level: ${cmd.level}`);
        return;
      }
      S.thinkingLevel = cmd.level;
      appendEntry("thinking_level_change", { thinkingLevel: cmd.level });
      emit({ type: "thinking_level_changed", level: cmd.level });
      respond(cmd, true);
      return;
    }
    case "get_available_thinking_levels":
      respond(cmd, true, { levels: availableThinkingLevels() });
      return;
    case "cycle_thinking_level": {
      const levels = availableThinkingLevels();
      if (levels.length <= 1) {
        respond(cmd, true, null);
        return;
      }
      const idx = levels.indexOf(S.thinkingLevel);
      const next = levels[(idx + 1) % levels.length];
      S.thinkingLevel = next;
      appendEntry("thinking_level_change", { thinkingLevel: next });
      emit({ type: "thinking_level_changed", level: next });
      respond(cmd, true, { level: next });
      return;
    }
    case "prompt":
      await handlePromptLike(cmd, "prompt");
      return;
    case "steer":
      await handlePromptLike(cmd, "steer");
      return;
    case "follow_up":
      await handlePromptLike(cmd, "follow_up");
      return;
    case "abort": {
      if (S.streaming && S.currentRun) {
        S.currentRun.aborted = true;
        for (const wake of S.currentRun.sleepResolvers) wake();
        S.currentRun.sleepResolvers.clear();
        cancelPendingUI();
        // Como no Pi real, a response espera a sessão ficar idle
        // (incluindo mensagens enfileiradas que restarem).
        await S.loopPromise;
      }
      respond(cmd, true);
      return;
    }
    case "clear_queue": {
      const removed = {
        steering: S.queues.steering.map((i) => i.text),
        followUp: S.queues.followUp.map((i) => i.text),
      };
      S.queues = { steering: [], followUp: [] };
      emitQueueUpdate();
      respond(cmd, true, removed);
      return;
    }
    case "compact": {
      S.compacting = true;
      emit({ type: "compaction_start", reason: "manual" });
      const messages = branchMessages();
      const tokensBefore = Math.ceil(JSON.stringify(messages).length / 4);
      const result = {
        summary: "Resumo falso da conversa.",
        firstKeptEntryId: S.leafId,
        tokensBefore,
        estimatedTokensAfter: Math.ceil(tokensBefore / 4),
      };
      appendEntry("compaction", {
        summary: result.summary,
        firstKeptEntryId: result.firstKeptEntryId,
        tokensBefore,
      });
      S.compacting = false;
      emit({
        type: "compaction_end",
        reason: "manual",
        result,
        aborted: false,
        willRetry: false,
      });
      respond(cmd, true, result);
      return;
    }
    case "new_session": {
      S.sessionName = undefined;
      S.queues = { steering: [], followUp: [] };
      createSession({ parentSession: cmd.parentSession || undefined });
      respond(cmd, true, { cancelled: false });
      return;
    }
    case "switch_session": {
      if (!cmd.sessionPath || !fs.existsSync(cmd.sessionPath)) {
        respond(cmd, false, undefined, `Session file not found: ${cmd.sessionPath}`);
        return;
      }
      loadSessionFile(cmd.sessionPath);
      S.queues = { steering: [], followUp: [] };
      respond(cmd, true, { cancelled: false });
      return;
    }
    case "fork": {
      const branch = branchEntries();
      const idx = branch.findIndex((e) => e.id === cmd.entryId);
      const target = idx >= 0 ? branch[idx] : null;
      if (!target || target.type !== "message" || target.message.role !== "user") {
        respond(cmd, false, undefined, `Entry is not a forkable user message: ${cmd.entryId}`);
        return;
      }
      const text = textOfUserMessage(target.message);
      const parentSession = S.sessionFile || undefined;
      S.sessionName = undefined;
      createSession({ parentSession, copyEntries: branch.slice(0, idx) });
      respond(cmd, true, { text, cancelled: false });
      return;
    }
    case "clone": {
      const parentSession = S.sessionFile || undefined;
      const copied = branchEntries();
      S.sessionName = undefined;
      createSession({ parentSession, copyEntries: copied });
      respond(cmd, true, { cancelled: false });
      return;
    }
    case "get_fork_messages": {
      const messages = branchEntries()
        .filter((e) => e.type === "message" && e.message.role === "user")
        .map((e) => ({ entryId: e.id, text: textOfUserMessage(e.message) }));
      respond(cmd, true, { messages });
      return;
    }
    case "get_entries": {
      let entries = S.entries;
      if (cmd.since !== undefined) {
        const idx = S.entries.findIndex((e) => e.id === cmd.since);
        if (idx < 0) {
          respond(cmd, false, undefined, `Entry not found: ${cmd.since}`);
          return;
        }
        entries = S.entries.slice(idx + 1);
      }
      respond(cmd, true, { entries, leafId: S.leafId });
      return;
    }
    case "get_tree": {
      const nodes = new Map(
        S.entries.map((e) => [e.id, { entry: e, children: [] }]),
      );
      const tree = [];
      for (const e of S.entries) {
        const node = nodes.get(e.id);
        const parent = e.parentId ? nodes.get(e.parentId) : null;
        if (parent) parent.children.push(node);
        else tree.push(node);
      }
      respond(cmd, true, { tree, leafId: S.leafId });
      return;
    }
    case "get_last_assistant_text": {
      const assistants = branchMessages().filter((m) => m.role === "assistant");
      const last = assistants[assistants.length - 1];
      const text = last
        ? last.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("")
        : null;
      respond(cmd, true, { text: text === "" ? null : text });
      return;
    }
    case "set_session_name": {
      const name = typeof cmd.name === "string" ? cmd.name.trim() : "";
      S.sessionName = name === "" ? undefined : name;
      appendEntry("session_info", name === "" ? {} : { name });
      emit(
        name === ""
          ? { type: "session_info_changed" }
          : { type: "session_info_changed", name },
      );
      respond(cmd, true);
      return;
    }
    case "get_session_stats":
      respond(cmd, true, sessionStats());
      return;
    case "get_commands":
      respond(cmd, true, { commands: SLASH_COMMANDS });
      return;
    case "bash": {
      const command = typeof cmd.command === "string" ? cmd.command : "";
      const output = `fake bash: ${command}\n`;
      const update = { type: "bash_execution_update", delta: output };
      if (cmd.id !== undefined) update.id = cmd.id;
      emit(update);
      appendMessage({
        role: "bashExecution",
        command,
        output,
        exitCode: 0,
        cancelled: false,
        truncated: false,
        excludeFromContext: Boolean(cmd.excludeFromContext),
        timestamp: Date.now(),
      });
      respond(cmd, true, {
        output,
        exitCode: 0,
        cancelled: false,
        truncated: false,
      });
      return;
    }
    case "abort_bash":
      respond(cmd, true);
      return;
    case "export_html": {
      const out =
        cmd.outputPath ||
        (S.sessionFile
          ? S.sessionFile.replace(/\.jsonl$/, ".html")
          : path.join(S.cwd, "pi-session.html"));
      const esc = (s) =>
        s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const body = branchMessages()
        .map((m) => {
          const text =
            typeof m.content === "string"
              ? m.content
              : Array.isArray(m.content)
                ? m.content
                    .filter((b) => b.type === "text")
                    .map((b) => b.text)
                    .join("\n")
                : m.output || "";
          return `<section><h2>${esc(m.role)}</h2><pre>${esc(text)}</pre></section>`;
        })
        .join("\n");
      fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
      fs.writeFileSync(
        out,
        `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>Pi session ${esc(S.sessionId)}</title></head><body>\n${body}\n</body></html>\n`,
      );
      respond(cmd, true, { path: out });
      return;
    }
    case "set_steering_mode": {
      if (cmd.mode !== "all" && cmd.mode !== "one-at-a-time") {
        respond(cmd, false, undefined, `Invalid steering mode: ${cmd.mode}`);
        return;
      }
      S.steeringMode = cmd.mode;
      respond(cmd, true);
      return;
    }
    case "set_follow_up_mode": {
      if (cmd.mode !== "all" && cmd.mode !== "one-at-a-time") {
        respond(cmd, false, undefined, `Invalid follow-up mode: ${cmd.mode}`);
        return;
      }
      S.followUpMode = cmd.mode;
      respond(cmd, true);
      return;
    }
    case "set_auto_compaction":
      S.autoCompactionEnabled = Boolean(cmd.enabled);
      respond(cmd, true);
      return;
    case "set_auto_retry":
      S.autoRetryEnabled = Boolean(cmd.enabled);
      respond(cmd, true);
      return;
    case "abort_retry":
      respond(cmd, true);
      return;
    case "extension_ui_response": {
      const resolve = S.pendingUI.get(cmd.id);
      if (resolve) {
        S.pendingUI.delete(cmd.id);
        resolve(cmd);
      }
      return; // sem response, como no Pi real
    }
    default:
      respond(cmd, false, undefined, `Unknown command: ${cmd.type}`);
  }
}

// ---------------------------------------------------------------------------
// Loop stdin (framing só-LF; nunca quebra em U+2028/U+2029)
// ---------------------------------------------------------------------------

let buffer = "";
const lineQueue = [];
let processorPromise = null;

async function processLines() {
  while (lineQueue.length > 0) {
    const line = lineQueue.shift();
    let cmd = null;
    try {
      cmd = JSON.parse(line);
    } catch (err) {
      logCommand(line, null);
      emit({
        type: "response",
        command: "parse",
        success: false,
        error: `Failed to parse command: ${err.message}`,
      });
      continue;
    }
    logCommand(line, cmd);
    // Não espera o handler terminar: abort/UI-response/steer precisam fluir
    // durante streaming. Mas cede microtasks para um run sem delay/UI
    // (continuações de runOnce/startLoop) fechar turn_end/agent_end/
    // agent_settled antes do próximo comando — ordem determinística.
    handleCommand(cmd).catch((err) => {
      respond(cmd, false, undefined, String(err?.message || err));
    });
    for (let i = 0; i < 24; i++) await Promise.resolve();
  }
  processorPromise = null;
}
function kickProcessor() {
  if (!processorPromise) processorPromise = processLines();
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    let line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.trim() === "") continue;
    lineQueue.push(line);
  }
  kickProcessor();
});
process.stdin.on("end", async () => {
  // Espera as linhas já recebidas serem despachadas (ex.: a
  // extension_ui_response que veio no mesmo pipe) antes de encerrar.
  while (processorPromise) await processorPromise;
  S.stdinClosed = true;
  cancelPendingUI();
  if (!S.streaming) process.exit(0);
  // streaming: startLoop sai ao assentar (encerramento ordenado)
});
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
