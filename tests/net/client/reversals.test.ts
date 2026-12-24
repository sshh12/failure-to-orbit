/**
 * THE ZERO-REVERSAL LINE (brief `netcode-client`, acceptance): 1,000 seeded runs of staging, overheating at the
 * limit and a hard landing at crash tolerance, every kind at every latency profile (a seed's kind is
 * `seed mod 3`, its profile `floor(seed / 3) mod 6`: 55 or 56 runs of each of the 18 combinations). What a
 * seed flies and what is asserted: ./harness/reversalRuns.ts.
 *
 * It runs in process (no stack), and with `REVERSAL_REPORT` resumable by seed range:
 *
 *   NET=1 REVERSAL_FROM=0 REVERSAL_COUNT=1000 REVERSAL_REPORT=out/scratch/netcode-client/reversals.jsonl \
 *     node tools/dev/heavy.mjs --class=cpu -- npx vitest run tests/net/client/reversals.test.ts
 *
 * Every finished run is appended to that file as one JSON line; seeds already in it are not flown again, so a run that
 * was cut off goes on where it stopped (a file of its own for each state of the tree). The test fails on any run with a fault and
 * prints the table of the whole report (runs, faults, corrections and their sizes per kind and profile).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { contactFaultsOf, contactMissesOf, crashTableOf, faultsOf as lineFaultsOf, ownCraftFaultsOf, reversalRun, type RunResult } from './harness/reversalRuns';
import { contactSettings } from './harness/server';
import { library, PROFILE_NAMES } from './harness/world';

/**
 * THE LINE OF A CONTACT'S CORRECTIONS, as the lead restated it (`ContactBound`): outside a stall's second the
 * pilot's own craft is put back by no more than half a metre, its own break is shown within two frames of the
 * picture reaching its tick, and a piece is put back by no more than the larger of 5 m and its speed x 0.3 s.
 * WHAT IS HELD PER STREAM (`contactSettings().compact`: the harness's default once the servers have it, or
 * `NET_CONTACT=compact,withhold`):
 *   - ON BOTH STREAMS: the own craft's line in every landing and overheat run (`ownCraftFaultsOf`: it is the
 *     client's alone since the picture stands before a foreseen outcome, review 1 finding 2);
 *   - ON THE COMPACT STREAM: the whole line in every run, the staging runs with it (`contactFaultsOf`);
 *   - ON THE STREAM WITH EVERY POSE STATED the staging runs' line is printed and not held: there a break-up
 *     asks for its island, which is the known fault of that stream.
 * No miss has a name any more: every one is a fault (./harness/reversalRuns.ts, `contactFaultsOf`).
 */
const HOLD_CONTACT = contactSettings().compact;
const faultsOf = (r: RunResult): string[] => [...lineFaultsOf(r), ...(HOLD_CONTACT ? contactFaultsOf(r) : ownCraftFaultsOf(r))];

const FROM = Number(process.env['REVERSAL_FROM'] ?? 0);
const COUNT = Number(process.env['REVERSAL_COUNT'] ?? 1000);
const REPORT = process.env['REVERSAL_REPORT'];

