/**
 * THE MISSION RIDES ON THE SPAWN (session-switch round 3; the lead's decision of 2026-12-03):
 * `SpawnRequest.mission` names a scenario whose objectives apply to the spawned craft from its seat on, for
 * every such spawn; a craft without one has none; the snapshot's objectives are the active craft's.
 *
 * THE PROOF, on the real tiles: in the universe with nobody in it (`local-universe`), a craft is spawned with the
 * mission `lunar-direct` on the mission's own pad and the scripted mission pilot flies it through the session
 * to all 17 milestones with no cheat - spawned at the universe's instant, and spawned 300 s late (the player was
 * in the menu while the clock ran: 18,000 frames of `advance` and `snapshot` before the launch).
 */
import fs from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SeatResult } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import { createMissionPilot, runHeadless, type RunResult } from '@/pilot';
import { createLocalSession, type LocalUniverseSession } from '@/session';
import { active, controls, createRealTerrain, flatTerrain, loadLibrary } from './fixtures';
import { bits, inconsistencies } from './helpers';
import { MILESTONE_FILE, type MilestoneFile } from './recordMilestones';
import { hasAllTiles } from '../sim-island/lazyGround';

const EMPTY = 'local-universe';
const MISSION = 'lunar-direct';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const ok = (r: SeatResult): Extract<SeatResult, { ok: true }> => {
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r;
};
const request = (pad: string, name: string, mission?: string) => {
  const sc = defs.scenarios[MISSION]!;
  return { vehicleId: sc.vehicle, site: sc.site, pad, slot: { kind: 'live' as const }, name, ...(mission !== undefined ? { mission } : {}) };
};

interface SpawnedFlight {
  sim: LocalUniverseSession;
  run: RunResult;
  /** Seconds after the universe's instant at which the craft was spawned, and at which its clamps let go. */
  spawnedAfter: number;
  liftoffAfter: number;
  notes: string[];
}

/** The menu for `lateSeconds` of the running clock, then the launch with the mission, then the scripted pilot to the end. */
async function flySpawned(lateSeconds: number): Promise<SpawnedFlight> {
  const terrain = await createRealTerrain(defs);
  const sim = createLocalSession(defs, EMPTY, { terrain });
  await sim.ready;
  const t0 = sim.ut;
  for (let k = 0; k < lateSeconds * 60; k++) {
    sim.advance(1 / 60);
    sim.snapshot();
  }
  const spawnedAfter = sim.ut - t0;
  ok(await sim.universe.spawn(request(defs.scenarios[MISSION]!.pad!, 'Menu launch', MISSION)));
  const pilot = createMissionPilot(defs, defs.scenarios[MISSION]!, {});
  const run = await runHeadless(sim, pilot, { maxSimTime: 14 * 86400 });
  const liftoff = run.last.milestones.find((m) => m.id === 'LIFTOFF');
  return { sim, run, spawnedAfter, liftoffAfter: liftoff ? liftoff.ut - t0 : NaN, notes: pilot.log.map((l) => JSON.stringify(l)) };
}

function expectMission(f: SpawnedFlight): void {
  const ids = defs.scenarios[MISSION]!.milestones.map((m) => m.id);
  expect(ids).toHaveLength(17);
  if (f.run.failure !== null || f.run.reason !== 'done') console.log(f.notes.slice(-12).join('\n'));
  expect(f.run.failure).toBeNull();
  expect(f.run.reason).toBe('done');
  expect(f.run.last.milestones.map((m) => m.id)).toEqual(ids);
  expect(f.run.last.mission).toEqual({ failed: false, failureReason: null, crewAlive: true });
  expect(f.run.last.cheatCounter).toBe(0);
  expect(f.sim.cheatCounter).toBe(0);
  expect(f.run.last.terrain.incompleteQueries).toBe(0);
  // The snapshot names the universe's scenario, and the objectives are the spawned craft's own observer.
  expect(f.run.last.scenario).toEqual({ id: EMPTY, startKind: 'none', stagesAlreadyFired: 0 });
  expect(f.sim.mission!.vesselId()).toBe(f.run.last.activeVesselId);
  expect(f.run.last.surfaceTargets.some((t) => t.kind === 'landing')).toBe(true);
  expect(inconsistencies(f.sim)).toEqual([]);
}

