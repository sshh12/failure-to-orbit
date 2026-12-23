/**
 * A mission of headless players on a server that runs: a local stack, or any other by the address of its page.
 *
 *   npx tsx bots/run.ts <mission> --base=<address of the page> [--players=<n>] [--run=<name>] [--leave-standing]
 *   npm run stack -- --page=dev -- npx tsx bots/run.ts dock      (inside a stack the address is the stack's)
 *
 * --run             the name of the run (default: the mission's): out/bots/<run> holds the players' keys, what is done, and
 *                   the record. The same command again goes on where a run was broken off, with the same players and ships.
 * --leave-standing  what was built stays, and so do its owners: the keys under out/bots/<run>/keys are then the only way
 *                   back into them. Without it every ship is given up and every account deleted at the end.
 *
 * When the players are done, a second client that took no part looks for the result in the public documents. Exit code 0:
 * it is there.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { dock } from './missions/dock';
import { launch } from './missions/launch';
import type { Mission } from './missions/mission';
import { documentsOf, look, sightingText, type Sighting } from './observe';
import { Player } from './player';
import { openJournal } from './record';
import { connectPlayer, wallClock } from './socket';
import { gameServer } from './world';

const MISSIONS: Record<string, Mission> = { launch, dock };
/** The documents are some seconds behind the flight, s. */
const SEEN_WITHIN_S = 120;

async function main(argv: readonly string[]): Promise<boolean> {
  const option = (name: string): string | undefined => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const id = argv.find((a) => !a.startsWith('--')) ?? '';
  const mission = MISSIONS[id];
  const base = option('base') ?? process.env.STACK_URL;
  if (!mission || !base) throw new Error(`usage: npx tsx bots/run.ts <mission> --base=<address of the page> [--players=<n>] [--run=<name>] [--leave-standing]\n${Object.entries(MISSIONS).map(([k, m]) => `  ${k}: ${m.about}`).join('\n')}`);
  const count = Number(option('players') ?? mission.players.usual);
  if (!Number.isInteger(count) || count < mission.players.least) throw new Error(`${id} takes ${mission.players.least} players or more`);
  const run = option('run') ?? id;
  if (!/^[\w-]+$/.test(run)) throw new Error('--run is a name of letters, digits, dash and underscore');
  const leaveStanding = argv.includes('--leave-standing');

  const root = path.resolve('out', 'bots');
  const dir = path.join(root, run);
  const started = performance.now();
  const say = (line: string): void => console.log(`${((performance.now() - started) / 1000).toFixed(0).padStart(5)} s  ${line}`);
  const server = gameServer(base, path.join(root, 'cache'));
  // (A local stack that is started again may have other ports. A hosted server is its address: another one would not know the keys.)
  const { hostname } = new URL(server.base);
  const where = ['127.0.0.1', 'localhost'].includes(hostname) ? 'a local stack' : server.base;
  const players: Player[] = [];
  const journal = openJournal(dir, { mission: id, server: where, players: count }, () => players.map((p) => ({ callsign: p.callsign, ships: p.fleet.map(({ craftId, vesselId, isAssembly, situation, bodyId, orbit, surface, headTick }) => ({ craftId, vesselId, isAssembly, situation, bodyId, orbit, surface, headTick })) })), say);
  const clock = wallClock();
  try {
    const family = randomBytes(3).toString('hex').slice(0, 4).toUpperCase();
    let wiped = false;
    for (let i = 0; i < count; i++) {
      const link = await connectPlayer({
        server,
        keyFile: path.join(dir, 'keys', `${i + 1}.json`),
        callsign: (attempt) => `BOT-${attempt === 0 ? family : randomBytes(2).toString('hex').toUpperCase()}-${i + 1}`,
        report: (m) => journal.note(`player ${i + 1}: ${m}`),
      });
      players.push(new Player(link, clock));
      wiped ||= link.isNew === 'unknown';
    }
    if (wiped) journal.restart('the server does not know the players of the last run');
    await Promise.all(players.map((p) => p.arrived()));
    journal.note('online', players.map((p) => p.callsign));
    await mission.fly({ players, clock, journal, documents: documentsOf(server) });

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
    journal.note(missing.length === 0 ? 'seen by a client that took no part' : 'NOT seen by a client that took no part', missing.length === 0 ? seen.filter((s) => s.kind !== 'debris') : missing);
    for (const s of seen) if (s.kind !== 'debris') say(sightingText(defs, s, { vessels: new Map(), accounts: new Map(players.map((p) => [p.link.accountId, p.callsign])), online: [] }));
    if (missing.length > 0) return false;

    await Promise.all(players.map((p) => p.retire(leaveStanding)));
    if (!leaveStanding) fs.rmSync(path.join(dir, 'keys'), { recursive: true, force: true });
    journal.finish();
    journal.note(leaveStanding ? 'done; everything stays where it is' : 'done; every ship is given up and every account deleted');
    return true;
  } finally {
    // (The accounts and ships of a run that failed stay for the next start of it.)
    await Promise.all(players.map((p) => p.link.close(false).catch(() => undefined)));
    clock.stop();
    journal.close();
  }
}

main(process.argv.slice(2)).then(
  (ok) => process.exit(ok ? 0 : 1),
  (e: unknown) => {
    console.error((e as Error).message);
    process.exit(1);
  },
);
