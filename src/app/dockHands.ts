/**
 * WHAT A THUMB ASKS OF A SHIP THAT DOCKS. Thrusters are weak and a ship glides on: two hands on keys learn to push back in time, a
 * thumb on glass does not. So while the hold keeps the two ports facing each other, a thumb asks for a speed and not for a push:
 * held toward the other port the ship goes there and comes to rest in line with it, or meets it as the latches want it; let go, it stops.
 * The other ship may have such hands too: what it has put into the speed since is let be, away from this one or as gently as latches take it.
 */
import { clamp } from '@/core/math/scalar';
import { quat, type Quat } from '@/core/math/quat';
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
/** Nobody has asked for this long, s: sideways it is then put right within that. Two ships that keep still beside each other each see late what the other does, and would push without end. */
const CALM = { after: 5, soon: 3 };
/** The last of the way to the middle is made in about this, s; by a ship that nobody pushes, which keeps in line when she is, in that. */
const SETTLES = 1.5;
const KEEPS = 8;
/** A thumb is not exact: within 45 degrees of the other port it means it. */
const MEANS = 0.7;
/** In line, m: whoever holds on from there has come, and is not sent out on the other side. */
const IN_LINE = 0.05;
/** What the other ship has added counts from here, m/s, and when it is more than what may be mistaken in the own share. */
const ADDS = { least: 0.03, own: 0.3 };
/** So much faster than the middle of what the latches take it may still come. */
const COMES = 1.5;
/** A page that has slept longer than this, s, hears for so long what has happened meanwhile. */
const SLEPT = 0.5;
const WAKES = 2;
const GRIP = { first: 0.05, least: 0.0005, most: 5, seen: 0.5 };

/** All of it in the ship's own axes: right, along the nose, up. */
export interface Beside {
  /** From the own port to the other, m. */
  off: Vec3;
  /** How fast the ship goes, as the other sees it, m/s: her middle, for what a turn does to her port ends with the turn. */
  speed: Vec3;
  /** What her engines give her now, m/s2. */
  given: Vec3;
  /** Her speed against the other ship's whatever that one turns, in the axes of space, and how she lies in those. */
  apart: Vec3;
  q: Quat;
  /** How fast the latches want them to meet, m/s. */
  touch: number;
  /** In line with the other port; and turned as the latches take it, too. */
  inLine: boolean;
  fits: boolean;
  /** What the thumbs ask, -1..1; null: somebody else flies, and is only watched. */
  ask: Vec3 | null;
  /** What the thrusters are told now, by whoever. */
  push: Vec3;
  /** Seconds of a steady clock. */
  at: number;
}

/** What to tell the thrusters for it; null: nothing. Null in: nobody docks. */
export function createDockHands(): (now: Beside | null) => Vec3 | null {
  const grips = { x: createGrip(GRIP), y: createGrip(GRIP), z: createGrip(GRIP) };
  const sides = ['x', 'y', 'z'] as const;
  /** The way the thumb was held as the ship came in line. */
  let came: { x: number; z: number } | null = null;
  /** What her engines have given her, m/s: in all, and since a thumb last asked or she last was at rest; and what the other ship has added since. */
  const given = v3.zero();
  const own = v3.zero();
  const added = v3.zero();
  let was: { at: number; apart: Vec3 } | null = null;
  let wakes = 0;
  let asked = 0;
  return (now) => {
    if (!now) {
      for (const i of sides) {
        grips[i].breaks();
        own[i] = added[i] = 0;
      }
      came = was = null;
      asked = 0;
      return null;
    }
    const { off, speed, ask, push, at } = now;
    const dt = was ? at - was.at : 0;
    if (dt > SLEPT) wakes = at + WAKES;
    const more = quat.rotateInv(now.q, v3.sub(now.apart, was?.apart ?? now.apart));
    for (const i of sides) {
      const gave = now.given[i] * clamp(dt, 0, SLEPT);
      given[i] += gave;
      own[i] += gave;
      if (at >= wakes) added[i] += more[i] - gave;
      grips[i].see(push[i], given[i], at);
    }
    was = { at, apart: now.apart };
    if (!ask || dt > SLEPT) for (const i of sides) own[i] = added[i] = 0;
    if (!ask) return null;
    /** The fastest from which the ship still comes down to `rest` on this way, m. */
    const from = (way: number, grip: number, rest = 0): number => Math.min(TOP, Math.sqrt(rest * rest + 2 * EASY * grip * Math.max(0, way)));
    const want = v3.zero();

    const out = Math.hypot(ask.x, ask.z);
    if (out > 0 || ask.y !== 0) asked = at;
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

    /** `left`: nobody asks for anything on this way. */
    const told = (i: 'x' | 'y' | 'z', left: boolean): number => {
      if (left) {
        const theirs = added[i] * speed[i] > 0 && Math.abs(added[i]) > ADDS.least + ADDS.own * Math.abs(own[i]);
        const stops = added[i] * off[i] <= 0 ? Infinity : i === 'y' ? from(off.y - LAST, grips.y.value, COMES * now.touch) : from(Math.abs(off[i]), grips[i].value);
        want[i] = theirs ? Math.sign(speed[i]) * Math.min(Math.abs(added[i]), Math.abs(speed[i]), stops) : 0;
      }
      const right = Math.abs(want[i] - speed[i]) < RIGHT;
      if (!left || (right && want[i] === 0)) own[i] = added[i] = 0;
      return right ? 0 : clamp((want[i] - speed[i]) / (grips[i].value * (i !== 'y' && at - asked > CALM.after ? CALM.soon : SOON)), -1, 1);
    };
    const adrift = out === 0 && !now.inLine;
    return { x: told('x', adrift), y: told('y', ask.y === 0), z: told('z', adrift) };
  };
}
