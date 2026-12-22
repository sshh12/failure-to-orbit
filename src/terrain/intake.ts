/**
 * THE INTAKE OF TILES: what a tile source answers is taken up (inflated, decoded, placed in the cache, its seams
 * reconciled) in SLICES OF A STATED SIZE, with a turn of the event loop between two slices.
 *
 * THE TURN IS GIVEN, NEVER TAKEN (the lead's word of 2026-12-03). The height authority is deterministic and
 * headless: it owns no clock, no timer and no channel, in the golden flight and on the server as on a page. A
 * host that draws frames hands a `YieldTurn` in (`TerrainProviderOptions.yieldTurn`: a function that resolves in
 * a later task, made where the clocks live - src/app, the render's side), and only then is there an intake.
 * WITHOUT ONE NOTHING HERE RUNS: an answer is taken up where it arrives, exactly as before the intake existed
 * (the store holds no intake at all), so the mission, the server and every headless suite are what they were.
 *
 * Why. A body's resident pyramid is some hundreds of tiles (the Earth's 1,020, the Moon's 510: 99.7 MB of files,
 * 170 MB inflated), and a source that has them answers them all within the same half second (the page's reader of
 * packs from its memory, a dev server from the disk). Each answer taken up where it arrives is about half a
 * millisecond of the thread (inflate 0.31 to 0.41 ms, the delta decode 0.07 to 0.09, the counts 0.07 to 0.08, the
 * seams 0.12 to 0.17 of a height tile; tools/terrain-core/intake-probe.ts), in eight to ten short tasks and
 * forty to fifty promise jobs a tile, one behind the other with no pause: 95 % of the thread for 0.7 s, in which
 * a chain of immediates beside the load got ten turns, and a browser drew a frame every tenth of a second (run
 * m4 of app-integration-1: nine consecutive frames of 33 to 117 ms, no task of 50 ms among them). No single task
 * was long; there were thousands, queued ahead of every frame.
 *
 * How. An answer that arrives only WAITS here (`enter`: no work in the task it arrived in). A slice admits the
 * arrivals that wait, in the order they came, up to `sliceBytes` of decoded samples (always one at least); they
 * are taken up together; when the last of them has left (`leave`), the host's turn is awaited and the next slice
 * begins in it. So between two turns that a frame, an input event or another task can use lies the work of ONE
 * slice at most, however many answers arrived at once, and the first slice begins in a turn of its own too.
 *
 * What it does not change: which tiles a request reads and when it asks for them (every ask of a request still
 * leaves in the call that made it: a reader of packs merges the neighbouring ranges of one turn), what a tile
 * holds once it is resident, and the cache's decisions (taken in the call, before any answer). The order in which
 * tiles become resident was never part of an answer (the seams' canonical values are a function of the files).
 */
import { HEIGHT_TILE_STORED } from '../core/geo/tileCodec';

/**
 * A turn of the event loop, GIVEN BY THE HOST: it resolves in a LATER TASK (after the I/O, the input and the
 * frame that were due), never in the same run of promise jobs - a burst of promise continuations does not let a
 * frame through.
 */
export type YieldTurn = () => Promise<void>;

/**
 * THE SIZE OF A SLICE, bytes of decoded samples: two height tiles (259 x 259 counts of two bytes, 134,162 B
 * each: about a millisecond of a thread with their inflate and their seams), or four tiles of a land-cover
 * layer (65,536 B each).
 */
export const INTAKE_SLICE_BYTES = 2 * HEIGHT_TILE_STORED * HEIGHT_TILE_STORED * 2;

/** What the intake has done so far (`TerrainDiagnostics.intake`). */
export interface IntakeStats {
  /** The bound of a slice, bytes of decoded samples. */
  sliceBytes: number;
  /** Slices begun, each in a turn of its own: the turns the host was asked for and gave. */
  slices: number;
  /** Arrivals taken up, and their decoded bytes. */
  tiles: number;
  bytes: number;
  /** The most that one slice took up (the longest run of work between two turns), in tiles and in decoded bytes (a step's weight included). */
  longestSliceTiles: number;
  longestSliceBytes: number;
  /** Arrivals that wait for a slice now, and those of the open slice that are being taken up. */
  waiting: number;
  open: number;
  /** Steps of the authority's own work taken up in slices of their own (a field's build: `enterStep`), not counted in `tiles` and `bytes`. */
  steps: number;
}

export class TileIntake {
  /** Arrivals that wait for a slice, in the order they came (from `head`). */
  private waiting: { bytes: number; go: () => void; step: boolean }[] = [];
  private steps = 0;
  private head = 0;
  /** Arrivals of the open slice that have not left yet. */
  private open = 0;
  /** A turn was asked for and has not come yet. */
  private turning = false;
  private slices = 0;
  private tiles = 0;
  private bytes = 0;
  private longestSliceTiles = 0;
  private longestSliceBytes = 0;

  constructor(
    /** The host's turn (the module comment: THE TURN IS GIVEN). */
    private readonly yieldTurn: YieldTurn,
    readonly sliceBytes: number = INTAKE_SLICE_BYTES,
  ) {}

  /**
   * An arrival of `bytes` decoded bytes waits for its slice: the promise resolves inside it. The caller takes the
   * arrival up then and says `leave()` when it is done with it (also when it failed or was no longer wanted).
   */
  enter(bytes: number): Promise<void> {
    return new Promise<void>((go) => {
      this.waiting.push({ bytes, go, step: false });
      this.next();
    });
  }

  /**
   * A step of the authority's own work (a field's build, about a millisecond) waits for a slice OF ITS OWN: it
   * weighs a whole slice, so no tile shares the slice with it. Taken up and left as an arrival is.
   */
  enterStep(): Promise<void> {
    return new Promise<void>((go) => {
      this.waiting.push({ bytes: this.sliceBytes, go, step: true });
      this.next();
    });
  }

  /** An arrival of the open slice was taken up; after the last one the next slice gets its turn. */
  leave(): void {
    if (--this.open === 0) this.next();
  }

  stats(): IntakeStats {
    return {
      sliceBytes: this.sliceBytes,
      slices: this.slices,
      tiles: this.tiles,
      bytes: this.bytes,
      longestSliceTiles: this.longestSliceTiles,
      longestSliceBytes: this.longestSliceBytes,
      waiting: this.waiting.length - this.head,
      open: this.open,
      steps: this.steps,
    };
  }

  /** Ask for the turn of the next slice, unless one is open or asked for, or nothing waits. */
  private next(): void {
    if (this.turning || this.open > 0 || this.head === this.waiting.length) return;
    this.turning = true;
    void this.yieldTurn().then(() => {
      this.turning = false;
      this.slice();
    });
  }

  /** Admit the arrivals that wait, in their order, up to the slice's bound (one at least). */
  private slice(): void {
    let admitted = 0;
    let tiles = 0;
    let bytes = 0;
    let tileBytes = 0;
    while (this.head < this.waiting.length) {
      const w = this.waiting[this.head]!;
      if (admitted > 0 && bytes + w.bytes > this.sliceBytes) break;
      this.head++;
      admitted++;
      bytes += w.bytes;
      if (w.step) this.steps++;
      else {
        tiles++;
        tileBytes += w.bytes;
      }
      this.open++;
      w.go();
    }
    if (this.head === this.waiting.length) {
      this.waiting = [];
      this.head = 0;
    }
    this.slices++;
    this.tiles += tiles;
    this.bytes += tileBytes;
    if (tiles > this.longestSliceTiles) this.longestSliceTiles = tiles;
    if (bytes > this.longestSliceBytes) this.longestSliceBytes = bytes;
  }
}
