/**
 * WHAT THE HOST SAYS OF A QUEUED INPUT IS WHAT THE ISLAND DOES WITH IT (request universe-directory-54; the island's law of an
 * input's address, contact-docking-23, 0b2e11a2: a pilot's command, levers and reference are addressed to HER SEAT at the
 * stamp and applied in the member that seat is in, whatever became of the id the input named). `UniverseHost.dropQueued`
 * told a pilot 'dropped' of every input queued under an id that left the island's rows - a dock or an undock renames the
 * vessel (`renamed`) - while the island applied it at its stamp in the member her seat had gone to. Switch `ack.seatAddress`.
 *
 * THE FLIGHT (the client's smallest, tests/unit/client/commandAddress.test.ts, "through her own undock"): the mated pair of
 * tests/unit/docking/dockSession.ts on the low orbit (Ann's crew ferry on the port of Bob's Atoll core), Ann seated at its
 * helm, on a SHARED host, a pass every 12 ticks of up-time. Her undock stamped 24 ticks ahead of her clock, and given with it,
 * naming THE PAIR, her fine control stamped after the undock's tick: answered 'queued', the island applies it to HER FERRY at
 * its stamp - and she is told nothing more of it ('dropped' never). The other side: an input of a pilot whose seat goes with
 * the vessel that leaves (the island closed under her) is still told 'dropped' (./input-route.test.ts, `ack.dropped`).
 */
import { describe, expect, it } from 'vitest';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import type { InputFate } from '@/universe/host';
import { assembleVessel, assemblyId, seededCraftIds } from '@/sim/vessel';
import { armPort } from '@/sim/vessel/modules/dockingPortState';
import { FERRY_PORT, STATION_PORT, TANDEM, tandemLibrary } from '../unit/docking/dockSession';
import { EPOCH, TPS, world } from './fixtures';
import { hostRig } from './hostRig';

/** A shard's pass, ticks of up-time. */
const PASS = 12;
const PRESS_AT = 30;
const UNDOCK_LEAD = 24;
/** Her fine control is stamped this many ticks after the undock's stamp. */
const AFTER_UNDOCK = 8;

interface Told {
  seq: number;
  fate: InputFate | undefined;
  appliedTick: number;
}

