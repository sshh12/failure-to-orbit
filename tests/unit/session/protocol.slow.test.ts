/**
 * The terrain protocol of the Sim contract and the replay of an input log, on the real baked tiles with
 * the scripted pilot flying short legs of the mission (the QA starts):
 *
 *  - a run that awaits `terrainPending()` ends in the same state whether the tile I/O answers at once or
 *    late and out of order;
 *  - a run that does not await STANDS where its next step would read ground that is not in, and says so;
 *  - feeding the recorded input log to a fresh Sim reproduces the state hash.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { createMissionPilot, replayHeadless, runHeadless, type RunResult } from '@/pilot';
import { openSession, type DiagnosedSession } from '../../../tools/sim/realWorld';
import { createRealTerrain, delayedSource } from '../../../tools/sim/realWorld';
import { active, loadLibrary, stepUntil } from './fixtures';
import { hasAllTiles } from '../sim-island/lazyGround';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

interface Leg {
  sim: DiagnosedSession;
  run: RunResult;
  hash: string;
  reads: number;
}

/** Fly a QA start with the pilot until `until` holds (or the pilot is done). */
async function flyLeg(scenario: string, until: (s: SimSnapshot) => boolean, opts: { delayed?: boolean; awaitTerrain?: boolean; maxSimTime?: number } = {}): Promise<Leg> {
  let delayed: ReturnType<typeof delayedSource> | null = null;
  const terrain = await createRealTerrain(defs, opts.delayed ? { wrapSource: (source) => (delayed = delayedSource(source)) } : {});
  const sim = openSession(defs, scenario, { terrain });
  const pilot = createMissionPilot(defs, sim.scenario);
  const run = await runHeadless(sim, pilot, { until, maxSimTime: opts.maxSimTime ?? 3 * 3600, ...(opts.awaitTerrain === false ? { awaitTerrain: false } : {}) });
  // (TypeScript cannot see the assignment inside the callback.)
  const reads = (delayed as ReturnType<typeof delayedSource> | null)?.reads ?? 0;
  return { sim, run, hash: sim.stateHash(), reads };
}

/** Landed on the Moon and at rest for ten seconds. */
const landedForTenSeconds = (): ((s: SimSnapshot) => boolean) => {
  let since = NaN;
  return (s) => {
    const v = active(s);
    if (v.bodyId !== 'moon' || v.situation !== 'landed') {
      since = NaN;
      return false;
    }
    if (Number.isNaN(since)) since = s.simUt;
    return s.simUt - since >= 10;
  };
};

