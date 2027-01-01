/** Thousands of parked craft: what the server holds of them, how soon it is up again, what a flight among them takes, and that each is whole when somebody comes. */
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { StoredUniverse } from '@/core/contracts/universe';
import { v3 } from '@/core/math/vec3';
import { restoreHost, UniverseHost } from '@/universe/host';
import { ManualTime, MemoryStorage } from '@/universe/memory';
import { restoreUniverse } from '@/universe/universe';
import type { Seed } from '../../server/link/messages';
import { makeRig, type Rig as Shard } from '../unit/server/rig';
import { flatTerrain } from '../unit/session/fixtures';
import { EPOCH, rig } from './fixtures';
import { timed } from '../support/speed';
import { CAPSULE, FERRY, hostRig, type HostRig } from './hostRig';
import { craft, stand } from './parked';

setFlagsFromString('--expose_gc');
const collect = runInNewContext('gc') as () => void;
/** What the process holds, MB. */
const held = (): number => {
  collect();
  collect();
  return process.memoryUsage().heapUsed / 1e6;
};

/** `n` craft of fifty owners, parked all over a hundred kilometres of ground. */
function town(rg: HostRig, n: number): void {
  const side = Math.ceil(Math.sqrt(n));
  for (let i = 0; i < n; i++) stand(rg, `p${i}`, `owner-${i % 50}`, 3_000 + Math.floor(i / side) * 900, 3_000 + (i % side) * 900, 0, FERRY);
}

/** `n` craft on clear orbits about the moon, 5 km and more apart. */
function fleet(rg: HostRig, n: number, named = (i: number): string => `c${i}`): void {
  const { mu, radius } = rg.system.body(rg.moon);
  for (let i = 0; i < n; i++) {
    const vessel = craft(rg, named(i), FERRY);
    const r = radius + 60_000 + (i % 100) * 4_000;
    const speed = Math.sqrt(mu / r);
    const angle = i * 2.399963;
    vessel.r = { x: r * Math.cos(angle), y: r * Math.sin(angle), z: 0 };
    vessel.v = { x: -speed * Math.sin(angle), y: speed * Math.cos(angle), z: 0 };
    for (const c of vessel.crafts) c.ownerId = `owner-${i % 50}`;
    rg.u.account(`owner-${i % 50}`);
    rg.host.enter(vessel, rg.moon, rg.u.liveTick());
  }
}

/** The server as it is started from what it stored, on a store that keeps no copy of what it is handed. */
async function started(rg: Pick<HostRig, 'defs' | 'system'>, stored: StoredUniverse) {
  const time = new ManualTime(stored.upMs, stored.wallMs);
  const u = restoreUniverse({ defs: rg.defs, system: rg.system, rules: DEFAULT_UNIVERSE_RULES, time, storage: new MemoryStorage(1), epochTick: EPOCH }, stored);
  return { u, time, host: await restoreHost({ universe: u, terrain: flatTerrain(rg.defs) }, stored) };
}

