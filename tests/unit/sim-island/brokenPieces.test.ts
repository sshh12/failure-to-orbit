/** What is broken off a ship is solid to her from the moment it comes off: it lies on her or glances off, and does not pass through. */
import { beforeAll, describe, expect, it } from 'vitest';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Island } from '@/sim/island';
import { assembleVessel, computeMassProps, seededCraftIds, type Vessel, vesselClearance } from '@/sim/vessel';
import { controls, input, islandAt, loadLibrary, orbiter, PILOT, setup, steps, TICK0, type Setup } from './helpers';

const EARTH_MU = 3.986004418e14;
const RADIUS = 6.778e6;
/** What a part may stand in another while the two that broke apart still lie against each other, and a little for a blow, m. */
const BAND = 0.1;

describe('a piece that broke off a ship', () => {
  let s: Setup;
  beforeAll(async () => {
    s = setup(await loadLibrary());
  });

  const named = (v: Vessel, id: string): number => v.parts.findIndex((p) => p.instanceId === id);
  /** The joints over the named parts give way, as a load breaks them. */
  function breaks(island: Island, ...ids: string[]): Vessel[] {
    const ship = island.member('x')!.vessel;
    const cutJoints = ids.map((id) => named(ship, id)).sort((a, b) => a - b);
    const newVesselIds = cutJoints.map((i) => `x~${ship.parts[i]!.instanceId}`);
    island.applyOp({ op: 'split', slot: island.members.findIndex((m) => m.vessel === ship), cutJoints, newVesselIds });
    return ids.map((id) => island.member(`x~${id}`)!.vessel);
  }
  const middle = (v: Vessel): Vec3 => v3.add(v.r, quat.rotate(v.q, v.mp.com));

  it('is stopped by her when it is driven back at her', () => {
    const island = islandAt(s, 'earth');
    island.add(orbiter(s.defs, 'x', 3, EARTH_MU, RADIUS), { pilot: PILOT, attended: true });
    const ship = island.member('x')!.vessel;
    const [tank] = breaks(island, 'm2');
    tank!.v = v3.addScaled(tank!.v, v3.normalize(v3.sub(middle(ship), middle(tank!))), 1);
    let deepest = Infinity;
    for (let k = 0; k < 240; k++) {
      island.step();
      if (k % 10 === 0) deepest = Math.min(deepest, vesselClearance(ship, tank!));
    }
    expect(ship.parts.length).toBeGreaterThan(1);
    expect(deepest).toBeGreaterThan(-BAND);
  });

  /** The crew ferry with her first stage, 9 km up and climbing at `air` m/s, nose to the wind. */
  function climbing(air: number): Island {
    const island = islandAt(s, 'earth');
    const ship = assembleVessel(s.defs, 'solstice-kestrel', { stagesAlreadyFired: 1, craft: { craftId: 'x', joinedTick: TICK0, ids: seededCraftIds() } });
    const earth = s.system.body('earth');
    ship.hold = null;
    ship.surface = 'none';
    ship.r = { x: earth.radius + 9_000, y: 0, z: 0 };
    ship.v = v3.add(v3.cross(earth.spin, ship.r), { x: air, y: 0, z: 0 });
    ship.q = quat.fromTo({ x: 0, y: 1, z: 0 }, { x: 1, y: 0, z: 0 });
    ship.sas.enabled = false;
    computeMassProps(ship);
    island.add(ship, { pilot: PILOT, attended: true });
    return island;
  }

  it('is nothing she has landed on while both fly through the air, one pressed against the other', () => {
    const island = climbing(260);
    const ship = island.member('x')!.vessel;
    // (Her escape tower would carry her off.)
    island.applyInput(input(island.tick, { kind: 'command', vesselId: 'x', command: { kind: 'tower', on: false } }));
    island.applyInput({ ...input(island.tick, { kind: 'controls', vesselId: 'x', controls: controls({ throttle: 1 }), sasHold: null }), seq: 9 });
    steps(island, 240);
    const [stage] = breaks(island, 'lv-m3');
    const before = island.counters.contactPoints;
    let landed = 0;
    for (let k = 0; k < 240; k++) {
      island.step();
      if (ship.surface !== 'none' || stage!.surface !== 'none') landed++;
    }
    expect(island.counters.contactPoints - before).toBeGreaterThan(100);
    expect(landed).toBe(0);
  });

  it('is no stranger to the stage she has dropped: it does not burst in the ring she was sliding out of', () => {
    const island = climbing(450);
    island.applyInput(input(island.tick, { kind: 'controls', vesselId: 'x', controls: controls({ throttle: 1 }), sasHold: null }));
    island.applyInput(input(island.tick, { kind: 'command', vesselId: 'x', command: { kind: 'stage' } }));
    for (let k = 0; k < 400 && island.members.length < 2; k++) island.step();
    expect(island.members.length).toBe(2);
    steps(island, 120);
    breaks(island, 'sc-sm-adapter');
    const ends = steps(island, 12).filter((e) => e.type === 'explosion' || e.type === 'crewLost' || e.type === 'partDestroyed');
    expect(ends).toEqual([]);
  });

  it('that is too light for her to feel does not pass her skin when something strikes it', () => {
    const island = climbing(60);
    const x = island.member('x')!.vessel;
    const [pod, other] = breaks(island, 'lv-m3-rcs-pod-a', 'sc-quad-1');
    // The pod a finger's breadth off her skin, and what is to strike it beyond it.
    const along = quat.rotate(x.q, { x: 0, y: 1, z: 0 });
    const from = v3.sub(middle(pod!), middle(x));
    const out = v3.normalize(v3.addScaled(from, along, -v3.dot(from, along)));
    const born = pod!.r;
    for (let d = 0; vesselClearance(x, pod!) < 0.02; d += 0.005) pod!.r = v3.addScaled(born, out, d);
    other!.r = v3.add(other!.r, v3.sub(v3.addScaled(middle(pod!), out, 1.2), middle(other!)));
    other!.v = v3.addScaled(x.v, out, -4);
    let deepest = Infinity;
    for (let k = 0; k < 60; k++) {
      island.step();
      deepest = Math.min(deepest, vesselClearance(x, pod!));
    }
    expect(deepest).toBeGreaterThan(-BAND);
  });
});
