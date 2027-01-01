/**
 * A LOST OUTCOME AND A LOST CARRIED INPUT MOVE A LINE THE FLIGHTS HOLD AT 0 (the lead's ruling 4 of request netcode-client-17;
 * review 2's findings 4 and 10: an outcome dropped at the replica left the harness's count at 0 on the compact stream, and a
 * carried input dropped was found by nothing in the session). ONE OPERATION of the server's stream is dropped on its way into
 * the replica (`PredictingReplica.op`, after the session took it: what a sender's or a budget's fault would hand a client):
 *  - THE FIRST OUTCOME OF THE SHIP HERSELF in a seeded staging break-up (seed 1014 of the zero-reversal line; what is told of
 *    the pieces before it the replica has foreseen, and loses nothing by): without the loss nothing moves; with it, on the
 *    compact stream no stated pose finds it - THE COMPARISON's `different` MOVES (the comparison of before builder 19 read 0
 *    there: the review's "UNEXPLAINED 0 ... strict: 420"); on the stated stream the next stated pose finds it and the island is
 *    asked for (`resyncsAsked` moves, finding 10), or the comparison does;
 *  - THE SECOND CARRIED COMMAND Bob's replica hears in the two-pilot scene, the pair mated (Ann toggles her lights five times,
 *    every seventh frame): BOB's `different` MOVES (the review: 296), on both streams. (Not a command at Ann's undock: this
 *    builder's first flight dropped her RCS given at the undock's tick, and the undock's own operation put the parted craft
 *    right - nothing moved.)
 * Each line is one the flights hold at 0 (`holdComparison`, the solo flights' `faultsOfFlight`, every case's `resyncsAsked`).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { IslandOpMessage } from '@/core/contracts/net';
import { decodeIslandInput } from '@/sim/island';
import { reversalRun, runOf } from '../../net/client/harness/reversalRuns';
import { contactSettings } from '../../net/client/harness/server';
import { comparisonLine, library, profileOf, type Bot } from '../../net/client/harness/world';
import { matedPair } from './dockScene';

const COMPACT = contactSettings().compact;
let defs: DefLibrary;
beforeAll(async () => {
  defs = await library();
}, 120_000);

/** Drop the `nth` operation of `kind` that reaches the bot's replica (of those `which` takes); what was dropped, in words. */
function dropNth(bot: Bot, kind: IslandOpMessage['body']['op'], nth: number, which: (m: IslandOpMessage) => boolean = () => true): { dropped: string | null } {
  const rec = { dropped: null as string | null };
  const replica = bot.session.replica;
  const op = replica.op.bind(replica);
  let seen = 0;
  replica.op = (m: IslandOpMessage): void => {
    if (rec.dropped === null && m.body.op === kind && which(m) && ++seen === nth) {
      rec.dropped = `${kind}${m.body.op === 'input' ? ` (${JSON.stringify(decodeIslandInput(m.body.input)).slice(0, 160)})` : ''} of "${m.vesselId || 'no vessel'}" stamped ${m.tick}`;
      return;
    }
    op(m);
  };
  return rec;
}

describe(`a lost operation moves a line the flights hold at 0 (${COMPACT ? 'compact' : 'stated'} stream)`, () => {
  it("THE SHIP'S FIRST OUTCOME OF A STAGING BREAK-UP LOST ON ITS WAY INTO THE REPLICA: the comparison counts the ticks it leaves not the server's, or the stated poses find it and the island is asked for", async () => {
    // (The same flight with nothing lost: what moves below is the loss.)
    let whole: Bot | null = null;
    const clean = await reversalRun(defs, 1014, { watch: (_world, b) => void (whole = b) });
    const sound = whole as Bot | null;
    if (!sound) throw new Error('no bot');
    expect(sound.hashes.different + clean.resyncsAsked, `nothing lost: ${comparisonLine(sound)}`).toBe(0);
    let drop: { dropped: string | null } = { dropped: null };
    let bot: Bot | null = null;
    const r = await reversalRun(defs, 1014, {
      watch: (_world, b) => {
        bot = b;
        drop = dropNth(b, 'outcome', 1, (m) => m.vesselId === 'meridian-lunar');
      },
    });
    const b = bot as Bot | null;
    if (!b) throw new Error('no bot');
    const line = `seed 1014 (${r.kind} at ${r.profile}): dropped ${drop.dropped ?? 'NOTHING'}; resyncs ${r.resyncsAsked} ${JSON.stringify(r.resyncReasons.map((x) => x.slice(0, 140)))}; reversals ${r.reversals}; hashes ${comparisonLine(b)}`;
    console.log(`[lostOps] the lost outcome: ${line}`);
    expect(runOf(1014).kind, line).toBe('staging');
    expect(drop.dropped, line).not.toBeNull();
    if (COMPACT) expect(b.hashes.different, line).toBeGreaterThan(0);
    else expect(b.hashes.different + r.resyncsAsked, line).toBeGreaterThan(0);
  }, 600_000);

  it("THE SECOND CARRIED COMMAND BOB'S REPLICA HEARS LOST (Ann's lights toggled, the pair mated): Bob's comparison counts the ticks it leaves not the server's", async () => {
    const f = await matedPair(defs, 'station', ['ann', 'bob']);
    const world = f.world;
    const ann = f.bot;
    const bob = world.addBot('bob', profileOf('rtt150', 4));
    await world.seat(bob, f.vesselId);
    // (Ann's second command Bob hears carried: a toggle of her lights while the pair stays mated - nothing after it puts the
    // switch right but her next toggle, and an odd number of them is lost for good.)
    const drop = dropNth(bob, 'input', 2, (m) => m.body.op === 'input' && decodeIslandInput(m.body.input).kind === 'act');
    let turns = 0;
    let pressed = 0;
    ann.pilot = (_s, commands) => {
      if (++turns > 20 && turns % 7 === 0 && pressed < 5) {
        commands.toggleLights();
        pressed++;
      }
      return null;
    };
    await world.run(8);
    ann.pilot = () => null;
    await world.run(3);
    world.finish();
    const line = `dropped at Bob's replica ${drop.dropped ?? 'NOTHING'}; Bob: resyncs ${bob.stats.resyncsAsked} ${JSON.stringify(bob.stats.resyncReasons.map((x) => x.slice(0, 140)))}, hashes ${comparisonLine(bob)}; Ann: hashes ${comparisonLine(ann)}`;
    console.log(`[lostOps] the lost carried input: ${line}`);
    expect(drop.dropped, line).not.toBeNull();
    expect(bob.hashes.different, line).toBeGreaterThan(0);
    ann.session.dispose();
    bob.session.dispose();
  }, 600_000);
});
