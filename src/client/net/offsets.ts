/**
 * CORRECTIONS WITHOUT A JERK. When the server puts right what was predicted, the picture does not jump: it is drawn off by what the
 * correction moved, and that fades. The simulation itself is right at once.
 */
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';

/** How long an offset takes to fade, ms. */
export const FADE_MS = 150;
/** Beyond either, m and rad, nothing is blended: the craft is where it is, and the pilot is told. */
export const JUMP_SIZE = 5;
export const JUMP_ANGLE = 0.5;

/** What was drawn minus what is right: a way, and a turn as axis times angle, both in the axes of the picture. */
export interface Offset {
  move: Vec3;
  turn: Vec3;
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
    const old = this.held.get(id);
    const k = old === undefined ? 0 : left((nowMs - old.atMs) / FADE_MS);
    if (v3.len(offset.move) > JUMP_SIZE || v3.len(offset.turn) > JUMP_ANGLE) {
      this.held.delete(id);
      return false;
    }
    // (Turns this small add up as ways do.)
    this.held.set(id, { move: old ? v3.addScaled(offset.move, old.move, k) : offset.move, turn: old ? v3.addScaled(offset.turn, old.turn, k) : offset.turn, atMs: nowMs });
    return true;
  }

  drop(id: string): void {
    this.held.delete(id);
  }

  clear(): void {
    this.held.clear();
  }

  /** The things of a picture, drawn at `nowMs`. */
  draw(things: Iterable<{ id: string; rRoot: Vec3; q: Quat }>, nowMs: number): void {
    if (this.held.size === 0) return;
    for (const thing of things) {
      const o = this.held.get(thing.id);
      if (o === undefined) continue;
      const k = left((nowMs - o.atMs) / FADE_MS);
      if (k === 0) {
        this.held.delete(thing.id);
        continue;
      }
      thing.rRoot = v3.addScaled(thing.rRoot, o.move, k);
      thing.q = quat.normalize(quat.mul(quat.fromRotVec(v3.scale(o.turn, k)), thing.q));
    }
  }
}
