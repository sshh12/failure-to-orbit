/**
 * The order in which material textures cross the network, are decoded and reach the GPU. No GPU and no DOM
 * here: what touches them is handed in (`TextureIo`), so the order is tested headless.
 *
 *  - A MAP is one texture a material refers to. It may have a REDUCED COPY (a smaller file made from the same
 *    bake). Then the reduced copy is fetched, decoded and shown first, and the full map replaces it in place.
 *  - COARSE FIRST ON THE LINK: no full map is asked for while a reduced one is still on its way, whichever map
 *    it belongs to. A scene's reduced maps therefore arrive together, ahead of the megabytes of the full ones.
 *  - DECODED FULL MAPS ARE NOT PILED UP: a full map waits as it came (compressed) until one of `decodeAhead`
 *    places is free; a place is held from the start of the decode to the last row written. Reduced copies are
 *    decoded as they arrive (a sixteenth of the texels each). When places free, the map asked for first goes.
 *  - NOTHING IS CREATED IN A FRAME (round core-textures): a texture and its view are made
 *    when its decode has ended, in the decode's own turn; a frame's work on it is writes alone.
 *  - A FRAME'S WRITES ARE A BUDGET OF BYTES HANDED TO THE GPU (`upload()`, once per frame): a band of level 0
 *    (whole rows, at most `pieceTexels` texels, never more than the budget's texels, and no more rows than the
 *    frame has room for) costs its rows x width x 4; a mip level, made from the level above it on the GPU, costs
 *    its own texels x 4. A frame writes pieces while they fit; its first piece always goes (a mip level larger
 *    than the budget goes alone in a frame of its own; so does a single row larger than it). The
 *    mip chain is made LEVEL BY LEVEL, at most one level of a texture in a frame, never with the chain in one
 *    frame. The page's time of the writes is measured for the read-out only: a band costs the page almost
 *    nothing and the GPU process its whole copy, so no decision rests on it.
 *  - THE ORDER: reduced copies first, then full maps, each in the order they were asked for (a feature asks the
 *    nearest first). A piece that does not fit ends the frame: nothing asked later passes a map asked earlier,
 *    except that a texture that has made its mip level of the frame lets the next one write.
 *  - ONE BUDGET A FRAME FOR THE STORE AND THE FEATURES' GEOMETRY: `take(bytes, label)` counts a feature's own
 *    writes in the same frame's budget (the frame's first write, the store's or a feature's, always goes). The
 *    store writes at the frame's beginning (the renderer's `core.textures`, before the features' `prepare`): a
 *    feature takes what the store left.
 *  - EVERY FRAME'S WRITES ARE NAMED: `writesSince(ms)` gives the recent frames that wrote, each with its bytes and,
 *    by texture label, the bytes, bands and mip levels written and those left.
 *  - A TEXTURE IS SHOWN WHOLE: `show` is called when its last mip level is made - before that the material keeps
 *    what stood in for it (its reduced copy, itself shown whole, or the store's neutral texture), so no frame
 *    samples a level that is not written.
 *  - A map counts as pending until its full map is shown (or has failed, which is reported): a reduced map on
 *    screen is a stage, not the end. It counts as unseen until its first stage is shown or has failed: a scene does not
 *    wait for a file that cannot be had.
 *
 *  THE MESH STORE WRITES BANDS (textures.ts: the default piece, 64 rows of a 2048-wide map). A band written with
 *  an origin is, to the byte, the whole copy's rows, and every library texture at rest is the old way's at every
 *  mip level.
 */
import { mipCount } from '../util/gpu';

export interface TextureIo<Enc, Img, Tex> {
  /** The file as it came (compressed). Rejects with the word for the error list (`HTTP 404`). */
  fetch(url: string): Promise<Enc>;
  /** Decode, off the thread that renders. */
  decode(encoded: Enc): Promise<{ image: Img; width: number; height: number }>;
  /** The texture's label in the device and in the read-out (the mesh store's: `mesh.tex.<url>`). */
  label(url: string): string;
  /**
   * A texture of that size with its whole mip chain, and the view it will be shown by. Called when the image's
   * decode has ended, in the decode's own turn - never inside `upload`.
   */
  create(url: string, width: number, height: number, srgb: boolean): Tex;
  /** Rows `row .. row + rows - 1` of the image into level 0. */
  write(texture: Tex, image: Img, width: number, row: number, rows: number): void;
  /** Mip level `level` (1 ..) made from level `level - 1`, which is whole. */
  mip(texture: Tex, level: number): void;
  /** Every row of the image is written: the image is let go. */
  release(image: Img): void;
  destroy(texture: Tex): void;
  /** Writes may begin (the mip pipelines exist, so that a mip level creates nothing in its frame). */
  ready(): boolean;
  /** Milliseconds of the page's clock, for the read-out (no decision rests on it). */
  now(): number;
}

