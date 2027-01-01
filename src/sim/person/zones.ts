/**
 * ROOMS, DOORS AND THEIR AIR as somebody beside them needs them: where a thing of a form is from them, which room is behind a door,
 * and what its drive waits for. (What air is in a room: src/core/form/air.ts.)
 */
import type { DoorDef, ZoneDef } from '@/core/contracts/form';
import type { Pose } from '@/core/contracts/frames';
import type { PartKey } from '@/core/contracts/ids';
import { PRESSURE_STEP, pressureIn, waitsFor as driveWaitsFor } from '@/core/form/air';
import { jointPose } from '@/core/form/pose';
import { zoneAt } from '@/core/form/zones';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { samePart } from '../vessel/ids';
import { facing } from './heading';
import type { Driven, NearForm, UseContext } from './uses/registry';

/** Somebody, and what is about them. */
export type Beside = Pick<UseContext, 'person' | 'eye' | 'near' | 'outside'>;

/** Under this nobody lives without a suit, Pa. */
export const THIN = 50_000;
/** From the middle of a door to where one stands when one is through, m: two rings face to face are deeper than a wall. */
const THROUGH = [0.9, 1.4];
/** A door opens to whoever walks at it from here, m. */
export const AT_A_DOOR = 1.2;
/** Cosine of how far beside the middle of a door one may walk at it. */
const TOWARDS = 0.6;

// ------------------------------------------------------------------------------------------------------- where things are

/** The axes of a joint of a form (or of the form) in the person's frame. */
export function axesOf(n: NearForm, on: string | undefined): Pose {
  if (on === undefined) return n.pose;
  const j = jointPose(n.form, on, n.channels, { p: v3.zero(), q: quat.identity() });
  return { p: v3.add(n.pose.p, quat.rotate(n.pose.q, j.p)), q: quat.normalize(quat.mul(n.pose.q, j.q)) };
}
export const outOf = (axes: Pose, p: Vec3): Vec3 => v3.add(axes.p, quat.rotate(axes.q, p));
export const into = (axes: Pose, p: Vec3): Vec3 => quat.rotateInv(axes.q, v3.sub(p, axes.p));

export const nearOf = (c: UseContext, key: PartKey): NearForm | null => c.near.find((n) => samePart(n.key, key)) ?? null;

/** Between the soles and the eye. */
export const chestOf = (c: Pick<Beside, 'person' | 'eye'>): Vec3 => (c.person.mode === 'station' ? c.eye : v3.lerp(c.person.p, c.eye, 0.6));

const middleOf = (n: NearForm, door: DoorDef): Vec3 => outOf(n.pose, v3.addScaled(v3.fromTuple(door.at), v3.fromTuple(door.up), door.height / 2));

// ------------------------------------------------------------------------------------------------------------------ air

/** The room a place of the person's frame is in, among everything near; null = outdoors. */
export function roomAt(c: Pick<Beside, 'near'>, at: Vec3): { near: NearForm; zone: ZoneDef } | null {
  for (const near of c.near) {
    if (near.form.zones.length === 0) continue;
    const id = zoneAt(near.form, into(near.pose, at), near.channels);
    if (id !== '') return { near, zone: near.form.zones.find((z) => z.id === id)! };
  }
  return null;
}

/** What is behind a door for whoever stands before it: whether it is a room, and the air on both sides. */
export function behind(c: Beside, n: NearForm, door: DoorDef): { room: boolean; here: number; there: number } {
  const { up } = c.person;
  const chest = chestOf(c);
  const mid = middleOf(n, door);
  const to = v3.sub(mid, chest);
  const level = v3.addScaled(to, up, -v3.dot(to, up));
  const way = v3.len(level) > 0.05 ? v3.normalize(level) : facing(c.person);
  const mine = roomAt(c, chest);
  const theirs = THROUGH.reduce<typeof mine>((room, far) => room ?? roomAt(c, v3.addScaled(mid, way, far)), null);
  const air = (r: typeof mine): number => (r === null ? c.outside : pressureIn(r.near, r.zone.id, c.outside));
  return { room: theirs !== null, here: air(mine), there: air(theirs) };
}

// ---------------------------------------------------------------------------------------------------------------- doors

/** Why a drive does not move yet; null = it does. */
export const waitsFor = (c: Pick<Beside, 'outside'>, n: NearForm, { def }: Driven): string | null => driveWaitsFor(def, n.form, n.channels, c.outside);

/** A driven joint was sent to where it is open. */
export const sentOpen = (d: Driven): boolean => Math.abs(d.to - d.shut) > Math.abs(d.open - d.shut) / 2;

export const awayFrom = (c: Pick<Beside, 'person' | 'eye'>, n: NearForm, door: DoorDef): number => v3.dist(chestOf(c), middleOf(n, door));

/** Whether a door that opens by itself opens to somebody who wants to go `wish` (their frame, any length): they walk at it, there is a room behind it with the same air. */
export function opensTo(c: Beside, n: NearForm, door: DoorDef, wish: Vec3): boolean {
  const away = awayFrom(c, n, door);
  const hurry = v3.len(wish);
  if (away > AT_A_DOOR || hurry === 0) return false;
  const to = v3.sub(middleOf(n, door), chestOf(c));
  const level = v3.addScaled(to, c.person.up, -v3.dot(to, c.person.up));
  if (v3.dot(level, wish) < TOWARDS * hurry * v3.len(level)) return false;
  const { room, here, there } = behind(c, n, door);
  return (room || door.zoneA === '' || door.zoneB === '') && Math.abs(here - there) <= PRESSURE_STEP;
}
