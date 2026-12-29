// infra.test.mjs — util, config/credenciais/pairing, PiProcess e EventHub.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CredentialStore,
  discoverUrls,
  pairingLink,
  pairingPayload,
  parseArgs,
  resolveConfig,
} from "../src/config.mjs";
import { EventHub } from "../src/events.mjs";
import { PiProcess } from "../src/pi-process.mjs";
import {
  decodeCursor,
  encodeCursor,
  isoToMs,
  randomId,
  stableProjectId,
  timingSafeEqualStr,
  truncate,
} from "../src/util.mjs";

function tmpDir() {
  return mkdtempSync(path.join(os.tmpdir(), "pi-bridge-infra-"));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error("waitFor timed out");
}

// ---------------------------------------------------------------------------
// util
// ---------------------------------------------------------------------------

test("util: cursor roundtrip e inválidos nunca lançam", () => {
  const cursor = encodeCursor({ after: "msg_1", limit: 50 });
  assert.deepEqual(decodeCursor(cursor), { after: "msg_1", limit: 50 });
  assert.equal(decodeCursor("!!!não-é-cursor!!!"), null);
  assert.equal(decodeCursor(Buffer.from("not json").toString("base64url")), null);
  assert.equal(decodeCursor(""), null);
  assert.equal(decodeCursor(null), null);
  assert.equal(decodeCursor(undefined), null);
});

test("util: randomId, stableProjectId, timingSafeEqualStr, isoToMs, truncate", () => {
  assert.match(randomId("ses"), /^ses_[A-Za-z0-9]{20}$/);
  assert.notEqual(randomId("ses"), randomId("ses"));
  assert.match(stableProjectId("/home/user/proj"), /^prj_[0-9a-f]{16}$/);
  assert.equal(stableProjectId("/a"), stableProjectId("/a"));
  assert.notEqual(stableProjectId("/a"), stableProjectId("/b"));
  assert.equal(timingSafeEqualStr("abc", "abc"), true);
  assert.equal(timingSafeEqualStr("abc", "abd"), false);
  assert.equal(timingSafeEqualStr("abc", "abcd"), false);
  assert.equal(isoToMs("2026-12-29T00:00:00.000Z"), Date.parse("2026-12-29T00:00:00.000Z"));
  assert.equal(isoToMs("lixo"), null);
  assert.equal(isoToMs(null), null);
  assert.equal(truncate("abcdef", 3), "abc");
  assert.equal(truncate("ab", 3), "ab");
});

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------

test("config: parseArgs aceita --flag valor e --flag=valor; desconhecida lança", () => {
  const flags = parseArgs(["--port=1234", "--host", "127.0.0.1", "--pair", "--no-approve"]);
  assert.equal(flags.port, "1234");
  assert.equal(flags.host, "127.0.0.1");
  assert.equal(flags.pair, true);
  assert.equal(flags.approve, false);
  assert.throws(() => parseArgs(["--desconhecida"]), /Unknown flag/);
  assert.throws(() => parseArgs(["posicional"]), /Unexpected argument/);
  assert.throws(() => parseArgs(["--port"]), /Missing value/);
});

test("config: resolveConfig defaults, env e approve=null por padrão", () => {
  const cfg = resolveConfig([], {});
  assert.equal(cfg.host, "0.0.0.0");
  assert.equal(cfg.port, 49374);
  assert.equal(cfg.piBin, "pi");
  assert.equal(cfg.password, null);
  assert.equal(cfg.approve, null); // não passa flag ao pi: trust do Pi decide
  assert.equal(cfg.heartbeatMs, 15000);
  assert.deepEqual(cfg.extraExtensions, []);
  assert.ok(cfg.extensionPath.endsWith(path.join("extensions", "subagent", "index.ts")));
  assert.equal(cfg.sessionDir, path.join(cfg.agentDir, "sessions"));
  assert.equal(cfg.stateDir, path.join(cfg.agentDir, "pi-mobile-bridge"));

  const fromEnv = resolveConfig(["--extension", "~/minha-ext.ts"], {
    PI_BRIDGE_PORT: "5000",
    PI_BRIDGE_APPROVE: "1",
    PI_CODING_AGENT_DIR: "~/agente",
  });
  assert.equal(fromEnv.port, 5000);
  assert.equal(fromEnv.approve, true);
  assert.equal(fromEnv.agentDir, path.join(os.homedir(), "agente"));
  assert.deepEqual(fromEnv.extraExtensions, [path.join(os.homedir(), "minha-ext.ts")]);

  assert.equal(resolveConfig(["--approve"], {}).approve, true);
  assert.equal(resolveConfig(["--no-approve"], { PI_BRIDGE_APPROVE: "1" }).approve, false);
  assert.throws(() => resolveConfig(["--port=99999"], {}), /Invalid port/);
});

