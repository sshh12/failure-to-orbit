/**
 * THE OBSERVED FLIGHT, its short slice (brief `netcode-client`, acceptance; the whole ascent with every
 * staging and every spent stage to its impact is `tests/net/client/observed.test.ts`, under NET=1).
 *
 * Client B watches client A, each behind its own 150 ms link, the server sending the near tier and the
 * relevant set as ARCHITECTURE 14 has them (the harness's glue: no gateway sends them yet):
 *   1. A BURN AT 500 m: two landers on one low orbit, 500 m apart, are ONE island (the join distance is 1 km):
 *      B draws A from its own replica, predicted with the controls the frames report. Bounds of 13.5: 0.05 m
 *      coasting, 0.5 m under main-engine thrust.
 *   2. A BURN AT 5 km: two islands. B draws A from the near tier, on the blend of the osculating conics of its
 *      samples. Bounds: 1 m coasting, 5 m under thrust (within 20 km).
 *   3. THE FIRST 45 s OF AN ASCENT FROM A NEIGHBOURING PAD (4.1 km away: another island from the start): the
 *      ignition is shown within 150 ms and a round trip, the first staging event once, the clamps stay on the
 *      stack until the server releases them and are then drawn where they stand.
 * What is compared is always what B drew at its tick against the server's state of that vessel at the same tick.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { ControlInputs } from '@/core/contracts/controls';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { createMissionPilot } from '@/pilot';
import { OBSERVED_BOUNDS, tierLines, Watch } from '../../net/client/harness/observed';
import { stateBodyOf } from '../../net/client/harness/reversalRuns';
import { library, profileOf, World, type Bot } from '../../net/client/harness/world';

const levers = (throttle: number): ControlInputs => ({ pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle });

/** Two landers on one low orbit, `separation` metres apart along it. */
function twoOnOrbit(defs: DefLibrary, separation: number): DefLibrary {
  const base = defs.scenarios['qa-powered-descent']!;
  const bodyId = stateBodyOf(defs.scenarios['qa-entry']!);
  const body = defs.bodies[bodyId]!;
  const r = body.radius + 400_000;
  const speed = Math.sqrt(body.mu / r);
  const at = (id: string, along: number): ScenarioDef => ({ ...base, id, milestones: [], start: { kind: 'state', bodyId, r: [r * Math.cos(along / r), r * Math.sin(along / r), 0], v: [-speed * Math.sin(along / r), speed * Math.cos(along / r), 0], attitude: 'prograde' } });
  return { ...defs, scenarios: { ...defs.scenarios, 'burn-a': at('burn-a', 0), 'burn-b': at('burn-b', separation) } };
}

interface Burn {
  watch: Watch;
  ann: Bot;
  bob: Bot;
  oneIsland: boolean;
  lines: string;
}

/** Per separation: the largest step of what was drawn up to a second after the engine's end, and over the whole run with four seconds of coast after it. */
const afterShutdown = new Map<number, { before: number[]; after: number[]; coastingBefore: number; coastingMaxBefore: number }>();