describe('a universe full of parked craft', () => {
  it('ten thousand of them take less than 60 MB of a server that has been up a while, and of one that was started again', async () => {
    const { defs, system } = await hostRig();
    const filled = async (n: number) => {
      const base = await rig(undefined, undefined, new MemoryStorage(1));
      const rg = { ...base, host: new UniverseHost({ universe: base.u, terrain: flatTerrain(base.defs) }) } as unknown as HostRig;
      town(rg, n);
      for (let k = 0; k < 20; k++) {
        rg.time.advance(1_000);
        rg.host.run({ upMs: rg.time.upMs() });
        rg.u.flush();
      }
      return rg;
    };
    const full = async (): Promise<StoredUniverse> => {
      const rg = await hostRig();
      town(rg, 10_000);
      rg.u.flush(true);
      return rg.storage.read()!;
    };
    // (Once with a few, before it counts: what a first one of a kind brings into the process stays there.)
    await filled(3);
    const empty = held();
    let up: unknown = await filled(10_000);
    expect(held() - empty).toBeLessThan(60);
    up = null;
    up = await started({ defs, system }, await full());
    expect(held() - empty).toBeLessThan(60);
    expect((up as Awaited<ReturnType<typeof started>>).u.vessels.size).toBe(10_000);
  }, 300_000);

  timed('three thousand of them hold a start up by less than a fifth of a second', async () => {
    const rg = await hostRig();
    town(rg, 3_000);
    rg.u.flush(true);
    const stored = rg.storage.read()!;
    let least = Infinity;
    for (let k = 0; k < 5; k++) {
      const from = performance.now();
      const { u } = await started(rg, stored);
      least = Math.min(least, performance.now() - from);
      expect(u.vessels.size).toBe(3_000);
    }
    expect(least).toBeLessThan(200);
  }, 120_000);

  for (const [where, fill] of [['on the ground', town], ['on orbits', fleet]] as const) {
    timed(`three thousand of them ${where} leave a second of powered flight to one pilot under ten milliseconds`, async () => {
      const rg = await hostRig();
      fill(rg, 3_000);
      await rg.restore();
      stand(rg, 'visitor', 'ann', 0, 0, 2_000, FERRY);
      rg.seat('ann', 'visitor');
      rg.host.input('ann', { kind: 'controls', vesselId: 'visitor', controls: { ...NEUTRAL_CONTROLS, throttle: 0.2 }, sasHold: null });
      let least = Infinity;
      for (let k = 0; k < 12; k++) {
        const from = performance.now();
        rg.run(1);
        least = Math.min(least, performance.now() - from);
      }
      expect(rg.island('visitor')!.mustIntegrate()).toBe(true);
      expect(least).toBeLessThan(10);
    }, 120_000);
  }

  describe('one who comes down among forty of three thousand', () => {
    /** What a second of the descent takes with `others` parked further off, ms. */
    const comesDown = async (others: number): Promise<number> => {
      const rg = await hostRig();
      town(rg, others);
      for (let i = 0; i < 40; i++) stand(rg, `b${i}`, 'bob', Math.floor(i / 8) * 60 - 120, (i % 8) * 60 - 210);
      await rg.restore();
      const places = (): unknown[] => Array.from({ length: 40 }, (_, i) => rg.u.row(`b${i}`)!).map((r) => [r.x, r.y, r.z, r.landed]);
      const left = places();
      stand(rg, 'visitor', 'ann', 30, 30, 300, FERRY);
      rg.seat('ann', 'visitor');
      // (The first look builds the forty.)
      rg.run(0.1);
      const from = performance.now();
      rg.run(4);
      const took = (performance.now() - from) / 4;
      expect(rg.island('visitor')!.mustIntegrate()).toBe(true);
expect(rg.island('visitor')!.members).toHaveLength(41);
      expect(places()).toEqual(left);
      return took;
    };

    it('has the forty about them, where they were left', async () => {
      await comesDown(2_960);
    }, 120_000);

    timed('is no more work for the server than among forty alone', async () => {
      await comesDown(0);
      const few = Math.min(await comesDown(0), await comesDown(0));
      const many = Math.min(await comesDown(2_960), await comesDown(2_960));
      expect(many - few).toBeLessThan(10);
    }, 120_000);
  });
});

describe('an owner with their list of ships open', () => {
  /** Sixty craft of Ann's on orbits, thirty of them structures. */
  const theirs = Array.from({ length: 60 }, (_, i): Seed => ({
    form: 'vehicles',
    orbit: { bodyId: 'earth', periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: i * 6 },
    crafts: [{ vehicleId: i % 2 ? 'solstice-atoll' : 'meridian-lunar', stagesAlreadyFired: i % 2 ? 4 : i % 5, ownerId: 'acc-ann', name: `S${i}` }],
  }));
  const comes = (a: Shard): void => a.tell({ t: 'open', session: 1, accountId: 'acc-ann', callsign: 'ANN', token: 'tok-ann', resume: false });
  /** The last list they were sent: the seats taken in each and the delta-v it has left. */
  const list = (a: Shard): (string | number)[][] => {
    const told = a.messages.get(1)!.flatMap((m) => (m.type === 'ships' ? [m.ships] : [])).at(-1)!;
    return told.map((x) => [x.name, x.crew, x.deltaVRemaining]).sort();
  };

  const looks = async (): Promise<Shard> => {
    const a = await makeRig(null, { rules: 'default' });
    comes(a);
    await a.run(0.2);
    expect((await a.seed(...theirs)).made.every((m) => m.ok)).toBe(true);
    await a.run(11);
    return a;
  };

  it('reads the same of what is parked for a while, and after a restart', async () => {
    const a = await looks();
    const fresh = list(a);
    expect(fresh).toHaveLength(60);
    expect(fresh.filter(([, crew, deltaV]) => Number(crew) > 0 && Number(deltaV) > 1_000).length).toBeGreaterThan(20);
    await a.run(60);
    expect(list(a)).toEqual(fresh);

    const b = await a.restart(60);
    comes(b);
    await b.run(2);
    expect(list(b)).toEqual(fresh);
  }, 120_000);

  timed('is not noticed by the server', async () => {
    const a = await looks();
    // (The list is sent every ten seconds: the pass that does it is the longest of its ten.)
    let least = Infinity;
    for (let k = 0; k < 6; k++) {
      let longest = 0;
      for (let pass = 0; pass < 300; pass++) {
        const from = performance.now();
        await a.run(1 / 30);
        longest = Math.max(longest, performance.now() - from);
      }
      least = Math.min(least, longest);
    }
    expect(least).toBeLessThan(12);
  }, 120_000);
});

