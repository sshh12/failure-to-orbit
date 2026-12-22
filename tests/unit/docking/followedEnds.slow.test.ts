/**
 * REQUEST contact-docking-19 (builder 24): WHAT A FOLLOWED CONTACT DOES TO A MEMBER IS TOLD BY THE TIME THE ISLAND HOLDS IT TO THE
 * BIT AGAIN. The law of the log: a leg that breaks, a part destroyed, a velocity a contact changes - whatever a contact the
 * island follows (`Island.contactTolerance` non-null) does to a member that a replica cannot derive - is told when it happens or
 * at the latest when the following ends; and from the tick the island holds a member to the bit again (`contactTolerance` null)
 * a replica that was given every operation and outcome the island reported, and nothing else, IS that member to the bit.
 *
 * THE REPLICA here is the package's island-level one: `decodeIsland(..., { mode: 'predict' })` of the server's start, given the
 * server's operations at their stamps by `stepBoth` - no pose, no sender, no budget. At EVERY CONTROL TICK, for every member of
 * the server:
 *  - HELD TO THE BIT (`contactTolerance` null): its blob in the replicated form (`Island.replicatedMember`) is the replica's,
 *    EVERY LEAF OF IT. (Until request contact-docking-21 - builder 25 - one leaf was excused and counted, the server's rest
 *    count, `Vessel.restTimer`, which a predicting island did not count; it counts it now by the server's rule, and the
 *    sleep it leads to is told at its tick: tests/unit/docking/restTold.test.ts.)
 *  - FOLLOWED (`contactTolerance` non-null): the same parts and THE SAME LEGS (no copy is held within a tolerance of a vessel of
 *    another shape: a leg's collapse is the threshold outcome `jointBroken` of the step it happens in).
 * THE SCENES: the request's pile (server-persistence builder 17's scene on a bare island, roundTrip.ts `pileScene`) at 20, 22 and
 * 26 m, whose lower lander is followed through the upper one's landing on it and breaks legs while followed; every flight of
 * the hard-fall table with legs (hardFall.ts: the scenario lander and the lander at touchdown mass from every height on both
 * bodies, the client's start, and the touchdown lander's meetings sideways, on slopes, on the sea and at rest on a turning
 * body). Each flown with the whole outcomes and with the state form (`compactOutcomes`).
 *
 * WHAT THE REQUEST SAW IN THE CLIENT'S PILE IS NOT THE ISLAND'S (hand-off 29.1): the host's island reported every outcome of
 * `meridian-lunar` (the leg's `jointBroken` at its step, one at every control tick of the following), and the replica of the
 * client was not given them in time - the session's downstream budget held the member's whole outcomes as latest-wins records
 * 0.8 to 2 s, past the harness's half-second settle (request netcode-client-16). This case holds the island's half of the law.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { decodeIsland, type AppliedOp, type IslandDeps } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';
import { loadLibrary, setup, stepBoth, type Setup } from '../sim-island/helpers';
import { HEIGHTS, type CraftKind, type Drop } from './hardFall';
import { fallScene, fieldsThatDiffer, pileScene, type RoundTripScene } from './roundTrip';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

const TIMEOUT = 300_000;

/** The broken flags of every leg of a vessel, part by part (`X` broken). */
const legsOf = (v: Vessel): string =>
  v.parts
    .flatMap((p, i) => p.modules.flatMap((m) => (m.type === 'legs' ? [`${i}:${m.broken.map((b) => (b ? 'X' : '-')).join('')}`] : [])))
    .join(' ');
const brokenLegs = (v: Vessel): number => v.parts.reduce((n, p) => n + p.modules.reduce((k, m) => k + (m.type === 'legs' ? m.broken.filter((b) => b).length : 0), 0), 0);

const same = (x: Uint8Array | null, y: Uint8Array | null): boolean => x !== null && y !== null && x.length === y.length && x.every((b, i) => b === y[i]);

interface Followed {
  line: string;
  /** Member-control-ticks looked at; of them held to the bit, and followed through a contact. */
  checked: number;
  held: number;
  followed: number;
  /** Legs that broke in a step in which the island followed their member through a contact (the request's state). */
  brokenFollowed: number;
  outcomes: number;
  touchdowns: number;
  /** What breaks the law: each with its tick, member and what differs. */
  misses: string[];
}

