/**
 * THE LAST KILOMETRES, flown on a server's island with nobody at the controls: onto any port from any side, with a load in front, and
 * away again for good. What an operator would check: it docks or says why, it comes near by the way in before the port and no other,
 * and it never takes itself down with somebody aboard.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Goal } from '@/core/contracts/plan';
import { Prng } from '@/core/math/hash';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { apsidesOf } from '@/plan/body';
import { outside, keepOut } from '@/plan/laws/approach';
import { trailing } from '@/plan/laws/meet';
import { makeOrbit } from '@/sim/orbit';
import type { Vessel } from '@/sim/vessel';
import { arm } from '../docking/dockScenes';
import { craft, FERRY, lowOrbit, STATION } from '../docking/scenes';
import { input, loadLibrary, PILOT, type Setup, setup } from '../sim-island/helpers';
import { Sky, tug, withTug } from './sky';

const HEIGHT = 400e3;
const SIDES = ['sc-c-port-1', 'sc-c-port-2', 'sc-c-port-3', 'sc-c-port-4'];
const ENDS = ['sc-fwd-port', 'sc-aft-port'];

let s: Setup;
beforeAll(async () => {
  s = setup(withTug(await loadLibrary()));
});

const dice = (seed: number) => {
  const d = new Prng(seed);
  const next = (): number => d.next();
  const way = (): Vec3 => {
    for (;;) {
      const p = { x: 2 * next() - 1, y: 2 * next() - 1, z: 2 * next() - 1 };
      if (v3.len(p) < 1 && v3.len(p) > 0.1) return v3.normalize(p);
    }
  };
  return { next, way, turn: (): Quat => quat.fromAxisAngle(way(), Math.PI * next()) };
};

const onto = (part: string, own: { craft: string; part: string } | null = null): Goal => ({ kind: 'dock', with: { kind: 'port', key: { craft: 'station', part } }, ...(own && { own }) });
const station = (ports: readonly string[], q: Quat = quat.identity()): Vessel => {
  const v = craft(s.defs, STATION, 'station', lowOrbit(s.defs, 'earth', HEIGHT), v3.zero(), v3.zero(), q);
  for (const port of ports) arm(v, port);
  return v;
};
const put = (v: Vessel, offset: Vec3, dv: Vec3 = v3.zero(), q: Quat = quat.identity()): Vessel => {
  const orbit = lowOrbit(s.defs, 'earth', HEIGHT);
  return Object.assign(v, { r: v3.add(orbit.r, offset), v: v3.add(orbit.v, dv), q });
};
const ferry = (): Vessel => craft(s.defs, FERRY, 'mine', lowOrbit(s.defs, 'earth', HEIGHT), v3.zero());
/** Heavy ones of the fleet, as they are when all below them has gone: one has little for its thrusters, both are slow to push. */
const heavy = (kind: 'egret' | 'pelican'): Vessel => craft(s.defs, HEAVY[kind][0], 'mine', lowOrbit(s.defs, 'earth', HEIGHT), v3.zero(), v3.zero(), quat.identity(), HEAVY[kind][1]);
const HEAVY = { egret: ['meridian-egret', 5], pelican: ['solstice-pelican', 4] } as const;
const carrier = (load: string | null = null): Vessel => tug(s.defs, 'mine', lowOrbit(s.defs, 'earth', HEIGHT), load);

type Kind = 'ferry' | 'tug' | 'laden' | 'egret' | 'pelican';
/** The port of its own by which it is judged; null: whichever it takes. */
const OWN: Readonly<Record<Kind, readonly [craft: string, part: string | null]>> = { ferry: ['mine', 'sc-port'], tug: ['mine', 'port'], laden: ['load', 'b'], egret: ['mine', null], pelican: ['mine', null] };
/** By turns: one in eight brings 13 t in front of it. */
const KINDS: readonly Kind[] = ['ferry', 'tug', 'egret', 'tug', 'ferry', 'pelican', 'ferry', 'laden'];
/** deg/s: as fast as the ports of each may turn, and its thrusters can follow. */
const SPINS: Readonly<Record<Kind, number>> = { ferry: 0.55, tug: 0.28, laden: 0.24, egret: 0.3, pelican: 0.35 };