export interface TextureLoadOptions {
  /** Most texels written in one band (default DEFAULT_PIECE_TEXELS); a band never holds more than the budget. */
  pieceTexels?: number;
  /** Full maps decoded or being decoded and not yet written whole (default 2). */
  decodeAhead?: number;
  /** Bytes handed to the GPU a frame (default TEXTURE_UPLOAD_BYTES_PER_FRAME). */
  budgetBytes?: number;
}

/** What a frame wrote of one texture. */
export interface TextureFrameWrite {
  /** The texture's label (`mesh.tex.<url>`). */
  label: string;
  /** Bytes written to it in the frame: its bands' rows x width x 4 and its mip level's texels x 4. */
  bytes: number;
  /** Bands of level 0 written in the frame, and those left after it (at the frame's band size). */
  bands: number;
  bandsLeft: number;
  /** Mip levels made in the frame (0 or 1), and those left after it. */
  mips: number;
  mipsLeft: number;
}

/** One frame's writes: the store's by texture, and what features took of the same budget. */
export interface TextureUploadFrame {
  /** The store's count of frames (one `upload()` a frame). */
  frame: number;
  /** The page's clock at the frame's beginning (`upload()`), ms. */
  at: number;
  /** The frame's budget, bytes. */
  budget: number;
  /** Bytes written in the frame: the store's and the features'. */
  bytes: number;
  textures: TextureFrameWrite[];
  /** Bytes features took of the frame's budget (`take`), by the label they gave. */
  features: { label: string; bytes: number }[];
}

export interface TextureUploadStats {
  /** Pieces written so far (bands and mip levels), and textures written whole (every level). */
  pieces: number;
  images: number;
  /** Bytes the store has written so far. */
  bytes: number;
  /** The frame's budget now, bytes. */
  budget: number;
  /** The most bytes one frame held (the store's and the features'), and the most pieces. */
  maxFrameBytes: number;
  maxPieces: number;
  /** The page's time of the last frame's writes and of the dearest frame, ms (a record, not a budget). */
  lastMs: number;
  maxMs: number;
}

type Stage = 'coarse' | 'full';

interface MapState<Tex> {
  show: (texture: Tex, stage: Stage) => void;
  /** Nothing of the map is on screen yet. */
  unseen: boolean;
  /** Its first stage is shown, or has failed. */
  onSeen: () => void;
  /** The full map is shown or has failed: the map is no longer pending. */
  done: boolean;
  /** Nobody waits for it: it is counted in `behind` and in nothing else. */
  behind: boolean;
  coarse: Tex | null;
}

interface Job<Enc, Img, Tex> {
  map: MapState<Tex>;
  stage: Stage;
  url: string;
  label: string;
  srgb: boolean;
  /** The order of the ask (reduced copy and full map of one ask share it). */
  seq: number;
  encoded: Enc | null;
  image: Img | null;
  width: number;
  height: number;
  texture: Tex | null;
  /** Rows of level 0 written. */
  row: number;
  /** The texture's mip levels, and the next one to make (1 ..; `levels` when every level is whole). */
  levels: number;
  level: number;
}

/** 64 rows of a 2048-wide map: a 2048^2 map goes up in 32 bands, a 512^2 one in two. */
export const DEFAULT_PIECE_TEXELS = 2048 * 64;
/**
 * Bytes handed to the GPU a frame by the mesh store's texture writes (and the features' geometry that takes from
 * the same budget): 2 MiB, four bands of a 2048-wide map. MEASURED: the GPU process spends 0.29 to 0.46 ms per MiB of bands
 * in its WebGPU batches (0.83 in the noisiest fit), 0.03 to 0.10 ms per MiB of mip levels, about 1 ms of its own a
 * frame. The page's uploads were allowed 2 ms a frame: the same 2 ms of the GPU process at the
 * dearest rate is 2.4 MiB, rounded down to 2 MiB (no display interval of 33 ms at any budget measured, to 16 MiB).
 */
export const TEXTURE_UPLOAD_BYTES_PER_FRAME = 2 << 20;
/**
 * The page-time figure the budget was once given in, kept as its unit for `setUploadBudget(ms)`: 2 ms is the
 * default budget of bytes, 8 ms (a held transit) four times it.
 */
export const DEFAULT_UPLOAD_BUDGET_MS = 2;
/** Frames that wrote, kept for `writesSince`. */
const RECENT_FRAMES = 64;