function done(): Map<number, RunResult> {
  const out = new Map<number, RunResult>();
  if (!REPORT || !existsSync(REPORT)) return out;
  for (const line of readFileSync(REPORT, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const r = JSON.parse(line) as RunResult;
    out.set(r.seed, r);
  }
  return out;
}

export function tableOf(results: readonly RunResult[]): string {
  const rows: string[] = ['kind      profile         runs  faults  reversals  commands  re-timed  corrections  largest m  median mm  RESYNCED  resyncs  server outcomes'];
  for (const kind of ['staging', 'overheat', 'landing'] as const) {
    for (const profile of PROFILE_NAMES) {
      const rs = results.filter((r) => r.kind === kind && r.profile === profile);
      if (rs.length === 0) continue;
      const sum = (f: (r: RunResult) => number): number => rs.reduce((a, r) => a + f(r), 0);
      const sizes = rs.map((r) => r.maxCorrection).sort((a, b) => a - b);
      const outcomes = sum((r) => Object.values(r.serverOutcomes).reduce((a, n) => a + n, 0));
      rows.push(
        `${kind.padEnd(9)} ${profile.padEnd(14)} ${String(rs.length).padStart(5)} ${String(rs.filter((r) => faultsOf(r).length > 0).length).padStart(7)} ${String(sum((r) => r.reversals)).padStart(10)} ${String(sum((r) => r.commands)).padStart(9)} ${String(sum((r) => r.retimed)).padStart(9)} ${String(sum((r) => r.corrections)).padStart(12)} ${sizes[sizes.length - 1]!.toFixed(3).padStart(10)} ${(sizes[Math.floor(sizes.length / 2)]! * 1000).toFixed(2).padStart(10)} ${String(sum((r) => r.resynced)).padStart(9)} ${String(sum((r) => r.resyncsAsked)).padStart(8)}  ${outcomes}`,
      );
    }
  }
  return rows.join('\n');
}

/**
 * THE RESYNCS AND THE STREAM'S ORDER PER KIND OF RUN (builder 7; the line of the cures for vessel contact is 0
 * resyncs in the staging runs): the runs that asked for their island again, the resyncs asked, and of the runs
 * that counted it (`RunResult.outcomeOrder`) the outcomes heard and those a frame had overtaken.
 */
export function orderOf(results: readonly RunResult[]): string {
  const rows: string[] = [];
  for (const kind of ['staging', 'overheat', 'landing'] as const) {
    const rs = results.filter((r) => r.kind === kind);
    if (rs.length === 0) continue;
    const counted = rs.filter((r) => r.outcomeOrder !== undefined);
    const sum = (list: readonly RunResult[], f: (r: RunResult) => number): number => list.reduce((a, r) => a + f(r), 0);
    const formed = counted.filter((r) => r.outcomeOrder!.forms !== undefined);
    const forms = (pick: 'all' | 'firstSecond'): string => {
      const f = (k: 'whole' | 'wholeBytes' | 'state' | 'stateBytes'): number => sum(formed, (r) => r.outcomeOrder!.forms![pick][k]);
      return `${f('whole')} whole members (${f('wholeBytes')} B) and ${f('state')} state forms (${f('stateBytes')} B)`;
    };
    const crashed = rs.filter((r) => r.crash);
    // THE RESTATED LINE OF A CONTACT'S CORRECTIONS (`ContactBound`): the runs that miss it, by what, and the largest piece move beside its bound.
    const bounded = rs.filter((r) => r.contact !== undefined);
    const missing = bounded.filter((r) => contactMissesOf(r).length > 0);
    const worst = bounded.map((r) => r.contact!.worst).filter((w) => w !== null).sort((a, b) => b!.size - a!.size)[0] ?? null;
    const restated =
      bounded.length === 0
        ? ''
        : `; THE RESTATED LINE (outside a stall's second: the own craft within half a metre, a piece within the larger of 5 m and its speed x 0.3 s) in ${bounded.length} runs: ${missing.length} miss it` +
          ` (the own craft put back whole in ${bounded.filter((r) => r.contact!.ownBeyond > 0).length}, the largest ${Math.max(0, ...bounded.map((r) => r.contact!.ownLargest)).toFixed(2)} m; its own break shown more than two frames late in ${bounded.filter((r) => r.contact!.ownBreaksLate > 0).length}, by up to ${Math.max(0, ...bounded.map((r) => r.contact!.ownBreakLateTicks))} ticks; a piece in ${bounded.filter((r) => r.contact!.pieceBeyond > 0).length})` +
          `; pieces that broke in a correction ${sum(bounded, (r) => r.contact!.pieceBreaks.moves)} (stated, not held: the largest ${Math.max(0, ...bounded.map((r) => r.contact!.pieceBreaks.largest)).toFixed(2)} m, up to ${Math.max(0, ...bounded.map((r) => r.contact!.pieceBreaks.lateTicks))} ticks late)` +
          (worst ? `; the largest piece move ${worst.size.toFixed(2)} m against a bound of ${worst.bound.toFixed(2)} m (its speed changed by ${worst.speed.toFixed(1)} m/s, the picture ${worst.lateTicks} ticks past the stamp)` : '') +
          `; inside a stall's second ${sum(bounded, (r) => r.contact!.inStall.moves)} moves, the own craft up to ${Math.max(0, ...bounded.map((r) => r.contact!.inStall.ownLargest)).toFixed(2)} m, a piece up to ${Math.max(0, ...bounded.map((r) => r.contact!.inStall.pieceLargest)).toFixed(2)} m`;
    rows.push(
      `${kind}: ${rs.length} runs, ${rs.filter((r) => r.resyncsAsked > 0).length} asked for their island again (${sum(rs, (r) => r.resyncsAsked)} resyncs, ${sum(rs, (r) => r.enters)} islands entered, ${sum(rs, (r) => r.resynced)} RESYNCED); ` +
        `the stream's order in ${counted.length} of them: ${sum(counted, (r) => r.outcomeOrder!.outcomes)} outcomes heard, ${sum(counted, (r) => r.outcomeOrder!.overtaken)} after a frame of their own tick or a later one had stated their member (in ${counted.filter((r) => r.outcomeOrder!.overtaken > 0).length} runs; by up to ${Math.max(0, ...counted.map((r) => r.outcomeOrder!.overtakenByTicks))} ticks)` +
        (formed.length > 0 ? `; the outcomes by form: ${forms('all')}, of them stamped within a second of a run's first ${forms('firstSecond')}` : '') +
        `; a piece put back by more than 5 m in ${crashed.filter((r) => r.crash!.above5 > 0).length} runs (${sum(crashed, (r) => r.crash!.above5)} corrections, the largest ${Math.max(0, ...crashed.map((r) => r.crash!.largest)).toFixed(2)} m; the pilot's own craft ${Math.max(0, ...crashed.map((r) => r.crash!.ownLargest)).toFixed(2)} m)` +
        restated,
    );
  }
  return rows.join('\n');
}

describe(`the zero-reversal line: seeds ${FROM} to ${FROM + COUNT - 1}`, () => {
  it('every seeded run is free of reversals, of rejoined pieces, of a staging event shown twice and of a threshold outcome shown before the server made it', async () => {
    if (REPORT) mkdirSync(path.dirname(REPORT), { recursive: true });
    const defs = await library();
    const have = done();
    for (let seed = FROM; seed < FROM + COUNT; seed++) {
      if (have.has(seed)) continue;
      const r = await reversalRun(defs, seed);
      have.set(seed, r);
      if (REPORT) appendFileSync(REPORT, `${JSON.stringify(r)}\n`);
    }
    const results = [...have.values()].filter((r) => r.seed >= FROM && r.seed < FROM + COUNT).sort((a, b) => a.seed - b.seed);
    const faulty = results.filter((r) => faultsOf(r).length > 0);
    console.log(`${results.length} runs (seeds ${FROM} to ${FROM + COUNT - 1}), ${faulty.length} with a fault\n${tableOf(results)}`);
    console.log(`THE RESYNCS AND THE STREAM'S ORDER PER KIND OF RUN\n${orderOf(results)}`);
    console.log(`THE RESTATED LINE IS ${HOLD_CONTACT ? 'HELD IN EVERY RUN (the compact stream)' : "HELD FOR THE OWN CRAFT IN THE LANDING AND OVERHEAT RUNS; the staging runs' is printed, not held (the stream with every pose stated)"}; runs that miss it anywhere: ${results.filter((r) => contactMissesOf(r).length > 0).map((r) => r.seed).join(', ') || 'none'}`);
    console.log(`WHAT A PLAYER SAW OF THE CRASHES (runs flown since the picture is recorded: ${results.filter((r) => r.crash !== undefined).length})\n${crashTableOf(results)}`);
    for (const r of faulty.slice(0, 20)) console.log(`seed ${r.seed} (${r.kind}, ${r.profile}): ${faultsOf(r).join(' | ')}`);
    expect(faulty.map((r) => r.seed)).toEqual([]);
    expect(results.length).toBe(COUNT);
  }, 6 * 3600_000);
});
