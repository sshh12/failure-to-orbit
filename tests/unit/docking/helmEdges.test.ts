/**
 * THE HELM'S EDGES (the lead's decision on review 3's findings 5 and 6; the reviewer's probe `p-own`,
 * O3 to O6, made cases - builder 23). The scene of each: a station with two ferries docked at its side ports (Ann's and Bob's),
 * with or without Sam seated in the station.
 *  - O3 THE HELM FOLLOWS LIFE: the capsule of the pilot at the helm is destroyed (the operation a collision makes): she leaves
 *    the helm in that tick, by the rule that passes a helm (`passHelm`, `helmChanged`), to a pilot whose craft lives; her levers
 *    turn nothing.
 *  - O4 A SEAT'S LEVERS ARE WHAT SHE LAST SAID: Ann docks with her translation lever forward; docked, not at the helm, she lets it
 *    go (neutral) - recorded for her seat, not refused - and at her undock her ferry takes what her seat holds now: neutral.
 *  - O5 THE `helm` INPUT NAMES A SEAT'S OWN CONTROL PART: the holder may hand the helm only to a pilot aboard at HER craft and a
 *    part of it she may fly from (a command part or a docking port); and the vessel keeps no record of who is at its helm (review 4's
 *    finding N4: its `helm.accountId`, a second record beside the island's `pilot`, left the vessel's state - the island's alone).
 *  - O6 A `seat` INPUT NAMING ANOTHER'S CRAFT: a craft another account sits in is not hers; refused.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { SimEvent } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
import { decodeIsland, type Island } from '@/sim/island';
import { encodeVessel } from '@/sim/vessel';
import { controls, input, islandAt, loadLibrary, PILOT, setup, type Setup } from '../sim-island/helpers';
import { arm, meet, middle } from './dockScenes';
import { craft, FERRY, lowOrbit, STATION } from './scenes';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

const ANN = PILOT;
const BOB = 'pilot-b';
const SAM = 'pilot-s';
const NEUTRAL = controls();

/** The station (its stages fired as `stationFired` says) with Ann's ferry at side port 1 and Bob's at side port 2, docked. */
function assembly(stationPilot: boolean, stationFired: number): { island: Island; id: string } {
  const orbit = lowOrbit(s.defs, 'earth', 400e3);
  const island = islandAt(s, 'earth');
  const station = craft(s.defs, STATION, 'station', orbit, v3.zero(), v3.zero(), undefined, stationFired);
  const a = craft(s.defs, FERRY, 'a-ferry', orbit, { x: 0, y: 0, z: 60 });
  const b = craft(s.defs, FERRY, 'b-ferry', orbit, { x: 0, y: 0, z: -60 });
  const s1 = arm(station, 'sc-c-port-1');
  const pa = arm(a, 'sc-port');
  meet(station, s1, a, pa, middle(s1, pa));
  const s2 = arm(station, 'sc-c-port-2');
  const pb = arm(b, 'sc-port');
  meet(station, s2, b, pb, middle(s2, pb));
  island.add(station, stationPilot ? { pilot: SAM, attended: true } : {});
  island.add(a, { pilot: ANN, attended: true });
  island.add(b, { pilot: BOB, attended: true });
  let docks = 0;
  for (let i = 0; i < 60 * 120 && docks < 2; i++) docks += island.step().events.filter((e: SimEvent) => e.type === 'docked').length;
  expect(docks).toBe(2);
  expect(island.members).toHaveLength(1);
  return { island, id: island.members[0]!.vessel.id };
}

const helm = (island: Island, id: string, from: string, pilot: string | null, craftId: string | null, controlPartKey: string | null): string => {
  const r = island.applyInput(input(island.tick, { kind: 'helm', vesselId: id, pilot, craftId, controlPartKey }, from));
  return r.accepted ? 'accepted' : r.reason ?? 'refused';
};

/**
 * The vessel keeps NO RECORD of its helm's account - the island's seat at the helm is the one record (`IslandMember.pilot`):
 * until review 4's finding N4 it kept `helm.accountId`, which this check held to be no stale copy; it left the vessel's state
 * (src/sim/vessel/types.ts), so a vessel's helm is where it is flown from and nothing else.
 */
function helmRecordTrue(island: Island): string | null {
  for (const m of island.members) {
    const keys = Object.keys(m.vessel.helm).sort().join(',');
    if (keys !== 'controlPart,craft') return `${m.vessel.id}: the vessel's helm holds ${keys}`;
  }
  return null;
}

