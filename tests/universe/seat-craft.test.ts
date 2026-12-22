/**
 * EVERY PILOT SITS IN HER OWN CRAFT (request universe-directory-34; the lead's rule after contact-docking's
 * 3a66d9f1: every pilot leaves an undock in her own craft; `sessions.seatCraftOf`).
 *
 * The island seats a pilot whose `seat` input names no craft in the craft of the vessel's helm. An attach gave
 * the island `{ kind: 'seat', vesselId, aboard: true }` and nothing more: an owner who attached to an assembly
 * whose helm is another pilot's craft sat in HER craft, left the undock in it, and his own craft flew on with
 * nobody at its helm. NOW the seat an attach gives names the attaching account's own craft with a command part
 * where the vessel holds a craft with a command part that is not hers; a vessel of hers alone is seated as before
 * (the input names no craft: the helm's craft is hers).
 *
 * THE SCENE: the mated pair of tests/unit/docking/dockSession.ts (the crew ferry `t-dock-tandem` on the port of an
 * Atoll station, the vehicle's second craft) on the low orbit, entered by value; the ferry is Ann's, the station
 * Bob's. Ann attaches (the vacant helm is hers), then Bob. Then Ann, at the helm, undocks.
 */
import { describe, expect, it } from 'vitest';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { assembleVessel, seededCraftIds } from '@/sim/vessel';
import { FERRY_PORT, TANDEM, tandemLibrary } from '../unit/docking/dockSession';
import { HostMessages } from '@/universe/messages';
import { EPOCH, world } from './fixtures';
import { hostRig } from './hostRig';
import { Replica, flyControlTicks } from './replica';

