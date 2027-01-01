/**
 * THE THRESHOLD WATCH: which members are close to an outcome that is the server's to say (a part that breaks, a joint, a canopy,
 * a hard landing, a collision ahead). While a member is watched its replicas follow it closely and its levers act later.
 *
 * So it is for those alone whom something may break: what comes down on its wheels as gently as they are made for is flown by
 * hand to the ground, and what stands on something is not watched against what it stands on.
 */
import type { PartRuntime, Vessel } from '../vessel';
import { mat3 } from '@/core/math/mat';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { advance, newImpact, newMotion, type Motion } from '../contact/advance';
import { crashToleranceOf } from '../contact/damage';
import { moduleFeet } from '../modules';
import { distanceTo, frameOf } from '../settlement/fixture';
import { structureOf } from '../vessel';
import { collidersOf, newNear, newPairHit, newRelPose, type ColliderSet } from '../vessel/collide/colliders';
import { reachAlong } from '../vessel/collide/convex';
import type { IslandEnv } from './environment';
import { FLOOR_LEAN, groundAt, SCRATCH } from './fixtures';
import type { IslandImpl } from './island';
import type { Rec } from './members';
import { exempt } from './pairs';
import { envAt } from './reference';

/** Fractions of the threshold watch: within 10 % of a temperature limit, above 80 % of a joint limit, a blow at 90 % of the speed that leaves a mark. */
export const WATCH_TEMPERATURE_FRACTION = 0.9;

export const WATCH_JOINT_FRACTION = 0.8;

const WATCH_BLOW_FRACTION = 0.9;
/** Slower than this nothing is harmed by anything, m/s. */
const GENTLE = 0.25;
/** Nearer than this is there, m. */
const TOUCH = 0.05;

/** Something of it is at its limit already: a joint, the heat, a canopy. */
function strained(v: Vessel): boolean {
  const st = structureOf(v);
  if (v.gLoad > WATCH_JOINT_FRACTION * st.minJointG) return true;
  for (const p of v.parts) {
    if (p.stress > 0) return true;
    const surfaces = p.def.thermal?.surfaces;
    if (surfaces) for (let k = 0; k < surfaces.length; k++) if (p.temps[k]! > WATCH_TEMPERATURE_FRACTION * surfaces[k]!.maxTemp) return true;
    for (const m of p.modules) if (m.type === 'parachute' && (m.state === 'reefed' || m.state === 'full') && m.envelope !== null && m.envelope !== 'safe') return true;
  }
  return false;
}

/** True when a member is close to a threshold outcome ("threshold watch"), as it stands now. */
export const isWatched = (island: IslandImpl, rec: Rec): boolean =>
  (rec.mode === 'integrated' && (strained(rec.vessel) || landsHard(island, rec))) || island.active.some((other) => other !== rec && meeting(island, rec, other)?.a === true);

export function watchThresholds(island: IslandImpl): void {
  const { active } = island;
  for (const rec of active) rec.thresholdWatch = rec.mode === 'integrated' && (strained(rec.vessel) || landsHard(island, rec));
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const [a, b] = [active[i]!, active[j]!];
      if (a.thresholdWatch && b.thresholdWatch) continue;
      const hurt = meeting(island, a, b);
      if (hurt === null) continue;
      if (hurt.a) a.thresholdWatch = true;
      if (hurt.b) b.thresholdWatch = true;
    }
  }
}

export function thresholdWatch(island: IslandImpl): boolean {
  for (const rec of island.active) if (rec.thresholdWatch) return true;
  return false;
}

// ------------------------------------------------------------------------------------------------ what it will meet

const stands = ({ hold, contact }: Vessel): boolean => hold !== null || contact.anyContact;

/** What a part takes without a mark, m/s. */
const bears = (island: IslandImpl, p: PartRuntime): number => p.def.zones?.reduce((least, z) => Math.min(least, z.v0), Infinity) ?? SCRATCH * crashToleranceOf(p, island.deps.rules);

