/**
 * The two ends of a hand on its station's controls. Every sample is the whole hand with the number of the station it is meant
 * for; whether its sender holds that station is judged where the ticks are made, not here.
 *
 * Client: `InputWindow` numbers samples, keeps those not yet acknowledged, and builds each `input` message
 * from the newest sample plus the unacknowledged changes of the last `inputRepeatMs`; an acknowledgement
 * (applied as stamped or late) retires samples. After a resume the window is sent again (inputs in flight).
 *
 * Gateway: `InputBuffer` drops repeats, enforces the per-socket rate (`limits.inputsPerSecond`) and the stamp
 * bound (no stamp beyond clock(up) + `time.roundTripAllowance`), measures the input margin, keeps every input
 * with the tick it was applied at for `inputBufferMs` (so a gateway can reproduce what a dead shard did), and
 * builds the `inputAck` sent with the next key or delta: seq ranges applied as stamped, one entry per late
 * input.
 */
import type { InputAckMessage } from '@/core/contracts/net';
import { TICKS_PER_SECOND, WIRE_CONSTANTS, WIRE_RANGES } from '@/core/contracts/net';
import type { InputDroppedMessage, InputDropReason, InputMessage, InputSample } from '@/core/contracts/wire';
import { RateWindow } from './limits';

/** The repeat window and the gateway's buffer span in ticks. */
const REPEAT_TICKS = Math.round((WIRE_CONSTANTS.inputRepeatMs * TICKS_PER_SECOND) / 1000);
const BUFFER_TICKS = Math.round((WIRE_CONSTANTS.inputBufferMs * TICKS_PER_SECOND) / 1000);

export class InputWindow {
  private nextSeq: number;
  private lastTick = -Infinity;
  private unacked: InputSample[] = [];
  /** Late applications the server reported: seq -> applied tick. */
  readonly lateApplied = new Map<number, number>();

  constructor(firstSeq = 1) {
    this.nextSeq = firstSeq;
  }

  /** The stamp a hand given for `applyTick` goes out with: stamps never go backwards (a lead that shrank must not reorder the pilot's controls). */
  stampOf(applyTick: number): number {
    return Math.max(applyTick, this.lastTick);
  }

  /**
   * Record the hand on `station` at `applyTick`, as `packControls` wrote it; returns the sample. Samples more than the gateway's buffer span
   * older than it are forgotten unacknowledged (dropped by a rate limit, or of a stall that outlasted the
   * buffer: they can steer nothing any more).
   */
  add(station: number, controls: Uint8Array, applyTick: number): InputSample {
    const tick = this.stampOf(applyTick);
    this.lastTick = tick;
    const s: InputSample = { seq: this.nextSeq++, applyTick: tick, station, controls: controls.slice() };
    this.unacked.push(s);
    if (this.unacked[0]!.applyTick < applyTick - BUFFER_TICKS) this.unacked = this.unacked.filter((x) => x.applyTick >= applyTick - BUFFER_TICKS);
    return s;
  }

  /**
   * The pilot's clock went back: stamps count from there. What is stamped past `latestTick`, the last stamp the gateway
   * could still take, is forgotten; sent again it would only be dropped.
   */
  wentBack(latestTick: number): void {
    this.lastTick = -Infinity;
    this.unacked = this.unacked.filter((s) => s.applyTick <= latestTick);
  }

  /** The hand is on another clock now: stamps count on that one, and what was stamped on the old one steers nothing more. */
  newClock(): void {
    this.lastTick = -Infinity;
    this.unacked = [];
  }

  /** The `input` message to send now: unacknowledged samples within the repeat window of the newest, oldest first. */
  message(): InputMessage | null {
    if (this.unacked.length === 0) return null;
    const newest = this.unacked[this.unacked.length - 1]!.applyTick;
    const samples = this.unacked.filter((s) => s.applyTick >= newest - REPEAT_TICKS).slice(-64);
    return { type: 'input', presence: false, samples };
  }

