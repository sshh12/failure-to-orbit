/**
 * THE CABIN'S UPLOAD UNDER A BUDGET A STEP. A cabin reaches the GPU a step a frame (the
 * feature calls the upload's `next()` once a frame); no step hands the GPU process more than
 * `UPLOAD_STEP_BYTES`: the vertex and index buffers and the occlusion bake's BVHs are written in slices, the label
 * atlas (painted in the cabin's worker) is copied in bands of `ATLAS_BAND_ROWS` rows, its mips after the last band.
 * Until cockpit-24 a step wrote whatever it had (21 MB of buffers in one frame) and one step painted the eight
 * megapixels of the atlas on the main thread (32 to 33 ms of `cockpit.prepare` at the title's key, run l2).
 *
 * What a step did is kept in an account the feature reports (`CockpitFrameStats.upload`): its name, the bytes it
 * handed the GPU process (buffer writes, and the painted canvas's bytes for a band of the atlas: four a texel),
 * the atlas rows it copied, and (the feature measures it) its main-thread time.
 */

/** What one step of a cabin's upload may hand the GPU process, bytes (a band of the atlas is exactly this). */
export const UPLOAD_STEP_BYTES = 2 * 1024 * 1024;

/** Rows of the label atlas copied in one step: 2048 x 256 texels of the painted canvas, four bytes each = 2 MiB. */
export const ATLAS_BAND_ROWS = 256;

/** Bytes a texel of the painted canvas counts for (RGBA8: what a copy from a canvas reads). */
export const PAINTED_TEXEL_BYTES = 4;

/** One step of an upload as the feature reports it. */
export interface UploadStep {
  /** What the step did ('vertices 3', 'occlusion bake lod0', 'label atlas rows 256-511', ...). */
  step: string;
  /** Bytes handed to the GPU process: buffer writes, and four a texel of the atlas's bands. */
  bytes: number;
  /** Rows of the label atlas copied. */
  rows: number;
  /** Main-thread time of the step, ms (the feature's clock; 0 where nothing measures it, e.g. a unit test). */
  ms: number;
}

/**
 * The account of the step under way: the upload names the step and adds what it hands over; the feature reads
 * it after each `next()` and starts the next step's afresh.
 */
export class UploadAccount {
  private names: string[] = [];
  bytes = 0;
  rows = 0;
  /** Room left in this step, bytes. */
  room(): number {
    return UPLOAD_STEP_BYTES - this.bytes;
  }
  /** Name what this step does (a step may do several things: their names are joined). */
  did(name: string): void {
    this.names.push(name);
  }
  /** The step's record, and a fresh account for the next one. */
  close(ms: number): UploadStep {
    const s: UploadStep = { step: this.names.join(', '), bytes: this.bytes, rows: this.rows, ms };
    this.names = [];
    this.bytes = 0;
    this.rows = 0;
    return s;
  }
}

/** The atlas's bands of rows, top to bottom: [y, y + rows). */
export function atlasBands(height: number, rows = ATLAS_BAND_ROWS): { y: number; rows: number }[] {
  if (rows < 1) throw new RangeError(`atlasBands: ${rows} rows a band`);
  const out: { y: number; rows: number }[] = [];
  for (let y = 0; y < height; y += rows) out.push({ y, rows: Math.min(rows, height - y) });
  return out;
}

/**
 * Write `data` into `buffer` from its start under the step's budget: as much as the step still has room for,
 * then a step boundary (the generator yields), until all of it is written; the written bytes are those of one
 * `writeBuffer(buffer, 0, data)`. The data's length is a multiple of four (writeBuffer's rule: every array of a
 * cabin is one).
 */
export function* writeSliced(queue: GPUQueue, buffer: GPUBuffer, data: ArrayBufferView<ArrayBuffer>, acct: UploadAccount, name: string): Generator<void, void> {
  if (data.byteLength % 4 !== 0) throw new RangeError(`${name}: ${data.byteLength} bytes is not a multiple of four`);
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const whole = bytes.byteLength <= acct.room();
  let offset = 0;
  let part = 0;
  while (offset < bytes.byteLength) {
    if (acct.room() < 4) yield;
    const size = Math.min(bytes.byteLength - offset, acct.room() - (acct.room() % 4));
    part++;
    acct.did(whole ? name : `${name} ${part}`);
    queue.writeBuffer(buffer, offset, bytes, offset, size);
    acct.bytes += size;
    offset += size;
  }
}
