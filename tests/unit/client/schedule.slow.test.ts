/**
 * THE REPLICA'S REPLAY BY ITS SERVER'S SCHEDULE (request contact-docking-6; the lead's law: WHERE AN AUTHORITATIVE ISLAND
 * INTEGRATES IS PART OF WHAT ITS REPLICAS ARE TOLD; protocol 9's `stepped` record). At the replica's level, where nobody
 * else is needed: the client's `PredictingReplica` (`followSchedule` on) is fed what a stream of protocol 9 carries - the
 * server's operations, the runs of its steps (`AdvanceReport.stepped`, as `stepped` records stamped first + count) and a
 * frame of every control tick - each a way late, in the stream's order.
 *
 * THE LINE (the package's, from this request on): EVERY SETTLED CONTROL TICK OF A REPLICA IS THE SERVER'S TO THE BIT FOR
 * EVERY MEMBER WITH NO OUTCOME PENDING. A tick is settled when the replica has been sent everything of it (its frame has
 * arrived, and every operation and record before it) and has advanced since; the replica's state of the tick is its
 * ring's (`bytesAt`), what the server's of the tick is compared with. A member is held when no contact follows it
 * (`contactTolerance` null) and no outcome of it is pending on the server; to the bit is its whole blob in the island codec
 * (`encodeMember`: the vessel, its thermal state, its step count). Ticks with an operation stamped on them are left out (the
 * ring's state is of before the operation, the server's of after it).
 *
 * THREE REPLICAS A FLIGHT: one a lead ahead and fed a way late (18 and 9 ticks, 150 and 75 ms: a session's), one AT the
 * server's tick fed at once (the plain replica of a log), and one MADE FROM THE ISLAND'S BYTES IN FLIGHT (a lead ahead).
 * WHAT THE PREDICTION DOES ahead of what it has been told is its own rule (a step while its island must integrate, else
 * rails); when the schedule of those ticks arrives, what it did there is put to it and the first tick that differs is
 * replayed by it (`ReplicaStats.schedule`).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { IslandOpMessage } from '@/core/contracts/net';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { PredictingReplica } from '@/client/net/replica';
import { decodeIsland, type AdvanceReport, type Island, type IslandDeps } from '@/sim/island';
import { encodeMember } from '@/sim/island/codec';
import type { IslandImpl } from '@/sim/island/island';
import { hashBytes, type Vessel } from '@/sim/vessel';
import { input, loadLibrary, orbiter, PILOT, setup, TICK0, type Setup } from '../sim-island/helpers';
import { EARTH_MU, islandOf, LEO, pileTheWeldRuleTakes, shedPieces, type SharedScene } from '../docking/wreckScenes';

let s: Setup;
let pieces: Vessel[];
beforeAll(async () => {
  s = setup(await loadLibrary());
  pieces = shedPieces(s);
});

/** Each member's whole blob in the island codec, hashed. */
function memberHashes(island: Island): Map<string, string> {
  const impl = island as IslandImpl;
  return new Map(impl.recs.filter((r) => !r.removed).map((r) => [r.vessel.id, hashBytes(encodeMember(impl, r))]));
}

interface Fed {
  name: string;
  replica: PredictingReplica;
  lead: number;
  way: number;
  queue: { at: number; fn: () => void }[];
  /** Settled control ticks compared, members held at them, and the ticks at which a held member differed (with the members). */
  compared: number;
  held: number;
  differ: string[];
  asked: string[];
  /** At the end, everything delivered and both at one tick: the held members that differ. */
  atEnd: string[];
}

interface Flown {
  replicas: Fed[];
  serverSteps: number;
  /** The ticks the host stepped where its island could have advanced on rails. */
  forced: number[];
}

/**
 * Fly `scene` as a host flies an island, tick by tick (a step while it must integrate, or at a tick `forceStep` names;
 * else a rails advance of one tick), `recordOps` and `compactOutcomes` on, with three replicas fed its stream.
 * `inputs` gives the server's inputs before each tick; `own` (default true) turns the replicas' schedule on.
 */
