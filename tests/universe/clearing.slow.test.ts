/**
 * U5 ON REAL ISLANDS: THE PRODUCER OF THE CLEARING EFFECT (request universe-directory-1; hand-off, section 4).
 * A vessel that becomes solid inside another one of a flown island: the directory decides the pair, which of
 * the two arrived later, the acceleration and the tick (`claims.beginClearing`), and `UniverseHost` carries the
 * decision to the island in its `clearing` case. What this file fixes is that hand-over, exactly as it stands:
 * the island has the pair from the same tick the copy is in it (never a step of contact between the two), the
 * journal holds a row a replay applies, the pilot is told, the end comes as a second effect (clear, or the later
 * arrival recovered after `claim.clearingTimeout`). What the island is NOT handed today is in the last
 * assertions of the first test: the later arrival and the acceleration (nothing pushes; contact-docking's
 * stamped input replaces the `setClearing` call and carries both).
 */
import { describe, expect, it } from 'vitest';
import type { JournalRow } from '@/core/contracts/universe';
import { v3, type Vec3 } from '@/core/math/vec3';
import { canonicalPoseOp, isCanonicalPoseOp } from '@/net';
import { HandleTableIn, HandleTableOut } from '@/net/codec/handles';
import { replayJournal, rowRadius } from '@/universe/host';
import { shipsOf, type HostMessages } from '@/universe/messages';
import { DIRECTORY_ACCOUNT, type Effect } from '@/universe/records';
import { orbiter } from '../unit/sim-island/helpers';
import { aboutBody, TPS } from './fixtures';
import { structureOf } from '@/sim/vessel';
import { CAPSULE, FERRY, hostRig, type HostRig } from './hostRig';
import { messagesOver } from './portRig';
import { rule } from './mutation';
import { Replica, ServerHashes, flyControlTicks, overTheWire, sameIsland } from './replica';

type Clearing = Extract<Effect, { kind: 'clearing' }>;

/**
 * `intruder` (another owner's, unattended) is entered NOW with its head at `head`, `gap` x the victim's radius
 * from where the victim's coast puts it at that tick, with `dv`: it becomes solid inside the victim when the
 * victim's clock reaches that tick. CALLED IN THE INSTANT THE VICTIM WAS ENTERED, the two commits cannot be
 * ordered, and the piloted ship is the later arrival by the tie-break (`claims.laterArrival`, rule 2: the
 * lead's decision on the second review's finding N2). These tests are about what happens to a PILOTED later
 * arrival; a later arrival whose owner is away is the last describe of this file.
 */
function enterIntruder(rg: HostRig, head: number, gap: number, dv: Vec3): void {
  const row = rg.u.vessel('victim')!;
  const at = aboutBody(rg, row, head)!;
  const vessel = orbiter(rg.defs, 'intruder', CAPSULE, rg.mu, rg.leo);
  vessel.r = { x: at.r.x + gap * row.radius, y: at.r.y, z: at.r.z };
  vessel.v = v3.add(at.v, dv);
  for (const c of vessel.crafts) c.ownerId = 'ivy';
  rg.u.account('ivy');
  rg.host.enter(vessel, rg.earth, head);
  expect(rg.u.vessel('intruder')!.committedUpMs).toBe(row.committedUpMs);
}

/** A pilot flying `victim` for a second, then `intruder` (another owner's, unattended) appearing `gap` x its radius away with `dv`. */
async function appear(gap: number, dv: Vec3): Promise<{ rg: HostRig; feed: HostMessages; islandId: string; radius: number; checkpoint: { bytes: Uint8Array; journalIndex: number; tick: number } }> {
  const rg = await hostRig(undefined, { padDuties: false });
  const feed = messagesOver(rg.host, rg.u);
  rg.ship('victim', 'vic');
  // (Its head one control tick after the second the pilot flies first: it appears at the first control tick after `appear` returns.)
  enterIntruder(rg, rg.u.liveTick() + TPS + 4, gap, dv);
  const islandId = rg.seat('vic', 'victim').islandId;
  rg.run(1);
  const row = rg.u.vessel('victim')!;
  // (The victim coasts alone: its island rests where its last landing left it, and its row holds its conic from
  // there. Its pilot touches a switch: the island stands at the live tick.)
  expect(row.headTick).toBeLessThanOrEqual(rg.u.liveTick());
  rg.host.input('vic', { kind: 'command', vesselId: 'victim', command: { kind: 'lights' } });
  const now = rg.u.liveTick();
  expect(rg.host.islands.get(islandId)!.island.tick).toBe(now);
  const radius = row.radius;
  // The intruder becomes solid for the live clock at the next control tick, overlapping the victim (a ship parked ahead whose head the clock reaches: U5's appearances).
  expect(rg.u.vessel('intruder')!.headTick).toBe(now + 4);
  expect(rg.host.islands.get(islandId)!.island.member('intruder')).toBeNull();
  const checkpoint = rg.host.checkpoint(islandId)!;
  feed.take('vic');
  return { rg, feed, islandId, radius, checkpoint };
}

const clearings = (rg: HostRig): Clearing[] => rg.seen.filter((e): e is Clearing => e.kind === 'clearing');
type Relocation = Extract<Effect, { kind: 'relocate' }>;
const relocations = (rg: HostRig): Relocation[] => rg.seen.filter((e): e is Relocation => e.kind === 'relocate');
/** The island's `clearing` inputs in its journal ('input' rows since island codec version 6, request universe-directory-41). */
const clearingRows = (rg: HostRig, islandId: string): JournalRow[] => rg.journal(islandId).filter((r) => r.kind === 'input' && (r.input as { kind: string }).kind === 'clearing');
const told = (feed: HostMessages): { vesselId: string; otherVesselId: string; active: boolean }[] =>
  feed
    .take('vic')
    .flatMap((m) => (m.type === 'event' && m.event.type === 'rangeClearing' ? [{ vesselId: m.event.vesselId, otherVesselId: m.event.otherVesselId, active: m.event.active }] : []));

