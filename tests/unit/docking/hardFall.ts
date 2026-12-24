/**
 * THE HARD FALL (contact-docking builder 18; the lead's question after c4a1810e: does a craft that falls hard still break?).
 * A craft dropped upright onto flat ground on a BARE ISLAND (`createIsland`, the suites' flat terrain, authoritative, every
 * piece a member as the island makes it), and at every tick, from outside the simulation, where each contact probe of each
 * member stands against the ground and how fast its point moves toward it:
 *
 * - THE MEETING SPEED OF A PROBE is the speed of its point INTO the turning ground (or the water on it), along the surface's
 *   normal, at the END OF THE TICK BEFORE the tick at whose end it stands in or on the surface (`approach`), and at
 *   the end of that tick (`after`, when its part is still there); its whole speed is kept beside it for the table
 *   (`approachSpeed`, `afterSpeed`). The simulation judges the speed
 *   at the sub-step it first touches, which lies between the two: `approach` exceeds it by at most one tick of gravity (1.6
 *   cm/s on the Moon, 8.2 cm/s on the Earth) when nothing else of the craft is touching, and `after` is below it when
 *   something is.
 * - A PART'S TOLERANCE is its probes' own (`Probe.crash`, on water `Probe.crashWater`: the definitions' of an authored contact
 *   point, a leg pad's included; the structural 6 m/s of a probe the engine synthesises from the bounds and of a leg's hinge).
 * - THE LAW (the lead's): A PART IS DESTROYED OR BREAKS OFF WHEN THE SPEED AT WHICH IT MEETS WHAT IT
 *   HITS IS OVER ITS CRASH TOLERANCE, whatever happened to the legs before it - the speed into the surface; what it does along
 *   it is friction's and wear's. A part's meeting is OVER when both `approach` and `after` exceed its probe's tolerance
 *   (`after` absent: the part was gone at the end of that tick); EDGE when only `approach` does.
 * - THE DROPS: from a height at rest (the table of builder 18), or MEETING THE SURFACE at a stated sink rate and sideways speed
 *   (`sink`, `lateral`; the craft's lowest point 5 cm over it), on flat ground at the pole or at the equator (where the ground
 *   turns under the craft and its own motion is taken off), on a plane of `slopeDeg`, on the Earth's sea.
 * - VESSEL AGAINST VESSEL (`meeting`): two vessels in a low orbit closing at a stated speed (with a sideways share); each
 *   vessel meets the other at its change of velocity in an inelastic meeting, the closing speed x m_other / (m_own + m_other).
 * - A PART'S LOWEST POINT (`lowestOfParts` of crushedGear.ts, the rule the picture draws by): every structural probe's sphere and
 *   every deployed leg's pad moved up its strut by the leg's `compression`.
 */
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { oceanSwellHeight } from '@/core/geo/oceanSwell';
import { DEG } from '@/core/math/scalar';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { tickOfInstant } from '@/sim/clock';
import { crashToleranceOf } from '@/sim/contact/damage';
import { createIsland, type Island } from '@/sim/island';
import { applyStartResources, attitudeAlong } from '@/sim/island/scenarioStart';
import { assembleVessel, cloneVessel, computeMassProps, seededCraftIds, structureOf, vesselBaseY, vesselClearance, type Vessel } from '@/sim/vessel';
import { singleCraftVesselId } from '@/sim/vessel/ids';
import { flatTerrain } from '../session/fixtures';
import { islandAt, setup, type Setup } from '../sim-island/helpers';

/** The drop heights of the table (the craft's lowest point above the ground, m). */
export const HEIGHTS = [3, 10, 30, 100, 225, 1000] as const;
/** The client's case flies 14 s from its start (tests/unit/client/slots.test.ts `fly(30, 14)`). */
export const CLIENT_WINDOW_S = 14;
const TPS = 120;
/** After the touchdown the flight goes on until every member sleeps on the ground or is gone, at most this long, s. */
const AFTER_S = 100;

export type CraftKind = 'scenario lander' | 'touchdown lander' | 'capsule';

/**
 * The craft: the lander of qa-powered-descent as its scenario starts it (6 stages fired, the gear deployed, its tanks as the
 * scenario fills them); the same lander at touchdown mass (descent stage 7 % full, as crushedGear.ts makes it - the library has
 * one part with legs, heron-landing-legs, and one craft that carries it); the capsule after its separation (8 stages fired).
 */
export function craftOf(defs: DefLibrary, kind: CraftKind): Vessel {
  const sc = defs.scenarios['qa-powered-descent']!;
  const fired = kind === 'capsule' ? 8 : 6;
  const v = assembleVessel(defs, sc.vehicle, { stagesAlreadyFired: fired, craft: { craftId: 'faller', joinedTick: 0, ids: seededCraftIds() } });
  if (sc.resources) applyStartResources(v, sc.resources);
  if (kind === 'touchdown lander') {
    for (const p of v.parts) if (p.def.id === 'heron-descent-stage') p.resources = p.resources.map((x, i) => (i < 2 ? x * 0.07 : x));
    computeMassProps(v);
  }
  v.hold = null;
  v.surface = 'none';
  v.anchor = null;
  return v;
}

