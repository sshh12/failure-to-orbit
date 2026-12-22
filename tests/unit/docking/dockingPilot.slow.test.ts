/**
 * DOCKING BY INSTRUMENTS, THROUGH THE CONTROLS ONLY (request session-switch-8; ARCHITECTURE 7.5, 21): the
 * session's and the pilots' shares of docking inside one island, flown in a `LocalSession` as a player's
 * client flies it: a snapshot, the levers, `PlayerCommands`, a step. Nothing here places a vessel, sets a
 * state or reaches into the island after the scenario has started.
 *
 *  - `Readouts.docking` IS THE ISLAND'S JUDGE: the instrument's numbers are `measurePorts` between the two port
 *    frames and its six flags `withinEnvelope` against the pair's envelope, the very functions `dockingHead`
 *    decides a capture by; null without a port as the control point or without a port target; 'hard' while docked.
 *  - THE COMMANDS `armPort`, `undock`, `setControlPoint` of the pilot at the helm, and their refusals.
 *  - THE DOCKING PILOT (src/pilot/dockingPilot.ts): a ferry that starts docked undocks, backs away to its
 *    stand-off, turns its port against the target's and rolls 60 degrees to an allowed step, comes back down
 *    the axis, is captured, hard-docks, undocks again and backs away. Counted from the events the snapshots
 *    showed; what the instrument read at the capture is held against the envelope.
 *
 * THE TARGET of the instrument's and the commands' cases is a light one (a type C port on an avionics ring, 750
 * kg: the ferry is the dock's base and keeps its vessel id); `DOCK_TARGET=station` runs them against the
 * fleet's station core. THE PILOT'S FLIGHT is flown against both, each its own case: at the station (15 t,
 * heavier than the ferry) the ferry's vessel is absorbed at the hard dock, the session seats the pilot on the
 * assembly, and at the undock she leaves in her ferry (requests universe-directory-28 and contact-docking-2).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { DockingPortState, SimEvent, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { createDockingPilot } from '@/pilot';
import { measurePorts, pairEnvelope, portFrame, withinEnvelope } from '@/sim/contact/capture';
import { createIsland, decodeIsland } from '@/sim/island';
import { portsOf } from '@/sim/island/docking';
import type { Vessel } from '@/sim/vessel';
import { input, loadLibrary as loadIslandLibrary, PILOT, setup, TICK0 } from '../sim-island/helpers';
import { active, controls, flatTerrain, loadLibrary, makeSim } from '../session/fixtures';
import { armTargetPort, FERRY_PORT, STATION_PORT, tandemLibrary } from './dockSession';
import { craft, FERRY, lowOrbit } from './scenes';

const TARGET = process.env.DOCK_TARGET === 'station' ? 'station' : 'buoy';

let lib: DefLibrary;
let scenario: ScenarioDef;
beforeAll(async () => {
  ({ lib, scenario } = tandemLibrary(await loadLibrary(), TARGET));
});

const keyOf = (v: VesselSnapshot, instanceId: string): string => {
  const p = v.parts.find((x) => x.instanceId === instanceId)!;
  return `${p.craftId}/${p.instanceId}`;
};
const portOf = (v: VesselSnapshot, instanceId: string): DockingPortState => v.parts.find((x) => x.instanceId === instanceId)!.modules.find((m): m is DockingPortState => m.type === 'dockingPort')!;
const other = (s: SimSnapshot): VesselSnapshot => s.vessels.find((v) => v.id !== s.activeVesselId)!;

describe('the session\'s share of docking: the instrument and the commands', () => {
  it('the docking instrument reads the island\'s own measure between the two ports, in the target port\'s frame, with the envelope\'s flags; null without a port as the control point or a port target; \'hard\' while docked', async () => {
    const sim = await makeSim(lib, scenario, flatTerrain(lib));
    let s = sim.peek();
    const a = active(s);
    const own = keyOf(a, FERRY_PORT);
    const theirs = keyOf(a, STATION_PORT);
    // Docked, flown from the capsule: no instrument. From the port: 'hard', nothing left to measure, the peer named.
    expect(s.vessels).toHaveLength(1);
    expect(a.helm.controlPart).toBe(keyOf(a, 'capsule'));
    expect(s.readouts.docking).toBeNull();
    expect(sim.commands.setControlPoint!(own)).toEqual({ ok: true });
    s = sim.peek();
    expect(active(s).helm.controlPart).toBe(own);
    expect(s.readouts.docking).toMatchObject({ ownPort: own, targetPort: theirs, phase: 'hard', axial: 0, closing: 0, compatible: true, within: { lateral: true, angle: true, roll: true, closing: true, lateralSpeed: true, rate: true } });
    // CRAFT SOVEREIGNTY: the pilot arms her own port and not the station's (another craft's, though one vessel with
    // hers); the station's port is its owner's to arm (the scenario's start, `armTargetPort`). Then let go: two
    // vessels, the pilot in the ferry.
    expect(s.readouts.docking!.targetArmed).toBe(false);
    expect(sim.commands.armPort!(own, true)).toEqual({ ok: true });
    expect(sim.commands.armPort!(theirs, true)).toEqual({ ok: false, reason: 'Not a port of your craft' });
    expect(sim.peek().readouts.docking!.targetArmed).toBe(false);
    armTargetPort(sim);
    // (Put in by value: the view sees it from the next step.)
    sim.step();
    expect(sim.peek().readouts.docking!.targetArmed).toBe(true);
    expect(sim.commands.undock!(own)).toEqual({ ok: true });
    for (let i = 0; i < 240; i++) sim.step();
    s = sim.snapshot();
    expect(s.events.filter((e) => e.type === 'undocked')).toHaveLength(1);
    expect(s.vessels).toHaveLength(2);
    expect(active(s).parts.some((p) => p.instanceId === 'capsule')).toBe(true);
    // No port target: no instrument (the ports are apart; nothing is docked).
    expect(s.readouts.docking).toBeNull();
    const b = other(s);
    expect(sim.commands.setTarget({ kind: 'port', vesselId: b.id, portId: theirs })).toEqual({ ok: true });
    // A second of thrust across the axis and a touch of roll: every number of the instrument is something.
    sim.setControls(controls({ translate: { x: 1, y: 0, z: 0.5 }, roll: 0.5, pitch: 0.3 }));
    for (let i = 0; i < 120; i++) sim.step();
    sim.setControls(controls());
    for (let i = 0; i < 60; i++) sim.step();
    s = sim.peek();
    const d = s.readouts.docking!;
    expect(d).not.toBeNull();
    expect(d.ownPort).toBe(own);
    expect(d.targetPort).toBe(theirs);
    expect(d.phase).toBe('approach');
    expect(d.compatible).toBe(true);
    expect(d.targetArmed).toBe(true);
    // THE ISLAND'S JUDGE, on the session's own two vessels: the measure from the target's port, the pair's envelope.
    const roster = (sim as unknown as { roster: Vessel[] }).roster;
    const va = roster.find((x) => x.id === s.activeVesselId && x.parts.length > 0)!;
    const vb = roster.find((x) => x.id === b.id && x.parts.length > 0)!;
    const pa = portsOf(va).find((p) => va.parts[p.part]!.instanceId === FERRY_PORT)!;
    const pb = portsOf(vb).find((p) => vb.parts[p.part]!.instanceId === STATION_PORT)!;
    const envelope = pairEnvelope(pb.def, pa.def);
    const m = measurePorts(vb, portFrame(vb.parts[pb.part]!, pb.def), va, portFrame(va.parts[pa.part]!, pa.def), envelope.rollStepDeg);
    expect(d.axial).toBeCloseTo(m.axial, 9);
    expect(Math.hypot(d.lateral[0], d.lateral[1])).toBeCloseTo(m.lateral, 9);
    expect(Math.hypot(d.angleDeg[0], d.angleDeg[1])).toBeCloseTo(m.angle / DEG, 7);
    expect(d.rollDeg).toBeCloseTo(m.roll / DEG, 7);
    expect(d.closing).toBeCloseTo(m.closing, 9);
    expect(d.lateralSpeed).toBeCloseTo(m.lateralSpeed, 9);
    expect(d.rateDegPerS).toBeCloseTo(m.rate / DEG, 7);
    expect(d.within).toEqual(withinEnvelope(m, envelope));
    // The scene moved: the numbers are not the trivial ones.
    expect(m.axial).toBeGreaterThan(0.1);
    expect(m.lateral).toBeGreaterThan(0.01);
    expect(m.lateralSpeed).toBeGreaterThan(0.01);
    expect(m.angle).toBeGreaterThan(0.01 * DEG);
    expect(d.closing).toBeLessThan(0);
    expect(d.within.closing).toBe(false);
    // The lateral offset is stated in the target port's frame: the two components make the island's vector.
    expect(v3.len(m.lateralVec)).toBeCloseTo(Math.hypot(d.lateral[0], d.lateral[1]), 9);
    // Flown from the capsule again: no instrument; the target stays.
    expect(sim.commands.setControlPoint!(null)).toEqual({ ok: true });
    s = sim.peek();
    expect(active(s).helm.controlPart).toBe(keyOf(active(s), 'capsule'));
    expect(s.readouts.docking).toBeNull();
    expect(s.readouts.target!.ref).toEqual({ kind: 'port', vesselId: b.id, portId: theirs });
  }, 120_000);

  it('the port commands are refused with their reasons: a port that is none, a part that is no place to fly from, a port of another vessel', async () => {
    const sim = await makeSim(lib, scenario, flatTerrain(lib));
    const a = active(sim.peek());
    const own = keyOf(a, FERRY_PORT);
    const theirs = keyOf(a, STATION_PORT);
    expect(sim.commands.armPort!('nobody/none', true)).toEqual({ ok: false, reason: 'No such docking port' });
    expect(sim.commands.armPort!(keyOf(a, 'sm'), true)).toEqual({ ok: false, reason: 'No such docking port' });
    expect(sim.commands.undock!('nobody/none')).toEqual({ ok: false, reason: 'No such docking port' });
    expect(sim.commands.setControlPoint!('nobody/none')).toEqual({ ok: false, reason: 'No such part on this craft' });
    expect(sim.commands.setControlPoint!(keyOf(a, 'sm'))).toEqual({ ok: false, reason: 'Not a part to control from' });
    // The other craft's port is no part of the craft the helm is on, docked or not.
    expect(sim.commands.setControlPoint!(theirs)).toEqual({ ok: false, reason: 'No such part on this craft' });
    expect(sim.commands.undock!(own)).toEqual({ ok: true });
    for (let i = 0; i < 8; i++) sim.step();
    // Apart, the other vessel's port is none of this vessel's: it cannot be armed or released from here.
    expect(sim.commands.armPort!(theirs, false)).toEqual({ ok: false, reason: 'No such docking port' });
    expect(sim.commands.undock!(theirs)).toEqual({ ok: false, reason: 'No such docking port' });
    expect(portOf(other(sim.peek()), STATION_PORT).armed).toBe(false);
  }, 120_000);

  it('`controlPoint` is an island command like the port commands: queued ahead it is in the island\'s bytes, and the island decoded from them takes it at its tick as the island that was never encoded', async () => {
    const s = setup(await loadIslandLibrary());
    const island = createIsland(s.deps, { id: 'i-1', tick: TICK0, bodyId: 'earth' });
    const ferry = craft(s.defs, FERRY, 'ferry', lowOrbit(s.defs, 'earth', 400e3), v3.zero());
    island.add(ferry, { pilot: PILOT, attended: true });
    const port = ferry.parts.findIndex((p) => p.instanceId === 'sc-port');
    const capsule = ferry.helm.controlPart;
    expect(port).toBeGreaterThanOrEqual(0);
    expect(capsule).not.toBe(port);
    island.applyInput(input(island.tick + 3, { kind: 'command', vesselId: 'ferry', command: { kind: 'controlPoint', partKey: 'ferry/sc-port' } }));
    island.applyInput(input(island.tick + 6, { kind: 'command', vesselId: 'ferry', command: { kind: 'controlPoint', partKey: null } }));
    const twin = decodeIsland(s.deps, island.encode());
    const seen: number[] = [];
    for (let k = 0; k < 8; k++) {
      island.step();
      twin.step();
      expect(twin.hash(), `step +${k}`).toBe(island.hash());
      seen.push(twin.member('ferry')!.vessel.helm.controlPart);
    }
    expect(seen).toEqual([capsule, capsule, capsule, port, port, port, capsule, capsule]);
  });
});

/**
 * THE FLIGHT, against both targets (each its own case):
 *  - 'buoy' (an avionics ring of 750 kg): the ferry is the dock's base and keeps its vessel object and id;
 *  - 'station' (the fleet's Atoll core, 15 t): THE FERRY IS THE ABSORBED ONE. At the hard dock the pilot's vessel
 *    is the assembly (the session follows the `docked` event the host has followed: request universe-directory-28)
 *    and she flies it from her own port; at the undock she leaves IN HER FERRY (the island seats the pilot at
 *    the helm in the piece that holds the part she flies from: request contact-docking-2), a vessel of the
 *    ferry's own id again, and the station is a vessel of its own id again, held as a target.
 */
