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
    const mine = comer('mine', 1200);
    const burns = (share: number): void => {
      for (const p of mine.parts) p.def.resources?.forEach((r, i) => r.resource === 'RCSProp' && (p.resources[i]! *= share));
    };
    // (With half of it left and losing some all the time: else it would wait there for days.)
    burns(0.5);
    let stands = false;
    const sky = new Sky(s, [station(), mine], 'earth', yard(() => ({ one: { port: ENDS[1]! }, two: stands ? { port: ENDS[0]! } : { wait: 'one' } })));
    const pilot = sky.auto('mine', goal('mine-load', 'two'));
    sky.run(12 * 3600, () => burns(0.999998));
    expect(pilot.end).toEqual({ kind: 'failed', why: '"one" has not come. It keeps what its thrusters have left, to dock or to come home.' });
    // Whoever is asked what is to become of it has the choice.
    expect(sky.plan('mine', { kind: 'dispose' }).ok).toBe(true);
    stands = true;
    expect(sky.plan('mine', goal('mine-load', 'two')).ok).toBe(true);
  }, 900_000);
});

it.each([
  { from: 'afar', behind: [5000, 5000], beside: { x: 150, y: 0, z: 200 }, still: 0 },
  // (They have all but stopped where they wait: the next look is only some seconds later.)
  { from: 'their places', behind: [1000, 1200], beside: v3.zero(), still: 0.4 },
])('two that come at once from $from go in one after the other', ({ behind, beside, still }) => {
  const [first, second] = [comer('first', behind[0]!), comer('second', behind[1]!, beside)];
  for (const v of [first, second]) v.v = v3.addScaled(v.v, v3.normalize(v.v), still);
  const sky = new Sky(s, [station(), first, second], 'earth', yard(() => ({ one: { port: ENDS[1]! }, two: { port: ENDS[0]! } })));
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
