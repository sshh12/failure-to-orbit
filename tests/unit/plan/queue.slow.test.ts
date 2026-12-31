/**
 * THE PIECES OF A STATION THAT COME TOGETHER, flown on a server's island with nobody at the controls: who has no port yet waits a kilometre
 * behind, nobody comes near anybody on the way, and a piece that is waited for in vain is no loss of the one that waits.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { Goal, PlanWorld } from '@/core/contracts/plan';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { trailing } from '@/plan/laws/meet';
import { portsSeen } from '@/plan/state';
import { makeOrbit } from '@/sim/orbit';
import type { Vessel } from '@/sim/vessel';
import { dockMerge, snapPose } from '@/sim/vessel/dock';
import { arm, portOf } from '../docking/dockScenes';
import { craft, lowOrbit, STATION } from '../docking/scenes';
import { loadLibrary, type Setup, setup, TICK0 } from '../sim-island/helpers';
import { Sky, tug, withTug } from './sky';

const HEIGHT = 400e3;
const ENDS = ['sc-fwd-port', 'sc-aft-port'];
const place = { frame: { kind: 'orbit', body: 'earth' }, p: v3.zero(), v: v3.zero(), up: v3.unitZ(), heading: null, strip: null, moving: true } as const;
const orbit = () => lowOrbit(s.defs, 'earth', HEIGHT);

let s: Setup;
beforeAll(async () => {
  s = setup(withTug(await loadLibrary()));
});

const goal = (load: string, slot: string): Goal => ({ kind: 'place', craft: load, slot: { kind: 'slot', settlement: 'yard', slot }, join: true });
const station = (): Vessel => {
  const v = craft(s.defs, STATION, 'station', orbit(), v3.zero());
  for (const port of ENDS) arm(v, port);
  return v;
};
/** A tug with a piece, at rest so far behind the station on its orbit, and so far from there. */
function comer(id: string, behind: number, beside: Vec3 = v3.zero()): Vessel {
  const { r0, v0 } = trailing(makeOrbit('earth', s.defs.bodies['earth']!.mu, orbit().r, orbit().v, 0), behind, 0);
  return Object.assign(tug(s.defs, id, orbit(), `${id}-load`), { r: v3.add(r0, beside), v: v3.clone(v0) });
}
/** The plan of the yard: by slot, the port it is at, or the slot that has to be filled before. */
function yard(slots: () => Record<string, { port: string } | { wait: string }>): Partial<PlanWorld> {
  return {
    resolve: (at) => {
      if (at.kind !== 'slot') return null;
      const all = slots();
      const nth = 1 + Object.keys(all).indexOf(at.slot);
      const slot = all[at.slot]!;
      return 'wait' in slot ? { ...slot, nth } : { ...place, slot: { by: null, dock: { host: { craft: 'station', part: slot.port }, own: 'b' }, orbit: null, nth } };
    },
  };
}
const away = (sky: Sky, a: string, b: string): number => v3.dist(sky.craft(a)!.r, sky.craft(b)!.r);

describe('a piece that comes before the one it is joined to', () => {
  it('waits a kilometre behind the station, says for what, and docks when that is there', () => {
    let stands = false;
    const sky = new Sky(s, [station(), comer('mine', 4000)], 'earth', yard(() => ({ one: { port: ENDS[1]! }, two: stands ? { port: ENDS[0]! } : { wait: 'one' } })));
    const pilot = sky.auto('mine', goal('mine-load', 'two'));
    sky.run(4500);
    expect(pilot.record.leg?.say).toBe('Waiting for "one"');
    let [least, most] = [Infinity, 0];
    sky.run(2 * 3600, () => {
      least = Math.min(least, away(sky, 'mine', 'station'));
      most = Math.max(most, away(sky, 'mine', 'station'));
    });
    expect(pilot.end).toBeNull();
    expect(least).toBeGreaterThan(700);
    expect(most).toBeLessThan(1700);
    stands = true;
    sky.run(4000);
    expect(pilot.end, pilot.legs.join(', ')).toEqual({ kind: 'done' });
    expect(sky.craft('mine-load')!.ports.find((p) => p.key.part === 'b')!.peer).toEqual({ craft: 'station', part: ENDS[0] });
  }, 900_000);

  it('gives up while it can still dock or come home, and says what has not come', () => {
    const sky = new Sky(s, [station(), comer('mine', 1200)], 'earth', yard(() => ({ one: { port: ENDS[1]! }, two: { wait: 'one' } })));
    const pilot = sky.auto('mine', goal('mine-load', 'two'));
    sky.run(48 * 3600, () => {
      // (So long that it would take days: its thrusters lose something all the time.)
      const v = sky.vessel('mine')!;
      for (const p of v.parts) p.def.resources?.forEach((r, i) => r.resource === 'RCSProp' && (p.resources[i]! *= 0.99999));
    });
    expect(pilot.end).toEqual({ kind: 'failed', why: '"one" has not come. It keeps what its thrusters have left, to dock or to come home.' });
  }, 900_000);
});

it('two that come at once wait at places of their own and go in one after the other', () => {
  const sky = new Sky(s, [station(), comer('first', 5000), comer('second', 5000, { x: 150, y: 0, z: 200 })], 'earth', yard(() => ({ one: { port: ENDS[1]! }, two: { port: ENDS[0]! } })));
  const pilots = [sky.auto('first', goal('first-load', 'one')), sky.auto('second', goal('second-load', 'two'))];
  let [least, both] = [Infinity, 0];
  const isIn = (id: string): boolean => sky.vessel(id) !== sky.vessel('station') && away(sky, id, 'station') < 900;
  sky.run(12_000, () => {
    if (sky.vessel('first') === sky.vessel('station') || sky.vessel('second') === sky.vessel('station')) return;
    least = Math.min(least, away(sky, 'first', 'second'));
    if (isIn('first') && isIn('second')) both++;
  });
  expect(pilots.map((p) => p.end)).toEqual([{ kind: 'done' }, { kind: 'done' }]);
  expect(least).toBeGreaterThan(100);
  expect(both).toBe(0);
}, 900_000);

it('a tug that leaves by a port that looks at whoever waits goes past them', () => {
  const [host, mine, waits] = [station(), tug(s.defs, 'mine', orbit()), comer('waits', 1200)];
  // (It is there after 460 s; by then the station has taken those behind it with it on its way round. Straight out it would hit them.)
  const turned = quat.fromAxisAngle(v3.normalize(v3.cross(orbit().r, orbit().v)), (460 * v3.len(orbit().v)) / v3.len(orbit().r));
  const [there, own] = [portOf(host, ENDS[0]!), portOf(mine, 'port')];
  const out = v3.fromTuple(portsSeen(host, 0).find((p) => p.key.part === ENDS[0])!.out);
  host.q = quat.fromTo(out, v3.normalize(quat.rotate(turned, v3.sub(waits.r, host.r))));
  dockMerge(host, mine, there.part, own.part, TICK0, snapPose(host, mine, there.part, own.part));
  const sky = new Sky(s, [host, waits]);
  const pilot = sky.auto('mine', { kind: 'dispose' });
  let least = Infinity;
  sky.run(3000, () => (least = Math.min(least, away(sky, 'mine', 'waits'))));
  expect(pilot.end).toEqual({ kind: 'done' });
  expect(least).toBeGreaterThan(100);
}, 900_000);
