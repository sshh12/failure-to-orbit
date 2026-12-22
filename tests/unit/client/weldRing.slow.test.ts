/**
 * THE RING ACROSS THE WELDS, AT THE CLIENT'S LEVEL (the lead's word on contact-docking's 3a66d9f1: "a correction that
 * rewinds across a weld and across the later break"; the island's own ring across weld, break and weld is proven on the
 * island's side, tests/unit/docking/islandBytes.test.ts).
 *
 * An island's SHAPE states the ids a weld retired (since contact-docking's d4ae7194 they are the members' own: a vessel keeps
 * the ended ids of its lineages), and a piece that breaks off a welded body is issued an id of its own generation from the
 * members of that moment. The session's ring is the island's state copy (`stateCopier` of src/client/net/replica.ts): a state
 * restores into the island that stands when its shape is the state's, and through the bytes of its shape when it is not
 * (`sameIslandShape`). So a correction that takes the replica back to a tick BEFORE a weld must put back the members and the
 * retired ids of that tick, and the replay must make the welds again with the ids the server's island has.
 *
 * THE SCENE IS SHARED, NOT A SEED (the lead's word of 2026-12-08: a case does not hunt seeds for a scene; seed 1116 of the
 * zero-reversal line welded and broke again until the canonical cut moved its flight, builder 12): contact-docking's
 * `pileAHostWelds` through the client's harness server (./weldScene.ts), which guarantees AT LEAST TWO WELDS through a host
 * (`scene.welds`), each a `remove` and a `replace` of the rule 'contact', the first touch at `meets[0]` s and nothing before
 * it, the piloted capsule untouched. Once the replica stands `PAST` ticks past the server's FIRST weld with the welded piece
 * gone from its island, ONE POSE OF THE SERVER IS FED LATE: the pilot's capsule at the newest tick before the weld that the
 * replica still compares a pose at (its dense second; the scene's welds are a second apart, so one weld is what a pose can
 * reach back across), 5 cm aside. The replica restores the state of that tick and replays to where it stood: across the weld.
 *
 * NOT HELD HERE: A BREAK AFTER A WELD. The shared scene breaks nothing (its covers meet in a resting contact under every
 * part's crash tolerance: its guarantee 1), and no other shared scene breaks a welded body again: REQUEST contact-docking-12
 * asks for that guarantee (a welded body that loses a piece again through a host, the piece issued its generation's id); the
 * case takes it on the commit that gives it.
 */
import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { decodeIsland } from '@/sim/island';
import { contactSettings } from '../../net/client/harness/server';
import { library } from '../../net/client/harness/world';
import { weldFlight } from './weldScene';

interface Seen {
  tick: number;
  rollbacks: number;
  deepest: number;
  resyncsAsked: number;
  members: string[];
  retired: string[];
  resync: string | null;
}

/** How many ticks the replica stands past the weld before the pose is fed (the weld's operations are in, and a few frames drawn after them). */
const PAST = 12;
/** The session's dense second of the ring, ticks (`NetSessionOptions.ringSeconds`, 1): a pose is compared where the replica still holds its poses. */
const DENSE = TICKS_PER_SECOND;

