// goal.mjs — leitura do goal do pi-goal-x p/ o GoalPanel do app.
//
// O pi-goal-x não expõe RPC p/ a ponte: o estado mora em disco.
//   - Pool: <cwd>/.pi/goals/active_goal_*.md (ou storageRoot custom),
//     arquivo = header JSON {version:3,id,objective,status,...} + corpo
//     markdown "# Goal Prompt\n<objective>\n## Progress...".
//   - Foco por sessão: entry custom "pi-goal-focus" no JSONL da sessão,
//     data {version:1,focusedGoalId,reason,storageRoot?}; a última válida
//     vence, focusedGoalId null = sem foco. Legado: "pi-goal-state" com
//     data.goal = record inteiro (sessões antigas, sem entry de foco).
// Semântica espelha o load do pi-goal-x (goal-focus.ts/goal-pool.ts):
// entry de foco presente decide sozinha; legado só vale sem foco.
//
// Só leitura, zero dependências. Nada aqui escreve em disco nem lança:
// qualquer ausência/corrupção degrada p/ null (= sem goal no painel).
//
// Limitações conhecidas (fora do escopo): settings do pi-goal-x
// (goalsRoot/autoSelect/rename) não são lidos — vale o storageRoot da
// entry de foco ou <cwd>/.pi/goals; sem watcher de arquivo, a mudança
// externa aparece no próximo turn_end/comando/recheck agendado; pool é
// relido a cada checagem (sem cache), com teto de varredura.

import { readdir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { activeEntries, parseSessionText } from './session-files.mjs';
import { isPlainObject, truncate } from './util.mjs';

const ACTIVE_GOAL_NAME = /^active_goal_.*\.md$/;
const MAX_POOL_FILES = 256; // teto de varredura do pool por checagem
const MAX_GOAL_FILE_BYTES = 4 * 1024 * 1024;
const OBJECTIVE_MAX_CHARS = 2000;
const REASON_MAX_CHARS = 500;
// budget_limited sem pauseReason: o painel mostra "paused" e sem reason
// o usuário não sabe por quê; reason sintético honesto (não é do arquivo).
const BUDGET_LIMITED_REASON = 'Limite de tokens atingido';

/** Status do pi-goal-x -> status do painel; desconhecido -> null (sem goal). */
export function mapGoalStatus(status) {
  switch (status) {
    case 'active': return 'active';
    case 'paused':
    case 'blocked':
    case 'budget_limited': return 'paused';
    case 'complete': return 'complete';
    default: return null;
  }
}

// Mesmo saneamento de id do pi-goal-x (safeIdPart): foco e header já vêm
// saneados, mas arquivo editado à mão pode divergir.
function safeIdPart(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'goal';
}

/** Índice da chave que fecha o objeto JSON inicial, ou -1. */
function findJsonObjectEnd(content) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < content.length; i += 1) {
    const char = content[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Objective do corpo ("# Goal Prompt" até "## Progress"); editável à mão. */
function extractObjectiveFromBody(body) {
  const lines = body.replace(/^\s+/, '').split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === '# Goal Prompt');
  if (start < 0) return body.trim() || undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === '## Progress') { end = i; break; }
  }
  return lines.slice(start + 1, end).join('\n').trim() || undefined;
}

/**
 * Parseia o texto de um active_goal_*.md. Retorna
 * {id, objective, status, pauseReason?} ou null (header ilegível ou
 * objective vazio). Status volta cru; quem chama mapeia com mapGoalStatus.
 */
export function parseGoalFileContent(content) {
  if (typeof content !== 'string') return null;
  const text = content.replace(/^\uFEFF/, '');
  const end = findJsonObjectEnd(text);
  if (end < 0) return null;
  let raw;
  try {
    raw = JSON.parse(text.slice(0, end + 1));
  } catch {
    return null;
  }
  if (!isPlainObject(raw)) return null;
  const objective = extractObjectiveFromBody(text.slice(end + 1))
    ?? (typeof raw.objective === 'string' ? raw.objective.trim() : '');
  if (!objective) return null;
  return {
    id: typeof raw.id === 'string' && raw.id ? safeIdPart(raw.id) : null,
    objective,
    status: typeof raw.status === 'string' ? raw.status : null,
    ...(typeof raw.pauseReason === 'string' && raw.pauseReason.trim()
      ? { pauseReason: raw.pauseReason.trim() }
      : {}),
  };
}

