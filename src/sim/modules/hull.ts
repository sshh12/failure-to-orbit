/**
 * A HULL IN THE WATER: what the sea, the air, the harbour's tugs and the fenders of a quay do to a ship (../hull has the formulas),
 * and when her lines or her anchor hold her (../support/moored.ts has how she lies then).
 */
import type { FenderModuleDef } from '@/core/contracts/machines';
import type { EnvironmentSea } from '@/core/contracts/simInternal';
import type { DeviceHit } from '@/core/contracts/support';
import { quat } from '@/core/math/quat';
import { clamp } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { look, noForce, type Ship, shipOf, waterWith } from '../hull/afloat';
import { assistAllowed, assistForces, followAssist, HARBOUR_ASSIST } from '../hull/assist';
import { alongside, type Alongside, fenderForces, type FenderLine, mayMoor } from '../hull/berth';
import { hullForces, windForces } from '../hull/forces';
import { atStop, tooDeep } from '../support/moored';
import type { SupportWorld } from '../support/types';
import type { Structure } from '../vessel/structure';
import { fast, type KindOf, type ModuleContext, SAVED, slow } from './kind';

/** A hull of a structure, and the ship it makes; null until she is stepped, and where there is no sea. */
export interface HullRef {
  structure: Structure;
  craft: number;
  ship: Ship | null;
}

declare module '../vessel/structure' {
  interface ModuleRefs {
    hull: HullRef;
  }
}

/** The ship that a module of the craft `craft` belongs to. */
export const shipAbout = (s: Structure, craft: number): Ship | null => s.fitted.hull.find((h) => h.craft === craft)?.ship ?? null;

const force = noForce();
const NO_WIND = v3.zero();
/** What is left of the tugs' pull when they have let go, of its whole. */
const LET_GO = 1e-3;
/** The tugs are asked for this much of their pull to take a ship off her quay. */
const PULL_OFF = 0.5;
/** A ship let go of a quay is clear of it at this gap, m. */
const CLEAR = 2;
/** Her lines haul her on to the fenders so fast, m/s, and pull no harder than this moves her, m/s^2; nearer than this, m, she lies at them. */
const HAULED = 0.05;
const HAUL = 0.01;
const TOUCHING = 0.05;

const hits: DeviceHit[] = [];
const pressed: number[] = [];
const line: FenderLine = { a: v3.zero(), b: v3.zero() };
const lie: Alongside = { fenders: 0, gap: 0, angle: 0 };
/** To the fenders of a pier on each side of her, port and starboard, and from where to where ahead of her middle the pier runs, m. */
const oneSide = (): Alongside & { from: number; to: number } => ({ ...lie, from: 0, to: 0 });
const sides = [oneSide(), oneSide()] as const;
let wet = new Uint8Array(0);

/** Where along the ship there is water under her: a slip or a beach carries nobody. */
function wetStations({ vessel, env }: ModuleContext, { hull, waterline }: Ship): Uint8Array {
  if (wet.length < hull.nx) wet = new Uint8Array(hull.nx);
  const { level } = env.ocean!;
  for (let i = 0; i < hull.nx; i++) {
    const at = v3.add(vessel.r, quat.rotate(vessel.q, { x: waterline.x, y: waterline.y + hull.x[i]!, z: waterline.z }));
    wet[i] = env.terrainHeight(quat.rotateInv(env.qFixedToInertial, v3.normalize(at))) < level ? 1 : 0;
  }
  return wet;
}

/** On which side of her the quay is: 1 = to starboard. */
function quayAt({ vessel, env }: ModuleContext, { hull, waterline }: Ship): number {
  const away = (x: number): number => env.ocean!.toQuay(quat.rotateInv(env.qFixedToInertial, v3.normalize(v3.add(vessel.r, quat.rotate(vessel.q, { ...waterline, x: waterline.x + x })))));
  const half = hull.def.waterline.beam / 2;
  return away(half) < away(-half) ? 1 : -1;
}

/** What holds her, before the step: lines go when she is asked away, and an anchor that finds no ground comes up again. (One let go under way waits until she stops.) */
function holdFast(c: ModuleContext, ship: Ship): void {
  const { state } = ship;
  if (c.vessel.hold?.kind === 'moored') {
    const aside = c.input('sway');
    if (state.moor === 'berth' && Math.abs(aside) >= PULL_OFF && aside * quayAt(c, ship) < 0) state.moor = 'free';
  } else if (state.moor === 'berth' || (state.moor === 'anchor' && tooDeep(ship, c.env))) state.moor = 'none';
}

/** The harbour's tugs follow what the pilot asks of them, where there are any. */
function call(c: ModuleContext, ship: Ship): void {
  const { assist } = ship.state;
  const [aside, round] = [c.input('sway'), c.input('twist')];
  if (aside === 0 && round === 0 && assist[0] === 0 && assist[1] === 0) return;
  const { v } = ship.at;
  const allowed = assistAllowed(Math.hypot(v.x, v.y), c.env.ocean!.toQuay(ship.under), HARBOUR_ASSIST);
  followAssist(assist, aside, round, allowed && c.vessel.hold === null, c.dt, HARBOUR_ASSIST);
  for (let i = 0; i < 2; i++) assist[i] = Math.abs(assist[i]!) < LET_GO && (!allowed || [aside, round][i] === 0) ? 0 : Math.fround(assist[i]!);
}

