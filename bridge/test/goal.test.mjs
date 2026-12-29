// Testes do goal do pi-goal-x (src/goal.mjs): fixtures nos formatos reais
// do package — active_goal_*.md com header JSON + corpo markdown, entries
// custom pi-goal-focus/pi-goal-state no JSONL da sessão.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  goalFocusFromEntries,
  mapGoalStatus,
  objectiveText,
  parseGoalFileContent,
  resolveGoalForSession,
  translateGoalCommand,
} from '../src/goal.mjs';

function goalFileText({
  id = 'goal-1', objective = 'Terminar a ponte', status = 'active', pauseReason,
  bodyObjective,
} = {}) {
  const header = {
    version: 3, id, objective, status, autoContinue: true,
    usage: { tokensUsed: 1234, activeSeconds: 60 }, sisyphus: false,
    createdAt: '2026-12-29T10:00:00.000Z', updatedAt: '2026-12-29T11:00:00.000Z',
    ...(pauseReason ? { pauseReason } : {}),
  };
  return `${JSON.stringify(header, null, 2)}\n\n# Goal Prompt\n\n${bodyObjective ?? objective}\n\n## Progress\n\n- Status: ${status}\n`;
}

let entrySeq = 0;
function customEntry(customType, data) {
  entrySeq += 1;
  return {
    type: 'custom', id: entrySeq.toString(16).padStart(8, '0'),
    parentId: null, timestamp: '2026-12-29T10:00:00.000Z', customType, data,
  };
}
function focusEntry(focusedGoalId, extra = {}) {
  return customEntry('pi-goal-focus', {
    version: 1, focusedGoalId, reason: focusedGoalId ? 'created' : 'cleared', ...extra,
  });
}

async function project(t, { goals = [], poolDir = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pi-goal-test-'));
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => {}));
  const cwd = join(root, 'project');
  await mkdir(cwd, { recursive: true });
  const pool = poolDir ?? join(cwd, '.pi', 'goals');
  if (goals.length) {
    await mkdir(pool, { recursive: true });
    for (const [name, text] of goals) await writeFile(join(pool, name), text);
  }
  return { root, cwd, pool };
}

test('mapGoalStatus: active/paused/blocked/budget_limited/complete/desconhecido', () => {
  assert.equal(mapGoalStatus('active'), 'active');
  assert.equal(mapGoalStatus('paused'), 'paused');
  assert.equal(mapGoalStatus('blocked'), 'paused');
  assert.equal(mapGoalStatus('budget_limited'), 'paused');
  assert.equal(mapGoalStatus('complete'), 'complete');
  assert.equal(mapGoalStatus('drafting'), null);
  assert.equal(mapGoalStatus(undefined), null);
  assert.equal(mapGoalStatus(null), null);
});

test('parseGoalFileContent: header JSON + objective do corpo (editado à mão vence)', () => {
  const record = parseGoalFileContent(goalFileText({
    objective: 'Objective do header {com} "aspas"',
    bodyObjective: 'Objective editado no corpo\nsegunda linha',
    status: 'blocked', pauseReason: ' esperando credencial ',
  }));
  assert.deepEqual(record, {
    id: 'goal-1',
    objective: 'Objective editado no corpo\nsegunda linha',
    status: 'blocked',
    pauseReason: 'esperando credencial',
  });
});

test('parseGoalFileContent: sem corpo usa header; malformado/sem objective é null', () => {
  const headerOnly = JSON.stringify({ version: 3, id: 'g2', objective: 'Só header', status: 'active' });
  assert.equal(parseGoalFileContent(headerOnly).objective, 'Só header');
  assert.equal(parseGoalFileContent('não é json\n# Goal Prompt\n\nx'), null);
  assert.equal(parseGoalFileContent('{"id":"g","objective":""'), null, 'JSON truncado');
  assert.equal(parseGoalFileContent(JSON.stringify({ id: 'g', objective: '  ', status: 'active' })), null);
  assert.equal(parseGoalFileContent(''), null);
  assert.equal(parseGoalFileContent(null), null);
});

test('objectiveText: multilinha preservado, sem marcador, cap generoso de 2000', () => {
  assert.equal(objectiveText('\n\n## Título do goal\nresto'), 'Título do goal\nresto');
  assert.equal(objectiveText('- item do goal\n- segundo item'), 'item do goal\nsegundo item');
  assert.equal(objectiveText('linha um\n\nlinha três'), 'linha um\n\nlinha três');
  assert.equal(objectiveText('x'.repeat(300)).length, 300, 'não trunca mais em 200');
  assert.equal(objectiveText('x'.repeat(3000)).length, 2000);
  assert.equal(objectiveText('   \n'), '');
});

