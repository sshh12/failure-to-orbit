/**
 * RAILS AND WARP OVER THE WIRE (brief `netcode-client`: "Rails: evaluate the clock schedule and conics locally;
 * never draw past untilTick; the stop window of U7"; acceptance: "Warp at 10,000,000x: a stop lands within one
 * presentation frame of the tick displayed when the key was pressed"), and A DILATED ISLAND (U18: the lead's
 * word on builder 1's departure 7).
 *
 * Above the physics warp the pilot's vessel is no island's: it cruises on the directory's rails and the
 * session is sent its clock and nothing else. The session keeps the island it held, on rails, at the tick its
 * clock schedule gives for the up-time (no lead: nothing is predicted there), and what it draws is compared
 * with the directory's own conic of the vessel at the same tick.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { MAX_PHYSICS_WARP_INDEX, WARP_LEVELS, type DefLibrary, type ScenarioDef } from '@/core/contracts/defs';
import { TICKS_PER_SECOND, type ClockState } from '@/core/contracts/net';
import type { SimSnapshot } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
import { clockTickAt } from '@/net';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { warpAltitudeLimitsOf } from '@/sim/bodies/shape';
import { rootPosition } from '@/sim/orbit/conjunction/chain';
import { clockMessageOf } from '@/universe/messages';
import { library, profileOf, World, type Bot } from '../../net/client/harness/world';
import { active, comState } from '../session/fixtures';

let defs: DefLibrary;

beforeAll(async () => {
  defs = await library();
});

/** A coasting craft about the root body, high enough for the highest rails rate. */
function deepSpace(base: DefLibrary): { defs: DefLibrary; id: string } {
  const system = createBodySystem(base);
  const body = base.bodies[system.rootId]!;
  const limits = warpAltitudeLimitsOf(body);
  // (Well outside everything that goes round the root body in the three-body library: an orbit at twice the limit
  // grazes the Moon's sphere of influence, and the frames of a crossing at 10,000,000x were 2 m off the directory's.)
  const r = body.radius + 20 * Math.max(limits[limits.length - 1] ?? 0, 10 * body.radius);
  const speed = Math.sqrt(body.mu / r);
  const scenario: ScenarioDef = { ...base.scenarios['qa-leo']!, id: 'deep-space', name: 'deep-space', milestones: [], start: { kind: 'state', bodyId: body.id, r: [r, 0, 0], v: [0, speed, 0], attitude: 'prograde' } };
  return { defs: { ...base, scenarios: { ...base.scenarios, [scenario.id]: scenario } }, id: scenario.id };
}

interface Frame {
  /** The scheduler's time of the frame, the tick it drew, and the vessel's centre of mass in the root frame there. */
  atMs: number;
  tick: number;
  rate: number;
  root: { x: number; y: number; z: number };
}

interface Flight {
  world: World;
  bot: Bot;
  vesselId: string;
  frames: Frame[];
  /** The server's clock of the pilot at every frame. */
  clocks: ClockState[];
}

async function seated(library: DefLibrary, scenarioId: string): Promise<Flight> {
  const world = await World.create({ scenario: scenarioId, defs: library });
  const craft = await world.server.addScenarioCraft(scenarioId, 'ann', { seated: false });
  const bot = world.addBot('ann', profileOf('rtt150', 11));
  await world.seat(bot, craft.vesselId);
  const frames: Frame[] = [];
  const clocks: ClockState[] = [];
  const system = world.server.system;
  bot.onFrame = (s: SimSnapshot) => {
    const v = active(s);
    // (A frame is drawn at its presentation time: inside the last tick, where the craft is evaluated on its conic.)
    const tick = s.ut * TICKS_PER_SECOND;
    frames.push({ atMs: world.scheduler.now(), tick, rate: s.time!.rate, root: rootPosition(system, v.bodyId, comState(v).r, tick) });
    clocks.push(clockMessageOf(world.server.u, 'ann', 'own')!.clock);
  };
  await world.run(1);
  return { world, bot, vesselId: craft.vesselId, frames, clocks };
}

/** The largest distance between what a frame drew and the directory's own state of the vessel at the frame's tick, m, over the frames the directory can answer for. */
function drawnAgainstDirectory(f: Flight, from: number): { worst: number; compared: number } {
  const rec = f.world.server.u.vessel(f.vesselId)!;
  let worst = 0;
  let compared = 0;
  for (const frame of f.frames.slice(from)) {
    const truth = f.world.server.u.stateAt(rec, frame.tick);
    if (!truth) continue;
    worst = Math.max(worst, v3.dist(truth.r, frame.root));
    compared++;
  }
  return { worst, compared };
}

