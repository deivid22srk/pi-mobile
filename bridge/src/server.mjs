// createBridge: monta runtime + HTTP na raiz da origem.

import { createServer } from 'node:http';
import { CredentialStore } from './config.mjs';
import { EventHub } from './events.mjs';
import { BridgeRuntime } from './runtime.mjs';
import { createHandler } from './routes.mjs';

export async function createBridge(config, { log = () => {} } = {}) {
  const credentials = new CredentialStore(config.stateDir);
  credentials.ensureToken();
  const hub = new EventHub({ heartbeatMs: config.heartbeatMs ?? 15_000 });
  const runtime = new BridgeRuntime(config, { credentials, hub, log });
  await runtime.init();

  const server = createServer(createHandler(runtime));
  server.headersTimeout = 30_000;
  server.requestTimeout = 0; // wait/generate/SSE são longos de propósito
  server.keepAliveTimeout = 75_000;

  // Client-MCP (WebSocket): 404 no upgrade = "sem client-MCP" permanente,
  // que é o sinal desenhado no contrato.
  server.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
  });

  return {
    server,
    runtime,
    credentials,
    hub,
    config,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          server.removeListener('error', reject);
          const address = server.address();
          config.port = address.port;
          runtime.customProviders.reconcileProxyPort()
            .catch(() => {})
            .finally(() => resolve({ host: config.host, port: address.port }));
        });
      });
    },
    async close() {
      hub.close();
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
        setTimeout(() => { server.closeAllConnections?.(); resolve(); }, 1500).unref?.();
      });
      await runtime.close();
    },
  };
}