/** The scene's server (authoritative, recording, `compact` or not) and its island-level replica, to the scene's end or bound. */
function followTheLog(sc: RoundTripScene, compact: boolean): Followed {
  const flight = sc.flight();
  const server = flight.island;
  server.recordOps = true;
  server.compactOutcomes = compact;
  // (The scene's own deps: a drop on the sea or a slope has its own terrain.)
  const deps = (server as unknown as { deps: IslandDeps }).deps;
  const replica = decodeIsland(deps, server.encode(), { mode: 'predict' });
  const pending: AppliedOp[] = [];
  const out: Followed = { line: '', checked: 0, held: 0, followed: 0, brokenFollowed: 0, outcomes: 0, touchdowns: 0, misses: [] };
  for (let k = 0; k < sc.ticks && server.members.length > 0; k++) {
    const before = new Map(server.members.map((m) => [m.vessel.id, { broken: brokenLegs(m.vessel), followed: server.inContact(m.vessel.id) }]));
    const both = stepBoth(server, replica, pending);
    for (const o of both.server.ops) if (o.body.op === 'outcome') out.outcomes++;
    out.touchdowns += both.server.events.filter((e) => e.type === 'touchdown').length;
    for (const m of server.members) {
      const was = before.get(m.vessel.id);
      if (was && (was.followed || server.inContact(m.vessel.id))) out.brokenFollowed += Math.max(0, brokenLegs(m.vessel) - was.broken);
    }
    if (server.tick % 4 !== 0) continue;
    for (const m of server.members) {
      const id = m.vessel.id;
      const r = replica.member(id);
      out.checked++;
      if (!r) {
        out.misses.push(`tick ${server.tick}: "${id}" is no member of the replica`);
        continue;
      }
      if (server.contactTolerance(id) !== null) {
        out.followed++;
        if (m.vessel.parts.length !== r.vessel.parts.length || legsOf(m.vessel) !== legsOf(r.vessel)) out.misses.push(`tick ${server.tick}: "${id}" is followed and of another shape on the replica: parts ${m.vessel.parts.length} | ${r.vessel.parts.length}, legs ${legsOf(m.vessel)} | ${legsOf(r.vessel)}`);
        continue;
      }
      out.held++;
      if (same(server.replicatedMember(id), replica.replicatedMember(id))) continue;
      const d: string[] = [];
      fieldsThatDiffer(m, r, id, d, 20);
      out.misses.push(`tick ${server.tick}: "${id}" is held to the bit and is not the replica's: ${d.join('; ') || 'an island item of its blob'}`);
    }
    if (out.misses.length >= 5) break;
    if (flight.done?.(server, k, both.server)) break;
  }
  out.line = `${sc.name} (${compact ? 'state form' : 'whole'}): ${out.checked} member-control-ticks, ${out.held} held to the bit, ${out.followed} followed; ${out.brokenFollowed} legs broken while followed; ${out.outcomes} outcomes; ${out.misses.length === 0 ? 'the law holds' : `MISSES: ${out.misses.join(' | ')}`}`;
  return out;
}

describe("the request's pile: the lower lander followed through the upper one's landing on it, its legs breaking", () => {
  for (const height of [20, 22, 26]) {
    it(`the upper lander ${height} m over the Moon: every member held to the bit is the replica's, every followed one of the same shape`, () => {
      for (const compact of [false, true]) {
        const r = followTheLog(pileScene(s, height), compact);
        expect(r.misses, r.line).toEqual([]);
        // The scene goes through the request's state: a member followed through a contact, and held to the bit after it.
        expect(r.followed, r.line).toBeGreaterThan(0);
        expect(r.held, r.line).toBeGreaterThan(r.followed);
        expect(r.outcomes, r.line).toBeGreaterThan(0);
      }
    }, TIMEOUT);
  }
  it('at 20 m legs break inside the followed contact (what the client saw on the server and not on its replica)', () => {
    for (const compact of [false, true]) {
      const r = followTheLog(pileScene(s, 20), compact);
      expect(r.misses, r.line).toEqual([]);
      expect(r.brokenFollowed, r.line).toBeGreaterThan(0);
    }
  }, TIMEOUT);
});

const LANDERS: readonly CraftKind[] = ['scenario lander', 'touchdown lander'];

/** A drop of the table under a name of its own (a meeting's `height` is no height). */
const named = (d: Drop, name: string): RoundTripScene => ({ ...fallScene(s, d), name });

for (const body of ['moon', 'earth'] as const) {
  describe(`the hard falls with legs on the ${body}: every member held to the bit is the replica's`, () => {
    for (const craft of LANDERS) {
      for (const height of HEIGHTS) {
        it(`${craft}, ${height} m`, () => {
          for (const compact of [false, true]) {
            const r = followTheLog(fallScene(s, { body, craft, height }), compact);
            expect(r.misses, r.line).toEqual([]);
            expect(r.touchdowns, r.line).toBeGreaterThan(0);
          }
        }, TIMEOUT);
      }
    }
  });
}

describe("the hard-fall table's other flights with legs: the client's start, and the touchdown lander's meetings", () => {
  const drops: [string, Drop][] = [
    ...[30, 225, 1000].map((height): [string, Drop] => [`the client's start, origin ${height} m`, { body: 'moon', craft: 'scenario lander', height, clientStart: true }]),
    ...[1, 3].flatMap((sink) => [0, 1, 3, 6, 20, 1600].map((lateral): [string, Drop] => [`sideways at the Moon's equator, ${sink} m/s down, ${lateral} m/s across`, { body: 'moon', craft: 'touchdown lander', height: 0, sink, lateral, equator: true }])),
    ...[10, 30, 45].flatMap((slopeDeg) => [2, 5].map((sink): [string, Drop] => [`a slope of ${slopeDeg} deg, ${sink} m/s`, { body: 'moon', craft: 'touchdown lander', height: 0, sink, slopeDeg }])),
    ...[3, 9].map((sink): [string, Drop] => [`the Earth's sea, ${sink} m/s down`, { body: 'earth', craft: 'touchdown lander', height: 0, sink, water: true }]),
    ['at rest on the turning Earth (0.3 m/s at the equator)', { body: 'earth', craft: 'touchdown lander', height: 0, sink: 0.3, equator: true }],
  ];
  for (const [name, d] of drops) {
    it(name, () => {
      for (const compact of [false, true]) {
        const r = followTheLog(named(d, name), compact);
        expect(r.misses, r.line).toEqual([]);
        expect(r.checked, r.line).toBeGreaterThan(0);
      }
    }, TIMEOUT);
  }
});