describe('rails and warp over the wire at 150 ms', () => {
  it('the highest rate a low orbit grants: one request for one key, drawn on the schedule and never past `untilTick`, and back in an island at the tick the stop was pressed at', async () => {
    const f = await seated(defs, 'qa-leo');
    const { world, bot } = f;
    const top = WARP_LEVELS.length - 1;
    // A pilot that reads the old rate in every snapshot of the round trip asks at every control tick: one request leaves.
    const timeRequests = (): number => world.server.timeRequests;
    const before = timeRequests();
    let asks = 0;
    bot.pilot = (s, commands) => {
      if (s.warp.index < s.warp.maxIndex || asks === 0) {
        commands.setWarpLevel(top);
        asks++;
      }
      return null;
    };
    await world.run(1);
    bot.pilot = null;
    expect(asks).toBeGreaterThan(3);
    expect(timeRequests() - before).toBe(1);
    const cruising = f.frames.length;
    await world.run(4);
    const s = bot.session.peek();
    const granted = s.time!.rate;
    expect(granted).toBeGreaterThan(WARP_LEVELS[MAX_PHYSICS_WARP_INDEX]!);
    expect(s.time!.clockKind).toBe('private');
    expect(s.warp.onRails).toBe(true);
    expect(world.server.host.islandOfMember(f.vesselId)).toBeNull();
    // Drawn where the directory holds the vessel at the same tick.
    const drawn = drawnAgainstDirectory(f, cruising);
    expect(drawn.compared).toBeGreaterThan(200);
    expect(drawn.worst).toBeLessThan(1e-3);
    // On the schedule: never past `untilTick`, and never ahead of the server's clock at the up-time by more than the time sync is good for.
    let ahead = 0;
    for (let i = cruising; i < f.frames.length; i++) {
      const c = f.clocks[i]!;
      if (c.rate !== granted) continue;
      if (c.untilTick !== null) expect(f.frames[i]!.tick).toBeLessThanOrEqual(c.untilTick);
      ahead = Math.max(ahead, f.frames[i]!.tick - clockTickAt(c, f.frames[i]!.atMs));
    }
    expect(ahead).toBeLessThan((granted * TICKS_PER_SECOND * 5) / 1000);

    // The stop.
    const pressedAt = bot.session.peek().time!.myTick;
    const pressedFrame = f.frames.length;
    bot.session.commands.setWarpLevel(0);
    await world.run(3);
    const after = bot.session.peek();
    const clock = clockMessageOf(world.server.u, 'ann', 'own')!.clock;
    expect(after.time!.rate).toBe(1);
    expect(clock.rate).toBe(1);
    // Where the warp stopped on the server: the tick its first 1x schedule after the press is planned from.
    const stoppedAt = f.clocks.slice(pressedFrame).find((c) => c.rate <= 1)!.tick0;
    const summary = `granted ${granted}x; pressed at tick +${pressedAt - f.frames[0]!.tick}, the server's clock runs at 1x from +${stoppedAt - f.frames[0]!.tick} (${stoppedAt - pressedAt} ticks from the press); drawn against the directory ${drawn.worst.toExponential(2)} m over ${drawn.compared} frames; ahead of the schedule by at most ${ahead.toFixed(1)} ticks`;
    console.log(summary);
    expect(Math.abs(stoppedAt - pressedAt), summary).toBeLessThanOrEqual((granted * TICKS_PER_SECOND) / 60);
    // The display never ran on past the press: every frame after it is at the press, or on the 1x schedule from it.
    for (let i = pressedFrame; i < f.frames.length; i++) {
      const sinceMs = f.frames[i]!.atMs - f.frames[pressedFrame - 1]!.atMs;
      expect(f.frames[i]!.tick - pressedAt, summary).toBeLessThanOrEqual((TICKS_PER_SECOND * (sinceMs + 300)) / 1000);
      expect(f.frames[i]!.tick, summary).toBeGreaterThanOrEqual(i > pressedFrame ? f.frames[i - 1]!.tick : pressedAt);
    }
    // In an island again, the pilot at the helm, and the replica is that island.
    expect(world.server.host.islandOfMember(f.vesselId)).not.toBeNull();
    expect(bot.stats.enters).toBe(2);
    expect(bot.stats.resyncsAsked).toBe(0);
    // EVERY WORD OF THE CLOCK OF A RATE THE ISLAND RUNS AT NAMED THE TICK AND RATE OF THE CARRIED INPUT (builder 14; the lead's
    // ruling: one fact, one authority - `PredictingReplica.checkRateWords`); those above the physics warp have no island input.
    const words = bot.session.replica.stats.rateWords;
    expect(words.unmatched, JSON.stringify(words)).toBe(0);
    expect(words.contradicted, JSON.stringify(words)).toBe(0);
    // (Each word told is agreed once the stream has come past it: the last may not be yet.)
    expect(words.agreed, JSON.stringify(words)).toBeGreaterThanOrEqual(words.told - 1);
    expect(bot.stats.reversals).toBe(0);
    expect(bot.reappeared).toBe(0);
  });

  it('10,000,000x: a stop lands within one presentation frame of the tick displayed when the key was pressed, and nothing is drawn past it', async () => {
    const deep = deepSpace(defs);
    const f = await seated(deep.defs, deep.id);
    const { world, bot } = f;
    const top = WARP_LEVELS.length - 1;
    bot.session.commands.setWarpLevel(top);
    await world.run(2);
    const s = bot.session.peek();
    expect(s.time!.rate).toBe(10_000_000);
    const cruising = f.frames.length;
    await world.run(3);
    const drawn = drawnAgainstDirectory(f, cruising);
    const pressedAt = bot.session.peek().time!.myTick;
    const pressedFrame = f.frames.length;
    bot.session.commands.setWarpLevel(0);
    await world.run(3);
    const clock = f.clocks.slice(pressedFrame).find((c) => c.rate <= 1)!;
    const stoppedAt = clock.tick0;
    const frame = (10_000_000 * TICKS_PER_SECOND) / 60;
    let past = 0;
    for (let i = pressedFrame; i < f.frames.length; i++) past = Math.max(past, f.frames[i]!.tick - pressedAt);
    const summary = `pressed at the displayed tick ${pressedAt}; the server's clock runs at ${clock.rate}x from ${stoppedAt}: ${stoppedAt - pressedAt} ticks from the press (one presentation frame at 10,000,000x is ${frame} ticks); the display went ${past} ticks past the press in the three seconds after it; drawn against the directory at 10,000,000x within ${drawn.worst.toExponential(2)} m over ${drawn.compared} frames`;
    console.log(summary);
    expect(clock.rate, summary).toBe(1);
    expect(Math.abs(stoppedAt - pressedAt), summary).toBeLessThanOrEqual(frame);
    // Three seconds at 1x and the lead, no more: the old schedule would have carried it 1.8e8 ticks further in one round trip.
    expect(past, summary).toBeLessThanOrEqual(3.5 * TICKS_PER_SECOND);
    expect(drawn.compared, summary).toBeGreaterThan(100);
    // (The radius of the orbit is 1e11 m and more: a double holds it to 2e-5 m.)
    expect(drawn.worst, summary).toBeLessThan(0.05);
    expect(bot.stats.resyncsAsked, summary).toBe(0);
    expect(world.server.host.islandOfMember(f.vesselId), summary).not.toBeNull();
  });
});

