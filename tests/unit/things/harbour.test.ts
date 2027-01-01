/** The ship alongside, the pier she lies at and what stands on her deck, met as people, wheels and the sea meet them. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, TyreDef } from '@/core/contracts/defs';
import type { FormDef } from '@/core/contracts/form';
import type { FrameRef, FrameState } from '@/core/contracts/frames';
import type { HullModuleDef } from '@/core/contracts/machines';
import type { Person } from '@/core/contracts/person';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { jointPose, posePoint } from '@/core/form/pose';
import { quat, type Quat } from '@/core/math/quat';
import { DEG, G0 } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { carried } from '@/sim/frames/ref';
import { buildHull, hullFault } from '@/sim/hull/build';
import { headingOf, uprightIn } from '@/sim/person/heading';
import { stepPerson } from '@/sim/person/step';
import type { BodyInput, PersonWorld } from '@/sim/person/stride';
import { sinCos } from '@/sim/person/turns';
import { setOfForm } from '@/sim/support/set';
import { placeSet, StepSupport, type Placed, type Stand } from '@/sim/support/world';
import { assembleVessel } from '@/sim/vessel';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});
const formOf = (id: string): FormDef => defs.parts[id]!.form!;
const channels = (values: Record<string, number>) => ({ names: Object.keys(values), values: Float64Array.from(Object.values(values)) });
const still = (o: Vec3, r: Quat): FrameState => ({ o, r, v: v3.zero(), w: v3.zero() });

// ------------------------------------------------------------------------------------------------ alongside

type Spot = [x: number, y: number, z: number];

/** Her side door is 8.5 m over the water, the pier's deck 6.5 m; the ship touches the fenders. */
const PIER = 6.5;
const SHIP_SIDE = 20.42;
/** A boat of her own, well clear, m to starboard. */
const BOAT = -200;

/** Things that stand still in the axes of the ship, every door for people open. */
function harbour(): PersonWorld {
  const frames = new Map<string, FrameState>();
  const key = (r: FrameRef): string => (r.kind === 'part' ? `${r.craft}/${r.part}/${r.joint ?? ''}` : r.kind);
  const stands: Stand[] = [];
  const put = (craft: string, at: FrameState, parts: { part: string; def: string; p?: Vec3 }[]): void => {
    const placed: Placed[] = parts.flatMap(({ part, def, p = v3.zero() }) => {
      const form = formOf(def);
      const values = { ...form.rest };
      for (const d of form.doors) if (d.width < 3 && d.joint) values[form.joints.find((j) => j.id === d.joint)!.channel] = form.joints.find((j) => j.id === d.joint)!.range![1];
      const mine = carried(at, { p, q: quat.identity(), v: v3.zero(), w: v3.zero() });
      frames.set(key({ kind: 'part', craft, part }), mine);
      const joint = (id: string) => {
        const pose = jointPose(form, id, channels(values), { p: v3.zero(), q: quat.identity() });
        const state = carried(mine, { p: pose.p, q: pose.q, v: v3.zero(), w: v3.zero() });
        frames.set(key({ kind: 'part', craft, part, joint: id }), state);
        return () => state;
      };
      return placeSet(setOfForm({ ...defs.parts[def]!, form }, defs.surfaces, (c) => values[c]), craft, part, form.joints, p, quat.identity(), joint);
    });
    stands.push({ carrier: stands.length, at: () => at, placed });
  };
  const turned = (deg: number): Quat => quat.fromAxisAngle(v3.unitZ(), deg * DEG);
  const ship = defs.vehicles['fleet-carrier']!;
  put('ship', still(v3.zero(), quat.identity()), ship.parts.map((p) => ({ part: p.id, def: p.def, p: v3.fromTuple(p.position ?? [0, 0, 0]) })));
  const fender = formOf('dock-pier').marks.find((m) => m.id === 'fender-a')!.at[0];
  for (const y of [-16.5, 16.5]) put(`span${y}`, still(v3.new(SHIP_SIDE + fender, y, PIER), turned(180)), [{ part: 'span', def: 'dock-pier' }]);
  put('boat', still(v3.new(BOAT, 0, 0), quat.identity()), [{ part: 'hull', def: 'rescue-boat' }]);
  put('gangway', still(v3.new(40, 0, PIER), turned(90)), [{ part: 'gangway', def: 'dock-gangway' }]);
  const support = new StepSupport({ at: (r) => frames.get(key(r)) ?? null }, 1000);
  support.begin(0, null, stands);
  return {
    body: 'sea',
    frames: { at: (r) => frames.get(key(r)) ?? null },
    support,
    gravity: () => v3.new(0, 0, -G0),
    surfaces: Object.values(defs.surfaces.classes),
    gear: () => null,
    room: () => ({ up: v3.unitZ() }),
    thing: () => null,
    others: () => [],
    outside: () => 0,
    craftAt: () => null,
    height: () => ({ ground: 1000, air: true }),
  };
}