describe('what the host says of a queued input is what the island does with it (request universe-directory-54)', () => {
  it("THROUGH HER OWN UNDOCK: Ann's fine control, taken naming the mated pair and stamped after her undock, is answered 'queued' and never 'dropped' - the island applies it to her ferry at its stamp, the member her seat is in", async () => {
    const { defs, system } = await world();
    const { lib } = tandemLibrary(defs, 'station', 0);
    const rg = await hostRig(undefined, { padDuties: false, recordOps: true, shared: true }, { defs: lib, system, epochTick: EPOCH });
    const ids = seededCraftIds();
    const pair = assembleVessel(lib, TANDEM, { stagesAlreadyFired: 1, craft: { craftId: ids.next(TANDEM), joinedTick: rg.u.liveTick(), ids } });
    const annCraft = pair.crafts[0]!.craftId;
    // (AN ASSEMBLY, as the client's flight has it - `a~t-dock-tandem~<tick>`, the id two vessels that dock are given: at the
    // undock each piece of one craft bears its craft's id, and the assembly's id leaves the rows, `renamed`. Assembled whole,
    // the pair bears its first craft's id, and Ann's ferry keeps it at the undock.)
    pair.id = assemblyId(annCraft, pair.crafts[1]!.craftId, rg.u.liveTick());
    const pairId = pair.id;
    pair.crafts[0]!.ownerId = 'ann';
    pair.crafts[1]!.ownerId = 'bob';
    pair.r = { x: rg.leo, y: 0, z: 0 };
    pair.v = { x: 0, y: Math.sqrt(rg.mu / rg.leo), z: 0 };
    pair.q = quat.identity();
    pair.w = v3.zero();
    pair.hold = null;
    pair.surface = 'none';
    pair.anchor = null;
    for (const id of [FERRY_PORT, STATION_PORT]) armPort(pair, pair.parts.findIndex((p) => p.instanceId === id), true);
    rg.u.account('ann');
    rg.u.account('bob');
    rg.host.enter(pair, rg.earth, rg.u.liveTick());
    rg.seat('ann', pairId);
    const port = pair.parts.find((p) => p.instanceId === FERRY_PORT)!;
    const portKey = `${pair.crafts[port.craft]!.craftId}/${port.instanceId}`;
    const told: Told[] = [];
    rg.host.taps.push({ inputApplied: (account, _island, seq, _stamp, appliedTick, fate) => void (account === 'ann' && told.push({ seq, fate, appliedTick })) });
    const base = rg.time.upMs();
    let fine = -1;
    let stamp = -1;
    for (let k = 1; k < 4 * TPS; k++) {
      rg.time.advance(base + (k * 1000) / TPS + 0.001 - rg.time.upMs());
      if (k === PRESS_AT) {
        stamp = rg.u.liveTick() + UNDOCK_LEAD;
        expect(rg.host.input('ann', { kind: 'command', vesselId: pairId, command: { kind: 'undock', portId: portKey } }, stamp).acceptance.accepted).toBe(true);
      }
      if (k === PRESS_AT + PASS) {
        // TAKEN NAMING THE PAIR (the island has not undocked yet), STAMPED AFTER THE UNDOCK - within the round trip the clock allows.
        expect(rg.u.liveTick() + rg.u.rules.time.roundTripAllowance * TPS, 'its stamp within the clock\'s round trip').toBeGreaterThan(stamp + AFTER_UNDOCK);
        expect(rg.host.islandOfMember(pairId)?.island.member(pairId), 'the pair stands: the undock is ahead').toBeTruthy();
        const answer = rg.host.input('ann', { kind: 'command', vesselId: pairId, command: { kind: 'fineControl', on: true } }, stamp + AFTER_UNDOCK);
        expect(answer.acceptance.accepted).toBe(true);
        expect(answer.fate, 'answered queued: the island stands before its stamp').toBe('queued');
        fine = answer.seq;
      }
      if (k % PASS === 0) await rg.host.runAwaited({ upMs: rg.time.upMs() });
    }
    const h = rg.host.islandOfMember(rg.u.pilots.get('ann')!.vesselId!)!;
    expect(h.island.tick, 'flown past the stamp').toBeGreaterThan(stamp + AFTER_UNDOCK + TPS);
    // THE UNDOCK HAPPENED: her seat is in her ferry, which holds her craft alone; the pair's id is gone.
    const seat = h.island.seatOf('ann')!;
    const ferry = h.island.member(seat.vesselId)!;
    expect(ferry.vessel.crafts.map((c) => c.craftId), 'her seat is in her ferry alone').toEqual([annCraft]);
    expect(h.island.member(pairId), `the pair "${pairId}" is no member: undocked (members ${h.island.members.map((m) => `${m.vessel.id}[${m.vessel.crafts.map((c) => c.craftId)}]`).join(' ')}; her seat ${seat.vesselId})`).toBeNull();
    expect(rg.u.vessels.get(pairId)?.status, 'the pair\'s row is a tombstone: the dock\'s id left the rows').toBe('tombstone');
    // THE ISLAND APPLIED IT, IN HER FERRY.
    expect(ferry.vessel.fineControl, 'her ferry has fine control: the island applied the command at its stamp').toBe(true);
    // AND THE HOST SAID SO, AND NOTHING ELSE.
    const ofIt = told.filter((t) => t.seq === fine);
    expect(ofIt.map((t) => t.fate), "what Ann was told of her fine control: 'queued', never 'dropped'").toEqual(['queued']);
    rg.host.dispose();
  }, 120_000);
});
