/**
 * THE API'S TWO ROUTES OF BUILDER 8 (server/api/api.ts), in process: `GET /packs.json`, the pack list of the
 * program entry's service in the shape a client's terrain pack source reads (`PackList` of
 * src/terrain/packIndex.ts), and `POST /api/plan`, the planning endpoint, against a handler of the shape of the
 * client's `PlanningHandler.handle` (server/ cannot import the real one today).
 */
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { Api, type ApiDeps, type ApiRequest } from '../../../server/api/api';
import { settingsFromEnv } from '../../../server/config';
import type { Accounts } from '../../../server/gate/identity';
import { PACK_FORMAT_VERSION, type PackList } from '@/terrain/packIndex';

const T0 = Date.UTC(2026, 11, 3, 14, 0, 0);
const SETTINGS = settingsFromEnv({ DATABASE_URL: 'postgres://x', LOBBY_EPOCH_TICK: '0' }).api;

function rig(over: Partial<ApiDeps> = {}) {
  let now = T0;
  const sent: { bytes: number; anonymous: boolean }[] = [];
  const api = new Api({
    settings: SETTINGS,
    now: () => now,
    accounts: {} as Accounts,
    field: { take: () => Promise.reject(new Error('no report is sent here')) },
    open: () => true,
    lobbies: () => Promise.resolve([]),
    liveSession: (token) => /^tok-(ann|bob)/.test(token),
    sent: (bytes, _address, anonymous) => void sent.push({ bytes, anonymous }),
    accountOf: (token) => (token.startsWith('tok-ann') ? 'acc-ann' : token.startsWith('tok-bob') ? 'acc-bob' : null),
    ...over,
  });
  const ask = (r: Partial<ApiRequest> & { path: string }) => api.handle({ method: 'GET', body: undefined, authorization: null, address: '10.0.0.1', ...r });
  return { api, ask, sent, advance: (ms: number) => void (now += ms) };
}

const textOf = (r: { headers: Record<string, string>; body: Uint8Array }): string => (r.headers['Content-Encoding'] === 'gzip' ? gunzipSync(r.body) : Buffer.from(r.body)).toString('utf8');

/** A pack list as the entry's service makes one: a set of two packs behind a bucket mirror and a slice mirror. */
function list(day: string): PackList {
  const doc = {
    v: PACK_FORMAT_VERSION,
    day,
    mirrors: [
      { kind: 'bucket', mode: 'ranges' },
      { kind: 'mirror', mode: 'slices', sliceBytes: 262144, base: 'https://shell.example/packs/' },
    ],
    sets: { earth: { type: 'tiles', index: { hash: 'aa', bytes: 10, urls: [`https://bucket.example/aa?X-Amz-Date=${day}T000000Z&X-Amz-Expires=604800`] }, packs: [{ hash: 'bb', bytes: 20, urls: [`https://bucket.example/bb?X-Amz-Date=${day}T000000Z&X-Amz-Expires=604800`] }] } },
  };
  return doc as unknown as PackList;
}