describe('U5 on real islands: the clearing effect and what the host hands the island', () => {
  rule(['U5.pair', 'U5.recover', 'U5.relocate'], 'a vessel that becomes solid inside a flown one: the effect names the island, the pair, the later arrival (THE FLOWN ONE: the two were committed in one instant, and the tie goes to the ship with its pilot aboard), the acceleration and the tick; the island has the pair from the tick the copy is in it; the journal row replays; after 30 s without clearance the later arrival is MOVED TO CLEARANCE by a journaled pose correction (lead decision D-U5): its idle pilot keeps the ship, the parked ship is as it was, and a replay of the journal is the island', async () => {
    const { rg, feed, islandId, radius, checkpoint } = await appear(1.2, v3.zero());
    const c = rg.u.rules.claim;
    const island = rg.host.islands.get(islandId)!.island;
    const from = rg.u.liveTick();
    rg.run(0.5);
    // THE EFFECT: one pair, begun at the first control tick after the appearance.
    const on = clearings(rg);
    expect(on).toHaveLength(1);
    const e = on[0]!;
    expect(e).toMatchObject({ kind: 'clearing', islandId, a: 'intruder', b: 'victim', later: 'victim', on: true });
    expect(e.tick).toBeGreaterThan(from);
    expect(e.tick).toBeLessThanOrEqual(from + 8);
    expect(e.tick % 4).toBe(0);
    // THE ISLAND: the copy is a member, and the pair has been off since that tick: the two overlap and no step resolved a contact between them.
    expect(island.members.map((m) => m.vessel.id).sort()).toEqual(['intruder', 'victim']);
    expect(island.clearingPairs).toEqual([{ a: 'intruder', b: 'victim', sinceTick: e.tick }]);
    const gapNow = (): number => v3.len(v3.sub(island.member('intruder')!.vessel.r, island.member('victim')!.vessel.r));
    const closing = (): number => v3.len(v3.sub(island.member('intruder')!.vessel.v, island.member('victim')!.vessel.v));
    expect(gapNow()).toBeLessThan(2 * radius);
    // The acceleration: sized to cover the way to clearance (Ra + Rb + 5 m, from where the two stand) in 15 s from rest, under the cap.
    const need = 2 * radius + c.materialiseClearance - gapNow();
    expect(need).toBeGreaterThan(c.materialiseClearance);
    expect(e.accel).toBeCloseTo((2 * need) / (c.clearingTime * c.clearingTime), 4);
    expect(e.accel).toBeLessThan(c.clearingAccelMax);
    expect(island.member('victim')!.vessel.contact.anyContact).toBe(false);
    expect(island.member('intruder')!.vessel.contact.anyContact).toBe(false);
    expect(rg.events.filter((ev) => ev.type === 'partDestroyed' || ev.type === 'collision')).toEqual([]);
    // THE JOURNAL: one ISLAND INPUT of kind `clearing` at the island's tick (island codec version 6, request
    // universe-directory-41: an 'input' row, no row of kind 'clearing'), which is all the island is handed today: the pair,
    // on or off, and since when. NOT the later arrival and NOT the acceleration (request universe-directory-1).
    const rows = clearingRows(rg, islandId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tick).toBe(e.tick);
    expect(rows[0]!.input).toMatchObject({ kind: 'clearing', a: 'intruder', b: 'victim', on: true, sinceTick: e.tick, tick: e.tick, accountId: DIRECTORY_ACCOUNT });
    expect(rg.journal(islandId).filter((r) => r.kind === 'clearing'), 'no row of the old kind').toEqual([]);
    // THE PILOT is told, about the other vessel; the notice of the same decision is in the effects.
    expect(told(feed)).toEqual([{ vesselId: 'victim', otherVesselId: 'intruder', active: true }]);
    expect(rg.seen.some((x) => x.kind === 'notice' && x.text === 'RANGE: CLEARING' && x.accountIds.includes('vic'))).toBe(true);
    // A replay of the journal from the checkpoint before the appearance is the island: the copy, the pair, the hash.
    const replayed = replayJournal(rg.host.islandDeps, checkpoint.bytes, rg.host.journalOf(islandId, checkpoint.journalIndex));
    expect(replayed.tick).toBe(island.tick);
    expect(replayed.clearingPairs).toEqual(island.clearingPairs);
    expect(replayed.hash()).toBe(island.hash());
    // A JOURNAL OF BEFORE (request universe-directory-41 (c)): the same rows with the pair as the old row of kind
    // 'clearing' (stored journals hold them) replay to the same island - the island's thin sender is the input.
    const old = rg.host.journalOf(islandId, checkpoint.journalIndex).map((r): JournalRow => {
      const i = r.input as { kind?: string; a?: string; b?: string; on?: boolean; sinceTick?: number } | null;
      return r.kind === 'input' && i?.kind === 'clearing' ? { ...r, kind: 'clearing', input: { a: i.a!, b: i.b!, on: i.on!, sinceTick: i.sinceTick! } } : r;
    });
    expect(old.filter((r) => r.kind === 'clearing')).toHaveLength(1);
    expect(replayJournal(rg.host.islandDeps, checkpoint.bytes, old).hash(), 'the old rows replayed').toBe(island.hash());
    // NOTHING PUSHES (the island has no input for the acceleration): the two stay where they are, the later one at rest beside the other.
    rg.run(c.clearingTimeout - 2);
    expect(closing()).toBeLessThan(0.01);
    expect(gapNow()).toBeLessThan(2 * radius);
    expect(clearings(rg)).toHaveLength(1);
    expect(rg.u.vessels.has('victim')).toBe(true);
    const parkedHead = rg.u.vessel('intruder')!.headTick;
    // THE TIMEOUT (lead decision D-U5): 30 s of the island after the pair began the later arrival is MOVED TO
    // CLEARANCE: the pair ends (a second effect) and the `relocate` effect is applied to the island as a pose
    // correction at that tick. THE LATER ARRIVAL IS THE FLOWN SHIP: its pilot, who did nothing in the 30 s, keeps
    // it; the ship whose owner is away is exactly as it was.
    feed.take('vic');
    const gapBefore = gapNow();
    const parkedOffset = (): Vec3 => v3.sub(island.stateOf('intruder')!.r, aboutBody(rg, rg.u.vessel('intruder')!, island.tick)!.r);
    const offsetBefore = parkedOffset();
    rg.run(3);
    const all = clearings(rg);
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({ islandId, a: 'intruder', b: 'victim', later: 'victim', on: false, accel: 0 });
    expect(all[1]!.tick - e.tick).toBeGreaterThanOrEqual(c.clearingTimeout * TPS);
    expect(all[1]!.tick - e.tick).toBeLessThanOrEqual(c.clearingTimeout * TPS + 8);
    const moves = relocations(rg);
    expect(moves).toEqual([expect.objectContaining({ islandId, vesselId: 'victim', awayFrom: 'intruder', tick: all[1]!.tick })]);
    expect(rg.fates).toEqual([]);
    expect(rg.u.vessels.has('victim')).toBe(true);
    expect(rg.u.pilots.get('vic')).toMatchObject({ vesselId: 'victim' });
    expect(island.member('victim')!.pilot).toBe('vic');
    // In the island: the two are Ra + Rb + jumpArrivalClearance apart (to what 3 s of coasting change of it) and at rest against each other.
    const clearance = 2 * radius + rg.u.rules.time.jumpArrivalClearance;
    expect(Math.abs(gapNow() - clearance)).toBeLessThan(0.05);
    expect(Math.abs(moves[0]!.distance - (clearance - gapBefore))).toBeLessThan(0.5);
    expect(closing()).toBeLessThan(0.01);
    expect(island.clearingPairs).toEqual([]);
    // The journal: ONE row of kind `pose` at the tick of the timeout, after the row that ended the pair.
    const poses = rg.journal(islandId).filter((r) => r.kind === 'pose');
    expect(poses).toHaveLength(1);
    expect(poses[0]!.tick).toBe(all[1]!.tick);
    expect(poses[0]!.input).toMatchObject({ vesselId: 'victim' });
    expect(clearingRows(rg, islandId).map((r) => (r.input as { on: boolean }).on)).toEqual([true, false]);
    // The pilot is told that the pair ended and how far the range moved him.
    const after = feed.take('vic');
    expect(after.some((m) => m.type === 'event' && m.event.type === 'rangeClearing' && !m.event.active)).toBe(true);
    expect(rg.seen.filter((x) => x.kind === 'notice' && x.notice === 'range' && x.accountIds.includes('vic')).map((x) => (x as { text: string }).text)).toEqual([`RANGE: moved ${Math.round(moves[0]!.distance)} m to clear another craft`]);
    // The parked ship: where it was, its head where it was parked, its owner's.
    // (The row is the centre of mass on its parked coast; the member's origin stands off it as it did before.)
    expect(v3.len(v3.sub(parkedOffset(), offsetBefore))).toBeLessThan(1e-2);
    expect(rg.u.vessels.get('intruder')).toMatchObject({ status: 'passive', headTick: parkedHead });
    expect(rg.u.vessels.get('intruder')!.crafts.map((x) => x.ownerId)).toEqual(['ivy']);
    // A REPLAY of the journal from the checkpoint before the appearance makes the same move: the same island, to the hash.
    const again = replayJournal(rg.host.islandDeps, checkpoint.bytes, rg.host.journalOf(islandId, checkpoint.journalIndex));
    expect(again.tick).toBe(island.tick);
    expect(again.hash()).toBe(island.hash());
    expect(v3.len(v3.sub(again.member('victim')!.vessel.r, island.member('victim')!.vessel.r))).toBe(0);
    // The directory's rows have the two where the island has them: no pair opens again.
    rg.run(5);
    expect(clearings(rg)).toHaveLength(2);
    expect(rg.u.separation(rg.u.vessel('victim')!, rg.u.vessel('intruder')!, rg.u.islands.get(islandId)!.tick)!.distance).toBeGreaterThan(clearance - 0.1);
  }, 120_000);

  rule(['U5.clear'], 'a pair that drifts clear ends when the two have first been Ra + Rb + 5 m apart: the effect with on false, the pair gone from the island, the vessel kept, and contact between the two is live again', async () => {
    // The intruder appears overlapping and moving away at 1 m/s.
    const { rg, islandId, radius } = await appear(1.2, { x: 1, y: 0, z: 0 });
    const c = rg.u.rules.claim;
    const island = rg.host.islands.get(islandId)!.island;
    rg.run(0.5);
    const begun = clearings(rg);
    expect(begun).toHaveLength(1);
    expect(begun[0]).toMatchObject({ a: 'intruder', b: 'victim', later: 'victim', on: true });
    expect(island.clearingPairs).toHaveLength(1);
    const clearance = 2 * radius + c.materialiseClearance;
    const gapNow = (): number => v3.len(v3.sub(island.member('intruder')!.vessel.r, island.member('victim')!.vessel.r));
    expect(gapNow()).toBeLessThan(clearance - 3);
    // The island's tick at which the two are first that far apart, as the island has them.
    let clearTick: number | null = null;
    for (let k = 0; k < 200 && clearings(rg).length < 2; k++) {
      rg.run(0.1);
      if (clearTick === null && gapNow() >= clearance) clearTick = island.tick;
    }
    const all = clearings(rg);
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({ islandId, a: 'intruder', b: 'victim', later: 'victim', on: false, accel: 0 });
    // It ended at the first report at which the two were that far apart: not before, and within the slice in which the island saw it.
    expect(clearTick).not.toBeNull();
    expect(all[1]!.tick).toBeGreaterThan(clearTick! - 0.1 * TPS);
    expect(all[1]!.tick).toBeLessThanOrEqual(clearTick!);
    expect((all[1]!.tick - begun[0]!.tick) / TPS).toBeGreaterThan(3);
    expect(island.clearingPairs).toEqual([]);
    expect(clearingRows(rg, islandId).map((r) => (r.input as { on: boolean }).on)).toEqual([true, false]);
    // The vessel is kept (a copy in the island, its row in the directory) and nothing was removed.
    expect(rg.u.vessels.has('intruder')).toBe(true);
    expect(island.member('intruder')).not.toBeNull();
    expect(rg.fates).toEqual([]);
    // It drifted through the other one untouched: its speed relative to the victim is the 1 m/s it appeared with.
    const rel = v3.len(v3.sub(island.member('intruder')!.vessel.v, island.member('victim')!.vessel.v));
    expect(rel).toBeGreaterThan(0.99);
    expect(rel).toBeLessThan(1.01);
  }, 120_000);

  // FOUND BY THE SECOND LANE OF THE FUZZER (seed 129: "the directory has the U5 pair and the island has contact
  // on"). A fence (U4) releases the island's copies; the island lets them go and admits them again at its next
  // control tick. The directory still had the pair and told nobody: the copy came back INSIDE the other vessel
  // with contact live between the two.
  rule('U5.pair', 'a U5 pair survives a fence of its island: the copy comes back into the island with contact off for the pair, and the 30 s of U5 count from the tick the pair began at, not from the fence', async () => {
    const { rg, islandId } = await appear(1.2, v3.zero());
    const c = rg.u.rules.claim;
    const island = rg.host.islands.get(islandId)!.island;
    rg.run(0.5);
    const begun = clearings(rg)[0]!;
    expect(begun).toMatchObject({ a: 'intruder', b: 'victim', later: 'victim', on: true });
    expect(island.clearingPairs).toEqual([{ a: 'intruder', b: 'victim', sinceTick: begun.tick }]);
    rg.run(5);
    // The fence: the island's epoch moves on and its copies are released.
    const epoch = rg.u.islands.get(islandId)!.epoch;
    expect(rg.u.fence(islandId)).toBe(epoch + 1);
    expect(rg.u.islands.get(islandId)!.copies.has('intruder')).toBe(false);
    rg.run(0.5);
    // The copy is in the island again, overlapping the victim as before, AND THE PAIR IS OFF IN THE ISLAND, since the tick it began at.
    expect(rg.u.islands.get(islandId)!.copies.has('intruder')).toBe(true);
    expect(island.member('intruder')).not.toBeNull();
    expect(v3.len(v3.sub(island.member('intruder')!.vessel.r, island.member('victim')!.vessel.r))).toBeLessThan(2 * rg.u.vessel('victim')!.radius);
    expect(island.clearingPairs).toEqual([{ a: 'intruder', b: 'victim', sinceTick: begun.tick }]);
    expect(rg.u.islands.get(islandId)!.clearing.get('intruder|victim')).toMatchObject({ later: 'victim', sinceTick: begun.tick });
    expect(clearings(rg).filter((e) => e.on).map((e) => e.tick)).toEqual([begun.tick, begun.tick]);
    // No step resolved a contact between the two: neither moved against the other.
    expect(v3.len(v3.sub(island.member('intruder')!.vessel.v, island.member('victim')!.vessel.v))).toBeLessThan(1e-3);
    // The later arrival is moved to clearance 30 s after the pair BEGAN: the fence bought it no time.
    for (let k = 0; k < 400 && relocations(rg).length === 0 && rg.u.vessels.has('victim'); k++) rg.run(0.1);
    expect(relocations(rg)).toEqual([expect.objectContaining({ vesselId: 'victim', awayFrom: 'intruder' })]);
    const off = clearings(rg).find((e) => !e.on)!;
    expect(off.tick - begun.tick).toBeGreaterThanOrEqual(c.clearingTimeout * TPS);
    expect(off.tick - begun.tick).toBeLessThanOrEqual(c.clearingTimeout * TPS + 0.1 * TPS);
    expect(rg.fates).toEqual([]);
    expect(rg.u.vessels.has('victim')).toBe(true);
    expect(rg.u.vessels.has('intruder')).toBe(true);
  }, 120_000);
});