/** The speed a vessel can meet something at that lies `towards` it (a direction in its own axes) without a mark: its gear's, when that is down and this is a floor to it. `part`: what of it will touch; null: what reaches farthest. */
function bearsThere(island: IslandImpl, v: Vessel, towards: Vec3, part: number | null): number {
  const st = structureOf(v);
  const middle = v3.zero();
  let feet = 0;
  let gear = Infinity;
  moduleFeet(st, (pr) => {
    v3.addScaledTo(middle, middle, pr, 1);
    feet++;
    const { def } = v.parts[pr.part]!;
    gear = Math.min(gear, def.zones?.find((z) => z.id === '')?.v0 ?? SCRATCH * pr.crash);
  });
  if (feet > 0) {
    const down = v3.sub(v3.scale(middle, 1 / feet), v.mp.com);
    if (v3.dot(down, towards) > FLOOR_LEAN * v3.len(down)) return gear;
  }
  if (part === null) {
    let far = -Infinity;
    for (const p of collidersOf(v).pieces) {
      const reach = reachAlong(p, towards.x, towards.y, towards.z);
      if (reach <= far) continue;
      far = reach;
      part = p.part;
    }
  }
  const met = part === null ? undefined : v.parts[part];
  return met === undefined ? Infinity : bears(island, met);
}

/** The ground, the sea or something built is within the watch time of it on its way, and it comes in faster than it can bear. */
function landsHard(island: IslandImpl, rec: Rec): boolean {
  const { vessel: v } = rec;
  if (v.hold !== null || island.reference !== null || v.parts.length === 0 || !Number.isFinite(v.groundClearance)) return false;
  const env = envAt(island, rec, island.ut);
  const over = v3.sub(v.v, v3.cross(env.spin, v.r));
  const speed = v3.len(over);
  if (speed <= GENTLE) return false;
  const time = island.deps.rules.time.watchGroundTime;
  if (!v.contact.anyContact && v.groundClearance < time * speed && fallsHard(island, v, env, over, time)) return true;
  return runsIntoWalls(island, rec, env, over, time);
}

const LOOKS = 4;
/** How the height under it grows less along its way, over the shape the ground has on the whole. */
function fallsHard(island: IslandImpl, v: Vessel, env: IslandEnv, over: Vec3, time: number): boolean {
  const back = (x: Vec3): Vec3 => quat.rotateInv(env.qFixedToInertial, x);
  const from = back(v.r);
  const way = back(over);
  const level = Math.sqrt(Math.max(0, v3.lenSq(over) - (v3.dot(over, v.r) / v3.len(v.r)) ** 2));
  const band = Math.max(1, v.groundClearance);
  const heights = (s: number): { high: number; floor: number } => {
    const at = v3.addScaled(from, way, s);
    const high = v3.len(at);
    const ground = env.terrainHeight(v3.scale(at, 1 / high), band);
    return { high, floor: env.ocean === null ? ground : Math.max(ground, 0) };
  };
  const dt = time / LOOKS;
  let was = heights(0);
  let left = v.groundClearance;
  for (let k = 1; k <= LOOKS; k++) {
    const is = heights(k * dt);
    const less = was.high - was.floor - (is.high - is.floor);
    left -= less;
    if (left <= 0) {
      const slope = level > 0 ? (is.floor - was.floor) / (level * dt) : 0;
      const closing = less / dt / Math.sqrt(1 + slope * slope);
      return closing > WATCH_BLOW_FRACTION * bearsThere(island, v, quat.rotateInv(v.q, v3.scale(v.r, -1 / v3.len(v.r))), null);
    }
    was = is;
  }
  return false;
}

const own = newMotion();
const theirs = newMotion();
const impact = newImpact(newPairHit(), newRelPose());

function moves(out: Motion, p: Vec3, v: Vec3, q: Parameters<typeof mat3.fromQuat>[0]): Motion {
  out.px = p.x;
  out.py = p.y;
  out.pz = p.z;
  out.vx = v.x;
  out.vy = v.y;
  out.vz = v.z;
  out.m.set(mat3.fromQuat(q));
  return out;
}

