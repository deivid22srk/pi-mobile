// Failover de várias API keys: proxy local da ponte (provider-proxy.mjs).
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../src/config.mjs';
import { createBridge } from '../src/server.mjs';

/** Upstream falso: decide por Authorization/x-api-key recebido. */
async function startUpstream(t, handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const record = {
        method: req.method, url: req.url,
        authorization: req.headers.authorization ?? null,
        apiKey: req.headers['x-api-key'] ?? null,
        googKey: req.headers['x-goog-api-key'] ?? null,
        anthropicVersion: req.headers['anthropic-version'] ?? null,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      seen.push(record);
      handler(record, res);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, seen };
}

async function startBridge(t) {
  const root = await mkdtemp(join(tmpdir(), 'pi-proxy-test-'));
  const config = resolveConfig([
    '--host', '127.0.0.1', '--port', '0',
    '--agent-dir', join(root, 'agent'),
    '--session-dir', join(root, 'agent', 'sessions'),
    '--state-dir', join(root, 'state'),
    '--tmp-dir', join(root, 'tmp'),
    '--cwd', root,
  ], { ...process.env });
  const logs = [];
  const bridge = await createBridge(config, { log: (type, data) => logs.push({ type, data }) });
  const { port } = await bridge.listen();
  config.port = port;
  t.after(async () => {
    await bridge.close().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });
  const auth = `Basic ${Buffer.from(`pi:${bridge.credentials.ensureToken()}`).toString('base64')}`;
  async function connect({ name = 'Multi', baseUrl, keys, api = 'openai-completions' }) {
    const res = await fetch(`http://127.0.0.1:${port}/api/integration/pi-custom-provider/connect/key`, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: keys.join('\n'), answer: { name, baseUrl, models: 'm1', api } }),
    });
    assert.equal(res.status, 204, await res.text());
    const doc = JSON.parse(await readFile(join(root, 'agent', 'models.json'), 'utf8'));
    const [providerId, provider] = Object.entries(doc.providers)
      .find(([, p]) => p.name === name);
    return { providerId, provider, doc };
  }
  return { root, config, bridge, port, auth, logs, connect };
}

function chat(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(status === 200
    ? { id: 'x', choices: [{ message: { content: text } }] }
    : { error: { message: text } }));
}

test('2 chaves: models.json só tem token dummy; 429 na 1ª, 2ª assume', async (t) => {
  const upstream = await startUpstream(t, (record, res) => {
    if (record.authorization === 'Bearer chave-um') {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '120' });
      res.end(JSON.stringify({ error: { message: 'rate limited' } }));
    } else {
      chat(res, 200, 'ok da segunda');
    }
  });
  const ctx = await startBridge(t);
  const { providerId, provider } = await ctx.connect({
    baseUrl: upstream.url, keys: ['chave-um', 'chave-dois'],
  });
  assert.equal(provider.baseUrl, `http://127.0.0.1:${ctx.port}/proxy/${providerId}`);
  assert.match(provider.apiKey, /^pi-proxy-/);
  const modelsRaw = await readFile(join(ctx.root, 'agent', 'models.json'), 'utf8');
  assert.ok(!modelsRaw.includes('chave-um') && !modelsRaw.includes('chave-dois'),
    'chave real nunca no models.json');
  const keysPath = join(ctx.root, 'state', 'provider-keys.json');
  assert.equal((await stat(keysPath)).mode & 0o777, 0o600);

  const res = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'm1', messages: [] }),
  });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /ok da segunda/);
  assert.deepEqual(upstream.seen.map((r) => r.authorization),
    ['Bearer chave-um', 'Bearer chave-dois']);
  assert.ok(upstream.seen.every((r) => r.url === '/v1/chat/completions'));
  assert.ok(!JSON.stringify(ctx.logs).includes('chave-'), 'chave nunca em log');

  // Cooldown: próxima request vai direto p/ a 2ª (sticky + 1ª em cooldown).
  const res2 = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'm1', messages: [] }),
  });
  assert.equal(res2.status, 200);
  await res2.text();
  assert.equal(upstream.seen.length, 3);
  assert.equal(upstream.seen[2].authorization, 'Bearer chave-dois');

  // GET integration mostra só a contagem.
  const list = await fetch(`http://127.0.0.1:${ctx.port}/api/integration`, {
    headers: { Authorization: ctx.auth },
  });
  const payload = await list.json();
  assert.equal(payload.data[0].connections[0].experimental.keyCount, 2);
  assert.ok(!JSON.stringify(payload).includes('chave-'));
});

