// BridgeRuntime: o coração da ponte.
//
// Finge ser o servidor OpenCode V2 para o app Pi Mobile e dirige o Pi
// (pi --mode rpc, JSONL em stdin/stdout) por trás: 1 processo por sessão
// ativa, sessões listadas do disco (~/.pi/agent/sessions), subagentes da
// extensão empacotada materializados como sessões filhas virtuais,
// extension_ui_request virando permissão/form do app.
//
// Estado próprio da ponte (arquivadas, viewed, revert, agente, prompts
// admitidos com metadata, títulos de sessões ainda sem arquivo) persiste em
// <stateDir>/state.json (0600). Nada de segredo ou conteúdo de mensagem é
// logado: logs são ids, contagens e status.

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { PiProcess } from './pi-process.mjs';
import { MAX_SESSION_FILE_BYTES, activeEntries, encodeSessionDirName, parseSessionText, scanSessions } from './session-files.mjs';
import {
  extractPromptImages,
  filePayloadFromPromptFile,
  projectMessages,
  projectModel,
  projectSession,
  normalizeSubagentResult,
  projectSubagentMessages,
  subagentTitle,
  withDnsHint,
} from './projection.mjs';
import { resolveGoalForSession, translateGoalCommand } from './goal.mjs';
import { CUSTOM_PROVIDER_INTEGRATION_ID, CustomProviderStore } from './custom-providers.mjs';
import { ProviderKeyStore, ProviderProxy } from './provider-proxy.mjs';
import { PiPackageStore } from './pi-packages.mjs';
import { HttpError, isPlainObject, nowMs, randomId, sha256Hex, truncate } from './util.mjs';

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
// Catálogo: spawn efêmero do Pi custa segundos (Termux), então TTL longo +
// stale-while-revalidate; invalidação explícita (connect/remove de
// provedor) força a próxima leitura a esperar o catálogo fresco.
const CATALOG_TTL_MS = 5 * 60_000;
const MAX_ADMITTED_PER_SESSION = 200;
const MAX_GOAL_CACHE_SESSIONS = 128;
// Comando de extensão pode esperar ctx.ui.confirm do usuário (clear do
// goal): o HTTP não pode ficar preso nisso. Race curto: respondeu =
// propaga (erro rápido inclusive); pendente além disto = aceito, o
// handler segue em background e assenta inbox/goal ao concluir.
const EXTENSION_COMMAND_ACK_MS = 10_000;
// Teto do comando no Pi p/ extensão: alinhado ao teto da permissão
// (30 min em onExtensionUi) + folga, senão o timeout do RPC mataria a
// espera de um confirm lento e o settle em background viraria erro falso.
const EXTENSION_COMMAND_TIMEOUT_MS = 31 * 60_000;
const GOAL_COMMAND_RE = /^\/goal-(pause|resume|clear|unfocus)(\s|$)/;

function validChildIndex(result, arrayIndex) {
  const declared = Number.isInteger(result?.index) ? result.index
    : Number.isInteger(result?.progress?.index) ? result.progress.index : null;
  const raw = declared ?? arrayIndex;
  // Inválido declarado: sentinela única por posição, nunca colide com
  // filho legítimo nem estoura o teto.
  if (raw < 0 || raw >= 1000) return 1000 + arrayIndex;
  return raw;
}

function shortHash(s) {
  return createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text').map((b) => b.text ?? '').join('');
}

function mimeFromName(name = '') {
  const ext = extname(name).toLowerCase();
  return {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.webp': 'image/webp', '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
    '.json': 'application/json', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  }[ext] ?? 'application/octet-stream';
}

export class BridgeRuntime {
  constructor(config, { credentials, hub, log = () => {} } = {}) {
    this.config = config;
    this.credentials = credentials;
    this.hub = hub;
    this.log = log;
    /** @type {Map<string, object>} wireId -> sessão (real ou virtual) */
    this.sessions = new Map();
    /** @type {Map<string, object>} sessionId -> processo ativo */
    this.active = new Map();
    this.permissions = new Map();
    this.forms = new Map();
    this.shells = new Map();
    this.catalogCache = new Map(); // cwd -> {at, models, commands, state}
    this.providerKeys = new ProviderKeyStore(config.stateDir);
    this.providerProxy = new ProviderProxy({ keyStore: this.providerKeys, log });
    this.customProviders = new CustomProviderStore(config.agentDir, {
      keyStore: this.providerKeys,
      proxyPort: () => this.config.port,
    });
    this.piPackages = new PiPackageStore(config);
    this.state = {
      archived: {}, viewed: {}, revert: {}, agent: {}, titles: {},
      created: {}, admitted: {}, pendingModel: {}, notices: {},
      deletedVirtual: {}, rootForks: {},
    };
    this._catalogInflight = new Map(); // cwd -> Promise (dedupe de catálogo)
    this._catalogEpoch = 0; // invalidação sobe a geração: refresh velho não grava cache nem é reusado
    this._admitting = new Map(); // `${sessionId}|${promptId}` -> Promise
    this._spawning = new Map(); // sessionId -> Promise<active> (dedupe de spawn)
    this._saveChain = Promise.resolve(); // serializa saveState
    this._deletedSessions = new Set(); // delete x spawn/prompt concorrente
    this._saveTimer = null;
    this._scanPromise = null;
    this.lastScanAt = 0;
    this._childFileCache = new Map(); // sessionFile -> {mtimeMs,size,record}
    this._subagentEmitAt = new Map(); // childId -> {at,status,timer}
    this._goalCache = new Map(); // sessionId -> JSON do baseline SSE ('null' = sem goal); teto 128
    this._goalFileCache = new Map(); // sessionFile -> {mtimeMs,size,entries} p/ leitura do foco
    this._goalTimers = new Map(); // sessionId -> Set<timer> (recheck coalescido por sessão)
    // Injetável p/ teste (race curto do comando de extensão).
    this.extensionCommandAckMs = config.extensionCommandAckMs ?? EXTENSION_COMMAND_ACK_MS;
    this._goalChecking = new Set(); // sessões com checagem em andamento
    this._goalRecheckPending = new Set(); // checagem pedida durante outra (reroda no fim)
    // Comando de extensão em voo: chave (sessão+texto+imagens) -> id.
    // Segundo envio igual enquanto o handler está pendente (confirm
    // aberto) é aceito idempotente sem empilhar outro handler no Pi;
    // a entrada sai no settle, então repetir depois executa de novo.
    this._pendingExtensionCommands = new Map();
  }

  // ---------- ciclo de vida ----------

  async init() {
    await mkdir(this.config.stateDir, { recursive: true, mode: 0o700 });
    await this.customProviders.reconcileProxyPort().catch((err) => this.log('proxy-port-reconcile-failed', { error: String(err?.message ?? err).slice(0, 200) }));
    await mkdir(this.config.tmpDir, { recursive: true });
    await mkdir(join(this.config.tmpDir, 'uploads'), { recursive: true });
    try {
      const raw = await readFile(join(this.config.stateDir, 'state.json'), 'utf8');
      const parsed = JSON.parse(raw);
      if (isPlainObject(parsed)) {
        this.state = { ...this.state, ...parsed };
        // Normaliza: estado antigo/corrompido não pode quebrar os acessos.
        for (const key of Object.keys(this.state)) {
          if (!isPlainObject(this.state[key])) this.state[key] = {};
        }
        // Saneamento: tipo forjado gravado não pode envenenar rotas p/ sempre.
        for (const [id, created] of Object.entries(this.state.created)) {
          if (!isPlainObject(created) || typeof created.cwd !== 'string') delete this.state.created[id];
        }
        for (const key of ['titles', 'agent', 'revert']) {
          for (const [id, v] of Object.entries(this.state[key])) {
            if (typeof v !== 'string') delete this.state[key][id];
          }
        }
        for (const key of ['archived', 'viewed', 'deletedVirtual', 'rootForks']) {
          for (const [id, v] of Object.entries(this.state[key])) {
            if (typeof v !== 'number') delete this.state[key][id];
          }
        }
        for (const created of Object.values(this.state.created)) {
          if (typeof created.createdMs !== 'number') created.createdMs = 0;
          if (typeof created.updatedMs !== 'number') created.updatedMs = created.createdMs;
          if (created.title !== undefined && typeof created.title !== 'string') delete created.title;
          if (created.parentID !== undefined && created.parentID !== null
            && typeof created.parentID !== 'string') delete created.parentID;
        }
        for (const [id, model] of Object.entries(this.state.pendingModel)) {
          if (!isPlainObject(model) || typeof model.id !== 'string' || typeof model.providerID !== 'string') {
            delete this.state.pendingModel[id];
          } else if (model.variant !== undefined && !THINKING_LEVELS.includes(model.variant)) {
            delete model.variant;
          }
        }
        for (const [sessionId, admitted] of Object.entries(this.state.admitted)) {
          if (!isPlainObject(admitted)) { delete this.state.admitted[sessionId]; continue; }
          for (const [id, rec] of Object.entries(admitted)) {
            if (!isPlainObject(rec) || typeof rec.text !== 'string' || typeof rec.piText !== 'string') {
              delete admitted[id];
              continue;
            }
            rec.id = typeof rec.id === 'string' ? rec.id : id;
            rec.delivery = rec.delivery === 'queue' ? 'queue' : 'steer';
            if (typeof rec.at !== 'number') rec.at = 0;
            if (rec.metadata !== undefined && !isPlainObject(rec.metadata)) delete rec.metadata;
            if (rec.metadata?.comments !== undefined && !Array.isArray(rec.metadata.comments)) {
              delete rec.metadata.comments;
            }
            if (rec.readFiles !== undefined) {
              // readFiles forjado derruba a página no decoder do app: só
              // objetos planos com campos string sobrevivem ao saneamento.
              rec.readFiles = (Array.isArray(rec.readFiles) ? rec.readFiles : [])
                .filter((f) => isPlainObject(f)
                  && ['data', 'mime', 'name', 'uri'].every(
                    (k) => f[k] === undefined || typeof f[k] === 'string',
                  ));
              if (!rec.readFiles.length) delete rec.readFiles;
            }
          }
        }
        for (const [sessionId, notices] of Object.entries(this.state.notices)) {
          if (!Array.isArray(notices)) { delete this.state.notices[sessionId]; continue; }
          this.state.notices[sessionId] = notices
            .filter((n) => isPlainObject(n) && typeof n.text === 'string')
            .map((n) => ({
              id: typeof n.id === 'string' ? n.id : randomId('msg'),
              text: n.text,
              source: typeof n.source === 'string' ? n.source : 'pi',
              at: typeof n.at === 'number' ? n.at : 0,
            }));
        }
      }
    } catch { /* estado novo */ }
    await this.refreshSessions({ force: true });
    // Pré-aquece o catálogo em background: spawn do Pi custa segundos e o
    // seletor de modelos não pode ser quem paga esse custo na primeira vez.
    this.catalog(this.config.defaultCwd).catch(() => {});
    this._reaper = setInterval(() => {
      const cutoff = nowMs() - 10 * 60_000;
      for (const [id, a] of this.active) {
        if (!a.busy && (a.lastUsedAt ?? 0) < cutoff) this.stopProcess(id, { onlyIfIdle: true, expected: a }).catch(() => {});
      }
    }, 60_000);
    this._reaper.unref?.();
  }

  async close() {
    if (this._saveTimer) clearTimeout(this._saveTimer);
    if (this._reaper) clearInterval(this._reaper);
    for (const timers of this._goalTimers.values()) {
      for (const timer of timers) clearTimeout(timer);
    }
    this._goalTimers.clear();
    await this.saveState().catch(() => {});
    const procs = [...this.active.values()];
    this.active.clear();
    await Promise.all(procs.map((a) => a.proc.shutdown().catch(() => {})));
  }

