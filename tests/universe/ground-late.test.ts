/**
 * GROUND THAT IS LATE (src/sim/island/terrainPolicy.ts, `UniverseHost.run`): what a pilot over it, and everybody else, sees
 * of a bucket that is slow or away. The ground arrives when the test says (./slowGround.ts).
 */
import { describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { v3 } from '@/core/math/vec3';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { makeRig } from '../unit/server/rig';
import { loadLibrary } from '../unit/session/fixtures';
import { orbiter } from '../unit/sim-island/helpers';
import { EPOCH } from './fixtures';
import { hostRig, type HostRig } from './hostRig';
import { slowGround, type SlowGround } from './slowGround';

const PASS_S = 1 / 30;

/** `ann`'s craft over the Moon (or `bodyId`) at `height` metres, `along` metres a second over the ground and `up` away from it, and `bob` in Earth orbit, on a host whose passes wait for nothing. */
async function scene(height: number, along: number, delayMs: number, { change = () => undefined, up = 0, bodyId = 'moon' }: { change?: (defs: DefLibrary) => void; up?: number; bodyId?: string } = {}): Promise<{ rg: HostRig; ground: SlowGround; fly(seconds: number, each?: () => void, passS?: number): Promise<void> }> {
  const defs = structuredClone(await loadLibrary());
  change(defs);
  const ground = slowGround(defs, bodyId);
  ground.delayMs = delayMs;
  const rg = await hostRig(undefined, { terrain: ground.terrain }, { defs, system: createBodySystem(defs), epochTick: EPOCH });
  await ground.arrive(rg.time.upMs());
  const vessel = orbiter(rg.defs, 'ann-ship', 7, 1, 1);
  vessel.r = { x: rg.defs.bodies[bodyId]!.radius + height, y: 0, z: 0 };
  vessel.v = v3.add(v3.cross(rg.system.spin(bodyId), vessel.r), { x: up, y: along, z: 0 });
  for (const c of vessel.crafts) c.ownerId = 'ann';
  rg.u.account('ann');
  rg.host.enter(vessel, bodyId, rg.u.liveTick());
  rg.seat('ann', 'ann-ship');
  rg.ship('bob-ship', 'bob');
  rg.seat('bob', 'bob-ship');
  return {
    rg,
    ground,
    async fly(seconds, each, passS = PASS_S) {
      for (let k = Math.round(seconds / passS); k > 0; k--) {
        rg.run(passS);
        await ground.arrive(rg.time.upMs());
        each?.();
      }
    },
  };
}

const clockOf = (rg: HostRig, who: string): string | null => rg.u.pilots.get(who)!.clockId;

describe('ground that is late', () => {
  it('a low jet over new ground with a slow bucket does not delay another pilot\'s messages', async () => {
    /** Three hundred passes of a shard: how many of them left Ann's jet standing, and at which of them Bob, who works his lights, was told what. (Not of clocks: hers is hers.) */
    const fly = async (delayMs: number): Promise<{ stood: number; bob: string[]; clock: string | null; logged: boolean }> => {
      const ground = slowGround(await loadLibrary(), 'moon');
      const a = await makeRig(null, { rules: 'default', terrain: ground.terrain });
      const pass = async (): Promise<void> => {
        await a.run(PASS_S - 0.001);
        await ground.arrive(a.now());
      };
      const orbit = (bodyId: string, altitude: number) => ({ bodyId, periapsisAltitude: altitude, apoapsisAltitude: altitude, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 60 });
      a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false }, { t: 'open', session: 2, accountId: 'acc-2', callsign: 'BOB', token: 'tok-2', resume: false });
      for (let k = 0; k < 6; k++) await pass();
      const craft = { vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4 };
      const seeded = await a.seed({ form: 'vehicles', orbit: orbit('moon', 1000), crafts: [{ ...craft, ownerId: 'acc-1' }] }, { form: 'vehicles', orbit: orbit('earth', 400_000), crafts: [{ ...craft, ownerId: 'acc-2' }] });
      const ids = seeded.made.map((m) => (m.ok ? m.vesselId : ''));
      ids.forEach((vesselId, i) => a.client(i + 1, { type: 'attach', reqId: 1, vesselId, clockId: null }));
      for (let k = 0; k < 90; k++) await pass();
      ground.delayMs = delayMs;
      const bob: string[] = [];
      let stood = 0;
      let last = -1;
      for (let k = 0; k < 300; k++) {
        const from = a.messages.get(2)!.length;
        if (k % 10 === 0) a.client(2, { type: 'command', cmdId: 10 + k, tick: Math.ceil((await a.state()).liveTick) + 12, command: { kind: 'lights' } });
        await pass();
        for (const m of a.messages.get(2)!.slice(from)) if (m.type !== 'clock') bob.push(`${k} ${m.type}`);
        const tick = (await a.islands()).find((i) => i.members.includes(ids[0]!))!.tick;
        if (tick === last) stood++;
        last = tick;
      }
      return { stood, bob, clock: (await a.state()).pilots.find((p) => p.accountId === 'acc-2')!.clockId, logged: a.logged.some((l) => l.event === 'terrain-wait' && (l.vessels as string[]).includes(ids[0]!)) };
    };
    const quick = await fly(0);
    const slow = await fly(3000);
    expect(quick).toMatchObject({ stood: 0, clock: 'live', logged: false });
    expect(slow.stood, 'the bucket was slow enough to hold the jet').toBeGreaterThan(30);
    expect(slow).toMatchObject({ clock: 'live', logged: true });
    expect(quick.bob.length).toBeGreaterThan(25);
    expect(slow.bob).toEqual(quick.bob);
  }, 60_000);

  it('a craft on the ground gives the same result however long its ground takes', async () => {
    // (A sled: nothing holds it and nothing breaks it, so it rides the ridges for kilometres.)
    const sled = (defs: DefLibrary): void => {
      defs.bodies['moon']!.terrain!.surfaceFriction = 0.01;
      for (const part of Object.values(defs.parts)) for (const c of part.contactPoints ?? []) c.crashTolerance = 1e4;
    };
    const flights: Map<number, string>[] = [];
    for (const delayMs of [0, 300, 3000, 12000]) {
      const s = await scene(9.5, 70, delayMs, { change: sled });
      const path = new Map<number, string>();
      await s.fly(45, () => {
        const island = s.rg.island('ann-ship');
        if (island) path.set(island.tick, island.members.map((m) => `${m.vessel.id} ${JSON.stringify([m.vessel.r, m.vessel.v, m.vessel.q, m.vessel.groundClearance])}`).join('|'));
      }, 1 / 120);
      // (It lies on the ground, whole, far beyond the first disc that was in.)
      const sledge = s.rg.island('ann-ship')!.member('ann-ship')!.vessel;
      expect(sledge.groundClearance).toBeLessThan(3);
      expect(v3.len(v3.sub(sledge.r, { x: s.rg.defs.bodies['moon']!.radius, y: 0, z: 0 }))).toBeGreaterThan(2000);
      expect(s.ground.asked).toBeGreaterThan(1);
      // (The slowest is slower than the ground is asked ahead: she stood on it in the middle of her slide too.)
      if (delayMs > 8000) expect(s.rg.host.terrainWaits.waits).toBeGreaterThan(1);
      flights.push(path);
    }
    const [now, ...late] = flights as [Map<number, string>, ...Map<number, string>[]];
    for (const path of late) {
      const both = [...path.keys()].filter((t) => now.has(t));
      // (Of the slowest too, which stands for a good part of the time: 25 s of the same flight.)
      expect(both.length).toBeGreaterThan(25 * 120);
      for (const t of both) expect(path.get(t), `tick ${t}`).toBe(now.get(t));
    }
  }, 60_000);

  it('with the bucket away, only the flyer stands, and she flies on when it is back', async () => {
    const s = await scene(400, 250, 20);
    await s.fly(2);
    s.ground.away = true;
    // Her ground was asked for seconds ahead: a short outage is not felt.
    await s.fly(3);
    expect(clockOf(s.rg, 'ann')).toBe('live');
    expect(s.rg.island('ann-ship')!.tick).toBeGreaterThanOrEqual(s.rg.u.liveTick() - 8);
    await s.fly(15);
    const stood = s.rg.island('ann-ship')!.tick;
    // Whoever watches the counts and the log sees the outage while it lasts.
    expect(s.rg.host.terrainWaits).toMatchObject({ standing: 1, behind: 1 });
    expect(s.rg.host.takeTerrainWaits().filter((w) => w.behind)).toMatchObject([{ vesselIds: ['ann-ship'], over: false }]);
    const counted = s.rg.host.terrainWaits.ms;
    await s.fly(1);
    expect(s.rg.host.terrainWaits.ms).toBeGreaterThan(counted + 900);
    expect(s.rg.island('ann-ship')!.tick).toBe(stood);
    expect(clockOf(s.rg, 'ann')).not.toBe('live');
    expect(clockOf(s.rg, 'bob')).toBe('live');
    expect(s.rg.host.islands.get(s.rg.u.vessel('bob-ship')!.islandId!)!.behind).toBe(false);
    expect(s.rg.seen.some((e) => e.kind === 'notice' && e.accountIds.includes('ann') && /terrain/.test(e.text))).toBe(true);
    expect(s.rg.seen.some((e) => e.kind === 'notice' && e.accountIds.includes('bob') && /terrain/.test(e.text))).toBe(false);
    s.ground.away = false;
    await s.fly(1);
    expect(s.rg.island('ann-ship')!.tick).toBeGreaterThan(stood + 60);
    expect(s.rg.host.terrainWaits).toMatchObject({ standing: 0, behind: 1 });
    const [told] = s.rg.host.takeTerrainWaits();
    expect(told).toMatchObject({ vesselIds: ['ann-ship'], behind: true, over: true });
    expect(told!.ms).toBeGreaterThan(5000);
  }, 60_000);

  it('a wait whose pilot gives up is over, and its island is not counted as standing for ever', async () => {
    const s = await scene(400, 250, 20);
    await s.fly(2);
    s.ground.away = true;
    await s.fly(15);
    expect(s.rg.host.terrainWaits.standing).toBe(1);
    s.rg.u.remove('ann-ship', 'destroyed', true);
    await s.fly(0.5);
    expect(s.rg.host.terrainWaits.standing).toBe(0);
    expect(s.rg.host.takeTerrainWaits().at(-1)).toMatchObject({ behind: true, over: true });
  }, 60_000);

  it('a craft high above ground that is not in flies on, also after its state was put back and after a restart', async () => {
    // (Coming down through the air: every tick of it is stepped.)
    const s = await scene(6000, 50, 1e12, { bodyId: 'earth' });
    const flies = async (what: string): Promise<void> => {
      const from = s.rg.island('ann-ship')!.tick;
      await s.fly(3);
      expect(s.rg.island('ann-ship')!.tick - from, what).toBeGreaterThan(300);
    };
    await flies('from the start');
    const island = s.rg.island('ann-ship')!;
    island.restoreState(island.saveState());
    await flies('a state that was put back, as a page does at a correction');
    await s.rg.restore();
    await flies('a server that was started again');
    expect(s.rg.host.terrainWaits.behind).toBe(0);
  }, 60_000);

  it('a wait shorter than half a second is made good on the clock everybody shares', async () => {
    const s = await scene(400, 250, 20);
    await s.fly(2);
    s.ground.away = true;
    while (!s.rg.island('ann-ship')!.terrainHeld()) await s.fly(PASS_S);
    await s.fly(0.3);
    expect(s.rg.u.liveTick() - s.rg.island('ann-ship')!.tick).toBeGreaterThan(24);
    s.ground.away = false;
    await s.fly(0.2);
    expect(s.rg.island('ann-ship')!.tick).toBeGreaterThanOrEqual(s.rg.u.liveTick() - 8);
    expect(clockOf(s.rg, 'ann')).toBe('live');
    expect(s.rg.host.terrainWaits).toMatchObject({ behind: 0 });
  }, 60_000);
});

