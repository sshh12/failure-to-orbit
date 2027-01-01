/**
 * THE SHARED WELD SCENE OVER THE WIRE: contact-docking's `pileAHostWelds` ("A PILE A HOST WELDS", tests/unit/docking/wreckScenes.ts)
 * flown by the client's harness server with one session aboard. A CASE DOES NOT HUNT SEEDS FOR A
 * SCENE (the lead's word of 2026-12-08, on weldRing's red after the canonical cut moved seed 1116's flight): the scene's
 * guarantees are the scene's (at least `welds` welds within `ticks`, each a `remove` and a `replace` of the rule 'contact'; no
 * outcome before the first touch at `meets[0]` s; the piloted capsule never touched), held by its own case on a bare island
 * and through a host, in both host forms.
 *
 * The scene is entered as its own case and server-persistence's wreckStream.test.ts enter it: by value at one tick on the
 * live clock, the piloted capsule the pilot's ('ann', seated), every other member through the far set and admitted to her
 * island as a copy, committed by the host on its first touch. The pilot gives no input (the capsule coasts).
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Vessel } from '@/sim/vessel';
import { pileAHostWelds, shedPieces, type WeldScene } from '../docking/wreckScenes';
import { setup } from '../sim-island/helpers';
import { profileOf, World, type Bot } from '../../net/client/harness/world';

/** The seconds a flight of the scene goes on past its `ticks`: a case watches at least 3 s from the first touch, and the link drains. */
export const AFTER_SECONDS = 4;

export interface WeldFlight {
  scene: WeldScene;
  /** The capsule's id (the pilot's vessel). */
  own: string;
  /** The server's welds: the body welded into, the tick, its parts after (`InProcessServer.welded`), and the pieces they took (`WeldLive.pieces`). */
  welds: { vesselId: string; tick: number; parts: number }[];
  pieces: { id: string; tick: number }[];
  /** The pieces that broke off a welded body (`InProcessServer.brokeOff`). */
  brokeOff: { fromId: string; vesselId: string; tick: number; afterWeldTicks: number }[];
  partsMissing: number;
  partsDoubled: number;
  rejoined: number;
  reappeared: number;
  reversals: number;
  reversalKeys: readonly string[];
  resyncsAsked: number;
  resyncReasons: readonly string[];
  /** The islands the session was sent, by the stream's reason (`HostMessages.entersOf`). */
  enters: Record<string, number>;
}

/** What the flight knows of the server's welds as they happen. */
export interface WeldLive {
  /** The pilot's capsule. */
  own: string;
  /** The ticks the server's island welded at (`InProcessServer.welded`), in order. */
  ticks: number[];
  /** THE WELDED PIECES: every member the server's island reported a `remove` of at a tick it welded at, with the tick. */
  pieces: { id: string; tick: number }[];
}

export interface WeldFlightOptions {
  /** Called once the session is seated; what it returns is called at every frame the bot draws, with the tick drawn. */
  watch?: (world: World, bot: Bot, live: WeldLive) => ((tick: number) => void) | void;
}

/** The scene entered into a new world's server by value, its capsule ann's (seated); the session not yet made. */
export async function weldWorld(defs: DefLibrary): Promise<{ world: World; scene: WeldScene; own: Vessel }> {
  // (A shared scene is made anew for a flight, before anything takes its vessels: a scene is flown once.)
  const scene = pileAHostWelds(setup(defs), shedPieces(setup(defs)));
  const world = await World.create({ scenario: 'lunar-direct', defs, rules: scene.rules });
  const server = world.server;
  const tick = server.u.liveTick();
  server.u.account('ann');
  const own = scene.members.find((m) => m.pilot !== undefined)!.vessel;
  for (const c of own.crafts) c.ownerId = 'ann';
  for (const m of scene.members) server.host.enter(m.vessel, 'earth', tick, server.u.live.id, { seated: m.vessel === own });
  server.host.settle();
  return { world, scene, own };
}

/** One flight of `pileAHostWelds` through the harness server, the session at 50 ms of round trip (`rtt50`, the injector's seed 7). */
export async function weldFlight(defs: DefLibrary, options: WeldFlightOptions = {}): Promise<WeldFlight> {
  const { world, scene, own } = await weldWorld(defs);
  const server = world.server;
  // (The removes the server's island reports, kept until the advance that made them is told: a weld is noted there, `InProcessServer.welded`.)
  const live: WeldLive = { own: own.id, ticks: [], pieces: [] };
  let removes: { id: string; tick: number }[] = [];
  server.host.taps.push({
    ops: (_islandId, ops) => {
      for (const o of ops) if (o.body.op === 'remove') removes.push({ id: o.vesselId, tick: o.tick });
    },
    advanced: () => {
      for (const w of server.welded) if (!live.ticks.includes(w.tick)) live.ticks.push(w.tick);
      for (const r of removes) if (live.ticks.includes(r.tick) && !live.pieces.some((p) => p.id === r.id)) live.pieces.push(r);
      removes = removes.filter((r) => !live.ticks.includes(r.tick) && r.tick >= server.u.liveTick() - 8);
    },
  });
  const bot = world.addBot('ann', profileOf('rtt50', 7), 5, true);
  await world.seat(bot, own.id);
  const watching = options.watch?.(world, bot, live) ?? null;
  bot.onFrame = (snapshot) => watching?.(snapshot.time!.myTick);
  bot.pilot = () => null;
  await world.run(scene.ticks / TICKS_PER_SECOND + AFTER_SECONDS);
  world.finish();
  const stats = bot.stats;
  const out: WeldFlight = {
    scene,
    own: own.id,
    welds: server.welded.map((w) => ({ ...w })),
    pieces: live.pieces.map((p) => ({ ...p })),
    brokeOff: server.brokeOff.map((b) => ({ ...b })),
    partsMissing: bot.partsMissing,
    partsDoubled: bot.partsDoubled,
    rejoined: bot.rejoined,
    reappeared: bot.reappeared,
    reversals: stats.reversals,
    reversalKeys: stats.reversalKeys,
    resyncsAsked: stats.resyncsAsked,
    resyncReasons: stats.resyncReasons,
    enters: Object.fromEntries(server.feed.stream.entersOf('ann')),
  };
  bot.session.dispose();
  return out;
}
