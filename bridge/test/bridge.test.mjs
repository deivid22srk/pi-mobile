// Testes ponta a ponta da ponte contra o Pi falso determinístico,
// falando HTTP+SSE do mesmo jeito que o app Android fala.
import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from '../src/config.mjs';
import { createBridge } from '../src/server.mjs';
import { startMockOpenAI } from './fixtures/mock-openai.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_PI = join(HERE, 'fixtures', 'fake-pi.mjs');
const REAL_PI = join(HERE, '..', '..', '..', 'pi-runtime', 'node_modules', '.bin', 'pi');

async function startBridge(t, { piBin = FAKE_PI, env = {}, setup = null } = {}) {
  // env precisa chegar ao processo Pi (PiProcess herda process.env).
  const previousEnv = {};
  for (const [key, value] of Object.entries(env)) {
    previousEnv[key] = process.env[key];
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const root = await mkdtemp(join(tmpdir(), 'pi-bridge-test-'));
  const cwd = join(root, 'project');
  await mkdir(join(cwd, 'src'), { recursive: true });
  await writeFile(join(cwd, 'src', 'a.txt'), 'velho\nlinha2\n');
  await writeFile(join(cwd, 'README.md'), '# projeto\n');
  const config = resolveConfig([
    '--host', '127.0.0.1', '--port', '0',
    '--pi-bin', piBin,
    '--agent-dir', join(root, 'agent'),
    '--session-dir', join(root, 'agent', 'sessions'),
    '--state-dir', join(root, 'state'),
    '--tmp-dir', join(root, 'tmp'),
    '--cwd', cwd,
    '--heartbeat-ms', '200',
  ], { ...process.env, ...env });
  if (setup) await setup(root, cwd);
  const bridge = await createBridge(config);
  const { port } = await bridge.listen();
  config.port = port;
  const base = `http://127.0.0.1:${port}`;
  const token = bridge.credentials.ensureToken();
  const auth = `Basic ${Buffer.from(`pi:${token}`).toString('base64')}`;

  async function req(method, path, { body, headers = {}, raw = false, noAuth = false } = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(noAuth ? {} : { Authorization: auth }),
        ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* corpo cru */ }
    return { status: res.status, json, text, headers: res.headers };
  }

  function sse() {
    const events = [];
    const controller = new AbortController();
    const done = (async () => {
      const res = await fetch(`${base}/api/event`, {
        headers: { Authorization: auth, Accept: 'text/event-stream' },
        signal: controller.signal,
      });
      assert.equal(res.status, 200);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          const { value, done: eof } = await reader.read();
          if (eof) break;
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            if (line.startsWith('data:')) {
              try { events.push(JSON.parse(line.slice(5))); } catch { /* frame inválido */ }
            } else if (line.startsWith(':')) {
              events.push({ type: '__heartbeat' });
            }
          }
        }
      } catch { /* abort */ }
    })();
    return {
      events,
      async waitFor(predicate, timeoutMs = 8000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const hit = events.find(predicate);
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(`SSE timeout; eventos: ${events.map((e) => e.type).join(',')}`);
      },
      async close() { controller.abort(); await done.catch(() => {}); },
    };
  }

  async function waitIdle(sessionId, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const active = await req('GET', '/api/session/active');
      if (!active.json.data[sessionId]) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`sessão ${sessionId} não ficou idle`);
  }

  t.after(async () => {
    await bridge.close().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  return { bridge, config, base, token, auth, req, sse, waitIdle, root, cwd };
}

async function createSession(ctx, id = 'ses_test1') {
  const res = await ctx.req('POST', '/api/session', { body: { id, location: { directory: ctx.cwd } } });
  assert.equal(res.status, 200, res.text);
  return res.json.data;
}

// Espera uma permissão (confirm de extensão) pendente da sessão e responde.
async function replyPendingPermission(ctx, sessionId, decision = 'once', timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const perms = await ctx.req('GET', `/api/permission/request?location%5Bdirectory%5D=${ctx.cwd}`);
    const perm = (perms.json.data ?? []).find((p) => p.sessionID === sessionId);
    if (perm) {
      const reply = await ctx.req('POST', `/api/session/${sessionId}/permission/${perm.id}/reply`,
        { body: { decision } });
      assert.equal(reply.status, 200, reply.text);
      return perm;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`nenhuma permissão pendente p/ ${sessionId}`);
}

test('auth, pairing uso único, info e degradações desenhadas', async (t) => {
  const ctx = await startBridge(t);

  const noAuth = await ctx.req('GET', '/api/info', { noAuth: true });
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.json._tag, 'UnauthorizedError');

  const wrong = await ctx.req('GET', '/api/info', {
    headers: { Authorization: `Basic ${Buffer.from('pi:errada').toString('base64')}` }, noAuth: true,
  });
  assert.equal(wrong.status, 401);

  const { code } = ctx.bridge.credentials.createPairingCode();
  const redeem = await ctx.req('GET', `/auth/connect/${code}`, { noAuth: true });
  assert.equal(redeem.status, 200, redeem.text);
  assert.match(redeem.json.token, /^[0-9]{10,}\.[A-Za-z0-9_-]{20,}$/);
  const again = await ctx.req('GET', `/auth/connect/${code}`, { noAuth: true });
  assert.equal(again.status, 401, 'código gasto não pode ser reusado');

  const info = await ctx.req('GET', '/api/info');
  assert.equal(info.status, 200);
  assert.equal(info.json.version, '0.0.0-pi-bridge');
  assert.equal(typeof info.json.pid, 'number');
  assert.ok(Array.isArray(info.json.urls) && info.json.urls.length >= 1);
  assert.ok(info.json.paths.tmp);

  const location = await ctx.req('GET', '/api/location');
  assert.equal(location.json.directory, ctx.cwd);

  const project = await ctx.req('GET', '/api/project');
  assert.ok(Array.isArray(project.json), 'project é array cru');
  assert.ok(project.json.some((p) => p.canonical === ctx.cwd));

  const push = await ctx.req('GET', '/api/experimental/push');
  assert.equal(push.status, 404, 'push GET 404 é o sinal de não-oferece');
  const goal = await ctx.req('POST', '/api/rpc/opencode.goal/get', { body: { input: { sessionID: 'x' } } });
  assert.deepEqual(goal.json, {});
  const voice = await ctx.req('GET', '/api/experimental/voice/models');
  assert.equal(voice.status, 404);
  const integration = await ctx.req('GET', '/api/integration');
  assert.equal(integration.json.data.length, 1, 'anuncia o provedor personalizado');
  assert.equal(integration.json.data[0].id, 'pi-custom-provider');
  assert.deepEqual(integration.json.data[0].connections, []);
  assert.equal(integration.json.data[0].methods[0].type, 'key');
  const mcp = await ctx.req('GET', '/api/mcp');
  assert.deepEqual(mcp.json.data, []);
  assert.equal(mcp.json.location.directory, ctx.cwd);
});

test('catálogo: modelos, provider, config, agentes, comandos, skills', async (t) => {
  const ctx = await startBridge(t);
  const loc = `location%5Bdirectory%5D=${ctx.cwd}`;
  const models = await ctx.req('GET', `/api/model?${loc}`);
  assert.equal(models.status, 200, models.text);
  assert.equal(models.json.data.length, 1);
  const model = models.json.data[0];
  assert.equal(model.modelID, 'fake-1');
  assert.equal(model.providerID, 'fake');
  assert.equal(model.enabled, true);
  assert.equal(model.status, 'active');
  assert.ok(model.capabilities.input.includes('image'));
  assert.ok(!model.capabilities.input.includes('audio'));
  assert.ok(model.variants.some((v) => v.id === 'high'));

  const def = await ctx.req('GET', `/api/model/default?${loc}`);
  assert.equal(def.json.data.modelID, 'fake-1');
  const providers = await ctx.req('GET', `/api/provider?${loc}`);
  assert.deepEqual(providers.json.data.map((p) => p.id), ['fake']);
  const config = await ctx.req('GET', `/api/config?${loc}`);
  assert.ok(Array.isArray(config.json));

  const agents = await ctx.req('GET', `/api/agent?${loc}`);
  const names = agents.json.data.map((a) => a.name);
  assert.ok(names.includes('pi'), `agente primário pi: ${names}`);
  for (const bundled of ['scout', 'planner', 'worker', 'reviewer']) {
    assert.ok(names.includes(bundled), `agente empacotado ${bundled}: ${names}`);
  }
  assert.equal(agents.json.data.find((a) => a.name === 'pi').mode, 'primary');
  assert.equal(agents.json.data.find((a) => a.name === 'scout').mode, 'subagent');

  const commands = await ctx.req('GET', `/api/command?${loc}`);
  assert.ok(commands.json.data.some((c) => c.name === 'compact'));
  const skills = await ctx.req('GET', `/api/skill?${loc}`);
  assert.ok(Array.isArray(skills.json.data));
});

test('sessão + prompt + SSE + transcript + idempotência + metadata', async (t) => {
  const ctx = await startBridge(t);
  const session = await createSession(ctx);
  assert.equal(session.id, 'ses_test1');
  assert.equal(session.location.directory, ctx.cwd);
  assert.ok(session.projectID);
  assert.equal(typeof session.time.updated, 'number');

  const duplicate = await ctx.req('POST', '/api/session', { body: { id: 'ses_test1', location: { directory: ctx.cwd } } });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.json.data.id, 'ses_test1');

  const stream = ctx.sse();
  await stream.waitFor((e) => e.type === 'server.connected');
  await stream.waitFor((e) => e.type === '__heartbeat', 3000);

  const metadata = { displayText: 'oi visível', comments: [] };
  const prompt = await ctx.req('POST', '/api/session/ses_test1/prompt', {
    body: { id: 'msg_cliente1', text: 'oi', delivery: 'steer', metadata },
  });
  assert.equal(prompt.status, 204, prompt.text);

  // Read-back imediato pelo id do cliente.
  const readBack = await ctx.req('GET', '/api/session/ses_test1/message/msg_cliente1');
  assert.equal(readBack.status, 200, readBack.text);
  assert.equal(readBack.json.data.type, 'user');
  assert.deepEqual(readBack.json.data.metadata, metadata);

  await stream.waitFor((e) => e.type === 'session.execution.succeeded' && e.data.sessionID === 'ses_test1');
  const types = stream.events.map((e) => e.type);
  for (const expected of ['session.execution.started', 'session.step.started', 'session.text.delta', 'session.text.ended', 'session.step.ended']) {
    assert.ok(types.includes(expected), `SSE deveria ter ${expected}: ${types.join(',')}`);
  }
  assert.ok(!stream.events.some((e) => '_tag' in e), 'frame SSE nunca leva _tag');
  const delta = stream.events.find((e) => e.type === 'session.text.delta');
  assert.equal(typeof delta.data.ordinal, 'number');
  assert.ok(delta.data.assistantMessageID);
  await stream.close();

  // Prompt repetido com mesmo id não duplica nem reexecuta.
  const repeat = await ctx.req('POST', '/api/session/ses_test1/prompt', {
    body: { id: 'msg_cliente1', text: 'oi', delivery: 'steer', metadata },
  });
  assert.equal(repeat.status, 204);

  const transcript = await ctx.req('GET', '/api/session/ses_test1/message?order=desc&limit=30');
  assert.equal(transcript.status, 200, transcript.text);
  const messages = transcript.json.data;
  assert.equal(messages[0].type, 'assistant', 'página desc: mais nova primeiro');
  const assistant = messages.find((m) => m.type === 'assistant');
  assert.equal(assistant.id, delta.data.assistantMessageID, 'id do SSE casa com o REST');
  assert.ok(assistant.content.some((p) => p.type === 'text' && p.text.includes('Pi')));
  assert.ok(assistant.tokens && typeof assistant.tokens.input === 'number' && assistant.tokens.cache);
  assert.equal(assistant.model.id, 'fake-1');
  const users = messages.filter((m) => m.id === 'msg_cliente1');
  assert.equal(users.length, 1, 'idempotência: uma cópia só');

  const roots = await ctx.req('GET', '/api/session?parentID=null&archived=false&order=desc&limit=50');
  assert.ok(roots.json.data.some((s) => s.id === 'ses_test1' && !s.parentID));
  const search = await ctx.req('GET', '/api/session?parentID=null&archived=false&order=desc&limit=50&search=oi');
  assert.ok(search.json.data.some((s) => s.id === 'ses_test1'));
});

test('imagem no prompt vira data+mime na leitura e chega ao Pi', async (t) => {
  const ctx = await startBridge(t);
  await createSession(ctx, 'ses_img');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
  const res = await ctx.req('POST', '/api/session/ses_img/prompt', {
    body: {
      id: 'msg_img', text: 'olha isso', delivery: 'steer',
      files: [{ uri: `data:image/png;base64,${png}`, name: 'shot.png' }],
    },
  });
  assert.equal(res.status, 204, res.text);
  await ctx.waitIdle('ses_img');
  const msg = await ctx.req('GET', '/api/session/ses_img/message/msg_img');
  assert.equal(msg.json.data.files[0].data, png);
  assert.equal(msg.json.data.files[0].mime, 'image/png');
  assert.equal(msg.json.data.files[0].uri, undefined, 'não ecoar o data URI do request');
});

test('tool bash + edit com diff + shells', async (t) => {
  const ctx = await startBridge(t);
  await createSession(ctx, 'ses_tool');
  await ctx.req('POST', '/api/session/ses_tool/prompt', { body: { id: 'msg_t1', text: 'USE_TOOL', delivery: 'steer' } });
  await ctx.waitIdle('ses_tool');
  let transcript = await ctx.req('GET', '/api/session/ses_tool/message?order=desc&limit=30');
  let tools = transcript.json.data.flatMap((m) => m.content ?? []).filter((p) => p.type === 'tool');
  const bash = tools.find((p) => p.name === 'bash');
  assert.ok(bash, JSON.stringify(tools));
  assert.equal(bash.state.status, 'completed');
  assert.ok(bash.state.content.some((c) => c.type === 'text' && c.text.includes('oi')));

  const shells = await ctx.req('GET', `/api/shell?location%5Bdirectory%5D=${ctx.cwd}`);
  assert.ok(shells.json.data.length >= 1);
  const shell = shells.json.data[0];
  const output = await ctx.req('GET', `/api/shell/${shell.id}/output?location%5Bdirectory%5D=${ctx.cwd}&cursor=0&limit=100`);
  assert.ok(output.json.data.output.includes('oi'));
  assert.equal(typeof output.json.data.cursor, 'number');

  await ctx.req('POST', '/api/session/ses_tool/prompt', { body: { id: 'msg_t2', text: 'USE_EDIT', delivery: 'steer' } });
  await ctx.waitIdle('ses_tool');
  transcript = await ctx.req('GET', '/api/session/ses_tool/message?order=desc&limit=30');
  tools = transcript.json.data.flatMap((m) => m.content ?? []).filter((p) => p.type === 'tool');
  const edit = tools.find((p) => p.name === 'edit');
  assert.ok(edit?.state.metadata?.files?.[0]?.patch?.includes('+novo'), JSON.stringify(edit));
});