  /**
   * Every unacknowledged sample within the gateway's buffer span of the newest, in messages of at most 64 (sent
   * again after a resume; the resumed gateway admits this catch-up once beyond its rate limit).
   */
  resendMessages(): InputMessage[] {
    const out: InputMessage[] = [];
    if (this.unacked.length === 0) return out;
    const from = this.unacked[this.unacked.length - 1]!.applyTick - BUFFER_TICKS;
    this.unacked = this.unacked.filter((s) => s.applyTick >= from);
    for (let i = 0; i < this.unacked.length; i += 64) out.push({ type: 'input', presence: false, samples: this.unacked.slice(i, i + 64) });
    return out;
  }

  /** Apply an acknowledgement (ranges are tested, never materialised: a server cannot make this allocate). */
  acknowledge(ack: InputAckMessage): void {
    const late = new Map<number, number>();
    for (const l of ack.late.slice(0, 4096)) late.set(l.seq, l.appliedTick);
    const acked = (seq: number): boolean => late.has(seq) || ack.stamped.some((r) => seq >= r.from && seq <= r.to);
    for (const s of this.unacked) {
      const t = late.get(s.seq);
      if (t !== undefined) this.lateApplied.set(s.seq, t);
    }
    this.unacked = this.unacked.filter((s) => !acked(s.seq));
    // Keep the late applications of the last 256 inputs only.
    if (this.lateApplied.size > 256) for (const k of [...this.lateApplied.keys()].slice(0, this.lateApplied.size - 256)) this.lateApplied.delete(k);
  }

  /** Forget the samples an `inputDropped` names: they were not applied and never will be, and their numbers are spent (protocol 7). Returns the samples forgotten. */
  dropped(m: InputDroppedMessage): InputSample[] {
    const named = (seq: number): boolean => m.ranges.some((r) => seq >= r.from && seq <= r.to);
    const gone = this.unacked.filter((s) => named(s.seq));
    if (gone.length > 0) this.unacked = this.unacked.filter((s) => !named(s.seq));
    return gone;
  }

  /** Retire every sample up to `seq` (a resumed session says the universe applied them). */
  retireThrough(seq: number): void {
    this.unacked = this.unacked.filter((s) => s.seq > seq);
  }

  get pending(): readonly InputSample[] {
    return this.unacked;
  }

  /** The sequence number the next sample gets. */
  get next(): number {
    return this.nextSeq;
  }
}

/** Why the gateway dropped an input sample ('past': stamped before the buffer's span; 'noClock': no pilot clock is set). */
export type InputDrop = 'repeat' | 'rate' | 'future' | 'past' | 'noClock' | 'station';

interface Buffered {
  sample: InputSample;
  receivedMs: number;
  /** The tick the shard applied it at; null until it says. */
  appliedTick: number | null;
  /** The island applied it at once, at the tick it stood at (not queued for its stamp): acknowledged under `late`. */
  atOnce: boolean;
  /** Reported in an acknowledgement already. */
  acked: boolean;
}

export interface InputBufferStats {
  accepted: number;
  dropped: Record<InputDrop, number>;
}

/** The input margin is reported at most once per this many ms (one report per window keeps the client's loop from integrating one stale value many times). */
export const MARGIN_REPORT_MS = 1000;

export class InputBuffer {
  private lastSeq = 0;
  private readonly buffer: Buffered[] = [];
  private rate: RateWindow;
  private margins: { atMs: number; ms: number }[] = [];
  private marginChanged = false;
  private marginReportedAt = -Infinity;
  readonly stats: InputBufferStats = { accepted: 0, dropped: { repeat: 0, rate: 0, future: 0, past: 0, noClock: 0, station: 0 } };

  constructor(inputsPerSecond: number) {
    this.rate = new RateWindow(inputsPerSecond, 1000);
  }

  /** Count the rate in this window (the account's, shared by its sessions). */
  useWindow(w: RateWindow): void {
    this.rate = w;
  }

