/**
 * THE PRODUCT'S TWO HALVES FLOWN TOGETHER, IN PROCESS (builder 16; the lead's item 3; builder 15's miss 1): the solo flights of
 * the first acceptance row (./harness/flights.ts, the scripted mission pilot at the levers) flown by a `NetSession` against
 * THE PRODUCT'S SHARD BEHIND THE PRODUCT'S GATEWAY (./harness/shard.ts: `ShardCore` with its shared host and its own stream,
 * `Gateway` on the world's clock, every frame through the wire's codec both ways on the
 * harness's link model) - not against the harness's own server. THE HARNESS IS RIGHT ONLY WHERE IT IS THE PRODUCT: what the
 * client meets here is what it meets in the game, and every difference from the harness's server is a finding.
 *
 *   NET=1 RIG_FLIGHTS=ascent,entry,touchdown RIG_PROFILES=rtt150 NET_CONTACT=stated|compact,withhold \
 *     node tools/dev/heavy.mjs --class=cpu -- npx vitest run tests/net/client/shardRig.test.ts
 *
 * HELD, for every flight: it completes with the pilot at the levers; every settled control tick the client compared is the
 * shard's island to the bit (none differs unexplained); no reversal; the island is not asked for again. The numbers of each
 * flight (`RIG_REPORT`, a line each) are set beside the same flight on the harness's server in the hand-off.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FLIGHTS, fly, lineOf, type FlightKind } from './harness/flights';
import type { ShardRig } from './harness/shard';
import { library, PROFILE_NAMES, type ProfileName } from './harness/world';

const WANTED = (process.env['RIG_FLIGHTS'] ?? FLIGHTS.join(',')).split(',').filter((x): x is FlightKind => (FLIGHTS as readonly string[]).includes(x));
const PROFILES = (process.env['RIG_PROFILES'] ?? 'rtt150').split(',').filter((x): x is ProfileName => (PROFILE_NAMES as readonly string[]).includes(x));
const REPORT = process.env['RIG_REPORT'] ?? null;

describe(`the solo flights on the product's shard behind the product's gateway: ${WANTED.join(', ')} at ${PROFILES.join(', ')}`, () => {
  for (const flight of WANTED) {
    for (const profile of PROFILES) {
      it(`${flight} at ${profile}: completes; every settled control tick compared is the shard's island; nothing reversed, nothing asked again`, async () => {
        const defs = await library();
        let rig: Record<string, unknown> = {};
        let carried = '';
        let routesWrong = -1;
        const r = await fly(defs, flight, profile, 3, {}, 'rig', (world) => {
          const server = world.server as ShardRig;
          const inputs = world.bots[0]!.session.replica.stats.inputs;
          carried = `heard ${inputs.heard}, queued ${inputs.queued}, placed back ${inputs.placedBack}`;
          routesWrong = server.takes.routesWrong;
          rig = { said: Object.fromEntries(server.said), gateway: server.gateway?.stats ?? null, inputsTaken: server.inputsTaken, takes: server.takes, replicaInputs: { ...inputs, refusals: inputs.refusals.length }, fatal: server.fatal };
        });
        const line = lineOf(r);
        console.log(`RIG ${line}; the rig ${JSON.stringify(rig)}`);
        if (REPORT !== null) {
          mkdirSync(path.dirname(REPORT), { recursive: true });
          appendFileSync(REPORT, `${JSON.stringify({ ...r, rig })}\n`);
        }
        expect(r.completed, line).toBe(true);
        expect(r.hashesCompared, line).toBeGreaterThan(0);
        expect(r.hashesDifferent, line).toBe(0);
        expect(r.reversals, line).toBe(0);
        expect(r.resyncsAsked, line).toBe(0);
        // (A CARRIED INPUT'S ROUTE ON THE PRODUCT, protocol 11: every `input` operation the shard handed states the route its
        // island took - `ahead` against the record's tick of the island at the take, `ShardRig.takes.routesWrong`, none; the
        // replica's counts are reported. A pilot alone is carried no input of her own, so these flights carry none: the two
        // pilots are where routes are met, docking.test.)
        expect(routesWrong, line).toBe(0);
        console.log(`RIG ${flight} at ${profile}: carried inputs ${carried}`);
      }, 900_000);
    }
  }
});
