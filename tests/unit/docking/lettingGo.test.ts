/** What a tug leaves behind when it lets go of a light station: something the next one can still dock with. */
import { beforeAll, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { dockMerge, partKeyOf, snapPose, type Vessel } from '@/sim/vessel';
import { input, islandAt, loadLibraryOver, setup, steps, TICK0, type Setup } from '../sim-island/helpers';
import { tug, withTug } from '../plan/sky';
import { portOf } from './dockScenes';
import { craft, lowOrbit } from './scenes';

let s: Setup;
let defs: DefLibrary;
beforeAll(async () => {
  defs = withTug(await loadLibraryOver());
  s = setup(defs);
});

it('two tugs let go of a corner of three pieces one after the other, and it hardly turns: another can still come to its ports', () => {
  const orbit = lowOrbit(defs, 'earth', 400e3);
  const piece = (vehicle: string, id: string): Vessel => craft(defs, vehicle, id, orbit, v3.zero(), v3.zero(), quat.identity(), 0);
  const join = (a: Vessel, portA: string, b: Vessel, portB: string): void => {
    const [pa, pb] = [portOf(a, portA).part, portOf(b, portB).part];
    dockMerge(a, b, pa, pb, TICK0, snapPose(a, b, pa, pb));
  };
  // Each arm of the corner is still held by the tug that brought it, at its far end.
  const arm = (vehicle: string, id: string): Vessel => {
    const it = piece(vehicle, id);
    join(it, 'a', tug(defs, `tug-${id}`, orbit), 'port');
    return it;
  };
  const station = piece('module-node', 'core');
  const { maxRateDegPerS } = portOf(station, 'a').def.capture;
  join(station, 'l', arm('module-hab', 'side'), 'b');
  join(station, 'b', arm('module-node', 'end'), 'b');
  Object.assign(station, { v: v3.clone(orbit.v), w: v3.zero() });
  const island = islandAt(s, 'earth');
  island.add(station);
  const core = (): Vessel => island.members.find((m) => m.vessel.crafts.some((c) => c.craftId === 'core'))!.vessel;
  for (const id of ['side', 'end']) {
    const whole = core();
    const port = whole.parts.findIndex((p) => p.def.id === 'dock-port-h' && whole.crafts[p.craft]!.craftId === `tug-${id}`);
    // (She who lets go flies the tug.)
    whole.helm = { ...whole.helm, craft: whole.parts[port]!.craft, controlPart: port };
    island.applyInput(input(island.tick, { kind: 'seat', vesselId: whole.id, aboard: true }));
    const { outcome } = island.applyInput(input(island.tick, { kind: 'command', vesselId: whole.id, command: { kind: 'undock', portId: partKeyOf(whole, port) } }));
    expect(outcome).toMatchObject({ ok: true });
    steps(island, 10);
    expect(v3.len(core().w) / DEG, `after ${id}`).toBeLessThan(maxRateDegPerS / 2);
  }
  expect(core().crafts.map((c) => c.craftId).sort()).toEqual(['core', 'end', 'side']);
});