interface Start {
  /** 5 km behind the station on its orbit, at rest there. */
  behind?: true;
  /** Of the station, deg/s about an axis across its long one. */
  spin?: number;
}

/** One flight from a random place within 5 km. Null: it is docked, and came near by the way in alone; else what was wrong. */
function flight(seed: number, kind: Kind, { behind, spin }: Start = {}): string | null {
  const d = dice(seed);
  const ports = kind === 'tug' || kind === 'laden' ? ENDS : SIDES;
  const port = ports[Math.floor(d.next() * ports.length)]!;
  const host = station([port], d.turn());
  if (spin !== undefined) host.w = v3.scale(v3.normalize({ x: d.next() - 0.5, y: 0, z: d.next() - 0.5 }), spin * DEG);
  else if (seed % 3 === 0) host.w = v3.scale(d.way(), SPINS[kind] * DEG * d.next());
  const mine = put(kind === 'ferry' ? ferry() : kind === 'egret' || kind === 'pelican' ? heavy(kind) : carrier(kind === 'laden' ? 'load' : null), v3.scale(d.way(), seed % 4 === 1 ? 30 + 200 * d.next() : 60 + 4900 * d.next()), v3.scale(d.way(), 4 * d.next()), d.turn());
  if (behind) {
    const { r0, v0 } = trailing(makeOrbit('earth', s.defs.bodies['earth']!.mu, host.r, host.v, 0), 5000, 0);
    Object.assign(mine, { r: v3.clone(r0), v: v3.clone(v0) });
  }
  mine.w = v3.scale(d.way(), 0.5 * DEG * d.next());
  const sky = new Sky(s, [host, mine]);
  const [bearer, part] = OWN[kind];
  const pilot = sky.auto('mine', onto(port, kind === 'laden' ? { craft: bearer, part: part! } : null));
  let [clear, wrong]: [boolean, string | null] = [false, null];
  sky.run(4000, () => {
    if (wrong !== null || sky.vessel('mine') === sky.vessel('station')) return;
    const [own, other] = [sky.craft('mine')!, sky.craft('station')!];
    const away = v3.dist(own.r, other.r);
    // (One that begins inside, or flying in, has to come out first.)
    clear ||= away >= outside(other, pilot.caps.size);
    if (!clear || away >= keepOut(other, pilot.caps.size)) return;
    const mouth = other.ports.find((p) => p.key.part === port)!;
    const out = quat.rotate(other.q, v3.fromTuple(mouth.out));
    const [{ gap, beside }] = sky.craft(bearer)!.ports.filter((p) => part === null || p.key.part === part).map((face) => {
      const off = v3.sub(v3.add(own.r, quat.rotate(own.q, v3.fromTuple(face.at))), v3.add(other.r, quat.rotate(other.q, v3.fromTuple(mouth.at))));
      const gap = v3.dot(off, out);
      return { gap, beside: v3.len(v3.addScaled(off, out, -gap)) };
    }).sort((a, b) => a.beside - b.beside) as [{ gap: number; beside: number }];
    if (gap < -0.2 || beside > Math.max(0.6, gap / 8)) wrong = `came within ${away.toFixed(0)} m, ${beside.toFixed(1)} m beside the way in, ${gap.toFixed(1)} m before the port`;
  });
  if (wrong !== null) return wrong;
  const { end } = pilot;
  if (end?.kind !== 'done') return `ended ${JSON.stringify(end)} in ${pilot.legs.join(', ')}`;
  const { peer } = sky.craft('station')!.ports.find((p) => p.key.part === port)!;
  return peer?.craft === bearer && (part === null || peer.part === part) ? null : 'said it was docked and was not';
}

describe('from anywhere within 5 km onto a port', () => {
  it.each([0, 25, 50, 75, 100, 125, 150, 175])('docks, and never comes near but by the way in: flights %i and 24 more', (from) => {
    const wrong: string[] = [];
    for (let seed = from; seed < from + 25; seed++) {
      const kind = KINDS[seed % KINDS.length]!;
      const what = flight(seed, kind);
      if (what !== null) wrong.push(`${seed} ${kind}: ${what}`);
    }
    expect(wrong).toEqual([]);
  }, 900_000);

  it.each(['ferry', 'egret', 'pelican', 'laden'] as const)('from where the engines leave it, 5 km behind, the %s docks as well', (kind) => {
    expect(flight(1, kind, { behind: true })).toBeNull();
  }, 900_000);

  it.each([['tug', 0.2], ['tug', 0.28], ['ferry', 0.4], ['ferry', 0.5], ['pelican', 0.35]] as const)('a %s goes round with a station that turns end over end at %f deg/s', (kind, spin) => {
    expect([1, 2].map((seed) => flight(seed, kind, { spin }))).toEqual([null, null]);
  }, 900_000);
});

