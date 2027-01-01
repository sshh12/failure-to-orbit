/**
 * A SHIP IN PIECES IN THE AIR WITH NOBODY THERE. The shard says how it is every second whatever falls: the process ends
 * one that is silent for five (`ISOLATE_SILENCE_MS`), and the universe stands until it is back.
 */
import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createCraft, structureOf, type Vessel } from '@/sim/vessel';
import { createPart, emptyVessel } from '@/sim/vessel/assemble';
import type { UniverseHost } from '@/universe/host';
import { flatTerrain, loadLibrary } from '../session/fixtures';
import { orbiter } from '../sim-island/helpers';
import { makeRig, type Rig } from './rig';

const hostOf = (rig: Rig): UniverseHost => (rig.core as unknown as { host: UniverseHost }).host;

/** A capsule nobody is aboard of, 14 km up and falling at 1.6 km/s, and light pieces `at` places and speeds beside it. */
async function falling(slope: number, pieces: { at: Vec3; v: Vec3 }[]): Promise<{ rig: Rig; seconds: (n: number) => Promise<{ longestSilenceMs: number; fastest: number }> }> {
  const defs = await loadLibrary();
  const flat = flatTerrain(defs);
  // What asking for a disc of ground takes the thread, as measured on the baked Earth: 4 s at a radius of 1,000 km, by its square.
  const cost = { of: (_radius: number): void => undefined };
  const rig = await makeRig(null, { terrain: { ...flat, loadDisc: (bodyId, dir, radius, slot) => (cost.of(radius), flat.loadDisc(bodyId, dir, radius, slot)) } });
  cost.of = (radius) => rig.spend(4000 * (radius / 1e6) ** 2);
  const host = hostOf(rig);
  const { mu, radius } = host.frames.info('earth');
  const tick = Math.ceil(await rig.liveTick());
  const ship = orbiter(defs, 'ship', 7, mu, radius + 14_000);
  ship.v = v3.scale(v3.normalize({ x: -1, y: slope, z: 0 }), 1600);
  // (Nose first: a part that breaks off ahead of the capsule would be driven into her, and what has no capsule is nobody's ship.)
  ship.q = quat.fromTo({ x: 0, y: 1, z: 0 }, v3.normalize(ship.v));
  host.enter(ship, 'earth', tick);
  const def = defs.parts['azimuth-payload-adapter']!;
  pieces.forEach(({ at, v }, k) => {
    const p: Vessel = emptyVessel(`piece-${k}`, def.name, createCraft(defs.vehicles['azimuth-pathfinder']!, { craftId: `piece-${k}` }));
    p.parts.push(createPart(def.id, def, 'debris'));
    p.r = v3.add(ship.r, at);
    p.v = v3.add(ship.v, v);
    structureOf(p);
    host.enter(p, 'earth', tick);
  });
  let reportedAt = rig.now();
  return {
    rig,
    seconds: async (n) => {
      let longestSilenceMs = 0;
      let fastest = 0;
      for (const until = rig.now() + n * 1000; rig.now() < until; ) {
        const said = rig.said.length;
        await rig.run(1 / 30);
        longestSilenceMs = Math.max(longestSilenceMs, rig.now() - reportedAt);
        if (rig.said.slice(said).some((m) => m.t === 'metrics')) reportedAt = rig.now();
        for (const { vessel } of ['ship', ...pieces.map((_, k) => `piece-${k}`)].flatMap((id) => host.vesselOf(id) ?? [])) fastest = Math.max(fastest, v3.len(vessel.v));
      }
      return { longestSilenceMs, fastest };
    },
  };
}

describe('a shard with a wreck in the air and nobody there', () => {
  it('reports every second while the pieces fall, and the air throws none of them away', async () => {
    const falls = [];
    for (const slope of [0.7, 0.94, 1.08, 1.22]) {
      const w = await falling(slope, Array.from({ length: 6 }, (_, k) => ({ at: { x: 200 * k - 500, y: 700 * (k % 3) - 700, z: 900 * (k % 2) }, v: { x: 20 * k, y: 10, z: -15 * k } })));
      falls.push(await w.seconds(20));
    }
    expect(Math.max(...falls.map((f) => f.longestSilenceMs)), 'ms without a report').toBeLessThan(1200);
    // (They began at 1,600.)
    expect(Math.max(...falls.map((f) => f.fastest)), 'm/s').toBeLessThan(2000);
  });

  it('writes little to the store for pieces that fall beside the ship they broke from', async () => {
    const w = await falling(0.7, []);
    await w.seconds(1);
    const own = hostOf(w.rig).islands.get(hostOf(w.rig).vesselOf('ship')!.islandId!)!.island;
    expect(own.members.length, 'the ship came apart').toBeGreaterThan(3);
    const said = w.rig.said.length;
    await w.seconds(4);
    const rows = w.rig.said.slice(said).reduce((n, m) => n + (m.t === 'batch' ? m.batch.writes.length : 0), 0);
    expect(rows / 4, 'rows a second').toBeLessThan(60);
  });

  it('reports every second, and flies the ship on, beside a piece that has an impossible speed already', async () => {
    const w = await falling(0.7, [{ at: { x: 0, y: 60_000, z: 0 }, v: { x: 0, y: -1e8, z: 0 } }]);
    const from = await w.rig.liveTick();
    expect((await w.seconds(3)).longestSilenceMs, 'ms without a report').toBeLessThan(1200);
    const { islands } = hostOf(w.rig);
    const own = islands.get(hostOf(w.rig).vesselOf('ship')!.islandId!)!.island;
    expect((own.tick - from) / TICKS_PER_SECOND).toBeGreaterThan(2.9);
  });
});
