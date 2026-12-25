import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Publishes the address of the pages under test in E2E_BASE_URL:
 *  - inside a local stack (`npm run stack -- -- <command>`) the stack's own page, from STACK_URL;
 *  - a server that is already running, when E2E_BASE_URL is set;
 *  - otherwise a Vite server of this checkout on a free port, for the length of the run.
 * That server watches no file: a save during a long run neither reloads a page nor mixes two versions of a module.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const running = process.env.STACK_URL ?? process.env.E2E_BASE_URL;
  if (running) {
    process.env.E2E_BASE_URL = running.replace(/\/$/, '');
    console.log(`[harness] pages served by ${process.env.E2E_BASE_URL}`);
    return async () => undefined;
  }
  const port = await freePort();
  const server = await createServer({
    root: repoRoot,
    configFile: path.join(repoRoot, 'vite.config.ts'),
    logLevel: 'error',
    server: { port, strictPort: true, host: '127.0.0.1', hmr: false, watch: null },
  });
  await server.listen();
  // The page keeps its connections: Windows now and then refuses a new one (net::ERR_NO_BUFFER_SPACE), and by Node's
  // five seconds of patience a long flight would open hundreds.
  if (server.httpServer && 'keepAliveTimeout' in server.httpServer) server.httpServer.keepAliveTimeout = 600_000;
  process.env.E2E_BASE_URL = `http://127.0.0.1:${port}`;
  return () => server.close();
}
