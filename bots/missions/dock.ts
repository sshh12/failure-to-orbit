/**
 * Two by two they launch at one moment from pads of one site, meet in orbit and dock: the first of each pair flies to the
 * second and in, the second holds still and turns its port to her.
 */
import { facesMe, fliesIn, meets, portsOf, portState, still, waits } from '../pilots';
import type { Player } from '../player';
import { allToOrbit, orbiting, type Crew, type Mission } from './mission';

/** A ship with a port on the nose and the thrusters to use it. Two of one kind climb alike: they come into orbit side by side. */
const VEHICLES = ['solstice-kestrel'];

/** From here the docking pilot flies in, m. */
const CLOSE = 40;
/** Two ships that left together are close; one whose first ship was lost comes up orbits later, s. */
const MEET_S = 6 * 3600;
const TURN_S = 600;
const DOCK_S = 900;
const TRIES = 3;

const pairsOf = <T>(all: readonly T[]): [T, T][] => Array.from({ length: Math.floor(all.length / 2) }, (_, i) => [all[2 * i]!, all[2 * i + 1]!]);
const together = (a: Player, b: Player): boolean => a.fleet.some((x) => x.isAssembly && b.fleet.some((y) => y.vesselId === x.vesselId));

async function meetAndDock({ journal }: Crew, ann: Player, bob: Player): Promise<void> {
  const pair = `${ann.callsign} and ${bob.callsign}`;
  for (let attempt = 1; !together(ann, bob); attempt++) {
    const [mine, theirs] = [ann.fleet[0]!.craftId, bob.fleet[0]!.craftId];
    await Promise.all([ann.board(mine), bob.board(theirs)]);
    bob.hand = still;
    await ann.until(`${bob.callsign} in view`, () => ann.ship !== undefined && ann.seen!.vessels.some((v) => v.crafts.some((c) => c.id === theirs)), 120);
    const way = meets(ann.defs, theirs, CLOSE);
    const { hand } = way;
    ann.hand = hand;
    let doing = '';
    await ann.until(`with ${bob.callsign}`, () => {
      if (way.doing.replace(/[\d.,]+/g, '') !== doing) {
        doing = way.doing.replace(/[\d.,]+/g, '');
        journal.note(`${ann.callsign}: ${way.doing}`, ann.stands()['target']);
      }
      return way.there;
    }, MEET_S);
    const [annsPort, bobsPort] = [portsOf(ann.seen!, mine)[0], portsOf(ann.seen!, theirs)[0]];
    if (!annsPort || !bobsPort) throw new Error(`${pair}: one of the ships has no free port`);
    bob.hand = waits(bobsPort, annsPort);
    // (She holds her place until he has turned: two ships left to themselves drift into each other.)
    await ann.until(`${bob.callsign} turned to her, the port open`, () => portState(ann.seen!, bobsPort)?.armed === true && facesMe(ann.seen!, bobsPort), TURN_S);
    const flight = fliesIn(ann.defs, annsPort, bobsPort);
    const { hand: docks } = flight;
    ann.hand = docks;
    await ann.until('docked', () => flight.pilot.done || flight.pilot.failure !== null, DOCK_S);
    ann.hand = bob.hand = still;
    if (flight.pilot.failure === null) await ann.until('told of the one ship', () => together(ann, bob), 60);
    else {
      journal.note(`${pair}: ${flight.pilot.failure}`);
      if (attempt === TRIES) throw new Error(`${pair} did not dock in ${TRIES} attempts: ${flight.pilot.failure}`);
    }
  }
  journal.note(`${pair} are one ship`, { vesselId: ann.fleet.find((s) => s.isAssembly)?.vesselId, helm: ann.ship?.helm.callsign });
}

export const dock: Mission = {
  about: 'two by two they launch, meet in orbit and dock',
  players: { least: 2, usual: 2 },
  async fly(crew) {
    const pairs = pairsOf(crew.players);
    await crew.journal.step('orbit', () => allToOrbit(crew, VEHICLES));
    if (!crew.players.every(orbiting)) await allToOrbit(crew, VEHICLES);
    await crew.journal.step('docked', async () => void (await Promise.all(pairs.map(([a, b]) => meetAndDock(crew, a, b)))));
  },
  missing(crew, seen) {
    return pairsOf(crew).flatMap(([a, b]) => {
      const one = seen.find((s) => s.kind === 'assembly' && [a, b].every((p) => s.ownerIds.includes(p.link.accountId)));
      if (!one) return [`${a.callsign} and ${b.callsign} are not in one ship`];
      return one.orbit && one.orbit.low > (a.link.defs.bodies[one.bodyId]!.atmosphere?.simTop ?? 0) ? [] : [`the ship of ${a.callsign} and ${b.callsign} is in no orbit that stays up`];
    });
  },
};
