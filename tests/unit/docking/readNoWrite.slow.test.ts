/**
 * A READ MUST NOT CHANGE THE BYTES (builder 20's find, passed on twice; the lead's item 3 of builder 24). A vessel's
 * STRUCTURE (`structureOf`: probes, legs, the bounding radius, the base point) is a cache derived from its parts; the state
 * ordered like it between steps, `Vessel.carried` (each probe's contact, wetness and friction anchor, each buoyancy sphere's
 * wetness, each surface's wake), is state, in the vessel's bytes and its state hash. Until builder 24 a structure built for a
 * vessel that had no carried state (its part set changed since its last step, or it was never stepped) gave the vessel a
 * fresh all-free block (`linkCarried`): its bytes and its hash then depended on WHO LOOKED - a host's read-out, a placement's
 * base point, a pass's question, a test's probe - though a step from either was the same step. NOW THE STEP WRITES THE BLOCK
 * (`adoptCarried`, the integrator's first act on the structure it takes) AND A READ NEVER DOES: a structure built by a read
 * holds a fresh block of its own, which the vessel adopts when a step writes into it. AND WHAT A PART SET SAYS OF ITSELF -
 * each part's `shielded`, every docking port's state, every antenna's `deployed`, stored in the bytes - which the build also
 * made true (found by this case: the pieces a staging's wreck makes on the pad, unshielded and an antenna out, stayed as the
 * stack had them until something looked), is made true WHERE THE PART SET OR THE HOLD CHANGES (`settleStored`: a division, a
 * merge, a weld, a dock, the clamps' release, the assembly), so that the build finds it so.
 *
 * THE CASE: each scene flown twice from one start - as it is, and with EVERY MEMBER'S STRUCTURE READ (`structureOf`,
 * `vesselBaseY`) before every encode - its server and, where it has one, its island-level replica (predict, fed the server's
 * operations by `stepBoth`); at every tick the two flights' islands are the same bytes, the same island hash and the same
 * replicated hash. And at every tick an island decoded from the bytes and read whole encodes to those bytes. THE SCENES: a
 * hard fall of the scenario lander from 10 m (a craft placed by its base point, legs collapsing), lift-off from the pad and a
 * staging coming down on its pad (pieces born in the step, a parent cut at the tick's end, a replica's pieces made by the
 * operations), a crash at 10 m/s in orbit (the pieces a collision makes after the step, not stepped in it), the pile at 20 m.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { decodeIsland, type AppliedOp, type Island, type IslandDeps } from '@/sim/island';
import { structureOf, vesselBaseY } from '@/sim/vessel';
import { islandAt, loadLibrary, orbiter, PILOT, setup, stepBoth, type Setup } from '../sim-island/helpers';
import { dockUndockScene, fallScene, given, pileScene, stagingScene, type RoundTripScene } from './roundTrip';
import { approach } from './scenes';
import { EARTH_MU, LEO } from './wreckScenes';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

const TIMEOUT = 300_000;
const same = (x: Uint8Array, y: Uint8Array): boolean => x.length === y.length && x.every((b, i) => b === y[i]);

/** Every member's structure read, as a read-out, a placement or a probe reads it. */
function readAll(island: Island): void {
  for (const m of island.members) {
    structureOf(m.vessel);
    vesselBaseY(m.vessel);
  }
}

/** What differs between two islands' bytes and hashes (null: nothing), and whether the bytes decoded and read whole encode to themselves. */
function differs(plain: Island, read: Island, deps: IslandDeps, label: string): string | null {
  const x = plain.encode();
  readAll(read);
  const y = read.encode();
  if (!same(x, y)) {
    const at = x.findIndex((b, i) => b !== y[i]);
    return `${label}: the bytes differ (${x.length} | ${y.length} B, from byte ${at < 0 ? Math.min(x.length, y.length) : at}) when every member's structure was read`;
  }
  if (plain.hash() !== read.hash()) return `${label}: the island hash differs when every member's structure was read`;
  if (plain.replicatedHash() !== read.replicatedHash()) return `${label}: the replicated hash differs when every member's structure was read`;
  const decoded = decodeIsland(deps, x, { mode: plain.mode });
  try {
    readAll(decoded);
    if (!same(decoded.encode(), x)) return `${label}: the island decoded from its bytes and read whole does not encode to them`;
  } finally {
    decoded.dispose();
  }
  return null;
}

interface Pair {
  server: Island;
  replica: Island | null;
}