const levelBytes = (width: number, height: number, level: number): number => Math.max(1, width >> level) * Math.max(1, height >> level) * 4;

export class TextureLoads<Enc, Img, Tex> {
  private readonly pieceTexels: number;
  private readonly decodeAhead: number;
  private budgetBytes: number;
  private pendingMaps = 0;
  private startedMaps = 0;
  private unseenMaps = 0;
  private behindMaps = 0;
  private readonly inBehind = new Map<string, MapState<Tex>>();
  private asks = 0;
  /** Reduced maps on the link. */
  private coarseOnLink = 0;
  /** Full maps that wait for the link to be free of reduced ones. */
  private readonly heldFull: Job<Enc, Img, Tex>[] = [];
  /** Files that have arrived and wait for a place to be decoded in. */
  private readonly arrived: Job<Enc, Img, Tex>[] = [];
  /** Places taken by full maps: decoding, or decoded and not yet written whole. */
  private places = 0;
  /** Textures made and not yet whole, in the order they are written: reduced copies, then full maps, by ask. */
  private readonly writing: Job<Enc, Img, Tex>[] = [];
  private frameNo = 0;
  /** This frame's writes (the store's at its beginning, the features' takes after). */
  private frame: TextureUploadFrame | null = null;
  /** The last frames that wrote. */
  private readonly recent: TextureUploadFrame[] = [];
  readonly stats: TextureUploadStats;

  constructor(
    private readonly io: TextureIo<Enc, Img, Tex>,
    private readonly reportError: (message: string) => void,
    options: TextureLoadOptions = {},
  ) {
    this.pieceTexels = Math.max(1, Math.floor(options.pieceTexels ?? DEFAULT_PIECE_TEXELS));
    this.decodeAhead = Math.max(1, Math.floor(options.decodeAhead ?? 2));
    this.budgetBytes = Math.max(0, Math.floor(options.budgetBytes ?? TEXTURE_UPLOAD_BYTES_PER_FRAME));
    this.stats = { pieces: 0, images: 0, bytes: 0, budget: this.budgetBytes, maxFrameBytes: 0, maxPieces: 0, lastMs: 0, maxMs: 0 };
  }

  /** Maps asked for whose full map is not yet shown. */
  pending(): number {
    return this.pendingMaps;
  }

  /** Maps asked for so far. */
  started(): number {
    return this.startedMaps;
  }

  /** Maps whose first stage (the reduced copy, or the full map of one without) is still on its way. */
  unseen(): number {
    return this.unseenMaps;
  }

  /** Maps that nobody waits for (`request`), on their way: in none of the counts above. */
  behind(): number {
    return this.behindMaps;
  }

  /** Bytes handed to the GPU a frame, from the next piece on. */
  setBudgetBytes(bytes: number): void {
    this.budgetBytes = Math.max(0, Math.floor(bytes));
    this.stats.budget = this.budgetBytes;
  }

  /**
   * Ask for a map. `show` is called with the reduced copy's texture when there is one and it is whole (stage
   * 'coarse'), and with the full map's (stage 'full'); the reduced texture is destroyed after the second call.
   * Resolves when the first of the two is shown or has failed. `behind`: nobody waits for it, until somebody does (`wanted`).
   */
  request(url: string, coarseUrl: string | null, srgb: boolean, show: (texture: Tex, stage: Stage) => void, behind = false): Promise<void> {
    let onSeen: () => void = () => undefined;
    const seen = new Promise<void>((resolve) => (onSeen = resolve));
    const map: MapState<Tex> = { show, unseen: true, onSeen, done: false, behind, coarse: null };
    if (behind) {
      this.behindMaps++;
      this.inBehind.set(url, map);
    } else this.count(map);
    const seq = this.asks++;
    const job = (stage: Stage, u: string): Job<Enc, Img, Tex> => ({ map, stage, url: u, label: this.io.label(u), srgb, seq, encoded: null, image: null, width: 0, height: 0, texture: null, row: 0, levels: 0, level: 1 });
    const full = job('full', url);
    if (coarseUrl !== null) this.fetch(job('coarse', coarseUrl));
    if (this.coarseOnLink > 0) this.heldFull.push(full);
    else this.fetch(full);
    return seen;
  }

  /** Somebody waits for a map from now on that nobody waited for. */
  wanted(url: string): void {
    const map = this.inBehind.get(url);
    if (!map) return;
    this.inBehind.delete(url);
    map.behind = false;
    if (map.done) return;
    this.behindMaps--;
    this.count(map);
  }

