// projection.test.mjs — session-files + projection (fixtures inline).
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  activeEntries,
  encodeSessionDirName,
  parseSessionText,
  scanSessions,
  sessionFileFor,
} from "../src/session-files.mjs";
import {
  THINKING_VARIANTS,
  diffPatchForEdit,
  extractPromptImages,
  filePayloadFromPromptFile,
  projectAgent,
  projectMessages,
  projectModel,
  projectSession,
  normalizeSubagentResult,
  projectSubagentMessages,
  promptFileNotes,
  subagentTitle,
  withDnsHint,
} from "../src/projection.mjs";

const T0 = Date.parse("2026-12-29T10:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const line = (obj) => JSON.stringify(obj);

function sessionText() {
  return [
    line({
      type: "session",
      version: 3,
      id: "ses-abc",
      timestamp: iso(T0),
      cwd: "/home/user/proj",
      parentSession: "/home/user/.pi/agent/sessions/--home-user-proj--/pai.jsonl",
    }),
    line({
      type: "message",
      id: "e1",
      parentId: null,
      timestamp: iso(T0 + 1000),
      message: { role: "system", content: "", timestamp: T0 + 1000 },
    }),
    line({ type: "model_change", id: "e2", parentId: "e1", timestamp: iso(T0 + 2000), provider: "anthropic", modelId: "claude-sonnet-4-5" }),
    line({ type: "thinking_level_change", id: "e3", parentId: "e2", timestamp: iso(T0 + 3000), thinkingLevel: "high" }),
    line({
      type: "message",
      id: "e4",
      parentId: "e3",
      timestamp: iso(T0 + 4000),
      message: {
        role: "user",
        content: [
          { type: "text", text: "corrige o login" },
          { type: "image", data: "AQID", mimeType: "image/png" },
        ],
        timestamp: T0 + 4000,
      },
    }),
    line({
      type: "message",
      id: "e5",
      parentId: "e4",
      timestamp: iso(T0 + 5000),
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "vou olhar o arquivo" },
          { type: "text", text: "Vou corrigir." },
          { type: "toolCall", id: "call_1", name: "edit", arguments: { path: "src/login.ts", edits: [{ oldText: "a", newText: "b" }] } },
        ],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        thinkingLevel: "high",
        usage: { input: 100, output: 50, cacheRead: 10, cacheWrite: 5, reasoning: 20, totalTokens: 165, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } },
        stopReason: "toolUse",
        timestamp: T0 + 5000,
      },
    }),
    line({
      type: "message",
      id: "e6",
      parentId: "e5",
      timestamp: iso(T0 + 6000),
      message: {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "edit",
        content: [{ type: "text", text: "ok" }],
        details: { diff: "--- a\n+++ b", patch: "--- a/src/login.ts\n+++ b/src/login.ts\n@@ -1 +1 @@\n-a\n+b" },
        isError: false,
        timestamp: T0 + 6000,
      },
    }),
    line({ type: "session_info", id: "e7", parentId: "e6", timestamp: iso(T0 + 7000), name: "  Corrigir login  " }),
    "{linha corrompida",
  ].join("\n");
}

test("encodeSessionDirName", () => {
  assert.equal(encodeSessionDirName("/home/user/proj"), "--home-user-proj--");
  assert.equal(encodeSessionDirName("/"), "----");
  assert.equal(encodeSessionDirName("C:\\Users\\proj"), "--C--Users-proj--");
  assert.equal(encodeSessionDirName("/home/user/proj/"), "--home-user-proj---");
});

test("sessionFileFor replica o nome real do Pi", () => {
  const path = sessionFileFor("/sess", "/home/user/proj", "abc-123", T0);
  assert.equal(path, join("/sess", "--home-user-proj--", "2026-12-29T10-00-00-000Z_abc-123.jsonl"));
});

