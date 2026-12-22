/**
 * THE UPGRADE HOOK OF THE PROGRAM ENTRY'S ROUTER (deploy/roles/types.ts
 * `UpgradeTable`, wired by deploy/main.ts to the `upgrade` event of the process's one HTTP server): a role
 * registers ONE handler for a path and from then on owns the WebSockets that arrive there, on the port the
 * process's routes are served on.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { UpgradeTable } from '../../../deploy/roles/types';

const servers: http.Server[] = [];

async function serve(table: UpgradeTable): Promise<number> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Length': '2' }).end('ok');
  });
  // (Exactly the line of deploy/main.ts.)
  server.on('upgrade', (req, socket, head) => void table.dispatch(req, socket, head));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

/** Open a socket and say how it went: the first message, or the error. */
function dial(url: string): Promise<{ ok: true; first: string } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    ws.on('message', (data) => {
      resolve({ ok: true, first: String(data) });
      ws.close();
    });
    ws.on('error', (e) => resolve({ ok: false, error: e.message }));
  });
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe('the upgrade hook of the process\'s router', () => {
  it('a role\'s handler owns the sockets of its path on the port the routes are served on; a query is not part of the path', async () => {
    const table = new UpgradeTable();
    const wss = new WebSocketServer({ noServer: true });
    const seen: string[] = [];
    table.add('/', (req, socket, head) => {
      seen.push(req.url ?? '');
      wss.handleUpgrade(req, socket, head, (ws) => ws.send('gateway'));
    });
    const port = await serve(table);
    expect(await dial(`ws://127.0.0.1:${port}`)).toEqual({ ok: true, first: 'gateway' });
    expect(await dial(`ws://127.0.0.1:${port}/?x=1`)).toEqual({ ok: true, first: 'gateway' });
    expect(seen).toEqual(['/', '/?x=1']);
    // The routes of the same port answer as before.
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(res.status).toBe(200);
    wss.close();
  });

  it('two roles on two paths each get their own; an upgrade on a path nobody registered is answered 404 and closed', async () => {
    const table = new UpgradeTable();
    const a = new WebSocketServer({ noServer: true });
    const b = new WebSocketServer({ noServer: true });
    table.add('/a', (req, socket, head) => a.handleUpgrade(req, socket, head, (ws) => ws.send('a')));
    table.add('/b', (req, socket, head) => b.handleUpgrade(req, socket, head, (ws) => ws.send('b')));
    const port = await serve(table);
    expect(await dial(`ws://127.0.0.1:${port}/a`)).toEqual({ ok: true, first: 'a' });
    expect(await dial(`ws://127.0.0.1:${port}/b`)).toEqual({ ok: true, first: 'b' });
    const other = await dial(`ws://127.0.0.1:${port}/c`);
    expect(other).toMatchObject({ ok: false });
    expect((other as { error: string }).error).toContain('404');
    a.close();
    b.close();
  });

  it('a second handler for a path is refused when it is registered', () => {
    const table = new UpgradeTable();
    table.add('/', () => undefined);
    expect(() => table.add('/', () => undefined)).toThrow(/already has a handler/);
  });
});