describe('the API: the pack list', () => {
  it('GET /packs.json is the entry\'s pack list to the byte, packed whatever the reader says it takes, `no-cache`, readable from another origin, and counted', async () => {
    let made = 0;
    const { api, ask, sent } = rig({ packList: () => (made++, Promise.resolve(list('20261203'))) });
    const answers = [(await ask({ path: '/packs.json' }))!, (await ask({ path: '/packs.json', acceptsGzip: true }))!];
    for (const r of answers) {
      expect(r.status).toBe(200);
      expect(r.headers).toMatchObject({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' });
      expect(JSON.parse(textOf(r))).toEqual(list('20261203'));
    }
    // The service is asked at every request (it holds its own day's list); the bytes are the anonymous budget's.
    expect(made).toBe(2);
    expect(api.day.used).toBe(answers[0]!.body.length + answers[1]!.body.length);
    expect(sent.every((s) => s.anonymous)).toBe(true);
    expect(api.stats.packLists).toBe(2);
    // A pilot in flight has bytes of her own.
    const used = api.day.used;
    expect((await ask({ path: '/packs.json', authorization: 'Bearer tok-ann' }))!.status).toBe(200);
    expect(api.day.used).toBe(used);
    // The preflight of a page on another origin, and a POST.
    expect((await ask({ path: '/packs.json', method: 'OPTIONS' }))!.status).toBe(204);
    expect((await ask({ path: '/packs.json', method: 'POST' }))!.status).toBe(405);
  });

  it('a process with no pack list says 404 (a client asks its next candidate); a list that cannot be made is 503 with the reason; once the day\'s anonymous budget is spent the list is refused 429', async () => {
    const none = rig();
    const r = (await none.ask({ path: '/packs.json' }))!;
    expect(r.status).toBe(404);
    expect(JSON.parse(Buffer.from(r.body).toString('utf8'))).toEqual({ error: 'This server has no pack list' });
    const broken = rig({ packList: () => Promise.reject(new Error('the sets document is not there')) });
    const b = (await broken.ask({ path: '/packs.json' }))!;
    expect(b.status).toBe(503);
    expect(JSON.parse(Buffer.from(b.body).toString('utf8')).error).toMatch(/the sets document is not there/);
    expect(broken.api.stats.packListFailed).toBe(1);
    const spent = rig({ packList: () => Promise.resolve(list('20261203')), settings: { ...SETTINGS, bytesPerDay: 100 } });
    expect((await spent.ask({ path: '/packs.json' }))!.status).toBe(200);
    const refused = (await spent.ask({ path: '/packs.json', address: '10.0.0.2' }))!;
    expect(refused.status).toBe(429);
    expect(Number(refused.headers['Retry-After'])).toBeGreaterThan(0);
  });
});

describe('the API: what may be drawn in a day', () => {
  const PLAN = { path: '/api/plan', method: 'POST', body: {} };
  /** A long plan as the planner answers one, a third of a megabyte of numbers. */
  const long = JSON.stringify({ ok: true, result: Array.from({ length: 17_000 }, (_, i) => Math.sin(i * 1.7)) });

  it('A SIGNED-IN SCRIPT AT THE PERMITTED RATE IS STOPPED AT ITS ACCOUNT\'S SHARE OF THE DAY, and a new session of the account does not reset it; other pilots are served', async () => {
    const { api, ask, sent, advance } = rig({ plan: () => ({ status: 200, body: long }), settings: { ...SETTINGS, perAccountBytesPerDay: 2e6, perAddressBytesPerDay: 1e6 } });
    let last = (await ask({ ...PLAN, authorization: 'Bearer tok-ann-1' }))!;
    for (let k = 0; k < 600 && last.status === 200; k++) {
      advance(500);
      last = (await ask({ ...PLAN, authorization: `Bearer tok-ann-${k >> 4}` }))!;
    }
    expect(last.status).toBe(429);
    expect(JSON.parse(textOf(last)).error).toMatch(/^Your network address has been sent all it may be in a day\. This opens again at 00:00 UTC, in 10 h\.$/);
    // Her own share, then her address's, and one answer over each at most.
    const drawn = sent.reduce((n, s) => n + s.bytes, 0);
    expect(drawn).toBeGreaterThan(3e6);
    expect(drawn).toBeLessThan(3e6 + 2 * long.length);
    expect((await ask({ ...PLAN, authorization: 'Bearer tok-bob', address: '10.0.0.2' }))!.status).toBe(200);
    // The next UTC day.
    advance(10 * 3_600_000);
    expect((await ask({ ...PLAN, authorization: 'Bearer tok-ann-9' }))!.status).toBe(200);
    expect(api.stats.refusedAddress).toBe(1);
  });

  it('ALL PILOTS TOGETHER HAVE ONE DAILY TOTAL, whatever number of accounts they are', async () => {
    let n = 0;
    const many = rig({ plan: () => ({ status: 200, body: long }), liveSession: () => true, accountOf: () => `acc-${n++}`, settings: { ...SETTINGS, sessionBytesPerDay: 3e6, bytesPerDay: 1e6 } });
    let served = 0;
    for (let k = 0; k < 400; k++) if ((await many.ask({ ...PLAN, authorization: `Bearer t${k}`, address: `10.0.${k >> 8}.${k & 255}` }))!.status === 200) served++;
    expect(many.sent.reduce((a, s) => a + s.bytes, 0)).toBeLessThan(4e6 + 400 * 200 + 2 * long.length);
    expect(served).toBeLessThan(60);
  });

  it('a long plan is sent packed', async () => {
    const { ask } = rig({ plan: () => ({ status: 200, body: long }) });
    const r = (await ask({ ...PLAN, authorization: 'Bearer tok-ann' }))!;
    expect(textOf(r)).toBe(long);
    expect(r.body.length).toBeLessThan(0.6 * long.length);
    expect(r.headers['Content-Length']).toBe(String(r.body.length));
  });

  it('ONE ADDRESS CANNOT SPEND THE STRANGERS\' DAY: with the shipped limits it is stopped at a hundredth, and once the pack lists have spent the day an account can still be made', async () => {
    const big = { packList: () => Promise.resolve({ v: Array.from({ length: 20_000 }, (_, i) => Math.sin(i)) }) };
    const one = rig(big);
    for (let k = 0; k < 200; k++) await one.ask({ path: '/packs.json' });
    expect(one.api.day.used).toBeLessThan(0.012 * one.api.day.bytesPerDay);
    expect((await one.ask({ path: '/packs.json' }))!.status).toBe(429);
    expect((await one.ask({ path: '/packs.json', address: '10.0.0.2' }))!.status).toBe(200);
    let made = 0;
    const many = rig({ ...big, accounts: { challenges: { issue: () => (made++, { nonce: 'n' }) } } as unknown as Accounts });
    for (let k = 0; many.api.day.open; k++) await many.ask({ path: '/packs.json', address: `10.1.${k >> 8}.${k & 255}` });
    expect((await many.ask({ path: '/packs.json', address: '10.0.0.9' }))!.status).toBe(429);
    expect((await many.ask({ path: '/api/challenge', address: '10.0.0.9' }))!.status).toBe(200);
    expect(made).toBe(1);
  });

  it('A HUNDRED ADDRESSES THAT TAKE ALL THEY ARE GIVEN DO NOT KEEP A PAGE FROM STARTING, nor eight players behind one address who come five times each', async () => {
    // (A pack list of the size of the real one, 15 kB packed.)
    const { api, ask } = rig({ packList: () => Promise.resolve({ v: Array.from({ length: 1700 }, (_, i) => Math.sin(i)) }) });
    const script = Array.from({ length: 100 }, (_, a) => `203.0.113.${a}`);
    for (let open = script; open.length > 0; ) {
      const next: string[] = [];
      for (const address of open) if ((await ask({ path: '/packs.json', address }))!.status === 200) next.push(address);
      open = next;
    }
    const size = (await ask({ path: '/packs.json', address: '198.51.100.7' }))!;
    expect(size.status).toBe(200);
    expect(size.body.length).toBeGreaterThan(14_000);
    expect(api.day.half).toBe(true);
    for (let k = 0; k < 8 * 5; k++) expect((await ask({ path: '/packs.json', address: '198.51.100.8' }))!.status).toBe(200);
    const refused = (await ask({ path: '/packs.json', address: script[0]! }))!;
    expect(JSON.parse(textOf(refused)).error).toMatch(/^Your network address has been sent all it may be in a day\. This opens again at 00:00 UTC/);
  });
});

describe('the API: the planning endpoint', () => {
  it('POST /api/plan hands the request\'s JSON and THE CALLER\'S ACCOUNT to the handler and answers what it answers, to the byte; without a live session 401, without a handler 404', async () => {
    const calls: { body: string; scope: string }[] = [];
    const { api, ask } = rig({ plan: (body, scope) => (calls.push({ body, scope }), { status: 200, body: JSON.stringify({ ok: true, result: { kind: 'approaches', approaches: [] }, computeMs: 1.5, cached: scope === 'acc-bob' }) }) });
    const request = { kind: 'approaches', ut: 100, vessel: { rev: 3 }, target: { rev: 9 } };
    const ann = (await ask({ path: '/api/plan', method: 'POST', body: request, authorization: 'Bearer tok-ann' }))!;
    expect(ann.status).toBe(200);
    expect(JSON.parse(Buffer.from(ann.body).toString('utf8'))).toEqual({ ok: true, result: { kind: 'approaches', approaches: [] }, computeMs: 1.5, cached: false });
    expect(ann.headers['Cache-Control']).toBe('no-store');
    const bob = (await ask({ path: '/api/plan', method: 'POST', body: request, authorization: 'Bearer tok-bob' }))!;
    expect(JSON.parse(Buffer.from(bob.body).toString('utf8')).cached).toBe(true);
    // The same request of two pilots reached the handler under two scopes: neither is answered from the other's.
    expect(calls).toEqual([
      { body: JSON.stringify(request), scope: 'acc-ann' },
      { body: JSON.stringify(request), scope: 'acc-bob' },
    ]);
    expect(api.stats.plans).toBe(2);
    // A stranger, a token that is no live session's, a body that is not JSON.
    expect((await ask({ path: '/api/plan', method: 'POST', body: request }))!.status).toBe(401);
    expect((await ask({ path: '/api/plan', method: 'POST', body: request, authorization: 'Bearer nobody' }))!.status).toBe(401);
    expect((await ask({ path: '/api/plan', method: 'POST', body: undefined, authorization: 'Bearer tok-ann' }))!.status).toBe(400);
    expect(calls).toHaveLength(2);
    // The handler's refusal of a request (the planning code's own 400) passes through as it is.
    const picky = rig({ plan: () => ({ status: 400, body: JSON.stringify({ ok: false, error: { name: 'PlanningRequestError', message: 'planning: no such body' } }) }) });
    const no = (await picky.ask({ path: '/api/plan', method: 'POST', body: request, authorization: 'Bearer tok-ann' }))!;
    expect(no.status).toBe(400);
    expect(JSON.parse(Buffer.from(no.body).toString('utf8')).error.name).toBe('PlanningRequestError');
    // No handler in this process: 404, as for the pack list.
    expect((await rig().ask({ path: '/api/plan', method: 'POST', body: request, authorization: 'Bearer tok-ann' }))!.status).toBe(404);
  });

  it('ONE ACCOUNT HAS ITS OWN RATE in front of the handler: a burst of ten, then two a second; the rest are 429 and never reach it', async () => {
    let reached = 0;
    const { ask, advance } = rig({ plan: () => (reached++, { status: 200, body: '{}' }) });
    const statuses: number[] = [];
    for (let k = 0; k < 40; k++) statuses.push((await ask({ path: '/api/plan', method: 'POST', body: {}, authorization: 'Bearer tok-ann' }))!.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(30);
    expect(reached).toBe(10);
    advance(1000);
    expect((await ask({ path: '/api/plan', method: 'POST', body: {}, authorization: 'Bearer tok-ann' }))!.status).toBe(200);
    expect((await ask({ path: '/api/plan', method: 'POST', body: {}, authorization: 'Bearer tok-ann' }))!.status).toBe(200);
    expect((await ask({ path: '/api/plan', method: 'POST', body: {}, authorization: 'Bearer tok-ann' }))!.status).toBe(429);
    // Another pilot is not held by it.
    expect((await ask({ path: '/api/plan', method: 'POST', body: {}, authorization: 'Bearer tok-bob' }))!.status).toBe(200);
  });
});
