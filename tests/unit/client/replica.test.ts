/**
 * `PredictingReplica` ALONE (brief `netcode-client`, the lead's order (i)): no session, no socket, no clock.
 * A TWIN is the server: a real authoritative island of src/sim/island that steps tick by tick, reports its
 * operations, answers the pilot's inputs at the tick it applied them and states its keys. The replica stands
 * `LEAD` ticks ahead of it and is given what a wire would carry, each thing as many server ticks late as the
 * test says (`Twin.later`), or all at once after a stall.
 *
 * What is held: ahead of the server and fed on time the replica is the server's island to the bit and never
 * restores; a late input is re-timed by one restore and replay; the ring's edges (the oldest dense tick, the
 * sparse tail, older than the tail); an operation stamped before the ring's oldest state; another helm's
 * levers and stage command; a checksum that does not agree; a pose nothing explains, inside and beyond the
 * island's bounds; a stall; the island sent again while an own input is unanswered; a command that waits for
 * the server's answer, and one that is refused after it was shown; `islandSlow` as a check.
 */
import { said } from '../../support/said';
import { beforeAll, describe, expect, it } from 'vitest';
import type { IslandOpBody, IslandOpMessage } from '@/core/contracts/net';
import type { IslandKeyMessage, IslandSlowMessage } from '@/core/contracts/wire';
import type { SimEvent } from '@/core/contracts/sim';
import { codecCopier, CORRECTION_SIZES_KEPT, PredictingReplica, RING_STRIDE, stateCopier, type Correction } from '@/client/net/replica';
import { canonicalPoseOp } from '@/net';
import type { AdvanceReport, AppliedOp, InputReceipt, Island, IslandInput, SeatWord } from '@/sim/island';
import { islandSlowOf, slowValuesOf } from '@/universe/messages';
import { stateBodyOf } from '../../net/client/harness/reversalRuns';
import { ownWord, stationsOf } from '../../net/client/harness/stations';
import { controlProfiles } from '@/sim/control/stations';
import { controls, islandAt, loadLibrary, orbiter, PILOT, setup, type Setup } from '../sim-island/helpers';

/** The replica stands this many ticks ahead of the server (150 ms). */
const LEAD = 18;
/** One way of the wire, ticks. */
const WAY = 6;
const OTHER = 'pilot-b';
const f32 = Math.fround;
/** A word of a pilot, with the vessel it is meant for. */
type Word = SeatWord & { vesselId: string };

let s: Setup;
let bodyId = '';

beforeAll(async () => {
  s = setup(await loadLibrary());
  bodyId = stateBodyOf(s.defs.scenarios['qa-entry']!);
});

class Twin {
  readonly server: Island;
  readonly replica: PredictingReplica;
  readonly corrections: Correction[] = [];
  /** Every operation the server reported, as the message a session is sent. */
  readonly sent: IslandOpMessage[] = [];
  /** Changes an operation's message on its way, or drops it (null). */
  tamper: ((m: IslandOpMessage) => IslandOpMessage | null) | null = null;
  /** While the server stands before this tick nothing is delivered in either direction (a stall). */
  stalledUntil = -Infinity;
  /** A key at every second of the server's ticks (a test that counts restores switches them off). */
  autoKeys = true;
  private readonly queue: { at: number; fn: () => void; record?: true }[] = [];
  /** The control ticks of the server whose frame is on its way to the replica (`PredictingReplica.frame`: what a session hears as a delta). */
  private readonly frames: number[] = [];
  private opSeq = 0;
  private inputSeq = 0;

  constructor(two: boolean, alphaStages = 6, debris = false) {
    const body = s.system.body(bodyId);
    const radius = body.radius + 400_000;
    this.server = islandAt(s, bodyId);
    // (A piece nobody flies, first in the member list: when it goes, the slots of the others move down.)
    if (debris) this.server.add(orbiter(s.defs, 'aaa', 7, body.mu, radius, { x: 0, y: -60, z: 0 }));
    this.server.add(orbiter(s.defs, 'alpha', alphaStages, body.mu, radius), { pilot: PILOT, attended: true });
    if (two) this.server.add(orbiter(s.defs, 'bravo', 6, body.mu, radius, { x: 0, y: 60, z: 0 }), { pilot: OTHER, attended: true });
    this.server.refreshMargins();
    this.server.recordOps = true;
    // The pilot's thrusters push from the start: the island is integrated, so the ring holds every tick.
    this.serverInput({ kind: 'command', vesselId: 'alpha', command: { kind: 'rcs', on: true } }, this.server.tick);
    this.serverInput({ kind: 'controls', vesselId: 'alpha', controls: controls({ translate: { x: 0.3, y: 0, z: 0 } }), sasHold: null }, this.server.tick);
    // (On the server's schedule, as a session's replica is: the Twin sends the run of every step it makes, request contact-docking-6.)
    this.replica = new PredictingReplica(s.deps, PILOT, { ringTicks: 120, tailTicks: 720, ringStride: STRIDE, copier: COPIER === 'codec' ? codecCopier : stateCopier, followSchedule: true });
    this.enter();
    this.advance();
  }

  /** The island as the server has it now (`islandEnter`). */
  enter(): Correction | null {
    return this.replica.enter({ island: 1, islandId: 'i-1', epoch: 1, tick: this.server.tick }, this.server.encode());
  }

  /** `fn` runs when the server has made `ticks` more steps (and no stall holds it back). */
  later(ticks: number, fn: () => void): void {
    this.queue.push({ at: this.server.tick + ticks, fn });
  }

  private deliver(): void {
    if (this.server.tick < this.stalledUntil) return;
    for (;;) {
      const i = this.queue.findIndex((x) => x.at <= this.server.tick);
      if (i < 0) break;
      this.queue.splice(i, 1)[0]!.fn();
    }
    // (The frames of the control ticks that are one way old, behind everything that was due before them.)
    while (this.frames.length > 0 && this.frames[0]! + WAY <= this.server.tick) this.replica.frame(this.frames.shift()!);
  }

  private report(r: AdvanceReport): void {
    for (const op of r.ops) this.sendOp(op);
    // (The server's schedule, as every stream of protocol 9 carries it: the run of the step, behind its operations.)
    if (r.stepped) {
      const record: IslandOpMessage = { type: 'islandOp', island: 1, epoch: 1, tick: r.stepped.first + r.stepped.count, seq: ++this.opSeq, vesselId: '', body: { op: 'stepped', first: r.stepped.first, count: r.stepped.count }, checksum: null };
      // (In the stream's order with the operations and the keys; marked, because it never stops coming: "everything delivered" is of the rest.)
      this.queue.push({ at: this.server.tick + WAY, fn: () => this.replica.op(record), record: true });
    }
    for (const event of r.events) {
      if (event.type !== 'stageFired' && event.type !== 'legsToggled') continue;
      const tick = this.server.tick;
      this.later(WAY, () => this.replica.commandEvent(tick, event));
    }
  }

