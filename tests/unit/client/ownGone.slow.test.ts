/**
 * THE PILOT'S OWN CRAFT IS DESTROYED (review 1 of netcode-client, finding 6).
 *
 * What went wrong, two ways. (1) THE STREAM ENDED ONE OPERATION EARLY (the assembler
 * handed a session without a vessel nothing more of its island, not even the `destroy` that ended the craft): the
 * client then kept a one-part wreck that was not there, read `seated`, and took commands as pending, for as long
 * as anyone watched. A client must not depend on the stream being right. (2) WITH THE STREAM'S CURE (the
 * universe's c9848dc8, `followOut`: the operation that ends the craft and what the island reports up to the
 * next control tick are handed, then nothing) THE CLIENT THREW: its replica applied the `destroy`, and the
 * session read its own member after it.
 *
 * THE LINE, with the cure and without it: when the replica no longer holds the pilot's craft, or the server has
 * said `vesselRemoved` of it, the seat follows. The session is not seated (the snapshot names no active vessel
 * and follows the place the craft was), nothing of the craft is drawn that is not there, `vesselRemoved` and
 * `crewLost` are told once, levers and seat commands go to nobody, nothing throws, nothing is reversed, and
 * the pilot can take another seat and fly.
 *
 * TWO SCENES: the craft destroyed ALONE (a lander into the ground at 150 m/s: nothing is left of it) and IN A
 * BREAK-UP (the launch stack falls back onto its pad: the pilot's craft is destroyed among pieces that remain).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { ControlInputs } from '@/core/contracts/controls';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { SimSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { stateBodyOf } from '../../net/client/harness/reversalRuns';
import { library, profileOf, World, type Bot } from '../../net/client/harness/world';

const levers = (throttle: number): ControlInputs => ({ pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle });
const ALONE = 'gone-alone';
const SPARE = 'gone-spare';
const STACK = 'lunar-direct';
/** Steps between two takes of an island's stream. */
const CONTROL_TICK = 5;

let defs: DefLibrary;

beforeAll(async () => {
  const base = await library();
  const from = base.scenarios['qa-powered-descent']!;
  const moon = stateBodyOf(from);
  const earth = stateBodyOf(base.scenarios['qa-entry']!);
  const orbit = base.bodies[earth]!.radius + 400_000;
  const alone: ScenarioDef = { ...from, id: ALONE, milestones: [], start: { kind: 'state', bodyId: moon, r: [0, 0, base.bodies[moon]!.radius + 609], v: [0, 0, -150], attitude: 'radialOut' } };
  const spare: ScenarioDef = { ...from, id: SPARE, milestones: [], start: { kind: 'state', bodyId: earth, r: [orbit, 0, 0], v: [0, Math.sqrt(base.bodies[earth]!.mu / orbit), 0], attitude: 'prograde' } };
  defs = { ...base, scenarios: { ...base.scenarios, [ALONE]: alone, [SPARE]: spare } };
}, 120_000);

interface Gone {
  world: World;
  bot: Bot;
  ownId: string;
  /** Every frame's snapshot threw nothing; the last one. */
  last: SimSnapshot;
  /** The server's own count: operations it made of the pilot's craft, and those of them the replica was handed, or was sent in an island whole. */
  made: number;
  heard: number;
  /** Vessels the server told were removed. */
  removed: Set<string>;
  /** Frames after the server said the pilot's craft was removed in which something of it with parts was drawn, or the snapshot named it active. */
  drawnAfter: number;
  activeAfter: number;
  /** The mission time in the last frame she sat in the craft. */
  metAtLoss: number;
}