describe(`the session's ring across a weld of the shared scene (${contactSettings().compact ? 'the compact stream' : 'the stated-pose stream'})`, () => {
  it('pileAHostWelds: a pose of a tick before the first weld, fed when the replica stands past it, takes the replica back across it; it stands again with the members and the retired ids it had, and the island is never asked for', async () => {
    const defs = await library();
    const got: { before: Seen | null; after: Seen | null; fedKeyTick: number; firstWeld: number; welded: string[] } = { before: null, after: null, fedKeyTick: NaN, firstWeld: NaN, welded: [] };
    const flight = await weldFlight(defs, {
      watch: (_world, bot, live) => {
        const replica = bot.session.replica;
        const own = live.own;
        const seen = (): Seen => ({
          tick: replica.tick,
          rollbacks: replica.stats.rollbacks,
          deepest: replica.stats.deepest,
          resyncsAsked: bot.stats.resyncsAsked,
          members: replica.island!.members.map((m) => m.vessel.id).sort(),
          retired: [...replica.island!.retiredIds()].sort(),
          resync: replica.needsResync,
        });
        return (tick) => {
          if (got.before !== null) {
            if (got.after === null && tick > got.before.tick) got.after = seen();
            return;
          }
          // THE SERVER'S FIRST WELD, its tick and the piece it took; the replica past it with the piece gone.
          if (live.ticks.length < 1) return;
          const first = live.ticks[0]!;
          const welded = live.pieces.filter((p) => p.tick === first).map((p) => p.id);
          const island = replica.island;
          if (!island || tick <= first + PAST || welded.length < 1 || welded.some((id) => island.member(id) !== null)) return;
          // THE TICK: the newest the ring holds before the weld that the replica still compares a pose at (its dense second).
          const t = Math.max(...replica.ringTicks().filter((x) => x < first && x > replica.tick - DENSE + 2));
          if (!Number.isFinite(t)) return;
          const then = decodeIsland(replica.deps, replica.bytesAt(t)!, { mode: 'predict' });
          const m = then.member(own)!;
          const pose = { slot: m.slot, r: { ...m.vessel.r }, v: { ...m.vessel.v }, q: { ...m.vessel.q }, w: { ...m.vessel.w } };
          then.dispose();
          got.firstWeld = first;
          got.welded = welded;
          got.before = seen();
          got.fedKeyTick = t;
          // (The pilot's capsule as the server held it at that tick - the replica's to the bit there - 5 cm aside.)
          replica.pose(t, pose.slot, { x: pose.r.x + 0.05, y: pose.r.y, z: pose.r.z }, pose.v, pose.q, pose.w);
        };
      },
    });
    const { before, after, fedKeyTick } = got;
    const line = `the scene's welds ${JSON.stringify(flight.welds)} (at least ${flight.scene.welds} guaranteed), the pieces they took ${JSON.stringify(flight.pieces)}; the pose of tick ${fedKeyTick} fed with the replica at ${before?.tick} (${before ? before.tick - fedKeyTick : NaN} ticks back, ${got.firstWeld - fedKeyTick} before the first weld at ${got.firstWeld}, which took ${JSON.stringify(got.welded)}); rollbacks ${before?.rollbacks} -> ${after?.rollbacks}, the deepest ${before?.deepest} -> ${after?.deepest} ticks; members ${after?.members.length}, retired ${JSON.stringify(after?.retired)}; resyncs asked ${flight.resyncsAsked} ${JSON.stringify(flight.resyncReasons)}; enters ${JSON.stringify(flight.enters)}; partsMissing ${flight.partsMissing}, partsDoubled ${flight.partsDoubled}, rejoined ${flight.rejoined}, reappeared ${flight.reappeared}, reversals ${flight.reversals} ${JSON.stringify(flight.reversalKeys)}`;
    console.log(`[weld ring] ${line}`);
    // THE SCENE'S GUARANTEE, as the flight met it: two welds or more.
    expect(new Set(flight.welds.map((w) => w.tick)).size, line).toBeGreaterThanOrEqual(2);
    // THE CASE IS ONE: the pose is of a tick before the first weld, and the replica stood past it with the welded piece gone.
    expect(before, line).not.toBeNull();
    expect(after, line).not.toBeNull();
    expect(fedKeyTick, line).toBeLessThan(got.firstWeld);
    expect(before!.tick, line).toBeGreaterThan(got.firstWeld);
    for (const id of got.welded) expect(before!.members, line).not.toContain(id);
    // THE REWIND: one restore more, at least as deep as from where the replica stood back to the pose's tick.
    expect(after!.rollbacks, line).toBeGreaterThan(before!.rollbacks);
    expect(after!.deepest, line).toBeGreaterThanOrEqual(before!.tick - fedKeyTick);
    // IT STANDS AGAIN AS IT STOOD: the same members, the same retired ids, and no island asked for.
    expect(after!.members, line).toEqual(before!.members);
    expect(after!.retired, line).toEqual(before!.retired);
    expect(after!.resync, line).toBeNull();
    expect(after!.resyncsAsked, line).toBe(before!.resyncsAsked);
    // AND THE FLIGHT HOLDS ITS LINE TO THE END: nothing reversed, no piece rejoined or vanished, no part missing or drawn twice.
    expect(flight.rejoined, line).toBe(0);
    expect(flight.reappeared, line).toBe(0);
    expect(flight.partsMissing, line).toBe(0);
    expect(flight.partsDoubled, line).toBe(0);
    expect(flight.reversals, line).toBe(0);
  }, 300_000);
});
