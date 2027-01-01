/**
 * A CLIENT'S SIDE OF ONE SESSION for the suites of the host's messages: the predicting replica of its island,
 * fed by NOTHING but what `HostMessages` hands the session (each batch through the wire's own codec) and its
 * pilot's own inputs. It follows the rule of `src/universe/messages.ts`:
 *
 *   - an `islandEnter` IS the island: whatever preceded it in the stream is in it and is forgotten;
 *   - the operations stamped k, in their order, when it stands at k (island-core 1.4);
 *   - then its own inputs acknowledged for k;
 *   - then the stations every key and delta reports at k, laid over the replica's (`adoptStations`), in the order they arrived;
 *   - then the stage and legs commands the island's events of k tell of (`inputOfCommandEvent`);
 *   - then its own advance.
 *
 * It also plays the gateway of its session: it holds the key it was last pushed, asks for its messages with
 * that key (the control frames are deltas against it), pushes a key a second and a delta at the near tier's
 * floor between, and counts every byte it is sent by message type.
 */
import { expect } from 'vitest';
import type { FrameRef } from '@/core/contracts/frames';
import type { UniverseRules } from '@/core/contracts/net';
import type { ControlInputs } from '@/core/contracts/controls';
import type { IslandOpMessage, ServerMessage, WireStation } from '@/core/contracts/wire';
import { adoptStations } from '@/client/net/stations';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import { decodeFrame, encodeFrame, encodeMessage } from '@/net/codec/framing';
import { HandleTableIn, HandleTableOut } from '@/net/codec/handles';
import { NEAR_ACC_MAX, NEAR_TURN_MAX } from '@/net';
import { quantizePose, toAttitude15, toByte, type Attitude15 } from '@/net/codec/quant';
import { controlProfiles } from '@/sim/control/stations';
import { decodeIsland, decodeIslandInput, inputOfCommandEvent, opOfWire, type Island, type IslandInput } from '@/sim/island';
import type { SeatInput } from '@/universe/host';
import { HostMessages, type EnterReason, type NearOptions, type SessionKey } from '@/universe/messages';
import { bodyOf } from '../unit/net/helpers/onWire';
import { replicaAgrees } from '../unit/sim-island/helpers';
import { TPS } from './fixtures';
import { hostRig, type HostRig } from './hostRig';

/** The near tier on the wire's grids. */
export const NEAR_GRIDS: Pick<NearOptions, 'attitude' | 'felt' | 'turn'> = {
  attitude: (q) => {
    const on: Attitude15 = { attLargest: 0, qa: 0, qb: 0, qc: 0 };
    toAttitude15(q, on);
    return [on.attLargest, on.qa, on.qb, on.qc];
  },
  felt: (a) => toByte(a, NEAR_ACC_MAX),
  turn: (w) => toByte(w, NEAR_TURN_MAX),
};

/** Through the wire: the messages a client holds after decoding the frame a server encoded. */
export function overTheWire(messages: readonly ServerMessage[], out: HandleTableOut, into: HandleTableIn): ServerMessage[] {
  if (messages.length === 0) return [];
  const frame = encodeFrame(messages, out);
  // The strings the frame names by handle are sent first, once (the session's `handles` message).
  const handles = out.takePending();
  if (handles) {
    const first = decodeFrame(encodeFrame([handles], out), { source: 'server', handles: into });
    if (!first.ok) throw new Error(`the wire refused the handles: ${JSON.stringify(first.error)}`);
  }
  const res = decodeFrame(frame, { source: 'server', maxBytes: 256 * 1024 * 1024, handles: into });
  if (!res.ok) throw new Error(`the wire refused a frame of the host's messages: ${JSON.stringify(res.error)} (${messages.map((m) => m.type).join(', ')})`);
  return res.messages as ServerMessage[];
}

/** A pilot's levers, those of one hand on the sticks, on steps the wire carries exactly. */
export function wireExact(c: { throttle?: number; pitch?: number; yaw?: number; roll?: number }): ControlInputs {
  const axis = (x = 0): number => Math.round(x * 127) / 127;
  return { throttle: Math.round((c.throttle ?? 0) * 255) / 255, pitch: axis(c.pitch), yaw: axis(c.yaw), roll: axis(c.roll), translate: { x: 0, y: 0, z: 0 } };
}

