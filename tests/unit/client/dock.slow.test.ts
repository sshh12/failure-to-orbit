/**
 * A HARD DOCK DOES NOT ASK FOR THE ISLAND (review 1 of netcode-client, finding 4).
 *
 * `PredictingReplica.compareChecksums` held the server's checksum of a `merge` against the vessel of the
 * operation's `vesselId`, which by contract is the id the base had BEFORE the operation; a hard dock leaves a
 * vessel of a NEW id, so the replica "held no such vessel", counted a checksum mismatch and asked for its
 * island: 1 to 3 times a dock in the reviewer's twelve flights, each a false alarm (the replica was the
 * server's island by hash). The checksum is now held against the vessel the merge left on the replica.
 *
 * THE REPLICA ALONE, a lead ahead of a twin island that is the server (as tests/unit/client/replica.test.ts): two
 * craft dock (soft capture, then the merge); the pilot sits in the one that comes in.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { IslandOpBody, IslandOpMessage } from '@/core/contracts/net';
import type { IslandKeyMessage } from '@/core/contracts/wire';
import { codecCopier, PredictingReplica, stateCopier } from '@/client/net/replica';
import type { Island } from '@/sim/island';
import { controlProfiles } from '@/sim/control/stations';
import { stationsOf } from '../../net/client/harness/stations';
import { dockScene, middle } from '../docking/dockScenes';
import { input, loadLibrary, PILOT, setup, type Setup } from '../sim-island/helpers';

const LEAD = 18;
const WAY = 6;
const f32 = Math.fround;
let s: Setup;

beforeAll(async () => {
  s = setup(await loadLibrary());
}, 120_000);

interface Dock {
  server: Island;
  replica: PredictingReplica;
  /** Every reason the replica gave for wanting its island again (each is answered: the island is sent a way and back later). */
  asked: string[];
  opKinds: Record<string, number>;
  /** The vessel ids before the dock and after it. */
  before: string[];
  after: string[];
  equalByHash: boolean;
}

