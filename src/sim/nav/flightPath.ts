/**
 * THE PATH A PLAN LEADS TO: coasts on conics, and between them the pushes of the maneuver nodes as the craft's engines make them
 * (src/sim/nav/burn.ts). A node says how much, which way and around which moment: its direction is read on the coast at that moment, and
 * the burn is lit so long before that the middle of its push falls there. A craft without an engine is pushed at once, at the node.
 */
import type { BurnArc, ManeuverNode, OrderedBurn } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodySystem } from '../bodies/bodySystem';
import { floorAltitude, surfaceRadiusRange } from '../bodies/shape';
import { surfaceRadiusInertial } from '../orbit/events';
import { nodeDeltaVInertial } from '../orbit/maneuver';
import { chainUpTo, pathEnd, predictChain, stateOnPatches, type PatchWithOrbit, type PredictOptions, type TrajectoryState } from '../orbit/patches';
import { flyBurn, planBurn, stagesAfter, type Burn, type BurnStage, type PushState, type Surroundings } from './burn';

/** One node of a plan, as it is flown. */
export interface FlownNode {
  nodeId: string;
  /** The light of the engine, the cut and the end of the thrust; all the node's own moment when the push comes at once. */
  lit: number;
  cut: number;
  out: number;
  /** m/s the tanks do not hold. */
  short: number;
}

export interface FlightPath {
  current: PatchWithOrbit[];
  planned: PatchWithOrbit[];
  /** In the order they are flown, no further than the path leads; without those whose moment passes while the engine still burns for another. */
  nodes: FlownNode[];
}

/** The burn in hand: what is left of the push (inertial axes, m/s), whether some of it is made, and whether the engine runs. */
export interface BurnInHand {
  nodeId: string;
  left: Vec3;
  begun: boolean;
  running: boolean;
}

const ordered = (n: ManeuverNode | OrderedBurn): n is OrderedBurn => 'by' in n;

/** The coast from `from` at `ut`, with the place of the push `next` marked on it, and at its start the pushes that the one before left no time for. */
function coastTo(system: BodySystem, from: TrajectoryState, ut: number, next: ManeuverNode | OrderedBurn | undefined, passed: readonly (ManeuverNode | OrderedBurn)[], opts: PredictOptions): PatchWithOrbit[] {
  const chain = predictChain(system, from, ut, next ? { id: next.id, ut: Math.max(ut, next.ut) } : null, opts);
  const first = chain[0]?.patch;
  if (first) for (const n of passed) first.markers.unshift({ kind: 'maneuverNode', ut, bodyId: first.bodyId, r: v3.clone(from.r), nodeId: n.id });
  for (const n of next ? [next, ...passed] : passed) {
    if (ordered(n)) for (const { patch } of chain) for (const m of patch.markers) if (m.nodeId === n.id) Object.assign(m, { by: n.by, value: v3.len(n.dv) });
  }
  return chain;
}

/** An engine is not lit for the next node before it has been out so long, s. */
const RELIGHT = 0.1;
/** The edge of a sphere is found within this part of the sphere. */
const EDGE = 1 / 50;

/** The body whose sphere of influence holds the place, out of its own, the one round it and those of `children`. */
function inSphere(system: BodySystem, s: PushState, children: (s: PushState) => readonly string[]): PushState {
  let { bodyId, r, v } = s;
  for (let guard = 0; guard < 4; guard++) {
    const body = system.body(bodyId);
    if (body.soiRadius !== null && body.parentId !== null && v3.len(r) > body.soiRadius) {
      const at = system.stateRelParent(bodyId, s.ut);
      ({ bodyId, r, v } = { bodyId: body.parentId, r: v3.add(r, at.r), v: v3.add(v, at.v) });
      continue;
    }
    const child = children({ bodyId, r, v, ut: s.ut }).find((id) => v3.len(v3.sub(r, system.stateRelParent(id, s.ut).r)) < (system.body(id).soiRadius ?? 0));
    if (child === undefined) break;
    const at = system.stateRelParent(child, s.ut);
    ({ bodyId, r, v } = { bodyId: child, r: v3.sub(r, at.r), v: v3.sub(v, at.v) });
  }
  return { bodyId, r, v, ut: s.ut };
}

/**
 * What a burn of `dv` m/s that is out at `until` takes place in. Which spheres it can reach at all is asked once for each body, for the
 * bodies round a star may be hundreds.
 */
