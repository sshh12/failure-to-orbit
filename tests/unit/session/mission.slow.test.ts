/**
 * THE MISSION ON `createLocalSession` (the acceptance of universe-directory; MIGRATION_V2 step 4.2): the
 * scripted pilot flies `lunar-direct` on the in-process universe, on the real tiles, and the flight is
 * judged against the trajectory guard recorded on the single-clock host (tests/mission/trajectory-guard.json):
 * the attended craft and the first vessel it shed bit for bit at 400 control ticks, the debris by fate
 * (2 s, 500 m), the counts of control ticks, steps and rails advances, the end tick, and the golden hash of
 * the session (tests/mission/golden.json). One flight, about a minute and a half.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { createLocalSession, LocalUniverseSession } from '@/session';
import { debrisDifferences, fatesOf, guardObserver, readGuard, sampleDifferences, survivorsOf, type GuardSample } from '../../../tools/sim/trajectoryGuard';
import { repoRoot } from '../../../tools/sim/realWorld';
import { flyOn, type Flown } from './helpers';
import { MILESTONE_FILE, recorded, type MilestoneFile } from './recordMilestones';
import { hasAllTiles } from '../sim-island/lazyGround';

let flight: Flown;
let samples: GuardSample[];
let wallSeconds: number;

describe.skipIf(!hasAllTiles())('the lunar-direct mission on createLocalSession against the trajectory guard', () => {
  beforeAll(async () => {
    const observer = guardObserver(readGuard().samples.map((s) => s.controlTick));
    const t0 = performance.now();
    flight = await flyOn(createLocalSession, 'lunar-direct', null, (s) => observer.onTick(s));
    wallSeconds = (performance.now() - t0) / 1000;
    samples = observer.samples();
  }, 600_000);

  it('the pilot completes the mission: every milestone, no failure, no cheat, no incomplete terrain query, under 5 minutes', () => {
    expect(flight.run.reason).toBe('done');
    expect(flight.run.failure).toBeNull();
    expect(flight.run.last.mission.failed).toBe(false);
    expect(flight.run.last.cheatCounter).toBe(0);
    expect(flight.run.last.terrain.incompleteQueries).toBe(0);
    expect(flight.run.last.milestones.map((m) => m.id)).toEqual(flight.sim.scenario.milestones.map((m) => m.id));
    expect(wallSeconds).toBeLessThan(300);
  });

  it('the same flight as on the single-clock host: control ticks, steps, rails advances and the end tick of the guard', () => {
    const guard = readGuard();
    expect(flight.run.stats.ticks).toBe(guard.flight.controlTicks);
    expect(flight.run.stats.steps).toBe(guard.flight.steps);
    expect(flight.run.stats.railsAdvances).toBe(guard.flight.railsAdvances);
    expect(Math.round(flight.run.finalUt * 120)).toBe(guard.flight.endTick);
  });

  it('the attended craft at the 400 samples is bit-identical to the recording', () => {
    const guard = readGuard();
    expect(samples).toHaveLength(guard.samples.length);
    expect(sampleDifferences(guard, samples).attended).toEqual([]);
  });

  it('the first vessel the craft shed (the launch clamps) is bit-identical to the recording at every sample that holds it', () => {
    expect(sampleDifferences(readGuard(), samples).firstShed).toEqual([]);
  });

  it('every piece of debris meets its recorded fate within 2 s and 500 m, and the survivors are where they were recorded', () => {
    const guard = readGuard();
    const defs = flight.sim.defs;
    const rows = debrisDifferences(guard, fatesOf(flight.debris), survivorsOf(flight.run.last), (id) => defs.bodies[id]!);
    expect(rows.filter((r) => r.problem !== null).map((r) => `${r.name}: ${r.problem}`)).toEqual([]);
    expect(rows).toHaveLength(guard.debris.length + guard.survivors.length);
  });

  it('the session hash is the golden one of the single-clock host', () => {
    const golden = JSON.parse(fs.readFileSync(path.join(repoRoot, 'tests', 'mission', 'golden.json'), 'utf8')) as { hash: string; steps: number };
    expect(flight.run.stats.steps).toBe(golden.steps);
    expect(flight.hash).toBe(golden.hash);
  });

  it('the objectives observer of the universe: the 17 milestones are those the single-clock host observed, in every field (the id, the time and every number of the data, to the bit)', () => {
    const golden = JSON.parse(fs.readFileSync(path.join(repoRoot, 'tests', 'mission', 'golden.json'), 'utf8')) as { hash: string; steps: number };
    const file = JSON.parse(fs.readFileSync(MILESTONE_FILE, 'utf8')) as MilestoneFile;
    // (The recording is of the flight the golden hash is of.)
    expect([file.hash, file.steps]).toEqual([golden.hash, golden.steps]);
    expect(file.milestones).toHaveLength(17);
    const now = flight.run.last.milestones.map(recorded);
    expect(now.map((m) => m.id)).toEqual(file.milestones.map((m) => m.id));
    for (let i = 0; i < now.length; i++) expect(now[i], now[i]!.id).toEqual(file.milestones[i]);
    // It is the observer of src/universe that kept them, attached to the pilot's craft.
    const s = flight.sim as LocalUniverseSession;
    expect(s.mission!.constructor.name).toBe('ObjectivesObserver');
    expect(s.mission!.craftId).toBe(s.active!.crafts[s.active!.helm.craft]!.craftId);
    expect(s.mission!.vesselId()).toBe(flight.run.last.activeVesselId);
  });

  it('it flew in the universe: one pilot on the live clock at the end tick, every vessel left a row of the directory, every removed one gone from it', () => {
    const s = flight.sim as LocalUniverseSession;
    expect(s).toBeInstanceOf(LocalUniverseSession);
    const u = s.directory;
    expect(u.pilots.get('local')).toMatchObject({ clockId: 'live', vesselId: flight.run.last.activeVesselId });
    expect(u.liveTick()).toBe(Math.round(flight.run.finalUt * 120));
    for (const v of flight.run.last.vessels) expect(u.vessels.get(v.id)?.status, v.name).not.toBe('tombstone');
    for (const f of flight.debris) expect(u.vessels.has(f.vesselId), f.name).toBe(false);
    expect(s.universeHost.islands.size).toBe(1);
  });
});
