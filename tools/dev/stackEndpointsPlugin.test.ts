/** The dev server's endpoint document (/endpoints.json), through which a page inside the local stack finds the server. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { ENDPOINTS_PATH, stackEndpointsPlugin } from './stackEndpointsPlugin';

describe('endpoint document plugin (/endpoints.json)', () => {
  const saved = process.env.STACK_ENDPOINTS;
  afterEach(() => {
    if (saved === undefined) delete process.env.STACK_ENDPOINTS;
    else process.env.STACK_ENDPOINTS = saved;
  });

  type Handler = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;
  function handlerOf(): Handler {
    let handler: Handler | null = null;
    const plugin = stackEndpointsPlugin({ 'Cross-Origin-Resource-Policy': 'same-origin' });
    const hook = plugin.configureServer as unknown as (server: { middlewares: { use(h: Handler): void } }) => void;
    hook({ middlewares: { use: (h) => void (handler = h) } });
    if (!handler) throw new Error('the plugin registered no middleware');
    return handler;
  }
  function call(handler: Handler, url: string, method = 'GET'): { status: number | null; headers: Record<string, string>; body: string; passed: boolean } {
    const out = { status: null as number | null, headers: {} as Record<string, string>, body: '', passed: false };
    const res = {
      writeHead: (status: number, headers: Record<string, string>) => {
        out.status = status;
        out.headers = headers;
      },
      end: (body?: Buffer) => {
        out.body = body ? body.toString('utf8') : '';
      },
    } as unknown as ServerResponse;
    handler({ url, method } as IncomingMessage, res, () => {
      out.passed = true;
    });
    return out;
  }

  it('answers 404 without STACK_ENDPOINTS, and for a file that does not exist', () => {
    delete process.env.STACK_ENDPOINTS;
    const handler = handlerOf();
    const r = call(handler, ENDPOINTS_PATH);
    expect(r.status).toBe(404);
    expect(r.body).toBe('');
    expect(r.passed).toBe(false);
    process.env.STACK_ENDPOINTS = path.join(os.tmpdir(), `no-such-endpoints-${process.pid}.json`);
    expect(call(handler, ENDPOINTS_PATH).status).toBe(404);
  });

  it('serves the named file, re-read on every request, and passes every other path on', () => {
    const file = path.join(os.tmpdir(), `endpoints-${process.pid}.json`);
    try {
      fs.writeFileSync(file, '{"gateway":["ws://127.0.0.1:7001"]}');
      process.env.STACK_ENDPOINTS = file;
      const handler = handlerOf();
      const a = call(handler, `${ENDPOINTS_PATH}?t=1`);
      expect(a.status).toBe(200);
      expect(a.headers['Content-Type']).toMatch(/^application\/json/);
      expect(a.headers['Cache-Control']).toBe('no-store');
      expect(a.headers['Cross-Origin-Resource-Policy']).toBe('same-origin');
      expect(JSON.parse(a.body)).toEqual({ gateway: ['ws://127.0.0.1:7001'] });
      fs.writeFileSync(file, '{"gateway":["ws://127.0.0.1:7002"]}');
      expect(JSON.parse(call(handler, ENDPOINTS_PATH).body)).toEqual({ gateway: ['ws://127.0.0.1:7002'] });
      expect(call(handler, ENDPOINTS_PATH, 'HEAD').body).toBe('');
      const other = call(handler, '/defs/index.json');
      expect(other.passed).toBe(true);
      expect(other.status).toBeNull();
    } finally {
      fs.rmSync(file, { force: true });
    }
  });
});