export class Replica {
  island: Island | null = null;
  enters = 0;
  operations = 0;
  /** Carried island inputs received (protocol 10's `input` operation), and those applied, in the order applied. */
  inputs = 0;
  readonly inputsApplied: IslandInput[] = [];
  /** Carried inputs the server's island queued (`ahead` > 0) given to this island's queue on receipt (it stood where the server's stood when it queued them, or past it). */
  queuedOnReceipt = 0;
  /** Messages received, and the bytes of their records, by type; control frames (a delta `take` handed out) apart from the gateway's own deltas. */
  kinds = new Map<string, number>();
  bytes = new Map<string, number>();
  events: SimEvent[] = [];
  /** The key the session's gateway last pushed. */
  key: SessionKey | null = null;
  /** Commands of other helms this replica applied off the island's events. */
  commandsFromEvents = 0;
  /**
   * When set: the replica's hash at EVERY control tick it stands at, by `<island>@<tick>` (null at the tick of an
   * `islandEnter`: that island holds the inputs of its tick already, the server's hash of the tick was taken before them).
   */
  hashes: Map<string, string | null> | null = null;
  private entered = -1;
  private readonly sent = new Map<number, { input: SeatInput; stampTick: number }>();
  private due: { tick: number; seq: number; input: SeatInput }[] = [];
  private ops: IslandOpMessage[] = [];
  /** Carried inputs the server's island QUEUED (`ahead` > 0), held until this island stands where that one stood when it queued them (`receive`). */
  private queueAt: { at: number; seq: number; input: IslandInput }[] = [];
  /**
   * THE SERVER'S STEP SCHEDULE (protocol 9, `stepped` records; src/sim/island/schedule.ts): the runs not yet passed,
   * and whether the stream has carried any since the island was entered (a stream that carries none, `stream.stepped`
   * off, leaves the replica to its own rule of when to step, as before).
   */
  private runs: { first: number; count: number }[] = [];
  private scheduled = false;
  /** `stepped` records received, and the runs they named, in order. */
  runsHeard = 0;
  readonly heardRuns: { first: number; count: number }[] = [];
  private states: { tick: number; slot: number; stations: readonly WireStation[] }[] = [];
  /** The frames the session was told of, by their numbers. */
  private readonly frames = new Map<number, FrameRef>();
  private told: { tick: number; event: SimEvent }[] = [];
  /**
   * WHERE THE REPLICA LANDS ON RAILS: 'stamps' - at the records' stamps and where it is
   * asked to stand, as before; 'canonical' - BY THE CANONICAL CUT, at every tick of the grid of its island's rate besides
   * (src/sim/island/schedule.ts `nextGridTick`, `landingsBetween`), as a shared host lands its islands; the hashes it
   * keeps are then of the replicated form (`Island.replicatedHash`).
   */
  cut: 'stamps' | 'canonical' = 'stamps';
  private out = new HandleTableOut();
  private into = new HandleTableIn();
  private readonly counter = new HandleTableOut();

  constructor(
    readonly rg: HostRig,
    public feed: HostMessages,
    readonly accountId: string,
  ) {}

  /**
   * THE SERVER WAS RESTARTED AND THE SESSION RESUMES (15.4): a new connection (the wire's handle tables begin
   * again, no key is held) to the assembler of the restored host. What the client had sent and not seen
   * acknowledged is forgotten: an acknowledgement is sent only for an input that is durable, so the restored
   * island holds none of those, and the island the session is sent holds every input that was acknowledged.
   * The replica it has stays until that island arrives.
   */
  resume(feed: HostMessages): void {
    this.feed = feed;
    this.out = new HandleTableOut();
    this.into = new HandleTableIn();
    this.frames.clear();
    this.key = null;
    this.sent.clear();
    this.due = [];
  }

