/** HTTP helpers shared by the static roles. */
import type http from 'node:http';
import { requestAddress, trustedProxiesOf, type TrustedProxy } from '../../server/address';
import type { EgressMeter } from './egress';

/** Cross-origin isolation of the page (SharedArrayBuffer, precise timers): every response of `shell` carries them. */
export const ISOLATION: Record<string, string> = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

/** Byte objects any isolated page may read with fetch (packs, slices, the boot pack). */
export const SHARED_BYTES: Record<string, string> = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range',
  'Access-Control-Max-Age': '86400',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

export const IMMUTABLE = 'public, max-age=31536000, immutable';

/** Path and query of a request (the raw query string, '' when there is none, null when there is no '?'). */
export function splitUrl(req: http.IncomingMessage): { path: string; query: string | null } {
  const raw = req.url ?? '/';
  const i = raw.indexOf('?');
  return i < 0 ? { path: raw, query: null } : { path: raw.slice(0, i), query: raw.slice(i + 1) };
}

/** The client's address (server/address.ts), by the process's `TRUSTED_PROXIES`, read once. */
export function clientAddress(req: http.IncomingMessage): string {
  trusted ??= trustedProxiesOf(process.env['TRUSTED_PROXIES']);
  return requestAddress(req, trusted);
}
let trusted: TrustedProxy[] | null = null;

/** Headers that can carry a client address, as received (for the measurement of what the CDN passes). */
export function addressHeaders(req: http.IncomingMessage): Record<string, string | string[] | undefined> {
  const names = ['x-forwarded-for', 'x-real-ip', 'forwarded', 'x-envoy-external-address', 'cf-connecting-ip', 'fastly-client-ip', 'true-client-ip', 'x-railway-edge', 'x-railway-request-id', 'via'];
  return Object.fromEntries(names.map((n) => [n, req.headers[n]]).filter(([, v]) => v !== undefined));
}

/** An empty answer: no body, Content-Length 0 (a 404 for a query-string variant sends no bytes at all). */
export function empty(res: http.ServerResponse, status: number, headers: Record<string, string> = {}): true {
  res.writeHead(status, { ...headers, 'Content-Length': '0', 'Cache-Control': 'no-store' });
  res.end();
  return true;
}

export function json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): true {
  const b = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(b.length), 'Cache-Control': 'no-store', ...headers });
  res.end(b);
  return true;
}

/** The answer to a request that a limit of the egress meter refused: 429, when it ends, and what happened in the player's words (a page, where a page was asked for). */
export function limited(res: http.ServerResponse, egress: EgressMeter, headers: Record<string, string>, page = false): true {
  const { text, retryAfterS } = egress.refusal();
  const body = Buffer.from(page ? `<!doctype html><html lang="en"><meta charset="utf-8"><title>Failure to Orbit</title><h1>Failure to Orbit</h1><p>${text}</p></html>` : JSON.stringify({ error: text, retryAfterS }));
  res.writeHead(429, { ...headers, 'Content-Type': page ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8', 'Content-Length': String(body.length), 'Cache-Control': 'no-store', 'Retry-After': String(retryAfterS) });
  res.end(body);
  return true;
}

/**
 * Admission of an answer that its role meters itself; null: refused. `sent` counts its body bytes. What it did not send, and
 * its place, go back when its connection ends, WHATEVER THE CODE IS WAITING FOR BY THEN: a client may leave while its file is
 * still being fetched, so after each wait the role looks at `res.destroyed`.
 */
export function admitAnswer(egress: EgressMeter, route: string, bytes: number, req: http.IncomingMessage, res: http.ServerResponse): { sent: number } | null {
  const admission = egress.admit(route, bytes, clientAddress(req));
  if (!admission) return null;
  const count = { sent: 0 };
  const settle = (): void => admission.settle(count.sent);
  // (A connection that has ended already says so no second time.)
  if (res.destroyed) settle();
  else res.on('close', settle);
  return count;
}

/** The route of every response no role meters itself (deploy/roles/egress.ts `public`). */
export const PUBLIC_ROUTE = 'public';
/** Reserved per public response at admission; settled with the body bytes it actually sent. */
export const PUBLIC_RESERVE_BYTES = 64 * 1024;
/** Railway's health checks arrive with this Host (not reachable from the internet): answered past the budget. */
export const HEALTHCHECK_HOST = 'healthcheck.railway.app';

/**
 * Admission of a public response (the program entry calls it for every request no role meters itself): a
 * reservation against the public budget before the handler runs, settled at close with the body bytes the
 * response wrote. Past the budget, or its address's share of it, it answers 429 (`limited`) and returns false,
 * except to Railway's health check of /healthz, so a deploy can still pass. A response larger than the
 * reservation is charged in full at close (the overshoot is bounded by one response per request in flight).
 */
export function admitPublic(egress: EgressMeter, req: http.IncomingMessage, res: http.ServerResponse, path: string): boolean {
  const admission = egress.admit(PUBLIC_ROUTE, PUBLIC_RESERVE_BYTES, clientAddress(req));
  if (!admission) {
    if (path === '/healthz' && req.headers.host === HEALTHCHECK_HOST) return true;
    limited(res, egress, { 'Access-Control-Allow-Origin': '*' }, path === '/' || path === '/index.html');
    return false;
  }
  let n = 0;
  const size = (chunk: unknown): number => (typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk instanceof Uint8Array ? chunk.length : 0);
  const write = res.write.bind(res) as (...a: unknown[]) => boolean;
  const end = res.end.bind(res) as (...a: unknown[]) => http.ServerResponse;
  res.write = ((chunk: unknown, ...rest: unknown[]) => {
    n += size(chunk);
    return write(chunk, ...rest);
  }) as typeof res.write;
  res.end = ((chunk?: unknown, ...rest: unknown[]) => {
    if (typeof chunk !== 'function') n += size(chunk);
    return end(chunk, ...rest);
  }) as typeof res.end;
  res.on('close', () => admission.settle(n));
  return true;
}