describe('what stands in the way is said before anything moves', () => {
  const refusal = (sky: Sky, goal: Goal): string => {
    const answer = sky.plan('mine', goal);
    return answer.ok ? 'a plan' : answer.reason;
  };
  const at = { x: 0, y: 0, z: 400 };

  it('a closed port, a port that does not fit, one that is taken, and a ship that turns too fast', () => {
    expect(refusal(new Sky(s, [station([]), put(ferry(), at)]), onto(SIDES[0]!))).toMatch(/closed/);
    expect(refusal(new Sky(s, [station(ENDS), put(ferry(), at)]), onto(ENDS[0]!))).toMatch(/type H.*type C/);
    const spinning = station(SIDES);
    spinning.w = { x: 0, y: 2 * DEG, z: 0 };
    expect(refusal(new Sky(s, [spinning, put(ferry(), at)]), onto(SIDES[0]!))).toMatch(/turns too fast/);
    const taken = tug(s.defs, 'station', lowOrbit(s.defs, 'earth', HEIGHT), 'guest');
    expect(refusal(new Sky(s, [taken, put(carrier(), at)]), onto('port'))).toMatch(/taken/);
  });
});

it('a port it is pushed away from again and again is given up, with the reason, while it still has something for its thrusters', () => {
  const sky = new Sky(s, [station(SIDES), put(ferry(), { x: 200, y: 0, z: 60 })]);
  const pilot = sky.auto('mine', onto(SIDES[0]!));
  let shoved = -Infinity;
  sky.run(9000, () => {
    const mine = sky.vessel('mine')!;
    if (pilot.record.leg?.kind !== 'dock' || sky.island.tick - shoved < 600) return;
    const [own, other] = [sky.craft('mine')!, sky.craft('station')!];
    const port = other.ports.find((p) => p.key.part === SIDES[0])!;
    const face = own.ports.find((p) => p.key.part === 'sc-port')!;
    const off = v3.sub(v3.add(own.r, quat.rotate(own.q, v3.fromTuple(face.at))), v3.add(other.r, quat.rotate(other.q, v3.fromTuple(port.at))));
    const out = quat.rotate(other.q, v3.fromTuple(port.out));
    if (v3.dot(off, out) > 2) return;
    mine.v = v3.addScaled(mine.v, v3.anyOrthogonal(out), 0.2);
    shoved = sky.island.tick;
  });
  expect(pilot.end).toEqual({ kind: 'failed', why: 'The two ports do not catch.' });
  expect(sky.state('mine').resources['RCSProp']).toBeGreaterThan(100);
}, 900_000);