function fly(scene: SharedScene, opts: { inFlightAt: number; inputs?: (server: Island) => void; forceStep?: (tick: number) => boolean; followSchedule?: boolean; before?: (server: Island) => void }): Flown {
  const deps: IslandDeps = { ...s.deps, rules: scene.rules };
  const server = islandOf(deps, scene);
  server.recordOps = true;
  server.compactOutcomes = true;
  opts.before?.(server);
  const follow = opts.followSchedule ?? true;
  const made = (name: string, lead: number, way: number): Fed => {
    const replica = new PredictingReplica(deps, PILOT, { ringTicks: 120, tailTicks: 720, followSchedule: follow });
    replica.enter({ island: 1, islandId: server.id, epoch: 1, tick: server.tick }, server.encode());
    return { name, replica, lead, way, queue: [], compared: 0, held: 0, differ: [], asked: [], atEnd: [] };
  };
  const replicas = [made('a lead ahead', 18, 9), made('plain (at the server, fed at once)', 0, 0)];
  const out: Flown = { replicas, serverSteps: 0, forced: [] };
  /** The server's member hashes at its control ticks (held members only), and the ticks with an operation stamped on them. */
  const serverAt = new Map<number, Map<string, string>>();
  const opTicks = new Set<number>();
  let seq = 0;
  const send = (m: IslandOpMessage): void => {
    for (const r of replicas) r.queue.push({ at: server.tick + r.way, fn: () => r.replica.op(m) });
  };
  const end = server.tick + scene.ticks;
  while (server.tick < end) {
    if (replicas.length === 2 && server.tick >= end - scene.ticks + opts.inFlightAt) replicas.push(made('made from the bytes in flight', 18, 9));
    opts.inputs?.(server);
    const from = server.tick;
    const forced = opts.forceStep?.(from) === true && !server.mustIntegrate();
    let r: AdvanceReport = forced || server.mustIntegrate() ? server.step() : server.advanceTo(from + 1);
    if (server.tick === from && !r.held) r = server.step();
    if (forced) out.forced.push(from);
    for (const op of r.ops) {
      opTicks.add(op.tick);
      send({ type: 'islandOp', island: 1, epoch: 1, tick: op.tick, seq: ++seq, vesselId: op.vesselId, body: op.body as IslandOpMessage['body'], checksum: op.checksum });
    }
    if (r.stepped) {
      out.serverSteps++;
      send({ type: 'islandOp', island: 1, epoch: 1, tick: r.stepped.first + r.stepped.count, seq: ++seq, vesselId: '', body: { op: 'stepped', first: r.stepped.first, count: r.stepped.count }, checksum: null });
    }
    const now = server.tick;
    if (now % 4 === 0) {
      const held = new Map<string, string>();
      for (const [id, h] of memberHashes(server)) if (server.contactTolerance(id) === null && !server.outcomePending(id)) held.set(id, h);
      serverAt.set(now, held);
      // (A frame of the control tick, behind everything of the ticks up to it.)
      for (const f of replicas) f.queue.push({ at: now + f.way, fn: () => f.replica.frame(now) });
    }
    for (const f of replicas) {
      for (;;) {
        const i = f.queue.findIndex((x) => x.at <= now);
        if (i < 0) break;
        f.queue.splice(i, 1)[0]!.fn();
      }
      f.replica.advance(now + f.lead);
      if (f.replica.needsResync) {
        f.asked.push(f.replica.needsResync);
        f.replica.needsResync = null;
      }
      // THE SETTLED CONTROL TICK: its frame arrived `way` ago and the replica has advanced since.
      const t = now - f.way;
      const theirs = serverAt.get(t);
      if (t % 4 !== 0 || theirs === undefined || opTicks.has(t)) continue;
      const bytes = f.replica.bytesAt(t);
      if (bytes === null) continue;
      const mine = decodeIsland(deps, bytes, { mode: 'predict' });
      const ours = memberHashes(mine);
      mine.dispose();
      f.compared++;
      const differ: string[] = [];
      for (const [id, h] of theirs) {
        f.held++;
        if (ours.get(id) !== h) differ.push(id);
      }
      if (differ.length > 0) f.differ.push(`${t}: ${differ.join(', ')}`);
    }
  }
  // THE END: the server brought to the tick the furthest replica stands at, everything it made on the way delivered at
  // once with the frame of that tick (its schedule is known to it), every replica brought there: each held member whole.
  const at = Math.max(...replicas.map((f) => f.replica.tick));
  while (server.tick < at) {
    const r = server.mustIntegrate() ? server.step() : server.advanceTo(server.tick + 1);
    for (const op of r.ops) send({ type: 'islandOp', island: 1, epoch: 1, tick: op.tick, seq: ++seq, vesselId: op.vesselId, body: op.body as IslandOpMessage['body'], checksum: op.checksum });
    if (r.stepped) send({ type: 'islandOp', island: 1, epoch: 1, tick: r.stepped.first + r.stepped.count, seq: ++seq, vesselId: '', body: { op: 'stepped', first: r.stepped.first, count: r.stepped.count }, checksum: null });
  }
  const theirs = memberHashes(server);
  for (const f of replicas) {
    for (const q of f.queue.splice(0)) q.fn();
    f.replica.frame(at);
    f.replica.advance(at);
    if (f.replica.needsResync) f.asked.push(f.replica.needsResync);
    if (f.replica.tick !== at) {
      f.atEnd.push(`the replica at ${f.replica.tick}, the server at ${at}`);
      continue;
    }
    const ours = memberHashes(f.replica.island!);
    for (const [id, h] of theirs) if (server.contactTolerance(id) === null && !server.outcomePending(id) && ours.get(id) !== h) f.atEnd.push(id);
  }
  return out;
}