async function fly(scene: 'alone' | 'breakup'): Promise<Gone> {
  const scenario = scene === 'alone' ? ALONE : STACK;
  const world = await World.create({ scenario, defs });
  const removed = new Set<string>();
  const made: number[] = [];
  let ownId = '';
  world.server.host.taps.push({
    events: (_source, events) => {
      for (const e of events) if (e.type === 'vesselRemoved') removed.add(e.vesselId);
    },
    // (The operations of the pilot's own craft: the island goes on with what is left of a break-up after the session has been let go.)
    ops: (_islandId, ops) => void made.push(...ops.filter((o) => o.vesselId === ownId).map((o) => o.tick)),
    gone: (fate) => void removed.add(fate.vesselId),
  });
  const craft = await world.server.addScenarioCraft(scenario, 'ann', scene === 'alone' ? { seated: false } : {});
  ownId = craft.vesselId;
  const bot = world.addBot('ann', profileOf('rtt150', 3));
  await world.seat(bot, craft.vesselId);
  let heard = 0;
  const op = bot.session.replica.op.bind(bot.session.replica);
  bot.session.replica.op = (m) => {
    if (m.vesselId === ownId) heard++;
    op(m);
  };
  // (Wreckage that touches what is left of the craft joins the island at the control tick of her end, and the island is
  // then sent whole: what it did in the control tick before is in it and is handed no second time.)
  let inIsland = 0;
  const enter = bot.session.replica.enter.bind(bot.session.replica);
  bot.session.replica.enter = (m, bytes) => {
    inIsland += made.filter((t) => t <= m.tick && t > m.tick - CONTROL_TICK).length;
    return enter(m, bytes);
  };
  let k = 0;
  let staged = false;
  bot.pilot = (_s, commands) => {
    k++;
    if (scene === 'alone') return levers(0);
    // (The stack: lift-off by staging, full throttle for four seconds, then the throttle closed: it falls back onto its pad.)
    if (!staged && k >= 12) {
      staged = true;
      commands.stage();
    }
    return levers(k < 12 + 30 * 4 ? 1 : 0);
  };
  const g: Gone = { world, bot, ownId: craft.vesselId, last: bot.session.peek(), made: 0, heard: 0, removed, drawnAfter: 0, activeAfter: 0, metAtLoss: 0 };
  let toldAtFrame = -1;
  bot.onFrame = (snap) => {
    g.last = snap;
    if (snap.activeVesselId !== null) g.metAtLoss = snap.readouts.met;
    if (toldAtFrame < 0 && snap.events.some((e) => e.type === 'vesselRemoved' && e.vesselId === g.ownId)) toldAtFrame = bot.frames;
    // (From the frame AFTER the one that told of it: the frame that tells it is the last that may still show the craft.)
    if (toldAtFrame < 0 || bot.frames <= toldAtFrame) return;
    if (snap.vessels.some((v) => v.id === g.ownId && v.parts.length > 0)) g.drawnAfter++;
    if (snap.activeVesselId !== null) g.activeAfter++;
  };
  const pilotGone = (): boolean => (world.server.u.pilots.get('ann')?.vesselId ?? null) === null;
  await world.run(scene === 'alone' ? 12 : 60, pilotGone);
  if (!pilotGone()) throw new Error(`the ${scene} scene did not end the pilot's craft`);
  await world.run(6);
  g.made = made.length;
  g.heard = heard + inIsland;
  return g;
}

