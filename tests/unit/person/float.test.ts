/** Without weight and in the water: drifting, hands, a pack, a line, magnets, swimming, and being fetched. */
import { beforeAll, describe, expect, it } from 'vitest';
import { Oneself } from '@/client/net/oneself';
import type { FrameRef, Motion, Pose } from '@/core/contracts/frames';
import type { SurfaceDef } from '@/core/contracts/defs';
import type { Person, PersonRules, SuitDef } from '@/core/contracts/person';
import type { SimSnapshot } from '@/core/contracts/sim';
import { personRulesOf } from '@/core/defs/controls';
import { fakeFrames } from '@/core/fakes/frames';
import { fakeSupport, still, type FakeBox } from '@/core/fakes/support';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { controlProfiles } from '@/sim/control/stations';
import { BodyFrames, decodeIsland, type Island } from '@/sim/island';
import type { Homes } from '@/sim/world/homes';
import { eyeOf, goAfloat } from '@/sim/person/afloat';
import { encodePerson } from '@/sim/person/codec';
import { placeIn } from '@/sim/person/frames';
import { facing } from '@/sim/person/heading';
import { stepPerson } from '@/sim/person/step';
import type { BodyInput, PersonEvents, PersonWorld } from '@/sim/person/stride';
import { holdHere } from '@/sim/support/hold';
import { assembleVessel, seededCraftIds, type Vessel } from '@/sim/vessel';
import { flatTerrain } from '../session/fixtures';
import { input, islandAt, loadLibrary, orbiter, setup, TICK0, type Setup } from '../sim-island/helpers';

const DT = 1 / 30;
const DEG = Math.PI / 180;
const HALL: FrameRef = { kind: 'body', body: 'rock' };
const SPACE: FrameRef = { kind: 'orbit', body: 'rock' };
const SHIP: FrameRef = { kind: 'part', craft: 'ship', part: 'hull' };
const IDLE: BodyInput = { moveX: 0, moveY: 0, moveZ: 0, roll: 0, turn: 0, tilt: 0, jump: false, run: false, duck: false, grip: false, stop: false };

let s: Setup;
let RULES: PersonRules;
let SUIT: SuitDef;
beforeAll(async () => {
  const defs = await loadLibrary();
  RULES = personRulesOf(defs)!;
  s = setup(defs);
  s.deps = { ...s.deps, rules: { ...s.deps.rules, person: RULES } };
  SUIT = Object.values(defs.gear!).find((g): g is SuitDef => g.kind === 'suit' && g.pack > 0)!;
});

const newPerson = (p: Partial<Person> = {}): Person => ({
  id: 'p', account: 'a', frame: SHIP, mode: 'stand', p: v3.zero(), v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
  timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up: v3.unitZ(), hold: null,
  body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [], ...p,
});
const suited = (): Person['body'] => ({ ...newPerson().body, suit: SUIT.id, pack: SUIT.pack });

const surface = (magnetic: boolean): SurfaceDef => ({ id: '', name: '', friction: 0.8, rollingResistance: 0, look: 'natural', frictionWet: 0.4, slide: 1, sound: '', dust: null, magnetic });
interface Scene extends PersonWorld {
  frames: PersonWorld['frames'] & { t: number };
}
const slab = (at: [number, number, number], half: [number, number, number], surf = 0): FakeBox => ({ frame: SHIP, at: v3.fromTuple(at), half: v3.fromTuple(half), surface: surf });

/** A cabin of 6 by 4 by 3 m, its floor at 0, open to nothing. */
const CABIN = [slab([0, 0, -0.1], [3.2, 2.2, 0.1]), slab([0, 0, 3.1], [3.2, 2.2, 0.1]), slab([-3.1, 0, 1.5], [0.1, 2.2, 1.7]), slab([3.1, 0, 1.5], [0.1, 2.2, 1.7]), slab([0, -2.1, 1.5], [3.2, 0.1, 1.7]), slab([0, 2.1, 1.5], [3.2, 0.1, 1.7])];
const inCabin = (p: Vec3): boolean => Math.abs(p.x) < 3 && Math.abs(p.y) < 2 && p.z > 0 && p.z < 3;

