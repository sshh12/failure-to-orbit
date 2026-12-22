/**
 * REVIEW 1, FINDING 13: the epoch fence is on EVERY call a holder makes (ARCHITECTURE 6.1: "writes, frames and
 * events that carry an old epoch are rejected"). `report`, `reserve`, `commit` and `acceptInput` took the
 * island's epoch; a shard presumed dead could still hand a vessel to the directory, split an island or decide a
 * merge. One test per call: the holder's own call with the epoch it holds is answered; after the fence the same
 * call with the OLD epoch is refused, changes nothing, and is in the island's journal as refused.
 */
import { describe, expect, it } from 'vitest';
import type { JournalRow } from '@/core/contracts/universe';
import type { BornVessel } from '@/universe/lineage';
import type { IslandRec } from '@/universe/records';
import type { DirectoryPort } from '@/universe/port';
import type { HeldUniverse } from '@/universe/universe';
import { at, beside, circular, coast, debris, fly, pick, rig, ship, type Rig } from './fixtures';
import { hostRig } from './hostRig';
import { portKind } from './portRig';

/** Two piloted ships 3 km apart on one orbit (two islands of the live clock), a parked ship 400 m from the first, a spent stage in the first island. */
async function scene(): Promise<{ rg: Rig; island: IslandRec; other: IslandRec; old: number; where: (tick: number) => { r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number } } }> {
  const rg = await rig();
  const s = circular(rg.mu, 7_000_000);
  const t0 = rg.u.liveTick();
  const where = (tick: number): { r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number } } => coast(rg, s, t0, tick);
  ship(rg, 'alpha', 'ann', s);
  ship(rg, 'beta', 'bob', beside(s, { x: 3000, y: 0, z: 0 }));
  ship(rg, 'parked', 'pat', beside(s, { x: -400, y: 0, z: 0 }));
  fly(rg, 'ann', 'alpha');
  fly(rg, 'bob', 'beta');
  const island = rg.u.islandOf('alpha')!;
  const other = rg.u.islandOf('beta')!;
  rg.wait(1);
  const tick = rg.u.liveTick();
  expect(rg.u.report(island.id, island.epoch, tick, [at('alpha', rg.earth, where(tick))])).toBe(true);
  expect(rg.u.report(other.id, other.epoch, tick, [at('beta', rg.earth, beside(where(tick), { x: 3000, y: 0, z: 0 }))])).toBe(true);
  rg.effects();
  return { rg, island, other, old: island.epoch, where };
}

/** The rows of kind `refused` the directory wrote to an island's journal. */
function refusedRows(rg: Rig, islandId: string): JournalRow[] {
  rg.u.flush();
  return rg.storage.writes('journal').map((w) => w.row).filter((r) => r.islandId === islandId && r.kind === 'refused');
}

/** What every case ends with: the refusal is in the journal, with the call, the epoch it carried and the epoch in force; once. */
function journaledOnce(rg: Rig, island: IslandRec, call: string, old: number, again: () => void): void {
  expect(refusedRows(rg, island.id).map((r) => r.input)).toEqual([{ call, epoch: old, holds: island.epoch }]);
  expect(pick(rg.effects(), 'log').some((l) => l.what === 'fenced' && l.detail.includes(call))).toBe(true);
  // A holder that goes on calling does not fill the journal.
  again();
  again();
  expect(refusedRows(rg, island.id)).toHaveLength(1);
}

