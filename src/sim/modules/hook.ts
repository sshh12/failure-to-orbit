/**
 * AN ARRESTING HOOK. The wire it holds is known by it alone, so its own pilot sees the catch when it happens.
 *
 * A wire pulls so that the craft stands still at the end of its run, whatever it weighs, however fast it came and however hard its
 * engines still push: they are at full power until the pilot is sure of the wire.
 *
 * The hook has no weight worth the name: the deck holds it up and does not feel it. The shank is pulled straight, so the pull goes
 * through its pivot, near the middle of the craft.
 */
import type { WireModuleDef, HookModuleDef, HookModuleState } from '@/core/contracts/machines';
import type { DeviceHit, SupportHit } from '@/core/contracts/support';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { clamp } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { nearestTick } from '../clock';
import type { BodyState } from '../dynamics/contact';
import type { SupportWorld } from '../support/types';
import { partDir, partPoint } from '../vessel/geometry';
import { partKey } from '../vessel/ids';
import { fast, inner, type KindOf, type ModuleContext, SAVED, slow } from './kind';
import { deckBelow, heldBy, into, type Moving, outOf, pointOf } from './tackle';

/** Seconds from up to down, and back. */
const LOWERS = 1.2;
const RAISES = 2;
/** Behind a hook that has just gone over it a wire is still caught, m: no way over it lies between two sub-steps. */
const SLACK = 5e-3;
/** How far round the hook wires are looked for, m. */
const LOOK = 3;
/** The pull comes in over this long, s. */
const TAKES_UP = 0.25;
/** It means to stand at this share of the wire's run, and comes to it softly over the last of the way, s. */
const STANDS_AT = 0.98;
const SOFTLY = 0.05;
/** Slower than this against the deck a craft stands, m/s; it is held for so long, s, and so tightly, 1/s. */
const STOPPED = 0.5;
const HOLDS = 1;
const GRIP = 10;
/** Pull towards the middle of the wire for each metre off it, 1/s^2: all of it from this speed on, m/s. */
const CENTRES = 0.5;
const CENTRES_FROM = 10;
/** A wire that is drawn out by this much more than its run parts. */
const PARTS = 1.1;
/** Nobody hangs in a wire for longer, s: what let go of it was not seen here. */
const LONGEST = 30;

interface Pull {
  carrier: number;
  /** Against the way it goes, and towards the middle of the wire. */
  back: Vec3;
  aside: Vec3;
}

interface Fit {
  pivot: Vec3;
  /** The way the shank lies when it is up, and the way it goes down, unit; its length and how far it swings, rad. */
  back: Vec3;
  dip: Vec3;
  length: number;
  angle: number;
  /** What the wire pulls with in the tick under way, island axes; null = nothing. */
  pull: Pull | null;
}

/** It has a wire, and has not let go of it. */
const holds = (s: HookModuleState): boolean => s.engaged !== null && (s.resetUntil === 0 || s.force !== 0);

function letGo(s: HookModuleState): void {
  s.engaged = null;
  s.wire = -1;
  s.force = s.since = s.run = s.resetUntil = 0;
}

const pointAt = ({ pivot, back, dip, length, angle }: Fit, swing: number): Vec3 => v3.addScaled(v3.addScaled(pivot, back, length * Math.cos(swing * angle)), dip, length * Math.sin(swing * angle));

/** How far down the hook can swing before it meets the deck. */
function swingOnto(body: BodyState, fit: Fit, pivot: Vec3, deck: SupportHit): number {
  const n = into(body, deck.n);
  const a = v3.dot(fit.back, n);
  const b = v3.dot(fit.dip, n);
  const least = Math.hypot(a, b) * fit.length;
  const c = v3.dot(v3.sub(deck.at, pivot), deck.n);
  if (c <= -least) return Infinity;
  return c >= least ? 0 : Math.max(0, (Math.atan2(b, a) + Math.acos(c / least)) / fit.angle);
}