describe('to another ship', () => {
  it('from another orbit in another plane it comes up behind, closes in, and stays beside it at rest', () => {
    const mine = ferry();
    const { mu, radius } = s.defs.bodies['earth']!;
    const r = radius + 330e3;
    const [phase, tilt] = [-0.3, 0.004];
    mine.r = { x: r * Math.cos(phase), y: r * Math.sin(phase), z: 0 };
    mine.v = v3.scale(v3.normalize({ x: -Math.sin(phase), y: Math.cos(phase), z: tilt }), Math.sqrt(mu / r));
    const sky = new Sky(s, [station([]), mine]);
    const pilot = sky.auto('mine', { kind: 'meet', with: 'station', distance: 100 });
    sky.run(40_000);
    expect(pilot.end, pilot.legs.join(', ')).toEqual({ kind: 'done' });
    const [own, other] = [sky.craft('mine')!, sky.craft('station')!];
    expect(v3.dist(own.r, other.r)).toBeLessThan(200);
    expect(v3.dist(own.v, other.v)).toBeLessThan(0.25);
    expect(sky.vessel('mine')).not.toBe(sky.vessel('station'));
  }, 900_000);

  it('ahead of everybody it waits behind on the same orbit, goes back to their time from there, and only then docks', () => {
    const sky = new Sky(s, [station(SIDES), put(ferry(), { x: 2500, y: -900, z: 400 })]);
    sky.ahead = 3600 * 120;
    const pilot = sky.auto('mine', onto(SIDES[2]!));
    let from: { away: number; apart: number } | null = null;
    sky.run(9000, () => {
      if (sky.ahead > 0 || from !== null) return;
      // (An hour back on its own orbit it is still as far behind.)
      const [own, other] = [sky.craft('mine', sky.island.tick - 3600 * 120)!, sky.craft('station', sky.island.tick - 3600 * 120)!];
      from = { away: v3.dist(own.r, other.r), apart: Math.abs(v3.len(own.r) - v3.len(other.r)) };
    });
    expect(pilot.end, pilot.legs.join(', ')).toEqual({ kind: 'done' });
    expect(pilot.legs.slice(0, 3)).toEqual(['close-in', 'home', 'close-in']);
    expect(from!.away).toBeGreaterThan(4500);
    expect(from!.away).toBeLessThan(5500);
    expect(from!.apart).toBeLessThan(200);
  }, 900_000);

  it('leaves the stage behind that brought it up, when it cannot dock with that on, and keeps clear of it', () => {
    const mine = put(craft(s.defs, FERRY, 'mine', lowOrbit(s.defs, 'earth', HEIGHT), v3.zero(), v3.zero(), quat.identity(), 3), { x: 1500, y: 800, z: 0 });
    const sky = new Sky(s, [station(SIDES), mine]);
    const before = sky.state('mine').kg;
    const pilot = sky.auto('mine', onto(SIDES[0]!));
    let least = Infinity;
    sky.run(6000, () => (least = Math.min(least, sky.vessel('mine')!.parts.length)));
    expect(pilot.end, pilot.legs.join(', ')).toEqual({ kind: 'done' });
    const parts = craft(s.defs, FERRY, 'other', lowOrbit(s.defs, 'earth', HEIGHT), v3.zero()).parts.length;
    expect(least).toBe(parts);
    expect(sky.state('mine').apart!.kg).toBeLessThan(before / 4);
  }, 900_000);

  it('waits behind a ship whose port is promised to somebody else, and goes in once it is free', () => {
    let free = false;
    const sky = new Sky(s, [station(SIDES), put(ferry(), { x: 300, y: -600, z: 0 })], 'earth', { free: () => free });
    const pilot = sky.auto('mine', onto(SIDES[1]!));
    sky.run(3600);
    const [own, other] = [sky.craft('mine')!, sky.craft('station')!];
    expect(pilot.end).toBeNull();
    expect(pilot.legs.at(-1)).toBe('wait-for');
    expect(v3.dist(own.r, other.r)).toBeGreaterThan(900);
    expect(v3.dist(own.r, other.r)).toBeLessThan(3000);
    free = true;
    sky.run(4000);
    expect(pilot.end).toEqual({ kind: 'done' });
    expect(sky.vessel('mine')).toBe(sky.vessel('station'));
  }, 900_000);
});

