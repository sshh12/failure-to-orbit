/**
 * THE FRAME TABLE OF ONE SESSION: the small numbers that set-points, members, people and near things state their frames by. A number is
 * told (`FramesMessage`) before anything uses it; 0 is the orbit frame of the session's body and is never told.
 *
 * A body is too large for the short numbers a place is told in, so its frame is told with an ANCHOR, a place on it that others are
 * counted from: one body has as many numbers as there are neighbourhoods somebody stands in.
 */
import type { FrameRef } from '@/core/contracts/frames';
import { FRAME_NUMBERS, type FramesMessage } from '@/core/contracts/wire';
import { v3, type Vec3 } from '@/core/math/vec3';

/** A number stands for another frame only when nothing was stated by it for this long, ms: what still waits to be sent may name it. */
const IDLE_MS = 2000;
/** The numbers that places on bodies share; the others stay for crafts and set-points. */
const ANCHORS = 32;

/** The number of an island in every frame of it (u32, unique in the lobby while the island lives): the directory's own count of its islands. */
export function islandNumber(islandId: string): number {
  const n = /^i(\d+)$/.exec(islandId);
  if (n) return Number(n[1]) >>> 0;
  // An island that was not numbered by this directory: FNV-1a of its id.
  let h = 0x811c9dc5;
  for (let i = 0; i < islandId.length; i++) h = Math.imul(h ^ islandId.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/** The number that stands for whatever of a clock is outside every island. */
export function farSetNumber(clockId: string): number {
  return islandNumber(`far:${clockId}`);
}

const nameOf = (ref: FrameRef): string => (ref.kind === 'part' ? `${ref.craft}/${ref.part}/${ref.joint ?? ''}` : `${ref.kind}:${ref.body}`);

interface Held {
  name: string;
  n: number;
  usedMs: number;
  /** Of a neighbourhood on a body. */
  body: string | null;
  anchor: Vec3 | null;
}

export class FrameTable {
  /** By name, the one used longest ago first. */
  private readonly held = new Map<string, Held>();
  private anchors = 0;
  private fresh: FramesMessage['entries'] = [];

  /** `now`: up-time, ms. */
  constructor(private readonly now: () => number) {}

  /** The number of a frame; one that has none yet gets the next, or that of the frame used longest ago. */
  numberOf(ref: FrameRef): number {
    if (ref.kind === 'orbit') return 0;
    const name = nameOf(ref);
    const known = this.held.get(name);
    if (known) return this.use(known).n;
    const n = this.free() ?? this.leastUsed(false)!.n;
    return this.give({ name, n, usedMs: 0, body: null, anchor: null }, ref);
  }

  /**
   * A place `p` on a body (its own frame, m from the centre) in a frame with an anchor no further than `within` from it on any
   * axis. Null: every number that places may have is in use, and this one waits.
   */
  placeOf(body: string, p: Vec3, within: number): { frame: number; p: Vec3 } | null {
    let best: Held | null = null;
    let least = within;
    for (const h of this.held.values()) {
      if (h.body !== body) continue;
      const far = Math.max(Math.abs(p.x - h.anchor!.x), Math.abs(p.y - h.anchor!.y), Math.abs(p.z - h.anchor!.z));
      if (far > least) continue;
      least = far;
      best = h;
    }
    if (best) return { frame: this.use(best).n, p: v3.sub(p, best.anchor!) };
    const old = this.anchors < ANCHORS ? null : this.leastUsed(true);
    if (this.anchors >= ANCHORS && (old === null || this.now() - old.usedMs < IDLE_MS)) return null;
    const n = old?.n ?? this.free();
    if (n === null) return null;
    const anchor = { x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) };
    this.give({ name: `${body}@${anchor.x},${anchor.y},${anchor.z}`, n, usedMs: 0, body, anchor }, { kind: 'body', body });
    return { frame: n, p: v3.sub(p, anchor) };
  }

  /** The numbers given since the last call, to be sent before what uses them; null when there are none. */
  take(): FramesMessage | null {
    if (this.fresh.length === 0) return null;
    const entries = this.fresh;
    this.fresh = [];
    return { type: 'frames', entries };
  }

  /** The client begins anew and knows no number. */
  clear(): void {
    this.held.clear();
    this.anchors = 0;
    this.fresh = [];
  }

  private use(h: Held): Held {
    h.usedMs = this.now();
    this.held.delete(h.name);
    this.held.set(h.name, h);
    return h;
  }

  private give(h: Held, ref: FrameRef): number {
    for (const other of this.held.values()) if (other.n === h.n) this.drop(other);
    if (h.body !== null) this.anchors++;
    this.use(h);
    this.fresh.push({ index: h.n, ref, anchor: h.anchor });
    return h.n;
  }

  private drop(h: Held): void {
    this.held.delete(h.name);
    if (h.body !== null) this.anchors--;
  }

  /** The lowest number nothing has. */
  private free(): number | null {
    if (this.held.size >= FRAME_NUMBERS - 1) return null;
    const taken = new Set([...this.held.values()].map((h) => h.n));
    for (let n = 1; n < FRAME_NUMBERS; n++) if (!taken.has(n)) return n;
    return null;
  }

  private leastUsed(anchored: boolean): Held | null {
    for (const h of this.held.values()) if (!anchored || h.body !== null) return h;
    return null;
  }
}