  sendOp(op: AppliedOp): void {
    let m: IslandOpMessage | null = { type: 'islandOp', island: 1, epoch: 1, tick: op.tick, seq: ++this.opSeq, vesselId: op.vesselId, body: op.body as IslandOpBody, checksum: op.checksum };
    if (this.tamper) m = this.tamper(m);
    if (!m) return;
    const message = m;
    this.sent.push(message);
    this.later(WAY, () => this.replica.op(message));
  }

  /** An input reaches the server: applied at its stamp when the server has not passed it, else at once. */
  serverInput(input: Word, stamp: number, accountId = PILOT): InputReceipt {
    const receipt = this.server.applyInput(said({ ...input, tick: stamp, accountId, seq: ++this.inputSeq }));
    if (receipt.report) this.report(receipt.report);
    return receipt;
  }

  /** The server steps `n` ticks; after each, whatever is due is delivered and the replica is brought `LEAD` ahead. */
  run(n: number): void {
    for (let i = 0; i < n; i++) {
      this.report(this.server.step());
      if (this.autoKeys && this.server.tick % 120 === 0) this.sendKey();
      // (A frame of the server at every control tick, as a session hears a delta: behind the operations of the ticks up to it.)
      if (this.server.tick % 4 === 0) this.frames.push(this.server.tick);
      this.deliver();
      this.advance();
    }
  }

  advance(): Correction | null {
    const c = this.replica.advance(this.server.tick + LEAD);
    if (c) this.corrections.push(c);
    return c;
  }

  /** The server steps `n` ticks and reports them; nothing is delivered and the replica is not advanced (it stands where it stands). */
  serverSteps(n: number): void {
    for (let i = 0; i < n; i++) this.report(this.server.step());
  }

  /** Whatever is due is delivered now (a stall's end). */
  flush(): void {
    this.deliver();
  }

  key(): IslandKeyMessage {
    const vessels = this.server.members
      .filter((m) => m.mode === 'integrated')
      .map((m) => {
        const v = m.vessel;
        return { slot: m.slot, pos: { ...v.r }, vel: { ...v.v }, att: { x: f32(v.q.x), y: f32(v.q.y), z: f32(v.q.z), w: f32(v.q.w) }, rate: { x: f32(v.w.x), y: f32(v.w.y), z: f32(v.w.z) }, frame: null, acc: null, stations: stationsOf(v, controlProfiles(s.defs), true) };
      });
    return { type: 'islandKey', island: 1, tick: this.server.tick, vessels };
  }

  sendKey(): void {
    const key = this.key();
    this.later(WAY, () => this.replica.key(key));
  }

  /** The pilot gives an input NOW: into the replica, `up` ticks to the server, the answer `WAY` ticks back. */
  give(id: string, input: Word, up = WAY): number {
    const stamp = this.replica.ownInput(id, ownWord(this.replica.island!, PILOT, input))!;
    this.later(up, () => {
      // (The route, as the universe names it: at once when its island stands at the stamp or past it, else queued.)
      const atOnce = this.server.tick >= stamp;
      const applied = this.serverInput(input, stamp).appliedTick;
      this.later(WAY, () => this.replica.confirm(id, atOnce ? applied : null, atOnce));
    });
    return stamp;
  }

  lever(id: string, x: number, up = WAY): number {
    return this.give(id, { kind: 'controls', vesselId: 'alpha', controls: controls({ translate: { x, y: 0, z: 0 } }), sasHold: null }, up);
  }

  /** The server moves the member `id` by `dx` metres with a pose operation of its own; returns the operation as it reported it. */
  nudge(id: string, dx: number): AppliedOp {
    const m = this.server.member(id)!;
    const v = m.vessel;
    const body = canonicalPoseOp({ op: 'pose', slot: m.slot, r: { x: v.r.x + dx, y: v.r.y, z: v.r.z }, v: { ...v.v }, q: { ...v.q }, w: { ...v.w } });
    return { tick: this.server.tick, vesselId: id, body, checksum: this.server.applyOp(body) };
  }

  /** Both stand at one control tick with nothing on the wire: the server is brought to the replica's tick and the replica is the server's island to the bit. */
  expectTheServersIsland(): void {
    this.run(2 * WAY);
    const waiting = (): number => this.queue.filter((x) => x.record !== true).length;
    for (let i = 0; i < 400 && (waiting() > 0 || (this.server.tick + LEAD) % 4 !== 0); i++) this.run(1);
    expect(waiting(), 'everything was delivered').toBe(0);
    const at = this.replica.tick;
    // (Each step reported as the stream would: its run goes onto the wire, or the replica later reads those ticks as rails.)
    while (this.server.tick < at) this.report(this.server.step());
    expect(this.replica.needsResync).toBeNull();
    expect(this.replica.island!.members.map((m) => m.vessel.id)).toEqual(this.server.members.map((m) => m.vessel.id));
    expect(this.replica.island!.hash()).toBe(this.server.hash());
  }
}

/**
 * How many ticks apart the states of the ring are while the island is integrated: every test below runs with
 * a state at every tick (as the replica was built) and with one at every control tick (`RING_STRIDE`, what a
 * session runs). A restore then goes back to the state before the tick it is for: up to `STRIDE - 1` ticks more.
 */
let STRIDE = 1;

/**
 * How the ring copies the island: the island's state copy (`stateCopier`: what a replica runs on) and the
 * codec's (`codecCopier`: the proof's). EVERY CASE BELOW RUNS ON BOTH, and on both the replica is the server's
 * island to the bit: the state copy moves nothing.
 */
let COPIER: 'state' | 'codec' = 'state';

/** A restore for a tick `exact` ticks back went that far, or to the state of the ring before it. */
function expectDepth(deepest: number, exact: number): void {
  expect(deepest).toBeGreaterThanOrEqual(exact);
  expect(deepest).toBeLessThanOrEqual(exact + STRIDE - 1);
}