const lineOf = (f: Flown): string =>
  `${f.serverSteps} server steps (${f.forced.length} where it could have railed); ` +
  f.replicas.map((r) => `${r.name}: ${r.compared} settled control ticks, ${r.held} member-ticks held, differing ${r.differ.length} (first ${r.differ.slice(0, 2).join(' | ') || '-'}), at the end ${r.atEnd.length === 0 ? 'every held member the server\'s' : `differing ${r.atEnd.join(', ')}`}, asked ${r.asked.length}, schedule ${JSON.stringify(r.replica.stats.schedule)}, rollbacks ${r.replica.stats.rollbacks}`).join('; ');

describe('the replica replays by its server\'s schedule (request contact-docking-6, protocol 9)', () => {
  it('THE PILE THE WELD RULE TAKES (contact-docking\'s constructed scene): the server integrates every member while it follows the pile through a contact the replica does not solve - every settled control tick of each replica is the server\'s to the bit for every held member, and so is the end; on the replica\'s own rule it is not', () => {
    const f = fly(pileTheWeldRuleTakes(s, pieces), { inFlightAt: 2 * 120 });
    console.log(`[schedule] the pile by the schedule: ${lineOf(f)}`);
    for (const r of f.replicas) {
      expect(r.compared, `${r.name}: ${lineOf(f)}`).toBeGreaterThan(20);
      expect(r.held, `${r.name}: ${lineOf(f)}`).toBeGreaterThan(50);
      expect(r.differ, `${r.name}: ${lineOf(f)}`).toEqual([]);
      expect(r.atEnd, `${r.name}: ${lineOf(f)}`).toEqual([]);
      expect(r.asked, `${r.name}: ${lineOf(f)}`).toEqual([]);
    }
    // (The plain replica stands at known ticks only: it advanced by the server's schedule throughout.)
    expect(f.replicas[1]!.replica.stats.schedule.followed, lineOf(f)).toBeGreaterThan(600);
    const own = fly(pileTheWeldRuleTakes(s, pieces), { inFlightAt: 2 * 120, followSchedule: false });
    console.log(`[schedule] the pile on the replicas' own rule: ${lineOf(own)}`);
    expect(own.replicas.some((r) => r.differ.length > 0 || r.atEnd.length > 0), lineOf(own)).toBe(true);
  }, 300_000);

  /**
   * A FLIGHT WITH A REFUSED INPUT: the capsule alone on its rails, its pilot at the helm, a second account seated aboard
   * and not at the helm sending the navball's reference every 150 ms - refused when it comes due ('Not at the helm'), told
   * to nobody. THE HOST STEPS AT EACH OF THOSE TICKS (as the island did before contact-docking's 99ad1b1f, the trace of
   * the request: a host may step where its island could rail, and the replica cannot know it but by the schedule). By the
   * schedule every settled control tick is the server's; the same flight with the replicas on their own rule differs from
   * the first such tick on (THE CASE'S OTHER HALF: what the request traced, reproduced).
   */
  it('A FLIGHT WITH A REFUSED INPUT (and the host stepping at each one): by the schedule every settled control tick is the server\'s to the bit; on the replica\'s own rule it is not, from the first such tick', () => {
    const lone = (): SharedScene => ({ members: [{ vessel: orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO), pilot: PILOT }], rules: DEFAULT_UNIVERSE_RULES, ticks: 6 * 120 });
    // (RESTATED BY BUILDER 16, request netcode-client-15: since contact-docking's commit of the helm's edges a `seat` input that
    // names a craft another account sits in is refused ("Another pilot's craft"); an account that owns no craft of the vessel is
    // seated by naming none, and the island seats it in the craft of the vessel's helm - 'alpha', not at the helm, as before.)
    const seat = (server: Island): void => {
      expect(server.applyInput(input(server.tick, { kind: 'seat', vesselId: 'alpha', aboard: true }, 'pilot-b')).accepted).toBe(true);
      server.step();
    };
    const flight = (followSchedule: boolean): { f: Flown; references: number[] } => {
      const references: number[] = [];
      const f = fly(lone(), {
        inFlightAt: 3 * 120,
        before: seat,
        followSchedule,
        inputs: (server) => {
          const at = Math.ceil((server.tick + 5) / 18) * 18;
          if (!references.includes(at) && at < TICK0 - 5 + 6 * 120) {
            references.push(at);
            expect(server.applyInput(input(at, { kind: 'reference', vesselId: 'alpha', reference: 'orbit' }, 'pilot-b')).accepted).toBe(true);
          }
        },
        forceStep: (tick) => references.includes(tick),
      });
      return { f, references };
    };
    const by = flight(true);
    console.log(`[schedule] the refused references by the schedule: ${lineOf(by.f)}`);
    expect(by.f.forced.length, lineOf(by.f)).toBeGreaterThanOrEqual(5);
    for (const r of by.f.replicas) {
      expect(r.compared, `${r.name}: ${lineOf(by.f)}`).toBeGreaterThan(0);
      expect(r.differ, `${r.name}: ${lineOf(by.f)}`).toEqual([]);
      expect(r.atEnd, `${r.name}: ${lineOf(by.f)}`).toEqual([]);
      expect(r.asked, `${r.name}: ${lineOf(by.f)}`).toEqual([]);
    }
    // (The plain replica lands at every tick: every control tick of the flight is compared.)
    expect(by.f.replicas[1]!.compared, lineOf(by.f)).toBeGreaterThan(150);
    const own = flight(false);
    console.log(`[schedule] the same flight on the replicas' own rule: ${lineOf(own.f)}`);
    for (const r of own.f.replicas) expect(r.atEnd, `${r.name}: ${lineOf(own.f)}`).toContain('alpha');
    expect(own.f.replicas[1]!.differ.length, lineOf(own.f)).toBeGreaterThan(0);
  }, 300_000);
});