describe('review 1, finding 13: a fenced holder\'s call is refused, whatever the call, and journaled as refused', () => {
  it('admit', async () => {
    const { rg, island, old } = await scene();
    expect(rg.u.fence(island.id)).toBe(old + 1);
    expect(rg.u.holder.admit(island.id, 'parked', null, old)).toEqual({ ok: false, reason: 'Fenced' });
    expect(island.copies.size).toBe(0);
    journaledOnce(rg, island, 'admit', old, () => rg.u.holder.admit(island.id, 'parked', null, old));
    // The holder of the island at its epoch in force is answered.
    expect(rg.u.holder.admit(island.id, 'parked', null, island.epoch).ok).toBe(true);
  });

  it('release', async () => {
    const { rg, island, old } = await scene();
    expect(rg.u.holder.admit(island.id, 'parked', null, old).ok).toBe(true);
    // (A fence releases the copies itself; this island is fenced and the copy admitted again by the new holder.)
    rg.u.fence(island.id);
    expect(rg.u.holder.admit(island.id, 'parked', null, island.epoch).ok).toBe(true);
    expect(rg.u.holder.release(island.id, 'parked', old)).toBe(false);
    expect(island.copies.has('parked')).toBe(true);
    journaledOnce(rg, island, 'release', old, () => rg.u.holder.release(island.id, 'parked', old));
    expect(rg.u.holder.release(island.id, 'parked', island.epoch)).toBe(true);
  });

  it('toPassive', async () => {
    const { rg, island, old } = await scene();
    expect(rg.u.leave('ann').ok).toBe(true);
    // (Her ship coasts unattended in its island... or went passive at once: either way the island's old holder cannot hand it over.)
    const rec = rg.u.vessel('alpha')!;
    if (rec.islandId === null) {
      fly(rg, 'ann', 'alpha');
      rg.u.pilots.delete('ann');
      rec.status = 'unattended';
    }
    const held = rg.u.islandOf('alpha')!;
    const before = held.epoch;
    rg.u.fence(held.id);
    expect(rg.u.holder.toPassive('alpha', before)).toBe(false);
    expect(rg.u.vessel('alpha')!.islandId).toBe(held.id);
    journaledOnce(rg, held, 'toPassive', before, () => rg.u.holder.toPassive('alpha', before));
    expect(rg.u.holder.toPassive('alpha', held.epoch)).toBe(true);
    expect(rg.u.vessel('alpha')!.status).toBe('passive');
    expect(old).toBeGreaterThanOrEqual(0);
  });

  it('toReduced and absorb', async () => {
    const { rg, island, old, where } = await scene();
    const tick = island.tick;
    const piece = rg.u.holder.born(island.id, { id: 'stage', kind: 'debris', crafts: [{ craftId: 'stage', parent: null, ownerId: 'ann', vehicleId: 'x', name: 'stage', command: false, station: false, advanceLimit: null, abandonedBy: null, joinedTick: tick }], bodyId: rg.earth, landed: false, r: beside(where(tick), { x: 30, y: 0, z: 0 }).r, v: where(tick).v, radius: 2, massKg: 400 }, old);
    expect(piece).not.toBeNull();
    rg.u.fence(island.id);
    expect(rg.u.holder.toReduced('stage', true, old)).toBe(false);
    expect(rg.u.vessel('stage')!.status).not.toBe('reduced');
    journaledOnce(rg, island, 'toReduced', old, () => rg.u.holder.toReduced('stage', true, old));
    expect(rg.u.holder.toReduced('stage', true, island.epoch)).toBe(true);
    expect(rg.u.vessel('stage')!.status).toBe('reduced');
    // ... and back into the island: the old holder cannot take it in.
    expect(rg.u.holder.absorb(island.id, 'stage', old)).toBe(false);
    expect(rg.u.vessel('stage')!.status).toBe('reduced');
    expect(refusedRows(rg, island.id).map((r) => (r.input as { call: string }).call)).toEqual(['toReduced', 'absorb']);
    expect(rg.u.holder.absorb(island.id, 'stage', island.epoch)).toBe(true);
    expect(rg.u.vessel('stage')!.islandId).toBe(island.id);
  });

  it('born', async () => {
    const { rg, island, old, where } = await scene();
    rg.u.fence(island.id);
    const tick = island.tick;
    const born = { id: 'stage', kind: 'debris' as const, crafts: [{ craftId: 'stage', parent: null, ownerId: 'ann', vehicleId: 'x', name: 'stage', command: false, station: false, advanceLimit: null, abandonedBy: null, joinedTick: tick }], bodyId: rg.earth, landed: false, r: beside(where(tick), { x: 30, y: 0, z: 0 }).r, v: where(tick).v, radius: 2, massKg: 400 };
    expect(rg.u.holder.born(island.id, born, old)).toBeNull();
    expect(rg.u.vessels.has('stage')).toBe(false);
    journaledOnce(rg, island, 'born', old, () => rg.u.holder.born(island.id, born, old));
    expect(rg.u.holder.born(island.id, born, island.epoch)).not.toBeNull();
  });

  it('split', async () => {
    const { rg, island, old, where } = await scene();
    const tick = island.tick;
    rg.u.holder.born(island.id, { id: 'stage', kind: 'debris', crafts: [{ craftId: 'stage', parent: null, ownerId: 'ann', vehicleId: 'x', name: 'stage', command: false, station: false, advanceLimit: null, abandonedBy: null, joinedTick: tick }], bodyId: rg.earth, landed: false, r: beside(where(tick), { x: 30, y: 0, z: 0 }).r, v: where(tick).v, radius: 2, massKg: 400 }, old);
    rg.u.fence(island.id);
    const islands = rg.u.islands.size;
    expect(rg.u.holder.split(island.id, ['stage'], old)).toBeNull();
    expect(rg.u.islands.size).toBe(islands);
    expect(rg.u.vessel('stage')!.islandId).toBe(island.id);
    journaledOnce(rg, island, 'split', old, () => rg.u.holder.split(island.id, ['stage'], old));
    expect(rg.u.holder.split(island.id, ['stage'], island.epoch)).not.toBeNull();
  });

  it('decideMerge and completeMerge: the epoch of EITHER island', async () => {
    const { rg, island, other, old } = await scene();
    const otherOld = other.epoch;
    const mergeTick = island.tick + 600;
    // The first island is fenced: its old holder decides nothing, whichever side of the pair it is named on.
    rg.u.fence(island.id);
    expect(rg.u.holder.decideMerge(island.id, other.id, mergeTick, [old, otherOld])).toBe(false);
    expect(rg.u.holder.decideMerge(other.id, island.id, mergeTick, [otherOld, old])).toBe(false);
    expect(island.mergeTick).toBeNull();
    expect(other.mergeTick).toBeNull();
    journaledOnce(rg, island, 'decideMerge', old, () => rg.u.holder.decideMerge(island.id, other.id, mergeTick, [old, otherOld]));
    expect(rg.u.holder.decideMerge(island.id, other.id, mergeTick, [island.epoch, otherOld])).toBe(true);
    expect(island.mergeTick).toBe(mergeTick);
    // Both stand at the merge tick; the other island is fenced before the merge is made.
    rg.u.fence(other.id);
    const islands = rg.u.islands.size;
    expect(rg.u.holder.completeMerge(island.id, other.id, [island.epoch, otherOld])).toBeNull();
    expect(rg.u.islands.size).toBe(islands);
    expect(refusedRows(rg, other.id).map((r) => r.input)).toEqual([{ call: 'completeMerge', epoch: otherOld, holds: other.epoch }]);
  });

  it('fallBehind and holdsAgain', async () => {
    const { rg, island, old } = await scene();
    rg.u.fence(island.id);
    expect(rg.u.holder.fallBehind(island.id, 0.5, 'overload', old)).toBeNull();
    expect(rg.u.clocks.get(island.clockId)!.behind).toBe(false);
    journaledOnce(rg, island, 'fallBehind', old, () => rg.u.holder.fallBehind(island.id, 0.5, 'overload', old));
    const behind = rg.u.holder.fallBehind(island.id, 0.5, 'overload', island.epoch);
    expect(behind).not.toBeNull();
    expect(behind!.behind).toBe(true);
    // The old holder cannot say that the island holds real time again.
    rg.u.holder.holdsAgain(island.id, old);
    expect(rg.u.clocks.get(island.clockId)!.behindRate).toBe(0.5);
    expect(refusedRows(rg, island.id).map((r) => (r.input as { call: string }).call)).toEqual(['fallBehind', 'holdsAgain']);
    rg.u.holder.holdsAgain(island.id, island.epoch);
    expect(rg.u.clocks.get(island.clockId)!.behindRate).toBeNull();
  });

  it('the four that had it are journaled too: a report, a reservation and a commit with the old epoch (their own switch is U4.reserve.fence)', async () => {
    const { rg, island, old, where } = await scene();
    expect(rg.u.holder.admit(island.id, 'parked', null, old).ok).toBe(true);
    rg.u.fence(island.id);
    expect(rg.u.holder.admit(island.id, 'parked', null, island.epoch).ok).toBe(true);
    const tick = island.tick + 120;
    rg.wait(1);
    expect(rg.u.report(island.id, old, tick, [at('alpha', rg.earth, where(tick))])).toBe(false);
    expect(rg.u.reserve(island.id, old, 'parked')).toEqual({ ok: false, reason: 'Fenced' });
    expect(rg.u.commit(island.id, old, 'parked')).toEqual({ ok: false, reason: 'Fenced' });
    expect(refusedRows(rg, island.id).map((r) => (r.input as { call: string }).call)).toEqual(['report', 'reserve', 'commit']);
    // The debris fixture is not needed here; the fence is on the island, not on the vessel.
    expect(debris).toBeTypeOf('function');
  });

  // BUILDER F7 (review 2, section 1, row 13: "the argument is optional, `null` is unchecked"). The epoch is no
  // longer an optional last argument of the directory's calls: a holder's calls are `Universe.holder`
  // (`HolderCalls`), where it is a number that cannot be left out; the directory's own side takes none.
  it('THE EPOCH IS MANDATORY FOR A HOLDER, BY TYPE: a holder\'s handle on the directory has no call without one (the compiler refuses each line below: this file does not typecheck if one of them compiles), and the host\'s handle is such a one', async () => {
    const refusedByTheCompiler = (held: HeldUniverse, island: IslandRec, born: BornVessel): void => {
      // @ts-expect-error the directory's own side of `admit` has no call signature for a holder
      held.admit(island.id, 'parked');
      // @ts-expect-error nor `release`
      held.release(island.id, 'parked');
      // @ts-expect-error nor `toPassive`
      held.toPassive('alpha');
      // @ts-expect-error nor `split`
      held.split(island.id, ['stage']);
      // @ts-expect-error nor `born`
      held.born(island.id, born);
      // @ts-expect-error nor `decideMerge`
      held.decideMerge(island.id, island.id, 0);
      // @ts-expect-error nor `fallBehind`
      held.fallBehind(island.id, 0.5);
      // @ts-expect-error the epoch of a holder's call cannot be left out
      held.holder.admit(island.id, 'parked', null);
      // @ts-expect-error and null is no epoch
      held.holder.admit(island.id, 'parked', null, null);
      // @ts-expect-error nor for `release`
      held.holder.release(island.id, 'parked');
      // @ts-expect-error nor for `toPassive`
      held.holder.toPassive('alpha');
      // @ts-expect-error nor for `toReduced`
      held.holder.toReduced('stage', true);
      // @ts-expect-error nor for `absorb`
      held.holder.absorb(island.id, 'stage');
      // @ts-expect-error nor for `split`
      held.holder.split(island.id, ['stage']);
      // @ts-expect-error nor for `born`
      held.holder.born(island.id, born);
      // @ts-expect-error a merge carries both epochs
      held.holder.decideMerge(island.id, island.id, 0);
      // @ts-expect-error and so does its completion
      held.holder.completeMerge(island.id, island.id);
      // @ts-expect-error nor for `fallBehind`
      held.holder.fallBehind(island.id, 0.5, 'overload');
      // @ts-expect-error nor for `holdsAgain`
      held.holder.holdsAgain(island.id);
    };
    expect(refusedByTheCompiler).toBeTypeOf('function');
    // The host holds the directory as a holder does (`UniverseHost.u: DirectoryPort`, src/universe/port.ts, on which
    // the own-side forms of a holder's calls are not): in process the same object, and what it says of its islands
    // goes through `holder` with the island's epoch (`host.epochOf`).
    const rg = await hostRig(undefined, { padDuties: false });
    const held: DirectoryPort = rg.host.u;
    // (In process the port is the directory itself, own-side forms and all; behind the proxy and over a mirror,
    // ./portRig.ts, it is another object.)
    if (portKind() === 'direct') {
      // @ts-expect-error the port has no own-side `admit`: a holder's call carries its epoch
      expect(held.admit).toBeTypeOf('function');
      expect(held).toBe(rg.u);
    } else expect(held).not.toBe(rg.u);
    rg.parked('alpha', 'ann', 0);
    rg.parked('parked', 'pat', 400);
    const seat = rg.seat('ann', 'alpha');
    rg.run(1);
    const island = rg.u.islands.get(seat.islandId)!;
    expect(rg.host.epochOf(seat.islandId)).toBe(island.epoch);
    // A call of the holder's surface with the epoch the host holds is answered; with an older one it is refused.
    expect(held.holder.release(seat.islandId, 'parked', island.epoch - 1)).toBe(false);
    expect(island.copies.has('parked')).toBe(true);
    expect(held.holder.release(seat.islandId, 'parked', rg.host.epochOf(seat.islandId))).toBe(true);
    rg.host.dispose();
  });
});