test('resolve: foco + pool -> goal wire (active, paused c/ reason, blocked, complete)', async (t) => {
  const cases = [
    [{ status: 'active' }, { objective: 'Terminar a ponte', status: 'active' }],
    [{ status: 'paused', pauseReason: 'usuário pausou' },
      { objective: 'Terminar a ponte', status: 'paused', reason: 'usuário pausou' }],
    [{ status: 'blocked', pauseReason: 'sem rede' },
      { objective: 'Terminar a ponte', status: 'paused', reason: 'sem rede' }],
    [{ status: 'budget_limited' },
      { objective: 'Terminar a ponte', status: 'paused', reason: 'Limite de tokens atingido' }],
    [{ status: 'budget_limited', pauseReason: 'budget de 100k estourado' },
      { objective: 'Terminar a ponte', status: 'paused', reason: 'budget de 100k estourado' }],
    [{ status: 'complete' }, { objective: 'Terminar a ponte', status: 'complete' }],
    [{ status: 'inventado' }, null],
  ];
  for (const [fileOpts, expected] of cases) {
    const { cwd } = await project(t, {
      goals: [['active_goal_20261229100000_goal-1.md', goalFileText(fileOpts)]],
    });
    const goal = await resolveGoalForSession({ entries: [focusEntry('goal-1')], cwd });
    assert.deepEqual(goal, expected, `status ${fileOpts.status}`);
  }
});

test('resolve: sem foco, foco null (última vence), id fora do pool, sem .pi/goals', async (t) => {
  const { cwd } = await project(t, {
    goals: [['active_goal_20261229100000_goal-1.md', goalFileText()]],
  });
  assert.equal(await resolveGoalForSession({ entries: [], cwd }), null, 'pool sem foco não vaza p/ sessão');
  assert.equal(
    await resolveGoalForSession({ entries: [focusEntry('goal-1'), focusEntry(null)], cwd }),
    null, 'última entry de foco vence',
  );
  assert.equal(
    await resolveGoalForSession({ entries: [focusEntry('goal-inexistente')], cwd }),
    null,
  );
  const empty = await project(t);
  assert.equal(
    await resolveGoalForSession({ entries: [focusEntry('goal-1')], cwd: empty.cwd }),
    null, 'sem .pi/goals (package ausente)',
  );
});

test('resolve: pool com vários goals escolhe o focado; objective longo/multilinha inteiro', async (t) => {
  const longObjective = `Fazer ${'muito '.repeat(60)}bem feito\nsegunda linha do objective`;
  const { cwd } = await project(t, {
    goals: [
      ['active_goal_20261229090000_goal-1.md', goalFileText({ id: 'goal-1', objective: 'Outro goal' })],
      ['active_goal_20261229100000_goal-2.md', goalFileText({ id: 'goal-2', objective: longObjective })],
      ['active_goal_quebrado.md', 'lixo sem header'],
      ['anotacoes.md', goalFileText({ id: 'goal-3', objective: 'Fora do padrão active_goal' })],
    ],
  });
  const goal = await resolveGoalForSession({ entries: [focusEntry('goal-2')], cwd });
  assert.equal(goal.status, 'active');
  assert.equal(goal.objective, longObjective);
});

test('resolve: storageRoot custom da entry de foco', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-goal-root-'));
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => {}));
  const pool = join(root, 'pool-externo');
  const { cwd } = await project(t, {
    poolDir: pool,
    goals: [['active_goal_20261229100000_goal-1.md', goalFileText()]],
  });
  assert.deepEqual(
    await resolveGoalForSession({ entries: [focusEntry('goal-1', { storageRoot: pool })], cwd }),
    { objective: 'Terminar a ponte', status: 'active' },
  );
  assert.equal(
    await resolveGoalForSession({
      entries: [focusEntry('goal-1', { storageRoot: join(root, 'nao-existe') })], cwd,
    }),
    null, 'storageRoot inexistente não cai p/ pool padrão',
  );
  assert.equal(
    await resolveGoalForSession({
      entries: [focusEntry('goal-1', { storageRoot: 'relativo/goals' })], cwd,
    }),
    null, 'storageRoot relativo é forjado (writer grava absoluto)',
  );
});

