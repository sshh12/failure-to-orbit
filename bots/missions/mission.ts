/** What a mission is given and what it says of itself. The same mission is flown on a server that runs and on a virtual clock. */
import { toOrbit } from '../pilots';
import type { PublicDocuments, Sighting } from '../observe';
import type { Clock, Player } from '../player';
import type { Journal } from '../record';

export interface Crew {
  players: readonly Player[];
  clock: Clock;
  journal: Journal;
  documents: PublicDocuments;
}

export interface Mission {
  about: string;
  /** How many players it takes at the least, and how many it is flown with when nobody says. */
  players: { least: number; usual: number };
  /** What was chosen for it: a run goes on only with the same. */
  chosen?: Readonly<Record<string, string>>;
  /** Its players sit in no ship and only say what is to be done: they need no ground to fly over. */
  byGoals?: true;
  /** What it builds cannot be scrapped where it stands: it is left there, and its owners with it. */
  stays?: true;
  /** Flies it from wherever the players' ships are now. Resolves when the players have been told that it is done. */
  fly(crew: Crew): Promise<void>;
  /** What of it cannot be seen by somebody who took no part, from what the public documents show; empty: all of it is there. */
  missing(crew: readonly Pick<Player, 'callsign' | 'link'>[], seen: readonly Sighting[]): string[];
}

/** A ship that is lost is replaced, this many times. */
const SHIPS = 3;
const CLIMB_S = 1500;
/** The server's list of a player's ships is some seconds behind the flight, s. */
const TOLD_S = 60;
/** The countdown to a common launch: everybody's picture stands and the engines are quiet, s. */
const COUNTDOWN = 5;

export interface Berth {
  vehicleId: string;
  site: string;
  pad: string;
}

/** A free pad for each vehicle, of one of the classes it may use as the server's list of pads has them: those of one site first, so that the ships that leave together stay together. */
export async function berths(crew: Crew, vehicles: readonly string[]): Promise<Berth[]> {
  const { defs } = crew.players[0]!;
  const rank = ['light', 'medium', 'heavy'];
  const free = (await crew.documents.live()).pads.filter((p) => p.state === 'free');
  const sites = [...new Set(free.map((p) => p.siteId))].sort((a, b) => free.filter((p) => p.siteId === b).length - free.filter((p) => p.siteId === a).length || (a < b ? -1 : 1));
  const out: (Berth | null)[] = vehicles.map(() => null);
  // (The big ones choose first: a small ship stands on any pad.)
  const order = vehicles.map((_, i) => i).sort((a, b) => rank.indexOf(classOf(vehicles[b]!)) - rank.indexOf(classOf(vehicles[a]!)));
  for (const i of order) {
    const least = rank.indexOf(classOf(vehicles[i]!));
    const pad = sites
      .flatMap((site) => free.filter((p) => p.siteId === site && rank.indexOf(p.class) >= least).sort((a, b) => rank.indexOf(a.class) - rank.indexOf(b.class)))
      .find((p) => !out.some((b) => b?.site === p.siteId && b.pad === p.padId));
    if (!pad) throw new Error(`no pad is free for ${vehicles[i]}`);
    out[i] = { vehicleId: vehicles[i]!, site: pad.siteId, pad: pad.padId };
  }
  return out as Berth[];

  function classOf(vehicleId: string): string {
    const v = defs.vehicles[vehicleId];
    if (!v?.padInterface) throw new Error(`${vehicleId} cannot be launched from a pad`);
    return v.padInterface.class;
  }
}

/** In an orbit that stays up, as the server states it. */
export function orbiting(p: Player): boolean {
  return p.fleet.some((s) => s.orbit !== null && s.orbit.periapsisAltitude > (p.defs.bodies[s.bodyId]!.atmosphere?.simTop ?? 0) && s.orbit.apoapsisAltitude > 0);
}

/**
 * Every player in orbit, all launched at one moment: from the pads, or from wherever a run that was broken off left the
 * ships. A ship that is lost on the way, or that cannot get up any more, is given up and another one is launched.
 */
export async function allToOrbit(crew: Crew, vehicles: readonly string[]): Promise<void> {
  const { clock, journal } = crew;
  const climbing = crew.players.filter((p) => !orbiting(p));
  await Promise.all(climbing.map((p) => p.arrived()));
  const flying = (p: Player): boolean => p.fleet[0]?.surface === null;
  const grounded = climbing.filter((p) => !flying(p));
  const pads = await berths(crew, grounded.map(vehicleOf));
  await Promise.all(climbing.map((p) => (grounded.includes(p) ? fromPad(p, pads[grounded.indexOf(p)]!) : p.board(p.fleet[0]!.craftId))));
  await clock.pause(COUNTDOWN);
  await Promise.all(climbing.map(climb));

  function vehicleOf(p: Player): string {
    return vehicles[crew.players.indexOf(p) % vehicles.length]!;
  }

  async function fromPad(p: Player, { vehicleId, site, pad }: Berth): Promise<void> {
    for (const old of [...p.fleet]) await p.link.universe.abandon(old.craftId);
    const craftId = await p.launch({ vehicleId, site, pad, slot: { kind: 'live' }, name: p.callsign });
    journal.note(`${p.callsign} stands on ${site}/${pad}`, { craftId, vehicleId });
  }

  async function climb(p: Player): Promise<void> {
    for (let ships = 1; ; ships++) {
      const flight = toOrbit(p.defs);
      const { hand } = flight;
      p.hand = hand;
      const lost = (): boolean => p.ship === undefined && p.online && p.fleet.length === 0;
      await p.until('in orbit', () => flight.end !== null || lost(), CLIMB_S);
      const word = flight.end?.text ?? 'the ship is lost';
      const up = flight.end?.kind === 'orbit' && (await p.until('told of the orbit', () => orbiting(p), TOLD_S).then(() => true, () => false));
      journal.note(`${p.callsign}: ${word}`, p.fleet[0]?.orbit ?? undefined);
      if (up) return;
      if (ships === SHIPS) throw new Error(`${p.callsign} lost ${SHIPS} ships on the way up: ${word}`);
      await p.leaveSeat().catch(() => undefined);
      await fromPad(p, (await berths(crew, [vehicleOf(p)]))[0]!);
      await clock.pause(COUNTDOWN);
    }
  }
}
