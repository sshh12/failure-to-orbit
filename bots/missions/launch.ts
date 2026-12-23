/** All of them launch at one moment, from pads side by side, and reach orbit. */
import type { Mission } from './mission';
import { allToOrbit } from './mission';

/** One of the light pads' and two of the medium pads' ships, so that a range is filled as players would fill it. */
const VEHICLES = ['azimuth-pathfinder', 'solstice-kestrel', 'solstice-pelican'];

export const launch: Mission = {
  about: 'everybody launches at once and reaches orbit',
  players: { least: 1, usual: 10 },
  async fly(crew) {
    await crew.journal.step('orbit', () => allToOrbit(crew, VEHICLES));
  },
  missing(crew, seen) {
    return crew.flatMap((p) => {
      const ships = seen.filter((s) => s.ownerIds.includes(p.link.accountId));
      if (ships.length === 0) return [`${p.callsign} has no ship`];
      const air = (id: string): number => p.link.defs.bodies[id]!.atmosphere?.simTop ?? 0;
      return ships.some((s) => s.orbit !== null && s.orbit.low > air(s.bodyId)) ? [] : [`no ship of ${p.callsign} is in an orbit that stays up: ${JSON.stringify(ships.map((s) => s.orbit))}`];
    });
  },
};