const IDLE: BodyInput = { moveX: 0, moveY: 0, moveZ: 0, roll: 0, turn: 0, tilt: 0, jump: false, run: false, duck: false, grip: false, stop: false };
const whereIs = (w: PersonWorld, p: Person): Vec3 => {
  const f = w.frames.at(p.frame, 4)!;
  return v3.add(f.o, quat.rotate(f.r, p.p));
};

/** Walks from place to place in a straight line, and says where it ended when it does not get there. */
function walk(w: PersonWorld, p: Person, way: readonly Spot[]): void {
  const rules = defs.rules!['default']!.person!;
  const sc = { s: 0, c: 1 };
  for (const [x, y, z] of way) {
    const start = whereIs(w, p);
    let left = (Math.hypot(x - start.x, y - start.y) / rules.speed.walk) * 1.6 + 2;
    for (; ; left -= 1 / 30) {
      const at = whereIs(w, p);
      const f = w.frames.at(p.frame, 4)!;
      const [dx, dy] = [x - at.x, y - at.y];
      const off = Math.hypot(dx, dy);
      if (off < 0.12 && p.mode === 'stand') break;
      if (left < 0) throw new Error(`on the way to ${[x, y, z].join(' ')} they stay at ${[at.x, at.y, at.z].map((a) => a.toFixed(2)).join(' ')}, ${p.mode} in ${JSON.stringify(p.frame)}`);
      const d = quat.rotateInv(f.r, v3.new(dx / off, dy / off, 0));
      const axes = uprightIn(p.frame, p.up);
      const [ex, ey] = [v3.dot(axes.right, d), v3.dot(axes.ahead, d)];
      sinCos(headingOf(p), sc);
      const slow = Math.min(1, off * 3);
      stepPerson(p, { ...IDLE, turn: p.seenTurn, tilt: p.seenTilt, moveX: slow * (ex * sc.c - ey * sc.s), moveY: slow * (ex * sc.s + ey * sc.c) }, w, rules, 1 / 30);
    }
    expect(Math.abs(whereIs(w, p).z - z), `height at ${[x, y, z].join(' ')}`).toBeLessThan(0.12);
  }
}
const somebody = (craft: string, part: string, p: Vec3): Person => ({
  id: 'p', account: 'a', frame: { kind: 'part', craft, part }, mode: 'stand', p, v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
  timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up: v3.unitZ(), hold: null,
  body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [],
});

const HANGAR = 8.5;
const DECK = 19.5;
const BRIDGE = 30.7;
const PIER_TO_HANGAR: Spot[] = [[46, 20, PIER], [46, -20, PIER], [44, 0, PIER], [38.5, 0, PIER + 0.16], [22, 0, 8.4], [18.5, 0, HANGAR], [10, -20, HANGAR]];
const HANGAR_TO_TOWER: Spot[] = [
  [15.5, -33.7, HANGAR], [34.75, -33.7, HANGAR], [34.75, -28.1, 11.25], [33.6, -28.1, 11.25], [33.6, -33.7, 14], [34.75, -33.7, 14],
  [34.75, -28.1, 16.75], [33.6, -28.1, 16.75], [33.6, -33.2, DECK], [32, -33.2, DECK],
];
const TOWER_TO_BRIDGE: Spot[] = [
  [32, -40.9, DECK], [33.6, -40.9, DECK], [33.6, -35.35, 22.3], [34.75, -35.35, 22.3], [34.75, -40.9, 25.1], [33.6, -40.9, 25.1],
  [33.6, -35.35, 27.9], [34.75, -35.35, 27.9], [34.75, -41, BRIDGE], [30, -41, BRIDGE], [29.5, -36, BRIDGE], [29.5, -32, BRIDGE], [31, -28.8, BRIDGE],
];
const TOWER_TO_DECK: Spot[] = [[29, -34, DECK], [24, -34, DECK]];
const back = (way: readonly Spot[]): Spot[] => way.slice().reverse();

