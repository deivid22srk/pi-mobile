#!/usr/bin/env node
// pi-mobile-bridge: ponte entre o app Pi Mobile (Android) e o Pi (pi.dev)
// rodando nesta máquina. Sem `pi-mobile-bridge --pair` ela sobe o servidor
// e imprime o código/link de pareamento; com --pair só imprime um código
// novo (válido por 10 minutos, uso único) e sai — funciona com a ponte já
// rodando em outro terminal, porque o código fica em arquivo no state dir.

import { hostname } from 'node:os';
import { CredentialStore, discoverUrls, pairingLink, resolveConfig } from '../src/config.mjs';
import { createBridge } from '../src/server.mjs';

const HELP = `pi-mobile-bridge — ponte Pi Mobile <-> Pi (pi.dev)

Uso:
  pi-mobile-bridge [opções]     sobe a ponte e imprime o pareamento
  pi-mobile-bridge --pair      imprime um código/link de pareamento novo e sai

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

Segurança: quem alcança a ponte e pareia executa código nesta máquina
(ferramentas do Pi, bash). Use só em LAN confiável ou Tailscale/VPN.
Username do Basic: pi (a senha é o token do pareamento).
`;

function printPairing(config, credentials) {
  const { code, expiresAt } = credentials.createPairingCode();
  const urls = discoverUrls(config.host, config.port);
  const link = pairingLink(code, urls, hostname());
  const minutes = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000));
  console.log('');
  console.log(`Pareamento (código de uso único, expira em ~${minutes} min):`);
  console.log(`  Código: ${code}`);
  for (const direct of link.directLinks) console.log(`  Link:   ${direct}`);
  console.log(`  JSON:   ${link.json}`);
  console.log('  No app Pi Mobile: escaneie/cole o link ou o JSON, ou conecte');
  console.log('  manualmente com a URL acima, username "pi" e a senha que o');
  console.log('  pareamento entrega. Código novo a qualquer hora: pi-mobile-bridge --pair');
  console.log('');
  return code;
}

async function main() {
  let config;
  try {
    config = resolveConfig(process.argv.slice(2), process.env);
  } catch (err) {
    console.error(`pi-mobile-bridge: ${err.message}`);
    console.error('Rode com --help para ver as opções.');
    process.exit(2);
  }
  if (config.help) { console.log(HELP); return; }
  if (config.version) { console.log('pi-mobile-bridge 0.1.0'); return; }

  const credentials = new CredentialStore(config.stateDir);
  credentials.ensureToken();

  if (config.pair) {
    printPairing(config, credentials);
    console.log('Se a ponte ainda não estiver rodando, suba com: pi-mobile-bridge');
    return;
  }

  const bridge = await createBridge(config, {
    log: (event, fields) => console.error(`[bridge] ${event}`, JSON.stringify(fields)),
  });
  const { port } = await bridge.listen();
  config.port = port;
  const urls = discoverUrls(config.host, port);
  console.log('Pi Mobile bridge no ar.');
  for (const url of urls) console.log(`  ${url}`);
  console.log(`  Pi: ${config.piBin} | sessões: ${config.sessionDir} | pasta padrão: ${config.defaultCwd}`);
  console.log('  AVISO: quem pareia executa código nesta máquina via Pi. LAN confiável ou Tailscale apenas.');
  if (!config.noPair) printPairing(config, credentials);

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) process.exit(1);
    closing = true;
    console.log(`\nEncerrando (${signal})...`);
    await bridge.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(`pi-mobile-bridge: ${err?.stack ?? err}`);
  process.exit(1);
});