/**
 * Objective p/ o painel: multilinha preservado (o painel renderiza o
 * texto inteiro), sem marcador markdown no início das linhas, cap
 * generoso de 2000 chars só p/ arquivo editado à mão não estourar o wire.
 */
export function objectiveText(objective) {
  const lines = String(objective ?? '').split(/\r?\n/).map((rawLine) => rawLine
    .replace(/^\s*#{1,6}\s+/, '')
    .replace(/^\s*[-*+]\s+/, '')
    .replace(/^\s*>\s+/, '')
    .trimEnd());
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return truncate(lines.join('\n').trim(), OBJECTIVE_MAX_CHARS);
}

function toWireGoal(record) {
  const status = mapGoalStatus(record?.status);
  if (!status) return null;
  const objective = objectiveText(record.objective);
  if (!objective) return null;
  const reason = record.pauseReason
    ? truncate(record.pauseReason, REASON_MAX_CHARS)
    : (record.status === 'budget_limited' ? BUDGET_LIMITED_REASON : null);
  return {
    objective,
    status,
    ...(reason ? { reason } : {}),
  };
}

/**
 * Foco + legado a partir das entries da branch ativa (ordem cronológica).
 * Retorna {focus, legacyGoal}: focus = {focusedGoalId, storageRoot?} da
 * última entry pi-goal-focus válida (version 1) ou null se nenhuma;
 * legacyGoal = record da última pi-goal-state ou null.
 */
export function goalFocusFromEntries(entries) {
  let focus = null;
  let legacyGoal = null;
  let legacySeen = false;
  const list = Array.isArray(entries) ? entries : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const entry = list[i];
    if (!isPlainObject(entry) || entry.type !== 'custom') continue;
    if (!focus && entry.customType === 'pi-goal-focus' && isPlainObject(entry.data)
      && entry.data.version === 1) {
      const focusedGoalId = typeof entry.data.focusedGoalId === 'string'
        && entry.data.focusedGoalId.trim()
        ? safeIdPart(entry.data.focusedGoalId)
        : null;
      focus = {
        focusedGoalId,
        ...(typeof entry.data.storageRoot === 'string' && entry.data.storageRoot
          ? { storageRoot: entry.data.storageRoot }
          : {}),
      };
    }
    if (!legacySeen && entry.customType === 'pi-goal-state') {
      legacySeen = true;
      const goal = isPlainObject(entry.data) ? entry.data.goal : null;
      if (isPlainObject(goal) && typeof goal.objective === 'string' && goal.objective.trim()) {
        legacyGoal = {
          id: typeof goal.id === 'string' && goal.id ? safeIdPart(goal.id) : null,
          objective: goal.objective,
          status: typeof goal.status === 'string' ? goal.status : null,
          ...(typeof goal.pauseReason === 'string' && goal.pauseReason.trim()
            ? { pauseReason: goal.pauseReason.trim() }
            : {}),
        };
      }
    }
    if (focus && legacySeen) break;
  }
  return { focus, legacyGoal };
}

