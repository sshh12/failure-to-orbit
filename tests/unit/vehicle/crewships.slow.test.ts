/**
 * THE CREWED WAY TO THE MOON: a ferry that comes up with a third of its tank full, the tanker that fills it in orbit, the way there and down
 * for which a full tank must be enough, and the way of its crew from the seats to the ground and back.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { PartChannels } from '@/core/contracts/form';
import type { FrameRef, FrameState, Pose } from '@/core/contracts/frames';
import type { Person } from '@/core/contracts/person';
import type { Goal } from '@/core/contracts/plan';
import type { VesselSnapshot } from '@/core/contracts/sim';
import { personRulesOf } from '@/core/defs/controls';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { fakeFrames, refKey } from '@/core/fakes/frames';
import { fakePlanWorld } from '@/core/fakes/planWorld';
import { jointPose } from '@/core/form/pose';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createAscentPilot } from '@/pilot/generic/ascent';
import { plan } from '@/plan/plan';
import { capabilitiesOf, dvLeft, planStateOf } from '@/plan/state';
import { createBodySystem } from '@/sim/bodies';
import { meeting } from '@/sim/contact/capture';
import { placeIn } from '@/sim/person/frames';
import { facing } from '@/sim/person/heading';
import { stepPerson } from '@/sim/person/step';
import type { BodyInput, PersonWorld } from '@/sim/person/stride';
import { setOfForm, setOfPart } from '@/sim/support/set';
import type { NearPiece } from '@/sim/support/types';
import { placeSet, StepSupport, type Placed, type Stand } from '@/sim/support/world';
import { assembleVessel, computeMassProps, type Vessel } from '@/sim/vessel';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { newClosest, newPiece, pieceDistance, SEGMENT } from '@/sim/vessel/collide/convex';
import { dockMerge } from '@/sim/vessel/dock';
import { applyStageInstant } from '@/sim/vessel/staging';
import { arm } from '../docking/dockScenes';
import { craft, lowOrbit } from '../docking/scenes';
import { weakestJoint } from '../fleet/ascent';
import { fly, type FlightRecord } from '../fleet/flights';
import { LanderPilot } from '../fleet/pilots';
import { withScenario } from '../session/fixtures';
import { input, islandAt, setup, TICK0 } from '../sim-island/helpers';
import { makeEnv } from '../sim-vessel/helpers';

const FERRY = 'solstice-egret';
const TANKER = 'pelican-45';
/** What the ferry comes up with, what the tanker brings, kg of propellant. */
const [UP, BROUGHT] = [16_000, 45_000];
const DAY = 86400;

const defs = await loadDefs(fsDefSource());
const system = createBodySystem(defs);
/** What of the ferry's tank its engine burns, in the shares it burns them in. */
const tank = defs.parts[defs.vehicles[FERRY]!.parts.find((p) => p.id === 'sc-tank')!.def]!;
const MAIN = ['LOX', 'CH4'] as const;
const capacity = (what: string): number => tank.resources!.find((r) => r.resource === what)!.capacity;
const FULL = MAIN.reduce((kg, r) => kg + capacity(r), 0);
const filled = (kg: number): Record<string, number> => Object.fromEntries(MAIN.map((r) => [r, (kg * capacity(r)) / FULL]));
const propellant = (v: VesselSnapshot, part: string): number => MAIN.reduce((kg, r) => kg + (v.parts.find((p) => p.instanceId === part)!.resources[r] ?? 0), 0);

