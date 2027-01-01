/**
 * Decoded-tile cache shared by every body of one provider instance.
 *
 *  - Byte-budgeted LRU. The budget counts resident AND in-flight tiles (their decoded size is known before
 *    loading), so every eviction decision is taken synchronously inside the call that needs room.
 *  - "Use" order is a call-sequence counter (`tick`), never wall-clock or completion order: eviction order
 *    therefore depends only on the sequence of calls, identically on the main thread and in a worker.
 *  - Pins: permanent tiles (the resident pyramid levels) and per-slot pins (`ensure(..., slot)`); a new
 *    request for a slot replaces that slot's previous pin set.
 *  - ELASTIC: with a `ceilingBytes` above the budget, pinned tiles may fill the store up to it. What nobody pins is kept
 *    only within the budget, so the store shrinks back as soon as the pins that raised it are let go.
 *  - BOOKINGS: bytes promised to the slots of an owner before they ask (`book`). What those slots do not pin yet counts as
 *    used for everybody else, so an owner that was given its booking is never refused within it.
 *  - Lookups are synchronous; loading is asynchronous through a TileSource.
 *  - A store that was given an intake (intake.ts: a host that draws frames hands its turn in) takes up what the
 *    source or the shared store answers in the intake's slices: an answer is never decoded or placed in the task
 *    it arrived in, and between two of the host's turns lies the work of one slice at most. Every ask of a
 *    request is still made inside the call. WITHOUT an intake an answer is taken up where it arrives, as ever.
 */
import type { FaceId } from '../core/geo/cubeSphere';
import type { TileSource } from '../core/contracts/terrain';
import { decodeTileFile, HEIGHT_TILE_BORDER, HEIGHT_TILE_STORED, IMAGE_TILE_SIZE } from '../core/geo/tileCodec';
import type { LayerCoverage } from './coverage';
import type { Lease, MemoryOwner } from '../core/memory';
import type { IntakeStats, TileIntake } from './intake';
import type { SharedTileStore } from './sharedStore';
import { tileNumber } from './util';

/** Fixed bookkeeping cost per entry counted against the budget, bytes. */
const ENTRY_OVERHEAD = 256;

export type LayerKind = 'height' | 'u8';

/** One tile layer of one body. */
export class LayerRef {
  /** Changes whenever a tile of this layer becomes resident or is evicted. */
  generation = 0;
  /** Called when a tile became resident, before the generation bump (height layers: seam reconciliation). */
  onResident: ((e: TileEntry) => void) | null = null;
  readonly maps: Map<number, TileEntry>[] = [];
  readonly bytesPerTile: number;
  /** Bytes of a tile's decoded samples (what the intake counts a slice in). */
  readonly sampleBytes: number;

  constructor(
    readonly tileset: string,
    readonly layer: string,
    readonly kind: LayerKind,
    readonly coverage: LayerCoverage,
    /** u8 layers: channels per texel. */
    readonly channels: number,
  ) {
    for (let l = 0; l <= coverage.maxLevel; l++) this.maps.push(new Map());
    this.sampleBytes = kind === 'height' ? HEIGHT_TILE_STORED * HEIGHT_TILE_STORED * 2 : IMAGE_TILE_SIZE * IMAGE_TILE_SIZE * channels;
    this.bytesPerTile = ENTRY_OVERHEAD + this.sampleBytes;
  }
}

export class TileEntry {
  state: 'pending' | 'resident' = 'pending';
  /** Removed from the cache (evicted, or failed to load); a pending load then discards its result. */
  removed = false;
  /** height: int16 counts, value = offset + scale * q, row-major 259 x 259 (row = v). */
  q: Int16Array | null = null;
  scale = 1;
  offset = 0;
  hMin = 0;
  hMax = 0;
  /** u8: 256 x 256 x channels. */
  data: Uint8Array | null = null;
  /** Height tiles: bit mask of the reconciled seam bands (seams.ts); 0xff = every shared sample canonical. */
  seamDone = 0;
  /** True while `q` is a view into a SharedTileStore (read-only: seam reconciliation copies it before it writes). */
  sharedQ = false;
  /** The shared store holds this tile for this entry (acquired and not yet released). */
  sharedHeld = false;
  lastUse = 0;
  pins = 0;
  permanent = false;
  promise: Promise<void> | null = null;

