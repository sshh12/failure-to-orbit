/**
 * The one owner of a launch request (src/shell/spawnFlow.ts) over the menu fixture and over hand-made
 * universes: the queue's place and its stale mark, leaving it, a request that is not yet answered and is
 * withdrawn, another offer while one waits (cancel, then spawn; a seat that lands during the cancel stands), a
 * place lost to a takeover or past the grace, a promise that rejects, and an entry the flow finds in the store.
 * Each case is a finding of the review of 2026-11-24 (Part B: 3, 4, 9, 12).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { CommandResult } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { LinkState } from '@/core/contracts/net';
import type { LaunchQueueEntry, SeatResult, SpawnRequest, Store, UniverseCommands } from '@/core/contracts/session';
import { padOf, padsOf } from '@/core/defs/sites';
import { createMenuFixture } from '@/core/fakes/menuStores';
import { createSpawnFlow, formatEstimate, ordinal, padIsBooked, sameRequest, type SpawnPhase } from '@/shell/spawnFlow';
import { loadLibrary } from '../../../tools/sim/realWorld';

let defs: DefLibrary;
let request: SpawnRequest;
let other: SpawnRequest;
beforeAll(async () => {
  defs = await loadLibrary();
  const site = Object.values(defs.sites)[0]!;
  request = { vehicleId: Object.keys(defs.vehicles)[0]!, site: site.id, pad: padOf(site).id, slot: { kind: 'live' }, name: 'Test 1' };
  other = { ...request, pad: padsOf(site)[1]?.id ?? padOf(site).id, slot: { kind: 'cohort', tick: 36000 }, name: 'Test 2' };
});

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const kinds = (flow: { subscribe(l: (p: SpawnPhase) => void): unknown }): string[] => {
  const seen: string[] = [];
  flow.subscribe((p) => seen.push(p.kind === 'refused' ? `refused:${p.cause}` : p.kind));
  return seen;
};

/** A store a test sets by hand. */
function store<T>(value: T): Store<T> & { set(v: T): void } {
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    version: 0,
    set(v: T) {
      value = v;
      (this as { version: number }).version++;
      for (const l of [...listeners]) l();
    },
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}
const linkOf = (state: LinkState['state']): LinkState => ({ state, rttMs: null, inputMarginMs: null, graceRemaining: null, queuePosition: null, queueEtaSeconds: null, durableTick: null, reason: null });
/** A universe whose spawn and cancel a test answers by hand. */
function manual(): { universe: UniverseCommands; stores: { launchQueue: ReturnType<typeof store<LaunchQueueEntry | null>>; link: ReturnType<typeof store<LinkState>> }; answer(r: SeatResult): void; fail(e: Error): void; spawns: SpawnRequest[]; cancels: number; onCancel: () => Promise<CommandResult> } {
  let resolve: ((r: SeatResult) => void) | null = null;
  let reject: ((e: Error) => void) | null = null;
  const h = {
    spawns: [] as SpawnRequest[],
    cancels: 0,
    onCancel: (): Promise<CommandResult> => Promise.resolve({ ok: true }),
    stores: { launchQueue: store<LaunchQueueEntry | null>(null), link: store<LinkState>(linkOf('online')) },
    answer(r: SeatResult): void {
      const f = resolve;
      resolve = null;
      f?.(r);
    },
    fail(e: Error): void {
      const f = reject;
      reject = null;
      f?.(e);
    },
    universe: null as unknown as UniverseCommands,
  };
  h.universe = {
    spawn: (r) => {
      h.spawns.push(r);
      return new Promise<SeatResult>((res, rej) => {
        resolve = res;
        reject = rej;
      });
    },
    cancelSpawn: () => {
      h.cancels++;
      return h.onCancel();
    },
    attach: (vesselId) => Promise.resolve({ ok: true, vesselId, clockId: null }),
    enter: () => Promise.resolve({ ok: false, reason: 'Nowhere', instead: null }),
    detach: () => Promise.resolve({ ok: true }),
    subscribe: () => undefined,
    rename: () => Promise.resolve({ ok: true }),
    abandon: () => Promise.resolve({ ok: true }),
    crew: () => Promise.resolve({ ok: true }),
    give: () => Promise.resolve({ ok: true }),
    prepare: () => Promise.resolve({ ok: true }),
    quick: () => undefined,
  };
  return h;
}
const seat: SeatResult = { ok: true, vesselId: 'v-1', clockId: null };
const entryOf = (r: SpawnRequest, position = 3): LaunchQueueEntry => ({ request: r, padClass: 'heavy', position, etaSeconds: position * 30 });

