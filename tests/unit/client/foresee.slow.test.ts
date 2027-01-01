/**
 * AN EVENT OF THE PILOT'S OWN CRAFT THAT THE CLIENT CAN FORESEE IS NOT FLOWN THROUGH (review 1 of netcode-client,
 * finding 2; the lead's rule: "the picture holds the craft at the event until the server's outcome arrives,
 * however late the watch armed; nothing is ever drawn below the ground ... with ZERO reversals: a foreseen break
 * the server does not confirm must not have been shown as a break").
 *
 * `PredictingReplica.standsBefore` (the look ahead with an authoritative twin of the island; the replica does
 * not step into a tick at which the pilot's craft breaks before a frame of the server of that tick is heard)
 * and `NetSession.stand` (what the picture does with it: the rest of the drain taken at once).
 *
 * TWO LEVELS. THE REPLICA ALONE, beside a twin island that is the server (as tests/unit/client/replica.test.ts):
 * a lander falls onto the ground with the replica a full lead ahead (nothing drained: the watch that armed
 * late), and the test says what the wire delivers and when. THE SESSION, on three seeds of the zero-reversal
 * line that the review and builder 7 found missing the own craft's line (a hard landing whose watch armed
 * under a second before the ground at 150 ms and at 300 ms; a canopy staged into the flow at 300 ms), each
 * flown WITH the rule and WITHOUT it: without it the seed misses the line (the case is one), with it the line
 * holds.
 */
import { said } from '../../support/said';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { IslandOpBody, IslandOpMessage } from '@/core/contracts/net';
import type { IslandKeyMessage } from '@/core/contracts/wire';
import type { SimEvent } from '@/core/contracts/sim';
import { PredictingReplica, type Correction } from '@/client/net/replica';
import { canonicalPoseOp } from '@/net';
import { decodeIsland, type AdvanceReport, type Island, type IslandInput } from '@/sim/island';
import { controlProfiles } from '@/sim/control/stations';
import { stationsOf } from '../../net/client/harness/stations';
import { contactMissesOf, faultsOf, ownCraftFaultsOf, reversalRun, runOf, stateBodyOf, type RunResult } from '../../net/client/harness/reversalRuns';
import { library, World } from '../../net/client/harness/world';
import { setup, type Setup } from '../sim-island/helpers';

/** The replica stands this many ticks ahead of the server (150 ms: a whole lead, nothing drained), and one way of the wire is this many. */
const LEAD = 18;
const WAY = 9;
const PILOT = 'ann';
const SCENARIO = 'foresee-landing';
/** What a stand is made for (`FORESEEN` of src/client/net/replica.ts), and every threshold outcome a replica must never produce. */
const BREAKS: ReadonlySet<SimEvent['type']> = new Set<SimEvent['type']>(['partDestroyed', 'jointBroken', 'chuteFailed', 'explosion']);
const THRESHOLD: ReadonlySet<SimEvent['type']> = new Set<SimEvent['type']>(['partDestroyed', 'explosion', 'jointBroken', 'crewLost', 'chuteFailed', 'touchdown', 'splash']);
const f32 = Math.fround;

let defs: DefLibrary;
let s: Setup;
/** The island of a lander 12 m above the ground (its feet about 3 m), falling at 7 m/s, as a host made it; its craft; the tick of the step that first breaks it. */
let bytes: Uint8Array;
let craftId = '';
let breakTick = 0;
let wholeParts = 0;