  constructor(
    readonly ref: LayerRef,
    readonly level: number,
    readonly face: number,
    readonly x: number,
    readonly y: number,
    readonly num: number,
    /** Insertion sequence number: deterministic tie-break between equal lastUse values. */
    readonly seq: number,
  ) {}
}

/**
 * A request that the budget cannot hold beside what is pinned (and charged) now. `ensure` rejects with it;
 * `tryEnsure` returns it. Nothing of the request was pinned, loaded or evicted.
 */
export class TileBudgetError extends Error {
  readonly neededBytes: number;
  readonly budgetBytes: number;
  readonly usedBytes: number;
  readonly evictableBytes: number;
  constructor(neededBytes: number, budgetBytes: number, usedBytes: number, evictableBytes: number) {
    super(
      `terrain tile cache: ${neededBytes} bytes of new tiles do not fit the budget of ${budgetBytes} bytes (${usedBytes} in use, ${evictableBytes} evictable); raise opts.cacheBytes or request a smaller radius`,
    );
    this.name = 'TileBudgetError';
    this.neededBytes = neededBytes;
    this.budgetBytes = budgetBytes;
    this.usedBytes = usedBytes;
    this.evictableBytes = evictableBytes;
  }
}

/** Bytes charged against the budget with a request, under an owner's name (a lazy body's collision memo). */
export interface BudgetCharge {
  owner: string;
  bytes: number;
}

export interface TileRequest {
  ref: LayerRef;
  level: number;
  face: number;
  x: number;
  y: number;
}

export class TileStore {
  /** Call-sequence counter; the provider advances it once per public call. */
  tick = 0;
  /** Bytes of resident + in-flight tiles. */
  bytesUsed = 0;
  /** Bytes charged against the budget that are not tiles (`BudgetCharge`), and their owners. */
  chargedBytes = 0;
  private readonly charges = new Map<string, number>();
  private seq = 0;
  private readonly slots = new Map<string, TileEntry[]>();
  private readonly bookings = new Map<string, { bytes: number; slots: readonly string[]; counts(e: TileEntry): boolean }>();
  private readonly all = new Set<TileEntry>();
  /** The most the store may hold, pinned tiles, charges and bookings together; `budgetBytes` where it is not elastic. */
  readonly ceilingBytes: number;
  private readonly lease: Lease | null;
  private placing = false;

  constructor(
    private readonly source: TileSource,
    readonly budgetBytes: number,
    /** The shard-wide decoded-tile store the tiles are read from instead of the source, if any. */
    private readonly shared: SharedTileStore | null = null,
    /** Where the answers wait and are taken up in slices (intake.ts); null: each is taken up where it arrives. */
    private readonly intake: TileIntake | null = null,
    ceilingBytes = budgetBytes,
    /** What the page may hold (src/core/memory); null: nobody counts beside the store itself. */
    memory: MemoryOwner | null = null,
  ) {
    this.ceilingBytes = Math.max(budgetBytes, ceilingBytes);
    this.lease = memory?.claim('heights', 0, { gpu: false, keep: 'must' }) ?? null;
    memory?.onPressure('heights', (bytes) => this.giveBack(bytes));
  }

  /** The page needs room: what nobody pins goes, the least recently used first. */
  private giveBack(bytes: number): number {
    // (Not while a request is being placed: it has tiles that nobody pins yet.)
    if (this.placing) return 0;
    let given = 0;
    for (const e of this.evictable()) {
      if (given >= bytes) break;
      given += this.cost(e);
      this.remove(e);
    }
    this.counted();
    return given;
  }

  /** The page's count follows the store's. */
  private counted(): void {
    if (this.lease) this.lease.grow(this.bytesUsed + this.chargedBytes - this.lease.bytes);
  }

  /** What the intake has taken up so far, and what waits; null without an intake. */
  intakeStats(): IntakeStats | null {
    return this.intake ? this.intake.stats() : null;
  }

  /** The host gave a turn: the store has an intake (`inSlice` may be used). */
  hasIntake(): boolean {
    return this.intake !== null;
  }