/** What two bodies that go on as they go will touch each other with first, and how squarely: the normal in the first's axes and the speed along it; null: nothing within `time`. */
function ahead(A: ColliderSet, B: ColliderSet, time: number): { normal: Vec3; closing: number; a: number; b: number } | null {
  if (!advance(A, B, own, theirs, time, TOUCH, impact, newNear())) return null;
  const { hit, attitudeA: m } = impact;
  const normal = { x: hit.nx, y: hit.ny, z: hit.nz };
  const n = { x: m[0]! * hit.nx + m[1]! * hit.ny + m[2]! * hit.nz, y: m[3]! * hit.nx + m[4]! * hit.ny + m[5]! * hit.nz, z: m[6]! * hit.nx + m[7]! * hit.ny + m[8]! * hit.nz };
  const closing = -((theirs.vx - own.vx) * n.x + (theirs.vy - own.vy) * n.y + (theirs.vz - own.vz) * n.z);
  return { normal, closing, a: A.pieces[hit.pieceA]!.part, b: B.pieces[hit.pieceB]!.part };
}

function runsIntoWalls(island: IslandImpl, rec: Rec, env: IslandEnv, over: Vec3, time: number): boolean {
  if (island.fixtures.length === 0) return false;
  const { vessel: v } = rec;
  const craft = collidersOf(v);
  const at = quat.rotateInv(env.qFixedToInertial, v.r);
  const way = quat.rotateInv(env.qFixedToInertial, over);
  const sq = v3.lenSq(way);
  const up = quat.rotateInv(v.q, v3.normalize(v.r));
  const footed = stands(v);
  for (const { blocks, centre, radius } of groundAt(island, env).solids) {
    if (v3.dist(at, centre) > radius + craft.radius + time * Math.sqrt(sq)) continue;
    for (const block of blocks) {
      // (The nearest the middle of the craft comes to the module, by the ball about it.)
      const { box: b, module } = block;
      const middle = v3.add(module.p, quat.rotate(module.q, { x: (b[0]! + b[3]!) / 2, y: (b[1]! + b[4]!) / 2, z: (b[2]! + b[5]!) / 2 }));
      const s = Math.min(time, Math.max(0, v3.dot(v3.sub(middle, at), way) / sq));
      if (distanceTo(block, v3.addScaled(at, way, s)) > craft.radius + Math.hypot(b[3]! - b[0]!, b[4]! - b[1]!, b[5]! - b[2]!) / 2) continue;
      for (const shell of block.shells) {
        const f = frameOf(shell, 0);
        moves(own, v3.zero(), v.v, v.q);
        moves(theirs, v3.sub(f.o, v.r), f.v, f.r);
        const met = ahead(craft, shell.set, time);
        if (met === null || met.closing <= GENTLE || (footed && -v3.dot(met.normal, up) > FLOOR_LEAN)) continue;
        if (met.closing > WATCH_BLOW_FRACTION * bearsThere(island, v, met.normal, met.a)) return true;
      }
    }
  }
  return false;
}

/** Which of two members the blow would mark that they are about to deal each other; null: they do not meet. Each takes the speed the other's mass gives it. */
function meeting(island: IslandImpl, a: Rec, b: Rec): { a: boolean; b: boolean } | null {
  const [x, y] = [a.vessel, b.vessel];
  if ((x.hold !== null && y.hold !== null) || a.on === b || b.on === a) return null;
  const time = island.deps.rules.time.watchGroundTime;
  const p = v3.sub(y.r, x.r);
  const u = v3.sub(y.v, x.v);
  const sq = v3.lenSq(u);
  if (sq <= GENTLE * GENTLE) return null;
  const s = Math.min(time, Math.max(0, -v3.dot(p, u) / sq));
  // (The radii last: most pairs never come near each other.)
  const near = v3.len(v3.addScaled(p, u, s));
  const [A, B] = [collidersOf(x), collidersOf(y)];
  if (near > A.radius + B.radius + TOUCH || exempt(island, x.id, y.id)) return null;
  moves(own, v3.zero(), x.v, x.q);
  moves(theirs, p, y.v, y.q);
  const met = ahead(A, B, time);
  if (met === null || met.closing <= GENTLE) return null;
  const mass = x.mp.mass + y.mp.mass;
  const back = quat.rotateInv(y.q, quat.rotate(x.q, v3.neg(met.normal)));
  return {
    a: (met.closing * y.mp.mass) / mass > WATCH_BLOW_FRACTION * bearsThere(island, x, met.normal, met.a),
    b: (met.closing * x.mp.mass) / mass > WATCH_BLOW_FRACTION * bearsThere(island, y, back, met.b),
  };
}