/** The rocket's flight to orbit: whole, in time, and everything it dropped clear of it. */
async function toOrbit(vehicle: string): Promise<FlightRecord> {
  const f = await fly(defs, `fleet-${vehicle}`, createAscentPilot(analyzeVehicle(defs, defs.vehicles[vehicle]!)), { maxSimTime: 1200 });
  expect(f.result.failure).toBeNull();
  expect(f.result.reason).toBe('done');
  const r = f.final.readouts;
  console.log(`${vehicle}: ${(r.periapsisAltitude / 1000).toFixed(1)} x ${(r.apoapsisAltitude / 1000).toFixed(1)} km after ${f.result.simTime.toFixed(1)} s, ${(r.mass / 1000).toFixed(1)} t`);
  expect(r.periapsisAltitude).toBeGreaterThanOrEqual(185_000);
  expect(r.apoapsisAltitude).toBeLessThanOrEqual(250_000);
  expect(f.damage).toEqual([]);
  expect(f.maxQAlpha).toBeLessThan(weakestJoint(defs, vehicle));
  expect(f.separations.length).toBeGreaterThanOrEqual(3);
  for (const s of f.separations) for (const piece of s.pieces) expect(s.endClearance[piece], piece).toBeGreaterThan(0.5);
  return f;
}

describe('the crewed ferry and its tanker', () => {
  it('the ferry is in orbit within ten and a half minutes, none of its own fuel used', async () => {
    const f = await toOrbit(FERRY);
    expect(f.result.simTime).toBeLessThan(613 + 8);
    expect(propellant(f.active!, 'sc-tank')).toBeCloseTo(UP, 0);
    // The stage under it still has some: the ascent is not flown to the last drop.
    expect(f.active!.parts.reduce((kg, p) => kg + (p.instanceId === 'sc-tank' ? 0 : (p.resources['LOX'] ?? 0) + (p.resources['LH2'] ?? 0)), 0)).toBeGreaterThan(4000);
  }, 300_000);

  it('the tanker brings 45 t up', async () => {
    const f = await toOrbit(TANKER);
    expect(propellant(f.active!, 'tank')).toBeCloseTo(BROUGHT, 0);
  }, 300_000);

  it('docked nose to nose, the tanker fills the ferry in three minutes', () => {
    const s = setup(defs);
    const orbit = lowOrbit(defs, 'earth', 400e3);
    const [tanker, ferry] = [alone(TANKER, 'tanker', 'adapter'), alone(FERRY, 'ferry', 'sc-adapter')];
    load(ferry, filled(UP));
    for (const v of [tanker, ferry]) Object.assign(v, { r: orbit.r, v: orbit.v });
    const [a, b] = [arm(tanker, 'port'), arm(ferry, 'sc-port')];
    const { fa, fb } = meeting(tanker.parts[a.part]!, a.def, ferry.parts[b.part]!, b.def);
    // Face to face, and the marks of the one on those of the other.
    ferry.q = quat.normalize(quat.mul(quat.fromBasis(fa.u, v3.cross(v3.neg(fa.n), fa.u), v3.neg(fa.n)), quat.conj(quat.fromBasis(fb.u, v3.cross(fb.n, fb.u), fb.n))));
    ferry.r = v3.sub(v3.add(tanker.r, fa.pos), quat.rotate(ferry.q, fb.pos));
    dockMerge(tanker, ferry, a.part, b.part, TICK0);
    const island = islandAt(s, 'earth');
    island.add(tanker);
    const held = (instanceId: string): number => island.members[0]!.vessel.parts.filter((p) => p.instanceId === instanceId).reduce((kg, p) => kg + p.def.resources!.reduce((sum, r, i) => sum + (r.resource === 'RCSProp' ? 0 : p.resources[i]!), 0), 0);
    expect(held('sc-tank')).toBeCloseTo(UP, 3);
    expect(island.applyInput(input(island.tick, { kind: 'flow', start: { id: 1, from: 'tanker', to: 'ferry', mix: null, kg: null, by: 'ann' } }))).toMatchObject({ accepted: true });
    const told: { why: string; at: number }[] = [];
    for (let i = 0; i < 40 && told.length === 0; i++) {
      const { events } = island.advanceTo(TICK0 + 400 * 120);
      for (const e of events) if (e.type === 'flowEnded') told.push({ why: e.why, at: (island.tick - TICK0) / 120 });
      if (told.length === 0 && events.length === 0) island.step();
    }
    expect(told).toHaveLength(1);
    expect(told[0]!.why).toBe('full');
    expect(told[0]!.at).toBeCloseTo((FULL - UP) / 200, 0);
    expect(told[0]!.at).toBeLessThan(181);
    expect(held('sc-tank')).toBeCloseTo(FULL, 2);
    expect(held('tank')).toBeCloseTo(BROUGHT - (FULL - UP), 2);
  });
});