describe("the helm's edges (request contact-docking-16)", () => {
  it('O3: the capsule of the pilot at the helm is destroyed - she leaves the helm in that tick, by the rule, to a pilot whose craft lives, and her levers turn nothing', () => {
    const { island, id } = assembly(false, 4);
    const first = island.member(id)!.pilot!;
    expect([ANN, BOB]).toContain(first);
    const other = first === ANN ? BOB : ANN;
    const hers = first === ANN ? 'a-ferry' : 'b-ferry';
    const v = island.member(id)!.vessel;
    const capsule = v.parts.findIndex((p) => p.instanceId === 'sc-capsule' && v.crafts[p.craft]!.craftId === hers);
    expect(capsule).toBeGreaterThanOrEqual(0);
    const slot = island.member(id)!.slot;
    island.applyOp({ op: 'destroy', slot, parts: [capsule], cause: 'collision' });
    // In that tick: the helm is the other pilot's (the only one whose craft lives aboard), told.
    const now = island.members.find((m) => m.pilot !== null && island.seatOf(other)?.vesselId === m.vessel.id);
    expect(now?.pilot, `the helm after ${first}'s capsule was destroyed`).toBe(other);
    expect(island.members.filter((m) => m.pilot === first)).toEqual([]);
    // The part she steered from is gone, and nothing is left for her hands: three seconds of her pitch lever
    // leave the vessel as a copy of the island flown without it, to the bit.
    const seat = island.seatOf(first)!;
    const without = decodeIsland(s.deps, island.encode());
    for (let i = 0; i < 360; i++) {
      if (i % 4 === 0) expect(island.applyInput(input(island.tick, { kind: 'controls', vesselId: seat.vesselId, controls: controls({ pitch: 1 }), sasHold: null }, first)).accepted).toBe(false);
      island.step();
      without.step();
    }
    for (const m of island.members) {
      const o = without.member(m.vessel.id)!.vessel;
      expect([m.vessel.w, m.vessel.q, m.vessel.v], `${m.vessel.id} under her pitch lever`).toEqual([o.w, o.q, o.v]);
    }
    expect(helmRecordTrue(island)).toBeNull();
  });

  it("O4: a lever said while docked is the lever at the undock - Ann's neutral, recorded off the helm, is what her ferry takes", () => {
    const orbit = lowOrbit(s.defs, 'earth', 400e3);
    const make = (): Island => {
      const isl = islandAt(s, 'earth');
      const station = craft(s.defs, STATION, 'station', orbit, v3.zero());
      const a = craft(s.defs, FERRY, 'a-ferry', orbit, { x: 0, y: 0, z: 60 });
      const s1 = arm(station, 'sc-c-port-1');
      const pa = arm(a, 'sc-port');
      meet(station, s1, a, pa, middle(s1, pa));
      isl.add(station, { pilot: SAM, attended: true });
      isl.add(a, { pilot: ANN, attended: true });
      return isl;
    };
    // The step of the hard dock, found on a first flight (the flight is deterministic; bounded at 60 s).
    let dockStep = -1;
    const first = make();
    for (let i = 0; i < 60 * 120 && dockStep < 0; i++) if (first.step().events.some((e) => e.type === 'docked')) dockStep = i;
    expect(dockStep).toBeGreaterThan(3);
    const island = make();
    let docked: string | null = null;
    for (let i = 0; i <= dockStep + 1 && docked === null; i++) {
      // Her last lever while she flies her own ferry, two ticks before the hard dock: the translation lever forward.
      if (i === dockStep - 2) expect(island.applyInput(input(island.tick, { kind: 'controls', vesselId: 'a-ferry', controls: controls({ translate: { x: 0, y: 1, z: 0 } }), sasHold: null }, ANN)).accepted).toBe(true);
      for (const e of island.step().events) if (e.type === 'docked') docked = e.vesselId;
    }
    expect(docked).not.toBeNull();
    expect(island.member(docked!)!.pilot).toBe(SAM);
    // Docked, not at the helm, she lets the lever go: RECORDED for her seat (it steers nothing while Sam has the helm).
    const r = island.applyInput(input(island.tick, { kind: 'controls', vesselId: docked!, controls: NEUTRAL, sasHold: null }, ANN));
    expect(r.accepted, r.reason).toBe(true);
    expect(island.seatOf(ANN)!.controls).toEqual(NEUTRAL);
    for (let i = 0; i < 1200; i++) island.step();
    const u = island.applyInput(input(island.tick, { kind: 'command', vesselId: docked!, command: { kind: 'undock', portId: 'a-ferry/sc-port' } }, ANN));
    expect(u.outcome?.ok, u.outcome?.reason).toBe(true);
    // Her ferry is hers again, at her helm, with the levers her seat holds now: neutral.
    expect(island.member('a-ferry')?.pilot).toBe(ANN);
    expect(island.seatOf(ANN)!.controls).toEqual(NEUTRAL);
  });

  it('O5: the `helm` input hands the helm only to a pilot aboard at her own craft and a part of it she may fly from; the vessel\'s record of its helm is never stale', () => {
    const { island, id } = assembly(true, 3);
    expect(island.member(id)!.pilot).toBe(SAM);
    expect(helm(island, id, ANN, ANN, null, null)).toBe('Not at the helm');
    expect(helm(island, id, SAM, SAM, 'b-ferry', 'b-ferry/sc-capsule')).toBe('Not her craft');
    expect(helm(island, id, SAM, ANN, 'b-ferry', null)).toBe('Not her craft');
    expect(helm(island, id, SAM, ANN, null, 'station/sc-core')).toBe('Not a part of her craft');
    expect(island.member(id)!.pilot).toBe(SAM);
    expect(helmRecordTrue(island)).toBeNull();
    expect(helm(island, id, SAM, ANN, 'a-ferry', 'a-ferry/sc-capsule')).toBe('accepted');
    expect(island.member(id)!.pilot).toBe(ANN);
    expect(helmRecordTrue(island)).toBeNull();
    // She leaves her seat: the helm passes by rule; no record of the vessel names her.
    expect(island.applyInput(input(island.tick, { kind: 'seat', vesselId: id, aboard: false }, ANN)).accepted).toBe(true);
    expect(island.member(id)!.pilot).not.toBe(ANN);
    expect(helmRecordTrue(island)).toBeNull();
    // Bob undocks his own: every piece's record true.
    const u = island.applyInput(input(island.tick, { kind: 'command', vesselId: id, command: { kind: 'undock', portId: 'b-ferry/sc-port' } }, BOB));
    expect(u.outcome?.ok, u.outcome?.reason).toBe(true);
    for (let i = 0; i < 120; i++) island.step();
    expect(helmRecordTrue(island)).toBeNull();
  });

  it("REVIEW 4's N4: THE ACCOUNT AT THE HELM IS THE ISLAND's ALONE - a helm handed by the `helm` input (until N4 the one writer of the vessel's `helm.accountId`) leaves the vessel's bytes those of the same vessel whose helm nobody handed; the island's `pilot` holds who flies it", () => {
    const handed = assembly(true, 3);
    const plain = assembly(true, 3);
    const pilot = handed.island.member(handed.id)!.pilot!;
    // The pilot at the helm hands it to herself, at her own craft and its command part: where it is flown from stays as it was.
    expect(helm(handed.island, handed.id, pilot, pilot, null, null)).toBe('accepted');
    const bytes = (x: { island: Island; id: string }): Uint8Array => encodeVessel(x.island.member(x.id)!.vessel, { defsHash: 'h' });
    expect(Array.from(bytes(handed))).toEqual(Array.from(bytes(plain)));
    expect(handed.island.member(handed.id)!.pilot).toBe(pilot);
    expect(helmRecordTrue(handed.island)).toBeNull();
  });

  it('a craft with several seats takes several people: the second sits beside the first, who keeps the helm; a seat somebody is in is refused', () => {
    const { island, id } = assembly(true, 3);
    const helmOf = island.member(id)!.pilot;
    const sam = island.seatOf(SAM)!;
    expect(island.applyInput(input(island.tick, { kind: 'station', account: ANN, vesselId: id, craftId: null, key: sam.part, item: sam.item, number: 2 }, ANN))).toMatchObject({ accepted: false, reason: 'Somebody sits there' });
    expect(island.seatOf(ANN)).toMatchObject({ craftId: 'a-ferry', number: 1 });
    expect(island.applyInput(input(island.tick, { kind: 'station', account: ANN, vesselId: id, craftId: 'station', key: null, item: null, number: 2 }, ANN)).accepted).toBe(true);
    expect(island.seatOf(ANN)).toMatchObject({ craftId: 'station', number: 2 });
    expect(island.seatOf(ANN)!.station).not.toBe(island.seatOf(SAM)!.station);
    expect(island.member(id)!.pilot).toBe(helmOf);
  });
});
