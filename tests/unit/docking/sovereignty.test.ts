/**
 * CRAFT SOVEREIGNTY (the brief; review 1, "against the brief"; `command` of src/sim/island/commands.ts): a pilot arms or disarms ONLY A
 * PORT OF THE CRAFT HER SEAT SITS IN ('Not a port of your craft') and undocks ONLY A LINK ONE SIDE OF WHICH IS HER CRAFT
 * ('Neither side of this link is your craft') - at the helm of an assembly too. A craft with nobody aboard keeps its
 * ports as its owner left them: nobody else arms them.
 *
 * THE SCENES: an Atoll station and two crew ferries, each ferry flown by its own pilot, docked at two of the station's
 * side ports (one vessel of three craft, two links). TWO PILOTED CRAFT: nobody aboard the station. THREE: the station
 * flown too. What moves the whole vessel is the helm's; a pilot's own craft's commands are hers at the helm or not
 * (`COMMAND_AUTHORITY`, ownCraft.test.ts); the helm is handed over by its holder (`helm`) or passes by rule.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { SimEvent } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
import type { Island } from '@/sim/island';
import { findPartByKey } from '@/sim/vessel/ids';
import { portsOf } from '@/sim/island/docking';
import { input, islandAt, loadLibrary, PILOT, setup, type Setup } from '../sim-island/helpers';
import { arm, meet, middle } from './dockScenes';
import { craft, FERRY, lowOrbit, STATION } from './scenes';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

const ANN = PILOT;
const BOB = 'pilot-b';
const SAM = 'pilot-s';

/** The station with Ann's ferry at its first side port and Bob's at its second, flown to both hard docks. `stationPilot`: the station flown too. */
function assembly(stationPilot: boolean): { island: Island; id: string } {
  const orbit = lowOrbit(s.defs, 'earth', 400e3);
  const island = islandAt(s, 'earth');
  const station = craft(s.defs, STATION, 'station', orbit, v3.zero());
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
  const v = island.members[0]!.vessel;
  expect(v.crafts.map((c) => c.craftId).sort()).toEqual(['a-ferry', 'b-ferry', 'station']);
  expect(v.links).toHaveLength(2);
  return { island, id: v.id };
}

/** A command of an account on the assembly at the island's tick: the outcome's reason, or 'ok'. */
function command(island: Island, id: string, accountId: string, c: { kind: 'armPort'; portId: string; armed: boolean } | { kind: 'undock'; portId: string }): string {
  const r = island.applyInput(input(island.tick, { kind: 'command', vesselId: id, command: c }, accountId));
  if (!r.accepted) return r.reason ?? 'refused';
  return r.outcome?.ok ? 'ok' : (r.outcome?.reason ?? 'refused');
}

/** The pilot at the helm of the assembly hands it to an account aboard (the `helm` input is the holder's: review 2's finding 2). */
function helm(island: Island, id: string, accountId: string): void {
  const holder = island.member(id)!.pilot!;
  expect(island.applyInput(input(island.tick, { kind: 'helm', vesselId: id, pilot: accountId, craftId: null, controlPartKey: null }, holder)).accepted).toBe(true);
  expect(island.member(id)!.pilot).toBe(accountId);
}

const NOT_MINE = 'Not a port of your craft';
const NEITHER = 'Neither side of this link is your craft';