test('subagente vira sessão filha virtual listável com transcript', async (t) => {
  const ctx = await startBridge(t);
  await createSession(ctx, 'ses_pai');
  const stream = ctx.sse();
  await stream.waitFor((e) => e.type === 'server.connected');
  await ctx.req('POST', '/api/session/ses_pai/prompt', { body: { id: 'msg_sub', text: 'USE_SUBAGENT', delivery: 'steer' } });
  const created = await stream.waitFor((e) => e.type === 'session.created' && e.data.parentID === 'ses_pai');
  const childId = created.data.sessionID;
  await ctx.waitIdle('ses_pai');
  await stream.close();

  const children = await ctx.req('GET', '/api/session?parentID=ses_pai&order=desc&limit=100');
  assert.equal(children.json.data.length, 1, JSON.stringify(children.json.data));
  const child = children.json.data[0];
  assert.equal(child.id, childId);
  assert.equal(child.parentID, 'ses_pai');
  assert.match(child.title, /scout/);

  const roots = await ctx.req('GET', '/api/session?parentID=null&archived=false&order=desc&limit=50');
  assert.ok(!roots.json.data.some((s) => s.id === childId), 'filha não aparece como raiz');

  const childTranscript = await ctx.req('GET', `/api/session/${childId}/message?order=desc&limit=30`);
  assert.ok(childTranscript.json.data.length >= 2, JSON.stringify(childTranscript.json.data));
  assert.ok(childTranscript.json.data.some((m) => m.type === 'assistant'));

  const parentTranscript = await ctx.req('GET', '/api/session/ses_pai/message?order=desc&limit=30');
  const tool = parentTranscript.json.data.flatMap((m) => m.content ?? []).find((p) => p.type === 'tool' && p.name === 'subagent');
  assert.equal(tool.state.metadata.sessionID, childId);

  const active = await ctx.req('GET', '/api/session/active');
  assert.ok(!active.json.data[childId], 'filha concluída sai do active');
});

test('subagente parallel gera duas filhas', async (t) => {
  const ctx = await startBridge(t);
  await createSession(ctx, 'ses_par');
  await ctx.req('POST', '/api/session/ses_par/prompt', { body: { id: 'msg_par', text: 'USE_SUBAGENT SUBAGENT_PARALLEL', delivery: 'steer' } });
  await ctx.waitIdle('ses_par');
  const children = await ctx.req('GET', '/api/session?parentID=ses_par&order=desc&limit=100');
  assert.equal(children.json.data.length, 2, JSON.stringify(children.json.data.map((c) => c.title)));
});

test('permissão (confirm) e form (select) com settle-checks', async (t) => {
  const ctx = await startBridge(t);
  await createSession(ctx, 'ses_perm');
  const stream = ctx.sse();
  await stream.waitFor((e) => e.type === 'server.connected');
  await ctx.req('POST', '/api/session/ses_perm/prompt', { body: { id: 'msg_perm', text: 'ASK_CONFIRM', delivery: 'steer' } });
  await stream.waitFor((e) => e.type === 'permission.asked');
  const perms = await ctx.req('GET', `/api/permission/request?location%5Bdirectory%5D=${ctx.cwd}`);
  assert.equal(perms.json.data.length, 1, JSON.stringify(perms.json));
  const perm = perms.json.data[0];
  assert.equal(perm.sessionID, 'ses_perm');
  assert.ok(Array.isArray(perm.resources));

  const reply = await ctx.req('POST', `/api/session/ses_perm/permission/${perm.id}/reply`, { body: { decision: 'once' } });
  assert.equal(reply.status, 200);
  const settled = await ctx.req('GET', `/api/session/ses_perm/permission/${perm.id}`);
  assert.equal(settled.status, 404);
  assert.notEqual(settled.json._tag, 'LocationNotFoundError');
  const replyAgain = await ctx.req('POST', `/api/session/ses_perm/permission/${perm.id}/reply`, { body: { decision: 'once' } });
  assert.equal(replyAgain.status, 404);
  await ctx.waitIdle('ses_perm');
  let transcript = await ctx.req('GET', '/api/session/ses_perm/message?order=desc&limit=10');
  assert.ok(JSON.stringify(transcript.json.data).includes('confirmado'));

  await ctx.req('POST', '/api/session/ses_perm/prompt', { body: { id: 'msg_form', text: 'ASK_SELECT', delivery: 'steer' } });
  await stream.waitFor((e) => e.type === 'form.created');
  const forms = await ctx.req('GET', `/api/form?location%5Bdirectory%5D=${ctx.cwd}`);
  assert.equal(forms.json.data.length, 1, JSON.stringify(forms.json));
  const form = forms.json.data[0];
  assert.equal(form.fields[0].type, 'string', 'escolha única é string+options, nunca select');
  assert.ok(form.fields[0].options.length >= 2);
  const answer = { value: form.fields[0].options[0].value };
  const formReply = await ctx.req('POST', `/api/session/ses_perm/form/${form.id}/reply`, { body: { answer } });
  assert.equal(formReply.status, 200);
  const formAgain = await ctx.req('POST', `/api/session/ses_perm/form/${form.id}/reply`, { body: { answer } });
  assert.equal(formAgain.status, 409, 'form resolvido repetido é 409');
  const state = await ctx.req('GET', `/api/session/ses_perm/form/${form.id}`);
  assert.equal(state.json.data.state.status, 'answered');
  assert.deepEqual(state.json.data.state.answer, answer);
  await ctx.waitIdle('ses_perm');

  // cancelForm agenda recheck de goal igual ao replyForm.
  await ctx.req('POST', '/api/session/ses_perm/prompt', { body: { id: 'msg_form2', text: 'ASK_SELECT', delivery: 'steer' } });
  await stream.waitFor((e) => e.type === 'form.created'
    && stream.events.filter((x) => x.type === 'form.created').length >= 2);
  const forms2 = await ctx.req('GET', `/api/form?location%5Bdirectory%5D=${ctx.cwd}`);
  assert.equal(forms2.json.data.length, 1, JSON.stringify(forms2.json));
  const runtime = ctx.bridge.runtime;
  for (const timer of runtime._goalTimers.get('ses_perm') ?? []) clearTimeout(timer);
  runtime._goalTimers.delete('ses_perm');
  const cancelled = await ctx.req('DELETE', `/api/session/ses_perm/form/${forms2.json.data[0].id}`);
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.ok(runtime._goalTimers.has('ses_perm'), 'cancelForm agendou recheck de goal');
  await ctx.waitIdle('ses_perm');
  await stream.close();
});

test('queue/steer/inbox, interrupt e wait', async (t) => {
  const ctx = await startBridge(t, { env: { FAKE_PI_DELAY_MS: '600' } });
  await createSession(ctx, 'ses_fila');
  await ctx.req('POST', '/api/session/ses_fila/prompt', { body: { id: 'msg_slow', text: 'SLOW', delivery: 'steer' } });
  await ctx.req('POST', '/api/session/ses_fila/prompt', { body: { id: 'msg_queue', text: 'depois', delivery: 'queue' } });
  const inbox = await ctx.req('GET', '/api/session/ses_fila/inbox');
  assert.ok(inbox.json.data.some((i) => i.id === 'msg_queue' && i.delivery === 'queue'), JSON.stringify(inbox.json.data));

  const patch = await ctx.req('PATCH', '/api/session/ses_fila/inbox/msg_queue', { body: { delivery: 'steer' } });
  assert.equal(patch.status, 204);
  const inbox2 = await ctx.req('GET', '/api/session/ses_fila/inbox');
  assert.equal(inbox2.json.data.find((i) => i.id === 'msg_queue')?.delivery, 'steer');

  const cancel = await ctx.req('DELETE', '/api/session/ses_fila/inbox/msg_queue');
  assert.equal(cancel.status, 204);
  const cancelAgain = await ctx.req('DELETE', '/api/session/ses_fila/inbox/msg_queue');
  assert.equal(cancelAgain.status, 204, 'DELETE inbox é sempre 204');

  const active = await ctx.req('GET', '/api/session/active');
  assert.ok(active.json.data.ses_fila, 'sessão lenta consta ativa');
  const interrupt = await ctx.req('POST', '/api/session/ses_fila/interrupt?resume=true');
  assert.deepEqual(interrupt.json, { interrupted: true });
  const wait = await ctx.req('POST', '/api/experimental/session/ses_fila/wait');
  assert.equal(wait.status, 204);
  const interruptIdle = await ctx.req('POST', '/api/session/ses_fila/interrupt?resume=true');
  assert.deepEqual(interruptIdle.json, { interrupted: false });
});

test('rename, archive verificado, fork, modelo, agente, move, revert, export, delete', async (t) => {
  const ctx = await startBridge(t);
  await createSession(ctx, 'ses_mut');
  await ctx.req('POST', '/api/session/ses_mut/prompt', { body: { id: 'msg_mut', text: 'oi mut', delivery: 'steer' } });
  await ctx.waitIdle('ses_mut');

  await ctx.req('PATCH', '/api/session/ses_mut', { body: { title: 'Título novo' } });
  let got = await ctx.req('GET', '/api/session/ses_mut');
  assert.equal(got.json.data.title, 'Título novo');

  await ctx.req('PATCH', '/api/session/ses_mut', { body: { archived: true } });
  got = await ctx.req('GET', '/api/session/ses_mut');
  assert.equal(typeof got.json.data.time.archived, 'number', 'archive precisa gravar time.archived');
  const archived = await ctx.req('GET', '/api/session?parentID=null&archived=true&order=desc&limit=50');
  assert.ok(arquivedHas(archived, 'ses_mut'));
  await ctx.req('PATCH', '/api/session/ses_mut', { body: { archived: false } });
  got = await ctx.req('GET', '/api/session/ses_mut');
  assert.equal(got.json.data.time.archived, undefined);

  const model = await ctx.req('POST', '/api/session/ses_mut/model', {
    body: { model: { id: 'fake-1', providerID: 'fake', variant: 'high' } },
  });
  assert.equal(model.status, 204, model.text);
  got = await ctx.req('GET', '/api/session/ses_mut');
  assert.equal(got.json.data.model.variant, 'high');

  const agent = await ctx.req('POST', '/api/session/ses_mut/agent', { body: { agent: 'scout' } });
  assert.equal(agent.status, 204);
  got = await ctx.req('GET', '/api/session/ses_mut');
  assert.equal(got.json.data.agent, 'scout');
  await ctx.req('POST', '/api/session/ses_mut/agent', { body: { agent: 'pi' } });

  const fork = await ctx.req('POST', '/api/session/ses_mut/fork', { body: {} });
  assert.equal(fork.status, 200, fork.text);
  assert.notEqual(fork.json.data.id, 'ses_mut');
  assert.equal(fork.json.data.parentID, undefined, 'fork é raiz');

  const compact = await ctx.req('POST', '/api/session/ses_mut/compact', { body: {} });
  assert.equal(compact.status, 204);
  await new Promise((r) => setTimeout(r, 400));
  const transcript = await ctx.req('GET', '/api/session/ses_mut/message?order=desc&limit=30');
  assert.ok(transcript.json.data.some((m) => m.type === 'compaction'), JSON.stringify(transcript.json.data.map((m) => m.type)));

  const exported = await ctx.req('GET', '/api/experimental/session/ses_mut/export');
  assert.equal(exported.json.data.info.id, 'ses_mut');
  assert.ok(Array.isArray(exported.json.data.messages) && exported.json.data.messages.length >= 2);

  await ctx.req('POST', '/api/session/ses_mut/revert/stage', { body: { messageID: 'msg_mut' } });
  got = await ctx.req('GET', '/api/session/ses_mut');
  assert.equal(got.json.data.revert.messageID, 'msg_mut');
  await ctx.req('DELETE', '/api/session/ses_mut/revert');
  got = await ctx.req('GET', '/api/session/ses_mut');
  assert.equal(got.json.data.revert, undefined);

  const other = join(ctx.root, 'outra-pasta');
  await mkdir(other, { recursive: true });
  const move = await ctx.req('POST', '/api/session/ses_mut/move', { body: { directory: other } });
  assert.equal(move.status, 204, move.text);
  got = await ctx.req('GET', '/api/session/ses_mut');
  assert.equal(got.json.data.location.directory, other);

  const del = await ctx.req('DELETE', '/api/session/ses_mut');
  assert.equal(del.status, 204);
  const gone = await ctx.req('GET', '/api/session/ses_mut');
  assert.equal(gone.status, 404);
});

function arquivedHas(res, id) {
  return res.json.data.some((s) => s.id === id);
}

test('comando slash, comando desconhecido e generate', async (t) => {
  const ctx = await startBridge(t);
  await createSession(ctx, 'ses_cmd');
  const unknown = await ctx.req('POST', '/api/session/ses_cmd/command', {
    body: { name: 'nao-existe', text: '', delivery: 'steer' },
  });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.json._tag, 'CommandExecutionError');
  assert.match(unknown.json.message, /nao-existe/);

  const gen = await ctx.req('POST', '/api/session/ses_cmd/generate', { body: { prompt: 'pergunta lateral' } });
  assert.equal(gen.status, 200, gen.text);
  assert.equal(typeof gen.json.data.text, 'string');
  assert.ok(gen.json.data.text.length > 0);
  const transcript = await ctx.req('GET', '/api/session/ses_cmd/message?order=desc&limit=10');
  assert.equal(transcript.json.data.length, 0, 'generate não entra no transcript');
});

