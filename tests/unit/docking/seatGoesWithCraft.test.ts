/**
 * A SEAT GOES WITH ITS CRAFT (the lead's rule of 2026-12-08 on review 2's finding 1; `reseat` of src/sim/island/seats.ts): at EVERY
 * division of a vessel - an undock, a staging, a decoupling, a break - every seat that was in it is recorded in the
 * piece that holds HER CRAFT'S COMMAND PART, at the helm there if that piece has nobody at its helm; and the vessel she
 * left has no lever of hers: nobody's levers reach a vessel whose helm has gone (closed).
 *
 * THE LAW HELD, after every step of each flight: every seat is in the member that holds the crewed command part of
 * her craft's lineage; a pilot at the helm of a member is seated in it; a member nobody is seated in has nobody at its
 * helm. The cases: the reviewer's docked flight (the Kestrel at the Atoll's side port, the throttle open, two presses
 * of the stage key: the service module, then the apex cover her port stands on - review 2, `n-nascent` V3), and a
 * collision that cuts a piloted ferry off an assembly of two.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { SimEvent } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import type { Island } from '@/sim/island';
import { comStateOf } from '@/sim/island/frames';
import type { IslandImpl } from '@/sim/island/island';
import { dockMerge } from '@/sim/vessel/dock';
import { controls, input, islandAt, loadLibrary, PILOT, setup, type Setup } from '../sim-island/helpers';
import { arm, meet, middle } from './dockScenes';
import { craft, FERRY, FERRY_NOSE, lowOrbit, STATION } from './scenes';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

const ANN = PILOT;
const BOB = 'pilot-b';

/** The member that holds the crewed command part of the craft `craftId`'s lineage (the craft, or a piece craft of it); null: none. */
function holderOfCapsule(island: Island, craftId: string): { vesselId: string; craftId: string } | null {
  for (const m of island.members) {
    const v = m.vessel;
    for (const p of v.parts) {
      const id = v.crafts[p.craft]!.craftId;
      if (p.command !== null && p.command.crew.length > 0 && (id === craftId || id.startsWith(`${craftId}.`))) return { vesselId: v.id, craftId: id };
    }
  }
  return null;
}

/** The speed between two members' centres of mass, m/s. */
const relSpeed = (island: Island, a: string, b: string): number => v3.len(v3.sub(comStateOf(island.member(a)!.vessel).v, comStateOf(island.member(b)!.vessel).v));

/**
 * THE LAW, for the accounts named with the craft each launched in: each seat with her capsule (a capsule destroyed: with
 * the member that holds her craft, its root); pilots seated where they steer; nobody steers an empty vessel.
 */
function holdsTheLaw(island: Island, seats: readonly [string, string][]): void {
  for (const [account, launched] of seats) {
    const seat = island.seatOf(account)!;
    const capsule = holderOfCapsule(island, launched);
    if (capsule !== null) expect(seat, account).toMatchObject({ vesselId: capsule.vesselId, craftId: capsule.craftId });
    else expect(island.member(seat.vesselId)?.vessel.crafts.some((c) => c.craftId === seat.craftId), `${account}'s capsule is gone: she is with her craft`).toBe(true);
  }
  for (const m of island.members) {
    if (m.pilot !== null) expect(island.seatOf(m.pilot)?.vesselId, `${m.vessel.id}'s pilot`).toBe(m.vessel.id);
    if (!seats.some(([a]) => island.seatOf(a)?.vesselId === m.vessel.id)) expect(m.pilot, `${m.vessel.id} has nobody aboard`).toBeNull();
  }
}

const command = (island: Island, vesselId: string, c: object, account = ANN): string => {
  const r = island.applyInput(input(island.tick, { kind: 'command', vesselId, command: c } as never, account));
  if (!r.accepted) return r.reason ?? 'refused';
  return r.outcome?.ok ? 'ok' : (r.outcome?.reason ?? 'refused');
};

