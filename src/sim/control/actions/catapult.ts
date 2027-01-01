/**
 * ON TO A CATAPULT AND OFF THE DECK. Whoever has rolled the bar on to a shuttle hooks up; the shot is fired for the speed at which
 * the wings carry the craft as it is loaded, in the wind that is over the deck.
 */
import type { CatapultModuleDef, LaunchBarModuleDef, LaunchBarModuleState } from '@/core/contracts/machines';
import type { DeviceHit } from '@/core/contracts/support';
import { DEG } from '@/core/math/scalar';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { AIR_OUT, airframeForces } from '../../air/airframe';
import { standAirframe } from '../../air/vesselAir';
import { fire, hookUp, mostSpeed, trackOf, unhook } from '../../modules/launchBar';
import { partDir, partPoint } from '../../vessel/geometry';
import { partKey } from '../../vessel/ids';
import { structureOf } from '../../vessel/structure';
import type { PartRuntime, Vessel } from '../../vessel/types';
import type { ActionContext, ActionHandler } from './types';

/** Slower than this against the deck a craft stands still enough to be taken, m/s. */
const STILL = 1;
/** Within this of a shuttle it is worth saying what is still wrong, m. */
const NEARLY = 15;
/** How far the nose is up when the wings have to carry the craft. */
const CLIMBS_AT = 12 * DEG;
/** Of the speed at which they do: what is fired for, and the least that is fired. */
const WITH_ROOM = 1.15;
const LEAST = 1.05;
/** Fast enough for the air to be felt, slow enough for it not to be pressed together, m/s, and the speed of sound there. */
const TRIED_AT = 70;
const SOUND = 340;

interface Bar {
  p: PartRuntime;
  def: LaunchBarModuleDef;
  state: LaunchBarModuleState;
}

function barOf(v: Vessel, craft: number): Bar | null {
  for (const p of v.parts) {
    if (p.craft !== craft) continue;
    for (let m = 0; m < p.modules.length; m++) {
      const def = p.def.modules[m]!;
      const state = p.modules[m]!;
      if (def.type === 'launchBar' && state.type === 'launchBar') return { p, def, state };
    }
  }
  return null;
}

const placeOf = (v: Vessel, { p, def }: Bar): Vec3 => v3.add(v.r, quat.rotate(v.q, partPoint(p, def.at)));

/** The catapult the bar is on the shuttle of, and how far along it; or why not. */
function shuttleAt(ctx: ActionContext, bar: Bar): { on: DeviceHit; at: number } | string {
  const { vessel: v } = ctx;
  const at = placeOf(v, bar);
  const offers = ctx.devices('catapult', at, NEARLY).map((on) => ({ on, d: v3.dist(at, on.a) })).filter((x) => x.d <= NEARLY);
  const best = offers.sort((x, y) => x.d - y.d)[0];
  if (best === undefined) return 'No catapult here';
  const { on, d } = best;
  const { capture } = on.def as CatapultModuleDef;
  const { way } = trackOf(on);
  if (on.taken) return 'This catapult is not ready yet';
  if (d > capture.distance) return 'Roll on to the shuttle first';
  if (v3.dot(quat.rotate(v.q, partDir(bar.p, [0, 1, 0])), way) < Math.cos(capture.angleDeg * DEG)) return 'Line up with the catapult first';
  if (v3.dist(v3.add(v.v, quat.rotate(v.q, v3.cross(v.w, quat.rotateInv(v.q, v3.sub(at, v.r))))), on.v) > STILL) return 'Stop on the shuttle first';
  return { on, at: v3.dot(v3.sub(at, on.a), way) };
}

/** The airspeed at which the wings carry the craft with its nose up, their flaps where they are, m/s; null = it has none that do. */
export function flyingSpeed(v: Vessel, gravity: number, density: number, ut: number): number | null {
  const { airframe } = structureOf(v);
  if (airframe === null || airframe.frame.refArea === 0 || !(density > 0)) return null;
  const { com, mass } = v.mp;
  const out = new Float64Array(AIR_OUT);
  const [sin, cos] = [Math.sin(CLIMBS_AT), Math.cos(CLIMBS_AT)];
  const air = { density, sound: SOUND, vx: 0, vy: TRIED_AT * cos, vz: -TRIED_AT * sin, wx: 0, wy: 0, wz: 0, cx: com.x, cy: com.y, cz: com.z, height: Infinity, ux: 0, uy: 0, uz: 1 };
  standAirframe(airframe, ut, air.vx, air.vy, air.vz, density);
  airframeForces(airframe.frame, air, airframe.controls, airframe.slip, out);
  const lift = out[1]! * sin + out[2]! * cos;
  return lift > 0 ? TRIED_AT * Math.sqrt((mass * gravity) / lift) : null;
}

