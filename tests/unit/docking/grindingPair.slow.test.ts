/**
 * THE GRINDING PAIR (the lead's order of 2026-12-03; `contactDue` of src/sim/island/outcomes.ts, `Island.contactTolerance`): a piece
 * of DEBRIS that grinds in a lasting contact is told when it has left the rules' debris tolerances (0.25 m and
 * 1 m/s) against what a replica predicts of it from its last outcome, not at every control tick; and once
 * more when what stands between the two has stopped changing, or when it has stayed out of contact for the
 * rules' `outcomeFollowTime`. A piloted or targeted craft keeps the reconciliation tolerances.
 *
 * THE SCENE: twelve pieces a staging sheds (apex covers, fairing panels, escape towers: 60 kg to 3.8 t) thrown
 * into a box of 7 m, in and against each other, each with up to 0.25 m/s and 0.1 rad/s of its own: a wreck that
 * grinds; the piloted capsule lying on one of them. No budget is passed: nothing is welded.
 *
 *  - THE FLIGHT DOES NOT CHANGE BY ONE BIT: the island under the debris tolerances and the same island with
 *    every piece protected by its host (no debris to the law: the law as it was) have one hash at every tick.
 *  - WHAT IS TOLD: the outcomes of the debris members and their bytes, a second at a time, under both.
 *  - A REPLICA beside the server: never further from it than the tolerance of each member while the wreck
 *    grinds (`replicaAgrees`: a debris member by the debris tolerances, the capsule by the reconciliation
 *    tolerances); and AT THE SERVER'S HASH once two pieces that ground against each other have parted and rest.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { UniverseRules } from '@/core/contracts/net';
import { Prng } from '@/core/math/hash';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { debrisOutcomeTolerance } from '@/sim/contact/tuning';
import { createIsland, decodeIsland, isStateOutcome, type AppliedOp, type Island, type IslandDeps } from '@/sim/island';
import { createLocalSession } from '@/session';
import { encodeVessel, hashBytes, structureOf, vesselClearance, type Vessel } from '@/sim/vessel';
import { flatTerrain } from '../session/fixtures';
import { loadLibrary, orbiter, PILOT, protect, replicaAgrees, setup, stepBoth, TICK0, TOLERANCE, type Setup } from '../sim-island/helpers';
import { debrisOf, EARTH_MU, LEO, shedPieces, wreckRules } from './wreckScenes';

let s: Setup;
/** The pieces a staging sheds that a weld may absorb: apex covers, fairing panels, escape towers (60 kg to 3.8 t). */
let light: Vessel[];
beforeAll(async () => {
  s = setup(await loadLibrary());
  light = shedPieces(s).filter((p) => p.mp.mass <= 5000);
});

/** Rules under which no budget welds anything; `debris`: the two debris tolerances stated (absent: the rules do not state them). */
function rulesOf(debris?: { position: number; velocity: number }): UniverseRules {
  const rules = wreckRules({ contactPairBudget: 1000 });
  if (debris) Object.assign(rules.contact, { debrisOutcomePositionTolerance: debris.position, debrisOutcomeVelocityTolerance: debris.velocity });
  return rules;
}

const PIECES = 12;
const BOX = 7;