describe('U5 at the timeout: the move reaches a replica as an operation (lead decision D-U5)', () => {
  it('the island reports ONE pose operation in the wire\'s canonical form, stamped with the tick of the timeout; a session aboard the moved ship, fed nothing but the wire\'s messages, holds the server\'s island at every control tick before and after the move (TODAY the end of the pair is an islandEnter, which holds the move: the clearing pair has no carrier, request universe-directory-6)', async () => {
    const rg = await hostRig(undefined, { recordOps: true, padDuties: false, canonicalPose: canonicalPoseOp });
    // (PROTOCOL 9's STREAM, stated since the carrier is the default (F20): the end of the pair said again as the island, as
    // a receiver that does not read the `input` operation is sent it. The carried pair, the replica in the replicated
    // form: request -41 case (a) below.)
    const feed = messagesOver(rg.host, rg.u, { carryInputs: false });
    rg.ship('victim', 'vic');
    // (Entered in the instant the victim was, its head a second ahead: the piloted ship is the later arrival by the tie-break.)
    enterIntruder(rg, rg.u.liveTick() + TPS, 1.2, v3.zero());
    const islandId = rg.seat('vic', 'victim').islandId;
    rg.run(1);
    const server = new ServerHashes(rg);
    const vic = new Replica(rg, feed, 'vic');
    vic.hashes = new Map();
    vic.sync();
    const poses: { tick: number; vesselId: string; canonical: boolean }[] = [];
    rg.host.taps.push({
      ops: (_islandId, ops) => {
        for (const op of ops) if (op.body.op === 'pose') poses.push({ tick: op.tick, vesselId: op.vesselId, canonical: isCanonicalPoseOp(op.body) });
      },
    });
    let entersAtMove = -1;
    await flyControlTicks(rg, rg.u.rules.claim.clearingTimeout + 6, () => {
      vic.sync();
      if (entersAtMove < 0 && relocations(rg).length > 0) entersAtMove = vic.enters;
      sameIsland(vic);
    });
    const moves = relocations(rg);
    expect(moves).toEqual([expect.objectContaining({ islandId, vesselId: 'victim' })]);
    // One pose operation (the move is under the bound of one correction), stamped with the tick of the timeout, canonical.
    expect(poses).toEqual([{ tick: moves[0]!.tick, vesselId: 'victim', canonical: true }]);
    expect(entersAtMove).toBeGreaterThan(0);
    expect(server.compare(vic)).toBeGreaterThan(7 * (rg.u.rules.claim.clearingTimeout + 4));
    // The replica's own island has the ship where the server put it.
    const mine = vic.island!.member('victim')!.vessel.r;
    const theirs = rg.host.islands.get(islandId)!.island.member('victim')!.vessel.r;
    expect(v3.len(v3.sub(mine, theirs))).toBe(0);
  }, 240_000);

  it('REQUEST universe-directory-41 CASE (a), WITH PROTOCOL 10\'s CARRIER (`carryInputs`): the pair made by an entry within the join distance and taken away at the timeout, and a settle of the craft, are journaled as \'input\' rows (no row \'settle\' or \'clearing\'), handed to the session as `input` operations at their ticks, and cost it no islandEnter: its replica, fed nothing but the stream, is the server\'s island (replicated hash) at every control tick from before the pair to after its end', async () => {
    const rg = await hostRig(undefined, { recordOps: true, padDuties: false, canonicalPose: canonicalPoseOp });
    const feed = messagesOver(rg.host, rg.u, { carryInputs: true });
    rg.ship('victim', 'vic');
    enterIntruder(rg, rg.u.liveTick() + 2 * TPS, 1.2, v3.zero());
    const islandId = rg.seat('vic', 'victim').islandId;
    const vic = new Replica(rg, feed, 'vic');
    vic.sync();
    let compared = 0;
    let settledAt = -1;
    await flyControlTicks(rg, rg.u.rules.claim.clearingTimeout + 6, (k) => {
      // (A settle of the craft, as a session's seat makes it through the journaled island, a second into the flight.)
      if (k === 30) {
        const h = rg.host.islands.get(islandId)!;
        settledAt = h.island.tick;
        rg.host.journaled(islandId)!.settle('victim');
      }
      vic.sync();
      const h = rg.host.islands.get(islandId);
      if (!h || h.island.tick % 4 !== 0) return;
      expect(vic.island!.tick).toBe(h.island.tick);
      expect(vic.island!.replicatedHash(), `the replica at ${h.island.tick}`).toBe(h.island.replicatedHash());
      compared++;
    });
    const rows = rg.journal(islandId);
    const inputs = rows.filter((r) => r.kind === 'input').map((r) => r.input as { kind: string; on?: boolean; tick: number });
    expect(rows.filter((r) => r.kind === 'settle' || r.kind === 'clearing')).toEqual([]);
    expect(inputs.filter((i) => i.kind === 'settle').map((i) => i.tick)).toEqual([settledAt]);
    const pairs = inputs.filter((i) => i.kind === 'clearing');
    expect(pairs.map((i) => i.on)).toEqual([true, false]);
    // THE ENTRY ITSELF IS THE HOST'S `add` CALL (no input: `UNCARRIED`), at the tick the pair is made: the island the
    // session is sent for it holds the pair. The settle and the pair's end are handed as input operations, each once;
    // no islandEnter is made for any of the three.
    expect(rows.filter((r) => r.kind === 'add' && r.tick === pairs[0]!.tick).length).toBe(1);
    const handed = vic.inputsApplied.filter((i) => i.kind === 'settle' || i.kind === 'clearing').map((i) => `${i.kind}@${i.tick}`);
    expect(handed).toEqual([`settle@${settledAt}`, `clearing@${pairs[1]!.tick}`]);
    expect(vic.reasons()).toEqual([['entered', 1], ['add', 1]]);
    expect(relocations(rg).length).toBe(1);
    expect(compared).toBeGreaterThan(7 * (rg.u.rules.claim.clearingTimeout + 4));
  }, 240_000);
});