/** The stack of qa-powered-descent's vehicle with `fired` stages gone, free (its tanks as the vehicle fills them). */
export function stackOf(defs: DefLibrary, fired: number): Vessel {
  const sc = defs.scenarios['qa-powered-descent']!;
  const v = assembleVessel(defs, sc.vehicle, { stagesAlreadyFired: fired, craft: { craftId: `stack-${fired}`, joinedTick: 0, ids: seededCraftIds() } });
  v.hold = null;
  v.surface = 'none';
  v.anchor = null;
  return v;
}

export interface Drop {
  body: 'moon' | 'earth';
  craft: CraftKind;
  /** Moon: the height of the lowest point at rest; Earth: the Moon's height whose impact speed is given. (Unread with `sink`.) */
  height: number;
  /** The slots case's own start instead: the craft's ORIGIN `height` m above the ground at rest in BCI, zero rate. */
  clientStart?: boolean;
  /**
   * A MEETING instead of a drop: the craft upright, its lowest point 5 cm over the surface, moving down at `sink` m/s and
   * across the ground at `lateral` m/s (both against the turning ground), at the pole or, `equator`, where the ground turns
   * under it; on a plane of `slopeDeg` (at the pole); on the sea (`water`, the Earth).
   */
  sink?: number;
  lateral?: number;
  equator?: boolean;
  slopeDeg?: number;
  water?: boolean;
}

export interface Meet {
  part: string;
  kind: 'pad' | 'crushed' | 'probe';
  tick: number;
  /** THE MEETING SPEED: along the surface's normal, into it. */
  approach: number;
  after: number | null;
  /** The whole speed against the surface. */
  approachSpeed: number;
  afterSpeed: number | null;
  tol: number;
}

export interface PartFate {
  part: string;
  def: string;
  /** The first meeting of the part with the ground, and its worst (the largest `approach` over tolerance). */
  first: Meet | null;
  worst: Meet | null;
  /** destroyed at (tick, cause) / alive in (vessel id). */
  destroyed: { tick: number; cause: string } | null;
  aliveIn: string | null;
  /** The piece it left the craft in (it broke off), with the tick. */
  brokeOff: { vesselId: string; tick: number } | null;
  verdict: 'OVER' | 'EDGE' | 'under' | 'never met';
}

export interface Leg {
  leg: number;
  collapsedAt: number | null;
  crushed: number | null;
}

export interface FallResult {
  drop: Drop;
  label: string;
  /** The drop's tick 0 is the start; ticks count from 1 at the first step's end. */
  touchdownTick: number;
  /** The touchdown event: its speed (m/s), its part, and its instant into its tick in sub-steps (0 to 4: the event's `ut`). */
  touchdown: { speed: number; part: string; subStep: number } | null;
  legs: Leg[];
  /** The ticks of the gear's `jointBroken` events (one per leg that collapses; seen even when the gear is gone that tick). */
  legEvents: number[];
  parts: PartFate[];
  pieces: { id: string; from: string; tick: number; gone: { tick: number; reason: string } | null }[];
  /** At the end: every member, its parts, hold, its lowest point above the ground (negative: in it). */
  end: { id: string; parts: number; hold: string | null; crew: boolean; lowest: number; speed: number }[];
  deepest: number;
  deepestAt: string;
  /** The part that stood deepest. */
  deepestPart: string;
  /** Departures within the client's window (14 s from the start). */
  goneInClientWindow: number;
  ticks: number;
  /** The law broken: parts OVER their tolerance that are neither destroyed nor broken off. */
  faults: string[];
}

const partKey = (v: Vessel, i: number): string => `${v.parts[i]!.instanceId}`;

interface ProbeView {
  key: string;
  part: number;
  kind: 'pad' | 'crushed' | 'probe';
  /** Height of the probe's lowest point above the surface, m; its closing speed along the surface's normal and its whole speed against it, m/s. */
  gap: number;
  closing: number;
  speed: number;
  tol: number;
}

/**
 * THE SURFACE a drop meets, as the island's own environment makes it, in the body's inertial axes at the instant `ut`: its
 * height over the body's radius under a point and its normal there; on the sea the water's height (sea level and the swell,
 * sampled where the vessel stands, as the contact samples it) and the local vertical.
 */
interface Surface {
  water: boolean;
  height(p: Vec3, at: Vec3, ut: number): number;
  normal(p: Vec3): Vec3;
}

