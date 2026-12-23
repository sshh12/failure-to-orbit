/**
 * What the shell holds as its session before the session exists (src/app/pendingSession.ts): stores that state
 * an empty local universe and then ARE the session's, with their listeners kept; commands that
 * wait for it; and a launch that also waits for its ground, and can be called off meanwhile.
 */
import { describe, expect, it } from 'vitest';
import { createPendingSession, followingStore, localRules } from '@/app/pendingSession';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { ClientStores, Store, UniverseCommands } from '@/core/contracts/session';
import { createLocalSession } from '@/session';
import { createSpawnFlow } from '@/shell/spawnFlow';
import { flatTerrain, loadLibrary } from '../session/fixtures';

/** A store a test changes by hand. */
function handStore<T>(value: T): Store<T> & { set(v: T): void } {
  const listeners = new Set<() => void>();
  let version = 0;
  return {
    get: () => value,
    get version() {
      return version;
    },
    subscribe(l) {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    set(v) {
      value = v;
      version++;
      for (const l of listeners) l();
    },
  };
}

const defs = { rules: {} } as unknown as DefLibrary;

describe('a following store', () => {
  it('holds its first value, then is the store it follows; its listeners are told once at the change and at every change after', () => {
    const s = followingStore<readonly string[]>([]);
    let calls = 0;
    const off = s.subscribe(() => calls++);
    expect([s.get(), s.version, calls]).toEqual([[], 0, 0]);

    const real = handStore<readonly string[]>(['LC-1']);
    real.set(['LC-1', 'LC-2']); // (a store with a history: its version is not this one's)
    s.follow(real);
    expect([s.get(), s.version, calls]).toEqual([['LC-1', 'LC-2'], 1, 1]);
    real.set(['LC-2']);
    expect([s.get(), s.version, calls]).toEqual([['LC-2'], 2, 2]);
    off();
    real.set([]);
    expect(calls).toBe(2);
    expect(() => s.follow(real)).toThrow('follows a store already');
  });
});

describe('the session the shell holds before the session', () => {
  it('states an empty local universe under the rules a local session runs under', () => {
    const p = createPendingSession(defs);
    expect(p.following).toBe(false);
    expect(p.stores.link.get().state).toBe('local');
    expect(p.stores.rules.get()).toBe(DEFAULT_UNIVERSE_RULES);
    expect(localRules({ rules: { local: { ...DEFAULT_UNIVERSE_RULES, id: 'local' } } } as unknown as DefLibrary).id).toBe('local');
    expect([p.stores.pads.get(), p.stores.ships.get(), p.stores.launchQueue.get(), p.stores.census.get().size]).toEqual([[], [], null, 0]);
    expect(p.stores.presence.get().summary.online).toBe(0);
  });

  it('keeps the commands of a player who is quicker than the session, and gives them to it in order when it is there', async () => {
    const p = createPendingSession(defs);
    const early = p.universe.spawn({ vehicleId: 'v', site: 's', pad: 'p', slot: { kind: 'live' }, name: 'Early' });
    p.universe.subscribe({ padSites: ['ka-lae'] } as Parameters<UniverseCommands['subscribe']>[0]);

    const calls: string[] = [];
    const universe = {
      spawn: (r: { name: string }) => (calls.push(`spawn ${r.name}`), Promise.resolve({ ok: true })),
      cancelSpawn: () => Promise.resolve({ ok: true }),
      attach: (id: string) => (calls.push(`attach ${id}`), Promise.resolve({ ok: true })),
      detach: () => Promise.resolve({ ok: true }),
      subscribe: (c: unknown) => void calls.push(`subscribe ${JSON.stringify(c)}`),
      rename: () => Promise.resolve({ ok: true }),
      abandon: () => Promise.resolve({ ok: true }),
      prepare: () => Promise.resolve({ ok: true }),
    } as unknown as UniverseCommands;
    const pads = handStore<ReturnType<ClientStores['pads']['get']>>([]);
    const told: number[] = [];
    p.stores.pads.subscribe(() => told.push(p.stores.pads.get().length));
    // (A session that states no `removedShips` leaves the empty list standing; so does every store this one leaves out.)
    p.follow({ stores: { pads } as unknown as ClientStores, universe });
    expect(p.following).toBe(true);
    expect(await early).toEqual({ ok: true });
    expect(calls.splice(0)).toEqual(['spawn Early', 'subscribe {"padSites":["ka-lae"]}']);
    await p.universe.spawn({ vehicleId: 'v', site: 's', pad: 'p', slot: { kind: 'live' }, name: 'Ada' });
    await p.universe.attach('craft-1');
    expect(calls).toEqual(['spawn Ada', 'attach craft-1']);
    pads.set([{} as ReturnType<ClientStores['pads']['get']>[number]]);
    expect(told).toEqual([0, 1]);
    expect(p.stores.removedShips?.get()).toEqual([]);
    expect(() => p.follow({ stores: p.stores, universe })).toThrow('handed in already');
  });
});

/** A player in Practice whose launch waits: the shell's one flow over the real session, the ground arriving when the test says so. */
async function practice() {
  const defs = await loadLibrary();
  const home = createLocalSession(defs, 'local-universe', { terrain: flatTerrain(defs, { earth: 21.62, moon: -1900 }) });
  await home.ready;
  const p = createPendingSession(defs);
  const flow = createSpawnFlow(p.universe, p.stores);
  let arrive: () => void = () => undefined;
  const ground = new Promise<void>((resolve) => (arrive = resolve));
  return {
    p,
    flow,
    begin: () => p.follow(home, () => ground),
    arrive,
    launch: () => flow.spawn({ vehicleId: 'azimuth-pathfinder', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'Ada' }),
    async frames(n = 30) {
      for (let i = 0; i < n; i++) {
        home.advance(1 / 60);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    },
    seat: () => home.peek().activeVesselId,
    vessels: () => home.peek().vessels.length,
  };
}

describe('a practice launch that waits for its ground', () => {
  it('begins when the ground is in', async () => {
    const x = await practice();
    const asked = x.launch();
    x.begin();
    await x.frames();
    expect([x.flow.phase().kind, x.seat()]).toEqual(['requesting', null]);
    x.arrive();
    await x.frames();
    const seat = await asked;
    expect(seat.ok && seat.vesselId).toBe(x.seat());
    expect(x.seat()).not.toBeNull();
  });

  it.each(['before the session exists', 'while the ground is on its way'])('is called off %s: at once, and nobody is seated when the ground arrives', async (when) => {
    const x = await practice();
    if (when.startsWith('while')) x.begin();
    const asked = x.launch();
    await x.frames(3);
    expect(await x.flow.cancel()).toEqual({ ok: true });
    expect((await asked).ok).toBe(false);
    expect(x.flow.phase()).toMatchObject({ kind: 'refused', cause: 'left' });
    if (when.startsWith('before')) x.begin();
    x.arrive();
    await x.frames();
    expect([x.seat(), x.vessels()]).toEqual([null, 0]);
    // The next launch is one of its own.
    const next = x.launch();
    await x.frames();
    expect((await next).ok).toBe(true);
    expect(x.vessels()).toBe(1);
  });
});