  /** A step of the authority's own work, done in a slice of its own of the intake (after the host's turn). Only with an intake. */
  async inSlice<T>(work: () => T): Promise<T> {
    const intake = this.intake;
    if (!intake) throw new Error('TileStore.inSlice: the store has no intake (no turn was given)');
    await intake.enterStep();
    try {
      return work();
    } finally {
      intake.leave();
    }
  }

  /** Bytes an entry costs this cache: the decoded tile, or only the bookkeeping when the tile lives in a shared store. */
  private cost(e: TileEntry): number {
    return this.shared ? ENTRY_OVERHEAD : e.ref.bytesPerTile;
  }

  /** Resident entry or undefined; marks the tile as used by the current call (also while pending). */
  get(ref: LayerRef, level: number, num: number): TileEntry | undefined {
    const e = ref.maps[level]?.get(num);
    if (!e) return undefined;
    e.lastUse = this.tick;
    return e.state === 'resident' ? e : undefined;
  }

  /** Like get() but without touching the use order (fallback probes must not perturb eviction). */
  peek(ref: LayerRef, level: number, num: number): TileEntry | undefined {
    const e = ref.maps[level]?.get(num);
    return e && e.state === 'resident' ? e : undefined;
  }

  /** Number of entries and their bytes (resident + pending). */
  stats(): { tiles: number; resident: number; pending: number; bytes: number; budget: number; ceiling: number; charged: number; booked: number } {
    let resident = 0;
    let pending = 0;
    for (const e of this.all) {
      if (e.state === 'resident') resident++;
      else pending++;
    }
    return { tiles: this.all.size, resident, pending, bytes: this.bytesUsed, budget: this.budgetBytes, ceiling: this.ceilingBytes, charged: this.chargedBytes, booked: this.unspent() };
  }

  /** Keys of all cached tiles in a canonical order (for determinism tests). */
  residentKeys(): string[] {
    const out: string[] = [];
    for (const e of this.all) out.push(`${e.ref.tileset}/${e.ref.layer}/${e.face}/${e.level}/${e.x}/${e.y}${e.state === 'pending' ? '*' : ''}`);
    return out.sort();
  }

  /**
   * Make every requested tile resident. `slot`: pin the set under this name, replacing the slot's previous
   * pins; null = no pin (subject to LRU). `permanent`: pin forever (resident pyramid levels).
   * Rejects (a `TileBudgetError`) when the pinned set cannot fit the budget, or when a tile fails to load.
   */
  ensure(requests: readonly TileRequest[], slot: string | null, permanent = false): Promise<void> {
    const out = this.tryEnsure(requests, slot, permanent);
    return out instanceof TileBudgetError ? Promise.reject(out) : out;
  }

