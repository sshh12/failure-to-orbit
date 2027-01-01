/** Aircraft on a deck that moves in the swell: which wire a hook takes, how it is stopped, and how a catapult sends one off. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { ActionArg } from '@/core/contracts/control';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import type { HookModuleDef, HookModuleState, LaunchBarModuleState, WireModuleDef } from '@/core/contracts/machines';
import type { Person } from '@/core/contracts/person';
import { stepsOf } from '@/core/controls/bind';
import { personRulesOf } from '@/core/defs/controls';
import { DEG } from '@/core/math/scalar';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { airframeForces } from '@/sim/air/airframe';
import { buildAirframe } from '@/sim/air/build';
import { controlProfiles } from '@/sim/control/stations';
import { type AppliedOp, decodeIsland, type InputReceipt, type Island } from '@/sim/island';
import { channelsOf } from '@/sim/modules';
import { aimOf, driveFor, driveState } from '@/sim/modules/drive';
import { encodePerson } from '@/sim/person/codec';
import { holdOn } from '@/sim/support/hold';
import { structureOf, type Vessel } from '@/sim/vessel';
import { standsAt } from '../../../tools/plan/ground';
import { box, DECK_TOP, floatingHull, hullOf, yardSetup } from '../docking/stacks';
import { input, loadLibrary, PILOT, stepBoth, type Setup } from '../sim-island/helpers';
import { form } from '../support/scene';
import { DeckPilot } from './deckPilot';
import { type CastorsDef, registerRig, type TowDef, type WingsDef } from './rig';
import { deckOf, openSea, seatIn, seenIn, standing as parkedOn, underWay } from './twoShips';

registerRig();

const HULL = 'hull';
/** The jet of the game as it is: its own wheels, wings and engine, flown by its own law. */
const JET = 'carrier-jet';
/** The feet of the rig stand on the deck at this height over it, m. */
const STANDS = 2.15;
/** 150 ms. */
const LAG = 18;
/** What it carries when it is full, and what it weighs with all its stores, kg. */
const FILL = 4926;
const HEAVY = 23_500;
/** No aircraft here is as fast: wings that carry from this speed on carry nothing, m/s. */
const FAST = 1000;

/** The jet of the game on wheels of the rig, `loaded` kg over its own, and what else it has. */
function jet(lib: DefLibrary, loaded: number, wings: WingsDef | null = { type: 'wings', from: 45, push: 0 }): { mass: number; size: [number, number, number]; part: Partial<PartDef> } {
  const own = lib.parts['carrier-jet']!;
  const castors: CastorsDef = { type: 'castors', at: [[0, 5.3, -STANDS], [-1.555, -0.6, -STANDS], [1.555, -0.6, -STANDS]], stroke: 0.6, spring: 9e5, damping: 9e4 };
  const { id: _id, name: _name, ...rest } = own;
  const mass = own.dryMass + loaded;
  // (Whatever gives a craft to its pilot is not what is looked at here.)
  const command = Object.values(lib.parts).flatMap((p) => p.modules).find((m) => m.type === 'command' && m.remote === true)!;
  // (With wings of the rig it has no others: its body alone is in the wind.)
  return { mass, size: [1, 1, 1], part: { ...rest, ...(wings !== null && wings.from < FAST && { aero: own.aero!.filter((e) => e.kind === 'pod') }), dryMass: mass, resources: [], modules: [command, ...own.modules.filter((m) => ['hook', 'launchBar', 'surface'].includes(m.type)), castors as never, ...(wings === null ? [] : [wings as never])] } };
}

/** A hull that floats and goes at `speed`, with the wires and catapults of the game's carrier on its deck. */
function ship(lib: DefLibrary, speed: number): ReturnType<typeof hullOf> {
  const own = lib.parts['carrier-hull']!;
  const size: [number, number, number] = [60, 330, 20];
  const onTop = <T extends { at: readonly number[] }>(x: T): T => ({ ...x, at: [x.at[0], x.at[1], DECK_TOP] });
  const marks = own.form!.marks.filter((m) => /^(wire|c\d)-/.test(m.id)).map(onTop);
  // What moves in the deck, with its solids: the shuttles and the shields.
  const joints = own.form!.joints.filter((j) => /^(shield|c\d)-/.test(j.id)).map(onTop);
  const tow: TowDef = { type: 'tow', speed };
  return {
    ...hullOf(1e8),
    size,
    part: {
      form: form({ marks, joints, solids: [{ kind: 'box', at: [0, 0, DECK_TOP - 10], size, surface: 'steel' }, ...own.form!.solids.filter((x) => joints.some((j) => j.id === x.on))] }),
      modules: [...own.modules.filter((m) => m.type === 'wire' || m.type === 'catapult' || (m.type === 'drive' && m.joint.startsWith('shield-'))), tow as never],
    },
  };
}

