// cli-ui.mjs — apresentação e menu interativo da CLI da ponte.
// Lógica pura separada (cores, clipboard, atualização) p/ testar sem TTY;
// o menu só liga com stdin+stdout TTY e restaura o terminal ao sair.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const UPDATE_REPO = 'deivid22srk/pi-mobile';

export function colorsEnabled({ isTTY, env = {} } = {}) {
  if (env.NO_COLOR !== undefined) return false;
  if (env.TERM === 'dumb') return false;
  return isTTY === true;
}

export function makePalette(enabled) {
  const wrap = (code) => (text) => (enabled ? `\x1b[${code}m${text}\x1b[0m` : String(text));
  return {
    bold: wrap('1'), dim: wrap('2'), cyan: wrap('36'), green: wrap('32'),
    yellow: wrap('33'), magenta: wrap('35'), red: wrap('31'),
  };
}

export function banner(palette) {
  const pi = palette.magenta('π');
  return [
    '',
    `  ${pi}  ${palette.bold('Pi Mobile')} ${palette.dim('· ponte do terminal')}`,
    `  ${palette.dim('──────────────────────────────')}`,
  ].join('\n');
}

export function statusLines(palette, { urls, piBin, sessionDir, defaultCwd }) {
  const lines = [`  ${palette.green('●')} ${palette.bold('Ponte no ar')}`];
  for (const url of urls) lines.push(`    ${palette.cyan(url)}`);
  lines.push(`    ${palette.dim('Pi:')} ${piBin}`);
  lines.push(`    ${palette.dim('Sessões:')} ${sessionDir}`);
  lines.push(`    ${palette.dim('Pasta padrão:')} ${defaultCwd}`);
  lines.push(`  ${palette.yellow('⚠')} Quem pareia executa código nesta máquina via Pi.`);
  lines.push(`    ${palette.dim('Use só em LAN confiável ou Tailscale/VPN.')}`);
  return lines.join('\n');
}

export function pairingLines(palette, { code, directLinks, json, minutes }) {
  const lines = [
    '',
    `  ${palette.bold('Pareamento')} ${palette.dim(`(uso único, expira em ~${minutes} min)`)}`,
    `    ${palette.dim('Código:')} ${palette.bold(code)}`,
  ];
  for (const link of directLinks) lines.push(`    ${palette.dim('Link:')}   ${palette.cyan(link)}`);
  lines.push(`    ${palette.dim('JSON:')}   ${palette.dim(json)}`);
  lines.push(`    ${palette.dim('No app: escaneie/cole o link ou o JSON, ou conecte')}`);
  lines.push(`    ${palette.dim('manualmente com username "pi" e a senha do pareamento.')}`);
  return lines.join('\n');
}

export function menuLine(palette) {
  const key = (k, label) => `${palette.bold(`[${k}]`)} ${label}`;
  return `  ${key('c', 'copiar link')}  ${key('n', 'novo código')}  ${key('u', 'atualização')}  ${key('i', 'instalar comando')}  ${key('q', 'sair')}`;
}

/** Comando de clipboard da plataforma, ou null (fallback OSC52/manual). */
export function clipboardCommand({ platform, env = {}, hasCommand = () => false } = {}) {
  if (env.TERMUX_VERSION !== undefined || String(env.PREFIX ?? '').includes('com.termux')) {
    return hasCommand('termux-clipboard-set') ? { cmd: 'termux-clipboard-set', args: [] } : null;
  }
  if (platform === 'darwin') return { cmd: 'pbcopy', args: [] };
  if (platform === 'win32') return { cmd: 'clip', args: [] };
  if (env.WAYLAND_DISPLAY && hasCommand('wl-copy')) return { cmd: 'wl-copy', args: [] };
  if (hasCommand('xclip')) return { cmd: 'xclip', args: ['-selection', 'clipboard'] };
  if (hasCommand('xsel')) return { cmd: 'xsel', args: ['--clipboard', '--input'] };
  return null;
}

export function osc52Sequence(text) {
  return `\x1b]52;c;${Buffer.from(String(text), 'utf8').toString('base64')}\x07`;
}