/**
 * REVIEW 1, FINDING 4, ON REAL ISLANDS (lead decision F4 of 2026-12-01, which replaces D9): the reviewer's
 * scenario and its mirror. `rg.parked` puts real vessels on one orbit a few metres apart along it: two such
 * vessels keep their distance at every tick, whatever their heads.
 */
describe('review 1, finding 4 on real islands: who is the later arrival', () => {
  /** A ship parked `lead` s ahead of the live clock and a piloted one beside where it will be; `parkedFirst`: which of the two was there first in up-time. */
  async function parkedAhead(parkedFirst: boolean, lead = 40): Promise<{ rg: HostRig; islandId: string; head: number }> {
    const rg = await hostRig(undefined, { padDuties: false });
    const head = rg.u.liveTick() + lead * TPS;
    // 1.2 radii apart along the orbit (the two are the same craft): each inside the other's bounding sphere at every tick.
    let islandId = '';
    if (parkedFirst) {
      const radius = rg.parked('parked', 'owen', 0, head).rec.radius;
      rg.run(5);
      rg.parked('flown', 'gus', 1.2 * radius, rg.u.liveTick());
      islandId = rg.seat('gus', 'flown').islandId;
    } else {
      const radius = rg.parked('flown', 'gus', 0, rg.u.liveTick()).rec.radius;
      islandId = rg.seat('gus', 'flown').islandId;
      rg.run(5);
      rg.parked('parked', 'owen', -1.2 * radius, head);
    }
    return { rg, islandId, head };
  }

  /** Run until the pair has begun (the copy is admitted at a refresh of the neighbour list after the clock has reached its head) and return its effect. */
  function untilPair(rg: HostRig, head: number): Clearing {
    for (let k = 0; k < 600 && clearings(rg).length === 0; k++) {
      rg.run(0.1);
      // Before its head the live clock cannot touch it (U2): no copy, no pair.
      if (rg.u.liveTick() < head) expect(clearings(rg)).toEqual([]);
    }
    expect(clearings(rg).filter((e) => e.on), 'a U5 pair begins when the live clock has reached the head of the parked ship').toHaveLength(1);
    return clearings(rg)[0]!;
  }

  /** What both scenarios end with (lead decision D-U5): BOTH SHIPS ALIVE, the flown one moved to clearance with its pilot aboard, the parked one where its coast puts it. */
  function bothAlive(rg: HostRig, islandId: string, head: number, begun: Clearing): void {
    const c = rg.u.rules.claim;
    const island = rg.host.islands.get(islandId)!.island;
    // (The row is the centre of mass on its parked coast; the member's origin stands off it by the same vector before and after.)
    const parkedOffset = (): Vec3 => v3.sub(island.stateOf('parked')!.r, aboutBody(rg, rg.u.vessel('parked')!, island.tick)!.r);
    const offsetBefore = parkedOffset();
    for (let k = 0; k < 400 && relocations(rg).length === 0 && rg.u.vessels.has('flown'); k++) rg.run(0.1);
    const off = clearings(rg).find((e) => !e.on)!;
    expect(off).toMatchObject({ a: 'flown', b: 'parked', later: 'flown', on: false });
    expect(off.tick - begun.tick).toBeGreaterThanOrEqual(c.clearingTimeout * TPS);
    expect(relocations(rg)).toEqual([expect.objectContaining({ islandId, vesselId: 'flown', awayFrom: 'parked', tick: off.tick })]);
    expect(rg.fates).toEqual([]);
    expect(rg.u.vessels.has('flown')).toBe(true);
    expect(rg.u.pilots.get('gus')).toMatchObject({ vesselId: 'flown' });
    expect(island.member('flown')!.pilot).toBe('gus');
    // Ra + Rb + jumpArrivalClearance between the centres, in the island and in the directory's rows.
    const radius = rg.u.vessel('parked')!.radius;
    const clearance = 2 * radius + rg.u.rules.time.jumpArrivalClearance;
    expect(clearance).toBeGreaterThanOrEqual(50);
    expect(v3.len(v3.sub(island.stateOf('flown')!.r, island.stateOf('parked')!.r))).toBeGreaterThan(clearance - 0.05);
    expect(rg.u.separation(rg.u.vessel('flown')!, rg.u.vessel('parked')!, rg.u.islands.get(islandId)!.tick)!.distance).toBeGreaterThan(clearance - 0.05);
    // THE PARKED ONE UNMOVED: the absent owner's ship is where its coast from its head puts it, its head where it was parked.
    expect(v3.len(v3.sub(parkedOffset(), offsetBefore))).toBeLessThan(1e-2);
    expect(rg.u.vessels.get('parked')).toMatchObject({ status: 'passive', headTick: head });
    expect(rg.u.vessels.get('parked')!.crafts.map((x) => x.ownerId)).toEqual(['owen']);
    // Contact is live again between the two and nothing touches: they fly on side by side.
    rg.run(10);
    expect(rg.events.filter((ev) => ev.type === 'partDestroyed' || ev.type === 'collision')).toEqual([]);
    expect(clearings(rg).filter((e) => e.on)).toHaveLength(1);
    expect(rg.u.vessels.has('flown')).toBe(true);
    expect(rg.u.vessels.has('parked')).toBe(true);
  }

  rule(['U5.pair', 'U5.relocate'], 'the reviewer\'s scenario: a ship parked ahead of the live clock by an owner who left, and a pilot who came later and stands where it will be: at its head the PILOT is the later arrival; 30 s later the range MOVES his ship to clearance (he only sat there, and keeps it), and the absent owner\'s ship is exactly as it was', async () => {
    const { rg, islandId, head } = await parkedAhead(true);
    const begun = untilPair(rg, head);
    expect(begun).toMatchObject({ islandId, a: 'flown', b: 'parked', later: 'flown', on: true });
    expect(begun.tick).toBeGreaterThanOrEqual(head);
    const island = rg.host.islands.get(islandId)!.island;
    expect(island.clearingPairs).toEqual([{ a: 'flown', b: 'parked', sinceTick: begun.tick }]);
    expect(rg.events.filter((ev) => ev.type === 'partDestroyed' || ev.type === 'collision')).toEqual([]);
    bothAlive(rg, islandId, head, begun);
  }, 120_000);

  // THE MIRROR NO LONGER ENDS AS THE SCENARIO DOES (the lead's decision on the second review's finding N2: the commit
  // order alone). Under F4 the pilot moved here too, because he was the attended one: whoever parked a ship where
  // a pilot would be had that pilot inhibited for 30 s and moved 57 m. The ship that was parked there AFTER him is
  // the later arrival: the range claims it and moves IT; nothing is removed, and its absent owner is told.
  rule(['U5.byCommit', 'U5.relocate'], 'its mirror (echo parking): the pilot was there first and the ship was parked ahead of him afterwards, where he will be: the pair is the same pair and THE ECHO-PARKED SHIP is the later arrival; 30 s later the range claims it and moves IT to clearance; the pilot is neither moved nor told of a move, both ships are alive, and the absent owner is told when she is back', async () => {
    const { rg, islandId, head } = await parkedAhead(false);
    const begun = untilPair(rg, head);
    expect(begun).toMatchObject({ islandId, a: 'flown', b: 'parked', later: 'parked', on: true });
    expect(rg.u.islands.get(islandId)!.clearing.get('flown|parked')).toMatchObject({ later: 'parked', laterByCommit: 'parked' });
    const island = rg.host.islands.get(islandId)!.island;
    const flownCommitted = rg.u.vessel('flown')!.committedUpMs;
    for (let k = 0; k < 400 && relocations(rg).length === 0 && rg.u.vessels.has('parked'); k++) rg.run(0.1);
    expect(relocations(rg)).toEqual([expect.objectContaining({ islandId, vesselId: 'parked', awayFrom: 'flown' })]);
    const move = relocations(rg)[0]!;
    expect(move.tick - begun.tick).toBeGreaterThanOrEqual(rg.u.rules.claim.clearingTimeout * TPS);
    expect(clearings(rg).filter((e) => !e.on)).toEqual([expect.objectContaining({ a: 'flown', b: 'parked', later: 'parked', on: false, tick: move.tick })]);
    expect(rg.fates).toEqual([]);
    // Ra + Rb + jumpArrivalClearance between the centres, in the island.
    const clearance = 2 * rg.u.vessel('flown')!.radius + rg.u.rules.time.jumpArrivalClearance;
    expect(v3.len(v3.sub(island.stateOf('flown')!.r, island.stateOf('parked')!.r))).toBeGreaterThan(clearance - 0.05);
    // THE PILOT WAS NOT MOVED: the one move names the other ship, his presence is committed where it was (his
    // island stepped him beside the other for 30 s, which is no manoeuvre of his; a move by the range commits
    // anew), he is aboard, and no notice of a move is his.
    expect(rg.u.vessel('flown')!.committedUpMs).toBe(flownCommitted);
    expect(rg.u.vessel('parked')!.committedUpMs).toBeGreaterThan(flownCommitted);
    expect(rg.u.pilots.get('gus')).toMatchObject({ vesselId: 'flown' });
    expect(island.member('flown')!.pilot).toBe('gus');
    expect(rg.seen.filter((e) => e.kind === 'notice' && e.notice === 'range')).toEqual([]);
    // THE ECHO-PARKED SHIP IS ITS OWNER'S STILL, claimed by the island for the move (U4), and she is told when she is back.
    expect(rg.u.vessels.get('parked')!.crafts.map((x) => x.ownerId)).toEqual(['owen']);
    expect(['unattended', 'passive']).toContain(rg.u.vessels.get('parked')!.status);
    expect(rg.u.movedWhileAway('owen')).toEqual([expect.objectContaining({ vesselId: 'parked', awayFromVesselId: 'flown' })]);
    expect(rg.u.movedWhileAway('owen')[0]!.distance).toBeCloseTo(move.distance, 6);
    // Contact is live again between the two and nothing touches: they fly on side by side.
    rg.run(10);
    expect(rg.events.filter((ev) => ev.type === 'partDestroyed' || ev.type === 'collision')).toEqual([]);
    expect(rg.u.vessels.has('flown')).toBe(true);
    expect(rg.u.vessels.has('parked')).toBe(true);
  }, 120_000);

  // THE SECOND REVIEW'S FINDING N2 ON REAL ISLANDS: the owner's ship parked; strangers' ships parked LATER in up-time
  // inside it, their heads ahead of the live clock; the owner comes back and sits. Under F4 she was inhibited for
  // 30 s and moved 57 m, and the stranger's ship never moved. (The seatings one by one are in rules-u1-u5.test.ts.
  // What only real islands show: her ship LEAVES ITS CONIC the moment the other is near, and is stepped beside it
  // for 30 s; that is no manoeuvre of hers and commits nothing: `VesselReport.coasts`. Without it she would be the
  // later arrival against the SECOND ship, which was parked long before her island took her off her conic.)
  rule(['U5.byCommit', 'U5.coastCommit', 'U5.movedList'], 'N2, the returning owner: a stranger\'s ship parked inside hers AFTER her is the later arrival when her clock reaches its head: 30 s later the range claims it and moves IT, she is neither moved nor told of a move, and he is told when he is back; and she has gone nowhere meanwhile: a second ship that was parked inside hers is the later arrival too when ITS head comes', async () => {
    const rg = await hostRig(undefined, { padDuties: false });
    const radius = rg.parked('home', 'olga', 0, rg.u.liveTick()).rec.radius;
    const committed = rg.u.vessel('home')!.committedUpMs;
    rg.run(5);
    const head1 = rg.u.liveTick() + 40 * TPS;
    const head2 = rg.u.liveTick() + 160 * TPS;
    rg.parked('squat', 'stan', 1.2 * radius, head1);
    rg.parked('late', 'lars', -1.2 * radius, head2);
    const islandId = rg.seat('olga', 'home').islandId;
    expect(rg.u.pilots.get('olga')).toMatchObject({ clockId: 'live' });
    const pairsOf = (other: string): Clearing[] => clearings(rg).filter((e) => e.on && (e.a === other || e.b === other));
    // Before the first head nothing of theirs is there for her clock (U2).
    for (let k = 0; k < 900 && pairsOf('squat').length === 0; k++) {
      rg.run(0.1);
      if (rg.u.liveTick() < head1) expect(clearings(rg)).toEqual([]);
    }
    expect(pairsOf('squat')).toEqual([expect.objectContaining({ islandId, later: 'squat', on: true })]);
    for (let k = 0; k < 400 && relocations(rg).length === 0; k++) rg.run(0.1);
    expect(relocations(rg)).toEqual([expect.objectContaining({ islandId, vesselId: 'squat', awayFrom: 'home' })]);
    expect(relocations(rg)[0]!.tick - pairsOf('squat')[0]!.tick).toBeGreaterThanOrEqual(rg.u.rules.claim.clearingTimeout * TPS);
    // SHE WAS STEPPED BESIDE IT FOR 30 s AND HAS COMMITTED NOTHING ANEW; she is aboard, and no notice of a move is hers.
    expect(rg.u.vessel('home')!.committedUpMs).toBe(committed);
    expect(rg.u.pilots.get('olga')).toMatchObject({ vesselId: 'home' });
    expect(rg.seen.filter((e) => e.kind === 'notice' && e.notice === 'range')).toEqual([]);
    expect(rg.u.movedWhileAway('stan')).toEqual([expect.objectContaining({ vesselId: 'squat', awayFromVesselId: 'home' })]);
    expect(rg.u.movedWhileAway('olga')).toEqual([]);
    // THE SECOND SHIP, at its head: she has sat there all the while, and it is the later arrival too.
    for (let k = 0; k < 1500 && pairsOf('late').length === 0; k++) rg.run(0.1);
    expect(pairsOf('late')).toEqual([expect.objectContaining({ islandId, later: 'late', on: true })]);
    for (let k = 0; k < 400 && relocations(rg).length < 2; k++) rg.run(0.1);
    expect(relocations(rg).map((m) => [m.vesselId, m.awayFrom])).toEqual([['squat', 'home'], ['late', 'home']]);
    expect(rg.u.vessel('home')!.committedUpMs).toBe(committed);
    expect(rg.fates).toEqual([]);
    for (const id of ['home', 'squat', 'late']) expect(rg.u.vessels.has(id), id).toBe(true);
    expect(rg.events.filter((ev) => ev.type === 'partDestroyed' || ev.type === 'collision')).toEqual([]);
    rg.host.dispose();
  }, 240_000);

  // A TRIPLE OVERLAP (lead decision D-U5): the flown ship inside TWO parked ones. The first pair (by its key) is
  // judged first and its move must be clear of the third vessel too; the second pair then finds the two apart.
  // REQUEST universe-directory-9 (builder F7): the directory kept the list (`Universe.movedWhileAway`) and no
  // message of the wire carried it. `ShipsMessage.moved` (protocol 6) does: the host states it beside `removed`.
  rule('U5.movedTold', 'the owner of a ship the range moved while he was away is told by the wire: back with a new session, his `ships` message states the move (the craft, the vessel it was moved clear of, how far, when), it arrives through the wire\'s codec as stated, and it is stated until that session ends; the owner who sat there is told of none', async () => {
    const rg = await hostRig(undefined, { padDuties: false });
    const radius = rg.parked('home', 'olga', 0, rg.u.liveTick()).rec.radius;
    rg.run(5);
    rg.parked('squat', 'stan', 1.2 * radius, rg.u.liveTick() + 20 * TPS);
    rg.seat('olga', 'home');
    for (let k = 0; k < 900 && relocations(rg).length === 0; k++) rg.run(0.1);
    const move = relocations(rg)[0]!;
    expect(move).toMatchObject({ vesselId: 'squat', awayFrom: 'home' });
    const movedAt = rg.u.wall;
    rg.run(3);
    // Stan comes back: a new session. What its `ships` message says, as a client holds it after the wire.
    rg.u.connect('stan', 'STAN');
    const stated = shipsOf(rg.host, 'stan');
    const [arrived] = overTheWire([stated], new HandleTableOut(), new HandleTableIn());
    if (arrived?.type !== 'ships') throw new Error('not a ships message');
    expect(arrived.moved).toHaveLength(1);
    const craft = rg.u.vessel('squat')!.crafts[0]!;
    expect(arrived.moved![0]).toMatchObject({ craftId: craft.craftId, vesselId: 'squat', name: craft.name, vehicleId: craft.vehicleId, awayFromVesselId: 'home' });
    expect(arrived.moved![0]!.distance).toBeCloseTo(move.distance, 6);
    expect(Math.abs(arrived.moved![0]!.movedWallMs - movedAt)).toBeLessThan(200);
    expect(arrived.moved).toEqual(stated.moved);
    expect(arrived.removed).toEqual([]);
    // His ship is in the list where the range put it.
    expect(arrived.ships.map((s) => s.vesselId)).toContain('squat');
    // Olga, who was aboard hers all the while, is told of no move.
    expect(shipsOf(rg.host, 'olga').moved).toEqual([]);
    // Stated again while that session lasts (a resume states it again), and no more once it has ended.
    rg.u.socketLost('stan');
    rg.run(5);
    rg.u.socketBack('stan');
    expect(shipsOf(rg.host, 'stan').moved).toHaveLength(1);
    rg.u.socketLost('stan');
    rg.run(rg.u.rules.disconnect.reconnectGrace + 1);
    rg.u.connect('stan', 'STAN');
    expect(shipsOf(rg.host, 'stan').moved).toEqual([]);
    // A move older than the account retention is not stated (an account away that long is itself removed).
    const again = await hostRig(undefined, { padDuties: false });
    const r2 = again.parked('home', 'olga', 0, again.u.liveTick()).rec.radius;
    again.run(5);
    again.parked('squat', 'stan', 1.2 * r2, again.u.liveTick() + 20 * TPS);
    again.seat('olga', 'home');
    for (let k = 0; k < 900 && again.u.movedWhileAway('stan').length === 0; k++) again.run(0.1);
    expect(again.u.movedWhileAway('stan')).toHaveLength(1);
    again.time.down((again.u.rules.expiry.accountRetention + 1) * 1000);
    again.u.connect('stan', 'STAN');
    expect(shipsOf(again.host, 'stan').moved).toEqual([]);
    rg.host.dispose();
    again.host.dispose();
  }, 240_000);

  rule(['U5.relocate.search'], 'a triple overlap resolves deterministically: one move puts the flown ship clear of BOTH parked ones, all three are alive, and a replay of the island\'s journal from a checkpoint before it makes the same move to the hash; a second run decides the same place', async () => {
    const run = async (): Promise<{ dr: Vec3; hash: string; gaps: number[] }> => {
      const rg = await hostRig(undefined, { padDuties: false });
      const head = rg.u.liveTick() + 20 * TPS;
      const radius = rg.parked('parked-a', 'owen', 0, head).rec.radius;
      // The second parked ship stands where the line of centres would put the flown one (the flown ship is 1.2 radii behind the first).
      const clearance = 2 * radius + rg.u.rules.time.jumpArrivalClearance;
      rg.parked('parked-b', 'olga', -clearance, head);
      rg.run(2);
      rg.parked('flown', 'gus', -1.2 * radius, rg.u.liveTick());
      const islandId = rg.seat('gus', 'flown').islandId;
      const island = rg.host.islands.get(islandId)!.island;
      const checkpoint = rg.host.checkpoint(islandId)!;
      for (let k = 0; k < 900 && relocations(rg).length === 0 && rg.u.vessels.has('flown'); k++) rg.run(0.1);
      const moves = relocations(rg);
      expect(moves).toEqual([expect.objectContaining({ islandId, vesselId: 'flown', awayFrom: 'parked-a' })]);
      expect(rg.fates).toEqual([]);
      const flown = island.stateOf('flown')!.r;
      const gaps = ['parked-a', 'parked-b'].map((id) => v3.len(v3.sub(flown, island.stateOf(id)!.r)));
      // Clear of both by the arrival clearance: the place on the line of centres was the second parked ship's.
      expect(gaps[0]).toBeGreaterThan(clearance - 0.05);
      expect(gaps[1]).toBeGreaterThan(clearance - 0.05);
      expect(v3.len(moves[0]!.dr)).toBeGreaterThan(clearance - 1.2 * radius + 1);
      rg.run(2);
      expect(rg.u.islands.get(islandId)!.clearing.size).toBe(0);
      expect(island.clearingPairs).toEqual([]);
      expect(['flown', 'parked-a', 'parked-b'].every((id) => rg.u.vessels.has(id))).toBe(true);
      expect(rg.u.pilots.get('gus')).toMatchObject({ vesselId: 'flown' });
      const replayed = replayJournal(rg.host.islandDeps, checkpoint.bytes, rg.host.journalOf(islandId, checkpoint.journalIndex));
      expect(replayed.tick).toBe(island.tick);
      expect(replayed.hash()).toBe(island.hash());
      return { dr: moves[0]!.dr, hash: island.hash(), gaps };
    };
    const first = await run();
    const second = await run();
    expect(second.dr).toEqual(first.dr);
    expect(second.hash).toBe(first.hash);
    expect(second.gaps).toEqual(first.gaps);
  }, 240_000);
});