let lib: DefLibrary;
let s: Setup;
beforeAll(async () => {
  lib = await loadLibrary();
  s = yardSetup(lib, {
    hull: ship(lib, 14),
    slow: ship(lib, 5),
    jet: jet(lib, FILL),
    light: jet(lib, 500),
    heavy: jet(lib, HEAVY - lib.parts['carrier-jet']!.dryMass),
    atPower: jet(lib, FILL, { type: 'wings', from: 45, push: 157e3 }),
    // (Off a catapult the wings of the game's jet have to do.)
    launched: jet(lib, FILL, null),
    launchedAtPower: jet(lib, FILL, { type: 'wings', from: 1e3 * FAST, push: 157e3 }),
    launchedHeavy: jet(lib, HEAVY - lib.parts['carrier-jet']!.dryMass, null),
  });
  s.deps = { ...s.deps, rules: { ...s.deps.rules, person: personRulesOf(lib) } };
});

const vessel = (island: Island, id: string): Vessel => island.member(id)!.vessel;
function gear<K extends 'hook' | 'launchBar'>(island: Island, id: string, type: K): K extends 'hook' ? HookModuleState : LaunchBarModuleState {
  return vessel(island, id).parts[0]!.modules.find((m) => m.type === type) as never;
}
/** A point of a member's axes seen from the hull. */
function onDeck(island: Island, id: string, p: Vec3 = v3.zero()): Vec3 {
  const hull = vessel(island, HULL);
  const v = vessel(island, id);
  return quat.rotateInv(hull.q, v3.sub(v3.add(v.r, quat.rotate(v.q, p)), hull.r));
}
const standing = (kind: string): number => (kind === JET ? standsAt(s.defs, JET) : STANDS);

let seq = 0;
/** Null when it was done, else what the pilot is told. */
function press(island: Island, id: string, who = PILOT, arg: ActionArg = { kind: 'none' }): string | null {
  const seat = island.seatOf(who)!;
  const said = island.applyInput({ kind: 'act', station: seat.number, action: seat.profile!.actions.findIndex((a) => a.id === id), arg, tick: island.tick, accountId: who, seq: ++seq });
  return said.accepted ? (said.outcome?.ok === true ? null : (said.outcome?.reason ?? 'nothing')) : (said.reason ?? 'nothing');
}
/** The pilot puts the flaps out, and the slats with them; and they are. */
function flapsOut(island: Island, id: string, who = PILOT): void {
  for (let i = 0; i < 2; i++) expect(press(island, 'flapsOut', who)).toBeNull();
  const { def, modules } = vessel(island, id).parts[0]!;
  modules.forEach((m, i) => {
    const of = def.modules[i]!;
    if (m.type === 'surface' && of.type === 'surface' && ['flap', 'lef'].includes(of.channel)) m.at = 1;
  });
}
/** The engine runs, and its pilot has the lever here. */
function power(island: Island, lever: number): void {
  expect(press(island, 'engine')).toBeNull();
  const { number, def } = [...controlProfiles(s.defs).values()].find((p) => p.def.id === 'aircraft')!;
  const values = def.channels.map((c) => (c.id === 'power' ? stepsOf(c, lever) : 0));
  const got = island.applyInput({ kind: 'controls', station: island.seatOf(PILOT)!.number, controls: { profile: number, values }, tick: island.tick, accountId: PILOT, seq: ++seq });
  expect(got.accepted, got.reason).toBe(true);
}

interface Wire {
  number: number;
  middle: Vec3;
  /** Along it, and the way a craft goes over it, in the axes of the hull. */
  line: Vec3;
  over: Vec3;
  def: WireModuleDef;
}
function wires(): Wire[] {
  const { form, modules } = s.defs.parts['hull']!;
  const mark = (id: string): Vec3 => v3.fromTuple(form!.marks.find((m) => m.id === id)!.at);
  return modules.flatMap((def, number) => {
    if (def.type !== 'wire') return [];
    const [a, b] = [mark(def.from), mark(def.to)];
    const line = v3.normalize(v3.sub(b, a));
    return [{ number, middle: v3.lerp(a, b, 0.5), line, over: v3.normalize(v3.cross(v3.unitZ(), line)), def }];
  });
}

interface Approach {
  kind?: string;
  /** Against the deck, m/s; how fast it comes down; m beside the middle, and how far before the first wire it comes down. */
  speed: number;
  sink: number;
  beside: number;
  short: number;
  /** How long before the deck it starts; with a pilot the hook is theirs, else it is down. */
  seconds?: number;
  pilot?: string;
}
function comesIn(island: Island, id: string, { kind = 'jet', speed, sink, beside, short, seconds = 0.7, pilot }: Approach): void {
  const hull = vessel(island, HULL);
  const first = wires()[0]!;
  const v = box(s, 'earth', kind, id, DECK_TOP + standing(kind) + seconds * sink, hull);
  const at = v3.addScaled(v3.addScaled(first.middle, first.line, beside), first.over, -short - seconds * speed);
  v.r = v3.add(v.r, quat.rotate(hull.q, { x: at.x, y: at.y, z: 0 }));
  v.q = quat.mul(hull.q, quat.fromAxisAngle(v3.unitZ(), Math.atan2(-first.over.x, first.over.y)));
  v.v = v3.add(v3.add(hull.v, v3.cross(quat.rotate(hull.q, hull.w), v3.sub(v.r, hull.r))), quat.rotate(hull.q, v3.addScaled(v3.scale(first.over, speed), v3.unitZ(), -sink)));
  const hook = v.parts[0]!.modules.find((m) => m.type === 'hook') as HookModuleState;
  if (pilot === undefined) {
    hook.down = true;
    hook.swing = 1;
  }
  island.add(v, pilot === undefined ? {} : { pilot, attended: true });
}

