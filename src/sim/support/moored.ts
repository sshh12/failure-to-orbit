/**
 * A SHIP AT REST ON THE SEA: held by her lines at a quay or by her anchor. Her hold says how she would lie in still water; where she
 * is at a tick follows from the swell there (../hull/response.ts) and from what was left of her own motion when she was made fast
 * (../hull/swing.ts), so she costs one sum of waves, and nobody has to be told of her.
 *
 * Nothing here is remembered from tick to tick: who comes to a tick by steps and who comes to it by a leap have her in one place.
 */
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import type { Hold } from '@/core/contracts/support';
import { clamp } from '@/core/math/scalar';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { nearestTick, TICKS_PER_SECOND } from '../clock';
import { turnedBy } from '../frames/carriers';
import { plumb, seaAt, type Ship, shipIn } from '../hull/afloat';
import { answerSwell, levelled, newAnswer, stillWater, swayedAttitude, swayedTurn, swayOf, swellPose, type SwellAnswer, type Swayed } from '../hull/response';
import { newSea, type Sea } from '../hull/sea';
import { addSwing, swingFrom } from '../hull/swing';
import type { MassProps, Vessel } from '../vessel/types';

/** Slower than this, m/s, and over ground less deep than this, m, an anchor holds her. */
const ANCHOR_SPEED = 0.5;
const ANCHOR_DEPTH = 100;
/** A shaft this slow, rev/s, stands still. */
const AT_STOP = 0.02;
/** A load that would lean her over farther than this, rad, does not belong on her. */
const MOST_LEAN = 0.1;

export const moored = (v: Pick<Vessel, 'hold'>): boolean => v.hold !== null && v.hold.kind === 'moored';

/** She was let go of, or has lost the hull that floats: nothing holds a moored vessel any more. */
export function castOff(vessel: Vessel): boolean {
  for (const p of vessel.parts) for (const m of p.modules) if (m.type === 'hull') return m.moor !== 'berth' && m.moor !== 'anchor';
  return true;
}

/** What follows from a hold alone: it is worked out once for each. */
interface Lying {
  ship: Ship;
  /** Her centre of mass and the plumb line there, body-fixed. */
  c: Vec3;
  up: Vec3;
  n: Vec3;
  sea: Sea;
  answer: SwellAnswer;
}
const lyings = new WeakMap<Hold, Lying>();

function lyingAt(h: Hold, ship: Ship, com: Vec3, env: VesselEnvironment): Lying {
  const had = lyings.get(h);
  if (had !== undefined && had.ship === ship) return had;
  const c = v3.add(h.p, quat.rotate(h.q, com));
  const n = v3.normalize(c);
  const spin = quat.rotateInv(env.qFixedToInertial, env.spin);
  const sea = newSea(ship.sea.count);
  const answer = answerSwell(ship.hull, seaAt(sea, n, h.q, env, 0), 0, newAnswer(sea.count));
  const is = { ship, c, up: v3.normalize(plumb(env.mu, spin, c)), n, sea, answer };
  lyings.set(h, is);
  return is;
}

/** How the swell has her, and what is left of her own motion, at `ut`. */
function swayAt(l: Lying, h: Hold, env: VesselEnvironment, ut: number): Swayed {
  const { hull, state } = l.ship;
  const s = swellPose(l.answer, seaAt(l.sea, l.n, h.q, env, ut), stillWater());
  if (state.swingAt === 0) return s;
  const both = { ...s };
  return addSwing(hull, state.swing, (nearestTick(ut) - state.swingAt) / TICKS_PER_SECOND, both) ? both : s;
}

/** Put a moored vessel where the sea has her at `env.ut + dt`. */
export function rideSwell(vessel: Vessel, env: VesselEnvironment, dt: number): void {
  const h = vessel.hold!;
  const { com } = vessel.mp;
  const ship = shipIn(vessel, env);
  const turned = turnedBy(env.qFixedToInertial, env.spin, dt);
  let { p, q } = h;
  let v = v3.zero();
  let w = v3.zero();
  if (ship !== null) {
    const l = lyingAt(h, ship, com, env);
    const s = swayAt(l, h, env, env.ut + dt);
    q = swayedAttitude(h.q, s);
    w = swayedTurn(s);
    p = v3.sub(v3.addScaled(l.c, l.up, s.heave), quat.rotate(q, com));
    v = v3.sub(v3.scale(l.up, s.heaveRate), quat.rotate(q, v3.cross(w, com)));
  }
  vessel.r = quat.rotate(turned, p);
  vessel.v = v3.add(v3.cross(env.spin, vessel.r), quat.rotate(turned, v));
  vessel.q = quat.normalize(quat.mul(turned, q));
  vessel.w = v3.add(w, quat.rotateInv(vessel.q, env.spin));
}