describe('a seat goes with its craft at every division', () => {
  it('DOCKED, THE PILOT STAGES TWICE (review 2, finding 1): she is in her capsule and at its helm; the station she left is driven by nobody', () => {
    const orbit = lowOrbit(s.defs, 'earth', 400e3);
    const island = islandAt(s, 'earth');
    const station = craft(s.defs, STATION, 'station', orbit, v3.zero());
    const ferry = craft(s.defs, FERRY, 'visitor', orbit, { x: 0, y: 0, z: 40 });
    const pa = arm(station, 'sc-c-port-1');
    const pb = arm(ferry, 'sc-port');
    meet(station, pa, ferry, pb, middle(pa, pb));
    island.add(station);
    island.add(ferry, { pilot: ANN, attended: true });
    let id: string | null = null;
    for (let i = 0; i < 40 * 120 && id === null; i++) for (const e of island.step().events) if (e.type === 'docked') id = e.vesselId;
    expect(id).not.toBeNull();
    expect(island.member(id!)!.pilot).toBe(ANN);
    // The throttle open while docked, as the reviewer flew it: the ferry pushes the assembly.
    for (let i = 0; i < 120; i++) {
      if (i % 4 === 0) island.applyInput(input(island.tick, { kind: 'controls', vesselId: island.seatOf(ANN)!.vesselId, controls: controls({ throttle: 1 }), sasHold: null }));
      island.step();
      holdsTheLaw(island, [[ANN, 'visitor']]);
    }
    expect(command(island, island.seatOf(ANN)!.vesselId, { kind: 'stage' })).toBe('ok');
    holdsTheLaw(island, [[ANN, 'visitor']]);
    for (let i = 0; i < 150; i++) {
      island.step();
      holdsTheLaw(island, [[ANN, 'visitor']]);
    }
    // The second press: the stage that decouples the apex cover her docking port stands on.
    expect(command(island, island.seatOf(ANN)!.vesselId, { kind: 'stage' })).toBe('ok');
    holdsTheLaw(island, [[ANN, 'visitor']]);
    const stationSide = island.members.find((m) => m.vessel.parts.some((p) => p.instanceId === 'sc-core'))!;
    const mine = island.member(island.seatOf(ANN)!.vesselId)!;
    // Her capsule is a vessel apart from the station's, she sits in it and is at its helm; the station's helm is vacant.
    expect(mine.vessel.id).not.toBe(stationSide.vessel.id);
    expect(mine.vessel.parts.some((p) => p.instanceId === 'sc-capsule')).toBe(true);
    expect(mine.pilot).toBe(ANN);
    expect(island.seatOf(ANN)!.craftId).toBe('visitor');
    expect(stationSide.pilot).toBeNull();
    expect(stationSide.attended).toBe(false);
    // HER LEVER IS STILL OPEN, AND IT DRIVES NO VESSEL BUT HERS: the station's engine is not lit by it. Measured as the
    // speed between the two pieces, which the decoupler set (the reviewer: 1.8 m/s, then 9.3, 16.2, 19.1 m/s three, six
    // and nine seconds later, with her throttle driving the station).
    const stationId = stationSide.vessel.id;
    const rel = (): number => relSpeed(island, stationId, mine.vessel.id);
    // (The capsule's own stage runs on for 0.7 s after the press: its drogue's deployment and an engine's shutdown.)
    let settled = 0;
    let drift = 0;
    for (let i = 0; i < 9 * 120; i++) {
      if (i % 4 === 0) island.applyInput(input(island.tick, { kind: 'controls', vesselId: island.seatOf(ANN)!.vesselId, controls: controls({ throttle: 1 }), sasHold: null }));
      island.step();
      holdsTheLaw(island, [[ANN, 'visitor']]);
      expect(island.member(stationId)!.vessel.throttle, 'the station whose helm has gone has its throttle closed').toBe(0);
      if (i === 2 * 120) settled = rel();
      if (i > 2 * 120) drift = Math.max(drift, Math.abs(rel() - settled));
    }
    console.log(`docked, two stage presses: the pieces part at ${settled.toFixed(4)} m/s once the capsule's stage has run; from 2 s to 9 s with her throttle open the speed between them moves by at most ${drift.toFixed(5)} m/s`);
    expect(drift).toBeLessThan(0.01);
  });

  it('THE DESTROY A COLLISION MAKES OF THE MATED PORTS CUTS A PILOTED FERRY OFF AN ASSEMBLY: her seat goes with her capsule, at its helm; the other pilot is at the helm of his', () => {
    const orbit = lowOrbit(s.defs, 'earth', 400e3);
    const island = islandAt(s, 'earth');
    // Two ferries mated nose to nose by value and merged: one vessel of two craft, `x-ferry` the base (equal mass: the lower id).
    const x = craft(s.defs, FERRY, 'x-ferry', orbit, v3.zero(), v3.zero(), quat.fromTo({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 1 }));
    const y = craft(s.defs, FERRY, 'y-ferry', orbit, { x: 0, y: 0, z: 2 * FERRY_NOSE }, v3.zero(), quat.fromTo({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 }));
    const px = arm(x, 'sc-port');
    const py = arm(y, 'sc-port');
    meet(x, px, y, py, { gap: 0, lateral: 0, angleDeg: 0, rollDeg: 0, closing: 0, lateralSpeed: 0, rateDegPerS: 0 });
    dockMerge(x, y, px.part, py.part, island.tick);
    island.add(x, { pilot: ANN, attended: true });
    const id = x.id;
    // Ann sits in the y-ferry and holds the helm; Bob sits in the x-ferry.
    expect(island.applyInput(input(island.tick, { kind: 'seat', vesselId: id, aboard: true, craftId: 'y-ferry' }, ANN)).accepted).toBe(true);
    expect(island.applyInput(input(island.tick, { kind: 'seat', vesselId: id, aboard: true, craftId: 'x-ferry' }, BOB)).accepted).toBe(true);
    expect(island.member(id)!.pilot).toBe(ANN);
    holdsTheLaw(island, [[ANN, 'y-ferry'], [BOB, 'x-ferry']]);
    // THE OPERATION A COLLISION MAKES: both mated ports destroyed (cause 'collision') at the speed's tick. (Until THE CRASH
    // LAW of request contact-docking-15 a 60 kg cover struck the ports at 30 and 60 m/s and the energy rule took them; now the
    // 22 t assembly meets a cover at 0.08 and 0.16 m/s and loses nothing, and every piece a staging sheds that is heavy
    // enough strikes the ferries' hulls before their ports: the division is made here by the destroy it makes.)
    const rec = (island as IslandImpl).rec(id)!;
    const ports = rec.vessel.parts.map((p, i) => (p.instanceId === 'sc-port' ? i : -1)).filter((i) => i >= 0);
    expect(ports).toHaveLength(2);
    island.applyOp({ op: 'destroy', slot: rec.slot, parts: ports, cause: 'collision' } as never);
    const events: SimEvent[] = [];
    for (let i = 0; i < 120; i++) {
      for (const e of island.step().events) events.push(e);
      holdsTheLaw(island, [[ANN, 'y-ferry'], [BOB, 'x-ferry']]);
    }
    const destroyed = [...new Set(events.flatMap((e) => (e.type === 'collision' ? e.partsDestroyed : [])))];
    console.log(`the ports destroyed: destroyed ${destroyed.join(', ')}; ${events.filter((e) => e.type === 'jointBroken').length} joints broken; members ${island.members.map((m) => `${m.vessel.id}[${m.vessel.crafts.map((c) => c.craftId).join('+')}; pilot ${m.pilot}]`).join(' | ')}; Ann in ${island.seatOf(ANN)!.vesselId}/${island.seatOf(ANN)!.craftId}, Bob in ${island.seatOf(BOB)!.vesselId}/${island.seatOf(BOB)!.craftId}`);
    // The collision divided the assembly (the vessel object stays with what holds its first part, x-ferry's): each
    // pilot is in her own piece, at its helm - Ann, who held the helm, in hers; Bob, who did not, at the helm of his.
    const ann = island.seatOf(ANN)!.vesselId;
    const bob = island.seatOf(BOB)!.vesselId;
    expect(ann).not.toBe(bob);
    expect(island.member(ann)!.pilot).toBe(ANN);
    expect(island.member(bob)!.pilot).toBe(BOB);
  });
});
