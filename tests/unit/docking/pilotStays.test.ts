/**
 * A PILOT STAYS WITH HER CRAFT THROUGH A DOCK AND AN UNDOCK (the lead's rule of 2026-12-03; request
 * contact-docking-2, the universe's builder F13): a ferry of 11 t docks to a station of 15 t that nobody flies.
 * The station is the dock's base (the heavier), the ferry's vessel is absorbed, and the base's vacant helm goes
 * to the ferry's pilot. THE HELM SHE HAD COMES WITH HER: the merged vessel is flown from the part she flew her
 * ferry from, and its stage presses act on her craft's stage stack. AT THE UNDOCK the vessel object stays with
 * the piece that holds the assembly's first part (the station), the helm with the piece that holds the part it is
 * flown from (her ferry) - and the pilot and her seat go with the helm: she leaves in her ferry, a vessel of
 * its own id again, and the station is left as it was before she came, with nobody at its helm. (As built
 * before, the island seated her in the station's piece and her ferry left unattended with her capsule.) A
 * replica that applies the server's operations and the undock command follows all of it to the hash.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { SimEvent } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
import { decodeIsland, type AppliedOp } from '@/sim/island';
import { partKeyOf } from '@/sim/vessel/ids';
import { input, islandAt, loadLibrary, PILOT, replicaAgrees, setup, stepBoth, type Setup } from '../sim-island/helpers';
import { arm, meet, middle } from './dockScenes';
import { craft, FERRY, lowOrbit, STATION } from './scenes';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

describe('a pilot stays with her craft', () => {
  it('a piloted ferry docks to a heavier station nobody flies: she flies the assembly from her own part, and at the undock she leaves in her ferry; a replica follows to the hash', () => {
    const orbit = lowOrbit(s.defs, 'earth', 400e3);
    const server = islandAt(s, 'earth');
    const station = craft(s.defs, STATION, 'station', orbit, v3.zero());
    const ferry = craft(s.defs, FERRY, 'visitor', orbit, { x: 0, y: 0, z: 40 });
    const pa = arm(station, 'sc-c-port-1');
    const pb = arm(ferry, 'sc-port');
    meet(station, pa, ferry, pb, middle(pa, pb));
    server.add(station);
    server.add(ferry, { pilot: PILOT, attended: true });
    server.recordOps = true;
    // What she flies her ferry by, before the dock: the part her helm is on, and her craft.
    const herPart = partKeyOf(ferry, ferry.helm.controlPart);
    const herCraft = ferry.crafts[ferry.helm.craft]!.craftId;
    expect(herCraft).toBe('visitor');
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    let docked: Extract<SimEvent, { type: 'docked' }> | null = null;
    for (let i = 0; i < 40 * 120 && docked === null; i++) {
      const both = stepBoth(server, replica, pending);
      for (const e of both.server.events) if (e.type === 'docked') docked = e;
      if (server.tick % 4 === 0) expect(replicaAgrees(server, replica), `control tick +${i}`).toBeNull();
    }
    expect(docked, 'the two ports reach the hard dock').not.toBeNull();
    expect(docked!.absorbedVesselId).toBe('visitor');
    const assemblyId = docked!.vesselId;
    for (const island of [server, replica]) {
      const assembly = island.member(assemblyId)!;
      // THE BASE'S VACANT HELM IS HERS, AND IT IS THE HELM SHE HAD: her craft, the part she flew from.
      expect(assembly.pilot).toBe(PILOT);
      expect(island.seatOf(PILOT)?.vesselId).toBe(assemblyId);
      expect(assembly.vessel.crafts[assembly.vessel.helm.craft]!.craftId).toBe(herCraft);
      expect(partKeyOf(assembly.vessel, assembly.vessel.helm.controlPart)).toBe(herPart);
    }
    for (let i = 0; i < 16; i++) stepBoth(server, replica, pending);
    expect(replica.hash()).toBe(server.hash());
    // THE UNDOCK, by her command at her own port, on both (a command is applied by every holder of the island).
    const port = partKeyOf(server.member(assemblyId)!.vessel, server.member(assemblyId)!.vessel.parts.findIndex((p) => p.instanceId === 'sc-port' && server.member(assemblyId)!.vessel.crafts[p.craft]!.craftId === 'visitor'));
    for (const island of [server, replica]) {
      expect(island.applyInput(input(island.tick, { kind: 'command', vesselId: assemblyId, command: { kind: 'undock', portId: port } })).outcome).toMatchObject({ ok: true });
    }
    for (const island of [server, replica]) {
      // SHE LEAVES IN HER FERRY: a vessel of the ferry's own id again, hers to fly, attended; her capsule is in it.
      expect(island.seatOf(PILOT)?.vesselId).toBe('visitor');
      const hers = island.member('visitor')!;
      expect(hers.pilot).toBe(PILOT);
      expect(hers.attended).toBe(true);
      expect(partKeyOf(hers.vessel, hers.vessel.helm.controlPart)).toBe(herPart);
      expect(hers.vessel.parts.some((p) => p.command !== null)).toBe(true);
      // THE STATION IS LEFT AS IT WAS BEFORE SHE CAME: its own id, nobody at its helm, unattended.
      const left = island.member('station')!;
      expect(left.pilot).toBeNull();
      expect(left.attended).toBe(false);
      expect(island.member(assemblyId)).toBeNull();
    }
    // Her levers reach her ferry and nothing else. A PILOT's INPUT IS ADDRESSED TO HER SEAT: levers
    // naming the station are HERS - the stated id is her belief and decides nothing - latched in her seat in her ferry; the
    // station, which nobody flies, is steered by nobody.
    for (const island of [server, replica]) {
      expect(island.applyInput(input(island.tick, { kind: 'controls', vesselId: 'visitor', controls: { pitch: 0.25, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 0 }, sasHold: null })).accepted).toBe(true);
      expect(island.applyInput(input(island.tick, { kind: 'controls', vesselId: 'station', controls: { pitch: 0.5, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 0 }, sasHold: null })).accepted).toBe(true);
      expect(island.seatOf(PILOT)).toMatchObject({ vesselId: 'visitor' });
      expect(island.seatOf(PILOT)!.controls.pitch).toBeCloseTo(0.5, 2);
      expect(island.member('station')!.pilot).toBeNull();
    }
    for (let i = 0; i < 240; i++) {
      stepBoth(server, replica, pending);
      if (server.tick % 4 === 0) expect(replicaAgrees(server, replica), `after the undock, control tick +${i}`).toBeNull();
    }
    expect(replica.members.map((m) => `${m.vessel.id}:${m.pilot ?? '-'}`)).toEqual(server.members.map((m) => `${m.vessel.id}:${m.pilot ?? '-'}`));
  });

  it('a ferry that is the base (its target the lighter) keeps its helm and its seat as before: nothing of the rule applies', () => {
    const orbit = lowOrbit(s.defs, 'earth', 400e3);
    const island = islandAt(s, 'earth');
    // Two ferries of one mass: the base is the one of the lower id, 'a-ferry', which the pilot flies.
    const mine = craft(s.defs, FERRY, 'a-ferry', orbit, v3.zero());
    const other = craft(s.defs, FERRY, 'b-ferry', orbit, { x: 0, y: 0, z: 40 });
    const pa = arm(mine, 'sc-port');
    const pb = arm(other, 'sc-port');
    meet(mine, pa, other, pb, middle(pa, pb));
    island.add(mine, { pilot: PILOT, attended: true });
    island.add(other);
    const herPart = partKeyOf(mine, mine.helm.controlPart);
    let docked: Extract<SimEvent, { type: 'docked' }> | null = null;
    for (let i = 0; i < 40 * 120 && docked === null; i++) for (const e of island.step().events) if (e.type === 'docked') docked = e;
    expect(docked?.absorbedVesselId).toBe('b-ferry');
    const assembly = island.member(docked!.vesselId)!;
    expect(assembly.pilot).toBe(PILOT);
    expect(partKeyOf(assembly.vessel, assembly.vessel.helm.controlPart)).toBe(herPart);
    const port = partKeyOf(assembly.vessel, assembly.vessel.parts.findIndex((p) => p.instanceId === 'sc-port' && assembly.vessel.crafts[p.craft]!.craftId === 'a-ferry'));
    expect(island.applyInput(input(island.tick, { kind: 'command', vesselId: docked!.vesselId, command: { kind: 'undock', portId: port } })).outcome).toMatchObject({ ok: true });
    expect(island.seatOf(PILOT)?.vesselId).toBe('a-ferry');
    expect(island.member('a-ferry')!.pilot).toBe(PILOT);
    expect(island.member('b-ferry')!.pilot).toBeNull();
  });
});