/** A ship far from any ground, going its way by a formula of time. */
function ship(at: (t: number) => Pose, boxes: FakeBox[] = CABIN, half = v3.new(3.2, 2.2, 3.2)): Scene {
  const frames = fakeFrames([still(HALL), still(SPACE), { ref: SHIP, at }]);
  const support = fakeSupport(frames, boxes, null);
  const outside = (ref: FrameRef, p: Vec3): number => {
    const x = ref.kind === 'part' ? p : quat.rotateInv(frames.at(SHIP, 4)!.r, v3.sub(placeIn(frames.at(ref, 4)!, p), frames.at(SHIP, 4)!.o));
    return Math.hypot(Math.max(0, Math.abs(x.x) - half.x), Math.max(0, Math.abs(x.y) - half.y), Math.max(0, Math.abs(x.z) - half.z));
  };
  return {
    body: 'rock', frames, support,
    // (What the tide leaves some metres from the middle of a ship.)
    gravity: (x) => v3.scale(v3.sub(x, at(frames.t).p), 3e-6),
    surfaces: [surface(false), surface(true)],
    gear: () => SUIT,
    room: (ref, p) => (ref.kind === 'part' && boxes === CABIN && inCabin(p) ? { up: v3.unitZ() } : null),
    thing: () => null,
    others: () => [],
    outside: (ref, p) => (ref.kind === 'part' ? outside(ref, p) : Infinity),
    craftAt: (ref, p, reach = 0) => (outside(ref, p) <= reach ? SHIP : null),
    height: () => ({ ground: Infinity, air: false }),
  };
}
const coasting = (t: number): Pose => ({ p: v3.new(7500 * t, 0, 0), q: quat.identity() });

function run(w: Scene, p: Person, ask: Partial<BodyInput>, t: number, each?: (e: PersonEvents) => void): void {
  for (let i = 0; i < Math.round(t / DT); i++) {
    // (A step looks back 12 sub-steps of the tick that ends now, and ends 4 ahead of its start.)
    w.frames.t += DT - 4 / 480;
    const e = stepPerson(p, { ...IDLE, turn: p.seenTurn, tilt: p.seenTilt, ...ask }, w, RULES, DT);
    w.frames.t += 4 / 480;
    each?.(e);
  }
}

describe('in a ship without thrust', () => {
  /** Thrust of 3 m/s^2 towards the ceiling until `off`, and from `on` one of 3 m/s^2 ahead. */
  const flight = (off: number, on = Infinity) => (t: number): Pose => {
    const a = Math.min(t, off);
    const b = Math.max(0, t - on);
    return { p: v3.new(7500 * t + 1.5 * b * b, 0, 1.5 * a * a + 3 * a * (t - a)), q: quat.identity() };
  };

  it('people stand while it burns, float when it stops, and sleep ten minutes without going anywhere', () => {
    const w = ship(flight(3));
    const p = newPerson({ p: v3.new(1, 0.5, 0) });
    run(w, p, {}, 2.5);
    expect(p.mode).toBe('stand');
    run(w, p, {}, 2.5);
    expect(p.mode).toBe('float');
    expect(p.frame).toEqual(SHIP);
    const at = v3.clone(p.p);
    const looks = facing(p);
    run(w, p, {}, 600, () => expect(v3.dist(p.p, at)).toBeLessThan(0.01));
    expect(v3.angle(facing(p), looks)).toBeLessThan(1e-3);
  });

  it('nothing is seen to jump when the weight goes', () => {
    const w = ship(flight(1));
    const p = newPerson({ p: v3.new(1, 0.5, 0), pitch: -9000 });
    let eye = eyeOf(p, RULES);
    run(w, p, {}, 3, () => {
      expect(v3.dist(eyeOf(p, RULES), eye)).toBeLessThan(0.02);
      eye = eyeOf(p, RULES);
    });
    expect(p.mode).toBe('float');
    // They looked down a quarter of a right angle, and still do.
    expect(facing(p).z).toBeCloseTo(Math.sin((-9000 / 32767) * 90 * DEG), 3);
  });

  it('a burn throws them to the wall that is aft, and there they stand', () => {
    const w = ship(flight(1, 5));
    const p = newPerson({ p: v3.new(1, 0.5, 0) });
    run(w, p, {}, 4);
    expect(p.mode).toBe('float');
    run(w, p, {}, 6);
    expect(p.mode).toBe('stand');
    expect(p.p.x).toBeCloseTo(-3, 2);
    expect(v3.angle(p.up, v3.unitX())).toBeLessThan(0.01);
  });

  it('hands bring them across a cabin the way they look, and a wall is a wall', () => {
    const w = ship(coasting);
    const p = newPerson({ p: v3.new(-2, 0, 0) });
    run(w, p, { turn: 16384 }, 1);
    expect(v3.angle(facing(p), v3.unitX())).toBeLessThan(1e-3);
    run(w, p, { moveY: 1 }, 1.5);
    expect(p.v.x).toBeGreaterThan(0.4);
    run(w, p, { moveY: 1 }, 12, () => expect(inCabin(p.p)).toBe(true));
    expect(p.p.x).toBeCloseTo(3 - RULES.size.afloat, 1);
    run(w, p, { moveY: -1 }, 2);
    run(w, p, {}, 4);
    const at = v3.clone(p.p);
    run(w, p, {}, 5);
    expect(v3.dist(p.p, at)).toBeLessThan(0.01);
  });

  it('the body turns with the look, over its head too, and rolls', () => {
    const w = ship(coasting);
    const p = newPerson({ p: v3.new(0, 0, 0.5) });
    run(w, p, {}, 0.2);
    for (let i = 1; i <= 8; i++) run(w, p, { tilt: 4096 * i }, DT);
    expect(v3.angle(p.up, v3.unitZ()) / DEG).toBeCloseTo(180, 1);
    const looks = facing(p);
    run(w, p, { roll: 1 }, 1.5);
    expect(v3.angle(facing(p), looks) / DEG).toBeLessThan(0.1);
    expect(v3.angle(p.up, v3.unitZ()) / DEG).toBeCloseTo(90, 0);
  });

  it('knocked over without weight nobody is thrown about for ever', () => {
    const w = ship(coasting);
    const p = newPerson({ mode: 'down', p: v3.new(-2, 0, 0.5), v: v3.new(1, 0, 0) });
    run(w, p, {}, 10);
    expect([p.mode, v3.len(p.v) < 0.05]).toEqual(['float', true]);
  });

  it('magnets hold the soles to a steel floor and to no other', () => {
    const walk = (surf: number): Person => {
      const w = ship(coasting, [slab([0, 0, -0.1], [20, 20, 0.1], surf)], v3.new(20, 20, 3));
      const p = newPerson({ body: { ...suited(), boots: true } });
      run(w, p, { moveY: 1 }, 5);
      return p;
    };
    const held = walk(1);
    expect(held.mode).toBe('stand');
    expect(v3.len(held.v)).toBeCloseTo(0.8, 2);
    expect(walk(0).mode).toBe('float');
  });

  it('whoever floats back to a steel hull with magnets on stands on it', () => {
    const w = ship(coasting, [slab([0, 0, -0.1], [20, 20, 0.1], 1)], v3.new(20, 20, 3));
    const p = newPerson({ p: v3.new(0, 0, 2), body: { ...suited(), boots: true } });
    run(w, p, { moveZ: -1 }, 6);
    expect(p.mode).toBe('stand');
    expect(p.p.z).toBeCloseTo(0, 2);
  });
});

