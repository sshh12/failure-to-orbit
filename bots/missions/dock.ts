/**
 * Two by two they launch at one moment from pads of one site, meet in orbit and dock: the first of each pair flies to the
 * second and in, the second holds still and turns its port to her.
 */
import { facesMe, fliesIn, meets, portsOf, portState, still, waits } from '../pilots';
import type { Clock, Player } from '../player';
import { allToOrbit, orbiting, type Crew, type Mission } from './mission';

/** A ship with a port on the nose and the thrusters to use it. Two of one kind climb alike: they come into orbit side by side. */
const VEHICLES = ['solstice-kestrel'];

/** From here the docking pilot flies in, m. */
const CLOSE = 40;
/** Two ships that left together are close, and yet one may have to wait orbits for the other, s. */
const MEET_S = 6 * 3600;
const VIEW_S = 120;
const TURN_S = 600;
const DOCK_S = 900;
const TRIES = 3;
/** The server's word on a player's ships is this much behind at the most: one that is missing for longer is lost, s. */
const LOST_S = 15;
/** Out of the ship for longer than a restart of the server takes is out for good, s. */
const AWAY_S = 600;

const pairsOf = <T>(all: readonly T[]): [T, T][] => Array.from({ length: Math.floor(all.length / 2) }, (_, i) => [all[2 * i]!, all[2 * i + 1]!]);
const together = (a: Player, b: Player): boolean => a.fleet.some((x) => x.isAssembly && b.fleet.some((y) => y.vesselId === x.vesselId));

/** The two cannot go on as they are, but can begin again; `anew`: with two new ships that leave together. */
class Setback extends Error {
  constructor(
    message: string,
    readonly anew: boolean,
  ) {
    super(message);
  }
}

/** A look at the two that ends any wait of theirs which cannot come true: one is stuck, has lost the ship, or does not get back into it. */
function watch(clock: Clock, crafts: readonly (readonly [Player, string])[]): () => void {
  const shipless = crafts.map(() => clock.now());
  const away = crafts.map(() => clock.now());
  return () => {
    const now = clock.now();
    crafts.forEach(([p, craftId], i) => {
      if (p.link.stuck !== null) throw new Error(`${p.callsign}: ${p.link.stuck}`);
      if (!p.online || p.shipOf(craftId)) shipless[i] = now;
      if (p.ship) away[i] = now;
      if (now - shipless[i]! > LOST_S) throw new Setback(`${p.callsign} has lost the ship`, true);
      if (now - away[i]! > AWAY_S) throw new Setback(`${p.callsign} is out of the ship and does not get back into it`, false);
    });
  };
}

async function fliesTogether({ clock, journal }: Crew, ann: Player, bob: Player): Promise<void> {
  const [mine, theirs] = [ann.fleet[0]?.craftId, bob.fleet[0]?.craftId];
  if (mine === undefined || theirs === undefined) throw new Setback(`${mine === undefined ? ann.callsign : bob.callsign} has no ship`, true);
  await Promise.all([ann.board(mine), bob.board(theirs)]);
  const intact = watch(clock, [[ann, mine], [bob, theirs]]);
  const both = (what: string, test: () => boolean, timeoutS: number): Promise<void> =>
    ann.until(what, () => {
      intact();
      return test();
    }, timeoutS);
  const inView = (): boolean => ann.ship !== undefined && ann.seen!.vessels.some((v) => v.crafts.some((c) => c.id === theirs));
  bob.hand = still;
  await both(`${bob.callsign} in view`, inView, VIEW_S).catch((e: unknown) => {
    // (While the server is away nobody is in anybody's sight.)
    const here = [ann, bob].every((p) => p.online && p.link.stuck === null);
    throw e instanceof Setback || !here ? e : new Setback(`${bob.callsign} is out of ${ann.callsign}'s sight`, true);
  });
  const way = meets(ann.defs, theirs, CLOSE);
  const { hand } = way;
  ann.hand = hand;
  let doing = '';
  await both(`with ${bob.callsign}`, () => {
    if (way.doing.replace(/[\d.,]+/g, '') !== doing) {
      doing = way.doing.replace(/[\d.,]+/g, '');
      journal.note(`${ann.callsign}: ${way.doing}`, ann.stands()['target']);
    }
    return way.there;
  }, MEET_S);
  const [annsPort, bobsPort] = [portsOf(ann.seen!, mine)[0], portsOf(ann.seen!, theirs)[0]];
  if (!annsPort || !bobsPort) throw new Error('one of the ships has no free port');
  bob.hand = waits(bobsPort, annsPort);
  // (She holds her place until he has turned: two ships left to themselves drift into each other.)
  await both(`${bob.callsign} turned to her, the port open`, () => portState(ann.seen!, bobsPort)?.armed === true && facesMe(ann.seen!, bobsPort), TURN_S);
  const flight = fliesIn(ann.defs, annsPort, bobsPort);
  const { hand: docks } = flight;
  ann.hand = docks;
  await both('docked', () => flight.pilot.done || flight.pilot.failure !== null, DOCK_S);
  if (flight.pilot.failure !== null) throw new Setback(flight.pilot.failure, false);
  ann.hand = bob.hand = still;
  await both('told of the one ship', () => together(ann, bob), 60);
}

async function meetAndDock(crew: Crew, ann: Player, bob: Player): Promise<void> {
  const { journal } = crew;
  const pair = `${ann.callsign} and ${bob.callsign}`;
  for (let attempt = 1; !together(ann, bob); attempt++) {
    try {
      await fliesTogether(crew, ann, bob);
    } catch (e) {
      ann.hand = bob.hand = still;
      if (!(e instanceof Setback)) throw e;
      journal.note(`${pair}: ${e.message}`);
      if (attempt === TRIES) throw new Error(`${pair} did not dock in ${TRIES} attempts: ${e.message}`, { cause: e });
      // (Whoever comes up alone comes up out of the other's sight: they leave together again.)
      if (e.anew) {
        await Promise.all([ann, bob].map(async (p) => {
          await p.arrived();
          await p.giveUpShips();
        }));
        await allToOrbit({ ...crew, players: [ann, bob] }, VEHICLES);
      }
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