test('401 e 5xx também fazem failover; todas falhando devolve erro final honesto', async (t) => {
  const upstream = await startUpstream(t, (record, res) => {
    if (record.authorization === 'Bearer k1') chat(res, 401, 'bad key');
    else if (record.authorization === 'Bearer k2') chat(res, 503, 'upstream down');
    else chat(res, 429, 'slow down');
  });
  const ctx = await startBridge(t);
  const { provider } = await ctx.connect({ baseUrl: upstream.url, keys: ['k1', 'k2', 'k3'] });
  const res = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 429, 'último erro do upstream, sem inventar sucesso');
  assert.match(await res.text(), /slow down/);
  assert.equal(upstream.seen.length, 3, 'tentou as três');
});

test('erro de conexão em todas: 502 honesto sem vazar chave', async (t) => {
  const ctx = await startBridge(t);
  const { provider } = await ctx.connect({
    baseUrl: 'http://127.0.0.1:1/v1', keys: ['segredo-a', 'segredo-b'],
  });
  const res = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 502);
  const text = await res.text();
  assert.match(text, /Todas as 2 chaves/);
  assert.ok(!text.includes('segredo-'));
});

test('streaming SSE passa sem bufferizar e sem trocar no meio', async (t) => {
  const upstream = await startUpstream(t, (record, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"delta":"oi"}\n\n');
    setTimeout(() => { res.write('data: [DONE]\n\n'); res.end(); }, 30);
  });
  const ctx = await startBridge(t);
  const { provider } = await ctx.connect({ baseUrl: upstream.url, keys: ['s1', 's2'] });
  const res = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
    body: '{"stream":true}',
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  assert.equal(await res.text(), 'data: {"delta":"oi"}\n\ndata: [DONE]\n\n');
  assert.equal(upstream.seen.length, 1);
});

test('proxy sem token ou token errado é recusado; anthropic usa x-api-key', async (t) => {
  const upstream = await startUpstream(t, (record, res) => {
    if (record.apiKey === 'ant-1') chat(res, 403, 'nope');
    else chat(res, 200, 'ant ok');
  });
  const ctx = await startBridge(t);
  const { provider } = await ctx.connect({
    baseUrl: upstream.url, keys: ['ant-1', 'ant-2'], api: 'anthropic-messages',
  });
  const noToken = await fetch(`${provider.baseUrl}/messages`, { method: 'POST', body: '{}' });
  assert.equal(noToken.status, 401);
  await noToken.text();
  const wrong = await fetch(`${provider.baseUrl}/messages`, {
    method: 'POST', headers: { 'x-api-key': 'pi-proxy-forjado' }, body: '{}',
  });
  assert.equal(wrong.status, 401);
  await wrong.text();
  assert.equal(upstream.seen.length, 0, 'recusa antes do upstream');

  const ok = await fetch(`${provider.baseUrl}/messages`, {
    method: 'POST',
    headers: { 'x-api-key': provider.apiKey, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /ant ok/);
  assert.deepEqual(upstream.seen.map((r) => r.apiKey), ['ant-1', 'ant-2']);
  assert.ok(upstream.seen.every((r) => r.anthropicVersion === '2023-06-01'));
  assert.ok(upstream.seen.every((r) => r.authorization === null), 'token dummy não vaza');
});

test('1 chave continua direta; editar p/ 2 migra; remover apaga chaves', async (t) => {
  const upstream = await startUpstream(t, (record, res) => chat(res, 200, 'ok'));
  const ctx = await startBridge(t);
  const one = await ctx.connect({ baseUrl: upstream.url, keys: ['solo'] });
  assert.equal(one.provider.baseUrl, upstream.url, 'sem proxy com 1 chave');
  assert.equal(one.provider.apiKey, 'solo');

  const two = await ctx.connect({ baseUrl: upstream.url, keys: ['solo', 'extra'] });
  assert.match(two.provider.baseUrl, /\/proxy\//, 'migrou p/ proxy ao adicionar chave');
  const token = two.provider.apiKey;

  // Editar mantendo 1 chave: continua no proxy (token estável).
  const back = await ctx.connect({ baseUrl: upstream.url, keys: ['solo'] });
  assert.match(back.provider.baseUrl, /\/proxy\//);
  assert.equal(back.provider.apiKey, token);

  const list = await fetch(`http://127.0.0.1:${ctx.port}/api/integration`, {
    headers: { Authorization: ctx.auth },
  });
  const credentialId = (await list.json()).data[0].connections[0].id;
  const remove = await fetch(`http://127.0.0.1:${ctx.port}/api/credential/${credentialId}`, {
    method: 'DELETE', headers: { Authorization: ctx.auth },
  });
  assert.equal(remove.status, 204);
  const keysDoc = JSON.parse(await readFile(join(ctx.root, 'state', 'provider-keys.json'), 'utf8'));
  assert.deepEqual(keysDoc.providers, {}, 'chaves apagadas junto com o provedor');
  const gone = await fetch(`${back.provider.baseUrl}/chat/completions`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: '{}',
  });
  assert.equal(gone.status, 404);
  await gone.text();
});

test('corpo chunked do cliente não derruba o proxy (hop-by-hop filtrado)', async (t) => {
  const upstream = await startUpstream(t, (record, res) => chat(res, 200, 'chunked ok'));
  const ctx = await startBridge(t);
  const { provider } = await ctx.connect({ baseUrl: upstream.url, keys: ['c1', 'c2'] });
  const url = new URL(`${provider.baseUrl}/chat/completions`);
  const text = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST',
      headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(`${res.statusCode} ${Buffer.concat(chunks)}`));
    });
    req.on('error', reject);
    req.write('{"model":'); // sem Content-Length => chunked
    req.end('"m1"}');
  });
  assert.match(text, /^200 .*chunked ok/);
});