describe('the ship alongside', () => {
  it('is walked from the pier over the gangway and through her hangar up to her wheel, and back ashore', () => {
    const w = harbour();
    const p = somebody('span16.5', 'span', v3.new(0, 0, 0));
    walk(w, p, [...PIER_TO_HANGAR, ...HANGAR_TO_TOWER, ...TOWER_TO_BRIDGE]);
    expect(p.frame).toMatchObject({ craft: 'ship', part: 'island' });
    walk(w, p, [...back(TOWER_TO_BRIDGE), ...back(HANGAR_TO_TOWER), ...back(PIER_TO_HANGAR)]);
    expect(p.frame).toMatchObject({ craft: 'span16.5' });
  });

  it('lets them out on the flight deck, which is whole from bow to stern and over all four lifts', () => {
    const w = harbour();
    const p = somebody('ship', 'hull', v3.new(0, 0, HANGAR));
    walk(w, p, [...HANGAR_TO_TOWER, ...TOWER_TO_DECK, [27, 0, DECK], [27, 60, DECK], [0, 160, DECK], [-30, 60, DECK], [-31, -105, DECK], [0, -160, DECK], [27, -100, DECK], [27, -65, DECK]]);
    expect(p.frame).toMatchObject({ craft: 'ship', part: 'hull' });
  });

  it.each([[34, -20, 36, -20], [-41, 20, -43, 20]])('catches in the net who steps over the edge of the flight deck at %d %d, and lets them back up', (x, y, nx, ny) => {
    const w = harbour();
    const p = somebody('ship', 'hull', v3.new(x, y, DECK));
    walk(w, p, [[nx, ny, DECK - 0.35], [nx, ny + 10, DECK - 0.35], [x, y + 10, DECK]]);
  });
});

describe('the rescue boat', () => {
  it('lets whoever has climbed to the open bridge get from the ladder to the wheel and back', () => {
    const form = formOf('rescue-boat');
    const ladder = form.ladders.find((l) => l.id === 'bridge-ladder')!;
    const wheel = form.stations.find((s) => s.id === 'bridge')!.paths[0]!.points[0]!;
    const w = harbour();
    const p = somebody('boat', 'hull', v3.fromTuple(ladder.head!));
    const roof = wheel[2];
    const way: Spot[] = [[BOAT + 1.88, -5.2, roof], [BOAT + 1.88, -1.8, roof], [BOAT + wheel[0], wheel[1], roof]];
    walk(w, p, [...way, ...back(way)]);
  });
});

// --------------------------------------------------------------------------------------- the sea, and what flies

describe('the ships in the water', () => {
  it.each(['fleet-carrier', 'harbour-tug', 'rescue-boat'])('a %s lies upright at the line she is drawn to', (id) => {
    const { mp, parts } = assembleVessel(defs, id);
    const hulls = parts.flatMap((p) => p.def.modules.filter((m): m is HullModuleDef => m.type === 'hull'));
    expect(hulls).toHaveLength(1);
    const load = { mass: mp.mass, inertia: v3.new(mp.i[0], mp.i[1], mp.i[2]) };
    const water = { density: 1025, gravity: G0 };
    expect(hullFault(hulls[0]!, load, water)).toBeNull();
    // What the water holds up at rest has its middle where all her parts together have theirs.
    expect(mp.com.z).toBeCloseTo(buildHull(hulls[0]!, load, water).massHeight, 1);
    expect(Math.hypot(mp.com.x, mp.com.y)).toBeLessThan(0.02);
  });
});

