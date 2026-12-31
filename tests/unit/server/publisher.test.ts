/**
 * THE PUBLISHER (brief `server-persistence`, the acceptance line at stage-0 size, IN PROCESS): 500 polling menu
 * readers against `Publisher` on a clock the test moves; `pollAfterS` stretches and brings them back inside the
 * request budget, 429 beyond four times the budget and once the day's byte budget is spent, a request with the
 * token of a live session is still served, and a document is built at most once a second. The same line over
 * real HTTP beside a flying pilot is tests/net/server/pub.test.ts (the stack).
 */
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { LiveDocument, StatusDocument } from '@/core/contracts/net';
import type { CensusDocument } from '@/core/contracts/wire';
import { decodeDocument, encodeDocument } from '@/net';
import type { LobbyFacts } from '../../../server/link/messages';
import { AddressCount, AddressRate, DayBudget, DayShare } from '../../../server/pub/budget';
import { Publisher, PUBLISHER_DEFAULTS, type DocumentSource, type PublisherSettings, type PubRequest, type PubResponse } from '../../../server/pub/publisher';

const T0 = Date.UTC(2026, 11, 3, 10, 0, 0);

function rig(over: Partial<PublisherSettings> = {}, sessions: string[] = []) {
  let now = T0;
  const asked = { live: 0, status: 0, census: 0 };
  const facts: LobbyFacts = { online: 3, flying: 2, queued: 0, shipsSaved: 7, stations: 1, liveTick: 1000, rulesId: 'default', rulesVersion: 1, passive: 4, objectCap: 50_000, pressureStart: 0.7, sweptNow: 0 };
  const pads = Array.from({ length: 25 }, (_, i) => ({ siteId: 'site', padId: `lc-${i}`, class: 'medium' as const, state: 'free' as const, accountId: null, callsign: null, vesselId: null, freeAtTick: null, nextLiveTick: 1000, nextCohortTick: null, range: 'open' as const, rangeFromTick: null, vehicleId: null, access: null }));
  const source: DocumentSource = {
    live: () => (asked.live++, Promise.resolve({ summary: { online: 3, flying: 2, byBody: { earth: 2 }, queued: 0 }, feed: [], pads, lobby: facts })),
    status: () => (asked.status++, Promise.resolve({ lobby: facts })),
    census: (soi, since) => {
      asked.census++;
      if (soi !== 'earth') return Promise.resolve({ document: null });
      const document: CensusDocument = since === 3 ? { type: 'censusDelta', soi, seq: 4, baseSeq: 3, wallMs: now, tick: 1000, pollAfterS: 0, changed: [], removed: ['v-1'], unlisted: null } : { type: 'censusSnapshot', soi, seq: 4, wallMs: now, tick: 1000, pollAfterS: 0, entries: [], unlisted: null };
      return Promise.resolve({ document });
    },
  };
  let sent = 0;
  let open = true;
  let busy = false;
  const pub = new Publisher({
    settings: { ...PUBLISHER_DEFAULTS, ...over },
    now: () => now,
    source: () => (open ? source : null),
    state: () => (open ? 'open' : 'maintenance'),
    lobby: () => ({ id: 'lobby', name: 'Public', region: 'local', kind: 'public', build: 'b1', defsHash: 'h1', tiles: { earth: 'e1' }, softCap: 20, busy, timeModelSummary: 'one clock' }),
    liveSession: (token) => sessions.includes(token),
    encodeCensus: (d) => encodeDocument(d),
    sent: (bytes) => {
      sent += bytes;
    },
  });
  const get = (path: string, more: Partial<PubRequest> = {}): Promise<PubResponse | null> => pub.handle({ method: 'GET', path, since: null, authorization: null, acceptsGzip: true, address: '10.0.0.1', ...more });
  const json = <T>(r: PubResponse | null): T => JSON.parse((r!.headers['Content-Encoding'] === 'gzip' ? gunzipSync(r!.body) : Buffer.from(r!.body)).toString('utf8')) as T;
  return { pub, get, json, asked, sent: () => sent, advance: (ms: number) => (now += ms), now: () => now, close: () => (open = false), slows: () => (busy = true) };
}

