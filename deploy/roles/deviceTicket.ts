/**
 * What a browser carries into the installed app: an installed iPhone app starts with an empty database and a copy of the
 * page's cookies. The page puts a ticket there that the game's API made, and the app takes it out again. The shell keeps
 * nothing and does not learn whose ticket it is; no script reads the cookie by itself, and only the page's own requests are
 * answered.
 *
 *   POST /device        { "ticket": "<43 characters>" }   204 and the cookie
 *   POST /device/take   {}                                { "ticket": ... }, 404 without one
 *   POST /device/clear  {}                                204, the cookie gone (asked for once the ticket has been used)
 */
import type http from 'node:http';
import { empty, ISOLATION, json } from './http';

const COOKIE = '__Secure-fto_device';
/** 32 random bytes as base64url. */
const TICKET = /^[A-Za-z0-9_-]{43}$/;
const MOST_BYTES = 200;
/** 180 days: a ticket that has lapsed is good again when the browser it came from vouches for it (server/gate/identity.ts). */
const MAX_AGE_S = 15_552_000;

const cookie = (value: string, maxAge: number): string => `${COOKIE}=${value}; Path=/device; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;

/** The body as a JSON object; null when it is none or longer than any the routes take. */
async function bodyOf(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const part of req as AsyncIterable<Buffer>) {
    bytes += part.length;
    if (bytes > MOST_BYTES) return null;
    parts.push(part);
  }
  try {
    const got: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'));
    return typeof got === 'object' && got !== null ? (got as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function deviceTicket(req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (path !== '/device' && path !== '/device/take' && path !== '/device/clear') return false;
  if (req.method !== 'POST') return empty(res, 405, { ...ISOLATION, Allow: 'POST' });
  if (req.headers['sec-fetch-site'] !== 'same-origin' || !/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return empty(res, 403, ISOLATION);
  const body = await bodyOf(req);
  // (The rest of a body that is too long is not read: the connection ends with the answer.)
  if (!body) return empty(res, 400, { ...ISOLATION, Connection: 'close' });
  if (path === '/device') {
    const { ticket } = body;
    if (typeof ticket !== 'string' || !TICKET.test(ticket)) return empty(res, 400, ISOLATION);
    return empty(res, 204, { ...ISOLATION, 'Set-Cookie': cookie(ticket, MAX_AGE_S) });
  }
  if (path === '/device/clear') return empty(res, 204, { ...ISOLATION, 'Set-Cookie': cookie('', 0) });
  const kept = (req.headers.cookie ?? '')
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);
  return kept !== undefined && TICKET.test(kept) ? json(res, 200, { ticket: kept }, ISOLATION) : empty(res, 404, ISOLATION);
}