/** Every contact probe of `v` as it stands (pads of deployed legs where their struts put them). */
function probesOf(v: Vessel, state: { r: Vec3; v: Vec3 }, spin: Vec3, radius: number, surface: Surface, ut: number): ProbeView[] {
  const st = structureOf(v);
  const out: ProbeView[] = [];
  const q: Quat = v.q;
  const view = (key: string, part: number, kind: ProbeView['kind'], local: Vec3, pr: { radius: number; crash: number; crashWater: number }): void => {
    const p = v3.add(state.r, quat.rotate(q, local));
    const pl = v3.len(p);
    const n = surface.normal(p);
    // `state` is the VES origin's (Island.stateOf); the point moves with it and the body rate about it.
    const vel = v3.sub(v3.add(state.v, quat.rotate(q, v3.cross(v.w, local))), v3.cross(spin, p));
    // (On the sea a point is wet when it stands under the water's height: no probe radius, as the contact has it.)
    const gap = pl - radius - surface.height(p, state.r, ut) - (surface.water ? 0 : pr.radius);
    out.push({ key, part, kind, gap, closing: -v3.dot(vel, n), speed: v3.len(vel), tol: surface.water ? pr.crashWater : pr.crash });
  };
  const counts = new Map<number, number>();
  for (const pr of st.probes) {
    const k = counts.get(pr.part) ?? 0;
    counts.set(pr.part, k + 1);
    view(`${partKey(v, pr.part)}#${k}`, pr.part, 'probe', pr, pr);
  }
  for (const lg of st.fitted.legs) {
    if (lg.state.deploy < 0.999) continue;
    for (let l = 0; l < lg.probes.length; l++) {
      const pr = lg.probes[l]!;
      const s = lg.strut[l]!;
      const c = lg.state.compression[l]!;
      view(`${partKey(v, pr.part)}#pad${l}`, pr.part, lg.state.broken[l] ? 'crushed' : 'pad', { x: pr.x + s.x * c, y: pr.y + s.y * c, z: pr.z + s.z * c }, pr);
    }
  }
  return out;
}

/**
 * A SLOPE: a cone of `slopeDeg` about the body's pole (its spin axis, the fixed frame's +z), falling away from the pole - the
 * same ground whichever way the body has turned, so that the table measures it in the inertial axes without the body's
 * orientation. `cos` is the cosine of a direction's angle from the pole; the height is over the radius.
 */
const coneHeight = (radius: number, slopeDeg: number, cos: number): number => -Math.tan(slopeDeg * DEG) * radius * Math.acos(Math.min(1, Math.max(-1, cos)));

/** The cone's outward normal under the unit direction `dir`, the pole `pole`: the radial leaned away from the pole by the slope. */
function coneNormal(radius: number, slopeDeg: number, dir: Vec3, pole: Vec3): Vec3 {
  const cos = v3.dot(dir, pole);
  const away = v3.scale(v3.normalize(v3.sub(pole, v3.scale(dir, cos))), -1);
  const r = radius + coneHeight(radius, slopeDeg, cos);
  return v3.normalize(v3.add(dir, v3.scale(away, (Math.tan(slopeDeg * DEG) * radius) / r)));
}

/** The terrain of a drop: the suites' flat ground; the sea over ground 500 m under it; a cone about the pole. */
function terrainOf(defs: DefLibrary, d: Drop): TerrainProvider {
  if (d.water) return flatTerrain(defs, { [d.body]: -500 });
  const flat = flatTerrain(defs);
  const slope = d.slopeDeg;
  if (slope === undefined || slope === 0) return flat;
  const radius = defs.bodies[d.body]!.radius;
  const z = { x: 0, y: 0, z: 1 };
  return {
    ...flat,
    heightAt: (_bodyId: string, dir: Vec3): number => coneHeight(radius, slope, dir.z),
    stableHeightAt: (_bodyId: string, dir: Vec3): number => coneHeight(radius, slope, dir.z),
    normalAt: (_bodyId: string, dir: Vec3): Vec3 => coneNormal(radius, slope, dir, z),
  };
}

/** The surface of a drop as the table measures against it (see `Surface`). */
function surfaceOf(s: Setup, d: Drop): Surface {
  const body = s.defs.bodies[d.body]!;
  if (d.water) {
    const o = body.ocean!;
    const g = body.mu / body.radius ** 2;
    const fixed = (p: Vec3, ut: number): Vec3 => quat.rotateInv(s.system.orientation(d.body, ut), v3.normalize(p));
    return { water: true, height: (_p, at, ut) => o.seaLevel + oceanSwellHeight(o.swell, g, body.radius + o.seaLevel, fixed(at, ut), ut), normal: (p) => v3.normalize(p) };
  }
  const slope = d.slopeDeg ?? 0;
  if (slope === 0) return { water: false, height: () => 0, normal: (p) => v3.normalize(p) };
  const pole = v3.normalize(s.system.spin(d.body));
  return { water: false, height: (p) => coneHeight(body.radius, slope, v3.dot(v3.normalize(p), pole)), normal: (p) => coneNormal(body.radius, slope, v3.normalize(p), pole) };
}

