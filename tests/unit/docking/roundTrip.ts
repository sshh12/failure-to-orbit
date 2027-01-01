/**
 * AN ISLAND'S STATE IS ITS BYTES - THE ROUND TRIP AT EVERY TICK (builder 20). A scene is flown
 * twice from one start: AS IT IS, and WITH ITS ISLAND ENCODED AND DECODED BEFORE EVERY TICK (`decodeIsland(deps,
 * island.encode())` takes the island's place, then it steps). The law (a server's restore after a kill and every replica
 * stand on it): a decoded island stepped one tick is the island that was stepped without being encoded, TO THE BIT. So at
 * every tick the two flights' bytes are one; the first tick at which they are not is a fault - something the step reads is
 * not in the bytes, or is in them rounded, or is made again at decode in another order - and it is named with the members
 * and the fields that differ.
 *
 * The flights give both islands the same inputs at the same ticks (`Flight.drive`, stamped with a sequence of the scene's
 * own, never the helpers' running one) and nothing else. (A read that builds a structure writes no byte since builder 24 -
 * readNoWrite.test.ts holds it; until then `structureOf` gave a vessel the carried block it states in its bytes.) Every
 * flight is bounded by a count of ticks (`RoundTripScene.ticks`) and may end sooner when the
 * flight as it is says it is over (`Flight.done`: every member asleep a while, or none left).
 */
import { appendFileSync } from 'node:fs';
import type { SimEvent } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { tickOfInstant, utOfTick } from '@/sim/clock';
import { createIsland, decodeIsland, type AdvanceReport, type BodyFrames, type Island, type IslandDeps, type IslandInput } from '@/sim/island';
import { applyPose, applyStartResources, landedPose, statePose } from '@/sim/island/scenarioStart';
import { placeStart, scenarioOf, warmStartSurface } from '@/sim/island/start';
import { drivesOf, driveState, sendDrive } from '@/sim/modules/drive';
import { assembleVessel, seededCraftIds, type Vessel } from '@/sim/vessel';
import { flatTerrain } from '../session/fixtures';
import { controls, input, PILOT, type Setup, type Unstamped } from '../sim-island/helpers';
import { dockScene, middle } from './dockScenes';
import { craftOf, place, type Drop } from './hardFall';
import { islandOf, pileAHostWelds, pileAHostWeldsAndBreaks, pileTheWeldRuleTakes, shedPieces, wreckOfTens, type SharedScene } from './wreckScenes';

const TPS = 120;

/** One flight of a scene: its island at the start, and what it is given and when it is over (each flight has its own). */
export interface Flight {
  island: Island;
  /**
   * Give the island, as it stands before the step that ends tick `k + 1` of the flight, its inputs (`last`: the report of the
   * step before). Returns the events its inputs made at once (an undock's), counted with the flight's.
   */
  drive?(island: Island, k: number, last: AdvanceReport | null): readonly SimEvent[] | void;
  /** The flight as it is is over after the step that ends tick `k + 1` (read on the flight that is not encoded). */
  done?(island: Island, k: number, last: AdvanceReport): boolean;
}

export interface RoundTripScene {
  name: string;
  /** What the island is decoded with (the scene's rules and terrain). */
  deps: IslandDeps;
  /** The counted bound, ticks. */
  ticks: number;
  /** A flight of the scene from its start, made anew for each of the two flights (a scene takes its own vessels). */
  flight(): Flight;
}

export interface RoundTrip {
  scene: string;
  /** Ticks flown (both flights). */
  ticks: number;
  /** The first tick whose bytes differ: `k` (the step that ends tick k + 1 of the flight), the island's tick, what differs. Null: none. */
  differs: { k: number; tick: number; what: string[] } | null;
  /** The flight's events by type (what it went through), and its most members at a tick's end. */
  events: Record<string, number>;
  members: number;
  /** Ticks at whose end a member stood on a collapsed leg in contact with the ground (the remnant of request contact-docking-13). */
  crushedContact: number;
}

const SKIP = new Set(['def', 'struct', 'defs', 'rt']);

