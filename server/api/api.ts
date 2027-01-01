/**
 * THE API ROLE'S PUBLIC ROUTES: the account (create, recover, renew the recovery code, rename, delete, and the ticket by
 * which an installed page joins it), what a device reports of itself, and the lobby list. JSON; every answer
 * `Cache-Control: no-store`. No e-mail anywhere: an account is a callsign and a device key, and what proves an account
 * outside a session is its device key's signature over a sentence that names the act (`ticket:`, `renew:`, `rename:`,
 * `delete:`). What is secret (a code, a ticket, a proof) travels in bodies: an address is kept by whoever passes it on.
 *
 * EVERY ANSWER'S BYTES ARE COUNTED AGAINST A DAY'S (../pub/budget.ts `RouteBytes`): of strangers with a share per
 * address, of signed-in pilots with a share per account; the two large answers (the pack list, a long plan) are sent
 * packed. Account creation and recovery attempts are limited per address and hour besides (`Accounts`). The module
 * speaks in plain values, like the publisher.
 */
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { LobbySummary } from '@/core/contracts/net';
import { REPORT_BYTES } from '@/core/perf/report';
import type { Accounts } from '../gate/identity';
import { RequestRate, RouteBytes, type DayBudget, type RouteByteSettings } from '../pub/budget';
import { PREFLIGHT } from '../pub/publisher';
import type { PerfReports } from '../pub/perfReports';
import type { FieldReports } from './fieldReports';

export interface ApiSettings extends RouteByteSettings {
  /** Requests a second one signed-in account is served after a burst of `tokenBurst`; beyond, 429. */
  tokenRequestsPerS: number;
  tokenBurst: number;
}

export interface ApiDeps {
  settings: ApiSettings;
  now: () => number;
  accounts: Accounts;
  field: Pick<FieldReports, 'take'>;
  /** The reports of the performance test; a process made without them answers 404. */
  perf?: Pick<PerfReports, 'take' | 'mayRun'>;
  /** Whether this process is the directory's writer now (an account is a write of the directory). */
  open: () => boolean;
  /** The lobby list; null while the directory cannot be asked. */
  lobbies: () => Promise<LobbySummary[] | null>;
  liveSession: (token: string) => boolean;
  /** Bytes that left: out of the anonymous day (the egress route `api`) or out of the pilots' (`api.session`). */
  sent: (bytes: number, address: string, anonymous: boolean) => void;
  /**
   * THE PACK LIST (10.4; `PackList` of src/terrain/packIndex.ts: what a client's terrain pack source reads from
   * `<api>/packs.json`): the program entry's service, which signs the bucket's objects with the date quantised to
   * the UTC day and a seven-day lifetime and carries the mirror's mode and slice size. Absent: this process was
   * configured with no bucket and no mirror, and the route answers 404 (a client asks its next candidate).
   */
  packList?: () => Promise<unknown>;
  /**
   * THE PLANNING ENDPOINT (6.3; `POST /api/plan`): the handler that answers a plan request's JSON text with a
   * status and a JSON text, the same pure functions as the client's providers, cached per vessel and target
   * revision and the call's arguments. `scope` separates callers that must not share answers (the states arrive
   * in the request): the route passes the caller's ACCOUNT. The game role hands over its planning thread
   * (`./planThread.ts`: the simulation's own functions of src/sim/nav behind `./plan.ts`'s cache); a process made
   * without one answers 404 (a client moves to its next candidate, or plans in its own worker).
   */
  plan?: (body: string, scope: string) => { status: number; body: string } | Promise<{ status: number; body: string }>;
  /** The account of a live session's token (null: none): what its bytes are counted by, and the planning route's scope. */
  accountOf?: (token: string) => string | null;
}

export interface ApiRequest {
  method: string;
  path: string;
  /** The body as JSON, read by the role (at most `mostBytes`); undefined when it was none, not JSON or longer. */
  body: unknown;
  authorization: string | null;
  address: string;
  /** What the reader says it takes. (Not asked: a large answer is sent packed to everybody, as every reader of ours unpacks it.) */
  acceptsGzip?: boolean;
}