  saveStateSoon() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveState().catch(() => {});
    }, 250);
    this._saveTimer.unref?.();
  }

  async saveState() {
    // Serializado: saves concorrentes não renomeiam fora de ordem.
    const run = async () => {
      const file = join(this.config.stateDir, 'state.json');
      const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
      await writeFile(tmp, JSON.stringify(this.state), { mode: 0o600 });
      await rename(tmp, file);
    };
    this._saveChain = this._saveChain.then(run, run);
    return this._saveChain;
  }

  emit(type, data) {
    this.hub?.emit(type, data);
  }

  // ---------- sessões: índice ----------

  async refreshSessions({ force = false } = {}) {
    const now = nowMs();
    if (!force && now - this.lastScanAt < 1500) return;
    if (this._scanPromise) return this._scanPromise;
    this._scanPromise = (async () => {
      const scanned = await scanSessions(this.config.sessionDir);
      const byFile = new Map();
      for (const rec of scanned.values()) byFile.set(resolve(rec.file), rec);
      const next = new Map();

      for (const rec of scanned.values()) {
        const parent = rec.parentSessionFile ? byFile.get(resolve(rec.parentSessionFile)) : null;
        const prev = this.sessions.get(rec.id);
        next.set(rec.id, {
          kind: 'real',
          id: rec.id,
          file: rec.file,
          cwd: rec.cwd || this.config.defaultCwd,
          // Fork criado pela ponte é raiz no wire para sempre (rootForks
          // persiste), mesmo com parentSession no arquivo do Pi.
          parentID: this.state.rootForks[rec.id] ? null : (parent?.id ?? prev?.parentID ?? null),
          title: rec.name || this.state.titles[rec.id] || prev?.title || null,
          createdMs: rec.createdMs,
          updatedMs: Math.max(rec.updatedMs ?? 0, prev?.updatedMs ?? 0),
          model: rec.lastModel
            ? { id: rec.lastModel.modelId, providerID: rec.lastModel.provider, ...(rec.lastModel.thinkingLevel && rec.lastModel.thinkingLevel !== 'off' ? { variant: rec.lastModel.thinkingLevel } : {}) }
            : (this.state.pendingModel[rec.id] ?? prev?.model ?? null),
          cost: rec.costTotal ?? prev?.cost ?? null,
          record: rec,
          firstUserText: rec.firstUserText ?? '',
          searchText: rec.searchText ?? '',
        });
      }

      // Sessões criadas pela ponte cujo arquivo ainda não existe no disco.
      for (const [id, created] of Object.entries(this.state.created)) {
        if (next.has(id)) continue;
        next.set(id, {
          kind: 'real', id, file: null, cwd: created.cwd,
          parentID: created.parentID ?? null,
          title: this.state.titles[id] ?? created.title ?? null,
          createdMs: created.createdMs, updatedMs: created.updatedMs ?? created.createdMs,
          model: this.state.pendingModel[id] ?? null, cost: null,
          record: null, firstUserText: '', searchText: '',
        });
      }

      // Filhas virtuais de subagente reconstruídas dos toolResults persistidos.
      for (const session of [...next.values()]) {
        if (session.kind !== 'real' || !session.record) continue;
        for (const child of this.virtualChildrenFromRecord(session)) {
          if (this.state.deletedVirtual[child.id]) continue; // tombstone: delete não ressuscita
          const prev = this.sessions.get(child.id);
          // Ao vivo (processo ativo) o estado em memória é mais novo que o disco.
          if (prev?.kind === 'virtual' && this.active.has(session.id)) next.set(child.id, prev);
          else next.set(child.id, child);
        }
      }
      // Filhas virtuais ao vivo cuja pai ainda não persistiu o toolResult.
      for (const prev of this.sessions.values()) {
        if (prev.kind === 'virtual' && !this.state.deletedVirtual[prev.id] && !next.has(prev.id) && this.active.has(prev.parentID)) {
          next.set(prev.id, prev);
        }
      }

      // Reconciliação: filha virtual running/pending sem pai vivo é órfã
      // (processo morreu/abortou sem tool_execution_end): assenta como
      // error em vez de ficar busy/job/wait para sempre.
      for (const s of next.values()) {
        if (s.kind === 'virtual' && (s.status === 'running' || s.status === 'pending')
          && !this.active.has(s.parentID)) {
          s.status = 'error';
          s.errorMessage = s.errorMessage ?? 'Subagent process ended before finishing';
          s.endedAt = s.endedAt ?? s.updatedMs ?? nowMs();
          s.updatedMs = s.endedAt;
        }
      }

      this.sessions = next;
      this.lastScanAt = nowMs();
    })();
    try { await this._scanPromise; } finally { this._scanPromise = null; }
  }

  virtualChildId(parentID, toolCallId, index) {
    return `ses_sub_${shortHash(`${parentID}|${toolCallId}|${index}`)}`;
  }

  virtualChildrenFromRecord(parent) {
    const children = [];
    const entries = activeEntries(parent.record);
    // Argumentos das tool calls do pai: o pi-subagents redige a task no
    // resultado final ("[prompt redacted]"), mas a task real está aqui.
    const callArgs = new Map();
    for (const entry of entries) {
      const msg = entry.message;
      if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (block?.type === 'toolCall' && block.name === 'subagent' && block.id) {
          callArgs.set(block.id, isPlainObject(block.arguments) ? block.arguments : {});
        }
      }
    }
    for (const entry of entries) {
      const msg = entry.message;
      if (!msg || msg.role !== 'toolResult' || msg.toolName !== 'subagent') continue;
      const results = msg.details?.results;
      if (!Array.isArray(results)) continue;
      const args = callArgs.get(msg.toolCallId) ?? {};
      const tasks = Array.isArray(args.tasks) ? args.tasks
        : Array.isArray(args.chain) ? args.chain : [args];
      results.forEach((result, arrayIndex) => {
        const index = validChildIndex(result, arrayIndex);
        const child = this.virtualChildFromResult(parent, msg.toolCallId, index, result, msg.timestamp, tasks[index]?.task ?? args.task ?? '');
        children.push(child);
      });
    }
    return children;
  }

  virtualChildFromResult(parent, toolCallId, index, result, fallbackTs, fallbackTask = '', { partial = false } = {}) {
    const id = this.virtualChildId(parent.id, toolCallId, index);
    const prev = this.sessions.get(id);
    const norm = normalizeSubagentResult(result, fallbackTask || prev?.task || '', { partial });
    const startedAt = norm.startedAt ?? prev?.startedAt ?? fallbackTs ?? parent.updatedMs;
    const running = norm.status === 'running' || norm.status === 'pending';
    const endedAt = norm.endedAt ?? (running ? null : (fallbackTs ?? startedAt));
    const model = norm.model && norm.model.includes('/')
      ? { providerID: norm.model.split('/')[0], id: norm.model.split('/').slice(1).join('/') }
      : (prev?.model ?? null);
    return {
      kind: 'virtual',
      id,
      parentID: parent.id,
      cwd: norm.cwd || prev?.cwd || parent.cwd,
      agent: norm.agent,
      task: norm.task,
      title: this.state.titles[id] ?? subagentTitle(norm),
      status: norm.status,
      messages: norm.messages.length ? norm.messages : (prev?.messages ?? []),
      finalOutput: norm.finalOutput ?? prev?.finalOutput ?? null,
      toolCalls: norm.toolCalls.length ? norm.toolCalls : (prev?.toolCalls ?? []),
      recentTools: norm.recentTools,
      recentOutput: norm.recentOutput,
      sessionFile: norm.sessionFile ?? prev?.sessionFile ?? null,
      usage: norm.usage ?? prev?.usage ?? null,
      cost: norm.usage?.cost ?? prev?.cost ?? null,
      model,
      toolCallId, index,
      createdMs: startedAt,
      updatedMs: endedAt ?? nowMs(),
      startedAt, endedAt,
      errorMessage: norm.error ?? null,
      firstUserText: norm.task,
      searchText: `${norm.agent} ${norm.task}`,
    };
  }

  isBusy(sessionId) {
    const a = this.active.get(sessionId);
    if (a?.busy) return true;
    const s = this.sessions.get(sessionId);
    return s?.kind === 'virtual' && (s.status === 'running' || s.status === 'pending');
  }

  /**
   * Título exibido: nome da sessão se houver; senão derivado da primeira
   * mensagem do usuário (truncado) — sessão real sem nome não pode virar
   * "Sem título" na lista tendo conversa. Sem mensagem, sem título.
   */
  sessionTitle(session) {
    const named = typeof session.title === 'string' ? session.title.trim() : '';
    if (named) return named;
    const first = String(session.firstUserText ?? '').replace(/\s+/g, ' ').trim();
    return first ? truncate(first, 60) : null;
  }

  sessionPayload(session) {
    const a = this.active.get(session.id);
    return projectSession({
      id: session.id,
      cwd: session.cwd,
      title: this.sessionTitle(session) ?? undefined,
      createdMs: session.createdMs,
      updatedMs: session.updatedMs || session.createdMs || nowMs(),
      parentID: session.parentID ?? undefined,
      model: session.model ?? undefined,
      agent: this.state.agent[session.id] ?? (session.kind === 'virtual' ? session.agent : undefined),
      cost: session.cost ?? undefined,
      archivedMs: this.state.archived[session.id],
      busyMs: a?.busy ? a.busySince : undefined,
      idleMs: a?.idleMs ?? (session.kind === 'virtual' ? session.endedAt ?? undefined : undefined),
      viewedMs: this.state.viewed[session.id],
      revertMessageID: this.state.revert[session.id],
    });
  }

  async listSessions({ parentID, archived, search, limit, cursor }) {
    await this.refreshSessions();
    let filters = { parentID, archived, search };
    let offset = 0;
    if (cursor) {
      // Cursor é opaco, mas não é fronteira de confiança: valida tipos e
      // limites; cursor forjado/inválido cai para a primeira página com os
      // filtros da query, nunca 500 nem página silenciosamente errada.
      const decoded = decodeCursorSafe(cursor);
      if (decoded && isPlainObject(decoded.f)
        && Number.isInteger(decoded.o) && decoded.o >= 0 && decoded.o <= 1_000_000) {
        const str = (v) => (typeof v === 'string' && v.length <= 500 ? v : undefined);
        filters = {
          parentID: str(decoded.f.parentID),
          archived: ['true', 'false'].includes(decoded.f.archived) ? decoded.f.archived : undefined,
          search: str(decoded.f.search),
        };
        offset = decoded.o;
      }
    }
    let all = [...this.sessions.values()];
    if (filters.parentID === 'null') all = all.filter((s) => !s.parentID);
    else if (filters.parentID) all = all.filter((s) => s.parentID === filters.parentID);
    if (filters.archived === 'true') all = all.filter((s) => this.state.archived[s.id]);
    else if (filters.archived === 'false') all = all.filter((s) => !this.state.archived[s.id]);
    if (filters.search) {
      const q = filters.search.toLowerCase();
      all = all.filter((s) => `${s.title ?? ''} ${s.firstUserText ?? ''} ${s.searchText ?? ''}`.toLowerCase().includes(q));
    }
    all.sort((x, y) => (y.updatedMs - x.updatedMs) || (x.id < y.id ? -1 : 1));
    const page = all.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    return {
      data: page.map((s) => this.sessionPayload(s)),
      cursor: nextOffset < all.length ? { next: encodeCursorSafe({ f: filters, o: nextOffset }) } : undefined,
    };
  }

  async getSession(id) {
    await this.refreshSessions();
    const s = this.sessions.get(id);
    if (!s) throw new HttpError(404, 'NotFoundError', 'Session not found');
    return s;
  }

  // ---------- goal (pi-goal-x) ----------

  // Entries da branch ativa p/ ler o foco do goal. O scan tem throttle e
  // pode estar atrás do arquivo (entry de foco recém-appendada): stat
  // direto e, se mudou, relê só este arquivo (cache por mtime+tamanho).
  async _goalEntries(session) {
    if (!session.file) return session.record ? activeEntries(session.record) : [];
    try {
      const st = await stat(session.file);
      if (!st.isFile() || st.size > MAX_SESSION_FILE_BYTES) return [];
      // Arquivo gigante mudando a cada turno: reler/parsear tudo no
      // turn_end custa mais que o atraso do scan (<=1,5s) p/ ver o foco.
      if (st.size > 16 * 1024 * 1024 && session.record) {
        return activeEntries(session.record);
      }
      if (session.record?.file === session.file
        && session.record.mtimeMs === st.mtimeMs
        && session.record.fileSize === st.size) {
        return activeEntries(session.record);
      }
      const hit = this._goalFileCache.get(session.file);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.entries;
      const record = parseSessionText(await readFile(session.file, 'utf8'), session.file, st.mtimeMs);
      const entries = record ? activeEntries(record) : [];
      if (this._goalFileCache.size > 32) this._goalFileCache.clear();
      this._goalFileCache.set(session.file, { mtimeMs: st.mtimeMs, size: st.size, entries });
      return entries;
    } catch {
      return session.record ? activeEntries(session.record) : [];
    }
  }

  async _resolveGoal(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    await this.refreshSessions().catch(() => {});
    const session = this.sessions.get(sessionId);
    // Desconhecida/virtual: sem goal (o painel trata {} limpo, sem 404).
    if (!session || session.kind === 'virtual') return null;
    const entries = await this._goalEntries(session);
    return resolveGoalForSession({ entries, cwd: session.cwd }).catch(() => null);
  }

  /**
   * Goal wire da sessão ou null. Só lê: quem atualiza o baseline do SSE
   * é checkGoalChanged. Se o goal/get gravasse o baseline, um cliente
   * lendo o goal novo suprimiria o goal.changed dos outros clientes.
   */
  async goalForSession(sessionId) {
    return this._resolveGoal(sessionId).catch(() => null);
  }

  _setGoalBaseline(sessionId, json) {
    this._goalCache.delete(sessionId); // reinsere no fim: evict é do mais velho
    this._goalCache.set(sessionId, json);
    while (this._goalCache.size > MAX_GOAL_CACHE_SESSIONS) {
      this._goalCache.delete(this._goalCache.keys().next().value);
    }
  }

  /** Recheca e emite rpc.opencode.goal.changed só se mudou. */
  async checkGoalChanged(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return;
    if (this._goalChecking.has(sessionId)) {
      this._goalRecheckPending.add(sessionId);
      return;
    }
    this._goalChecking.add(sessionId);
    try {
      do {
        this._goalRecheckPending.delete(sessionId);
        const goal = await this._resolveGoal(sessionId).catch(() => null);
        const session = this.sessions.get(sessionId);
        if (!session || session.kind === 'virtual') {
          // Desconhecida/virtual nunca entra no baseline. Se já tinha
          // baseline (sessão sumiu), avisa o null uma vez e evicta.
          if (this._goalCache.has(sessionId) && this._goalCache.get(sessionId) !== 'null') {
            this.emit('rpc.opencode.goal.changed', { sessionID: sessionId, goal: null });
          }
          this._goalCache.delete(sessionId);
          continue;
        }
        const json = JSON.stringify(goal);
        if ((this._goalCache.get(sessionId) ?? 'null') !== json) {
          this._setGoalBaseline(sessionId, json);
          this.emit('rpc.opencode.goal.changed', { sessionID: sessionId, goal });
        } else if (!this._goalCache.has(sessionId)) {
          // Baseline inicial sem evento (sem goal e nunca visto).
          this._setGoalBaseline(sessionId, json);
        }
      } while (this._goalRecheckPending.has(sessionId));
    } finally {
      this._goalChecking.delete(sessionId);
      this._goalRecheckPending.delete(sessionId);
    }
  }

  // Comando de goal é assíncrono no Pi (confirm do clear, escrita do
  // arquivo): recheca em 1s e 3s em vez de polling contínuo. Coalescido
  // por sessão: reagendar substitui os timers pendentes (o recheck mais
  // recente cobre os anteriores) em vez de acumular timer por chamada.
  scheduleGoalRecheck(sessionId, delays = [1000, 3000]) {
    if (typeof sessionId !== 'string' || !sessionId) return;
    const previous = this._goalTimers.get(sessionId);
    if (previous) for (const timer of previous) clearTimeout(timer);
    const timers = new Set();
    for (const delay of delays) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!timers.size && this._goalTimers.get(sessionId) === timers) {
          this._goalTimers.delete(sessionId);
        }
        this.checkGoalChanged(sessionId).catch(() => {});
      }, delay);
      timer.unref?.();
      timers.add(timer);
    }
    this._goalTimers.set(sessionId, timers);
  }

  activeMap() {
    const out = {};
    for (const [id, a] of this.active) if (a.busy) out[id] = { type: 'busy' };
    for (const s of this.sessions.values()) {
      if (s.kind === 'virtual' && (s.status === 'running' || s.status === 'pending')) out[s.id] = { type: 'busy' };
    }
    return out;
  }

  projects() {
    const byDir = new Map();
    for (const s of this.sessions.values()) {
      if (typeof s.cwd !== 'string' || !s.cwd) continue;
      const prev = byDir.get(s.cwd);
      if (!prev || s.updatedMs > prev.updatedMs) byDir.set(s.cwd, s);
    }
    if (!byDir.has(this.config.defaultCwd)) {
      byDir.set(this.config.defaultCwd, { cwd: this.config.defaultCwd, updatedMs: 0 });
    }
    return [...byDir.values()]
      .sort((a, b) => b.updatedMs - a.updatedMs)
      .map((s) => ({ id: `prj_${shortHash(s.cwd)}`, canonical: s.cwd, name: basename(s.cwd) || s.cwd }));
  }

  // ---------- processo Pi por sessão ----------

  agentDefinitions(cwd) {
    // Síncrono de propósito (cacheado pelo chamador quando importa):
    // bundled < user < project. Leitura real é assíncrona em listAgents().
    return this._agentDefsCache?.get(cwd) ?? [];
  }

  async listAgents(cwd = this.config.defaultCwd) {
    const dirs = [
      { dir: join(dirname(this.config.extensionPath), 'agents'), source: 'bundled', mode: 'subagent' },
      { dir: join(this.config.agentDir, 'agents'), source: 'user', mode: 'subagent' },
      { dir: join(cwd, '.pi', 'agents'), source: 'project', mode: 'subagent' },
    ];
    const byName = new Map();
    for (const { dir, source } of dirs) {
      let files = [];
      try { files = await readdir(dir); } catch { continue; }
      for (const file of files.filter((f) => f.endsWith('.md')).sort()) {
        try {
          const text = await readFile(join(dir, file), 'utf8');
          const def = parseAgentMarkdown(text, basename(file, '.md'));
          if (def) byName.set(def.name, { ...def, source, path: join(dir, file) });
        } catch { /* agente ilegível é ignorado */ }
      }
    }
    const agents = [...byName.values()];
    this._agentDefsCache ??= new Map();
    this._agentDefsCache.set(cwd, agents);
    return agents;
  }

  // Args/env comuns a todo processo Pi (sessão, catálogo, generate):
  // mesma extensão, mesmas extras, mesmo approve, mesmo agent dir.
  // Package pi-subagents instalado registra a mesma tool "subagent" da
  // extensão embutida; carregar as duas mata o Pi na subida (exit 1).
  // Nesse caso a embutida sai e vale o package do usuário.
  userHasSubagentsPackage() {
    try {
      const raw = readFileSync(join(this.config.agentDir, 'settings.json'), 'utf8');
      const packages = JSON.parse(raw)?.packages;
      if (!Array.isArray(packages)) return false;
      return packages.some((p) => {
        const source = typeof p === 'string' ? p : p?.source;
        return typeof source === 'string' && /(^|[/:])pi-subagents(@|$)/.test(source);
      });
    } catch {
      return false;
    }
  }

  commonPiArgs() {
    const args = [];
    if (this.config.extensionPath && existsSync(this.config.extensionPath)) {
      if (this.userHasSubagentsPackage()) {
        if (!this._subagentSkipLogged) {
          this._subagentSkipLogged = true;
          this.log('subagent-extension-skipped', { reason: 'pi-subagents package instalado' });
        }
      } else {
        args.push('--extension', this.config.extensionPath);
      }
    }
    for (const ext of this.config.extraExtensions ?? []) args.push('--extension', ext);
    if (this.config.approve === true) args.push('--approve');
    else if (this.config.approve === false) args.push('--no-approve');
    return args;
  }

  piEnv() {
    return {
      ...(this.config.agentDir ? { PI_CODING_AGENT_DIR: this.config.agentDir } : {}),
      PI_CODING_AGENT_SESSION_DIR: this.config.sessionDir,
    };
  }

  async ensureProcess(session) {
    const existing = this.active.get(session.id);
    if (existing?.proc.alive) { existing.lastUsedAt = nowMs(); return existing; }
    // Dedupe de spawn: prompts concorrentes numa sessão idle (com agente
    // selecionado há awaits antes do active.set) compartilham 1 processo.
    const inflight = this._spawning.get(session.id);
    if (inflight) return inflight;
    const promise = this.ensureProcessInner(session);
    this._spawning.set(session.id, promise);
    try { return await promise; } finally {
      if (this._spawning.get(session.id) === promise) this._spawning.delete(session.id);
    }
  }

  async ensureProcessInner(session) {
    const existing = this.active.get(session.id);
    if (existing?.proc.alive) { existing.lastUsedAt = nowMs(); return existing; }
    if (existing) this.active.delete(session.id);

    const args = ['--mode', 'rpc'];
    if (session.file && existsSync(session.file)) args.push('--session', session.file);
    else args.push('--session-id', session.id);
    args.push('--session-dir', this.config.sessionDir);
    if (this.config.agentDir) args.push('--agent-dir', this.config.agentDir);
    args.push(...this.commonPiArgs());
    const pendingModel = this.state.pendingModel[session.id];
    if (pendingModel?.id && pendingModel?.providerID && !session.file) {
      args.push('--model', `${pendingModel.providerID}/${pendingModel.id}`);
      if (pendingModel.variant) args.push('--thinking', pendingModel.variant);
    }
    const agentName = this.state.agent[session.id];
    if (agentName && agentName !== 'pi') {
      const defs = await this.listAgents(session.cwd);
      const def = defs.find((d) => d.name === agentName);
      if (def?.body) {
        const promptFile = join(this.config.tmpDir, `agent-${shortHash(session.id + agentName)}.md`);
        await writeFile(promptFile, def.body, { mode: 0o600 });
        args.push('--append-system-prompt', promptFile);
      }
    }

    if (this._deletedSessions.has(session.id)) {
      throw new HttpError(404, 'NotFoundError', 'Session not found');
    }
    const proc = new PiProcess({
      bin: this.config.piBin,
      args,
      cwd: existsSync(session.cwd) ? session.cwd : this.config.defaultCwd,
      env: this.piEnv(),
    });
    const active = {
      sessionId: session.id, proc, busy: false, busySince: null, idleMs: null, executionStarted: false,
      // Dono do busy otimista (admissão que saiu do idle) e busy já
      // transferido p/ prompt pendente na inbox: ver _maybeReleaseBusy.
      optimisticOwnerId: null, busyHeldByInbox: false,
      inbox: [], current: null, toolCalls: new Map(), lastStopReason: null,
      // Mensagens assistant/toolResult já anunciadas via SSE neste processo,
      // p/ o transcript REST nunca ficar atrás do ao vivo (scan do arquivo
      // tem throttle/cache e o app relê ~200ms após cada step.ended; sem
      // isto a linha de texto intermediário já encerrada some na
      // reconciliação e só ficam os grupos de ferramentas).
      liveAssistant: [], liveToolResults: new Map(),
      lastError: null, waiters: [], pendingCompact: false, pendingMove: null,
      nextAssistantIndex: this.transcriptMeta(session).filter((m) => m.role === 'assistant').length,
      lastUsedAt: nowMs(),
    };
    this.active.set(session.id, active);
    proc.on('event', (record) => this.onPiEvent(session, active, record));
    proc.on('extension-ui', (record) => this.onExtensionUi(session, active, record));
    proc.on('exit', ({ code, signal }) => {
      this.log('pi-exit', {
        session: session.id, code, signal,
        stderr: proc.stderrTail().slice(-5).join(' | ').slice(0, 500) || undefined,
      });
      if (this.active.get(session.id) === active) this.active.delete(session.id);
      const wasBusy = active.busy;
      active.busy = false;
      this.expirePendingForSession(session.id, 'cancelled');
      // Filhas virtuais em andamento assentam: pai morto não as conclui.
      for (const s of this.sessions.values()) {
        if (s.kind === 'virtual' && s.parentID === session.id
          && (s.status === 'running' || s.status === 'pending')) {
          s.status = 'error';
          s.errorMessage = s.errorMessage ?? 'Subagent process ended before finishing';
          s.endedAt = nowMs();
          s.updatedMs = s.endedAt;
          this.emit('session.message.content.updated', { sessionID: s.id });
        }
      }
      if (wasBusy) {
        this.emit('session.execution.failed', { sessionID: session.id });
        this.resolveWaiters(active);
      }
    });
    proc.start();
    // Estado inicial (modelo/sessão reais) sem bloquear quem chamou demais:
    try {
      const state = await proc.command('get_state', {}, { timeoutMs: 20_000 });
      if (state?.sessionFile) session.file = state.sessionFile;
      if (state?.model?.id && state.model.id !== 'unknown') {
        session.model = {
          id: state.model.id, providerID: state.model.provider,
          ...(state.thinkingLevel && state.thinkingLevel !== 'off' ? { variant: state.thinkingLevel } : {}),
        };
      }
      if (state?.sessionName) session.title = state.sessionName;
      if (pendingModel && session.file) {
        // Sessão retomada: aplica modelo pendente escolhido com processo parado.
        await proc.command('set_model', { provider: pendingModel.providerID, modelId: pendingModel.id }, { timeoutMs: 20_000 }).catch(() => {});
        if (pendingModel.variant) {
          await proc.command('set_thinking_level', { level: pendingModel.variant }, { timeoutMs: 10_000 }).catch(() => {});
        }
        delete this.state.pendingModel[session.id];
        this.saveStateSoon();
      }
    } catch (err) {
      this.log('pi-state-failed', { session: session.id, error: String(err?.code ?? err?.name ?? 'error') });
    }
    return active;
  }

  async stopProcess(sessionId, { onlyIfIdle = false, expected = null } = {}) {
    const a = this.active.get(sessionId);
    if (!a) return false;
    // Reconferência atômica: quem filtrou "ocioso" pode ter perdido a corrida
    // para um prompt que começou no meio (install de package leva minutos).
    if (expected && a !== expected) return false;
    if (onlyIfIdle && a.busy) return false;
    this.active.delete(sessionId);
    await a.proc.shutdown().catch(() => {});
    return true;
  }

  resolveWaiters(active) {
    const waiters = active.waiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  // Derruba o busy otimista (pré-agent_start) só quando nada mais pode
  // iniciar execução: prompt pendente na inbox ainda sem agent_start
  // segura busy e waiters (idle transitório faria o próximo prompt
  // sair como prompt em vez de steer/follow_up e o wait resolver
  // cedo). Nesse caso o dono transfere p/ a inbox (busyHeldByInbox):
  // quando o último item bloqueante assenta/cancela sem agent_start
  // (blockerRemoved), o busy cai aqui; se o prompt roda, agent_start/
  // agent_settled assumem. Dono diferente do que assenta = outra
  // admissão ainda pode iniciar, não mexe.
  _maybeReleaseBusy(active, { ownerId = null, blockerRemoved = false } = {}) {
    if (!active.busy || active.executionStarted) return false;
    if (active.inbox.some((i) => i.type === 'user')) {
      if (ownerId && active.optimisticOwnerId === ownerId) {
        active.optimisticOwnerId = null;
        active.busyHeldByInbox = true;
      }
      return false;
    }
    const isOwner = Boolean(ownerId) && active.optimisticOwnerId === ownerId;
    const transferred = blockerRemoved && active.busyHeldByInbox && !active.optimisticOwnerId;
    if (!isOwner && !transferred) return false;
    active.optimisticOwnerId = null;
    active.busyHeldByInbox = false;
    active.busy = false;
    active.idleMs = nowMs();
    this.resolveWaiters(active);
    return true;
  }

  // ---------- IDs de mensagem determinísticos ----------

  // ID por (sessão, papel, índice entre mensagens daquele papel na branch
  // ativa): o streaming sabe o índice do assistente ao começar e o REST
  // recalcula o mesmo índice da ordem cronológica — casa SSE x REST sem
  // depender de timestamp (parcial e final podem diferir em ms).
  wireMessageId(sessionId, role, indexAmongRole = 0) {
    return `msg_${shortHash(`${sessionId}|${role}|${indexAmongRole}`)}`;
  }

  // Meta alinhada à projeção: quais entries viram mensagem, em ordem.
  transcriptMeta(session) {
    if (session.kind === 'virtual') {
      return session.messages.map((m, i) => ({
        role: m.role, timestamp: m.timestamp ?? session.createdMs + i, index: i,
      })).filter((m) => ['user', 'assistant', 'bashExecution', 'custom', 'compactionSummary', 'branchSummary'].includes(m.role)
        && !(m.role === 'custom' && m.display === false));
    }
    if (!session.record) return [];
    const meta = [];
    for (const entry of activeEntries(session.record)) {
      if (entry.type === 'message' && entry.message) {
        const role = entry.message.role;
        if (role === 'system' || role === 'toolResult') continue;
        if (role === 'custom' && entry.message.display === false) continue;
        meta.push({ role, timestamp: entry.message.timestamp ?? Date.parse(entry.timestamp) ?? 0, entryId: entry.id });
      } else if (entry.type === 'compaction') {
        meta.push({ role: 'compaction', timestamp: Date.parse(entry.timestamp) ?? 0, entryId: entry.id });
      } else if (entry.type === 'model_change') {
        meta.push({ role: 'model_change', timestamp: Date.parse(entry.timestamp) ?? 0, entryId: entry.id });
      } else if (entry.type === 'custom_message' && entry.display !== false) {
        meta.push({ role: 'custom', timestamp: Date.parse(entry.timestamp) ?? 0, entryId: entry.id });
      } else if (entry.type === 'branch_summary') {
        meta.push({ role: 'branchSummary', timestamp: Date.parse(entry.timestamp) ?? 0, entryId: entry.id });
      }
    }
    return meta;
  }

  admittedFor(sessionId) {
    return this.state.admitted[sessionId] ?? {};
  }

  // Casa prompts admitidos (id do cliente) com user entries persistidas,
  // em ordem, pelo texto enviado ao Pi. Retorna Map entryIndex(meta) -> admittedId
  // e o conjunto de admitidos ainda sem entry (sintetizáveis no transcript).
  matchAdmitted(session, meta) {
    const admitted = Object.entries(this.admittedFor(session.id))
      .map(([id, rec]) => ({ id, ...rec }))
      // Comando de extensão já handled nunca vira entry user no Pi:
      // fora do matching p/ não roubar uma entry real de mesmo texto.
      .filter((rec) => !rec.handledExtension)
      .sort((a, b) => a.at - b.at);
    const byMetaIndex = new Map();
    const used = new Set();
    if (session.record) {
      const userTexts = [];
      for (const entry of activeEntries(session.record)) {
        if (entry.type === 'message' && entry.message?.role === 'user') {
          userTexts.push(textOfContent(entry.message.content));
        }
      }
      let userOrdinal = -1;
      meta.forEach((m, i) => {
        if (m.role !== 'user') return;
        userOrdinal += 1;
        const text = userTexts[userOrdinal] ?? '';
        const hit = admitted.find((a) => !used.has(a.id) && (a.piText === text || a.text === text));
        if (hit) { used.add(hit.id); byMetaIndex.set(i, hit); }
      });
    }
    const unmatched = admitted.filter((a) => !used.has(a.id));
    return { byMetaIndex, unmatched };
  }

  async transcript(session) {
    // Com processo vivo, o arquivo pode ter acabado de ganhar entries:
    // scan forçado p/ o REST não ficar atrás do SSE — mas só se o arquivo
    // DESTA sessão mudou (mtime+tamanho); scan completo é readdir+stat de
    // todas as sessões e o app relê o transcript a cada step encerrado.
    let force = this.active.has(session.id);
    const known = this.sessions.get(session.id);
    if (force && known?.record?.file) {
      try {
        const st = await stat(known.record.file);
        if (st.mtimeMs === known.record.mtimeMs && st.size === known.record.fileSize) force = false;
      } catch { /* arquivo sumiu: scan completo decide */ }
    }
    await this.refreshSessions({ force });
    const fresh = this.sessions.get(session.id) ?? session;
    const meta = this.transcriptMeta(fresh);
    const { byMetaIndex, unmatched } = this.matchAdmitted(fresh, meta);
    const promptMeta = new Map();
    for (const rec of Object.values(this.admittedFor(fresh.id))) {
      if (rec.metadata || rec.files) promptMeta.set(rec.id ?? '', rec);
    }
    for (const [id, rec] of Object.entries(this.admittedFor(fresh.id))) {
      promptMeta.set(id, { metadata: rec.metadata, files: rec.readFiles, text: rec.text });
    }

    let messages;
    if (fresh.kind === 'virtual') {
      messages = null;
      // Filho com arquivo de sessão próprio (pi-subagents): transcript
      // real do disco, ao vivo e após restart.
      if (fresh.sessionFile && existsSync(fresh.sessionFile)) {
        try {
          // Parse cacheado por mtime+tamanho: o app relê o transcript do
          // filho a cada content.updated durante o run do subagente.
          const st = await stat(fresh.sessionFile);
          if (!st.isFile() || st.size > MAX_SESSION_FILE_BYTES) throw new Error('sessionFile inválido');
          const hit = this._childFileCache.get(fresh.sessionFile);
          let record;
          if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
            record = hit.record;
          } else {
            const text = await readFile(fresh.sessionFile, 'utf8');
            record = parseSessionText(text, fresh.sessionFile);
            if (this._childFileCache.size > 64) this._childFileCache.clear();
            this._childFileCache.set(fresh.sessionFile, { mtimeMs: st.mtimeMs, size: st.size, record });
          }
          if (record) {
            const projected = projectMessages(activeEntries(record), {
              sessionID: fresh.id,
              busy: fresh.status === 'running' || fresh.status === 'pending',
            });
            if (projected.length) messages = projected;
          }
        } catch { /* cai p/ projeção dos details */ }
      }
      messages ??= projectSubagentMessages(
        {
          agent: fresh.agent, task: fresh.task, messages: fresh.messages, status: fresh.status,
          finalOutput: fresh.finalOutput, toolCalls: fresh.toolCalls,
          progress: { recentTools: (fresh.recentTools ?? []).map((t) => ({ tool: t, args: '' })), recentOutput: fresh.recentOutput ?? [] },
          error: fresh.errorMessage,
        },
        { sessionID: fresh.id },
      );
    } else if (fresh.record) {
      const a = this.active.get(fresh.id);
      messages = projectMessages(activeEntries(fresh.record), {
        sessionID: fresh.id,
        promptMeta,
        busy: !!a?.busy,
        idle: !a?.busy,
        toolMeta: this.toolMetaFor(fresh),
      });
    } else {
      messages = [];
    }

    // IDs determinísticos (casam SSE x REST) + id do cliente no user admitido.
    const occurrence = new Map();
    messages = messages.map((msg, i) => {
      const m = meta[i];
      const admitted = byMetaIndex.get(i);
      if (admitted) return { ...msg, id: admitted.id, text: admitted.text, ...(admitted.metadata ? { metadata: admitted.metadata } : {}), ...(admitted.readFiles ? { files: admitted.readFiles } : {}) };
      if (!m) return msg;
      const occ = occurrence.get(m.role) ?? 0;
      occurrence.set(m.role, occ + 1);
      return { ...msg, id: this.wireMessageId(fresh.id, m.role, occ) };
    });

    // Mensagens assistant anunciadas via SSE que o arquivo ainda não
    // reflete (scan atrasado): entram projetadas com o MESMO wireId do
    // ao vivo, na ordem; quando o arquivo alcança, a cópia ao vivo é
    // podada. Sem isto, texto intermediário (antes de tool calls) some
    // na reconciliação do app e só restam os grupos de ferramentas.
    const liveActive = this.active.get(fresh.id);
    if (liveActive?.liveAssistant?.length) {
      const present = new Set(messages.map((m) => m.id));
      liveActive.liveAssistant = liveActive.liveAssistant.filter((m) => !present.has(m.wireId));
      for (const live of liveActive.liveAssistant) {
        const entries = [{ type: 'message', message: live.message }];
        for (const block of Array.isArray(live.message.content) ? live.message.content : []) {
          const result = block?.type === 'toolCall'
            ? liveActive.liveToolResults.get(block.id)
            : null;
          if (result) entries.push({ type: 'message', message: result });
        }
        const [projected] = projectMessages(entries, {
          sessionID: fresh.id,
          busy: !!liveActive.busy,
          idle: !liveActive.busy,
          toolMeta: this.toolMetaFor(fresh),
        });
        if (projected) messages.push({ ...projected, id: live.wireId });
      }
    }

    // Prompt admitido ainda não persistido: visível já (read-back do app).
    const active = this.active.get(fresh.id);
    const inInbox = new Set((active?.inbox ?? []).map((i) => i.id));
    for (const rec of unmatched) {
      if (inInbox.has(rec.id)) continue; // aparece na inbox, não duplicar
      // Comando de extensão (catálogo confirmou a fonte) não é mensagem
      // do usuário: nem pendente (confirm aberto) nem handled vira
      // bolha sintética. O registro fica p/ idempotência do id.
      if (rec.extensionCommand) continue;
      messages.push({
        id: rec.id, type: 'user', text: rec.text,
        ...(rec.metadata ? { metadata: rec.metadata } : {}),
        ...(rec.readFiles ? { files: rec.readFiles } : {}),
      });
    }

    // Notices (notify/extension_error) como synthetic.
    for (const notice of this.state.notices[fresh.id] ?? []) {
      messages.push({ id: notice.id, type: 'synthetic', description: notice.text, metadata: { source: notice.source ?? 'pi' } });
    }
    return messages;
  }

  toolMetaFor(session) {
    const map = new Map();
    for (const s of this.sessions.values()) {
      if (s.kind === 'virtual' && s.parentID === session.id) {
        const prev = map.get(s.toolCallId);
        if (!prev || s.index === 0) {
          map.set(s.toolCallId, { childSessionID: s.id, agent: s.agent, task: s.task, status: s.status });
        }
      }
    }
    return map;
  }

  // ---------- criação / mutações de sessão ----------

  async createSession({ id, directory }) {
    await this.refreshSessions();
    if (directory !== undefined && directory !== null && typeof directory !== 'string') {
      throw new HttpError(400, 'InvalidRequestError', 'location.directory must be a string');
    }
    const cwd = directory || this.config.defaultCwd;
    if (id && !/^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$|^[A-Za-z0-9]$/.test(id)) {
      throw new HttpError(400, 'InvalidRequestError', 'Session id has invalid characters');
    }
    if (id && this.sessions.has(id)) return this.sessions.get(id);
    const sessionId = id || randomUUID();
    this._deletedSessions.delete(sessionId);
    const createdMs = nowMs();
    this.state.created[sessionId] = { cwd, createdMs, updatedMs: createdMs };
    this.saveStateSoon();
    const session = {
      kind: 'real', id: sessionId, file: null, cwd, parentID: null, title: null,
      createdMs, updatedMs: createdMs, model: null, cost: null, record: null,
      firstUserText: '', searchText: '',
    };
    this.sessions.set(sessionId, session);
    this.emit('session.created', { sessionID: sessionId, location: { directory: cwd } });
    return session;
  }

  async renameSession(session, title) {
    let finalTitle = String(title ?? '').trim();
    if (!finalTitle) {
      finalTitle = truncate((session.firstUserText || 'Pi session').replace(/\s+/g, ' '), 60) || 'Pi session';
    }
    session.title = finalTitle;
    this.state.titles[session.id] = finalTitle;
    this.saveStateSoon();
    const a = this.active.get(session.id);
    if (a?.proc.alive && session.kind === 'real') {
      await a.proc.command('set_session_name', { name: finalTitle }, { timeoutMs: 10_000 }).catch(() => {});
    } else if (session.kind === 'real' && session.file && existsSync(session.file)) {
      await this.appendEntry(session, { type: 'session_info', name: finalTitle }).catch(() => {});
    }
    this.emit('session.renamed', { sessionID: session.id, title: finalTitle });
    return finalTitle;
  }

  async appendEntry(session, entry) {
    // Append manual só com processo parado (senão o Pi é o dono do arquivo).
    const text = await readFile(session.file, 'utf8');
    const lines = text.trim().split('\n');
    let lastId = null;
    for (let i = lines.length - 1; i >= 1; i -= 1) {
      try { lastId = JSON.parse(lines[i]).id ?? null; if (lastId) break; } catch { /* continua */ }
    }
    const full = {
      ...entry,
      id: randomId('').replace(/^_/, '').slice(0, 8).padEnd(8, '0'),
      parentId: lastId,
      timestamp: new Date().toISOString(),
    };
    // Arquivo sem \n final: não colar a entry na última linha do usuário.
    const prefix = text.length && !text.endsWith('\n') ? '\n' : '';
    await appendFile(session.file, `${prefix}${JSON.stringify(full)}\n`);
    session.updatedMs = nowMs();
    this.lastScanAt = 0;
    return full;
  }

  setArchived(session, archived) {
    if (archived) this.state.archived[session.id] = nowMs();
    else delete this.state.archived[session.id];
    this.saveStateSoon();
    this.emit(archived ? 'session.archived' : 'session.unarchived', { sessionID: session.id });
  }

  async deleteSession(session) {
    this._deletedSessions.add(session.id);
    const spawning = this._spawning.get(session.id);
    if (spawning) await spawning.catch(() => {});
    await this.stopProcess(session.id);
    if (session.kind === 'real' && session.file) {
      await rm(session.file, { force: true }).catch(() => {});
    }
    if (session.kind === 'virtual') {
      // Tombstone persistido: a filha é reconstruível do toolResult do pai,
      // então sem isto o delete ressuscitaria no próximo refresh/restart.
      this.state.deletedVirtual[session.id] = nowMs();
    }
    delete this.state.created[session.id];
    delete this.state.archived[session.id];
    delete this.state.admitted[session.id];
    delete this.state.titles[session.id];
    delete this.state.rootForks[session.id];
    delete this.state.agent[session.id];
    delete this.state.viewed[session.id];
    delete this.state.revert[session.id];
    delete this.state.notices[session.id];
    delete this.state.pendingModel[session.id];
    this.saveStateSoon();
    this.sessions.delete(session.id);
    for (const s of [...this.sessions.values()]) {
      if (s.kind === 'virtual' && s.parentID === session.id) this.sessions.delete(s.id);
    }
    this.emit('session.deleted', { sessionID: session.id });
  }

  async forkSession(session) {
    if (session.kind === 'virtual') {
      throw new HttpError(400, 'CommandExecutionError', 'Subagent sessions cannot be forked');
    }
    const newId = randomUUID();
    const createdMs = nowMs();
    if (session.file && existsSync(session.file)) {
      const text = await readFile(session.file, 'utf8');
      const lines = text.split('\n');
      const header = JSON.parse(lines[0]);
      header.id = newId;
      header.timestamp = new Date(createdMs).toISOString();
      header.parentSession = session.file;
      lines[0] = JSON.stringify(header);
      const dir = join(this.config.sessionDir, encodeSessionDirName(session.cwd));
      await mkdir(dir, { recursive: true });
      const stamp = new Date(createdMs).toISOString().replace(/[:.]/g, '-');
      const file = join(dir, `${stamp}_${newId}.jsonl`);
      await writeFile(file, lines.join('\n'), { mode: 0o600 });
    } else {
      this.state.created[newId] = { cwd: session.cwd, createdMs, updatedMs: createdMs, title: session.title ?? undefined };
    }
    if (session.title) this.state.titles[newId] = session.title;
    this.state.rootForks[newId] = nowMs(); // fork é raiz no wire, persistido
    this.saveStateSoon();
    this.lastScanAt = 0;
    await this.refreshSessions({ force: true });
    const forked = this.sessions.get(newId) ?? {
      kind: 'real', id: newId, file: null, cwd: session.cwd, parentID: null,
      title: session.title, createdMs, updatedMs: createdMs, model: session.model,
      cost: null, record: null, firstUserText: session.firstUserText, searchText: '',
    };
    forked.parentID = null; // fork é raiz no wire, mesmo com parentSession no arquivo
    this.sessions.set(newId, forked);
    this.emit('session.forked', { sessionID: newId, parentID: session.id });
    return forked;
  }

  async moveSession(session, directory) {
    if (!directory || typeof directory !== 'string') {
      throw new HttpError(400, 'InvalidRequestError', 'directory is required');
    }
    const a = this.active.get(session.id);
    session.cwd = directory;
    if (this.state.created[session.id]) this.state.created[session.id].cwd = directory;
    this.saveStateSoon();
    const apply = async () => {
      await this.stopProcess(session.id);
      if (session.kind === 'real' && session.file && existsSync(session.file)) {
        const text = await readFile(session.file, 'utf8');
        const lines = text.split('\n');
        const header = JSON.parse(lines[0]);
        header.cwd = directory;
        lines[0] = JSON.stringify(header);
        const dir = join(this.config.sessionDir, encodeSessionDirName(directory));
        await mkdir(dir, { recursive: true });
        const file = join(dir, basename(session.file));
        await writeFile(file, lines.join('\n'), { mode: 0o600 });
        if (resolve(file) !== resolve(session.file)) await rm(session.file, { force: true }).catch(() => {});
        session.file = file;
      }
      this.lastScanAt = 0;
    };
    if (a?.busy) a.pendingMove = apply;
    else await apply();
    this.emit('session.moved', { sessionID: session.id, location: { directory } });
  }

  async switchModel(session, model) {
    if (typeof model?.id !== 'string' || !model.id
      || typeof model?.providerID !== 'string' || !model.providerID) {
      throw new HttpError(400, 'InvalidRequestError', 'model.id and model.providerID are required strings');
    }
    if (model.variant !== undefined && !THINKING_LEVELS.includes(model.variant)) {
      throw new HttpError(400, 'InvalidRequestError', `Unknown thinking variant: ${model.variant}`);
    }
    const variant = model.variant;
    const nextModel = { id: model.id, providerID: model.providerID, ...(variant && variant !== 'off' ? { variant } : {}) };
    const a = this.active.get(session.id);
    if (a?.proc.alive) {
      // Só muda o estado depois que o Pi aceita: rejeição não mente modelo.
      await a.proc.command('set_model', { provider: model.providerID, modelId: model.id }, { timeoutMs: 20_000 })
        .catch((err) => { throw new HttpError(400, 'CommandExecutionError', `Pi rejected the model: ${err?.piError ?? err?.message ?? err}`); });
      let thinkingApplied = true;
      if (variant) {
        thinkingApplied = await a.proc.command('set_thinking_level', { level: variant }, { timeoutMs: 10_000 })
          .then(() => true).catch(() => false);
      }
      // Variant recusada não é anunciada como aplicada.
      session.model = thinkingApplied ? nextModel : { id: model.id, providerID: model.providerID };
      delete this.state.pendingModel[session.id];
    } else {
      session.model = nextModel;
      this.state.pendingModel[session.id] = session.model;
      if (session.kind === 'real' && session.file && existsSync(session.file)) {
        await this.appendEntry(session, { type: 'model_change', provider: model.providerID, modelId: model.id }).catch(() => {});
        if (variant) await this.appendEntry(session, { type: 'thinking_level_change', thinkingLevel: variant }).catch(() => {});
      }
    }
    this.saveStateSoon();
    // Modelo trocado: catálogo expira (SWR devolve o atual e refresca em
    // background; default/state podem ter mudado no Pi).
    for (const entry of this.catalogCache.values()) entry.at = 0;
    this.emit('session.model.selected', { sessionID: session.id });
    this.emit('model.updated', {});
  }

  async switchAgent(session, agent) {
    if (!agent || typeof agent !== 'string') throw new HttpError(400, 'InvalidRequestError', 'agent is required');
    if (agent !== 'pi') {
      const defs = await this.listAgents(session.cwd);
      if (!defs.some((d) => d.name === agent)) {
        throw new HttpError(400, 'CommandExecutionError', `Unknown agent "${agent}" in Pi`);
      }
    }
    this.state.agent[session.id] = agent;
    this.saveStateSoon();
    const a = this.active.get(session.id);
    if (a && !a.busy) await this.stopProcess(session.id); // próximo spawn aplica o system prompt
    else if (a?.busy) a.pendingAgentRestart = true; // aplica no próximo prompt, sem matar o turno
    this.emit('session.agent.selected', { sessionID: session.id });
  }

  // ---------- prompt / inbox ----------

  async storeMedia(buffer, mime, name) {
    const hash = sha256Hex(buffer);
    const dir = join(this.config.stateDir, 'media');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, hash), buffer, { mode: 0o600 });
    await writeFile(join(dir, `${hash}.json`), JSON.stringify({ mime, name: name ?? null }), { mode: 0o600 });
    return hash;
  }

  async readMedia(hash) {
    if (!/^[0-9a-f]{64}$/.test(hash)) return null;
    try {
      const data = await readFile(join(this.config.stateDir, 'media', hash));
      let meta = {};
      try { meta = JSON.parse(await readFile(join(this.config.stateDir, 'media', `${hash}.json`), 'utf8')); } catch { /* sem meta */ }
      return { data, mime: meta.mime ?? 'application/octet-stream', name: meta.name ?? null };
    } catch { return null; }
  }

  async preparePrompt(session, body) {
    if (body.files !== undefined && !Array.isArray(body.files)) {
      throw new HttpError(400, 'InvalidRequestError', 'files must be an array', { field: 'files' });
    }
    const files = Array.isArray(body.files) ? body.files : [];
    for (const file of files) {
      if (!isPlainObject(file)
        || (file.uri !== undefined && typeof file.uri !== 'string')
        || (file.name !== undefined && typeof file.name !== 'string')) {
        throw new HttpError(400, 'InvalidRequestError', 'files[] entries need string uri/name', { field: 'files' });
      }
    }
    const safeDecode = (s) => {
      try { return decodeURIComponent(s); } catch {
        throw new HttpError(400, 'InvalidRequestError', 'Malformed file URI', { field: 'files' });
      }
    };
    const images = extractPromptImages(files);
    const readFiles = [];
    const notes = [];
    for (const file of files) {
      const payload = filePayloadFromPromptFile(file);
      if (payload) readFiles.push(payload);
      const uri = file?.uri ?? '';
      if (uri.startsWith('data:') && !uri.startsWith('data:image/')) {
        const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(uri);
        if (match) {
          const buffer = match[2] ? Buffer.from(match[3], 'base64') : Buffer.from(safeDecode(match[3]));
          const name = (file.name || `attachment${extname(file.name ?? '') || '.bin'}`).replace(/[^\w.\- ]/g, '_');
          const hash = await this.storeMedia(buffer, match[1] || mimeFromName(name), name);
          const dir = join(this.config.tmpDir, 'uploads', hash.slice(0, 12));
          await mkdir(dir, { recursive: true });
          const path = join(dir, name);
          await writeFile(path, buffer);
          notes.push(`Attached file: \`${path}\``);
        }
      } else if (uri.startsWith('media:')) {
        const media = await this.readMedia(uri.slice('media:'.length));
        if (media && media.mime.startsWith('image/')) {
          images.push({ type: 'image', data: media.data.toString('base64'), mimeType: media.mime });
        } else if (media) {
          const name = (file.name || media.name || 'attachment.bin').replace(/[^\w.\- ]/g, '_');
          const dir = join(this.config.tmpDir, 'uploads', uri.slice(6, 18));
          await mkdir(dir, { recursive: true });
          const path = join(dir, name);
          await writeFile(path, media.data);
          notes.push(`Attached file: \`${path}\``);
        }
      } else if (uri.startsWith('file://')) {
        notes.push(`Attached file: \`${safeDecode(uri.slice('file://'.length))}\``);
      }
      // imagens data: já vão em images[]; menções @arquivo já estão no texto
    }
    // Guarda blobs de imagem para a rota de mídia e reenvio media:<hash>.
    for (const image of images) {
      await this.storeMedia(Buffer.from(image.data, 'base64'), image.mimeType, null).catch(() => {});
    }

    let piText = String(body.text ?? '');
    const skills = Array.isArray(body.skills) ? body.skills : [];
    if (skills.length && !piText.startsWith('/skill:')) {
      piText = `/skill:${skills[0].id} ${piText}`.trim();
      for (const extra of skills.slice(1)) notes.push(`Also load skill: ${extra.id}`);
    }
    const agents = Array.isArray(body.agents) ? body.agents : [];
    for (const agent of agents) {
      if (agent?.name) notes.push(`[Use the subagent tool with agent "${agent.name}" for the @${agent.name} mention.]`);
    }
    if (notes.length) piText = `${piText}\n\n${notes.join('\n')}`.trim();
    return { piText, images, readFiles };
  }

  async admitPrompt(session, body) {
    // Idempotência sob concorrência: dois POSTs simultâneos com o mesmo id
    // não podem passar os dois pela checagem antes de gravar o registro.
    // O segundo espera o primeiro e vira duplicate (ou tenta de novo se o
    // primeiro foi recusado pelo Pi).
    if (session.kind !== 'virtual' && typeof body.id === 'string' && body.id) {
      const key = `${session.id}|${body.id}`;
      for (;;) {
        if (this.admittedFor(session.id)[body.id]) return { id: body.id, duplicate: true };
        const inflight = this._admitting.get(key);
        if (!inflight) break;
        await inflight.catch(() => {});
      }
      const promise = this.admitPromptInner(session, body);
      this._admitting.set(key, promise);
      try { return await promise; } finally {
        if (this._admitting.get(key) === promise) this._admitting.delete(key);
      }
    }
    return this.admitPromptInner(session, body);
  }

  async admitPromptInner(session, body) {
    if (session.kind === 'virtual') {
      throw new HttpError(400, 'CommandExecutionError', 'Subagent sessions are read-only in Pi Mobile; prompt the parent session instead.');
    }
    if (body.id !== undefined && (typeof body.id !== 'string' || !/^[A-Za-z0-9._-]+$/.test(body.id))) {
      throw new HttpError(400, 'InvalidRequestError', 'Prompt id has invalid characters');
    }
    if (body.text !== undefined && typeof body.text !== 'string') {
      throw new HttpError(400, 'InvalidRequestError', 'text must be a string', { field: 'text' });
    }
    if (body.files !== undefined && !Array.isArray(body.files)) {
      throw new HttpError(400, 'InvalidRequestError', 'files must be an array', { field: 'files' });
    }
    for (const file of body.files ?? []) {
      if (!isPlainObject(file)
        || (file.uri !== undefined && typeof file.uri !== 'string')
        || (file.name !== undefined && typeof file.name !== 'string')) {
        throw new HttpError(400, 'InvalidRequestError', 'files[] entries need string uri/name', { field: 'files' });
      }
    }
    const id = body.id || randomId('msg');
    const admitted = this.admittedFor(session.id);
    if (admitted[id]) return { id, duplicate: true };
    const delivery = body.delivery === 'queue' ? 'queue' : 'steer';
    const { piText, images, readFiles } = await this.preparePrompt(session, body);
    // Comando de extensão só executa via prompt (steer/follow_up o Pi
    // recusa); via prompt ele roda na hora mesmo em streaming — é o que
    // faz o pause do GoalPanel funcionar no meio do turno. Se não for
    // consumido, streamingBehavior enfileira como steer/followUp normal.
    // body.extensionCommand vem do catálogo (sendCommand); o regex cobre
    // /goal-* digitado. O registro é marcado nos dois casos (transcript
    // pula a bolha sintética): com o catálogo frio, /goal-* digitado
    // não pode virar bolha transitória enquanto o confirm está aberto.
    // Se sem pi-goal-x ele virar turno normal, a entry user real casa
    // no matching e a bolha aparece dela — a marca só suprime a
    // sintética. Digitado de outra extensão entra pelo catálogo
    // cacheado (o app já buscou os comandos p/ autocomplete).
    const typedName = /^\/([\w-]+)/.exec(String(body.text ?? '').trim())?.[1];
    const catalogExtension = body.extensionCommand === true
      || (typedName !== undefined
        && (this.catalogCache.get(session.cwd)?.commands ?? [])
          .some((c) => c.name === typedName && c.source === 'extension'));
    const goalCommand = GOAL_COMMAND_RE.test(String(body.text ?? '').trim());
    const extensionCommand = catalogExtension || goalCommand;
    const record = {
      id, text: String(body.text ?? ''), piText, delivery, at: nowMs(),
      metadata: isPlainObject(body.metadata) ? body.metadata : undefined,
      readFiles: readFiles.length ? readFiles : undefined,
      ...(extensionCommand ? { extensionCommand: true } : {}),
    };
    this.state.admitted[session.id] = admitted;
    admitted[id] = record;
    const keys = Object.keys(admitted);
    if (keys.length > MAX_ADMITTED_PER_SESSION) {
      for (const key of keys.slice(0, keys.length - MAX_ADMITTED_PER_SESSION)) delete admitted[key];
    }
    this.saveStateSoon();
    session.updatedMs = nowMs();
    if (!extensionCommand && !session.firstUserText && record.text) {
      session.firstUserText = record.text;
    }

    // Agente trocado durante turno anterior: respawna para aplicar o
    // system prompt novo antes deste prompt (nunca no meio de um turno).
    const existing = this.active.get(session.id);
    if (existing && !existing.busy && existing.pendingAgentRestart) {
      await this.stopProcess(session.id);
    }
    let active;
    try {
      active = await this.ensureProcess(session);
    } catch (err) {
      // Rollback: prompt nunca enviado não pode ficar admitido (retry com
      // o mesmo id viraria duplicate fantasma e o texto se perderia).
      delete admitted[id];
      this.saveStateSoon();
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'CommandExecutionError', `Pi failed to start: ${err?.code ?? err?.name ?? 'error'}`);
    }
    // Dedupe de comando de extensão em voo (double-clear do painel,
    // toque repetido): mesmo texto traduzido na mesma sessão enquanto
    // o handler anterior está pendente não empilha outro handler/
    // confirm no Pi — aceito idempotente apontando p/ a execução em
    // voo, sem registro/inbox novos. Check+claim neste trecho síncrono
    // (sem await até o proc.command) fecha a corrida de dois envios
    // simultâneos; a entrada sai no settle do comando (abaixo).
    let extensionKey = null;
    if (extensionCommand) {
      extensionKey = JSON.stringify([
        session.id, piText.trim(),
        images.length ? shortHash(JSON.stringify(images)) : '',
      ]);
      const pendingId = this._pendingExtensionCommands.get(extensionKey);
      if (pendingId !== undefined) {
        delete admitted[id];
        this.saveStateSoon();
        return { id: pendingId, duplicate: true };
      }
      this._pendingExtensionCommands.set(extensionKey, id);
    }
    const wasBusy = active.busy;
    if (wasBusy) {
      active.inbox.push({
        id, type: 'user', delivery,
        payload: { text: record.text, ...(record.metadata ? { metadata: record.metadata } : {}), ...(readFiles.length ? { files: readFiles } : {}) },
      });
      this.emit('session.inbox.enqueued', {
        sessionID: session.id, inboxID: id,
        item: { type: 'user', delivery, payload: { text: record.text, ...(record.metadata ? { metadata: record.metadata } : {}) } },
      });
    }
    if (!wasBusy) {
      // Busy otimista: a resposta do comando prompt pode chegar antes do
      // agent_start; sem isto /session/active mostraria idle transitório e
      // um segundo prompt imediato seria enviado como prompt (não steer/
      // follow_up), que o Pi recusa durante streaming.
      active.busy = true;
      active.busySince = nowMs();
      active.executionStarted = false;
      active.optimisticOwnerId = id;
      active.busyHeldByInbox = false;
      active.lastStopReason = null;
    }
    // Goal pode ter mudado com este prompt (comando de extensão consumido
    // na hora, ex. /goal-pause digitado ou traduzido do painel): recheca
    // já e, p/ comandos de goal, de novo em 1s/3s (confirm/escrita async).
    const recheckGoal = () => {
      this.checkGoalChanged(session.id).catch(() => {});
      if (goalCommand) this.scheduleGoalRecheck(session.id);
    };
    const settleHandled = () => {
      // Comando de extensão consumiu: não vira mensagem user no Pi nem
      // gera agent_start/agent_settled; desfaz o busy otimista. O
      // registro fica (idempotência do id), marcado p/ o transcript
      // nunca sintetizar a bolha do comando.
      if (admitted[id] === record) {
        record.handledExtension = true;
        this.saveStateSoon();
      }
      const wasInInbox = active.inbox.some((i) => i.id === id);
      active.inbox = active.inbox.filter((i) => i.id !== id);
      if (wasInInbox) {
        this.emit('session.inbox.cancelled', { sessionID: session.id, inboxID: id });
      }
      // Prompt pendente na inbox sem agent_start segura busy/waiters.
      this._maybeReleaseBusy(active, {
        ownerId: wasBusy ? null : id, blockerRemoved: wasBusy,
      });
    };
    const settleRejected = (err, { late = false } = {}) => {
      // Se o Pi recusou (ex.: sem modelo), não fingir admissão: o app
      // mostra o erro e o read-back não encontra o prompt. Erro tardio
      // (HTTP já aceitou) não tem quem mostrar: vira notice honesto.
      const wasInInbox = active.inbox.some((i) => i.id === id);
      delete admitted[id];
      active.inbox = active.inbox.filter((i) => i.id !== id);
      this.saveStateSoon();
      this._maybeReleaseBusy(active, {
        ownerId: wasBusy ? null : id, blockerRemoved: wasBusy,
      });
      if (late) {
        if (wasInInbox) {
          this.emit('session.inbox.cancelled', { sessionID: session.id, inboxID: id });
        }
        this.addNotice(session.id,
          `Comando falhou: ${err?.piError ?? err?.message ?? err}`, 'command');
      }
    };
    const command = wasBusy && !extensionCommand
      ? (delivery === 'queue' ? 'follow_up' : 'steer')
      : 'prompt';
    let commandPromise;
    try {
      commandPromise = active.proc.command(command, {
        message: piText,
        ...(images.length ? { images } : {}),
        ...(command === 'prompt' && wasBusy ? { streamingBehavior: delivery === 'queue' ? 'followUp' : 'steer' } : {}),
      }, { timeoutMs: extensionCommand ? EXTENSION_COMMAND_TIMEOUT_MS : 30_000 });
    } catch (err) {
      if (extensionKey && this._pendingExtensionCommands.get(extensionKey) === id) {
        this._pendingExtensionCommands.delete(extensionKey);
      }
      throw err;
    }
    if (extensionKey) {
      // Dedupe só enquanto pendente: settle (handled, erro ou morte do
      // processo) libera p/ o próximo envio igual executar de novo.
      const releaseExtensionKey = () => {
        if (this._pendingExtensionCommands.get(extensionKey) === id) {
          this._pendingExtensionCommands.delete(extensionKey);
        }
      };
      commandPromise.then(releaseExtensionKey, releaseExtensionKey);
    }
    if (!extensionCommand) {
      try {
        const data = await commandPromise;
        if (data?.disposition === 'handled') settleHandled();
      } catch (err) {
        settleRejected(err);
        throw new HttpError(400, 'CommandExecutionError', `Pi rejected the prompt: ${err?.piError ?? err?.message ?? err}`);
      }
      recheckGoal();
      return { id, duplicate: false };
    }
    // Extensão: a resposta handled só vem depois do handler, que pode
    // esperar ctx.ui.confirm do usuário. Race curto: concluiu rápido =
    // resultado/erro propaga como hoje; pendente = aceito (HTTP não
    // falha por usuário lento), handler segue em background e ao
    // concluir assenta inbox/busy + recheca o goal.
    const ackMs = Number.isFinite(this.extensionCommandAckMs) && this.extensionCommandAckMs > 0
      ? this.extensionCommandAckMs
      : EXTENSION_COMMAND_ACK_MS;
    let ackTimer;
    const ack = await Promise.race([
      commandPromise.then((data) => ({ data }), (err) => ({ err })),
      new Promise((resolve) => {
        ackTimer = setTimeout(() => resolve({ pending: true }), ackMs);
        ackTimer.unref?.();
      }),
    ]);
    clearTimeout(ackTimer);
    if (ack.pending) {
      commandPromise.then(
        (data) => {
          try {
            if (data?.disposition === 'handled') settleHandled();
          } catch { /* settle em background nunca derruba a ponte */ }
          recheckGoal();
        },
        (err) => {
          try { settleRejected(err, { late: true }); } catch { /* idem */ }
          recheckGoal();
        },
      );
      recheckGoal();
      return { id, duplicate: false };
    }
    if (ack.err) {
      settleRejected(ack.err);
      throw new HttpError(400, 'CommandExecutionError', `Pi rejected the prompt: ${ack.err?.piError ?? ack.err?.message ?? ack.err}`);
    }
    if (ack.data?.disposition === 'handled') settleHandled();
    recheckGoal();
    return { id, duplicate: false };
  }

  inboxItems(session) {
    const a = this.active.get(session.id);
    return a ? [...a.inbox] : [];
  }

  // Reconstrói images[] de um prompt admitido para reenfileirar sem perder
  // anexo (troca de delivery, cancelamento de outro item, resume pós-abort).
  async imagesForRecord(rec) {
    const images = [];
    for (const file of rec?.readFiles ?? []) {
      if (file.data && String(file.mime ?? '').startsWith('image/')) {
        images.push({ type: 'image', data: file.data, mimeType: file.mime });
      } else if (typeof file.uri === 'string' && file.uri.startsWith('media:')) {
        const media = await this.readMedia(file.uri.slice('media:'.length)).catch(() => null);
        if (media?.mime?.startsWith('image/')) {
          images.push({ type: 'image', data: media.data.toString('base64'), mimeType: media.mime });
        }
      }
    }
    return images;
  }

  async setInboxDelivery(session, inputID, delivery) {
    const a = this.active.get(session.id);
    const item = a?.inbox.find((i) => i.id === inputID);
    if (!item) throw new HttpError(404, 'NotFoundError', 'Inbox item not found');
    if (item.delivery === delivery) return; // idempotente; GET mostra o delivery pedido
    // O Pi não move item entre filas: limpa as filas e reenfileira tudo
    // na ordem, com este item na fila nova. Textos vêm dos admitidos.
    const admitted = this.admittedFor(session.id);
    const items = a.inbox.filter((i) => i.type === 'user');
    const cleared = await a.proc.command('clear_queue', {}, { timeoutMs: 10_000 })
      .then(() => true).catch(() => false);
    if (!cleared) {
      // Sem limpar no Pi, reenfileirar duplicaria: mantém delivery atual.
      throw new HttpError(400, 'CommandExecutionError', 'Pi did not clear its queue; delivery unchanged');
    }
    item.delivery = delivery;
    for (const it of items) {
      const rec = admitted[it.id];
      if (!rec) continue;
      const command = it.delivery === 'queue' ? 'follow_up' : 'steer';
      const images = await this.imagesForRecord(rec);
      await a.proc.command(command, { message: rec.piText, ...(images.length ? { images } : {}) }, { timeoutMs: 10_000 }).catch(() => {});
    }
    this.emit('session.inbox.delivery.changed', { sessionID: session.id, inboxID: inputID });
  }

  async cancelInbox(session, inputID) {
    const a = this.active.get(session.id);
    if (!a) return;
    const item = a.inbox.find((i) => i.id === inputID);
    a.inbox = a.inbox.filter((i) => i.id !== inputID);
    if (item) {
      // Sem isto o admitido vira mensagem fantasma no transcript p/ sempre.
      delete this.admittedFor(session.id)[inputID];
      this.saveStateSoon();
    }
    if (item && a.busy) {
      // Reenfileira os restantes sem este (o Pi não cancela item individual).
      const admitted = this.admittedFor(session.id);
      const cleared = await a.proc.command('clear_queue', {}, { timeoutMs: 10_000 })
        .then(() => true).catch(() => false);
      // Se não limpou, os restantes já estão na fila do Pi: não duplicar.
      for (const it of cleared ? a.inbox.filter((i) => i.type === 'user') : []) {
        const rec = admitted[it.id];
        if (!rec) continue;
        const images = await this.imagesForRecord(rec);
        await a.proc.command(it.delivery === 'queue' ? 'follow_up' : 'steer', { message: rec.piText, ...(images.length ? { images } : {}) }, { timeoutMs: 10_000 }).catch(() => {});
      }
    }
    // Cancelar o último prompt que segurava o busy transferido (settle
    // de extensão com inbox pendente) assenta busy/waiters.
    if (item?.type === 'user') this._maybeReleaseBusy(a, { blockerRemoved: true });
    this.emit('session.inbox.cancelled', { sessionID: session.id, inboxID: inputID });
  }

  async sendCommand(session, body) {
    const name = String(body.name ?? '').replace(/^\//, '');
    if (!name) throw new HttpError(400, 'CommandExecutionError', 'Command name is required');
    if (name === 'compact') { await this.compact(session); return; }
    const catalog = await this.catalog(session.cwd).catch(() => ({ commands: [] }));
    // GoalPanel manda name="goal" text="pause|resume|clear"; no pi-goal-x
    // isso seria drafting com tópico "pause". Com o comando real no
    // catálogo, traduz p/ /goal-pause etc. e descarta o texto-verbo.
    // Clear de goal complete vira /goal-unfocus (ver goal.mjs): precisa
    // do status atual lido do disco, só nesse caso.
    const isGoalClear = name === 'goal'
      && typeof body.text === 'string' && body.text.trim() === 'clear';
    const currentGoal = isGoalClear
      ? await this._resolveGoal(session.id).catch(() => null)
      : null;
    const translated = translateGoalCommand(
      name, body.text, catalog.commands.map((c) => c.name), currentGoal?.status ?? null,
    );
    const effective = translated ?? name;
    const entry = catalog.commands.find((c) => c.name === effective);
    if (!entry) {
      throw new HttpError(400, 'CommandExecutionError', `Unknown command /${name} in Pi. Available commands come from Pi extensions, prompt templates and skills.`);
    }
    const text = `/${effective}${!translated && body.text ? ` ${body.text}` : ''}`;
    await this.admitPrompt(session, {
      id: randomId('msg'), text, files: body.files, agents: body.agents,
      skills: body.skills, delivery: body.delivery,
      extensionCommand: entry.source === 'extension',
    });
  }

  async interrupt(session, { resume = true } = {}) {
    const a = this.active.get(session.id);
    if (!a?.busy) return false;
    const admitted = this.admittedFor(session.id);
    const steers = a.inbox.filter((i) => i.type === 'user' && i.delivery === 'steer');
    const queued = a.inbox.filter((i) => i.type === 'user' && i.delivery === 'queue');
    const others = a.inbox.filter((i) => i.type !== 'user');
    await a.proc.command('clear_queue', {}, { timeoutMs: 10_000 }).catch(() => {});
    a.inbox = [...others];
    await a.proc.command('abort', {}, { timeoutMs: 30_000 }).catch(() => {});
    if (!resume) {
      // Sem resume: steers/queued pendentes são descartados da inbox
      // (já limpos no Pi pelo clear_queue), nada fica preso para sempre.
      for (const item of [...steers, ...queued]) {
        delete admitted[item.id];
        this.emit('session.inbox.cancelled', { sessionID: session.id, inboxID: item.id });
      }
      // Busy transferido p/ a inbox (settle de extensão sem agent_start):
      // descartar os bloqueantes sem liberar prenderia busy/waiters, pois
      // nada está executando p/ um agent_settled salvar.
      this._maybeReleaseBusy(a, { blockerRemoved: true });
      this.saveStateSoon();
      return true;
    }
    // resume=true (o que o app manda): steers viram o próximo turno e os
    // queued são reenfileirados atrás deles — nenhum item se perde.
    const ordered = [...steers, ...queued];
    if (ordered.length && !a.busy) {
      a.busy = true;
      a.busySince = nowMs();
      a.executionStarted = false;
      a.optimisticOwnerId = null;
      a.busyHeldByInbox = false;
    }
    let first = true;
    for (const item of ordered) {
      const rec = admitted[item.id];
      if (!rec) continue;
      a.inbox.push(item);
      const images = await this.imagesForRecord(rec);
      const behavior = item.delivery === 'queue' ? 'followUp' : 'steer';
      if (first) {
        await a.proc.command('prompt', { message: rec.piText, streamingBehavior: behavior, ...(images.length ? { images } : {}) }, { timeoutMs: 30_000 }).catch(() => {});
        first = false;
      } else {
        await a.proc.command(item.delivery === 'queue' ? 'follow_up' : 'steer', { message: rec.piText, ...(images.length ? { images } : {}) }, { timeoutMs: 30_000 }).catch(() => {});
      }
    }
    return true;
  }

  async compact(session) {
    if (session.kind === 'virtual') throw new HttpError(400, 'CommandExecutionError', 'Subagent sessions cannot be compacted');
    const a = await this.ensureProcess(session);
    if (a.busy) {
      a.pendingCompact = true;
      if (!a.inbox.some((i) => i.type === 'compaction')) {
        a.inbox.push({ id: randomId('msg'), type: 'compaction', delivery: 'queue', payload: { text: '' } });
      }
      return;
    }
    // Não bloquear o HTTP: compactação emite eventos próprios.
    a.proc.command('compact', {}, { timeoutMs: 180_000 }).catch((err) => {
      this.addNotice(session.id, `Compaction failed: ${err?.piError ?? err?.message ?? err}`, 'compaction');
    });
  }

  async waitIdle(session, timeoutMs = 24_000) {
    // Long-poll honesto também para filha virtual running/pending (sem
    // processo próprio): segura até sair de busy ou estourar o timeout
    // (rota responde 503), nunca 204 imediato com sessão ativa.
    const deadline = nowMs() + timeoutMs;
    for (;;) {
      const a = this.active.get(session.id);
      if (!this.isBusy(session.id)) return true;
      const remaining = deadline - nowMs();
      if (remaining <= 0) return false;
      if (a?.busy) {
        let timer;
        let waiter;
        try {
          await Promise.race([
            new Promise((resolve) => { waiter = resolve; a.waiters.push(resolve); }),
            new Promise((resolve) => { timer = setTimeout(resolve, remaining); }),
          ]);
        } finally {
          clearTimeout(timer);
          const idx = a.waiters.indexOf(waiter);
          if (idx !== -1) a.waiters.splice(idx, 1);
        }
      } else {
        await new Promise((resolve) => { setTimeout(resolve, Math.min(200, remaining)); });
        await this.refreshSessions().catch(() => {});
      }
    }
  }

  async generate(session, body) {
    // Cópia efêmera do arquivo de sessão: o turno não toca a sessão real.
    const tmpSession = join(this.config.tmpDir, `generate-${randomUUID()}.jsonl`);
    const args = ['--mode', 'rpc', '--session-dir', this.config.sessionDir];
    if (this.config.agentDir) args.push('--agent-dir', this.config.agentDir);
    if (session.kind === 'real' && session.file && existsSync(session.file)) {
      await copyFile(session.file, tmpSession);
      args.push('--session', tmpSession);
    } else {
      args.push('--no-session');
    }
    args.push(...this.commonPiArgs());
    const agentName = this.state.agent[session.id];
    if (agentName && agentName !== 'pi') {
      const def = (await this.listAgents(session.cwd)).find((d) => d.name === agentName);
      if (def?.body) {
        const promptFile = join(this.config.tmpDir, `agent-${shortHash(session.id + agentName)}.md`);
        await writeFile(promptFile, def.body, { mode: 0o600 });
        args.push('--append-system-prompt', promptFile);
      }
    }
    const proc = new PiProcess({
      bin: this.config.piBin, args,
      cwd: existsSync(session.cwd) ? session.cwd : this.config.defaultCwd,
      env: this.piEnv(),
    });
    try {
      proc.start();
      // Generate é efêmero e sem UI: pedido bloqueante é recusado na hora
      // (confirm=false, resto cancelado) em vez de esperar timeout longo.
      proc.on('extension-ui', (record) => {
        if (record.method === 'confirm') proc.send({ type: 'extension_ui_response', id: record.id, confirmed: false });
        else if (['select', 'input', 'editor'].includes(record.method)) {
          proc.send({ type: 'extension_ui_response', id: record.id, cancelled: true });
        }
      });
      const { piText, images } = await this.preparePrompt(session, { text: body.prompt, files: body.files, skills: body.skills });
      const settled = new Promise((resolve, reject) => {
        proc.on('event', (record) => { if (record.type === 'agent_settled') resolve(record); });
        proc.on('exit', () => reject(new Error('Pi process exited during generate')));
      });
      const disposition = await proc.command('prompt', { message: piText, ...(images.length ? { images } : {}) }, { timeoutMs: 30_000 })
        .catch((err) => { throw new HttpError(400, 'CommandExecutionError', `Pi rejected the generate prompt: ${err?.piError ?? err?.message ?? err}`); });
      if (disposition?.disposition === 'handled') return ''; // comando de extensão: sem turno, sem timeout
      let timer;
      try {
        await Promise.race([settled, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('generate timed out')), 110_000); })]);
      } finally { clearTimeout(timer); }
      const data = await proc.command('get_last_assistant_text', {}, { timeoutMs: 10_000 });
      return data?.text ?? '';
    } finally {
      await proc.shutdown().catch(() => {});
      await rm(tmpSession, { force: true }).catch(() => {});
    }
  }

  addNotice(sessionId, text, source = 'pi') {
    const list = this.state.notices[sessionId] ?? [];
    list.push({ id: randomId('msg'), text: truncate(withDnsHint(String(text)), 2000), source, at: nowMs() });
    this.state.notices[sessionId] = list.slice(-50);
    this.saveStateSoon();
    this.emit('session.synthetic', { sessionID: sessionId });
  }

  // ---------- catálogo ----------

  async catalog(cwd = this.config.defaultCwd) {
    const cached = this.catalogCache.get(cwd);
    if (cached && nowMs() - cached.at < CATALOG_TTL_MS) return cached;
    if (cached) {
      // Stale-while-revalidate: vencido retorna na hora (seletor não gira
      // segundos esperando spawn) e atualiza em background. Invalidação
      // explícita limpa o cache, então pós-connect nunca cai aqui.
      this.refreshCatalog(cwd).catch(() => {});
      return cached;
    }
    return this.refreshCatalog(cwd);
  }

  /** Busca fresca (dedupe em voo: rotas em paralelo compartilham 1 spawn). */
  refreshCatalog(cwd = this.config.defaultCwd) {
    const inflight = this._catalogInflight.get(cwd);
    if (inflight) return inflight;
    const promise = this.catalogInner(cwd, this._catalogEpoch);
    this._catalogInflight.set(cwd, promise);
    const done = () => {
      if (this._catalogInflight.get(cwd) === promise) this._catalogInflight.delete(cwd);
    };
    promise.then(done, done);
    return promise;
  }

  async catalogInner(cwd = this.config.defaultCwd, epoch = this._catalogEpoch) {
    // Sempre processo efêmero novo, NUNCA o processo vivo de uma sessão:
    // ele carregou models.json/login na subida e responderia catálogo
    // velho (vazio) depois de conectar provedor ou logar no host.
    const args = ['--mode', 'rpc', '--no-session', '--session-dir', this.config.sessionDir];
    if (this.config.agentDir) args.push('--agent-dir', this.config.agentDir);
    args.push(...this.commonPiArgs());
    const proc = new PiProcess({
      bin: this.config.piBin, args,
      cwd: existsSync(cwd) ? cwd : this.config.defaultCwd,
      // Catálogo é leitura local: sem check de versão/refresh de rede na
      // subida (DNS quebrado no host fazia o seletor girar dezenas de s).
      env: { ...this.piEnv(), PI_OFFLINE: '1' },
    });
    proc.start();
    try {
      let modelsError = null;
      const [modelsData, commandsData, state] = await Promise.all([
        proc.command('get_available_models', {}, { timeoutMs: 30_000 })
          .catch((err) => { modelsError = err; return { models: [] }; }),
        proc.command('get_commands', {}, { timeoutMs: 15_000 }).catch(() => ({ commands: [] })),
        proc.command('get_state', {}, { timeoutMs: 15_000 }).catch(() => null),
      ]);
      if (modelsError) {
        // Falha transitória não vira "nenhum modelo" cacheado: devolve o
        // cache velho se houver e a próxima chamada tenta de novo. Sem
        // cache, o erro viaja junto p/ o seletor mostrar a causa real.
        if (nowMs() - (this._catalogFailLoggedAt ?? 0) > 60_000) {
          this._catalogFailLoggedAt = nowMs();
          this.log('catalog-models-failed', {
            error: String(modelsError?.message ?? modelsError).slice(0, 200),
            stderr: proc.stderrTail().slice(-5).join(' | ').slice(0, 500) || undefined,
          });
        }
        const stale = this.catalogCache.get(cwd);
        if (stale) return stale;
        return {
          at: 0, models: [], commands: [], state: null,
          error: `O Pi não respondeu a lista de modelos: ${String(modelsError?.message ?? modelsError).slice(0, 300)}`,
        };
      }
      const entry = {
        at: nowMs(),
        models: Array.isArray(modelsData?.models) ? modelsData.models : [],
        commands: Array.isArray(commandsData?.commands) ? commandsData.commands : [],
        state,
      };
      // Refresh iniciado antes de uma invalidação (connect/remove de
      // provedor ou package) leu o mundo velho: devolve aos seus
      // aguardantes, mas NÃO grava como cache fresco.
      if (epoch === this._catalogEpoch) {
        this.catalogCache.set(cwd, entry);
        while (this.catalogCache.size > 16) {
          const oldest = [...this.catalogCache.entries()].sort((a, b) => a[1].at - b[1].at)[0][0];
          this.catalogCache.delete(oldest);
        }
      }
      return entry;
    } finally {
      await proc.shutdown().catch(() => {});
    }
  }

  invalidateCatalog() {
    this._catalogEpoch += 1;
    this.catalogCache.clear();
    // Dedupe não pode reusar spawn iniciado antes da invalidação.
    this._catalogInflight.clear();
  }

  // ---------- provedor personalizado (Connections) ----------

  async integrationsPayload() {
    return [await this.customProviders.integrationPayload()];
  }

  async integrationMethods(integrationId) {
    if (integrationId !== CUSTOM_PROVIDER_INTEGRATION_ID) return null;
    const payload = await this.customProviders.integrationPayload();
    return { methods: payload.methods };
  }

  async connectCustomProvider(integrationId, body) {
    if (integrationId !== CUSTOM_PROVIDER_INTEGRATION_ID) return null;
    const result = await this.customProviders.connect(body);
    this.afterCustomProviderChange();
    return result;
  }

  async removeCredential(credentialId) {
    const result = await this.customProviders.remove(credentialId);
    this.afterCustomProviderChange();
    return result;
  }

  async renameCredential(credentialId, label) {
    const result = await this.customProviders.rename(credentialId, label);
    this.afterCustomProviderChange();
    return result;
  }

  async activateCredential(credentialId) {
    // No-op honesto (ver CustomProviderStore.activate): sem mudança de
    // catálogo, sem evento.
    return this.customProviders.activate(credentialId);
  }

  afterCustomProviderChange() {
    this.invalidateCatalog();
    // integration.updated = CapabilitiesChanged (relê Connections);
    // model.updated = ModelsChanged (relê catálogo do seletor).
    this.emit('integration.updated', {});
    this.emit('model.updated', {});
    // Pré-aquece: a releitura do app entra no mesmo spawn em voo (dedupe)
    // em vez de pagar outro spawn do Pi.
    this.refreshCatalog(this.config.defaultCwd).catch(() => {});
  }

  // ---------- packages do Pi (Settings › Packages) ----------

  async listPiPackages() {
    return this.piPackages.listInstalled();
  }

  async searchPiPackageCatalog(query) {
    return this.piPackages.searchCatalog(query);
  }

  async installPiPackage(source) {
    const result = await this.piPackages.install(source);
    await this.afterPiPackageChange();
    return result;
  }

  async removePiPackage(source) {
    const result = await this.piPackages.remove(source);
    await this.afterPiPackageChange();
    return result;
  }

  async afterPiPackageChange() {
    this.invalidateCatalog();
    // Package novo pode trazer comandos/skills/agentes/modelos.
    for (const type of ['command.updated', 'skill.updated', 'agent.updated', 'model.updated']) {
      this.emit(type, {});
    }
    // Processos ociosos reiniciam no próximo prompt já com o package;
    // sessão em turno não é interrompida (carrega ao reiniciar/na próxima).
    const idle = [...this.active.entries()].filter(([, a]) => !a.busy);
    await Promise.all(idle.map(([id, a]) => this.stopProcess(id, { onlyIfIdle: true, expected: a }).catch(() => {})));
    this.refreshCatalog(this.config.defaultCwd).catch(() => {});
  }

  async modelCatalog(cwd) {
    // Não segura o seletor refém do spawn do Pi (Termux: segundos): se o
    // catálogo fresco não vier em 3s, responde com cache/customizados e
    // avisa via model.updated quando o refresh de background fechar.
    const catalogPromise = this.catalog(cwd);
    const entry = await Promise.race([
      catalogPromise,
      new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
    ]);
    if (entry === null) {
      catalogPromise
        .then(() => this.emit('model.updated', {}))
        .catch(() => {});
      const custom = await this.customProviders.catalogModels().catch(() => []);
      if (custom.length > 0) return custom.map((m) => projectModel(m));
      const waited = await catalogPromise;
      return this.modelCatalogFromEntry(waited);
    }
    return this.modelCatalogFromEntry(entry);
  }

  async modelCatalogFromEntry(entry) {
    const models = [...entry.models];
    // Provedor adicionado pelo app aparece mesmo se o Pi não listar
    // (ambiente/versão): mescla os modelos do models.json que faltam.
    const seen = new Set(models.map((m) => `${m.provider}/${m.id}`));
    for (const model of await this.customProviders.catalogModels().catch(() => [])) {
      if (!seen.has(`${model.provider}/${model.id}`)) models.push(model);
    }
    if (models.length === 0 && entry.error) {
      throw new HttpError(502, 'CommandExecutionError', entry.error);
    }
    return models.map((m) => projectModel(m));
  }

  async defaultModel(cwd) {
    const { models, state } = await this.catalog(cwd);
    const current = state?.model;
    if (current?.id && current.id !== 'unknown') {
      const found = models.find((m) => m.id === current.id && m.provider === current.provider) ?? current;
      return projectModel(found);
    }
    return models.length ? projectModel(models[0]) : null;
  }

  async providers(cwd) {
    const { models } = await this.catalog(cwd);
    const seen = new Map();
    for (const m of models) if (m.provider && !seen.has(m.provider)) seen.set(m.provider, { id: m.provider, name: m.provider });
    for (const m of await this.customProviders.catalogModels().catch(() => [])) {
      if (!seen.has(m.provider)) seen.set(m.provider, { id: m.provider, name: m.providerName ?? m.provider });
    }
    return [...seen.values()];
  }

  async agentsPayload(cwd) {
    const defs = await this.listAgents(cwd);
    return [
      { name: 'pi', mode: 'primary', description: 'Pi coding agent (default)' },
      ...defs.map((d) => ({ name: d.name, mode: 'subagent', description: d.description ?? undefined })),
    ];
  }

  async commandsPayload(cwd) {
    const { commands } = await this.catalog(cwd);
    const out = commands
      .filter((c) => c.source !== 'skill')
      .map((c) => ({ name: c.name, description: c.description ?? undefined }));
    if (!out.some((c) => c.name === 'compact')) out.push({ name: 'compact', description: 'Compact the session context' });
    return out;
  }

  async skillsPayload(cwd) {
    const { commands } = await this.catalog(cwd);
    return commands
      .filter((c) => c.source === 'skill')
      .map((c) => ({ id: c.name.replace(/^skill:/, ''), name: c.name.replace(/^skill:/, ''), description: c.description ?? undefined }));
  }

  // ---------- permissões / forms (extension UI) ----------

  pendingPermissions() {
    return [...this.permissions.values()].map((p) => p.wire);
  }

  pendingForms() {
    return [...this.forms.values()].filter((f) => f.state === 'pending').map((f) => f.wire);
  }

  expirePendingForSession(sessionId, formState) {
    for (const [id, p] of this.permissions) {
      if (p.sessionID === sessionId) { clearTimeout(p.timer); this.permissions.delete(id); }
    }
    for (const form of this.forms.values()) {
      if (form.sessionID === sessionId && form.state === 'pending') {
        clearTimeout(form.timer);
        form.state = formState;
        form.message = form.message ?? 'Pi process ended';
      }
    }
  }

  onExtensionUi(sessionArg, active, record) {
    const session = this.sessions.get(sessionArg.id) ?? sessionArg;
    const { id, method } = record;
    const respond = (fields) => active.proc.send({ type: 'extension_ui_response', id, ...fields });
    const armTimer = (fn) => {
      // Sem timeout do Pi, teto de 30 min: nada pende para sempre.
      const delay = record.timeout ? record.timeout + 1000 : 30 * 60_000;
      const timer = setTimeout(fn, delay);
      timer.unref?.();
      return timer;
    };

    if (method === 'confirm') {
      const wireId = randomId('per');
      const wire = {
        id: wireId, sessionID: session.id, action: 'confirm',
        resources: [record.message || record.title || 'Confirm?'],
        metadata: { title: record.title ?? 'Confirm' },
      };
      const entry = { wire, sessionID: session.id, respond, timer: null };
      entry.timer = armTimer(() => {
        if (this.permissions.delete(wireId)) {
          respond({ confirmed: false });
          this.emit('permission.replied', { sessionID: session.id });
        }
      });
      this.permissions.set(wireId, entry);
      this.emit('permission.asked', { sessionID: session.id });
      return;
    }

    if (method === 'select' || method === 'input' || method === 'editor') {
      const wireId = randomId('frm');
      const field = method === 'select'
        ? {
            key: 'value', type: 'string', title: record.title ?? 'Choose', required: true,
            options: (record.options ?? []).map((o) => ({ value: String(o), label: String(o) })),
          }
        : {
            key: 'value', type: 'string', title: record.title ?? 'Input', required: false, custom: true,
            ...(record.placeholder ? { placeholder: record.placeholder } : {}),
            ...(record.prefill ? { default: record.prefill } : {}),
          };
      const wire = {
        id: wireId, sessionID: session.id, title: record.title ?? 'Question',
        fields: [field], metadata: { kind: 'question' },
      };
      const entry = {
        wire, sessionID: session.id, state: 'pending', answer: null, message: null,
        respond, method, timer: null,
      };
      entry.timer = armTimer(() => {
        if (entry.state === 'pending') {
          entry.state = 'cancelled';
          entry.message = 'Timed out';
          respond({ cancelled: true });
          this.emit('form.cancelled', { sessionID: session.id });
        }
      });
      this.forms.set(wireId, entry);
      // Poda de forms assentados antigos (settle-check precisa dos recentes).
      if (this.forms.size > 200) {
        for (const [formId, f] of this.forms) {
          if (this.forms.size <= 200) break;
          if (f.state !== 'pending') this.forms.delete(formId);
        }
      }
      this.emit('form.created', { sessionID: session.id, form: { sessionID: session.id } });
      return;
    }

    // Fire-and-forget: degradar com segurança, sem travar a extensão.
    if (method === 'notify') {
      this.addNotice(session.id, record.message ?? '', 'notify');
    }
    // setStatus/setWidget/setTitle/set_editor_text: sem equivalente no app;
    // guardados só em memória para diagnóstico, sem evento inventado.
    active.uiState ??= {};
    active.uiState[method] = record;
  }

  async replyPermission(sessionId, requestId, decision, message) {
    const entry = this.permissions.get(requestId);
    if (!entry || entry.sessionID !== sessionId) {
      throw new HttpError(404, 'NotFoundError', 'Permission request no longer waiting');
    }
    clearTimeout(entry.timer);
    this.permissions.delete(requestId);
    entry.respond({ confirmed: decision === 'once' || decision === 'always' });
    this.emit('permission.replied', { sessionID: sessionId });
    // Confirm pode ser o do /goal-clear: o goal muda depois da resposta,
    // sem turno do agente p/ disparar a rechecagem.
    this.scheduleGoalRecheck(sessionId);
    if (decision === 'reject' && message) {
      const session = this.sessions.get(sessionId);
      const a = this.active.get(sessionId);
      if (session && a?.proc.alive) {
        const command = a.busy ? 'follow_up' : 'prompt';
        await a.proc.command(command, { message }, { timeoutMs: 15_000 }).catch(() => {});
      }
    }
  }

  getPermission(sessionId, requestId) {
    const entry = this.permissions.get(requestId);
    if (!entry || entry.sessionID !== sessionId) throw new HttpError(404, 'NotFoundError', 'Permission request not found');
    return entry.wire;
  }

  replyForm(sessionId, formId, answer) {
    const entry = this.forms.get(formId);
    if (!entry || entry.sessionID !== sessionId) throw new HttpError(404, 'NotFoundError', 'Form not found');
    if (entry.state !== 'pending') throw new HttpError(409, 'ConflictError', 'Form already settled');
    clearTimeout(entry.timer);
    entry.state = 'answered';
    entry.answer = answer ?? {};
    entry.respond({ value: entry.answer.value ?? '' });
    this.emit('form.replied', { sessionID: sessionId });
    // Resposta pode concluir o drafting do /goal (goal nasce sem turno).
    this.scheduleGoalRecheck(sessionId);
  }

  cancelForm(sessionId, formId, message) {
    const entry = this.forms.get(formId);
    if (!entry || entry.sessionID !== sessionId) throw new HttpError(404, 'NotFoundError', 'Form not found');
    if (entry.state !== 'pending') throw new HttpError(409, 'ConflictError', 'Form already settled');
    clearTimeout(entry.timer);
    entry.state = 'cancelled';
    entry.message = message ?? null;
    entry.respond({ cancelled: true });
    this.emit('form.cancelled', { sessionID: sessionId });
    // Cancelar também conclui o handler da extensão (ex.: drafting do
    // /goal abortado pode ter mexido no foco): recheck igual ao reply.
    this.scheduleGoalRecheck(sessionId);
  }

  formState(sessionId, formId) {
    const entry = this.forms.get(formId);
    if (!entry || entry.sessionID !== sessionId) throw new HttpError(404, 'NotFoundError', 'Form not found');
    const state = { status: entry.state };
    if (entry.state === 'answered') state.answer = entry.answer ?? {};
    if (entry.state === 'cancelled' && entry.message) state.message = entry.message;
    return state;
  }

  // ---------- shells / jobs derivados ----------

  shellsPayload() {
    return [...this.shells.values()].map((s) => s.wire);
  }

  jobsPayload(sessionId) {
    const jobs = [];
    for (const s of this.sessions.values()) {
      if (s.kind === 'virtual' && (s.status === 'running' || s.status === 'pending')) {
        if (sessionId && s.parentID !== sessionId) continue;
        jobs.push({
          id: `job_${shortHash(s.id)}`, kind: 'subagent', sessionID: s.parentID,
          status: 'running', childSessionID: s.id, time: { started: s.startedAt },
        });
      }
    }
    for (const shell of this.shells.values()) {
      if (shell.wire.status !== 'running') continue;
      if (sessionId && shell.sessionID !== sessionId) continue;
      jobs.push({
        id: `job_${shortHash(shell.wire.id)}`, kind: 'shell', sessionID: shell.sessionID,
        status: 'running', time: { started: shell.wire.time?.started },
      });
    }
    return jobs;
  }

  async cancelJob(jobId) {
    for (const s of this.sessions.values()) {
      if (s.kind === 'virtual' && `job_${shortHash(s.id)}` === jobId) {
        // Cancelar subagente = abortar o turno do pai (o Pi não cancela filho isolado).
        const parent = this.sessions.get(s.parentID);
        if (parent) await this.interrupt(parent).catch(() => {});
        return;
      }
    }
    for (const shell of this.shells.values()) {
      if (`job_${shortHash(shell.wire.id)}` === jobId) {
        const a = this.active.get(shell.sessionID);
        if (a?.proc.alive) await a.proc.command('abort', {}, { timeoutMs: 15_000 }).catch(() => {});
        return;
      }
    }
    // Job desconhecido/encerrado: no-op idempotente.
  }

  // ---------- eventos do Pi -> SSE wire ----------

  onPiEvent(sessionArg, active, record) {
    const session = this.sessions.get(sessionArg.id) ?? sessionArg;
    const S = session.id;
    switch (record.type) {
      case 'agent_start': {
        if (!active.busy) {
          active.busy = true;
          active.busySince = nowMs();
          active.lastStopReason = null;
        }
        if (!active.executionStarted) {
          active.executionStarted = true;
          // Execução real assume o busy: dono otimista/transferência
          // não têm mais papel (agent_settled é quem derruba).
          active.optimisticOwnerId = null;
          active.busyHeldByInbox = false;
          this.emit('session.execution.started', { sessionID: S });
        }
        break;
      }
      case 'turn_start': break;
      case 'turn_end': {
        // Fim de turno: o agente pode ter pausado/completado o goal.
        this.checkGoalChanged(S).catch(() => {});
        break;
      }
      case 'message_start': {
        const msg = record.message ?? {};
        if (msg.role === 'user') {
          const text = textOfContent(msg.content);
          const idx = active.inbox.findIndex((i) => i.type === 'user'
            && (this.admittedFor(S)[i.id]?.piText === text || i.payload?.text === text));
          if (idx >= 0) {
            const [item] = active.inbox.splice(idx, 1);
            this.emit('session.inbox.delivered', { sessionID: S, inboxID: item.id });
          }
        } else if (msg.role === 'assistant') {
          const index = active.nextAssistantIndex++;
          active.current = {
            wireId: this.wireMessageId(S, 'assistant', index),
            textOrdinals: new Map(), reasoningOrdinals: new Map(),
            textCount: 0, reasoningCount: 0, stepStarted: false,
          };
          this.emit('session.step.started', { sessionID: S, assistantMessageID: active.current.wireId });
          active.current.stepStarted = true;
        }
        break;
      }
      case 'message_update': {
        const ev = record.assistantMessageEvent ?? {};
        const cur = active.current;
        if (!cur) break;
        const base = { sessionID: S, assistantMessageID: cur.wireId };
        if (ev.type === 'text_start' || ev.type === 'text_delta' || ev.type === 'text_end') {
          let ordinal = cur.textOrdinals.get(ev.contentIndex);
          if (ordinal === undefined) { ordinal = cur.textCount++; cur.textOrdinals.set(ev.contentIndex, ordinal); }
          if (ev.type === 'text_start') this.emit('session.text.started', { ...base, ordinal });
          else if (ev.type === 'text_delta') this.emit('session.text.delta', { ...base, ordinal, delta: ev.delta ?? '' });
          else this.emit('session.text.ended', { ...base, ordinal, text: ev.content ?? '' });
        } else if (ev.type === 'thinking_start' || ev.type === 'thinking_delta' || ev.type === 'thinking_end') {
          let ordinal = cur.reasoningOrdinals.get(ev.contentIndex);
          if (ordinal === undefined) { ordinal = cur.reasoningCount++; cur.reasoningOrdinals.set(ev.contentIndex, ordinal); }
          if (ev.type === 'thinking_start') this.emit('session.reasoning.started', { ...base, ordinal });
          else if (ev.type === 'thinking_delta') this.emit('session.reasoning.delta', { ...base, ordinal, delta: ev.delta ?? '' });
          else this.emit('session.reasoning.ended', { ...base, ordinal, text: ev.content ?? '' });
        } else if (ev.type === 'toolcall_start') {
          this.emit('session.tool.input.started', { ...base, id: ev.id, name: ev.toolName });
          active.toolCalls.set(ev.id, { name: ev.toolName, argsText: '', called: false });
        } else if (ev.type === 'toolcall_delta') {
          const tool = [...active.toolCalls.entries()].at(-1);
          if (tool) this.emit('session.tool.input.delta', { ...base, id: tool[0], delta: ev.delta ?? '' });
        } else if (ev.type === 'toolcall_end') {
          const call = ev.toolCall ?? {};
          const input = call.arguments ?? {};
          this.emit('session.tool.input.ended', { ...base, id: call.id, text: JSON.stringify(input) });
          this.emit('session.tool.called', { ...base, id: call.id, input });
          const prev = active.toolCalls.get(call.id) ?? {};
          active.toolCalls.set(call.id, { ...prev, name: call.name, input, called: true });
          if (call.name === 'subagent') this.precreateVirtualChildren(session, active, call.id, input);
          if (call.name === 'bash') this.startShell(session, call.id, input);
        }
        break;
      }
      case 'message_end': {
        const msg = record.message ?? {};
        if (msg.role === 'assistant') {
          active.lastStopReason = msg.stopReason ?? active.lastStopReason;
          if (msg.errorMessage) active.lastError = msg.errorMessage;
          if (active.current) {
            // Retém p/ fundir no transcript até o arquivo refletir (ver
            // liveAssistant na criação do processo).
            const wireId = active.current.wireId;
            active.liveAssistant = active.liveAssistant.filter((m) => m.wireId !== wireId);
            active.liveAssistant.push({ wireId, message: msg });
            if (active.liveAssistant.length > 50) {
              active.liveAssistant = active.liveAssistant.slice(-50);
            }
            this.emit('session.step.ended', { sessionID: S, assistantMessageID: wireId });
          }
        } else if (msg.role === 'toolResult' && typeof msg.toolCallId === 'string') {
          active.liveToolResults.set(msg.toolCallId, msg);
          if (active.liveToolResults.size > 100) {
            active.liveToolResults.delete(active.liveToolResults.keys().next().value);
          }
        }
        break;
      }
      case 'tool_execution_start': {
        const cur = active.current;
        const prev = active.toolCalls.get(record.toolCallId) ?? {};
        active.toolCalls.set(record.toolCallId, { ...prev, name: record.toolName, input: record.args, called: true });
        if (cur && !prev.called) {
          this.emit('session.tool.called', {
            sessionID: S, assistantMessageID: cur.wireId, id: record.toolCallId, input: record.args ?? {},
          });
        }
        if (record.toolName === 'subagent') this.precreateVirtualChildren(session, active, record.toolCallId, record.args ?? {});
        if (record.toolName === 'bash') this.startShell(session, record.toolCallId, record.args ?? {});
        break;
      }
      case 'tool_execution_update': {
        this.onToolUpdate(session, active, record);
        break;
      }
      case 'tool_execution_end': {
        this.onToolEnd(session, active, record);
        break;
      }
      case 'queue_update': break; // inbox da ponte é a fonte; entrega vem do message_start
      case 'compaction_start': {
        this.emit('session.compaction.started', { sessionID: S });
        break;
      }
      case 'compaction_end': {
        active.inbox = active.inbox.filter((i) => i.type !== 'compaction');
        if (record.errorMessage) {
          this.emit('session.compaction.failed', { sessionID: S });
          this.addNotice(S, `Compaction failed: ${record.errorMessage}`, 'compaction');
        } else {
          this.emit('session.compaction.ended', { sessionID: S });
        }
        this.lastScanAt = 0;
        break;
      }
      case 'auto_retry_start': {
        this.emit('session.retry.scheduled', { sessionID: S });
        break;
      }
      case 'auto_retry_end': {
        this.emit('session.message.content.updated', { sessionID: S });
        break;
      }
      case 'session_info_changed': {
        if (record.name) {
          session.title = record.name;
          this.state.titles[S] = record.name;
          this.saveStateSoon();
          this.emit('session.renamed', { sessionID: S, title: record.name });
        }
        break;
      }
      case 'thinking_level_changed': {
        if (session.model) {
          session.model = { ...session.model, ...(record.level && record.level !== 'off' ? { variant: record.level } : {}) };
          if (record.level === 'off') delete session.model.variant;
        }
        this.emit('session.model.selected', { sessionID: S });
        break;
      }
      case 'extension_error': {
        this.addNotice(S, `Extension error (${record.event ?? 'unknown'}): ${record.error ?? ''}`, 'extension');
        break;
      }
      case 'agent_end': break; // agent_settled é o fim de verdade
      case 'agent_settled': {
        active.lastUsedAt = nowMs();
        const wasBusy = active.busy;
        active.busy = false;
        active.executionStarted = false;
        active.optimisticOwnerId = null;
        active.busyHeldByInbox = false;
        active.idleMs = nowMs();
        session.updatedMs = nowMs();
        const aborted = record.aborted || active.lastStopReason === 'aborted';
        const failed = !aborted && active.lastStopReason === 'error';
        if (wasBusy || aborted || failed) {
          this.emit(
            aborted ? 'session.execution.interrupted' : failed ? 'session.execution.failed' : 'session.execution.succeeded',
            { sessionID: S },
          );
        }
        this.emit('session.message.content.updated', { sessionID: S });
        this.lastScanAt = 0;
        this.refreshSessions({ force: true }).catch(() => {});
        this.checkGoalChanged(S).catch(() => {});
        this.resolveWaiters(active);
        if (active.pendingMove) {
          const apply = active.pendingMove;
          active.pendingMove = null;
          apply().catch(() => {});
        }
        if (active.pendingCompact) {
          active.pendingCompact = false;
          this.compact(session).catch(() => {});
        }
        break;
      }
      default: break; // evento desconhecido do Pi: ignorar sem quebrar
    }
  }

  startShell(session, toolCallId, input) {
    const id = `sh_${shortHash(`${session.id}|${toolCallId}`)}`;
    if (this.shells.has(id)) return this.shells.get(id);
    const shell = {
      sessionID: session.id, output: '',
      wire: {
        id, status: 'running', command: String(input?.command ?? ''),
        metadata: { sessionID: session.id },
        time: { started: nowMs() },
      },
    };
    this.shells.set(id, shell);
    // Teto de shells retidos: descarta os encerrados mais antigos.
    if (this.shells.size > 200) {
      for (const [shellId, s] of this.shells) {
        if (this.shells.size <= 200) break;
        if (s.wire.status !== 'running') this.shells.delete(shellId);
      }
    }
    this.emit('shell.created', { info: shell.wire });
    return shell;
  }

  precreateVirtualChildren(session, active, toolCallId, input) {
    const tasks = Array.isArray(input?.tasks) ? input.tasks
      : Array.isArray(input?.chain) ? input.chain
        : [{ agent: input?.agent ?? 'subagent', task: input?.task ?? '' }];
    tasks.forEach((task, index) => {
      const id = this.virtualChildId(session.id, toolCallId, index);
      if (this.sessions.has(id) || this.state.deletedVirtual[id]) return;
      const child = this.virtualChildFromResult(session, toolCallId, index, {
        agent: task.agent ?? 'subagent', task: task.task ?? '',
        status: index === 0 || Array.isArray(input?.tasks) ? 'running' : 'pending',
        messages: [], usage: null, startedAt: nowMs(), endedAt: null, cwd: task.cwd ?? input?.cwd,
      });
      this.sessions.set(id, child);
      this.emit('session.created', { sessionID: id, parentID: session.id, location: { directory: child.cwd } });
      this.emit('experimental.job.updated', {
        info: {
          id: `job_${shortHash(id)}`, kind: 'subagent', sessionID: session.id,
          status: 'running', childSessionID: id, time: { started: child.startedAt },
        },
      });
    });
  }

  applySubagentDetails(session, toolCallId, details, { final = false, input = null } = {}) {
    // pi-subagents durante o run: updates trazem details.progress[]
    // (AgentProgress com sessionFile/recentTools/recentOutput) e results
    // pode vir vazio; no final, results[] compactado.
    let results = details?.results;
    if ((!Array.isArray(results) || results.length === 0) && Array.isArray(details?.progress)) {
      results = details.progress.map((progress) => ({ agent: progress.agent, task: progress.task, progress }));
    }
    if (!Array.isArray(results)) return null;
    const inputTasks = Array.isArray(input?.tasks) ? input.tasks
      : Array.isArray(input?.chain) ? input.chain : [input ?? {}];
    let firstChildId = null;
    results.forEach((result, arrayIndex) => {
      const index = validChildIndex(result, arrayIndex);
      const child = this.virtualChildFromResult(
        session, toolCallId, index, result, undefined,
        inputTasks[index]?.task ?? input?.task ?? '', { partial: !final },
      );
      if (this.state.deletedVirtual[child.id]) return; // deletada pelo usuário: não ressuscita
      firstChildId ??= child.id;
      const existed = this.sessions.has(child.id);
      this.sessions.set(child.id, child);
      if (!existed) {
        this.emit('session.created', { sessionID: child.id, parentID: session.id, location: { directory: child.cwd } });
      }
      // Updates do pi-subagents chegam em rajada; cada content.updated faz
      // o app reler o transcript do filho. Coalesce p/ no máx. 10/s por
      // filho (trailing); criação, mudança de status e final são imediatos.
      const running = child.status === 'running' || child.status === 'pending';
      const emitNow = () => {
        this.emit('session.message.content.updated', { sessionID: child.id });
        this.emit('experimental.job.updated', {
          info: {
            id: `job_${shortHash(child.id)}`, kind: 'subagent', sessionID: session.id,
            status: running ? 'running' : (child.status === 'completed' ? 'completed' : 'error'),
            childSessionID: child.id, time: { started: child.startedAt },
          },
        });
      };
      const prevEmit = this._subagentEmitAt.get(child.id);
      const now = nowMs();
      if (!existed || final || !running || !prevEmit || prevEmit.status !== child.status || now - prevEmit.at >= 100) {
        if (prevEmit?.timer) clearTimeout(prevEmit.timer);
        this._subagentEmitAt.set(child.id, { at: now, status: child.status, timer: null });
        emitNow();
      } else if (!prevEmit.timer) {
        prevEmit.timer = setTimeout(() => {
          const entry = this._subagentEmitAt.get(child.id);
          if (entry) { entry.at = nowMs(); entry.timer = null; }
          emitNow();
        }, 100 - (now - prevEmit.at));
        prevEmit.timer.unref?.();
      }
    });
    return firstChildId;
  }

  toolContentWire(result) {
    const content = [];
    for (const block of result?.content ?? []) {
      if (block?.type === 'text') content.push({ type: 'text', text: truncate(String(block.text ?? ''), 20_000) });
      else if (block?.type === 'image' && block.data && block.mimeType) {
        content.push({ type: 'file', mime: block.mimeType, uri: `data:${block.mimeType};base64,${block.data}` });
      }
    }
    return content;
  }

  onToolUpdate(session, active, record) {
    const S = session.id;
    const cur = active.current;
    if (record.toolName === 'subagent') {
      const childId = this.applySubagentDetails(session, record.toolCallId, record.partialResult?.details, { input: active.toolCalls.get(record.toolCallId)?.input ?? record.args ?? null });
      if (cur) {
        this.emit('session.tool.progress', {
          sessionID: S, assistantMessageID: cur.wireId, id: record.toolCallId,
          metadata: { status: 'running', ...(childId ? { sessionID: childId } : {}) },
        });
      }
      return;
    }
    if (record.toolName === 'bash') {
      const shell = this.startShell(session, record.toolCallId, record.args ?? {});
      const text = textOfContent(record.partialResult?.content);
      if (text) shell.output = text.length > 1_000_000 ? text.slice(-1_000_000) : text;
      if (cur) {
        this.emit('session.tool.progress', {
          sessionID: S, assistantMessageID: cur.wireId, id: record.toolCallId,
          metadata: { status: 'running' },
        });
      }
    }
  }

  onToolEnd(session, active, record) {
    const S = session.id;
    const cur = active.current;
    const result = record.result ?? {};
    const metadata = {};
    if (record.toolName === 'subagent') {
      const childId = this.applySubagentDetails(session, record.toolCallId, result.details, { final: true, input: active.toolCalls.get(record.toolCallId)?.input ?? null });
      metadata.status = record.isError ? 'error' : 'completed';
      if (childId) metadata.sessionID = childId;
    }
    if (record.toolName === 'edit' && result.details?.patch) {
      const input = active.toolCalls.get(record.toolCallId)?.input ?? {};
      metadata.files = [{ file: input.path ?? '', patch: result.details.patch }];
    }
    if (record.toolName === 'bash') {
      const shell = this.startShell(session, record.toolCallId, active.toolCalls.get(record.toolCallId)?.input ?? {});
      shell.output = (textOfContent(result.content) || shell.output).slice(-1_000_000);
      shell.wire.status = 'exited';
      shell.wire.exit = record.isError ? 1 : 0;
      shell.wire.time = { ...shell.wire.time, completed: nowMs() };
      metadata.exit = shell.wire.exit;
      this.emit('shell.exited', { id: shell.wire.id, exit: shell.wire.exit, status: 'exited' });
    }
    if (!cur) return;
    const base = { sessionID: S, assistantMessageID: cur.wireId, id: record.toolCallId };
    if (record.isError) {
      const message = textOfContent(result.content) || 'Tool failed';
      this.emit('session.tool.failed', {
        ...base, error: { type: 'tool.execution', message: truncate(message, 2000) },
        content: this.toolContentWire(result), metadata,
      });
    } else {
      this.emit('session.tool.success', { ...base, content: this.toolContentWire(result), metadata });
    }
  }
}

// ---------- helpers locais ----------

function encodeCursorSafe(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function decodeCursorSafe(str) {
  try {
    const parsed = JSON.parse(Buffer.from(String(str), 'base64url').toString('utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch { return null; }
}

export function parseAgentMarkdown(text, fallbackName) {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!match) return { name: fallbackName, description: '', body: text.trim() };
  const front = {};
  for (const line of match[1].split('\n')) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(line.trim());
    if (kv) front[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
  }
  return {
    name: front.name || fallbackName,
    description: front.description ?? '',
    model: front.model || undefined,
    tools: front.tools || undefined,
    body: match[2].trim(),
  };
}

export { encodeCursorSafe, decodeCursorSafe, mimeFromName, textOfContent };