describe.each(['buoy', 'station'] as const)('the docking pilot at a %s', (target) => {
  it('a ferry that starts docked undocks, backs away, aligns and rolls to a step, comes back, is captured, hard-docks, undocks and leaves by the target card: through the snapshot, the levers and the commands alone', async () => {
    const { lib, scenario } = tandemLibrary(await loadLibrary(), target);
    const sim = await makeSim(lib, scenario, flatTerrain(lib));
    // (The target's port is armed by its owner in the scenario's start: the pilot arms only her own.)
    armTargetPort(sim);
    // (Put in by value: the view sees it from the next step.)
    sim.step();
    const start = sim.peek();
    const own = keyOf(active(start), FERRY_PORT);
    const theirs = keyOf(active(start), STATION_PORT);
    const pilot = createDockingPilot(lib, scenario, { ownPort: own });
    const events: SimEvent[] = [];
    const phases: string[] = [];
    /** The pilot's vessel, by id, at every change of it (as the snapshots name it). */
    const flown: string[] = [];
    let rollAtDeparture: number | null = null;
    let most = { closing: 0, range: 0 };
    const t0 = start.simUt;
    // THE LOOP OF A CLIENT: a snapshot (its events drained), the pilot's commands and levers, a control interval of steps.
    let ticks = 0;
    for (; ticks < 9000 && !pilot.done && pilot.failure === null; ticks++) {
      const s = sim.snapshot();
      for (const e of s.events) if (e.type !== 'rcsPulse') events.push(e);
      // (Never a frame without a vessel of hers: the session seats her on the assembly in the advance of the dock.)
      expect(s.activeVesselId, `control tick ${ticks}`).not.toBeNull();
      if (flown[flown.length - 1] !== s.activeVesselId) flown.push(s.activeVesselId!);
      sim.setControls(pilot.update(s, sim.commands, 4 / 120));
      if (phases[phases.length - 1] !== pilot.phase) phases.push(pilot.phase);
      const d = s.readouts.docking;
      if (d && d.phase === 'approach' && rollAtDeparture === null) rollAtDeparture = d.rollDeg;
      if (d && s.readouts.target) most = { closing: Math.max(most.closing, Math.abs(d.closing)), range: Math.max(most.range, s.readouts.target.range) };
      for (let i = 0; i < 4; i++) sim.step();
    }
    const end = sim.snapshot();
    for (const e of end.events) if (e.type !== 'rcsPulse') events.push(e);
    const took = end.simUt - t0;
    const r = pilot.report;
    console.log(
      `the docking pilot (${target}): ${pilot.failure ?? 'done'} in ${took.toFixed(1)} s; phases ${phases.join(' > ')}; events ${events.map((e) => `${e.type}@${(e.ut - t0).toFixed(1)}`).join(', ')}; the pilot's vessel ${flown.join(' > ')}; ` +
        `at the capture: gap ${r.atCapture?.axial.toFixed(3)} m, lateral ${r.atCapture?.lateral.toFixed(3)} m, misalignment ${r.atCapture?.angleDeg.toFixed(2)} deg, roll ${r.atCapture?.rollDeg.toFixed(2)} deg, closing ${r.atCapture?.closing.toFixed(3)} m/s, lateral speed ${r.atCapture?.lateralSpeed.toFixed(3)} m/s, rate ${r.atCapture?.rateDegPerS.toFixed(3)} deg/s; ` +
        `the roll at the departure ${rollAtDeparture?.toFixed(1)} deg; the farthest ${most.range.toFixed(1)} m, the fastest ${most.closing.toFixed(2)} m/s; RCS propellant used ${(100 * r.propellantUsed).toFixed(2)} %`,
    );
    expect(pilot.failure).toBeNull();
    expect(pilot.done).toBe(true);
    expect(phases).toEqual(['depart', 'align', 'approach', 'capture', 'docked', 'leave']);
    // What happened, by the events: one undock, one capture (told to both craft), one hard dock, one undock; nothing lost, nothing broken.
    // Against the station the pilot's vessel is another twice, said after the event that made it so: the assembly at the dock, her ferry at the undock.
    // (The pilot's vessel by id: the mated pair the scenario starts with, her ferry after the first undock, the assembly of the dock, her ferry.)
    const ferry = flown[1]!;
    expect(flown).toHaveLength(4);
    expect(flown[3]).toBe(ferry);
    if (target === 'buoy') {
      // The ferry is the base: one vessel object throughout (its id the assembly's while docked), and no change of the pilot's vessel is told.
      expect(events.map((e) => e.type)).toEqual(['undocked', 'dockCapture', 'dockCapture', 'docked', 'undocked']);
    } else {
      expect(events.map((e) => e.type)).toEqual(['undocked', 'dockCapture', 'dockCapture', 'docked', 'activeVesselChanged', 'undocked', 'activeVesselChanged']);
      const changes = events.filter((e): e is Extract<SimEvent, { type: 'activeVesselChanged' }> => e.type === 'activeVesselChanged');
      const dock = events.find((e): e is Extract<SimEvent, { type: 'docked' }> => e.type === 'docked')!;
      // THE FERRY WAS THE ABSORBED ONE, and she is aboard the assembly from the advance of the dock ...
      expect(dock.absorbedVesselId).toBe(ferry);
      expect(changes[0]).toMatchObject({ previousVesselId: ferry, vesselId: dock.vesselId });
      // ... and IN HER FERRY again from the advance of the undock: a vessel of the ferry's own id, with her capsule.
      expect(changes[1]).toMatchObject({ previousVesselId: dock.vesselId, vesselId: ferry });
      expect(flown[2]).toBe(dock.vesselId);
    }
    expect(r).toMatchObject({ undocks: 2, captures: 1, docks: 1, lost: [], approaches: 1 });
    // It had to roll: the mated pair starts 60 degrees from a step of the type C port's 120, and the envelope allows 6.
    expect(Math.abs(rollAtDeparture!)).toBeGreaterThan(40);
    // It went out to its stand-off and came back.
    expect(most.range).toBeGreaterThan(6);
    // THE CAPTURE WAS INSIDE THE ENVELOPE BY THE INSTRUMENT'S LAST LOOK, with room: half of every limit of a type C port.
    const port = lib.parts['dock-port-c']!.modules.find((x) => x.type === 'dockingPort')!;
    if (port.type !== 'dockingPort') throw new Error('no port module');
    const e = port.capture;
    const c = r.atCapture!;
    expect(c.lateral).toBeLessThan(0.5 * e.maxLateral);
    expect(c.angleDeg).toBeLessThan(0.5 * e.maxAngleDeg);
    expect(Math.abs(c.rollDeg)).toBeLessThan(0.5 * e.maxRollDeg);
    expect(c.closing).toBeGreaterThan(e.minClosing);
    expect(c.closing).toBeLessThan(0.5 * e.maxClosing);
    expect(c.lateralSpeed).toBeLessThan(0.5 * e.maxLateralSpeed);
    expect(c.rateDegPerS).toBeLessThan(0.5 * e.maxRateDegPerS);
    // The hard dock came within the port's soft-capture time of the capture.
    const captured = events.find((x) => x.type === 'dockCapture')!.ut;
    const docked = events.find((x) => x.type === 'docked')!.ut;
    expect(docked - captured).toBeGreaterThan(1);
    expect(docked - captured).toBeLessThan(port.soft.timeout);
    // AT THE END: two vessels again, the pilot in the ferry, clear of the port, the own port free.
    expect(end.vessels).toHaveLength(2);
    const a = active(end);
    const b = other(end);
    expect(a.id).toBe(ferry);
    expect(a.parts.some((p) => p.instanceId === 'capsule')).toBe(true);
    expect(a.helm.controlPart).toBe(own);
    // THE ROSTER NAMES EACH VESSEL ONCE (the object a dock emptied is gone from it), and the vessel she left has nobody at its helm.
    const roster = (sim as unknown as { roster: Vessel[] }).roster;
    expect(roster.map((x) => x.id).sort()).toEqual([a.id, b.id].sort());
    expect(roster.every((x) => x.parts.length > 0)).toBe(true);
    expect(b.parts.some((p) => p.instanceId === 'capsule')).toBe(false);
    const va = roster.find((x) => x.id === a.id)!;
    const vb = roster.find((x) => x.id === b.id)!;
    const pa = portsOf(va).find((p) => va.parts[p.part]!.instanceId === FERRY_PORT)!;
    const pb = portsOf(vb).find((p) => vb.parts[p.part]!.instanceId === STATION_PORT)!;
    const gap = measurePorts(vb, portFrame(vb.parts[pb.part]!, pb.def), va, portFrame(va.parts[pa.part]!, pa.def), 0);
    // SHE LEFT BY THE TARGET CARD: out to the stand-off along the port's axis (8 m, within a metre), not closing.
    expect(gap.axial).toBeGreaterThan(7);
    expect(gap.closing).toBeLessThan(0.05);
    expect(['ready', 'cooldown']).toContain(portOf(a, FERRY_PORT).state);
    expect(portOf(a, FERRY_PORT).peer).toBeNull();
    // THE VESSEL SHE LEFT IS HELD AS A TARGET, by the port she left, for as long as she keeps it (two more seconds of frames).
    const held = { kind: 'port', vesselId: b.id, portId: theirs };
    expect(end.readouts.target?.ref).toEqual(held);
    for (let k = 0; k < 60; k++) {
      for (let i = 0; i < 4; i++) sim.step();
      const s = sim.snapshot();
      expect(s.readouts.target?.ref, `control tick ${k} after`).toEqual(held);
      expect(s.activeVesselId).toBe(ferry);
    }
    // The whole flight is a few minutes and a per cent or two of the thrusters' propellant.
    expect(took).toBeLessThan(300);
    expect(r.propellantUsed).toBeGreaterThan(0);
    expect(r.propellantUsed).toBeLessThan(0.1);
  }, 600_000);
});