describe('craft sovereignty: a pilot arms only her craft\'s ports and undocks only a link of her craft', () => {
  it('TWO PILOTED CRAFT on a station nobody is aboard: each, at the helm, is refused the other\'s link, the other\'s port and the station\'s ports, and undocks her own', () => {
    const { island, id } = assembly(false);
    expect(island.seatOf(ANN)).toMatchObject({ vesselId: id, craftId: 'a-ferry' });
    expect(island.seatOf(BOB)).toMatchObject({ vesselId: id, craftId: 'b-ferry' });
    // Whoever holds the helm first; the other is aboard and commands her own craft, nothing else (review 2's finding 2:
    // this line asserted her own port refused 'Not at the helm'; ownCraft.test.ts has her undock first).
    const first = island.member(id)!.pilot!;
    const [me, them, mine, theirs] = first === ANN ? [ANN, BOB, 'a-ferry', 'b-ferry'] : [BOB, ANN, 'b-ferry', 'a-ferry'];
    expect(command(island, id, them, { kind: 'armPort', portId: `${theirs}/sc-port`, armed: true })).toBe('ok');
    expect(command(island, id, them, { kind: 'armPort', portId: `${mine}/sc-port`, armed: true })).toBe(NOT_MINE);
    expect(command(island, id, me, { kind: 'armPort', portId: 'station/sc-c-port-3', armed: true })).toBe(NOT_MINE);
    expect(command(island, id, me, { kind: 'armPort', portId: 'station/sc-c-port-1', armed: false })).toBe(NOT_MINE);
    expect(command(island, id, me, { kind: 'armPort', portId: `${theirs}/sc-port`, armed: false })).toBe(NOT_MINE);
    expect(command(island, id, me, { kind: 'undock', portId: `${theirs}/sc-port` })).toBe(NEITHER);
    // (Named from the station's side, the link is the same link: still not hers.)
    // (Review 2: this was asserted only if the station's side was found. It must be: a link has two ports.)
    const stationSide = portsOf(island.member(id)!.vessel).find((p) => p.state.peer?.partKey === `${theirs}/sc-port`);
    expect(stationSide).toBeDefined();
    expect(command(island, id, me, { kind: 'undock', portId: `station/${island.member(id)!.vessel.parts[stationSide!.part]!.instanceId}` })).toBe(NEITHER);
    // The station's spare port stays as its owner left it: disarmed.
    const v = island.member(id)!.vessel;
    expect(portsOf(v).find((p) => p.part === findPartByKey(v, 'station/sc-c-port-3'))!.state.armed).toBe(false);
    // Her own port, and her own link: hers.
    expect(command(island, id, me, { kind: 'armPort', portId: `${mine}/sc-port`, armed: true })).toBe('ok');
    expect(command(island, id, me, { kind: 'undock', portId: `${mine}/sc-port` })).toBe('ok');
    expect(island.members).toHaveLength(2);
    expect(island.seatOf(me)).toMatchObject({ vesselId: mine, craftId: mine });
    // The other, given the helm of what is left: refused the station's ports, and undocks her own.
    const rest = island.members.find((m) => m.vessel.id !== mine)!.vessel.id;
    if (island.member(rest)!.pilot !== them) helm(island, rest, them);
    expect(command(island, rest, them, { kind: 'armPort', portId: 'station/sc-c-port-3', armed: true })).toBe(NOT_MINE);
    expect(command(island, rest, them, { kind: 'undock', portId: `${theirs}/sc-port` })).toBe('ok');
    expect(island.members).toHaveLength(3);
  });

  it('THREE PILOTED CRAFT: the station\'s pilot may undock either link (one side of each is hers) and arm only the station\'s ports; each ferry\'s pilot only her own link and port', () => {
    const { island, id } = assembly(true);
    expect(island.seatOf(SAM)).toMatchObject({ vesselId: id, craftId: 'station' });
    helm(island, id, ANN);
    expect(command(island, id, ANN, { kind: 'undock', portId: 'b-ferry/sc-port' })).toBe(NEITHER);
    expect(command(island, id, ANN, { kind: 'armPort', portId: 'station/sc-c-port-3', armed: true })).toBe(NOT_MINE);
    helm(island, id, BOB);
    expect(command(island, id, BOB, { kind: 'undock', portId: 'a-ferry/sc-port' })).toBe(NEITHER);
    expect(command(island, id, BOB, { kind: 'armPort', portId: 'a-ferry/sc-port', armed: false })).toBe(NOT_MINE);
    helm(island, id, SAM);
    expect(command(island, id, SAM, { kind: 'armPort', portId: 'a-ferry/sc-port', armed: false })).toBe(NOT_MINE);
    expect(command(island, id, SAM, { kind: 'armPort', portId: 'station/sc-c-port-3', armed: true })).toBe('ok');
    // The station's pilot lets Ann's ferry go (one side of the link is the station).
    expect(command(island, id, SAM, { kind: 'undock', portId: 'a-ferry/sc-port' })).toBe('ok');
    expect(island.members).toHaveLength(2);
    expect(island.seatOf(ANN)).toMatchObject({ vesselId: 'a-ferry', craftId: 'a-ferry' });
    // Bob, at the helm of what is left, undocks his own; not the station's spare port.
    const rest = island.members.find((m) => m.vessel.id !== 'a-ferry')!.vessel.id;
    helm(island, rest, BOB);
    expect(command(island, rest, BOB, { kind: 'armPort', portId: 'station/sc-c-port-3', armed: false })).toBe(NOT_MINE);
    expect(command(island, rest, BOB, { kind: 'undock', portId: 'b-ferry/sc-port' })).toBe('ok');
    expect(island.members).toHaveLength(3);
  });
});
