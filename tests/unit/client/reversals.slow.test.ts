/**
 * The zero-reversal line, one flight of every kind at every latency profile (18 seeds: the slice of the
 * 1,000-run line that the package's suite runs; the line itself is tests/net/client/reversals.test.ts).
 * What a seed flies and what is asserted: tests/net/client/harness/reversalRuns.ts.
 */
import { describe, expect, it } from 'vitest';
import { faultsOf, ownCraftFaultsOf, reversalRun, runOf, type RunResult } from '../../net/client/harness/reversalRuns';
import { library } from '../../net/client/harness/world';

const FROM = Number(process.env['REVERSAL_FROM'] ?? 0);
const COUNT = Number(process.env['REVERSAL_COUNT'] ?? 18);

describe(`zero reversals: seeds ${FROM} to ${FROM + COUNT - 1}`, () => {
  const results: RunResult[] = [];
  for (let seed = FROM; seed < FROM + COUNT; seed++) {
    const { kind, profile } = runOf(seed);
    it(`seed ${seed}: ${kind} at ${profile}`, async () => {
      const r = await reversalRun(await library(), seed);
      results.push(r);
      console.log(`seed ${seed} ${kind} ${profile}: ${r.commands} commands, ${r.stageEventsShown}/${r.stageEventsServer} staging events, server outcomes ${JSON.stringify(r.serverOutcomes)}, ${r.thresholdShown} threshold events shown; ${r.corrections} corrections (max ${(r.maxCorrection * 1000).toFixed(2)} mm), ${r.retimed} re-timed, ${r.resynced} RESYNCED, ${r.enters} islandEnter, ${r.resyncsAsked} resyncs asked; reversals ${r.reversals}; ${r.wallMs} ms`);
      // (And the own craft's line of a landing and an overheat run, which is the client's on either contact stream: `ownCraftFaultsOf`.)
      expect([...faultsOf(r), ...ownCraftFaultsOf(r)], JSON.stringify(r)).toEqual([]);
    }, 120_000);
  }
});