test('cooldown ordena, não exclui: pronta falha, em cooldown ainda tenta', async (t) => {
  let first = true;
  const upstream = await startUpstream(t, (record, res) => {
    if (record.authorization === 'Bearer d1' && first) {
      first = false;
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '600' });
      res.end('{"error":{"message":"rl"}}');
    } else if (record.authorization === 'Bearer d2') {
      chat(res, 503, 'down');
    } else {
      chat(res, 200, 'd1 voltou');
    }
  });
  const ctx = await startBridge(t);
  const { provider } = await ctx.connect({ baseUrl: upstream.url, keys: ['d1', 'd2'] });
  const call = () => fetch(`${provider.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const r1 = await call(); assert.equal(r1.status, 503); await r1.text();
  // d1 em cooldown (600s), d2 pronta mas 503: deve tentar d1 mesmo assim.
  const r2 = await call();
  assert.equal(r2.status, 200);
  assert.match(await r2.text(), /d1 voltou/);
});

test('redirect same-host é seguido com a chave real; cross-host é recusado', async (t) => {
  const upstream = await startUpstream(t, (record, res) => {
    if (record.url === '/v1/chat/completions') {
      res.writeHead(308, { Location: '/v1/chat/completions2' });
      res.end();
    } else {
      chat(res, 200, `via redirect ${record.authorization}`);
    }
  });
  const ctx = await startBridge(t);
  const { provider } = await ctx.connect({ baseUrl: upstream.url, keys: ['r1', 'r2'] });
  const res = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /via redirect Bearer r1/);
});

test('traversal não escapa da baseUrl configurada', async (t) => {
  const upstream = await startUpstream(t, (record, res) => chat(res, 200, 'não devia'));
  const ctx = await startBridge(t);
  const { provider } = await ctx.connect({ baseUrl: upstream.url, keys: ['t1', 't2'] });
  for (const path of ['/../admin', '/%2e%2e/admin', '/..%2fadmin']) {
    const res = await fetch(`${provider.baseUrl}${path}`, {
      method: 'POST', headers: { Authorization: `Bearer ${provider.apiKey}` }, body: '{}',
    });
    assert.ok([400, 404].includes(res.status), `${path} -> ${res.status}`);
    await res.text();
  }
  assert.equal(upstream.seen.length, 0);
});

test('google: token via ?key= é removido e x-goog-api-key real é injetado', async (t) => {
  const seen = [];
  const upstream = await startUpstream(t, (record, res) => {
    seen.push(record);
    chat(res, 200, 'google ok');
  });
  const ctx = await startBridge(t);
  const { provider } = await ctx.connect({
    baseUrl: upstream.url, keys: ['g1', 'g2'], api: 'google-generative-ai',
  });
  const res = await fetch(`${provider.baseUrl}/models/m1:generateContent?key=${provider.apiKey}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(res.status, 200);
  await res.text();
  assert.ok(!upstream.seen[0].url.includes('key='), 'token dummy fora da URL upstream');
  assert.ok(!JSON.stringify(upstream.seen[0]).includes('pi-proxy-'));
  assert.equal(upstream.seen[0].googKey, 'g1');
});

test('redirect cross-host: erro honesto sem failover nem cooldown em todas', async (t) => {
  const upstream = await startUpstream(t, (record, res) => {
    res.writeHead(308, { Location: 'https://outro-host.exemplo/v1/chat/completions' });
    res.end();
  });
  const ctx = await startBridge(t);
  const { provider } = await ctx.connect({ baseUrl: upstream.url, keys: ['x1', 'x2', 'x3'] });
  const res = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 502);
  assert.match(await res.text(), /outro host/);
  assert.equal(upstream.seen.length, 1, 'não tenta as outras chaves');
});

