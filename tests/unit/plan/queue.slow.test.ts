/**
 * THE PIECES OF A STATION THAT COME TOGETHER, flown on a server's island with nobody at the controls: who has no port yet waits a kilometre
 * behind, nobody comes near anybody on the way, and a piece that is waited for in vain is no loss of the one that waits.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Goal, PlanWorld } from '@/core/contracts/plan';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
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
/** At rest so far behind the station on its orbit, and so far from there. */
function at(vessel: Vessel, behind: number, beside: Vec3 = v3.zero()): Vessel {
  const { r0, v0 } = trailing(makeOrbit('earth', s.defs.bodies['earth']!.mu, orbit().r, orbit().v, 0), behind, 0);
  return Object.assign(vessel, { r: v3.add(r0, beside), v: v3.clone(v0) });
}
/** A tug with a piece. */
const comer = (id: string, behind: number, beside?: Vec3): Vessel => at(tug(s.defs, id, orbit(), `${id}-load`), behind, beside);
/** A ship that could dock, and that nobody flies. */
const idle = (behind: number, beside?: Vec3): Vessel => at(tug(s.defs, 'idle', orbit()), behind, beside);
/** That share of what its thrusters have, and no more. */
function burns(vessel: Vessel, share: number): void {
  for (const p of vessel.parts) p.def.resources?.forEach((r, i) => r.resource === 'RCSProp' && (p.resources[i]! *= share));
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
const PORTS = { one: { port: ENDS[1]! }, two: { port: ENDS[0]! } };
const away = (sky: Sky, a: string, b: string): number => v3.dist(sky.craft(a)!.r, sky.craft(b)!.r);
/** What one at its place for that port would do next, asked at each of the turns until they come round again. */
function turns(sky: Sky, id: string, slot: string): string[] {
  return Array.from({ length: 8 }, () => {
    const end = sky.island.tick + 30 * TICKS_PER_SECOND;
    sky.run(30);
    while (sky.island.tick < end) sky.island.step();
    const answer = sky.plan(id, goal(`${id}-load`, slot));
    return answer.ok ? answer.plan.legs[0]!.say.now : answer.reason;
  });
}
const WAITS = 'Waiting for its turn to dock';
const GOES = 'Closing in';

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
    // (With half of it left and losing some all the time: else it would wait there for days.)
    burns(mine, 0.5);
    let stands = false;
    const sky = new Sky(s, [station(), mine], 'earth', yard(() => ({ one: { port: ENDS[1]! }, two: stands ? { port: ENDS[0]! } : { wait: 'one' } })));
    const pilot = sky.auto('mine', goal('mine-load', 'two'));
    sky.run(12 * 3600, () => burns(mine, 0.999998));
    expect(pilot.end).toEqual({ kind: 'failed', why: '"one" has not come. It keeps what its thrusters have left, to dock or to come home.' });
    // Whoever is asked what is to become of it has the choice.
    expect(sky.plan('mine', { kind: 'dispose' }).ok).toBe(true);
    stands = true;
    expect(sky.plan('mine', goal('mine-load', 'two')).ok).toBe(true);
  }, 900_000);
});

/** Both docked, never both within 900 m of the station, and that far apart at the least. */
function inTurn(sky: Sky): void {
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
}

describe('two that come at once go in one after the other', () => {
  it.each([
    { from: 'afar', behind: [5000, 5000], beside: { x: 150, y: 0, z: 200 }, still: 0 },
    // (They have all but stopped where they wait: the next look is only some seconds later.)
    { from: 'their places', behind: [1000, 1200], beside: v3.zero(), still: 0.4 },
  ])('from $from', ({ behind, beside, still }) => {
    const comers = [comer('first', behind[0]!), comer('second', behind[1]!, beside)];
    for (const v of comers) v.v = v3.addScaled(v.v, v3.normalize(v.v), still);
    inTurn(new Sky(s, [station(), ...comers], 'earth', yard(() => PORTS)));
  }, 900_000);

  it.each([{ does: 'hangs there', is: null }, { does: 'leaves', is: { kind: 'dispose' } as const }])('with a third behind them and a ship on the other side that $does', ({ is }) => {
    const sky = new Sky(s, [station(), comer('first', 1000), comer('second', 1200), comer('third', 1400), idle(-250)], 'earth', yard(() => PORTS));
    if (is) sky.auto('idle', is);
    inTurn(sky);
  }, 900_000);
});

