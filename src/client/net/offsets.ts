/**
 * CORRECTIONS WITHOUT A JERK. When the server puts right what was predicted, the picture does not jump: it is drawn off by what the
 * correction moved, and that fades. The simulation itself is right at once.
 */
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Pose } from '@/core/contracts/frames';

/** How long an offset takes to fade, ms. */
export const FADE_MS = 150;
/** Beyond either, m and rad, nothing is blended: the craft is where it is, and the pilot is told. */
export const JUMP_SIZE = 5;
export const JUMP_ANGLE = 0.5;

/** What was drawn minus what is right: a way, and a turn as axis times angle, both in the axes of the picture, or of what it is borne by (`on`). */
export interface Offset {
  move: Vec3;
  turn: Vec3;
  on?: string;
}

/** A craft of a picture. */
interface Thing {
  id: string;
  rRoot: Vec3;
  q: Quat;
}

interface Fading extends Offset {
  atMs: number;
}

/** 1 at the correction, 0 at the end, and level at both, so nothing starts or stops with a jolt. */
export const left = (s: number): number => (s <= 0 ? 1 : s >= 1 ? 0 : (1 - s) * (1 - s) * (1 + 2 * s));

/** The turn that takes `from` to `to` (both body to axes), the short way round. */
export const turnBetween = (from: Quat, to: Quat): Vec3 => quat.toRotVec(quat.mul(to, quat.conj(from)));

export class Offsets {
  private readonly held = new Map<string, Fading>();

  /** A correction moved `id` by `offset` at `nowMs`, on top of what is left of the last one. False: too far to blend, and it is drawn where it is. */
  add(id: string, offset: Offset, nowMs: number): boolean {
    // (What is left of an offset against something else is dropped: the craft has come onto it or left it, which is a bump anyway.)
    const last = this.held.get(id);
    const old = last !== undefined && last.on === offset.on ? last : undefined;
    const k = old === undefined ? 0 : left((nowMs - old.atMs) / FADE_MS);
    if (v3.len(offset.move) > JUMP_SIZE || v3.len(offset.turn) > JUMP_ANGLE) {
      this.held.delete(id);
      return false;
    }
    // (Turns this small add up as ways do.)
    this.held.set(id, { move: old ? v3.addScaled(offset.move, old.move, k) : offset.move, turn: old ? v3.addScaled(offset.turn, old.turn, k) : offset.turn, atMs: nowMs, ...(offset.on === undefined ? {} : { on: offset.on }) });
    return true;
  }

  drop(id: string): void {
    this.held.delete(id);
  }

  clear(): void {
    this.held.clear();
  }

  /** The things of a picture, drawn at `nowMs`. Who is borne by another (`on`) is drawn on it, wherever that is drawn. */
  draw(things: Iterable<Thing>, nowMs: number, on: (id: string) => string | null = () => null): void {
    if (this.held.size === 0) return;
    const all = [...things];
    /** What bears somebody, as it is and as it is drawn. */
    const bears = new Map<string, { is: Pose; drawn: Pose }>();
    for (const thing of all) {
      const o = this.left(thing.id, nowMs);
      if (o === null || o.on !== undefined || on(thing.id) !== null) continue;
      const is = { p: thing.rRoot, q: thing.q };
      const drawn = { p: v3.add(is.p, o.move), q: quat.normalize(quat.mul(quat.fromRotVec(o.turn), is.q)) };
      bears.set(thing.id, { is, drawn });
      thing.rRoot = drawn.p;
      thing.q = drawn.q;
    }
    for (const thing of all) {
      const o = this.left(thing.id, nowMs);
      const under = o?.on ?? on(thing.id);
      if (under === null || under === undefined) continue;
      const own = o !== null && o.on === under ? o : null;
      const bearer = bears.get(under);
      if (own === null && bearer === undefined) continue;
      const ship = all.find((t) => t.id === under);
      if (ship === undefined) continue;
      const { is, drawn } = bearer ?? { is: { p: ship.rRoot, q: ship.q }, drawn: { p: ship.rRoot, q: ship.q } };
      const at = v3.add(quat.rotateInv(is.q, v3.sub(thing.rRoot, is.p)), own?.move ?? v3.zero());
      const turned = quat.mul(quat.fromRotVec(own?.turn ?? v3.zero()), quat.mul(quat.conj(is.q), thing.q));
      thing.rRoot = v3.add(drawn.p, quat.rotate(drawn.q, at));
      thing.q = quat.normalize(quat.mul(drawn.q, turned));
    }
  }

  /** What is left of an offset at `nowMs`; one that has faded is let go. */
  private left(id: string, nowMs: number): Offset | null {
    const o = this.held.get(id);
    if (o === undefined) return null;
    const k = left((nowMs - o.atMs) / FADE_MS);
    if (k !== 0) return { move: v3.scale(o.move, k), turn: v3.scale(o.turn, k), ...(o.on === undefined ? {} : { on: o.on }) };
    this.held.delete(id);
    return null;
  }
}
