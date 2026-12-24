/**
 * Back-pressure-aware sending: messages are queued as encoded records and handed to the
 * transport in frames when its buffered amount is below a high-water mark. A 'latest' message (a key, a
 * delta, the near tier, a list-like view model) replaces a queued message with the same supersede key IN
 * PLACE (never moving behind what followed it), and a key removes the queued deltas it obsoletes; a
 * 'reliable' message is never dropped and keeps its order: an island operation among them, an `outcome`
 * included (which outcome may take another's place is decided before this queue, in the downstream budget,
 * which knows the operations around it; here every outcome is a record a client that does not read lets pile
 * up). Handles that a message needs are queued before it.
 * The queue is capped in bytes and in age (`overflowed`): over a cap the owner closes the socket.
 */
import type { WireMessage } from '@/core/contracts/wire';
import { WIRE_CONSTANTS } from '@/core/contracts/net';
import { varUintSize, type StringTableOut } from '../codec/bytes';
import { encodeMessage } from '../codec/framing';
import { HandleTableOut } from '../codec/handles';
import { farDeltaKey, supersedeKey } from '../codec/messages';
import type { Transport } from './types';

export interface SenderOptions {
  /** Nothing new goes to the transport while more than this is buffered, bytes (default 64 KiB). */
  highWaterBytes?: number;
  /** Largest frame assembled, bytes (default `WIRE_CONSTANTS.maxFrameBytes`). */
  maxFrameBytes?: number;
  /** Caps of the queue: bytes and the age of the oldest record, ms (default: none). */
  maxQueuedBytes?: number;
  maxQueueAgeMs?: number;
}

/**
 * The supersede keys of the records that are read against what a reliable record establishes: an island's keys
 * and deltas, near part and far part (the member list its operations change), and the near tier's two bands
 * (the reference orbit a `nearOrigin` replaces).
 */
const ISLAND_FRAME = /^(island(Key|Delta|DeltaFar)|near):/;

interface Queued {
  record: Uint8Array;
  key: string | null;
  at: number;
}

export interface SenderStats {
  frames: number;
  bytes: number;
  messages: number;
  /** 'latest' records dropped because a newer one with the same key replaced them (or a key obsoleted them). */
  superseded: number;
  /** Flushes skipped because the transport's buffer was above the high-water mark. */
  heldBack: number;
}

/** The records of a message, ready to queue: the handles it introduced (if any), then the message. */
export function recordsOf(m: WireMessage, table: StringTableOut | null = null): { records: Uint8Array[]; key: string | null } {
  const record = encodeMessage(m, table);
  const handles = table instanceof HandleTableOut ? table.takePending() : null;
  return { records: handles ? [encodeMessage(handles), record] : [record], key: supersedeKey(m) };
}

export class Sender {
  private queue: Queued[] = [];
  private bytesQueued = 0;
  private readonly highWater: number;
  private readonly maxFrame: number;
  private readonly maxBytes: number;
  private readonly maxAge: number;
  readonly stats: SenderStats = { frames: 0, bytes: 0, messages: 0, superseded: 0, heldBack: 0 };

  constructor(
    private readonly transport: Transport,
    opts: SenderOptions = {},
  ) {
    this.highWater = opts.highWaterBytes ?? 64 * 1024;
    this.maxFrame = opts.maxFrameBytes ?? WIRE_CONSTANTS.maxFrameBytes;
    this.maxBytes = opts.maxQueuedBytes ?? Infinity;
    this.maxAge = opts.maxQueueAgeMs ?? Infinity;
  }

  /** Queue a message (encoded now, against `table` for its handles). */
  push(m: WireMessage, table: StringTableOut | null = null, nowMs = 0): void {
    const { records, key } = recordsOf(m, table);
    if (m.type === 'islandKey') this.dropDeltas(String(m.island));
    for (let i = 0; i < records.length; i++) this.pushRecord(records[i]!, i === records.length - 1 ? key : null, nowMs);
  }

  /** Queue an encoded record; a non-null key supersedes a queued record with the same key, in place. */
  pushRecord(record: Uint8Array, key: string | null, nowMs = 0): void {
    if (key !== null) {
      if (key.startsWith('islandKey:')) this.dropDeltas(key.slice('islandKey:'.length));
      const i = this.queue.findIndex((q) => q.key === key);
      if (i >= 0) {
        this.stats.superseded++;
        // THE ORDER OF THE STREAM (protocol 7): an island frame names members by their slots, and a reliable
        // record queued after the older frame may be an operation that changes what a slot means (for a `near`
        // sample: the `nearOrigin` its offsets are from). The newer frame was made after it, so it takes no
        // place before it: the older one goes and the newer is queued at the end. Every other 'latest' record,
        // and a frame with nothing reliable behind it, is replaced in place.
        if (ISLAND_FRAME.test(key) && this.queue.some((q, at) => at > i && q.key === null)) {
          this.bytesQueued -= this.queue[i]!.record.length;
          this.queue.splice(i, 1);
        } else {
          this.bytesQueued += record.length - this.queue[i]!.record.length;
          this.queue[i] = { record, key, at: this.queue[i]!.at };
          return;
        }
      }
    }
    this.queue.push({ record, key, at: nowMs });
    this.bytesQueued += record.length;
  }

  /** Drop the queued deltas of an island, near part and far part (a key of the island makes them useless). */
  private dropDeltas(island: string): void {
    this.drop(`islandDelta:${island}`);
    this.drop(farDeltaKey(Number(island)));
  }

  /** Drop queued records with `key`. */
  private drop(key: string): void {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i]!.key === key) {
        this.bytesQueued -= this.queue[i]!.record.length;
        this.queue.splice(i, 1);
        this.stats.superseded++;
      }
    }
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  get queuedBytes(): number {
    return this.bytesQueued;
  }

  /** True when the queue passed its byte or age cap (the owner closes the socket). */
  overflowed(nowMs: number): boolean {
    if (this.bytesQueued > this.maxBytes) return true;
    return this.queue.length > 0 && nowMs - this.queue[0]!.at > this.maxAge;
  }

  /**
   * Hand the queue to the transport in frames, unless its buffer is above the high-water mark (`force`: in
   * any case, for the last words before a close). Returns bytes sent.
   */
  flush(force = false): number {
    if (this.transport.state !== 'open' || this.queue.length === 0) return 0;
    if (!force && this.transport.bufferedAmount > this.highWater) {
      this.stats.heldBack++;
      return 0;
    }
    let sent = 0;
    let start = 0;
    while (start < this.queue.length) {
      let end = start;
      let size = 0;
      while (end < this.queue.length && (end === start || size + this.queue[end]!.record.length + 5 <= this.maxFrame)) {
        size += this.queue[end]!.record.length;
        end++;
      }
      const count = end - start;
      const frame = new Uint8Array(varUintSize(count) + size);
      let o = 0;
      let c = count;
      while (c >= 0x80) {
        frame[o++] = (c & 0x7f) | 0x80;
        c >>>= 7;
      }
      frame[o++] = c;
      for (let i = start; i < end; i++) {
        frame.set(this.queue[i]!.record, o);
        o += this.queue[i]!.record.length;
      }
      this.transport.send(frame);
      this.stats.frames++;
      this.stats.bytes += frame.length;
      this.stats.messages += count;
      sent += frame.length;
      start = end;
    }
    this.queue = [];
    this.bytesQueued = 0;
    return sent;
  }

  /** Forget everything queued (the transport closed). */
  clear(): void {
    this.queue = [];
    this.bytesQueued = 0;
  }
}