describe.skipIf(!hasAllTiles())('terrain protocol', () => {
  it('powered descent to the lunar surface: the same state with prompt and with late tile I/O', async () => {
    const prompt = await flyLeg('qa-powered-descent', landedForTenSeconds());
    const late = await flyLeg('qa-powered-descent', landedForTenSeconds(), { delayed: true });
    expect(prompt.run.reason).toBe('until');
    expect(late.run.reason).toBe('until');
    expect(late.reads).toBeGreaterThan(50);
    for (const leg of [prompt, late]) {
      const s = leg.run.last;
      expect(s.terrain.incompleteQueries).toBe(0);
      expect(s.terrain.complete).toBe(true);
      expect(leg.sim.stats().terrainWarpClamps).toBe(0);
      expect(s.readouts.landingTarget!.distance).toBeLessThan(1500);
      expect(s.mission.failed).toBe(false);
    }
    expect(late.run.stats.steps).toBe(prompt.run.stats.steps);
    expect(late.run.stats.ticks).toBe(prompt.run.stats.ticks);
    expect(late.run.finalUt).toBe(prompt.run.finalUt);
    expect(late.hash).toBe(prompt.hash);
    // The descent really used the deep data: the sim asked for it again and again on the way down.
    expect(prompt.sim.stats().terrainRequests).toBeGreaterThan(20);
  }, 120_000);

  it('entry to splashdown: the same state with prompt and with late tile I/O', async () => {
    const prompt = await flyLeg('qa-entry', () => false);
    const late = await flyLeg('qa-entry', () => false, { delayed: true });
    expect(prompt.run.reason).toBe('done');
    expect(late.run.reason).toBe('done');
    expect(late.reads).toBeGreaterThan(20);
    expect(prompt.run.last.terrain.incompleteQueries).toBe(0);
    expect(late.run.last.terrain.incompleteQueries).toBe(0);
    expect(active(prompt.run.last).situation).toBe('splashed');
    expect(late.run.stats.steps).toBe(prompt.run.stats.steps);
    expect(late.hash).toBe(prompt.hash);
  }, 120_000);

  it('a run that does not await the terrain stands where the ground is not in, says why, and flies on once it is', async () => {
    // Nothing ever yields to the tile I/O: the ground for the descent never arrives.
    const leg = await flyLeg('qa-powered-descent', (s) => s.time.limitedBy?.kind === 'held', { awaitTerrain: false, maxSimTime: 2400 });
    expect(leg.run.reason).toBe('until');
    const sim = leg.sim;
    const stood = leg.run.last;
    expect(stood.time.limitedBy?.text).toBe('Terrain data loading');
    expect(stood.terrain.pending).toBe(true);
    // It stands high enough that no step has read ground that is not final, and no step is made however often it is asked.
    expect(active(stood).situation).not.toBe('landed');
    expect(stood.terrain.incompleteQueries).toBe(0);
    for (let k = 0; k < 600; k++) sim.step();
    expect(sim.peek().simUt).toBe(stood.simUt);
    expect(active(sim.peek()).r).toEqual(active(stood).r);
    for (let p = sim.terrainPending(); p !== null; p = sim.terrainPending()) await p;
    expect(stepUntil(sim, (x) => x.simUt > stood.simUt + 1, 10 * 120)).toBeGreaterThan(0);
    const after = sim.peek();
    expect(after.time.limitedBy?.kind).not.toBe('held');
    expect(after.terrain.complete).toBe(true);
  }, 120_000);
});

describe.skipIf(!hasAllTiles())('replay', () => {
  it('the recorded input log of a flown leg reproduces the state hash on a fresh Sim', async () => {
    const terrain = await createRealTerrain(defs);
    const sim = openSession(defs, 'qa-entry', { terrain });
    const pilot = createMissionPilot(defs, sim.scenario);
    const flown = await runHeadless(sim, pilot, { maxSimTime: 3 * 3600 });
    expect(flown.reason).toBe('done');
    expect(flown.inputLog.length).toBeGreaterThan(50);
    expect(flown.inputLog.some((e) => e.commands.some((c) => c.name === 'stage'))).toBe(true);
    expect(flown.inputLog.some((e) => e.controls !== undefined && e.controls.roll !== 0)).toBe(true);
    // The log is plain data: it survives a round trip through JSON.
    const log = JSON.parse(JSON.stringify(flown.inputLog)) as typeof flown.inputLog;
    const again = openSession(defs, 'qa-entry', { terrain: await createRealTerrain(defs) });
    const replayed = await replayHeadless(again, log, { ticks: flown.stats.ticks, maxSimTime: 3 * 3600 });
    expect(replayed.reason).toBe('logEnd');
    expect(replayed.stats.steps).toBe(flown.stats.steps);
    expect(replayed.stats.railsAdvances).toBe(flown.stats.railsAdvances);
    expect(replayed.finalUt).toBe(flown.finalUt);
    expect(again.stateHash()).toBe(sim.stateHash());
    // A log with one input changed ends somewhere else.
    const changed = log.map((e) => ({ ...e, commands: e.commands.slice() }));
    const firstRoll = changed.find((e) => e.controls !== undefined && e.controls.roll !== 0)!;
    firstRoll.controls = { ...firstRoll.controls!, roll: -firstRoll.controls!.roll };
    const other = openSession(defs, 'qa-entry', { terrain: await createRealTerrain(defs) });
    await replayHeadless(other, changed, { ticks: flown.stats.ticks, maxSimTime: 3 * 3600 });
    expect(other.stateHash()).not.toBe(sim.stateHash());
  }, 120_000);
});
