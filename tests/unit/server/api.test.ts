/**
 * THE API'S TWO ROUTES OF BUILDER 8 (server/api/api.ts), in process: `GET /packs.json`, the pack list of the
 * program entry's service in the shape a client's terrain pack source reads (`PackList` of
 * src/terrain/packIndex.ts), and `POST /api/plan`, the planning endpoint, against a handler of the shape of the
 * client's `PlanningHandler.handle` (server/ cannot import the real one today).
 */
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { Api, type ApiDeps, type ApiRequest } from '../../../server/api/api';
import type { Accounts } from '../../../server/gate/identity';
import { PACK_FORMAT_VERSION, type PackList } from '@/terrain/packIndex';

const T0 = Date.UTC(2026, 11, 3, 14, 0, 0);
const SETTINGS = { bytesPerDay: 1e9, perAddressBytes: 2e6, perAddressWindowS: 600, tokenRequestsPerS: 2, tokenBurst: 10 };

function rig(over: Partial<ApiDeps> = {}) {
  let now = T0;
  const sent: { bytes: number; anonymous: boolean }[] = [];
  const api = new Api({
    settings: SETTINGS,
    now: () => now,
    accounts: {} as Accounts,
    open: () => true,
    lobbies: () => Promise.resolve([]),
    liveSession: (token) => token === 'tok-ann' || token === 'tok-bob',
    sent: (bytes, _address, anonymous) => void sent.push({ bytes, anonymous }),
    accountOf: (token) => (token === 'tok-ann' ? 'acc-ann' : token === 'tok-bob' ? 'acc-bob' : null),
    ...over,
  });
  const ask = (r: Partial<ApiRequest> & { path: string }) => api.handle({ method: 'GET', body: undefined, authorization: null, address: '10.0.0.1', ...r });
  return { api, ask, sent, advance: (ms: number) => void (now += ms) };
}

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
  it('GET /packs.json is the entry\'s pack list to the byte, packed for a reader that takes gzip, `no-cache`, readable from another origin, and counted on the anonymous API budget', async () => {
    let made = 0;
    const { api, ask, sent } = rig({ packList: () => (made++, Promise.resolve(list('20261203'))) });
    const plain = (await ask({ path: '/packs.json' }))!;
    expect(plain.status).toBe(200);
    expect(JSON.parse(Buffer.from(plain.body).toString('utf8'))).toEqual(list('20261203'));
    expect(plain.headers).toMatchObject({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin', Vary: 'Accept-Encoding' });
    expect(plain.headers['Content-Encoding']).toBeUndefined();
    const packed = (await ask({ path: '/packs.json', acceptsGzip: true }))!;
    expect(packed.headers['Content-Encoding']).toBe('gzip');
    expect(JSON.parse(gunzipSync(Buffer.from(packed.body)).toString('utf8'))).toEqual(list('20261203'));
    expect(packed.body.length).toBeLessThan(plain.body.length);
    // The service is asked at every request (it holds its own day's list); the bytes are the anonymous budget's.
    expect(made).toBe(2);
    expect(api.day.used).toBe(plain.body.length + packed.body.length);
    expect(sent.every((s) => s.anonymous)).toBe(true);
    expect(api.stats.packLists).toBe(2);
    // A pilot in flight is served outside the anonymous budget.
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

  it('ONE SESSION\'S TOKEN HAS ITS OWN RATE in front of the handler: a burst of ten, then two a second; the rest are 429 and never reach it', async () => {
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