export function commandExists(cmd, env = process.env) {
  const dirs = String(env.PATH ?? '').split(':').filter(Boolean);
  return dirs.some((dir) => existsSync(join(dir, cmd)));
}

export function copyToClipboard(text, { platform = process.platform, env = process.env, stdout = process.stdout } = {}) {
  const found = clipboardCommand({ platform, env, hasCommand: (c) => commandExists(c, env) });
  if (!found) {
    // OSC52: muitos terminais aceitam; se não, o chamador mostra o texto.
    stdout.write(osc52Sequence(text));
    return Promise.resolve('osc52');
  }
  return new Promise((resolve) => {
    const child = spawn(found.cmd, found.args, { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', () => resolve(null));
    child.stdin.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? found.cmd : null));
    child.stdin.end(String(text));
  });
}

/** Raiz do repo a partir de bridge/src (../../ = repo). */
export function repoRoot() {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

export function runGit(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => resolve({ ok: false, out: '', err: String(e.message ?? e) }));
    child.on('close', (code) => resolve({ ok: code === 0, out: out.trim(), err: err.trim() }));
  });
}

export function compareUpdate(localSha, remoteSha) {
  if (!localSha || !remoteSha) return 'unknown';
  return localSha === remoteSha ? 'up-to-date' : 'update-available';
}

export function isOfficialOrigin(url) {
  const clean = String(url ?? '').trim().replace(/\/$/, '').replace(/\.git$/, '');
  return [
    // Só transporte autenticado: http/git:// são plaintext (MITM) e o
    // GitHub nem serve git:// desde 2022.
    `https://github.com/${UPDATE_REPO}`,
    `git@github.com:${UPDATE_REPO}`,
    `ssh://git@github.com/${UPDATE_REPO}`,
  ].includes(clean);
}