describe('debris past its date', () => {
  /** A thousand pieces of fifty owners about the moon, three hours after they were left. */
  const litter = async (): Promise<HostRig> => {
    const rg = await hostRig();
    fleet(rg, 1_000, (i) => `s${i}.tank`);
    for (const rec of rg.u.vessels.values()) for (const c of rec.crafts) c.command = false;
    rg.u.flush(true);
    for (let k = 0; k < 20; k++) {
      rg.time.advance(1_000);
      rg.host.run({ upMs: rg.time.upMs() });
      rg.u.flush();
    }
    rg.time.advance(3 * 3_600_000);
    return rg;
  };
  const gone = (rg: HostRig) => rg.fates.map(({ vesselId, name, crafts, bodyId, ut, reason, latitude, longitude }) => ({ vesselId, name, owners: crafts.map((c) => c.ownerId), bodyId, ut, reason, latitude, longitude }));

  timed('does not hold the server up when it goes', async () => {
    let least = Infinity;
    for (let k = 0; k < 3; k++) {
      const rg = await litter();
      rg.u.sweep();
      const from = performance.now();
      rg.host.settle();
      least = Math.min(least, performance.now() - from);
      expect(rg.fates).toHaveLength(1_000);
    }
    expect(least).toBeLessThan(100);
  }, 120_000);

  it('goes in one sweep, and each owner is told where theirs was', async () => {
    const rg = await litter();
    rg.u.sweep();
    rg.host.settle();
    expect(rg.fates).toHaveLength(1_000);

    // The same of pieces that somebody was near.
    const seen = await litter();
    for (const id of [...seen.u.vessels.keys()]) seen.host.farObject(id);
    seen.u.sweep();
    seen.host.settle();
    const [away, built] = [gone(rg), gone(seen)];
    expect(away.map(({ latitude: _a, longitude: _b, ...x }) => x)).toEqual(built.map(({ latitude: _a, longitude: _b, ...x }) => x));
    away.forEach((x, i) => {
      expect(x.latitude).toBeCloseTo(built[i]!.latitude, 9);
      expect(x.longitude).toBeCloseTo(built[i]!.longitude, 9);
    });
    expect(away.find((x) => x.vesselId === 's7.tank')).toMatchObject({ owners: ['owner-7'], reason: 'expired' });
    rg.u.flush(true);
    expect(rg.storage.read()!.parked.size).toBe(0);
    expect(rg.storage.read()!.rows.get('far')?.size ?? 0).toBe(0);
  }, 120_000);
});

describe('a parked craft nobody has looked at for a while', () => {
  it('is the same craft when its pilot comes back to it: what it carries, how it stands, and it flies', async () => {
    const rg = await hostRig();
    stand(rg, 'jeep', 'ann', 0, 0, 0, FERRY);
    rg.ship('elsewhere', 'bob');
    const as = (): string => {
      const v = rg.host.vesselOf('jeep')!.vessel;
      return JSON.stringify([v.hold, v.anchor, v.parts.map((p) => [p.instanceId, p.resources, p.pos]), v.crafts.map((c) => [c.craftId, c.ownerId, c.nextStage])]);
    };
    const left = as();
    await rg.fly(30);
    await rg.restore();
    await rg.fly(30);
    expect(as()).toBe(left);
    rg.seat('ann', 'jeep');
    rg.host.input('ann', { kind: 'controls', vesselId: 'jeep', controls: { ...NEUTRAL_CONTROLS, throttle: 1 }, sasHold: null });
    const row = rg.u.row('jeep')!;
    await rg.fly(5);
    expect(row.landed).toBe(false);
  }, 60_000);

  it('is met by who flies into it on its orbit, before they touch', async () => {
    const rg = await hostRig();
    rg.parked('hulk', 'bob', 2_500, undefined, CAPSULE);
    await rg.fly(30);
    rg.parked('chaser', 'ann', 0, undefined, FERRY, 1_000);
    rg.seat('ann', 'chaser');
    let met = Infinity;
    await rg.fly(4, () => {
      const island = rg.island('chaser');
      if (island?.member('hulk') && met === Infinity) met = v3.dist(island.stateOf('hulk')!.r, island.stateOf('chaser')!.r);
    });
    expect(met).toBeLessThan(2_500);
    expect(met).toBeGreaterThan(100);
    expect(rg.u.row('hulk')!.crafts.map((c) => c.ownerId)).toEqual(['bob']);
  }, 60_000);
});