  private count(map: MapState<Tex>): void {
    this.startedMaps++;
    this.pendingMaps++;
    if (map.unseen) this.unseenMaps++;
  }

  /**
   * Take `bytes` of this frame's budget for a write of the caller's own (a feature's geometry, written by it
   * before its `createModel`): true when they fit what the frame has left, or when nothing has been written in
   * the frame yet; they are then counted, under `label`. False: the caller writes them in a later frame.
   */
  take(bytes: number, label: string): boolean {
    const f = this.frame ?? this.beginFrame();
    if (f.bytes > 0 && f.bytes + bytes > this.budgetBytes) return false;
    f.bytes += bytes;
    f.features.push({ label, bytes });
    if (f.bytes > this.stats.maxFrameBytes) this.stats.maxFrameBytes = f.bytes;
    return true;
  }

  /** The frames that wrote anything since `sinceMs` of the page's clock (their beginning at or after it), oldest first; at most the last 64. */
  writesSince(sinceMs: number): TextureUploadFrame[] {
    const out = this.recent.filter((f) => f.at >= sinceMs);
    if (this.frame && this.frame.bytes > 0 && this.frame.at >= sinceMs) out.push(this.frame);
    return out;
  }

  /** Once per frame, at its beginning: the frame's budget begins, and decoded images are written into their textures, piece by piece, inside it. */
  upload(): void {
    const f = this.beginFrame();
    if (this.writing.length === 0 || !this.io.ready()) return;
    const t0 = this.io.now();
    const budget = this.budgetBytes;
    const room = (bytes: number): boolean => f.bytes === 0 || f.bytes + bytes <= budget;
    let pieces = 0;
    // (Over a copy: a texture leaves the list in the frame it is whole.)
    write: for (const job of this.writing.slice()) {
      const bandRows = this.bandRows(job.width);
      let note: TextureFrameWrite | null = null;
      /** A piece is written: counted in the frame, and in the texture's line with what is left after it. */
      const noted = (bytes: number): TextureFrameWrite => {
        f.bytes += bytes;
        this.stats.bytes += bytes;
        pieces++;
        if (!note) f.textures.push((note = { label: job.label, bytes: 0, bands: 0, bandsLeft: 0, mips: 0, mipsLeft: 0 }));
        note.bytes += bytes;
        note.bandsLeft = Math.ceil((job.height - job.row) / bandRows);
        note.mipsLeft = job.levels - job.level;
        return note;
      };
      while (job.row < job.height) {
        // A band of whole rows, at most a band's and at most what the frame has left (a frame's first band whole).
        const rowBytes = job.width * 4;
        const rows = Math.min(job.height - job.row, bandRows, f.bytes === 0 ? bandRows : Math.floor((budget - f.bytes) / rowBytes));
        if (rows < 1) break write;
        const bytes = rows * rowBytes;
        this.io.write(job.texture!, job.image!, job.width, job.row, rows);
        job.row += rows;
        noted(bytes).bands++;
        if (job.row >= job.height) {
          this.io.release(job.image!);
          job.image = null;
          if (job.stage === 'full') {
            this.places--;
            this.decodeNext();
          }
        }
      }
      // The mip chain, at most a level of this texture in the frame.
      if (job.level < job.levels) {
        const bytes = levelBytes(job.width, job.height, job.level);
        if (!room(bytes)) break write;
        this.io.mip(job.texture!, job.level);
        job.level++;
        noted(bytes).mips++;
      }
      if (job.level >= job.levels) {
        this.writing.splice(this.writing.indexOf(job), 1);
        this.stats.images++;
        this.shown(job);
      }
    }
    const ms = this.io.now() - t0;
    this.stats.pieces += pieces;
    if (pieces > 0) this.stats.lastMs = ms;
    if (ms > this.stats.maxMs) this.stats.maxMs = ms;
    if (pieces > this.stats.maxPieces) this.stats.maxPieces = pieces;
    if (f.bytes > this.stats.maxFrameBytes) this.stats.maxFrameBytes = f.bytes;
  }

  /** Rows of a band of a `width`-wide image: at most `pieceTexels` texels and the budget's bytes, at least one row. */
  private bandRows(width: number): number {
    return Math.max(1, Math.floor(Math.min(this.pieceTexels, this.budgetBytes / 4) / width));
  }

