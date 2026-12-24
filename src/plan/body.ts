/** The bodies as a plan sees them: how low one can orbit, and the orbit a craft is in. Read from their definitions, never from a table of names. */
import type { BodyDef, BodyId } from '@/core/contracts/defs';
import type { Capabilities, PlaceRef, PlanState, PlanWorld } from '@/core/contracts/plan';
import { v3 } from '@/core/math/vec3';
import type { BodyInfo, BodySystem } from '@/sim/bodies';
import { surfaceRadiusRange } from '@/sim/bodies/shape';

/** Room over the air or the highest ground that an orbit keeps, and what a parking orbit has over that, m. */
const CLEARANCE = 15e3;
const PARKING = 60e3;

const systemOf = (w: PlanWorld): BodySystem | null => w.system as BodySystem | null;

export function bodyOf(w: PlanWorld, id: BodyId): BodyInfo | null {
  const system = systemOf(w);
  return system !== null && system.ids.includes(id) ? system.body(id) : null;
}

/** The body by the name a player reads; its id when nobody knows it. */
export const nameOf = (w: PlanWorld, id: BodyId): string => bodyOf(w, id)?.def.name ?? id;

/** The body a place is on or near; null when nobody knows the place. */
export function bodyAt(w: PlanWorld, at: PlaceRef, tick: number): BodyId | null {
  if (at.kind === 'point') return at.body;
  const place = w.resolve(at, tick);
  if (place === null || 'wait' in place) return null;
  return place.frame.kind === 'part' ? (w.craft(place.frame.craft, tick)?.body ?? null) : place.frame.body;
}

/** A place that is still to come: a slot that waits for another to be filled. Nobody can say yet where it is. */
export function isAwaited(w: PlanWorld, at: PlaceRef, tick: number): boolean {
  const place = w.resolve(at, tick);
  return place !== null && 'wait' in place;
}

export const hasGround = (body: BodyDef): boolean => body.surface !== 'none' && body.terrain !== null;

/** Lowest periapsis that stays clear of the air and of the highest ground, m over the reference radius. */
export function floorOf(body: BodyDef): number {
  // (The air stands on the surface, which bulges over the reference radius where a body turns fast.)
  const air = body.atmosphere ? surfaceRadiusRange(body).max - body.radius + body.atmosphere.simTop : 0;
  return Math.max(air, body.terrain?.maxElevation ?? 0) + CLEARANCE;
}

/** The orbit a craft is parked in when no other is asked for. */
export const lowOf = (body: BodyDef): number => floorOf(body) + PARKING;

/** Periapsis and apoapsis over the reference radius, m; an orbit that never comes back has no apoapsis (Infinity). */
export function apsidesOf(s: Pick<PlanState, 'r' | 'v'>, body: BodyInfo): { pe: number; ap: number } {
  const r = v3.len(s.r);
  const v = v3.len(s.v);
  const h = v3.len(v3.cross(s.r, s.v));
  const energy = (v * v) / 2 - body.mu / r;
  const e = Math.sqrt(Math.max(0, 1 + (2 * energy * h * h) / (body.mu * body.mu)));
  const p = (h * h) / body.mu;
  return { pe: p / (1 + e) - body.radius, ap: e < 1 ? p / (1 - e) - body.radius : Infinity };
}

/** Its wings carry it, or would from the runway it stands on. What also has rockets flies as a ship does while it is too high or too fast for them. */
export function onWings(s: PlanState, caps: Capabilities, body: BodyInfo | null): boolean {
  if (!caps.air) return false;
  if (!caps.space) return true;
  if (!body?.def.atmosphere) return false;
  const wind = v3.cross(body.spin, s.r);
  return s.landed || (v3.len(s.r) - body.radius <= caps.air.ceiling && v3.dist(s.v, wind) <= caps.air.max);
}

/** In an orbit it can stay in with its engines off. */
export function inOrbit(s: PlanState, body: BodyInfo): boolean {
  if (s.landed) return false;
  const { pe, ap } = apsidesOf(s, body);
  return pe >= floorOf(body.def) && Number.isFinite(ap) && body.radius + ap < (body.soiRadius ?? Infinity);
}
