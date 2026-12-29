// Rotas HTTP da ponte: o contrato wire do app (WIRE-CONTRACT.md).
// Envelope {"data":...} na maioria; exceções sem envelope: /api/info,
// /auth/connect, /api/location, /api/project e /api/config (array cru),
// interrupt ({"interrupted":bool}), goal ({} = sem goal), arquivos crus.

import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { discoverUrls } from './config.mjs';
import { HttpError, clampInt, isPlainObject, timingSafeEqualStr } from './util.mjs';
import { decodeCursorSafe, encodeCursorSafe, mimeFromName } from './runtime.mjs';

const JSON_LIMIT = 32 * 1024 * 1024;
const RAW_LIMIT = 100 * 1024 * 1024;

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendData(res, data, status = 200) {
  sendJson(res, status, { data });
}

function sendVoid(res) {
  res.writeHead(204);
  res.end();
}

function sendError(res, err) {
  const status = err instanceof HttpError ? err.status : 500;
  const tag = err instanceof HttpError ? err.tag : 'InternalError';
  // 500 não ecoa mensagem crua (pode conter detalhe interno/conteúdo).
  const message = err instanceof HttpError ? err.message : 'Internal error';
  if (status === 401) res.setHeader('WWW-Authenticate', 'Basic realm="pi-mobile-bridge"');
  if (status === 503) res.setHeader('Retry-After', '1');
  sendJson(res, status, { _tag: tag, message, ...(err?.extra ?? {}) });
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'PayloadTooLargeError', 'Request body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const buffer = await readBody(req, JSON_LIMIT);
  if (!buffer.length) return {};
  let parsed;
  try {
    parsed = JSON.parse(buffer.toString('utf8'));
  } catch {
    throw new HttpError(400, 'InvalidRequestError', 'Body is not valid JSON');
  }
  // Body não-objeto (array/escalar) é erro do cliente, nunca prompt vazio.
  if (!isPlainObject(parsed)) {
    throw new HttpError(400, 'InvalidRequestError', 'Body must be a JSON object');
  }
  return parsed;
}

function isAuthorized(req, runtime) {
  const header = req.headers.authorization ?? '';
  const match = /^Basic\s+(.+)$/i.exec(header);
  if (!match) return false;
  let decoded = '';
  try { decoded = Buffer.from(match[1], 'base64').toString('utf8'); } catch { return false; }
  const colon = decoded.indexOf(':');
  if (colon < 0) return false;
  // Username qualquer (o hint do app é "pi"); valida só a senha.
  const password = decoded.slice(colon + 1);
  if (!password) return false;
  const token = runtime.credentials.ensureToken();
  if (timingSafeEqualStr(password, token)) return true;
  if (runtime.config.password && timingSafeEqualStr(password, runtime.config.password)) return true;
  return false;
}

function locationDirectory(url) {
  return url.searchParams.get('location[directory]');
}

function requireDirectory(url, runtime) {
  const dir = locationDirectory(url);
  if (dir === null || dir === '') return runtime.config.defaultCwd;
  if (!existsSync(dir)) throw new HttpError(404, 'LocationNotFoundError', 'Location not found');
  return dir;
}

