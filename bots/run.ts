/**
 * A mission of headless players on a server that runs: a local stack, or any other by the address of its page.
 *
 *   npx tsx bots/run.ts <mission> --base=<address of the page> [--players=<n>] [--run=<name>] [--leave-standing]
 *   npx tsx bots/run.ts station --base=<address of the page> [--plan=<plan>] [--site=<site>]
 *   npm run stack -- --page=dev -- npx tsx bots/run.ts dock      (inside a stack the address is the stack's)
 *
 * --run             the name of the run (default: the mission's): out/bots/<run> holds the players' keys, what is done, and
 *                   the record. The same command again goes on where a run was broken off, with the same players and ships.
 * --leave-standing  what was built stays, and so do its owners: the keys under out/bots/<run>/keys are then the only way
 *                   back into them. Without it every ship is scrapped and every account deleted at the end.
 *
 * When the players are done, a second client that took no part looks for the result in the public documents. Exit code 0:
 * it is there, and what was to go is gone. Spent stages stay until they expire (`expiry`), as anybody's do.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { dock } from './missions/dock';
import { launch } from './missions/launch';
import type { Mission } from './missions/mission';
import { station } from './missions/station';
import { documentsOf, look, sightingText, type Sighting } from './observe';
import { Player } from './player';
import { openJournal } from './record';
import { connectPlayer, wallClock } from './socket';
import { gameServer } from './world';

type Option = (name: string) => string | undefined;
const MISSIONS: Record<string, (option: Option) => Mission> = {
  launch: () => launch,
  dock: () => dock,
  station: (option) => station({ plan: option('plan') ?? 'plain-station', site: option('site') ?? 'madrakah' }),
};
/** The documents are some seconds behind the flight, s. */
const SEEN_WITHIN_S = 120;

/** The steps of a run after its flight: the result was seen, and player `i` is gone with all it had. */
const SEEN = 'seen by a client that took no part';
const gone = (i: number): string => `player ${i + 1} gone`;

