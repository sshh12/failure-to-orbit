/**
 * THE ACCOUNT SERVICE OVER HTTP (`httpIdentityApi` of src/client/identity).
 * `DeviceIdentity` with Node's WebCrypto against AN IN-PROCESS HANDLER OF THE SERVER'S SHAPES, reached through
 * the real endpoint reader (`Endpoints`) with two API candidates. The handler is written from the server's
 * hand-off, not from its code:
 *
 *   POST /api/account { callsign, publicKey }                201 { accountId, callsign, recoveryCode }
 *   POST /api/recover { code, publicKey }                    200 the same three; 401 { error } for a code not known
 *   POST /api/recovery/renew { accountId, proof }            200 { recoveryCode }
 *   POST /api/account/rename { accountId, callsign, proof }  200 { callsign }; 400, 401, 409, 429
 *   POST /api/account/delete { accountId, proof }            200 { deleted: true }
 *
 * `publicKey` is base64 of the 65 raw bytes; `proof` base64 of r || s (ECDSA P-256, SHA-256) over
 * utf8('renew:' + id), utf8('rename:' + id + ':' + CALLSIGN), utf8('delete:' + id); every refusal is `{ error }`
 * with its status, a 429 has `Retry-After` in whole seconds and `retryAfterS` in its body, a server in standby
 * answers 503 with `Retry-After: 4`; the recovery code is 20 characters of Crockford base32 in four groups and
 * is read without regard to case, hyphens and spaces, O as 0 and I or L as 1. THE FIRST RUN AGAINST THE REAL
 * ROUTES IS net-joint-gate's.
 */
import { describe, expect, it } from 'vitest';
import { DeviceIdentity, httpIdentityApi, memoryStorage, type IdentityStorage, type StoredIdentity } from '@/client/identity';
import { Endpoints, type HttpFetch, type HttpResponse } from '@/client/endpoints';

const subtle = globalThis.crypto.subtle;
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const unbase64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64'));

