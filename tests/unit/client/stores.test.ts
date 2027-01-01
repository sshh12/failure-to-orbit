/**
 * THE STORES AND THE POLLER (brief `netcode-client`: "ClientStores filled from messages and from live.json
 * polling ...; the poller obeys the pollAfterS field of each public document and Retry-After on 429, keeping
 * the last document meanwhile"; "the census store from the public documents (HTTP snapshot plus
 * sequence-numbered deltas, polled ... only while the map is open), ... with solid/echo classification from
 * the entry (head, horizon, forecast chain validity, reservation, clock id) and the own clock"; the LEAD
 * NOTE on the visible launch queue; the clock states a player is shown).
 *
 *   1. `classify`: the directory's rule U2 read off an entry, case by case of ARCHITECTURE 5.4.
 *   2. `ClientCensus`: the relevant set of the socket and the documents of the publisher in one map.
 *   3. `PublicPoller` against a publisher in process: the REAL census builder of the universe (`CensusBook`)
 *      and the wire's document codec behind a fetch a test can make busy.
 *   4. The stores from the socket, through the real server half: ships with what was removed and moved, the
 *      launch queue as session.ts states it, the clock states as the server words them.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { CENSUS_FOR_EVER_TICKS, type AssemblyView, type ClockState, type FeedEvent, type LobbySummary, type MovedShip, type PadState, type Prompt, type RemovedShip, type RosterEntry, type ShipRecord, type TimeOffer } from '@/core/contracts/net';
import { DEFAULT_ACCESS } from '@/core/contracts/things';
import type { SeatResult } from '@/core/contracts/session';
import type { CensusEntry as SentEntry } from '@/core/contracts/wire';
import { Endpoints, type HttpFetch, type HttpResponse } from '@/client/endpoints';
import { classify, ClientCensus, createNetStores, patchAt } from '@/client/net';
import { isWeakClient, PublicPoller } from '@/client/poll';
import { decodeDocument, encodeDocument } from '@/net';
import { CensusBook, presenceOf } from '@/universe/messages';
import { library, profileOf, seeded, World, type Bot } from '../../net/client/harness/world';

// ----------------------------------------------------------------------------------------- 1. classify

const conic = { p: 7e6, e: 0, a: 7e6, inc: 0, lan: 0, argPe: 0, tPeriapsis: 0, mu: 3.986e14 } as unknown as CensusEntry['patches'][number]['conic'];

type CensusEntry = SentEntry & { kind: 'ship' };

function entry(over: Partial<CensusEntry> = {}): CensusEntry {
  return { vesselId: 'v1', craftIds: ['v1'], kind: 'ship', name: 'Vega', vehicleId: 'veh', ownerIds: ['acc'], ownerCallsigns: ['ACC'], bodyId: 'home', patches: [{ bodyId: 'home', conic, fromTick: 1000, toTick: 9000, forecast: true }], landed: null, headTick: 1000, horizonTick: null, chainEndTick: 9000, clockId: null, reservedBy: null, limitTick: null, radius: 5, expiresWallMs: null, thrusting: false, revision: 1, structureRevision: 0, access: [0], ...over };
}

describe('solid or echo, decided on the client from the entry and the own clock (U2, 5.4)', () => {
  const me = (tick: number, clockId: string | null = 'mine') => ({ tick, clockId });

  it('a vessel on my clock is solid; on another clock it is a projected echo when it is behind me and a recorded echo when it is ahead', () => {
    expect(classify(entry({ clockId: 'mine', headTick: 5000 }), me(5000))).toEqual({ presence: 'solid', reason: null, timeOffset: 0 });
    expect(classify(entry({ clockId: 'theirs', headTick: 4000 }), me(5000))).toEqual({ presence: 'projectedEcho', reason: 'otherClock', timeOffset: -1000 });
    expect(classify(entry({ clockId: 'theirs', headTick: 6000 }), me(5000))).toEqual({ presence: 'recordedEcho', reason: 'ahead', timeOffset: 1000 });
    // (A viewer without a clock, the menu's map: nothing attended is solid to it.)
    expect(classify(entry({ clockId: 'theirs', headTick: 4000 }), me(5000, null)).presence).toBe('projectedEcho');
  });

  it('a passive vessel is solid from its head to the end of its window, and a recorded echo before its head', () => {
    expect(classify(entry(), me(1000)).presence).toBe('solid');
    expect(classify(entry(), me(9000)).presence).toBe('solid');
    expect(classify(entry(), me(999))).toEqual({ presence: 'recordedEcho', reason: 'ahead', timeOffset: 1 });
  });

  it('the window ends at the earliest of the horizon, the limit and the end of the computed chain, each with its own words', () => {
    expect(classify(entry(), me(9001))).toMatchObject({ presence: 'projectedEcho', reason: 'notComputed' });
    expect(classify(entry({ horizonTick: 4000 }), me(4001))).toMatchObject({ presence: 'projectedEcho', reason: 'fatePending' });
    expect(classify(entry({ horizonTick: 4000 }), me(4000)).presence).toBe('solid');
    expect(classify(entry({ limitTick: 3000 }), me(3001))).toMatchObject({ presence: 'projectedEcho', reason: 'limit' });
    expect(classify(entry({ limitTick: 3000, horizonTick: 2000 }), me(2500))).toMatchObject({ presence: 'projectedEcho', reason: 'fatePending' });
    // A clear orbit states "for ever" as its chain's end, a landed vessel has no chain: neither window ends.
    expect(classify(entry({ chainEndTick: 1000 + CENSUS_FOR_EVER_TICKS }), me(1e15)).presence).toBe('solid');
    expect(classify(entry({ landed: { bodyId: 'home', latitude: 0, longitude: 0, altitude: 0, q: { x: 0, y: 0, z: 0, w: 1 } }, patches: [], chainEndTick: 1000 }), me(1e12)).presence).toBe('solid');
  });

  it('a passive vessel reserved by an island of another clock is an echo; reserved by my own it is solid', () => {
    expect(classify(entry({ reservedBy: 'theirs' }), me(5000))).toMatchObject({ presence: 'projectedEcho', reason: 'reserved' });
    expect(classify(entry({ reservedBy: 'mine' }), me(5000)).presence).toBe('solid');
  });

  it('A SOLID VESSEL IS NEVER CHAINED ON THE CLIENT: its patch at a tick is the entry own, and there is none where the server computed none', () => {
    const e = entry();
    expect(patchAt(e, 5000)).toBe(e.patches[0]);
    expect(patchAt(e, 9001)).toBeNull();
    expect(patchAt(e, 999)).toBeNull();
    // The 1 Hz elements of a thrusting craft of the relevant set take the chain's place from their tick on.
    const elements = { vesselId: 'v1', tick: 6000, bodyId: 'home', conic };
    expect(patchAt(e, 5000, elements)).toBe(e.patches[0]);
    expect(patchAt(e, 6500, elements)).toMatchObject({ fromTick: 6000, forecast: true });
  });
});

// ------------------------------------------------------------------------------------- 2. ClientCensus

describe('the census of a client: the relevant set of the socket and the documents of the publisher', () => {
  it('a full set replaces, a delta applies only on the set it names, and a gap is counted and changes nothing', () => {
    const c = new ClientCensus();
    c.full({ type: 'relevantFull', seq: 3, tick: 10, entries: [entry({ vesselId: 'a' }), entry({ vesselId: 'b' })] });
    expect([...c.get().keys()]).toEqual(['a', 'b']);
    expect(c.delta({ type: 'relevantDelta', seq: 4, baseSeq: 3, tick: 11, changed: [entry({ vesselId: 'c' })], removed: ['a'], elements: [{ vesselId: 'c', tick: 11, bodyId: 'home', conic }] })).toBe(true);
    expect([...c.get().keys()].sort()).toEqual(['b', 'c']);
    expect(c.elementsOf('c')?.tick).toBe(11);
    const before = c.get();
    expect(c.delta({ type: 'relevantDelta', seq: 9, baseSeq: 7, tick: 12, changed: [entry({ vesselId: 'z' })], removed: ['b'], elements: [] })).toBe(false);
    expect(c.get()).toBe(before);
    expect(c.gaps).toBe(1);
  });

  it('a document is taken by its sequence number; an entry of the relevant set wins over the document, which carries no name', () => {
    const c = new ClientCensus();
    const doc = (seq: number, ids: string[]) => ({ type: 'censusSnapshot' as const, soi: 'home', seq, wallMs: 0, tick: 0, pollAfterS: 1, entries: ids.map((id) => entry({ vesselId: id, name: '' })), unlisted: null });
    expect(c.document(doc(5, ['a', 'b']))).toBe('applied');
    expect(c.document(doc(5, ['a']))).toBe('stale');
    expect(c.document({ type: 'censusDelta', soi: 'home', seq: 9, baseSeq: 7, wallMs: 0, tick: 0, pollAfterS: 1, changed: [], removed: [], unlisted: null })).toBe('needSnapshot');
    expect(c.document({ type: 'censusDelta', soi: 'home', seq: 6, baseSeq: 5, wallMs: 0, tick: 0, pollAfterS: 1, changed: [entry({ vesselId: 'c', name: '' })], removed: ['b'], unlisted: null })).toBe('applied');
    expect([...c.get().keys()].sort()).toEqual(['a', 'c']);
    expect(c.seqOf('home')).toBe(6);
    c.full({ type: 'relevantFull', seq: 1, tick: 0, entries: [entry({ vesselId: 'a', name: 'Alpha' })] });
    expect(c.get().get('a')!.name).toBe('Alpha');
    expect(c.get().get('c')!.name).toBe('');
    c.dropSphere('home');
    expect([...c.get().keys()]).toEqual(['a']);
  });
});

// --------------------------------------------------------------------------------------- 3. the poller

const json = (status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse => ({ status, headers: { get: (n) => headers[n.toLowerCase()] ?? null }, json: () => Promise.resolve(body), arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
const bytes = (b: Uint8Array): HttpResponse => ({ status: 200, headers: { get: () => null }, json: () => Promise.reject(new Error('not JSON')), arrayBuffer: () => Promise.resolve(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer) });

describe('the poller of the public documents against a publisher in process', () => {
  let world: World;
  let book: CensusBook;
  let soi = '';
  let first = '';
  const hits: { url: string; atMs: number }[] = [];
  /** What the publisher 'a' answers instead of its documents (a test makes it busy), and what its documents say of the next poll. */
  let busy: { a: number | null; b: number | null } = { a: null, b: null };
  let pollAfterS = 4;
  let censusPollS = 1;
  const lobbies = [{ id: 'lobby', status: 'open' }] as unknown as LobbySummary[];
  const pads: PadState[] = [{ siteId: 'site', padId: 'p1', class: 'heavy', state: 'free', accountId: null, callsign: null, vesselId: null, freeAtTick: null, nextLiveTick: null, nextCohortTick: null, range: 'open', rangeFromTick: null, vehicleId: null, access: null }];
  const feed: FeedEvent[] = [{ id: 'f1', wallMs: 1, tick: null, kind: 'notice', text: 'The range is open', vesselIds: [], callsigns: [], provisional: false }];

  const publisher: HttpFetch = (url) => {
    hits.push({ url, atMs: world.scheduler.now() });
    if (url === 'shell://endpoints.json') return Promise.resolve(json(200, { v: 1, build: 'b', gate: [], api: [], pub: ['pub://a', 'pub://b'], bootPack: { url: '', hash: '', bytes: 0 } }));
    const which = url.startsWith('pub://a') ? 'a' : 'b';
    if (busy[which] !== null) return Promise.resolve(json(429, null, { 'retry-after': String(busy[which]) }));
    const path = url.slice('pub://a'.length);
    if (path === '/live.json') return Promise.resolve(json(200, { pollAfterS, summary: presenceOf(world.server.u), lobbies, feed, pads }));
    const m = /^\/census\/([^?]+)(?:\?since=(\d+))?$/.exec(path);
    if (!m) return Promise.resolve(json(404, null));
    const body = decodeURIComponent(m[1]!);
    const doc = (m[2] !== undefined ? book.delta(body, Number(m[2])) : null) ?? book.snapshot(body);
    return Promise.resolve(bytes(encodeDocument({ ...doc, pollAfterS: censusPollS })));
  };

  const make = (token: () => string | null = () => null): { poller: PublicPoller; stores: ReturnType<typeof createNetStores>; census: ClientCensus } => {
    const stores = createNetStores();
    const census = new ClientCensus();
    const poller = new PublicPoller({
      endpoints: new Endpoints('shell://endpoints.json', publisher),
      scheduler: world.scheduler,
      random: seeded(7),
      stores,
      census,
      decodeCensus: (b) => {
        const d = decodeDocument(b);
        return d.ok ? d.document : null;
      },
      sessionToken: token,
    });
    return { poller, stores, census };
  };
  const since = (i: number, what: string): number => hits.slice(i).filter((h) => h.url.includes(what)).length;

  beforeAll(async () => {
    world = await World.create({ scenario: 'qa-powered-descent' });
    const craft = await world.server.addScenarioCraft('qa-powered-descent', 'ann', { seated: false });
    soi = craft.bodyId;
    first = craft.vesselId;
    book = new CensusBook(world.server.u, 1, 8);
  }, 120_000);

  it('live.json fills presence, feed and pads, and is asked again when the document says: every 3 to 5 s at its 4 s, and seldom when the publisher raises it', async () => {
    const { poller, stores } = make();
    busy = { a: null, b: null };
    pollAfterS = 4;
    const i = hits.length;
    poller.start();
    await world.run(40);
    expect(poller.liveState()).toBe('ok');
    expect(stores.pads.get()).toEqual(pads);
    expect(stores.feed.get()).toEqual(feed);
    expect(stores.presence.get().summary).toEqual(presenceOf(world.server.u));
    const n = since(i, '/live.json');
    expect(n).toBeGreaterThanOrEqual(8);
    expect(n).toBeLessThanOrEqual(14);
    // The publisher under load: 30 s.
    pollAfterS = 30;
    await world.run(6);
    const j = hits.length;
    await world.run(60);
    expect(since(j, '/live.json')).toBeLessThanOrEqual(3);
    // Nothing is polled while the tab is hidden, and at once when it is back.
    poller.setHidden(true);
    const k = hits.length;
    await world.run(90);
    expect(since(k, '/live.json')).toBe(0);
    expect(poller.liveState()).toBe('idle');
    poller.setHidden(false);
    await world.run(0.2);
    expect(since(k, '/live.json')).toBe(1);
    // No census was ever asked for: the map is closed.
    expect(since(i, '/census/')).toBe(0);
    poller.stop();
  });

  it('a lobby where others wait in line is open to a pilot who is in it: they may launch, from the moment they are let in', async () => {
    let token: string | null = null;
    const { poller, stores } = make(() => token);
    busy = { a: null, b: null };
    pollAfterS = 4;
    lobbies[0]!.status = 'queued';
    const status = (): string => stores.presence.get().lobbies[0]!.status;
    poller.start();
    await world.run(1);
    expect(status()).toBe('queued');
    token = 'mine';
    poller.signedIn();
    expect(status()).toBe('open');
    await world.run(10);
    expect(status()).toBe('open');
    token = null;
    await world.run(10);
    expect(status()).toBe('queued');
    poller.stop();
    lobbies[0]!.status = 'open';
  });

  it('A 429 FROM THE FIRST PUB CANDIDATE MOVES THE POLLER TO THE SECOND; when both are busy the last document is kept and Retry-After is obeyed', async () => {
    const { poller, stores } = make();
    busy = { a: 20, b: null };
    pollAfterS = 4;
    const i = hits.length;
    poller.start();
    await world.run(1);
    expect(hits.slice(i).map((h) => h.url)).toEqual(['shell://endpoints.json', 'pub://a/live.json', 'shell://endpoints.json', 'pub://b/live.json']);
    expect(poller.liveState()).toBe('ok');
    expect(stores.pads.get()).toEqual(pads);
    await world.run(10);
    // (From then on the second candidate is the one asked.)
    expect(hits.slice(i + 4).every((h) => h.url.startsWith('pub://b'))).toBe(true);
    // Both busy: the picture stays, the state says so, and nothing is asked before the publisher's 20 s (less the jitter's quarter).
    const held = stores.presence.get();
    busy = { a: 20, b: 20 };
    await world.run(6);
    expect(poller.liveState()).toBe('busy');
    const at = hits.filter((h) => h.url.includes('/live.json')).pop()!.atMs;
    const j = hits.length;
    await world.run(14 - (world.scheduler.now() - at) / 1000);
    expect(since(j, '/live.json')).toBe(0);
    expect(stores.presence.get()).toBe(held);
    expect(stores.pads.get()).toEqual(pads);
    busy = { a: null, b: null };
    await world.run(14);
    expect(poller.liveState()).toBe('ok');
    expect(poller.counts.live.throttled).toBeGreaterThanOrEqual(1);
    poller.stop();
  });

  it('the census is polled only while the map is open: a snapshot, then deltas from its sequence number, at the pace the document states', async () => {
    const { poller, stores, census } = make();
    busy = { a: null, b: null };
    censusPollS = 1;
    poller.start();
    await world.run(2);
    expect(stores.census.get().size).toBe(0);
    const i = hits.length;
    poller.setMap([soi]);
    await world.run(10);
    expect(poller.censusState(soi)).toBe('ok');
    expect([...stores.census.get().keys()]).toEqual([first]);
    // (A document carries what moves and never a name: 14.)
    expect(stores.census.get().get(first)!.name).toBe('');
    const asked = hits.slice(i).filter((h) => h.url.includes('/census/'));
    expect(asked[0]!.url.endsWith(`/census/${soi}`)).toBe(true);
    expect(asked.slice(1).every((h) => /\?since=\d+$/.test(h.url))).toBe(true);
    expect(asked.length).toBeGreaterThanOrEqual(8);
    expect(asked.length).toBeLessThanOrEqual(14);
    // A craft enters the sphere: the next delta brings it, and the store is a new map.
    const before = stores.census.get();
    const second = await world.server.addScenarioCraft('qa-powered-descent', 'bob', { seated: false });
    await world.run(3);
    expect([...stores.census.get().keys()].sort()).toEqual([first, second.vesselId].sort());
    expect(stores.census.get()).not.toBe(before);
    expect(census.seqOf(soi)).toBeGreaterThan(1);
    // The publisher slows the census down: it is obeyed.
    censusPollS = 10;
    await world.run(3);
    const j = hits.length;
    await world.run(30);
    expect(since(j, '/census/')).toBeLessThanOrEqual(4);
    // The map closes: nothing more is asked, and the documents' entries leave the store.
    poller.setMap([]);
    const k = hits.length;
    await world.run(30);
    expect(since(k, '/census/')).toBe(0);
    expect(stores.census.get().size).toBe(0);
    poller.stop();
  });

  it('weak-client mode is the rule threshold on the calibration score: no score or no threshold is not weak', () => {
    expect(isWeakClient(40, 60)).toBe(true);
    expect(isWeakClient(60, 60)).toBe(false);
    expect(isWeakClient(null, 60)).toBe(false);
    expect(isWeakClient(40, null)).toBe(false);
  });
});