test("parseSessionText: header/parent/nome/modelo/custo/busca", () => {
  const record = parseSessionText(sessionText(), "/x/ses.jsonl", T0 + 9000);
  assert.ok(record);
  assert.equal(record.id, "ses-abc");
  assert.equal(record.cwd, "/home/user/proj");
  assert.equal(record.parentSessionFile, "/home/user/.pi/agent/sessions/--home-user-proj--/pai.jsonl");
  assert.equal(record.createdMs, T0);
  assert.equal(record.name, "Corrigir login");
  assert.equal(record.firstUserText, "corrige o login");
  assert.equal(record.messageCount, 4); // system+user+assistant+toolResult
  assert.deepEqual(record.lastModel, { provider: "anthropic", modelId: "claude-sonnet-4-5", thinkingLevel: "high" });
  assert.equal(record.costTotal, 0.03);
  assert.equal(record.updatedMs, T0 + 9000); // mtime maior que timestamps
  assert.equal(record.mtimeMs, T0 + 9000);
  assert.equal(record.corruptLines, 1);
  assert.match(record.searchText, /Corrigir login/);
  assert.match(record.searchText, /corrige o login/);
});

test("parseSessionText: sem header válido -> null; custo de compaction/usage soma", () => {
  assert.equal(parseSessionText("", "/x.jsonl"), null);
  assert.equal(parseSessionText(line({ type: "message", id: "a" }), "/x.jsonl"), null);
  assert.equal(parseSessionText("não é json", "/x.jsonl"), null);

  const text = [
    line({ type: "session", version: 3, id: "s2", timestamp: iso(T0), cwd: "/p" }),
    line({ type: "compaction", id: "c1", parentId: null, timestamp: iso(T0 + 1), summary: "resumo", firstKeptEntryId: "c1", tokensBefore: 50000, usage: { cost: { total: 0.5 } } }),
    line({ type: "usage", id: "u1", parentId: "c1", timestamp: iso(T0 + 2), kind: "cache_warm", provider: "a", model: "m", usage: { cost: { total: 0.25 } } }),
    line({ type: "branch_summary", id: "b1", parentId: "u1", timestamp: iso(T0 + 3), fromId: "x", summary: "branch", usage: { cost: { total: 0.125 } } }),
  ].join("\n");
  const record = parseSessionText(text, "/x.jsonl");
  assert.equal(record.costTotal, 0.875);
  assert.equal(record.parentSessionFile, null);
  assert.equal(record.name, null);
  assert.equal(record.lastModel, null);
});

test("activeEntries: fork segue a branch do leaf; árvore quebrada degrada", () => {
  const text = [
    line({ type: "session", version: 3, id: "s3", timestamp: iso(T0), cwd: "/p" }),
    line({ type: "message", id: "a", parentId: null, timestamp: iso(T0 + 1), message: { role: "user", content: "um", timestamp: T0 + 1 } }),
    line({ type: "message", id: "b", parentId: "a", timestamp: iso(T0 + 2), message: { role: "assistant", content: [{ type: "text", text: "branch velha" }], timestamp: T0 + 2 } }),
    line({ type: "message", id: "c", parentId: "a", timestamp: iso(T0 + 3), message: { role: "user", content: "branch nova", timestamp: T0 + 3 } }),
  ].join("\n");
  const record = parseSessionText(text, "/x.jsonl");
  assert.deepEqual(activeEntries(record).map((e) => e.id), ["a", "c"]);

  const broken = parseSessionText(
    [
      line({ type: "session", version: 3, id: "s4", timestamp: iso(T0), cwd: "/p" }),
      line({ type: "message", id: "a", parentId: "sumiu", timestamp: iso(T0 + 1), message: { role: "user", content: "x", timestamp: T0 + 1 } }),
    ].join("\n"),
    "/x.jsonl",
  );
  assert.deepEqual(activeEntries(broken).map((e) => e.id), ["a"]); // ordem do arquivo
});

