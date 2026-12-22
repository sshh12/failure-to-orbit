/**
 * THE VESSEL THE VIEW FOLLOWS AND THE VESSEL THE PILOT SITS IN (the lead's word of 2026-12-03, ahead of the
 * contract member `SimSnapshot.followedVesselId` of the session switch's second fix round):
 * `followedVesselId` is the craft the pilot sits in while she sits in one (then equal to `activeVesselId`),
 * otherwise what the session keeps in view (the craft she left, what is left of one that broke), or null;
 * `activeVesselId` is null whenever the pilot is not seated; A DETACHED PILOT STAYS BETWEEN SHIPS.
 *
 * One `NetSession` behind 150 ms over the in-process universe behind the real session layer.
 */
import { describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { neutralFlightBlocks } from '@/sim/view/snapshot';
import { stateBodyOf } from '../../net/client/harness/reversalRuns';
import { library, profileOf, World } from '../../net/client/harness/world';

type Stated = SimSnapshot & { followedVesselId?: string | null };

function onOrbit(defs: DefLibrary): DefLibrary {
  const base = defs.scenarios['qa-powered-descent']!;
  const bodyId = stateBodyOf(defs.scenarios['qa-entry']!);
  const body = defs.bodies[bodyId]!;
  const r = body.radius + 400_000;
  const a: ScenarioDef = { ...base, id: 'seat-a', milestones: [], start: { kind: 'state', bodyId, r: [r, 0, 0], v: [0, Math.sqrt(body.mu / r), 0], attitude: 'prograde' } };
  // The same craft a kilometre above the ground of its own body, falling at 250 m/s: nothing of it is left to sit in.
  const ground = stateBodyOf(base);
  const b: ScenarioDef = { ...base, id: 'seat-b', milestones: [], start: { kind: 'state', bodyId: ground, r: [0, 0, defs.bodies[ground]!.radius + 1000], v: [0, 0, -250], attitude: 'radialOut' } };
  return { ...defs, scenarios: { ...defs.scenarios, 'seat-a': a, 'seat-b': b } };
}

describe('the vessel the view follows, and the vessel the pilot sits in', () => {
  it('SEATED: both name the craft. AFTER A DETACH the pilot is between ships: no active vessel, the neutral blocks, the view still on the craft she left; an attach seats her again', async () => {
    const world = await World.create({ scenario: 'seat-a', defs: onOrbit(await library()) });
    const craft = await world.server.addScenarioCraft('seat-a', 'ann', { seated: false });
    const bot = world.addBot('ann', profileOf('rtt150', 3));
    await world.seat(bot, craft.vesselId);
    await world.run(2);
    const s = bot.session;
    const seated = s.peek() as Stated;
    expect(s.seated).toBe(true);
    expect(seated.activeVesselId).toBe(craft.vesselId);
    expect(seated.followedVesselId).toBe(craft.vesselId);
    expect(seated.readouts.altitudeAsl).toBeGreaterThan(300_000);

    let answer: { ok: boolean } | null = null;
    void s.universe.detach().then((r) => (answer = r));
    // (Until the server has answered she sits in her craft.)
    expect((s.peek() as Stated).activeVesselId).toBe(craft.vesselId);
    await world.run(2, () => answer !== null);
    expect(answer).toMatchObject({ ok: true });
    await world.run(1);
    const between = s.peek() as Stated;
    const drawn = s.snapshot() as Stated;
    expect(s.seated).toBe(false);
    for (const snap of [between, drawn]) {
      expect(snap.activeVesselId).toBeNull();
      expect(snap.followedVesselId).toBe(craft.vesselId);
      // The singleton blocks are the neutral ones.
      const neutral = neutralFlightBlocks();
      expect(snap.readouts).toEqual(neutral.readouts);
      expect(snap.staging).toEqual(neutral.staging);
      expect(snap.appliedControls).toEqual(neutral.appliedControls);
    }
    // The craft she left is still in view, where it flies.
    expect(between.vessels.some((v) => v.id === craft.vesselId)).toBe(true);
    // Between ships a seat command is the island's to refuse and no lever is hers: nothing is seated by itself over ten seconds.
    await world.run(10);
    expect((s.peek() as Stated).activeVesselId).toBeNull();
    expect(s.seated).toBe(false);

    await world.seat(bot, craft.vesselId);
    await world.run(1);
    const again = s.peek() as Stated;
    expect(s.seated).toBe(true);
    expect(again.activeVesselId).toBe(craft.vesselId);
    expect(again.followedVesselId).toBe(craft.vesselId);
    expect(again.readouts.altitudeAsl).toBeGreaterThan(300_000);
    s.dispose();
  }, 120_000);

  // (NOT REACHED BY THIS CASE: the state in which the view only follows what is left, `seated` false with the craft
  // gone from the island. An impact at 250 m/s leaves one part, the server keeps the pilot in it, and she is seated
  // in every frame: the line it prints says so. The rule for that state is the same line of `NetSession.seated`.)
  it('A CRAFT THAT BREAKS: in every frame the snapshot names the vessel the view follows, and names it as the active one exactly while the pilot sits in it', async () => {
    const world = await World.create({ scenario: 'seat-b', defs: onOrbit(await library()) });
    const craft = await world.server.addScenarioCraft('seat-b', 'ann', { seated: false });
    const bot = world.addBot('ann', profileOf('rtt150', 3));
    await world.seat(bot, craft.vesselId);
    const seen: { seated: boolean; active: string | null; followed: string | null | undefined; parts: number }[] = [];
    bot.onFrame = (snap, session) => {
      const st = snap as Stated;
      seen.push({ seated: session.seated, active: st.activeVesselId, followed: st.followedVesselId, parts: st.vessels.reduce((n, v) => n + v.parts.length, 0) });
    };
    await world.run(12);
    world.finish();
    const broke = bot.events.some((e) => e.event.type === 'partDestroyed' || e.event.type === 'jointBroken');
    const lost = seen.filter((f) => !f.seated).length;
    console.log(`a fall at 250 m/s onto the ground: ${seen.length} frames, broke ${broke}, ${lost} frames in which the pilot sat in no vessel; the last frame: active ${seen[seen.length - 1]!.active}, followed ${seen[seen.length - 1]!.followed}, ${seen[seen.length - 1]!.parts} parts in view`);
    expect(broke).toBe(true);
    // In every frame: seated, and both are one craft; or not seated, no active vessel, and the followed one is named.
    for (const f of seen) {
      expect(f.followed).not.toBeNull();
      expect(f.followed).not.toBeUndefined();
      if (f.seated) expect(f.active).toBe(f.followed);
      else expect(f.active).toBeNull();
    }
    bot.session.dispose();
  }, 120_000);

  it('the first levers of a seat are said even where they change nothing: the server holds a pad for a pilot who has come to the craft', async () => {
    const world = await World.create({ scenario: 'seat-a', defs: onOrbit(await library()) });
    const craft = await world.server.addScenarioCraft('seat-a', 'ann', { seated: false });
    const bot = world.addBot('ann', profileOf('rtt150', 3));
    await world.seat(bot, craft.vesselId);
    await world.run(2);
    const s = bot.session;
    expect(world.server.inputsApplied, 'nobody at the levers yet').toBe(0);
    bot.pilot = () => ({ pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 0 });
    await world.run(2);
    expect(world.server.inputsApplied).toBe(1);
    s.dispose();
  }, 60_000);
});