/** Whether every screw aboard stands still. */
export function atStop(vessel: Vessel): boolean {
  for (const p of vessel.parts) for (const m of p.modules) if (m.type === 'screw' && Math.abs(m.revs) > AT_STOP) return false;
  return true;
}

/** No anchor reaches the ground under her, as she was last looked at. */
export const tooDeep = ({ under }: Ship, env: VesselEnvironment): boolean => env.ocean!.level - env.terrainHeight(under) > ANCHOR_DEPTH;

/**
 * At the end of the step from `env.ut` to `env.ut + dt`: a ship that lies still along a quay is made fast there, and one that was told
 * to lies to her anchor. `own`: what she weighs without what is tied down on her. The server's to say.
 */
export function makeFast(vessel: Vessel, env: VesselEnvironment, dt: number, own: MassProps): void {
  const ship = vessel.hold === null ? shipIn(vessel, env) : null;
  if (ship === null || !atStop(vessel)) return;
  const anchored = ship.state.moor === 'anchor' && Math.hypot(ship.at.v.x, ship.at.v.y) < ANCHOR_SPEED && !tooDeep(ship, env);
  if (!ship.berthed && !anchored) return;
  const { hull, state, waterline } = ship;
  const ut = env.ut + dt;
  const back = quat.conj(turnedBy(env.qFixedToInertial, env.spin, dt));
  const spin = quat.rotate(back, env.spin);
  const { com } = own;
  // Where she lies now, body-fixed.
  const q = quat.normalize(quat.mul(back, vessel.q));
  const c = v3.add(quat.rotate(back, vessel.r), quat.rotate(q, com));
  const up = v3.normalize(plumb(env.mu, spin, c));
  const w = v3.sub(vessel.w, quat.rotateInv(q, spin));
  const v = v3.sub(v3.add(quat.rotate(back, vessel.v), quat.rotate(q, v3.cross(vessel.w, com))), v3.cross(spin, c));
  // Still water has her level, but for the load aboard: deeper by its weight, and over to its side.
  const { mass, com: all } = vessel.mp;
  const heel = (arm: number, stiffness: number): number => clamp((mass * hull.water.gravity * arm) / stiffness, -MOST_LEAN, MOST_LEAN);
  const loaded = { ...stillWater(), roll: heel(all.x - waterline.x, hull.stiffness.roll), pitch: heel(all.y - waterline.y, hull.stiffness.pitch) };
  const level = swayedAttitude(levelled(q, up), loaded);
  const height = v3.dot(quat.rotate(level, v3.sub(com, waterline)), up) - (mass - hull.mass) / (hull.water.density * hull.waterplane);
  const heave = v3.len(c) - (env.radius + env.ocean!.level + height);
  const now: Swayed = { heave, ...swayOf(level, q), heaveRate: v3.dot(v, up), rollRate: w.y, pitchRate: -w.x };
  // (Taken back from where she is, so that she stays there to the last digit.)
  const at = quat.normalize(quat.mul(q, quat.conj(swayedAttitude(quat.identity(), now))));
  const h: Hold = { kind: 'moored', frame: { kind: 'body', body: env.bodyId }, p: v3.sub(v3.addScaled(c, up, -heave), quat.rotate(at, com)), q: at, grip: null, berth: null };
  state.swingAt = 0;
  const swell = swayAt(lyingAt(h, ship, com, env), h, env, ut);
  swingFrom(now, swell).forEach((x, i) => (state.swing[i] = Math.fround(x)));
  state.swingAt = nearestTick(ut);
  state.moor = ship.berthed ? 'berth' : 'anchor';
  state.assist[0] = state.assist[1] = 0;
  vessel.hold = h;
  // What her helm had to keep is done.
  for (const p of vessel.parts) for (const s of p.stations ?? []) if (s.setPoints.length > 0) s.setPoints = [];
}
