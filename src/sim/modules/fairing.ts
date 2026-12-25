/**
 * A payload fairing: closed, it keeps the air off what stands inside it, whatever craft that is of. What is inside is a question
 * of shape: a load of any kind is protected without being named.
 */
import type { PartDef } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import type { PartRuntime } from '../vessel/types';
import { fast, type KindOf, SAVED } from './kind';
import { legFootLocal } from './legs';

/** A part may stand this close (m) to the inner surface. */
export const CONTAINMENT_TOLERANCE = 0.01;
const AROUND = 32;

/** One height range of what a fairing closes in: a cone's piece, a cylinder where both radii are one. */
interface Sleeve {
  r0: number;
  y0: number;
  r1: number;
  y1: number;
}

/** The space a fairing closes in, in its part frame: what it states, else its authored shell, else its bounds. */
function spaceOf(def: PartDef): readonly Sleeve[] {
  const cylinder = (s: { radius: number; yMin: number; yMax: number }): Sleeve => ({ r0: s.radius, y0: s.yMin, r1: s.radius, y1: s.yMax });
  const cover = def.modules.find((m) => m.type === 'fairing')?.cover;
  if (cover) return [cylinder(cover)];
  if (def.collision === undefined) return [cylinder(def.bounds)];
  return def.collision.flatMap((s) => (s.kind === 'cylinder' ? [cylinder(s)] : s.kind === 'frustum' ? [s] : []));
}

/** Points of a part that are inside where all of it is: the corners of its form, the feet and hinges of folded legs, else the rims of its shape. */
function outlineOf(def: PartDef): readonly Vec3[] {
  const legs = def.modules.find((m) => m.type === 'legs');
  if (legs) return legs.legs.flatMap((l, i) => [legFootLocal(legs, i, 0), l.hinge]).map((p) => v3.fromTuple(p));
  if (def.form) {
    const { min, max } = def.form.envelope;
    return [min, max].flatMap((x) => [min, max].flatMap((y) => [min, max].map((z) => ({ x: x[0], y: y[1], z: z[2] }))));
  }
  const rims: [number, number][] = [];
  for (const s of def.collision ?? []) {
    if (s.kind === 'cylinder') rims.push([s.radius, s.yMin], [s.radius, s.yMax]);
    else if (s.kind === 'frustum') rims.push([s.r0, s.y0], [s.r1, s.y1]);
    else if (s.kind === 'shell') rims.push([s.rOuter, s.yMin], [s.rOuter, s.yMax]);
  }
  if (rims.length === 0) rims.push([def.bounds.radius, def.bounds.yMin], [def.bounds.radius, def.bounds.yMax]);
  return rims.flatMap(([r, y]) => Array.from({ length: AROUND }, (_, k) => v3.fromTuple([r * Math.sin((k * 2 * Math.PI) / AROUND), y, r * Math.cos((k * 2 * Math.PI) / AROUND)] satisfies Vec3Tuple)));
}

const cached = <T>(make: (def: PartDef) => T): ((def: PartDef) => T) => {
  const known = new WeakMap<PartDef, T>();
  return (def) => {
    let t = known.get(def);
    if (t === undefined) known.set(def, (t = make(def)));
    return t;
  };
};
const space = cached(spaceOf);
const outline = cached(outlineOf);

/** The outline of `q` in the frame of the fairing `f`. */
function* pointsIn(f: PartRuntime, q: PartRuntime): Generator<Vec3> {
  for (const p of outline(q.def)) yield quat.rotateInv(f.rot, v3.sub(v3.add(q.pos, quat.rotate(q.rot, p)), f.pos));
}

/** How far a point stands outside the wall at its height, m (negative: inside by so much); null = above or below the fairing. */
function beyond(f: PartRuntime, p: Vec3): number | null {
  const t = CONTAINMENT_TOLERANCE;
  let least: number | null = null;
  for (const s of space(f.def)) {
    if (p.y < s.y0 - t || p.y > s.y1 + t) continue;
    const wall = s.r0 === s.r1 ? s.r0 : s.r0 + ((s.r1 - s.r0) * (p.y - s.y0)) / (s.y1 - s.y0);
    const d = Math.hypot(p.x, p.z) + t - wall;
    if (least === null || d < least) least = d;
  }
  return least;
}

/** Whether all of `q` lies inside the fairing `f`. */
export function insideFairing(f: PartRuntime, q: PartRuntime): boolean {
  for (const p of pointsIn(f, q)) {
    const d = beyond(f, p);
    if (d === null || d > 0) return false;
  }
  return true;
}

/**
 * Whether `q` goes through the wall of the fairing `f`: partly inside, and somewhere out through the side or through an end that is
 * narrower than itself. (What stands in an open end, as a stage under it does, goes through nothing.)
 */
export function throughFairing(f: PartRuntime, q: PartRuntime): boolean {
  const sleeves = space(f.def);
  const top = sleeves.reduce((a, b) => (b.y1 > a.y1 ? b : a));
  const base = sleeves.reduce((a, b) => (b.y0 < a.y0 ? b : a));
  let inside = false;
  let out = false;
  for (const p of pointsIn(f, q)) {
    const d = beyond(f, p);
    if (d === null) out ||= Math.hypot(p.x, p.z) > (p.y > top.y1 ? top.r1 : Infinity);
    else if (d > 0) out ||= p.y > base.y0 + CONTAINMENT_TOLERANCE;
    else inside = true;
  }
  return inside && out;
}

/** Whether some of `q` stands beside the fairing `f`, out through its side. */
export function besideFairing(f: PartRuntime, q: PartRuntime): boolean {
  const foot = Math.min(...space(f.def).map((s) => s.y0)) + CONTAINMENT_TOLERANCE;
  for (const p of pointsIn(f, q)) if (p.y > foot && (beyond(f, p) ?? 0) > 0) return true;
  return false;
}

export const fairing: KindOf<'fairing'> = {
  type: 'fairing',
  create: () => ({ type: 'fairing', jettisoned: false }),
  fields: () => [fast('jettisoned', 'bool', SAVED)],
  shields: (_def, state, own, target) => !state.jettisoned && insideFairing(own, target),
};