export interface ApiResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

const ROUTES: Record<string, 'GET' | 'POST'> = { '/api/account': 'POST', '/api/ticket': 'POST', '/api/device': 'POST', '/api/field': 'POST', '/api/perf': 'POST', '/api/perf/run': 'POST', '/api/recover': 'POST', '/api/recovery/renew': 'POST', '/api/account/rename': 'POST', '/api/account/delete': 'POST', '/api/lobbies': 'GET', '/api/challenge': 'GET', '/packs.json': 'GET', '/api/plan': 'POST' };
/** The longest body of a route, bytes: a plan request carries the states it asks about, a report what was measured. */
export const mostBytes = (path: string): number => (path === '/api/plan' ? 65_536 : path === '/api/perf' ? REPORT_BYTES : path === '/api/field' ? 6144 : 4096);
const packed = promisify(gzip);
/** From here an answer of the planning endpoint is sent packed, bytes. */
const PACK_FROM = 1024;
const bytesOf = (base64: unknown): Uint8Array | null => (typeof base64 === 'string' && /^[A-Za-z0-9+/_-]+=*$/.test(base64) ? new Uint8Array(Buffer.from(base64, 'base64')) : null);

export class Api {
  readonly bytes: RouteBytes;
  readonly stats = { requests: 0, served: 0, servedSession: 0, refusedBytes: 0, refusedAddress: 0, refusedToken: 0, bytes: 0, packLists: 0, packListFailed: 0, plans: 0 };
  private readonly accountRate: RequestRate;
  /** The pack list as last sent: its text, and that text packed. */
  private packs: { json: string; gz: Promise<Buffer> } | null = null;

  constructor(private readonly deps: ApiDeps) {
    this.bytes = new RouteBytes(deps.settings, deps.now);
    this.accountRate = new RequestRate(deps.settings.tokenRequestsPerS, deps.settings.tokenBurst, deps.now);
  }

  /** The anonymous day. */
  get day(): DayBudget {
    return this.bytes.day;
  }

  /** Bytes that leave, on the account of `payer` (null: the address and the anonymous day). */
  private count(payer: string | null, address: string, bytes: number): void {
    this.stats.bytes += bytes;
    this.bytes.add(payer, address, bytes);
    this.deps.sent(bytes, address, payer === null);
  }

  private answer(status: number, value: unknown, address: string, payer: string | null, retryAfterS?: number): ApiResponse {
    const body = Buffer.from(JSON.stringify(value));
    const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Retry-After', 'Content-Length': String(body.length) };
    if (retryAfterS !== undefined) headers['Retry-After'] = String(retryAfterS);
    // (A refusal at a limit is metered and spends nothing: it would close for good what it says is closed for now.)
    if (status !== 429) this.count(payer, address, body.length);
    else {
      this.stats.bytes += body.length;
      this.deps.sent(body.length, address, false);
    }
    return { status, headers, body };
  }