  /**
   * `ensure` with the refusal as a VALUE: a `TileBudgetError` when the request (and `charge`: bytes to charge
   * against the budget with it, unless its owner is charged already) cannot fit beside what is pinned, decided
   * synchronously and with nothing changed; otherwise the promise of the tiles (it rejects only on a load error).
   */
  tryEnsure(requests: readonly TileRequest[], slot: string | null, permanent = false, charge: BudgetCharge | null = null): Promise<void> | TileBudgetError {
    // Resolve requests to entries (deduplicated, in request order).
    const wanted: TileEntry[] = [];
    const fresh: TileEntry[] = [];
    const freshByKey = new Map<LayerRef, Map<string, TileEntry>>();
    const seen = new Set<TileEntry>();
    for (const r of requests) {
      const num = tileNumber(r.level, r.face, r.x, r.y);
      let e = r.ref.maps[r.level]?.get(num);
      if (!e) {
        let m = freshByKey.get(r.ref);
        if (!m) freshByKey.set(r.ref, (m = new Map()));
        const k = `${r.level}/${num}`;
        e = m.get(k);
        if (!e) {
          e = new TileEntry(r.ref, r.level, r.face, r.x, r.y, num, this.seq++);
          m.set(k, e);
          fresh.push(e);
        }
      }
      if (!seen.has(e)) {
        seen.add(e);
        wanted.push(e);
      }
    }
    // Pin the new set before releasing the old one so shared tiles never become evictable in between.
    const previous = slot !== null ? (this.slots.get(slot) ?? []) : [];
    if (slot !== null) {
      for (const e of wanted) e.pins++;
      for (const e of previous) e.pins--;
      this.slots.set(slot, wanted);
    }
    if (permanent) for (const e of wanted) e.permanent = true;
    for (const e of wanted) e.lastUse = this.tick;

    // Make room for the new entries (synchronously, in call order).
    const charging = charge !== null && !this.charges.has(charge.owner);
    let need = charging ? charge.bytes : 0;
    for (const e of fresh) need += this.cost(e);
    const used = this.bytesUsed + this.chargedBytes;
    // (The slot's own booking is less by what it pins now: `slots` holds the new set already.)
    const booked = this.unspent();
    if (used + need > this.budgetBytes || used + booked + need > this.ceilingBytes) {
      const victims = this.evictable(seen);
      let freed = 0;
      let k = 0;
      while ((used - freed + need > this.budgetBytes || used + booked - freed + need > this.ceilingBytes) && k < victims.length) freed += this.cost(victims[k++]!);
      if (used + booked - freed + need > this.ceilingBytes) {
        // Undo the pin change and refuse: the caller asked for more than the budget can hold.
        if (slot !== null) {
          for (const e of previous) e.pins++;
          for (const e of wanted) e.pins--;
          if (previous.length > 0) this.slots.set(slot, previous);
          else this.slots.delete(slot);
        }
        return new TileBudgetError(need, this.ceilingBytes, used + booked, freed);
      }
      for (let i = 0; i < k; i++) this.remove(victims[i]!);
    }
    if (charging) {
      this.charges.set(charge.owner, charge.bytes);
      this.chargedBytes += charge.bytes;
    }
    for (const e of fresh) {
      e.ref.maps[e.level]!.set(e.num, e);
      this.all.add(e);
      this.bytesUsed += this.cost(e);
      e.promise = this.load(e);
    }
    this.shrink();
    this.placing = true;
    this.counted();
    this.placing = false;
    return Promise.all(wanted.map((e) => e.promise!)).then(() => undefined);
  }

  /**
   * Release a slot: its pins are dropped (the tiles become evictable). The slot's name may be used again.
   */
  releaseSlot(slot: string): void {
    const previous = this.slots.get(slot);
    if (!previous) return;
    for (const e of previous) e.pins--;
    this.slots.delete(slot);
    this.shrink();
    this.counted();
  }

  /** What nobody pins, the least recently used first. */
  private evictable(but: ReadonlySet<TileEntry> | null = null): TileEntry[] {
    const out: TileEntry[] = [];
    for (const e of this.all) if (e.pins === 0 && !e.permanent && !but?.has(e)) out.push(e);
    return out.sort((a, b) => a.lastUse - b.lastUse || a.seq - b.seq);
  }

  /** An elastic store above its budget gives back what nobody pins. */
  private shrink(): void {
    if (this.ceilingBytes === this.budgetBytes || this.bytesUsed + this.chargedBytes <= this.budgetBytes) return;
    for (const e of this.evictable()) {
      if (this.bytesUsed + this.chargedBytes <= this.budgetBytes) return;
      this.remove(e);
    }
  }

  /** Bytes booked and not pinned yet by the slots they were booked for. */
  private unspent(): number {
    let n = 0;
    for (const b of this.bookings.values()) {
      const held = new Set<TileEntry>();
      for (const slot of b.slots) for (const e of this.slots.get(slot) ?? []) held.add(e);
      let bytes = b.bytes;
      for (const e of held) if (b.counts(e)) bytes -= this.cost(e);
      if (bytes > 0) n += bytes;
    }
    return n;
  }

