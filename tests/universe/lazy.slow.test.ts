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
import { flatTerrain } from '../unit/session/fixtures';
import { EPOCH, rig } from './fixtures';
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
function fleet(rg: HostRig, n: number): void {
  const { mu, radius } = rg.system.body(rg.moon);
  for (let i = 0; i < n; i++) {
    const vessel = craft(rg, `c${i}`, FERRY);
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

  it('three thousand of them hold a start up by less than a fifth of a second', async () => {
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
    it(`three thousand of them ${where} leave a second of powered flight to one pilot under ten milliseconds`, async () => {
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

  it('one who comes down among forty of three thousand has the forty about them, where they were left, and the server does not notice the others', async () => {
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
    await comesDown(0);
    const few = Math.min(await comesDown(0), await comesDown(0));
    const many = Math.min(await comesDown(2_960), await comesDown(2_960));
    expect(many - few).toBeLessThan(10);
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