describe('a slot of a plan in orbit', () => {
  const goal: Goal = { kind: 'place', craft: 'load', slot: { kind: 'slot', settlement: 'yard', slot: 'one' }, join: true };
  const place = { frame: { kind: 'orbit', body: 'earth' }, p: v3.zero(), v: v3.zero(), up: v3.unitZ(), heading: null, strip: null, moving: true } as const;

  it('with a port: the piece it carries is docked there by the port of the plan', () => {
    const sky = new Sky(s, [station(ENDS), put(carrier('load'), { x: 700, y: -500, z: 200 })], 'earth', {
      resolve: () => ({ ...place, slot: { by: null, dock: { host: { craft: 'station', part: ENDS[0]! }, own: 'b' }, orbit: null } }),
    });
    const pilot = sky.auto('mine', goal);
    sky.run(4000);
    expect(pilot.end, pilot.legs.join(', ')).toEqual({ kind: 'done' });
    expect(sky.craft('load')!.ports.find((p) => p.key.part === 'b')!.peer).toEqual({ craft: 'station', part: ENDS[0] });
  }, 900_000);

  it('a piece held by the very port it is to dock with is refused before anything moves', () => {
    const sky = new Sky(s, [station(ENDS), put(carrier('load'), { x: 700, y: -500, z: 200 })], 'earth', {
      resolve: () => ({ ...place, slot: { by: null, dock: { host: { craft: 'station', part: ENDS[0]! }, own: 'a' }, orbit: null } }),
    });
    expect(sky.plan('mine', goal)).toMatchObject({ ok: false, reason: 'It holds what it brings by the port that is to dock.' });
  });

  it('without one: it is flown to the orbit of the plan, and its books are asked to enter it', () => {
    let by: string | null = null;
    const altitude = HEIGHT + 40e3;
    const sky = new Sky(s, [carrier('load')]);
    // (The orbit it is in leans against the equator of the body.)
    const own = sky.state('mine');
    const pole = quat.rotate(s.system.orientation('earth', own.tick / 120), v3.unitZ());
    const incl = v3.angle(v3.cross(own.r, own.v), pole);
    Object.assign(sky.world, { resolve: () => ({ ...place, slot: { by, dock: null, orbit: { altitude, incl } } }) });
    sky.books = ({ op }) => {
      by = op.craft;
      return null;
    };
    const pilot = sky.auto('mine', goal);
    sky.run(20_000);
    expect(pilot.end, pilot.legs.join(', ')).toEqual({ kind: 'done' });
    expect(pilot.asked).toEqual([{ settlement: 'yard', op: { op: 'fill', slot: 'one', craft: 'load' } }]);
    const { pe, ap } = apsidesOf(sky.state('mine'), s.system.body('earth'));
    expect(Math.max(Math.abs(pe - altitude), Math.abs(ap - altitude))).toBeLessThan(5e3);
    expect(sky.vessel('load')).toBe(sky.vessel('mine'));
  }, 900_000);

  it('what its books have against it is what the player is told', () => {
    const sky = new Sky(s, [carrier('load')]);
    const own = sky.state('mine');
    const incl = v3.angle(v3.cross(own.r, own.v), quat.rotate(s.system.orientation('earth', own.tick / 120), v3.unitZ()));
    Object.assign(sky.world, { resolve: () => ({ ...place, slot: { by: null, dock: null, orbit: { altitude: HEIGHT, incl } } }) });
    sky.books = () => 'The load does not fit this place.';
    const pilot = sky.auto('mine', goal);
    sky.run(200);
    expect(pilot.end).toEqual({ kind: 'failed', why: 'The load does not fit this place.' });
    expect(pilot.asked).toHaveLength(1);
  });

  it('high up it is brought as near to the orbit of the plan as the books ask', () => {
    const altitude = 1000e3;
    for (const off of [-9e3, -4.5e3, 4.5e3, 7e3]) {
      const mine = tug(s.defs, 'mine', lowOrbit(s.defs, 'earth', altitude + off), 'load');
      const sky = new Sky(s, [mine]);
      const own = sky.state('mine');
      const incl = v3.angle(v3.cross(own.r, own.v), quat.rotate(s.system.orientation('earth', own.tick / 120), v3.unitZ()));
      Object.assign(sky.world, { resolve: () => ({ ...place, slot: { by: null, dock: null, orbit: { altitude, incl } } }) });
      const answer = sky.plan('mine', goal);
      expect(answer.ok && answer.plan.legs.at(-1)!.kind, `${off} m off`).toBe('configure');
      expect(answer.ok && answer.plan.legs.some((l) => l.kind === 'burn'), `${off} m off`).toBe(Math.abs(off) > 5e3);
    }
  });
});

describe('a tug whose piece weighs about as much as itself', () => {
  let was: Setup;
  beforeAll(async () => {
    was = s;
    s = setup(withTug(await loadLibrary(), 4_000));
  });
  afterAll(() => void (s = was));

  // (Turning pushes it sideways: whoever turns after his own push goes round until the thrusters are dry.)
  it.each([7, 8, 9, 12, 21])('turns to its way and no more than about once round on it, and docks (%i)', (seed) => {
    const d = dice(seed);
    const host = station([ENDS[0]!], d.turn());
    const mine = put(carrier('load'), v3.scale(d.way(), 1200 + 1200 * d.next()), v3.scale(d.way(), 0.3 * d.next()), d.turn());
    const sky = new Sky(s, [host, mine]);
    const pilot = sky.auto('mine', onto(ENDS[0]!, { craft: 'load', part: 'b' }));
    let turned = 0;
    sky.run(4000, () => (turned += pilot.record.leg?.kind === 'close-in' ? v3.len(sky.craft('mine')!.w) * (4 / 120) : 0));
    expect(pilot.end, pilot.legs.join(', ')).toEqual({ kind: 'done' });
    expect(turned / DEG).toBeLessThan(500);
  }, 900_000);
});

