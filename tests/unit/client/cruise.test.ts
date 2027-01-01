/**
 * ABOVE THE PHYSICS WARP THE SESSION GIVES NO INPUT ("only an attended vessel above 4x
 * is held by the directory; its island is materialised when the rate request drops to 4x or below, before any
 * control input is accepted"; U7). Found by the entry over the wire (tests/net/client/flights.test.ts): the
 * server answers a seat command there "Not aboard a vessel in flight" and drops a lever sample without a word,
 * and a replica that had applied both was not the craft the cruise ended with.
 *
 * What is held here: a seat command is refused by the session itself, with the reason; no lever sample leaves;
 * a LIVE lever ends the warp as a `LocalSession`'s does and goes out when the craft is in an island again; the
 * island the cruise ends with is where the craft was drawn (no correction beyond tolerance, no lever lost).
 * And the failing case of request universe-directory-17, item 1: a command given in the control tick of the
 * warp request is answered "applied" and is not in the craft the cruise ends with.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import { MAX_PHYSICS_WARP_INDEX, WARP_LEVELS, type DefLibrary, type ScenarioDef } from '@/core/contracts/defs';
import type { CommandResult } from '@/core/contracts/controls';
import { TOLERANCE } from '@/client/net/replica';
import { conicFromState } from '@/core/math/conic';
import type { Vec3 } from '@/core/math/vec3';
import { roundTripProfile } from '@/net';
import { library, profileOf, World, type Bot } from '../../net/client/harness/world';

let defs: DefLibrary;
const PHYSICS = WARP_LEVELS[MAX_PHYSICS_WARP_INDEX]!;

beforeAll(async () => {
  const base = await library();
  const scenario: ScenarioDef = { ...base.scenarios['qa-leo']!, id: 'net-leo', milestones: [] };
  defs = { ...base, scenarios: { ...base.scenarios, [scenario.id]: scenario } };
});

async function inOrbit(line = profileOf('rtt150', 5)): Promise<{ world: World; bot: Bot; vesselId: string }> {
  const world = await World.create({ scenario: 'net-leo', defs });
  const craft = await world.server.addScenarioCraft('net-leo', 'ann', { seated: false });
  const bot = world.addBot('ann', line);
  await world.seat(bot, craft.vesselId);
  await world.run(1);
  return { world, bot, vesselId: craft.vesselId };
}

/** The craft as the server holds it in an island (null while it cruises on the directory's rails). */
function serverVessel(world: World, vesselId: string) {
  return world.server.host.islandOfMember(vesselId)?.island.member(vesselId)?.vessel ?? null;
}

