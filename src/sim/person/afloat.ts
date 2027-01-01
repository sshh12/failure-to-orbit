/**
 * WITHOUT WEIGHT a body has no soles: it is told by its hips and by an attitude of its own (x right, y ahead, z up), and what it looks at
 * is straight ahead of it. Everything that ends that goes through `onFeet`, so that `Person.p` and `Person.q` never disagree.
 */
import type { Person, PersonRules } from '@/core/contracts/person';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { faceAlong, facing, look } from './heading';
import { sinCos, turned, type SinCos } from './turns';

/** Hips over soles, m. */
export const HIPS = 0.95;
/** Steps of a turn with which the body comes round to where the head already looks, in one step of a person. */
const FOLLOWS = 240;

const sc: SinCos = { s: 0, c: 1 };

/** A turn of whole steps (2 pi/65536) about an axis of the body; less than half a turn. */
function turnAbout(x: number, y: number, z: number, steps: number): Quat {
  const { s, c } = sinCos(steps, sc);
  const half = Math.sqrt((1 + c) / 2);
  const k = s / (2 * half);
  return { x: x * k, y: y * k, z: z * k, w: half };
}

/** The attitude is so; up and heading are read off it, so that whoever asks for them has an answer in every mode. */
function setBody(p: Person, q: Quat): void {
  p.q = quat.normalize(q);
  p.up = v3.normalize(quat.rotate(p.q, v3.unitZ()));
  faceAlong(p, quat.rotate(p.q, v3.unitY()));
}

/** The axes of their body (x right, y ahead, z up), afloat or not. */
export function bodyOf(p: Person): Quat {
  if (p.q !== null) return p.q;
  const ahead = facing(p);
  return quat.fromBasis(v3.cross(ahead, p.up), ahead, p.up);
}

/** The feet have let go: nothing moves. A head that is bent stays bent, and the body comes after it. */
export function goAfloat(p: Person): void {
  const body = bodyOf(p);
  p.p = v3.addScaled(p.p, p.up, HIPS);
  p.mode = 'float';
  p.hold = null;
  p.k = 0;
  p.timers.coyote = p.timers.still = p.timers.tip = 0;
  setBody(p, body);
}

/** Told by the soles again, wherever they are now. */
export function onFeet(p: Person): void {
  if (p.q === null) return;
  p.p = v3.addScaled(p.p, p.up, -HIPS);
  p.q = null;
}

/** The body goes with the look: the hand's running totals, and a roll of so many steps. */
export function turnBody(p: Person, turn: number, tilt: number, roll: number): void {
  // (`pitch` counts half steps.)
  const nod = Math.max(-FOLLOWS, Math.min(FOLLOWS, Math.trunc(p.pitch / 2)));
  const bent = nod === 0 ? 0 : p.pitch - 2 * nod;
  const d = turned(p.seenTurn, turn);
  const e = turned(p.seenTilt, tilt) + nod;
  look(p, turn, tilt);
  p.pitch = bent;
  if (p.q === null || (d === 0 && e === 0 && roll === 0)) return;
  setBody(p, quat.mul(quat.mul(quat.mul(p.q, turnAbout(0, 0, 1, -d)), turnAbout(1, 0, 0, e)), turnAbout(0, 1, 0, roll)));
}

/** The shortest way round until up is `up`. */
export function turnUpTo(p: Person, up: Vec3): void {
  if (p.q !== null) setBody(p, quat.mul(quat.fromTo(p.up, up), p.q));
}

/** The chest over the soles, m. */
const CHEST = 1;

/** How far over their soles the place of somebody is, m: they are told by their hips while they are afloat. */
export const hipsOver = ({ q }: Pick<Person, 'q'>): number => (q === null ? 0 : HIPS);

/** Where the soles are of anybody, for whoever puts them on their feet again. */
export const solesOf = (p: Pick<Person, 'p' | 'q' | 'up'>): Vec3 => v3.addScaled(p.p, p.up, -hipsOver(p));

/** Where the chest is of anybody, which says what room they are in: the soles are on a sill, or on a room's very edge, as often as over it. */
export const chestOf = (p: Pick<Person, 'p' | 'q' | 'up'>): Vec3 => v3.addScaled(p.p, p.up, CHEST - hipsOver(p));

/** Where the eyes are of somebody who holds no station. */
export const eyeOf = (p: Person, rules: PersonRules): Vec3 => v3.addScaled(p.p, p.up, rules.size.eye - hipsOver(p));