describe('every pilot sits in her own craft (request universe-directory-34)', () => {
  it('TWO OWNERS ATTACH TO ONE ASSEMBLY: each is seated in her own craft (the second one\'s seat input names his craft; the helm stays with the first), and at the undock each leaves in her own craft, at its helm', async () => {
    const { defs, system } = await world();
    const { lib } = tandemLibrary(defs, 'station');
    const rg = await hostRig(undefined, { padDuties: false }, { defs: lib, system, epochTick: EPOCH });
    const ids = seededCraftIds();
    const pair = assembleVessel(lib, TANDEM, { stagesAlreadyFired: 1, craft: { craftId: ids.next(TANDEM), joinedTick: rg.u.liveTick(), ids } });
    expect(pair.crafts.length).toBe(2);
    const [ferry, station] = pair.crafts.map((c) => c.craftId) as [string, string];
    pair.crafts[0]!.ownerId = 'ann';
    pair.crafts[1]!.ownerId = 'bob';
    const speed = Math.sqrt(rg.mu / rg.leo);
    pair.r = { x: rg.leo, y: 0, z: 0 };
    pair.v = { x: 0, y: speed, z: 0 };
    pair.q = quat.identity();
    pair.w = v3.zero();
    pair.hold = null;
    pair.surface = 'none';
    pair.anchor = null;
    rg.u.account('ann');
    rg.u.account('bob');
    rg.host.enter(pair, rg.earth, rg.u.liveTick());
    // (Each craft has a command part: each owner may attach.)
    expect(rg.u.vessels.get(pair.id)!.crafts.map((c) => `${c.craftId} ${c.ownerId} ${c.command}`)).toEqual([`${ferry} ann true`, `${station} bob true`]);
    const { islandId, island } = rg.seat('ann', pair.id);
    rg.seat('bob', pair.id);
    await rg.fly(0.5);
    const seatOf = (p: string): string => {
      const s = island.seatOf(p);
      return s ? `${s.vesselId}/${s.craftId}${island.member(s.vesselId)?.pilot === p ? ' at the helm' : ' aboard'}` : '-';
    };
    // EACH IN HER OWN CRAFT; the helm stays with Ann (Bob's seat does not take an occupied helm).
    expect({ ann: seatOf('ann'), bob: seatOf('bob') }).toEqual({ ann: `${pair.id}/${ferry} at the helm`, bob: `${pair.id}/${station} aboard` });
    // THE INPUT NAMES HIS CRAFT: the seat inputs of the island's journal.
    const seats = rg.journal(islandId).filter((r) => r.kind === 'input' && (r.input as { kind: string }).kind === 'seat').map((r) => r.input as { accountId: string; craftId?: string | null });
    expect(seats.map((s) => `${s.accountId} ${s.craftId ?? 'the helm\'s'}`)).toEqual([`ann ${ferry}`, `bob ${station}`]);
    // THE UNDOCK, by Ann at the helm: each leaves in her own craft.
    const port = pair.parts.find((p) => p.instanceId === FERRY_PORT)!;
    const portKey = `${pair.crafts[port.craft]!.craftId}/${port.instanceId}`;
    const answer = rg.host.input('ann', { kind: 'command', vesselId: pair.id, command: { kind: 'undock', portId: portKey } });
    expect(answer.acceptance).toMatchObject({ accepted: true });
    await rg.fly(1);
    const ann = island.seatOf('ann')!;
    const bob = island.seatOf('bob')!;
    expect(ann.vesselId).not.toBe(bob.vesselId);
    expect({ ann: `${ann.craftId} ${island.member(ann.vesselId)!.vessel.crafts.map((c) => c.craftId).join(',')}`, bob: `${bob.craftId} ${island.member(bob.vesselId)!.vessel.crafts.map((c) => c.craftId).join(',')}` }).toEqual({ ann: `${ferry} ${ferry}`, bob: `${station} ${station}` });
    // Each at the helm of her own (the station's helm was vacant: Bob, aboard it, takes it), and the directory has each pilot in that vessel.
    expect(island.member(ann.vesselId)!.pilot).toBe('ann');
    expect(island.member(bob.vesselId)!.pilot).toBe('bob');
    expect(rg.u.pilots.get('ann')!.vesselId).toBe(ann.vesselId);
    expect(rg.u.pilots.get('bob')!.vesselId).toBe(bob.vesselId);
    rg.host.dispose();
  }, 120_000);

  // REQUEST universe-directory-47, item 2 (the island refuses a seat that names a craft another account sits in, "Another
  // pilot's craft", contact-docking-16). WHAT THE UNIVERSE'S SENDER CHECKS (F21): a pilot is seated only in a vessel
  // where she owns a craft with a command part (`seatPilot`: "Not a craft of this account with a command part"), and her
  // seat names that craft whenever another account owns a command craft of the vessel (`seatCraftOf`) - so every pilot
  // sits in her own craft and no seat can name one another sits in. CAROL, WHO OWNS NO CRAFT OF THE PAIR, is refused by
  // the directory before any seat is given; Ann and Bob are seated, each seat accepted by the island in the craft it names.
  it('A SEAT NEVER NAMES A CRAFT ANOTHER ACCOUNT SITS IN (request universe-directory-47): a pilot who owns no craft of an assembly is refused her attach by the directory; the owners\' seats name their own craft and the island seats each there', async () => {
    const { defs, system } = await world();
    const { lib } = tandemLibrary(defs, 'station');
    const rg = await hostRig(undefined, { padDuties: false }, { defs: lib, system, epochTick: EPOCH });
    const ids = seededCraftIds();
    const pair = assembleVessel(lib, TANDEM, { stagesAlreadyFired: 1, craft: { craftId: ids.next(TANDEM), joinedTick: rg.u.liveTick(), ids } });
    const [ferry, station] = pair.crafts.map((c) => c.craftId) as [string, string];
    pair.crafts[0]!.ownerId = 'ann';
    pair.crafts[1]!.ownerId = 'bob';
    pair.r = { x: rg.leo, y: 0, z: 0 };
    pair.v = { x: 0, y: Math.sqrt(rg.mu / rg.leo), z: 0 };
    pair.q = quat.identity();
    pair.w = v3.zero();
    pair.hold = null;
    pair.surface = 'none';
    pair.anchor = null;
    for (const a of ['ann', 'bob', 'carol']) rg.u.account(a);
    rg.host.enter(pair, rg.earth, rg.u.liveTick());
    rg.u.connect('carol', 'CAROL');
    expect(rg.u.attach('carol', pair.id, null)).toMatchObject({ ok: false, reason: 'Not a craft of this account with a command part' });
    expect(rg.u.vessels.get(pair.id)!.islandId, 'no island was opened for her').toBeNull();
    const { islandId, island } = rg.seat('ann', pair.id);
    rg.seat('bob', pair.id);
    await rg.fly(0.3);
    const seated = (p: string): string => {
      const s = island.seatOf(p);
      return s ? `${s.vesselId}/${s.craftId}` : 'not seated in the island';
    };
    expect({ ann: seated('ann'), bob: seated('bob'), carol: seated('carol') }).toEqual({ ann: `${pair.id}/${ferry}`, bob: `${pair.id}/${station}`, carol: 'not seated in the island' });
    const seats = rg.journal(islandId).filter((r) => r.kind === 'input' && (r.input as { kind: string }).kind === 'seat').map((r) => r.input as { accountId: string; craftId?: string | null });
    expect(seats.map((s) => `${s.accountId} ${s.craftId ?? 'the helm\'s'}`)).toEqual([`ann ${ferry}`, `bob ${station}`]);
    rg.host.dispose();
  }, 120_000);

  /**
   * THE SAME SCENE WITH A SESSION EACH, FED THE STREAM ALONE, BEFORE AND AFTER PROTOCOL 10's CARRIER (request
   * universe-directory-43; the lead's count for F19's item 1: the islandEnter of a docking and seat scene must fall to
   * the entries alone). Bob's seat is an island input (Ann was sent the island for it), Ann's undock a command (Bob
   * was); carried, each is an `input` operation, and each replica is the island at every pass end of the flight.
   */
  it.each([
    ['the stream of protocol 9 (carryInputs false)', false],
    ['protocol 10\'s carrier (carryInputs true)', true],
  ])('a seat and an undock, %s: the islandEnter of each session, and each replica the island at every pass end', async (_stream, carryInputs) => {
    const { defs, system } = await world();
    const { lib } = tandemLibrary(defs, 'station');
    const rg = await hostRig(undefined, { padDuties: false, recordOps: true }, { defs: lib, system, epochTick: EPOCH });
    const feed = new HostMessages(rg.host, { carryInputs });
    const ids = seededCraftIds();
    const pair = assembleVessel(lib, TANDEM, { stagesAlreadyFired: 1, craft: { craftId: ids.next(TANDEM), joinedTick: rg.u.liveTick(), ids } });
    pair.crafts[0]!.ownerId = 'ann';
    pair.crafts[1]!.ownerId = 'bob';
    pair.r = { x: rg.leo, y: 0, z: 0 };
    pair.v = { x: 0, y: Math.sqrt(rg.mu / rg.leo), z: 0 };
    pair.q = quat.identity();
    pair.w = v3.zero();
    pair.hold = null;
    pair.surface = 'none';
    pair.anchor = null;
    rg.u.account('ann');
    rg.u.account('bob');
    rg.host.enter(pair, rg.earth, rg.u.liveTick());
    const { islandId } = rg.seat('ann', pair.id);
    const ann = new Replica(rg, feed, 'ann');
    const bob = new Replica(rg, feed, 'bob');
    ann.sync();
    rg.seat('bob', pair.id);
    let compared = 0;
    const each = (): void => {
      ann.sync();
      bob.sync();
      const h = rg.host.islands.get(islandId)!;
      for (const r of [ann, bob]) {
        if (!r.island) continue;
        expect(r.island.tick).toBe(h.island.tick);
        expect(r.island.replicatedHash(), `${r.accountId}'s replica at ${h.island.tick}`).toBe(h.island.replicatedHash());
        compared++;
      }
    };
    await flyControlTicks(rg, 0.5, each);
    const port = pair.parts.find((p) => p.instanceId === FERRY_PORT)!;
    // (Ann's session presses it: her replica applies her own command at its stamp, as a client does.)
    ann.press({ kind: 'command', vesselId: pair.id, command: { kind: 'undock', portId: `${pair.crafts[port.craft]!.craftId}/${port.instanceId}` } });
    await flyControlTicks(rg, 1.5, each);
    const h = rg.host.islands.get(islandId)!;
    expect(h.island.seatOf('ann')!.vesselId).not.toBe(h.island.seatOf('bob')!.vesselId);
    // BEFORE: Ann is sent the island again for Bob's seat, Bob for Ann's undock. AFTER: each entered once, nothing more.
    expect(ann.reasons()).toEqual(carryInputs ? [['entered', 1]] : [['entered', 1], ['input seat', 1]]);
    expect(bob.reasons()).toEqual(carryInputs ? [['entered', 1]] : [['entered', 1], ['command lights', 1]]);
    expect(compared).toBeGreaterThan(100);
    console.info(`seat and undock, ${carryInputs ? 'carried' : 'protocol 9'}: islandEnter ann ${JSON.stringify(ann.reasons())}, bob ${JSON.stringify(bob.reasons())}; carried inputs handed ann ${ann.inputs}, bob ${bob.inputs}; ${compared} pass ends compared`);
    rg.host.dispose();
  }, 120_000);
});