// --------------------------------------------------------------------------------------- to the Moon

/** A craft of a rocket by itself, as it flies when all that brought it up is gone. */
function alone(vehicle: string, id: string, last: string): Vessel {
  const v = craft(defs, vehicle, id, lowOrbit(defs, 'earth', 400e3), v3.zero(), v3.zero(), quat.identity(), 0);
  for (let k = 0; v.parts.some((p) => p.instanceId === last); k++) applyStageInstant(v, k);
  computeMassProps(v);
  return v;
}
function load(v: Vessel, kg: Record<string, number>): void {
  for (const p of v.parts) if (p.def === tank) p.def.resources!.forEach((r, i) => (p.resources[i] = kg[r.resource] ?? r.capacity));
  computeMassProps(v);
}

const moon = system.body('moon');
/** The lowest and the highest point of the orbit it comes down from, over the ground, m. */
const [LOW, HIGH] = [15_000, 100_000];

let landed: FlightRecord;
let landing: LanderPilot;
/** m/s: all a full tank gives, and the ways from 400 km over the Earth down to where the landing begins, the cheapest first. */
let full: number;
const ways: number[] = [];
/** kg of the ferry with nothing to burn left. */
let dry: number;
const exhaust = (): number => full / Math.log((dry + FULL) / dry);
beforeAll(async () => {
  const v = alone(FERRY, 'ferry', 'sc-adapter');
  load(v, {});
  const caps = capabilitiesOf(defs, v);
  const world = fakePlanWorld({ system });
  const { mu, radius } = system.body('earth');
  const r = radius + 400e3;
  const speedAt = (at: number, a: number): number => Math.sqrt(moon.mu * (2 / at - 1 / a));
  const descent = speedAt(moon.radius + HIGH, moon.radius + HIGH) - speedAt(moon.radius + HIGH, moon.radius + (LOW + HIGH) / 2);
  // One start a day and a bit over a hundred days, each from another orbit of the tanker's inclination.
  for (let i = 0; i < 90; i++) {
    const ut = defs.scenarios['fleet-egret-lunar']!.startUt + 1.1 * i * DAY;
    const pole = quat.rotate(system.orientation('earth', ut), v3.unitZ());
    const node = quat.rotate(quat.fromAxisAngle(pole, 2.4 * i), v3.normalize(v3.anyOrthogonal(pole)));
    const normal = quat.rotate(quat.fromAxisAngle(node, 19 * DEG), pole);
    const env = Object.assign(makeEnv({ mu, radius }), { bodyId: 'earth', mu, radius, ut });
    v.r = v3.sub(v3.scale(node, r), quat.rotate(v.q, v.mp.com));
    v.v = v3.scale(v3.cross(normal, node), Math.sqrt(mu / r));
    v.w = v3.zero();
    const state = planStateOf(v, env, Math.round(ut * 120));
    full = dvLeft(state);
    dry = state.kg - FULL;
    const goal: Goal = { kind: 'orbit', body: 'moon', pe: HIGH, ap: HIGH, plane: 'any' };
    const a = plan(state, caps, world, goal, state.tick);
    expect(a.ok ? '' : a.reason, `start ${i}`).toBe('');
    if (a.ok) ways.push(a.plan.total.dv + descent);
  }
  ways.sort((a, b) => a - b);

  // From there with what the dearest way has left.
  const left = (dry + FULL) * Math.exp(-ways.at(-1)! / exhaust()) - dry;
  const vehicle = defs.vehicles[FERRY]!;
  const base = defs.scenarios['fleet-egret-lunar']!;
  landing = new LanderPilot(analyzeVehicle(defs, vehicle), { orbit: { periapsis: 18_000, apoapsis: 30_000 }, maxG: 3 });
  landed = await fly(withScenario(defs, {
    ...base, id: 't-down', vehicle: FERRY, milestones: [],
    stagesAlreadyFired: vehicle.stages.length - 1,
    start: { kind: 'orbit', bodyId: 'moon', periapsisAltitude: LOW, apoapsisAltitude: HIGH, inclinationDeg: 5, lanDeg: 30, argPeDeg: 0, trueAnomalyDeg: 0 },
    resources: { 'sc-tank': { ...filled(left), RCSProp: capacity('RCSProp') } },
  }), 't-down', landing, { maxSimTime: 1500, until: () => landing.landedUt !== null });
}, 600_000);