export async function checkBridgeUpdate({
  root = repoRoot(),
  fetchImpl = fetch,
  gitImpl = runGit,
} = {}) {
  const origin = await gitImpl(['remote', 'get-url', 'origin'], root);
  if (!origin.ok || !isOfficialOrigin(origin.out)) {
    return { status: 'error', message: 'Este diretório não é o clone de deivid22srk/pi-mobile; atualização automática desligada aqui.' };
  }
  const local = await gitImpl(['rev-parse', 'HEAD'], root);
  if (!local.ok || !/^[0-9a-f]{40}$/.test(local.out)) {
    return { status: 'error', message: 'Não achei um repositório git aqui (a ponte não foi clonada?). Atualize manualmente.' };
  }
  let remoteSha;
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${UPDATE_REPO}/commits/main`, {
      headers: { 'User-Agent': 'pi-mobile-bridge', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { status: 'error', message: `GitHub respondeu ${res.status} ao verificar atualização.` };
    remoteSha = (await res.json())?.sha;
    if (typeof remoteSha !== 'string' || !/^[0-9a-f]{40}$/.test(remoteSha)) remoteSha = null;
  } catch (err) {
    return { status: 'error', message: `Sem rede p/ verificar atualização: ${err?.message ?? err}` };
  }
  const status = compareUpdate(local.out, remoteSha);
  if (status === 'unknown') {
    return { status: 'error', message: 'GitHub não informou o commit remoto; tente de novo.' };
  }
  return {
    status,
    localSha: local.out,
    remoteSha,
    message: status === 'up-to-date'
      ? `Ponte atualizada (${local.out.slice(0, 7)}).`
      : `Versão nova da ponte no GitHub: ${local.out.slice(0, 7)} → ${String(remoteSha).slice(0, 7)} (se o clone divergiu, o pull ff-only recusa sem tocar em nada).`,
  };
}

export async function pullBridgeUpdate({ root = repoRoot(), gitImpl = runGit } = {}) {
  const origin = await gitImpl(['remote', 'get-url', 'origin'], root);
  if (!origin.ok || !isOfficialOrigin(origin.out)) {
    return { ok: false, message: 'Este diretório não é o clone de deivid22srk/pi-mobile; não vou dar pull aqui.' };
  }
  const pull = await gitImpl(['pull', '--ff-only'], root);
  if (!pull.ok) {
    return { ok: false, message: `git pull falhou: ${pull.err || pull.out || 'erro desconhecido'}` };
  }
  return { ok: true, message: 'Ponte atualizada. Reinicie a ponte (q e subir de novo) p/ usar a versão nova.' };
}

/**
 * Menu de teclas únicas em raw mode. handlers: {c, n, u, q} async.
 * Retorna função stop() que restaura o terminal. Ctrl+C chama q.
 */
export function startKeyMenu({ stdin = process.stdin, stdout = process.stdout, palette, handlers }) {
  if (!stdin.isTTY || !stdout.isTTY || typeof stdin.setRawMode !== 'function') return null;
  let busy = false;
  let stopped = false;
  const printMenu = () => stdout.write(`\n${menuLine(palette)}\n`);
  const onData = async (chunk) => {
    for (const ch of String(chunk)) await handleKey(ch.toLowerCase());
  };
  const handleKey = async (key) => {
    if (key === '\x03') { // Ctrl+C
      stop();
      await handlers.q?.();
      return;
    }
    if (busy || stopped) return;
    const handler = handlers[key];
    if (!handler) return;
    busy = true;
    try {
      await handler();
    } catch (err) {
      stdout.write(`  ${palette.red('Erro:')} ${err?.message ?? err}\n`);
    } finally {
      busy = false;
      if (!stopped && key !== 'q') printMenu();
    }
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    stdin.off('data', onData);
    try { stdin.setRawMode(false); } catch { /* terminal já fechou */ }
    stdin.pause();
  };
  stdin.setRawMode(true);
  stdin.resume();
  stdin.on('data', onData);
  printMenu();
  return stop;
}

// ---------- comando global `pi-mobile` ----------

export function bridgeBinPath() {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'pi-mobile-bridge.mjs');
}

export function installTargetDir({ home, env = {} } = {}) {
  return env.PI_MOBILE_BIN_DIR || join(home, '.local', 'bin');
}

export function pathIncludes(dir, env = {}) {
  return String(env.PATH ?? '').split(':').includes(dir);
}

/**
 * Instala wrapper `pi-mobile` em ~/.local/bin (sem sudo, idempotente).
 * Wrapper shell com caminho absoluto do bin: funciona de qualquer cwd e
 * sobrevive a git pull (aponta pro clone, não copia código).
 */
export async function installPiMobileCommand({
  home,
  env = process.env,
  binPath = bridgeBinPath(),
  fsImpl = null,
} = {}) {
  const fs = fsImpl ?? await import('node:fs/promises');
  const dir = installTargetDir({ home, env });
  const target = join(dir, 'pi-mobile');
  const quoted = `'${String(binPath).replace(/'/g, `'\\''`)}'`;
  const content = `#!/bin/sh\n# Pi Mobile bridge — gerado por pi-mobile-bridge --install\nexec node ${quoted} "$@"\n`;
  await fs.mkdir(dir, { recursive: true });
  let existing = null;
  try { existing = await fs.readFile(target, 'utf8'); } catch { /* novo */ }
  if (existing !== null && existing !== content && !existing.includes('gerado por pi-mobile-bridge --install')) {
    throw new Error(`${target} já existe e não foi criado pela ponte; não vou sobrescrever. Remova-o ou renomeie e tente de novo.`);
  }
  if (existing !== content) await fs.writeFile(target, content, { mode: 0o755 });
  await fs.chmod?.(target, 0o755).catch?.(() => {});
  return {
    target,
    dir,
    alreadyInstalled: existing === content,
    inPath: pathIncludes(dir, env),
    pathHint: `export PATH="$HOME/.local/bin:$PATH"`,
  };
}

export async function isPiMobileInstalled({ home, env = process.env, fsImpl = null } = {}) {
  const fs = fsImpl ?? await import('node:fs/promises');
  try {
    const content = await fs.readFile(join(installTargetDir({ home, env }), 'pi-mobile'), 'utf8');
    return content.includes('pi-mobile-bridge.mjs');
  } catch {
    return false;
  }
}
