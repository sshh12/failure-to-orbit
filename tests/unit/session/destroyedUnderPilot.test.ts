/**
 * THE PILOT'S VESSEL DESTROYED UNDER HER IN A LOCAL SESSION (the lead's order of 2026-12-03, beside the seat's rule
 * of tests/unit/session/seatVacant.test.ts): whichever way the craft ends, the session tells the view it has
 * lost the vessel, the snapshot is built without a focus (`activeVesselId` null, `followedVesselId` what is
 * left in view), the events of the end are told once, and no frame throws.
 *   - BY THE ISLAND'S OWN STEP (a crash): the departure comes with the step's report, as it always did;
 *   - BY AN OPERATION APPLIED TO THE ISLAND OUTSIDE A STEP (no departure reaches the session: what a session over
 *     a replica is handed of its own craft): the session finds the vessel destroyed and held by nothing before
 *     it presents or steps (`LocalUniverseSession.noticeLoss`), and loses it as any other.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { createLocalSession } from '@/session';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { controls, flatTerrain, orbitScenario } from './fixtures';

/** `stagesAlreadyFired` at which the vehicle is its capsule alone. */
const CAPSULE = 7;
let lib: DefLibrary;
beforeAll(async () => {
  const live = await loadLibrary();
  lib = { ...live, scenarios: { ...live.scenarios, 't-orbit': orbitScenario(live.scenarios['lunar-direct']!, 't-orbit', 'earth', 300_000, 300_000, CAPSULE) } };
});

async function inOrbit(): Promise<ReturnType<typeof createLocalSession>> {
  const sim = createLocalSession(lib, 't-orbit', { terrain: flatTerrain(lib, { earth: 21.62, moon: -1900 }) });
  await sim.ready;
  for (let k = 0; k < 8; k++) sim.step();
  return sim;
}

/** Frames as the app makes them (the levers held, one snapshot a frame): every snapshot, and every event with the frame it was told in. */
function frames(sim: Awaited<ReturnType<typeof inOrbit>>, n: number): { shots: SimSnapshot[]; told: string[] } {
  const shots: SimSnapshot[] = [];
  const told: string[] = [];
  for (let k = 0; k < n; k++) {
    sim.setControls(controls({ throttle: 1 }));
    sim.advance(1 / 60);
    const s = sim.snapshot();
    shots.push(s);
    for (const e of s.events) told.push(e.type);
  }
  return { shots, told };
}

const count = (told: readonly string[], type: string): number => told.filter((t) => t === type).length;

/** What a snapshot states once the pilot's vessel is gone: nobody sits in a vessel, the view follows what is left of hers, the singleton blocks are the neutral ones. */
function expectLost(s: SimSnapshot, id: string): void {
  expect(s.activeVesselId).toBeNull();
  expect(s.followedVesselId).toBe(id);
  expect(s.appliedControls).toEqual(controls());
  expect(s.readouts.altitudeAsl).toBe(0);
  expect(s.staging.stages).toEqual([]);
  expect(s.patches).toEqual({ current: [], planned: [] });
  expect(s.nodes).toEqual([]);
}

describe('the pilot\'s vessel destroyed under her in a local session', () => {
  it('by the island\'s own step (a crash): no frame throws, the snapshot names no active vessel from the frame of the end, the end is told once', async () => {
    const sim = await inOrbit();
    const id = sim.active!.id;
    const R = lib.bodies['earth']!.radius;
    sim.debug.setVesselState(id, 'earth', { x: R + 60, y: 0, z: 0 }, { x: -400, y: 465, z: 0 });
    const { shots, told } = frames(sim, 600);
    const first = shots.findIndex((s) => s.activeVesselId === null);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(30);
    // Seated up to the frame of the end, in nothing from it on (no survivor is seated: the capsule was all she had).
    for (let k = 0; k < first; k++) expect(shots[k]!.activeVesselId, `frame ${k}`).toBe(id);
    for (let k = first; k < shots.length; k++) expectLost(shots[k]!, id);
    // The mission clock stands at the time of the loss.
    expect(shots[first - 1]!.readouts.met).toBeGreaterThan(0);
    for (let k = first; k < shots.length; k++) expect(shots[k]!.readouts.met, `frame ${k}`).toBe(shots[first - 1]!.readouts.met);
    // What is left in view of her vessel: listed once the control tick has put the wreck there, with no part.
    expect(shots[shots.length - 1]!.vessels.find((v) => v.id === id)).toMatchObject({ controllable: false, parts: [] });
    // The end is told once: the crew, the vessel, the mission.
    expect(count(told, 'crewLost')).toBe(1);
    expect(count(told, 'vesselRemoved')).toBe(1);
    expect(count(told, 'missionFailed')).toBe(1);
    expect(shots[shots.length - 1]!.mission).toMatchObject({ failed: true, crewAlive: false });
    expect(sim.commands.stage()).toMatchObject({ ok: false });
    sim.dispose();
  });

  it('by an operation applied to its island outside a step (no departure reaches the session): the next snapshot is built without a focus, the loss is said once, the session flies on', async () => {
    const sim = await inOrbit();
    const vessel = sim.active!;
    const id = vessel.id;
    const island = [...sim.universeHost.islands.values()][0]!.island;
    // The destroy of every part, as an operation (what a replica applies of a craft that is destroyed whole).
    island.applyOp({ op: 'destroy', slot: island.member(id)!.slot, parts: vessel.parts.map((_, i) => i), cause: 'collision' });
    expect(island.member(id)).toBeNull();
    // Before any step: the snapshot and the peek are built without a focus (the snapshot drains what the session says of the loss).
    const at = sim.snapshot();
    expectLost(at, id);
    expectLost(sim.peek(), id);
    const flown = frames(sim, 240);
    const shots = flown.shots;
    const told = [...at.events.map((e) => e.type), ...flown.told];
    for (const [k, s] of shots.entries()) {
      expectLost(s, id);
      expect(Number.isFinite(s.ut), `frame ${k}`).toBe(true);
    }
    expect(shots[shots.length - 1]!.vessels.find((v) => v.id === id)).toMatchObject({ controllable: false, parts: [] });
    // Said once by the session (no report of the island carried it), with the mission's end.
    expect(count(told, 'vesselRemoved')).toBe(1);
    expect(count(told, 'missionFailed')).toBe(1);
    expect(shots[shots.length - 1]!.mission).toMatchObject({ failed: true });
    expect(sim.commands.stage()).toMatchObject({ ok: false });
    // The clock went on: four seconds of frames are four seconds of the universe.
    expect(shots[shots.length - 1]!.simUt - shots[0]!.simUt).toBeCloseTo(239 / 60, 6);
    sim.dispose();
  });
});