/** Where the point of the hook is seen from the hull. */
function hookPoint(island: Island, id: string): Vec3 {
  const def = vessel(island, id).parts[0]!.def.modules.find((m): m is HookModuleDef => m.type === 'hook')!;
  const pivot = v3.fromTuple(def.pivot);
  const arm = v3.sub(v3.fromTuple(def.at), pivot);
  const swung = Math.atan2(-arm.z, -arm.y) * gear(island, id, 'hook').swing;
  return onDeck(island, id, v3.add(pivot, v3.scale({ x: 0, y: -Math.cos(swung), z: -Math.sin(swung) }, v3.len(arm))));
}

/** The first wire a hook that goes from one place to the next passes over, low enough to take it. */
function firstOver(from: Vec3, to: Vec3): number | null {
  const passed = wires().flatMap(({ number, middle, line, over, def }) => {
    const [a, b] = [from, to].map((p) => v3.dot(v3.sub(p, middle), over));
    if (!(a! < 0 && b! >= 0)) return [];
    const at = v3.sub(v3.lerp(from, to, a! / (a! - b!)), middle);
    return at.z <= def.height && Math.abs(v3.dot(at, line)) <= 6 ? [{ number, share: a! / (a! - b!) }] : [];
  });
  return passed.sort((x, y) => x.share - y.share)[0]?.number ?? null;
}

const afloat = new Map<string, { of: Setup; bytes: Uint8Array }>();
/** A ship that has found its place in the swell and goes at 14 m/s, or at 5. */
function under(hull: 'hull' | 'slow'): { of: Setup; island: Island } {
  let at = afloat.get(hull);
  if (at === undefined) {
    const defs = { ...s.defs, vehicles: { ...s.defs.vehicles, hull: s.defs.vehicles[hull]! } };
    const of = { ...s, defs, deps: { ...s.deps, defs } };
    afloat.set(hull, (at = { of, bytes: floatingHull(of, 40).encode() }));
  }
  return { of: at.of, island: decodeIsland(at.of.deps, at.bytes) };
}
/** Every ship that meets an aircraft is somewhere else in the swell. */
function* seas(): Generator<Island> {
  const { of, island } = under('hull');
  for (;;) {
    yield decodeIsland(of.deps, island.encode());
    for (let i = 0; i < 137; i++) island.step();
  }
}

/** What the ship shows of its deck gear. */
function shown(island: Island, name: string): number {
  const { names, values } = channelsOf(vessel(island, HULL).parts[0]!)!;
  return values[names.indexOf(name)]!;
}