beforeAll(async () => {
  const base = await library();
  const from = base.scenarios['qa-powered-descent']!;
  const bodyId = stateBodyOf(from);
  const scenario: ScenarioDef = { ...from, id: SCENARIO, milestones: [], start: { kind: 'state', bodyId, r: [0, 0, base.bodies[bodyId]!.radius + 12], v: [0, 0, -7], attitude: 'radialOut' } };
  defs = { ...base, scenarios: { ...base.scenarios, [SCENARIO]: scenario } };
  s = setup(defs);
  const world = await World.create({ scenario: SCENARIO, defs });
  const craft = await world.server.addScenarioCraft(SCENARIO, PILOT);
  craftId = craft.vesselId;
  // (The pilot takes her seat in it, as an attach does: an input of the island.)
  const start = decodeIsland(s.deps, world.server.host.islandOfMember(craftId)!.island.encode(), { mode: 'authoritative' });
  start.applyInput(said({ kind: 'seat', vesselId: craftId, aboard: true, tick: start.tick, accountId: PILOT, seq: 1 }));
  bytes = start.encode();
  start.dispose();
  // The server's own flight, alone: where it first breaks the craft.
  const probe = decodeIsland(s.deps, bytes, { mode: 'authoritative' });
  wholeParts = probe.member(craftId)!.vessel.parts.length;
  for (let i = 0; i < 600 && breakTick === 0; i++) if (probe.step().events.some((e) => e.vesselId === craftId && BREAKS.has(e.type))) breakTick = probe.tick;
  probe.dispose();
}, 120_000);

/** A replica `LEAD` ticks ahead of an island that is the server; the test's wire delivers each thing `WAY` server ticks after it was made. */
class Fall {
  readonly server: Island;
  readonly replica: PredictingReplica;
  readonly corrections: Correction[] = [];
  /** Events of the replica's own live steps (what a session could show before the server), and the ticks it stood at before a foreseen outcome. */
  readonly ownEvents: SimEvent['type'][] = [];
  readonly stoodAt = new Set<number>();
  /** The ticks at which the server broke the pilot's craft (a step with a `BREAKS` event of it). */
  readonly serverBreaks = new Set<number>();
  /** By the stamp of every operation of the pilot's craft: how many ticks PAST that stamp the replica stood when the operation arrived (negative: it had not come to it). */
  readonly late = new Map<number, number>();
  /** False: no frame of the server is delivered (a stall of the downlink). */
  frames = true;
  /** False: the server's operations are not delivered. */
  ops = true;
  private readonly queue: { at: number; fn: () => void }[] = [];
  private opSeq = 0;

  constructor(foresee = true) {
    this.server = decodeIsland(s.deps, bytes, { mode: 'authoritative' });
    this.server.recordOps = true;
    this.replica = new PredictingReplica(s.deps, PILOT, { ringTicks: 120, tailTicks: 720, foresee, followSchedule: true });
    this.replica.enter({ island: 1, islandId: this.server.id, epoch: 1, tick: this.server.tick }, this.server.encode());
    this.advance();
  }

  private later(fn: () => void): void {
    this.queue.push({ at: this.server.tick + WAY, fn });
  }

  private report(r: AdvanceReport): void {
    if (r.events.some((e) => e.vesselId === craftId && BREAKS.has(e.type))) this.serverBreaks.add(this.server.tick);
    if (!this.ops) return;
    for (const op of r.ops) {
      const m: IslandOpMessage = { type: 'islandOp', island: 1, epoch: 1, tick: op.tick, seq: ++this.opSeq, vesselId: op.vesselId, body: op.body as IslandOpBody, checksum: op.checksum };
      this.later(() => {
        if (m.vesselId === craftId) this.late.set(m.tick, Math.max(this.late.get(m.tick) ?? -Infinity, this.replica.tick - m.tick));
        this.replica.op(m);
      });
    }
    // (The server's schedule, as every stream of protocol 9 carries it: the run of the step, behind its operations.)
    if (r.stepped) {
      const record: IslandOpMessage = { type: 'islandOp', island: 1, epoch: 1, tick: r.stepped.first + r.stepped.count, seq: ++this.opSeq, vesselId: '', body: { op: 'stepped', first: r.stepped.first, count: r.stepped.count }, checksum: null };
      this.later(() => this.replica.op(record));
    }
  }