// ------------------------------------------------------------------------- 4. the stores from the socket

describe('the stores from the socket, through the real server half', () => {
  let world: World;
  let bot: Bot;
  let vesselId = '';
  const push = (m: Parameters<NonNullable<ReturnType<World['server']['gateOfAccount']>>['driver']['push']>[0]): void => world.server.gateOfAccount('ann')!.driver.push(m);

  beforeAll(async () => {
    world = await World.create({ scenario: 'qa-powered-descent' });
    const craft = await world.server.addScenarioCraft('qa-powered-descent', 'ann', { seated: false });
    vesselId = craft.vesselId;
    bot = world.addBot('ann', profileOf('rtt50', 3));
    // (Seated, with the relevant set sent for its first seconds as a gateway will send it.)
    world.server.nearTier = {};
    await world.seat(bot, vesselId);
    await world.run(2.5);
    world.server.nearTier = null;
  }, 120_000);

  it('THE LAUNCH QUEUE: the spawn stays pending while the store states the place; a new entry when the place changes; null when it is seated', async () => {
    const queue = bot.session.stores.launchQueue;
    expect(queue.get()).toBeNull();
    expect(await bot.session.universe.cancelSpawn()).toMatchObject({ ok: false });
    let directory: Parameters<NonNullable<World['server']['onSpawn']>>[2] | null = null;
    world.server.onSpawn = (_account, _reqId, d) => (directory = d);
    const request = { vehicleId: 'veh', site: 'site', pad: 'p1', slot: { kind: 'live' as const }, name: 'Vega' };
    let answer: SeatResult | null = null;
    void bot.session.universe.spawn(request).then((r) => (answer = r));
    await world.run(0.5);
    expect(world.server.spawns.length).toBe(1);
    expect(queue.get()).toBeNull();
    directory!.queued({ position: 3, etaSeconds: 240, padClass: 'heavy' });
    await world.run(0.5);
    const waiting = queue.get()!;
    expect(waiting).toEqual({ request, padClass: 'heavy', position: 3, etaSeconds: 240, reason: null });
    expect(answer).toBeNull();
    // The same place stated again is the same entry; a new place, or an estimate that grew with its reason, is a new one.
    directory!.queued({ position: 3, etaSeconds: 240, padClass: 'heavy' });
    await world.run(0.5);
    expect(queue.get()).toBe(waiting);
    directory!.queued({ position: 1, etaSeconds: 300, padClass: 'heavy', reason: { kind: 'padOccupied', seconds: 140 } });
    await world.run(0.5);
    expect(queue.get()).toEqual({ request, padClass: 'heavy', position: 1, etaSeconds: 300, reason: { kind: 'padOccupied', seconds: 140 } });
    // While the link is reconnecting the store keeps the last entry; after the resume the directory states the place again.
    const held = queue.get();
    bot.socket.disconnect();
    await world.run(0.3);
    expect(bot.session.stores.link.get().state).toBe('reconnecting');
    expect(queue.get()).toBe(held);
    await world.run(3);
    expect(bot.session.stores.link.get().state).toBe('online');
    expect(queue.get()).toEqual(held);
    expect(answer).toBeNull();
    // Seated: the promise resolves once, the store is null.
    directory!.answer({ ok: true, clockId: 'live', person: 0, station: 1, profile: '', craft: vesselId, say: null });
    await world.run(0.5);
    expect(answer).toEqual({ ok: true, vesselId, clockId: 'live' });
    expect(queue.get()).toBeNull();
  });

  it('THE LAUNCH QUEUE: cancelSpawn withdraws a request that waits and one that is not yet answered; a refusal ends it with its reason', async () => {
    const queue = bot.session.stores.launchQueue;
    let directory: Parameters<NonNullable<World['server']['onSpawn']>>[2] | null = null;
    world.server.onSpawn = (_account, _reqId, d) => (directory = d);
    const request = { vehicleId: 'veh', site: 'site', pad: 'p1', slot: { kind: 'live' as const }, name: 'Vega' };
    // Withdrawn while it waits.
    let answer: SeatResult | null = null;
    void bot.session.universe.spawn(request).then((r) => (answer = r));
    await world.run(0.5);
    directory!.queued({ position: 2, etaSeconds: 100, padClass: 'heavy' });
    await world.run(0.5);
    expect(queue.get()).not.toBeNull();
    const cancels = world.server.spawnCancels.length;
    expect(await bot.session.universe.cancelSpawn()).toEqual({ ok: true });
    expect(answer).toMatchObject({ ok: false, alternative: null });
    expect((answer as unknown as { reason: string }).reason).toMatch(/withdrawn/);
    expect(queue.get()).toBeNull();
    await world.run(0.5);
    expect(world.server.spawnCancels.length).toBe(cancels + 1);
    // An answer to the withdrawn request that was on its way reaches nobody.
    directory!.queued({ position: 1, etaSeconds: 10, padClass: 'heavy' });
    await world.run(0.5);
    expect(queue.get()).toBeNull();
    // Withdrawn before any answer.
    let second: SeatResult | null = null;
    void bot.session.universe.spawn(request).then((r) => (second = r));
    expect(await bot.session.universe.cancelSpawn()).toEqual({ ok: true });
    expect(second).toMatchObject({ ok: false, alternative: null });
    // Refused by the directory. (Seat requests are counted per second by the session layer: the next one is asked a moment later.)
    await world.run(2);
    let third: SeatResult | null = null;
    void bot.session.universe.spawn(request).then((r) => (third = r));
    await world.run(0.5);
    directory!.queued({ position: 1, etaSeconds: 10, padClass: 'heavy' });
    await world.run(0.5);
    directory!.answer({ ok: false, reason: 'The pad was withdrawn', instead: null });
    await world.run(0.5);
    expect(third).toEqual({ ok: false, reason: 'The pad was withdrawn', alternative: null });
    expect(queue.get()).toBeNull();
    expect(await bot.session.universe.cancelSpawn()).toMatchObject({ ok: false });
  });

  it('ships, with what was removed and moved while the owner was away: a message without them keeps what the store has', async () => {
    const ship = (name: string): ShipRecord => ({ craftId: name, vesselId: name, name, vehicleId: 'veh', isAssembly: false, members: [], situation: 'orbit', bodyId: 'home', orbit: { apoapsisAltitude: 4e5, periapsisAltitude: 4e5, inclination: 0 }, surface: null, crew: 0, deltaVRemaining: 100, lastFlownWallMs: 1, expiry: { atWallMs: null, rule: 'craftRetention', reasonText: 'Kept', protectedBy: null }, nodesSaved: 0, sessionState: 'idle', flownBy: null, headTick: 1, presence: 'solid', liftoffTick: null, padUntilTick: null, damaged: null, access: DEFAULT_ACCESS });
    // (Wall times of the harness's universe: the gateway session leaves out a removal older than the account retention.)
    const wall = 1_884_968_818_000;
    const removed: RemovedShip[] = [{ craftId: 'c9', vesselId: 'c9', name: 'Old', vehicleId: 'veh', reason: 'expired', removedWallMs: wall - 5000, boardable: true }];
    const moved: MovedShip[] = [{ craftId: 'c1', vesselId: 'c1', name: 'One', vehicleId: 'veh', awayFromVesselId: 'c2', distance: 57, movedWallMs: wall - 4000 }];
    const s = bot.session.stores;
    push({ type: 'ships', ships: [ship('c1')], slots: 0, removed, moved });
    await world.run(0.5);
    expect(s.ships.get().map((x) => x.name)).toEqual(['c1']);
    expect(s.removedShips!.get()).toEqual(removed);
    expect(s.movedShips!.get()).toEqual(moved);
    const kept = s.removedShips!.get();
    push({ type: 'ships', ships: [ship('c1'), ship('c2')], slots: 0 });
    await world.run(0.5);
    expect(s.ships.get().map((x) => x.name)).toEqual(['c1', 'c2']);
    expect(s.removedShips!.get()).toBe(kept);
    expect(s.movedShips!.get()).toEqual(moved);
  });

  it('pads, prompts, the feed and the relevant set of the socket reach their stores', async () => {
    const s = bot.session.stores;
    const pad: PadState = { siteId: 'site', padId: 'p1', class: 'heavy', state: 'occupied', accountId: 'bob', callsign: 'BOB', vesselId: 'b1', freeAtTick: 9, nextLiveTick: null, nextCohortTick: null, range: 'open', rangeFromTick: null, vehicleId: null, access: null };
    push({ type: 'pads', pads: [pad] });
    push({ type: 'feed', events: [{ id: 'f1', wallMs: 1, tick: null, kind: 'notice', text: 'one', vesselIds: [], callsigns: [], provisional: false }] });
    push({ type: 'feed', events: [{ id: 'f2', wallMs: 2, tick: null, kind: 'notice', text: 'two', vesselIds: [], callsigns: [], provisional: false }] });
    await world.run(0.5);
    expect(s.pads.get()).toEqual([pad]);
    expect(s.feed.get().map((f) => f.text).slice(-2)).toEqual(['one', 'two']);
    // (The relevant set of the first seconds of the seat: the pilot's own ship, with its name.)
    expect([...s.census.get().keys()]).toContain(vesselId);
    expect(s.census.get().get(vesselId)!.name).not.toBe('');
    expect(bot.stats.relevantGaps).toBe(0);
  });

  it('THE CLOCK STATES A PLAYER IS SHOWN are the server own words in the time strip: held, behind with the rejoin that names its clock, guest or bound, the offers after a lost claim, RANGE: CLEARING', async () => {
    const own = bot.session.peek().time;
    const base = (over: Partial<Omit<ClockState, 'pending'>>): ClockState => ({ id: own.clockId ?? 'c', kind: 'private', tick0: own.myTick, anchorUpMs: world.scheduler.now(), rate: 1, untilTick: null, limitedBy: null, members: [], proposals: [], pending: null, ...over });
    const show = async (clock: ClockState, offers: TimeOffer[] = [], maxRate = 1): Promise<ReturnType<typeof bot.session.peek>['time']> => {
      push({ type: 'clock', role: 'own', clock, maxRate, offers });
      await world.run(0.4);
      return bot.session.peek().time;
    };
    // HELD: the island stands (for a reservation, for terrain, for its pilots in the resume window after a restart).
    const held = await show(base({ rate: 0, limitedBy: { kind: 'held', text: 'Held: waiting for the pilots of this island to return (24 s)', vesselIds: [], accountIds: ['bob'] } }));
    expect(held.rate).toBe(0);
    expect(held.limitedBy).toEqual({ kind: 'held', text: 'Held: waiting for the pilots of this island to return (24 s)', vesselIds: [], accountIds: ['bob'] });
    expect(bot.session.peek().warp.limitedBy).toBe('Held: waiting for the pilots of this island to return (24 s)');
    // BEHIND, with the one-key rejoin: the offer names the clock to jump onto (protocol 7).
    const rejoin: TimeOffer = { kind: 'rejoin', toTick: own.myTick + 5000, toClockId: 'live-1', label: 'REJOIN +41 s' };
    const behind = await show(base({ tick0: own.liveTick - 5000, rate: 1, limitedBy: { kind: 'held', text: 'Behind: this island cannot hold real time', vesselIds: [], accountIds: [] } }), [rejoin]);
    // (The relation itself is read off where the island stands against the live clock: an island that IS behind is flown in warp.test.ts, "A DILATED ISLAND". Here: the sentence and the offer as the server words them.)
    expect(behind.limitedBy?.text).toBe('Behind: this island cannot hold real time');
    expect(behind.offers).toEqual([rejoin]);
    expect(behind.offers[0]).toMatchObject({ kind: 'rejoin', toClockId: 'live-1' });
    // GUEST OR BOUND: the members as the clock states them.
    const members = [
      { accountId: 'ann', callsign: 'ANN', vesselId, bound: true, requestedRate: 1, accepted: true, idle: false },
      { accountId: 'bob', callsign: 'BOB', vesselId: 'b1', bound: false, requestedRate: 1, accepted: false, idle: false },
    ];
    const shared = await show(base({ kind: 'shared', tick0: own.liveTick, members, limitedBy: { kind: 'members', text: 'Cannot warp: BOB has not agreed', vesselIds: ['b1'], accountIds: ['bob'] } }));
    expect(shared.clockKind).toBe('shared');
    expect(shared.members.map((m) => [m.callsign, m.bound])).toEqual([['ANN', true], ['BOB', false]]);
    expect(shared.limitedBy?.kind).toBe('members');
    // THE OFFERS BY RELATION AFTER A LOST CLAIM: whoever is ahead of the holder may hold or ask it to advance; whoever is behind may jump.
    const offers: TimeOffer[] = [
      { kind: 'hold', label: 'HOLD' },
      { kind: 'askAdvance', vesselId: 'st1', label: 'ASK TO ADVANCE' },
      { kind: 'jump', toTick: own.myTick + 900, toClockId: 'c7', vesselId: 'st1', inPhase: false, label: 'JUMP +7 s' },
    ];
    expect((await show(base({ tick0: own.liveTick }), offers)).offers).toEqual(offers);
    // RANGE: CLEARING: inside a launch range the clock is held to 1x and says why.
    const range = await show(base({ kind: 'live', tick0: own.liveTick, limitedBy: { kind: 'launchRange', text: 'RANGE: CLEARING', vesselIds: [], accountIds: [] } }), [], 1);
    expect(range.limitedBy).toEqual({ kind: 'launchRange', text: 'RANGE: CLEARING', vesselIds: [], accountIds: [] });
    expect(range.maxRate).toBe(1);
    expect(range.relation).toBe('live');
    expect(bot.session.peek().warp.maxIndex).toBe(0);
  });

  // (No producer the client was run against sends these four: the universe's host has no roster, no assembly
  // view, no prompt card and no feed for a session yet. They are pushed through the real server half and its
  // codec as a gateway would send them, and read from the stores the panels read.)
  it('ROSTER, ASSEMBLY, PROMPTS AND FEED: each message is its store; a pilot list and a prompt list replace what was there, a null assembly empties it, the feed appends and keeps its newest lines', async () => {
    const stores = bot.session.stores;
    const versions = { roster: stores.roster.version, assembly: stores.assembly.version, prompts: stores.prompts.version, feed: stores.feed.version };
    const feedBefore = stores.feed.get().length;
    let rosterChanges = 0;
    const off = stores.roster.subscribe(() => rosterChanges++);
    const entries: RosterEntry[] = [
      { accountId: 'bob', callsign: 'BOB', place: 'orbit', vesselId: 'st1', shipName: 'Station 1', vehicleId: 'meridian-lunar', bodyId: 'moon', siteId: null, clockId: 'live', timeOffset: 0, aboard: true },
      { accountId: 'cyd', callsign: 'CYD', place: 'menu', vesselId: null, shipName: null, vehicleId: null, bodyId: null, siteId: null, clockId: null, timeOffset: -3600, aboard: false },
    ];
    push({ type: 'roster', entries });
    const view: AssemblyView = {
      vesselId,
      crafts: [
        { craftId: 'c1', name: 'Alpha', vehicleId: 'meridian-lunar', ownerId: 'ann', ownerCallsign: 'ANN', attended: true, seniority: 0, policy: world.rules.docking.defaultLendPolicy, ports: [{ portId: 'c1/port-a', portType: 'standard', state: 'hard', armed: false, peerCraftId: 'c2' }] },
        { craftId: 'c2', name: 'Beta', vehicleId: 'meridian-lunar', ownerId: null, ownerCallsign: null, attended: false, seniority: 1, policy: world.rules.docking.defaultLendPolicy, ports: [{ portId: 'c2/port-a', portType: 'standard', state: 'hard', armed: false, peerCraftId: 'c1' }] },
      ],
      links: [{ a: 'c1/port-a', b: 'c2/port-a' }],
      anchorCraftId: 'c1',
      helm: { accountId: 'ann', callsign: 'ANN', craftId: 'c1' },
    };
    push({ type: 'assembly', view });
    const prompts: Prompt[] = [
      { id: 'p1', kind: 'invite', fromCallsign: 'BOB', text: 'BOB invites you to their time', expiresUpMs: 90_000, onExpire: 'decline' },
      { id: 'p2', kind: 'notice', fromCallsign: null, text: 'Rules changed', expiresUpMs: null, onExpire: 'none' },
    ];
    push({ type: 'prompts', prompts });
    const line = (i: number): FeedEvent => ({ id: `f${i}`, wallMs: 1_700_000_000_000 + i, tick: i % 2 === 0 ? 1000 + i : null, kind: i % 2 === 0 ? 'launch' : 'notice', text: `line ${i}`, vesselIds: i % 2 === 0 ? ['st1'] : [], callsigns: ['BOB'], provisional: i % 3 === 0 });
    push({ type: 'feed', events: [line(0), line(1), line(2)] });
    await world.run(0.5);
    expect(stores.roster.get()).toEqual(entries);
    expect(stores.assembly.get()).toEqual(view);
    expect(stores.prompts.get()).toEqual(prompts);
    // (The feed of this session holds the lines of the cases before this one: the new ones follow them.)
    expect(stores.feed.get().slice(feedBefore)).toEqual([line(0), line(1), line(2)]);
    expect(rosterChanges).toBe(1);
    for (const k of ['roster', 'assembly', 'prompts', 'feed'] as const) expect(stores[k].version, k).toBeGreaterThan(versions[k]);
    // The next list replaces the roster; an empty list closes every prompt; the assembly ends; the feed goes on.
    push({ type: 'roster', entries: [entries[1]!] });
    push({ type: 'prompts', prompts: [] });
    push({ type: 'assembly', view: null });
    const more = Array.from({ length: 250 }, (_, i) => line(3 + i));
    push({ type: 'feed', events: more.slice(0, 120) });
    push({ type: 'feed', events: more.slice(120) });
    // (Some 20 kB of feed lines: they wait their turn under the session's downstream budget.)
    await world.run(10, () => stores.feed.get().some((e) => e.id === 'f252'));
    off();
    expect(stores.roster.get()).toEqual([entries[1]]);
    expect(stores.prompts.get()).toEqual([]);
    expect(stores.assembly.get()).toBeNull();
    const feed = stores.feed.get();
    expect(feed.length).toBe(200);
    expect(feed[feed.length - 1]).toEqual(line(252));
    expect(feed[0]).toEqual(line(53));
    expect(rosterChanges).toBe(2);
  });
});