describe('a hook', () => {
  it('takes the wire its way over the deck crosses first, in 24 approaches: the server, a page that follows and a page 150 ms behind all name the same at the same moment', () => {
    const at = seas();
    const taken: (number | null)[] = [];
    for (let k = 0; k < 24; k++) {
      const server = at.next().value as Island;
      comesIn(server, 'a', { speed: 45 + ((k * 7) % 26), sink: 2.5 + (k % 4) * 0.5, beside: ((k * 5) % 11) - 5, short: 8 - ((k * 11) % 58) });
      server.recordOps = true;
      const page = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
      const pending: AppliedOp[] = [];
      const kept: Uint8Array[] = [];
      let crossed: number | null = null;
      let before = hookPoint(server, 'a');
      let when = 0;
      for (let i = 0; i < 220 && when === 0; i++) {
        kept.push(server.encode());
        stepBoth(server, page, pending);
        const now = hookPoint(server, 'a');
        crossed ??= firstOver(before, now);
        before = now;
        const { engaged, wire } = gear(server, 'a', 'hook');
        expect(gear(page, 'a', 'hook'), `approach ${k}`).toEqual(gear(server, 'a', 'hook'));
        expect(engaged === null ? null : wire, `approach ${k}, tick ${i}`).toBe(crossed);
        if (crossed !== null) when = i + 1;
      }
      taken.push(crossed);
      if (when === 0) continue;
      const behind = decodeIsland(s.deps, kept[Math.max(0, when - LAG)]!, { mode: 'predict' });
      for (let i = Math.min(when, LAG); i > 0; i--) {
        expect(gear(behind, 'a', 'hook').engaged, `approach ${k}, ${i} ticks before`).toBeNull();
        behind.step();
      }
      expect(gear(behind, 'a', 'hook'), `approach ${k}`).toEqual(gear(server, 'a', 'hook'));
    }
    // Each of the four is taken by some, and nearly nobody goes past them all.
    expect(new Set(taken.filter((x) => x !== null)).size).toBe(4);
    expect(taken.filter((x) => x === null).length).toBeLessThan(4);
  });

  it('stops 15.7 t and 23.5 t, with the engines off or at full power, inside the run of the wire, upright; then lets go, and the wire is ready again 20 s later', () => {
    const at = seas();
    for (const [kind, speed] of [['jet', 62], ['heavy', 62], ['atPower', 55], ['light', 48]] as const) {
      const island = at.next().value as Island;
      comesIn(island, 'a', { kind, speed, sink: 3, beside: 3, short: 5 });
      const wire = wires()[0]!;
      const hook = gear(island, 'a', 'hook');
      let ticks = 0;
      let run = 0;
      const speedOver = (): number => {
        const p = onDeck(island, 'a');
        island.step();
        return v3.dist(onDeck(island, 'a'), p) * 120;
      };
      let last = 0;
      while ((hook.engaged === null || hook.resetUntil === 0) && ticks++ < 1200) {
        last = speedOver();
        run = Math.max(run, hook.run);
      }
      expect(hook.wire, kind).toBe(wire.number);
      expect(last, kind).toBeLessThan(0.6);
      expect(run, kind).toBeGreaterThan(40);
      expect(run, kind).toBeLessThan(wire.def.runout);
      const up = quat.rotate(vessel(island, 'a').q, v3.unitZ());
      expect(v3.angle(up, vessel(island, 'a').r) / DEG, kind).toBeLessThan(8);
      for (let i = 0; i < 240; i++) island.step();
      expect(hook, kind).toMatchObject({ down: false, force: 0 });
      expect(hook.engaged, kind).not.toBeNull();
      if (kind !== 'heavy') continue;
      for (let i = 0; i < 18 * 120; i++) island.step();
      expect(hook, kind).not.toMatchObject({ engaged: null });
      for (let i = 0; i < 1.5 * 120; i++) island.step();
      expect(hook, kind).toMatchObject({ engaged: null, swing: 0 });
    }
  });

  it('does not hold what is too heavy and fast for the wire: the craft goes on nearly as fast', () => {
    const island = seas().next().value as Island;
    comesIn(island, 'a', { kind: 'heavy', speed: 76, sink: 3, beside: 0, short: 5 });
    const hook = gear(island, 'a', 'hook');
    for (let i = 0; i < 240; i++) island.step();
    expect(hook).toMatchObject({ engaged: expect.any(String), force: 0 });
    const p = onDeck(island, 'a');
    island.step();
    expect(v3.dist(onDeck(island, 'a'), p) * 120).toBeGreaterThan(70);
  });

  it('goes down and up by the lever of its pilot, comes up by itself when the craft stands, and the lever says so; the ship shows which wire is under load', () => {
    const island = seas().next().value as Island;
    comesIn(island, 'a', { speed: 55, sink: 3, beside: 0, short: 5, seconds: 2, pilot: PILOT });
    const seat = island.seatOf(PILOT)!;
    const action = seat.profile!.actions.findIndex((a) => a.id === 'hook');
    const channel = seat.profile!.channels.findIndex((c) => c.id === 'hook');
    const lever = (): number => island.seatOf(PILOT)!.station!.controls.values[channel]!;
    expect(island.applyInput({ kind: 'act', station: seat.number, action, arg: { kind: 'none' }, tick: island.tick, accountId: PILOT, seq: 1 }).outcome?.ok).toBe(true);
    for (let i = 0; i < 180; i++) island.step();
    expect([lever(), gear(island, 'a', 'hook').swing]).toEqual([1, 1]);
    for (let i = 0; i < 180; i++) island.step();
    expect(shown(island, 'wire-1.load')).toBeGreaterThan(0.2);
    expect(shown(island, 'wire-1.speed')).toBeGreaterThan(20);
    expect(shown(island, 'wire-2.load')).toBe(0);
    for (let i = 0; i < 8 * 120; i++) island.step();
    expect([lever(), gear(island, 'a', 'hook').swing, shown(island, 'wire-1.load')]).toEqual([0, 0, 0]);
  });

  it('stops the jet of the game, which its own law flies down to a deck under way: it stands upright on its own wheels, and a page that follows has the same wire', () => {
    const at = seas();
    for (const short of [-20, -29, -38]) {
      const which = `${-short} m behind the first wire`;
      const server = at.next().value as Island;
      comesIn(server, 'a', { kind: JET, speed: 56, sink: 4.2, beside: 2, short, seconds: 3, pilot: PILOT });
      const v = vessel(server, 'a');
      v.q = quat.mul(v.q, quat.fromAxisAngle(v3.unitX(), 5 * DEG));
      v.w = v3.zero();
      for (const m of v.parts[0]!.modules) if (m.type === 'airEngine') Object.assign(m, { lit: true, spool: 0.5 });
      power(server, 0.35);
      flapsOut(server, 'a');
      expect(press(server, 'hook')).toBeNull();
      expect(press(server, 'holdPath', PILOT, { kind: 'number', value: -3.5 * DEG })).toBeNull();
      expect(press(server, 'holdSpeed', PILOT, { kind: 'number', value: 70 })).toBeNull();
      server.recordOps = true;
      const page = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
      const pending: AppliedOp[] = [];
      const hook = gear(server, 'a', 'hook');
      let crossed: number | null = null;
      let before = hookPoint(server, 'a');
      for (let i = 0; i < 1200 && hook.resetUntil === 0; i++) {
        stepBoth(server, page, pending);
        const now = hookPoint(server, 'a');
        crossed ??= firstOver(before, now);
        before = now;
        expect(gear(page, 'a', 'hook'), `${which}, tick ${i}`).toEqual(hook);
        expect(hook.engaged === null ? null : hook.wire, `${which}, tick ${i}`).toBe(crossed);
      }
      expect(crossed, which).not.toBeNull();
      expect(hook.run, which).toBeLessThan(wires()[crossed!]!.def.runout);
      expect(v3.dist(v.v, vessel(server, HULL).v), which).toBeLessThan(1);
      expect(v.contact.anyContact, which).toBe(true);
      expect(v3.angle(quat.rotate(v.q, v3.unitZ()), v.r) / DEG, which).toBeLessThan(5);
    }
  });

  it('has a wire to itself: of two that cross one at the same moment only one keeps it, whoever comes a moment later does not get it, and the other takes the next, on the server and on a page', () => {
    const at = seas();
    for (const [names, behind] of [[['a', 'b'], 0], [['a', 'b'], 6], [['b', 'a'], 6]] as const) {
      const server = at.next().value as Island;
      comesIn(server, names[0], { speed: 55, sink: 3, beside: -5.9, short: 5 });
      comesIn(server, names[1], { speed: 55, sink: 3, beside: 5.9, short: 5 + behind });
      server.recordOps = true;
      const page = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
      const pending: AppliedOp[] = [];
      for (let i = 0; i < 200; i++) {
        stepBoth(server, page, pending);
        for (const id of names) expect(gear(page, id, 'hook'), `${id}, tick ${i}`).toEqual(gear(server, id, 'hook'));
      }
      const [first, second] = wires();
      expect(names.map((id) => gear(server, id, 'hook').wire)).toEqual([first!.number, second!.number]);
    }
  });
});