describe('the queue', () => {
  it('turns the flight to the pad round for a pad others are on, not for a pad of one\'s own that is being made ready', () => {
    expect(padIsBooked({ ...entryOf(request, 1), etaSeconds: 0, reason: null })).toBe(true);
    expect(padIsBooked(entryOf(request, 1))).toBe(false);
    expect(padIsBooked({ ...entryOf(request, 2), etaSeconds: 0 })).toBe(false);
  });

  it('shows the place, leaves it, and says the player left', async () => {
    const f = createMenuFixture(defs, { padLoad: 'full' });
    const flow = createSpawnFlow(f.universe, f.stores);
    void flow.spawn(request);
    expect(flow.phase().kind).toBe('queued');
    expect(flow.pending()).toEqual(request);
    expect(await flow.cancel()).toEqual({ ok: true });
    await flush();
    const p = flow.phase();
    expect(p.kind === 'refused' && p.cause).toBe('left');
    expect(flow.pending()).toBeNull();
    flow.acknowledge();
    expect(flow.phase().kind).toBe('idle');
  });

  it('marks the entry stale while reconnecting and keeps the place on resume', () => {
    const f = createMenuFixture(defs, { padLoad: 'full', queueStart: 4 });
    const flow = createSpawnFlow(f.universe, f.stores);
    void flow.spawn(request);
    f.setLink('reconnecting');
    let p = flow.phase();
    expect(p.kind === 'queued' && p.stale && p.staleBy).toBe('reconnecting');
    f.advance(600);
    p = flow.phase();
    expect(p.kind === 'queued' && p.entry.position).toBe(4);
    f.setLink('online');
    p = flow.phase();
    expect(p.kind === 'queued' && !p.stale && p.entry.position).toBe(4);
  });

  it('an entry still in the store under an OFFLINE link is stale too, never shown as live (finding 9)', () => {
    const h = manual();
    const flow = createSpawnFlow(h.universe, h.stores);
    void flow.spawn(request);
    h.stores.launchQueue.set(entryOf(request));
    h.stores.link.set(linkOf('offline'));
    const p = flow.phase();
    expect(p.kind === 'queued' && p.stale && p.staleBy).toBe('offline');
    // Even when the store drops the entry while the link is down, the last place stays, marked.
    h.stores.launchQueue.set(null);
    const q = flow.phase();
    expect(q.kind === 'queued' && q.stale).toBe(true);
  });

  it('a takeover loses the place; a loss past the grace is "lost", not "refused" (finding 9)', async () => {
    const f = createMenuFixture(defs, { padLoad: 'full' });
    const flow = createSpawnFlow(f.universe, f.stores);
    void flow.spawn(request);
    f.setLink('takenOver');
    await flush();
    let p = flow.phase();
    expect(p.kind === 'refused' && p.cause).toBe('lost');
    flow.acknowledge();
    f.setLink('online');
    void flow.spawn(request);
    f.setLink('reconnecting');
    f.setLink('offline', 'The connection was lost.');
    await flush();
    p = flow.phase();
    expect(p.kind === 'refused' && p.cause).toBe('lost');
  });

  it('a leave that the universe did not take is not "left": a later refusal keeps its own cause (finding 9)', async () => {
    const h = manual();
    const flow = createSpawnFlow(h.universe, h.stores);
    void flow.spawn(request);
    h.stores.launchQueue.set(entryOf(request));
    h.stores.link.set(linkOf('reconnecting'));
    h.onCancel = () => Promise.resolve({ ok: false, reason: 'Not connected.' });
    expect(await flow.cancel()).toEqual({ ok: false, reason: 'Not connected.' });
    expect(flow.phase().kind).toBe('queued');
    h.stores.link.set(linkOf('offline'));
    h.stores.launchQueue.set(null);
    h.answer({ ok: false, reason: 'The session was lost.', alternative: null });
    await flush();
    const p = flow.phase();
    expect(p.kind === 'refused' && p.cause).toBe('lost');
  });

  it('cancel never throws: a command that rejects is an answer with its reason (finding 9)', async () => {
    const h = manual();
    const flow = createSpawnFlow(h.universe, h.stores);
    void flow.spawn(request);
    h.onCancel = () => Promise.reject(new Error('socket closed'));
    const r = await flow.cancel();
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('socket closed');
    expect(flow.phase().kind).toBe('requesting');
    expect(await createSpawnFlow(manual().universe, manual().stores).cancel()).toMatchObject({ ok: false });
  });
});

