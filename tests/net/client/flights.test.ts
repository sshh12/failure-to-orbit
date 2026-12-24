/**
 * THE SOLO FLIGHTS, WHOLE, AT EVERY LATENCY PROFILE (brief `netcode-client`, the first acceptance row): the
 * scripted mission pilot over the wire flies the ascent to orbit, the entry to the water and the powered descent
 * to the lunar ground. What a flight is and what is recorded of it: ./harness/flights.ts.
 *
 * In process (no stack), and with `FLIGHT_REPORT` resumable by flight and profile:
 *
 *   NET=1 FLIGHTS=ascent,entry,touchdown FLIGHT_PROFILES=rtt0,rtt50,rtt150,rtt300,rtt150-stalls,rtt300-stalls \
 *     FLIGHT_REPORT=out/scratch/netcode-client/flights.jsonl \
 *     node tools/dev/heavy.mjs --class=cpu -- npx vitest run tests/net/client/flights.test.ts
 *
 * Every finished flight is appended to that file as one JSON line; a flight already in it is not flown again (a file of
 * its own for each state of the tree). The test prints every line and holds the row: every flight completes; without
 * stalls no correction beyond tolerance but in the second of a change between the rails and real time, and there none
 * a player could see (`TIME_CHANGE_M`); with stalls none else more than a second after a stall; no reversal, no piece
 * that rejoined, no resync asked; and (builder 8) NO SETTLED CONTROL TICK WHOSE HASH IS NOT THE SERVER'S but those
 * that differ by rule, which are counted apart (`faultsOfFlight`).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FLIGHTS, fly, lineOf, type FlightKind, type FlightResult } from './harness/flights';
import { library, PROFILE_NAMES, type ProfileName } from './harness/world';

const WANTED = (process.env['FLIGHTS'] ?? FLIGHTS.join(',')).split(',').filter((x): x is FlightKind => (FLIGHTS as readonly string[]).includes(x));
const PROFILES = (process.env['FLIGHT_PROFILES'] ?? PROFILE_NAMES.join(',')).split(',').filter((x): x is ProfileName => (PROFILE_NAMES as readonly string[]).includes(x));
const REPORT = process.env['FLIGHT_REPORT'];

function done(): Map<string, FlightResult> {
  const out = new Map<string, FlightResult>();
  if (!REPORT || !existsSync(REPORT)) return out;
  for (const line of readFileSync(REPORT, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const r = JSON.parse(line) as FlightResult;
    out.set(`${r.flight}/${r.profile}`, r);
  }
  return out;
}

/**
 * How far the own craft may be put right in the second of a change between the rails and real time, m. A ship that turns
 * while the time changes has flown on by her page's own word for as long as the server's answer took: the server put her
 * on the rails before the last of those thruster pulses, or took the first levers after a warp later than the page did.
 */
const TIME_CHANGE_M = 0.1;

/** What the row asks of a flight; empty = it holds. */
export function faultsOfFlight(r: FlightResult): string[] {
  const out: string[] = [];
  if (!r.completed) out.push(`not completed: ${r.failure}`);
  if (r.outsideStalls > 0) out.push(`${r.outsideStalls} correction(s) beyond tolerance outside the first second after a stall (largest ${(r.largestOutsideStalls * 1000).toFixed(2)} mm)`);
  if (r.largestAtTimeChange > TIME_CHANGE_M) out.push(`put right by ${(r.largestAtTimeChange * 1000).toFixed(0)} mm where the time changed`);
  if (r.reversals > 0) out.push(`${r.reversals} reversal(s): ${r.reversalKeys.join('; ')}`);
  if (r.rejoined > 0 || r.reappeared > 0) out.push(`pieces rejoined in ${r.rejoined} frame(s), ${r.reappeared} vessel(s) drawn again`);
  if (r.resyncsAsked > 0) out.push(`${r.resyncsAsked} resync(s): ${r.resyncReasons.join('; ')}`);
  // THE REPLICA IS THE SERVER'S ISLAND at every settled tick by the comparison's law (./harness/compare.ts; ruling 4 of
  // request netcode-client-17): every settled tick the server hashed is compared, the queued ones included, and a kind
  // explains a named difference, never a tick. A solo flight is contact-free: a member in contact, or an assembly merged
  // after one, is a fault here (no member of a solo flight has another to touch, and the kinds must hide nothing).
  if (r.hashesDifferent > 0) out.push(`${r.hashesDifferent} of ${r.hashesCompared} settled ticks not the server's, unexplained: ${(r.hashesFirst ?? []).join(' | ')}`);
  if ((r.hashesUnjudged ?? 0) > 0) out.push(`${r.hashesUnjudged} settled tick(s) not judged (the server's bytes no longer kept)`);
  if ((r.hashesKinds?.inContact ?? 0) > 0 || (r.hashesKinds?.afterMerge ?? 0) > 0) out.push(`${r.hashesKinds!.inContact} settled tick(s) explained by a member in contact and ${r.hashesKinds!.afterMerge} by an assembly merged after one, in a flight with nothing to touch`);
  if (r.hashesCompared < 1000) out.push(`only ${r.hashesCompared} settled ticks were compared`);
  return out;
}

describe(`the solo flights over the wire: ${WANTED.join(', ')} at ${PROFILES.join(', ')}`, () => {
  it('every flight completes with the scripted pilot at the levers; no correction beyond tolerance outside the first second after a stall or a change of time; nothing reversed', async () => {
    if (REPORT) mkdirSync(path.dirname(REPORT), { recursive: true });
    const defs = await library();
    const have = done();
    for (const flight of WANTED) {
      for (const profile of PROFILES) {
        const key = `${flight}/${profile}`;
        if (have.has(key)) continue;
        const r = await fly(defs, flight, profile);
        have.set(key, r);
        if (REPORT) appendFileSync(REPORT, `${JSON.stringify(r)}\n`);
        console.log(lineOf(r));
      }
    }
    const results = WANTED.flatMap((flight) => PROFILES.map((profile) => have.get(`${flight}/${profile}`)!));
    console.log(results.map(lineOf).join('\n'));
    const faulty = results.filter((r) => faultsOfFlight(r).length > 0);
    for (const r of faulty) console.log(`${r.flight} at ${r.profile}: ${faultsOfFlight(r).join(' | ')}`);
    expect(faulty.map((r) => `${r.flight}/${r.profile}`)).toEqual([]);
  }, 6 * 3600_000);
});