  /** Samples dropped and not yet told (`takeDropped`): seq, reason, in the order dropped. */
  private droppedNow: { seq: number; reason: InputDropReason }[] = [];

  /** Note a sample that will never be applied: the client is told at once (`inputDropped`, protocol 7). */
  noteDropped(seq: number, reason: InputDropReason): void {
    this.droppedNow.push({ seq, reason });
  }

  /**
   * The shard did not take input `seq` ('station': its sender does not hold that station at its tick; 'refused': the directory or
   * the island's holder), or took it for a tick still ahead and its vessel left the island before. False when the buffer does
   * not hold that input. The client is told (`takeDropped`).
   */
  refused(seq: number, reason: 'refused' | 'station' = 'refused'): boolean {
    const i = this.buffer.findIndex((x) => x.sample.seq === seq);
    // (A sample held as applied is taken too: it was queued for a tick still ahead, and its vessel left the island
    // before it. If its acknowledgement has left, the client has `stamped` and then `inputDropped` for one number:
    // the later one is the truth.)
    if (i < 0) return false;
    this.buffer.splice(i, 1);
    this.droppedNow.push({ seq, reason });
    return true;
  }

  /** Drop every sample of a message the session cannot place at all (no clock; no body to move): their numbers are spent, and the client is told. */
  spend(msg: InputMessage, reason: 'noClock' | 'station'): void {
    for (const s of msg.samples) {
      if (s.seq <= this.lastSeq) continue;
      this.lastSeq = s.seq;
      this.stats.dropped[reason]++;
      this.droppedNow.push({ seq: s.seq, reason });
    }
  }

  get hasDropped(): boolean {
    return this.droppedNow.length > 0;
  }

  /** The samples dropped since the last call, as the inclusive ranges of an `inputDropped` message (ascending by number; one range per run of one reason); null when there are none. */
  takeDropped(): { from: number; to: number; reason: InputDropReason }[] | null {
    if (this.droppedNow.length === 0) return null;
    const list = this.droppedNow.sort((a, b) => a.seq - b.seq);
    this.droppedNow = [];
    const ranges: { from: number; to: number; reason: InputDropReason }[] = [];
    for (const d of list) {
      const last = ranges[ranges.length - 1];
      if (last && last.reason === d.reason && d.seq <= last.to + 1) last.to = Math.max(last.to, d.seq);
      else ranges.push({ from: d.seq, to: d.seq, reason: d.reason });
    }
    return ranges;
  }

  /** Samples that may still be admitted beyond the rate limit (the catch-up of a resume). */
  private burst = 0;

  /**
   * Admit up to `samples` inputs beyond the rate limit: the catch-up a resumed client sends once (at most the
   * buffer span's worth at the rate limit).
   */
  grantBurst(samples: number): void {
    this.burst = samples;
  }

  /**
   * Take the samples of an `input` message that arrived at `nowMs`, when the pilot's clock stood at
   * `clockTick` (running at `rate`) and stamps up to `stampLimitTick` are admitted. Returns the accepted
   * samples, in order, for the shard.
   */
  accept(msg: InputMessage, nowMs: number, clockTick: number, rate: number, stampLimitTick: number, stampFloorTick: number): InputSample[] {
    const out: InputSample[] = [];
    for (const s of msg.samples) {
      if (s.seq <= this.lastSeq) {
        this.stats.dropped.repeat++;
        continue;
      }
      if (s.applyTick > stampLimitTick) {
        this.stats.dropped.future++;
        this.lastSeq = s.seq;
        this.droppedNow.push({ seq: s.seq, reason: 'future' });
        continue;
      }
      if (s.applyTick < stampFloorTick) {
        this.stats.dropped.past++;
        this.lastSeq = s.seq;
        this.droppedNow.push({ seq: s.seq, reason: 'past' });
        continue;
      }
      if (!this.rate.admit(nowMs)) {
        if (this.burst > 0) this.burst--;
        else {
          this.stats.dropped.rate++;
          this.lastSeq = s.seq;
          this.droppedNow.push({ seq: s.seq, reason: 'rate' });
          continue;
        }
      }
      this.lastSeq = s.seq;
      this.stats.accepted++;
      this.buffer.push({ sample: s, receivedMs: nowMs, appliedTick: null, atOnce: false, acked: false });
      // (On a clock that stands an input is neither early nor late.)
      if (rate > 0) {
        const m = Math.max(-WIRE_RANGES.marginMaxMs, Math.min(WIRE_RANGES.marginMaxMs, ((s.applyTick - clockTick) * 1000) / (TICKS_PER_SECOND * rate)));
        this.margins.push({ atMs: nowMs, ms: Math.round(m * 10) / 10 });
        this.marginChanged = true;
      }
      out.push(s);
    }
    return out;
  }