  /**
   * Promise `owner` that `slots` may come to pin as much as `most` costs, tiles of its layers beyond level `held` (and charge
   * `charge`, unless its owner is charged already), or the refusal, with nothing changed. A booking of the same owner is
   * replaced. What the slots pin of other layers, or of the levels their body is held whole in, spends nothing of it.
   */
  book(owner: string, most: readonly TileRequest[], held: number, slots: readonly string[], charge: BudgetCharge | null = null): TileBudgetError | null {
    const layers = new Set(most.map((r) => r.ref));
    const before = this.bookings.get(owner);
    this.bookings.delete(owner);
    const used = this.bytesUsed + this.chargedBytes + this.unspent();
    this.bookings.set(owner, { bytes: this.costOf(most), slots, counts: (e) => e.level > held && layers.has(e.ref) });
    const extra = charge !== null && !this.charges.has(charge.owner) ? charge.bytes : 0;
    const need = this.bytesUsed + this.chargedBytes + this.unspent() - used + extra;
    if (used + need > this.ceilingBytes) {
      let evictable = 0;
      for (const e of this.evictable()) evictable += this.cost(e);
      if (used + need - evictable > this.ceilingBytes) {
        if (before) this.bookings.set(owner, before);
        else this.bookings.delete(owner);
        return new TileBudgetError(need, this.ceilingBytes, used, evictable);
      }
    }
    if (extra > 0) this.chargeNow(charge!.owner, extra);
    return null;
  }

  unbook(owner: string): void {
    this.bookings.delete(owner);
  }

  /** Bytes the tiles of a request cost, whether they are here or not. */
  costOf(requests: readonly TileRequest[]): number {
    let n = 0;
    for (const r of requests) n += this.shared ? ENTRY_OVERHEAD : r.ref.bytesPerTile;
    return n;
  }

  /** Charge `bytes` under `owner` WITHOUT a budget test (memory that is allocated already); nothing when the owner is charged. */
  chargeNow(owner: string, bytes: number): void {
    if (this.charges.has(owner)) return;
    this.charges.set(owner, bytes);
    this.chargedBytes += bytes;
  }

  /** Give back what was charged under `owner` (nothing when it holds no charge). */
  uncharge(owner: string): void {
    const bytes = this.charges.get(owner);
    if (bytes === undefined) return;
    this.charges.delete(owner);
    this.chargedBytes -= bytes;
  }

  /** Bytes charged under `owner` (0 when none). */
  chargeOf(owner: string): number {
    return this.charges.get(owner) ?? 0;
  }

  /** Bytes of the budget the tiles of the layers `refs` take (resident and in flight). */
  bytesOf(refs: readonly LayerRef[]): number {
    let n = 0;
    for (const e of this.all) if (refs.includes(e.ref)) n += this.cost(e);
    return n;
  }

  /** Names of the slots that pin at least one tile of `refs` (a body's layers). */
  slotsHolding(refs: readonly LayerRef[]): string[] {
    const out: string[] = [];
    for (const [name, list] of this.slots) if (list.some((e) => refs.includes(e.ref))) out.push(name);
    return out.sort();
  }

  /**
   * Remove every entry of the layers `refs` from the cache (a body released by lazy residency): permanent and
   * pinned ones included, pending loads discard their result. The slots that pinned them keep only their other
   * tiles.
   */
  dropLayers(refs: readonly LayerRef[]): void {
    for (const [name, list] of this.slots) {
      const kept = list.filter((e) => !refs.includes(e.ref));
      if (kept.length !== list.length) {
        for (const e of list) if (refs.includes(e.ref)) e.pins--;
        if (kept.length) this.slots.set(name, kept);
        else this.slots.delete(name);
      }
    }
    for (const e of [...this.all]) if (refs.includes(e.ref)) this.remove(e);
    this.counted();
  }

  private remove(e: TileEntry): void {
    if (e.removed) return;
    e.removed = true;
    e.ref.maps[e.level]?.delete(e.num);
    this.all.delete(e);
    this.bytesUsed -= this.cost(e);
    if (this.shared && e.sharedHeld) {
      e.sharedHeld = false;
      this.shared.release({ tileset: e.ref.tileset, layer: e.ref.layer, face: e.face, level: e.level, x: e.x, y: e.y });
    }
    if (e.state === 'resident') e.ref.generation++;
    e.q = null;
    e.data = null;
  }

