/**
 * A MESSAGE TO A SESSION IS ENCODED WHATEVER ITS CONTENT: THE SHARD'S PASS NEVER THROWS FOR IT (builder 17 of
 * server-persistence, the lead's item 6, on request universe-directory-42's second part: an island of 201 vessels fell
 * behind, its clock's `limitedBy.vesselIds` named all 201, the wire's `TimeLimit` holds 64, and the `WireEncodeError`
 * of `DirectoryCore.frame` went up through `ShardCore.passOnce`: a fatal of the game process, and again after its
 * restore). The universe's 95d260b8 names no vessel for an island's own situation; this is the sender's half, for any
 * content: A SENDER NEVER THROWS FOR A LIST TOO LONG, IT STATES THE LIST'S BOUND. A list (or a record) longer than its
 * field allows on the wire is cut to that many, the first ones kept, at the place the wire's own error names; a
 * message that cannot be encoded for any other reason (a number out of its range, a string too long) is LEFT OUT of
 * the frame. Both are returned to the caller, which names them in the log and counts them: nothing is silent.
 */
import type { ServerMessage } from '@/core/contracts/wire';
import { encodeMessage, WireEncodeError, type HandleTableOut } from '@/net';

/** How many lists one message may have cut before it is left out (a message has a handful of bounded lists). */
const CUTS_MAX = 32;

export interface BoundedRecord {
  /** The message's record, or null: left out (`error` says why). */
  record: Uint8Array | null;
  /** Every list cut to its bound, at the place the wire named: `clock: clock: limitedBy: vesselIds: to 64`. */
  cut: string[];
  error: string | null;
}

/** The wire's error for a list or a record over its bound: the path (the message type first), the bound, and which. */
const OVER = /^(.*): (array|record): more than (\d+) (?:elements|keys)$/;

/** `v` with the list at `path` (field names and `[i]` indices) cut to `max`, every object on the way copied (the message is shared); null when the path does not lead to such a list. */
function cutAt(v: unknown, path: readonly string[], max: number, kind: 'array' | 'record'): unknown {
  if (path.length === 0) {
    if (kind === 'array') return Array.isArray(v) && v.length > max ? v.slice(0, max) : null;
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return null;
    const keys = Object.keys(v);
    return keys.length > max ? Object.fromEntries(keys.slice(0, max).map((k) => [k, (v as Record<string, unknown>)[k]])) : null;
  }
  const [head, ...rest] = path as [string, ...string[]];
  const index = /^\[(\d+)\]$/.exec(head);
  if (index) {
    if (!Array.isArray(v)) return null;
    const i = Number(index[1]);
    const inner = cutAt(v[i], rest, max, kind);
    if (inner === null) return null;
    const copy = v.slice();
    copy[i] = inner;
    return copy;
  }
  if (v === null || typeof v !== 'object' || !(head in v)) return null;
  const inner = cutAt((v as Record<string, unknown>)[head], rest, max, kind);
  return inner === null ? null : { ...(v as Record<string, unknown>), [head]: inner };
}

/** One message's record against the session's handle table, its over-long lists cut to their bounds (`BoundedRecord`). */
export function encodeBounded(m: ServerMessage, table: HandleTableOut): BoundedRecord {
  let message = m;
  const cut: string[] = [];
  for (let n = 0; ; n++) {
    try {
      return { record: encodeMessage(message, table), cut, error: null };
    } catch (e) {
      if (!(e instanceof WireEncodeError)) throw e;
      const over = OVER.exec(e.message);
      // (The path after the message's type: `writeMessage` puts the type first.)
      const next = over ? cutAt(message, over[1]!.split(': ').slice(1), Number(over[3]), over[2] as 'array' | 'record') : null;
      if (next === null || n === CUTS_MAX) return { record: null, cut, error: e.message };
      cut.push(`${over![1]}: to ${over![3]}`);
      message = next as ServerMessage;
    }
  }
}