describe('outside', () => {
  const HULL = [slab([0, 0, 0], [3.2, 2.2, 3.2])];
  /** Before the hatch at +X, afloat, looking away from the ship. */
  const atTheHatch = (more: Partial<Person> = {}): Person => {
    const p = newPerson({ p: v3.new(4, 0, -0.95), mode: 'air', body: suited(), base: 16384, ...more });
    goAfloat(p);
    return p;
  };
  const HATCH = v3.new(4, 0, 0);

  /** Hands that go to a place of the ship: full stick towards it, let go when it is as near as the way of stopping. */
  function goTo(w: Scene, p: Person, to: Vec3, seconds: number): number {
    for (let t = 0; t < seconds; t += DT) {
      const way = v3.sub(to, p.p);
      const far = v3.len(way);
      if (far < 0.3 && v3.len(p.v) < 0.05) return t;
      const stops = v3.lenSq(p.v) / (2 * SUIT.packAccel) + 0.1;
      const u = far > stops ? quat.rotateInv(p.q!, v3.scale(way, 1 / far)) : v3.zero();
      run(w, p, { moveX: u.x, moveY: u.y, moveZ: u.z }, DT);
    }
    return Infinity;
  }

  it('a pack brings somebody twenty-five metres out and back to the hatch, and a hand let go stands still beside the ship', () => {
    const w = ship(coasting, HULL);
    const p = atTheHatch();
    expect(goTo(w, p, v3.new(29, 0, 0), 90)).toBeLessThan(45);
    expect(p.frame).toEqual(SHIP);
    const out = v3.clone(p.p);
    run(w, p, {}, 60);
    expect(v3.dist(p.p, out)).toBeLessThan(0.1);
    // Turned round to see where they go.
    run(w, p, { turn: p.seenTurn + 16384 }, DT);
    run(w, p, { turn: p.seenTurn + 16384 }, DT);
    expect(goTo(w, p, HATCH, 90)).toBeLessThan(60);
    expect(v3.dist(p.p, HATCH)).toBeLessThan(0.3);
    const spent = SUIT.pack - p.body.pack;
    expect(spent).toBeGreaterThan(3);
    expect(spent).toBeLessThan(SUIT.pack / 2);
  });

  it('forty metres out the line is taut: a pack goes there, and let go they are brought back to where it is slack for nothing', () => {
    const w = ship(coasting, HULL);
    const p = atTheHatch();
    for (let t = 0; t < 90 && p.p.x < 44; t++) run(w, p, { moveY: 1 }, 1);
    expect(p.p.x).toBeGreaterThan(44);
    run(w, p, {}, 5);
    const pack = p.body.pack;
    run(w, p, {}, 60);
    // (Slack again, the pack stops them.)
    expect(pack - p.body.pack).toBeLessThan(1.2);
    expect(p.p.x).toBeLessThan(3.2 + RULES.tether.length);
    expect(v3.len(p.v)).toBeLessThan(0.01);
    expect(goTo(w, p, HATCH, 90)).toBeLessThan(60);
  });

  it('no pack flies off the line', () => {
    const w = ship(coasting, HULL);
    const p = atTheHatch();
    run(w, p, { moveY: 1, run: true }, 200, () => expect(p.frame).toEqual(SHIP));
    expect(p.body.pack).toBe(0);
    run(w, p, {}, 200);
    expect(p.p.x).toBeLessThan(3.2 + RULES.tether.length + 0.1);
  });

  it('is as good beside a ship that turns', () => {
    const w = ship((t) => ({ p: v3.new(7500 * t, 0, 0), q: quat.fromAxisAngle(v3.unitZ(), 0.3 * DEG * t) }), HULL);
    const p = atTheHatch();
    expect(goTo(w, p, v3.new(29, 0, 0), 90)).toBeLessThan(45);
    run(w, p, {}, 30);
    expect(v3.dist(p.p, v3.new(29, 0, 0))).toBeLessThan(0.6);
    expect(goTo(w, p, HATCH, 90)).toBeLessThan(60);
  });

  it('an empty pack does nothing more, and a line brings back who drifts off', () => {
    const w = ship(coasting, HULL);
    const p = atTheHatch({ body: { ...suited(), pack: 0 }, v: v3.new(1, 0, 0) });
    let far = 0;
    run(w, p, { moveY: 1 }, 40, () => void (far = Math.max(far, p.p.x)));
    run(w, p, {}, 60, () => void (far = Math.max(far, p.p.x)));
    expect(far).toBeGreaterThan(RULES.tether.length);
    expect(far).toBeLessThan(RULES.tether.length + 20);
    expect(p.p.x).toBeLessThan(20);
  });

  it('the line holds whoever left as fast as a pack flies, and does not throw them at the ship', () => {
    const w = ship(coasting, HULL);
    const p = atTheHatch({ body: { ...suited(), pack: 0 }, v: v3.new(5, 0, 0) });
    let [far, back] = [0, 0];
    run(w, p, {}, 240, () => {
      far = Math.max(far, p.p.x);
      back = Math.max(back, -p.v.x);
    });
    expect(p.frame).toEqual(SHIP);
    expect(far).toBeLessThan(150);
    expect(back).toBeLessThan(1.1);
    expect(p.p.x).toBeLessThan(RULES.tether.length);
  });

  it('a craft that comes near is what one is beside, and stays it until another is nearer', () => {
    const w = ship(coasting, HULL);
    const p = atTheHatch({ v: v3.new(3, 0, 0), frame: SHIP });
    const free: FrameRef = SPACE;
    const near = w.craftAt;
    w.craftAt = () => null;
    p.body.pack = 0;
    w.outside = (ref, x) => (ref.kind === 'part' ? Math.max(0, x.x - 3.2) + (x.x > 20 ? 1000 : 0) : Infinity);
    run(w, p, {}, 10);
    expect(p.frame).toEqual(free);
    w.craftAt = near;
    w.outside = (ref, x) => (ref.kind === 'part' ? Math.max(0, x.x - 3.2) : Infinity);
    run(w, p, {}, DT);
    expect(p.frame).toEqual(SHIP);
  });
});

