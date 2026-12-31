/**
 * THE BAR A CATAPULT PULLS. The catapult it is on is known by it alone, so its own pilot flies the stroke as it happens.
 *
 * On the catapult the shuttle holds the craft against its engines. In the stroke it gives what the engines and the air leave wanting
 * of one steady acceleration, so every craft leaves the end at the speed it was fired for.
 *
 * The bar runs forward and down to the shuttle and so keeps the nose where it is: the pull goes through the height of the middle.
 */
import type { CatapultModuleDef, LaunchBarModuleState } from '@/core/contracts/machines';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { DeviceHit } from '@/core/contracts/support';
import { clamp } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { nearestTick } from '../clock';
import { partPoint } from '../vessel/geometry';
import { partKey } from '../vessel/ids';
import { fast, inner, type KindOf, SAVED, slow } from './kind';
import { heldBy, into, pointOf } from './tackle';

/** The shuttle with a craft on it creeps to where the stroke begins at this speed, m/s. */
const CREEPS = 0.3;
/** How stiffly it holds the bar along the track, and across it before the stroke and in it, 1/s. */
const FAST = 15;
const DRAWS = 3;
const GUIDES = 10;
/** The most it pulls across the track, m/s^2, before the stroke and in it. */
const DRAWS_MOST = 2;
const GUIDES_MOST = 10;
/** How hard the stroke keeps to its speed, 1/s: an engine at full power moves it by less than the wind does. */
const KEEPS = 20;

/** The line of a catapult: its way, its length. */
export function trackOf(on: Pick<DeviceHit, 'a' | 'b'>): { way: Vec3; length: number } {
  const d = v3.sub(on.b, on.a);
  const length = v3.len(d);
  return { way: v3.scale(d, 1 / length), length };
}

/** The most speed a catapult gives a craft of `mass` at its end, m/s. */
export const mostSpeed = (def: CatapultModuleDef, length: number, mass: number): number => Math.min(def.endSpeed[1], Math.sqrt(2 * def.maxAccel * length), Math.sqrt((2 * def.maxEnergy) / mass));

function letGo(s: LaunchBarModuleState): void {
  s.engaged = null;
  s.catapult = -1;
  s.phase = 'off';
  s.s = s.vEnd = s.resetUntil = 0;
}

/** The bar is on a catapult, `at` metres along it. */
export function hookUp(s: LaunchBarModuleState, on: DeviceHit, at: number): void {
  s.engaged = partKey(on.key.craft, on.key.part);
  s.catapult = on.module;
  s.phase = 'on';
  s.s = Math.fround(at);
  s.vEnd = s.resetUntil = 0;
}

/** Off it again without a shot: it is ready for the next at once. */
export const unhook = letGo;

/** The stroke begins now, at `ut`. */
export function fire(s: LaunchBarModuleState, def: CatapultModuleDef, vEnd: number, ut: number): void {
  s.phase = 'stroke';
  s.vEnd = Math.fround(vEnd);
  s.resetUntil = nearestTick(ut) + def.reset * TICKS_PER_SECOND;
}

export const launchBar: KindOf<'launchBar'> = {
  type: 'launchBar',
  create: () => ({ type: 'launchBar', engaged: null, catapult: -1, phase: 'off', s: 0, vEnd: 0, resetUntil: 0 }),
  fields: () => [
    inner('engaged', 'text', { none: true, save: true }),
    inner('catapult', 'i32', SAVED),
    fast('phase', 'text', { words: ['off', 'on', 'stroke'], save: true }),
    fast('s', 'f32', { quantum: 0.01 }),
    slow('vEnd', 'f32', { quantum: 0.1 }),
    inner('resetUntil', 'f64', { dated: true }),
  ],
  grip: { on: (s) => (s.engaged === null ? null : { part: s.engaged, module: s.catapult }), lose: letGo },
  // (Once it is where the stroke begins it may fall asleep there, and the shot wakes it. Before that it may not: the shuttle that draws
  // it may be the very thing its wheels stand on.)
  busy: { words: 'is on a catapult', now: (_def, s) => s.phase === 'stroke' || (s.phase === 'on' && s.s !== 0) },
  fit: (_s, { p, def }): Vec3 => partPoint(p, def.at),
  update(c, _def, s) {
    // (Until then the catapult it has left is not ready again.)
    if (s.engaged !== null && s.phase !== 'on' && nearestTick(c.step.ut) >= s.resetUntil) letGo(s);
  },
  phases: ['contact'],
  forces(c, _def, s, _phase, out) {
    const { support, body } = c;
    const hinge = c.fit as Vec3;
    if (s.phase === 'off' || body === null) return;
    const bar = pointOf(c, body, hinge);
    const on = support === null ? null : heldBy(support, 'catapult', bar.at, s.engaged!, s.catapult, c.sub);
    if (on === null) return letGo(s);
    const def = on.def as CatapultModuleDef;
    const { way, length } = trackOf(on);
    const tick = nearestTick(c.step.ut);
    const { mass, com } = c.vessel.mp;
    const up = v3.normalize(bar.at);
    const side = v3.normalize(v3.cross(way, up));
    const from = v3.sub(bar.at, on.a);
    const v = v3.sub(bar.v, on.v);
    const x = v3.dot(from, way);
    const u = v3.dot(v, way);
    const fired = s.phase === 'stroke';
    let along: number;
    if (fired) {
      if (x >= length) {
        s.phase = 'off';
        s.s = s.vEnd = 0;
        s.resetUntil = tick + def.reset * TICKS_PER_SECOND;
        return;
      }
      s.s = Math.fround(x);
      const steady = (s.vEnd * s.vEnd) / (2 * length);
      const taut = Math.min(1, (tick + 1 - (s.resetUntil - def.reset * TICKS_PER_SECOND)) / (def.jerkTime * TICKS_PER_SECOND));
      along = taut * clamp(steady + KEEPS * (Math.sqrt(2 * steady * Math.max(0, x)) - u), 0, def.maxAccel);
    } else {
      const most = CREEPS * c.dt;
      const creep = clamp(-s.s, -most, most);
      s.s = Math.fround(s.s + creep);
      along = clamp(FAST * FAST * (s.s - x) + 2 * FAST * (creep / c.dt - u), -def.maxAccel, def.maxAccel);
    }
    const stiff = fired ? GUIDES : DRAWS;
    const most = fired ? GUIDES_MOST : DRAWS_MOST;
    const across = clamp(-stiff * stiff * v3.dot(from, side) - 2 * stiff * v3.dot(v, side), -most, most);
    const f = v3.addScaled(v3.scale(way, mass * along), side, mass * across);
    const top = into(body, up);
    out.force(v3.addScaled(hinge, top, v3.dot(v3.sub(com, hinge), top)), into(body, f));
    support!.react(on.carrier, bar.at, v3.neg(f));
  },
};