test("config: discoverUrls com host específico e pairingPayload/pairingLink", () => {
  assert.deepEqual(discoverUrls("127.0.0.1", 49374), ["http://127.0.0.1:49374"]);
  const urls = ["http://192.168.0.10:49374", "http://100.64.0.5:49374"];
  assert.deepEqual(JSON.parse(pairingPayload("CODE123", urls, "minha-máquina")), {
    code: "CODE123",
    urls,
    name: "minha-máquina",
  });
  const link = pairingLink("CODE123", urls, "minha-máquina");
  assert.equal(
    link.deepLink,
    "opencode://pair?code=CODE123" +
      "&url=http%3A%2F%2F192.168.0.10%3A49374" +
      "&url=http%3A%2F%2F100.64.0.5%3A49374" +
      "&name=minha-m%C3%A1quina",
  );
  assert.deepEqual(link.directLinks, [
    "http://192.168.0.10:49374/auth/connect/CODE123",
    "http://100.64.0.5:49374/auth/connect/CODE123",
  ]);
  assert.equal(JSON.parse(link.json).code, "CODE123");
  assert.equal(String(link), link.deepLink);
});

// ---------------------------------------------------------------------------
// credenciais e pairing
// ---------------------------------------------------------------------------

test("CredentialStore: token formato, persistência e permissões 0600/0700", () => {
  const dir = path.join(tmpDir(), "state");
  const store = new CredentialStore(dir);
  const token = store.ensureToken();
  assert.match(token, /^[0-9]{10,}\.[A-Za-z0-9_-]{20,}$/);
  assert.equal(store.ensureToken(), token);
  assert.equal(new CredentialStore(dir).ensureToken(), token);
  assert.equal(statSync(path.join(dir, "credentials.json")).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test("CredentialStore: pairing uso único, código errado não consome, cross-instance", () => {
  const dir = tmpDir();
  const a = new CredentialStore(dir);
  const b = new CredentialStore(dir); // simula o --pair de outro processo
  const { code, expiresAt } = a.createPairingCode();
  assert.match(code, /^[A-Za-z0-9_-]{24}$/);
  assert.ok(expiresAt > Date.now());
  assert.equal(statSync(path.join(dir, "pairing.json")).mode & 0o777, 0o600);

  assert.equal(b.redeemPairingCode("codigo-errado-errado-err"), false);
  assert.equal(b.redeemPairingCode(code), true); // outra instância resgata
  assert.equal(a.redeemPairingCode(code), false); // uso único
  assert.equal(b.redeemPairingCode(code), false);
  assert.equal(existsSync(path.join(dir, "pairing.json")), false);

  // Dois resgates "simultâneos": só um vence.
  const second = a.createPairingCode();
  const results = [a.redeemPairingCode(second.code), b.redeemPairingCode(second.code)];
  assert.deepEqual(results.sort(), [false, true]);
});

test("CredentialStore: pairing expirado retorna false e limpa o arquivo", () => {
  const dir = tmpDir();
  const store = new CredentialStore(dir);
  const { code } = store.createPairingCode(-1000); // já expirado
  assert.equal(store.redeemPairingCode(code), false);
  assert.equal(existsSync(path.join(dir, "pairing.json")), false);
  assert.equal(store.redeemPairingCode(code), false);
});

// ---------------------------------------------------------------------------
// PiProcess contra fixture RPC
// ---------------------------------------------------------------------------

const FIXTURE_SOURCE = String.raw`
process.stderr.write("fixture stderr line\n");
process.stdout.write("this is not json\n");
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  let idx;
  while ((idx = buf.indexOf(0x0a)) !== -1) {
    const line = buf.subarray(0, idx).toString("utf8");
    buf = buf.subarray(idx + 1);
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
    if (record.type === "extension_ui_response") {
      send({ type: "ui_answered", id: record.id, confirmed: record.confirmed === true });
      continue;
    }
    const respond = (data) =>
      send({ id: record.id, type: "response", command: record.type, success: true, data });
    switch (record.type) {
      case "get_state":
        // U+2028/U+2029 literais dentro da string JSON: framing só-LF não pode quebrar.
        send({ type: "message_update", text: "a\u2028b\u2029c" });
        respond({ sessionId: "ses_fixture", isStreaming: false });
        break;
      case "fail_cmd":
        send({ id: record.id, type: "response", command: record.type, success: false, error: "boom failure" });
        break;
      case "bash":
        send({ type: "bash_execution_update", id: record.id, delta: "chunk" });
        respond({ output: "chunk", exitCode: 0 });
        break;
      case "ui_cmd":
        send({ type: "extension_ui_request", id: "ui_1", method: "confirm", title: "Sure?" });
        respond({ asked: true });
        break;
      case "slow":
        setTimeout(() => respond({ slow: true }), 250);
        break;
      case "hang":
        break;
      case "die":
        process.exit(3);
        break;
      case "env_check":
        respond({ hasBridgePassword: "PI_BRIDGE_PASSWORD" in process.env });
        break;
      default:
        respond({ echo: record.type });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

function startFixture() {
  const dir = tmpDir();
  const fixturePath = path.join(dir, "fixture.mjs");
  writeFileSync(fixturePath, FIXTURE_SOURCE);
  const seen = { events: [], ui: [], protocolErrors: [], stderr: [], exits: [] };
  const proc = new PiProcess({
    bin: process.execPath,
    args: [fixturePath],
    cwd: dir,
    onStderr: (line) => seen.stderr.push(line),
  });
  proc.on("event", (record) => seen.events.push(record));
  proc.on("extension-ui", (record) => seen.ui.push(record));
  proc.on("protocol-error", (record) => seen.protocolErrors.push(record));
  proc.on("exit", (info) => seen.exits.push(info));
  proc.start();
  return { proc, seen };
}

test("PiProcess: framing só-LF com U+2028, protocol-error, stderr, sem vazar senha", async () => {
  const previous = process.env.PI_BRIDGE_PASSWORD;
  process.env.PI_BRIDGE_PASSWORD = "segredo-da-ponte";
  const { proc, seen } = startFixture();
  try {
    const state = await proc.command("get_state");
    assert.equal(state.sessionId, "ses_fixture");
    const update = seen.events.find((e) => e.type === "message_update");
    assert.ok(update, "evento message_update deveria ter chegado inteiro");
    assert.equal(update.text, "a\u2028b\u2029c");
    await waitFor(() => seen.protocolErrors.length === 1);
    assert.equal(seen.protocolErrors[0].line, "this is not json");
    await waitFor(() => seen.stderr.includes("fixture stderr line"));
    assert.ok(proc.stderrTail().includes("fixture stderr line"));
    const env = await proc.command("env_check");
    assert.equal(env.hasBridgePassword, false);
    assert.equal(proc.alive, true);
    assert.equal(typeof proc.pid, "number");
  } finally {
    if (previous === undefined) delete process.env.PI_BRIDGE_PASSWORD;
    else process.env.PI_BRIDGE_PASSWORD = previous;
    await proc.shutdown({ graceMs: 500 });
  }
  assert.equal(proc.alive, false);
  assert.equal(seen.exits.length, 1);
});

test("PiProcess: success:false rejeita com piError/command; bash_execution_update é evento", async () => {
  const { proc, seen } = startFixture();
  try {
    await assert.rejects(proc.command("fail_cmd"), (err) => {
      assert.equal(err.piError, "boom failure");
      assert.equal(err.command, "fail_cmd");
      return true;
    });
    const order = [];
    proc.on("event", (record) => {
      if (record.type === "bash_execution_update") order.push("event");
    });
    const result = await proc.command("bash", { command: "echo chunk" }).then((data) => {
      order.push("resolved");
      return data;
    });
    assert.equal(result.output, "chunk");
    assert.deepEqual(order, ["event", "resolved"]); // update não resolveu o comando
    assert.ok(seen.events.some((e) => e.type === "bash_execution_update" && e.delta === "chunk"));
  } finally {
    await proc.shutdown({ graceMs: 500 });
  }
});

test("PiProcess: extension_ui_request roteia e send() responde", async () => {
  const { proc, seen } = startFixture();
  try {
    const data = await proc.command("ui_cmd");
    assert.equal(data.asked, true);
    await waitFor(() => seen.ui.length === 1);
    assert.equal(seen.ui[0].method, "confirm");
    assert.equal(
      proc.send({ type: "extension_ui_response", id: seen.ui[0].id, confirmed: true }),
      true,
    );
    await waitFor(() => seen.events.some((e) => e.type === "ui_answered"));
    const answered = seen.events.find((e) => e.type === "ui_answered");
    assert.equal(answered.id, "ui_1");
    assert.equal(answered.confirmed, true);
  } finally {
    await proc.shutdown({ graceMs: 500 });
  }
});

test("PiProcess: timeout rejeita PI_TIMEOUT e resposta tardia é ignorada", async () => {
  const { proc } = startFixture();
  try {
    await assert.rejects(proc.command("slow", {}, { timeoutMs: 50 }), (err) => {
      assert.equal(err.code, "PI_TIMEOUT");
      assert.equal(err.command, "slow");
      return true;
    });
    await sleep(350); // resposta tardia chega e deve ser ignorada sem cair
    const state = await proc.command("get_state");
    assert.equal(state.sessionId, "ses_fixture");
  } finally {
    await proc.shutdown({ graceMs: 500 });
  }
});

test("PiProcess: morte do processo rejeita pendente com PI_DEAD e emite exit uma vez", async () => {
  const { proc, seen } = startFixture();
  await assert.rejects(proc.command("die"), (err) => {
    assert.equal(err.code, "PI_DEAD");
    return true;
  });
  await waitFor(() => seen.exits.length === 1);
  assert.equal(seen.exits[0].code, 3);
  assert.equal(proc.alive, false);
  assert.equal(proc.exitInfo.code, 3);
  await assert.rejects(proc.command("get_state"), (err) => err.code === "PI_DEAD");
  assert.equal(proc.send({ type: "extension_ui_response", id: "x" }), false);
  await proc.shutdown({ graceMs: 100 });
  await proc.shutdown({ graceMs: 100 }); // idempotente
  assert.equal(seen.exits.length, 1);
});

// ---------------------------------------------------------------------------
// EventHub
// ---------------------------------------------------------------------------

class FakeRes extends EventEmitter {
  constructor() {
    super();
    this.status = null;
    this.headers = null;
    this.chunks = [];
    this.ended = false;
    this.writableEnded = false;
  }
  writeHead(status, headers) {
    this.status = status;
    this.headers = headers;
  }
  write(chunk) {
    this.chunks.push(String(chunk));
    return true;
  }
  end() {
    this.ended = true;
    this.writableEnded = true;
    this.emit("close");
  }
  frames() {
    return this.chunks
      .filter((c) => c.startsWith("data: "))
      .map((c) => JSON.parse(c.slice("data: ".length)));
  }
}

test("EventHub: server.connected imediato, headers, heartbeat, emit sem _tag", async () => {
  const hub = new EventHub({ heartbeatMs: 20 });
  const res = new FakeRes();
  hub.subscribe(res);
  assert.equal(res.status, 200);
  assert.equal(res.headers["Content-Type"], "text/event-stream");
  assert.equal(res.headers["Cache-Control"], "no-cache");
  assert.equal(res.headers.Connection, "keep-alive");
  assert.equal(res.headers["X-Accel-Buffering"], "no");
  assert.equal(hub.size, 1);
  // Imediato: já está no buffer antes de qualquer await.
  assert.equal(res.frames()[0].type, "server.connected");
  assert.match(res.frames()[0].id, /^evt_[A-Za-z0-9]{20}$/);

  const delivered = hub.emit("session.updated", { _tag: "Proibido", id: "ses_1" });
  assert.equal(delivered, 1);
  const frame = res.frames().at(-1);
  assert.equal(frame.type, "session.updated");
  assert.deepEqual(frame.data, { id: "ses_1" });
  assert.ok(!("_tag" in frame));
  assert.equal(typeof frame.created, "number");

  await sleep(70);
  assert.ok(res.chunks.some((c) => c === ": heartbeat\n\n"), "heartbeat deveria ter chegado");

  res.emit("close");
  assert.equal(hub.size, 0);
  hub.close();
});

test("EventHub: frame > 8MiB é descartado e conta em dropped; close encerra todos", () => {
  const hub = new EventHub({ heartbeatMs: 60000 });
  const res = new FakeRes();
  hub.subscribe(res);
  const before = res.chunks.length;
  const delivered = hub.emit("session.updated", { blob: "x".repeat(8 * 1024 * 1024) });
  assert.equal(delivered, 0);
  assert.equal(hub.dropped, 1);
  assert.equal(res.chunks.length, before);
  hub.close();
  assert.equal(res.ended, true);
  assert.equal(hub.size, 0);
  hub.close(); // idempotente
});

test("stopProcess onlyIfIdle: prompt que começou no meio não é derrubado", async () => {
  const { BridgeRuntime } = await import("../src/runtime.mjs");
  const dir = tmpDir();
  const runtime = new BridgeRuntime(
    { agentDir: dir, stateDir: dir, tmpDir: dir, defaultCwd: dir, sessionDir: dir },
    {},
  );
  let shutdowns = 0;
  const active = { busy: false, proc: { shutdown: async () => { shutdowns += 1; } } };
  runtime.active.set("ses_1", active);
  active.busy = true; // turno começou depois do filtro de ociosos
  assert.equal(await runtime.stopProcess("ses_1", { onlyIfIdle: true, expected: active }), false);
  assert.equal(shutdowns, 0);
  assert.equal(runtime.active.get("ses_1"), active);
  active.busy = false;
  assert.equal(await runtime.stopProcess("ses_1", { onlyIfIdle: true, expected: active }), true);
  assert.equal(shutdowns, 1);
});

test('pi-subagents instalado: extensão embutida não carrega (conflito de tool)', async (t) => {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { BridgeRuntime } = await import('../src/runtime.mjs');
  const agentDir = await mkdtemp(join(tmpdir(), 'pi-agent-'));
  await writeFile(join(agentDir, 'settings.json'),
    JSON.stringify({ packages: ['npm:pi-subagents', 'npm:outro'] }));
  const runtime = new BridgeRuntime({
    agentDir, sessionDir: join(agentDir, 'sessions'), stateDir: join(agentDir, 'state'),
    defaultCwd: agentDir, extensionPath: join(agentDir, 'settings.json'), extraExtensions: [],
  });
  assert.equal(runtime.userHasSubagentsPackage(), true);
  assert.ok(!runtime.commonPiArgs().includes('--extension'));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ packages: ['npm:outro'] }));
  assert.equal(runtime.userHasSubagentsPackage(), false);
  assert.ok(runtime.commonPiArgs().includes('--extension'));
});

test('pi-subagents: reconstrução do disco + transcript do sessionFile do filho', async () => {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { BridgeRuntime } = await import('../src/runtime.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'pi-sub-'));
  const childFile = join(dir, 'filho.jsonl');
  await writeFile(childFile, [
    JSON.stringify({ type: 'session', id: 'filho1', cwd: dir, timestamp: new Date().toISOString() }),
    JSON.stringify({ type: 'message', id: 'e1', parentId: null, timestamp: new Date().toISOString(), message: { role: 'user', content: 'corrigir o seletor', timestamp: 1 } }),
    JSON.stringify({ type: 'message', id: 'e2', parentId: 'e1', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'corrigido de verdade' }], timestamp: 2 } }),
  ].join('\n') + '\n');
  const runtime = new BridgeRuntime({
    agentDir: dir, sessionDir: join(dir, 'sessions'), stateDir: join(dir, 'state'),
    defaultCwd: dir, extraExtensions: [],
  });
  const parent = {
    kind: 'real', id: 'ses_pai', cwd: dir, updatedMs: 1000,
    record: { entries: [
      { type: 'message', id: 'a1', parentId: null, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call1', name: 'subagent', arguments: { agent: 'worker', task: 'corrigir o seletor' } }], timestamp: 1 } },
      { type: 'message', id: 'a2', parentId: 'a1', message: { role: 'toolResult', toolCallId: 'call1', toolName: 'subagent', content: [{ type: 'text', text: 'ok' }], timestamp: 2, details: { mode: 'single', results: [{ index: 0, agent: 'worker', task: '[prompt redacted]', exitCode: 0, finalOutput: 'corrigido de verdade', sessionFile: childFile, toolCalls: [{ text: 'bash npm test' }] }] } } },
    ] },
  };
  const [child] = runtime.virtualChildrenFromRecord(parent);
  assert.equal(child.task, 'corrigir o seletor');
  assert.equal(child.title, 'worker: corrigir o seletor');
  assert.equal(child.status, 'completed');
  assert.equal(child.sessionFile, childFile);
  runtime.sessions.set(child.id, child);
  runtime.refreshSessions = async () => {};
  const msgs = await runtime.transcript(child);
  assert.ok(JSON.stringify(msgs).includes('corrigido de verdade'), JSON.stringify(msgs));
  assert.ok(!JSON.stringify(msgs).includes('[prompt redacted]'));
});

test('pi-subagents: reconstrução com results embaralhados casa índice/task/id', async () => {
  const { BridgeRuntime } = await import('../src/runtime.mjs');
  const runtime = new BridgeRuntime({
    agentDir: '/tmp', sessionDir: '/tmp/sessions', stateDir: '/tmp/state',
    defaultCwd: '/tmp', extraExtensions: [],
  });
  const mk = (index) => ({ index, agent: 'worker', task: '[prompt redacted]', exitCode: 0, finalOutput: `out${index}` });
  const parent = {
    kind: 'real', id: 'ses_pai2', cwd: '/tmp', updatedMs: 1000,
    record: { entries: [
      { type: 'message', id: 'a1', parentId: null, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call9', name: 'subagent', arguments: { tasks: [{ agent: 'worker', task: 'TASK0' }, { agent: 'worker', task: 'TASK1' }, { agent: 'worker', task: 'TASK2' }] } }], timestamp: 1 } },
      { type: 'message', id: 'a2', parentId: 'a1', message: { role: 'toolResult', toolCallId: 'call9', toolName: 'subagent', content: [], timestamp: 2, details: { results: [mk(2), mk(0), mk(1), mk(9999)] } } },
    ] },
  };
  const children = runtime.virtualChildrenFromRecord(parent);
  const byIndex = new Map(children.map((c) => [c.index, c]));
  assert.equal(byIndex.get(2).task, 'TASK2');
  assert.equal(byIndex.get(0).task, 'TASK0');
  assert.equal(byIndex.get(1).task, 'TASK1');
  assert.equal(byIndex.get(2).id, runtime.virtualChildId('ses_pai2', 'call9', 2));
  assert.equal(new Set(children.map((c) => c.id)).size, children.length, 'sem colisão de id');
  assert.equal(children[3].index, 1003, 'inválido vira sentinela 1000+posição');
  assert.equal(children[3].id, runtime.virtualChildId('ses_pai2', 'call9', 1003));
});