describe('in orbit', () => {
  const R = 6.371e6 + 400e3;
  /** An island 400 km up with a ship in it, and somebody `off` metres from her in her axes, in the frame given. */
  function space(off: Vec3, frame: 'ship' | 'free', more: Partial<Person> = {}): { island: Island; ship: Vessel; ann: () => Person; hands: (v: Record<string, number>) => void; go: (seconds: number, v?: Record<string, number>) => void } {
    const { mu } = s.system.body('earth');
    const island = islandAt(s, 'earth');
    const it = orbiter(s.defs, 'ship', 2, mu, R);
    island.add(it, { pilot: 'x', attended: true });
    const place: Partial<Person> = frame === 'ship'
      ? { frame: { kind: 'part', craft: it.crafts[0]!.craftId, part: it.parts[0]!.instanceId }, p: off }
      : { frame: { kind: 'orbit', body: 'earth' }, p: v3.add(it.r, off), v: v3.clone(it.v) };
    expect(island.applyInput(input(island.tick, { kind: 'enter', person: encodePerson(newPerson({ id: 'ann', account: 'ann', mode: 'air', body: suited(), ...place, ...more })) } as never, 'ann'))).toMatchObject({ accepted: true });
    const { def, number } = controlProfiles(s.defs).get('body')!;
    const hands = (v: Record<string, number>): void => void island.applyInput(input(island.tick, { kind: 'controls', station: 0, controls: { profile: number, values: def.channels.map((c) => v[c.id] ?? 0) } } as never, 'ann'));
    const go = (seconds: number, v?: Record<string, number>): void => {
      for (let k = 0; k < seconds * 120; k++) {
        if (v !== undefined && k % 12 === 0) hands(v);
        island.step();
      }
    };
    return { island, ship: it, ann: () => island.person('ann')!.person as Person, hands, go };
  }

  it('with no craft near one floats, looks over the head and stays so', () => {
    const { ann, hands, go } = space(v3.new(0, 0, 1000), 'free');
    go(1);
    expect(ann()).toMatchObject({ mode: 'float', frame: { kind: 'orbit' } });
    const up = v3.clone(ann().up);
    for (let n = 1; n <= 12; n++) {
      hands({ tilt: 2048 * n });
      go(0.1);
    }
    expect(v3.angle(ann().up, up) / DEG).toBeCloseTo(135, 0);
    go(5, { tilt: 2048 * 12 });
    expect(v3.angle(ann().up, up) / DEG).toBeCloseTo(135, 0);
  });

  it('a pack pushes there as long as it lasts, and nothing else does', () => {
    const { ship: craft, ann, go } = space(v3.new(0, 0, 1000), 'free');
    go(1);
    const speed = (): number => v3.dist(ann().v, craft.v);
    const [still, full] = [speed(), ann().body.pack];
    go(10, { moveY: 127 });
    const spent = full - ann().body.pack;
    expect(spent).toBeCloseTo(10 * SUIT.packAccel, 0);
    expect(Math.abs(speed() - still - spent)).toBeLessThan(0.1);
    const empty = space(v3.new(0, 0, 1000), 'free', { body: { ...suited(), pack: 0 } });
    empty.go(1);
    const before = v3.dist(empty.ann().v, empty.ship.v);
    empty.go(10, { moveY: 127 });
    expect(Math.abs(v3.dist(empty.ann().v, empty.ship.v) - before)).toBeLessThan(0.05);
  });

  it('the picture is seen with their own eyes: ahead is where they look, and nothing jumps when the weight goes', () => {
    const { island, ann } = space(v3.new(0, 0, 1000), 'free', { mode: 'stand', pitch: -9000 });
    const me = new Oneself({ accountId: 'ann', defs: s.defs, frames: new BodyFrames(s.system, s.deps.terrain), homes: null as never, town: () => null, rules: () => RULES, island: () => island, aside: () => null, before: () => null, entry: () => null, callsignOf: () => null });
    const picture = { bodies: [{ id: 'earth', rRoot: v3.zero(), qFixedToRoot: quat.identity(), muLocal: 0 }], vessels: [], frame: { origin: { bodyId: 'earth' } } } as unknown as SimSnapshot;
    const look = (): { p: Vec3; ahead: Vec3; up: Vec3 } => {
      const { p, q } = me.viewer(picture, me.body(picture, 0))!.eyeRoot;
      return { p, ahead: quat.rotate(q, v3.new(0, 0, -1)), up: quat.rotate(q, v3.unitY()) };
    };
    const standing = look();
    goAfloat(ann());
    const floating = look();
    expect(v3.dist(floating.p, standing.p)).toBeLessThan(1e-3);
    expect(v3.angle(floating.ahead, standing.ahead) / DEG).toBeLessThan(0.1);
    expect(v3.angle(floating.up, standing.up) / DEG).toBeLessThan(0.1);
    const body = me.body(picture, 0);
    expect(v3.angle(quat.rotate(body!.poseRoot.q, v3.unitX()), facing(ann())) / DEG).toBeLessThan(0.1);
    expect(v3.angle(quat.rotate(body!.q!, v3.unitX()), facing(ann())) / DEG).toBeLessThan(0.1);
  });

  it('whoever sleeps beside a ship that coasts keeps no server busy, and whoever moves does', () => {
    const { island, go } = space(v3.new(20, 0, 0), 'ship');
    go(60);
    expect(island.everybodyRests()).toBe(true);
    go(1, { moveY: 127 });
    expect(island.everybodyRests()).toBe(false);
  });

  it('whoever loses the craft beside them floats on, and has their pack', () => {
    const { island, ship: craft, ann, go } = space(v3.new(20, 0, 0), 'ship');
    go(1);
    expect(ann()).toMatchObject({ mode: 'float', frame: { kind: 'part' } });
    expect(island.applyInput(input(island.tick, { kind: 'remove', vesselId: craft.id } as never, 'host')).accepted).toBe(true);
    go(1);
    expect(ann()).toMatchObject({ mode: 'float', frame: { kind: 'orbit' } });
    const full = ann().body.pack;
    go(5, { moveY: 127 });
    expect(full - ann().body.pack).toBeCloseTo(5 * SUIT.packAccel, 0);
  });

  it('whoever is fetched while afloat is put on their feet on the mark, and not in the deck', () => {
    const { island, ann, go } = space(v3.new(0, 0, 1000), 'free');
    const boat = assembleVessel(s.defs, 'rescue-boat', { craft: { craftId: 'boat', joinedTick: TICK0, ids: seededCraftIds() } });
    boat.r = v3.new(R, 0, 1300);
    boat.v = v3.new(0, Math.sqrt(s.system.body('earth').mu / R), 0);
    island.add(boat, { pilot: 'y', attended: true });
    go(1);
    expect(ann().mode).toBe('float');
    const action = controlProfiles(s.defs).get('body')!.def.actions.findIndex((a) => a.does === 'rescue');
    expect(island.applyInput(input(island.tick, { kind: 'act', station: 0, action, arg: { kind: 'none' } } as never, 'ann'))).toMatchObject({ outcome: { ok: true } });
    const mark = boat.parts.flatMap((p) => p.def.form?.marks ?? []).find((m) => m.id === RULES.rescue.mark)!;
    expect(v3.dist(ann().p, v3.fromTuple(mark.at))).toBeLessThan(1e-6);
    expect(ann().q).toBeNull();
  });
});