function json(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse {
  const text = JSON.stringify(body);
  const all: Record<string, string> = { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers };
  return { status, headers: { get: (name) => all[name.toLowerCase()] ?? null }, json: () => Promise.resolve(JSON.parse(text) as unknown), arrayBuffer: () => Promise.resolve(new TextEncoder().encode(text).buffer as ArrayBuffer) };
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** A typed code as the service reads it: no case, no hyphens, no spaces, O as 0, I and L as 1. */
const readCode = (typed: string): string => typed.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');

/** The account routes, in process, with the shapes the server's hand-off states. */
class AccountRoutes {
  readonly accounts = new Map<string, { callsign: string; keys: Uint8Array[]; code: string; renamedAt: number | null }>();
  /** Requests as they arrived: the route, the body's member names, the content type. */
  readonly seen: { base: string; path: string; method: string; contentType: string | null; members: string[] }[] = [];
  /** Per candidate: 'standby' answers 503 with Retry-After 4; a number answers 429 with that many seconds. */
  readonly state = new Map<string, 'open' | 'standby' | number>();
  private n = 0;
  private codes = 0;

  private code(): string {
    // (Twenty characters of the alphabet in four groups; a function of a counter here, random bits on the server.)
    let x = ++this.codes * 2654435761;
    let s = '';
    for (let i = 0; i < 20; i++) {
      s += CROCKFORD[x % 32];
      x = Math.floor(x / 32) + (i + 1) * 7919 * this.codes;
    }
    return `${s.slice(0, 5)}-${s.slice(5, 10)}-${s.slice(10, 15)}-${s.slice(15, 20)}`;
  }

  private async signedBy(accountId: string, text: string, proof: string): Promise<boolean> {
    for (const raw of this.accounts.get(accountId)?.keys ?? []) {
      const key = await subtle.importKey('raw', raw as BufferSource, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      if (await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, unbase64(proof) as BufferSource, utf8(text) as BufferSource)) return true;
    }
    return false;
  }

  async handle(base: string, path: string, init: Parameters<HttpFetch>[1]): Promise<HttpResponse> {
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, string>) : {};
    this.seen.push({ base, path, method: init?.method ?? 'GET', contentType: init?.headers?.['content-type'] ?? null, members: Object.keys(body).sort() });
    const state = this.state.get(base) ?? 'open';
    if (state === 'standby') return json(503, { error: 'standby' }, { 'retry-after': '4' });
    if (typeof state === 'number') return json(429, { error: 'Too many requests from this address', retryAfterS: state }, { 'retry-after': String(state) });
    if (init?.method !== 'POST') return json(405, { error: 'Not a route' });
    if (path === '/api/account') {
      const callsign = body['callsign'] ?? '';
      const key = unbase64(body['publicKey'] ?? '');
      if (!/^[A-Z0-9-]{3,16}$/.test(callsign)) return json(400, { error: 'That callsign is not allowed' });
      if (key.length !== 65 || key[0] !== 4) return json(400, { error: 'Not a P-256 public key' });
      for (const a of this.accounts.values()) if (a.callsign === callsign) return json(409, { error: 'That callsign is taken' });
      const accountId = `acc-${++this.n}`;
      const code = this.code();
      this.accounts.set(accountId, { callsign, keys: [key], code, renamedAt: null });
      return json(201, { accountId, callsign, recoveryCode: code });
    }
    if (path === '/api/recover') {
      const typed = readCode(body['code'] ?? '');
      for (const [accountId, a] of this.accounts) {
        if (readCode(a.code) !== typed) continue;
        a.keys.push(unbase64(body['publicKey'] ?? ''));
        a.code = this.code();
        return json(200, { accountId, callsign: a.callsign, recoveryCode: a.code });
      }
      return json(401, { error: 'That recovery code is not known' });
    }
    const accountId = body['accountId'] ?? '';
    const a = this.accounts.get(accountId);
    if (path === '/api/recovery/renew') {
      if (!a || !(await this.signedBy(accountId, `renew:${accountId}`, body['proof'] ?? ''))) return json(401, { error: 'Not signed by a key of this account' });
      a.code = this.code();
      return json(200, { recoveryCode: a.code });
    }
    if (path === '/api/account/rename') {
      const callsign = body['callsign'] ?? '';
      if (!/^[A-Z0-9-]{3,16}$/.test(callsign.toUpperCase())) return json(400, { error: 'That callsign is not allowed' });
      if (!a || !(await this.signedBy(accountId, `rename:${accountId}:${callsign.toUpperCase()}`, body['proof'] ?? ''))) return json(401, { error: 'Not signed by a key of this account' });
      for (const other of this.accounts.values()) if (other !== a && other.callsign === callsign.toUpperCase()) return json(409, { error: 'That callsign is taken' });
      if (a.renamedAt !== null) return json(429, { error: 'A callsign can be changed once in 30 days', retryAfterS: 2_591_000 }, { 'retry-after': '2591000' });
      a.callsign = callsign.toUpperCase();
      a.renamedAt = 1;
      return json(200, { callsign: a.callsign });
    }
    if (path === '/api/account/delete') {
      if (!a || !(await this.signedBy(accountId, `delete:${accountId}`, body['proof'] ?? ''))) return json(401, { error: 'Not signed by a key of this account' });
      this.accounts.delete(accountId);
      return json(200, { deleted: true });
    }
    return json(404, { error: 'Not a route' });
  }
}

/** The endpoint document with two API candidates, and the fetch a client is given: the document, then the routes. */
function service(): { routes: AccountRoutes; endpoints: Endpoints; asked: string[] } {
  const routes = new AccountRoutes();
  const asked: string[] = [];
  const fetch: HttpFetch = (url, init) => {
    asked.push(url);
    if (url === 'shell://endpoints.json') return Promise.resolve(json(200, { v: 1, build: 'b1', gate: ['gate://a'], api: ['api://a', 'api://b'], pub: ['pub://a'], bootPack: { url: 'pack://boot', hash: 'h', bytes: 1 } }));
    const m = /^(api:\/\/[a-z])(\/.*)$/.exec(url);
    if (!m) return Promise.reject(new Error(`no such address: ${url}`));
    return routes.handle(m[1]!, m[2]!, init);
  };
  return { routes, endpoints: new Endpoints('shell://endpoints.json', fetch), asked };
}

/** A storage that keeps what it is given across "page loads". */
function kept(): IdentityStorage & { held: StoredIdentity | null } {
  const s = {
    held: null as StoredIdentity | null,
    load: () => Promise.resolve(s.held),
    save: (record: StoredIdentity) => {
      s.held = record;
      return Promise.resolve();
    },
    clear: () => {
      s.held = null;
      return Promise.resolve();
    },
    persist: () => Promise.resolve(true),
  };
  return s;
}

describe('the account service over HTTP, against an in-process handler of the server\'s shapes', () => {
  it('the first Play: POST /api/account with the callsign and the base64 of the 65 raw bytes; 201 gives the account and a code of four groups', async () => {
    const { routes, endpoints } = service();
    const storage = kept();
    const id = await DeviceIdentity.open({ storage, api: httpIdentityApi(endpoints), subtle });
    const made = await id.create('KESTREL');
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.recoveryCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
    expect(id.accountId).toBe('acc-1');
    expect(id.callsign()).toBe('KESTREL');
    expect(routes.seen).toEqual([{ base: 'api://a', path: '/api/account', method: 'POST', contentType: 'application/json', members: ['callsign', 'publicKey'] }]);
    const sent = routes.accounts.get('acc-1')!.keys[0]!;
    expect(sent.length).toBe(65);
    expect(sent[0]).toBe(4);
    // The key that was sent is the one the device signs with: a gateway's challenge verifies against it.
    const nonce = new Uint8Array([9, 8, 7, 6]);
    const signature = await id.sign(nonce, 'gate-1', 'b1');
    const key = await subtle.importKey('raw', sent as BufferSource, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const data = new Uint8Array([...nonce, ...utf8('gate-1'), ...utf8('b1')]);
    expect(await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature as BufferSource, data as BufferSource)).toBe(true);
  });

  it('a refusal is the service\'s sentence with its status: a callsign that is not allowed (400), one that is taken (409)', async () => {
    const { endpoints } = service();
    const api = httpIdentityApi(endpoints);
    const a = await DeviceIdentity.open({ storage: memoryStorage(), api, subtle });
    expect(await a.create('ab')).toMatchObject({ ok: false, reason: 'That callsign is not allowed', status: 400 });
    expect(a.accountId).toBeNull();
    expect((await a.create('KESTREL')).ok).toBe(true);
    const b = await DeviceIdentity.open({ storage: memoryStorage(), api, subtle });
    expect(await b.create('KESTREL')).toMatchObject({ ok: false, reason: 'That callsign is taken', status: 409 });
    expect(b.accountId).toBeNull();
  });

  it('A NEW DEVICE BOUND BY THE CODE SEES THE SAME ACCOUNT, typed in lower case with spaces and an O for a zero; the code that was typed is dead (401), the new one is the account\'s', async () => {
    const { routes, endpoints } = service();
    const api = httpIdentityApi(endpoints);
    const first = await DeviceIdentity.open({ storage: memoryStorage(), api, subtle });
    const made = await first.create('KESTREL');
    if (!made.ok) throw new Error(made.reason);
    const typed = made.recoveryCode.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o');
    const second = await DeviceIdentity.open({ storage: memoryStorage(), api, subtle });
    const bound = await second.recover(`  ${typed} `);
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;
    expect(second.accountId).toBe(first.accountId);
    expect(bound.callsign).toBe('KESTREL');
    expect(bound.recoveryCode).not.toBe(made.recoveryCode);
    expect(routes.accounts.get(first.accountId!)!.keys.length).toBe(2);
    expect(routes.seen[1]).toMatchObject({ path: '/api/recover', members: ['code', 'publicKey'] });
    // The old code is refused; the device that tried holds no account.
    const third = await DeviceIdentity.open({ storage: memoryStorage(), api, subtle });
    expect(await third.recover(made.recoveryCode)).toMatchObject({ ok: false, reason: 'That recovery code is not known', status: 401 });
    expect(third.accountId).toBeNull();
    // The new one works, once.
    expect((await third.recover(bound.recoveryCode)).ok).toBe(true);
    expect(third.accountId).toBe(first.accountId);
    const fourth = await DeviceIdentity.open({ storage: memoryStorage(), api, subtle });
    expect((await fourth.recover(bound.recoveryCode)).ok).toBe(false);
  });

  it('a new recovery code: the proof the device signs (renew: and the account) is the one the service checks; another device\'s proof is refused (401)', async () => {
    const { routes, endpoints } = service();
    const api = httpIdentityApi(endpoints);
    const id = await DeviceIdentity.open({ storage: memoryStorage(), api, subtle });
    const made = await id.create('KESTREL');
    if (!made.ok) throw new Error(made.reason);
    const renewed = await id.renewRecoveryCode();
    expect(renewed.ok).toBe(true);
    if (!renewed.ok) return;
    expect(renewed.recoveryCode).not.toBe(made.recoveryCode);
    expect(routes.accounts.get('acc-1')!.code).toBe(renewed.recoveryCode);
    expect(routes.seen[1]).toMatchObject({ path: '/api/recovery/renew', members: ['accountId', 'proof'] });
    // A proof signed by a key that is not the account's.
    const other = await DeviceIdentity.open({ storage: memoryStorage(), api, subtle });
    await other.create('HERON');
    const forged = await other.sign(new Uint8Array(0), '', '');
    expect(await api.renewRecoveryCode('acc-1', forged)).toMatchObject({ ok: false, reason: 'Not signed by a key of this account', status: 401 });
    expect(routes.accounts.get('acc-1')!.code).toBe(renewed.recoveryCode);
  });

  it('a 429 from the first candidate moves the request to the second with the document read in between; every candidate busy: the wait the service states; a server in standby: its 503', async () => {
    const { routes, endpoints, asked } = service();
    const api = httpIdentityApi(endpoints);
    routes.state.set('api://a', 30);
    const id = await DeviceIdentity.open({ storage: memoryStorage(), api, subtle });
    expect((await id.create('KESTREL')).ok).toBe(true);
    expect(asked).toEqual(['shell://endpoints.json', 'api://a/api/account', 'shell://endpoints.json', 'api://b/api/account']);
    // Both busy: nothing is made, the sentence says how long.
    routes.state.set('api://b', 45);
    const other = await DeviceIdentity.open({ storage: memoryStorage(), api, subtle });
    const refused = await other.create('HERON');
    expect(refused).toMatchObject({ ok: false, reason: 'Too many requests from this address', status: 429, retryAfterS: 30 });
    expect(other.accountId).toBeNull();
    // Standby (a stage move): 503 with Retry-After 4 from both.
    routes.state.set('api://a', 'standby');
    routes.state.set('api://b', 'standby');
    const standby = await other.create('HERON');
    expect(standby).toMatchObject({ ok: false, status: 503, retryAfterS: 4 });
    expect((standby as { reason: string }).reason).toMatch(/not taking requests now \(503\).*4 s/);
    // Open again: the same call goes through.
    routes.state.set('api://a', 'open');
    routes.state.set('api://b', 'open');
    expect((await other.create('HERON')).ok).toBe(true);
  });

  it('another callsign (the proof names the new one in upper case), a second change too soon (429 with its wait), and the end of the account: the browser forgets it and the callsign is free', async () => {
    const { routes, endpoints } = service();
    const api = httpIdentityApi(endpoints);
    const storage = kept();
    const id = await DeviceIdentity.open({ storage, api, subtle });
    await id.create('KESTREL');
    expect(await id.rename('osprey')).toEqual({ ok: true, callsign: 'OSPREY' });
    expect(id.callsign()).toBe('OSPREY');
    expect(storage.held!.callsign).toBe('OSPREY');
    expect(routes.accounts.get('acc-1')!.callsign).toBe('OSPREY');
    const again = await id.rename('MERLIN');
    expect(again).toMatchObject({ ok: false, reason: 'A callsign can be changed once in 30 days', status: 429, retryAfterS: 2_591_000 });
    expect(id.callsign()).toBe('OSPREY');
    // The end of the account.
    expect(await id.deleteAccount()).toEqual({ ok: true });
    expect(id.accountId).toBeNull();
    expect(storage.held).toBeNull();
    expect(routes.accounts.size).toBe(0);
    const next = await DeviceIdentity.open({ storage: memoryStorage(), api, subtle });
    expect((await next.create('OSPREY')).ok).toBe(true);
  });

  it('an answer that is not what the route states is a refusal, never a half-read account', async () => {
    const fetch: HttpFetch = (url) => Promise.resolve(url === 'shell://endpoints.json' ? json(200, { v: 1, build: 'b1', gate: [], api: ['api://a'], pub: [], bootPack: { url: 'p', hash: 'h', bytes: 1 } }) : json(201, { accountId: 'acc-9', callsign: 'KESTREL' }));
    const id = await DeviceIdentity.open({ storage: memoryStorage(), api: httpIdentityApi(new Endpoints('shell://endpoints.json', fetch)), subtle });
    const made = await id.create('KESTREL');
    expect(made.ok).toBe(false);
    expect((made as { reason: string }).reason).toMatch(/something else than the route states/);
    expect(id.accountId).toBeNull();
  });
});