test('arquivos: list, find, read com Range, traversal bloqueado, upload', async (t) => {
  const ctx = await startBridge(t);
  const list = await ctx.req('GET', `/api/fs/list?path=${encodeURIComponent(ctx.cwd)}`);
  assert.equal(list.json.location.directory, ctx.cwd);
  assert.ok(list.json.data.some((e) => e.path === 'src' && e.type === 'directory'));

  const find = await ctx.req('GET', `/api/fs/find?location%5Bdirectory%5D=${ctx.cwd}&query=a.txt&type=file&limit=10`);
  assert.ok(find.json.data.some((e) => e.path.endsWith('a.txt')), JSON.stringify(find.json.data));

  const read = await ctx.req('GET', `/api/fs/read/src/a.txt?location%5Bdirectory%5D=${ctx.cwd}`);
  assert.equal(read.status, 200);
  assert.match(read.text, /velho/);

  const ranged = await fetch(`${ctx.base}/api/fs/read/src/a.txt?location%5Bdirectory%5D=${ctx.cwd}`, {
    headers: { Authorization: ctx.auth, Range: 'bytes=0-4' },
  });
  assert.equal(ranged.status, 206);
  assert.equal(await ranged.text(), 'velho');
  assert.match(ranged.headers.get('content-range'), /^bytes 0-4\//);

  const traversal = await ctx.req('GET', `/api/fs/read/..%2F..%2Fstate%2Fstate.json?location%5Bdirectory%5D=${ctx.cwd}`);
  assert.equal(traversal.status, 404, 'path traversal não pode vazar');

  const info = await ctx.req('GET', '/api/info');
  const dest = join(info.json.paths.tmp, 'uploads', 'teste-uuid', 'anexo.txt');
  const upload = await ctx.req('POST', `/api/experimental/fs/write?path=${encodeURIComponent(dest)}`, {
    body: Buffer.from('conteúdo do anexo'), raw: true,
    headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(upload.status, 200, upload.text);
  assert.equal(upload.json.data.path, dest);
  assert.equal(await readFile(dest, 'utf8'), 'conteúdo do anexo');

  const outside = await ctx.req('POST', `/api/experimental/fs/write?path=${encodeURIComponent(join(ctx.cwd, 'evil.txt'))}`, {
    body: Buffer.from('x'), raw: true, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(outside.status, 404, 'upload fora do tmp é recusado');

  const media404 = await ctx.req('GET', `/api/experimental/media/${'0'.repeat(64)}`);
  assert.equal(media404.status, 404);
});

test('paginação de sessões e mensagens por cursor', async (t) => {
  const ctx = await startBridge(t);
  for (let i = 0; i < 5; i += 1) await createSession(ctx, `ses_page${i}`);
  const page1 = await ctx.req('GET', '/api/session?parentID=null&archived=false&order=desc&limit=2');
  assert.equal(page1.json.data.length, 2);
  assert.ok(page1.json.cursor.next);
  const page2 = await ctx.req('GET', `/api/session?limit=2&cursor=${encodeURIComponent(page1.json.cursor.next)}`);
  assert.equal(page2.json.data.length, 2);
  const ids = new Set([...page1.json.data, ...page2.json.data].map((s) => s.id));
  assert.equal(ids.size, 4, 'cursor não repete itens');

  await ctx.req('POST', '/api/session/ses_page0/prompt', { body: { id: 'msg_p1', text: 'um', delivery: 'steer' } });
  await ctx.waitIdle('ses_page0');
  await ctx.req('POST', '/api/session/ses_page0/prompt', { body: { id: 'msg_p2', text: 'dois', delivery: 'steer' } });
  await ctx.waitIdle('ses_page0');
  const m1 = await ctx.req('GET', '/api/session/ses_page0/message?order=desc&limit=2');
  assert.equal(m1.json.data.length, 2);
  assert.ok(m1.json.cursor.next);
  const m2 = await ctx.req('GET', `/api/session/ses_page0/message?limit=2&cursor=${encodeURIComponent(m1.json.cursor.next)}`);
  assert.ok(m2.json.data.length >= 1);
  const mids = new Set([...m1.json.data, ...m2.json.data].map((m) => m.id));
  assert.equal(mids.size, m1.json.data.length + m2.json.data.length);
});

test('restart da ponte reconstrói sessões, filha virtual e arquivada', async (t) => {
  const ctx = await startBridge(t);
  await createSession(ctx, 'ses_restart');
  await ctx.req('POST', '/api/session/ses_restart/prompt', { body: { id: 'msg_r', text: 'USE_SUBAGENT', delivery: 'steer' } });
  await ctx.waitIdle('ses_restart');
  await ctx.req('PATCH', '/api/session/ses_restart', { body: { archived: true } });
  const childrenBefore = await ctx.req('GET', '/api/session?parentID=ses_restart&order=desc&limit=100');
  assert.equal(childrenBefore.json.data.length, 1);
  const childId = childrenBefore.json.data[0].id;
  await ctx.bridge.close();

  const bridge2 = await createBridge(ctx.config);
  const { port } = await bridge2.listen();
  t.after(() => bridge2.close().catch(() => {}));
  const auth = ctx.auth;
  const get = async (path) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { Authorization: auth } });
    return { status: res.status, json: await res.json() };
  };
  const children = await get('/api/session?parentID=ses_restart&order=desc&limit=100');
  assert.equal(children.json.data.length, 1, 'filha virtual reconstruída do toolResult persistido');
  assert.equal(children.json.data[0].id, childId, 'id da filha é estável entre restarts');
  const session = await get('/api/session/ses_restart');
  assert.equal(typeof session.json.data.time.archived, 'number');
  const childTranscript = await get(`/api/session/${childId}/message?order=desc&limit=30`);
  assert.ok(childTranscript.json.data.length >= 2);
});

test('Pi real sem modelo: info, catálogo vazio e prompt com erro honesto', { skip: !existsSync(REAL_PI) && 'pi real não instalado' }, async (t) => {
  const ctx = await startBridge(t, { piBin: REAL_PI });
  const info = await ctx.req('GET', '/api/info');
  assert.equal(info.status, 200);
  const models = await ctx.req('GET', `/api/model?location%5Bdirectory%5D=${ctx.cwd}`);
  assert.equal(models.status, 200, models.text);
  assert.deepEqual(models.json.data, [], 'sem login no Pi, catálogo vazio (não inventa modelo)');
  await createSession(ctx, 'ses_real');
  const prompt = await ctx.req('POST', '/api/session/ses_real/prompt', {
    body: { id: 'msg_real', text: 'oi', delivery: 'steer' },
  });
  // Aceito com erro no transcript OU recusado com CommandExecutionError:
  // o que não pode é travar nem fingir sucesso silencioso.
  if (prompt.status === 204) {
    await ctx.waitIdle('ses_real', 20000);
    const transcript = await ctx.req('GET', '/api/session/ses_real/message?order=desc&limit=10');
    const text = JSON.stringify(transcript.json.data);
    assert.match(text, /error|model|login|provider/i, `erro visível no transcript: ${text.slice(0, 400)}`);
  } else {
    assert.equal(prompt.json._tag, 'CommandExecutionError');
  }
});

test('Pi real + mock OpenAI local: turno completo com tool call via ponte', { skip: !existsSync(REAL_PI) && 'pi real não instalado' }, async (t) => {
  const mock = await startMockOpenAI({ port: 0 });
  t.after(() => mock.close().catch(() => {}));
  const ctx = await startBridge(t, {
    piBin: REAL_PI,
    env: { PI_OFFLINE: '1' },
    setup: async (root) => {
      await mkdir(join(root, 'agent'), { recursive: true });
      await writeFile(join(root, 'agent', 'models.json'), JSON.stringify({
        providers: {
          fake: {
            baseUrl: mock.url, api: 'openai-completions', apiKey: 'fake-key',
            models: [{
              id: 'fake-1', name: 'Fake One', reasoning: true,
              input: ['text', 'image'], contextWindow: 128000, maxTokens: 8192,
              cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
            }],
          },
        },
      }));
    },
  });
  const models = await ctx.req('GET', `/api/model?location%5Bdirectory%5D=${ctx.cwd}`);
  assert.deepEqual(models.json.data.map((m) => `${m.providerID}/${m.modelID}`), ['fake/fake-1']);
  await createSession(ctx, 'ses_real_mock');
  const stream = ctx.sse();
  await stream.waitFor((e) => e.type === 'server.connected');
  const prompt = await ctx.req('POST', '/api/session/ses_real_mock/prompt', {
    body: { id: 'msg_real_mock', text: 'USE_TOOL', delivery: 'steer' },
  });
  assert.equal(prompt.status, 204, prompt.text);
  await stream.waitFor((e) => e.type === 'session.execution.succeeded', 20000);
  const types = stream.events.map((e) => e.type);
  assert.ok(types.includes('session.tool.called'), types.join(','));
  assert.ok(types.includes('session.tool.success'), types.join(','));
  assert.ok(types.includes('session.text.delta'), types.join(','));
  await stream.close();
  const transcript = await ctx.req('GET', '/api/session/ses_real_mock/message?order=desc&limit=30');
  const tools = transcript.json.data.flatMap((m) => m.content ?? []).filter((p) => p.type === 'tool');
  const bash = tools.find((p) => p.name === 'bash');
  assert.ok(bash, JSON.stringify(transcript.json.data).slice(0, 800));
  assert.equal(bash.state.status, 'completed');
  assert.ok(bash.state.content.some((c) => c.type === 'text' && c.text.includes('oi')));
  const assistants = transcript.json.data.filter((m) => m.type === 'assistant');
  assert.ok(assistants.some((m) => JSON.stringify(m.content).includes('Ferramenta retornou')));
  assert.ok(mock.requests.length >= 2, 'mock recebeu as chamadas do Pi real');
});

test('regressões do crítico: fork raiz e delete de filha não ressuscitam após refresh', async (t) => {
  const ctx = await startBridge(t);
  await createSession(ctx, 'ses_reg');
  await ctx.req('POST', '/api/session/ses_reg/prompt', { body: { id: 'msg_reg1', text: 'USE_SUBAGENT', delivery: 'steer' } });
  await ctx.waitIdle('ses_reg');
  const children = await ctx.req('GET', '/api/session?parentID=ses_reg&order=desc&limit=100');
  assert.equal(children.json.data.length, 1);
  const childId = children.json.data[0].id;

  const fork = await ctx.req('POST', '/api/session/ses_reg/fork', { body: {} });
  assert.equal(fork.status, 200, fork.text);
  const forkId = fork.json.data.id;

  const del = await ctx.req('DELETE', `/api/session/${childId}`);
  assert.equal(del.status, 204, del.text);

  // Refresh forçado = o que acontece após restart/scan: nada ressuscita,
  // fork continua raiz (não vira filha do original).
  await ctx.bridge.runtime.refreshSessions({ force: true });
  const childrenAfter = await ctx.req('GET', '/api/session?parentID=ses_reg&order=desc&limit=100');
  assert.equal(childrenAfter.json.data.length, 0, 'filha deletada não pode ressuscitar');
  const roots = await ctx.req('GET', '/api/session?parentID=null&archived=false&order=desc&limit=50');
  assert.ok(roots.json.data.some((s) => s.id === forkId), 'fork continua raiz após refresh');
  const forkGot = await ctx.req('GET', `/api/session/${forkId}`);
  assert.equal(forkGot.json.data.parentID, undefined);
});

test('regressões do crítico: prompt duplicado concorrente, cursor forjado, symlink, wait virtual', async (t) => {
  const ctx = await startBridge(t);
  await createSession(ctx, 'ses_conc');

  const [a, b] = await Promise.all([
    ctx.req('POST', '/api/session/ses_conc/prompt', { body: { id: 'msg_dup', text: 'oi duplicado', delivery: 'steer' } }),
    ctx.req('POST', '/api/session/ses_conc/prompt', { body: { id: 'msg_dup', text: 'oi duplicado', delivery: 'steer' } }),
  ]);
  assert.equal(a.status, 204, a.text);
  assert.equal(b.status, 204, b.text);
  await ctx.waitIdle('ses_conc');
  const transcript = await ctx.req('GET', '/api/session/ses_conc/message?order=desc&limit=30');
  const users = transcript.json.data.filter((m) => m.type === 'user' && JSON.stringify(m).includes('oi duplicado'));
  assert.equal(users.length, 1, 'mesmo id concorrente vira uma mensagem só');

  const forged = Buffer.from(JSON.stringify({ f: { search: 123, parentID: {} }, o: -5 })).toString('base64url');
  const list = await ctx.req('GET', `/api/session?cursor=${forged}&limit=10`);
  assert.equal(list.status, 200, list.text);
  const forgedMsg = Buffer.from(JSON.stringify({ o: 'lixo' })).toString('base64url');
  const msgs = await ctx.req('GET', `/api/session/ses_conc/message?cursor=${forgedMsg}&limit=10`);
  assert.equal(msgs.status, 200, msgs.text);
  assert.ok(msgs.json.data.length >= 1, 'cursor inválido cai para a primeira página');

  await writeFile(join(ctx.root, 'segredo.txt'), 'não vaza\n');
  await symlink(join(ctx.root, 'segredo.txt'), join(ctx.cwd, 'link.txt'));
  const viaLink = await ctx.req('GET', `/api/fs/read/link.txt?location%5Bdirectory%5D=${ctx.cwd}`);
  assert.equal(viaLink.status, 404, 'symlink para fora do cwd não pode vazar');

  // wait em filha virtual running segura até o timeout (nunca idle imediato).
  const runtime = ctx.bridge.runtime;
  runtime.sessions.set('ses_sub_wait', {
    kind: 'virtual', id: 'ses_sub_wait', parentID: 'ses_conc', cwd: ctx.cwd,
    status: 'running', title: 'scout: x', createdMs: Date.now(), updatedMs: Date.now(),
    messages: [], agent: 'scout', task: 'x',
  });
  const started = Date.now();
  const idle = await runtime.waitIdle(runtime.sessions.get('ses_sub_wait'), 400);
  assert.equal(idle, false);
  assert.ok(Date.now() - started >= 350, 'wait segurou o long-poll');
  runtime.sessions.delete('ses_sub_wait');
});

test('sondas adversariais: JSON inválido, inexistente, virtual, Range, SSE sem auth, 2 streams, upgrade WS', async (t) => {
  const ctx = await startBridge(t);
  await createSession(ctx, 'ses_adv');

  const badJson = await ctx.req('POST', '/api/session/ses_adv/prompt', {
    body: '{quebrado', raw: true, headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json._tag, 'InvalidRequestError');

  const missing = await ctx.req('GET', '/api/session/ses_nao_existe');
  assert.equal(missing.status, 404);
  const missingPrompt = await ctx.req('POST', '/api/session/ses_nao_existe/prompt', { body: { id: 'msg_x', text: 'oi' } });
  assert.equal(missingPrompt.status, 404);

  const range = await fetch(`${ctx.base}/api/fs/read/src/a.txt?location%5Bdirectory%5D=${ctx.cwd}`, {
    headers: { Authorization: ctx.auth, Range: 'bytes=99999-' },
  });
  assert.equal(range.status, 416);
  await range.text();

  const sseNoAuth = await fetch(`${ctx.base}/api/event`);
  assert.equal(sseNoAuth.status, 401);
  await sseNoAuth.text();

  const s1 = ctx.sse();
  const s2 = ctx.sse();
  await s1.waitFor((e) => e.type === 'server.connected');
  await s2.waitFor((e) => e.type === 'server.connected');
  await ctx.req('POST', '/api/session/ses_adv/prompt', { body: { id: 'msg_adv', text: 'USE_SUBAGENT', delivery: 'steer' } });
  await s1.waitFor((e) => e.type === 'session.execution.succeeded');
  await s2.waitFor((e) => e.type === 'session.execution.succeeded');
  await s1.close();
  await s2.close();

  const children = await ctx.req('GET', '/api/session?parentID=ses_adv&order=desc&limit=10');
  assert.equal(children.json.data.length, 1);
  const virtualPrompt = await ctx.req('POST', `/api/session/${children.json.data[0].id}/prompt`, {
    body: { id: 'msg_virtual', text: 'oi' },
  });
  assert.equal(virtualPrompt.status, 400);
  assert.equal(virtualPrompt.json._tag, 'CommandExecutionError');

  // Upgrade WebSocket (client-MCP ausente) = 404 desenhado, sem dados.
  const { connect } = await import('node:net');
  const port = Number(new URL(ctx.base).port);
  const upgradeResponse = await new Promise((resolvePromise, rejectPromise) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write('GET /api/client-mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
    });
    let data = '';
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('end', () => resolvePromise(data));
    socket.on('error', rejectPromise);
    setTimeout(() => { socket.destroy(); resolvePromise(data); }, 3000);
  });
  assert.match(upgradeResponse, /^HTTP\/1\.1 404/);
});

test('CLI subprocesso: sobe imprimindo pareamento, --pair gera código novo, SIGTERM encerra limpo', async (t) => {
  const { spawn, execFile } = await import('node:child_process');
  const root = await mkdtemp(join(tmpdir(), 'pi-bridge-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => {}));
  const bin = join(HERE, '..', 'bin', 'pi-mobile-bridge.mjs');
  const args = [
    '--host', '127.0.0.1', '--port', '0',
    '--pi-bin', FAKE_PI,
    '--agent-dir', join(root, 'agent'),
    '--session-dir', join(root, 'agent', 'sessions'),
    '--state-dir', join(root, 'state'),
    '--tmp-dir', join(root, 'tmp'),
    '--cwd', root,
  ];
  const child = spawn(process.execPath, [bin, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  const deadline = Date.now() + 10000;
  while (!out.includes('Pareamento') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.match(out, /Pi Mobile/);
  assert.match(out, /Ponte no ar/);
  assert.match(out, /Código: \S+/);
  assert.match(out, /username "pi"/);
  const link = /Link:\s+(http:\/\/127\.0\.0\.1:\d+\/auth\/connect\/\S+)/.exec(out)?.[1];
  assert.ok(link, out);
  const redeem = await fetch(link);
  assert.equal(redeem.status, 200);
  const { token } = await redeem.json();
  assert.match(token, /^[0-9]{10,}\.[A-Za-z0-9_-]{20,}$/);

  // --pair com a ponte rodando: código novo, uso único, mesmo state dir.
  const pairOut = await new Promise((resolvePromise, rejectPromise) => {
    execFile(process.execPath, [bin, '--pair', ...args], (err, stdout) => (err ? rejectPromise(err) : resolvePromise(stdout)));
  });
  assert.match(pairOut, /Código: \S+/);
  const pairLink = /Link:\s+(http:\/\/127\.0\.0\.1:\d+\/auth\/connect\/\S+)/.exec(pairOut)?.[1];
  // O link do --pair usa a porta das flags (0 aqui); troca pela porta real.
  const realPort = new URL(link).port;
  const fixed = pairLink.replace(/:0\//, `:${realPort}/`);
  const redeem2 = await fetch(fixed);
  assert.equal(redeem2.status, 200);
  await redeem2.text();
  const redeemAgain = await fetch(fixed);
  assert.equal(redeemAgain.status, 401, 'código de pareamento é uso único');
  await redeemAgain.text();

  child.kill('SIGTERM');
  const exitCode = await new Promise((resolvePromise) => child.on('exit', (code) => resolvePromise(code)));
  assert.equal(exitCode, 0);
});

test('regressões rodada 2: interrupt entrega queue vivo, tipos forjados 400, fs/read com erro não derruba', async (t) => {
  const ctx = await startBridge(t, { env: { FAKE_PI_DELAY_MS: '700' } });
  await createSession(ctx, 'ses_intq');
  await ctx.req('POST', '/api/session/ses_intq/prompt', { body: { id: 'msg_slow2', text: 'SLOW', delivery: 'steer' } });
  await ctx.req('POST', '/api/session/ses_intq/prompt', { body: { id: 'msg_queued2', text: 'entrega depois do interrupt', delivery: 'queue' } });
  const interrupt = await ctx.req('POST', '/api/session/ses_intq/interrupt?resume=true');
  assert.deepEqual(interrupt.json, { interrupted: true });
  await ctx.waitIdle('ses_intq', 15000);
  const transcript = await ctx.req('GET', '/api/session/ses_intq/message?order=desc&limit=30');
  assert.ok(
    transcript.json.data.some((m) => m.type === 'user' && JSON.stringify(m).includes('entrega depois do interrupt')),
    'item queue precisa ser entregue após interrupt, não ficar preso na inbox',
  );
  const inbox = await ctx.req('GET', '/api/session/ses_intq/inbox');
  assert.equal(inbox.json.data.length, 0);

  const badDir = await ctx.req('POST', '/api/session', { body: { id: 'ses_bad', location: { directory: 123 } } });
  assert.equal(badDir.status, 400);
  const projects = await ctx.req('GET', '/api/project');
  assert.equal(projects.status, 200, 'tipo forjado não envenena /api/project');
  const arrayBody = await ctx.req('POST', '/api/session/ses_intq/prompt', { body: '[]', raw: true, headers: { 'Content-Type': 'application/json' } });
  assert.equal(arrayBody.status, 400);
  const badFile = await ctx.req('POST', '/api/session/ses_intq/prompt', {
    body: { id: 'msg_badfile', text: 'oi', files: [{ uri: 'data:text/plain;base64,aGk=', name: 42 }] },
  });
  assert.equal(badFile.status, 400);
  const badUri = await ctx.req('POST', '/api/session/ses_intq/prompt', {
    body: { id: 'msg_baduri', text: 'oi', files: [{ uri: 'file://%E0%A4%A' }] },
  });
  assert.equal(badUri.status, 400);

  // Erro de IO na leitura (EIO em /proc/self/mem) não pode matar a ponte.
  try {
    const res = await fetch(`${ctx.base}/api/fs/read/mem?location%5Bdirectory%5D=/proc/self`, {
      headers: { Authorization: ctx.auth },
    });
    await res.text().catch(() => {});
  } catch { /* conexão destruída é aceitável; processo morto não */ }
  const info = await ctx.req('GET', '/api/info');
  assert.equal(info.status, 200, 'ponte continua viva após erro de leitura');
});

test('regressões rodada 2: spawn concorrente com agente é um processo só; appendEntry com newline', async (t) => {
  const logRoot = await mkdtemp(join(tmpdir(), 'pi-bridge-log-'));
  t.after(() => rm(logRoot, { recursive: true, force: true }).catch(() => {}));
  const logPath = join(logRoot, 'fake.log');
  const ctx = await startBridge(t, { env: { FAKE_PI_LOG: logPath } });
  await createSession(ctx, 'ses_spawn');
  const agent = await ctx.req('POST', '/api/session/ses_spawn/agent', { body: { agent: 'scout' } });
  assert.equal(agent.status, 204);
  const [a, b] = await Promise.all([
    ctx.req('POST', '/api/session/ses_spawn/prompt', { body: { id: 'msg_spawn_a', text: 'primeiro', delivery: 'steer' } }),
    ctx.req('POST', '/api/session/ses_spawn/prompt', { body: { id: 'msg_spawn_b', text: 'segundo', delivery: 'steer' } }),
  ]);
  assert.equal(a.status, 204, a.text);
  assert.equal(b.status, 204, b.text);
  await ctx.waitIdle('ses_spawn', 15000);
  const log = await readFile(logPath, 'utf8');
  // Um prompt só (o segundo vira steer no mesmo processo); get_state pode
  // ter +1 do pré-aquecimento do catálogo na subida da ponte.
  const prompts = log.split('\n').filter((line) => line.includes('"type":"prompt"')).length;
  assert.equal(prompts, 1, `um spawn de sessão só (prompt=${prompts})`);
  const transcript = await ctx.req('GET', '/api/session/ses_spawn/message?order=desc&limit=30');
  const users = transcript.json.data.filter((m) => m.type === 'user');
  assert.equal(users.length, 2, 'os dois prompts chegaram');

  // appendEntry em arquivo sem \n final não cola na última linha.
  const file = join(ctx.root, 'sem-newline.jsonl');
  await writeFile(file, '{"type":"session","id":"x","cwd":"/tmp"}\n{"type":"message","id":"aaaaaaaa","parentId":null,"timestamp":"2026-12-29T00:00:00.000Z","message":{"role":"user","content":"oi"}}');
  await ctx.bridge.runtime.appendEntry({ file, updatedMs: 0 }, { type: 'session_info', name: 'nome' });
  const lines = (await readFile(file, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 3);
  for (const line of lines) JSON.parse(line); // todas parseáveis
});

test('regressões rodada 3: cancel/resume=false sem fantasma, state forjado sem 500, delete durante spawn', async (t) => {
  const ctx = await startBridge(t, { env: { FAKE_PI_DELAY_MS: '700' } });
  await createSession(ctx, 'ses_ghost');
  await ctx.req('POST', '/api/session/ses_ghost/prompt', { body: { id: 'msg_slow3', text: 'SLOW', delivery: 'steer' } });
  await ctx.req('POST', '/api/session/ses_ghost/prompt', { body: { id: 'msg_cancel3', text: 'CANCEL-TXT', delivery: 'queue' } });
  const cancel = await ctx.req('DELETE', '/api/session/ses_ghost/inbox/msg_cancel3');
  assert.equal(cancel.status, 204);
  await ctx.req('POST', '/api/session/ses_ghost/prompt', { body: { id: 'msg_drop3', text: 'DROP-TXT', delivery: 'queue' } });
  const interrupt = await ctx.req('POST', '/api/session/ses_ghost/interrupt?resume=false');
  assert.deepEqual(interrupt.json, { interrupted: true });
  await ctx.waitIdle('ses_ghost', 15000);
  const transcript = await ctx.req('GET', '/api/session/ses_ghost/message?order=desc&limit=30');
  const text = JSON.stringify(transcript.json.data);
  assert.ok(!text.includes('CANCEL-TXT'), 'prompt cancelado não vira fantasma');
  assert.ok(!text.includes('DROP-TXT'), 'prompt descartado não vira fantasma');

  // Delete durante spawn (janela alargada via stub de listAgents).
  await createSession(ctx, 'ses_delspawn');
  await ctx.req('POST', '/api/session/ses_delspawn/agent', { body: { agent: 'scout' } });
  const runtime = ctx.bridge.runtime;
  const originalList = runtime.listAgents.bind(runtime);
  const defs = await originalList(ctx.cwd);
  runtime.listAgents = async () => {
    await new Promise((r) => setTimeout(r, 300));
    return defs;
  };
  const promptPromise = ctx.req('POST', '/api/session/ses_delspawn/prompt', {
    body: { id: 'msg_delspawn', text: 'oi', delivery: 'steer' },
  });
  await new Promise((r) => setTimeout(r, 50));
  const del = await ctx.req('DELETE', '/api/session/ses_delspawn');
  assert.equal(del.status, 204, del.text);
  const prompt = await promptPromise;
  runtime.listAgents = originalList;
  assert.equal(prompt.status, 404, `prompt em sessão deletada no spawn: ${prompt.status} ${prompt.text}`);
  const list = await ctx.req('GET', '/api/session?parentID=null&archived=false&order=desc&limit=50');
  assert.ok(!list.json.data.some((s) => s.id === 'ses_delspawn'), 'sessão deletada não ressuscita');
  assert.ok(!runtime.active.has('ses_delspawn'), 'sem processo vazado');
});

test('regressões rodada 3: state.json forjado não gera 500 permanente', async (t) => {
  const ctx = await startBridge(t, {
    setup: async (root, cwd) => {
      await mkdir(join(root, 'state'), { recursive: true });
      await writeFile(join(root, 'state', 'state.json'), JSON.stringify({
        admitted: {
          ses_forged: {
            msg_forjado: {
              id: 'msg_forjado', text: 'texto forjado', piText: 'texto forjado',
              readFiles: [42, { data: 123, mime: 7 }, { data: 'aGk=', mime: 'image/png' }],
              metadata: { comments: 'não-array' },
            },
          },
          ses_ok: { msg_1: { text: 1 } },
        },
        notices: { ses_forged: [{ id: 42, text: 'aviso forjado' }, { text: 'sem id' }] },
        created: { ses_criada: { cwd, createdMs: 'ontem', title: 42, parentID: {} } },
        pendingModel: { ses_forged: { id: 42, providerID: 'fake', variant: 'turbo' } },
        titles: { ses_forged: 42 },
      }));
    },
  });
  await createSession(ctx, 'ses_forged');
  const transcript = await ctx.req('GET', '/api/session/ses_forged/message?order=desc&limit=10');
  assert.equal(transcript.status, 200, transcript.text);
  for (const message of transcript.json.data) {
    assert.equal(typeof message.id, 'string', 'toda mensagem tem id string');
    for (const file of message.files ?? []) {
      assert.equal(typeof file, 'object');
      if (file.data !== undefined) assert.equal(typeof file.data, 'string');
      if (file.mime !== undefined) assert.equal(typeof file.mime, 'string');
    }
  }
  const prompt = await ctx.req('POST', '/api/session/ses_forged/prompt', { body: { id: 'msg_forged', text: 'oi', delivery: 'steer' } });
  assert.equal(prompt.status, 204, prompt.text);
  await ctx.waitIdle('ses_forged');
  const projects = await ctx.req('GET', '/api/project');
  assert.equal(projects.status, 200);
});

test('provedor personalizado: connect grava models.json (merge, 0600, sem vazar chave), lista, renomeia, ativa, remove', async (t) => {
  const ctx = await startBridge(t, {
    setup: async (root) => {
      await mkdir(join(root, 'agent'), { recursive: true });
      await writeFile(join(root, 'agent', 'models.json'), JSON.stringify({
        $schema: 'https://pi.dev/schemas/models.schema.json',
        campoDesconhecido: { preservar: true },
        providers: {
          anthropic: { baseUrl: 'https://proxy.exemplo.com' },
          antigo: {
            name: 'Antigo', baseUrl: 'http://localhost:9999/v1', api: 'openai-completions',
            apiKey: 'chave-antiga', models: [{ id: 'velho-1', name: 'Velho', cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
            extraDoUsuario: 'fica',
          },
        },
      }));
    },
  });
  const stream = ctx.sse();
  await stream.waitFor((e) => e.type === 'server.connected');

  const before = await ctx.req('GET', '/api/integration');
  const integration = before.json.data[0];
  assert.equal(integration.name, 'Provedor personalizado');
  // Built-in (anthropic override) não é listado; customizado existente sim.
  assert.deepEqual(integration.connections.map((c) => c.label), ['Antigo']);
  assert.equal(integration.connections[0].type, 'credential');
  assert.equal(integration.connections[0].method, 'key');
  const form = integration.methods[0].form;
  assert.deepEqual(form.map((f) => f.key), ['name', 'baseUrl', 'models', 'api']);
  assert.equal(form[3].default, 'openai-completions');
  assert.deepEqual(form[3].options.map((o) => o.value),
    ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']);
  assert.ok(!JSON.stringify(before.json).includes('chave-antiga'), 'GET nunca devolve chave');

  const connect = await ctx.req('POST', '/api/integration/pi-custom-provider/connect/key', {
    body: {
      key: 'sk-segredo-123',
      answer: {
        name: 'Meu Provedor Çãö', baseUrl: 'https://api.exemplo.com/v1/',
        models: 'modelo-1, modelo-2', api: 'openai-completions',
      },
    },
  });
  assert.equal(connect.status, 204, connect.text);
  await stream.waitFor((e) => e.type === 'integration.updated');
  await stream.waitFor((e) => e.type === 'model.updated');

  const modelsPath = join(ctx.root, 'agent', 'models.json');
  assert.equal(statSync(modelsPath).mode & 0o777, 0o600, 'models.json com chave é 0600');
  const doc = JSON.parse(await readFile(modelsPath, 'utf8'));
  assert.deepEqual(doc.campoDesconhecido, { preservar: true }, 'campo desconhecido preservado');
  assert.equal(doc.providers.anthropic.baseUrl, 'https://proxy.exemplo.com', 'built-in preservado');
  assert.equal(doc.providers.antigo.extraDoUsuario, 'fica', 'provedor existente preservado');
  const mine = doc.providers['meu-provedor-cao'];
  assert.ok(mine, `slug derivado do nome: ${Object.keys(doc.providers)}`);
  assert.equal(mine.name, 'Meu Provedor Çãö');
  assert.equal(mine.baseUrl, 'https://api.exemplo.com/v1', 'barra final removida');
  assert.equal(mine.apiKey, 'sk-segredo-123');
  assert.deepEqual(mine.models.map((m) => m.id), ['modelo-1', 'modelo-2']);
  assert.deepEqual(mine.models[0].cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

  const after = await ctx.req('GET', '/api/integration');
  assert.deepEqual(after.json.data[0].connections.map((c) => c.label).sort(),
    ['Antigo', 'Meu Provedor Çãö']);
  assert.ok(!JSON.stringify(after.json).includes('sk-segredo-123'), 'chave não vaza no GET');
  const credentialId = after.json.data[0].connections.find((c) => c.label.startsWith('Meu')).id;

  // Reconectar mesmo nome atualiza (não duplica), chave vazia vira dummy local.
  const reconnect = await ctx.req('POST', '/api/integration/pi-custom-provider/connect/key', {
    body: { key: '', answer: { name: 'Meu Provedor Çãö', baseUrl: 'http://localhost:11434/v1', models: 'modelo-1' } },
  });
  assert.equal(reconnect.status, 204, reconnect.text);
  const doc2 = JSON.parse(await readFile(modelsPath, 'utf8'));
  assert.equal(Object.keys(doc2.providers).filter((id) => id.startsWith('meu-provedor')).length, 1);
  assert.equal(doc2.providers['meu-provedor-cao'].apiKey, 'local', 'sem chave grava dummy p/ modelo ficar disponível');
  assert.equal(doc2.providers['meu-provedor-cao'].api, 'openai-completions', 'api default');

  // Nome igual a built-in ganha sufixo, não sobrescreve o built-in.
  const builtinName = await ctx.req('POST', '/api/integration/pi-custom-provider/connect/key', {
    body: { key: 'k', answer: { name: 'Anthropic', baseUrl: 'https://api.exemplo.com/v1', models: 'm1' } },
  });
  assert.equal(builtinName.status, 204, builtinName.text);
  const doc3 = JSON.parse(await readFile(modelsPath, 'utf8'));
  assert.ok(doc3.providers['anthropic-2'], 'slug built-in ganha sufixo');
  assert.equal(doc3.providers.anthropic.baseUrl, 'https://proxy.exemplo.com', 'built-in intacto');

  // Chave $/! é escapada: Pi não interpola env nem executa comando.
  const escaped = await ctx.req('POST', '/api/integration/pi-custom-provider/connect/key', {
    body: { key: '!rm -rf /', answer: { name: 'Escapado', baseUrl: 'https://api.exemplo.com/v1', models: 'm1' } },
  });
  assert.equal(escaped.status, 204, escaped.text);
  const doc4 = JSON.parse(await readFile(modelsPath, 'utf8'));
  assert.equal(doc4.providers.escapado.apiKey, '$!rm -rf /');
  const escapedMid = await ctx.req('POST', '/api/integration/pi-custom-provider/connect/key', {
    body: { key: 'sk-${HOME}-$USER-fim', answer: { name: 'Escapado Meio', baseUrl: 'https://api.exemplo.com/v1', models: 'm1' } },
  });
  assert.equal(escapedMid.status, 204, escapedMid.text);
  const doc4b = JSON.parse(await readFile(modelsPath, 'utf8'));
  assert.equal(doc4b.providers['escapado-meio'].apiKey, 'sk-$${HOME}-$$USER-fim',
    '${VAR} no meio escapado: Pi não interpola env');

  const activate = await ctx.req('POST', `/api/credential/${credentialId}/activate`, { body: '', raw: true });
  assert.equal(activate.status, 204, activate.text);

  const rename = await ctx.req('PATCH', `/api/credential/${credentialId}`, { body: { label: 'Renomeado' } });
  assert.equal(rename.status, 204, rename.text);
  const renamed = await ctx.req('GET', '/api/integration');
  assert.ok(renamed.json.data[0].connections.some((c) => c.label === 'Renomeado' && c.id === credentialId),
    'renomeia mantendo credential id');

  const remove = await ctx.req('DELETE', `/api/credential/${credentialId}`);
  assert.equal(remove.status, 204, remove.text);
  const doc5 = JSON.parse(await readFile(modelsPath, 'utf8'));
  assert.ok(!doc5.providers['meu-provedor-cao'], 'delete remove do models.json');
  const gone = await ctx.req('DELETE', `/api/credential/${credentialId}`);
  assert.equal(gone.status, 404);
  assert.equal(gone.json.kind, 'integration_authorization');
  await stream.close();
});

test('provedor personalizado: validação rejeita URL/modelo/api inválidos com erro PT-BR', async (t) => {
  const ctx = await startBridge(t);
  const cases = [
    [{ name: '', baseUrl: 'https://x.com/v1', models: 'm' }, /nome/i],
    [{ name: 'X', baseUrl: 'não é url', models: 'm' }, /URL base/i],
    [{ name: 'X', baseUrl: 'ftp://x.com/v1', models: 'm' }, /http/i],
    [{ name: 'X', baseUrl: 'https://user:pass@x.com/v1', models: 'm' }, /usuário\/senha/i],
    [{ name: 'X', baseUrl: 'https://x.com/v1?token=abc', models: 'm' }, /query/i],
    [{ name: 'X', baseUrl: 'https://x.com/v1#frag', models: 'm' }, /fragmento/i],
    [{ name: 'X', baseUrl: 'https://x.com/v1', models: ' , ' }, /modelo/i],
    [{ name: 'X', baseUrl: 'https://x.com/v1', models: 'com espaço' }, /inválido/i],
    [{ name: 'X', baseUrl: 'https://x.com/v1', models: 'm', api: 'soap' }, /Tipo de API/i],
  ];
  for (const [answer, pattern] of cases) {
    const res = await ctx.req('POST', '/api/integration/pi-custom-provider/connect/key', {
      body: { key: 'k', answer },
    });
    assert.equal(res.status, 400, JSON.stringify(answer));
    assert.equal(res.json._tag, 'InvalidRequestError');
    assert.equal(res.json.kind, 'integration_authorization');
    assert.match(res.json.message, pattern);
  }
  const unknown = await ctx.req('POST', '/api/integration/outra/connect/key', {
    body: { key: 'k', answer: { name: 'X', baseUrl: 'https://x.com/v1', models: 'm' } },
  });
  assert.equal(unknown.status, 404);
  const oauth = await ctx.req('POST', '/api/integration/pi-custom-provider/connect/oauth', { body: { methodID: 'x' } });
  assert.equal(oauth.status, 404);
  assert.equal(oauth.json.kind, 'integration_authorization');
  // Nada foi gravado nas recusas.
  assert.equal(existsSync(join(ctx.root, 'agent', 'models.json')), false);
});

test('provedor personalizado: models.json corrompido não é sobrescrito', async (t) => {
  const ctx = await startBridge(t, {
    setup: async (root) => {
      await mkdir(join(root, 'agent'), { recursive: true });
      await writeFile(join(root, 'agent', 'models.json'), '{quebrado');
    },
  });
  const list = await ctx.req('GET', '/api/integration');
  assert.equal(list.status, 200, 'GET não derruba capabilities');
  assert.deepEqual(list.json.data[0].connections, []);
  const connect = await ctx.req('POST', '/api/integration/pi-custom-provider/connect/key', {
    body: { key: 'k', answer: { name: 'X', baseUrl: 'https://x.com/v1', models: 'm' } },
  });
  assert.equal(connect.status, 400);
  assert.match(connect.json.message, /JSON inválido/);
  assert.equal(await readFile(join(ctx.root, 'agent', 'models.json'), 'utf8'), '{quebrado');
});

test('catálogo: stale-while-revalidate devolve vencido na hora e atualiza em background', async (t) => {
  const ctx = await startBridge(t);
  const loc = `location%5Bdirectory%5D=${ctx.cwd}`;
  const first = await ctx.req('GET', `/api/model?${loc}`);
  assert.equal(first.json.data[0].modelID, 'fake-1');
  const runtime = ctx.bridge.runtime;
  const cached = runtime.catalogCache.get(ctx.cwd);
  assert.ok(cached, 'catálogo cacheado');
  // Envelhece o cache e troca o conteúdo: a próxima leitura devolve o
  // vencido imediatamente (sem esperar spawn) e refresca atrás.
  runtime.catalogCache.set(ctx.cwd, {
    at: 0,
    models: [{ id: 'velho-1', provider: 'fake', name: 'Velho', input: ['text'] }],
    commands: [], state: null,
  });
  const stale = await ctx.req('GET', `/api/model?${loc}`);
  assert.equal(stale.json.data[0].modelID, 'velho-1', 'SWR: vencido na hora');
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && runtime.catalogCache.get(ctx.cwd)?.models[0]?.id !== 'fake-1') {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(runtime.catalogCache.get(ctx.cwd)?.models[0]?.id, 'fake-1', 'background atualizou');
  const fresh = await ctx.req('GET', `/api/model?${loc}`);
  assert.equal(fresh.json.data[0].modelID, 'fake-1');
});

test('título de sessão: nome vence, deriva da 1ª mensagem truncado, vazio é null', async (t) => {
  const ctx = await startBridge(t);
  const runtime = ctx.bridge.runtime;
  assert.equal(runtime.sessionTitle({ title: '  Nome  ', firstUserText: 'outra' }), 'Nome');
  assert.equal(runtime.sessionTitle({ title: '', firstUserText: '  olá   mundo\n de novo ' }), 'olá mundo de novo');
  const long = runtime.sessionTitle({ firstUserText: 'x'.repeat(100) });
  assert.ok(long.length <= 61 && long.startsWith('xxx'), `truncado: ${long.length}`);
  assert.equal(runtime.sessionTitle({}), null);
  assert.equal(runtime.sessionTitle({ title: ' ', firstUserText: '   ' }), null);
});

test('catálogo: connect durante refresh em voo não grava cache velho como fresco', async (t) => {
  const ctx = await startBridge(t, { env: { FAKE_PI_CATALOG_DELAY_MS: '600' } });
  const loc = `location%5Bdirectory%5D=${ctx.cwd}`;
  const runtime = ctx.bridge.runtime;
  await ctx.req('GET', `/api/model?${loc}`); // catálogo inicial cacheado
  runtime.invalidateCatalog();
  const inflight = runtime.refreshCatalog(ctx.cwd); // spawn pré-connect, resposta segurada
  await new Promise((r) => setTimeout(r, 200));
  const connect = await ctx.req('POST', '/api/integration/pi-custom-provider/connect/key', {
    body: {
      key: 'sk-race',
      answer: { name: 'Race', baseUrl: 'https://api.exemplo.com/v1', models: 'modelo-novo', api: 'openai-completions' },
    },
  });
  assert.equal(connect.status, 204, connect.text);
  await inflight; // refresh velho termina depois da invalidação
  const after = await ctx.req('GET', `/api/model?${loc}`);
  const ids = after.json.data.map((m) => m.modelID);
  assert.ok(ids.includes('modelo-novo'), `modelo novo no catálogo pós-connect: ${ids}`);
  assert.ok(
    runtime.catalogCache.get(ctx.cwd)?.models.some((m) => m.id === 'modelo-novo'),
    'cache fresco contém o modelo novo (refresh velho não sobrescreveu)',
  );
});

test('texto intermediário entre tool calls aparece no SSE e no transcript, na ordem', async (t) => {
  const ctx = await startBridge(t);
  await createSession(ctx, 'ses_interleaved');
  const stream = ctx.sse();
  await stream.waitFor((e) => e.type === 'server.connected');
  const prompt = await ctx.req('POST', '/api/session/ses_interleaved/prompt', {
    body: { id: 'msg_interleaved', text: 'INTERLEAVED por favor', delivery: 'steer' },
  });
  assert.equal(prompt.status, 204, prompt.text);
  await stream.waitFor((e) => e.type === 'session.execution.succeeded');
  await ctx.waitIdle('ses_interleaved');

  const ended = stream.events.filter((e) => e.type === 'session.text.ended');
  assert.deepEqual(ended.map((e) => e.data.text), [
    'Primeiro vou verificar o estado.',
    'Agora vou conferir de novo.',
    'Pronto, terminei.',
  ], 'SSE: os três textos, na ordem');
  const toolIds = stream.events.filter((e) => e.type === 'session.tool.called').map((e) => e.data.id);
  assert.equal(toolIds.length, 2);
  await stream.close();

  const transcript = await ctx.req('GET', '/api/session/ses_interleaved/message?limit=30');
  const chronological = [...transcript.json.data].reverse();
  const parts = chronological
    .filter((m) => m.type === 'assistant')
    .flatMap((m) => (m.content ?? []).map((p) => (p.type === 'text' ? `text:${p.text}` : `tool:${p.id}`)));
  assert.deepEqual(parts, [
    'text:Primeiro vou verificar o estado.', `tool:${toolIds[0]}`,
    'text:Agora vou conferir de novo.', `tool:${toolIds[1]}`,
    'text:Pronto, terminei.',
  ], 'transcript: texto e tool intercalados, na ordem');
  // IDs SSE x REST casam (senão o app descarta a linha ao reconciliar).
  const assistantIds = chronological.filter((m) => m.type === 'assistant').map((m) => m.id);
  assert.deepEqual(ended.map((e) => e.data.assistantMessageID), assistantIds);

  // Título derivado da primeira mensagem (sessão sem nome não é "Sem título").
  const list = await ctx.req('GET', '/api/session?limit=10');
  assert.equal(list.json.data.find((s) => s.id === 'ses_interleaved')?.title, 'INTERLEAVED por favor');
});

test('transcript não fica atrás do SSE: scan atrasado não apaga texto intermediário', async (t) => {
  const ctx = await startBridge(t);
  await createSession(ctx, 'ses_lag');
  await ctx.req('POST', '/api/session/ses_lag/prompt', {
    body: { id: 'msg_lag', text: 'INTERLEAVED de novo', delivery: 'steer' },
  });
  await ctx.waitIdle('ses_lag');
  // Simula o scan do arquivo atrasado (throttle/cache) bem na hora em que
  // o app relê o transcript após o step.ended: record sem os assistants.
  const runtime = ctx.bridge.runtime;
  const session = runtime.sessions.get('ses_lag');
  const realRecord = session.record;
  session.record = { ...realRecord, entries: realRecord.entries.filter(
    (e) => !(e.type === 'message' && e.message?.role === 'assistant'),
  ) };
  const originalRefresh = runtime.refreshSessions.bind(runtime);
  runtime.refreshSessions = async () => {};
  try {
    const transcript = await ctx.req('GET', '/api/session/ses_lag/message?limit=30');
    const texts = transcript.json.data
      .filter((m) => m.type === 'assistant')
      .flatMap((m) => (m.content ?? []).filter((p) => p.type === 'text').map((p) => p.text));
    assert.deepEqual([...texts].reverse(), [
      'Primeiro vou verificar o estado.',
      'Agora vou conferir de novo.',
      'Pronto, terminei.',
    ], 'texto intermediário sobrevive ao scan atrasado');
    const tools = transcript.json.data
      .filter((m) => m.type === 'assistant')
      .flatMap((m) => (m.content ?? []).filter((p) => p.type === 'tool'));
    assert.deepEqual(tools.map((p) => p.state.status), ['completed', 'completed'],
      'tool ao vivo entra com resultado, não running/aborted');
  } finally {
    runtime.refreshSessions = originalRefresh;
    session.record = realRecord;
  }
});

test('Pi real + provedor conectado pelo app: modelo aparece no catálogo da ponte', { skip: !existsSync(REAL_PI) && 'pi real não instalado' }, async (t) => {
  const mock = await startMockOpenAI({ port: 0 });
  t.after(() => mock.close().catch(() => {}));
  const ctx = await startBridge(t, { piBin: REAL_PI, env: { PI_OFFLINE: '1' } });
  const loc = `location%5Bdirectory%5D=${ctx.cwd}`;
  const empty = await ctx.req('GET', `/api/model?${loc}`);
  assert.deepEqual(empty.json.data, [], 'sem provedor, catálogo vazio');

  const connect = await ctx.req('POST', '/api/integration/pi-custom-provider/connect/key', {
    body: {
      key: 'fake-key',
      answer: { name: 'Mock Local', baseUrl: mock.url, models: 'fake-1', api: 'openai-completions' },
    },
  });
  assert.equal(connect.status, 204, connect.text);

  // Invalidação pós-connect: a releitura espera o catálogo fresco do Pi
  // real (get_available_models lendo o models.json recém-gravado).
  const models = await ctx.req('GET', `/api/model?${loc}`);
  assert.deepEqual(models.json.data.map((m) => `${m.providerID}/${m.modelID}`), ['mock-local/fake-1'],
    `modelo do provedor conectado aparece: ${JSON.stringify(models.json.data)}`);
  const providers = await ctx.req('GET', `/api/provider?${loc}`);
  assert.deepEqual(providers.json.data.map((p) => p.id), ['mock-local']);

  // Remover some do catálogo na releitura seguinte.
  const integration = await ctx.req('GET', '/api/integration');
  const credentialId = integration.json.data[0].connections[0].id;
  const remove = await ctx.req('DELETE', `/api/credential/${credentialId}`);
  assert.equal(remove.status, 204, remove.text);
  const afterRemove = await ctx.req('GET', `/api/model?${loc}`);
  assert.deepEqual(afterRemove.json.data, [], 'removido some do catálogo');
});

test('packages do Pi: listar, instalar e remover pelo endpoint autenticado', async (t) => {
  const ctx = await startBridge(t, { piBin: join(HERE, 'fixtures', 'fake-pi-cli.mjs') });
  const empty = await ctx.req('GET', '/api/pi/packages');
  assert.deepEqual(empty.json.data.packages, []);
  const noAuth = await ctx.req('GET', '/api/pi/packages', { noAuth: true });
  assert.equal(noAuth.status, 401, 'packages exige auth');

  const install = await ctx.req('POST', '/api/pi/packages', { body: { source: 'npm:pi-subagents' } });
  assert.equal(install.status, 200, install.text);
  assert.equal(install.json.data.source, 'npm:pi-subagents');
  const listed = await ctx.req('GET', '/api/pi/packages');
  assert.deepEqual(listed.json.data.packages.map((p) => p.source), ['npm:pi-subagents']);

  const injection = await ctx.req('POST', '/api/pi/packages', { body: { source: 'npm:x; rm -rf /' } });
  assert.equal(injection.status, 400);
  assert.equal(injection.json.kind, 'pi_package');

  const remove = await ctx.req('DELETE', '/api/pi/packages', { body: { source: 'npm:pi-subagents' } });
  assert.equal(remove.status, 200, remove.text);
  const after = await ctx.req('GET', '/api/pi/packages');
  assert.deepEqual(after.json.data.packages, []);
});

test('Pi real + package local: instala pelo endpoint, aparece nos instalados, remove', { skip: !existsSync(REAL_PI) && 'pi real não instalado' }, async (t) => {
  const ctx = await startBridge(t, {
    piBin: REAL_PI,
    env: { PI_OFFLINE: '1' },
    setup: async (root, cwd) => {
      await mkdir(join(cwd, 'demo-pkg', 'skills', 'demo'), { recursive: true });
      await writeFile(join(cwd, 'demo-pkg', 'package.json'),
        JSON.stringify({ name: 'demo-pkg', version: '1.0.0', keywords: ['pi-package'] }));
      await writeFile(join(cwd, 'demo-pkg', 'skills', 'demo', 'SKILL.md'),
        '---\nname: demo\ndescription: demo skill\n---\nOi\n');
    },
  });
  const install = await ctx.req('POST', '/api/pi/packages', { body: { source: './demo-pkg' } });
  assert.equal(install.status, 200, install.text);
  const listed = await ctx.req('GET', '/api/pi/packages');
  assert.equal(listed.json.data.packages.length, 1, JSON.stringify(listed.json.data));
  assert.match(listed.json.data.packages[0].source, /demo-pkg/);
  const settings = JSON.parse(await readFile(join(ctx.root, 'agent', 'settings.json'), 'utf8'));
  assert.equal(settings.packages.length, 1, 'settings.json do Pi registrou o package');

  const remove = await ctx.req('DELETE', '/api/pi/packages', { body: { source: './demo-pkg' } });
  assert.equal(remove.status, 200, remove.text);
  const after = await ctx.req('GET', '/api/pi/packages');
  assert.deepEqual(after.json.data.packages, []);
});

test('catálogo: Pi que não lista não esconde provedor personalizado; sem provedor, erro visível', async (t) => {
  const ctx = await startBridge(t, { piBin: '/bin/false' });
  const loc = `location%5Bdirectory%5D=${ctx.cwd}`;
  const failed = await ctx.req('GET', `/api/model?${loc}`);
  assert.equal(failed.status, 502, failed.text);
  assert.match(failed.json.message, /não respondeu a lista de modelos/);

  const connect = await ctx.req('POST', '/api/integration/pi-custom-provider/connect/key', {
    body: {
      key: 'sk-teste',
      answer: { name: 'Token Harbor2', baseUrl: 'https://tokenharbor.ai/v1', models: 'deepseek-v4.1-flash:free', api: 'openai-completions' },
    },
  });
  assert.equal(connect.status, 204, connect.text);
  const models = await ctx.req('GET', `/api/model?${loc}`);
  assert.equal(models.status, 200, models.text);
  assert.deepEqual(models.json.data.map((m) => `${m.providerID}/${m.modelID}`),
    ['token-harbor2/deepseek-v4.1-flash:free']);
  const providers = await ctx.req('GET', `/api/provider?${loc}`);
  assert.deepEqual(providers.json.data, [{ id: 'token-harbor2', name: 'Token Harbor2' }]);
});

test('goal pi-goal-x: goal/get, tradução pause->goal-pause e SSE goal.changed', async (t) => {
  const logRoot = await mkdtemp(join(tmpdir(), 'pi-bridge-goal-'));
  t.after(() => rm(logRoot, { recursive: true, force: true }).catch(() => {}));
  const logPath = join(logRoot, 'fake.log');
  const ctx = await startBridge(t, {
    env: { FAKE_PI_GOAL: '1', FAKE_PI_GOAL_FILE: '', FAKE_PI_LOG: logPath, FAKE_PI_DELAY_MS: '1200' },
    setup: async (root, cwd) => {
      // Pool do pi-goal-x no projeto + sessão em disco com foco no goal.
      const pool = join(cwd, '.pi', 'goals');
      await mkdir(pool, { recursive: true });
      const goalFile = join(pool, 'active_goal_20261229100000_goal-1.md');
      process.env.FAKE_PI_GOAL_FILE = goalFile;
      const header = {
        version: 3, id: 'goal-1', objective: 'Terminar a ponte', status: 'active',
        autoContinue: true, usage: { tokensUsed: 10, activeSeconds: 5 }, sisyphus: false,
        createdAt: '2026-12-29T10:00:00.000Z', updatedAt: '2026-12-29T10:00:00.000Z',
      };
      await writeFile(goalFile,
        `${JSON.stringify(header, null, 2)}\n\n# Goal Prompt\n\nTerminar a ponte\n\n## Progress\n\n- Status: active\n`);
      const sessionDir = join(root, 'agent', 'sessions',
        `--${cwd.replace(/^\//, '').replace(/\//g, '-')}--`);
      await mkdir(sessionDir, { recursive: true });
      const lines = [
        { type: 'session', version: 3, id: 'ses_goal1', timestamp: '2026-12-29T10:00:00.000Z', cwd },
        {
          type: 'custom', id: '00000001', parentId: null,
          timestamp: '2026-12-29T10:00:01.000Z', customType: 'pi-goal-focus',
          data: { version: 1, focusedGoalId: 'goal-1', reason: 'created' },
        },
      ];
      await writeFile(join(sessionDir, '2026-12-29T10-00-00-000Z_ses_goal1.jsonl'),
        `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
    },
  });

  const get = (sessionID) => ctx.req('POST', '/api/rpc/opencode.goal/get', { body: { input: { sessionID } } });
  assert.deepEqual((await get('ses_goal1')).json,
    { output: { objective: 'Terminar a ponte', status: 'active' } });
  assert.deepEqual((await get('ses_desconhecida')).json, {}, 'desconhecida é {} limpo, sem 404');
  await createSession(ctx, 'ses_sem_goal');
  assert.deepEqual((await get('ses_sem_goal')).json, {}, 'sessão sem foco não herda goal do pool');

  const stream = ctx.sse();
  t.after(() => stream.close());
  // Espera a N-ésima ocorrência (paused acontece 3x: comando, turno ocupado e edição externa).
  const seen = {};
  const changed = async (status) => {
    const key = String(status);
    seen[key] = (seen[key] ?? 0) + 1;
    const wanted = seen[key];
    const matches = () => stream.events.filter(
      (e) => e.type === 'rpc.opencode.goal.changed'
        && e.data.sessionID === 'ses_goal1'
        && (status === null ? e.data.goal === null : e.data.goal?.status === status),
    );
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const hits = matches();
      if (hits.length >= wanted) return hits[wanted - 1];
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`SSE goal.changed ${key} #${wanted} não chegou; eventos: ${stream.events.map((e) => e.type).join(',')}`);
  };

  // Botões do GoalPanel: sendCommand name=goal text=pause (delivery Steer).
  const pause = await ctx.req('POST', '/api/session/ses_goal1/command',
    { body: { name: 'goal', text: 'pause', delivery: 'steer' } });
  assert.equal(pause.status, 204, pause.text);
  assert.deepEqual((await changed('paused')).data.goal,
    { objective: 'Terminar a ponte', status: 'paused' });
  assert.deepEqual((await get('ses_goal1')).json.output.status, 'paused');
  // Comando de extensão handled não vira bolha user sintética no transcript.
  const transcript = await ctx.req('GET', '/api/session/ses_goal1/message?order=desc&limit=50');
  assert.ok(!JSON.stringify(transcript.json.data).includes('/goal-pause'),
    'sem bolha sintética do /goal-pause');

  const resume = await ctx.req('POST', '/api/session/ses_goal1/command',
    { body: { name: 'goal', text: 'resume', delivery: 'steer' } });
  assert.equal(resume.status, 204, resume.text);
  await changed('active');

  // Pause no meio do turno: comando de extensão via steer o Pi recusa;
  // a ponte manda via prompt e ele executa na hora, com a sessão ocupada.
  const slow = await ctx.req('POST', '/api/session/ses_goal1/prompt',
    { body: { id: 'msg_goal_slow', text: 'SLOW', delivery: 'steer' } });
  assert.equal(slow.status, 204, slow.text);
  const pauseBusy = await ctx.req('POST', '/api/session/ses_goal1/command',
    { body: { name: 'goal', text: 'pause', delivery: 'steer' } });
  assert.equal(pauseBusy.status, 204, pauseBusy.text);
  await changed('paused');
  // Handled com sessão ocupada: item sai da inbox com cancelled.
  assert.ok(stream.events.some((e) => e.type === 'session.inbox.cancelled'
    && e.data.sessionID === 'ses_goal1'), 'inbox.cancelled do comando handled');
  await ctx.waitIdle('ses_goal1', 15000);
  const resume2 = await ctx.req('POST', '/api/session/ses_goal1/command',
    { body: { name: 'goal', text: 'resume', delivery: 'steer' } });
  assert.equal(resume2.status, 204, resume2.text);
  await changed('active');

  // Arquivo muda por fora (agente pausou no turno): o próximo turn_end/
  // agent_settled recheca e emite, sem polling e sem comando de goal.
  const goalFile = process.env.FAKE_PI_GOAL_FILE;
  const text = await readFile(goalFile, 'utf8');
  await writeFile(goalFile, text.replace('"status": "active"', '"status": "paused"'));
  const prompt = await ctx.req('POST', '/api/session/ses_goal1/prompt',
    { body: { id: 'msg_goal_turn', text: 'oi', delivery: 'steer' } });
  assert.equal(prompt.status, 204, prompt.text);
  await changed('paused');
  await ctx.waitIdle('ses_goal1');

  // Clear pede confirm (ctx.ui.confirm): HTTP só conclui após a resposta
  // dentro do ack; goal continua até o usuário confirmar.
  const clearPromise = ctx.req('POST', '/api/session/ses_goal1/command',
    { body: { name: 'goal', text: 'clear', delivery: 'steer' } });
  await replyPendingPermission(ctx, 'ses_goal1', 'once');
  const clear = await clearPromise;
  assert.equal(clear.status, 204, clear.text);
  await changed(null);
  assert.deepEqual((await get('ses_goal1')).json, {}, 'clear arquiva e desfoca: sem goal');

  // O Pi recebeu os comandos reais, nunca o drafting "/goal pause".
  const log = await readFile(logPath, 'utf8');
  for (const cmd of ['/goal-pause', '/goal-resume', '/goal-clear']) {
    assert.ok(log.includes(`"message":"${cmd}"`), `Pi recebeu ${cmd}`);
  }
  assert.ok(!log.includes('/goal pause'), '"/goal pause" (drafting) nunca foi enviado');
});

test('goal sem pi-goal-x: comando goal continua desconhecido e goal/get é {}', async (t) => {
  const ctx = await startBridge(t);
  await createSession(ctx, 'ses_sem_pigoal');
  const res = await ctx.req('POST', '/api/session/ses_sem_pigoal/command',
    { body: { name: 'goal', text: 'pause', delivery: 'steer' } });
  assert.equal(res.status, 400, res.text);
  const goal = await ctx.req('POST', '/api/rpc/opencode.goal/get',
    { body: { input: { sessionID: 'ses_sem_pigoal' } } });
  assert.deepEqual(goal.json, {});
});

// Ponte + pool/sessão com foco, p/ os testes de goal abaixo.
async function startGoalBridge(t, { status = 'active', sessionId = 'ses_goalx' } = {}) {
  const logRoot = await mkdtemp(join(tmpdir(), 'pi-bridge-goal-'));
  t.after(() => rm(logRoot, { recursive: true, force: true }).catch(() => {}));
  const logPath = join(logRoot, 'fake.log');
  let goalFile = null;
  const ctx = await startBridge(t, {
    env: { FAKE_PI_GOAL: '1', FAKE_PI_GOAL_FILE: '', FAKE_PI_LOG: logPath },
    setup: async (root, cwd) => {
      const pool = join(cwd, '.pi', 'goals');
      await mkdir(pool, { recursive: true });
      goalFile = join(pool, 'active_goal_20261229100000_goal-1.md');
      process.env.FAKE_PI_GOAL_FILE = goalFile;
      const header = {
        version: 3, id: 'goal-1', objective: 'Terminar a ponte', status,
        autoContinue: true, usage: { tokensUsed: 10, activeSeconds: 5 }, sisyphus: false,
        createdAt: '2026-12-29T10:00:00.000Z', updatedAt: '2026-12-29T10:00:00.000Z',
      };
      await writeFile(goalFile,
        `${JSON.stringify(header, null, 2)}\n\n# Goal Prompt\n\nTerminar a ponte\n\n## Progress\n\n- Status: ${status}\n`);
      const sessionDir = join(root, 'agent', 'sessions',
        `--${cwd.replace(/^\//, '').replace(/\//g, '-')}--`);
      await mkdir(sessionDir, { recursive: true });
      const lines = [
        { type: 'session', version: 3, id: sessionId, timestamp: '2026-12-29T10:00:00.000Z', cwd },
        {
          type: 'custom', id: '00000001', parentId: null,
          timestamp: '2026-12-29T10:00:01.000Z', customType: 'pi-goal-focus',
          data: { version: 1, focusedGoalId: 'goal-1', reason: 'created' },
        },
      ];
      await writeFile(join(sessionDir, `2026-12-29T10-00-00-000Z_${sessionId}.jsonl`),
        `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
    },
  });
  const get = () => ctx.req('POST', '/api/rpc/opencode.goal/get',
    { body: { input: { sessionID: sessionId } } });
  return { ctx, logPath, goalFile: () => goalFile, get, sessionId };
}

test('goal complete: clear traduz p/ goal-unfocus e painel destrava (B1)', async (t) => {
  const { ctx, logPath, goalFile, get } = await startGoalBridge(t,
    { status: 'complete', sessionId: 'ses_goal_complete' });
  assert.deepEqual((await get()).json,
    { output: { objective: 'Terminar a ponte', status: 'complete' } });

  const stream = ctx.sse();
  t.after(() => stream.close());

  // Baseline: goal/get lendo o estado novo não suprime o goal.changed
  // dos outros clientes — só checkGoalChanged emite/atualiza baseline.
  const text = await readFile(goalFile(), 'utf8');
  await writeFile(goalFile(), text.replace('"status": "complete"', '"status": "paused"'));
  assert.equal((await get()).json.output.status, 'paused');
  await ctx.bridge.runtime.checkGoalChanged('ses_goal_complete');
  const pausedEvent = await stream.waitFor((e) => e.type === 'rpc.opencode.goal.changed'
    && e.data.sessionID === 'ses_goal_complete' && e.data.goal?.status === 'paused');
  assert.ok(pausedEvent, 'goal.changed emitido mesmo após goal/get');
  await writeFile(goalFile(),
    (await readFile(goalFile(), 'utf8')).replace('"status": "paused"', '"status": "complete"'));
  assert.equal((await get()).json.output.status, 'complete');
  await ctx.bridge.runtime.checkGoalChanged('ses_goal_complete');
  await stream.waitFor((e) => e.type === 'rpc.opencode.goal.changed'
    && e.data.sessionID === 'ses_goal_complete' && e.data.goal?.status === 'complete');

  // Clear do painel em goal complete: /goal-clear viraria notify sem
  // foco null (trap); a ponte manda /goal-unfocus e o painel limpa.
  const clear = await ctx.req('POST', '/api/session/ses_goal_complete/command',
    { body: { name: 'goal', text: 'clear', delivery: 'steer' } });
  assert.equal(clear.status, 204, clear.text);
  await stream.waitFor((e) => e.type === 'rpc.opencode.goal.changed'
    && e.data.sessionID === 'ses_goal_complete' && e.data.goal === null);
  assert.deepEqual((await get()).json, {}, 'unfocus appendou foco null: sem goal');
  assert.ok(existsSync(goalFile()), 'unfocus não apaga o arquivo do pool');

  const log = await readFile(logPath, 'utf8');
  assert.ok(log.includes('"message":"/goal-unfocus"'), 'Pi recebeu /goal-unfocus');
  assert.ok(!log.includes('"message":"/goal-clear"'), '/goal-clear não foi enviado p/ complete');

  // Baseline: desconhecida não cacheia, teto de 128 com evict do mais
  // velho, recheck coalescido por sessão (sem acumular timers).
  const runtime = ctx.bridge.runtime;
  await runtime.checkGoalChanged('ses_que_nao_existe');
  assert.ok(!runtime._goalCache.has('ses_que_nao_existe'));
  for (let i = 0; i < 140; i += 1) runtime._setGoalBaseline(`ses_fake_${i}`, 'null');
  assert.equal(runtime._goalCache.size, 128);
  assert.ok(!runtime._goalCache.has('ses_fake_0'), 'mais velho evictado');
  assert.ok(runtime._goalCache.has('ses_fake_139'));
  for (let i = 0; i < 5; i += 1) runtime.scheduleGoalRecheck('ses_goal_complete');
  assert.equal(runtime._goalTimers.get('ses_goal_complete').size, 2,
    'reagendar substitui timers em vez de acumular');
});

test('goal clear com confirm lento: HTTP aceita, background assenta (B2)', async (t) => {
  const { ctx, goalFile, get } = await startGoalBridge(t,
    { status: 'active', sessionId: 'ses_goal_confirm' });
  // Race curto injetável: confirm pendente além dele não é falha falsa.
  ctx.bridge.runtime.extensionCommandAckMs = 300;
  const stream = ctx.sse();
  t.after(() => stream.close());
  assert.equal((await get()).json.output.status, 'active');

  // Usuário rejeita o confirm: HTTP já aceitou (204), goal fica.
  const clearRejected = await ctx.req('POST', '/api/session/ses_goal_confirm/command',
    { body: { name: 'goal', text: 'clear', delivery: 'steer' } });
  assert.equal(clearRejected.status, 204, clearRejected.text);
  assert.equal((await get()).json.output.status, 'active', 'confirm pendente: goal intacto');
  assert.ok(existsSync(goalFile()));
  await replyPendingPermission(ctx, 'ses_goal_confirm', 'reject');
  await ctx.waitIdle('ses_goal_confirm');
  assert.equal((await get()).json.output.status, 'active', 'rejeitado: goal continua');
  assert.ok(existsSync(goalFile()));

  // Usuário demora além do race e confirma: sem falha falsa, goal some
  // e o SSE avisa quando o handler conclui em background.
  const startedAt = Date.now();
  const clear = await ctx.req('POST', '/api/session/ses_goal_confirm/command',
    { body: { name: 'goal', text: 'clear', delivery: 'steer' } });
  assert.equal(clear.status, 204, clear.text);
  assert.ok(Date.now() - startedAt < 5000, 'HTTP não ficou preso no confirm');
  assert.equal((await get()).json.output.status, 'active', 'ainda aguardando o usuário');
  await new Promise((r) => setTimeout(r, 700)); // bem além do ack de 300ms
  await replyPendingPermission(ctx, 'ses_goal_confirm', 'once');
  await stream.waitFor((e) => e.type === 'rpc.opencode.goal.changed'
    && e.data.sessionID === 'ses_goal_confirm' && e.data.goal === null);
  assert.deepEqual((await get()).json, {}, 'confirmado: sem goal');
  assert.ok(!existsSync(goalFile()), 'clear confirmado arquiva o arquivo');
  await ctx.waitIdle('ses_goal_confirm');
  const transcript = await ctx.req('GET', '/api/session/ses_goal_confirm/message?order=desc&limit=50');
  const transcriptText = JSON.stringify(transcript.json.data);
  assert.ok(!transcriptText.includes('/goal-clear'), 'sem bolha sintética do /goal-clear');
  assert.ok(!transcriptText.includes('Comando falhou'), 'sem erro falso do confirm lento');

  // Comando de extensão digitado (catálogo cacheado) também é handled
  // sem bolha sintética.
  const typed = await ctx.req('POST', '/api/session/ses_goal_confirm/prompt',
    { body: { id: 'msg_fake_ext', text: '/fake-ext oi', delivery: 'steer' } });
  assert.equal(typed.status, 204, typed.text);
  await ctx.waitIdle('ses_goal_confirm');
  const transcript2 = await ctx.req('GET', '/api/session/ses_goal_confirm/message?order=desc&limit=50');
  assert.ok(!JSON.stringify(transcript2.json.data).includes('/fake-ext'),
    'sem bolha sintética do comando digitado');
});

test('comando de extensão: erro rápido 400 sem notice, erro tardio vira notice (B3)', async (t) => {
  const logRoot = await mkdtemp(join(tmpdir(), 'pi-bridge-ext-err-'));
  t.after(() => rm(logRoot, { recursive: true, force: true }).catch(() => {}));
  const logPath = join(logRoot, 'fake.log');
  const ctx = await startBridge(t, { env: { FAKE_PI_LOG: logPath } });
  await createSession(ctx, 'ses_ext_err');
  ctx.bridge.runtime.extensionCommandAckMs = 250;
  const command = (text) => ctx.req('POST', '/api/session/ses_ext_err/command',
    { body: { name: 'fake-ext', text, delivery: 'steer' } });
  const transcriptText = async () => JSON.stringify(
    (await ctx.req('GET', '/api/session/ses_ext_err/message?order=desc&limit=50')).json.data);

  // Erro dentro do ack: propaga como 400, busy otimista desfeito e
  // nenhum notice (o HTTP já mostrou o erro).
  const fast = await command('FAIL_FAST');
  assert.equal(fast.status, 400, fast.text);
  assert.match(fast.json.message, /fake-ext explodiu rápido/);
  const activeAfterFast = await ctx.req('GET', '/api/session/active');
  assert.equal(activeAfterFast.json.data.ses_ext_err, undefined, 'busy desfeito no erro rápido');
  assert.ok(!(await transcriptText()).includes('Comando falhou'), 'erro rápido sem notice');
  assert.ok(!(await transcriptText()).includes('/fake-ext'), 'erro rápido sem bolha sintética');

  // Depois do settle o mesmo comando executa de novo (dedupe é só em voo).
  const fastRetry = await command('FAIL_FAST');
  assert.equal(fastRetry.status, 400, fastRetry.text);
  const logAfterRetry = await readFile(logPath, 'utf8');
  assert.equal(logAfterRetry.split('"message":"/fake-ext FAIL_FAST"').length - 1, 2,
    'retry após settle chegou ao Pi');

  // Erro depois do ack: HTTP já aceitou (204, sem falha falsa) e o erro
  // tardio vira notice honesto uma única vez, com busy assentado.
  const startedAt = Date.now();
  const late = await command('FAIL_LATE');
  assert.equal(late.status, 204, late.text);
  assert.ok(Date.now() - startedAt < 650, 'HTTP aceitou antes do erro tardio do handler');
  const activeAfterLate = await ctx.req('GET', '/api/session/active');
  assert.ok(activeAfterLate.json.data.ses_ext_err, 'handler pendente mantém busy');
  let noticed = '';
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    noticed = await transcriptText();
    if (noticed.includes('Comando falhou')) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(noticed.includes('Comando falhou: fake-ext explodiu tarde'),
    `notice do erro tardio no transcript: ${noticed}`);
  assert.equal(noticed.split('Comando falhou').length - 1, 1, 'notice uma única vez');
  await ctx.waitIdle('ses_ext_err');

  // /goal-* digitado sem pi-goal-x (este bridge não tem o pacote) é
  // turno normal: a marca do regex só suprime a bolha sintética, a
  // entry user real aparece no transcript.
  const normal = await ctx.req('POST', '/api/session/ses_ext_err/prompt',
    { body: { id: 'msg_goal_sem_pkg', text: '/goal-pause', delivery: 'steer' } });
  assert.equal(normal.status, 204, normal.text);
  await ctx.waitIdle('ses_ext_err');
  assert.ok((await transcriptText()).includes('/goal-pause'),
    'turno normal /goal-pause visível pela entry real');
});

test('goal clear duplicado em voo: dedupe idempotente, sem bolha com catálogo frio (B3)', async (t) => {
  const { ctx, logPath, get } = await startGoalBridge(t,
    { status: 'active', sessionId: 'ses_goal_dedupe' });
  ctx.bridge.runtime.extensionCommandAckMs = 300;
  const stream = ctx.sse();
  t.after(() => stream.close());
  const clearCount = async () => (await readFile(logPath, 'utf8'))
    .split('"message":"/goal-clear"').length - 1;
  const pendingPermissions = async () => {
    const perms = await ctx.req('GET', `/api/permission/request?location%5Bdirectory%5D=${ctx.cwd}`);
    return (perms.json.data ?? []).filter((p) => p.sessionID === 'ses_goal_dedupe');
  };

  // /goal-clear digitado com o catálogo ainda frio (nenhum comando foi
  // listado): o regex marca o registro e não nasce bolha transitória
  // enquanto o confirm está aberto.
  const typedPromise = ctx.req('POST', '/api/session/ses_goal_dedupe/prompt',
    { body: { id: 'msg_goal_clear_typed', text: '/goal-clear', delivery: 'steer' } });
  const deadline = Date.now() + 8000;
  while ((await pendingPermissions()).length === 0) {
    assert.ok(Date.now() < deadline, 'confirm do clear não abriu');
    await new Promise((r) => setTimeout(r, 25));
  }
  const transcript = await ctx.req('GET', '/api/session/ses_goal_dedupe/message?order=desc&limit=50');
  assert.ok(!JSON.stringify(transcript.json.data).includes('/goal-clear'),
    'sem bolha transitória do /goal-clear com catálogo frio');

  // Segundo clear (painel, mesmo comando traduzido) com o handler em
  // voo: aceito idempotente, sem empilhar outro handler/confirm no Pi.
  const second = await ctx.req('POST', '/api/session/ses_goal_dedupe/command',
    { body: { name: 'goal', text: 'clear', delivery: 'steer' } });
  assert.equal(second.status, 204, second.text);
  assert.equal(await clearCount(), 1, 'só uma chamada /goal-clear ao Pi');
  assert.equal((await pendingPermissions()).length, 1, 'só um confirm pendente');
  const typed = await typedPromise;
  assert.equal(typed.status, 204, typed.text);

  await replyPendingPermission(ctx, 'ses_goal_dedupe', 'once');
  await stream.waitFor((e) => e.type === 'rpc.opencode.goal.changed'
    && e.data.sessionID === 'ses_goal_dedupe' && e.data.goal === null);
  assert.deepEqual((await get()).json, {}, 'clear confirmado: sem goal');
  await ctx.waitIdle('ses_goal_dedupe');

  // Após o settle, o mesmo comando volta a executar (dedupe só em voo).
  const third = await ctx.req('POST', '/api/session/ses_goal_dedupe/command',
    { body: { name: 'goal', text: 'clear', delivery: 'steer' } });
  assert.equal(third.status, 204, third.text);
  assert.equal(await clearCount(), 2, 'clear após settle chegou ao Pi de novo');
  await ctx.waitIdle('ses_goal_dedupe');
});

test('settle de extensão com prompt na inbox mantém busy e waiters (B3)', async (t) => {
  const { ctx, goalFile } = await startGoalBridge(t,
    { status: 'active', sessionId: 'ses_goal_inbox' });
  ctx.bridge.runtime.extensionCommandAckMs = 300;
  const stream = ctx.sse();
  t.after(() => stream.close());

  // Clear pendente no confirm (dono do busy otimista, sem agent_start).
  const clear = await ctx.req('POST', '/api/session/ses_goal_inbox/command',
    { body: { name: 'goal', text: 'clear', delivery: 'steer' } });
  assert.equal(clear.status, 204, clear.text);

  // Prompt admitido atrás do handler: fica na inbox, ainda sem
  // agent_start (HOLD_QUEUE no fake segura a fila do Pi).
  const held = await ctx.req('POST', '/api/session/ses_goal_inbox/prompt',
    { body: { id: 'msg_hold_queue', text: 'HOLD_QUEUE oi', delivery: 'steer' } });
  assert.equal(held.status, 204, held.text);
  const inbox = await ctx.req('GET', '/api/session/ses_goal_inbox/inbox');
  assert.ok(inbox.json.data.some((i) => i.id === 'msg_hold_queue'), 'prompt pendente na inbox');

  const session = await ctx.bridge.runtime.getSession('ses_goal_inbox');
  let waiterResolved = false;
  const idlePromise = ctx.bridge.runtime.waitIdle(session, 8000)
    .then((ok) => { waiterResolved = true; return ok; });
  await new Promise((r) => setTimeout(r, 50));

  // Confirm respondido: o handler assenta, mas o prompt da inbox ainda
  // não começou — busy não pode cair nem o waiter resolver (idle
  // transitório faria o próximo prompt sair como prompt, não steer).
  await replyPendingPermission(ctx, 'ses_goal_inbox', 'once');
  await stream.waitFor((e) => e.type === 'rpc.opencode.goal.changed'
    && e.data.sessionID === 'ses_goal_inbox' && e.data.goal === null);
  await new Promise((r) => setTimeout(r, 200));
  const active = await ctx.req('GET', '/api/session/active');
  assert.ok(active.json.data.ses_goal_inbox, 'busy mantido com prompt na inbox');
  const inboxAfter = await ctx.req('GET', '/api/session/ses_goal_inbox/inbox');
  assert.ok(inboxAfter.json.data.some((i) => i.id === 'msg_hold_queue'),
    'prompt continua na inbox após o settle');
  assert.equal(waiterResolved, false, 'waiter não resolveu no settle da extensão');

  // Solta a fila: o prompt roda, agent_settled derruba o busy e o
  // waiter resolve de verdade.
  const release = await ctx.req('POST', '/api/session/ses_goal_inbox/command',
    { body: { name: 'fake-ext', text: 'RELEASE_QUEUE', delivery: 'steer' } });
  assert.equal(release.status, 204, release.text);
  assert.equal(await idlePromise, true, 'waiter resolveu no idle real');
  await ctx.waitIdle('ses_goal_inbox');
  const inboxFinal = await ctx.req('GET', '/api/session/ses_goal_inbox/inbox');
  assert.deepEqual(inboxFinal.json.data, [], 'inbox vazia após o turno');

  // Fase 2: bloqueante cancelado sem rodar — o busy transferido p/ a
  // inbox não pode ficar preso; cancelar o último item assenta
  // busy/waiters. (Recria o arquivo do goal p/ o clear pedir confirm
  // de novo; o foco continua null, o handler do fake lê o arquivo.)
  await writeFile(goalFile(),
    `${JSON.stringify({ version: 3, id: 'goal-1', objective: 'Terminar a ponte', status: 'active' }, null, 2)}\n\n# Goal Prompt\n\nTerminar a ponte\n\n## Progress\n\n- Status: active\n`);
  const clear2 = await ctx.req('POST', '/api/session/ses_goal_inbox/command',
    { body: { name: 'goal', text: 'clear', delivery: 'steer' } });
  assert.equal(clear2.status, 204, clear2.text);
  const held2 = await ctx.req('POST', '/api/session/ses_goal_inbox/prompt',
    { body: { id: 'msg_hold_queue2', text: 'HOLD_QUEUE de novo', delivery: 'steer' } });
  assert.equal(held2.status, 204, held2.text);
  let waiter2Resolved = false;
  const idle2Promise = ctx.bridge.runtime.waitIdle(session, 8000)
    .then((ok) => { waiter2Resolved = true; return ok; });
  await replyPendingPermission(ctx, 'ses_goal_inbox', 'once');
  await new Promise((r) => setTimeout(r, 300));
  const active2 = await ctx.req('GET', '/api/session/active');
  assert.ok(active2.json.data.ses_goal_inbox, 'busy transferido p/ a inbox na fase 2');
  assert.equal(waiter2Resolved, false, 'waiter da fase 2 ainda pendente');
  const cancel = await ctx.req('DELETE', '/api/session/ses_goal_inbox/inbox/msg_hold_queue2');
  assert.equal(cancel.status, 204, cancel.text);
  assert.equal(await idle2Promise, true, 'cancelar o bloqueante assentou busy/waiters');
  await ctx.waitIdle('ses_goal_inbox');

  // Fase 3: interrupt sem resume descarta a inbox com busy transferido —
  // nada executando p/ agent_settled salvar; busy/waiters assentam aqui.
  await writeFile(goalFile(),
    `${JSON.stringify({ version: 3, id: 'goal-1', objective: 'Terminar a ponte', status: 'active' }, null, 2)}\n\n# Goal Prompt\n\nTerminar a ponte\n\n## Progress\n\n- Status: active\n`);
  const clear3 = await ctx.req('POST', '/api/session/ses_goal_inbox/command',
    { body: { name: 'goal', text: 'clear', delivery: 'steer' } });
  assert.equal(clear3.status, 204, clear3.text);
  const held3 = await ctx.req('POST', '/api/session/ses_goal_inbox/prompt',
    { body: { id: 'msg_hold_queue3', text: 'HOLD_QUEUE outra vez', delivery: 'steer' } });
  assert.equal(held3.status, 204, held3.text);
  const idle3Promise = ctx.bridge.runtime.waitIdle(session, 8000);
  await replyPendingPermission(ctx, 'ses_goal_inbox', 'once');
  await new Promise((r) => setTimeout(r, 300));
  const active3 = await ctx.req('GET', '/api/session/active');
  assert.ok(active3.json.data.ses_goal_inbox, 'busy transferido p/ a inbox na fase 3');
  const interrupt = await ctx.req('POST', '/api/session/ses_goal_inbox/interrupt?resume=false');
  assert.deepEqual(interrupt.json, { interrupted: true });
  assert.equal(await idle3Promise, true, 'interrupt sem resume assentou busy/waiters');
  const activeFinal = await ctx.req('GET', '/api/session/active');
  assert.equal(activeFinal.json.data.ses_goal_inbox, undefined, 'sessão idle após interrupt');
});