test('402 sem saldo faz failover; hop-by-hop da resposta não passa', async (t) => {
  const upstream = await startUpstream(t, (record, res) => {
    if (record.authorization === 'Bearer sem-saldo') {
      chat(res, 402, 'insufficient balance');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json',
      Connection: 'keep-alive, x-hop-secret',
      'X-Hop-Secret': 'nao-passa',
      'Keep-Alive': 'timeout=5',
    });
    res.end(JSON.stringify({ choices: [{ message: { content: 'pago ok' } }] }));
  });
  const ctx = await startBridge(t);
  const { provider } = await ctx.connect({ baseUrl: upstream.url, keys: ['sem-saldo', 'com-saldo'] });
  const res = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /pago ok/);
  assert.equal(res.headers.get('x-hop-secret'), null);
  assert.equal(upstream.seen.length, 2);
});

test('provider-keys.json corrompido: erro honesto PT-BR, arquivo intacto', async (t) => {
  const upstream = await startUpstream(t, (record, res) => chat(res, 200, 'ok'));
  const ctx = await startBridge(t);
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(join(ctx.root, 'state'), { recursive: true });
  await writeFile(join(ctx.root, 'state', 'provider-keys.json'), '{quebrado');
  const res = await fetch(`http://127.0.0.1:${ctx.port}/api/integration/pi-custom-provider/connect/key`, {
    method: 'POST',
    headers: { Authorization: ctx.auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      key: 'k1\nk2',
      answer: { name: 'Corrompido', baseUrl: upstream.url, models: 'm1', api: 'openai-completions' },
    }),
  });
  assert.equal(res.status, 500);
  assert.match(await res.text(), /provider-keys\.json.*corrompido/);
  assert.equal(await readFile(join(ctx.root, 'state', 'provider-keys.json'), 'utf8'), '{quebrado');
});

test('provider-keys.json com forma errada também é corrompido (não sobrescreve)', async (t) => {
  const upstream = await startUpstream(t, (record, res) => chat(res, 200, 'ok'));
  const ctx = await startBridge(t);
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(join(ctx.root, 'state'), { recursive: true });
  await writeFile(join(ctx.root, 'state', 'provider-keys.json'), '{"providers":[]}');
  const res = await fetch(`http://127.0.0.1:${ctx.port}/api/integration/pi-custom-provider/connect/key`, {
    method: 'POST',
    headers: { Authorization: ctx.auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      key: 'k1\nk2',
      answer: { name: 'Forma', baseUrl: upstream.url, models: 'm1', api: 'openai-completions' },
    }),
  });
  assert.equal(res.status, 500);
  await res.text();
  assert.equal(await readFile(join(ctx.root, 'state', 'provider-keys.json'), 'utf8'), '{"providers":[]}');
});

test('Location inválida: hostError sem failover', async (t) => {
  const upstream = await startUpstream(t, (record, res) => {
    res.writeHead(302, { Location: 'http://[::1' });
    res.end();
  });
  const ctx = await startBridge(t);
  const { provider } = await ctx.connect({ baseUrl: upstream.url, keys: ['l1', 'l2'] });
  const res = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 502);
  assert.match(await res.text(), /destino inválido/);
  assert.equal(upstream.seen.length, 1);
});

test('entrada inválida no arquivo de chaves bloqueia e não é purgada; corrigir recupera', async (t) => {
  const upstream = await startUpstream(t, (record, res) => chat(res, 200, 'ok'));
  const ctx = await startBridge(t);
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(join(ctx.root, 'state'), { recursive: true });
  const bad = JSON.stringify({ providers: { x: { baseUrl: upstream.url, token: '', keys: ['k'] } } });
  await writeFile(join(ctx.root, 'state', 'provider-keys.json'), bad);
  const connect = (keys) => fetch(`http://127.0.0.1:${ctx.port}/api/integration/pi-custom-provider/connect/key`, {
    method: 'POST',
    headers: { Authorization: ctx.auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      key: keys,
      answer: { name: 'Inválido', baseUrl: upstream.url, models: 'm1', api: 'openai-completions' },
    }),
  });
  // Até 1 chave bloqueia: nada de reter chaves em silêncio.
  const one = await connect('solo');
  assert.equal(one.status, 500);
  assert.match(await one.text(), /corrompido/);
  assert.equal(await readFile(join(ctx.root, 'state', 'provider-keys.json'), 'utf8'), bad);
  // Corrigiu no host: volta a funcionar sem reiniciar a ponte.
  await writeFile(join(ctx.root, 'state', 'provider-keys.json'), '{"providers":{}}');
  const fixed = await connect('k1\nk2');
  assert.equal(fixed.status, 204, await fixed.text());
});