  private key(): IslandKeyMessage {
    const vessels = this.server.members
      .filter((m) => m.mode === 'integrated')
      .map((m) => {
        const v = m.vessel;
        return { slot: m.slot, pos: { ...v.r }, vel: { ...v.v }, att: { x: f32(v.q.x), y: f32(v.q.y), z: f32(v.q.z), w: f32(v.q.w) }, rate: { x: f32(v.w.x), y: f32(v.w.y), z: f32(v.w.z) }, frame: null, acc: null, stations: stationsOf(m.vessel, controlProfiles(defs), true) };
      });
    return { type: 'islandKey', island: 1, tick: this.server.tick, vessels };
  }

  /** The server moves the pilot's craft up by `dz` m and sets its sink to `sink` m/s, AND TELLS NOBODY: the stand-in for whatever the client does not know of the server's state (a lever on its way, another helm). */
  unknownToTheClient(dz: number, sink: number): void {
    const m = this.server.member(craftId)!;
    const v = m.vessel;
    const up = Math.hypot(v.r.x, v.r.y, v.r.z);
    const u = { x: v.r.x / up, y: v.r.y / up, z: v.r.z / up };
    this.server.applyOp(canonicalPoseOp({ op: 'pose', slot: m.slot, r: { x: v.r.x + u.x * dz, y: v.r.y + u.y * dz, z: v.r.z + u.z * dz }, v: { x: -u.x * sink, y: -u.y * sink, z: -u.z * sink }, q: { ...v.q }, w: { ...v.w } }));
  }

  private advance(): void {
    const c = this.replica.advance(this.server.tick + LEAD);
    if (c) this.corrections.push(c);
    for (const e of this.replica.takeEvents()) this.ownEvents.push(e.event.type);
    if (this.replica.standing !== null) this.stoodAt.add(this.replica.standing.tick);
  }

  /** The server steps `n` ticks: its operations and, at every control tick, its key go onto the wire; what is due is delivered; the replica is asked to stand `LEAD` ahead. */
  run(n: number, each?: () => void): void {
    for (let i = 0; i < n; i++) {
      this.report(this.server.step());
      if (this.frames && this.server.tick % 4 === 0) {
        const key = this.key();
        this.later(() => this.replica.key(key));
      }
      for (;;) {
        const k = this.queue.findIndex((x) => x.at <= this.server.tick);
        if (k < 0) break;
        this.queue.splice(k, 1)[0]!.fn();
      }
      this.advance();
      each?.();
    }
  }

  /**
   * For every tick at which the server broke the craft: how far past their stamps the replica stood when the
   * operations of that break arrived (the `destroy` and `split` of the step are stamped with its tick, the
   * member's `outcome` up to a control tick later), the largest; null: none has arrived.
   */
  get breaksLate(): (number | null)[] {
    return [...this.serverBreaks].map((t) => {
      const of = [...this.late].filter(([stamp]) => stamp >= t && stamp < t + 4).map(([, n]) => n);
      return of.length > 0 ? Math.max(...of) : null;
    });
  }
}