it('a piece that is on its way in when it is looked at anew goes on, as long as no other has set out', () => {
  const said = (...others: Vessel[]): string[] => {
    const mine = comer('mine', 1100);
    mine.v = v3.addScaled(mine.v, v3.normalize(mine.v), 2);
    const sky = new Sky(s, [station(), mine, ...others], 'earth', yard(() => ({ ...PORTS, three: PORTS.two })));
    for (const { crafts } of others) sky.auto(crafts[0]!.craftId, goal('other-load', 'one'));
    const answer = sky.plan('mine', goal('mine-load', 'three'));
    return answer.ok ? answer.plan.legs.map((l) => l.say.now) : [answer.reason];
  };
  expect(said()[0]).toBe(GOES);
  // (Of the other one nobody knows yet what it is about to do.)
  expect(said(comer('other', 500))[0]).toBe('Closing in, to wait behind');
}, 900_000);

describe('a ship near the station that does not dock', () => {
  it.each([
    { does: 'goes as fast as the station', is: () => ({ v: v3.clone(orbit().v) }) },
    { does: 'turns', is: () => ({ w: { x: 0.3 * DEG, y: 0, z: 0 } }) },
  ])('holds nobody up when it $does', ({ is }) => {
    const sky = new Sky(s, [station(), comer('mine', 1000), Object.assign(idle(-300), is())], 'earth', yard(() => PORTS));
    const pilot = sky.auto('mine', goal('mine-load', 'one'));
    sky.run(4500);
    expect(pilot.end, pilot.legs.join(', ')).toEqual({ kind: 'done' });
  }, 900_000);

  it('holds them up no longer than it takes to dock when it gets nowhere', () => {
    for (const [minutes, says] of [[20, [WAITS]], [120, [GOES, WAITS]]] as const) {
      const sky: Sky = new Sky(s, [station(), comer('mine', 1000), idle(-300)], 'earth', { ...yard(() => PORTS), around: () => [{ craft: 'idle', errand: { to: 'station', docks: true, since: sky.island.tick - minutes * 60 * TICKS_PER_SECOND } }] });
      expect([...new Set(turns(sky, 'mine', 'one'))].sort()).toEqual(says);
    }
  }, 900_000);
});

it('whoever brings a ship onto a port by hand is waited for', () => {
  for (const [comes, says] of [[0.3, [WAITS]], [0, [GOES, WAITS]]] as const) {
    const host = station();
    const [ship, port] = [idle(0), portsSeen(host, 0).find((p) => p.key.part === ENDS[0])!];
    const out = quat.rotate(host.q, v3.fromTuple(port.out));
    Object.assign(ship, { q: quat.fromTo(v3.fromTuple(portsSeen(ship, 0)[0]!.out), v3.neg(out)), r: v3.addScaled(host.r, out, 120), v: v3.addScaled(orbit().v, out, -comes) });
    const sky = new Sky(s, [host, comer('mine', 1000), ship], 'earth', yard(() => PORTS));
    expect([...new Set(turns(sky, 'mine', 'one'))].sort()).toEqual(says);
  }
}, 900_000);

