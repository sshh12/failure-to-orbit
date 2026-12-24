/**
 * THE OPEN LINES OF DOCKING (builder 2's 9.4 and 9.7; builder 4):
 *  - THE 60 s TIMEOUT of a soft capture: a station that pushes gently across its side port holds the latches
 *    short of the hard dock and short of their clamp; when the capture is older than `soft.timeout` both
 *    craft are told `captureLost { reason: 'timeout' }`, both ports cool down and are ready again.
 *  - THE STAGE ACTION `undock` in an island: the pre-mated tandem's sequence releases its tug; the island has
 *    two members, the two ports cool down against each other and are ready again when the craft are apart.
 *  - WHAT A PILOT WHO MISSES SEES (the brief's line, made true by the floor of `planCollision`: no contact
 *    destroys a part while the normal closing speed at it is at or under its own crash tolerance): a ferry that
 *    comes at a station's port too fast for the envelope (0.30 m/s for a type C port) is told `captureLost {
 *    reason: 'envelope', limit: 'closing' }` and bounces, nothing broken, up to the port's crash tolerance of
 *    2.5 m/s; from just above it both ports are destroyed by the energy rule, as any part is. (Before the
 *    floor both ports fell at 1.0 m/s: a part of 350 kg took half of what two craft of 11 and 22 t lose.)
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
import { pairEnvelope } from '@/sim/contact/capture';
import { crashToleranceOf } from '@/sim/contact/damage';
import { assembleVessel, computeMassProps, seededCraftIds } from '@/sim/vessel';
import { momentumOf } from '@/sim/vessel/dock';
import { dockingLibrary } from '../sim-vessel/dockingFixtures';
import { controls, input, islandAt, loadLibrary, PILOT, setup, TICK0, type Setup } from '../sim-island/helpers';
import { dockScene, middle } from './dockScenes';
import { FERRY, IN_ORBIT, lowOrbit } from './scenes';

let defs: DefLibrary;
let s: Setup;
beforeAll(async () => {
  defs = await loadLibrary();
  s = setup(defs);
});

type Lost = Extract<SimEvent, { type: 'captureLost' }>;

describe('the timeout of a soft capture', () => {
  it('a ferry whose thrusters pull back from the port holds the capture open: `timeout` for both at the port\'s 60 s, a cooldown, both ports ready again', () => {
    const sc = dockScene(s, 'c', middle);
    const { island, a, b } = sc;
    const timeout = Math.min(sc.pa.def.soft.timeout, sc.pb.def.soft.timeout);
    expect(timeout).toBe(60);
    island.applyInput(input(island.tick, { kind: 'seat', vesselId: b.id, aboard: true }));
    const first = island.step();
    expect(first.events.filter((e) => e.type === 'dockCapture')).toHaveLength(2);
    // The ferry's thrusters pull it back along its nose, away from the port: far less than the latches hold (15 kN),
    // and enough to keep the faces apart by more than the hard dock allows. (A station that burns its engine across
    // the port, 1.2 kN of its 60 and more, takes the latches to their clamp instead: `clamped`, docking.test.ts.)
    island.applyInput(input(island.tick, { kind: 'command', vesselId: b.id, command: { kind: 'rcs', on: true } }));
    island.applyInput(input(island.tick, { kind: 'controls', vesselId: b.id, controls: controls({ translate: { x: 0, y: -1, z: 0 } }), sasHold: null }));
    const events: SimEvent[] = [];
    let ticks = 1;
    let lost: Lost[] = [];
    while (lost.length === 0 && ticks < 70 * 120) {
      const r = island.step();
      ticks++;
      for (const e of r.events) events.push(e);
      lost = r.events.filter((e): e is Lost => e.type === 'captureLost');
    }
    expect(events.some((e) => e.type === 'docked')).toBe(false);
    expect(lost.map((e) => [e.vesselId, e.reason]).sort()).toEqual([[a.id, 'timeout'], [b.id, 'timeout']].sort());
    // Older than the timeout by one tick (the capture is a tick old when the first step is over).
    expect(ticks).toBe(timeout * 120 + 1);
    expect(sc.pa.state.state).toBe('cooldown');
    expect(sc.pb.state.state).toBe('cooldown');
    expect(island.members).toHaveLength(2);
    for (let i = 0; i < 30 * 120 && (sc.pa.state.state !== 'ready' || sc.pb.state.state !== 'ready'); i++) island.step();
    expect(sc.pa.state.state).toBe('ready');
    expect(sc.pb.state.state).toBe('ready');
    expect(island.captures).toEqual([]);
  });
});

describe('the stage action undock in an island', () => {
  it('the tandem\'s sequence releases its tug from the helm of the tug\'s craft (from the capsule\'s craft the stage command has no stages: the walk across craft is the helm rules\'): two members of one craft each, one `undocked`', () => {
    const docking = dockingLibrary(defs);
    // (The tug has a brain of its own to be flown by.)
    const tug = docking.parts['heron-ascent-stage']!;
    const brain = defs.parts['avionics-ring-4']!.modules.find((m) => m.type === 'command')!;
    const lib = { ...docking, parts: { ...docking.parts, [tug.id]: { ...tug, modules: [...tug.modules, brain] } } };
    const t = setup(lib);
    const island = islandAt(t, 'earth');
    const orbit = lowOrbit(lib, 'earth', 400e3);
    const tandem = assembleVessel(lib, 'test-tandem', { craft: { craftId: 'tandem', joinedTick: TICK0, ids: seededCraftIds() } });
    tandem.r = v3.clone(orbit.r);
    tandem.v = v3.clone(orbit.v);
    tandem.hold = null;
    tandem.surface = 'none';
    tandem.anchor = null;
    computeMassProps(tandem);
    expect(tandem.crafts.length).toBe(2);
    expect(tandem.links).toHaveLength(1);
    const before = momentumOf(tandem);
    island.add(tandem, { pilot: PILOT, attended: true });
    const id = island.members[0]!.vessel.id;
    // The sequence's entries act on the TUG's parts, and a craft fires only the actions on its own parts: from the
    // capsule's craft the stage command has "No stages left" (the walk of a launch sequence across the craft of an
    // assembly is the helm rules', not built). A pilot SEATED IN the tug's craft fires them (the stage command fires the
    // stack of the craft her seat sits in, whatever the helm's craft: the lead's decision on review 2's finding 3).
    expect(island.applyInput(input(island.tick, { kind: 'command', vesselId: id, command: { kind: 'stage' } })).outcome).toMatchObject({ ok: false, reason: 'No stages left' });
    expect(island.applyInput(input(island.tick, { kind: 'seat', vesselId: id, aboard: true, craftId: tandem.crafts[1]!.craftId })).accepted).toBe(true);
    const events: SimEvent[] = [];
    let presses = 0;
    while (island.members.length === 1 && presses < 6) {
      const receipt = island.applyInput(input(island.tick, { kind: 'command', vesselId: id, command: { kind: 'stage' } }));
      for (const e of receipt.report?.events ?? []) events.push(e);
      presses++;
      for (let i = 0; i < 70 && island.members.length === 1; i++) for (const e of island.step().events) events.push(e);
    }
    expect(island.members).toHaveLength(2);
    const undocked = events.filter((e): e is Extract<SimEvent, { type: 'undocked' }> => e.type === 'undocked');
    expect(undocked).toHaveLength(1);
    expect(undocked[0]!.newVesselIds).toHaveLength(1);
    // Each piece is one craft; no link is left; the two ports cool down against each other (an item of the island).
    for (const m of island.members) {
      expect(m.vessel.crafts).toHaveLength(1);
      expect(m.vessel.links).toHaveLength(0);
    }
    // (The fixture's port parts have a dock node and no docking-port module: nothing of the island's port states is in
    // this scene. The next case has the fleet's ports.) Nothing was lost.
    for (const m of island.members) computeMassProps(m.vessel);
    const mass = island.members.reduce((n, m) => n + m.vessel.mp.mass, 0);
    expect(mass).toBeLessThanOrEqual(before.mass + 1e-6);
  });

  it('a ferry of the fleet whose next stage is an undock, docked to a station through the island: the stage command releases it, both ports cool down against each other (an item of the island) and are ready again when the craft are a metre apart', () => {
    // The ferry's vehicle with one stage more, next after the stages it has fired in orbit: undock its port.
    const ferry = defs.vehicles[FERRY]!;
    const stages = ferry.stages.slice();
    stages.splice(IN_ORBIT, 0, { label: 'Undock', icon: 'decoupler', actions: [{ kind: 'undock', part: 'sc-port' }] });
    const t = setup({ ...defs, vehicles: { ...defs.vehicles, [FERRY]: { ...ferry, stages } } });
    const sc = dockScene(t, 'c', middle);
    const { island } = sc;
    let docked: Extract<SimEvent, { type: 'docked' }> | undefined;
    for (let i = 0; i < 40 * 120 && !docked; i++) docked = island.step().events.find((e): e is Extract<SimEvent, { type: 'docked' }> => e.type === 'docked');
    expect(docked).toBeDefined();
    expect(island.members).toHaveLength(1);
    const merged = island.members[0]!.vessel;
    expect(merged.links).toHaveLength(1);
    // The pilot of the assembly, SEATED IN THE FERRY's craft: the stage command walks that craft's stack (the craft her
    // seat sits in, whatever the helm's craft: the lead's decision on review 2's finding 3).
    expect(island.applyInput(input(island.tick, { kind: 'seat', vesselId: merged.id, aboard: true, craftId: 'visitor' })).accepted).toBe(true);
    expect(island.applyInput(input(island.tick, { kind: 'helm', vesselId: merged.id, pilot: PILOT, craftId: 'visitor', controlPartKey: null })).accepted).toBe(true);
    const receipt = island.applyInput(input(island.tick, { kind: 'command', vesselId: merged.id, command: { kind: 'stage' } }));
    expect(receipt.outcome).toMatchObject({ ok: true });
    const undocked = (receipt.report?.events ?? []).filter((e): e is Extract<SimEvent, { type: 'undocked' }> => e.type === 'undocked');
    expect(undocked).toHaveLength(1);
    expect([undocked[0]!.partId, undocked[0]!.otherPartId].sort()).toEqual(['station/sc-c-port-1', 'visitor/sc-port']);
    expect(island.members.map((m) => m.vessel.id).sort()).toEqual(['station', 'visitor']);
    const ports = island.members.flatMap((m) => m.vessel.parts.flatMap((p) => p.modules.filter((x) => x.type === 'dockingPort' && x.armed)));
    expect(ports.map((p) => (p.type === 'dockingPort' ? p.state : ''))).toEqual(['cooldown', 'cooldown']);
    expect(island.captures).toHaveLength(1);
    // (A stage action that undocks is an undock: the pair is born of one.)
    expect(island.nascentPairs).toEqual([{ a: 'station', b: 'visitor', origin: 'undock' }]);
    // They drift apart on the spring; a metre apart (or the cooldown's time) the ports are ready again.
    for (let i = 0; i < 30 * 120 && island.captures.length > 0; i++) island.step();
    expect(island.captures).toEqual([]);
    expect(ports.map((p) => (p.type === 'dockingPort' ? p.state : ''))).toEqual(['ready', 'ready']);
    // And they do not capture each other again on the way out (the cooldown held while the faces were within range).
    expect(island.members).toHaveLength(2);
  });
});

describe('what a pilot who misses the envelope sees', () => {
  /** A ferry at a station's side port (two type C ports), aligned, closing at `closing` m/s: what the next seconds bring. */
  function miss(closing: number): { lost: Lost[]; destroyed: string[]; collisions: number; after: number; captured: boolean } {
    const sc = dockScene(s, 'c', (pa, pb) => ({ ...middle(pa, pb), gap: 0.08, closing }));
    const events: SimEvent[] = [];
    for (let i = 0; i < 4 * 120; i++) for (const e of sc.island.step().events) events.push(e);
    const station = sc.island.member(sc.a.id)?.vessel;
    const ferry = sc.island.member(sc.b.id)?.vessel;
    // The speed along the line of the approach at which the ferry leaves (positive: away from the station).
    const after = station && ferry ? v3.len(v3.sub(momentumOf(ferry).comVelocity, momentumOf(station).comVelocity)) : NaN;
    return {
      lost: events.filter((e): e is Lost => e.type === 'captureLost'),
      destroyed: events.filter((e): e is Extract<SimEvent, { type: 'partDestroyed' }> => e.type === 'partDestroyed').map((e) => e.partId),
      collisions: events.filter((e) => e.type === 'collision').length + events.filter((e) => e.type === 'jointBroken').length * 1000,
      after,
      captured: events.some((e) => e.type === 'dockCapture'),
    };
  }

  it('a miss at a type C port from the envelope\'s end (0.30 m/s) to the port\'s crash tolerance (2.5 m/s) is named, bounces and breaks nothing, no part and no joint; from just above the tolerance the damage regimes apply to the port as to any part', () => {
    const scene = dockScene(s, 'c', middle);
    const envelope = pairEnvelope(scene.pa.def, scene.pb.def);
    const tolerance = crashToleranceOf(scene.b.parts[scene.pb.part]!, s.deps.rules);
    expect(envelope.maxClosing).toBeCloseTo(0.3, 9);
    expect(tolerance).toBeCloseTo(2.5, 9);
    const lines: string[] = [];
    let breaksFrom = NaN;
    for (const closing of [0.25, 0.303, 0.35, 0.5, 0.7, 0.9, 1.0, 1.5, 2.0, 2.4, 2.6, 3.0, 4.0]) {
      const m = miss(closing);
      if (closing <= envelope.maxClosing) {
        expect(m.captured, `${closing} m/s`).toBe(true);
        lines.push(`${closing} m/s: captured`);
        continue;
      }
      // Outside the envelope: both are told which limit, whatever follows.
      expect(m.captured, `${closing} m/s`).toBe(false);
      expect(m.lost.length, `${closing} m/s`).toBeGreaterThanOrEqual(2);
      expect(m.lost.slice(0, 2).every((e) => e.reason === 'envelope' && e.limit === 'closing'), `${closing} m/s`).toBe(true);
      if (m.destroyed.length > 0 && Number.isNaN(breaksFrom)) breaksFrom = closing;
      // THE BRIEF'S LINE: a miss at or under the port's crash tolerance bounces and breaks nothing, no part and no joint.
      if (closing <= tolerance) {
        expect(m.destroyed, `${closing} m/s`).toEqual([]);
        expect(m.collisions, `${closing} m/s: a joint broke`).toBeLessThan(1000);
      }
      lines.push(`${closing} m/s: captureLost { envelope, closing } x ${m.lost.length}; ${m.destroyed.length === 0 ? `bounced, leaving at ${m.after.toFixed(2)} m/s` : `DESTROYED ${m.destroyed.join(', ')}`}`);
    }
    console.log(`a miss at a type C port (a ferry of ${(scene.b.mp.mass / 1000).toFixed(1)} t at a station of ${(scene.a.mp.mass / 1000).toFixed(1)} t; the envelope's closing limit ${envelope.maxClosing} m/s, the port's crash tolerance ${tolerance} m/s):\n  ${lines.join('\n  ')}`);
    // From just above the tolerance the damage regimes apply to a port as to any part: the first speed flown at which the
    // ferry MEETS the station over it breaks it (THE CRASH LAW, request contact-docking-15: the ferry meets the station at
    // |v_rel| x m_station / (m_ferry + m_station)).
    const meetsAtTolerance = (tolerance * (scene.a.mp.mass + scene.b.mp.mass)) / scene.a.mp.mass;
    expect(breaksFrom).toBe([0.25, 0.303, 0.35, 0.5, 0.7, 0.9, 1.0, 1.5, 2.0, 2.4, 2.6, 3.0, 4.0].find((c) => c > meetsAtTolerance));
  }, 120_000);
});
