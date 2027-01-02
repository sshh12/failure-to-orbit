/**
 * HOW A NASCENT PAIR WAS BORN: 'undock' when a docked link between two ports was let go or something broke,
 * 'separation' when one craft's own hardware parted it. Told exactly by what the island already reads at the birth
 * (`originOf`: an undock is the one thing that tells `undocked`, and that event names every vessel it made), and
 * carried by the pair's record: the bytes, the hash and the state copy.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import { decodeIsland, type Island } from '@/sim/island';
import { partKeyOf } from '@/sim/vessel/ids';
import { input, islandAt, loadLibrary, orbiter, PILOT, setup, type Setup } from '../sim-island/helpers';
import { arm, meet, middle } from './dockScenes';
import { craft, FERRY, lowOrbit, STATION } from './scenes';
import { EARTH_MU } from './wreckScenes';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

/** The ferry docked to the station, and the mission's stack 2 km off flown by another pilot; then her undock and its stage in one tick. */
function bothBirths(): Island {
  const orbit = lowOrbit(s.defs, 'earth', 400e3);
  const island = islandAt(s, 'earth');
  const station = craft(s.defs, STATION, 'station', orbit, v3.zero());
  const ferry = craft(s.defs, FERRY, 'visitor', orbit, { x: 0, y: 0, z: 40 });
  const pa = arm(station, 'sc-c-port-1');
  const pb = arm(ferry, 'sc-port');
  meet(station, pa, ferry, pb, middle(pa, pb));
  island.add(station);
  island.add(ferry, { pilot: PILOT, attended: true });
  const radius = v3.len(station.r);
  island.add(orbiter(s.defs, 'alpha', 2, EARTH_MU, radius, v3.sub(v3.add(station.r, { x: 0, y: 0, z: 2000 }), { x: radius, y: 0, z: 0 })), { pilot: 'pilot-c', attended: true });
  let id: string | null = null;
  for (let i = 0; i < 40 * 120 && id === null; i++) for (const e of island.step().events) if (e.type === 'docked') id = e.vesselId;
  const asm = island.member(id!)!.vessel;
  const port = partKeyOf(asm, asm.parts.findIndex((p) => p.instanceId === 'sc-port' && asm.crafts[p.craft]!.craftId === 'visitor'));
  expect(island.applyInput(input(island.tick, { kind: 'command', vesselId: id!, command: { kind: 'undock', portId: port } })).outcome?.ok).toBe(true);
  expect(island.applyInput(input(island.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } }, 'pilot-c')).outcome?.ok).toBe(true);
  return island;
}

describe('a nascent pair states how it was born', () => {
  it("an undock's pair is born of an undock, a stage's pairs of a separation; the bytes, the hash and the state copy carry it", () => {
    const island = bothBirths();
    const origins = island.nascentPairs.map((p) => `${p.a} ${p.b} ${p.origin}`);
    expect(origins).toContain('station visitor undock');
    const staged = island.nascentPairs.filter((p) => p.a === 'alpha');
    expect(staged.length).toBeGreaterThanOrEqual(2);
    for (const p of staged) expect(p.origin).toBe('separation');
    // The bytes.
    const decoded = decodeIsland(s.deps, island.encode());
    expect(decoded.nascentPairs.map((p) => `${p.a} ${p.b} ${p.origin}`)).toEqual(origins);
    expect(decoded.hash()).toBe(island.hash());
    // The hash: the same island with the undock's pair stated as a separation is another state.
    const other = decodeIsland(s.deps, island.encode());
    other.setNascent({ a: 'station', b: 'visitor' }, true, 'separation');
    expect(other.hash()).not.toBe(island.hash());
    // The state copy: a state taken now, put back after the origin was changed, states the undock again.
    const saved = island.saveState();
    island.setNascent({ a: 'station', b: 'visitor' }, true, 'separation');
    island.restoreState(saved);
    expect(island.nascentPairs.map((p) => `${p.a} ${p.b} ${p.origin}`)).toEqual(origins);
  });
});