/** `n` readers that obey the publisher (its `pollAfterS` with the client's quarter of jitter, a 429's Retry-After), for `seconds` of the rig's clock. */
async function readers(r: ReturnType<typeof rig>, n: number, seconds: number, more: (i: number) => Partial<PubRequest> = () => ({})) {
  let seed = 12345;
  const random = (): number => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x80000000);
  const due = Array.from({ length: n }, () => r.now() + random() * 4000);
  const perSecond: { requests: number; ok: number; busy: number; poll: number }[] = [];
  const end = r.now() + seconds * 1000;
  while (r.now() < end) {
    const slot = { requests: 0, ok: 0, busy: 0, poll: 0 };
    // (A second in ten steps: the readers that are due ask, in the order of their index.)
    for (let step = 0; step < 10; step++) {
      for (let i = 0; i < n; i++) {
        if (due[i]! > r.now()) continue;
        const res = (await r.get('/live.json', { address: `10.1.${i >> 8}.${i & 255}`, ...more(i) }))!;
        slot.requests++;
        let wait: number;
        if (res.status === 200) {
          slot.ok++;
          wait = r.json<LiveDocument>(res).pollAfterS;
          slot.poll = wait;
        } else {
          slot.busy++;
          wait = Number(res.headers['Retry-After']);
        }
        due[i] = r.now() + wait * 1000 * (1 + 0.25 * (2 * random() - 1));
      }
      r.advance(100);
    }
    perSecond.push(slot);
  }
  return perSecond;
}

const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);

