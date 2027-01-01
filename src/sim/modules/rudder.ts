/** A rudder, in the stream of the screw it stands behind. */
import { DEG } from '@/core/math/scalar';
import { noForce } from '../hull/afloat';
import { rudderForces, turnRudder } from '../hull/forces';
import { partPoint } from '../vessel/geometry';
import { shipAbout } from './hull';
import { fast, type KindOf } from './kind';
import { type AtShip, fromMiddle } from './screw';

const force = noForce();

export const rudder: KindOf<'rudder', AtShip> = {
  type: 'rudder',
  create: () => ({ type: 'rudder', angle: 0 }),
  fields: () => [fast('angle', 'f32', { quantum: 1e-3, save: true })],
  fit: (s, { p, def }) => ({ structure: s, craft: p.craft, at: partPoint(p, def.at) }),
  update(c, def, state) {
    state.angle = Math.fround(turnRudder(def, state.angle, c.input('steer') * def.maxDeg * DEG, c.dt));
  },
  // (After the screws of the step, which are asked in the phase before: their race is there.)
  phases: ['medium'],
  forces(c, def, state, _phase, out) {
    const ship = shipAbout(c.fit.structure, c.fit.craft);
    if (ship === null) return;
    force.fx = force.fy = force.fz = force.tx = force.ty = force.tz = 0;
    const race = def.screw === undefined ? null : (ship.races.get(def.screw) ?? null);
    rudderForces(def, ship.hull, ship.at, fromMiddle(c.fit.at, c.vessel.mp.com), state.angle, race, force);
    out.force(c.vessel.mp.com, { x: force.fx, y: force.fy, z: force.fz });
    out.torque({ x: force.tx, y: force.ty, z: force.tz });
  },
};