describe.skipIf(!hasAllTiles())('the lunar-direct mission flown on a craft spawned with it into the universe with nobody in it (real tiles)', () => {
  it('spawned at the universe\'s instant: all 17 milestones, cheatCounter 0, no failure, no incomplete terrain query; every milestone at the instant of the recorded golden flight', async () => {
    const f = await flySpawned(0);
    expectMission(f);
    expect(f.spawnedAfter).toBe(0);
    const file = JSON.parse(fs.readFileSync(MILESTONE_FILE, 'utf8')) as MilestoneFile;
    const moved = f.run.last.milestones.filter((m, i) => bits(m.ut) !== file.milestones[i]!.ut).map((m) => m.id);
    console.log(`spawned at the instant: lift-off at T+${f.liftoffAfter.toFixed(3)} s, ${f.run.stats.steps} steps, ${f.run.stats.railsAdvances} rails advances, state hash ${f.sim.stateHash()}; milestones whose instant differs from the golden flight's: ${moved.join(', ') || 'none'}`);
    expect(moved).toEqual([]);
    expect(f.run.stats.steps).toBe(file.steps);
    f.sim.dispose();
  }, 900_000);

  it('spawned 300 s late (18,000 frames of the menu while the clock ran): all 17 milestones, cheatCounter 0, no failure', async () => {
    const f = await flySpawned(300);
    console.log(`spawned ${f.spawnedAfter.toFixed(3)} s late: lift-off at T+${f.liftoffAfter.toFixed(3)} s, ${f.run.stats.steps} steps, ${f.run.stats.railsAdvances} rails advances, mission time ${(f.run.simTime / 86400).toFixed(3)} d, reason ${f.run.reason}, failure ${f.run.failure ?? 'none'}; reached ${f.run.last.milestones.map((m) => m.id).join(' ')}\n${f.notes.filter((n) => /launch at/.test(n)).join('\n')}`);
    expect(f.spawnedAfter).toBeCloseTo(300, 6);
    expectMission(f);
    f.sim.dispose();
  }, 900_000);
});