describe('the publisher: the documents, the request budget, the byte budget', () => {
  it('live.json, status.json and the census are the announced documents, cached for a second and never built while nobody asks', async () => {
    const r = rig();
    expect(r.asked).toEqual({ live: 0, status: 0, census: 0 });
    const a = (await r.get('/live.json'))!;
    expect(a.status).toBe(200);
    expect(a.headers['Cache-Control']).toBe('public, max-age=1, s-maxage=1');
    expect(a.headers['Access-Control-Allow-Origin']).toBe('*');
    expect(a.headers['Content-Encoding']).toBe('gzip');
    const live = r.json<LiveDocument>(a);
    expect(Object.keys(live).sort()).toEqual(['feed', 'lobbies', 'pads', 'pollAfterS', 'summary']);
    expect(live.pollAfterS).toBe(4);
    expect(live.pads).toHaveLength(25);
    expect(live.lobbies[0]).toMatchObject({ id: 'lobby', online: 3, softCap: 20, shipsSaved: 7, stations: 1, status: 'open', rulesId: 'default' });
    // (Twenty-five pads and a lobby travel in under a kilobyte: the day's budget is counted in what is sent.)
    expect(a.body.length).toBeLessThan(1000);
    for (let i = 0; i < 20; i++) await r.get('/live.json');
    expect(r.asked.live).toBe(1);
    // A server that is too busy for one more says that they would wait, though there are places.
    r.slows();
    r.advance(1001);
    expect(r.json<LiveDocument>(await r.get('/live.json')).lobbies[0]).toMatchObject({ online: 3, softCap: 20, status: 'queued' });
    expect(r.asked.live).toBe(2);
    const status = r.json<StatusDocument>(await r.get('/status.json', { acceptsGzip: false }));
    expect(status).toEqual({ pollAfterS: 4, state: 'open', build: 'b1', defsHash: 'h1', rulesId: 'default', rulesVersion: 1, liveTick: 1000, tiles: { earth: 'e1' }, online: 3, softCap: 20 });
    const snap = (await r.get('/census/earth', { acceptsGzip: false }))!;
    expect(snap.headers['Content-Type']).toBe('application/octet-stream');
    expect(decodeDocument(snap.body)).toMatchObject({ ok: true, document: { type: 'censusSnapshot', soi: 'earth', seq: 4, pollAfterS: 4 } });
    const delta = (await r.get('/census/earth', { since: '3', acceptsGzip: false }))!;
    expect(decodeDocument(delta.body)).toMatchObject({ ok: true, document: { type: 'censusDelta', baseSeq: 3, removed: ['v-1'], pollAfterS: 4 } });
    expect((await r.get('/census/nowhere'))!.status).toBe(404);
    expect(await r.get('/elsewhere')).toBeNull();
    expect(await r.get('/census/%E0%A4%A')).toBeNull();
    expect(await r.get('/census/a/b')).toBeNull();
    const pre = (await r.get('/live.json', { method: 'OPTIONS' }))!;
    expect(pre.status).toBe(204);
    expect(pre.headers['Access-Control-Allow-Headers']).toBe('authorization, content-type');
    expect((await r.get('/live.json', { method: 'POST' }))!.status).toBe(405);
  });

  it('a process that cannot ask its directory says so: status.json answers maintenance, live.json 503 with Retry-After', async () => {
    const r = rig();
    r.close();
    const status = r.json<StatusDocument>(await r.get('/status.json'));
    expect(status.state).toBe('maintenance');
    const live = (await r.get('/live.json'))!;
    expect(live.status).toBe(503);
    expect(live.headers['Retry-After']).toBe('4');
  });

  it('FIVE HUNDRED READERS: pollAfterS stretches until they are back inside the request budget, and nobody is refused', async () => {
    const r = rig();
    const seconds = await readers(r, 500, 240);
    const first = seconds.slice(0, 4);
    const settled = seconds.slice(120);
    // At 4 s five hundred readers are 125 requests a second, two and a half times the budget of 50.
    expect(mean(first.map((s) => s.requests))).toBeGreaterThan(100);
    // Settled: the interval the readers are told is the one at which 500 make the budget (10 s), and they do.
    expect(mean(settled.map((s) => s.poll))).toBeGreaterThanOrEqual(9);
    expect(mean(settled.map((s) => s.poll))).toBeLessThanOrEqual(12);
    expect(mean(settled.map((s) => s.requests))).toBeLessThanOrEqual(55);
    expect(Math.max(...settled.map((s) => s.requests))).toBeLessThanOrEqual(100);
    expect(seconds.reduce((a, s) => a + s.busy, 0)).toBe(0);
    expect(r.pub.stretchedForS()).toBeGreaterThan(200);
    expect(Math.round(r.pub.readers())).toBeGreaterThan(440);
    expect(Math.round(r.pub.readers())).toBeLessThan(560);
    // A document a second at most, whatever asks.
    expect(r.asked.live).toBeLessThanOrEqual(241);
    // A hundred and ninety readers fit the budget at 4 s: no stretch.
    const small = rig();
    const calm = await readers(small, 190, 60);
    expect(Math.max(...calm.map((s) => s.poll))).toBe(4);
  });

  it('beyond four times the request budget in a second an anonymous request is answered 429 with Retry-After; a live session is served', async () => {
    const r = rig({}, ['acc-1.tok']);
    let ok = 0;
    let busy = 0;
    let retry = '';
    for (let i = 0; i < 300; i++) {
      const res = (await r.get('/live.json', { address: `10.2.0.${i % 250}` }))!;
      if (res.status === 200) ok++;
      else {
        busy++;
        retry = res.headers['Retry-After']!;
        expect(res.status).toBe(429);
        expect(JSON.parse(Buffer.from(res.body).toString('utf8'))).toEqual({ error: `The lobby is busy: trying again in ${retry} seconds`, retryAfterS: Number(retry) });
      }
    }
    expect(ok).toBe(200);
    expect(busy).toBe(100);
    expect(Number(retry)).toBeGreaterThanOrEqual(4);
    const flying = (await r.get('/census/earth', { authorization: 'Bearer acc-1.tok' }))!;
    expect(flying.status).toBe(200);
    expect((await r.get('/census/earth', { authorization: 'Bearer tok-unknown' }))!.status).toBe(429);
    expect(r.pub.stats).toMatchObject({ refusedRate: 101, servedSession: 1 });
    r.advance(1000);
    expect((await r.get('/live.json'))!.status).toBe(200);
  });

  it('THE DAY\'S BYTE BUDGET: pollAfterS at its maximum from half of it, 429 once it is spent, a live session still served, open again at 00:00 UTC', async () => {
    const r = rig({ bytesPerDay: 40_000 }, ['acc-1.tok']);
    const one = (await r.get('/live.json'))!.body.length;
    let n = 1;
    while (!r.pub.day.half) {
      r.advance(1100);
      await r.get('/live.json', { address: `10.3.0.${n++ % 250}` });
    }
    expect(r.pub.day.used).toBeGreaterThanOrEqual(20_000);
    expect(n).toBe(Math.ceil(20_000 / one));
    r.advance(1100);
    expect(r.json<LiveDocument>(await r.get('/live.json')).pollAfterS).toBe(30);
    while (r.pub.day.open) {
      r.advance(1100);
      await r.get('/live.json', { address: `10.3.1.${n++ % 250}` });
    }
    r.advance(1100);
    const spent = (await r.get('/live.json'))!;
    expect(spent.status).toBe(429);
    expect(Number(spent.headers['Retry-After'])).toBe(3600);
    expect(r.json<{ error: string }>(spent).error).toMatch(/^The game has sent out all it may in a day\. This opens again at 00:00 UTC, in 14 h\.$/);
    // A TENTH MORE IS KEPT FOR THE STATUS DOCUMENT: a page cannot start without it.
    expect((await r.get('/status.json'))!.status).toBe(200);
    while (r.pub.day.openToSmall) await r.get('/status.json', { address: `10.3.2.${n++ % 250}` });
    expect((await r.get('/status.json'))!.status).toBe(429);
    const used = r.pub.day.used;
    const flying = (await r.get('/live.json', { authorization: 'Bearer acc-1.tok' }))!;
    expect(flying.status).toBe(200);
    expect(r.json<LiveDocument>(flying).pollAfterS).toBe(30);
    // (A session's bytes are outside the anonymous budget.)
    expect(r.pub.day.used).toBe(used);
    expect(r.pub.day.spentInWeek()).toBe(1);
    expect(r.pub.stats.refusedBytes).toBe(2);
    // The next UTC day.
    r.advance(14 * 3_600_000);
    const next = (await r.get('/live.json'))!;
    expect(next.status).toBe(200);
    expect(r.json<LiveDocument>(next).pollAfterS).toBe(4);
    expect(r.pub.day.spentInWeek()).toBe(1);
  });

  it('ONE ADDRESS CANNOT SPEND THE DAY: with the shipped limits it is stopped at a tenth of it, and the others are served', async () => {
    const r = rig();
    r.pub.bytes.addresses.add('10.9.9.9', PUBLISHER_DEFAULTS.bytesPerDay / 10);
    const refused = (await r.get('/live.json', { address: '10.9.9.9' }))!;
    expect(refused.status).toBe(429);
    expect(r.json<{ error: string }>(refused).error).toMatch(/^Your network address .* at 00:00 UTC, in 14 h\.$/);
    expect((await r.get('/live.json', { address: '10.9.9.10' }))!.status).toBe(200);
    r.advance(14 * 3_600_000);
    expect((await r.get('/live.json', { address: '10.9.9.9' }))!.status).toBe(200);
  });

  it('A SIGNED-IN SCRIPT IS COUNTED BY ACCOUNT: at the permitted rate it is stopped at its account\'s share, then at its address\'s; a new session does not reset it', async () => {
    const tokens = Array.from({ length: 200 }, (_, i) => `acc-1.t${i}`);
    const r = rig({ perAccountBytesPerDay: 20_000, perAddressBytesPerDay: 10_000 }, [...tokens, 'acc-2.t']);
    let status = 200;
    let k = 0;
    while (status === 200 && k < 1000) {
      r.advance(250);
      status = (await r.get('/live.json', { authorization: `Bearer ${tokens[k % 200]}` }))!.status;
      k++;
    }
    expect(status).toBe(429);
    expect(r.sent()).toBeLessThan(32_000);
    expect((await r.get('/live.json', { authorization: 'Bearer acc-2.t' }))!.status).toBe(200);
  });

  it('A FLOOD FROM ONE ADDRESS IS ITS OWN AFFAIR: two thousand requests a second are refused to it, and every other page is answered its status and its documents', async () => {
    const r = rig();
    let page = 0;
    const answered = { status: 0, live: 0 };
    let flooded = 0;
    for (let s = 0; s < 20; s++) {
      for (let i = 0; i < 2000; i++) {
        if ((await r.get('/status.json', { address: '10.6.6.6' }))!.status === 200) flooded++;
        if (i % 200 === 100) {
          const address = `10.7.0.${page++ % 250}`;
          if ((await r.get('/status.json', { address }))!.status === 200) answered.status++;
          if ((await r.get('/live.json', { address }))!.status === 200) answered.live++;
        }
      }
      r.advance(1000);
    }
    expect(answered).toEqual({ status: 200, live: 200 });
    expect(flooded).toBeLessThanOrEqual(PUBLISHER_DEFAULTS.addressBurst + 20 * PUBLISHER_DEFAULTS.addressRequestsPerS);
    // And from many addresses at once: the status document, built once a second, is answered whatever the rest is refused.
    for (let i = 0; i < 400; i++) await r.get('/live.json', { address: `10.8.${i >> 8}.${i & 255}` });
    expect((await r.get('/live.json', { address: '10.9.0.1' }))!.status).toBe(429);
    expect((await r.get('/status.json', { address: '10.9.0.1' }))!.status).toBe(200);
  });
});

