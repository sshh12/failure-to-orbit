/**
 * What the shell holds as its session before the session exists (src/app/pendingSession.ts): stores that state
 * an empty local universe and then ARE the session's, with their listeners kept; commands that are refused with
 * the reason until then, a subscription change excepted, which is kept and made.
 */
import { describe, expect, it } from 'vitest';
import { createPendingSession, followingStore, localRules } from '@/app/pendingSession';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { ClientStores, Store, UniverseCommands } from '@/core/contracts/session';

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

  it('refuses a command with the reason, keeps a subscription change, and hands both to the session when it is there', async () => {
    const p = createPendingSession(defs);
    await expect(p.universe.spawn({ vehicleId: 'v', site: 's', pad: 'p', slot: { kind: 'live' }, name: 'n' })).rejects.toThrow('launch: the universe of this page is still being made');
    await expect(p.universe.detach()).rejects.toThrow('leave');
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
    expect(calls).toEqual(['subscribe {"padSites":["ka-lae"]}']);
    await p.universe.spawn({ vehicleId: 'v', site: 's', pad: 'p', slot: { kind: 'live' }, name: 'Ada' });
    await p.universe.attach('craft-1');
    expect(calls.slice(1)).toEqual(['spawn Ada', 'attach craft-1']);
    pads.set([{} as ReturnType<ClientStores['pads']['get']>[number]]);
    expect(told).toEqual([0, 1]);
    expect(p.stores.removedShips?.get()).toEqual([]);
    expect(() => p.follow({ stores: p.stores, universe })).toThrow('handed in already');
  });
});