/** Ann opens her main engine for ten seconds; Bob, `separation` metres away, watches. */
async function burn(separation: number): Promise<Burn> {
  const defs = twoOnOrbit(await library(), separation);
  const world = await World.create({ scenario: 'burn-a', defs });
  world.server.nearTier = {};
  const a = await world.server.addScenarioCraft('burn-a', 'ann', { name: 'Alpha', seated: false });
  const b = await world.server.addScenarioCraft('burn-b', 'bob', { name: 'Beta', seated: false });
  const ann = world.addBot('ann', profileOf('rtt150', 3));
  const bob = world.addBot('bob', profileOf('rtt150', 4));
  await world.seat(ann, a.vesselId);
  await world.seat(bob, b.vesselId);
  await world.run(2);
  const oneIsland = world.server.host.islandOfMember(a.vesselId)!.id === world.server.host.islandOfMember(b.vesselId)!.id;
  const watch = new Watch(world, bob, a.vesselId, defs.bodies[a.bodyId]!.radius);
  let k = 0;
  ann.pilot = () => {
    k++;
    return levers(k >= 90 && k < 390 ? 1 : 0);
  };
  // Three seconds of coast and nine and a half of the ten of burn: what was drawn while the engine burnt.
  await world.run(12.5, () => {
    watch.server();
    return false;
  });
  const untilShutdown = { coasting: watch.tiers.nearCoasting.compared, coastingMax: watch.tiers.nearCoasting.max, steps: [...watch.pieces.values()].map((p) => p.maxStep) };
  // The engine's end, and five seconds of coast after it (request universe-directory-19: the near tier of a craft that has just stopped thrusting).
  await world.run(5.7, () => {
    watch.server();
    return false;
  });
  world.finish();
  watch.finish();
  afterShutdown.set(separation, { before: untilShutdown.steps, after: [...watch.pieces.values()].map((p) => p.maxStep), coastingBefore: untilShutdown.coasting, coastingMaxBefore: untilShutdown.coastingMax });
  const lines = `${separation} m apart (${oneIsland ? 'one island' : 'two islands'}): ${tierLines(watch).join('; ')}; engines ${watch.engineChanges.map((c) => `${c.what} shown after ${c.shownAfterMs === null ? 'NEVER' : c.shownAfterMs.toFixed(0) + ' ms'}`).join(', ')}`;
  console.log(lines);
  ann.session.dispose();
  bob.session.dispose();
  return { watch, ann, bob, oneIsland, lines };
}

/** The delay within which a watcher shows another craft's throttle and ignition (13.5): 150 ms and the round trip. */
const ENGINE_DELAY_MS = 150 + 150;

describe('a burn watched from 500 m: one island, the watcher predicts the burning craft', () => {
  let b: Burn;
  beforeAll(async () => {
    b = await burn(500);
  }, 120_000);

  it('the burning craft is drawn within 0.05 m coasting and 0.5 m under main-engine thrust of the server at the same tick', () => {
    expect(b.oneIsland, b.lines).toBe(true);
    expect(b.watch.tiers.islandThrusting.compared, b.lines).toBeGreaterThan(200);
    expect(b.watch.tiers.islandCoasting.compared, b.lines).toBeGreaterThan(50);
    expect(b.watch.tiers.islandThrusting.max, b.lines).toBeLessThan(OBSERVED_BOUNDS.islandThrusting);
    expect(b.watch.tiers.islandCoasting.max, b.lines).toBeLessThan(OBSERVED_BOUNDS.islandCoasting);
  });

  it('ignition and shutdown are shown within 150 ms and a round trip, and nothing shown is taken back', () => {
    const changes = b.watch.engineChanges.filter((c) => c.what !== 'throttle');
    expect(changes.map((c) => c.what), b.lines).toEqual(['ignition', 'shutdown']);
    for (const c of changes) expect(c.shownAfterMs, b.lines).toBeLessThanOrEqual(ENGINE_DELAY_MS);
    expect(b.bob.stats.reversals, b.lines).toBe(0);
    expect(b.bob.stats.resyncsAsked, b.lines).toBe(0);
    expect(b.bob.reappeared + b.bob.rejoined, b.lines).toBe(0);
  });
});