describe('a full tank', () => {
  it('sets the ferry down on the Moon after the dearest of ninety starts, and after nine in ten of them is seven hundredths more than that takes', () => {
    expect(landing.landedUt).not.toBeNull();
    expect(landing.touchdownSpeed!).toBeLessThan(1);
    expect(landed.damage).toEqual([]);
    expect(landed.active!.situation).toBe('landed');
    const spare = propellant(landed.active!, 'sc-tank');
    const down = exhaust() * Math.log((dry + FULL) / (dry + spare)) - ways.at(-1)!;
    const over = (way: number): number => full / (way + down) - 1;
    const [usual, most, dearest] = [0.5, 0.9, 1].map((q) => ways[Math.ceil(q * ways.length) - 1]!) as [number, number, number];
    const told = [usual, most, dearest].map((x) => `${(x + down).toFixed(0)} m/s (${(100 * over(x)).toFixed(1)} % over)`);
    console.log(`400 km over the Earth to the ground of the Moon, ${down.toFixed(0)} of it the landing: usually ${told[0]}, nine in ten ${told[1]}, the dearest ${told[2]} of ${full.toFixed(0)}; ${spare.toFixed(0)} kg to spare after that`);
    expect(over(most)).toBeGreaterThanOrEqual(0.07);
    expect(over(dearest)).toBeGreaterThanOrEqual(0.05);
  });
});

// ----------------------------------------------------------------------------------- on foot beside it

const IDLE: BodyInput = { moveX: 0, moveY: 0, moveZ: 0, roll: 0, turn: 0, tilt: 0, jump: false, run: false, duck: false, grip: false, stop: false };
const GROUND: FrameRef = { kind: 'part', craft: 'moon', part: 'ground' };
const LAND: FrameRef = { kind: 'body', body: 'moon' };
const rules = personRulesOf(defs);
const suit = Object.values(defs.gear!).find((g) => g.kind === 'suit' && g.id === defs.parts['egret-cabin']!.modules.flatMap((m) => (m.type === 'stand' ? [m.gear] : []))[0])!;
if (suit.kind !== 'suit') throw new Error('what hangs in the cabin is no suit');

interface Ship {
  /** A point of a part, on the ground's axes: x and y level, z the height over it. */
  at(part: string, p: readonly [number, number, number] | readonly number[]): Vec3;
  up(part: string, p: readonly number[]): Vec3;
  world: PersonWorld & { frames: { t: number } };
  /** What a trunk or a body between two points comes nearest to: how far that is outside it, m, and the part it is of. */
  nearest(a: Vec3, b: Vec3, r: number): { gap: number; part: string };
}