  /**
   * The pilot presses something: the host is given it, and the client remembers what it sent. `ahead`: the input
   * is STAMPED that many ticks ahead of the server's island (what a client that predicts ahead of the server
   * does: its input reaches the server one input margin before its tick): the island queues it for that tick,
   * and this client applies it when it stands there. Returns the stamp.
   */
  press(input: SeatInput, ahead = 0): number {
    const h = this.rg.host.islandOfMember(input.vesselId)!;
    const asked = h.island.tick + ahead;
    const answer = ahead > 0 ? this.rg.host.input(this.accountId, input, asked) : this.rg.host.input(this.accountId, input);
    expect(answer.acceptance.accepted).toBe(true);
    // (Unstamped, it is applied where the island stands when it is given: an island that rested is brought to its clock's tick first.)
    const stampTick = ahead > 0 ? asked : answer.receipt!.appliedTick;
    this.sent.set(answer.seq, { input, stampTick });
    // THE CLIENT APPLIES ITS OWN INPUT AT THE TICK IT STAMPED IT FOR (it stands there: it has just been brought to
    // the server's tick); it does not wait for the acknowledgement, which is sent only when the batch that holds
    // the input is durable (write, then tell) and says the tick again: a re-timed one is checked there.
    this.due.push({ tick: stampTick, seq: answer.seq, input });
    return stampTick;
  }

  /**
   * The pilot presses something STAMPED FOR `stampTick`, a tick of her clock (a client stamps by its clock, not by where the
   * island last landed: a shared host lands a coasting island lazily). The host is given it so; this client applies it at
   * that tick, as `press`. Returns the input's number.
   */
  pressAt(input: SeatInput, stampTick: number): number {
    const answer = this.rg.host.input(this.accountId, input, stampTick);
    expect(answer.acceptance.accepted).toBe(true);
    this.sent.set(answer.seq, { input, stampTick });
    this.due.push({ tick: stampTick, seq: answer.seq, input });
    return answer.seq;
  }

  private count(m: ServerMessage, as: string = m.type): void {
    this.kinds.set(as, (this.kinds.get(as) ?? 0) + 1);
    let n = encodeMessage(m, this.counter).length;
    const handles = this.counter.takePending();
    if (handles) n += encodeMessage(handles).length;
    this.bytes.set(as, (this.bytes.get(as) ?? 0) + n);
  }

  /**
   * Take what the host has for this session, through the wire, then (the gateway's own frames) a key when a
   * second has passed or a delta cannot be made, else a delta when `frames` asks for one; and bring the
   * replica to the host's tick. Returns the decoded batch of `take`.
   */
  sync(frames: 'none' | 'keys' | 'keysAndDeltas' = 'keys'): ServerMessage[] {
    const batch = overTheWire(this.feed.take(this.accountId, this.key ? { key: this.key, quantise: quantizePose } : null), this.out, this.into);
    for (const m of batch) {
      this.count(m, m.type === 'islandDelta' ? 'controlFrame' : m.type);
      this.receive(m);
    }
    const h = this.hosted();
    if (h && frames !== 'none') {
      const number = this.key?.message.island;
      const delta = this.key !== null && h.island.tick - this.key.message.tick < TPS ? this.feed.delta(this.accountId, this.key, quantizePose) : null;
      if (delta === null || number === undefined) {
        this.key = this.feed.key(this.accountId);
        if (this.key) {
          this.numbers();
          const [key] = overTheWire([this.key.message], this.out, this.into);
          this.count(key!);
          this.receive(key!);
        }
      } else if (frames === 'keysAndDeltas') {
        this.numbers();
        const [d] = overTheWire([delta], this.out, this.into);
        this.count(d!);
        this.receive(d!);
      }
    }
    if (h && this.island) this.to(h.island.tick);
    return batch;
  }

  /** What the session is told of frames before a key or a delta uses their numbers. */
  private numbers(): void {
    const told = this.feed.framesOf(this.accountId);
    if (told) for (const m of overTheWire([told], this.out, this.into)) this.receive(m);
  }

