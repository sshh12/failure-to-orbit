/**
 * WHAT A THUMB ASKS OF A SHIP THAT DOCKS. Thrusters are weak and a ship glides on: two hands on keys learn to push back in time, a
 * thumb on glass does not. So while the hold keeps the two ports facing each other, a thumb asks for a speed and not for a push:
 * held toward the other port the ship goes there and comes to rest in line with it, or meets it as the latches want it; let go, it stops.
 */
import { clamp } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createGrip } from './grip';

/** The last metres are closed at the speed of the touch. */
const LAST = 5;
/** Never faster than this, m/s; and this fast, away from the other port. */
const TOP = 1;
const AWAY = 0.3;
/** So much of the thrusters is counted on for stopping in time. */
const EASY = 0.5;
/** A speed is put right within this, s, and is right within that, m/s. */
const SOON = 0.5;
const RIGHT = 0.0005;
/** The last of the way to the middle is made in about this, s; by a ship that nobody pushes, which keeps in line when she is, in that. */
const SETTLES = 1.5;
const KEEPS = 8;
/** A thumb is not exact: within 45 degrees of the other port it means it. */
const MEANS = 0.7;
/** In line, m: whoever holds on from there has come, and is not sent out on the other side. */
const IN_LINE = 0.05;
const GRIP = { first: 0.05, least: 0.0005, most: 5, seen: 0.5 };

/** All of it in the ship's own axes: right, along the nose, up. */
export interface Beside {
  /** From the own port to the other, m, and how fast the own one goes, as the other sees it, m/s. */
  off: Vec3;
  speed: Vec3;
  /** How fast the latches want them to meet, m/s. */
  touch: number;
  /** In line with the other port; and turned as the latches take it, too. */
  inLine: boolean;
  fits: boolean;
  /** What the thumbs ask, and what the thrusters are told now, -1..1. */
  ask: Vec3;
  push: Vec3;
  /** Seconds of a steady clock. */
  at: number;
}

/** What to tell the thrusters for it. Null in, null out: nobody docks. */
export function createDockHands(): (now: Beside | null) => Vec3 | null {
  const grips = { x: createGrip(GRIP), y: createGrip(GRIP), z: createGrip(GRIP) };
  const sides = ['x', 'y', 'z'] as const;
  /** The way the thumb was held as the ship came in line. */
  let came: { x: number; z: number } | null = null;
  return (now) => {
    if (!now) {
      for (const i of sides) grips[i].breaks();
      came = null;
      return null;
    }
    const { off, speed, ask, push, at } = now;
    for (const i of sides) grips[i].see(push[i], speed[i], at);
    /** The fastest from which the ship still comes down to `rest` on this way, m. */
    const from = (way: number, grip: number, rest = 0): number => Math.min(TOP, Math.sqrt(rest * rest + 2 * EASY * grip * Math.max(0, way)));
    const want = v3.zero();

    const out = Math.hypot(ask.x, ask.z);
    const far = Math.hypot(off.x, off.z);
    if (came && ask.x * came.x + ask.z * came.z <= MEANS * out) came = null;
    const toward = out > 0 && ask.x * off.x + ask.z * off.z > MEANS * out * far;
    if (toward && far < IN_LINE) came ??= { x: ask.x / out, z: ask.z / out };
    if (came || toward) {
      const fast = Math.min(1, out) * Math.min(from(far, Math.min(grips.x.value, grips.z.value)), far / SETTLES);
      if (far > 0) [want.x, want.z] = [(off.x / far) * fast, (off.z / far) * fast];
    } else if (out === 0 && now.inLine) [want.x, want.z] = [off.x / KEEPS, off.z / KEEPS];
    else [want.x, want.z] = [ask.x * AWAY, ask.z * AWAY];

    // (Out of line the ship waits before the other port for as long as it is.)
    want.y = ask.y * (ask.y > 0 && off.y > 0 ? from(off.y - LAST, grips.y.value, now.fits ? now.touch : 0) : AWAY);

    const told = (i: 'x' | 'y' | 'z'): number => (Math.abs(want[i] - speed[i]) < RIGHT ? 0 : clamp((want[i] - speed[i]) / (grips[i].value * SOON), -1, 1));
    return { x: told('x'), y: told('y'), z: told('z') };
  };
}