/** Parts of a craft where they are, with their joints as `state` says, over level ground. */
function shipAt(vessel: Vessel, pose: Pose, state: Record<string, Record<string, number>>): Ship {
  const poses = new Map<string, Pose>([[refKey(GROUND), { p: v3.zero(), q: quat.identity() }], [refKey(LAND), { p: v3.zero(), q: quat.identity() }]]);
  const refs: FrameRef[] = [GROUND, LAND];
  const placed: Placed[] = [];
  const within = (outer: Pose, p: Vec3, q: Quat): Pose => ({ p: v3.add(outer.p, quat.rotate(outer.q, p)), q: quat.mul(outer.q, q) });
  const still = (x: Pose): FrameState => ({ o: x.p, r: x.q, v: v3.zero(), w: v3.zero() });
  const partPose = new Map<string, Pose>();
  for (const p of vessel.parts) {
    const own = within(pose, p.pos, p.rot);
    partPose.set(p.instanceId, own);
    const values = state[p.instanceId] ?? {};
    const { form } = p.def;
    const channels: PartChannels = { names: Object.keys(values), values: Float64Array.from(Object.values(values)) };
    const set = form ? setOfForm({ ...p.def, form }, defs.surfaces, (name) => values[name]) : setOfPart(p, 0);
    const jointOf = (joint: string): Pose => {
      const j = jointPose(form!, joint, channels, { p: v3.zero(), q: quat.identity() });
      return within(own, j.p, j.q);
    };
    for (const joint of [undefined, ...(form?.joints ?? []).map((j) => j.id)]) {
      const ref: FrameRef = { kind: 'part', craft: 'ship', part: p.instanceId, ...(joint === undefined ? {} : { joint }) };
      refs.push(ref);
      poses.set(refKey(ref), joint === undefined ? own : jointOf(joint));
    }
    placed.push(...placeSet(set, 'ship', p.instanceId, form?.joints ?? [], p.pos, p.rot, (joint) => () => still(jointOf(joint))));
  }
  const floor = setOfForm({ form: { ...defs.parts['egret-cabin']!.form!, joints: [], drive: [], solids: [{ kind: 'box', at: [0, 0, -1], size: [200, 200, 2], surface: defs.surfaces.default }], rest: {} } }, defs.surfaces);
  const stands: Stand[] = [
    { carrier: -1, at: () => still({ p: v3.zero(), q: quat.identity() }), placed: placeSet(floor, 'moon', 'ground', [], v3.zero(), quat.identity(), () => () => null) },
    { carrier: 0, at: () => still(pose), placed },
  ];
  const frames = fakeFrames(refs.map((ref) => ({ ref, at: () => poses.get(refKey(ref))! })));
  const support = new StepSupport(frames, 1000);
  support.begin(0, null, stands);
  const g = moon.mu / moon.radius ** 2;
  const world: Ship['world'] = {
    body: 'moon', frames, support,
    gravity: () => v3.new(0, 0, -g),
    surfaces: Object.values(defs.surfaces.classes),
    gear: (id) => defs.gear![id] ?? null,
    room: () => null,
    others: () => [],
    outside: () => 0,
    craftAt: () => null,
    height: () => ({ ground: 1, air: false }),
  };
  const body = newPiece();
  body.kind = SEGMENT;
  const near = newClosest();
  const at: Ship['at'] = (part, p) => within(partPose.get(part)!, v3.new(p[0]!, p[1]!, p[2]!), quat.identity()).p;
  return {
    at, world,
    up: (part, p) => quat.rotate(partPose.get(part)!.q, v3.new(p[0]!, p[1]!, p[2]!)),
    nearest(a, b, r) {
      const mid = v3.scale(v3.add(a, b), 0.5);
      const half = v3.scale(v3.sub(b, a), 0.5);
      Object.assign(body, { cx: mid.x, cy: mid.y, cz: mid.z, hx: half.x, hy: half.y, hz: half.z, radius: v3.len(half) });
      const out: NearPiece[] = [];
      const n = support.gather(LAND, mid, v3.new(Math.abs(half.x) + r + 0.3, Math.abs(half.y) + r + 0.3, Math.abs(half.z) + r + 0.3), 0, out);
      let best = { gap: Infinity, part: '' };
      for (const { piece, frame } of out.slice(0, n)) {
        const gap = pieceDistance(piece, body, near) - r;
        if (gap < best.gap) best = { gap, part: frame.kind === 'part' ? frame.part : '' };
      }
      return best;
    },
  };
}