  private receive(m: ServerMessage): void {
    if (m.type === 'inputAck') {
      for (const range of m.stamped) for (let seq = range.from; seq <= range.to; seq++) this.acknowledged(seq, null);
      for (const late of m.late) this.acknowledged(late.seq, late.appliedTick);
    } else if (m.type === 'islandEnter') {
      // The island as the server has it: everything before it in the stream is in it.
      this.island = decodeIsland(this.rg.host.islandDeps, m.state.bytes, { mode: 'predict' });
      expect(this.island.tick).toBe(m.tick);
      expect(this.island.members.map((x) => x.vessel.id)).toEqual(m.members);
      this.due = [];
      this.ops = [];
      this.queueAt = [];
      this.runs = [];
      this.scheduled = false;
      this.states = [];
      this.told = [];
      this.key = null;
      this.entered = m.tick;
      this.enters++;
    } else if (m.type === 'islandOp' && m.body.op === 'stepped') {
      this.runs.push({ first: m.body.first, count: m.body.count });
      this.heardRuns.push({ first: m.body.first, count: m.body.count });
      this.scheduled = true;
      this.runsHeard++;
    } else if (m.type === 'islandOp' && m.body.op === 'input') {
      this.inputs++;
      // A CARRIED INPUT IS PLACED BY ITS ROUTE, AS THE CLIENT PLACES IT (protocol 11's `ahead`; universe
      // F23): ONE THE SERVER'S ISLAND QUEUED (`ahead` > 0) was queued when that island stood at `tick - ahead`, and this
      // island holds it in its queue FROM THE SAME TICK (the queue is state: in the bytes and the replicated hash) - at once
      // when it stands there already, else when it gets there (`to`); its queue applies it at its tick in the canonical
      // order as the server's does. One taken in the call (`ahead` 0, a late one restamped included) is applied at its
      // stamp in its place among the operations (`to`). (Until F23 a queued one was placed by the server's tick at the
      // take - exact only while the server had not passed its tick before the take, F19 item 1: a rate change's lead,
      // request -49 B, queues an input 0.4 s of up-time ahead, which a pass of 37 strides at 1,000x passes, and the
      // replica lacked it in its queue at every landing between - canonical-cut.test.ts's 'RATE 1,000, THEN 50' with the
      // directory shared, F22's held finding.)
      const input = decodeIslandInput(m.body.input);
      expect(input.tick, 'a carried input stamped at another tick than its own').toBe(m.tick);
      if (this.island && m.body.ahead > 0) {
        const at = m.tick - m.body.ahead;
        if (this.island.tick >= at) {
          this.island.applyInput(input);
          this.inputsApplied.push(input);
          this.queuedOnReceipt++;
        } else this.queueAt.push({ at, seq: m.seq, input });
      } else this.ops.push(m);
    } else if (m.type === 'islandOp') {
      this.ops.push(m);
      this.operations++;
    } else if (m.type === 'islandKey') {
      for (const v of m.vessels) this.states.push({ tick: m.tick, slot: v.slot, stations: v.stations });
    } else if (m.type === 'islandDelta') {
      for (const v of m.vessels) if (v.stations) this.states.push({ tick: m.tick, slot: v.slot, stations: v.stations });
    } else if (m.type === 'frames') {
      for (const e of m.entries) this.frames.set(e.index, e.ref);
    } else if (m.type === 'event') {
      this.events.push(m.event);
      if (m.event.type === 'stageFired' || m.event.type === 'legsToggled') this.told.push({ tick: m.tick, event: m.event });
    }
  }

  private acknowledged(seq: number, appliedTick: number | null): void {
    const mine = this.sent.get(seq);
    if (!mine) throw new Error(`an input ${seq} was acknowledged that this client never sent`);
    this.sent.delete(seq);
    // (It was applied when it was pressed, at its stamp: the acknowledgement names the same tick.)
    if ((appliedTick ?? mine.stampTick) !== mine.stampTick) throw new Error(`the input ${seq} of ${this.accountId} was stamped for tick ${mine.stampTick} and acknowledged as applied at ${appliedTick}`);
  }

  hosted() {
    const pilot = this.rg.u.pilots.get(this.accountId);
    return pilot?.vesselId ? this.rg.host.islandOfMember(pilot.vesselId) : null;
  }

  /** Why the host sent this session an island, with how often. */
  reasons(): [EnterReason, number][] {
    return [...this.feed.entersOf(this.accountId)];
  }