for (const scene of ['alone', 'breakup'] as const) {
    describe(`the pilot's own craft destroyed ${scene === 'alone' ? 'ALONE (a lander into the ground at 150 m/s)' : 'IN A BREAK-UP (the stack falls back onto its pad)'}`, () => {
      let g: Gone;
      beforeAll(async () => {
        g = await fly(scene);
      }, 240_000);

      it('the seat follows: not seated, no active vessel, the view follows where the craft was, and nothing of it is drawn; the events of its end are told once; nothing is reversed', () => {
        const s = g.bot.session;
        const island = s.replica.island!;
        const count = (type: string): number => g.bot.events.filter((e) => e.event.type === type && e.event.vesselId === g.ownId).length;
        const line = `the server made ${g.made} operations of the pilot's craft, the replica was handed ${g.heard}; resyncs asked ${s.netStats().resyncsAsked}; the replica's island holds ${island.members.map((m) => `${m.vessel.id}(${m.vessel.parts.length})`).join(', ') || 'no member'}; the snapshot: ${g.last.vessels.map((v) => `${v.id}(${v.parts.length})`).join(', ') || 'nothing'}, active ${g.last.activeVesselId}, followed ${(g.last as SimSnapshot & { followedVesselId?: string | null }).followedVesselId}; seated ${s.seated}; vesselRemoved of the craft told ${count('vesselRemoved')}x, crewLost ${count('crewLost')}x; frames after it with the craft drawn ${g.drawnAfter}, with an active vessel ${g.activeAfter}; vessels the server removed ${g.removed.size}`;
        console.log(`[ownGone] ${scene}: ${line}`);
        // The scene is one: the server ended the craft and said so.
        expect(g.removed.has(g.ownId), line).toBe(true);
        // Every operation of the craft is handed, the one that ended it too, and the replica no longer holds it.
        expect(g.heard, line).toBe(g.made);
        expect(island.member(g.ownId), line).toBeNull();
        // THE SEAT.
        expect(s.seated, line).toBe(false);
        expect(g.last.activeVesselId, line).toBeNull();
        expect((g.last as SimSnapshot & { followedVesselId?: string | null }).followedVesselId, line).toBe(g.ownId);
        expect(g.activeAfter, line).toBe(0);
        // THE MISSION CLOCK stands at the time of the loss (the lander never lifted off: it has none).
        if (scene === 'breakup') expect(g.metAtLoss, line).toBeGreaterThan(3);
        expect(g.last.readouts.met, line).toBe(g.metAtLoss);
        // NOTHING THAT IS NOT THERE: no part of the craft is drawn from the frame after its removal was told, and no vessel the server removed is drawn with parts now.
        expect(g.drawnAfter, line).toBe(0);
        expect(g.last.vessels.filter((v) => v.parts.length > 0 && g.removed.has(v.id)).map((v) => v.id), line).toEqual([]);
        // TOLD ONCE.
        expect(count('vesselRemoved'), line).toBe(1);
        expect(count('crewLost'), line).toBeLessThanOrEqual(1);
        expect(s.netStats().reversals, line).toBe(0);
        // (A lander alone has no vessel contact: its island is never asked for again. The stack's break-up asks for it on
        // the stream with every pose stated: that stream's known fault, counted by the zero-reversal line.)
        if (scene === 'alone') expect(s.netStats().resyncsAsked, line).toBe(0);
        expect(s.stores.link.get().state, line).toBe('online');
      });

      it('the world goes on about the place: its clock runs with the server\'s, and the view stays over the ground the craft fell on', async () => {
        const s = g.bot.session;
        const look = (): { ut: number; server: number; over: Vec3 } => {
          const snap = s.peek();
          const wreck = snap.vessels.find((v) => v.id === snap.followedVesselId)!;
          const body = snap.bodies.find((b) => b.id === wreck.bodyId)!;
          return { ut: snap.simUt, server: g.world.server.u.liveTick() / TICKS_PER_SECOND, over: quat.rotateInv(body.qFixedToRoot, v3.sub(wreck.rRoot, body.rRoot)) };
        };
        const before = look();
        await g.world.run(5);
        const after = look();
        expect(after.server - before.server).toBeGreaterThan(4.9);
        expect(Math.abs(after.ut - before.ut - (after.server - before.server))).toBeLessThan(0.2);
        expect(Math.abs(after.ut - after.server)).toBeLessThan(0.5);
        expect(v3.dist(after.over, before.over)).toBeLessThan(0.1);
      }, 120_000);

      it('levers and seat commands go to nobody, and every frame goes on without a throw', async () => {
        const s = g.bot.session;
        const applied = g.world.server.inputsApplied;
        const refused = g.world.server.inputsRefused;
        expect(s.commands.stage()).toEqual({ ok: false, reason: 'No vessel' });
        expect(s.commands.toggleLegs()).toEqual({ ok: false, reason: 'No vessel' });
        g.bot.pilot = () => levers(1);
        const frames = g.bot.frames;
        await g.world.run(2);
        expect(g.bot.frames).toBeGreaterThan(frames + 100);
        // No sample left the client: the server neither applied nor refused one.
        expect(g.world.server.inputsApplied).toBe(applied);
        expect(g.world.server.inputsRefused).toBe(refused);
        expect(s.replica.unconfirmed).toBe(0);
        expect(s.seated).toBe(false);
      }, 120_000);

      it('THE PILOT FLIES AGAIN: another craft of hers, an attach on the same session; she is seated in it, its island is hers, and her lever reaches the server', async () => {
        const s = g.bot.session;
        const next = await g.world.server.addScenarioCraft(SPARE, 'ann', { seated: false });
        let answer: { ok: boolean; reason?: string } | null = null;
        void s.universe.attach(next.vesselId).then((x) => (answer = x.ok ? { ok: true } : { ok: false, reason: x.reason }));
        await g.world.run(8, () => answer !== null && s.replica.island?.member(next.vesselId) != null);
        expect(answer).toEqual({ ok: true });
        g.bot.pilot = () => levers(1);
        await g.world.run(4);
        const snap = s.snapshot();
        expect(s.seated).toBe(true);
        expect(snap.activeVesselId).toBe(next.vesselId);
        expect(snap.vessels.some((v) => v.id === next.vesselId && v.parts.length > 0)).toBe(true);
        // (Nothing of the craft that is gone is in the picture of the new flight.)
        expect(snap.vessels.some((v) => v.id === g.ownId)).toBe(false);
        expect(g.world.server.host.islandOfMember(next.vesselId)?.island.member(next.vesselId)?.vessel.appliedControls.throttle).toBe(1);
        expect(s.netStats().reversals).toBe(0);
        s.dispose();
      }, 120_000);
    });
}
