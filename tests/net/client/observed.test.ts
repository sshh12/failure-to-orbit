/**
 * THE OBSERVED FLIGHT, WHOLE (brief `netcode-client`, acceptance; under NET=1): client B, seated on the
 * neighbouring pad, watches client A fly the ascent to the parking orbit under the scripted mission pilot,
 * with every staging. What B drew of A and of every piece A shed, at B's tick, against the server's state of
 * that vessel at the same tick, per tier of ARCHITECTURE 13.5; the engines within 150 ms and a round trip;
 * each staging event once; each spent stage in every frame, without a step, for as long as the tier names it.
 *
 * TWO FLIGHTS per profile (`OBSERVED_PROFILES`, default rtt150): the tier as ARCHITECTURE 14 has it (reach
 * 300 km: A and its stages leave B's tier about 265 s into the flight), and THE SAME WITH THE HARNESS'S REACH
 * RAISED TO 5,000 km, so that the first stage is named until its impact: no server sends the worldline of a
 * fate yet, which is what carries a spent stage past the tier (14).
 *
 * `OBSERVED_REPORT=<file>` appends one JSON line per flight.
 */
import { appendFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { nearLostMs } from '@/client/net';
import { createMissionPilot } from '@/pilot';
import { OBSERVED_BOUNDS, OBSERVED_TIERS, percentile, tierLines, Watch } from './harness/observed';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { library, profileOf, World, type ProfileName } from './harness/world';

const PROFILES = (process.env.OBSERVED_PROFILES ?? 'rtt150').split(',') as ProfileName[];
const rttOf = (p: ProfileName): number => Number(/^rtt(\d+)/.exec(p)![1]);

interface Observed {
  watch: Watch;
  craftId: string;
  serverStages: { key: string; inTier: boolean }[];
  reversals: number;
  resyncs: number;
  unknown: number;
  reappeared: number;
  lines: string;
}

async function observe(profile: ProfileName, reach: number): Promise<Observed> {
  const defs0 = await library();
  const base = defs0.scenarios['lunar-direct']!;
  const site = defs0.sites[base.site]!;
  const padClass = site.pads.find((p) => p.id === base.pad)!.class;
  const other = site.pads.find((p) => p.id !== base.pad && p.class === padClass)!;
  const sa: ScenarioDef = { ...base, id: 'obs-a', milestones: [] };
  const sb: ScenarioDef = { ...base, id: 'obs-b', milestones: [], pad: other.id };
  const defs: DefLibrary = { ...defs0, scenarios: { ...defs0.scenarios, 'obs-a': sa, 'obs-b': sb } };
  const world = await World.create({ scenario: 'obs-a', defs });
  // (The tier's numbers are the rules'; `reach` raises its reach for the line that follows the first stage to its impact.)
  world.server.nearTier = { reach };
  const a = await world.server.addScenarioCraft('obs-a', 'ann', { name: 'Alpha', seated: false });
  const b = await world.server.addScenarioCraft('obs-b', 'bob', { name: 'Beta', seated: false });
  const ann = world.addBot('ann', profileOf(profile, 3));
  const bob = world.addBot('bob', profileOf(profile, 4));
  await world.seat(ann, a.vesselId);
  await world.seat(bob, b.vesselId);
  const watch = new Watch(world, bob, a.vesselId, defs.bodies[a.bodyId]!.radius);
  const pilot = createMissionPilot(defs, sa, { physicsWarp: false });
  let prevUt = ann.session.peek().simUt;
  ann.pilot = (s, commands) => {
    const c = pilot.update(s, commands, s.simUt - prevUt);
    prevUt = s.simUt;
    return c;
  };
  // (Which stagings the watcher could show: those of a craft it held in a tier when the server fired them.)
  const serverStages: { key: string; inTier: boolean }[] = [];
  let seen = 0;
  let slices = 0;
  const each = (): boolean => {
    watch.server();
    if (++slices % 30 === 0) watch.fates();
    for (; seen < world.server.events.length; seen++) {
      const e = world.server.events[seen]!.event;
      if (e.type === 'stageFired') serverStages.push({ key: `${e.vesselId}#${e.stageIndex}`, inTier: bob.session.near.enginesOf(e.vesselId) !== null });
    }
    return pilot.phase === 'parkingCoast' || pilot.failure !== null;
  };
  await world.run(800, each);
  await world.run(20, () => {
    each();
    return false;
  });
  world.finish();
  watch.fates();
  watch.finish();
  const engines = watch.engineChanges.filter((c) => c.inTier);
  const lines = [
    `${profile}, reach ${reach / 1000} km, ${(world.scheduler.now() / 1000).toFixed(0)} s, the pilot at ${pilot.phase}${pilot.failure ? ` FAILED: ${pilot.failure}` : ''}`,
    ...tierLines(watch),
    `engines in the tier: ${engines.map((c) => `${c.what}${c.far ? ' (beyond 20 km)' : ''} ${c.shownAfterMs === null ? 'NEVER' : c.shownAfterMs.toFixed(0) + ' ms'}`).join(', ')}`,
    `stages: the server fired ${serverStages.map((s) => `${s.key}${s.inTier ? '' : ' (out of the tier)'}`).join(', ')}; shown ${[...watch.stagesShown].map(([k, n]) => `${k} x${n}`).join(', ')}`,
    ...[...watch.pieces.values()].map((p) => `${p.vesselId}: drawn ${((p.lastMs - p.firstMs) / 1000).toFixed(1)} s from ${(p.firstMs / 1000).toFixed(1)} s, ${p.frames} frames, ${p.missing} missing, largest step ${p.maxStep.toFixed(3)} m${p.fateMs !== null ? `, gone on the server at ${(p.fateMs / 1000).toFixed(1)} s, last drawn ${((p.lastMs - p.fateMs) / 1000).toFixed(2)} s after` : ', still there at the end'}`),
  ].join('\n');
  console.log(lines);
  if (process.env.OBSERVED_REPORT) {
    appendFileSync(process.env.OBSERVED_REPORT, JSON.stringify({ profile, reach, tiers: Object.fromEntries(OBSERVED_TIERS.map((t) => [t, { compared: watch.tiers[t].compared, p50: percentile(watch.tiers[t], 0.5), p99: percentile(watch.tiers[t], 0.99), max: watch.tiers[t].max, worst: watch.tiers[t].worst }])), engines: watch.engineChanges, serverStages, stagesShown: [...watch.stagesShown], pieces: [...watch.pieces.values()], near: bob.stats.near, bytes: bob.stats.bytes }) + '\n');
  }
  const out = { watch, craftId: a.vesselId, serverStages, reversals: bob.stats.reversals, resyncs: bob.stats.resyncsAsked, unknown: bob.stats.near.unknown, reappeared: bob.reappeared, lines };
  ann.session.dispose();
  bob.session.dispose();
  return out;
}

function hold(o: Observed, profile: ProfileName): void {
  const w = o.watch;
  // THE BOUNDS OF 13.5 for a craft of the near tier: 5 m under thrust within 20 km, 50 m beyond; at rest it stands.
  expect(w.tiers.nearThrusting.compared, o.lines).toBeGreaterThan(1000);
  expect(w.tiers.nearThrusting.max, o.lines).toBeLessThan(OBSERVED_BOUNDS.nearThrusting);
  expect(w.tiers.farThrusting.compared, o.lines).toBeGreaterThan(1000);
  expect(w.tiers.farThrusting.max, o.lines).toBeLessThan(OBSERVED_BOUNDS.farThrusting);
  expect(w.tiers.atRest.max, o.lines).toBeLessThan(0.1);
  // COASTING BEYOND 20 km: THE BOUND IS 2 m (ARCHITECTURE 13.5 as amended by the lead's decision of 2026-12-03 on
  // request lead-15; within 20 km it stays 1 m). The far band's grid is 1 m and 1 m/s (the wire's `NEAR_COARSE`):
  // a sample alone is up to 0.87 m off, and its velocity carries that much a second; 1.18 m was measured at worst.
  expect(w.tiers.farCoasting.compared, o.lines).toBeGreaterThan(1000);
  expect(w.tiers.farCoasting.max, o.lines).toBeLessThan(OBSERVED_BOUNDS.farCoasting);
  expect(percentile(w.tiers.farCoasting, 0.99), o.lines).toBeLessThan(1.25);
  // THREE TIERS THIS FLIGHT HAS NO SAMPLE OF, SAID AND HELD (review 1, finding 11: they compared 0 states and nothing
  // said so; "1 m coasting within 20 km" read as if this flight held it). Seen from the neighbouring pad the rocket
  // never coasts within 20 km (it is 180 km up at its engine's end) and is never in the watcher's island. THE
  // BOUNDS OF THOSE TIERS ARE HELD WHERE THEY HAVE SAMPLES: tests/unit/client/observed.test.ts (a burn watched from
  // 5 km: near tier, coasting within 20 km, 1 m; from 500 m: one island, 0.05 m coasting and 0.5 m under thrust).
  // A flight that comes to have samples of one of them fails here: its bound is then to be held here too.
  for (const tier of ['nearCoasting', 'islandCoasting', 'islandThrusting'] as const) expect(w.tiers[tier].compared, `${tier}: ${o.lines}`).toBe(0);
  // Debris outside every island is the directory's half-second point mass, a straight line between its steps:
  // what is drawn is held to that model's own coarseness, not to a craft's bound.
  expect(percentile(w.tiers.outsideIslands, 0.99), o.lines).toBeLessThan(25);
  // EACH STAGING EVENT ONCE: every stage the server fired while the watcher held the craft, and no other.
  const due = o.serverStages.filter((s) => s.inTier).map((s) => s.key);
  expect(due.length, o.lines).toBeGreaterThanOrEqual(3);
  expect([...w.stagesShown.keys()].sort(), o.lines).toEqual([...due].sort());
  for (const n of w.stagesShown.values()) expect(n, o.lines).toBe(1);
  // THROTTLE, IGNITION AND SHUTDOWN WITHIN A SAMPLE OF THE CRAFT'S BAND, 50 ms AND THE ROUND TRIP: 150 ms and the round
  // trip within 20 km. Beyond, a craft is told of `nearFarRate` times a second, and one with a pilot is followed to any distance.
  const engines = w.engineChanges.filter((c) => c.inTier);
  expect(engines.length, o.lines).toBeGreaterThan(0);
  const { nearRate, nearFarRate } = DEFAULT_UNIVERSE_RULES.limits;
  for (const c of engines) expect(c.shownAfterMs, o.lines).toBeLessThanOrEqual(1000 / (c.far ? nearFarRate : nearRate) + 50 + rttOf(profile) + (profile.endsWith('-stalls') ? 200 : 0));
  // EVERY VESSEL IN EVERY FRAME from its first to its last, and its place never steps (a blend of two conics that differ by what half a second of thrust makes).
  expect(w.pieces.size, o.lines).toBeGreaterThanOrEqual(8);
  for (const p of w.pieces.values()) {
    expect(p.missing, `${p.vesselId}\n${o.lines}`).toBe(0);
    expect(p.maxStep, `${p.vesselId}\n${o.lines}`).toBeLessThan(3);
  }
  expect(o.unknown, o.lines).toBe(0);
  expect(o.reappeared, o.lines).toBe(0);
  expect(o.reversals, o.lines).toBe(0);
  expect(o.resyncs, o.lines).toBe(0);
}

describe.each(PROFILES)('B watches A fly the ascent from the neighbouring pad at %s', (profile) => {
  it('with the tier of ARCHITECTURE 14 (reach 300 km): the bounds per tier, the engines, each staging once, every piece in every frame while the tier names it', async () => {
    const o = await observe(profile, DEFAULT_UNIVERSE_RULES.limits.nearReach);
    hold(o, profile);
  }, 900_000);

  it('with the reach raised to 5,000 km: the first stage is drawn in every frame from its separation TO ITS IMPACT', async () => {
    const o = await observe(profile, 5_000_000);
    const w = o.watch;
    // (This flight is not held to the bounds of the craft itself: with this reach the watcher still holds the
    // rocket when its engine stops, and from there the near tier states it where it was, request
    // universe-directory-19: 6 km off and a step of 666 m, measured. The flight above is the one for the bounds.)
    const stage = [...w.pieces.values()].find((p) => p.vesselId.includes('interstage'))!;
    expect(stage, o.lines).toBeDefined();
    expect(stage.fateMs, o.lines).not.toBeNull();
    expect(stage.missing, o.lines).toBe(0);
    // (Drawn until the server had none of it left, and gone within the time a vessel no sample names is kept.)
    expect(stage.lastMs, o.lines).toBeGreaterThan(stage.fateMs! - 2000);
    expect(stage.lastMs, o.lines).toBeLessThan(stage.fateMs! + nearLostMs(DEFAULT_UNIVERSE_RULES.limits).far + 1500);
    expect(stage.lastMs - stage.firstMs, o.lines).toBeGreaterThan(300_000);
    // Its place never steps by more than the directory's half-second model of debris moves it between two of its own steps.
    expect(stage.maxStep, o.lines).toBeLessThan(8);
    // Every piece the rocket shed is in every frame from its first to its last; every staging of the flight is shown once.
    expect(w.pieces.size, o.lines).toBeGreaterThanOrEqual(9);
    for (const p of w.pieces.values()) expect(p.missing, `${p.vesselId}\n${o.lines}`).toBe(0);
    expect([...w.stagesShown.keys()].sort(), o.lines).toEqual(o.serverStages.map((s) => s.key).sort());
    for (const n of w.stagesShown.values()) expect(n, o.lines).toBe(1);
    expect(o.unknown, o.lines).toBe(0);
    expect(o.reappeared, o.lines).toBe(0);
    expect(o.reversals, o.lines).toBe(0);
  }, 900_000);
});