  private to(tick: number): void {
    const island = this.island!;
    // (Every turn moves the island at least a tick: a turn that does not - a step held for its ground - is a fault of
    // the scene, and the loop ends saying so instead of spinning.)
    const start = island.tick;
    for (let turns = 0; ; turns++) {
      if (turns > 2 * Math.max(0, tick - start) + 64) throw new Error(`replica of ${this.accountId}: ${turns} turns from tick ${start} and not at ${tick} (it stands at ${island.tick})`);
      const now = island.tick;
      expect(this.ops.filter((o) => o.tick < now), 'an operation arrived for a tick the replica has left').toEqual([]);
      // (The island at a control tick, as it stands there before any input of that tick: what `ServerHashes` took of the server's.)
      const hashHere = (): void => {
        if (this.hashes && now % 4 === 0 && !this.hashes.has(`${island.id}@${now}`)) this.hashes.set(`${island.id}@${now}`, this.entered === now ? null : island.replicatedHash());
      };
      // (An island input, carried - protocol 10's `input` operation: applied in its place among the operations of its
      // stamp, as the server's island applied it, after the hash of the tick; `opOfWire` takes it out of the operations.)
      for (const m of this.ops.filter((o) => o.tick === now).sort((a, b) => a.seq - b.seq)) {
        if (m.body.op === 'input') {
          const input = decodeIslandInput(m.body.input);
          expect(input.tick, 'a carried input stamped at another tick than its own').toBe(m.tick);
          hashHere();
          island.applyInput(input);
          this.inputsApplied.push(input);
        } else island.applyReported({ tick: m.tick, vesselId: m.vesselId, body: opOfWire(bodyOf(m), m.tick)!, checksum: m.checksum });
      }
      this.ops = this.ops.filter((o) => o.tick !== now);
      hashHere();
      // (A carried input the server's island queued, given to this island's queue where that one stood when it queued it -
      // after the hash of the tick, as the server's first report there was taken before it: `receive`.)
      expect(this.queueAt.filter((q) => q.at < now), 'a queued input arrived for a tick the replica has left').toEqual([]);
      for (const q of this.queueAt.filter((x) => x.at === now).sort((a, b) => a.seq - b.seq)) {
        island.applyInput(q.input);
        this.inputsApplied.push(q.input);
      }
      this.queueAt = this.queueAt.filter((x) => x.at !== now);
      for (const d of this.due.filter((x) => x.tick <= now).sort((a, b) => a.seq - b.seq)) island.applyInput(island.inputOf(this.accountId, d.input, { tick: now, seq: d.seq }));
      this.due = this.due.filter((x) => x.tick > now);
      // The other helms: the control state the frames report at this tick, then the commands the events tell of.
      expect(this.states.filter((s) => s.tick < now), 'a control state arrived for a tick the replica has left').toEqual([]);
      for (const s of this.states.filter((x) => x.tick === now)) {
        const m = island.members[s.slot];
        if (!m) continue;
        const seat = island.seatOf(this.accountId);
        const own = seat !== null && seat.vesselId === m.vessel.id ? seat.station : null;
        adoptStations(m.vessel, s.stations, { profiles: controlProfiles(this.rg.host.islandDeps.defs), ut: island.ut, frameOf: (n) => this.frames.get(n) ?? null, own, switches: own === null });
      }
      this.states = this.states.filter((x) => x.tick !== now);
      for (const t of this.told.filter((x) => x.tick === now)) {
        if (island.member(t.event.vesselId)?.pilot === this.accountId) continue;
        const input = inputOfCommandEvent(island, t.event);
        if (!input) continue;
        island.applyInput(input);
        this.commandsFromEvents++;
      }
      this.told = this.told.filter((x) => x.tick > now);
      if (now >= tick) return;
      let next = tick;
      for (const o of this.ops) if (o.tick > now) next = Math.min(next, o.tick);
      for (const q of this.queueAt) next = Math.min(next, q.at);
      for (const d of this.due) next = Math.min(next, d.tick);
      for (const s of this.states) next = Math.min(next, s.tick);
      for (const t of this.told) next = Math.min(next, t.tick);
      // BY THE SERVER'S SCHEDULE when the stream carries it: a step where a run names the tick, else rails to the next
      // stop or the next run's start (src/sim/island/schedule.ts; a replica that must integrate where its server did
      // not steps, and the hash says so).
      this.runs = this.runs.filter((r) => r.first + r.count > now);
      if (this.scheduled) {
        for (const r of this.runs) if (r.first > now) next = Math.min(next, r.first);
        if (this.runs.some((r) => r.first <= now)) {
          island.step();
          continue;
        }
      }
      // (The island's next landing of the cut: its grid's next tick, or a jump in force - `nextCutTick`.)
      if (this.cut === 'canonical') next = Math.min(next, island.nextCutTick());
      if (!island.mustIntegrate()) island.advanceTo(next);
      if (island.tick === now) island.step();
    }
  }
}

