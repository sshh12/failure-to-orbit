/** A ship's screw: a shaft that turns up slowly, and pushes her ahead, astern or, on a drive that swings, aside. */
import { DEG } from '@/core/math/scalar';
import type { Vec3 } from '@/core/math/vec3';
import { noForce } from '../hull/afloat';
import { screwForces, turnScrew } from '../hull/forces';
import { partPoint } from '../vessel/geometry';
import type { Structure } from '../vessel/structure';
import { shipAbout } from './hull';
import { fast, type KindOf } from './kind';

/** Where a module that acts on the water is, in the vessel's axes, and whose. */
export interface AtShip {
  structure: Structure;
  craft: number;
  at: Vec3;
}

/** A screw that has turned up for this long under an order takes a moored ship away, s. */
const CAST_OFF = 2;

const force = noForce();
const point = { x: 0, y: 0, z: 0 };

/** A point of the vessel from its centre of mass. */
export function fromMiddle(at: Vec3, com: Vec3): Vec3 {
  point.x = at.x - com.x;
  point.y = at.y - com.y;
  point.z = at.z - com.z;
  return point;
}

export const screw: KindOf<'screw', AtShip> = {
  type: 'screw',
  create: () => ({ type: 'screw', revs: 0, angle: 0 }),
  fields: () => [fast('revs', 'f32', { quantum: 0.01 }), fast('angle', 'f32', { quantum: 1e-3, save: true })],
  fit: (s, { p, def }) => ({ structure: s, craft: p.craft, at: partPoint(p, def.at) }),
  update(c, def, state) {
    const lever = Math.min(Math.max(c.input('throttle'), -1), 1);
    const revs = turnScrew(def, state.revs, lever, c.dt);
    // Her lines go when a screw has come up to its order, or has been on the way to it for a while.
    const turned = Math.abs(revs) >= (CAST_OFF * def.revsAhead) / def.spool || Math.abs(revs - state.revs) < 1e-6 * def.revsAhead;
    if (c.vessel.hold?.kind === 'moored' && lever !== 0 && revs * lever > 0 && turned) {
      const ship = shipAbout(c.fit.structure, c.fit.craft);
      if (ship !== null) ship.state.moor = 'free';
    }
    state.revs = Math.fround(revs);
    if (def.steer === undefined) return;
    const end = def.steer.maxDeg * DEG;
    const wanted = Math.min(Math.max(c.input('steer'), -1), 1) * end;
    const most = def.steer.rateDeg * DEG * c.dt;
    state.angle = Math.fround(state.angle + Math.min(Math.max(wanted - state.angle, -most), most));
  },
  busy: { words: 'is under way', now: (_def, state) => state.revs !== 0 },
  phases: ['control'],
  forces(c, def, state, _phase, out) {
    const ship = shipAbout(c.fit.structure, c.fit.craft);
    if (ship === null) return;
    const id = def.id ?? def.type;
    let race = ship.races.get(id);
    if (race === undefined) ship.races.set(id, (race = { into: 0, behind: 0 }));
    force.fx = force.fy = force.fz = force.tx = force.ty = force.tz = 0;
    screwForces(def, ship.hull.water, ship.at, fromMiddle(c.fit.at, c.vessel.mp.com), state.revs, state.angle, force, race);
    out.force(c.vessel.mp.com, { x: force.fx, y: force.fy, z: force.fz });
    out.torque({ x: force.tx, y: force.ty, z: force.tz });
  },
};