function surroundings(system: BodySystem, until: number, dv: number, opts: PredictOptions): Surroundings {
  const known = new Map<string, { edge: boolean; children: readonly string[]; shell: number }>();
  const about = (s: PushState): { edge: boolean; children: readonly string[]; shell: number } => {
    const found = known.get(s.bodyId);
    if (found) return found;
    const body = system.body(s.bodyId);
    const r = v3.len(s.r);
    const time = Math.max(0, until - s.ut);
    const way = time * (v3.len(s.v) + dv + (time * body.mu) / (r * r));
    const children = body.childIds.filter((id) => {
      const { soiRadius, ephemeris } = system.body(id);
      if (soiRadius === null || !ephemeris) return false;
      const { rMin, rMax, vMax } = ephemeris.bounds(s.ut, until);
      if (r + way < rMin - soiRadius || r - way > rMax + soiRadius) return false;
      return v3.dist(s.r, system.stateRelParent(id, s.ut).r) - soiRadius < way + vMax * time;
    });
    const { def } = body;
    const shell = surfaceRadiusRange(def).max + Math.max(0, def.atmosphere?.simTop ?? 0, def.terrain?.maxElevation ?? 0, def.ocean?.seaLevel ?? 0);
    const it = { edge: body.soiRadius !== null && body.parentId !== null && r + way > body.soiRadius, children, shell };
    known.set(s.bodyId, it);
    return it;
  };
  const inAir = (s: PushState): boolean => {
    const top = system.body(s.bodyId).def.atmosphere?.simTop;
    return top !== undefined && v3.len(s.r) < surfaceRadiusInertial(system, s.bodyId, s.r) + top;
  };
  const inGround = (s: PushState): boolean => {
    const { def, radius } = system.body(s.bodyId);
    const r = v3.len(s.r);
    const sea = def.ocean?.seaLevel ?? -Infinity;
    if (!opts.terrainHeight || !def.terrain) return r < Math.max(surfaceRadiusInertial(system, s.bodyId, s.r) + (floorAltitude(def) ?? 0), radius + sea);
    const height = opts.terrainHeight(s.bodyId, v3.scale(quat.rotateInv(system.orientation(s.bodyId, s.ut), s.r), 1 / r));
    return r < radius + Math.max(sea, Math.min(def.terrain.maxElevation, Math.max(def.terrain.minElevation, height)));
  };
  return {
    mu: (id) => system.body(id).mu,
    clear(s) {
      const { edge, children } = about(s);
      let time = Infinity;
      const look = (soi: number, gap: number, speed: number): void => void (time = Math.min(time, Math.max(gap, EDGE * soi) / Math.max(speed, 1e-3)));
      if (edge) look(system.body(s.bodyId).soiRadius!, system.body(s.bodyId).soiRadius! - v3.len(s.r), v3.len(s.v));
      for (const id of children) {
        const at = system.stateRelParent(id, s.ut);
        const soi = system.body(id).soiRadius!;
        look(soi, v3.dist(s.r, at.r) - soi, v3.dist(s.v, at.v));
      }
      return time;
    },
    about(s) {
      const { edge, children } = about(s);
      return edge || children.length > 0 ? inSphere(system, s, (x) => about(x).children) : s;
    },
    // (Only a way down counts: a craft that climbs out of the air has not ended in it.)
    met(from, to) {
      if (v3.len(to.r) >= about(to).shell) return null;
      if (inAir(to) && !inAir(from)) return 'atmosphere';
      return inGround(to) && !inGround(from) ? 'impact' : null;
    },
  };
}

/** The path of a craft at `state` at `ut` that flies `nodes`, the pilot's and those of whoever flies for the pilot (those behind it are left out, but for the one in hand), with `stages`. */
export function flightPath(system: BodySystem, state: TrajectoryState, ut: number, nodes: readonly (ManeuverNode | OrderedBurn)[], stages: readonly BurnStage[], hand: BurnInHand | null, opts: PredictOptions = {}): FlightPath {
  // (A burn that has begun is flown to its end, whatever is planned before it.)
  const first = (n: ManeuverNode | OrderedBurn): number => (hand?.begun && n.id === hand.nodeId ? 0 : 1);
  const ahead = nodes.filter((n) => n.ut >= ut || n.id === hand?.nodeId).sort((a, b) => first(a) - first(b) || a.ut - b.ut || (a.id < b.id ? -1 : 1));
  const current = coastTo(system, state, ut, ahead[0], [], opts);
  const planned: PatchWithOrbit[] = [];
  const flown: FlownNode[] = [];
  let coast = current;
  let since = ut;
  let tanks = stages;
  for (let i = 0; i < ahead.length; ) {
    const node = ahead[i]!;
    const mine = hand?.nodeId === node.id ? hand : null;
    const at = stateOnPatches(coast, node.ut) ?? (mine ? stateOnPatches(coast, since) : null);
    if (!at) break;
    const push = mine ? mine.left : ordered(node) ? node.dv : nodeDeltaVInertial(node.dv, at.r, at.v);
    const dv = v3.len(push);
    const burn: Burn | null = dv > 0 ? planBurn(tanks, dv, mine?.running === true) : null;
    const lit = burn && !mine?.running ? Math.max(since, node.ut - burn.middle) : burn ? since : Math.max(since, node.ut);
    const from = stateOnPatches(coast, lit);
    if (!from) break;
    let after: PushState = { bodyId: from.bodyId, r: from.r, v: v3.add(from.v, push), ut: lit };
    let met: 'atmosphere' | 'impact' | null = null;
    let arc: BurnArc | null = null;
    if (burn) {
      const points: BurnArc['points'] = [];
      const seen = (s: PushState): void => void points.push({ ut: s.ut, r: s.bodyId === from.bodyId ? s.r : v3.add(s.r, system.stateRelative(s.bodyId, from.bodyId, s.ut).r) });
      ({ at: after, met } = flyBurn(surroundings(system, lit + burn.out, dv, opts), { ...from, ut: lit }, v3.scale(push, 1 / dv), burn, seen));
      arc = { nodeId: node.id, bodyId: from.bodyId, tStart: lit, tEnd: after.ut, points };
      tanks = stagesAfter(tanks, burn);
    }
    const out = after.ut;
    if (i > 0) planned.push(...chainUpTo(system, coast, lit));
    flown.push({ nodeId: node.id, lit, cut: burn ? Math.min(out, lit + burn.cut) : lit, out, short: burn?.short ?? 0 });
    // (No engine is lit for a node whose moment passes while it still burns for this one: that one is not flown.)
    let next = i + 1;
    while (next < ahead.length && ahead[next]!.ut < out) next++;
    coast = met ? [pathEnd(system, after, out, met)] : coastTo(system, after, out, ahead[next], ahead.slice(i + 1, next), opts);
    if (arc && coast[0]) coast[0].patch.burn = arc;
    for (const x of coast) x.patch.afterNodeId = node.id;
    since = out + RELIGHT;
    i = met ? ahead.length : next;
  }
  if (flown.length > 0) planned.push(...coast);
  return { current, planned, nodes: flown };
}