/**
 * The check of one slice: the replica holds the host's island at a control tick, to the bit. `touching`: some of its members touch
 * each other; those, and no others, are held within the tolerances the server keeps them to, for a replica solves no contact. Returns
 * whether the slice was compared.
 */
export function sameIsland(r: Replica, touching = false): boolean {
  const h = r.hosted();
  if (!h || !r.island || h.island.tick % 4 !== 0) return false;
  expect(r.island.tick).toBe(h.island.tick);
  expect(r.island.members.map((m) => m.vessel.id), `members at tick ${h.island.tick}`).toEqual(h.island.members.map((m) => m.vessel.id));
  if (touching && r.island.replicatedHash() !== h.island.replicatedHash()) {
    expect(replicaAgrees(h.island, r.island), `control tick ${h.island.tick}`).toBeNull();
    return true;
  }
  expect(r.island.replicatedHash(), `the replica of ${r.accountId} at control tick ${h.island.tick} (after ${r.enters} islandEnter ${JSON.stringify(r.reasons())} and ${r.operations} operations)`).toBe(h.island.replicatedHash());
  return true;
}

/** The server's hash of every island at every control tick it stands at, taken when the host has done its work of that tick and before any input of it. */
export class ServerHashes {
  readonly at = new Map<string, string>();
  /** Control ticks at which the island held an input queued for a later tick, and no hash was taken (`settled`). */
  unsettled = 0;

  /**
   * `settled`: only at the control ticks at which the island holds NO QUEUED INPUT. The hash of an island is the
   * hash of its encoding, which holds its input queue (island-core: an island sent whole carries what waits in
   * it). Between the journal row of an input stamped ahead and its tick the server's island holds that input and
   * a replica that was told of it otherwise (its own pilot's, kept by the client until its tick; another's, as
   * the control state of that tick) does not hold it IN ITS QUEUE: the two step alike and hash apart, until the
   * tick. A suite whose inputs are stamped ahead compares where nothing waits.
   */
  constructor(rg: HostRig, settled = false) {
    rg.host.taps.push({
      advanced: (islandId) => {
        const h = rg.host.islands.get(islandId);
        if (!h || h.island.tick % 4 !== 0) return;
        if (settled && (h.island as unknown as { queue: readonly unknown[] }).queue.length > 0) this.unsettled++;
        else this.at.set(`${islandId}@${h.island.tick}`, h.island.replicatedHash());
      },
    });
  }

  /** Every control tick the replica stood at holds the server's hash of that island at that tick. Returns how many were compared. */
  compare(r: Replica): number {
    let n = 0;
    for (const [where, hash] of r.hashes ?? []) {
      if (hash === null) continue;
      const server = this.at.get(where);
      // (A control tick the server's island passed on rails is no tick it stood at; the replica lands where it lands.)
      if (server === undefined) continue;
      expect(hash, `the replica of ${r.accountId} at ${where} (islandEnter ${JSON.stringify(r.reasons())}, ${r.operations} operations)`).toBe(server);
      n++;
    }
    return n;
  }
}

/** Up-time in slices of one control tick (30 a second); `each` after every slice. */
export async function flyControlTicks(rg: HostRig, seconds: number, each: (slice: number) => void): Promise<void> {
  const slices = Math.round(seconds * 30);
  for (let k = 0; k < slices; k++) {
    rg.time.advance(k % 3 === 2 ? 34 : 33);
    await rg.host.runAwaited({ upMs: rg.time.upMs() });
    each(k);
  }
}

export async function rigWithMessages(rules: UniverseRules = DEFAULT_UNIVERSE_RULES): Promise<{ rg: HostRig; feed: HostMessages }> {
  // (No shared range: the craft of these flights are entered by value, not launched through a pad of the directory.)
  const rg = await hostRig(rules, { recordOps: true, padDuties: false });
  return { rg, feed: new HostMessages(rg.host) };
}
