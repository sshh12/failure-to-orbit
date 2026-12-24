/**
 * A PILOT'S COMMANDS OF HER OWN CRAFT (the lead's decisions of 2026-12-08 on review 2's findings 2 and 3; ARCHITECTURE 7.5,
 * "craft sovereignty: each owner's commands for their own craft are always accepted"; `command` of src/sim/island/commands.ts).
 *
 * THE SEAT'S CRAFT, ALWAYS (finding 3): `stage` and `abort` fire the stack and the abort sequence of THE CRAFT HER SEAT
 * SITS IN, and `controlPoint` chooses a part of HER craft - whatever craft the helm is of, however the helm came to her (the
 * host's `helm` input without a craft, as the package's sovereignty case passes it; a seat taken again onto a helm its
 * holder left). Her control point is her seat's (island codec version 5).
 *
 * THE SCENE (the reviewer's `n-sovereignty` S2, S2b): an Atoll station with its last stage unfired, flown by its owner Sam,
 * and two crew ferries docked at two of its side ports, Ann's and Bob's: one vessel of three craft.
 */
import { helmAlone, said } from '../../support/said';
import { beforeAll, describe, expect, it } from 'vitest';
import type { SimEvent } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
import { decodeIsland, type Island, type SeatCommand } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';
import { HOST, input, islandAt, loadLibrary, PILOT, setup, type Setup } from '../sim-island/helpers';
import { arm, meet, middle } from './dockScenes';
import { craft, FERRY, lowOrbit, STATION } from './scenes';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

const ANN = PILOT;
const BOB = 'pilot-b';
const SAM = 'pilot-s';