describe('in the water', () => {
  /** Water 10 m deep over a flat floor, and what stands in it. */
  function sea(boxes: FakeBox[] = []): Scene {
    const w = ship(coasting, boxes);
    w.support = fakeSupport(w.frames, boxes.map((b) => ({ ...b, frame: HALL })), { body: 'rock', surface: 0, water: 10 });
    w.gravity = () => v3.new(0, 0, -9.81);
    w.height = (_ref, p) => ({ ground: p.z - 10, air: true });
    w.outside = () => Infinity;
    w.craftAt = () => null;
    return w;
  }
  const swimmer = (more: Partial<Person> = {}): Person => newPerson({ frame: HALL, mode: 'air', p: v3.new(0, 0, 11), ...more });

  it('somebody who falls in comes up, treads water and swims', () => {
    const w = sea();
    const p = swimmer({ p: v3.new(0, 0, 25) });
    let deepest = Infinity;
    let blow = 0;
    run(w, p, {}, 8, (e) => {
      deepest = Math.min(deepest, p.p.z);
      blow = Math.max(blow, e.blow);
    });
    expect(p.mode).toBe('swim');
    expect(deepest).toBeGreaterThan(0);
    // Half as hard as ground would have been.
    expect(blow).toBeCloseTo(Math.sqrt(2 * 9.81 * 16) / 2, 0);
    // The chest a hand under the water, the mouth over it.
    expect(p.p.z + RULES.size.eye).toBeGreaterThan(10);
    run(w, p, { moveY: 1 }, 10);
    expect(v3.len(p.v)).toBeCloseTo(RULES.swim.speed, 2);
  });

  it('somebody who comes down floating swims, and does not sink', () => {
    const w = sea();
    const p = swimmer();
    goAfloat(p);
    run(w, p, {}, 8);
    expect(p.mode).toBe('swim');
    expect(p.p.z + RULES.size.eye).toBeGreaterThan(10);
  });

  it('in shallow water they stand up and walk ashore', () => {
    // A beach from 3 m under the water to 1 m over it.
    const w = sea([{ frame: HALL, at: v3.new(12, 0, 8), half: v3.new(10, 5, 1), turn: quat.fromAxisAngle(v3.unitY(), -14 * DEG), surface: 0 }]);
    const p = swimmer({ mode: 'swim' });
    run(w, p, { moveY: 1 }, 25);
    expect(p.mode).toBe('stand');
    expect(p.p.z).toBeGreaterThan(9.5);
  });
});