// THE ISLAND FUZZER'S SEED 446, REDUCED (builder F5; the gate of 1,000: operation 21, "s6 (passive) is solid for
// clock live and 22.2 m from s4 of island i2, which was there: in one island, and no U5 pair"). Of its 22
// operations two matter: a pilot is seated in a LONG vehicle (a ferry: its centre of mass is some ten metres from
// its origin), and a ship is entered 22 m ahead of it. The island measures the two between their origins with
// their bounding radii: they overlap. The directory measured between the rows' centres of mass WITH THE SAME
// RADII, and a radius about the origin is no radius about the centre of mass: 31.9 m apart against 26.5 m, "not
// overlapping", and no pair was opened: contact and capture stayed on between a craft and one that had appeared
// inside its bounding sphere. A row's radius is the radius of the sphere about the row's point (`host.rowRadius`).
//
// BUILDER F7 (review 2, N4): THAT SPHERE IS THE VESSEL'S EXTENT ABOUT ITS CENTRE OF MASS AND NO MORE. F5 made it the
// sphere about the centre of mass that CONTAINS the island's sphere about the origin, which is about 2.5 times the
// vessel; the ship of seed 446 was "inside" the ferry by it. It is not: the ferry's origin is at its nose, its
// hull lies behind it, and the ship stands 22 m AHEAD of the nose: the two hulls are more than ten metres apart.
// U5 is about a vessel that becomes solid inside another: no pair. A ship that appears where the ferry's hull is
// is one.
describe('the measure of a U5 pair is the extent of each vessel about the point its row holds (the island fuzzer\'s seed 446; review 2, N4)', () => {
  /** A ferry with its pilot aboard and a ship entered `ahead` metres ahead of its origin, once the ship is in the island. */
  async function beside(ahead: number) {
    const rg = await hostRig(undefined, { padDuties: false });
    rg.parked('ferry', 'dan', 0, rg.u.liveTick(), FERRY);
    const islandId = rg.seat('dan', 'ferry').islandId;
    rg.run(1);
    rg.parked('capsule', 'own', ahead, rg.u.liveTick());
    const hosted = rg.host.islands.get(islandId)!;
    for (let k = 0; k < 150 && !hosted.island.member('capsule'); k++) rg.run(0.1);
    const island = hosted.island;
    expect(island.member('capsule')).toBeTruthy();
    const ferry = rg.u.vessel('ferry')!;
    const capsule = rg.u.vessel('capsule')!;
    const origins = v3.dist(island.stateOf('ferry')!.r, island.stateOf('capsule')!.r);
    const islandRadii = structureOf(island.member('ferry')!.vessel).boundingRadius + structureOf(island.member('capsule')!.vessel).boundingRadius;
    const rows = rg.u.separation(ferry, capsule, Math.max(island.tick, ferry.headTick, capsule.headTick))!.distance;
    return { rg, islandId, island, ferry, capsule, origins, islandRadii, rows };
  }

  it('a ship that becomes solid 22 m ahead of a ferry\'s nose is inside the island\'s sphere about the ferry\'s origin and 12 m clear of its extent about its centre of mass: NO pair, contact stays on between the two', async () => {
    const { rg, islandId, island, ferry, capsule, origins, islandRadii, rows } = await beside(22);
    // The case of seed 446: overlapping by the island's spheres about the origins; the centres of mass 31.9 m apart.
    expect(origins).toBeLessThan(islandRadii - 2);
    expect(rows).toBeGreaterThan(islandRadii);
    // The rows hold the extents about the centres of mass (a ferry 14.7 m where the sum gave 32.9 m), and by them the two are apart.
    expect(ferry.radius).toBe(rowRadius(island.member('ferry')!.vessel));
    expect(ferry.radius).toBeLessThan(0.7 * structureOf(island.member('ferry')!.vessel).boundingRadius);
    expect(rows - ferry.radius - capsule.radius).toBeGreaterThan(10);
    expect([...rg.u.islands.get(islandId)!.clearing.keys()]).toEqual([]);
    expect(island.clearingPairs).toEqual([]);
    expect(clearings(rg)).toEqual([]);
  }, 120_000);

  it('a ship that becomes solid where the ferry\'s hull is (8 m behind its nose): the extents overlap and U5 opens the pair in the directory and in the island', async () => {
    const { rg, islandId, island, ferry, capsule, rows } = await beside(-8);
    expect(rows).toBeLessThan(ferry.radius + capsule.radius - 2);
    // The pair, from the tick the copy is in the island: in the directory's record and in the island (contact off).
    expect([...rg.u.islands.get(islandId)!.clearing.keys()]).toEqual(['capsule|ferry']);
    expect(island.clearingPairs.some((p) => (p.a === 'ferry' && p.b === 'capsule') || (p.a === 'capsule' && p.b === 'ferry'))).toBe(true);
    expect(clearings(rg).filter((e) => e.on).length).toBe(1);
  }, 120_000);
});