  /** A request for one of the API's public routes; null for a path that is not one of them. */
  async handle(req: ApiRequest): Promise<ApiResponse | null> {
    const method = ROUTES[req.path];
    if (method === undefined) return null;
    if (req.method === 'OPTIONS') return { status: 204, headers: PREFLIGHT, body: new Uint8Array(0) };
    const d = this.deps;
    this.stats.requests++;
    const token = req.authorization !== null && /^Bearer \S+$/.test(req.authorization) ? req.authorization.slice(7) : null;
    const account = token !== null && d.liveSession(token) ? (d.accountOf?.(token) ?? null) : null;
    const payer = this.bytes.payer(account);
    const refuse = (r: { status: number; reason: string; retryAfterS?: number }): ApiResponse =>
      r.status === 429 ? this.answer(429, { error: r.reason, retryAfterS: r.retryAfterS ?? 60 }, req.address, payer, r.retryAfterS ?? 60) : this.answer(r.status, { error: r.reason }, req.address, payer);
    if (account !== null && !this.accountRate.take(account)) {
      this.stats.refusedToken++;
      return refuse({ status: 429, reason: 'Too many requests at once: try again in a second', retryAfterS: 1 });
    }
    if (req.method !== method) return refuse({ status: 405, reason: `${req.path} takes ${method}` });
    if (payer === null) {
      const no = this.bytes.refusal(req.address, req.path !== '/packs.json' && req.path !== '/api/plan');
      if (no) {
        if (no.of === 'day') this.stats.refusedBytes++;
        else this.stats.refusedAddress++;
        return refuse({ status: 429, ...no });
      }
    }
    const served = (status: number, value: unknown): ApiResponse => {
      this.stats.served++;
      if (payer !== null) this.stats.servedSession++;
      return this.answer(status, value, req.address, payer);
    };
    if (req.path === '/api/lobbies') {
      const lobbies = await d.lobbies();
      return lobbies ? served(200, { lobbies }) : refuse({ status: 503, reason: 'standby' });
    }
    if (req.path === '/packs.json') {
      // THE PACK LIST: answered in standby too (a page reads it before it has a session, and it is the same for
      // every process of the build); always packed; `no-cache` (the list of a UTC day is one
      // document, and a reader asks again rather than keep one whose URLs have lapsed).
      if (!d.packList) return refuse({ status: 404, reason: 'This server has no pack list' });
      let list: unknown;
      try {
        list = await d.packList();
      } catch (e) {
        this.stats.packListFailed++;
        return refuse({ status: 503, reason: `The pack list could not be made: ${(e as Error).message}` });
      }
      const text = JSON.stringify(list);
      if (this.packs?.json !== text) this.packs = { json: text, gz: packed(text) };
      const body = await this.packs.gz;
      this.stats.served++;
      if (payer !== null) this.stats.servedSession++;
      this.stats.packLists++;
      this.count(payer, req.address, body.length);
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(body.length), 'Content-Encoding': 'gzip', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Retry-After', 'Cache-Control': 'no-cache', 'Cross-Origin-Resource-Policy': 'cross-origin' },
        body,
      };
    }
    if (req.path === '/api/plan') {
      // THE PLANNING ENDPOINT: for a pilot whose session stands (her account's own rate bounds what she can ask this
      // process to compute); the answer is the handler's, to the byte, and never another account's.
      if (!d.plan) return refuse({ status: 404, reason: 'This server has no planning endpoint' });
      if (account === null) return refuse({ status: 401, reason: 'Planning is for a session that is online: send its token as a bearer' });
      if (typeof req.body !== 'object' || req.body === null) return refuse({ status: 400, reason: 'The request is not JSON' });
      const answer = await d.plan(JSON.stringify(req.body), account);
      const large = answer.body.length >= PACK_FROM;
      const body = large ? await packed(answer.body) : Buffer.from(answer.body);
      this.stats.plans++;
      this.stats.served++;
      if (payer !== null) this.stats.servedSession++;
      this.count(payer, req.address, body.length);
      return { status: answer.status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Retry-After', ...(large ? { 'Content-Encoding': 'gzip' } : {}), 'Content-Length': String(body.length) }, body };
    }
    if (!d.open()) return refuse({ status: 503, reason: 'standby' });
    // A nonce for one proof (ticket, renew, rename, delete): this server's, spent when it is presented, good for two minutes.
    if (req.path === '/api/challenge') return served(200, d.accounts.challenges.issue(d.now()));
    const body = (typeof req.body === 'object' && req.body !== null ? req.body : null) as Record<string, unknown> | null;
    if (body === null) return refuse({ status: 400, reason: 'The request is not JSON, or too long' });
    const now = d.now();
    switch (req.path) {
      case '/api/account': {
        const key = bytesOf(body.publicKey);
        if (typeof body.callsign !== 'string' || key === null) return refuse({ status: 400, reason: 'callsign and publicKey (base64) are needed' });
        const r = await d.accounts.create(body.callsign, key, req.address, now);
        return r.ok ? served(201, { accountId: r.accountId, callsign: r.callsign }) : refuse(r);
      }
      case '/api/recover': {
        const key = bytesOf(body.publicKey);
        if (typeof body.code !== 'string' || body.code.length > 64 || key === null) return refuse({ status: 400, reason: 'code and publicKey (base64) are needed' });
        const r = await d.accounts.recover(body.code, key, req.address, now);
        return r.ok ? served(200, { accountId: r.accountId, callsign: r.callsign }) : refuse(r);
      }
      case '/api/device': {
        const key = bytesOf(body.publicKey);
        if (typeof body.ticket !== 'string' || key === null) return refuse({ status: 400, reason: 'ticket and publicKey (base64) are needed' });
        const r = await d.accounts.join(body.ticket, key, req.address, now);
        return r.ok ? served(200, { accountId: r.accountId, callsign: r.callsign }) : refuse(r);
      }
      case '/api/field': {
        const r = await d.field.take(body, req.address, now);
        return r.ok ? served(201, { id: r.id }) : refuse(r);
      }
      case '/api/perf': {
        if (!d.perf) return refuse({ status: 404, reason: 'This server takes no performance reports' });
        const r = await d.perf.take(body, req.address, now);
        return r.ok ? served(201, { id: r.id }) : refuse(r);
      }
      case '/api/perf/run': {
        if (!d.perf) return refuse({ status: 404, reason: 'This server takes no performance reports' });
        const r = await d.perf.mayRun(body.batch, body.run, req.address, now);
        return r.ok ? served(200, { batch: r.batch, left: r.left }) : refuse(r);
      }
      // (THE PROOFS: each over a sentence that ends with a nonce of `GET /api/challenge`, spent when presented.)
      case '/api/ticket': {
        const proof = bytesOf(body.proof);
        if (typeof body.accountId !== 'string' || typeof body.nonce !== 'string' || proof === null) return refuse({ status: 400, reason: 'accountId, nonce (of /api/challenge) and proof (base64) are needed' });
        const r = await d.accounts.ticket(body.accountId, typeof body.ticket === 'string' ? body.ticket : null, body.nonce, proof, now);
        return r.ok ? served(200, { ticket: r.ticket, expiresInS: r.expiresInS }) : refuse(r);
      }
      case '/api/recovery/renew': {
        const proof = bytesOf(body.proof);
        if (typeof body.accountId !== 'string' || typeof body.nonce !== 'string' || proof === null) return refuse({ status: 400, reason: 'accountId, nonce (of /api/challenge) and proof (base64) are needed' });
        const r = await d.accounts.renew(body.accountId, body.nonce, proof, now);
        return r.ok ? served(200, { recoveryCode: r.recoveryCode }) : refuse(r);
      }
      case '/api/account/rename': {
        const proof = bytesOf(body.proof);
        if (typeof body.accountId !== 'string' || typeof body.callsign !== 'string' || typeof body.nonce !== 'string' || proof === null) return refuse({ status: 400, reason: 'accountId, callsign, nonce (of /api/challenge) and proof (base64) are needed' });
        const r = await d.accounts.rename(body.accountId, body.callsign, body.nonce, proof, now);
        return r.ok ? served(200, { callsign: r.callsign }) : refuse(r);
      }
      default: {
        const proof = bytesOf(body.proof);
        if (typeof body.accountId !== 'string' || typeof body.nonce !== 'string' || proof === null) return refuse({ status: 400, reason: 'accountId, nonce (of /api/challenge) and proof (base64) are needed' });
        const r = await d.accounts.delete(body.accountId, body.nonce, proof, now);
        return r.ok ? served(200, { deleted: true }) : refuse(r);
      }
    }
  }
}