/** The island and the craft placed for the drop (the round trip's sweep flies the same start: roundTrip.ts). */
export function place(s: Setup, d: Drop): { island: Island; vessel: Vessel } {
  const sc: ScenarioDef = s.defs.scenarios['qa-powered-descent']!;
  const tick = tickOfInstant(sc.startUt, 'qa-powered-descent');
  const island = createIsland(d.water || d.slopeDeg ? { ...s.deps, terrain: terrainOf(s.defs, d) } : s.deps, { id: 'fall', tick, bodyId: d.body, mode: 'authoritative' });
  const vessel = craftOf(s.defs, d.craft);
  const body = s.defs.bodies[d.body]!;
  const spin = s.system.spin(d.body);
  // At the pole, or at the equator (where the ground turns under the craft at |spin| x radius); on a slope 30 m from the
  // cone's tip.
  const pole = v3.normalize(spin);
  const off = v3.normalize(v3.anyOrthogonal(pole));
  const up = d.equator ? off : d.slopeDeg ? v3.normalize(v3.add(pole, v3.scale(off, 30 / body.radius))) : d.sink !== undefined ? pole : { x: 0, y: 0, z: 1 };
  // Upright (radialOut, as statePose makes it for a craft at rest).
  vessel.q = attitudeAlong(up, v3.anyOrthogonal(up));
  if (d.sink !== undefined) {
    // A MEETING: the lowest point 5 cm over the surface, moving down at `sink` and across at `lateral` against the ground
    // (across: eastward at the equator, along the attitude's own other axis at the pole).
    const surface = surfaceOf(s, d);
    const ut = island.ut;
    vessel.r = v3.scale(up, body.radius + 50);
    vessel.v = v3.zero();
    vessel.w = v3.zero();
    let low = Infinity;
    for (const p of probesOf(vessel, { r: vessel.r, v: vessel.v }, spin, body.radius, surface, ut)) low = Math.min(low, p.gap);
    vessel.r = v3.add(vessel.r, v3.scale(up, 0.05 - low));
    const east = d.equator ? v3.normalize(v3.cross(spin, up)) : v3.normalize(v3.anyOrthogonal(up));
    vessel.v = v3.add(v3.add(v3.cross(spin, vessel.r), v3.scale(up, -d.sink)), v3.scale(east, d.lateral ?? 0));
    vessel.w = quat.rotateInv(vessel.q, spin);
    // It comes from the air (a craft placed 5 cm up would not have flown the half second the `touchdown` event asks).
    vessel.airborneTime = 1;
  } else if (d.clientStart) {
    // The slots case's start: r = [0, 0, R + height], v = 0, attitude radialOut (statePose), no rate.
    vessel.r = v3.scale(up, body.radius + d.height);
    vessel.v = v3.zero();
    vessel.w = v3.zero();
  } else {
    const gMoon = s.defs.bodies['moon']!.mu / s.defs.bodies['moon']!.radius ** 2;
    const vImpact = Math.sqrt(2 * gMoon * d.height);
    // The Moon: the lowest point `height` above the ground at rest. The Earth: a quarter metre above it, coming down so
    // that it meets the ground at the Moon's impact speed of that height (the air's drag over a quarter metre is nil).
    const gap = d.body === 'moon' ? d.height : 0.25;
    const gBody = body.mu / body.radius ** 2;
    const v0 = d.body === 'moon' ? 0 : Math.sqrt(Math.max(0, vImpact * vImpact - 2 * gBody * gap));
    vessel.r = v3.scale(up, body.radius + gap - vesselBaseY(vessel));
    vessel.v = v3.add(v3.cross(spin, vessel.r), v3.scale(up, -v0));
    vessel.w = quat.rotateInv(vessel.q, spin);
  }
  island.add(vessel);
  return { island, vessel };
}

const nameOf = (e: SimEvent): string => ('partId' in e && typeof e.partId === 'string' ? e.partId.split('/').pop()! : '');

