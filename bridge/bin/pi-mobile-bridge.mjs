#!/usr/bin/env node
// pi-mobile-bridge / pi-mobile: ponte entre o app Pi Mobile (Android) e o
// Pi (pi.dev) nesta máquina. Sem flags sobe o servidor e imprime o
// pareamento (com menu interativo se for terminal); --pair só imprime um
// código novo e sai; --install cria o comando global `pi-mobile`.

import { homedir, hostname } from 'node:os';
import { CredentialStore, discoverUrls, pairingLink, resolveConfig } from '../src/config.mjs';
import { createBridge } from '../src/server.mjs';
import {
  banner, checkBridgeUpdate, colorsEnabled, copyToClipboard,
  installPiMobileCommand, isPiMobileInstalled, makePalette, pairingLines,
  pullBridgeUpdate, startKeyMenu, statusLines,
} from '../src/cli-ui.mjs';

const HELP = `pi-mobile — ponte Pi Mobile <-> Pi (pi.dev)

Uso:
  pi-mobile [opções]           sobe a ponte e imprime o pareamento
  pi-mobile --pair            imprime um código/link de pareamento novo e sai
  pi-mobile --install         instala o comando global pi-mobile em ~/.local/bin

No terminal, com a ponte no ar: [c] copiar link  [n] novo código
[u] verificar atualização da ponte  [i] instalar comando pi-mobile  [q] sair

Opções:
  --host <ip>          bind (default 0.0.0.0, LAN/Tailscale)
  --port <n>           porta (default 49374)
  --pi-bin <path>      binário do Pi (default: pi no PATH; env PI_BIN)
  --cwd <dir>          pasta padrão das sessões novas (default: pasta atual)
  --agent-dir <dir>    agent dir do Pi (default ~/.pi/agent)
  --session-dir <dir>  diretório de sessões do Pi
  --state-dir <dir>    estado da ponte (token, pareamento)
  --tmp-dir <dir>      uploads temporários
  --password <senha>   senha extra aceita no Basic (além do token)
  --approve            passa --approve ao Pi (confia em config do projeto)
  --no-approve         passa --no-approve ao Pi
  --extension <path>   extensão extra do Pi (além da subagent embutida)
  --no-pair            não gera código de pareamento ao subir
  --help, --version

Ambiente: PI_BIN, PI_BRIDGE_HOST, PI_BRIDGE_PORT, PI_BRIDGE_PASSWORD,
PI_BRIDGE_STATE_DIR, PI_CODING_AGENT_DIR, PI_CODING_AGENT_SESSION_DIR.
NO_COLOR desliga as cores.

Segurança: quem alcança a ponte e pareia executa código nesta máquina
(ferramentas do Pi, bash). Use só em LAN confiável ou Tailscale/VPN.
Username do Basic: pi (a senha é o token do pareamento).
`;

const palette = makePalette(colorsEnabled({ isTTY: process.stdout.isTTY, env: process.env }));

function printPairing(config, credentials) {
  const { code, expiresAt } = credentials.createPairingCode();
  const urls = discoverUrls(config.host, config.port);
  const link = pairingLink(code, urls, hostname());
  const minutes = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000));
  console.log(pairingLines(palette, { code, directLinks: link.directLinks, json: link.json, minutes }));
  console.log('');
  return link;
}

async function runInstall() {
  const result = await installPiMobileCommand({ home: homedir() });
  console.log(result.alreadyInstalled
    ? `  Comando pi-mobile já instalado: ${result.target}`
    : `  ${palette.green('✓')} Comando pi-mobile instalado: ${result.target}`);
  if (!result.inPath) {
    console.log(`  ${palette.yellow('⚠')} ${result.dir} não está no PATH. Adicione ao ~/.bashrc ou ~/.zshrc:`);
    console.log(`      ${result.pathHint}`);
  }
  console.log('  Uso: pi-mobile        (sobe a ponte)');
  console.log('       pi-mobile --pair (código novo)');
}

async function main() {
  let config;
  try {
    config = resolveConfig(process.argv.slice(2), process.env);
  } catch (err) {
    console.error(`pi-mobile: ${err.message}`);
    console.error('Rode com --help para ver as opções.');
    process.exit(2);
  }
  if (config.help) { console.log(HELP); return; }
  if (config.version) { console.log('pi-mobile-bridge 0.1.0'); return; }
  if (config.install) { await runInstall(); return; }

  const credentials = new CredentialStore(config.stateDir);
  credentials.ensureToken();

  if (config.pair) {
    printPairing(config, credentials);
    console.log('Se a ponte ainda não estiver rodando, suba com: pi-mobile');
    return;
  }

  const bridge = await createBridge(config, {
    log: (event, fields) => console.error(`[bridge] ${event}`, JSON.stringify(fields)),
  });
  const { port } = await bridge.listen();
  config.port = port;
  const urls = discoverUrls(config.host, port);
  console.log(banner(palette));
  console.log(statusLines(palette, {
    urls, piBin: config.piBin, sessionDir: config.sessionDir, defaultCwd: config.defaultCwd,
  }));
  let currentLink = config.noPair ? null : printPairing(config, credentials);
  if (!(await isPiMobileInstalled({ home: homedir() }))) {
    console.log(`  ${palette.dim('Dica: rode pi-mobile-bridge --install p/ subir com só `pi-mobile`.')}`);
  }

  let stopMenu = null;
  let closing = false;
  const shutdown = async (signal) => {
    if (closing) process.exit(1);
    closing = true;
    stopMenu?.();
    console.log(`\nEncerrando (${signal})...`);
    await bridge.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  let updateAvailable = false;
  stopMenu = startKeyMenu({
    palette,
    handlers: {
      c: async () => {
        if (!currentLink) currentLink = printPairing(config, credentials);
        const text = currentLink.directLinks[0] ?? currentLink.json;
        const via = await copyToClipboard(text);
        console.log(via === 'osc52'
          ? `  Link enviado p/ área de transferência via OSC52 (se o terminal não aceitar, copie: ${text})`
          : via
            ? `  ${palette.green('✓')} Link de pareamento copiado (${via}).`
            : `  Copie manualmente: ${text}`);
      },
      n: async () => { currentLink = printPairing(config, credentials); },
      u: async () => {
        if (updateAvailable) {
          const pulled = await pullBridgeUpdate();
          console.log(`  ${pulled.ok ? palette.green('✓') : palette.red('✗')} ${pulled.message}`);
          if (pulled.ok) updateAvailable = false;
          return;
        }
        console.log('  Verificando atualização da ponte...');
        const check = await checkBridgeUpdate();
        console.log(`  ${check.message}`);
        if (check.status === 'update-available') {
          updateAvailable = true;
          console.log(`  Pressione ${palette.bold('[u]')} de novo p/ atualizar (git pull --ff-only).`);
        }
      },
      i: async () => { await runInstall(); },
      q: async () => { await shutdown('q'); },
    },
  });
}

main().catch((err) => {
  console.error(`pi-mobile: ${err?.stack ?? err}`);
  process.exit(1);
});