describe('the replica alone: a lander falls onto the ground with the replica a whole lead ahead of the server (nothing drained)', () => {
  it('the scene is one: the server breaks the craft, later than a lead and a way after the replica is entered', () => {
    expect(breakTick).toBeGreaterThan(0);
    const probe = decodeIsland(s.deps, bytes, { mode: 'predict' });
    expect(probe.seatOf(PILOT)?.vesselId).toBe(craftId);
    expect(breakTick - probe.tick).toBeGreaterThan(LEAD + WAY);
    probe.dispose();
  });

  it('WITHOUT THE RULE (`foresee: false`): the replica steps through the tick of the break, holds the craft whole past it for the lead and the way, and the break arrives for the past', () => {
    const f = new Fall(false);
    f.run(breakTick - f.server.tick + 3 * WAY);
    const line = `the server broke the craft at ${[...f.serverBreaks].map((t) => t - breakTick).join(', ')} (ticks from the first); operations of the craft by stamp and how far past it the replica stood: ${[...f.late].map(([t, n]) => `${t - breakTick}:${n}`).join(' ')}; rollbacks ${JSON.stringify(f.replica.stats.rollbackCauses)}, the deepest ${f.replica.stats.deepest} ticks`;
    console.log(`[foresee] without the rule: ${line}`);
    expect(f.stoodAt.size).toBe(0);
    expect(f.replica.stats.foresight.looks).toBe(0);
    // The operations of the break reached a replica that stood about a lead and a way past them.
    expect(f.breaksLate[0], line).toBeGreaterThanOrEqual(LEAD);
    expect(f.replica.stats.rollbackCauses['outcome'] ?? 0, line).toBeGreaterThanOrEqual(1);
    expect(f.replica.stats.deepest, line).toBeGreaterThanOrEqual(LEAD);
  });

  it('WITH IT: the replica stands at the tick BEFORE the break until the frame of the server of that tick is heard; then the break is applied at its own tick, and nothing of it arrives for the past', () => {
    const f = new Fall();
    let stoodWhile = 0;
    f.run(breakTick - f.server.tick + 3 * WAY, () => {
      if (f.replica.standing?.tick === breakTick - 1) {
        stoodWhile++;
        // It stands THERE, with the craft whole, however far the caller asks it to go.
        expect(f.replica.tick).toBe(breakTick - 1);
        expect(f.replica.island!.member(craftId)!.vessel.parts.length).toBe(wholeParts);
      }
    });
    const stats = f.replica.stats.foresight;
    const line = `the server broke the craft at ${[...f.serverBreaks].map((t) => t - breakTick).join(', ')} (ticks from the first); the replica stood at ${[...f.stoodAt].map((t) => t - breakTick).join(', ')}; ${stoodWhile} advances at the tick before the first; its operations arrived with the replica ${f.breaksLate.join(', ')} ticks past them; looks ${stats.looks}, stands ${stats.stands}, heard ${stats.heard}, let go ${stats.letGo}, replayed ${stats.replayed}; deepest restore ${f.replica.stats.deepest} ticks`;
    console.log(`[foresee] the replica alone: ${line}`);
    // The first stand is at the tick before the break, and lasts for the lead and the way (the server has to come there, and its frame back).
    expect(Math.min(...f.stoodAt), line).toBe(breakTick - 1);
    expect(stoodWhile, line).toBeGreaterThanOrEqual(LEAD);
    // NOTHING WAS DRAWN PAST AN EVENT: at every tick at which the server broke the craft, its operations were in the log
    // BEFORE the replica came to the tick (it stood at the tick before, or behind it).
    expect(f.breaksLate.length, line).toBeGreaterThanOrEqual(1);
    for (const late of f.breaksLate) {
      expect(late, line).not.toBeNull();
      expect(late!, line).toBeLessThan(0);
    }
    // No restore was made for an outcome of the past: every one was applied as the replica came to its tick.
    expect(f.replica.stats.rollbackCauses['outcome'] ?? 0, line).toBe(0);
    // Every stand ended with the server's frame; none was let go.
    expect(stats.letGo, line).toBe(0);
    expect(stats.heard, line).toBeGreaterThanOrEqual(1);
    // ZERO REVERSALS: the replica's own steps produced no threshold outcome, with all the looking ahead.
    expect(f.ownEvents.filter((t) => THRESHOLD.has(t)), line).toEqual([]);
    expect(f.replica.needsResync).toBeNull();
    // And it is the server's island: both at one tick, to the bit.
    f.run(4 * WAY);
    const at = f.replica.tick;
    while (f.server.tick < at) f.server.step();
    expect(f.replica.island!.members.map((m) => m.vessel.id)).toEqual(f.server.members.map((m) => m.vessel.id));
  });

  it('A FORESEEN BREAK THE SERVER DOES NOT CONFIRM IS NEVER SHOWN AS A BREAK: the server\'s craft is not where the client thinks; the replica stands, the server\'s frame comes without a break, and the craft flies on whole', () => {
    const f = new Fall();
    // (Three ticks before the replica comes to its break: the server's craft is lifted and slowed, and nobody is told.)
    f.run(breakTick - 3 - LEAD - f.server.tick);
    expect(f.replica.tick).toBe(breakTick - 3);
    f.unknownToTheClient(4, 0.5);
    const serverEvents: SimEvent['type'][] = [];
    const step = f.server.step.bind(f.server);
    f.server.step = () => {
      const r = step();
      for (const e of r.events) if (e.vesselId === craftId) serverEvents.push(e.type);
      return r;
    };
    f.run(LEAD + 3 * WAY);
    const stats = f.replica.stats.foresight;
    const line = `stood at ${[...f.stoodAt].map((t) => t - breakTick).join(', ')}; looks ${stats.looks}, stands ${stats.stands}, heard ${stats.heard}, let go ${stats.letGo}, replayed ${stats.replayed}; the server's events of the craft ${JSON.stringify(serverEvents)}; the replica's own ${JSON.stringify(f.ownEvents)}; corrections ${f.corrections.map((c) => c.size.toFixed(2)).join(', ')}`;
    console.log(`[foresee] not confirmed: ${line}`);
    // The server did not break the craft: there is nothing to confirm.
    expect(serverEvents.filter((t) => BREAKS.has(t)), line).toEqual([]);
    // The replica foresaw a break and stood before it...
    expect(f.stoodAt.has(breakTick - 1), line).toBe(true);
    // ...the stand ended with the server's frame (not by giving up)...
    expect(stats.letGo, line).toBe(0);
    expect(stats.heard + stats.replayed, line).toBeGreaterThanOrEqual(1);
    // ...and NOTHING WAS SHOWN AS A BREAK: no threshold outcome among the replica's own events, the craft whole, flying on past the tick.
    expect(f.ownEvents.filter((t) => THRESHOLD.has(t)), line).toEqual([]);
    expect(f.replica.island!.member(craftId)!.vessel.parts.length, line).toBe(wholeParts);
    expect(f.replica.tick, line).toBeGreaterThan(breakTick + WAY);
    expect(f.replica.standing, line).toBeNull();
    expect(f.replica.needsResync, line).toBeNull();
    // (The pose the server stated put the craft where the server has it: a correction of what was drawn, as any state the client did not know.)
    expect(f.corrections.length, line).toBeGreaterThan(0);
  });

  it('IT LOOKS AHEAD ALSO PAST THE TICK OF A MERGE, which a replica that runs ahead always comes to before the word of it: the stand is where it is without one', () => {
    const f = new Fall();
    const merge = breakTick - 4;
    for (const island of [f.server, f.replica.island!]) island.applyInput(said({ kind: 'mergeAt', mergeTick: merge, tick: island.tick, accountId: '', seq: 0 }));
    f.run(merge - f.server.tick);
    expect(f.replica.tick).toBe(breakTick - 1);
    expect(f.replica.standing?.tick).toBe(breakTick - 1);
    // (The other island had nobody near: what is left of the merge is that it is over.)
    f.server.applyInput(said({ kind: 'mergeAt', mergeTick: null, tick: merge, accountId: '', seq: 0 }));
    f.run(LEAD + 3 * WAY);
    expect(f.replica.stats.foresight).toMatchObject({ letGo: 0 });
    expect(f.breaksLate[0]).toBeLessThan(0);
    expect(f.ownEvents.filter((t) => THRESHOLD.has(t))).toEqual([]);
    expect(f.replica.needsResync).toBeNull();
  });

  it('NO FRAME COMES (a stall): the stand is the caller\'s to end; let go, the replica steps on as it did before the rule, and the break arrives for the past', () => {
    const f = new Fall();
    f.run(breakTick - 1 - LEAD - f.server.tick);
    f.frames = false;
    f.ops = false;
    f.run(LEAD + 2 * WAY);
    expect(f.replica.standing?.tick).toBe(breakTick - 1);
    expect(f.replica.tick).toBe(breakTick - 1);
    f.replica.letGo();
    f.run(4);
    expect(f.replica.stats.foresight.letGo).toBe(1);
    // (It runs on to where it is asked to stand, and makes no other stand while no frame is heard: a break-up has an outcome at tick after tick.)
    expect(f.replica.tick).toBe(f.server.tick + LEAD);
    expect(f.replica.standing).toBeNull();
    expect(f.replica.stats.foresight.stands).toBe(1);
    // (Held whole at its limits, as a predicting island holds it: no outcome of its own.)
    expect(f.replica.island!.member(craftId)!.vessel.parts.length).toBe(wholeParts);
    expect(f.ownEvents.filter((t) => THRESHOLD.has(t))).toEqual([]);
  });
});