describe('a catapult', () => {
  /** From where to where one runs, in the axes of the hull. */
  function track(catapult: number): [Vec3, Vec3] {
    const { form, modules } = s.defs.parts['hull']!;
    const def = modules.filter((m) => m.type === 'catapult')[catapult]!;
    return [def.from, def.to].map((id) => v3.fromTuple(form!.marks.find((m) => m.id === id)!.at)) as [Vec3, Vec3];
  }
  /** Somebody on foot on the deck. */
  const onFoot = (account: string, p: Vec3): Person => ({
    id: account, account, frame: { kind: 'part', craft: HULL, part: 'box' }, mode: 'stand', p, v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
    timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up: v3.unitZ(), hold: null,
    body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [],
  });
  /** A jet with its pilot, its launch bar at the shuttle of a catapult, `off` m behind it and `askew` degrees. */
  function onShuttle(island: Island, kind: string, id: string, { catapult = 0, off = 0, askew = 0, pilot = PILOT } = {}): void {
    const [a, b] = track(catapult);
    const way = v3.normalize(v3.sub(b, a));
    const hull = vessel(island, HULL);
    const v = box(s, 'earth', kind, id, DECK_TOP + standing(kind) - 0.05, hull);
    const turn = quat.fromAxisAngle(v3.unitZ(), Math.atan2(-way.x, way.y) + askew * DEG);
    const bar = s.defs.parts[kind]!.modules.find((m) => m.type === 'launchBar')!;
    const at = v3.sub(v3.addScaled(a, way, -off), quat.rotate(turn, { ...v3.fromTuple(bar.at), z: 0 }));
    const over = quat.rotate(hull.q, { x: at.x, y: at.y, z: 0 });
    v.r = v3.add(v.r, over);
    v.v = v3.add(v.v, v3.cross(quat.rotate(hull.q, hull.w), over));
    v.q = quat.mul(hull.q, turn);
    island.add(v, { pilot, attended: true });
  }
  const run = (island: Island, seconds: number): void => {
    for (let i = 0; i < seconds * 120; i++) island.step();
  };
  /** Where the shield behind the first catapult goes, degrees up. */
  const shield = (island: Island): number => {
    const p = vessel(island, HULL).parts[0]!;
    const drive = driveFor(p, 'shield-1')!;
    return aimOf(drive, driveState(p, drive));
  };
  /** What the wings of the jet give at an airspeed with the nose 12 degrees up and flaps and slats out, as a share of its weight. */
  function carried(island: Island, id: string, speed: number): number {
    const v = vessel(island, id);
    const frame = buildAirframe(v.parts)!;
    const { com, mass } = v.mp;
    const [sin, cos] = [Math.sin(12 * DEG), Math.cos(12 * DEG)];
    const out = new Float64Array(9);
    const controls = Float64Array.from(frame.channels, (c) => (c.kind === 'servo' && ['flap', 'lef'].includes(c.name) ? 1 : 0));
    airframeForces(frame, { density: v.aero.density, sound: 340, vx: 0, vy: speed * cos, vz: -speed * sin, wx: 0, wy: 0, wz: 0, cx: com.x, cy: com.y, cz: com.z, height: Infinity, ux: 0, uy: 0, uz: 1 }, controls, new Float64Array(frame.discs.length), out);
    return (out[1]! * sin + out[2]! * cos) / (mass * 9.81);
  }

  it('sends 15.7 t and 23.5 t off, from a ship at 14 m/s and at 5, at a speed at which their wings carry them, whatever the engines do; what is too heavy for the wind is told so and stays', () => {
    for (const [hull, kind] of [['hull', 'launched'], ['hull', 'launchedHeavy'], ['slow', 'launched'], ['slow', 'launchedAtPower'], ['slow', 'launchedHeavy']] as const) {
      const which = `${kind} from the ${hull} ship`;
      const { of, island } = under(hull);
      onShuttle(island, kind, 'a', { off: 0.6 });
      flapsOut(island, 'a');
      expect(press(island, 'launch'), which).toBe('Hook up to a catapult first');
      expect(press(island, 'catapult'), which).toBeNull();
      run(island, 3);
      const told = press(island, 'launch');
      if (hull === 'slow' && kind === 'launchedHeavy') {
        expect(told).toMatch(/^Too heavy for this wind: it needs \d+ m\/s off the deck, the catapult gives 81$/);
        run(island, 5);
        expect(gear(island, 'a', 'launchBar').phase).toBe('on');
        continue;
      }
      expect(told, which).toBeNull();
      const { vEnd } = gear(island, 'a', 'launchBar');
      const page = decodeIsland(of.deps, island.encode(), { mode: 'predict' });
      const [from, to] = track(0);
      let ticks = 0;
      let furthest = 0;
      for (; gear(island, 'a', 'launchBar').phase === 'stroke' && ticks < 1200; ticks++) {
        island.step();
        page.step();
        expect(gear(page, 'a', 'launchBar'), which).toEqual(gear(island, 'a', 'launchBar'));
        // The shuttle goes with the bar.
        furthest = Math.max(furthest, shown(island, 'c1.shuttle'));
        if (gear(island, 'a', 'launchBar').phase === 'stroke') expect(Math.abs(shown(island, 'c1.shuttle') - gear(island, 'a', 'launchBar').s), which).toBeLessThan(1);
      }
      expect(Math.abs(furthest - v3.dist(from, to)), which).toBeLessThan(2);
      const v = vessel(island, 'a');
      expect(ticks / 120, which).toBeLessThan(3.5);
      expect(Math.abs(v3.dist(v.v, vessel(island, HULL).v) - vEnd), which).toBeLessThan(2);
      const share = carried(island, 'a', v3.len(v.aero.airVelocity));
      expect(share, which).toBeGreaterThan(1.1);
      expect(share, which).toBeLessThan(1.45);
    }
  });

  it('sends the jet of the game off on its own wheels, and it flies away over the bow with its pilot\'s hands off the stick', () => {
    const { island } = under('hull');
    onShuttle(island, JET, 'a', { off: 0.6 });
    flapsOut(island, 'a');
    run(island, 1);
    expect(press(island, 'catapult')).toBeNull();
    power(island, 1);
    run(island, 3);
    expect(press(island, 'launch')).toBeNull();
    const { vEnd } = gear(island, 'a', 'launchBar');
    let fastest = 0;
    while (gear(island, 'a', 'launchBar').phase === 'stroke') {
      island.step();
      fastest = Math.max(fastest, v3.dist(vessel(island, 'a').v, vessel(island, HULL).v));
    }
    expect(Math.abs(fastest - vEnd)).toBeLessThan(2);
    let lowest = Infinity;
    for (let i = 0; i < 15 * 120; i++) {
      island.step();
      lowest = Math.min(lowest, onDeck(island, 'a').z - DECK_TOP);
    }
    // (The deck is some 15 m over the sea.)
    expect(lowest).toBeGreaterThan(-5);
    expect(v3.len(vessel(island, 'a').aero.airVelocity)).toBeGreaterThan(150);
  });

  it('of a ship under way lets the wheels of the jet roll as fast as it goes over the deck, also the one that stands on the shuttle', async () => {
    const sea = openSea(await loadLibrary());
    const island = underWay(sea, { a: { x: 0, y: 0, heading: 120 * DEG, speed: 9 }, b: { x: 9850, y: -1740, heading: 45 * DEG, speed: 6 } });
    island.add(parkedOn(sea, island, 'jet', 'a', 8.3, 40, 3 * DEG, 0.8), { pilot: 'pilot', attended: true });
    const decks = { a: deckOf(sea.defs), b: deckOf(sea.defs) };
    const pilot = new DeckPilot(seatIn(sea, island, 'pilot'), { from: 'a', to: 'b', approach: 70 });
    let rolled = 0;
    for (let i = 0; i < 60 * 120 && pilot.stage !== 'climb'; i++) {
      island.step();
      if (i % 2 === 0) pilot.see(seenIn(sea, island, 'jet', decks));
      if (pilot.stage !== 'shot') continue;
      const over = v3.dist(vessel(island, 'jet').v, vessel(island, 'a').v);
      for (const { state } of structureOf(vessel(island, 'jet')).fitted.wheels) {
        if (state.surface === 0) continue;
        rolled++;
        expect(Math.abs(Math.hypot(state.ahead, state.aside) - over), `at ${over.toFixed(1)} m/s`).toBeLessThan(0.5);
      }
    }
    expect(pilot.stage).toBe('climb');
    expect(rolled).toBeGreaterThan(300);
  });

  it('takes only who stands on the shuttle and in line, one at a time, and nobody is shot off while somebody stands before the wheels', () => {
    const { island } = under('hull');
    onShuttle(island, 'launched', 'far', { catapult: 0, off: 3 });
    expect(press(island, 'catapult')).toBe('Roll on to the shuttle first');
    island.remove('far', 'removed');
    onShuttle(island, 'launched', 'askew', { catapult: 0, askew: 9 });
    expect(press(island, 'catapult')).toBe('Line up with the catapult first');
    island.remove('askew', 'removed');

    onShuttle(island, JET, 'a');
    flapsOut(island, 'a');
    run(island, 1);
    expect(press(island, 'catapult')).toBeNull();
    power(island, 1);
    const [from, to] = track(0);
    const before = v3.lerp(from, to, 0.4);
    expect(island.applyInput(input(island.tick, { kind: 'enter', person: encodePerson(onFoot('eve', before)) } as never, 'eve'))).toMatchObject({ accepted: true });
    run(island, 1);
    expect(press(island, 'launch')).toBe('Somebody is on the track');
    expect(shield(island)).toBe(50);
    expect(island.applyInput(input(island.tick, { kind: 'exit', account: 'eve' } as never, 'eve'))).toMatchObject({ accepted: true });
    expect(press(island, 'launch')).toBeNull();
    run(island, 4);
    expect(shield(island)).toBe(0);
    // Until the catapult is ready again the shield is whoever's who stands at its panel.
    const panel = (to: number): InputReceipt => island.applyInput(input(island.tick, { kind: 'joint', key: { craft: HULL, part: 'box' }, joint: 'shield-1', to } as never));
    expect(panel(50)).toMatchObject({ accepted: true });
    run(island, 1);
    expect(shield(island)).toBe(50);
    expect(panel(0)).toMatchObject({ accepted: true });
    // The next one waits until the shuttle is back; beside it another is ready.
    onShuttle(island, 'launched', 'b', { pilot: 'bea' });
    run(island, 1);
    expect(press(island, 'catapult', 'bea')).toBe('This catapult is not ready yet');
    island.remove('b', 'removed');
    onShuttle(island, 'launched', 'c', { catapult: 1, pilot: 'cem' });
    run(island, 1);
    expect(press(island, 'catapult', 'cem')).toBeNull();
    run(island, 41);
    onShuttle(island, 'launched', 'd', { pilot: 'dan' });
    expect(press(island, 'catapult', 'dan')).toBeNull();
    expect(shield(island)).toBe(50);
    // Who changes their mind is let go.
    expect(press(island, 'catapult', 'dan')).toBeNull();
    expect(gear(island, 'd', 'launchBar')).toMatchObject({ phase: 'off', engaged: null });
    expect(shield(island)).toBe(0);
  });

  it('shoots nobody off while a wing would take somebody along, or another craft stands on the way', () => {
    const { island } = under('hull');
    onShuttle(island, JET, 'a');
    flapsOut(island, 'a');
    run(island, 1);
    expect(press(island, 'catapult')).toBeNull();
    power(island, 1);
    const [from, to] = track(0);
    const way = v3.normalize(v3.sub(to, from));
    const wing = s.defs.parts[JET]!.bounds.radius;
    /** Somebody comes so far to the side of the track. */
    const beside = (who: string, off: number): void => {
      const at = v3.addScaled(v3.lerp(from, to, 0.3), v3.cross(way, v3.unitZ()), off);
      expect(island.applyInput(input(island.tick, { kind: 'enter', person: encodePerson(onFoot(who, at)) } as never, who))).toMatchObject({ accepted: true });
      run(island, 0.1);
    };
    for (const side of [-1, 1]) {
      beside('eve', side * wing * 0.9);
      expect(press(island, 'launch')).toBe('Somebody is on the track');
      expect(island.applyInput(input(island.tick, { kind: 'exit', account: 'eve' } as never, 'eve'))).toMatchObject({ accepted: true });
    }
    onShuttle(island, 'launched', 'parked', { off: -0.5 * v3.dist(from, to), pilot: 'bea' });
    run(island, 0.1);
    expect(press(island, 'launch')).toBe('Something stands on the track');
    island.remove('parked', 'removed');
    // Who watches from a step beyond the wings is in nobody's way, and neither is the next one on the other catapult.
    onShuttle(island, 'launched', 'next', { catapult: 1, pilot: 'bea' });
    beside('eve', wing + 1.5);
    beside('ivo', -wing - 1.5);
    const stood = island.persons.map(({ person }) => ({ ...person.p }));
    expect(press(island, 'launch')).toBeNull();
    run(island, 4);
    expect(onDeck(island, 'a').y).toBeGreaterThan(to.y);
    for (const { person } of island.persons) expect(v3.dist(person.p, stood.shift()!)).toBeLessThan(1e-3);
  });

  /** It is at rest where it stands: on the deck, or, with its nose wheel on it, on the shuttle. */
  function sleeps(island: Island, id: string, on: 'deck' | 'shuttle' = 'deck'): void {
    const v = vessel(island, id);
    const at = on === 'deck' ? { x: 0, y: 0, z: 0 } : v3.addScaled(track(0)[0], v3.normalize(v3.sub(track(0)[1], track(0)[0])), shown(island, 'c1.shuttle'));
    v.hold = holdOn('asleep', { kind: 'part', craft: HULL, part: 'box', ...(on === 'shuttle' && { joint: 'c1-shuttle' }) }, v3.sub(onDeck(island, id), at), quat.mul(quat.conj(vessel(island, HULL).q), v.q));
    v.surface = 'landed';
  }

  it('sends off a jet that fell asleep on the shuttle, which nobody else has got meanwhile, as fast as one that is awake, in the same wind', () => {
    for (const kind of ['launched', 'launchedHeavy']) {
      const [awake, asleep] = [false, true].map((rests) => {
        const which = `${kind}, ${rests ? 'asleep' : 'awake'}`;
        const { island } = under('hull');
        onShuttle(island, kind, 'a');
        flapsOut(island, 'a');
        run(island, 1);
        expect(press(island, 'catapult'), which).toBeNull();
        run(island, 2);
        if (rests) {
          sleeps(island, 'a');
          run(island, 30);
          expect(vessel(island, 'a').hold, which).toMatchObject({ kind: 'asleep' });
          onShuttle(island, 'launched', 'b', { pilot: 'bea' });
          expect(press(island, 'catapult', 'bea')).toBe('This catapult is not ready yet');
          island.remove('b', 'removed');
        }
        expect(press(island, 'launch'), which).toBeNull();
        const { vEnd } = gear(island, 'a', 'launchBar');
        let fastest = 0;
        for (let i = 0; i < 400; i++) {
          island.step();
          fastest = Math.max(fastest, v3.dist(vessel(island, 'a').v, vessel(island, HULL).v));
        }
        expect(Math.abs(fastest - vEnd), which).toBeLessThan(2);
        return vEnd;
      });
      expect(Math.abs(asleep! - awake!), kind).toBeLessThan(1);
    }
  });

  it('draws a jet that sleeps with its nose wheel on the shuttle softly to where the stroke begins, and leaves it there when it is let go, on the server and on a page', () => {
    const { of, island } = under('hull');
    island.recordOps = true;
    onShuttle(island, 'launched', 'a', { off: -0.7 });
    run(island, 1);
    sleeps(island, 'a', 'shuttle');
    run(island, 1);
    const [from, to] = track(0);
    const way = v3.normalize(v3.sub(to, from));
    const bar = v3.fromTuple(s.defs.parts['launched']!.modules.find((m) => m.type === 'launchBar')!.at);
    const along = (seen = island): number => v3.dot(v3.sub(onDeck(seen, 'a', bar), from), way);
    let page: Island;
    let pending: AppliedOp[];
    const opened = (): void => {
      page = decodeIsland(of.deps, island.encode(), { mode: 'predict' });
      pending = [];
    };
    const goes = (seconds: number): void => {
      for (let i = 0, was = along(); i < seconds * 120; i++, was = along()) {
        stepBoth(island, page, pending);
        expect(Math.abs(along() - was) * 120, `tick ${i}`).toBeLessThan(0.6);
        expect(Math.abs(along(page) - along()), `tick ${i}`).toBeLessThan(1e-3);
      }
    };
    expect(along()).toBeGreaterThan(0.6);
    opened();
    expect(press(island, 'catapult')).toBeNull();
    goes(5);
    expect(Math.abs(along())).toBeLessThan(0.05);
    expect(shown(island, 'c1.shuttle')).toBe(0);
    sleeps(island, 'a', 'shuttle');
    opened();
    goes(2);
    expect(press(island, 'catapult')).toBeNull();
    goes(2);
    expect(gear(island, 'a', 'launchBar').phase).toBe('off');
    expect(Math.abs(along())).toBeLessThan(0.05);
  });
});