function scene(rules: UniverseRules): { island: Island; deps: IslandDeps } {
  const deps: IslandDeps = { ...s.deps, rules };
  const island = createIsland(deps, { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
  const rng = new Prng(40_771);
  const pick = <T>(xs: readonly T[]): T => xs[Math.min(xs.length - 1, Math.floor(rng.next() * xs.length))]!;
  let last: Vessel | null = null;
  for (let k = 0; k < PIECES; k++) {
    const v = debrisOf(pick(light), `wreck-${String(k).padStart(2, '0')}`, { x: BOX * rng.next(), y: BOX * rng.next(), z: BOX * rng.next() }, { x: 0.5 * (rng.next() - 0.5), y: 0.5 * (rng.next() - 0.5), z: 0.5 * (rng.next() - 0.5) }, { x: 0.2 * (rng.next() - 0.5), y: 0.2 * (rng.next() - 0.5), z: 0 });
    v.q = quat.normalize({ x: rng.next() - 0.5, y: rng.next() - 0.5, z: rng.next() - 0.5, w: rng.next() + 0.1 });
    island.add(v);
    last = v;
  }
  // The piloted capsule, let down onto the last piece until it is 2 mm in it, a millimetre a second from it.
  const capsule = orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO, { x: last!.r.x - LEO, y: last!.r.y + 14, z: last!.r.z }, v3.add(v3.sub(last!.v, { x: 0, y: Math.sqrt(EARTH_MU / LEO), z: 0 }), { x: 0, y: -0.001, z: 0 }));
  capsule.r.y -= vesselClearance(last!, capsule) + 0.002;
  island.add(capsule, { pilot: PILOT, attended: true });
  island.recordOps = true;
  island.compactOutcomes = true;
  return { island, deps };
}

const SECONDS = 8;

interface Told {
  /** Per second: outcomes of debris members, their bytes, outcomes of the capsule. */
  debris: number[];
  bytes: number[];
  capsule: number[];
  hashes: string[];
}

/**
 * `asItWas`: every piece is PROTECTED by the host (the `protect` input: a protected piece is no debris to the law and
 * is held to the reconciliation tolerances, as every member was until this rule; nothing is welded in this scene
 * either way): the law as it was, on the same flight. (The protection is the members' state since island codec
 * version 3, so the two islands' hashes differ by it: THE FLIGHT is held by the hash of every member's vessel.)
 */
function fly(rules: UniverseRules, beside: boolean, asItWas = false): Told & { failures: string[]; farthest: number; farthestRim: number; fineAgain: number | null; due: string } {
  const { island: server, deps } = scene(rules);
  if (asItWas) for (const m of server.members) protect(server, m.vessel.id);
  const replica = beside ? decodeIsland(deps, server.encode(), { mode: 'predict' }) : null;
  const pending: AppliedOp[] = [];
  const out = { debris: [] as number[], bytes: [] as number[], capsule: [] as number[], hashes: [] as string[], failures: [] as string[], farthest: 0, farthestRim: 0, fineAgain: null as number | null, due: '' };
  for (let k = 0; k < SECONDS * 120; k++) {
    const sec = Math.floor(k / 120);
    const report = replica ? stepBoth(server, replica, pending).server : server.step();
    for (const op of report.ops) {
      if (op.body.op !== 'outcome') continue;
      if (op.vesselId === 'alpha') out.capsule[sec] = (out.capsule[sec] ?? 0) + 1;
      else {
        out.debris[sec] = (out.debris[sec] ?? 0) + 1;
        out.bytes[sec] = (out.bytes[sec] ?? 0) + op.body.member.length;
      }
    }
    out.hashes.push(server.members.map((m) => `${m.vessel.id}:${hashBytes(encodeVessel(m.vessel, { defsHash: 'flight', labels: false }))}`).join());
    if (replica) {
      // HOW FAR THE REPLICA'S COPY OF A PIECE STANDS FROM THE SERVER'S, AT EVERY TICK (between two control ticks too: a
      // piece that is due is put right at the next one): its origin, and its rim by the two attitudes.
      let far = 0;
      for (const m of server.members) {
        if (m.vessel.id === 'alpha') continue;
        const a = m.vessel;
        const b = replica.member(a.id)!.vessel;
        const turned = 2 * Math.acos(Math.min(1, Math.abs(a.q.x * b.q.x + a.q.y * b.q.y + a.q.z * b.q.z + a.q.w * b.q.w)));
        far = Math.max(far, v3.dist(a.r, b.r));
        out.farthestRim = Math.max(out.farthestRim, turned * structureOf(a).boundingRadius);
      }
      out.farthest = Math.max(out.farthest, far);
      if (server.tick % 4 === 0) {
        const wrong = replicaAgrees(server, replica);
        if (wrong !== null && out.failures.length < 3) out.failures.push(`control tick +${k}: ${wrong}`);
        // From when on every piece is within the reconciliation tolerances.
        if (far > 2 * TOLERANCE.position) out.fineAgain = null;
        else if (out.fineAgain === null) out.fineAgain = k;
      }
    }
  }
  const c = server.counters;
  out.due = `position ${c.debrisDuePosition}, velocity ${c.debrisDueVelocity}, at rest ${c.debrisDueStill}, a second after a parting ${c.debrisDueApart}`;
  for (let sec = 0; sec < SECONDS; sec++) {
    out.debris[sec] ??= 0;
    out.bytes[sec] ??= 0;
    out.capsule[sec] ??= 0;
  }
  return out;
}

describe('a piece of debris that grinds in a lasting contact is told by the debris tolerances', () => {
  it('the rules: two fields of `rules.contact`, read as every number of contact (the default document states 0.25 m, 1 m/s); a document that states them otherwise as it states them; one that does not state them, or states one negative, is refused by the name', () => {
    expect(debrisOutcomeTolerance(rulesOf())).toEqual({ position: 0.25, velocity: 1 });
    expect(debrisOutcomeTolerance(rulesOf({ position: 0.5, velocity: 0.1 }))).toEqual({ position: 0.5, velocity: 0.1 });
    expect(() => debrisOutcomeTolerance(rulesOf({ position: Number.NaN, velocity: 0.1 }))).toThrow(/debrisOutcomePositionTolerance/);
    expect(() => debrisOutcomeTolerance(rulesOf({ position: 0.25, velocity: -1 }))).toThrow(/debrisOutcomeVelocityTolerance/);
    const contact: Record<string, unknown> = { ...rulesOf().contact };
    delete contact.debrisOutcomeVelocityTolerance;
    expect(() => debrisOutcomeTolerance({ ...rulesOf(), contact: contact as unknown as UniverseRules['contact'] })).toThrow(/contact\.debrisOutcomeVelocityTolerance/);
  });

  it('what a member in contact is held to: the capsule the reconciliation tolerances, a piece of debris the debris tolerances, a piece its host protects the reconciliation tolerances', () => {
    const { island } = scene(rulesOf());
    for (let k = 0; k < 8; k++) island.step();
    expect(island.contactTolerance('alpha')).toEqual({ position: TOLERANCE.position, velocity: TOLERANCE.velocity, angle: TOLERANCE.angle });
    const piece = island.members.find((m) => m.vessel.id !== 'alpha' && island.inContact(m.vessel.id))!.vessel.id;
    const held = island.contactTolerance(piece)!;
    expect(held).toMatchObject({ position: 0.25, velocity: 1 });
    expect(held.angle).toBeGreaterThan(TOLERANCE.angle);
    protect(island, piece);
    expect(island.contactTolerance(piece)).toEqual({ position: TOLERANCE.position, velocity: TOLERANCE.velocity, angle: TOLERANCE.angle });
    expect(island.contactTolerance('nobody')).toBeNull();
  });

  it('two pieces that grind against each other, part and rest: a replica is never further than the tolerance while they touch, and AT THE SERVER\'S HASH a second after they have parted', () => {
    const deps: IslandDeps = { ...s.deps, rules: rulesOf() };
    const server = createIsland(deps, { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
    const tower = light[light.length - 1]!;
    const a = debrisOf(tower, 'wreck-a', v3.zero(), v3.zero(), { x: 0.05, y: 0, z: 0.03 });
    // (A cover that strikes the tower's side a glancing blow at 1 m/s, scrapes along it and leaves.)
    const b = debrisOf(light[0]!, 'wreck-b', { x: 30, y: 0.4, z: 0 }, { x: -1, y: 0.35, z: 0.1 }, { x: 0, y: 0.1, z: 0 });
    b.r.x -= vesselClearance(a, b) - 0.3;
    server.add(a);
    server.add(b);
    server.recordOps = true;
    server.compactOutcomes = true;
    const replica = decodeIsland(deps, server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    let touched = 0;
    let told = 0;
    let lastTouch = -1;
    let sameFrom = -1;
    for (let k = 0; k < 20 * 120; k++) {
      const report = stepBoth(server, replica, pending).server;
      told += report.ops.filter((o) => o.body.op === 'outcome').length;
      const inTouch = server.members.some((m) => server.inContact(m.vessel.id));
      if (inTouch) {
        touched++;
        lastTouch = k;
      }
      if (server.tick % 4 === 0) {
        expect(replicaAgrees(server, replica), `control tick +${k}`).toBeNull();
        if (replica.hash() !== server.hash()) sameFrom = -1;
        else if (sameFrom < 0) sameFrom = k;
      }
    }
    console.log(`two pieces that grind and part: followed through a contact for ${touched} ticks (the last at +${lastTouch}), ${told} outcomes in all; the replica at the server's hash from +${sameFrom} to the end (+${20 * 120 - 1})`);
    // They did touch, for a while, and were told far less often than at every control tick of it.
    expect(touched).toBeGreaterThan(8);
    expect(told).toBeLessThan(touched / 4);
    // Parted and at rest: one hash, from at most the follow time after the last tick they were followed, to the end.
    expect(replica.hash()).toBe(server.hash());
    expect(sameFrom).toBeGreaterThanOrEqual(0);
    expect(sameFrom).toBeLessThanOrEqual(lastTouch + 8);
    expect(server.inContact(b.id)).toBe(false);
    // A SESSION THAT IS SENT THE ISLAND WHOLE (`Island.replicaLost` of every member): it holds a member the island no
    // longer follows to the bit - NOTHING IS DUE OF IT, and nothing is written (an island's worth of whole members
    // after every entry would be).
    for (const m of server.members) server.replicaLost(m.vessel.id);
    expect(server.members.map((m) => server.outcomePending(m.vessel.id))).toEqual([false, false]);
    const quiet: AppliedOp[] = [];
    do for (const op of stepBoth(server, replica, pending).server.ops) quiet.push(op);
    while (server.tick % 4 !== 0);
    expect(quiet).toEqual([]);
    // A REPLICA THAT LOST THE LAST WORD OF THAT PIECE (`Island.outcomeLost`: a sender let an outcome go): the piece
    // has no twin to void, so it is DUE A WHOLE OUTCOME AT ONCE - never a state form against a state the replica
    // did not get, now or at its next touch.
    server.outcomeLost(b.id);
    expect(server.outcomePending(b.id)).toBe(true);
    const written: AppliedOp[] = [];
    do for (const op of stepBoth(server, replica, pending).server.ops) written.push(op);
    while (server.tick % 4 !== 0);
    expect(written.map((o) => `${o.body.op}:${o.vesselId}`)).toEqual([`outcome:${b.id}`]);
    const body = written[0]!.body;
    expect(body.op === 'outcome' && !isStateOutcome(body.member)).toBe(true);
    expect(server.outcomePending(b.id)).toBe(false);
    expect(replica.hash()).toBe(server.hash());
  });

  it('A MEMBER HELD ON THE BODY whose last word a sender did not deliver (`Island.outcomeLost`) is told whole at once: held members are told nothing for a contact, and nothing else would put a replica right', async () => {
    // A craft on its pad, held by its clamps: the island of a session of the launch scenario, taken as its bytes.
    const sim = createLocalSession(s.defs, 'lunar-direct', { terrain: flatTerrain(s.defs) });
    await sim.ready;
    const bytes = sim.island.encode();
    sim.dispose();
    const server = decodeIsland(s.deps, bytes);
    server.recordOps = true;
    server.compactOutcomes = true;
    const held = server.members.find((m) => m.vessel.hold !== null)!;
    expect(held.vessel.hold?.kind).toBe('clamps');
    const id = held.vessel.id;
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    for (let k = 0; k < 8; k++) expect(stepBoth(server, replica, pending).server.ops).toEqual([]);
    expect(replica.hash()).toBe(server.hash());
    // (A session that was sent the island whole holds it as the bytes have it: nothing is due.)
    server.replicaLost(id);
    expect(server.outcomePending(id)).toBe(false);
    server.outcomeLost(id);
    expect(server.outcomePending(id)).toBe(true);
    const written: AppliedOp[] = [];
    do for (const op of stepBoth(server, replica, pending).server.ops) written.push(op);
    while (server.tick % 4 !== 0);
    expect(written.map((o) => `${o.body.op}:${o.vesselId}`)).toEqual([`outcome:${id}`]);
    const body = written[0]!.body;
    expect(body.op === 'outcome' && !isStateOutcome(body.member)).toBe(true);
    expect(server.member(id)!.vessel.hold?.kind).toBe('clamps');
    expect(server.outcomePending(id)).toBe(false);
    expect(replica.hash()).toBe(server.hash());
  });

  it(`THE FLIGHT DOES NOT CHANGE BY ONE BIT, only when an outcome is due: ${SECONDS} s of the grinding wreck under the debris tolerances and under the law as it was have one hash at every tick; the debris is told a fraction of what it was, the capsule as before`, () => {
    const now = fly(rulesOf(), false);
    const was = fly(rulesOf(), false, true);
    expect(now.hashes).toEqual(was.hashes);
    const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
    console.log(
      `the grinding wreck (${PIECES} pieces in a box of ${BOX} m, the piloted capsule on one of them; the state form on), outcomes of the DEBRIS and their bytes, a second at a time:\n` +
        `  the law as it was (0.2 mm, 0.2 mm/s): ${was.debris.map((n, i) => `${n} (${(was.bytes[i]! / 1000).toFixed(1)} kB)`).join(', ')}\n` +
        `  the debris tolerances (0.25 m, 1 m/s): ${now.debris.map((n, i) => `${n} (${(now.bytes[i]! / 1000).toFixed(1)} kB)`).join(', ')}\n` +
        `  what its debris was due by (\`IslandCounters\`): ${now.due}\n` +
        `  the capsule's outcomes: ${was.capsule.join(', ')} as it was, ${now.capsule.join(', ')} now`,
    );
    // The scene grinds: under the law as it was the debris is told many times a second all the way.
    expect(sum(was.debris)).toBeGreaterThan(20 * SECONDS);
    // Under the debris tolerances a fraction of it (after the first second, in which every member is told for the first time).
    expect(sum(now.debris.slice(1))).toBeLessThan(sum(was.debris.slice(1)) / 5);
    expect(sum(now.bytes.slice(1))).toBeLessThan(sum(was.bytes.slice(1)) / 5);
    // The piloted craft keeps its rule: told as it was, whenever it leaves the reconciliation tolerances.
    expect(now.capsule).toEqual(was.capsule);
  });

  it('a replica beside the server is never further from it than each member\'s tolerance while the wreck grinds (the capsule by the reconciliation tolerances all the way)', () => {
    const r = fly(rulesOf(), true);
    expect(r.failures).toEqual([]);
    // It did run beyond the reconciliation tolerances (that is what is no longer told), and NEVER, AT ANY TICK, beyond the
    // position tolerance and what a control tick adds at the velocity tolerance: its origin, and its rim by its attitude.
    const d = debrisOutcomeTolerance(rulesOf());
    const bound = d.position + d.velocity * (4 / 120);
    console.log(`a replica beside the grinding wreck, at every tick of ${SECONDS} s: its copy of a piece is at most ${(r.farthest * 1000).toFixed(1)} mm from the server's by its origin and ${(r.farthestRim * 1000).toFixed(1)} mm by its rim (the position tolerance 250 mm, and ${(1000 * (bound - 0.25)).toFixed(0)} mm that a control tick adds at the velocity tolerance); every piece within the reconciliation tolerances again from ${r.fineAgain === null ? 'no tick of the flight (it grinds to the end)' : `+${r.fineAgain} ticks`} on; its debris was due by: ${r.due}`);
    expect(r.farthest).toBeGreaterThan(2 * TOLERANCE.position);
    expect(r.farthest).toBeLessThanOrEqual(bound);
    expect(r.farthestRim).toBeLessThanOrEqual(bound);
  });
});