describe('the budgets', () => {
  it('a day budget restores what a start read back, a share of the day is per key and starts again at 00:00 UTC, an address count names the wait', () => {
    let now = T0;
    const day = new DayBudget(1000, () => now);
    day.restore(600);
    expect(day.half).toBe(true);
    day.add(300);
    expect(day.open).toBe(true);
    day.restore(100);
    expect(day.used).toBe(900);
    day.add(200);
    expect(day.open).toBe(false);
    expect(day.secondsToReset()).toBe(14 * 3600);
    const share = new DayShare(100, () => now, 2);
    share.add('a', 60);
    share.add('a', 60);
    expect([share.open('a'), share.open('b')]).toEqual([false, true]);
    share.add('a', -40);
    expect(share.use('a')).toBe(80);
    share.add('b', 1);
    share.add('c', 1);
    expect(share.keys).toBe(2);
    now += 14 * 3_600_000;
    expect(share.use('c')).toBe(0);
    const c = new AddressCount(2, 3_600_000);
    expect(c.take('a', now)).toBeNull();
    expect(c.take('a', now + 1000)).toBeNull();
    expect(c.take('a', now + 2000)).toBe(3598);
    expect(c.take('b', now + 2000)).toBeNull();
    expect(c.take('a', now + 3_600_001)).toBeNull();
    // A burst, then the hour's rate: thirty an hour is one every two minutes.
    const r = new AddressRate(30, 3);
    expect([0, 1, 2].map(() => r.take('a', now))).toEqual([null, null, null]);
    expect(r.take('a', now)).toBe(120);
    expect(r.take('b', now)).toBeNull();
    expect(r.take('a', now + 60_000)).toBe(60);
    expect(r.take('a', now + 120_000)).toBeNull();
    expect(r.take('a', now + 120_000)).toBe(120);
    expect([0, 1, 2, 3].map(() => r.take('a', now + 7_200_000) === null)).toEqual([true, true, true, false]);
  });
});