/** The catapult the bar is on. */
const heldOf = (ctx: ActionContext, bar: Bar): DeviceHit | undefined =>
  ctx.devices('catapult', placeOf(ctx.vessel, bar), NEARLY).find((d) => d.module === bar.state.catapult && partKey(d.key.craft, d.key.part) === bar.state.engaged);

/** Half the breadth of a craft at the most, m. */
const halfOf = (v: Vessel): number => Math.max(...v.parts.map((p) => Math.hypot(p.pos.x, p.pos.z) + p.def.bounds.radius));

/** The shot for the craft on the catapult; or why it is not fired. */
function shotOf(ctx: ActionContext, bar: Bar): { on: DeviceHit; vEnd: number } | string {
  const { vessel: v } = ctx;
  const { state } = bar;
  if (state.phase === 'stroke') return 'It is under way';
  if (state.phase === 'off') return 'Hook up to a catapult first';
  const on = heldOf(ctx, bar);
  if (on === undefined) return 'No catapult here';
  // (From where the craft is and not from its bar: the wings come from behind.)
  const met = ctx.inTheWay(on.key, v.r, on.b, quat.rotate(v.q, partDir(bar.p, [0, 0, 1])), halfOf(v));
  if (met !== null) return met === 'somebody' ? 'Somebody is on the track' : 'Something stands on the track';
  const def = on.def as CatapultModuleDef;
  const { way, length } = trackOf(on);
  const most = mostSpeed(def, length, v.mp.mass);
  const flies = flyingSpeed(v, ctx.gravity(), v.aero.density, ctx.ut);
  if (flies === null) return 'It has no wings to fly with';
  // (By how the deck goes: a craft at rest on it is in still air by its own account.)
  const wind = v3.dot(v3.sub(on.v, ctx.air()), way);
  const least = LEAST * flies - wind;
  if (least > most) return `Too heavy for this wind: it needs ${Math.ceil(least)} m/s off the deck, the catapult gives ${Math.floor(most)}`;
  return { on, vEnd: Math.min(most, Math.max(def.endSpeed[0], WITH_ROOM * flies - wind)) };
}

const NO_BAR = 'It has no launch bar';

/** On to the catapult the bar stands on, and off it again. */
export const catapult: ActionHandler = {
  does: 'catapult',
  check(ctx) {
    const bar = barOf(ctx.vessel, ctx.craft);
    if (bar === null) return NO_BAR;
    if (bar.state.phase === 'stroke') return 'It is under way';
    if (bar.state.phase === 'on') return null;
    const to = shuttleAt(ctx, bar);
    return typeof to === 'string' ? to : null;
  },
  run(ctx) {
    const bar = barOf(ctx.vessel, ctx.craft)!;
    if (bar.state.phase === 'on') {
      const on = heldOf(ctx, bar);
      if (on !== undefined) ctx.shield(on, false);
      unhook(bar.state);
      return null;
    }
    const to = shuttleAt(ctx, bar);
    if (typeof to === 'string') return to;
    hookUp(bar.state, to.on, to.at);
    ctx.shield(to.on, true);
    return null;
  },
};

export const launch: ActionHandler = {
  does: 'launch',
  check(ctx) {
    const bar = barOf(ctx.vessel, ctx.craft);
    if (bar === null) return NO_BAR;
    const shot = shotOf(ctx, bar);
    return typeof shot === 'string' ? shot : null;
  },
  run(ctx) {
    const bar = barOf(ctx.vessel, ctx.craft)!;
    const shot = shotOf(ctx, bar);
    if (typeof shot === 'string') return shot;
    fire(bar.state, shot.on.def as CatapultModuleDef, shot.vEnd, ctx.ut);
    return null;
  },
};