/** Fly one drop until every member sleeps on the ground or is gone (at most `AFTER_S` after the touchdown). */
export function fall(defs: DefLibrary, d: Drop): FallResult {
  const s = setup(defs);
  const { island, vessel } = place(s, d);
  const body = defs.bodies[d.body]!;
  const spin = s.system.spin(d.body);
  const surface = surfaceOf(s, d);
  const origin = vessel.id;
  const instance = new Map<string, string>(vessel.parts.map((p) => [p.instanceId, p.def.id]));
  const meets = new Map<string, Meet[]>();
  const touching = new Map<string, boolean>();
  const lastClosing = new Map<string, { closing: number; speed: number }>();
  /** Per part, its lowest probe at the end of the last tick: gap, closing and whole speed, kind, tolerance. */
  const lastLow = new Map<string, { gap: number; closing: number; speed: number; kind: Meet['kind']; tol: number; tick: number }>();
  const legEvents: number[] = [];
  const destroyed = new Map<string, { tick: number; cause: string }>();
  const brokeOff = new Map<string, { vesselId: string; tick: number }>();
  const pieces: FallResult['pieces'] = [];
  const legs: Leg[] = [];
  let touchdownTick = -1;
  let touchdown: FallResult['touchdown'] = null;
  let deepest = Infinity;
  let deepestAt = '';
  let deepestPart = '';
  let goneInClientWindow = 0;
  const window = CLIENT_WINDOW_S * TPS;
  // Fall time from rest, generously: the cap for a craft that never lands is fall + AFTER_S.
  const fallTicks = Math.ceil((Math.sqrt((2 * (d.height + 20)) / (body.mu / body.radius ** 2)) + 5) * TPS);
  let tick = 0;
  let quietSince = -1;
  const start = island.tick;
  for (;;) {
    const rep = island.step();
    tick = island.tick - start;
    for (const e of rep.events) {
      // (On the sea the first meeting is the `splash`.)
      if ((e.type === 'touchdown' || e.type === 'splash') && touchdownTick < 0 && e.vesselId === origin) {
        touchdownTick = tick;
        const into = (e.ut - (island.ut - 1 / TPS)) * TPS * 4;
        touchdown = { speed: e.speed, part: nameOf(e), subStep: into };
      }
      if (e.type === 'partDestroyed') {
        const name = nameOf(e);
        if (!destroyed.has(name)) destroyed.set(name, { tick, cause: e.cause });
        // A part destroyed by the ground in the tick it met it: its meeting is its lowest probe's speeds at the end of the
        // tick before (it is gone at the end of this one).
        const low = lastLow.get(name);
        if (e.cause === 'impact' && !meets.has(name) && low) meets.set(name, [{ part: name, kind: low.kind, tick, approach: low.closing, after: null, approachSpeed: low.speed, afterSpeed: null, tol: low.tol }]);
      }
      if (e.type === 'jointBroken' && nameOf(e) === 'landing-legs') legEvents.push(tick);
    }
    for (const a of rep.arrivals) {
      if (a.vesselId === a.fromVesselId) continue;
      pieces.push({ id: a.vesselId, from: a.fromVesselId, tick, gone: null });
      const m = island.member(a.vesselId);
      if (m) for (const p of m.vessel.parts) if (!brokeOff.has(p.instanceId)) brokeOff.set(p.instanceId, { vesselId: a.vesselId, tick });
    }
    for (const g of rep.departures) {
      const piece = pieces.find((p) => p.id === g.vesselId);
      if (piece) piece.gone = { tick, reason: g.reason };
      if (tick <= window) goneInClientWindow++;
    }
    // The probes of every member at this tick's end.
    let allQuiet = island.members.length > 0 || touchdownTick >= 0;
    for (const m of island.members) {
      const v = m.vessel;
      if (v.destroyed || v.parts.length === 0) continue;
      if (v.hold !== 'asleep') allQuiet = false;
      const state = island.stateOf(v.id)!;
      // Legs: a newly collapsed leg, with the length its strut was crushed by.
      for (const p of v.parts) {
        for (const ms of p.modules) {
          if (ms.type !== 'legs' || p.instanceId !== 'landing-legs') continue;
          for (let l = 0; l < ms.broken.length; l++) {
            let leg = legs.find((x) => x.leg === l);
            if (!leg) legs.push((leg = { leg: l, collapsedAt: null, crushed: null }));
            if (ms.broken[l] && leg.collapsedAt === null) {
              leg.collapsedAt = tick;
              leg.crushed = ms.compression[l]!;
            }
          }
        }
      }
      for (const pv of probesOf(v, state, spin, body.radius, surface, island.ut)) {
        const was = touching.get(pv.key) ?? false;
        const now = pv.gap <= 0;
        if (now && !was) {
          const prev = lastClosing.get(pv.key);
          const meet: Meet = { part: partKey(v, pv.part), kind: pv.kind, tick, approach: prev?.closing ?? pv.closing, after: pv.closing, approachSpeed: prev?.speed ?? pv.speed, afterSpeed: pv.speed, tol: pv.tol };
          const list = meets.get(meet.part) ?? [];
          list.push(meet);
          meets.set(meet.part, list);
        }
        touching.set(pv.key, now);
        lastClosing.set(pv.key, { closing: pv.closing, speed: pv.speed });
        const name = partKey(v, pv.part);
        const low = lastLow.get(name);
        if (!low || low.tick !== tick || pv.gap < low.gap) lastLow.set(name, { gap: pv.gap, closing: pv.closing, speed: pv.speed, kind: pv.kind, tol: pv.tol, tick });
        if (pv.gap < deepest) {
          deepest = pv.gap;
          deepestAt = `${v.id === origin ? 'the craft' : v.id}'s ${partKey(v, pv.part)} (${pv.kind}) at tick ${tick}${touchdownTick >= 0 ? ` (+${tick - touchdownTick})` : ''}`;
          deepestPart = partKey(v, pv.part);
        }
      }
    }
    // A probe whose part is gone at this tick's end: its meeting of this tick has no `after`.
    for (const [part, list] of meets) {
      const last = list[list.length - 1]!;
      if (last.tick === tick && destroyed.get(part)?.tick === tick) {
        for (const x of list) {
          if (x.tick !== tick) continue;
          x.after = null;
          x.afterSpeed = null;
        }
      }
    }
    if (allQuiet && touchdownTick >= 0) {
      if (quietSince < 0) quietSince = tick;
      if (tick - quietSince >= 2 * TPS) break;
    } else quietSince = -1;
    if (island.members.length === 0) break;
    if (touchdownTick >= 0 && tick - touchdownTick >= AFTER_S * TPS) break;
    if (touchdownTick < 0 && tick >= fallTicks + AFTER_S * TPS) break;
  }
  // THE LAW BY THE SPEED INTO THE SURFACE.
  const over = (m: Meet): boolean => m.approach > m.tol && (m.after === null || m.after > m.tol);
  const parts: PartFate[] = [...instance].map(([inst, def]) => {
    const list = meets.get(inst) ?? [];
    let worst: Meet | null = null;
    for (const m of list) if (!worst || m.approach - m.tol > worst.approach - worst.tol) worst = m;
    const aliveIn = island.members.find((m) => m.vessel.parts.some((p) => p.instanceId === inst))?.vessel.id ?? null;
    const verdict: PartFate['verdict'] = list.length === 0 ? 'never met' : list.some(over) ? 'OVER' : list.some((m) => m.approach > m.tol) ? 'EDGE' : 'under';
    return { part: inst, def, first: list[0] ?? null, worst, destroyed: destroyed.get(inst) ?? null, aliveIn, brokeOff: brokeOff.get(inst) ?? null, verdict };
  });
  const faults: string[] = [];
  for (const p of parts) {
    if (p.verdict !== 'OVER') continue;
    const m = (meets.get(p.part) ?? []).find(over)!;
    // Destroyed, or broke off (left the craft as a piece) at or after the meeting.
    const kept = p.destroyed === null && (p.brokeOff === null || p.brokeOff.tick < m.tick - 1);
    if (kept) faults.push(`${p.part} met the ${surface.water ? 'water' : 'ground'} at ${m.approach.toFixed(2)} m/s (whole ${m.approachSpeed.toFixed(2)}; ${m.kind}, tick ${m.tick}) over its tolerance ${m.tol} and is ${p.aliveIn ? `alive in ${p.aliveIn}` : 'gone'}${p.brokeOff ? `, broke off at ${p.brokeOff.tick}` : ''}`);
  }
  const end = island.members.map((m) => {
    const v = m.vessel;
    const state = island.stateOf(v.id)!;
    const low = Math.min(...probesOf(v, state, spin, body.radius, surface, island.ut).map((x) => x.gap));
    return { id: v.id, parts: v.parts.length, hold: v.hold, crew: v.crewAlive, lowest: low, speed: v3.len(v3.sub(state.v, v3.cross(spin, state.r))) };
  });
  const where = `${d.water ? 'sea' : d.body}${d.equator ? ' equator' : ''}${d.slopeDeg ? ` slope ${d.slopeDeg} deg` : ''}`;
  const label =
    d.sink !== undefined
      ? `${where} ${d.craft} sink ${d.sink} m/s across ${d.lateral ?? 0} m/s`
      : d.clientStart
        ? `${d.body} ${d.craft}, origin ${d.height} m (the slots case's start)`
        : `${d.body} ${d.craft} ${d.body === 'moon' ? `from ${d.height} m` : `at the Moon's ${d.height} m speed`}`;
  return { drop: d, label, touchdownTick, touchdown, legs, legEvents, parts, pieces, end, deepest, deepestAt, deepestPart, goneInClientWindow, ticks: tick, faults };
}

