/**
 * WHAT A VIEW THAT IS NOBODY'S CAN GO TO AND HOLD ON TO: a craft wherever it is, flying or standing in a town, a place on the
 * ground, a whole body. Where that is in a picture, the frame it is told in, the ground below a place and the room round it.
 */
import type { FrameRef, Pose } from '@/core/contracts/frames';
import type { DefLibrary } from '@/core/contracts/defs';
import type { PartSnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { StandingSnapshot } from '@/core/contracts/viewer';
import { zoneAt } from '@/core/form/zones';
import { quat, type Quat } from '@/core/math/quat';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { lookRotation, slerpDir, vesselComRoot } from './cameraMath';
import { bodyUnder } from './looker';

export type Aim =
  | { kind: 'craft'; craft: string }
  /** A place on the ground: its direction from the middle of the body, in the axes that turn with it, and its height over the reference radius, m. */
  | { kind: 'place'; body: string; dir: Vec3; height: number; name: string }
  | { kind: 'body'; body: string };

export const sameAim = (a: Aim, b: Aim): boolean => a.kind === b.kind && (a.kind === 'craft' ? a.craft === (b as typeof a).craft : a.kind === 'body' ? a.body === (b as typeof a).body : a.name === (b as typeof a).name && a.body === (b as typeof a).body);

/** An aim as it is in one picture. */
export interface Sight {
  aim: Aim;
  name: string;
  /** Its middle in ROOT, and how far from there anything of it is, m. */
  centre: Vec3;
  radius: number;
  bodyId: string;
  /** What moves with it. */
  frame: FrameRef;
}

/** So much of the surroundings of a place on the ground is looked at, m. */
const PLACE = 30;
const RESTS: ReadonlySet<VesselSnapshot['situation']> = new Set<VesselSnapshot['situation']>(['prelaunch', 'landed', 'splashed']);

export const within = (outer: Pose, p: Vec3): Vec3 => v3.add(outer.p, quat.rotate(outer.q, p));
export const seenFrom = (outer: Pose, p: Vec3): Vec3 => quat.rotateInv(outer.q, v3.sub(p, outer.p));

/**
 * The picture that the place of a camera of the last one is told in: that one, for all that flies has gone on since. (From an origin that is
 * another now it was told anew, and is read in this one.)
 */
export const toldIn = (was: SimSnapshot | null, now: SimSnapshot): SimSnapshot => (was?.frame.epoch === now.frame.epoch ? was : now);

export const radiusIn = (defs: DefLibrary) => (body: string): number => defs.bodies[body]?.radius ?? 0;

const vesselOf = (s: SimSnapshot, craft: string): VesselSnapshot | undefined => s.vessels.find((v) => v.presentation !== true && v.parts.length > 0 && v.crafts.some((c) => c.id === craft));

function sightOfVessel(v: VesselSnapshot, craft: string): Sight {
  const rests = RESTS.has(v.situation);
  const part = v.parts.find((p) => p.craftId === craft) ?? v.parts[0]!;
  return { aim: { kind: 'craft', craft }, name: v.name, centre: vesselComRoot(v), radius: Math.max(1, v.boundingRadius), bodyId: v.bodyId, frame: rests ? { kind: 'body', body: v.bodyId } : { kind: 'part', craft: part.craftId, part: part.instanceId } };
}

function sightOfStanding(x: StandingSnapshot, body: string): Sight {
  return { aim: { kind: 'craft', craft: x.craft }, name: x.name ?? '', centre: x.poseRoot.p, radius: Math.max(1, x.radius), bodyId: body, frame: x.sails && x.parts[0] ? { kind: 'part', craft: x.craft, part: x.parts[0].instanceId } : { kind: 'body', body } };
}

/** Everything in the picture that can be gone to, the whole bodies excepted. */
export function sightsIn(s: SimSnapshot): Sight[] {
  const out: Sight[] = [];
  for (const v of s.vessels) if (v.presentation !== true && v.parts.length > 0 && v.crafts[0]) out.push(sightOfVessel(v, v.crafts[0].id));
  for (const x of s.standing ?? []) if (x.body !== null) out.push(sightOfStanding(x, x.body));
  return out;
}

/** Where an aim is now; null: it is not in the picture. */
export function sightOf(defs: DefLibrary, s: SimSnapshot, aim: Aim): Sight | null {
  if (aim.kind === 'craft') {
    const v = vesselOf(s, aim.craft);
    if (v) return sightOfVessel(v, aim.craft);
    const x = s.standing?.find((o) => o.craft === aim.craft);
    return x && x.body !== null ? sightOfStanding(x, x.body) : null;
  }
  const b = s.bodies.find((o) => o.id === aim.body);
  const def = defs.bodies[aim.body];
  if (!b || !def) return null;
  if (aim.kind === 'body') return { aim, name: def.name, centre: b.rRoot, radius: def.radius, bodyId: b.id, frame: { kind: 'orbit', body: b.id } };
  return { aim, name: aim.name, centre: within({ p: b.rRoot, q: b.qFixedToRoot }, v3.scale(aim.dir, def.radius + aim.height)), radius: PLACE, bodyId: b.id, frame: { kind: 'body', body: b.id } };
}

/** A frame in ROOT; null: what it is part of is not in the picture. */
export function frameIn(s: SimSnapshot, ref: FrameRef): Pose | null {
  if (ref.kind !== 'part') {
    const b = s.bodies.find((x) => x.id === ref.body);
    return b ? { p: b.rRoot, q: ref.kind === 'body' ? b.qFixedToRoot : quat.identity() } : null;
  }
  const v = vesselOf(s, ref.craft);
  const part = v?.parts.find((p) => p.craftId === ref.craft && p.instanceId === ref.part);
  if (v && part) return { p: within({ p: v.rRoot, q: v.q }, part.localPos), q: quat.mul(v.q, part.localRot) };
  return s.standing?.find((x) => x.craft === ref.craft)?.poseRoot ?? null;
}

/** How fast what stands still in a frame goes at a place, in ROOT, m/s. Of a ship that is told of as a thing that stands nobody says it: as the ground does. */
export function speedOf(s: SimSnapshot, ref: FrameRef, at: Vec3, under: string): Vec3 {
  const v = ref.kind === 'part' ? vesselOf(s, ref.craft) : undefined;
  if (v) return v3.add(v.vRoot, v3.cross(quat.rotate(v.q, v.w), v3.sub(at, v.rRoot)));
  const b = s.bodies.find((x) => x.id === (ref.kind === 'part' ? under : ref.body));
  if (!b) return v3.zero();
  return ref.kind === 'orbit' ? b.vRoot : v3.add(b.vRoot, v3.cross(b.spinRoot, v3.sub(at, b.rRoot)));
}

// ------------------------------------------------------------------------------------------------------- the ground

/** Eyes are no nearer to the ground than this, m. */
export const CLEAR = 1.6;

export interface Below {
  bodyId: string;
  centre: Vec3;
  /** Away from the middle of the body. */
  up: Vec3;
  /** The heights of the ground there are in. */
  known: boolean;
  /** Over the ground or the sea, m; while that is not known, over the reference radius. */
  height: number;
  /** So far down there is surely nothing, m. */
  room: number;
  /** An eye is at least this far from the middle, m. */
  least: number;
}

/**
 * The ground below a place. While its heights are on their way it may be as high as the highest there is on the body, and an eye stays
 * over that, or no lower than the lowest of `clear`: places that are over the ground, as where the eye was before.
 */
export function below(defs: DefLibrary, terrain: TerrainProvider | undefined, s: SimSnapshot, at: Vec3, ...clear: readonly Vec3[]): Below {
  const bodyId = bodyUnder(s, radiusIn(defs), at);
  const b = s.bodies.find((x) => x.id === bodyId)!;
  const def = defs.bodies[bodyId]!;
  const from = v3.sub(at, b.rRoot);
  const r = v3.len(from);
  const up = r > 0 ? v3.scale(from, 1 / r) : v3.unitZ();
  const dir = quat.rotateInv(b.qFixedToRoot, up);
  const known = !terrain || !def.terrain || terrain.bodyLoaded(bodyId, dir);
  const ground = Math.max(terrain && def.terrain && known ? terrain.heightAt(bodyId, dir, 0.5) : 0, def.ocean?.seaLevel ?? -Infinity);
  const height = Math.max(0, r - def.radius - ground);
  const on = { bodyId, centre: b.rRoot, up, known, height };
  if (known) return { ...on, room: height, least: def.radius + ground + CLEAR };
  const top = def.radius + terrain!.elevationRange(bodyId).max + CLEAR;
  return { ...on, room: Math.max(0, r - top), least: Math.min(top, Math.max(def.radius + CLEAR, Math.min(...clear.map((p) => v3.dist(p, b.rRoot))))) };
}

// --------------------------------------------------------------------------------------------------------- the rooms

/** The room a place in ROOT is in, and the vessel it is in; null: none. */
export function roomAt(defs: DefLibrary, s: SimSnapshot, at: Vec3): { zone: string; vesselId: string | null } | null {
  const zoneOf = (outer: Pose, parts: readonly PartSnapshot[], other: StandingSnapshot['channels']): string => {
    const p = seenFrom(outer, at);
    for (const part of parts) {
      const form = defs.parts[part.def]?.form;
      if (!form || form.zones.length === 0) continue;
      const moved = other[part.instanceId];
      const channels = part.channels && moved ? { names: part.channels.names, values: Float64Array.from(moved) } : (part.channels ?? null);
      const zone = zoneAt(form, quat.rotateInv(part.localRot, v3.sub(p, part.localPos)), channels);
      if (zone !== '') return zone;
    }
    return '';
  };
  for (const v of s.vessels) {
    if (v.presentation === true || v3.dist(at, v.rRoot) > v.boundingRadius) continue;
    const zone = zoneOf({ p: v.rRoot, q: v.q }, v.parts, {});
    if (zone !== '') return { zone, vesselId: v.id };
  }
  for (const x of s.standing ?? []) {
    if (v3.dist(at, x.poseRoot.p) > x.radius) continue;
    const zone = zoneOf(x.poseRoot, x.parts, x.channels);
    if (zone !== '') return { zone, vesselId: null };
  }
  return null;
}

// ------------------------------------------------------------------------------------------------------- which way

/** A look and what is up in it, unit vectors of one frame. */
export interface Gaze {
  ahead: Vec3;
  up: Vec3;
}

const STEEPEST = 85 * DEG;
/** Another idea of what is upright comes over the view with this time constant, s. */
const LEVELS = 0.6;

/** Turned to the right and up by a hand; never over the top. */
export function turned({ ahead, up }: Gaze, yaw: number, pitch: number): Gaze {
  const round = yaw === 0 ? ahead : quat.rotate(quat.fromAxisAngle(up, -yaw), ahead);
  const level = v3.reject(round, up);
  const flat = v3.len(level) < 1e-9 ? v3.anyOrthogonal(up) : v3.normalize(level);
  const steep = Math.asin(clamp(v3.dot(round, up), -1, 1));
  const to = clamp(steep + pitch, -STEEPEST, STEEPEST);
  return to === steep ? { ahead: round, up } : { ahead: v3.add(v3.scale(flat, Math.cos(to)), v3.scale(up, Math.sin(to))), up };
}

/** The same look with the vertical a little more upright. */
export function levelled({ ahead, up }: Gaze, vertical: Vec3, share: number): Gaze {
  return { ahead, up: v3.dist(up, vertical) < 1e-9 ? vertical : slerpDir(up, vertical, share) };
}

export const levelling = (dt: number): number => 1 - Math.exp(-Math.max(0, dt) / LEVELS);

export const viewOf = (g: Gaze, axes: Quat): Quat => lookRotation(quat.rotate(axes, g.ahead), quat.rotate(axes, g.up));