test("scanSessions: varre subdirs e raiz, dedupe por id, dir inexistente vazio", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-sessions-"));
  try {
    await mkdir(join(dir, "--home-user-proj--"), { recursive: true });
    await writeFile(join(dir, "--home-user-proj--", "a.jsonl"), sessionText());
    await writeFile(join(dir, "solto.jsonl"), [
      line({ type: "session", version: 3, id: "solto", timestamp: iso(T0), cwd: "/outro" }),
    ].join("\n"));
    await writeFile(join(dir, "--home-user-proj--", "lixo.jsonl"), "sem header");
    await writeFile(join(dir, "--home-user-proj--", "ignora.txt"), sessionText());

    const map = await scanSessions(dir);
    assert.equal(map.size, 2);
    assert.equal(map.get("ses-abc").cwd, "/home/user/proj");
    assert.ok(map.get("ses-abc").mtimeMs > 0);
    assert.equal(map.skippedInvalid, 1);
    assert.equal(map.skippedLarge, 0);

    const empty = await scanSessions(join(dir, "nao-existe"));
    assert.equal(empty.size, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("projectSession: mínimo válido, omissões, title trim, parentID", () => {
  const minimal = projectSession({ id: "ses_1", cwd: "/work", createdMs: T0, updatedMs: T0 + 5 });
  assert.equal(minimal.id, "ses_1");
  assert.match(minimal.projectID, /^prj_/);
  assert.equal(minimal.time.updated, T0 + 5);
  assert.deepEqual(minimal.location, { directory: "/work" });
  assert.ok(!("title" in minimal));
  assert.ok(!("parentID" in minimal));
  assert.ok(!("model" in minimal));
  assert.ok(!("cost" in minimal));

  const full = projectSession({
    id: "ses_2",
    cwd: "/work",
    title: "  Título  ",
    createdMs: T0,
    updatedMs: T0 + 5,
    parentID: "ses_1",
    model: { id: "m1", providerID: "pi", variant: "high" },
    agent: "build",
    cost: 1.5,
    archivedMs: T0 + 9,
    busyMs: T0 + 1,
    revertMessageID: "msg_1",
  });
  assert.equal(full.title, "Título");
  assert.equal(full.parentID, "ses_1");
  assert.deepEqual(full.model, { id: "m1", providerID: "pi", variant: "high" });
  assert.equal(full.agent, "build");
  assert.equal(full.cost, 1.5);
  assert.equal(full.time.archived, T0 + 9);
  assert.equal(full.time.busy, T0 + 1);
  assert.deepEqual(full.revert, { messageID: "msg_1" });

  // title só espaços some; model incompleto some; updated cai p/ created
  const edge = projectSession({ id: "ses_3", cwd: "/w", title: "   ", createdMs: T0, model: { id: "m" } });
  assert.ok(!("title" in edge));
  assert.ok(!("model" in edge));
  assert.equal(edge.time.updated, T0);
});

test("projectMessages: user texto+imagem, assistant thinking+edit fundido, system fora", () => {
  const record = parseSessionText(sessionText(), "/x.jsonl");
  const messages = projectMessages(activeEntries(record), { sessionID: "ses-abc", idle: true });

  // model_change + user + assistant (system/toolResult/session_info fora)
  assert.deepEqual(messages.map((m) => m.type), ["model-switched", "user", "assistant"]);

  const switched = messages[0];
  assert.equal(switched.id, "msg_e2");
  assert.deepEqual(switched.model, { id: "claude-sonnet-4-5", providerID: "anthropic" });
  assert.ok(!("previous" in switched));

  const user = messages[1];
  assert.equal(user.id, "msg_e4");
  assert.equal(user.text, "corrige o login");
  assert.deepEqual(user.files, [{ data: "AQID", mime: "image/png" }]);

  const assistant = messages[2];
  assert.equal(assistant.id, "msg_e5");
  assert.deepEqual(assistant.model, { id: "claude-sonnet-4-5", providerID: "anthropic", variant: "high" });
  assert.deepEqual(assistant.tokens, { input: 100, output: 50, reasoning: 20, cache: { read: 10, write: 5 } });
  assert.deepEqual(assistant.time, { created: T0 + 5000, completed: T0 + 5000 });
  assert.equal(assistant.content[0].type, "reasoning");
  assert.equal(assistant.content[0].text, "vou olhar o arquivo");
  assert.deepEqual(assistant.content[1], { type: "text", text: "Vou corrigir." });

  const tool = assistant.content[2];
  assert.equal(tool.type, "tool");
  assert.equal(tool.id, "call_1");
  assert.equal(tool.name, "edit");
  assert.equal(tool.state.status, "completed");
  assert.deepEqual(tool.state.input, { path: "src/login.ts", edits: [{ oldText: "a", newText: "b" }] });
  assert.deepEqual(tool.state.content, [{ type: "text", text: "ok" }]);
  assert.deepEqual(tool.state.metadata.files, [
    { file: "src/login.ts", patch: "--- a/src/login.ts\n+++ b/src/login.ts\n@@ -1 +1 @@\n-a\n+b" },
  ]);
});

test("projectMessages: promptMeta ecoa metadata/files/texto e mantém id do cliente", () => {
  const entries = [
    {
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: iso(T0),
      message: { role: "user", content: "texto transformado Attached file: `/tmp/a.kt`", timestamp: T0 },
    },
  ];
  const metadata = { displayText: "olha isso", comments: [], attachments: [{ name: "a.kt", mime: "text/x-kotlin", path: "/tmp/a.kt" }] };
  const messages = projectMessages(entries, {
    sessionID: "s",
    userIdByEntryId: new Map([["u1", "msg_cliente"]]),
    promptMeta: new Map([
      ["msg_cliente", { text: "texto transformado Attached file: `/tmp/a.kt`", metadata, files: [{ data: "AQID", mime: "image/png" }] }],
    ]),
  });
  assert.equal(messages[0].id, "msg_cliente");
  assert.deepEqual(messages[0].metadata, metadata);
  assert.deepEqual(messages[0].files, [{ data: "AQID", mime: "image/png" }]);
});

test("projectMessages: tool erro, tool sem resultado idle/busy, bashExecution", () => {
  const entries = [
    {
      type: "message", id: "a1", parentId: null, timestamp: iso(T0),
      message: {
        role: "assistant", provider: "p", model: "m", stopReason: "toolUse", timestamp: T0,
        content: [
          { type: "toolCall", id: "c_err", name: "bash", arguments: { command: "false" } },
          { type: "toolCall", id: "c_orfao", name: "read", arguments: { path: "x" } },
        ],
      },
    },
    {
      type: "message", id: "t1", parentId: "a1", timestamp: iso(T0 + 1),
      message: { role: "toolResult", toolCallId: "c_err", toolName: "bash", content: [{ type: "text", text: "boom" }], details: { exitCode: 1 }, isError: true, timestamp: T0 + 1 },
    },
    {
      type: "message", id: "b1", parentId: "t1", timestamp: iso(T0 + 2),
      message: { role: "bashExecution", command: "ls", output: "arquivo", exitCode: 2, cancelled: false, truncated: false, timestamp: T0 + 2 },
    },
    {
      type: "message", id: "b2", parentId: "b1", timestamp: iso(T0 + 3),
      message: { role: "bashExecution", command: "sleep 9", output: "", exitCode: null, cancelled: true, truncated: false, timestamp: T0 + 3 },
    },
  ];

  const idle = projectMessages(entries, { sessionID: "s", idle: true });
  const [errTool, orphanTool] = idle[0].content;
  assert.equal(errTool.state.status, "error");
  assert.deepEqual(errTool.state.error, { type: "tool.execution", message: "boom" });
  assert.equal(errTool.state.metadata.exit, 1);
  assert.equal(orphanTool.state.status, "error");
  assert.deepEqual(orphanTool.state.error, { type: "aborted", message: "Tool did not finish" });

  const shell = idle[1];
  assert.deepEqual(shell, {
    id: "msg_b1", type: "shell", shellID: "msg_b1", status: "exited", command: "ls",
    output: { output: "arquivo" }, exit: 2,
  });
  assert.equal(idle[2].status, "killed");
  assert.ok(!("exit" in idle[2]));

  const busy = projectMessages(entries, { sessionID: "s", busy: true });
  assert.equal(busy[0].content[1].state.status, "running");
});

test("projectMessages: compaction, branch_summary, custom display false, assistant error", () => {
  const entries = [
    { type: "compaction", id: "c1", parentId: null, timestamp: iso(T0), summary: "resumo do contexto", firstKeptEntryId: "c1", tokensBefore: 50000, usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } },
    { type: "branch_summary", id: "b1", parentId: "c1", timestamp: iso(T0 + 1), fromId: "x", summary: "explorou outra via" },
    { type: "custom_message", id: "h1", parentId: "b1", timestamp: iso(T0 + 2), customType: "ext", content: "escondido", display: false },
    { type: "custom_message", id: "h2", parentId: "h1", timestamp: iso(T0 + 3), customType: "ext", content: "visível", display: true },
    { type: "custom", id: "h3", parentId: "h2", timestamp: iso(T0 + 4), customType: "ext", data: { n: 1 } },
    { type: "thinking_level_change", id: "h4", parentId: "h3", timestamp: iso(T0 + 5), thinkingLevel: "low" },
    {
      type: "message", id: "a1", parentId: "h4", timestamp: iso(T0 + 6),
      message: { role: "assistant", provider: "p", model: "m", stopReason: "error", errorMessage: "rate limited", content: [], timestamp: T0 + 6 },
    },
    {
      type: "message", id: "a2", parentId: "a1", timestamp: iso(T0 + 7),
      message: { role: "assistant", provider: "p", model: "m", stopReason: "aborted", content: [{ type: "text", text: "parcial" }], timestamp: T0 + 7 },
    },
  ];
  const messages = projectMessages(entries, { sessionID: "s", idle: true });
  assert.deepEqual(messages.map((m) => m.type), ["compaction", "synthetic", "synthetic", "assistant", "assistant"]);

  assert.equal(messages[0].status, "completed");
  assert.equal(messages[0].summary, "resumo do contexto");
  assert.deepEqual(messages[0].tokens, { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } });
  assert.deepEqual(messages[0].metadata, { tokensBefore: 50000 });

  assert.equal(messages[1].description, "Branch summary: explorou outra via");
  assert.deepEqual(messages[1].metadata, { source: "branch" });

  assert.equal(messages[2].description, "visível");
  assert.deepEqual(messages[2].metadata, { source: "custom", customType: "ext" });

  assert.deepEqual(messages[3].error, { type: "provider.error", message: "rate limited" });
  assert.ok(!("content" in messages[3]));
  assert.ok(!("tokens" in messages[3])); // sem usage: omitido, nunca parcial

  assert.deepEqual(messages[4].error, { type: "aborted", message: "Aborted" });
});

test("projectMessages: model-switched com previous; subagent metadata via toolMeta", () => {
  const entries = [
    { type: "model_change", id: "m1", parentId: null, timestamp: iso(T0), provider: "a", modelId: "um" },
    { type: "model_change", id: "m2", parentId: "m1", timestamp: iso(T0 + 1), provider: "b", modelId: "dois" },
    {
      type: "message", id: "a1", parentId: "m2", timestamp: iso(T0 + 2),
      message: {
        role: "assistant", provider: "b", model: "dois", stopReason: "toolUse", timestamp: T0 + 2,
        content: [{ type: "toolCall", id: "sub1", name: "subagent", arguments: { agent: "scout", task: "mapeia o repo" } }],
      },
    },
  ];
  const messages = projectMessages(entries, {
    sessionID: "s",
    busy: true,
    toolMeta: new Map([["sub1", { childSessionID: "ses_filha", agent: "scout", task: "mapeia o repo", status: "running" }]]),
  });
  assert.deepEqual(messages[1].previous, { id: "um", providerID: "a" });
  assert.deepEqual(messages[1].model, { id: "dois", providerID: "b" });

  const tool = messages[2].content[0];
  assert.equal(tool.state.status, "running");
  assert.deepEqual(tool.state.metadata, {
    sessionID: "ses_filha",
    status: "running",
    title: "mapeia o repo",
    agent: "scout",
  });
});

test("projectSubagentMessages: ids estáveis, task como user, tool fundida", () => {
  const result = {
    agent: "scout",
    task: "mapeia o repo",
    status: "completed",
    messages: [
      { role: "user", content: "Task: mapeia o repo", timestamp: T0 },
      {
        role: "assistant", provider: "p", model: "m", stopReason: "toolUse", timestamp: T0 + 1,
        content: [{ type: "toolCall", id: "c1", name: "ls", arguments: { path: "." } }],
      },
      { role: "toolResult", toolCallId: "c1", toolName: "ls", content: [{ type: "text", text: "src/" }], isError: false, timestamp: T0 + 2 },
      { role: "assistant", provider: "p", model: "m", stopReason: "stop", timestamp: T0 + 3, content: [{ type: "text", text: "pronto" }] },
    ],
  };
  const messages = projectSubagentMessages(result, {});
  assert.deepEqual(messages.map((m) => m.type), ["user", "assistant", "assistant"]);
  assert.match(messages[0].id, /^msg_sub_[0-9a-f]{12}_0$/);
  assert.equal(messages[0].text, "Task: mapeia o repo");
  assert.equal(messages[1].content[0].state.status, "completed");
  assert.deepEqual(messages[1].content[0].state.content, [{ type: "text", text: "src/" }]);

  // determinístico
  assert.deepEqual(projectSubagentMessages(result, {}), messages);

  // sem user no transcript: sintetiza da task
  const semUser = projectSubagentMessages({ agent: "w", task: "faz X", status: "running", messages: [] }, {});
  assert.equal(semUser.length, 1);
  assert.equal(semUser[0].type, "user");
  assert.equal(semUser[0].text, "faz X");
});

test("projectModel: variants só com reasoning, capabilities sem audio, limit", () => {
  const reasoning = projectModel({
    id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic",
    reasoning: true, input: ["text", "image", "audio"], contextWindow: 200000,
  });
  assert.deepEqual(reasoning, {
    modelID: "claude-sonnet-4-5",
    providerID: "anthropic",
    name: "Claude Sonnet 4.5",
    enabled: true,
    status: "active",
    capabilities: { input: ["text", "image"] },
    limit: { context: 200000 },
    variants: THINKING_VARIANTS.map((id) => ({ id })),
  });

  const plain = projectModel({ id: "m2", provider: "p2", reasoning: false });
  assert.equal(plain.name, "m2");
  assert.deepEqual(plain.capabilities, { input: ["text"] });
  assert.ok(!("variants" in plain));
  assert.ok(!("limit" in plain));
});

test("projectAgent", () => {
  assert.deepEqual(projectAgent("build", "agente principal", "primary"), {
    id: "build", name: "build", mode: "primary", description: "agente principal",
  });
  assert.deepEqual(projectAgent("scout"), { id: "scout", name: "scout", mode: "subagent" });
});

test("diffPatchForEdit: patch > diff > gerado de edits", () => {
  assert.equal(diffPatchForEdit({ path: "a.ts" }, { patch: "P", diff: "D" }), "P");
  assert.equal(diffPatchForEdit({ path: "a.ts" }, { diff: "D" }), "D");
  const generated = diffPatchForEdit(
    { path: "a.ts", edits: [{ oldText: "x\ny", newText: "z" }] },
    null,
  );
  assert.equal(generated, "--- a/a.ts\n+++ b/a.ts\n@@ edit 1 @@\n-x\n-y\n+z");
  assert.equal(diffPatchForEdit({ path: "a.ts", oldText: "x", newText: "y" }, {}),
    "--- a/a.ts\n+++ b/a.ts\n@@ edit 1 @@\n-x\n+y");
  assert.equal(diffPatchForEdit({}, null), null);
});

test("filePayloadFromPromptFile: data vira data+mime (sem uri), media, mention", () => {
  const fromData = filePayloadFromPromptFile({ uri: "data:image/png;base64,AQID", name: "shot.png" });
  assert.deepEqual(fromData, { data: "AQID", mime: "image/png", name: "shot.png" });
  assert.ok(!("uri" in fromData));

  assert.deepEqual(
    filePayloadFromPromptFile({ uri: "media:" + "a".repeat(64), name: "foto.jpg" }),
    { uri: "media:" + "a".repeat(64), mime: "image/jpeg", name: "foto.jpg" },
  );
  // media sem nome conhecido: mime omitido (não inventa)
  const mediaSemNome = filePayloadFromPromptFile({ uri: "media:" + "b".repeat(64) });
  assert.deepEqual(mediaSemNome, { uri: "media:" + "b".repeat(64) });

  const mention = { text: "@a.kt", start: 3, end: 8 };
  assert.deepEqual(
    filePayloadFromPromptFile({ uri: "file:///repo/a.kt", name: "a.kt", mention }),
    { mime: "text/x-kotlin", name: "a.kt", mention },
  );
});

test("extractPromptImages + promptFileNotes", () => {
  const files = [
    { uri: "data:image/png;base64,AQID", name: "shot.png" },
    { uri: "data:application/pdf;base64,JVBERi0=", name: "doc.pdf" },
    { uri: "file:///repo/a.kt", name: "a.kt", mention: { text: "@a.kt", start: 0, end: 5 } },
    { uri: "media:" + "c".repeat(64), name: "foto.jpg" },
  ];
  assert.deepEqual(extractPromptImages(files), [
    { type: "image", data: "AQID", mimeType: "image/png" },
  ]);
  assert.deepEqual(promptFileNotes(files), [
    "Attached file: `doc.pdf` (application/pdf)",
    "Attached file: `/repo/a.kt`",
    "Attached file: `media:" + "c".repeat(64) + "`",
  ]);
});

test("withDnsHint: ENOTFOUND ganha dica PT-BR sem esconder o erro; resto intacto", () => {
  const hinted = withDnsHint("502 ENOTFOUND api.exemplo.com");
  assert.ok(hinted.startsWith("502 ENOTFOUND api.exemplo.com"), "erro original preservado");
  assert.match(hinted, /MagicDNS/);
  assert.equal(withDnsHint(hinted), hinted, "dica não duplica");
  assert.match(withDnsHint("getaddrinfo EAI_AGAIN api.exemplo.com"), /DNS/);
  assert.equal(withDnsHint("401 Unauthorized"), "401 Unauthorized");
  // E na projeção do erro do provedor:
  const [msg] = projectMessages([{
    type: "message", id: "e1", timestamp: iso(T0),
    message: {
      role: "assistant", content: [], stopReason: "error",
      errorMessage: "fetch failed: getaddrinfo ENOTFOUND api.exemplo.com",
      provider: "x", model: "y", timestamp: T0,
    },
  }], {});
  assert.equal(msg.error.type, "provider.error");
  assert.match(msg.error.message, /ENOTFOUND/);
  assert.match(msg.error.message, /MagicDNS/);
});

test("projectMessages: texto intermediário + toolCall na mesma mensagem, ordem preservada", () => {
  const entries = [
    { type: "message", id: "a1", timestamp: iso(T0), message: {
      role: "assistant", stopReason: "toolUse", provider: "x", model: "y", timestamp: T0,
      content: [
        { type: "text", text: "Vou verificar." },
        { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "echo um" } },
      ],
    } },
    { type: "message", id: "t1", timestamp: iso(T0), message: {
      role: "toolResult", toolCallId: "call_1", toolName: "bash",
      content: [{ type: "text", text: "um\n" }], isError: false, timestamp: T0,
    } },
    { type: "message", id: "a2", timestamp: iso(T0), message: {
      role: "assistant", stopReason: "stop", provider: "x", model: "y", timestamp: T0,
      content: [{ type: "text", text: "Pronto." }],
    } },
  ];
  const out = projectMessages(entries, {});
  assert.deepEqual(out.map((m) => (m.content ?? []).map((p) => p.type)), [["text", "tool"], ["text"]]);
  assert.equal(out[0].content[0].text, "Vou verificar.");
  assert.equal(out[0].content[1].state.status, "completed");
});