  /** A new frame's record (the last one kept if it wrote; one that wrote nothing is used again). */
  private beginFrame(): TextureUploadFrame {
    const last = this.frame;
    if (last && last.bytes === 0) {
      last.frame = ++this.frameNo;
      last.at = this.io.now();
      last.budget = this.budgetBytes;
      return last;
    }
    if (last) {
      this.recent.push(last);
      if (this.recent.length > RECENT_FRAMES) this.recent.shift();
    }
    return (this.frame = { frame: ++this.frameNo, at: this.io.now(), budget: this.budgetBytes, bytes: 0, textures: [], features: [] });
  }

  private fetch(job: Job<Enc, Img, Tex>): void {
    if (job.stage === 'coarse') this.coarseOnLink++;
    this.io.fetch(job.url).then(
      (encoded) => {
        job.encoded = encoded;
        this.arrived.push(job);
        this.offLink(job);
        this.decodeNext();
      },
      (e: unknown) => {
        this.failed(job, e);
        this.offLink(job);
      },
    );
  }

  /** A reduced map has left the link: with the last of them, the full maps that were held are asked for. */
  private offLink(job: Job<Enc, Img, Tex>): void {
    if (job.stage !== 'coarse') return;
    this.coarseOnLink--;
    if (this.coarseOnLink > 0) return;
    for (const full of this.heldFull.splice(0)) this.fetch(full);
  }

  /** Decode what has arrived: every reduced copy at once (they are small), a full map when a place is free - the one asked for first. */
  private decodeNext(): void {
    for (;;) {
      let next = -1;
      for (let i = 0; i < this.arrived.length; i++) {
        const job = this.arrived[i]!;
        if (job.stage === 'full' && this.places >= this.decodeAhead) continue;
        if (next < 0 || job.stage === 'coarse' || job.seq < this.arrived[next]!.seq) next = i;
        if (job.stage === 'coarse') break;
      }
      if (next < 0) return;
      const job = this.arrived.splice(next, 1)[0]!;
      const full = job.stage === 'full';
      const encoded = job.encoded!;
      job.encoded = null;
      // A reduced copy whose full map is already shown has nothing left to stand in for.
      if (!full && job.map.done) continue;
      if (full) this.places++;
      this.io.decode(encoded).then(
        (d) => this.decoded(job, d.image, d.width, d.height),
        (e: unknown) => {
          if (full) this.places--;
          this.failed(job, e);
          this.decodeNext();
        },
      );
    }
  }

  /** The decode has ended (its own turn, outside any frame): the texture and its view are made now, and the image waits for its frames. */
  private decoded(job: Job<Enc, Img, Tex>, image: Img, width: number, height: number): void {
    if (job.stage === 'coarse' && job.map.done) {
      this.io.release(image);
      return;
    }
    job.image = image;
    job.width = width;
    job.height = height;
    job.levels = mipCount(width, height);
    job.texture = this.io.create(job.url, width, height, job.srgb);
    // In the order of writing: reduced copies first, then full maps, each by its ask.
    const key = (j: Job<Enc, Img, Tex>): number => (j.stage === 'coarse' ? 0 : 1) * 2 ** 40 + j.seq;
    let at = this.writing.length;
    while (at > 0 && key(this.writing[at - 1]!) > key(job)) at--;
    this.writing.splice(at, 0, job);
  }

  private shown(job: Job<Enc, Img, Tex>): void {
    const map = job.map;
    const texture = job.texture!;
    if (job.stage === 'coarse') {
      if (map.done) {
        this.io.destroy(texture);
        return;
      }
      map.coarse = texture;
      map.show(texture, 'coarse');
      this.seen(map);
      return;
    }
    map.show(texture, 'full');
    this.seen(map);
    this.finish(map);
  }

  private seen(map: MapState<Tex>): void {
    if (!map.unseen) return;
    map.unseen = false;
    if (!map.behind) this.unseenMaps--;
    map.onSeen();
  }

  private over(map: MapState<Tex>): void {
    map.done = true;
    if (map.behind) this.behindMaps--;
    else this.pendingMaps--;
  }

  /** The map is no longer pending; its reduced texture, if one is on screen, is given back. */
  private finish(map: MapState<Tex>): void {
    if (map.done) return;
    this.over(map);
    if (map.coarse) {
      this.io.destroy(map.coarse);
      map.coarse = null;
    }
  }

  private failed(job: Job<Enc, Img, Tex>, e: unknown): void {
    this.reportError(`texture ${job.url}: ${e instanceof Error ? e.message : String(e)}`);
    // A reduced copy that fails leaves the map waiting for its full one, but holds up no scene (the full one may be kept
    // off the link until that scene is shown); a full map that fails ends the wait (the error is on the page's list),
    // with whatever stands in for it left on screen.
    const map = job.map;
    if (job.stage === 'full' && !map.done) this.over(map);
    this.seen(map);
  }
}