test('resolve: legado pi-goal-state sem foco (pool fresco vence; completo não refoca)', async (t) => {
  const legacy = (goal) => customEntry('pi-goal-state', { version: 3, goal });
  const { cwd } = await project(t, {
    goals: [['active_goal_20261229100000_goal-1.md',
      goalFileText({ status: 'paused', pauseReason: 'estado atual no pool' })]],
  });
  assert.deepEqual(
    await resolveGoalForSession({
      entries: [legacy({ id: 'goal-1', objective: 'Terminar a ponte', status: 'active' })], cwd,
    }),
    { objective: 'Terminar a ponte', status: 'paused', reason: 'estado atual no pool' },
    'arquivo do pool é mais novo que o record legado',
  );

  const empty = await project(t);
  assert.deepEqual(
    await resolveGoalForSession({
      entries: [legacy({ id: 'goal-9', objective: 'Goal antigo', status: 'blocked', pauseReason: 'travado' })],
      cwd: empty.cwd,
    }),
    { objective: 'Goal antigo', status: 'paused', reason: 'travado' },
    'sem pool, vale o record legado inteiro',
  );
  assert.equal(
    await resolveGoalForSession({
      entries: [legacy({ id: 'goal-9', objective: 'Goal antigo', status: 'complete' })],
      cwd: empty.cwd,
    }),
    null, 'legado completo não refoca',
  );
  assert.equal(
    await resolveGoalForSession({
      entries: [
        legacy({ id: 'goal-9', objective: 'Goal antigo', status: 'active' }),
        focusEntry(null),
      ],
      cwd: empty.cwd,
    }),
    null, 'entry de foco presente decide sozinha, legado ignorado',
  );
});

test('resolve: sessionFileText (JSONL cru) e foco em branch abandonada não conta', async (t) => {
  const { cwd } = await project(t, {
    goals: [['active_goal_20261229100000_goal-1.md', goalFileText()]],
  });
  const header = { type: 'session', version: 3, id: 'ses_x', timestamp: '2026-12-29T10:00:00.000Z', cwd };
  const focus = { ...focusEntry('goal-1'), id: '00000001', parentId: null };
  const user = {
    type: 'message', id: '00000002', parentId: '00000001',
    timestamp: '2026-12-29T10:01:00.000Z',
    message: { role: 'user', content: 'oi', timestamp: 1 },
  };
  const text = [header, focus, user].map((e) => JSON.stringify(e)).join('\n');
  assert.deepEqual(
    await resolveGoalForSession({ sessionFileText: text, cwd }),
    { objective: 'Terminar a ponte', status: 'active' },
  );
  // Leaf em outra branch (sem passar pelo foco): foco abandonado não vale.
  const otherLeaf = { ...user, id: '00000003', parentId: null };
  const branched = [header, focus, otherLeaf].map((e) => JSON.stringify(e)).join('\n');
  assert.equal(await resolveGoalForSession({ sessionFileText: branched, cwd }), null);
  assert.equal(await resolveGoalForSession({ sessionFileText: 'lixo', cwd }), null);
  assert.equal(await resolveGoalForSession({ cwd }), null);
});

test('goalFocusFromEntries: entry de foco inválida não mascara a válida anterior', () => {
  const invalid = customEntry('pi-goal-focus', { version: 2, focusedGoalId: 'goal-x' });
  const { focus } = goalFocusFromEntries([focusEntry('goal-1'), invalid]);
  assert.equal(focus.focusedGoalId, 'goal-1');
});

test('translateGoalCommand: só verbo exato + comando real no catálogo', () => {
  const catalog = ['goal', 'goal-pause', 'goal-resume', 'goal-clear', 'goal-unfocus', 'compact'];
  assert.equal(translateGoalCommand('goal', 'pause', catalog), 'goal-pause');
  assert.equal(translateGoalCommand('goal', 'resume', catalog), 'goal-resume');
  assert.equal(translateGoalCommand('goal', 'clear', catalog), 'goal-clear');
  // B1: clear de complete desfoca (clear viraria notify sem foco null).
  assert.equal(translateGoalCommand('goal', 'clear', catalog, 'complete'), 'goal-unfocus');
  assert.equal(translateGoalCommand('goal', 'clear', catalog, 'active'), 'goal-clear');
  assert.equal(translateGoalCommand('goal', 'clear', catalog, 'paused'), 'goal-clear');
  assert.equal(translateGoalCommand('goal', 'pause', catalog, 'complete'), 'goal-pause');
  assert.equal(
    translateGoalCommand('goal', 'clear', ['goal', 'goal-clear'], 'complete'),
    'goal-clear', 'sem goal-unfocus no catálogo cai p/ clear',
  );
  assert.equal(translateGoalCommand('goal', ' pause ', catalog), 'goal-pause');
  assert.equal(translateGoalCommand('goal', 'pause agora', catalog), null, 'tópico de drafting não traduz');
  assert.equal(translateGoalCommand('goal', 'terminar a ponte', catalog), null);
  assert.equal(translateGoalCommand('goal', '', catalog), null);
  assert.equal(translateGoalCommand('goal', undefined, catalog), null);
  assert.equal(translateGoalCommand('goal-pause', 'pause', catalog), null);
  assert.equal(translateGoalCommand('goal', 'pause', ['goal', 'compact']), null, 'sem pi-goal-x mantém atual');
  assert.equal(translateGoalCommand('goal', 'pause', []), null);
  assert.equal(translateGoalCommand('goal', 'pause', undefined), null);
});