async function readPoolGoal(poolDir, goalId) {
  let dirents;
  try {
    const info = await stat(poolDir);
    if (!info.isDirectory()) return null;
    dirents = await readdir(poolDir, { withFileTypes: true });
  } catch {
    return null; // sem .pi/goals (package ausente) = sem goal
  }
  const names = dirents
    .filter((d) => (d.isFile() || d.isSymbolicLink()) && ACTIVE_GOAL_NAME.test(d.name))
    .map((d) => d.name)
    // Nome termina em _<safeId>.md: candidatos prováveis primeiro; entre
    // duplicados do mesmo id, o mais novo (prefixo timestamp) primeiro.
    .sort((a, b) => {
      const aHit = a.endsWith(`_${goalId}.md`) ? 0 : 1;
      const bHit = b.endsWith(`_${goalId}.md`) ? 0 : 1;
      return aHit - bHit || (a < b ? 1 : a > b ? -1 : 0);
    })
    .slice(0, MAX_POOL_FILES);
  for (const name of names) {
    try {
      const file = join(poolDir, name);
      const info = await stat(file);
      if (!info.isFile() || info.size > MAX_GOAL_FILE_BYTES) continue;
      const record = parseGoalFileContent(await readFile(file, 'utf8'));
      if (record?.id === goalId) return record;
    } catch { /* arquivo ilegível/malformado: próximo candidato */ }
  }
  return null;
}

/**
 * Goal wire {objective, status, reason?} da sessão, ou null.
 * Aceita entries da branch ativa ou o texto JSONL cru da sessão.
 * storageRoot da entry de foco é o diretório do pool (absoluto, gravado
 * pelo próprio pi-goal-x no arquivo de sessão do usuário); inválido ou
 * inexistente degrada p/ null em vez de ler outro lugar.
 */
export async function resolveGoalForSession({ entries, sessionFileText, cwd } = {}) {
  let list = entries;
  if (!Array.isArray(list)) {
    if (typeof sessionFileText !== 'string') return null;
    const record = parseSessionText(sessionFileText, '');
    if (!record) return null;
    list = activeEntries(record);
  }
  const { focus, legacyGoal } = goalFocusFromEntries(list);

  if (focus) {
    if (!focus.focusedGoalId) return null;
    let poolDir;
    if (focus.storageRoot !== undefined) {
      // O writer grava root absoluto resolvido; relativo/NUL é forjado.
      if (!isAbsolute(focus.storageRoot) || focus.storageRoot.includes('\0')) return null;
      poolDir = focus.storageRoot;
    } else {
      if (typeof cwd !== 'string' || !cwd) return null;
      poolDir = join(cwd, '.pi', 'goals');
    }
    const record = await readPoolGoal(poolDir, focus.focusedGoalId);
    return record ? toWireGoal(record) : null;
  }

  if (legacyGoal) {
    // Legado completo não refoca (mesma regra do load do pi-goal-x).
    if (legacyGoal.status === 'complete') return null;
    if (legacyGoal.id && typeof cwd === 'string' && cwd) {
      const fresher = await readPoolGoal(join(cwd, '.pi', 'goals'), legacyGoal.id);
      if (fresher) return toWireGoal(fresher);
    }
    return toWireGoal(legacyGoal);
  }

  return null;
}

/**
 * O painel manda sendCommand name="goal" text="pause|resume|clear", mas
 * no pi-goal-x "/goal pause" é drafting com tópico "pause"; os comandos
 * reais são /goal-pause etc. Traduz só com o comando real no catálogo;
 * sem pi-goal-x, null (comportamento atual preservado).
 *
 * Clear de goal complete vai p/ /goal-unfocus: no load o pi-goal-x
 * desfoca goal completo internamente, então /goal-clear vira só um
 * notify sem appendar foco null — e o painel (que lê foco+pool do
 * disco) ficaria preso no complete p/ sempre. /goal-unfocus appenda o
 * foco null que o painel precisa. Sem goal-unfocus no catálogo, cai
 * p/ /goal-clear (comportamento anterior).
 */
export function translateGoalCommand(name, text, commandNames, currentStatus = null) {
  if (name !== 'goal') return null;
  const verb = typeof text === 'string' ? text.trim() : '';
  if (verb !== 'pause' && verb !== 'resume' && verb !== 'clear') return null;
  const known = (command) => Array.isArray(commandNames) && commandNames.includes(command);
  if (verb === 'clear' && currentStatus === 'complete' && known('goal-unfocus')) {
    return 'goal-unfocus';
  }
  const translated = `goal-${verb}`;
  return known(translated) ? translated : null;
}