describe('overboard', () => {
  let sea: Setup;
  beforeAll(() => {
    sea = { ...s, deps: { ...s.deps, terrain: flatTerrain(s.defs, { earth: -80 }) } };
  });
  const north = (metres: number): Vec3 => v3.normalize(v3.new(Math.cos(0.4 + metres / 6.371e6), 0, Math.sin(0.4 + metres / 6.371e6)));

  function island(boatAt: number | null, of: Setup = sea, ground = 0): { sea: Island; boat: Vessel | null } {
    const i = islandAt(of, 'earth');
    const ut = i.ut;
    const { radius } = sea.system.body('earth');
    const turn = sea.system.orientation('earth', ut);
    let boat: Vessel | null = null;
    if (boatAt !== null) {
      boat = assembleVessel(sea.defs, 'rescue-boat', { craft: { craftId: 'boat', joinedTick: TICK0, ids: seededCraftIds() } });
      const up = quat.rotate(turn, north(boatAt));
      boat.r = v3.scale(up, radius + 0.1);
      boat.v = v3.cross(sea.system.spin('earth'), boat.r);
      boat.q = quat.fromTo(v3.unitZ(), up);
      boat.w = quat.rotateInv(boat.q, sea.system.spin('earth'));
      // (Made fast: what is asked here is who fetches whom, and not how she lies in the water.)
      boat.hold = holdHere('clamps');
      boat.surface = 'prelaunch';
      i.add(boat, { pilot: 'skipper', attended: true });
    }
    const up = north(0);
    const p = newPerson({ id: 'ann', account: 'ann', frame: { kind: 'body', body: 'earth' }, mode: 'air', p: v3.scale(up, radius + ground + 1), up });
    expect(i.applyInput(input(i.tick, { kind: 'enter', person: encodePerson(p) } as never, 'ann'))).toMatchObject({ accepted: true });
    return { sea: i, boat };
  }
  const ann = (i: Island): Person => i.person('ann')!.person as Person;
  const help = (i: Island): ReturnType<Island['applyInput']> =>
    i.applyInput(input(i.tick, { kind: 'act', station: 0, action: controlProfiles(sea.defs).get('body')!.def.actions.findIndex((a) => a.does === 'rescue'), arg: { kind: 'none' } } as never, 'ann'));

  it('is on deck again within 65 seconds, by themselves, and stays there', () => {
    const { sea: i } = island(300);
    let on = NaN;
    for (let k = 0; k < 75 * 120; k++) {
      i.step();
      if (k === 20 * 120) expect(ann(i).mode).toBe('swim');
      if (Number.isNaN(on) && ann(i).mode === 'stand') on = k / 120;
    }
    expect(on).toBeLessThan(65);
    const p = ann(i);
    expect(p.mode).toBe('stand');
    expect(p.frame).toMatchObject({ kind: 'part', craft: 'boat' });
    expect(p.body.hurt).toBe(0);
  });

  it('is fetched at once by asking, and a replica has them at the same place to the bit', () => {
    const { sea: i } = island(300);
    const twin = decodeIsland(sea.deps, i.encode(), { mode: 'predict' });
    const both = (seconds: number): void => {
      for (let k = 0; k < seconds * 120; k++) {
        const report = i.step();
        twin.step();
        for (const d of report.deeds ?? []) twin.applyInput(d);
      }
    };
    both(4);
    expect(ann(i).mode).toBe('swim');
    expect(JSON.stringify(ann(twin))).toBe(JSON.stringify(ann(i)));
    const receipt = help(i);
    expect(receipt).toMatchObject({ outcome: { ok: true } });
    for (const d of receipt.report?.deeds ?? []) twin.applyInput(d);
    both(2);
    expect(ann(i)).toMatchObject({ mode: 'stand', frame: { kind: 'part', craft: 'boat' } });
    expect(JSON.stringify(ann(twin))).toBe(JSON.stringify(ann(i)));
  });

  it('is fetched aboard a ship that goes its round with nobody at the helm, and rides on with her', () => {
    const { radius } = sea.system.body('earth');
    const [up, spin] = [north(300), 5 / radius];
    const built = assembleVessel(sea.defs, 'fleet-carrier', { craft: { craftId: 'cruiser', joinedTick: TICK0, ids: seededCraftIds() } });
    // (She steams east.)
    const at = (tick: number): Motion & { body: string } => {
      const turn = quat.fromAxisAngle(v3.unitZ(), (spin * (tick - TICK0)) / 120);
      const p = v3.scale(quat.rotate(turn, up), radius);
      return { body: 'earth', p, q: quat.fromTo(v3.unitZ(), v3.normalize(p)), v: v3.cross(v3.new(0, 0, spin), p), w: v3.zero() };
    };
    const homes: Homes = { near: (body, p, reach, tick) => (body === 'earth' && v3.dist(at(tick).p, p) <= reach + 200 ? ['cruiser'] : []), at: (craft, tick) => (craft === 'cruiser' ? at(tick) : null), built: (craft) => (craft === 'cruiser' ? built : null) };
    const { sea: i } = island(null, { ...sea, deps: { ...sea.deps, homes } });
    for (let k = 0; k < 480; k++) i.step();
    expect(ann(i).mode).toBe('swim');
    expect(help(i)).toMatchObject({ outcome: { ok: true } });
    for (let k = 0; k < 600; k++) i.step();
    expect(ann(i)).toMatchObject({ mode: 'stand', frame: { kind: 'part', craft: 'cruiser' } });
    const mark = built.parts.flatMap((p) => p.def.form?.marks ?? []).find((m) => m.id === RULES.rescue.mark)!;
    expect(v3.dist(ann(i).p, v3.fromTuple(mark.at))).toBeLessThan(0.1);
  });

  it('nobody is fetched off dry land, not in a jump either', () => {
    const dry: Setup = { ...s, deps: { ...s.deps, terrain: flatTerrain(s.defs, { earth: 3 }) } };
    const { sea: i } = island(1800, dry, 3);
    for (let k = 0; k < 240; k++) i.step();
    expect(ann(i).mode).toBe('stand');
    expect(help(i)).toMatchObject({ outcome: { ok: false, reason: 'Only for whoever is adrift' } });
    const { def, number } = controlProfiles(s.defs).get('body')!;
    i.applyInput(input(i.tick, { kind: 'controls', station: 0, controls: { profile: number, values: def.channels.map((c) => (c.id === 'buttons' ? 1 : 0)) } } as never, 'ann'));
    for (let k = 0; k < 24; k++) i.step();
    expect(ann(i).mode).toBe('air');
    expect(help(i)).toMatchObject({ outcome: { ok: false, reason: 'Only for whoever is adrift' } });
  });

  it('with nobody near is told so, and swims on', () => {
    const { sea: i } = island(null);
    for (let k = 0; k < 70 * 120; k++) i.step();
    expect(help(i)).toMatchObject({ outcome: { ok: false, reason: 'Nobody is near enough to fetch you' } });
    expect(ann(i).mode).toBe('swim');
  });
});