describe('the session: three seeds of the zero-reversal line that missed the own craft\'s line, with the rule and without it', () => {
  const lineOf = (r: RunResult): string =>
    `seed ${r.seed} (${r.kind} at ${r.profile}): stands ${r.foreseen?.stands} (${r.foreseen?.stoodMs.toFixed(0)} ms in all, the longest ${r.foreseen?.longestMs.toFixed(0)} ms; heard ${r.foreseen?.heard}, let go ${r.foreseen?.letGo}, replayed ${r.foreseen?.replayed}, looks ${r.foreseen?.looks}); own craft put back whole ${r.contact!.ownBeyond} (${r.contact!.ownLargest.toFixed(2)} m), own breaks late ${r.contact!.ownBreaksLate} (${r.contact!.ownBreakLateTicks} ticks, ${r.contact!.ownBreakLargest.toFixed(2)} m); crash ${JSON.stringify(r.crash)}; corrections ${r.corrections} (largest ${r.maxCorrection.toFixed(3)} m); reversals ${r.reversals}; threshold outcomes shown ${r.thresholdShown}, before the server ${r.thresholdBeforeServer}`;

  for (const [seed, what, rtt] of [
    [1052, 'a hard landing whose watch armed under a second before the ground', 150],
    [1073, 'a hard landing whose watch armed late', 300],
    [1000, 'a canopy staged into the flow (no watch arms)', 300],
  ] as const) {
    it(`seed ${seed}, ${what}, at ${rtt} ms: without the rule the own craft's line is missed; with it the picture stands before the event, the outcome is shown as the picture comes to its tick, the own craft is never put back by half a metre, and nothing is reversed`, async () => {
      expect(runOf(seed).profile).toBe(`rtt${rtt}`);
      const without = await reversalRun(defs, seed, { holdForeseen: false });
      console.log(`[foresee] WITHOUT: ${lineOf(without)}`);
      // THE CASE IS ONE: flown through, this seed misses the own craft's line (and never stands).
      expect(without.foreseen!.stands, lineOf(without)).toBe(0);
      expect(contactMissesOf(without).filter((m) => m.what !== 'piece').length, lineOf(without)).toBeGreaterThan(0);
      expect(without.reversals, lineOf(without)).toBe(0);

      const r = await reversalRun(defs, seed);
      console.log(`[foresee] WITH:    ${lineOf(r)}`);
      const line = lineOf(r);
      expect(r.foreseen!.stands, line).toBeGreaterThanOrEqual(1);
      // A stand is at most the lead, one way and a control tick, and its slack: never a second.
      expect(r.foreseen!.longestMs, line).toBeLessThan(rtt + 250);
      expect(r.foreseen!.letGo, line).toBe(0);
      // THE OWN CRAFT'S LINE, outside a stall's second: never put back whole by half a metre, its own break within two frames of the picture reaching its tick.
      expect(ownCraftFaultsOf(r), line).toEqual([]);
      expect(r.contact!.ownBeyond, line).toBe(0);
      expect(r.contact!.ownBreaksLate, line).toBe(0);
      // The first destructive outcome is shown in the frame in which the picture comes to its tick (within two frames).
      expect(r.crash, line).not.toBeNull();
      expect(Math.abs(r.crash!.heldMs), line).toBeLessThanOrEqual(34);
      expect(r.crash!.ownJump, line).toBeLessThan(0.5);
      // ZERO REVERSALS, and no threshold outcome before the server made it.
      expect(faultsOf(r), line).toEqual([]);
      expect(r.reversals, line).toBe(0);
      expect(r.thresholdBeforeServer, line).toBe(0);
      expect(r.resyncsAsked, line).toBe(0);
    }, 240_000);
  }
});