describe('out of the way for good', () => {
  it('an empty tug lets go of the station, backs away and burns up; the station keeps its orbit', () => {
    const sky = new Sky(s, [station([ENDS[0]!]), put(carrier(), { x: 0, y: 200, z: 0 })]);
    const there = sky.auto('mine', onto(ENDS[0]!));
    sky.run(4000);
    expect(there.end).toEqual({ kind: 'done' });
    const before = apsidesOf(sky.state('station'), s.system.body('earth')).pe;
    const pilot = sky.auto('mine', { kind: 'dispose' });
    let closest = Infinity;
    sky.run(20_000, () => {
      // (Its engine is lit with nobody near.)
      const own = sky.vessel('mine');
      if (own !== undefined && own !== sky.vessel('station') && own.thrust > 10e3) closest = Math.min(closest, v3.dist(sky.craft('mine')!.r, sky.craft('station')!.r));
    });
    expect(pilot.end, pilot.legs.join(', ')).toEqual({ kind: 'done' });
    expect(closest).toBeGreaterThan(1900);
    const { atmosphere } = s.defs.bodies['earth']!;
    expect(apsidesOf(sky.state('mine'), s.system.body('earth')).pe).toBeLessThan(0.6 * atmosphere!.simTop);
    expect(apsidesOf(sky.state('station'), s.system.body('earth')).pe).toBeGreaterThan(before - 2e3);
    for (let i = 0; i < 4000 * 120 && sky.vessel('mine') !== undefined; i++) sky.island.step();
    expect(sky.vessel('mine')?.parts.length ?? 0).toBeLessThan(8);
  }, 900_000);

  it('with somebody aboard it refuses', () => {
    const alone = new Sky(s, [put(ferry(), v3.zero())]);
    expect(alone.plan('mine', { kind: 'dispose' }).ok).toBe(true);
    alone.island.applyInput(input(alone.island.tick, { kind: 'seat', vesselId: alone.vessel('mine')!.id, aboard: true }, PILOT));
    expect(alone.plan('mine', { kind: 'dispose' })).toMatchObject({ ok: false, reason: 'Somebody is aboard.' });
  });

  it('with too little left to come down it says so, and offers an orbit out of the way', () => {
    const mine = put(carrier(), v3.zero());
    for (const part of mine.parts) part.resources = part.resources.map((kg, k) => (part.def.resources![k]!.resource === 'RCSProp' ? kg : 0.01 * kg));
    const sky = new Sky(s, [mine]);
    const answer = sky.plan('mine', { kind: 'dispose' });
    expect(answer).toMatchObject({ ok: false, reason: 'It has too little left to burn to come down.' });
    const { pe } = apsidesOf(sky.state('mine'), s.system.body('earth'));
    expect(answer.ok ? null : answer.instead).toMatchObject({ kind: 'orbit', body: 'earth' });
    expect(!answer.ok && answer.instead?.kind === 'orbit' && Math.round((pe - answer.instead.pe) / 1000)).toBe(20);
  });

  it('where there is no air it falls on empty ground, and nowhere near what somebody has built', () => {
    const { mu, radius } = s.defs.bodies['moon']!;
    const r = radius + 100e3;
    const v = tug(s.defs, 'mine', { r: { x: r, y: 0, z: 0 }, v: { x: 0, y: Math.sqrt(mu / r), z: 0 } });
    const sky = new Sky(s, [v], 'moon', { empty: (_b, _lat, lon) => lon > 0 && lon < 1 });
    const answer = sky.plan('mine', { kind: 'dispose' });
    expect(answer.ok && answer.plan.legs.map((l) => l.kind)).toEqual(['coast', 'burn']);
    Object.assign(sky.world, { empty: () => false });
    expect(sky.plan('mine', { kind: 'dispose' })).toMatchObject({ ok: false, reason: expect.stringMatching(/near something/) as string });
  });
});