it('a piece that could soon not dock any more waits for its turn, and for nobody beyond that', () => {
  for (const [left, says] of [[1, [WAITS]], [0.35, [GOES, WAITS]]] as const) {
    const [first, mine] = [comer('first', 1000), comer('mine', 1200)];
    burns(mine, left);
    const sky = new Sky(s, [station(), first, mine], 'earth', yard(() => PORTS));
    const pilot = sky.auto('first', goal('first-load', 'one'));
    while (pilot.record.leg?.say !== GOES) sky.run(10);
    expect([...new Set(turns(sky, 'mine', 'two'))].sort()).toEqual(says);
  }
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

/** kg its thrusters have. */
const rcsOf = (vessel: Vessel): number => vessel.parts.reduce((sum, p) => sum + (p.def.resources ?? []).reduce((kg, r, i) => kg + (r.resource === 'RCSProp' ? p.resources[i]! : 0), 0), 0);

it('a tug that leaves while a piece comes in lets that go by, and does not follow it about until its thrusters are dry', () => {
  const [host, mine, comes] = [station(), tug(s.defs, 'mine', orbit()), comer('comes', 4800)];
  const [there, own] = [portOf(host, ENDS[0]!), portOf(mine, 'port')];
  // (By a port that looks back along the orbit as it lies 770 s later: it is 2 km out then, and the other one is just there.)
  const turned = quat.fromAxisAngle(v3.normalize(v3.cross(orbit().r, orbit().v)), (770 * v3.len(orbit().v)) / v3.len(orbit().r));
  host.q = quat.fromTo(v3.fromTuple(portsSeen(host, 0).find((p) => p.key.part === ENDS[0])!.out), v3.normalize(quat.rotate(turned, v3.sub(comes.r, host.r))));
  const had = rcsOf(mine);
  dockMerge(host, mine, there.part, own.part, TICK0, snapPose(host, mine, there.part, own.part));
  const sky = new Sky(s, [host, comes], 'earth', yard(() => PORTS));
  sky.auto('comes', goal('comes-load', 'one'));
  const pilot = sky.auto('mine', { kind: 'dispose' });
  let least = Infinity;
  while (pilot.end === null && sky.island.tick < TICK0 + 4000 * TICKS_PER_SECOND) sky.run(1, () => (least = Math.min(least, away(sky, 'mine', 'comes'))));
  expect(pilot.end, pilot.legs.join(', ')).toEqual({ kind: 'done' });
  expect(least).toBeGreaterThan(100);
  // (Away from a station with nobody near it takes 20.)
  expect(had - rcsOf(sky.vessel('mine')!)).toBeLessThan(35);
}, 900_000);

it('a tug on its own gets out of the way of whoever flies at it, and waits for whoever flies past', () => {
  const first = (beside: number): string => {
    const other = idle(2900, v3.scale(v3.normalize(v3.cross(orbit().r, orbit().v)), beside));
    other.v = v3.addScaled(other.v, v3.normalize(other.v), 8);
    const sky: Sky = new Sky(s, [station(), at(tug(s.defs, 'mine', orbit()), 2500), other], 'earth', { ...yard(() => PORTS), around: () => [{ craft: 'idle', errand: { to: 'station', docks: true, since: sky.island.tick } }] });
    const answer = sky.plan('mine', { kind: 'dispose' });
    return answer.ok ? answer.plan.legs[0]!.kind : answer.reason;
  };
  expect(first(0)).toBe('clear-off');
  expect(first(400)).toBe('wait-for');
});

it('a piece that has just left its stage behind, ahead of everybody, is asked for one way to the port and not for two', () => {
  const asks = (...others: Vessel[]): number => {
    const sky = new Sky(s, [station(), comer('mine', 5000), ...others], 'earth', yard(() => PORTS));
    sky.ahead = 24 * 3600 * TICKS_PER_SECOND;
    for (const { vessel } of sky.island.members) if (vessel.id !== sky.vessel('station')!.id) vessel.v = v3.addScaled(vessel.v, v3.normalize(vessel.v), 0.3);
    const answer = sky.plan('mine', goal('mine-load', 'one'));
    if (!answer.ok) throw new Error(answer.reason);
    return answer.plan.legs.reduce((sum, leg) => sum + Object.values(leg.need.kg).reduce((a, b) => a + b, 0), 0);
  };
  expect(asks(idle(5000, { x: 0, y: 0, z: 25 }))).toBeLessThan(1.1 * asks());
}, 900_000);