describe('one owner of the request', () => {
  it('a request that is not yet answered can be withdrawn, and its answer never reaches the next one (blocker 3c)', async () => {
    const f = createMenuFixture(defs, { padLoad: 'free', ackDelaySeconds: 40 });
    const flow = createSpawnFlow(f.universe, f.stores);
    const seen = kinds(flow);
    const first = flow.spawn(request);
    f.advance(25);
    expect(flow.phase().kind).toBe('requesting');
    expect((await flow.cancel()).ok).toBe(true);
    expect((await first).ok).toBe(false);
    const p = flow.phase();
    expect(p.kind === 'refused' && p.cause).toBe('left');
    flow.acknowledge();
    const second = flow.spawn(other);
    f.advance(41);
    const r = await second;
    expect(r.ok).toBe(true);
    const seated = flow.phase();
    expect(seated.kind === 'seated' && seated.request).toEqual(other);
    expect(f.requests).toEqual([request, other]);
    expect(seen).toEqual(['requesting', 'refused:left', 'idle', 'requesting', 'seated']);
  });

  it('a different launch while one is pending is refused in words and changes nothing; the same one is the same promise', async () => {
    const h = manual();
    const flow = createSpawnFlow(h.universe, h.stores);
    const a = flow.spawn(request);
    expect(flow.spawn({ ...request, name: 'Another name' })).toBe(a);
    const r = await flow.spawn(other);
    expect(r.ok).toBe(false);
    expect(h.spawns).toEqual([request]);
    expect(flow.pending()).toEqual(request);
    h.answer(seat);
    expect(await a).toEqual(seat);
  });

  it('another offer while waiting is cancel, then spawn, with no "you left" in between (finding 4)', async () => {
    const f = createMenuFixture(defs, { padLoad: 'full' });
    const flow = createSpawnFlow(f.universe, f.stores);
    const seen = kinds(flow);
    void flow.spawn(request);
    const next = flow.replace(other);
    await flush();
    f.advance(1);
    const r = await next;
    expect(r.ok).toBe(true);
    expect(f.requests.map((q) => q.slot.kind)).toEqual(['live', 'cohort']);
    expect(seen.filter((k) => k.startsWith('refused'))).toEqual([]);
    const p = flow.phase();
    expect(p.kind === 'seated' && p.request).toEqual(other);
  });

  it('a seat that lands while the old request is being withdrawn STANDS: nothing new is asked for (finding 4)', async () => {
    const h = manual();
    const flow = createSpawnFlow(h.universe, h.stores);
    void flow.spawn(request);
    h.stores.launchQueue.set(entryOf(request, 1));
    // The directory seats the request at the same moment: the cancel finds nothing waiting.
    h.onCancel = () => {
      h.stores.launchQueue.set(null);
      h.answer(seat);
      return Promise.resolve({ ok: false, reason: 'No launch request is waiting.' });
    };
    const r = await flow.replace(other);
    expect(r).toEqual(seat);
    expect(h.spawns).toEqual([request]);
    const p = flow.phase();
    expect(p.kind === 'seated' && p.request).toEqual(request);
  });

  it('replace is BOUNDED: a cancel that is not taken, with the old request still waiting, is that refusal at once; nothing is launched later by itself (review 2, N3; probe F)', async () => {
    const h = manual();
    const flow = createSpawnFlow(h.universe, h.stores);
    const seen = kinds(flow);
    void flow.spawn(request);
    h.stores.launchQueue.set(entryOf(request, 2));
    h.onCancel = () => Promise.resolve({ ok: false, reason: 'The universe did not answer.' });
    let sent = 0;
    // The answer comes with the cancel's: no later than a few turns of the event loop, with the old request unanswered.
    const answer = await Promise.race([flow.replace(other, () => sent++), flush().then(flush).then(() => 'never returned' as const)]);
    expect(answer).toEqual({ ok: false, reason: 'The universe did not answer.', alternative: null });
    expect(sent).toBe(0);
    expect(h.spawns).toEqual([request]);
    // The old request is as it was: still queued, still the player's to leave.
    const p = flow.phase();
    expect(p.kind === 'queued' && p.request).toEqual(request);
    expect(flow.pending()).toEqual(request);
    // The old request is refused LATER (the directory's own reason): that is its own end, and the new one is not sent.
    h.stores.launchQueue.set(null);
    h.answer({ ok: false, reason: 'The pad was closed.', alternative: null });
    await flush();
    expect(h.spawns).toEqual([request]);
    expect(sent).toBe(0);
    const end = flow.phase();
    expect(end.kind === 'refused' && end.request).toEqual(request);
    expect(end.kind === 'refused' && end.cause).toBe('refused');
    expect(seen.slice(-2)).toEqual(['requesting', 'refused:refused']);
  });

  it('replace says when the NEW request is out, once, after the old one has ended; never for a seat that stood (N3)', async () => {
    const f = createMenuFixture(defs, { padLoad: 'full' });
    const flow = createSpawnFlow(f.universe, f.stores);
    void flow.spawn(request);
    const order: string[] = [];
    flow.subscribe((p) => order.push(p.kind));
    const next = flow.replace(other, () => order.push(`sent:${f.requests.length}:${flow.pending()?.name ?? ''}`));
    await flush();
    f.advance(1);
    expect((await next).ok).toBe(true);
    // The new request was out (the second the universe received, pending in the flow) when `sent` was called.
    expect(order.filter((k) => k.startsWith('sent'))).toEqual([`sent:2:${other.name}`]);
    expect(order.indexOf(`sent:2:${other.name}`)).toBeGreaterThan(order.indexOf('requesting'));
    // A seat that stood: nothing was sent, and nothing says so.
    const h = manual();
    const flow2 = createSpawnFlow(h.universe, h.stores);
    void flow2.spawn(request);
    h.onCancel = () => {
      h.answer(seat);
      return Promise.resolve({ ok: false, reason: 'No launch request is waiting.' });
    };
    let sent = 0;
    await flow2.replace(other, () => sent++);
    expect(sent).toBe(0);
  });

  it('a spawn promise that REJECTS ends the request with its reason, and the next launch works (finding 12)', async () => {
    const f = createMenuFixture(defs, { padLoad: 'free' });
    const flow = createSpawnFlow(f.universe, f.stores);
    f.rejectNext('socket closed');
    const r = await flow.spawn(request);
    expect(r.ok).toBe(false);
    const p = flow.phase();
    expect(p.kind === 'refused' && p.cause).toBe('failed');
    expect(p.kind === 'refused' && p.reason).toContain('socket closed');
    expect(flow.pending()).toBeNull();
    flow.acknowledge();
    const again = flow.spawn(request);
    f.advance(1);
    expect((await again).ok).toBe(true);
    // A universe that throws instead of returning a promise is the same failure.
    const h = manual();
    h.universe.spawn = () => {
      throw new Error('not connected');
    };
    const thrown = createSpawnFlow(h.universe, h.stores);
    expect((await thrown.spawn(request)).ok).toBe(false);
    const q = thrown.phase();
    expect(q.kind === 'refused' && q.cause).toBe('failed');
  });

  it('a fresh flow ADOPTS an entry it finds in the store: the place shows, it can be left, and its end is said (blocker 3b)', async () => {
    const f = createMenuFixture(defs, { padLoad: 'full' });
    void f.universe.spawn(request);
    const flow = createSpawnFlow(f.universe, f.stores);
    const p = flow.phase();
    expect(p.kind === 'queued' && p.adopted && p.request).toEqual(request);
    expect(flow.pending()).toEqual(request);
    expect((await flow.cancel()).ok).toBe(true);
    const q = flow.phase();
    expect(q.kind === 'refused' && q.cause).toBe('left');
    // An adopted entry that ends by itself has no answer to read: the flow says only that it ended.
    const g = createMenuFixture(defs, { padLoad: 'full', queueStart: 1, queueStepSeconds: 10 });
    void g.universe.spawn(request);
    const adopted = createSpawnFlow(g.universe, g.stores);
    g.advance(10);
    const e = adopted.phase();
    expect(e.kind === 'refused' && e.cause).toBe('ended');
    // Replacing an adopted entry leaves it first.
    const h = createMenuFixture(defs, { padLoad: 'full' });
    void h.universe.spawn(request);
    const third = createSpawnFlow(h.universe, h.stores);
    void third.replace(other);
    await flush();
    await flush();
    expect(h.requests).toEqual([request, other]);
  });

  it('a refusal carries the alternative', async () => {
    const f = createMenuFixture(defs, { padLoad: 'free' });
    f.refuseNext('The pad was taken a moment before you.', { site: request.site, pad: request.pad });
    const flow = createSpawnFlow(f.universe, f.stores);
    await flow.spawn(request);
    const p = flow.phase();
    expect(p.kind === 'refused' && p.cause).toBe('refused');
    expect(p.kind === 'refused' && p.alternative).toMatchObject({ site: request.site, pad: request.pad });
  });
});

describe('words', () => {
  it('the estimate is an estimate, the place an ordinal written by the number rule', () => {
    expect(formatEstimate(30)).toBe('under a minute');
    expect(formatEstimate(240)).toBe('about 4 min');
    expect(formatEstimate(4800)).toBe('about 1 h 20 min');
    expect([1, 2, 3, 4, 11, 12, 13, 21, 214].map((n) => ordinal(n))).toEqual(['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '214th']);
    expect(ordinal(1284, (x) => x.toLocaleString('en-US'))).toBe('1,284th');
  });

  it('two requests are the same launch when craft, pad and slot agree; the name is free', () => {
    expect(sameRequest(request, { ...request, name: 'x' })).toBe(true);
    expect(sameRequest(request, other)).toBe(false);
    expect(sameRequest({ ...request, slot: { kind: 'cohort', tick: 1 } }, { ...request, slot: { kind: 'cohort', tick: 2 } })).toBe(false);
  });
});