  /** The shard applied input `seq` at `tick`. False when the buffer does not hold that input (older than its span, or never accepted here). */
  applied(seq: number, tick: number, atOnce = false): boolean {
    const b = this.buffer.find((x) => x.sample.seq === seq);
    if (b && b.appliedTick === null) {
      b.appliedTick = tick;
      b.atOnce = atOnce;
    }
    return b !== undefined;
  }

  /** The smallest margin of the last second, ms (null without inputs in it). */
  marginMs(nowMs: number): number | null {
    this.margins = this.margins.filter((m) => m.atMs > nowMs - 1000);
    if (this.margins.length === 0) return null;
    let min = Infinity;
    for (const m of this.margins) min = Math.min(min, m.ms);
    return min;
  }

  /** True when a margin report is due (new margins, and a window since the last report). */
  private marginDue(nowMs: number): boolean {
    return this.marginChanged && nowMs >= this.marginReportedAt + MARGIN_REPORT_MS;
  }

  /** True when something is to be acknowledged (an application, or a margin report that is due). */
  hasAck(nowMs: number): boolean {
    return this.marginDue(nowMs) || this.buffer.some((b) => b.appliedTick !== null && !b.acked);
  }

  /** The acknowledgement of every application not yet reported, with the margin when a report is due (else null); null when there is nothing. */
  takeAck(nowMs: number): InputAckMessage | null {
    if (!this.hasAck(nowMs)) return null;
    const reportMargin = this.marginDue(nowMs);
    if (reportMargin) {
      this.marginChanged = false;
      this.marginReportedAt = nowMs;
    }
    const stamped: { from: number; to: number }[] = [];
    const late: { seq: number; appliedTick: number }[] = [];
    for (const b of this.buffer) {
      if (b.appliedTick === null || b.acked) continue;
      b.acked = true;
      const seq = b.sample.seq;
      // (`late` = applied at once at this tick, not queued for its stamp; the tick may be the stamp.)
      if (b.appliedTick === b.sample.applyTick && !b.atOnce) {
        const last = stamped[stamped.length - 1];
        if (last && last.to === seq - 1) last.to = seq;
        else stamped.push({ from: seq, to: seq });
      } else late.push({ seq, appliedTick: b.appliedTick });
    }
    return { type: 'inputAck', marginMs: reportMargin ? this.marginMs(nowMs) : null, stamped, late };
  }

  /** Forget inputs older than the buffer's span. */
  prune(nowMs: number): void {
    const from = nowMs - WIRE_CONSTANTS.inputBufferMs;
    let drop = 0;
    while (drop < this.buffer.length && this.buffer[drop]!.receivedMs < from) drop++;
    if (drop) this.buffer.splice(0, drop);
  }

  /** The inputs of the last `inputBufferMs` with the ticks they were applied at (what a recovering shard replays). */
  retained(): readonly { sample: InputSample; appliedTick: number | null }[] {
    return this.buffer.map((b) => ({ sample: b.sample, appliedTick: b.appliedTick }));
  }

  /** The last sequence number seen (a resumed session continues after it). */
  get lastSeen(): number {
    return this.lastSeq;
  }
}