async function main(argv: readonly string[]): Promise<boolean> {
  const option: Option = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const id = argv.find((a) => !a.startsWith('--')) ?? '';
  const asked = Object.hasOwn(MISSIONS, id) ? MISSIONS[id]!(option) : undefined;
  const address = option('base') ?? process.env.STACK_URL;
  if (!asked || !address) throw new Error(`usage: npx tsx bots/run.ts <mission> --base=<address of the page> [--players=<n>] [--run=<name>] [--leave-standing]\n${Object.entries(MISSIONS).map(([k, m]) => `  ${k}: ${m(() => undefined).about}`).join('\n')}`);
  const mission: Mission = asked;
  const base: string = address;
  const count = Number(option('players') ?? mission.players.usual);
  if (!Number.isInteger(count) || count < mission.players.least) throw new Error(`${id} takes ${mission.players.least} players or more`);
  const run = option('run') ?? id;
  if (!/^[\w-]+$/.test(run)) throw new Error('--run is a name of letters, digits, dash and underscore');
  const leaveStanding = mission.stays ?? argv.includes('--leave-standing');

  const root = path.resolve('out', 'bots');
  const dir = path.join(root, run);
  const started = performance.now();
  const say = (line: string): void => console.log(`${((performance.now() - started) / 1000).toFixed(0).padStart(5)} s  ${line}`);
  const server = gameServer(base, path.join(root, 'cache'));
  // (A local stack that is started again may have other ports. A hosted server is its address: another one would not know the keys.)
  const { hostname } = new URL(server.base);
  const where = ['127.0.0.1', 'localhost'].includes(hostname) ? 'a local stack' : server.base;
  const players: Player[] = [];
  const number = new Map<Player, number>();
  const keyFile = (i: number): string => path.join(dir, 'keys', `${i + 1}.json`);
  const journal = openJournal(dir, { mission: id, server: where, players: count, ...mission.chosen }, () => players.map((p) => ({ callsign: p.callsign, ships: p.fleet.map(({ craftId, vesselId, isAssembly, situation, bodyId, orbit, surface, headTick }) => ({ craftId, vesselId, isAssembly, situation, bodyId, orbit, surface, headTick })) })), say);
  const clock = wallClock();
  try {
    const family = randomBytes(3).toString('hex').slice(0, 4).toUpperCase();
    const made: Player[] = [];
    let lost = '';
    for (let i = 0; i < count; i++) {
      if (journal.did(gone(i))) continue;
      const link = await connectPlayer({
        server,
        keyFile: keyFile(i),
        callsign: (attempt) => `BOT-${attempt === 0 ? family : randomBytes(2).toString('hex').toUpperCase()}-${i + 1}`,
        byGoals: mission.byGoals,
        report: (m) => journal.note(`player ${i + 1}: ${m}`),
      });
      const player = new Player(link, clock);
      players.push(player);
      number.set(player, i);
      if (link.isNew !== null) made.push(player);
      // (A new account in a run that has steps behind it is not the player who took them.)
      if (link.isNew === 'unknown') lost = 'the server does not know the players of the last run';
      else if (link.isNew === 'first' && lost === '') lost = `player ${i + 1} of the last run is gone`;
      if (!(await player.admitted())) return await turnedAway(player, made);
    }
    if (!journal.did(SEEN)) {
      if (lost !== '' && journal.begun) journal.restart(lost);
      journal.note('online', players.map((p) => p.callsign));
      await mission.fly({ players, clock, journal, documents: documentsOf(server) });
      if (!(await witnessed())) return false;
    }
    return await end();
  } finally {
    // (The accounts and ships of a run that failed stay for the next start of it.)
    await Promise.all(players.map((p) => p.link.close(false).catch(() => undefined)));
    clock.stop();
    journal.close();
  }

  /** The server has no room for all of them: nobody flies, and whoever was made for this start goes again. */
  async function turnedAway(player: Player, made: readonly Player[]): Promise<false> {
    journal.note(`${player.callsign} is not let in: ${player.link.stores.link.get().reason ?? 'the server is full'}`);
    journal.note(`${players.length - 1} of ${count} players are in: nobody flies (--players=<n> asks for fewer)`);
    const stay = (await Promise.allSettled(made.map((p) => p.link.close(true)))).flatMap((r) => (r.status === 'rejected' ? [(r.reason as Error).message] : []));
    for (const why of stay) journal.note(why);
    if (stay.length === 0 && made.length === players.length && !journal.begun) forget();
    return false;
  }

  /** The keys are of no use any more, and the next start is a run of its own. */
  function forget(): void {
    fs.rmSync(path.join(dir, 'keys'), { recursive: true, force: true });
    journal.finish();
  }

  async function witnessed(): Promise<boolean> {
    const witness = gameServer(base, path.join(root, 'cache'));
    const defs = await witness.definitions();
    const documents = documentsOf(witness);
    const owners = new Set(players.map((p) => p.link.accountId));
    let seen: Sighting[] = [];
    let missing: string[] = [];
    for (const end = clock.now() + SEEN_WITHIN_S; ; await clock.pause(5)) {
      const bodies = [...new Set(players.flatMap((p) => p.fleet.map((s) => s.bodyId)))];
      seen = (await look(defs, documents, bodies)).filter((s) => s.ownerIds.some((o) => o !== null && owners.has(o)));
      missing = mission.missing(players, seen);
      if (missing.length === 0 || clock.now() > end) break;
    }
    if (missing.length === 0) await journal.step(SEEN, () => Promise.resolve(seen.filter((s) => s.kind !== 'debris')));
    else journal.note(`NOT ${SEEN}`, missing);
    for (const s of seen) if (s.kind !== 'debris') say(sightingText(defs, s, { vessels: new Map(), accounts: new Map(players.map((p) => [p.link.accountId, p.callsign])), online: [] }));
    return missing.length === 0;
  }

  /** Every player goes, each for itself: one that cannot go yet keeps none of the others, and is tried again by the next start. */
  async function end(): Promise<boolean> {
    if (leaveStanding) {
      journal.finish();
      journal.note('done; everything stays where it is');
      return true;
    }
    const left = (await Promise.allSettled(players.map((p) => journal.step(gone(number.get(p)!), () => p.retire(false))))).filter((r) => r.status === 'rejected');
    if (left.length > 0) {
      journal.note(`${left.length} of ${players.length} players are not cleaned up: the same command goes on with them`);
      return false;
    }
    forget();
    journal.note('done; every ship is scrapped and every account deleted');
    return true;
  }
}

main(process.argv.slice(2)).then(
  (ok) => process.exit(ok ? 0 : 1),
  (e: unknown) => {
    console.error((e as Error).message);
    process.exit(1);
  },
);