// Formato real pi-subagents 0.91.0: resultado final compactado
// (compactForegroundResult: task redigida, messages removido).
const PI_SUBAGENTS_FINAL = {
  index: 0, agent: "worker", task: "[prompt redacted]",
  sessionName: "worker: corrigir o seletor de modelos",
  exitCode: 0, finalOutput: "Seletor corrigido e testado.",
  toolCalls: [{ text: "bash npm test", expandedText: "bash npm test" }, { text: "edit runtime.mjs", expandedText: "edit runtime.mjs" }],
  sessionFile: "/tmp/filho.jsonl",
  usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 2 },
  progress: { index: 0, agent: "worker", status: "completed", task: "[prompt redacted]", recentTools: [], recentOutput: [], toolCount: 2, tokens: 15, durationMs: 1000 },
};

test("pi-subagents: normalize + título sem [prompt redacted]", () => {
  const norm = normalizeSubagentResult(PI_SUBAGENTS_FINAL, "corrigir o seletor de modelos");
  assert.equal(norm.status, "completed");
  assert.equal(norm.task, "corrigir o seletor de modelos");
  assert.equal(norm.finalOutput, "Seletor corrigido e testado.");
  assert.equal(subagentTitle(norm), "worker: corrigir o seletor de modelos");
  const semNome = normalizeSubagentResult({ ...PI_SUBAGENTS_FINAL, sessionName: undefined }, "tarefa real aqui");
  assert.equal(subagentTitle(semNome), "worker: tarefa real aqui");
});