describe('objectives by craft (flat terrain)', () => {
  const flat = () => flatTerrain(defs, { earth: 21.62, moon: -1900 });
  const start = async (scenario = EMPTY): Promise<LocalUniverseSession> => {
    const sim = createLocalSession(defs, scenario, { terrain: flat() });
    await sim.ready;
    return sim;
  };
  const ids = (s: SimSnapshot): string[] => s.milestones.map((m) => m.id);
  /** Ignition and the climb until the radar altitude passes `altitude` (or the craft is gone). */
  const climb = (sim: LocalUniverseSession, altitude: number): void => {
    sim.setControls(controls({ throttle: 1 }));
    expect(sim.commands.stage()).toEqual({ ok: true });
    for (let k = 0; k < 120 * 40 && sim.peek().activeVesselId !== null && sim.peek().readouts.altitudeRadar < altitude; k++) sim.step();
  };
  /**
   * Ignition and the climb until the craft has CLEARED its pad (the pads store names it on no pad any more): request
   * session-switch-14 - a craft that has not cleared its pad goes back to the hangar when its pilot leaves it, a launch
   * from its seat included.
   */
  const climbClear = (sim: LocalUniverseSession): void => {
    const id = sim.peek().activeVesselId!;
    const held = (): boolean => sim.stores.pads.get().some((p) => p.vesselId === id);
    expect(held()).toBe(true);
    sim.setControls(controls({ throttle: 1 }));
    expect(sim.commands.stage()).toEqual({ ok: true });
    for (let k = 0; k < 120 * 90 && held(); k++) sim.step();
    expect(held(), 'clear of its pad').toBe(false);
  };

  it('TWO MISSIONS IN ONE SESSION: the first craft is destroyed at its pad and its mission fails; a second spawn with the mission has objectives of its own, with nothing reached and nothing failed, and reaches its own lift-off', async () => {
    const sim = await start();
    const pad = defs.scenarios[MISSION]!.pad!;
    const first = ok(await sim.universe.spawn(request(pad, 'First', MISSION)));
    expect(ids(sim.peek())).toEqual([]);
    const firstObjectives = sim.mission!;
    climb(sim, 40);
    expect(ids(sim.peek())).toEqual(['LIFTOFF']);
    const firstLiftoff = sim.peek().milestones[0]!.ut;
    // The engines are shut down 40 m up: the stack falls back onto its pad and is destroyed there.
    sim.setControls(controls({ throttle: 0 }));
    for (let k = 0; k < 120 * 60 && !sim.peek().mission.failed; k++) sim.step();
    for (let k = 0; k < 120 * 5; k++) sim.step();
    const lost = sim.peek();
    expect(lost.mission.failed).toBe(true);
    expect(lost.mission.failureReason).toBeTruthy();
    // (What falls from the top of the stack can pass its greatest dynamic pressure on the way down: a record of the first craft's too.)
    const reached = ids(lost);
    expect(reached[0]).toBe('LIFTOFF');
    expect(reached.filter((m) => m !== 'LIFTOFF' && m !== 'MAX_Q')).toEqual([]);
    expect(sim.directory.vessels.get(first.vesselId)?.status ?? 'tombstone').toBe('tombstone');
    // The second launch with the mission, from the same pad: its own objectives, fresh.
    const second = ok(await sim.universe.spawn(request(pad, 'Second', MISSION)));
    expect(second.vesselId).not.toBe(first.vesselId);
    const s = sim.peek();
    expect(s.activeVesselId).toBe(second.vesselId);
    expect(ids(s)).toEqual([]);
    expect(s.mission).toEqual({ failed: false, failureReason: null, crewAlive: true });
    expect(s.readouts.met).toBe(0);
    expect(sim.mission).not.toBe(firstObjectives);
    expect(sim.mission!.vesselId()).toBe(second.vesselId);
    expect(active(s).situation).toBe('prelaunch');
    climb(sim, 150);
    const up = sim.peek();
    expect(ids(up)).toEqual(['LIFTOFF']);
    expect(up.milestones[0]!.ut).toBeGreaterThan(firstLiftoff);
    expect(up.mission.failed).toBe(false);
    expect(up.cheatCounter).toBe(0);
    // What the first craft reached and how it ended is still its own record.
    expect(firstObjectives.failed).toBe(true);
    expect(firstObjectives.milestones.records.map((m) => m.id)).toEqual(reached);
    expect(inconsistencies(sim)).toEqual([]);
    sim.dispose();
  });

  it('a craft spawned without a mission has no objectives (no milestone at its lift-off, its mission time from its own lift-off); a mission the library does not have is refused and changes nothing', async () => {
    const sim = await start();
    const pads = defs.sites[defs.scenarios[MISSION]!.site]!.pads.filter((p) => p.class === 'heavy').map((p) => p.id);
    const before = sim.stateHash();
    expect(await sim.universe.spawn(request(pads[0]!, 'Nowhere', 'no-such-mission'))).toEqual({ ok: false, reason: 'No such mission: no-such-mission', alternative: null });
    expect(sim.stateHash()).toBe(before);
    ok(await sim.universe.spawn(request(pads[0]!, 'Plain')));
    expect(sim.mission).toBeNull();
    expect(sim.peek().surfaceTargets.some((t) => t.kind === 'landing')).toBe(false);
    climb(sim, 150);
    const s = sim.peek();
    expect(s.readouts.altitudeRadar).toBeGreaterThan(100);
    expect(ids(s)).toEqual([]);
    expect(s.mission).toEqual({ failed: false, failureReason: null, crewAlive: true });
    expect(s.readouts.met).toBeGreaterThan(0);
    expect(s.readouts.met).toBeLessThan(40);
    sim.dispose();
  });

  it('WHEN THE PILOT CHANGES CRAFT THE OBJECTIVES ARE THE NEW CRAFT\'S: a mission craft, then a craft without one, then back by attach; and in a session of a mission scenario a craft spawned beside the scenario\'s own does not inherit what that one reached', async () => {
    const sim = await start();
    const pads = defs.sites[defs.scenarios[MISSION]!.site]!.pads.filter((p) => p.class === 'heavy').map((p) => p.id);
    const fly = (): void => {
      sim.setControls(controls({ throttle: 0.001 }));
      sim.setControls(controls());
    };
    // (Before any craft: no objectives, so the snapshot names no mission.)
    expect(sim.peek().missionScenarioId).toBeNull();
    const a = ok(await sim.universe.spawn(request(pads[0]!, 'With a mission', MISSION)));
    const mine = sim.mission!;
    expect(sim.peek().surfaceTargets.some((t) => t.kind === 'landing')).toBe(true);
    // The snapshot names the mission whose rules the objectives keep (the HUD's milestone titles), beside the
    // universe's own scenario (B02 of docs/qa/v2/trailer-platform-feedback.md).
    expect(sim.peek().scenario!.id).toBe(EMPTY);
    expect(sim.peek().missionScenarioId).toBe(MISSION);
    // RESTATED BY REQUEST session-switch-14 (the mission craft was only touched on its pad): it clears its pad before
    // the next craft is launched from its seat - else that launch would roll it back - and flies on unattended meanwhile.
    climbClear(sim);
    const b = ok(await sim.universe.spawn(request(pads[1]!, 'Without one')));
    expect(sim.directory.vessels.has(a.vesselId)).toBe(true);
    expect(sim.peek().activeVesselId).toBe(b.vesselId);
    expect(sim.mission).toBeNull();
    expect(sim.peek().surfaceTargets.some((t) => t.kind === 'landing')).toBe(false);
    expect(sim.peek().missionScenarioId).toBeNull();
    fly();
    expect(await sim.universe.attach(a.vesselId)).toMatchObject({ ok: true });
    expect(sim.mission).toBe(mine);
    expect(sim.peek().surfaceTargets.some((t) => t.kind === 'landing')).toBe(true);
    expect(sim.snapshot().missionScenarioId).toBe(MISSION);
    sim.dispose();
    // A session of the mission scenario itself: the scenario's craft has the scenario's objectives, as ever.
    const direct = await start(MISSION);
    expect(direct.peek().missionScenarioId).toBe(MISSION);
    const own = direct.peek().activeVesselId!;
    // (RESTATED BY REQUEST session-switch-14: up past its pad's clearance, not 150 m - a launch from its seat would roll back a craft that has not cleared its pad.)
    climbClear(direct);
    expect(ids(direct.peek())).toEqual(['LIFTOFF']);
    const beside = ok(await direct.universe.spawn(request(pads[1]!, 'Beside')));
    expect(direct.peek().activeVesselId).toBe(beside.vesselId);
    expect(ids(direct.peek())).toEqual([]);
    expect(direct.peek().vessels.some((v) => v.id === own)).toBe(true);
    direct.dispose();
  });
});