describe.each([
  [1, 'state'],
  [RING_STRIDE, 'state'],
  [1, 'codec'],
  [RING_STRIDE, 'codec'],
] as const)('PredictingReplica alone: ahead of a twin island that is the server (a state of the ring every %i ticks, the %s copier)', (stride, copier) => {
  beforeAll(() => {
    STRIDE = stride;
    COPIER = copier;
  });

  it('fed on time it never restores: its own levers at their stamps, keys within tolerance, and the island is the server to the bit', () => {
    const t = new Twin(false);
    for (let k = 0; k < 12; k++) {
      t.lever(`i${k}`, k % 2 ? 0.6 : -0.4);
      t.run(20);
    }
    expect(t.replica.tick).toBe(t.server.tick + LEAD);
    expect(t.replica.stats.rollbacks).toBe(0);
    expect(t.replica.stats.retimed).toBe(0);
    expect(t.replica.stats.poseCorrections).toBe(0);
    expect(t.corrections).toEqual([]);
    expect(t.replica.unconfirmed).toBe(0);
    expect(t.replica.heldKey).not.toBeNull();
    t.expectTheServersIsland();
  });

  it('RESTORE AND REPLAY: a lever that reached the server late is moved to the tick the server applied it at, by one restore, and what was drawn is handed out as a correction', () => {
    const t = new Twin(false);
    t.run(40);
    const stoodAt = t.replica.tick;
    const stamp = t.lever('late', 1, LEAD + 9);
    expect(stamp).toBe(stoodAt + 1);
    t.run(LEAD + 9 + WAY - 1);
    expect(t.corrections).toEqual([]);
    t.run(1);
    expect(t.corrections.length).toBe(1);
    const c = t.corrections[0]!;
    expect(c.causes).toEqual(['retime']);
    expect(c.fromTick).toBe(stoodAt);
    expect(c.vesselId).toBe('alpha');
    // Eight ticks of a push more were drawn than happened: the craft was drawn ahead of where it is.
    expect(c.size).toBeGreaterThan(1e-5);
    expect(c.size).toBeLessThan(0.01);
    expect(c.offsets.get('alpha')).toBeDefined();
    expect(t.replica.stats.retimed).toBe(1);
    expect(t.replica.stats.rollbacks).toBe(1);
    expectDepth(t.replica.stats.deepest, t.replica.tick - 1 - stoodAt);
    t.expectTheServersIsland();
  });

  it("THE RING'S EDGES: every tick for a second, one in eight behind it, nothing older; an operation is reached at the oldest dense tick, in the tail, and not before the ring", () => {
    const t = new Twin(false);
    t.run(1000);
    const ticks = t.replica.ringTicks();
    const now = t.replica.tick;
    // (The dense second: every tick of the grid of `STRIDE`, the newest one the last the replica stood at on it.)
    expect(ticks[ticks.length - 1]).toBe(now - (now % STRIDE));
    expect(ticks.filter((x) => x >= now - 120).length).toBe(Math.floor(now / STRIDE) - Math.ceil((now - 120) / STRIDE) + 1);
    const tail = ticks.filter((x) => x < now - 120);
    expect(tail[0]!).toBeGreaterThanOrEqual(now - 720 - 8);
    expect(tail[0]!).toBeLessThanOrEqual(now - 720);
    for (let i = 1; i < tail.length; i++) expect(tail[i]! - tail[i - 1]!).toBeLessThanOrEqual(8);
    expect(tail.length).toBeLessThanOrEqual(600 / 8 + 2);

    // An operation of the server stamped K, heard of when the replica stands at K + `behind`. (No key meanwhile:
    // a key that came before the operation would take the pose first, by a restore of its own.)
    t.autoKeys = false;
    const heardLate = (behind: number, dx: number): Correction | null => {
      const op = t.nudge('alpha', dx);
      const before = t.corrections.length;
      const m: IslandOpMessage = { type: 'islandOp', island: 1, epoch: 1, tick: op.tick, seq: 1000 + behind, vesselId: op.vesselId, body: op.body as IslandOpBody, checksum: op.checksum };
      t.later(behind - LEAD + 1, () => t.replica.op(m));
      t.run(behind - LEAD + 1);
      return t.corrections[before] ?? null;
    };

    // The oldest tick the ring holds densely: restored exactly there.
    let rollbacks = t.replica.stats.rollbacks;
    const dense = heardLate(120, 0.5);
    expect(t.replica.stats.rollbacks).toBe(rollbacks + 1);
    // (At the edge of the dense second: with a state at every tick exactly there; on the control ticks' grid the tick
    // may lie between two states, and the one before it is already the tail's: at most a tail stride older.)
    if (STRIDE === 1) expect(t.replica.stats.deepest).toBe(120);
    else {
      expect(t.replica.stats.deepest).toBeGreaterThanOrEqual(120);
      expect(t.replica.stats.deepest).toBeLessThan(120 + 8);
    }
    expect(dense!.causes).toEqual(['op']);
    expect(dense!.size).toBeGreaterThan(0.49);
    expect(dense!.size).toBeLessThan(0.51);
    t.expectTheServersIsland();

    // In the tail: restored at the newest state at or before it (at most a stride older) and replayed through it.
    rollbacks = t.replica.stats.rollbacks;
    const sparse = heardLate(400, -0.25);
    expect(t.replica.stats.rollbacks).toBe(rollbacks + 1);
    expect(t.replica.stats.deepest).toBeGreaterThanOrEqual(400);
    expect(t.replica.stats.deepest).toBeLessThan(408);
    expect(sparse!.size).toBeGreaterThan(0.24);
    expect(sparse!.size).toBeLessThan(0.26);
    t.expectTheServersIsland();

    // AN OPERATION BEFORE THE RING'S OLDEST STATE: nothing is restored, the island is asked for, and the island sent again mends it.
    rollbacks = t.replica.stats.rollbacks;
    expect(heardLate(760, 0.75)).toBeNull();
    expect(t.replica.stats.rollbacks).toBe(rollbacks);
    expect(t.replica.stats.resyncs).toBe(1);
    expect(t.replica.needsResync).toMatch(/older than the replica's ring/);
    const stood = t.replica.tick;
    const entered = t.enter();
    expect(t.replica.needsResync).toBeNull();
    expect(t.replica.tick).toBe(stood);
    expect(entered!.causes).toEqual(['enter']);
    expect(entered!.size).toBeGreaterThan(0.74);
    expect(entered!.size).toBeLessThan(0.76);
    expect(t.replica.stats.enters).toBe(2);
    t.expectTheServersIsland();

    // AN OPERATION STAMPED BEFORE THE ISLAND THAT WAS SENT, ARRIVING AFTER IT, IS IN THAT ISLAND (builder 7): it is
    // left out, and the island is not asked for a second time (an outcome that waited under the downstream
    // budget while the island was sent again: two of the three resyncs of a staging break-up were these).
    const stale = t.nudge('alpha', 0.3);
    t.run(8);
    t.enter();
    t.expectTheServersIsland();
    const resyncs = t.replica.stats.resyncs;
    rollbacks = t.replica.stats.rollbacks;
    t.replica.op({ type: 'islandOp', island: 1, epoch: 1, tick: stale.tick, seq: 5000, vesselId: stale.vesselId, body: stale.body as IslandOpBody, checksum: stale.checksum });
    t.run(8);
    expect(t.replica.needsResync).toBeNull();
    expect(t.replica.stats.resyncs).toBe(resyncs);
    expect(t.replica.stats.rollbacks).toBe(rollbacks);
    expect(t.replica.stats.opsBeforeEnter).toBe(1);
    t.expectTheServersIsland();
  }, 60_000);

  it("ANOTHER HELM: its levers come as a control state of a tick the replica has left, its stage command as the island's event; the timed separation is the replica's own and the server's copy of it needs no restore", () => {
    const t = new Twin(true);
    t.run(30);
    // Bravo's pilot switches the thrusters on and pushes: the watcher hears of it a wire later.
    const push = (x: number): void => {
      const at = t.server.tick;
      t.serverInput({ kind: 'command', vesselId: 'bravo', command: { kind: 'rcs', on: true } }, at, OTHER);
      t.serverInput({ kind: 'controls', vesselId: 'bravo', controls: controls({ translate: { x, y: 0, z: 0 } }), sasHold: null }, at, OTHER);
      const m = t.server.member('bravo')!;
      const state = stationsOf(m.vessel, controlProfiles(s.defs));
      const slot = m.slot;
      t.later(WAY, () => t.replica.controlState(at, slot, state));
    };
    push(1);
    t.run(WAY + 1);
    expect(t.corrections.length).toBe(1);
    expect(t.corrections[0]!.causes).toEqual(['controls']);
    expect(t.corrections[0]!.vesselId).toBe('bravo');
    expectDepth(t.replica.stats.deepest, LEAD + WAY - 1);
    // The same state reported again (every delta carries it) is no news.
    const rollbacks = t.replica.stats.rollbacks;
    const m = t.server.member('bravo')!;
    t.replica.controlState(t.server.tick, m.slot, stationsOf(m.vessel, controlProfiles(s.defs)));
    t.run(1);
    expect(t.replica.stats.rollbacks).toBe(rollbacks);
    t.run(60);
    push(0);
    t.run(40);
    t.expectTheServersIsland();

    // The stage command: the event tells of it, the replica gives the helm the command at that tick, and its own island makes the separation when the timer runs out.
    const staged = t.serverInput({ kind: 'command', vesselId: 'bravo', command: { kind: 'stage' } }, t.server.tick, OTHER);
    expect(staged.report!.events.map((e: SimEvent) => e.type)).toContain('stageFired');
    t.run(200);
    expect(t.sent.filter((x) => x.body.op === 'split').length).toBe(1);
    expect(t.replica.stats.ownOpsConfirmed).toBe(1);
    // One restore for the event, none for the split. (The next key reports the helm's state as the stage left it:
    // another state than the last reported, though the replica holds it already, and one restore that moves nothing.)
    expect(t.replica.stats.rollbackCauses).toEqual({ controls: 3, event: 1 });
    expect(t.corrections.length).toBe(2);
    expect(t.replica.island!.members.length).toBe(3);
    t.expectTheServersIsland();
  });

  it("A FRAME MADE BEFORE AN OPERATION OF ITS OWN TICK is read against the member list of before it: the host takes a piece out of the island at the tick the last key was made at, and the key's slots are not the island's any more", () => {
    const t = new Twin(true, 6, true);
    t.autoKeys = false;
    t.run(30);
    expect(t.replica.island!.members.map((m) => m.vessel.id)).toEqual(['aaa', 'alpha', 'bravo']);
    // The key first (it states alpha at slot 1), then the operation of the same tick: alpha is at slot 0 from here.
    t.sendKey();
    const piece = t.server.member('aaa')!;
    const body: IslandOpBody = { op: 'remove', slot: piece.slot, reason: 'left' };
    t.sendOp({ tick: t.server.tick, vesselId: 'aaa', body, checksum: t.server.applyOp(body) });
    t.run(WAY + 2);
    expect(t.replica.island!.members.map((m) => m.vessel.id)).toEqual(['alpha', 'bravo']);
    // Alpha's pose was compared with alpha (read at slot 1 of the list after the operation it would be bravo's, 60 m away: a pose "correction" that moves another craft).
    expect(t.replica.stats.rollbackCauses['op']).toBe(1);
    expect(t.replica.stats.rollbackCauses['pose']).toBeUndefined();
    expect(t.replica.stats.poseCorrections).toBe(0);
    expect(t.corrections).toEqual([]);
    expect(t.replica.needsResync).toBeNull();
    // A key made AFTER the operation is read against the list after it.
    t.sendKey();
    t.run(WAY + 2);
    expect(t.replica.stats.poseCorrections).toBe(0);
    t.expectTheServersIsland();
  });

  it('A CHECKSUM THAT DOES NOT AGREE asks for the island: the parts and the craft at every stamp; the mass at a control tick on a vessel no other pilot steers', () => {
    // The server destroys one part of a member; `change` is what the wire does to the checksum.
    const destroyed = (two: boolean, vesselId: string, control: boolean, change: (c: NonNullable<IslandOpMessage['checksum']>) => NonNullable<IslandOpMessage['checksum']>): Twin => {
      const t = new Twin(two);
      t.run(30);
      while ((t.server.tick % 4 === 0) !== control) t.run(1);
      const m = t.server.member(vesselId)!;
      const body: IslandOpBody = { op: 'destroy', slot: m.slot, parts: [m.vessel.parts.length - 1], cause: 'overstress' };
      const checksum = t.server.applyOp(body)!;
      t.tamper = (x) => ({ ...x, checksum: change(x.checksum!) });
      t.sendOp({ tick: t.server.tick, vesselId, body, checksum });
      t.tamper = null;
      t.run(WAY + 2);
      return t;
    };
    // As the server stated it: applied by a restore, and the replica is the server.
    const good = destroyed(false, 'alpha', true, (c) => c);
    expect(good.replica.stats.checksumMismatches).toBe(0);
    expect(good.replica.stats.rollbacks).toBe(1);
    good.expectTheServersIsland();
    // Another count of parts, at any tick.
    for (const control of [true, false]) {
      const parts = destroyed(false, 'alpha', control, (c) => ({ ...c, partCount: c.partCount + 1 }));
      expect(parts.replica.stats.checksumMismatches).toBe(1);
      expect(parts.replica.needsResync).toMatch(/^checksum: after "destroy" on "alpha"/);
    }
    const crafts = destroyed(false, 'alpha', false, (c) => ({ ...c, craftHash: c.craftHash ^ 1 }));
    expect(crafts.replica.needsResync).toMatch(/^checksum/);
    // Another mass: at a control tick on the pilot's own vessel it is a mismatch; between two control ticks, and on a vessel another pilot steers, it is not compared.
    const heavier = (c: NonNullable<IslandOpMessage['checksum']>): NonNullable<IslandOpMessage['checksum']> => ({ ...c, massKg: c.massKg * (1 + 1e-6) });
    expect(destroyed(false, 'alpha', true, heavier).replica.needsResync).toMatch(/^checksum/);
    expect(destroyed(false, 'alpha', false, heavier).replica.needsResync).toBeNull();
    expect(destroyed(true, 'bravo', true, heavier).replica.needsResync).toBeNull();
    // The island sent again is the answer.
    const t = destroyed(false, 'alpha', true, heavier);
    t.enter();
    t.expectTheServersIsland();
  });

  it('A POSE NOTHING ELSE EXPLAINS is taken from the key: within the bounds by a pose correction at its tick, beyond them by asking for the island, and not while an own input is unanswered', () => {
    const t = new Twin(false);
    t.run(30);
    // The server's craft is 3 mm from where the replica holds it and nothing was said (a fault of either side).
    t.nudge('alpha', 0.003);
    t.sendKey();
    t.run(WAY + 1);
    expect(t.replica.stats.poseCorrections).toBe(1);
    expect(t.corrections.length).toBe(1);
    expect(t.corrections[0]!.causes).toEqual(['pose']);
    expect(t.corrections[0]!.size).toBeGreaterThan(0.0029);
    expect(t.corrections[0]!.size).toBeLessThan(0.0031);
    // (The attitude of a pose is the key's float32: the island is the server's within what that moves, no longer to the bit.)
    t.run(100);
    const at = t.replica.tick;
    const mine = { ...t.replica.island!.stateOf('alpha')!.r };
    while (t.server.tick < at) t.server.step();
    const theirs = t.server.stateOf('alpha')!.r;
    expect(Math.hypot(mine.x - theirs.x, mine.y - theirs.y, mine.z - theirs.z)).toBeLessThan(1e-6);

    // Beyond the island's bounds (100 m) a pose cannot be applied: the island is asked for.
    // (The server's own island has the same bound: it is moved in two steps.)
    const far = new Twin(false);
    far.run(30);
    far.nudge('alpha', 80);
    far.nudge('alpha', 80);
    far.sendKey();
    far.run(WAY + 1);
    expect(far.replica.stats.poseCorrections).toBe(0);
    expect(far.replica.needsResync).toMatch(/correction bounds/);

    // While the server has not answered an input of the pilot's, that input explains it: the answer's replay will mend it.
    const waiting = new Twin(false);
    waiting.run(30);
    waiting.replica.ownInput('unanswered', ownWord(waiting.replica.island!, PILOT, { kind: 'controls', controls: controls({ translate: { x: 1, y: 0, z: 0 } }), sasHold: null }));
    // (The key must be of a tick at or after the one the input was given at: the replica stands LEAD ahead of the server.)
    waiting.run(LEAD + 4);
    waiting.nudge('alpha', 80);
    waiting.nudge('alpha', 80);
    waiting.sendKey();
    waiting.run(WAY + 1);
    expect(waiting.replica.stats.posesBeyondBounds).toBe(1);
    expect(waiting.replica.needsResync).toBeNull();
  });

  it('A STALL: five lever changes given while nothing passes arrive at once; three were late, one met its stamp, one was early; the replica takes the route the server took for each and is the server again', () => {
    const t = new Twin(false);
    t.run(40);
    const stall = 48;
    const until = t.server.tick + stall;
    t.stalledUntil = until;
    const given: number[] = [];
    for (let k = 0; k < stall; k++) {
      if ([0, 8, 16, 29, 40].includes(k)) given.push(t.lever(`s${k}`, k % 16 === 0 ? 0.9 : -0.7, 0));
      t.run(1);
    }
    // (Given at the server's ticks S the stamps are S + LEAD + 1: the first three are older than the tick the stall ended at, the fourth is that tick, the fifth is after it.)
    expect(given.map((x) => Math.sign(x - until))).toEqual([-1, -1, -1, 0, 1]);
    expect(t.replica.unconfirmed).toBe(5);
    // A key of a tick inside the stall came through with the burst, BEFORE the answers: the server's craft had
    // none of the levers there, and the replica takes its pose (a correction that the answers then explain).
    expect(t.corrections.map((c) => c.causes)).toEqual([['pose']]);
    expect(t.replica.stats.poseCorrections).toBe(1);
    t.run(WAY + 1);
    expect(t.replica.unconfirmed).toBe(0);
    expect(t.replica.stats.retimed).toBe(3);
    expect(t.corrections.map((c) => c.causes)).toEqual([['pose'], ['retime']]);
    // The whole stall and the way back are replayed: inside the dense second.
    expectDepth(t.replica.stats.deepest, stall + WAY - 1);
    // With every lever where the server applied it the key's pose is the replica's own again: no float32 attitude
    // is left behind, and the island is the server's to the bit.
    t.expectTheServersIsland();
  });

  it('THE ROUTE AT THE STAMP (request universe-directory-17 item 2 as built): a lever that reaches the server as its island stands AT the stamp is applied at once; the answer names that route at the stamp tick, the replica takes it (rerouted, not re-timed) and is the server again', () => {
    const t = new Twin(false);
    t.run(40);
    // (Stamped LEAD + 1 after the server's tick now: it arrives when the server stands exactly there.)
    const stamp = t.lever('at-stamp', -0.8, LEAD + 1);
    let stoodAt = -1;
    t.later(LEAD + 1, () => (stoodAt = t.server.tick));
    t.run(LEAD + 1);
    expect(stoodAt).toBe(stamp);
    expect(t.replica.unconfirmed).toBe(1);
    t.run(WAY + 2);
    expect(t.replica.unconfirmed).toBe(0);
    // The same tick by the other route: no re-time, one change of route, and one restore for it.
    expect(t.replica.stats.retimed).toBe(0);
    expect(t.replica.stats.rerouted).toBe(1);
    expect(t.replica.stats.rollbackCauses['route']).toBe(1);
    t.run(30);
    // One that is queued (it arrives before its stamp) is answered "stamped" and changes nothing.
    t.lever('queued', 0.4, 2);
    t.run(LEAD + WAY + 4);
    expect(t.replica.stats.rerouted).toBe(1);
    expect(t.replica.stats.retimed).toBe(0);
    t.expectTheServersIsland();
  });

  it('THE ISLAND SENT AGAIN while an own input is unanswered: the input is applied on top of it (queued for its stamp, or at once where the island has passed it) and the replica stands where it stood', () => {
    for (const lostFor of [10, 40]) {
      const t = new Twin(false);
      t.run(30);
      // The lever never reached the server (its socket was lost); the session layer sends it again after the resume.
      const input: Word = { kind: 'controls', vesselId: 'alpha', controls: controls({ translate: { x: -1, y: 0, z: 0 } }), sasHold: null };
      const stamp = t.replica.ownInput('lost', ownWord(t.replica.island!, PILOT, input))!;
      t.run(lostFor);
      const stood = t.replica.tick;
      const c = t.enter();
      expect(t.replica.tick).toBe(stood);
      expect(t.replica.unconfirmed).toBe(1);
      // (Nothing was drawn wrong yet: the replica had the input in both islands at the same tick, or a few ticks apart.)
      if (stamp > t.server.tick) expect(c).toBeNull();
      t.later(WAY, () => {
        const atOnce = t.server.tick >= stamp;
        const applied = t.serverInput(input, stamp).appliedTick;
        t.later(WAY, () => t.replica.confirm('lost', atOnce ? applied : null, atOnce));
      });
      t.run(2 * WAY + 2);
      expect(t.replica.unconfirmed).toBe(0);
      expect(t.replica.stats.retimed).toBe(lostFor === 10 ? 0 : 1);
      t.expectTheServersIsland();
    }
  });

  it("A COMMAND THAT WAITS for the server's answer is applied where the answer says; one that was shown and is refused is taken back", () => {
    const t = new Twin(false);
    t.run(30);
    const stage: Word = { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } };
    const nextStage = (): number => {
      const v = t.replica.island!.member('alpha')!.vessel;
      return v.crafts[v.helm.craft]!.nextStage;
    };
    const first = nextStage();
    const stamp = t.replica.ownPending('stage', ownWord(t.replica.island!, PILOT, stage))!;
    t.later(LEAD + 4, () => {
      const applied = t.serverInput(stage, stamp).appliedTick;
      t.later(WAY, () => t.replica.confirm('stage', applied === stamp ? null : applied));
    });
    t.run(LEAD + 4 + WAY - 1);
    // Not shown before the answer.
    expect(nextStage()).toBe(first);
    expect(t.replica.outcomeOf('stage')).toBeNull();
    // (The answer, and the server's frame of the tick it names: a control tick's worth behind it at most.)
    t.run(2 + 4);
    expect(nextStage()).toBe(first + 1);
    expect(t.replica.outcomeOf('stage')).toBe(true);
    // (A pending command is no re-time: it was never shown at another tick.)
    expect(t.replica.stats.retimed).toBe(0);
    t.run(200);
    expect(t.replica.island!.members.length).toBe(2);
    expect(t.replica.stats.ownOpsConfirmed).toBe(1);
    t.expectTheServersIsland();

    // The lights, shown at once; the server refuses the command.
    const lights = (): boolean => t.replica.island!.member('alpha')!.vessel.lightsOn;
    expect(lights()).toBe(false);
    t.replica.ownInput('lights', ownWord(t.replica.island!, PILOT, { kind: 'command', command: { kind: 'lights' } }));
    t.run(4);
    expect(lights()).toBe(true);
    expect(t.replica.outcomeOf('lights')).toBe(true);
    expect(t.replica.refuse('lights')).toBe(true);
    t.run(1);
    expect(lights()).toBe(false);
    expect(t.replica.unconfirmed).toBe(0);
    t.expectTheServersIsland();
  });

  /**
   * FOUND BY THE THOUSAND SEEDS ON 039f659d (seed 807, a staging run behind a stalled link): the server answers a
   * command stamped ahead of its island WHEN IT IS QUEUED. The pilot's stage was answered for tick ..957; at
   * ..952 a collision destroyed the capsule of her craft, and the `destroy` reached the client 67 ms after the
   * answer. The replica executed the stage at ..957 on the craft as it knew it (four parts where the server had
   * three), and four frames drew pieces parted that then rejoined. THE RULE: a command that is not shown before
   * the server is shown when THE SERVER'S FRAME OF ITS TICK is in; the operations of the ticks up to it stand
   * before that frame in the stream.
   */
  it("A COMMAND THE SERVER ANSWERED WAITS FOR THE SERVER'S FRAME OF ITS TICK: the answer is given when the command is queued; an operation of an earlier tick that is still on its way is in before the command is executed, and nothing of the command is shown on a craft the server had changed", () => {
    const t = new Twin(false);
    t.run(30);
    const stage: Word = { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } };
    const craft = (island: Island): { nextStage: number; parts: number; members: number } => {
      const v = island.member('alpha')!.vessel;
      return { nextStage: v.crafts[v.helm.craft]!.nextStage, parts: v.parts.length, members: island.members.length };
    };
    const before = craft(t.replica.island!);
    const stamp = t.replica.ownPending('stage', ownWord(t.replica.island!, PILOT, stage))!;
    expect(stamp).toBe(t.server.tick + LEAD + 1);
    // The command reaches the server while its island stands before the stamp: queued, and answered at once.
    t.run(2);
    expect(t.server.tick).toBeLessThan(stamp);
    t.serverInput(stage, stamp);
    t.run(WAY);
    t.replica.confirm('stage', null);
    expect(t.replica.answeredWaiting).toBe(true);
    // FROM HERE THE LINK STALLS. Two ticks before the stamp the server's island destroys a part of the craft.
    t.stalledUntil = stamp + 60;
    t.run(stamp - 2 - t.server.tick);
    const m = t.server.member('alpha')!;
    const body: AppliedOp['body'] = { op: 'destroy', slot: m.slot, parts: [m.vessel.parts.length - 1], cause: 'collision' };
    t.sendOp({ tick: t.server.tick, vesselId: 'alpha', body, checksum: t.server.applyOp(body) });
    expect(craft(t.server).parts).toBe(before.parts - 1);
    // The server's island comes to the stamp and stages what is left; the replica stands a lead past it.
    t.run(2 + 24);
    const served = craft(t.server);
    expect(served.nextStage).toBe(before.nextStage + 1);
    expect(t.replica.tick).toBeGreaterThan(stamp + 24);
    // NOTHING OF THE COMMAND IS SHOWN: the craft is drawn as it was, whole and unstaged.
    expect(craft(t.replica.island!)).toEqual(before);
    expect(t.replica.outcomeOf('stage')).toBeNull();
    expect(t.replica.answeredWaiting).toBe(true);
    expect(t.replica.stats.answersHeld).toBe(1);
    // THE STALL ENDS: the `destroy` of the earlier tick, then the server's frame of the stamp. The stage is made on the
    // craft the server staged, and the replica is the server's island.
    t.run(stamp + 60 - t.server.tick + 2 * WAY);
    expect(t.replica.answeredWaiting).toBe(false);
    expect(t.replica.outcomeOf('stage')).toBe(true);
    expect(craft(t.replica.island!).nextStage).toBe(served.nextStage);
    expect(t.replica.stats.answersGivenUp).toBe(0);
    expect(t.replica.stats.checksumMismatches).toBe(0);
    t.expectTheServersIsland();

    // THE CALLER GIVES THE WAIT UP (a link that went: no frame comes): the command is shown where its answer said.
    const lamp: Word = { kind: 'command', vesselId: 'alpha', command: { kind: 'lights' } };
    const lights = (): boolean => t.replica.island!.member('alpha')!.vessel.lightsOn;
    const was = lights();
    const at = t.replica.ownPending('lights', ownWord(t.replica.island!, PILOT, lamp))!;
    t.run(2);
    t.serverInput(lamp, at);
    t.stalledUntil = at + 400;
    t.replica.confirm('lights', null);
    t.run(at + 30 - t.server.tick);
    expect(lights()).toBe(was);
    t.replica.showAnswered();
    t.run(1);
    expect(lights()).toBe(!was);
    expect(t.replica.stats.answersGivenUp).toBe(1);
    t.stalledUntil = -Infinity;
    t.expectTheServersIsland();
  });

  it('`islandSlow` IS A CHECK, NEVER A WRITE: the levels of the server at a tick agree with the replica at that tick; levels that differ in two messages in a row ask for the island', () => {
    const t = new Twin(false);
    // (Past the twin's first key, which is of a multiple of the stride: the ring's grid is the grid of the server's frames from there on.)
    t.run(180);
    const slow = (change: (m: IslandSlowMessage) => IslandSlowMessage = (m) => m): void => {
      // (The server states its levels on the grid of its frames, where the ring holds a state at either stride.)
      while (t.server.tick % RING_STRIDE !== 0) t.run(1);
      const sent = islandSlowOf('i-1', t.server.tick, slowValuesOf(t.server));
      const m = change({ ...sent, vessels: sent.vessels.map((v) => ({ ...v, fields: null })) });
      t.later(WAY, () => t.replica.slow({ ...m, island: 1 }));
      t.run(WAY + 1);
    };
    slow();
    expect(t.replica.stats.slowChecked).toBe(1);
    expect(t.replica.stats.slowDiffered).toBe(0);
    expect(t.replica.stats.rollbacks).toBe(0);
    // A tank the server holds a thousandth emptier than the replica does.
    const emptier = (m: IslandSlowMessage): IslandSlowMessage => ({ ...m, vessels: m.vessels.map((v) => ({ ...v, resources: v.resources.map((r, i) => (i === 0 ? { ...r, fraction: Math.max(0, r.fraction - 0.001) } : r)) })) });
    slow(emptier);
    expect(t.replica.stats.slowChecked).toBe(2);
    expect(t.replica.stats.slowDiffered).toBe(1);
    expect(t.replica.needsResync).toBeNull();
    // (Nothing was written into the replica.)
    expect(t.replica.stats.rollbacks).toBe(0);
    // Agreement again clears the suspicion; twice in a row is a replica that is not the server.
    slow();
    slow(emptier);
    expect(t.replica.needsResync).toBeNull();
    slow(emptier);
    expect(t.replica.needsResync).toMatch(/^slow:/);
    expect(t.replica.stats.slowResyncs).toBe(1);
    t.enter();
    t.expectTheServersIsland();
  });

  it('STAND AT AN EARLIER TICK (a socket lost in a cruise): the ring is held while the link is down, the island goes back to the tick the server holds and is the island brought there directly; nothing is counted; without the hold the ring does not reach and nothing changes', () => {
    // A craft that coasts alone: on rails, one state of the ring a frame, the frames of a cruise 20,000,000 ticks apart.
    const body = s.system.body(bodyId);
    const make = (): Island => {
      const island = islandAt(s, bodyId);
      island.add(orbiter(s.defs, 'alpha', 6, body.mu, body.radius + 400_000), { pilot: PILOT, attended: true });
      island.refreshMargins();
      return island;
    };
    const STEP = 20_000_000;
    const FRAME = 1000 / 60;
    const cruise = (hold: boolean): { replica: PredictingReplica; t0: number } => {
      const server = make();
      expect(server.mustIntegrate()).toBe(false);
      // (On the server's schedule as a session's replica is; the link is lost here, so nothing of it is known past the island sent.)
      const replica = new PredictingReplica(s.deps, PILOT, { ringTicks: 60, tailTicks: 360, copier: COPIER === 'codec' ? codecCopier : stateCopier, followSchedule: true });
      replica.enter({ island: 1, islandId: 'i-1', epoch: 1, tick: server.tick }, server.encode());
      // (THE CRUISE'S CLOCK, as the session tells it above the physics warp, where the vessel is no island's and nothing is
      // carried: 20,000,000 ticks a frame of 60 Hz is 10,000,000x. Under the canonical cut the island lands on the grid of the
      // rate it was told - 4e7 ticks apart, a landing every other frame; told nothing, it would land 4 ticks apart, 5 million
      // times a frame: builder 11's attempt ran out of memory here.)
      replica.clockRate(server.tick + 1, (STEP * 60) / 120);
      let ms = 0;
      for (let i = 1; i <= 90; i++) replica.advance(server.tick + i * STEP, (ms += FRAME));
      expect(replica.stats.schedule.landings.guarded).toBe(0);
      // The link is lost: the picture stands for seven seconds (longer than the ring's span of time).
      replica.holdRing = hold;
      for (let i = 0; i < 420; i++) replica.advance(replica.island!.tick, (ms += FRAME));
      return { replica, t0: server.tick };
    };
    const held = cruise(true);
    const back = held.t0 + 60 * STEP + 12_345;
    const before = { ...held.replica.stats };
    expect(held.replica.standAt(back)).toBe(true);
    expect(held.replica.island!.tick).toBe(back);
    expect(held.replica.stats.rollbacks).toBe(before.rollbacks);
    expect(held.replica.stats.corrections).toBe(before.corrections);
    expect(held.replica.needsResync).toBeNull();
    // The island brought to that tick directly.
    const direct = make();
    direct.advanceTo(back);
    const a = held.replica.island!.stateOf('alpha')!;
    const b = direct.stateOf('alpha')!;
    const off = Math.hypot(a.r.x - b.r.x, a.r.y - b.r.y, a.r.z - b.r.z);
    console.log(`stood back ${held.t0 + 90 * STEP - back} ticks along the rails: ${(off * 1000).toFixed(6)} mm from the island brought to the tick directly`);
    expect(off).toBeLessThan(1e-3);
    // It goes on from there, and the ticks after it are new again.
    held.replica.holdRing = false;
    held.replica.advance(back + 600, 1e6);
    expect(held.replica.island!.tick).toBe(back + 600);
    // Not after the tick it stands at, and not while it stands there.
    expect(held.replica.standAt(back + 600)).toBe(false);
    expect(held.replica.standAt(back + 10_000)).toBe(false);
    // WITHOUT THE HOLD the states of before the loss have gone with their age: the ring does not reach, nothing changes, no island is asked for.
    const lost = cruise(false);
    const stood = lost.replica.island!.tick;
    expect(lost.replica.standAt(lost.t0 + 60 * STEP + 12_345)).toBe(false);
    expect(lost.replica.island!.tick).toBe(stood);
    expect(lost.replica.needsResync).toBeNull();
  });

  /**
   * REVIEW 1, FINDING 12: `ReplicaStats.correctionSizes` took one number per correction for the life of the
   * replica (a session with stalls makes hundreds a minute, and `NetSession.netStats()` walked the list at every
   * call), and `reported` kept the last control state of every vessel id a frame ever named until the next
   * island was sent.
   */
  it('NOTHING THE REPLICA KEEPS GROWS WITH THE LENGTH OF A FLIGHT: after more corrections than the list of their sizes holds, the list is the newest 512 and the largest of all is kept apart; the control state of a vessel that is gone is let go; everything else stands bounded', () => {
    const t = new Twin(true, 6, true);
    t.run(130);
    const start = t.replica.held();
    // (The other pilot's craft is stepped: the keys state its controls, and the replica keeps the last of them.)
    expect(start.reported).toBe(1);
    // The server takes every other vessel out of the island: the control state the replica kept goes with its vessel.
    for (const id of ['bravo', 'aaa']) {
      const body: IslandOpBody = { op: 'remove', slot: t.server.member(id)!.slot, reason: 'removed' };
      t.sendOp({ tick: t.server.tick, vesselId: id, body, checksum: t.server.applyOp(body) } as AppliedOp);
    }
    // More corrections than the list holds: the server moves the pilot's craft, one of the moves much the largest.
    for (let i = 0; i < CORRECTION_SIZES_KEPT + 30; i++) {
      t.sendOp(t.nudge('alpha', i === 5 ? 3 : 0.01 + (i % 5) * 0.01));
      t.run(WAY + 2);
    }
    const stats = t.replica.stats;
    const held = t.replica.held();
    const line = `corrections ${stats.corrections}, sizes kept ${stats.correctionSizes.length}, the largest of all ${stats.correctionMax.toFixed(2)} m, the largest kept ${Math.max(...stats.correctionSizes).toFixed(2)} m; held ${JSON.stringify(held)} (at the start ${JSON.stringify(start)})`;
    expect(stats.corrections, line).toBeGreaterThan(CORRECTION_SIZES_KEPT);
    expect(stats.correctionSizes.length, line).toBe(CORRECTION_SIZES_KEPT);
    expect(stats.correctionMax, line).toBeGreaterThan(2.9);
    expect(Math.max(...stats.correctionSizes), line).toBeLessThan(1);
    expect(t.replica.island!.members.map((m) => m.vessel.id), line).toEqual(['alpha']);
    expect(held.reported, line).toBe(0);
    // (The ring is its dense second and its tail of one state in eight ticks over six seconds, the poses the dense second,
    // the logs what the tail reaches: 90 operations at one every eight ticks. Nothing follows the 4,300 ticks flown.)
    expect(held.ring, line).toBeLessThanOrEqual(120 + 720 / 8 + 8);
    expect(held.poses, line).toBeLessThanOrEqual(start.poses + 8);
    for (const what of ['ops', 'own', 'states', 'told', 'samples', 'made', 'replaced'] as const) expect(held[what], `${what}: ${line}`).toBeLessThan(128);
    t.expectTheServersIsland();
  });

  /**
   * REVIEW 2, FINDING 11 (builder 22; tests/unit/client/pictureClock.test.ts holds the session's seeds): an outcome that ENDS
   * THE ISLAND's LAST MEMBER arrived for a tick the replica had passed; the replay stood at its tick - an island that holds no
   * member stands, `run` - and the picture's clock, the replica's tick, went back by what the replica had predicted past it.
   * AT EVERY OFFSET OF THE RING (the dense second, its edge, the tail of one state in eight ticks, its edge, and past it): the
   * server's island destroys the pilot's craft, its one member, at `end`; her replica, told nothing for `d` ticks, predicts the
   * craft on to `end + d`; then the stream comes (the destroy, the records of the steps after it) and ends, as the session
   * ends it when her craft is gone (`streamEnds`). Within the ring the replay applies the destroy and THE REPLICA STANDS WHERE
   * IT STOOD, its island empty; past the tail it asks for the island and stands where it stood. Its tick never goes back.
   */
  it('AN ISLAND WHOSE LAST MEMBER ENDS INSIDE A REPLAY stands where the replica stood, at every offset of the ring and past it: the replica\'s tick never goes back', () => {
    const lines: string[] = [];
    for (const d of [1, 2, 3, 4, 5, 6, 7, 8, 11, 13, 17, 24, 31, 48, 64, 96, 119, 120, 121, 124, 127, 128, 129, 200, 333, 512, 700, 712, 719, 720, 721, 727, 728, 729, 800, 1000]) {
      const t = new Twin(false);
      t.run(40);
      t.stalledUntil = Infinity;
      // (The server one tick past where her replica stands: the craft's end is in no state the replica drew.)
      t.serverSteps(t.replica.tick + 1 - t.server.tick);
      const end = t.server.tick;
      t.serverInput({ kind: 'destruct', vesselId: 'alpha' } as unknown as Word, end);
      expect(t.server.members.length).toBe(0);
      const ticks: number[] = [];
      t.replica.advance(end + d);
      const stood = t.replica.tick;
      ticks.push(stood);
      // The stream comes: the destroy, the records of the steps after it; and it ends (her craft is gone).
      t.serverSteps(WAY);
      t.stalledUntil = -Infinity;
      t.flush();
      t.replica.streamEnds();
      ticks.push(t.replica.tick);
      // (The session's reconcile at the tick it stands at, and its next frames.)
      for (let k = 0; k < 3; k++) {
        t.replica.advance(stood + k);
        ticks.push(t.replica.tick);
      }
      const back = ticks.some((x, i) => i > 0 && x < ticks[i - 1]!);
      const members = t.replica.island!.members.length;
      const resync = t.replica.needsResync;
      lines.push(`d ${d}: stood ${stood - end} past the end, then ${ticks.map((x) => x - end).join(' > ')}; members ${members}; resync ${resync === null ? 'no' : 'asked'}; rollbacks ${t.replica.stats.rollbacks}`);
      expect(stood, lines[lines.length - 1]).toBe(end + d);
      expect(back, lines[lines.length - 1]).toBe(false);
      if (resync === null) {
        // (Within the ring: the replay applied the destroy - the island holds nobody - and the island that holds nobody stands
        // where the replica stood, through the frames after it.)
        expect(members, lines[lines.length - 1]).toBe(0);
        expect(t.replica.stats.rollbacks, lines[lines.length - 1]).toBe(1);
        expect(t.replica.tick, lines[lines.length - 1]).toBe(stood);
      } else {
        // (Past the tail: nothing was restored, the island is asked for, and the replica's island, the craft still in it, goes on.)
        expect(d, lines[lines.length - 1]).toBeGreaterThan(720);
        expect(resync, lines[lines.length - 1]).toMatch(/older than the replica's ring/);
        expect(t.replica.tick, lines[lines.length - 1]).toBe(stood + 2);
      }
    }
    console.log(`[the last member ends inside a replay] stride ${STRIDE}, ${COPIER}:\n${lines.join('\n')}`);
  });
});