describe('landing ground that somebody booked by name', () => {
  /** The scene with an authority that keeps bookings. */
  const booking = async (height: number, up: number, along: number) => {
    const s = await scene(height, along, 20, { up });
    const held = new Set<string>();
    s.ground.terrain.book = (owner) => (held.add(owner), { ok: true });
    s.ground.terrain.unbook = (owner) => void held.delete(owner);
    return { ...s, held };
  };

  it('stays booked from low over the ground through the climb and the coast of a hop', async () => {
    const s = await booking(400, 150, 250);
    await s.fly(1);
    expect(s.rg.host.bookLanding('ann-ship', 'moon').ok).toBe(true);
    for (let k = 0; k < 40; k++) {
      await s.fly(1);
      expect(s.held.size, `after ${k + 1} s`).toBe(1);
    }
    expect(s.rg.host.policy.stateOf('vessel:ann-ship'), 'it has left the low ground').toBeNull();
    s.rg.host.unbookLanding('ann-ship');
    expect(s.held.size).toBe(0);
  }, 60_000);

  it('is over with the landing; one that is asked for on the ground waits for the next; none outlives the vessel', async () => {
    const s = await booking(9.5, 0, 0);
    expect(s.rg.host.bookLanding('ann-ship', 'moon').ok).toBe(true);
    await s.fly(1);
    expect(s.held.size).toBe(1);
    await s.fly(40);
    expect(s.rg.island('ann-ship')!.member('ann-ship')!.vessel.hold).not.toBeNull();
    expect(s.held.size).toBe(0);
    expect(s.rg.host.bookLanding('ann-ship', 'moon').ok).toBe(true);
    await s.fly(5);
    expect(s.held.size).toBe(1);
    s.rg.u.remove('ann-ship', 'destroyed', true);
    await s.fly(0.5);
    expect(s.held.size).toBe(0);
    expect(s.rg.host.bookLanding('ann-ship', 'moon').ok).toBe(false);
  }, 60_000);
});