describe('a cruise above the physics warp at 150 ms', () => {
  it('no input is given while the craft is no island\'s: a command is refused here, no lever leaves, a live lever ends the warp and goes out in the island, and the island of the cruise\'s end is where the craft was drawn', async () => {
    const { world, bot, vesselId } = await inOrbit();
    const s = bot.session;
    expect(s.commands.setWarpLevel(MAX_PHYSICS_WARP_INDEX + 2)).toMatchObject({ ok: true, pending: true });
    // From the request on: its answer is a round trip away, and the server stops taking inputs when it applies it.
    const early = s.commands.setSasEnabled(true) as CommandResult;
    expect(early.ok).toBe(false);
    expect(early.ok ? '' : early.reason).toContain(`${PHYSICS}x`);
    await world.run(1);
    expect(s.peek().time!.rate).toBeGreaterThan(PHYSICS);
    expect(serverVessel(world, vesselId)).toBeNull();
    const applied = world.server.inputsApplied;
    const requests = world.server.timeRequests;
    for (const refused of [s.commands.stage(), s.commands.toggleLegs(), s.commands.setRcsEnabled(true), s.commands.setSasMode('prograde')]) expect(refused.ok).toBe(false);
    // A lever that is not live changes nothing; a live one asks for 1x, once.
    s.setControls({ ...NEUTRAL_CONTROLS, translate: { ...NEUTRAL_CONTROLS.translate } });
    await world.run(0.2);
    expect(world.server.timeRequests).toBe(requests);
    s.setControls({ ...NEUTRAL_CONTROLS, roll: 1, translate: { ...NEUTRAL_CONTROLS.translate } });
    await world.run(1.5);
    expect(world.server.timeRequests).toBe(requests + 1);
    expect(s.peek().time!.rate).toBe(1);
    // The lever went out when the craft was in an island again, and the server holds it.
    const island = world.server.host.islandOfMember(vesselId)!.island;
    expect(island.seatOf('ann')!.controls.roll).toBe(1);
    expect(world.server.inputsApplied).toBe(applied + 1);
    // The command is taken again, and what the session shows is what the server holds.
    expect(s.commands.setSasEnabled(true).ok).toBe(true);
    await world.run(1);
    expect(serverVessel(world, vesselId)!.sas.enabled).toBe(true);
    expect(s.peek().readouts.sasEnabled).toBe(true);
    world.finish();
    const stats = bot.stats;
    expect(stats.inputsLost).toBe(0);
    expect(stats.reversals).toBe(0);
    expect(stats.resyncsAsked).toBe(0);
    expect(s.correctionLog.filter((c) => c.size > TOLERANCE.position)).toEqual([]);
    // (The stop: the island was entered at the tick the display was held at, or after it.)
    expect(stats.enters).toBe(2);
    s.dispose();
  }, 120_000);

  it.each([false, true])('ends half a minute before the next planned burn, says why, and is refused from there on until the plan is gone (tab hidden meanwhile: %s)', async (hidden) => {
    const { world, bot } = await inOrbit();
    const s = bot.session;
    const said: string[] = [];
    bot.onFrame = (snapshot) => {
      for (const e of snapshot.events) if (e.type === 'warpChanged' && e.reason !== null) said.push(e.reason);
    };
    const id = s.commands.addNode(s.peek().simUt + 1800);
    s.commands.setNode(id, { dv: { prograde: 50 } });
    await world.run(0.2);
    const begins = s.peek().simUt + s.peek().readouts.nodeBurn!.timeToBurnStart!;
    s.commands.setWarpLevel(WARP_LEVELS.indexOf(50));
    await world.run(1);
    bot.hidden = hidden;
    await world.run(45);
    bot.hidden = false;
    await world.run(5);
    expect(s.peek().time!.rate).toBe(1);
    expect(begins - s.peek().simUt).toBeLessThan(30.1);
    expect(begins - s.peek().simUt).toBeGreaterThan(0);
    expect(said).toEqual(['Maneuver node ahead']);
    expect(s.commands.setWarpLevel(WARP_LEVELS.indexOf(50))).toEqual({ ok: false, reason: 'Maneuver node ahead' });
    s.commands.removeNode(id);
    expect(s.commands.setWarpLevel(WARP_LEVELS.indexOf(50)).ok).toBe(true);
    await world.run(1);
    expect(s.peek().time!.rate).toBeGreaterThan(PHYSICS);
    s.dispose();
  }, 120_000);

  it.each(['as it is', 'with the tab hidden before its end', 'with three times the pace asked for in the middle of it', 'lit at four times the pace over a slow line'])('a planned burn under the hold ends where the map promised, with the lever still open, on the server as on the page: %s', async (how) => {
    const { world, bot, vesselId } = await inOrbit(how.startsWith('lit at four') ? roundTripProfile(300, { seed: 1 }) : undefined);
    const s = bot.session;
    const apoapsis = (r: Vec3, v: Vec3): number => {
      const c = conicFromState(defs.bodies[s.peek().vessels.find((x) => x.id === vesselId)!.bodyId]!.mu, r, v, 0);
      return c.p / (1 - c.e);
    };
    s.commands.setSasEnabled(true);
    const id = s.commands.addNode(s.peek().simUt + 90);
    s.commands.setNode(id, { dv: { prograde: 60 }, cuts: true });
    s.commands.setSasMode('maneuver');
    await world.run(0.2);
    const plan = s.peek().patches.planned[0]!.conic;
    const promised = plan.p / (1 - plan.e);
    const untilLight = async (seconds: number): Promise<void> => {
      for (let i = 0; i < 3000 && s.peek().readouts.nodeBurn!.timeToBurnStart! > seconds; i++) await world.run(1 / 30);
    };
    if (how.startsWith('lit at four')) {
      await untilLight(8);
      expect(s.commands.setWarpLevel(WARP_LEVELS.indexOf(4)).ok).toBe(true);
    }
    await untilLight(0);
    s.setControls({ ...NEUTRAL_CONTROLS, throttle: 1, translate: { ...NEUTRAL_CONTROLS.translate } });
    let burnt = false;
    for (let i = 0; i < 600 && s.peek().nodes.length > 0; i++) {
      await world.run(0.1);
      if (!burnt && s.peek().readouts.thrust > 0) {
        burnt = true;
        if (how.startsWith('with three')) expect(s.commands.setWarpLevel(WARP_LEVELS.indexOf(3)).ok).toBe(true);
        if (how.startsWith('with the tab')) {
          bot.hidden = true;
          await world.run(60);
          bot.hidden = false;
        }
      }
    }
    expect(burnt).toBe(true);
    expect(s.peek().nodes).toEqual([]);
    await world.run(2);
    // (What is left are the thrusters that hold the nose.)
    expect(s.peek().readouts).toMatchObject({ throttle: 0 });
    expect(s.peek().readouts.thrust).toBeLessThan(5e3);
    const there = serverVessel(world, vesselId)!;
    const here = s.peek().vessels.find((x) => x.id === vesselId)!;
    const before = apoapsis(here.r, here.v);
    expect(Math.abs(apoapsis(there.r, there.v) - before)).toBeLessThan(50);
    expect(Math.abs(before - promised)).toBeLessThan(1500);
    // (A change of pace is the server's, and its islands are entered anew after a hidden tab: nothing that can be seen. At four times the
    // pace over a slow line it takes a lever later than the page did.)
    const seen = how === 'as it is' ? TOLERANCE.position : how.startsWith('lit at four') ? 3 : 0.1;
    expect(s.correctionLog.filter((c) => c.size > seen)).toEqual([]);
    s.dispose();
  }, 120_000);

  it('what the session shows of a command given in the control tick of the warp request is what the craft of the cruise\'s end has', async () => {
    const { world, bot, vesselId } = await inOrbit();
    const s = bot.session;
    expect(serverVessel(world, vesselId)!.sas.enabled).toBe(false);
    expect(s.commands.setSasEnabled(true).ok).toBe(true);
    s.commands.setWarpLevel(MAX_PHYSICS_WARP_INDEX + 2);
    await world.run(1.5);
    expect(s.peek().time!.rate).toBeGreaterThan(PHYSICS);
    const shown = s.peek().readouts.sasEnabled;
    s.commands.setWarpLevel(0);
    await world.run(1.5);
    expect(s.peek().time!.rate).toBe(1);
    expect(shown).toBe(serverVessel(world, vesselId)!.sas.enabled);
    expect(s.peek().readouts.sasEnabled).toBe(shown);
    expect(s.correctionLog.filter((c) => c.size > TOLERANCE.position)).toEqual([]);
    s.dispose();
  }, 120_000);

  /**
   * REQUEST universe-directory-17, item 1, AS THE UNIVERSE BUILT IT (2e3cded7; the session layer's lines: request
   * server-persistence-5; the harness's glue takes them since builder 6). The command is answered "ok, applied
   * at its stamp" while it waits in the island's queue; the rate request that arrived with it takes the vessel
   * out of its island BEFORE that stamp, and the command is never applied. THE SERVER NOW SAYS SO: the same id
   * is answered once more, not ok, with the sentence. The session takes the command out of its replica on that
   * word (its own rule for the case, `PredictingReplica.leftAt`, is gone) and a setting may be given again.
   * (Until 2e3cded7 this was an expected fail that asked for the command to BE in the craft; the universe
   * chose to tell instead.)
   */
  it('a command the server answered "applied" and never applied (the craft left its island for the cruise before the stamp) is answered ONCE MORE, not ok, and is in neither craft', async () => {
    const { world, bot, vesselId } = await inOrbit();
    const s = bot.session;
    const results: { cmdId: number; ok: boolean; reason: string | null }[] = [];
    bot.onFrame = (snapshot) => {
      for (const e of snapshot.events) if (e.type === 'commandResult') results.push({ cmdId: e.cmdId, ok: e.ok, reason: e.reason ?? null });
    };
    const given = s.commands.setSasEnabled(true);
    expect(given).toMatchObject({ ok: true, pending: true });
    const cmdId = (given as { cmdId: number }).cmdId;
    s.commands.setWarpLevel(MAX_PHYSICS_WARP_INDEX + 2);
    await world.run(1.5);
    expect(s.peek().time!.rate).toBeGreaterThan(PHYSICS);
    const answers = results.filter((r) => r.cmdId === cmdId);
    const text = `the answers to the command: ${JSON.stringify(answers)}; all: ${JSON.stringify(results)}; dropped ${s.netStats().commandsDropped}; the harness told ${world.server.commandsDroppedQueued} command(s) dropped`;
    console.log(text);
    // Answered twice: applied (it was in the island's queue), then not (the island never came to its stamp).
    expect(answers.map((r) => r.ok), text).toEqual([true, false]);
    expect(answers[1]!.reason, text).toMatch(/left its island/);
    expect(s.netStats().commandsDropped, text).toBe(1);
    expect(world.server.commandsDroppedQueued, text).toBe(1);
    // Neither craft has it: the one the session shows through the cruise, the one the cruise ends with.
    expect(s.peek().readouts.sasEnabled, text).toBe(false);
    s.commands.setWarpLevel(0);
    await world.run(1.5);
    expect(s.peek().time!.rate).toBe(1);
    expect(serverVessel(world, vesselId)!.sas.enabled, text).toBe(false);
    expect(s.peek().readouts.sasEnabled, text).toBe(false);
    expect(s.netStats().reversals, text).toBe(0);
    expect(s.correctionLog.filter((c) => c.size > TOLERANCE.position), text).toEqual([]);
    // The setting can be given again, and is taken this time.
    expect(s.commands.setSasEnabled(true).ok).toBe(true);
    await world.run(1);
    expect(serverVessel(world, vesselId)!.sas.enabled, text).toBe(true);
    expect(s.peek().readouts.sasEnabled, text).toBe(true);
    s.dispose();
  }, 120_000);
});

describe('a plan at 150 ms', () => {
  it('stays with the craft it was made for when the pilot sits down in another one', async () => {
    const { world, bot } = await inOrbit();
    const other = await world.server.addScenarioCraft('net-leo', 'ann', { seated: false });
    await world.run(1);
    const s = bot.session;
    s.commands.setNode(s.commands.addNode(s.peek().simUt + 240), { dv: { prograde: 100 }, cuts: true });
    await world.run(0.5);
    expect(s.peek().nodes.length).toBe(1);
    void s.universe.detach();
    await world.run(1);
    await world.seat(bot, other.vesselId);
    await world.run(1);
    expect(s.peek().activeVesselId).toBe(other.vesselId);
    expect(s.peek().nodes).toEqual([]);
    expect(s.peek().readouts.nodeBurn).toBeNull();
    s.dispose();
  }, 60_000);
});