/** The craft of the descent scenario (it has thrusters) on a low orbit about the body of the entry scenario. */
function thrusterCraftOnOrbit(base: DefLibrary): { defs: DefLibrary; id: string } {
  const entry = base.scenarios['qa-entry']!;
  if (entry.start.kind !== 'state') throw new Error('scenarios/qa-entry.json does not start from a state vector');
  const body = base.bodies[entry.start.bodyId]!;
  const r = body.radius + 400_000;
  const speed = Math.sqrt(body.mu / r);
  const scenario: ScenarioDef = { ...base.scenarios['qa-powered-descent']!, id: 'thrusters-on-orbit', name: 'thrusters-on-orbit', milestones: [], start: { kind: 'state', bodyId: body.id, r: [r, 0, 0], v: [0, speed, 0], attitude: 'prograde' } };
  return { defs: { ...base, scenarios: { ...base.scenarios, [scenario.id]: scenario } }, id: scenario.id };
}

describe('A DILATED ISLAND (U18): an island that cannot hold real time runs on a clock of its own below 1x', () => {
  it('the replica follows its clock through a slow-down and back with the pilot at the thrusters: the server island to the bit, every lever applied, nothing reversed; the player is told, and the one key brings the craft back onto the live clock', async () => {
    const orbit = thrusterCraftOnOrbit(defs);
    const f = await seated(orbit.defs, orbit.id);
    const { world, bot } = f;
    const u = world.server.u;
    // The pilot pushes with the thrusters and moves the lever four times a second.
    let k = 0;
    let pushing = true;
    bot.pilot = (_s, commands) => {
      k++;
      if (k === 5) commands.setRcsEnabled(true);
      const x = pushing && k > 20 ? (Math.floor(k / 8) % 2 === 0 ? 1 : 0.6) : 0;
      return { pitch: 0, yaw: 0, roll: 0, translate: { x, y: 0, z: 0 }, throttle: 0 };
    };
    await world.run(4);
    const islandId = world.server.host.islandOfMember(f.vesselId)!.id;
    const live = bot.session.peek();
    expect(live.time!.relation).toBe('live');
    expect(live.time!.rate).toBe(1);
    const tickAt = (): number => world.server.host.islandOfMember(f.vesselId)!.island.tick;

    // THE SLOW-DOWN: the executor holds half of real time (what `UniverseHost` says of an island over its budget).
    const before = { tick: tickAt(), atMs: world.scheduler.now(), inputs: world.server.inputsApplied };
    expect(u.fallBehind(islandId, 0.5, 'overload')).not.toBeNull();
    world.server.host.settle();
    await world.run(6);
    const slow = bot.session.peek();
    const slowRate = (tickAt() - before.tick) / (((world.scheduler.now() - before.atMs) * TICKS_PER_SECOND) / 1000);
    const duringSlow = { inputs: world.server.inputsApplied - before.inputs, lost: bot.stats.inputsLost };

    // AND BACK: the island holds real time again; it stays behind the live clock until its pilot rejoins.
    u.holdsAgain(islandId);
    world.server.host.settle();
    await world.run(4);
    const back = bot.session.peek();

    // Quiescent again (thrusters off): the one key of U18 is offered, and the jump onto the live clock is a time request.
    pushing = false;
    bot.pilot = (_s, commands) => {
      if (pushing) return null;
      pushing = true;
      commands.setRcsEnabled(false);
      return { pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 0 };
    };
    await world.run(3);
    const coasting = bot.session.peek();
    const offer = coasting.time!.offers.find((o) => o.kind === 'rejoin');
    // THE ONE-KEY REJOIN IS THE OFFER'S OWN CLOCK (`TimeOffer.toClockId`, stated by the universe since 810443a8): the
    // session knows no clock id of its own to jump onto.
    const toClockId = offer && offer.kind === 'rejoin' ? offer.toClockId : '';
    expect(toClockId).toBe(u.live.id);
    bot.session.commands.jump!({ clockId: toClockId });
    await world.run(3);
    const rejoined = bot.session.peek();
    world.finish();

    const stats = bot.stats;
    const summary = `the island ran at ${slowRate.toFixed(3)} of real time for 6 s; shown meanwhile: rate ${slow.time!.rate}, ${slow.time!.relation}, "${slow.time!.limitedBy?.text}" (${slow.time!.limitedBy?.kind}), ${Math.round(-slow.time!.offset)} ticks behind the live clock; ${duringSlow.inputs} levers applied by the server in the slow-down, ${duringSlow.lost} lost; back at 1x: rate ${back.time!.rate}, ${back.time!.relation}, ${Math.round(-back.time!.offset)} ticks behind; coasting: offers ${JSON.stringify(coasting.time!.offers.map((o) => o.kind))}; after the key: ${rejoined.time!.relation}, clock ${rejoined.time!.clockKind}, offset ${rejoined.time!.offset.toFixed(1)} ticks; hashes ${bot.hashes.compared - bot.hashes.different}/${bot.hashes.compared}, ${stats.corrections.count} corrections (max ${(stats.corrections.maxSize * 1000).toFixed(3)} mm), ${stats.retimed} re-timed, ${stats.inputsLost} levers lost, ${stats.enters} islandEnter, ${stats.resyncsAsked} resyncs ${JSON.stringify(stats.resyncReasons)}, drawn own within ${(Math.max(bot.drawn.ownCoasting, bot.drawn.ownThrusting) * 1000).toFixed(4)} mm, reversals ${stats.reversals}`;
    console.log(summary);
    // It did slow down, and the session showed it.
    expect(slowRate, summary).toBeGreaterThan(0.45);
    expect(slowRate, summary).toBeLessThan(0.55);
    expect(slow.time!.rate, summary).toBe(0.5);
    expect(slow.time!.relation, summary).toBe('behind');
    expect(slow.time!.limitedBy?.kind, summary).toBe('held');
    expect(slow.time!.clockKind, summary).toBe('private');
    expect(-slow.time!.offset, summary).toBeGreaterThan(2.5 * TICKS_PER_SECOND);
    // The pilot flew through it: the levers arrived and were applied (four changes a second of the island's time), none was lost.
    expect(duringSlow.inputs, summary).toBeGreaterThanOrEqual(10);
    expect(stats.inputsLost, summary).toBe(0);
    // The jump onto the live clock moved the craft three seconds along its orbit: no correction of anything drawn.
    expect(stats.corrections.resynced, summary).toBe(0);
    expect(stats.corrections.maxSize, summary).toBeLessThan(0.01);
    // Back at 1x, still behind, the rejoin offered when the craft coasts.
    expect(back.time!.rate, summary).toBe(1);
    expect(back.time!.relation, summary).toBe('behind');
    expect(offer, summary).toBeDefined();
    expect(rejoined.time!.relation, summary).toBe('live');
    expect(Math.abs(rejoined.time!.offset), summary).toBeLessThan(TICKS_PER_SECOND);
    // The replica is the server's island at every settled control tick, before, in and after the slow-down.
    expect(bot.hashes.compared, summary).toBeGreaterThan(150);
    expect(bot.hashes.different, `${summary}; first ${bot.hashes.first.join(', ')}`).toBe(0);
    expect(stats.reversals, summary).toBe(0);
    // ONE ISLAND ASKED FOR, AND ITS REASON (builder 14, the lead's ruling on the clock's word: a word the carried input does
    // not hold is counted and asked about, never followed silently - `PredictingReplica.checkRateWords`). THE UNIVERSE'S BACK
    // TO 1x NAMES A TICK ITS ISLAND HAS PASSED: the island's own clock re-anchored at ..984 (rate 1, the word), its island stood
    // at ..986 when the host gave it the rate input stamped ..984, which it applied late, at ..986, and the stream carried it
    // there (probe `out/scratch/netcode-client/b14/probes/wordsProbe.test.ts`, `b14/words-probe.txt`). Request
    // universe-directory-43, builder 14's section C. Until it is cured: this one, and nothing else.
    const words = bot.session.replica.stats.rateWords;
    expect(words.unmatched + words.contradicted, `${summary}; ${JSON.stringify(words)}`).toBe(1);
    expect(stats.resyncsAsked, summary).toBe(1);
    expect(stats.resyncReasons[0], summary).toContain('has no carried rate input');
    expect(bot.reappeared, summary).toBe(0);
    expect(Math.max(bot.drawn.ownCoasting, bot.drawn.ownThrusting), summary).toBeLessThan(0.01);
  });

  /**
   * HELD, MADE BY THE UNIVERSE (builder 7; the clock state the stores' test shows from a crafted message): the
   * executor says the island is held (`fallBehind` at rate 0: for terrain, for a reservation answer, for its
   * pilots after a recovery) and the directory puts it on a clock of its own that stands. What the player has:
   * the time strip says so in the server's words, THE PICTURE STANDS (where the prediction had come to when the
   * clock stopped: 27 ticks ahead of the tick the island holds at, at this link with a lead of 113 ms, and
   * no tick further in the four seconds measured), the levers given meanwhile are not lost, and when the island
   * holds real time again it runs on from that tick, behind the live clock, the replica the server's island.
   */
  it('HELD: the universe holds the island for five seconds; the strip says so, the picture stands (where its prediction had come to, and no tick further), nothing is corrected, and the flight goes on from there', async () => {
    const orbit = thrusterCraftOnOrbit(defs);
    const f = await seated(orbit.defs, orbit.id);
    const { world, bot } = f;
    const u = world.server.u;
    let k = 0;
    bot.pilot = (_s, commands) => {
      k++;
      if (k === 5) commands.setRcsEnabled(true);
      return { pitch: 0, yaw: 0, roll: 0, translate: { x: k > 20 ? (Math.floor(k / 8) % 2 === 0 ? 1 : 0.6) : 0, y: 0, z: 0 }, throttle: 0 };
    };
    await world.run(4);
    const islandId = world.server.host.islandOfMember(f.vesselId)!.id;
    const tickAt = (): number => world.server.host.islandOfMember(f.vesselId)!.island.tick;
    expect(bot.session.peek().time!.relation).toBe('live');

    // THE HOLD: the executor says the island is held for its pilots (what a shard says after a recovery).
    expect(u.fallBehind(islandId, 0, 'pilots')).not.toBeNull();
    world.server.host.settle();
    await world.run(1);
    const heldAt = tickAt();
    const drawn: number[] = [];
    bot.onFrame = (s) => void drawn.push(s.time!.myTick);
    await world.run(4);
    bot.onFrame = null;
    const held = bot.session.peek();
    const serverMoved = tickAt() - heldAt;
    const drawnSpan = Math.max(...drawn) - Math.min(...drawn);
    const drawnPast = Math.max(...drawn) - heldAt;
    const heldStats = bot.stats;
    const leadMs = bot.session.netStats().leadMs;

    // AND ON: the island holds real time again.
    u.holdsAgain(islandId);
    world.server.host.settle();
    const inputs0 = world.server.inputsApplied;
    await world.run(4);
    const back = bot.session.peek();
    const ranOn = tickAt() - heldAt;
    world.finish();

    const stats = bot.stats;
    const summary = `held for 5 s: the server's island moved ${serverMoved} ticks in the last four; shown: rate ${held.time!.rate}, ${held.time!.relation}, "${held.time!.limitedBy?.text}" (${held.time!.limitedBy?.kind}), clock ${held.time!.clockKind}, ${Math.round(-held.time!.offset)} ticks behind the live clock; the picture moved ${drawnSpan} ticks in ${drawn.length} frames and stood ${drawnPast} ticks past the tick the island holds at (the lead ${leadMs.toFixed(0)} ms); corrections while held ${heldStats.corrections.count}, resyncs ${heldStats.resyncsAsked}; on again: the island ran ${ranOn} ticks in 4 s, rate ${back.time!.rate}, ${back.time!.relation}, ${world.server.inputsApplied - inputs0} levers applied; hashes ${bot.hashes.compared - bot.hashes.different}/${bot.hashes.compared}, ${stats.corrections.count} corrections (max ${(stats.corrections.maxSize * 1000).toFixed(3)} mm), ${stats.inputsLost} levers lost, ${stats.enters} islandEnter, ${stats.resyncsAsked} resyncs ${JSON.stringify(stats.resyncReasons)}, reversals ${stats.reversals}`;
    console.log(summary);
    // The island stood, and the session said so in the server's words.
    expect(serverMoved, summary).toBe(0);
    expect(held.time!.rate, summary).toBe(0);
    expect(held.time!.relation, summary).toBe('behind');
    expect(held.time!.limitedBy?.kind, summary).toBe('held');
    expect(held.time!.limitedBy?.text, summary).toBe('Behind: held for its pilots');
    expect(held.time!.clockKind, summary).toBe('private');
    // The picture stands: no frame draws a tick the held clock has not reached, and nothing is taken back.
    expect(drawn.length, summary).toBeGreaterThan(200);
    expect(drawnSpan, summary).toBe(0);
    // (It stands where the prediction had come to when the clock stopped: ahead of the island by the lead and by
    // what the island stood behind its clock when it was held, 27 ticks here; never beyond the half second a
    // session may predict.)
    expect(drawnPast, summary).toBeGreaterThanOrEqual(0);
    expect(drawnPast, summary).toBeLessThanOrEqual(TICKS_PER_SECOND / 2);
    expect(heldStats.resyncsAsked, summary).toBe(0);
    // On again from where it stood: real time, still behind the live clock, the levers applied, the replica the server's island.
    expect(ranOn, summary).toBeGreaterThan(3.5 * TICKS_PER_SECOND);
    expect(ranOn, summary).toBeLessThan(4.5 * TICKS_PER_SECOND);
    expect(back.time!.rate, summary).toBe(1);
    expect(back.time!.relation, summary).toBe('behind');
    expect(world.server.inputsApplied - inputs0, summary).toBeGreaterThanOrEqual(8);
    expect(stats.inputsLost, summary).toBe(0);
    expect(stats.corrections.resynced, summary).toBe(0);
    expect(stats.corrections.maxSize, summary).toBeLessThan(0.01);
    expect(stats.resyncsAsked, summary).toBe(0);
    expect(stats.reversals, summary).toBe(0);
    expect(bot.hashes.different, `${summary}; first ${bot.hashes.first.join(', ')}`).toBe(0);
  });
});