/** The corners of all solids of a form with these values of its channels; what leans inside it counts as upright. */
function corners(form: FormDef, values: Record<string, number>): Vec3[] {
  const all = channels({ ...form.rest, ...values });
  return form.solids.flatMap((s) => {
    const points: readonly (readonly number[])[] =
      s.kind === 'hull' ? s.points
      : [0, 1, 2, 3, 4, 5, 6, 7].map((i) => {
          const half = s.kind === 'box' ? s.size.map((x) => x / 2) : s.axis.map((a) => (Math.abs(a) * s.height) / 2 + s.radius * Math.sqrt(1 - a * a));
          return s.at.map((x, k) => x + half[k]! * (i & (1 << k) ? 1 : -1));
        });
    const pose = s.on ? jointPose(form, s.on, all, { p: v3.zero(), q: quat.identity() }) : { p: v3.zero(), q: quat.identity() };
    return points.map((p) => posePoint(pose, p[0]!, p[1]!, p[2]!, v3.zero()));
  });
}
const span = (points: readonly Vec3[], axis: 'x' | 'y' | 'z'): [number, number] => [Math.min(...points.map((p) => p[axis])), Math.max(...points.map((p) => p[axis]))];

describe('what stands on wheels', () => {
  it.each(['carrier-jet', 'utility-plane', 'pickup'])('a %s stands level, every wheel on the ground under the weight it carries', (id) => {
    const { mp, parts } = assembleVessel(defs, id);
    const form = parts[0]!.def.form!;
    const wheels = parts[0]!.def.modules.flatMap((m) => (m.type === 'wheels' ? m.wheels.map((w) => ({ w, tyre: defs.sections![`tyres/${m.tyre}`] as TyreDef })) : []));
    let [lift, pitch, roll] = [0, 0, 0];
    const feet = wheels.map(({ w, tyre }) => {
      const pose = jointPose(form, form.joints.find((j) => j.channel === `${w.id}.travel`)!.id, channels(form.rest), { p: v3.zero(), q: quat.identity() });
      const force = (w.preload ?? 0) + w.spring * (pose.p.z - w.at[2]);
      lift += force;
      pitch += force * (w.at[1] - mp.com.y);
      roll += force * (w.at[0] - mp.com.x);
      return pose.p.z - tyre.radius + force / tyre.stiffness;
    });
    // Drawn with tanks from empty to full, whichever its maker chose.
    const weight = mp.mass * G0;
    const dry = parts[0]!.def.dryMass * G0;
    expect(lift).toBeGreaterThan(0.97 * dry);
    expect(lift).toBeLessThan(1.03 * weight);
    expect(Math.abs(pitch) / lift).toBeLessThan(0.15);
    expect(Math.abs(roll) / lift).toBeLessThan(0.01);
    expect(Math.max(...feet) - Math.min(...feet)).toBeLessThan(0.02);
  });

  it('a jet folds its wings to fit its stand and a lift, and has nothing under it with its wheels in', () => {
    const jet = formOf('carrier-jet');
    const wide = corners(jet, {});
    const folded = corners(jet, { fold: 100 });
    const [l, r] = span(folded, 'x');
    const [tail, nose] = span(folded, 'y');
    expect(span(wide, 'x')[1] - span(wide, 'x')[0]).toBeGreaterThan(11);
    const hull = formOf('carrier-hull');
    for (const id of ['lift-1', 'cat-1']) {
      const place = hull.drive.find((d) => d.id === id)!.outline;
      const size = (k: 0 | 1): number => Math.max(...place.map((p) => p[k])) - Math.min(...place.map((p) => p[k]));
      expect(r - l + 1).toBeLessThan(size(0));
      expect(nose - tail).toBeLessThan(size(1));
    }
    const ground = span(wide, 'z')[0];
    const belly = span(corners(jet, { gear: 0 }), 'z')[0];
    expect(belly - ground).toBeGreaterThan(0.6);
  });
});