/** The fenders within reach push her off; and where she lies still along some, her lines bring her on to them. */
function fend(c: ModuleContext, ship: Ship, about: SupportWorld): void {
  const { state } = ship;
  for (const side of sides) side.fenders = side.gap = side.angle = side.from = side.to = 0;
  const { vessel } = c;
  const { hull, at } = ship;
  const middle = v3.add(vessel.r, quat.rotate(vessel.q, vessel.mp.com));
  const n = about.devices('fender', middle, hull.def.waterline.length, 0, hits);
  const seen = (p: Vec3): Vec3 => quat.rotateInv(vessel.q, v3.sub(p, middle));
  for (let i = 0; i < n; i++) {
    const hit = hits[i]!;
    // (A ship's own fenders are for what she leans on.)
    if (hit.carrier >= 0) continue;
    const def = hit.def as FenderModuleDef;
    line.a = seen(hit.a);
    line.b = seen(hit.b);
    fenderForces(hull, at, line, def, force, pressed);
    alongside(hull, at, line, def.count, lie);
    if (Math.abs(line.a.x + line.b.x - 2 * at.waterline.x) / 2 - hull.def.waterline.beam / 2 >= CLEAR) continue;
    // (A pier of many spans has a few on each, and she lies at them all.)
    const side = sides[line.a.x + line.b.x > 0 ? 1 : 0];
    side.from = Math.min(side.from, line.a.y - at.waterline.y, line.b.y - at.waterline.y);
    side.to = Math.max(side.to, line.a.y - at.waterline.y, line.b.y - at.waterline.y);
    if (lie.fenders === 0) continue;
    side.fenders += lie.fenders;
    side.gap = Math.max(side.gap, lie.gap);
    side.angle = Math.max(side.angle, Math.abs(lie.angle));
  }
  if (state.moor === 'free') {
    // (Asked back on to it, she is not leaving any more.)
    if (!sides.some((side, k) => side.fenders > 0 && c.input('sway') * (k === 0 ? -1 : 1) <= 0)) state.moor = 'none';
    return;
  }
  const half = hull.def.waterline.length / 2;
  for (const [k, side] of sides.entries()) {
    const out = k === 0 ? -1 : 1;
    // (A short ship lies at as many as she can reach, where the pier runs past both her ends.)
    if (side.fenders > 0 && side.from < -half && side.to > half) side.fenders = Infinity;
    if (!mayMoor(hull, side, at) || c.input('sway') * out <= -PULL_OFF || !atStop(vessel)) continue;
    ship.berthed = side.gap < TOUCHING;
    force.fx += out * (hull.mass + hull.added.linear.x) * clamp((HAULED - out * at.v.x) / c.dt, 0, HAUL);
    return;
  }
}

export const hull: KindOf<'hull', HullRef> = {
  type: 'hull',
  create: () => ({ type: 'hull', moor: 'none', swing: [0, 0, 0, 0, 0, 0], swingAt: 0, assist: [0, 0] }),
  fields: () => [
    fast('moor', 'text', { words: ['none', 'berth', 'anchor', 'free'], save: true }),
    slow('swing', 'f32', { length: 6, quantum: 1e-3, save: true }),
    slow('swingAt', 'f64', { dated: true, save: true }),
    fast('assist', 'f32', { length: 2, quantum: 1 / 127 }),
  ],
  fit(s, at) {
    const ref: HullRef = { structure: s, craft: at.p.craft, ship: null };
    s.fitted.hull.push(ref);
    return ref;
  },
  update(c, def, state) {
    const { env, fit } = c;
    fit.ship = env.ocean === null ? null : shipOf(c.vessel, c.part, def, state, env as typeof env & { ocean: EnvironmentSea });
    fit.structure.runs.added = null;
    fit.structure.runs.afloat = 0;
    if (fit.ship === null) return;
    look(fit.ship, c.vessel, env);
    holdFast(c, fit.ship);
    call(c, fit.ship);
  },
  phases: ['medium'],
  forces(c, _def, state, _phase, out) {
    const { ship, structure } = c.fit;
    if (ship === null) return;
    const { hull: h, at } = ship;
    force.fx = force.fy = force.fz = force.tx = force.ty = force.tz = 0;
    const share = hullForces(h, ship.sea, at, wetStations(c, ship), force);
    windForces(h, at, c.step.density, NO_WIND, force);
    assistForces(h, at, state.assist, HARBOUR_ASSIST, force);
    // (While she is held, and in the step she is let go in, nobody has looked what stands about her.)
    ship.berthed = false;
    if (c.support !== null) fend(c, ship, c.support);
    out.force(c.vessel.mp.com, { x: force.fx, y: force.fy, z: force.fz });
    out.torque({ x: force.tx, y: force.ty, z: force.tz });
    structure.runs.afloat = share;
    waterWith(ship, share, (structure.runs.added = { linear: v3.zero(), angular: v3.zero() }));
  },
};