/** The fields in which `a` and `b` differ (numbers by their bits), as `path: a | b`; at most `cap`. */
export function fieldsThatDiffer(a: unknown, b: unknown, path: string, out: string[], cap = 40, seen = new Set<unknown>()): void {
  if (out.length >= cap) return;
  if (typeof a === 'number' && typeof b === 'number') {
    if (!Object.is(a, b)) out.push(`${path}: ${a} | ${b}`);
    return;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    if (a !== b && typeof a !== 'function') out.push(`${path}: ${String(a)} | ${String(b)}`);
    return;
  }
  if (seen.has(a)) return;
  seen.add(a);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    if (SKIP.has(k)) continue;
    fieldsThatDiffer((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`, out, cap, seen);
  }
}

const same = (x: Uint8Array, y: Uint8Array): boolean => x.length === y.length && x.every((v, i) => v === y[i]);

/** What differs between the islands `a` (as it is) and `b` (round-tripped): their members by id, field by field. */
function whatDiffers(a: Island, b: Island, x: Uint8Array, y: Uint8Array): string[] {
  const out: string[] = [];
  const ids = (i: Island): string => i.members.map((m) => m.vessel.id).join(',');
  if (ids(a) !== ids(b)) out.push(`members: ${ids(a)} | ${ids(b)}`);
  for (const m of a.members) {
    const n = b.member(m.vessel.id);
    if (n) fieldsThatDiffer(m, n, m.vessel.id, out);
  }
  if (out.length === 0) {
    let at = 0;
    while (at < x.length && at < y.length && x[at] === y[at]) at++;
    out.push(`no member's field: the island's own bytes from byte ${at} (${x.length} | ${y.length} B)`);
  }
  return out;
}

/** A collapsed leg of a member standing in contact with the ground at a tick's end (read from the module states alone). */
function onCrushedLeg(island: Island): boolean {
  for (const m of island.members) {
    for (const p of m.vessel.parts) {
      for (const ms of p.modules) if (ms.type === 'legs' && ms.broken.some((b, l) => b && ms.contact[l])) return true;
    }
  }
  return false;
}

/** Fly `sc` as it is and round-tripped at every tick; stop at the first tick whose bytes differ, at `done`, or at the bound. */
export function flyRoundTrip(sc: RoundTripScene): RoundTrip {
  const plain = sc.flight();
  const trip = sc.flight();
  let a = plain.island;
  let b = trip.island;
  const result: RoundTrip = { scene: sc.name, ticks: 0, differs: null, events: {}, members: a.members.length, crushedContact: 0 };
  const x0 = a.encode();
  const y0 = b.encode();
  if (!same(x0, y0)) {
    result.differs = { k: -1, tick: a.tick, what: [`the two flights do not start alike: ${whatDiffers(a, b, x0, y0).join('; ')}`] };
    return result;
  }
  let lastA: AdvanceReport | null = null;
  let lastB: AdvanceReport | null = null;
  for (let k = 0; k < sc.ticks; k++) {
    b = decodeIsland(sc.deps, b.encode());
    const atOnce = plain.drive?.(a, k, lastA) ?? [];
    trip.drive?.(b, k, lastB);
    lastA = a.step();
    lastB = b.step();
    result.ticks = k + 1;
    for (const e of [...atOnce, ...lastA.events]) result.events[e.type] = (result.events[e.type] ?? 0) + 1;
    result.members = Math.max(result.members, a.members.length);
    if (onCrushedLeg(a)) result.crushedContact++;
    const x = a.encode();
    const y = b.encode();
    if (!same(x, y)) {
      result.differs = { k, tick: a.tick, what: whatDiffers(a, b, x, y) };
      return result;
    }
    if (plain.done?.(a, k, lastA)) break;
  }
  return result;
}

/** A flight's line: its ticks, what it went through, and where it differs. */
export function lineOf(r: RoundTrip): string {
  const ev = Object.entries(r.events)
    .map(([k, n]) => `${k} ${n}`)
    .join(', ');
  const at = r.differs ? `DIFFERS at k ${r.differs.k} (tick ${r.differs.tick}): ${r.differs.what.join('; ')}` : 'the same bytes at every tick';
  return `${r.scene}: ${r.ticks} ticks, at most ${r.members} members, ${r.crushedContact} ticks on a collapsed leg; ${ev || 'no event'}; ${at}`;
}

/** `r`, its line appended to the file `ROUND_TRIP_TABLE` names (when it names one). */
export function flown(r: RoundTrip): RoundTrip {
  const file = process.env['ROUND_TRIP_TABLE'];
  if (file) appendFileSync(file, `${lineOf(r)}\n`);
  return r;
}

/** An input of `PILOT` stamped where the island stands, with the scene's own sequence `seq` (the same in both flights). */
export function given(island: Island, seq: number, i: Unstamped): IslandInput {
  return { ...input(island.tick, i), seq };
}

/**
 * Over when every member has been asleep for `quiet` ticks after `started` said so, or no member is left after it. `started`
 * reads each step's report (the first touchdown, a splash).
 */
function quietAfter(started: (last: AdvanceReport) => boolean, quiet = 2 * TPS): Flight['done'] {
  let on = false;
  let since = -1;
  return (island, k, last) => {
    if (!on && started(last)) on = true;
    if (!on) return false;
    if (island.members.length === 0) return true;
    if (island.members.every((m) => m.vessel.hold?.kind === 'asleep')) {
      if (since < 0) since = k;
      return k - since >= quiet;
    }
    since = -1;
    return false;
  };
}

const has = (types: readonly SimEvent['type'][]) => (last: AdvanceReport): boolean => last.events.some((e) => types.includes(e.type));

// ------------------------------------------------------------------------------------------------------- the scenes

/** THE HARD FALL of hardFall.ts (its start to the bit), to rest or gone; at most the fall and 100 s. */
export function fallScene(s: Setup, d: Drop): RoundTripScene {
  const body = s.defs.bodies[d.body]!;
  const fallTicks = Math.ceil((Math.sqrt((2 * (d.height + 20)) / (body.mu / body.radius ** 2)) + 5) * TPS);
  const name = d.clientStart ? `${d.body} ${d.craft}, origin ${d.height} m` : `${d.body} ${d.craft} ${d.height} m`;
  return { name, deps: s.deps, ticks: fallTicks + 100 * TPS, flight: () => ({ island: place(s, d).island, done: quietAfter(has(['touchdown'])) }) };
}

/**
 * THE PILE OF THE REQUEST (server-persistence builder 17's pileTrace, `PILE_OVER_H`), on a bare island: the scenario lander
 * (qa-powered-descent's stack, as its state start makes it) with its origin 10 m over the Moon, and another `height` m over
 * it 1 m to the side, both at rest in the body's inertial axes (the ground turns under them: they meet it sliding), upright.
 * The lower one's legs give way by their lateral limit and it slides on what is left of them; the other falls onto it.
 */
export function pileScene(s: Setup, height: number): RoundTripScene {
  const sc = s.defs.scenarios['qa-powered-descent']!;
  const radius = s.defs.bodies['moon']!.radius;
  return {
    name: `the pile, the upper lander ${height} m`,
    deps: s.deps,
    ticks: 100 * TPS,
    flight: () => {
      const island = createIsland(s.deps, { id: 'pile', tick: tickOfInstant(sc.startUt, 'qa-powered-descent'), bodyId: 'moon', mode: 'authoritative' });
      for (const [id, x, h] of [['under', 0, 10], ['over', 1, height]] as const) {
        const v = assembleVessel(s.defs, sc.vehicle, { stagesAlreadyFired: 6, craft: { craftId: id, joinedTick: 0, ids: seededCraftIds() } });
        if (sc.resources) applyStartResources(v, sc.resources);
        v.hold = null;
        v.surface = 'none';
        applyPose(v, statePose({ kind: 'state', bodyId: 'moon', r: [x, 0, radius + h], v: [0, 0, 0], attitude: 'radialOut' }));
        island.add(v);
      }
      return { island, done: quietAfter(has(['touchdown'])) };
    },
  };
}

/**
 * A CRAFT COMES DOWN ON ANOTHER WHILE ITS WHEELS ARE ON THEIR WAY OUT: an aircraft falls on a lander that stands on the Moon. How
 * high it is over the lander is measured from its lowest point, and the wheels are that while they move.
 */
export function gearOutScene(s: Setup): RoundTripScene {
  const pile = pileScene(s, 26);
  return {
    ...pile,
    name: 'wheels on their way out over another craft',
    ticks: 12 * TPS,
    flight: () => {
      const { island } = pile.flight();
      const over = island.member('over')!.vessel;
      const v = assembleVessel(s.defs, 'carrier-jet', { craft: { craftId: 'jet', joinedTick: 0, ids: seededCraftIds() } });
      v.hold = null;
      v.surface = 'none';
      // (Level over the ground, with its belly down.)
      applyPose(v, { bodyId: 'moon', r: v3.clone(over.r), v: v3.clone(over.v), q: quat.fromTo({ x: 0, y: 0, z: 1 }, v3.normalize(over.r)), w: v3.zero() });
      for (const p of v.parts) {
        for (const d of drivesOf(p.def).filter((x) => x.bears)) {
          sendDrive(d, driveState(p, d), 0, island.tick - 60 * TPS);
          sendDrive(d, driveState(p, d), d.rest, island.tick);
        }
      }
      island.remove('over');
      island.add(v);
      return { island };
    },
  };
}

/** A SHARED WRECK SCENE (wreckScenes.ts) under its own rules, for its own `ticks`. */
export function sharedScene(s: Setup, name: string, make: (s: Setup, pieces: readonly Vessel[]) => SharedScene): RoundTripScene {
  const probe = make(s, shedPieces(s));
  const deps = { ...s.deps, rules: probe.rules };
  return { name, deps, ticks: probe.ticks, flight: () => ({ island: islandOf(s.deps, make(s, shedPieces(s))) }) };
}

/** The shared scenes, each with the event that shows it went through its contacts (a weld removes the piece it absorbs). */
export const SHARED: readonly [string, (s: Setup, pieces: readonly Vessel[]) => SharedScene, SimEvent['type']][] = [
  ['the wreck of tens of outcomes', wreckOfTens, 'collision'],
  ['the pile the weld rule takes', (s, p) => pileTheWeldRuleTakes(s, p), 'collision'],
  ['the pile a host welds', (s, p) => pileAHostWelds(s, p), 'vesselRemoved'],
  ['the pile a host welds and then breaks', (s, p) => pileAHostWeldsAndBreaks(s, p), 'jointBroken'],
];

/**
 * A DOCK AND AN UNDOCK in low orbit (dockingOps.test.ts's first scene): the ferry's port closing on the station's side port,
 * 0.1 m off and 2 degrees out; soft capture, hard dock, and 1 s after it the pilot aboard undocks; 12 s on.
 */
export function dockUndockScene(s: Setup): RoundTripScene {
  return {
    name: 'a dock and an undock in low orbit',
    deps: s.deps,
    ticks: 60 * TPS,
    flight: () => {
      const sc = dockScene(s, 'c', (pa, pb) => ({ ...middle(pa, pb), lateral: 0.1, angleDeg: 2, lateralSpeed: 0.03 }));
      let port: string | null = null;
      let at = -1;
      let undocked = -1;
      return {
        island: sc.island,
        drive: (island, k, last) => {
          const docked = last?.events.find((e): e is Extract<SimEvent, { type: 'docked' }> => e.type === 'docked');
          if (docked && port === null) {
            port = docked.partId;
            at = k + TPS;
          }
          if (k !== at || port === null || island.members.length !== 1) return [];
          const merged = island.members[0]!.vessel.id;
          island.applyInput(given(island, 2 * k, { kind: 'seat', vesselId: merged, aboard: true }));
          // The undock is made in the call (its pieces and its event are the receipt's).
          const events = island.applyInput(given(island, 2 * k + 1, { kind: 'command', vesselId: merged, command: { kind: 'undock', portId: port } })).report?.events ?? [];
          if (events.some((e) => e.type === 'undocked')) undocked = k;
          return events;
        },
        done: (_island, k) => undocked >= 0 && k - undocked >= 12 * TPS,
      };
    },
  };
}

/** The scenario's stack on its pad in an island of its own, its pilot seated (breakupOutcomes.test.ts's start): the clamps hold it. */
function onThePad(s: Setup): Island {
  const { scenario, startPad } = scenarioOf(s.defs, 'lunar-direct');
  const tick = tickOfInstant(scenario.startUt, 'startUt');
  const island = createIsland(s.deps, { id: 'i-1', tick, bodyId: s.defs.sites[scenario.site]!.bodyId, mode: 'authoritative' });
  const frames = (island as unknown as { frames: BodyFrames }).frames;
  const placed = placeStart(s.defs, frames, scenario, startPad, { craftId: 'stack', ids: seededCraftIds() }, tick, true);
  island.add(placed.vessel, { pilot: PILOT, attended: true });
  warmStartSurface(frames, placed.bodyId, placed.vessel, utOfTick(tick));
  return island;
}

/** A CRAFT AT REST ON ITS PAD, HELD BY ITS CLAMPS, its pilot seated and nothing done: 10 s. */
export function padScene(s: Setup): RoundTripScene {
  return { name: 'a craft at rest on its pad, held by its clamps', deps: s.deps, ticks: 10 * TPS, flight: () => ({ island: onThePad(s) }) };
}

/**
 * LIFT-OFF AND STAGING (breakupOutcomes.test.ts's flight): the throttle open, the stage command at 40 ticks (the clamps let
 * go: lift-off) and again at 400 (the first separation, low: the stack comes down on what it left on its pad); 19 s.
 */
export function stagingScene(s: Setup): RoundTripScene {
  return {
    name: 'lift-off from the pad and a staging (the stack comes down on its pad)',
    deps: s.deps,
    ticks: 19 * TPS,
    flight: () => ({
      island: onThePad(s),
      drive: (island, k) => {
        const seat = island.seatOf(PILOT);
        if (k === 0 && seat) island.applyInput(given(island, 0, { kind: 'controls', vesselId: seat.vesselId, controls: controls({ throttle: 1 }), sasHold: null }));
        if ((k === 40 || k === 400) && seat) island.applyInput(given(island, k, { kind: 'command', vesselId: seat.vesselId, command: { kind: 'stage' } }));
      },
    }),
  };
}

/** A SPLASHDOWN: the capsule set down on the Earth's sea (a flat terrain 50 m under it) at `speed` m/s; to rest or 60 s on. */
export function splashScene(s: Setup, speed: number): RoundTripScene {
  const deps = { ...s.deps, terrain: flatTerrain(s.defs, { earth: -50 }) };
  return {
    name: `a splashdown at ${speed} m/s`,
    deps,
    ticks: 60 * TPS,
    flight: () => {
      const sc = s.defs.scenarios['qa-powered-descent']!;
      const island = createIsland(deps, { id: 'splash', tick: tickOfInstant(sc.startUt, 'qa-powered-descent'), bodyId: 'earth', mode: 'authoritative' });
      const v = craftOf(s.defs, 'capsule');
      const up = { x: 0, y: 0, z: 1 };
      const spin = s.system.spin('earth');
      v.q = quat.fromTo({ x: 0, y: 1, z: 0 }, up);
      v.r = v3.scale(up, s.defs.bodies['earth']!.radius + 6);
      v.v = v3.add(v3.cross(spin, v.r), v3.scale(up, -speed));
      v.w = quat.rotateInv(v.q, spin);
      island.add(v);
      return { island };
    },
  };
}

/**
 * THE GOLDEN FLIGHT'S TOUCHDOWN AND LIFT-OFF, BY VALUE (the mission cannot be entered at those moments: these are its
 * moments' kind): the lander at touchdown mass set down on the Moon at `speed` m/s on its legs (the soft landing), its pilot
 * seated; asleep, the throttle opened and the stage command given (the ascent stage leaves the descent stage on its legs).
 */
export function touchdownLiftOffScene(s: Setup, speed: number): RoundTripScene {
  const liftAt = 20 * TPS;
  return {
    name: `a touchdown at ${speed} m/s on legs, and a lift-off from them`,
    deps: s.deps,
    ticks: liftAt + 20 * TPS,
    flight: () => {
      const sc = s.defs.scenarios['qa-powered-descent']!;
      const tick = tickOfInstant(sc.startUt, 'qa-powered-descent');
      const island = createIsland(s.deps, { id: 'land', tick, bodyId: 'moon', mode: 'authoritative' });
      const v = craftOf(s.defs, 'touchdown lander');
      applyPose(v, landedPose(s.system, 'moon', 0.67, 23.47, v, utOfTick(tick), 0, 0.05));
      const g = s.defs.bodies['moon']!.mu / s.defs.bodies['moon']!.radius ** 2;
      // Coming down at `speed` when its pads meet the ground (0.05 m below): the speed it has there, less the last few cm.
      v.v = v3.sub(v.v, v3.scale(v3.normalize(v.r), Math.sqrt(Math.max(0, speed * speed - 2 * g * 0.05))));
      island.add(v, { pilot: PILOT, attended: true });
      return {
        island,
        drive: (isl, k) => {
          const seat = isl.seatOf(PILOT);
          if (k !== liftAt || !seat) return;
          isl.applyInput(given(isl, 2 * k, { kind: 'controls', vesselId: seat.vesselId, controls: controls({ throttle: 1 }), sasHold: null }));
          isl.applyInput(given(isl, 2 * k + 1, { kind: 'command', vesselId: seat.vesselId, command: { kind: 'stage' } }));
        },
      };
    },
  };
}