/** The wire that a hook at `at` crosses in the sub-step to come, the first in time; null = none it can catch. */
function crossed(c: ModuleContext, support: SupportWorld, def: HookModuleDef, at: Vec3, v: Vec3, deck: SupportHit): { on: DeviceHit; speed: number } | null {
  const n = support.devices('wire', at, LOOK, c.sub, near);
  let best: { on: DeviceHit; speed: number } | null = null;
  let soonest = Infinity;
  for (let i = 0; i < n; i++) {
    const on = near[i]!;
    const wire = on.def as WireModuleDef;
    const middle = v3.lerp(on.a, on.b, 0.5);
    const line = v3.normalize(v3.sub(on.b, on.a));
    const over = v3.normalize(v3.cross(deck.n, line));
    const d = v3.dot(v3.sub(middle, at), over);
    const u = v3.dot(v, over);
    const speed = Math.abs(u);
    const left = u < 0 ? -d : d;
    if (on.taken || on.carrier !== deck.carrier || !(speed >= def.speed[0] && speed <= def.speed[1]) || left <= -SLACK || left > speed * c.dt) continue;
    const from = v3.sub(at, middle);
    if (Math.abs(v3.dot(from, line)) > Math.min(def.offCentre, v3.dist(on.a, on.b) / 2) || v3.dot(from, deck.n) > wire.height || left / speed >= soonest) continue;
    soonest = left / speed;
    best = { on, speed };
  }
  return best;
}
const near: DeviceHit[] = [];

/** What the wire does in the tick that begins. */
function haul(c: ModuleContext, body: BodyState, support: SupportWorld, s: HookModuleState, pivot: Moving, hook: Vec3, deck: SupportHit | null): Pull | null {
  const on = heldBy(support, 'wire', hook, s.engaged!, s.wire, c.sub);
  if (on === null) {
    letGo(s);
    return null;
  }
  const wire = on.def as WireModuleDef;
  const tick = nearestTick(c.step.ut);
  const reset = wire.reset * TICKS_PER_SECOND;
  const { mass } = c.vessel.mp;
  const up = deck === null ? v3.normalize(pivot.at) : deck.n;
  const middle = v3.lerp(on.a, on.b, 0.5);
  const line = v3.normalize(v3.sub(on.b, on.a));
  const over = v3.normalize(v3.cross(up, line));
  const out = v3.dot(v3.sub(hook, middle), over);
  const v = v3.reject(v3.sub(pivot.v, deck === null ? on.v : deck.v), up);
  const speed = v3.len(v);
  s.run = Math.fround(Math.abs(out));
  if (s.resetUntil === 0) {
    if (speed < STOPPED) s.resetUntil = tick + HOLDS * TICKS_PER_SECOND + reset;
    else if (s.run > PARTS * wire.runout) {
      s.resetUntil = tick + reset;
      s.force = 0;
      return null;
    }
  } else if (tick >= s.resetUntil - reset) {
    s.down = false;
    s.force = 0;
    return null;
  }
  const standing = s.resetUntil !== 0;
  const way = standing ? v3.scale(over, out < 0 ? -1 : 1) : v3.scale(v, 1 / speed);
  // What else pushes the craft on: what it felt in the last step, less this wire.
  const own = mass * v3.dot(c.vessel.properAccel, into(body, way)) + s.force;
  const slow = standing ? GRIP * v3.dot(v, way) : (speed * speed) / (2 * Math.max(SOFTLY * speed, STANDS_AT * wire.runout - s.run));
  const taut = Math.min(1, (tick - s.since) / (TAKES_UP * TICKS_PER_SECOND));
  s.force = Math.fround(clamp(taut * (mass * slow + own), standing ? 1 : 0, wire.maxForce));
  const aside = mass * CENTRES * taut * Math.min(1, speed / CENTRES_FROM) * v3.dot(v3.sub(hook, middle), line);
  return { carrier: on.carrier, back: v3.scale(way, -s.force), aside: v3.scale(line, -aside) };
}