async function serveFileRange(req, res, filePath) {
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile()) throw new HttpError(404, 'NotFoundError', 'File not found');
  const total = info.size;
  const type = mimeFromName(filePath);
  const range = req.headers.range;
  const match = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
  if (match && (match[1] !== '' || match[2] !== '')) {
    let start;
    let end;
    if (match[1] === '') {
      const suffix = Number(match[2]);
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      start = Number(match[1]);
      end = match[2] === '' ? total - 1 : Math.min(Number(match[2]), total - 1);
    }
    if (start > end || start >= total) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}`, 'Content-Type': type });
      res.end();
      return;
    }
    pipeFile(res, filePath, { start, end }, 206, {
      'Content-Type': type,
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Last-Modified': info.mtime.toUTCString(),
    });
    return;
  }
  pipeFile(res, filePath, undefined, 200, {
    'Content-Type': type,
    'Content-Length': total,
    'Accept-Ranges': 'bytes',
    'Last-Modified': info.mtime.toUTCString(),
  });
}

function pipeFile(res, filePath, options, status, headers) {
  const stream = createReadStream(filePath, options);
  // Erro de IO (arquivo some entre stat e open, permissão, /proc) nunca
  // derruba a ponte: antes do open vira 404, depois destrói só a resposta.
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ _tag: 'NotFoundError', message: 'File not found' }));
    } else {
      res.destroy();
    }
  });
  stream.on('open', () => {
    if (res.destroyed) { stream.destroy(); return; }
    res.writeHead(status, headers);
    stream.pipe(res);
  });
  res.on('close', () => stream.destroy());
}

function resolveInside(base, relativePath) {
  const target = resolve(base, relativePath);
  const root = resolve(base);
  if (target !== root && !target.startsWith(root + sep)) {
    throw new HttpError(404, 'NotFoundError', 'File not found');
  }
  return target;
}

export function createHandler(runtime) {
  const { config } = runtime;

  return async function handler(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://bridge.local');
      const path = url.pathname;
      const method = req.method ?? 'GET';
      const segments = path.split('/').filter(Boolean).map((s) => {
        try { return decodeURIComponent(s); } catch { return s; }
      });

      // Proxy de failover de chaves: auth própria (loopback + token do
      // provedor, em provider-proxy.mjs), fora do auth do app.
      if (segments[0] === 'proxy' && segments[1]) {
        await runtime.providerProxy.handle(
          req, res, segments[1], segments.slice(2).join('/'), url,
        );
        return;
      }

      // Pareamento: único endpoint sem auth (código de uso único).
      if (method === 'GET' && segments[0] === 'auth' && segments[1] === 'connect' && segments[2]) {
        const ok = runtime.credentials.redeemPairingCode(segments[2]);
        if (!ok) throw new HttpError(401, 'UnauthorizedError', 'Pairing code expired or already used');
        sendJson(res, 200, { token: runtime.credentials.ensureToken(), device: { name: hostname() } });
        // Pré-aquece o catálogo: o primeiro seletor de modelos não paga o spawn.
        runtime.catalog(config.defaultCwd).catch(() => {});
        return;
      }

      if (!isAuthorized(req, runtime)) {
        throw new HttpError(401, 'UnauthorizedError', 'Credentials rejected');
      }

      const route = `${method} /${segments.join('/')}`;

      // ---- conexão ----
      if (route === 'GET /api/info') {
        const urls = new Set(discoverUrls(config.host, config.port));
        if (req.headers.host) urls.add(`http://${req.headers.host}`);
        sendJson(res, 200, {
          version: '0.0.0-pi-bridge',
          pid: process.pid,
          urls: [...urls],
          paths: { tmp: config.tmpDir },
          hostname: hostname(),
        });
        return;
      }
      if (route === 'GET /api/location') {
        sendJson(res, 200, { directory: config.defaultCwd });
        return;
      }
      if (route === 'GET /api/project') {
        await runtime.refreshSessions();
        sendJson(res, 200, runtime.projects());
        return;
      }
      if (route === 'GET /api/event') {
        runtime.hub.subscribe(res);
        return;
      }

      // ---- catálogo ----
      if (route === 'GET /api/model') {
        sendData(res, await runtime.modelCatalog(requireDirectory(url, runtime)));
        return;
      }
      if (route === 'GET /api/model/default') {
        sendData(res, await runtime.defaultModel(requireDirectory(url, runtime)));
        return;
      }
      if (route === 'GET /api/provider') {
        sendData(res, await runtime.providers(requireDirectory(url, runtime)));
        return;
      }
      if (route === 'GET /api/config') {
        const def = await runtime.defaultModel(requireDirectory(url, runtime)).catch(() => null);
        sendJson(res, 200, def ? [{ type: 'document', info: { model: { providerID: def.providerID, model: def.id } } }] : []);
        return;
      }
      if (route === 'GET /api/agent') {
        sendData(res, await runtime.agentsPayload(requireDirectory(url, runtime)));
        return;
      }
      if (route === 'GET /api/command') {
        sendData(res, await runtime.commandsPayload(requireDirectory(url, runtime)));
        return;
      }
      if (route === 'GET /api/skill') {
        sendData(res, await runtime.skillsPayload(requireDirectory(url, runtime)));
        return;
      }
      if (route === 'GET /api/integration') {
        sendData(res, await runtime.integrationsPayload());
        return;
      }
      // Provedor personalizado (WIRE-CONTRACT §5): conectar grava no
      // models.json do Pi; credencial = provedor customizado existente.
      if (method === 'GET' && segments[0] === 'api' && segments[1] === 'integration'
        && segments[2] && segments.length === 3) {
        const methods = await runtime.integrationMethods(segments[2]);
        if (!methods) throw new HttpError(404, 'NotFoundError', 'Integration not found');
        sendData(res, methods);
        return;
      }
      if (method === 'POST' && segments[0] === 'api' && segments[1] === 'integration'
        && segments[2] && segments[3] === 'connect' && segments[4] === 'key'
        && segments.length === 5) {
        const body = await readJson(req);
        const result = await runtime.connectCustomProvider(segments[2], body);
        if (!result) {
          throw new HttpError(404, 'InvalidRequestError', 'Integração desconhecida nesta ponte.', { kind: 'integration_authorization' });
        }
        sendVoid(res);
        return;
      }
      if (segments[0] === 'api' && segments[1] === 'credential' && segments[2]) {
        if (method === 'DELETE' && segments.length === 3) {
          await runtime.removeCredential(segments[2]);
          sendVoid(res);
          return;
        }
        if (method === 'PATCH' && segments.length === 3) {
          const body = await readJson(req);
          await runtime.renameCredential(segments[2], body.label);
          sendVoid(res);
          return;
        }
        if (method === 'POST' && segments[3] === 'activate' && segments.length === 4) {
          await readBody(req, JSON_LIMIT).catch(() => Buffer.alloc(0)); // corpo vazio do app
          await runtime.activateCredential(segments[2]);
          sendVoid(res);
          return;
        }
      }
      if (route === 'GET /api/mcp') {
        sendJson(res, 200, { location: { directory: config.defaultCwd }, data: [] });
        return;
      }

      // ---- packages do Pi (Settings › Packages; só autenticado, acima) ----
      if (route === 'GET /api/pi/packages') {
        sendData(res, { packages: await runtime.listPiPackages() });
        return;
      }
      if (route === 'GET /api/pi/packages/catalog') {
        sendData(res, { packages: await runtime.searchPiPackageCatalog(url.searchParams.get('q') ?? '') });
        return;
      }
      if (route === 'POST /api/pi/packages') {
        const body = await readJson(req);
        sendData(res, await runtime.installPiPackage(body.source));
        return;
      }
      if (route === 'DELETE /api/pi/packages') {
        const body = await readJson(req);
        sendData(res, await runtime.removePiPackage(body.source));
        return;
      }

      // ---- degradações desenhadas ----
      if (segments[0] === 'api' && segments[1] === 'experimental' && segments[2] === 'push') {
        throw new HttpError(404, 'NotFoundError', 'Push is not offered by the Pi bridge');
      }
      if (segments[0] === 'api' && segments[1] === 'experimental' && segments[2] === 'voice') {
        throw new HttpError(404, 'NotFoundError', 'Server voice is not offered by the Pi bridge');
      }
      if (path === '/openapi.json') throw new HttpError(404, 'NotFoundError', 'No OpenAPI document');
      if (segments[0] === 'api' && segments[1] === 'integration') {
        // OAuth/external/command não existem no Pi: só o método key acima.
        throw new HttpError(404, 'InvalidRequestError', 'Este método de conexão não é oferecido pela ponte do Pi; use a chave de API do provedor personalizado.', { kind: 'integration_authorization' });
      }
      if (segments[0] === 'api' && segments[1] === 'credential') {
        throw new HttpError(404, 'InvalidRequestError', 'Credencial desconhecida nesta ponte.', { kind: 'integration_authorization' });
      }
      if (segments[0] === 'api' && segments[1] === 'experimental' && segments[2] === 'mcp') {
        throw new HttpError(404, 'NotFoundError', 'MCP is managed in Pi on the host');
      }
      if (route === 'POST /api/rpc/opencode.goal/get') {
        const body = await readJson(req).catch(() => ({}));
        const sessionID = isPlainObject(body.input) ? body.input.sessionID : null;
        const goal = typeof sessionID === 'string'
          ? await runtime.goalForSession(sessionID).catch(() => null)
          : null;
        // Sem goal (ou sessão desconhecida): {} exato do contrato.
        sendJson(res, 200, goal ? { output: goal } : {});
        return;
      }

      // ---- arquivos ----
      if (route === 'GET /api/fs/list') {
        const requested = url.searchParams.get('path');
        const dir = requested ? resolve(requested) : config.defaultCwd;
        const info = await stat(dir).catch(() => null);
        if (!info?.isDirectory()) throw new HttpError(404, 'LocationNotFoundError', 'Folder not found');
        const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
        const data = entries
          .map((e) => ({ path: e.name, type: e.isDirectory() ? 'directory' : 'file' }))
          .sort((a, b) => (a.type === b.type ? a.path.localeCompare(b.path) : a.type === 'directory' ? -1 : 1));
        sendJson(res, 200, { location: { directory: dir }, data });
        return;
      }
      if (route === 'GET /api/fs/find') {
        const dir = requireDirectory(url, runtime);
        const query = (url.searchParams.get('query') ?? '').toLowerCase();
        const onlyFiles = url.searchParams.get('type') === 'file';
        const limit = clampInt(url.searchParams.get('limit'), 50, 1, 500);
        const results = [];
        const skip = new Set(['.git', 'node_modules', '.pi', 'target', 'build', '.gradle']);
        const walk = async (current, depth) => {
          if (results.length >= limit || depth > 8) return;
          const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
          for (const entry of entries) {
            if (results.length >= limit) return;
            if (entry.isDirectory() && skip.has(entry.name)) continue;
            const full = join(current, entry.name);
            const rel = relative(dir, full);
            const relDisplay = entry.isDirectory() ? `${rel}/` : rel;
            if ((!onlyFiles || entry.isFile()) && fuzzyMatch(query, rel.toLowerCase())) {
              results.push({ path: relDisplay });
            }
            if (entry.isDirectory()) await walk(full, depth + 1);
          }
        };
        await walk(dir, 0);
        sendData(res, results);
        return;
      }
      if (method === 'GET' && segments[0] === 'api' && segments[1] === 'fs' && segments[2] === 'read') {
        const dir = requireDirectory(url, runtime);
        const rel = segments.slice(3).join('/');
        if (!rel) throw new HttpError(404, 'NotFoundError', 'File not found');
        const target = resolveInside(dir, rel);
        const [realTarget, realDir] = await Promise.all([
          realpath(target).catch(() => null), realpath(dir).catch(() => resolve(dir)),
        ]);
        if (!realTarget || (realTarget !== realDir && !realTarget.startsWith(realDir + sep))) {
          throw new HttpError(404, 'NotFoundError', 'File not found');
        }
        await serveFileRange(req, res, realTarget);
        return;
      }
      if (route === 'POST /api/experimental/fs/write') {
        const dest = url.searchParams.get('path');
        if (!dest) throw new HttpError(400, 'InvalidRequestError', 'path query parameter is required');
        const target = resolve(dest);
        const tmpRoot = resolve(config.tmpDir);
        if (target !== tmpRoot && !target.startsWith(tmpRoot + sep)) {
          throw new HttpError(404, 'LocationNotFoundError', 'Upload destination is outside the bridge tmp directory');
        }
        const buffer = await readBody(req, RAW_LIMIT);
        await mkdir(dirname(target), { recursive: true });
        const [realParent, realTmp] = await Promise.all([
          realpath(dirname(target)).catch(() => null), realpath(tmpRoot).catch(() => tmpRoot),
        ]);
        if (!realParent || (realParent !== realTmp && !realParent.startsWith(realTmp + sep))) {
          throw new HttpError(404, 'LocationNotFoundError', 'Upload destination is outside the bridge tmp directory');
        }
        await writeFile(join(realParent, basename(target)), buffer);
        await runtime.storeMedia(buffer, mimeFromName(target), basename(target)).catch(() => {});
        sendData(res, { path: target });
        return;
      }
      if (method === 'GET' && segments[0] === 'api' && segments[1] === 'experimental' && segments[2] === 'media' && segments[3]) {
        const media = await runtime.readMedia(segments[3]);
        if (!media) throw new HttpError(404, 'NotFoundError', 'Media not found');
        res.writeHead(200, { 'Content-Type': media.mime, 'Content-Length': media.data.length });
        res.end(media.data);
        return;
      }
      if (method === 'GET' && segments[0] === 'api' && segments[1] === 'experimental' && segments[2] === 'machine') {
        const machinePath = url.searchParams.get('path') ?? '';
        const local = machinePath.replace(/^[^:]+:/, '');
        if (!local.startsWith('/')) throw new HttpError(404, 'NotFoundError', 'Unknown machine');
        if (segments[4] === 'read') {
          await serveFileRange(req, res, resolve(local));
          return;
        }
        if (segments[4] === 'list') {
          const entries = await readdir(resolve(local), { withFileTypes: true }).catch(() => null);
          if (!entries) throw new HttpError(404, 'NotFoundError', 'Folder not found');
          sendData(res, entries.map((e) => ({ path: join(local, e.name), type: e.isDirectory() ? 'directory' : 'file' })));
          return;
        }
      }

      // ---- shells / jobs ----
      if (route === 'GET /api/shell') { sendData(res, runtime.shellsPayload()); return; }
      if (segments[0] === 'api' && segments[1] === 'shell' && segments[2]) {
        const shell = runtime.shells.get(segments[2]);
        if (method === 'GET' && segments.length === 3) {
          if (!shell) throw new HttpError(404, 'NotFoundError', 'Shell not found');
          sendData(res, shell.wire);
          return;
        }
        if (method === 'GET' && segments[3] === 'output') {
          if (!shell) throw new HttpError(404, 'NotFoundError', 'Shell not found');
          const bytes = Buffer.from(shell.output, 'utf8');
          const cursor = clampInt(url.searchParams.get('cursor'), 0, 0, bytes.length);
          const limit = clampInt(url.searchParams.get('limit'), 65_536, 1, 1_048_576);
          const slice = bytes.subarray(cursor, cursor + limit);
          sendData(res, { output: slice.toString('utf8'), cursor: cursor + slice.length, size: bytes.length });
          return;
        }
        if (method === 'DELETE' && segments.length === 3) {
          if (shell?.wire.status === 'running') {
            const a = runtime.active.get(shell.sessionID);
            if (a?.proc.alive) await a.proc.command('abort', {}, { timeoutMs: 15_000 }).catch(() => {});
          }
          runtime.shells.delete(segments[2]);
          sendVoid(res);
          return;
        }
      }
      if (route === 'GET /api/experimental/job') {
        sendData(res, runtime.jobsPayload(url.searchParams.get('sessionID')));
        return;
      }
      if (method === 'POST' && segments[0] === 'api' && segments[1] === 'experimental' && segments[2] === 'job' && segments[4] === 'cancel') {
        await runtime.cancelJob(segments[3]);
        sendVoid(res);
        return;
      }

      // ---- permissões / forms (listas) ----
      if (route === 'GET /api/permission/request') { sendData(res, runtime.pendingPermissions()); return; }
      if (route === 'GET /api/form') { sendData(res, runtime.pendingForms()); return; }

      // ---- sessões ----
      if (route === 'GET /api/session') {
        const result = await runtime.listSessions({
          parentID: url.searchParams.get('parentID'),
          archived: url.searchParams.get('archived'),
          search: url.searchParams.get('search'),
          limit: clampInt(url.searchParams.get('limit'), 50, 1, 500),
          cursor: url.searchParams.get('cursor'),
        });
        sendJson(res, 200, result);
        return;
      }
      if (route === 'GET /api/session/active') {
        await runtime.refreshSessions();
        sendData(res, runtime.activeMap());
        return;
      }
      if (route === 'POST /api/session') {
        const body = await readJson(req);
        if (body.id !== undefined && typeof body.id !== 'string') {
          throw new HttpError(400, 'InvalidRequestError', 'id must be a string');
        }
        if (body.location !== undefined && !isPlainObject(body.location)) {
          throw new HttpError(400, 'InvalidRequestError', 'location must be an object');
        }
        const session = await runtime.createSession({
          id: body.id ?? null,
          directory: body.location?.directory,
        });
        sendData(res, runtime.sessionPayload(session));
        return;
      }

      if (segments[0] === 'api' && segments[1] === 'experimental' && segments[2] === 'session' && segments[3]) {
        const session = await runtime.getSession(segments[3]);
        if (method === 'POST' && segments[4] === 'wait') {
          const idle = await runtime.waitIdle(session);
          if (!idle) throw new HttpError(503, 'BusyError', 'Session is still running');
          sendVoid(res);
          return;
        }
        if (method === 'GET' && segments[4] === 'export') {
          const messages = await runtime.transcript(session);
          sendJson(res, 200, {
            data: {
              info: {
                id: session.id, title: runtime.sessionTitle(session) ?? 'Untitled session',
                time: { created: session.createdMs, updated: session.updatedMs },
                location: { directory: session.cwd },
              },
              messages,
            },
          });
          return;
        }
      }

      if (segments[0] === 'api' && segments[1] === 'session' && segments[2]) {
        const sessionId = segments[2];
        const action = segments[3];

        if (!action && method === 'GET') {
          const session = await runtime.getSession(sessionId);
          sendData(res, runtime.sessionPayload(session));
          return;
        }
        if (!action && method === 'PATCH') {
          const session = await runtime.getSession(sessionId);
          const body = await readJson(req);
          if (typeof body.title === 'string') await runtime.renameSession(session, body.title);
          if (typeof body.archived === 'boolean') runtime.setArchived(session, body.archived);
          sendVoid(res);
          return;
        }
        if (!action && method === 'DELETE') {
          const session = await runtime.getSession(sessionId);
          await runtime.deleteSession(session);
          sendVoid(res);
          return;
        }

        const session = await runtime.getSession(sessionId);

        if (method === 'POST' && action === 'prompt') {
          const body = await readJson(req);
          await runtime.admitPrompt(session, body);
          sendVoid(res);
          return;
        }
        if (method === 'POST' && action === 'command') {
          const body = await readJson(req);
          await runtime.sendCommand(session, body);
          sendVoid(res);
          return;
        }
        if (method === 'POST' && action === 'interrupt') {
          const interrupted = await runtime.interrupt(session, { resume: url.searchParams.get('resume') !== 'false' });
          sendJson(res, 200, { interrupted });
          return;
        }
        if (method === 'POST' && action === 'compact') {
          await readJson(req).catch(() => ({}));
          await runtime.compact(session);
          sendVoid(res);
          return;
        }
        if (method === 'POST' && action === 'fork') {
          await readJson(req).catch(() => ({}));
          const forked = await runtime.forkSession(session);
          sendData(res, runtime.sessionPayload(forked));
          return;
        }
        if (method === 'POST' && action === 'background') { sendVoid(res); return; }
        if (method === 'POST' && action === 'view') {
          const body = await readJson(req);
          if (Number.isFinite(body.idle)) {
            const prev = runtime.state.viewed[sessionId] ?? 0;
            runtime.state.viewed[sessionId] = Math.max(prev, Math.trunc(body.idle));
            runtime.saveStateSoon();
            runtime.emit('session.viewed', { sessionID: sessionId, idle: runtime.state.viewed[sessionId] });
          }
          sendVoid(res);
          return;
        }
        if (method === 'POST' && action === 'move') {
          const body = await readJson(req);
          await runtime.moveSession(session, body.directory);
          sendVoid(res);
          return;
        }
        if (method === 'POST' && action === 'agent') {
          const body = await readJson(req);
          await runtime.switchAgent(session, body.agent);
          sendVoid(res);
          return;
        }
        if (method === 'POST' && action === 'model') {
          const body = await readJson(req);
          await runtime.switchModel(session, body.model);
          sendVoid(res);
          return;
        }
        if (method === 'POST' && action === 'generate') {
          const body = await readJson(req);
          const text = await runtime.generate(session, body);
          sendData(res, { text });
          return;
        }
        if (method === 'POST' && action === 'revert' && segments[4] === 'stage') {
          const body = await readJson(req);
          if (body.messageID !== undefined && typeof body.messageID !== 'string') {
            throw new HttpError(400, 'InvalidRequestError', 'messageID must be a string');
          }
          if (body.messageID) {
            runtime.state.revert[sessionId] = body.messageID;
            runtime.saveStateSoon();
            runtime.emit('session.revert.staged', { sessionID: sessionId, revert: { messageID: body.messageID } });
          }
          sendVoid(res);
          return;
        }
        if (method === 'DELETE' && action === 'revert') {
          delete runtime.state.revert[sessionId];
          runtime.saveStateSoon();
          runtime.emit('session.revert.cleared', { sessionID: sessionId });
          sendVoid(res);
          return;
        }
        if (method === 'GET' && action === 'inbox') {
          sendData(res, runtime.inboxItems(session));
          return;
        }
        if (method === 'PATCH' && action === 'inbox' && segments[4]) {
          const body = await readJson(req);
          await runtime.setInboxDelivery(session, segments[4], body.delivery === 'queue' ? 'queue' : 'steer');
          sendVoid(res);
          return;
        }
        if (method === 'DELETE' && action === 'inbox' && segments[4]) {
          await runtime.cancelInbox(session, segments[4]);
          sendVoid(res);
          return;
        }
        if (method === 'GET' && action === 'message' && !segments[4]) {
          const limit = clampInt(url.searchParams.get('limit'), 30, 1, 500);
          let offset = 0;
          const cursor = url.searchParams.get('cursor');
          if (cursor) {
            const o = decodeCursorSafe(cursor)?.o;
            offset = Number.isInteger(o) && o >= 0 && o <= 1_000_000 ? o : 0;
          }
          const all = await runtime.transcript(session); // cronológico
          const desc = [...all].reverse();
          const page = desc.slice(offset, offset + limit);
          const nextOffset = offset + page.length;
          sendJson(res, 200, {
            data: page,
            ...(page.length && nextOffset < desc.length ? { cursor: { next: encodeCursorSafe({ o: nextOffset }) } } : {}),
          });
          return;
        }
        if (method === 'GET' && action === 'message' && segments[4]) {
          const all = await runtime.transcript(session);
          const found = all.find((m) => m.id === segments[4]);
          if (!found) throw new HttpError(404, 'NotFoundError', 'Message not found');
          sendData(res, found);
          return;
        }
        if (method === 'POST' && action === 'permission' && segments[5] === 'reply') {
          const body = await readJson(req);
          await runtime.replyPermission(sessionId, segments[4], body.decision, body.message);
          sendJson(res, 200, {});
          return;
        }
        if (method === 'GET' && action === 'permission' && segments[4]) {
          sendData(res, runtime.getPermission(sessionId, segments[4]));
          return;
        }
        if (method === 'POST' && action === 'form' && segments[5] === 'reply') {
          const body = await readJson(req);
          runtime.replyForm(sessionId, segments[4], body.answer ?? {});
          sendJson(res, 200, {});
          return;
        }
        if (method === 'DELETE' && action === 'form' && segments[4]) {
          runtime.cancelForm(sessionId, segments[4], url.searchParams.get('message'));
          sendJson(res, 200, {});
          return;
        }
        if (method === 'GET' && action === 'form' && segments[4]) {
          sendData(res, { state: runtime.formState(sessionId, segments[4]) });
          return;
        }
      }

      if (path === '/' && method === 'GET') {
        sendJson(res, 200, { name: 'pi-mobile-bridge', version: '0.1.0', info: '/api/info' });
        return;
      }

      throw new HttpError(404, 'NotFoundError', `No route for ${method} ${path}`);
    } catch (err) {
      if (!res.headersSent) sendError(res, err);
      else res.destroy();
    }
  };
}

function fuzzyMatch(query, target) {
  if (!query) return true;
  if (target.includes(query)) return true;
  let i = 0;
  for (const ch of target) {
    if (ch === query[i]) i += 1;
    if (i === query.length) return true;
  }
  return false;
}
