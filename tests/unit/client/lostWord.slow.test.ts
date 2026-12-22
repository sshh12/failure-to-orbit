/**
 * THE DROPPED-FORM PATH, FROM THE CLIENT'S SIDE (request server-persistence-16; contact-docking's d3dced20; the
 * harness's sender since netcode-client's 86d2b000; the lead's item at the close of the fix round). When a
 * session's downstream budget lets a STATE-FORM outcome of a member go, the gateway tells the island so
 * (`replicaLost` on the link, `Island.outcomeLost` in the island: tests/net/client/harness/server.ts): the member's
 * next outcome is WHOLE, and a member the island no longer follows is due one AT ONCE. What the replica must
 * see of it: the piece steps alone a little longer and is put where the server has it - a correction of a piece,
 * never a state form applied to a base it does not hold (which it could not apply: the island would be asked for
 * again), never a reversal.
 *
 * NO SEED OF THE ZERO-REVERSAL LINE REACHES THE PATH: with the debris tolerance at 0.25 m / 1 m/s the rules' link
 * carries every wreck the line flies (`RunResult.outcomesLost` was 0 in all 704 runs of builder 9's lines on
 * f8addc9c). THE SCENE: a staging break-up flown on a link that cannot carry it - half the rules' downstream rate,
 * 3 kB a second, with no burst and no reserve (the server's restatement of its own case, server-persistence
 * builder 14): seed 171 of the line, a staging behind 300 ms. THE PRECONDITION IS ASSERTED FIRST, BY ITS COUNT:
 * members were said lost. On the stream with every pose stated there is no state form to let go, and that is
 * asserted too.
 *
 * WHAT IS HELD is the path's law (nothing the replica is sent fails to apply: no island asked for; nothing reversed;
 * no frame ahead of an outcome that is due; no threshold outcome before the server, no staging event twice, no piece
 * rejoined or vanished, no part missing). WHAT IS STATED, NOT HELD: what a link that cannot carry the wreck makes of
 * the picture beyond that law - the island's removals of pieces reach the picture more than the harness's second
 * late (frames with more parts than the server held through the second before), and a piece put back further than
 * its speed and the restated line's 0.3 s explain: the link's lateness, not the path's.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { contactFaultsOf, faultsOf, reversalRun, runOf, type RunResult } from '../../net/client/harness/reversalRuns';
import { contactSettings } from '../../net/client/harness/server';
import { library } from '../../net/client/harness/world';

const SEED = 171;
const COMPACT = contactSettings().compact;
let r: RunResult;
let sent: Record<string, number> = {};

beforeAll(async () => {
  r = await reversalRun(await library(), SEED, {
    limits: { downstreamBurstSeconds: 0, downstreamBytesPerSecond: 3000 },
    watch: (world) => () => {
      sent = Object.fromEntries(world.server.feed.entersOf('ann'));
    },
  });
}, 300_000);

describe('the dropped-form path, from the client\'s side', () => {
  it(`seed ${SEED} on a link of 3 kB a second with no burst: ${COMPACT ? 'members are said lost and told whole; the replica asks for no island, nothing is reversed, nothing is shown before the server' : 'the stream with every pose stated has no state form to let go'}`, () => {
    const line = `seed ${SEED} (${r.kind} at ${r.profile}, ${COMPACT ? 'the compact stream' : 'every pose stated'}): members said lost ${r.outcomesLost}; outcomes heard ${r.outcomeOrder?.outcomes} (${JSON.stringify(r.outcomeOrder?.forms?.all)}), overtaken by a frame ${r.outcomeOrder?.overtaken}; islands sent by reason ${JSON.stringify(sent)}; resyncs asked ${r.resyncsAsked} ${JSON.stringify(r.resyncReasons.map((x) => x.slice(0, 120)))}; RESYNCED ${r.resynced}; corrections ${r.corrections} (the largest ${r.maxCorrection.toFixed(2)} m); reversals ${r.reversals}; STATED: the line's faults ${JSON.stringify(faultsOf(r))}, the restated line ${JSON.stringify(contactFaultsOf(r))}`;
    console.log(`[lostWord] ${line}`);
    expect(runOf(SEED).kind, line).toBe('staging');
    expect(r.reversals, line).toBe(0);
    if (!COMPACT) {
      expect(r.outcomesLost, line).toBe(0);
      return;
    }
    // THE PRECONDITION: the budget let state forms go, of several members.
    expect(r.outcomesLost!, line).toBeGreaterThanOrEqual(3);
    // THE LAW, FROM THE CLIENT'S SIDE.
    expect(r.resyncsAsked, line).toBe(0);
    expect(r.outcomeOrder!.overtaken, line).toBe(0);
    expect(r.thresholdBeforeServer, line).toBe(0);
    expect(r.stageEventsTwice, line).toBe(0);
    expect(r.predictedOpen, line).toBe(0);
    expect(r.rejoined, line).toBe(0);
    expect(r.reappeared, line).toBe(0);
    expect(r.partsMissing, line).toBe(0);
  });
});
