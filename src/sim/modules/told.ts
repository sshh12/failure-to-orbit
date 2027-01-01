/**
 * WHERE THE MOVING PIECES OF A VESSEL STAND, AS OTHERS ARE TOLD IT: a byte for each channel that is to be seen from outside
 * (`ChannelDecl.near`), part by part, the channel's range mapped to 0..255. Said is what changed: a bit for each of the channels, then the
 * byte of each one named. Both ends count the channels off the same structure.
 */
import { clamp } from '@/core/math/scalar';
import type { PartRuntime, Vessel } from '../vessel/types';
import { channelDeclsOf, channelsOf, showChannels } from './registry';

interface Seen {
  part: number;
  /** Its place among the channels of the part. */
  at: number;
  min: number;
  range: number;
}

/** No vessel tells more than this many: the bits alone would fill what is said. */
const MOST = 256;
const STEPS = 255;
/** A joint that goes all the way round has no far side. */
const ROUND = 360;

/** By the derived structure of a vessel, which is another whenever its parts are. */
const known = new WeakMap<object, readonly Seen[]>();

/** (A vessel put together only to be told of has no structure, and is not worth one: it is counted off its parts.) */
function seenOf({ parts, struct }: Vessel): readonly Seen[] {
  const had = struct === null ? undefined : known.get(struct as object);
  if (had !== undefined) return had;
  const list = parts.flatMap((p, part) => channelDeclsOf(p.def).flatMap((c, at) => (c.near === true && c.max > c.min ? [{ part, at, min: c.min, range: c.max - c.min }] : []))).slice(0, MOST);
  if (struct !== null) known.set(struct as object, list);
  return list;
}

/** Of a vessel at a tick, which may lie inside one; null: nothing of it moves that others see. */
export function piecesAt(vessel: Vessel, tick: number): Uint8Array | null {
  const seen = seenOf(vessel);
  if (seen.length === 0) return null;
  let part = -1;
  let values: Float64Array | null = null;
  return Uint8Array.from(seen, (s) => {
    if (s.part !== part) values = channelsOf(vessel.parts[(part = s.part)]!, tick)!.values;
    return Math.round(STEPS * clamp((values![s.at]! - s.min) / s.range, 0, 1));
  });
}

/** What is said to somebody who was told `had` (-1: nothing yet) for them to have `now`, in no more than `most` bytes: what does not fit is left for the next time. Null: there is nothing to say. */
export function sayPieces(now: Uint8Array, had: Int16Array, most: number): Uint8Array | null {
  const bits = Math.ceil(now.length / 8);
  const out = new Uint8Array(Math.min(most, bits + now.length));
  let n = bits;
  for (let i = 0; i < now.length && n < out.length; i++) {
    if (now[i] === had[i]) continue;
    out[i >> 3]! |= 1 << (i & 7);
    out[n++] = had[i] = now[i]!;
  }
  return n === bits ? null : out.slice(0, n);
}

/** What was said of a vessel, laid over what was `had` of it (NaN: nothing); null: it is of another structure than this one. */
export function hearPieces(vessel: Vessel, said: Uint8Array, had: Float64Array | null): Float64Array | null {
  const seen = seenOf(vessel);
  const bits = Math.ceil(seen.length / 8);
  const out = had?.slice() ?? new Float64Array(seen.length).fill(NaN);
  let n = bits;
  for (let i = 0; i < seen.length; i++) if ((said[i >> 3]! >> (i & 7)) & 1) out[i] = said[n++]!;
  return n === said.length && out.length === seen.length ? out : null;
}

/** Between two of them, at the share `u` of the way: what goes round takes the shorter one. */
export function piecesBetween(vessel: Vessel, a: Float64Array, b: Float64Array, u: number): Float64Array {
  const seen = seenOf(vessel);
  return b.map((to, i) => {
    const from = a[i]!;
    if (Number.isNaN(from)) return to;
    const way = to - from;
    const x = from + (seen[i]!.range === ROUND && Math.abs(way) > STEPS / 2 ? way - Math.sign(way) * STEPS : way) * u;
    return x < 0 ? x + STEPS : x > STEPS ? x - STEPS : x;
  });
}

/** From here on a vessel that nobody steps here shows its pieces there. */
export function showPieces(vessel: Vessel, told: Float64Array): void {
  const seen = seenOf(vessel);
  const shown = new Map<PartRuntime, Float64Array>();
  seen.forEach(({ part, at, min, range }, i) => {
    const p = vessel.parts[part]!;
    let values = shown.get(p);
    if (values === undefined) shown.set(p, (values = new Float64Array(channelDeclsOf(p.def).length).fill(NaN)));
    values[at] = min + (told[i]! / STEPS) * range;
  });
  for (const [p, values] of shown) showChannels(p, values);
}