test("pi-subagents: transcript final = tarefa + ferramentas + resultado", () => {
  const msgs = projectSubagentMessages(PI_SUBAGENTS_FINAL, { fallbackTask: "corrigir o seletor" });
  const texts = msgs.map((m) => m.text ?? m.content?.map((p) => p.text ?? "").join("") ?? "");
  assert.ok(texts.some((t) => t.includes("corrigir o seletor")), JSON.stringify(msgs));
  assert.ok(texts.some((t) => t.includes("bash npm test")));
  assert.ok(texts.some((t) => t.includes("Seletor corrigido e testado.")));
  assert.ok(!JSON.stringify(msgs).includes("[prompt redacted]"));
});

test("pi-subagents: running via progress e erro via exitCode", () => {
  const running = normalizeSubagentResult({
    agent: "scout", task: "mapear", progress: {
      index: 0, agent: "scout", status: "running", task: "mapear",
      recentTools: [{ tool: "bash", args: "ls", endMs: 1 }], recentOutput: ["achou 3 arquivos"],
      toolCount: 1, tokens: 5, durationMs: 10, sessionFile: "/tmp/f.jsonl",
    },
  });
  assert.equal(running.status, "running");
  assert.equal(running.sessionFile, "/tmp/f.jsonl");
  const msgs = projectSubagentMessages({ agent: "scout", task: "mapear", progress: { status: "running", recentTools: [{ tool: "bash", args: "ls" }], recentOutput: ["achou 3 arquivos"] } });
  assert.ok(JSON.stringify(msgs).includes("achou 3 arquivos"));
  const failed = normalizeSubagentResult({ agent: "worker", task: "[prompt redacted]", exitCode: 1, error: "boom" }, "tarefa");
  assert.equal(failed.status, "failed");
  assert.ok(JSON.stringify(projectSubagentMessages(failed)).includes("boom"));
});