/** Walks to a place with the stick, as a hand would; where they end up. */
function walk(ship: Ship, p: Person, to: Vec3, seconds = 30): Vec3 {
  const { frames } = ship.world;
  const where = (): Vec3 => placeIn(frames.at(p.frame, 4)!, p.p);
  for (let i = 0; i < seconds * 30; i++) {
    const f = frames.at(p.frame, 4)!;
    const off = v3.sub(to, where());
    off.z = 0;
    if (v3.len(off) < 0.05) break;
    const ahead = quat.rotate(f.r, facing(p));
    const stick = v3.scale(off, 1 / Math.max(0.6, v3.len(off)));
    stepPerson(p, { ...IDLE, turn: p.seenTurn, tilt: p.seenTilt, moveY: v3.dot(stick, ahead), moveX: v3.dot(stick, v3.cross(ahead, v3.unitZ())) }, ship.world, rules, 1 / 30);
  }
  for (let i = 0; i < 60; i++) stepPerson(p, { ...IDLE, turn: p.seenTurn, tilt: p.seenTilt }, ship.world, rules, 1 / 30);
  return where();
}

describe('the crew', () => {
  const cabin = defs.parts['egret-cabin']!.form!;
  const ladder = tank.form!.ladders[0]!;
  /** The ferry as it stood when it had landed: what its legs gave way by is in its height. */
  const standing = (hatch: number): Ship => {
    const v = alone(FERRY, 'ferry', 'sc-adapter');
    for (const p of v.parts) for (const m of p.modules) if (m.type === 'legs') m.deploy = 1;
    const { r, q } = landed.active!;
    const up = v3.normalize(r);
    const level = quat.fromTo(up, v3.unitZ());
    return shipAt(v, { p: v3.new(0, 0, v3.len(r) - moon.radius), q: quat.mul(level, q) }, { 'sc-cabin': { hatch } });
  };
  const OPEN = 110;
  const person = (ship: Ship, at: Vec3): Person => ({
    id: 'p', account: 'a', frame: LAND, mode: 'air', p: v3.add(at, v3.new(0, 0, 0.05)), v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
    timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up: v3.unitZ(), hold: null,
    body: { suit: suit.id, helmet: true, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [],
  });

  it('gets from every seat out through the open hatch, and through no shut one', () => {
    for (const [hatch, open] of [[OPEN, true], [0, false]] as const) {
      const ship = standing(hatch);
      for (const s of cabin.stations) {
        for (const { points } of s.paths) {
          const hips = points.map((p, i) => ship.at('sc-cabin', i === 0 ? [p[0], p[1] + 0.95, p[2]] : p));
          const sat = v3.normalize(ship.up('sc-cabin', [s.eye[0] - s.at[0], s.eye[1] - s.at[1], s.eye[2] - s.at[2]]));
          let least = { gap: Infinity, part: '' };
          for (let i = 0; i + 1 < hips.length; i++) {
            for (let t = 0; t <= 1; t += 0.1) {
              const at = v3.lerp(hips[i]!, hips[i + 1]!, t);
              // Upright until the last piece of the way, over which they lie down into the couch.
              const down = Math.max(0, i + 2 - hips.length + t);
              const trunk = v3.normalize(v3.add(v3.scale(v3.unitZ(), 1 - down), v3.scale(sat, down)));
              const met = ship.nearest(v3.addScaled(at, trunk, 0.25), v3.addScaled(at, trunk, 0.7), 0.12);
              if (met.gap < least.gap) least = met;
            }
          }
          expect(least.gap > 0, `${s.id}, hatch ${open ? 'open' : 'shut'}: ${least.gap.toFixed(2)} m from ${least.part}`).toBe(open);
        }
      }
    }
  });

  it('walks in a suit from the hatch to the ladder, climbs down clear of legs, engine and thrusters, walks about, and comes back the same way', () => {
    const ship = standing(OPEN);
    const sill = ship.at('sc-cabin', cabin.stations[0]!.paths[0]!.points[0]!);
    const head = ship.at('sc-tank', ladder.head!);
    const [from, to] = [ship.at('sc-tank', ladder.from), ship.at('sc-tank', ladder.to)];
    const out = ship.up('sc-tank', ladder.out);
    // Out of the hatch to the head of the ladder.
    const p = person(ship, sill);
    const there = walk(ship, p, head);
    expect(p.mode).toBe('stand');
    expect(there.z).toBeCloseTo(head.z, 1);
    expect(Math.hypot(there.x - head.x, there.y - head.y)).toBeLessThan(0.15);
    // Down it: the body beside the rungs, from standing at its top to the feet on the last of them.
    const beside = suit.r + 0.06;
    let least = { gap: Infinity, part: '' };
    for (let h = to.z; h >= from.z; h -= 0.1) {
      const feet = v3.addScaled(v3.lerp(from, to, (h - from.z) / (to.z - from.z)), out, beside);
      const met = ship.nearest(v3.add(feet, v3.new(0, 0, 0.03 + suit.r)), v3.add(feet, v3.new(0, 0, suit.h - suit.r)), suit.r - 0.01);
      if (met.gap < least.gap) least = met;
    }
    expect(least.gap, `${least.part} is in the way on the ladder`).toBeGreaterThan(0);
    // The last rung hangs over the ground by a high step: the legs may still give way under it.
    expect(from.z).toBeGreaterThan(0.3);
    expect(from.z).toBeLessThan(0.8);
    // On the ground, away from under the ship and back to the foot of the ladder.
    const foot = v3.addScaled(from, out, beside);
    foot.z = 0;
    const walker = person(ship, foot);
    const far = v3.add(foot, v3.scale(v3.normalize(v3.new(out.x, out.y, 0)), 12));
    for (const goal of [far, foot]) {
      const now = walk(ship, walker, goal);
      expect(walker.mode).toBe('stand');
      expect(now.z).toBeCloseTo(0, 1);
      expect(Math.hypot(now.x - goal.x, now.y - goal.y)).toBeLessThan(0.15);
    }
    // And from the head of the ladder back in front of the hatch.
    const back = walk(ship, p, sill);
    expect(back.z).toBeCloseTo(sill.z, 1);
    expect(Math.hypot(back.x - sill.x, back.y - sill.y)).toBeLessThan(0.15);
  });

  it('is not let off the shelf beside the ladder', () => {
    const ship = standing(OPEN);
    const sill = ship.at('sc-cabin', cabin.stations[0]!.paths[0]!.points[0]!);
    for (const rail of tank.form!.rails) {
      const [a, b] = rail.points.slice(0, 2).map((x) => ship.at('sc-tank', x)) as [Vec3, Vec3];
      const past = v3.addScaled(sill, v3.sub(v3.lerp(a, b, 0.5), sill), 2.5);
      const p = person(ship, sill);
      expect(walk(ship, p, past, 8).z, rail.id).toBeCloseTo(sill.z, 1);
    }
  });

  it('steps through the door of the fairing on the pad to the hatch, and the fairing encloses all of the ship once it is shut', () => {
    const v = assembleVessel(defs, FERRY);
    const upright: Pose = { p: v3.zero(), q: quat.fromAxisAngle(v3.unitX(), Math.PI / 2) };
    for (const [door, open] of [[2.05, true], [0, false]] as const) {
      const ship = shipAt(v, upright, { 'sc-cabin': { hatch: 0 }, 'fr-fairing': { door } });
      const sill = cabin.stations[0]!.paths[0]!.points[0]!;
      let least = Infinity;
      for (let out = 0.3; out < 1.6; out += 0.1) {
        const feet = ship.at('sc-cabin', [sill[0], sill[1], sill[2] - out]);
        const met = ship.nearest(v3.add(feet, v3.new(0, 0, 0.4 + suit.r)), v3.add(feet, v3.new(0, 0, 1.85 - 0.31)), 0.31);
        least = Math.min(least, met.gap);
      }
      expect(least > 0, open ? 'open' : 'shut').toBe(open);
    }
    // Nothing of what flies on is out in the wind: it would be torn off or burnt.
    for (const p of v.parts) if (p.instanceId.startsWith('sc-')) expect(p.shielded, p.instanceId).toBe(true);
  });
});