function dock(copier: 'state' | 'codec'): Dock {
  const scene = dockScene(s, 'c', (pa, pb) => ({ ...middle(pa, pb), lateral: 0.1, angleDeg: 2, lateralSpeed: 0.03 }));
  const server = scene.island;
  server.recordOps = true;
  server.applyInput(input(server.tick, { kind: 'seat', vesselId: 'visitor', aboard: true }));
  const before = server.members.map((m) => m.vessel.id);
  // (By the server's schedule, as every session's replica: fed the server's `stepped` records and a frame of every control tick.)
  const replica = new PredictingReplica(s.deps, PILOT, { ringTicks: 120, tailTicks: 720, copier: copier === 'state' ? stateCopier : codecCopier, followSchedule: true });
  replica.enter({ island: 1, islandId: server.id, epoch: 1, tick: server.tick }, server.encode());
  const queue: { at: number; fn: () => void }[] = [];
  const stream: { at: number; fn: () => void }[] = [];
  const later = (ticks: number, fn: () => void): void => void queue.push({ at: server.tick + ticks, fn });
  const asked: string[] = [];
  const opKinds: Record<string, number> = {};
  let opSeq = 0;
  let docked = false;
  const tick = (): number => {
    // (One tick of the server as a host makes it: a step while something is integrated, else the rails advance.)
    const r = server.mustIntegrate() ? server.step() : server.advanceTo(server.tick + 1);
    for (const op of r.ops) {
      opKinds[op.body.op] = (opKinds[op.body.op] ?? 0) + 1;
      const m: IslandOpMessage = { type: 'islandOp', island: 1, epoch: 1, tick: op.tick, seq: ++opSeq, vesselId: op.vesselId, body: op.body as IslandOpBody, checksum: op.checksum };
      later(WAY, () => replica.op(m));
    }
    // (The schedule and the frames on their own list: they never stop coming, and "everything delivered" is of the operations.)
    if (r.stepped) {
      const record: IslandOpMessage = { type: 'islandOp', island: 1, epoch: 1, tick: r.stepped.first + r.stepped.count, seq: ++opSeq, vesselId: '', body: { op: 'stepped', first: r.stepped.first, count: r.stepped.count }, checksum: null };
      stream.push({ at: server.tick + WAY, fn: () => replica.op(record) });
    }
    if (server.tick % 4 === 0) {
      const at = server.tick;
      stream.push({ at: server.tick + WAY, fn: () => replica.frame(at) });
    }
    if (r.events.some((e) => e.type === 'docked')) docked = true;
    if (server.tick % 120 === 0) {
      const key: IslandKeyMessage = {
        type: 'islandKey',
        island: 1,
        tick: server.tick,
        vessels: server.members
          .filter((m) => m.mode === 'integrated')
          .map((m) => ({ slot: m.slot, pos: { ...m.vessel.r }, vel: { ...m.vessel.v }, att: { x: f32(m.vessel.q.x), y: f32(m.vessel.q.y), z: f32(m.vessel.q.z), w: f32(m.vessel.q.w) }, rate: { x: f32(m.vessel.w.x), y: f32(m.vessel.w.y), z: f32(m.vessel.w.z) }, frame: null, acc: null, stations: stationsOf(m.vessel, controlProfiles(s.defs), true) })),
      };
      later(WAY, () => replica.key(key));
    }
    for (;;) {
      const i = queue.findIndex((x) => x.at <= server.tick);
      if (i < 0) break;
      queue.splice(i, 1)[0]!.fn();
    }
    while (stream.length > 0 && stream[0]!.at <= server.tick) stream.shift()!.fn();
    replica.advance(server.tick + LEAD);
    if (replica.needsResync) {
      asked.push(replica.needsResync);
      replica.needsResync = null;
      later(2 * WAY, () => void replica.enter({ island: 1, islandId: server.id, epoch: 1, tick: server.tick }, server.encode()));
    }
    return r.ops.length;
  };
  for (let i = 0; i < 60 * 120 && !docked; i++) tick();
  if (!docked) throw new Error(`the craft did not dock in 60 s (${JSON.stringify(opKinds)})`);
  for (let i = 0; i < 120; i++) tick();
  // Everything delivered and both at one control tick: the server is brought to the replica's tick.
  let quiet = false;
  for (let attempt = 0; attempt < 12 && !quiet; attempt++) {
    for (let i = 0; i < 4 * WAY; i++) tick();
    for (let i = 0; i < 2000 && (queue.length > 0 || (server.tick + LEAD) % 4 !== 0); i++) tick();
    const at = replica.tick;
    let made = 0;
    while (server.tick < at) made += (server.mustIntegrate() ? server.step() : server.advanceTo(server.tick + 1)).ops.length;
    quiet = made === 0 && queue.length === 0;
  }
  const mine = replica.island!;
  return { server, replica, asked, opKinds, before, after: server.members.map((m) => m.vessel.id), equalByHash: quiet && mine.tick === server.tick && mine.hash() === server.hash() };
}

describe('a hard dock, the replica a lead ahead of the server', () => {
  for (const copier of ['state', 'codec'] as const) {
    it(`on the ${copier} copier: the merge leaves a vessel of a new id, the replica holds its checksum against THAT vessel, the island is never asked for, and after the dock the replica is the server's island by hash`, () => {
      const d = dock(copier);
      const line = `operations ${JSON.stringify(d.opKinds)}; vessels before ${d.before.join(', ')}, after ${d.after.join(', ')}; the replica holds ${d.replica.island!.members.map((m) => m.vessel.id).join(', ')}; checksum mismatches ${d.replica.stats.checksumMismatches}; the island asked for ${d.asked.length} time(s) ${JSON.stringify(d.asked.map((x) => x.slice(0, 120)))}; rollbacks ${d.replica.stats.rollbacks}; equal by hash ${d.equalByHash}`;
      console.log(`[dock] ${copier}: ${line}`);
      // THE CASE: a merge was made, and what it left has an id that neither craft had.
      expect(d.opKinds['merge'], line).toBe(1);
      expect(d.after.length, line).toBe(1);
      expect(d.before.includes(d.after[0]!), line).toBe(false);
      // THE LINE: no checksum mismatch, the island never asked for.
      expect(d.replica.stats.checksumMismatches, line).toBe(0);
      expect(d.asked, line).toEqual([]);
      expect(d.replica.island!.members.map((m) => m.vessel.id), line).toEqual(d.after);
      expect(d.equalByHash, line).toBe(true);
    }, 120_000);
  }
});