describe('a burn watched from 5 km: two islands, the watcher draws the near tier', () => {
  let b: Burn;
  beforeAll(async () => {
    b = await burn(5000);
  }, 120_000);

  it('the burning craft is drawn within 1 m coasting and 5 m under thrust of the server at the same tick', () => {
    expect(b.oneIsland, b.lines).toBe(false);
    expect(b.watch.tiers.nearThrusting.compared, b.lines).toBeGreaterThan(200);
    expect(b.watch.tiers.nearThrusting.max, b.lines).toBeLessThan(OBSERVED_BOUNDS.nearThrusting);
    // (Coasting BEFORE the burn: exact, the samples being one conic. After it: the request below.)
    const before = afterShutdown.get(5000)!;
    expect(before.coastingBefore, b.lines).toBeGreaterThan(30);
    expect(before.coastingMaxBefore, b.lines).toBeLessThan(0.01);
  });

  it('it is in every frame from its first sight, moves without a step up to the end of its burn, and its ignition and shutdown are shown within 150 ms and a round trip', () => {
    const piece = [...b.watch.pieces.values()][0]!;
    expect(b.watch.pieces.size, b.lines).toBe(1);
    expect(piece.missing, b.lines).toBe(0);
    expect(piece.frames, b.lines).toBeGreaterThan(800);
    // (Between two frames the drawn place moves as the drawn velocity says, to what a sixtieth of a second of thrust and a blend make of it.)
    expect(afterShutdown.get(5000)!.before[0], b.lines).toBeLessThan(0.25);
    const changes = b.watch.engineChanges.filter((c) => c.what !== 'throttle');
    expect(changes.map((c) => c.what), b.lines).toEqual(['ignition', 'shutdown']);
    for (const c of changes) expect(c.shownAfterMs, b.lines).toBeLessThanOrEqual(ENGINE_DELAY_MS);
    expect(b.bob.stats.near.unknown, b.lines).toBe(0);
    expect(b.bob.reappeared, b.lines).toBe(0);
  });

  // (Request universe-directory-19, BUILT in a815a515: the near tier states a member of a quiescent island where it
  // IS at the sample's tick. Before it the watcher drew the craft sliding back along its orbit after the engine's
  // end, steps of 170 m a frame; this case was the expected fail that held it.)
  it('after the engine is off the craft coasts on in the picture without a step, within the coasting bound of the server', () => {
    expect(afterShutdown.get(5000)!.after[0], b.lines).toBeLessThan(0.25);
    // THE NEAR TIER'S COASTING BOUND WITHIN 20 km (ARCHITECTURE 13.5: 1 m), WITH ITS SAMPLES COUNTED (review 1, finding 11:
    // the whole observed flight of tests/net/client has none of this tier; here the craft coasts 5 km from the
    // watcher for five seconds after its burn, in an island of its own: every frame of them is compared).
    expect(b.watch.tiers.nearCoasting.compared - afterShutdown.get(5000)!.coastingBefore, b.lines).toBeGreaterThan(100);
    expect(b.watch.tiers.farCoasting.compared, b.lines).toBe(0);
    expect(b.watch.tiers.nearCoasting.max, b.lines).toBeLessThan(OBSERVED_BOUNDS.nearCoasting);
  });
});

