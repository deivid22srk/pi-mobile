// cli-ui.test.mjs — lógica pura da CLI (sem TTY de verdade).
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  checkBridgeUpdate, clipboardCommand, colorsEnabled, compareUpdate,
  installPiMobileCommand, isPiMobileInstalled, makePalette, menuLine,
  osc52Sequence, pathIncludes,
} from '../src/cli-ui.mjs';

test('cores: TTY sim, NO_COLOR/dumb/pipe não', () => {
  assert.equal(colorsEnabled({ isTTY: true, env: {} }), true);
  assert.equal(colorsEnabled({ isTTY: false, env: {} }), false);
  assert.equal(colorsEnabled({ isTTY: true, env: { NO_COLOR: '1' } }), false);
  assert.equal(colorsEnabled({ isTTY: true, env: { TERM: 'dumb' } }), false);
  assert.equal(makePalette(false).bold('x'), 'x');
  assert.ok(makePalette(true).bold('x').includes('\x1b['));
  assert.ok(menuLine(makePalette(false)).includes('[c] copiar link'));
});

test('clipboard: Termux, macOS, Wayland, X11, fallback null+OSC52', () => {
  const has = (list) => (c) => list.includes(c);
  assert.equal(clipboardCommand({ platform: 'linux', env: { TERMUX_VERSION: '1' }, hasCommand: has(['termux-clipboard-set']) }).cmd, 'termux-clipboard-set');
  assert.equal(clipboardCommand({ platform: 'linux', env: { TERMUX_VERSION: '1' }, hasCommand: has([]) }), null);
  assert.equal(clipboardCommand({ platform: 'darwin', env: {}, hasCommand: has([]) }).cmd, 'pbcopy');
  assert.equal(clipboardCommand({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-1' }, hasCommand: has(['wl-copy', 'xclip']) }).cmd, 'wl-copy');
  assert.equal(clipboardCommand({ platform: 'linux', env: {}, hasCommand: has(['xsel']) }).cmd, 'xsel');
  assert.equal(clipboardCommand({ platform: 'linux', env: {}, hasCommand: has([]) }), null);
  assert.equal(osc52Sequence('abc'), `\x1b]52;c;${Buffer.from('abc').toString('base64')}\x07`);
});

test('atualização da ponte: comparação e check com git/fetch falsos', async () => {
  assert.equal(compareUpdate('a'.repeat(40), 'a'.repeat(40)), 'up-to-date');
  assert.equal(compareUpdate('a'.repeat(40), 'b'.repeat(40)), 'update-available');
  assert.equal(compareUpdate('', 'b'.repeat(40)), 'unknown');
  const gitOk = async (args) => args[0] === 'remote'
    ? { ok: true, out: 'https://github.com/deivid22srk/pi-mobile.git', err: '' }
    : { ok: true, out: 'a'.repeat(40), err: '' };
  const fetchNew = async () => ({ ok: true, json: async () => ({ sha: 'b'.repeat(40) }) });
  const check = await checkBridgeUpdate({ root: '/x', gitImpl: gitOk, fetchImpl: fetchNew });
  assert.equal(check.status, 'update-available');
  const noGit = await checkBridgeUpdate({ root: '/x', gitImpl: async () => ({ ok: false, out: '', err: 'no' }), fetchImpl: fetchNew });
  assert.equal(noGit.status, 'error');
  const noNet = await checkBridgeUpdate({
    root: '/x', gitImpl: gitOk,
    fetchImpl: async () => { throw new Error('ENOTFOUND'); },
  });
  assert.equal(noNet.status, 'error');
  assert.ok(noNet.message.includes('Sem rede'));
});

test('install: wrapper em ~/.local/bin, idempotente, PATH detectado', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pi-home-'));
  const env = { PATH: '/usr/bin' };
  assert.equal(await isPiMobileInstalled({ home, env }), false);
  const first = await installPiMobileCommand({ home, env, binPath: '/repo/bridge/bin/pi-mobile-bridge.mjs' });
  assert.equal(first.target, join(home, '.local', 'bin', 'pi-mobile'));
  assert.equal(first.alreadyInstalled, false);
  assert.equal(first.inPath, false);
  const content = await readFile(first.target, 'utf8');
  assert.ok(content.includes("exec node '/repo/bridge/bin/pi-mobile-bridge.mjs' \"$@\""));
  assert.ok((await stat(first.target)).mode & 0o100);
  const second = await installPiMobileCommand({ home, env, binPath: '/repo/bridge/bin/pi-mobile-bridge.mjs' });
  assert.equal(second.alreadyInstalled, true);
  assert.equal(await isPiMobileInstalled({ home, env }), true);
  assert.equal(pathIncludes(join(home, '.local', 'bin'), { PATH: `${join(home, '.local', 'bin')}:/usr/bin` }), true);
});

test('install: não sobrescreve arquivo alheio', async () => {
  const { mkdtemp, mkdir, writeFile, readFile } = await import('node:fs/promises');
  const home = await mkdtemp(join(tmpdir(), 'pi-home-'));
  await mkdir(join(home, '.local', 'bin'), { recursive: true });
  await writeFile(join(home, '.local', 'bin', 'pi-mobile'), '#!/bin/sh\necho meu\n');
  await assert.rejects(
    installPiMobileCommand({ home, env: { PATH: '' }, binPath: '/x/pi-mobile-bridge.mjs' }),
    /não vou sobrescrever/,
  );
  assert.ok((await readFile(join(home, '.local', 'bin', 'pi-mobile'), 'utf8')).includes('echo meu'));
});

test('origin oficial: igualdade exata, substring maliciosa recusada', async () => {
  const { isOfficialOrigin, pullBridgeUpdate } = await import('../src/cli-ui.mjs');
  assert.equal(isOfficialOrigin('https://github.com/deivid22srk/pi-mobile.git'), true);
  assert.equal(isOfficialOrigin('git@github.com:deivid22srk/pi-mobile'), true);
  assert.equal(isOfficialOrigin('ssh://git@github.com/deivid22srk/pi-mobile'), true);
  assert.equal(isOfficialOrigin('http://github.com/deivid22srk/pi-mobile'), false);
  assert.equal(isOfficialOrigin('git://github.com/deivid22srk/pi-mobile'), false);
  assert.equal(isOfficialOrigin('https://evil.com/deivid22srk/pi-mobile'), false);
  assert.equal(isOfficialOrigin('https://github.com/deivid22srk/pi-mobile-evil.git'), false);
  const evil = await pullBridgeUpdate({
    root: '/x',
    gitImpl: async () => ({ ok: true, out: 'https://evil.com/deivid22srk/pi-mobile', err: '' }),
  });
  assert.equal(evil.ok, false);
});