export const hook: KindOf<'hook'> = {
  type: 'hook',
  create: () => ({ type: 'hook', down: false, swing: 0, engaged: null, wire: -1, force: 0, since: 0, run: 0, resetUntil: 0 }),
  fields: () => [
    fast('down', 'bool', SAVED),
    fast('swing', 'f32', { quantum: 1 / 255, save: true }),
    inner('engaged', 'text', { none: true }),
    inner('wire', 'i32'),
    slow('force', 'f32', { quantum: 100 }),
    inner('since', 'f64', { dated: true }),
    fast('run', 'f32', { quantum: 0.01 }),
    inner('resetUntil', 'f64', { dated: true }),
  ],
  channels: ({ id = 'hook' }) => [{ name: `${id}.down`, min: 0, max: 1, near: true }],
  publish: (_def, s, out, at) => void (out[at] = s.swing),
  grip: { on: (s) => (s.engaged === null ? null : { part: s.engaged, module: s.wire }), lose: letGo },
  busy: { words: 'hangs in a wire', now: (_def, s) => holds(s) },
  handling: ({ at }) => ({ hookBehind: -at[1], hookBelow: -at[2] }),
  fit(_s, { p, def }): Fit {
    const pivot = partPoint(p, def.pivot);
    const shank = v3.sub(partPoint(p, def.at), pivot);
    const length = v3.len(shank);
    const back = partDir(p, [0, -1, 0]);
    const dip = v3.normalize(v3.reject(shank, back));
    return { pivot, back, dip, length, angle: Math.acos(clamp(v3.dot(shank, back) / length, -1, 1)), pull: null };
  },
  update(c, _def, s) {
    const tick = nearestTick(c.step.ut);
    if (s.engaged !== null && (s.resetUntil > 0 ? tick >= s.resetUntil : tick - s.since > LONGEST * TICKS_PER_SECOND)) letGo(s);
    // (Of a craft at rest nobody knows how far off the deck is: it goes down when the craft moves.)
    if (s.down ? s.swing < 1 && c.vessel.hold === null : s.swing > 0) s.swing = Math.fround(clamp(s.swing + (s.down ? c.dt / LOWERS : -c.dt / RAISES), 0, 1));
  },
  phases: ['contact'],
  forces(c, def, s, _phase, out) {
    const { support, body } = c;
    const fit = c.fit as Fit;
    if (c.sub === 0) fit.pull = null;
    if (support === null || body === null || (s.swing === 0 && !holds(s))) return;
    const pivot = pointOf(c, body, fit.pivot);
    const deck = deckBelow(support, pivot.at, outOf(body, fit.dip), fit.length + LOOK, c.sub);
    if (deck !== null) s.swing = Math.fround(Math.min(s.swing, swingOnto(body, fit, pivot.at, deck)));
    const at = pointOf(c, body, pointAt(fit, s.swing));
    if (s.engaged === null) {
      const caught = !s.down || deck === null ? null : crossed(c, support, def, at.at, v3.sub(at.v, deck.v), deck);
      if (caught === null) return;
      const { on, speed } = caught;
      const wire = on.def as WireModuleDef;
      s.engaged = partKey(on.key.craft, on.key.part);
      s.wire = on.module;
      s.since = nearestTick(c.step.ut);
      s.force = s.run = 0;
      s.resetUntil = 0.5 * c.vessel.mp.mass * speed * speed > wire.maxEnergy ? s.since + wire.reset * TICKS_PER_SECOND : 0;
      return;
    }
    if (c.sub === 0 && holds(s)) fit.pull = haul(c, body, support, s, pivot, at.at, deck);
    if (fit.pull === null) return;
    const { carrier, back, aside } = fit.pull;
    out.force(fit.pivot, into(body, back));
    // (At the tail it would turn the nose outwards, and the wheels would roll away from the middle.)
    out.force({ ...fit.pivot, y: c.vessel.mp.com.y }, into(body, aside));
    support.react(carrier, pivot.at, v3.neg(v3.add(back, aside)));
  },
};