describe('the places a ship takes people back at', () => {
  it.each(['fleet-carrier', 'harbour-tug', 'rescue-boat'])('%s: whoever is put there stands on a deck with nothing in the way', (vehicle) => {
    const ship = assembleVessel(s.defs, vehicle, { craft: { craftId: 'ship', joinedTick: TICK0, ids: seededCraftIds() } });
    const part = ship.parts.find((p) => p.def.form?.marks.some((m) => m.id === RULES.rescue.mark))!;
    const at = v3.fromTuple(part.def.form!.marks.find((m) => m.id === RULES.rescue.mark)!.at);
    const frame: FrameRef = { kind: 'part', craft: 'ship', part: part.instanceId };
    const i = islandAt(s, 'earth');
    const up = v3.unitX();
    ship.r = v3.scale(quat.rotate(s.system.orientation('earth', i.ut), up), s.system.body('earth').radius + 30);
    ship.q = quat.fromTo(v3.unitZ(), v3.normalize(ship.r));
    ship.v = v3.cross(s.system.spin('earth'), ship.r);
    ship.w = quat.rotateInv(ship.q, s.system.spin('earth'));
    ship.hold = holdHere('clamps');
    ship.surface = 'prelaunch';
    i.add(ship);
    expect(i.applyInput(input(i.tick, { kind: 'enter', person: encodePerson(newPerson({ id: 'ann', account: 'ann', frame, p: at })) } as never, 'ann'))).toMatchObject({ accepted: true });
    for (let k = 0; k < 240; k++) i.step();
    const p = i.person('ann')!.person as Person;
    expect(p.mode).toBe('stand');
    expect(p.frame).toEqual(frame);
    expect(v3.dist(p.p, at)).toBeLessThan(0.05);
  });
});