describe('the first 45 s of an ascent watched from a neighbouring pad', () => {
  let watch: Watch;
  let bob: Bot;
  let craftId = '';
  let serverStages: string[] = [];
  let lines = '';
  let names: Record<string, string | null> = {};

  beforeAll(async () => {
    const defs0 = await library();
    const base = defs0.scenarios['lunar-direct']!;
    // (The neighbouring pad: the next pad of the site that takes the vehicle's class.)
    const site = defs0.sites[base.site]!;
    const padClass = site.pads.find((p) => p.id === base.pad)!.class;
    const other = site.pads.find((p) => p.id !== base.pad && p.class === padClass)!;
    const sa: ScenarioDef = { ...base, id: 'obs-a', milestones: [] };
    const sb: ScenarioDef = { ...base, id: 'obs-b', milestones: [], pad: other.id };
    const defs: DefLibrary = { ...defs0, scenarios: { ...defs0.scenarios, 'obs-a': sa, 'obs-b': sb } };
    const world = await World.create({ scenario: 'obs-a', defs });
    world.server.nearTier = {};
    const a = await world.server.addScenarioCraft('obs-a', 'ann', { name: 'Alpha', seated: false });
    const b = await world.server.addScenarioCraft('obs-b', 'bob', { name: 'Beta', seated: false });
    craftId = a.vesselId;
    const ann = world.addBot('ann', profileOf('rtt150', 3));
    bob = world.addBot('bob', profileOf('rtt150', 4));
    await world.seat(ann, a.vesselId);
    await world.seat(bob, b.vesselId);
    watch = new Watch(world, bob, a.vesselId, defs.bodies[a.bodyId]!.radius);
    const pilot = createMissionPilot(defs, sa, { physicsWarp: false });
    let prevUt = ann.session.peek().simUt;
    ann.pilot = (s, commands) => {
      const c = pilot.update(s, commands, s.simUt - prevUt);
      prevUt = s.simUt;
      return c;
    };
    await world.run(45, () => {
      watch.server();
      return false;
    });
    world.finish();
    watch.finish();
    serverStages = world.server.events.filter((e) => e.event.type === 'stageFired').map((e) => (e.event.type === 'stageFired' ? `${e.event.vesselId}#${e.event.stageIndex}` : ''));
    lines = `${tierLines(watch).join('; ')}; engines ${watch.engineChanges.filter((c) => c.what !== 'throttle').map((c) => `${c.what} shown after ${c.shownAfterMs === null ? 'NEVER' : c.shownAfterMs.toFixed(0) + ' ms'}`).join(', ')}; stages shown ${[...watch.stagesShown].map(([k, n]) => `${k} x${n}`).join(', ')}; pieces ${[...watch.pieces.values()].map((p) => `${p.vesselId} ${p.frames} frames, ${p.missing} missing, largest step ${p.maxStep.toFixed(3)} m`).join(', ')}`;
    console.log(lines);
    names = Object.fromEntries(bob.session.peek().vessels.flatMap((v) => v.crafts.map((c) => [c.ownerId, c.ownerCallsign])));
    ann.session.dispose();
    bob.session.dispose();
  }, 180_000);

  it('each craft is shown with the callsign of its pilot', () => {
    expect(names).toMatchObject({ ann: 'ANN', bob: 'BOB' });
  });

  it('the rocket on the other pad is drawn where it stands, and within 5 m of the server while it climbs', () => {
    expect(watch.tiers.nearThrusting.compared, lines).toBeGreaterThan(500);
    expect(watch.tiers.nearThrusting.max, lines).toBeLessThan(OBSERVED_BOUNDS.nearThrusting);
    expect(watch.tiers.atRest.compared, lines).toBeGreaterThan(100);
    expect(watch.tiers.atRest.max, lines).toBeLessThan(0.01);
  });

  it('the ignition is shown within 150 ms and a round trip, and the staging event once', () => {
    const ignition = watch.engineChanges.find((c) => c.what === 'ignition')!;
    expect(ignition, lines).toBeDefined();
    expect(ignition.shownAfterMs, lines).toBeLessThanOrEqual(ENGINE_DELAY_MS);
    expect(serverStages, lines).toEqual([`${craftId}#0`]);
    expect([...watch.stagesShown], lines).toEqual([[`${craftId}#0`, 1]]);
    expect(bob.events.filter((e) => e.event.type === 'engineIgnition' && e.event.vesselId === craftId).length, lines).toBeGreaterThan(0);
  });

  it('the clamps stay on the stack until the server releases them, and then stand where the server has them, in every frame', () => {
    const rocket = watch.pieces.get(craftId)!;
    const clamps = [...watch.pieces.values()].filter((p) => p.vesselId !== craftId);
    expect(clamps.length, lines).toBe(1);
    expect(rocket.missing, lines).toBe(0);
    expect(clamps[0]!.missing, lines).toBe(0);
    expect(clamps[0]!.maxStep, lines).toBeLessThan(0.01);
    expect(rocket.maxStep, lines).toBeLessThan(0.5);
    expect(bob.stats.near.unknown, lines).toBe(0);
    expect(bob.reappeared + bob.rejoined, lines).toBe(0);
  });
});