/** A scene's two flights (as it is; read before every encode), `ticks` ticks, with an island-level replica each when `withReplica`. */
function flyBoth(make: () => { island: Island; drive?: (island: Island, k: number) => void }, deps: IslandDeps, ticks: number, withReplica: boolean): { ticks: number; members: number; miss: string | null } {
  const flights: Pair[] = [];
  const drives: ((island: Island, k: number) => void)[] = [];
  for (let n = 0; n < 2; n++) {
    const f = make();
    if (withReplica) {
      f.island.recordOps = true;
      f.island.compactOutcomes = true;
    }
    flights.push({ server: f.island, replica: withReplica ? decodeIsland(deps, f.island.encode(), { mode: 'predict' }) : null });
    drives.push(f.drive ?? (() => {}));
  }
  const pending: AppliedOp[][] = [[], []];
  let members = 0;
  const check = (k: number): string | null => {
    const a = flights[0]!;
    const b = flights[1]!;
    return differs(a.server, b.server, deps, `tick ${k} (${a.server.tick}), the server`) ?? (a.replica && b.replica ? differs(a.replica, b.replica, deps, `tick ${k} (${a.replica.tick}), the replica`) : null);
  };
  const first = check(-1);
  if (first !== null) return { ticks: 0, members: flights[0]!.server.members.length, miss: first };
  for (let k = 0; k < ticks; k++) {
    for (let n = 0; n < 2; n++) {
      const f = flights[n]!;
      drives[n]!(f.server, k);
      if (f.replica) {
        drives[n]!(f.replica, k);
        stepBoth(f.server, f.replica, pending[n]!);
      } else f.server.step();
    }
    members = Math.max(members, flights[0]!.server.members.length);
    const miss = check(k);
    if (miss !== null) return { ticks: k + 1, members, miss };
    if (flights[0]!.server.members.length === 0) break;
  }
  return { ticks, members, miss: null };
}

/** A round-trip scene's flight as `flyBoth` takes it (its inputs given by its own `drive`). */
const fromScene = (sc: RoundTripScene): (() => { island: Island; drive?: (island: Island, k: number) => void }) => () => {
  const f = sc.flight();
  return { island: f.island, drive: f.drive ? (island, k) => void f.drive!(island, k, null) : undefined };
};

describe('a read must not change the bytes: an island read whole before every encode is the island not read', () => {
  it('a hard fall of the scenario lander from 10 m onto the Moon (a craft placed by its base point; its legs collapse)', () => {
    const sc = fallScene(s, { body: 'moon', craft: 'scenario lander', height: 10 });
    const r = flyBoth(fromScene(sc), s.deps, 6 * 120, false);
    expect(r.miss, `${r.ticks} ticks`).toBeNull();
  }, TIMEOUT);

  it('lift-off from the pad and a staging coming down on its pad (pieces born in a step, the parent cut at its end), with a replica that makes its pieces by the operations', () => {
    const sc = stagingScene(s);
    const r = flyBoth(fromScene(sc), s.deps, 8 * 120, true);
    expect(r.miss, `${r.ticks} ticks, at most ${r.members} members`).toBeNull();
    expect(r.members, 'the staging leaves pieces').toBeGreaterThan(3);
  }, TIMEOUT);

  it('a crash at 10 m/s in orbit (the pieces a collision makes after the step, not stepped in it), with a replica', () => {
    const r = flyBoth(() => ({ island: approach(s, 10, 2).island }), s.deps, 480, true);
    expect(r.miss, `${r.ticks} ticks, at most ${r.members} members`).toBeNull();
    expect(r.members, 'the crash breaks the craft').toBeGreaterThan(2);
  }, TIMEOUT);

  it('the pile at 20 m (a lander followed through the contact of another), with a replica', () => {
    const sc = pileScene(s, 20);
    const r = flyBoth(fromScene(sc), s.deps, 12 * 120, true);
    expect(r.miss, `${r.ticks} ticks`).toBeNull();
  }, TIMEOUT);

  it('a stack staged nine times in orbit (its fairing jettisoned, the escape tower and the adapter cut off: shielding changes), with a replica', () => {
    const make = (): { island: Island; drive: (island: Island, k: number) => void } => {
      const island = islandAt(s, 'earth');
      island.add(orbiter(s.defs, 'alpha', 2, EARTH_MU, LEO), { pilot: PILOT, attended: true });
      return {
        island,
        drive: (isl, k) => {
          const seat = isl.seatOf(PILOT);
          if (k % 70 === 0 && k < 9 * 70 && seat) isl.applyInput(given(isl, k, { kind: 'command', vesselId: seat.vesselId, command: { kind: 'stage' } }));
        },
      };
    };
    const r = flyBoth(make, s.deps, 9 * 70 + 60, true);
    expect(r.miss, `${r.ticks} ticks, at most ${r.members} members`).toBeNull();
    expect(r.members, 'the stagings shed pieces').toBeGreaterThan(5);
  }, TIMEOUT);

  it('a dock and an undock in low orbit (the ports\' states change with the links), with a replica', () => {
    const sc = dockUndockScene(s);
    const r = flyBoth(fromScene(sc), s.deps, 30 * 120, true);
    expect(r.miss, `${r.ticks} ticks`).toBeNull();
  }, TIMEOUT);
});