const f2 = (x: number | null | undefined): string => (x === null || x === undefined ? '-' : x.toFixed(2));

/** One flight's lines of the table. */
export function tableOf(r: FallResult): string {
  const td = r.touchdownTick;
  const rel = (t: number): string => (td >= 0 ? `${t - td >= 0 ? '+' : ''}${t - td}` : `@${t}`);
  const lines: string[] = [];
  lines.push(
    `### ${r.label}: first contact ${r.touchdown ? `${f2(r.touchdown.speed)} m/s (${r.touchdown.part}, tick ${td})` : 'NONE'}; ${r.ticks} ticks flown`,
  );
  if (r.legs.length > 0 || r.legEvents.length > 0) {
    const seen = r.legs.map((l) => `leg ${l.leg} ${l.collapsedAt === null ? 'stands' : `collapsed ${rel(l.collapsedAt)} (crushed ${f2(l.crushed)} m)`}`).join('; ');
    lines.push(`  legs: ${r.legEvents.length === 0 ? 'none collapses' : `${r.legEvents.length} collapse at ${[...new Set(r.legEvents)].map(rel).join(', ')}`}${seen ? ` (at the ticks' ends: ${seen})` : ''}`);
  }
  for (const p of r.parts) {
    const m = p.worst;
    const met = m ? `met WHOLE ${f2(m.approachSpeed)}/${f2(m.afterSpeed)} m/s, normal ${f2(m.approach)}/${f2(m.after)} (${m.kind}, ${rel(m.tick)}) tol ${m.tol} ${p.verdict}` : 'never met the surface';
    const fate = p.destroyed ? `DESTROYED ${rel(p.destroyed.tick)} (${p.destroyed.cause})` : p.aliveIn ? `alive in ${p.aliveIn}` : 'gone with its piece';
    lines.push(`  ${p.part.padEnd(18)} ${met}; ${fate}${p.brokeOff ? `; broke off ${rel(p.brokeOff.tick)} as ${p.brokeOff.vesselId}` : ''}`);
  }
  lines.push(`  pieces: ${r.pieces.length === 0 ? 'none' : r.pieces.map((p) => `${p.id} ${rel(p.tick)}${p.gone ? ` gone ${rel(p.gone.tick)} (${p.gone.reason})` : ' stays'}`).join('; ')}`);
  lines.push(`  at the end: ${r.end.length === 0 ? 'no member' : r.end.map((e) => `${e.id} ${e.parts} parts, ${e.hold ?? 'free'}, crew ${e.crew ? 'alive' : 'lost'}, lowest ${f2(e.lowest)} m, ${f2(e.speed)} m/s`).join('; ')}`);
  lines.push(`  deepest ${r.deepest.toFixed(3)} m: ${r.deepestAt}; members gone within ${CLIENT_WINDOW_S} s of the start: ${r.goneInClientWindow}`);
  if (r.faults.length > 0) lines.push(`  THE LAW BROKEN: ${r.faults.join(' | ')}`);
  return lines.join('\n');
}

/** The mass a vessel can be given by its tanks, from every resource empty to every resource full, kg. */
export function massRange(v: Vessel): { min: number; max: number } {
  return { min: tunedTo(v, 0, true).mp.mass, max: tunedTo(v, 1, true).mp.mass };
}

/**
 * A copy of `v` whose every resource stands at one fill fraction: the fraction itself (`asFraction`), or the one that gives
 * the copy the mass `value` (the mass is linear in the fill). Throws when the tanks cannot make that mass.
 */
export function tunedTo(v: Vessel, value: number, asFraction = false): Vessel {
  const fill = (f: number): Vessel => {
    const c = cloneVessel(v);
    for (const p of c.parts) p.resources = (p.def.resources ?? []).map((r) => r.capacity * f);
    computeMassProps(c);
    return c;
  };
  if (asFraction) return fill(value);
  const lo = fill(0).mp.mass;
  const hi = fill(1).mp.mass;
  if (value === lo || hi === lo) {
    if (Math.abs(value - lo) > 1e-9 * Math.max(1, lo)) throw new Error(`tunedTo: ${v.id} weighs ${lo} kg whatever its fill, not ${value}`);
    return fill(0);
  }
  const f = (value - lo) / (hi - lo);
  if (!(f >= 0 && f <= 1)) throw new Error(`tunedTo: ${v.id} weighs ${lo} to ${hi} kg, not ${value}`);
  return fill(f);
}

/** One vessel of a meeting: its mass, the lowest and the highest crash tolerance of its parts (`crashToleranceOf`), its parts before and after. */
export interface MeetingSide {
  id: string;
  mass: number;
  tolLow: number;
  tolHigh: number;
  parts: number;
  left: number;
  /** The part keys the `collision` events say were destroyed. */
  destroyed: string[];
}

export interface MeetingResult {
  label: string;
  light: MeetingSide;
  heavy: MeetingSide;
  /** What the law says each vessel meets the other at, from the stated closing speed: closing x m_other / (m_own + m_other). */
  dvLight: number;
  dvHeavy: number;
  /** The relative speed the first `collision` event states (the centres of mass'), or null when none. */
  collision: number | null;
}

/**
 * VESSEL AGAINST VESSEL: `light` and `heavy` (copies, as members of a bare island in a low orbit), the light one 0.5 m off the
 * heavy one's side, closing at `closing` m/s along the normal of the two hulls where they touch, with `across` m/s along them
 * besides (their relative velocity at the start; `mover`: the one that moves, the other on the orbit). Flown 2 s.
 */
export function meeting(s: Setup, lightIn: Vessel, heavyIn: Vessel, closing: number, across: number, mover: 'light' | 'heavy'): MeetingResult {
  const LEO = 6_371_000 + 400_000;
  const speed = Math.sqrt(s.defs.bodies['earth']!.mu / LEO);
  const island = islandAt(s, 'earth');
  const own = (src: Vessel, id: string): Vessel => {
    // (One launched craft of its own: no lineage, its vessel id its craft id.)
    const v = cloneVessel(src);
    v.crafts[0]!.craftId = id;
    v.crafts[0]!.parent = null;
    v.id = singleCraftVesselId(v.crafts[0]!);
    v.hold = null;
    v.anchor = null;
    v.surface = 'none';
    v.w = v3.zero();
    v.q = quat.identity();
    computeMassProps(v);
    return v;
  };
  const heavy = own(heavyIn, 'heavy');
  const light = own(lightIn, 'light');
  heavy.r = { x: LEO, y: 0, z: 0 };
  // Half a metre off its side along +x; one that slides starts back along +y by the way it slides before the gap closes.
  const gapAt = (r: Vec3): number => ((light.r = r), vesselClearance(heavy, light));
  const place = (r: Vec3, gap: number): Vec3 => {
    for (let i = 0; i < 60 && Math.abs(gapAt(r) - gap) > 1e-6; i++) r.x += gap - gapAt(r);
    return r;
  };
  let normal: Vec3 = { x: 1, y: 0, z: 0 };
  if (across === 0) {
    // (The hulls are round: abreast they touch off the line of the centres. It comes in along the normal there, the way the gap grows fastest.)
    const touch = place({ x: LEO + 40, y: 0, z: 0 }, 0.01);
    const slope = (d: Vec3): number => gapAt(v3.add(touch, d)) - gapAt(v3.sub(touch, d));
    normal = v3.normalize({ x: slope({ x: 1e-3, y: 0, z: 0 }), y: slope({ x: 0, y: 1e-3, z: 0 }), z: slope({ x: 0, y: 0, z: 1e-3 }) });
    light.r = v3.add(touch, v3.scale(normal, 0.49));
  } else light.r = place({ x: LEO + 40, y: -across * (0.5 / closing), z: 0 }, 0.5);
  const orbit = { x: 0, y: speed, z: 0 };
  const rel = v3.add(v3.scale(normal, -closing), { x: 0, y: across, z: 0 });
  heavy.v = mover === 'heavy' ? v3.sub(orbit, rel) : v3.clone(orbit);
  light.v = mover === 'light' ? v3.add(orbit, rel) : v3.clone(orbit);
  const side = (v: Vessel): MeetingSide => {
    const tols = v.parts.map((p) => crashToleranceOf(p, s.deps.rules));
    return { id: v.id, mass: v.mp.mass, tolLow: Math.min(...tols), tolHigh: Math.max(...tols), parts: v.parts.length, left: 0, destroyed: [] };
  };
  const sides = { light: side(light), heavy: side(heavy) };
  const m = sides.light.mass + sides.heavy.mass;
  island.add(heavy);
  island.add(light);
  let collision: number | null = null;
  for (let i = 0; i < 240; i++) {
    for (const e of island.step().events) {
      if (e.type !== 'collision' || e.vesselId !== 'light') continue;
      collision ??= e.relSpeed;
      for (const k of e.partsDestroyed) (k.startsWith('light') ? sides.light : sides.heavy).destroyed.push(k);
    }
  }
  const partsLeft = (craft: string): number => island.members.reduce((n, x) => n + x.vessel.parts.filter((p) => x.vessel.crafts[p.craft]!.craftId.startsWith(craft)).length, 0);
  sides.light.left = partsLeft('light');
  sides.heavy.left = partsLeft('heavy');
  const label = `${sides.light.mass.toFixed(0)} kg against ${sides.heavy.mass.toFixed(0)} kg (1:${(sides.heavy.mass / sides.light.mass).toFixed(1)}), closing ${closing.toFixed(2)} m/s across ${across} m/s, the ${mover} one moving`;
  return { label, light: sides.light, heavy: sides.heavy, dvLight: (closing * sides.heavy.mass) / m, dvHeavy: (closing * sides.light.mass) / m, collision };
}

/** One meeting's line of the table. */
export function meetingLine(r: MeetingResult): string {
  const one = (name: string, x: MeetingSide, dv: number): string => `${name} meets at ${f2(dv)} m/s (tol ${x.tolLow}${x.tolHigh !== x.tolLow ? ` to ${x.tolHigh}` : ''}): ${x.parts - x.left} of ${x.parts} parts lost${x.destroyed.length > 0 ? ` [${x.destroyed.join(' ')}]` : ''}`;
  return `${r.label}: collision ${r.collision === null ? 'NONE' : `at ${f2(r.collision)} m/s`}; ${one('the light', r.light, r.dvLight)}; ${one('the heavy', r.heavy, r.dvHeavy)}`;
}