/** The station (stages fired as `stationFired` says; 3: its last stage unfired) with Ann's ferry at side port 1 and Bob's at side port 2, flown to both hard docks. */
function assembly(stationPilot: boolean, stationFired = 3): { island: Island; id: string } {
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

/** A command of an account at the island's tick: the outcome's reason, 'ok', or the refusal's reason; the events of an accepted one. */
function command(island: Island, id: string, accountId: string, c: object): { said: string; events: SimEvent[] } {
  const r = island.applyInput(input(island.tick, { kind: 'command', vesselId: id, command: c } as never, accountId));
  if (!r.accepted) return { said: r.reason ?? 'refused', events: [] };
  return { said: r.outcome?.ok ? 'ok' : (r.outcome?.reason ?? 'refused'), events: r.report?.events ?? [] };
}

/** Each craft's next stage and its lockout, by craft id, over every member. */
function stacks(island: Island): Map<string, { next: number; lockout: number }> {
  const out = new Map<string, { next: number; lockout: number }>();
  for (const m of island.members) for (const c of m.vessel.crafts) out.set(c.craftId, { next: c.nextStage, lockout: c.stageLockout });
  return out;
}

/** The pilot at the helm hands it to an account aboard (the `helm` input is the holder's). */
function handOver(island: Island, id: string, to: string): void {
  const holder = island.member(id)!.pilot!;
  expect(island.applyInput(input(island.tick, { kind: 'helm', vesselId: id, pilot: to, craftId: null, controlPartKey: null }, holder)).accepted).toBe(true);
  expect(island.member(id)!.pilot).toBe(to);
}

const helmPart = (island: Island, id: string): string => {
  const v: Vessel = island.member(id)!.vessel;
  return `${v.crafts[v.parts[v.helm.controlPart]!.craft]!.craftId}/${v.parts[v.helm.controlPart]!.instanceId}`;
};

describe("the seat's craft, always: stage, abort and the control point act on the craft her seat sits in", () => {
  it('THE HELM HANDED OVER WITHOUT A CRAFT (S2; the reviewer passed it by the host): her control point is a part of her craft; her stage fires her stack, never the station\'s', () => {
    const { island, id } = assembly(true);
    expect(island.member(id)!.pilot).toBe(SAM);
    handOver(island, id, ANN);
    expect(command(island, id, ANN, { kind: 'controlPoint', partKey: 'station/sc-core' }).said).toBe('No such part on this craft');
    expect(command(island, id, ANN, { kind: 'controlPoint', partKey: 'a-ferry/sc-capsule' }).said).toBe('ok');
    expect(helmPart(island, id)).toBe('a-ferry/sc-capsule');
    const before = stacks(island);
    const r = command(island, id, ANN, { kind: 'stage' });
    expect(r.said).toBe('ok');
    const after = stacks(island);
    // Her stack moved by one stage; the station's and Bob's did not; the stage the station's stack holds next was not fired.
    expect(after.get('a-ferry')!.next).toBe(before.get('a-ferry')!.next + 1);
    expect(after.get('station')).toEqual(before.get('station'));
    expect(after.get('b-ferry')).toEqual(before.get('b-ferry'));
    expect(r.events.filter((e) => e.type === 'stageFired').map((e) => (e as { label: string }).label)).toEqual(['Service module jettison']);
  });

  it('A HELM ITS HOLDER LEFT, TAKEN BY A SEAT AGAIN (S2b): her stage fires her stack; her abort runs her craft\'s sequence', () => {
    const { island, id } = assembly(true);
    expect(island.applyInput(input(island.tick, { kind: 'seat', vesselId: id, aboard: false }, SAM)).accepted).toBe(true);
    expect(island.applyInput(input(island.tick, { kind: 'seat', vesselId: id, aboard: true, craftId: 'a-ferry' }, ANN)).accepted).toBe(true);
    const ann = island.seatOf(ANN)!;
    expect(ann.craftId).toBe('a-ferry');
    // The helm its holder left is hers (a vacant helm is taken at once); the helm's craft was the station's.
    expect(island.member(ann.vesselId)!.pilot).toBe(ANN);
    const before = stacks(island);
    const r0 = command(island, ann.vesselId, ANN, { kind: 'stage' });
    expect(r0.said).toBe('ok');
    const after = stacks(island);
    expect(after.get('a-ferry')!.next).toBe(before.get('a-ferry')!.next + 1);
    expect(after.get('station')).toEqual(before.get('station'));
    expect(r0.events.filter((e) => e.type === 'stageFired').map((e) => (e as { label: string }).label)).toEqual(['Service module jettison']);
    // The abort, on a fresh assembly at the same helm: her craft's sequence and lockout, nobody else's.
    const second = assembly(true);
    handOver(second.island, second.id, ANN);
    const was = stacks(second.island);
    const r = command(second.island, second.id, ANN, { kind: 'abort' });
    expect(r.said).toBe('ok');
    const now = stacks(second.island);
    expect(now.get('a-ferry')!.lockout).toBeGreaterThan(0);
    expect(now.get('station')).toEqual(was.get('station'));
    expect(now.get('b-ferry')).toEqual(was.get('b-ferry'));
  });

  it('HER CONTROL POINT IS HER SEAT\'S (island codec version 5): set at the helm to her port, it is the helm\'s control part, and it survives the island\'s bytes', () => {
    const { island, id } = assembly(true);
    handOver(island, id, ANN);
    expect(command(island, id, ANN, { kind: 'controlPoint', partKey: 'a-ferry/sc-port' }).said).toBe('ok');
    expect(island.seatOf(ANN)!.controlPart).toBe('a-ferry/sc-port');
    expect(helmPart(island, id)).toBe('a-ferry/sc-port');
    const copy = decodeIsland(s.deps, island.encode());
    expect(copy.seatOf(ANN)!.controlPart).toBe('a-ferry/sc-port');
    expect(copy.hash()).toBe(island.hash());
    // Back to her command part.
    expect(command(island, id, ANN, { kind: 'controlPoint', partKey: null }).said).toBe('ok');
    expect(island.seatOf(ANN)!.controlPart).toBeNull();
    expect(helmPart(island, id)).toBe('a-ferry/sc-capsule');
  });
});

describe("her own craft's commands from her seat, at the helm or not; the helm passes by rule", () => {
  it('stages, ports, legs and lamps are of whoever sits in the craft; what turns the whole ship is the helm alone', () => {
    const all: SeatCommand[] = [
      { kind: 'stage' }, { kind: 'abort' }, { kind: 'legs' }, { kind: 'lights' }, { kind: 'armPort', portId: 'a/b', armed: true }, { kind: 'undock', portId: 'a/b' }, { kind: 'controlPoint', partKey: null },
      { kind: 'sas', on: true }, { kind: 'sasMode', mode: 'stability' }, { kind: 'rcs', on: true }, { kind: 'fineControl', on: true }, { kind: 'reference', reference: 'orbit' },
    ];
    expect(all.filter(helmAlone).map((c) => c.kind)).toEqual(['sas', 'sasMode', 'rcs', 'fineControl', 'reference']);
  });

  it('TWO VISITORS AT A STATION NOBODY IS ABOARD (S3): THE ONE NOT AT THE HELM UNDOCKS FIRST, and flies off at the helm of her own ferry; the other keeps the helm of the rest', () => {
    const { island, id } = assembly(false, 4);
    const first = island.member(id)!.pilot!;
    const [them, theirs] = first === ANN ? [BOB, 'b-ferry'] : [ANN, 'a-ferry'];
    expect(command(island, id, them, { kind: 'undock', portId: `${theirs}/sc-port` }).said).toBe('ok');
    expect(island.members).toHaveLength(2);
    expect(island.seatOf(them)).toMatchObject({ vesselId: theirs, craftId: theirs });
    expect(island.member(theirs)!.pilot).toBe(them);
    const rest = island.members.find((m) => m.vessel.id !== theirs)!.vessel.id;
    expect(island.member(rest)!.pilot).toBe(first);
  });

  it("THE STATION FLOWN BY ITS OWNER (S2): a visitor who is not at the helm arms her port, fires her stack, switches her lights and undocks her ferry; what moves the whole vessel she may not; the owner's stack and lights are his", () => {
    const { island, id } = assembly(true);
    expect(island.member(id)!.pilot).toBe(SAM);
    expect(command(island, id, ANN, { kind: 'armPort', portId: 'a-ferry/sc-port', armed: true }).said).toBe('ok');
    expect(command(island, id, ANN, { kind: 'armPort', portId: 'station/sc-c-port-3', armed: true }).said).toBe('Not a port of your craft');
    for (const c of [{ kind: 'sas', on: true }, { kind: 'sasMode', mode: 'prograde' }, { kind: 'rcs', on: true }, { kind: 'fineControl', on: true }]) expect(command(island, id, ANN, c).said).toBe('Not at the helm');
    expect(command(island, id, ANN, { kind: 'legs' }).said).toBe('No landing legs');
    // Her lights: hers only (the station's stay as its owner left them).
    const lamps = (craftId: string): boolean[] => {
      const v = island.member(island.seatOf(ANN)!.vesselId)!.vessel;
      return v.parts.filter((p) => v.crafts[p.craft]!.craftId === craftId).flatMap((p) => p.modules.filter((m) => m.type === 'light').map((m) => (m as { on: boolean }).on));
    };
    const stationLamps = lamps('station');
    expect(stationLamps.length).toBeGreaterThan(0);
    expect(lamps('a-ferry').length).toBeGreaterThan(0);
    expect(lamps('a-ferry').some((on) => on)).toBe(false);
    expect(command(island, id, ANN, { kind: 'lights' }).said).toBe('ok');
    expect(lamps('station')).toEqual(stationLamps);
    expect(lamps('a-ferry').every((on) => on)).toBe(true);
    const before = stacks(island);
    const staged = command(island, id, ANN, { kind: 'stage' });
    expect(staged.said).toBe('ok');
    expect(staged.events.filter((e) => e.type === 'stageFired').map((e) => (e as { label: string }).label)).toEqual(['Service module jettison']);
    expect(stacks(island).get('station')).toEqual(before.get('station'));
    expect(island.member(island.seatOf(SAM)!.vesselId)!.pilot).toBe(SAM);
    // Her undock, not at the helm: she leaves at the helm of her own ferry; Sam keeps his.
    const asm = island.seatOf(ANN)!.vesselId;
    expect(command(island, asm, ANN, { kind: 'undock', portId: 'a-ferry/sc-port' }).said).toBe('ok');
    const hers = island.seatOf(ANN)!.vesselId;
    expect(hers).not.toBe(island.seatOf(SAM)!.vesselId);
    expect(island.member(hers)!.pilot).toBe(ANN);
    expect(island.member(island.seatOf(SAM)!.vesselId)!.pilot).toBe(SAM);
    // An account commands nothing of a vessel she is not aboard. A PILOT's INPUT IS ADDRESSED TO HER SEAT:
    // a command naming Sam's vessel is HERS - the stated id is her belief and decides nothing - applied to
    // the member her seat is in (her stage there is locked out after the one she fired; her SAS is her ferry's helm's), and
    // Sam's stack and switches are untouched. An account with no seat in the island commands nothing at all, as before.
    const sams = island.seatOf(SAM)!.vesselId;
    const samsBefore = { stack: stacks(island).get('station'), sas: island.member(sams)!.vessel.sas.enabled };
    expect(command(island, sams, ANN, { kind: 'stage' }).said).toBe('Staging locked out');
    expect(command(island, sams, ANN, { kind: 'sas', on: true }).said).toBe('ok');
    expect(island.member(hers)!.vessel.sas.enabled).toBe(true);
    expect({ stack: stacks(island).get('station'), sas: island.member(sams)!.vessel.sas.enabled }).toEqual(samsBefore);
    expect(command(island, sams, 'nobody', { kind: 'stage' }).said).toBe('Not aboard this vessel');
    expect(command(island, sams, 'nobody', { kind: 'sas', on: true }).said).toBe('Not aboard this vessel');
  });

  it('THE HELM VACATED AND PASSED BY RULE: to the pilot aboard whose craft holds the root, else the first aboard; told; the hand-over is the holder\'s alone, to a pilot aboard', () => {
    const { island, id } = assembly(true);
    expect(island.member(id)!.vessel.crafts[island.member(id)!.vessel.parts[0]!.craft]!.craftId).toBe('station');
    // Only the holder hands the helm over, and only to a pilot aboard.
    expect(island.applyInput(input(island.tick, { kind: 'helm', vesselId: id, pilot: ANN, craftId: null, controlPartKey: null }, BOB)).reason).toBe('Not at the helm');
    expect(island.applyInput(input(island.tick, { kind: 'helm', vesselId: id, pilot: 'nobody', craftId: null, controlPartKey: null }, SAM)).reason).toBe('The helm is handed to a pilot aboard');
    expect(island.applyInput(input(island.tick, { kind: 'helm', vesselId: id, pilot: ANN, craftId: null, controlPartKey: null }, HOST)).reason).toBe('Not at the helm');
    handOver(island, id, ANN);
    expect(helmPart(island, id)).toBe('a-ferry/sc-capsule');
    // Ann leaves her seat: the helm passes AT ONCE to Sam, whose craft holds the root, at his craft; told.
    const left = island.applyInput(input(island.tick, { kind: 'seat', vesselId: id, aboard: false }, ANN));
    expect(left.accepted).toBe(true);
    expect(island.member(id)!.pilot).toBe(SAM);
    expect(helmPart(island, id)).toBe('station/sc-core');
    // Sam leaves: nobody's craft holds the root, so the first pilot aboard - Bob - at his craft.
    const r = island.applyInput(input(island.tick, { kind: 'seat', vesselId: id, aboard: false }, SAM));
    expect(r.accepted).toBe(true);
    expect(island.member(id)!.pilot).toBe(BOB);
    expect(helmPart(island, id)).toBe('b-ferry/sc-capsule');
    // The last leaves: vacant; the first pilot seated takes it.
    island.applyInput(input(island.tick, { kind: 'seat', vesselId: id, aboard: false }, BOB));
    expect(island.member(id)!.pilot).toBeNull();
    expect(island.applyInput(input(island.tick, { kind: 'seat', vesselId: id, aboard: true, craftId: 'station' }, SAM)).accepted).toBe(true);
    expect(island.member(id)!.pilot).toBe(SAM);
  });

  it('THE HELM\'S HOLDER UNDOCKS: the helm of the vessel she left passes by rule (to the owner whose craft holds the root), told by `helmChanged` in the step', () => {
    const { island, id } = assembly(true);
    handOver(island, id, BOB);
    const r = island.applyInput(input(island.tick, { kind: 'command', vesselId: id, command: { kind: 'undock', portId: 'b-ferry/sc-port' } }, BOB));
    expect(r.outcome?.ok).toBe(true);
    expect(island.member('b-ferry')!.pilot).toBe(BOB);
    const rest = island.seatOf(SAM)!.vesselId;
    expect(island.member(rest)!.pilot).toBe(SAM);
    expect((r.report?.events ?? []).filter((e) => e.type === 'helmChanged').map((e) => [e.vesselId, (e as { accountId: string | null }).accountId])).toContainEqual([rest, SAM]);
  });
});