  private async load(e: TileEntry): Promise<void> {
    const key = { face: e.face as FaceId, level: e.level, x: e.x, y: e.y };
    if (this.shared) return this.loadShared(e);
    try {
      const bytes = await this.source.tile(e.ref.tileset, e.ref.layer, key);
      if (bytes === null) throw new Error(`tile ${e.ref.tileset}/${e.ref.layer}/${e.face}/${e.level}/${e.x}/${e.y}: the tile source returned no data for a tile the manifest promises`);
      // With an intake the answer waits for its slice: nothing of it is decoded in the task it arrived in.
      const intake = this.intake;
      if (intake) await intake.enter(e.ref.sampleBytes);
      try {
        // (dropped while it waited: a released body, an eviction)
        if (intake && e.removed) return;
        const raster = await decodeTileFile(bytes);
        if (e.removed) return;
        if (e.ref.kind === 'height') {
          if (raster.kind !== 'height' || raster.width !== HEIGHT_TILE_STORED || raster.height !== HEIGHT_TILE_STORED || raster.border !== HEIGHT_TILE_BORDER)
            throw new Error(`tile ${e.ref.tileset}/${e.ref.layer}/${e.face}/${e.level}/${e.x}/${e.y}: expected a ${HEIGHT_TILE_STORED}x${HEIGHT_TILE_STORED} FRT1 height tile with a 1-sample border`);
          const n = raster.heights.length;
          const q = new Int16Array(n);
          const inv = 1 / raster.scale;
          for (let i = 0; i < n; i++) q[i] = Math.round((raster.heights[i]! - raster.offset) * inv);
          e.q = q;
          e.scale = raster.scale;
          e.offset = raster.offset;
          e.hMin = raster.hMin;
          e.hMax = raster.hMax;
        } else {
          if (raster.kind !== 'u8' || raster.width !== IMAGE_TILE_SIZE || raster.height !== IMAGE_TILE_SIZE || raster.channels !== e.ref.channels)
            throw new Error(`tile ${e.ref.tileset}/${e.ref.layer}/${e.face}/${e.level}/${e.x}/${e.y}: expected a ${IMAGE_TILE_SIZE}x${IMAGE_TILE_SIZE}x${e.ref.channels} FRT1 u8 tile`);
          e.data = raster.data;
        }
        e.state = 'resident';
        if (e.ref.onResident) e.ref.onResident(e);
        e.ref.generation++;
      } finally {
        intake?.leave();
      }
    } catch (err) {
      this.remove(e);
      throw err;
    }
  }

  /** A tile taken from the shared store: its decoded samples as they are there (no copy, no decode). */
  private async loadShared(e: TileEntry): Promise<void> {
    const id = { tileset: e.ref.tileset, layer: e.ref.layer, face: e.face, level: e.level, x: e.x, y: e.y };
    try {
      const t = await this.shared!.acquire(id);
      if (t !== null && e.removed) {
        this.shared!.release(id);
        return;
      }
      if (t !== null) e.sharedHeld = true;
      if (t === null) throw new Error(`tile ${e.ref.tileset}/${e.ref.layer}/${e.face}/${e.level}/${e.x}/${e.y}: the shared tile store has no data for a tile the manifest promises`);
      // With an intake: placed in its slices as a decoded file is (its seams are this thread's work all the same).
      const intake = this.intake;
      if (intake) await intake.enter(e.ref.sampleBytes);
      try {
        // (dropped while it waited: `remove` gave the shared tile back)
        if (intake && e.removed) return;
        if (e.ref.kind === 'height') {
          if (t.kind !== 'height' || t.q.length !== HEIGHT_TILE_STORED * HEIGHT_TILE_STORED) throw new Error(`tile ${id.tileset}/${id.layer}: the shared store holds no ${HEIGHT_TILE_STORED}x${HEIGHT_TILE_STORED} height tile there`);
          e.q = t.q;
          e.sharedQ = true;
          e.scale = t.scale;
          e.offset = t.offset;
          e.hMin = t.hMin;
          e.hMax = t.hMax;
        } else {
          if (t.kind !== 'u8' || t.channels !== e.ref.channels || t.data.length !== IMAGE_TILE_SIZE * IMAGE_TILE_SIZE * t.channels) throw new Error(`tile ${id.tileset}/${id.layer}: the shared store holds no matching u8 tile there`);
          e.data = t.data;
        }
        e.state = 'resident';
        if (e.ref.onResident) e.ref.onResident(e);
        e.ref.generation++;
      } finally {
        intake?.leave();
      }
    } catch (err) {
      this.remove(e);
      throw err;
    }
  }
}
