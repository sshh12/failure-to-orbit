/**
 * What is done with a cloud noise volume between its generation on the GPU and its texture, as one pure
 * function: the half floats decoded, the channels histogram-equalised, the mip levels by a 2 x 2 x 2 box filter,
 * the fade table of the shape channel, the bytes of every level. A volume of 128^3 takes some 90 ms: the cloud
 * system runs this in a worker (noiseWorker.ts) and gets the levels back as transferables.
 */

/**
 * Histogram-equalise `values` (in [0, 1]) in place, so that their distribution becomes uniform: a
 * threshold at 1 - c then selects exactly the fraction c of the volume.
 */
export function equalise(values: Float32Array): void {
  const bins = 4096;
  const hist = new Float64Array(bins);
  for (let i = 0; i < values.length; i++) hist[Math.min(bins - 1, Math.max(0, Math.floor(values[i]! * bins)))]! += 1;
  const cdf = new Float64Array(bins + 1);
  for (let b = 0; b < bins; b++) cdf[b + 1] = cdf[b]! + hist[b]! / values.length;
  for (let i = 0; i < values.length; i++) {
    const x = Math.min(Math.max(values[i]! * bins, 0), bins - 1e-6);
    const b = Math.floor(x);
    values[i] = cdf[b]! + (cdf[b + 1]! - cdf[b]!) * (x - b);
  }
}

/** 2 x 2 x 2 box filter of an n^3 volume with `channels` interleaved float channels. */
export function downsampleVolume(src: Float32Array, n: number, channels: number): Float32Array {
  const m = n >> 1;
  const out = new Float32Array(m * m * m * channels);
  for (let z = 0; z < m; z++) {
    for (let y = 0; y < m; y++) {
      for (let x = 0; x < m; x++) {
        for (let c = 0; c < channels; c++) {
          let s = 0;
          for (let k = 0; k < 8; k++) s += src[(((2 * z + (k >> 2)) * n + 2 * y + ((k >> 1) & 1)) * n + 2 * x + (k & 1)) * channels + c]!;
          out[((z * m + y) * m + x) * channels + c] = s / 8;
        }
      }
    }
  }
  return out;
}

/** Standard deviation of one channel of an interleaved volume. */
export function channelStd(data: Float32Array, channels: number, channel: number): number {
  let s = 0;
  let s2 = 0;
  const n = data.length / channels;
  for (let i = 0; i < n; i++) {
    const v = data[i * channels + channel]!;
    s += v;
    s2 += v * v;
  }
  const mean = s / n;
  return Math.sqrt(Math.max(s2 / n - mean * mean, 0));
}

/** Channels of a generated volume (rgba16float). */
const CHANNELS = 4;

export interface NoiseVolumeRequest {
  /** The generated volume as it was read back: size^3 texels of four half floats. */
  raw: Uint16Array;
  size: number;
  /** How many of the four channels are histogram-equalised (the first ones). */
  equalised: number;
  /** Half float to float, 65,536 entries (the page's table: the decoder is the render core's). */
  f16: Float32Array;
}

export interface NoiseVolume {
  /** The bytes of every mip level, level 0 first (rgba8unorm, (size >> level)^3 texels). */
  levels: Uint8Array<ArrayBuffer>[];
  /** Per level: the share of the first channel's amplitude lost at it (0 at level 0). */
  fade: number[];
}

/** The worker's answer. */
export type NoiseAnswer = { ok: true; volume: NoiseVolume } | { ok: false; error: string };

export function finishNoiseVolume(req: NoiseVolumeRequest): NoiseVolume {
  const { raw, size, f16 } = req;
  const data = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i++) data[i] = f16[raw[i]!]!;
  // Equalise the channels one by one (shape, cells, smooth, fine cells of the base volume): a threshold then
  // selects an exact volume fraction.
  const voxels = size ** 3;
  const channel = new Float32Array(voxels);
  for (let c = 0; c < req.equalised; c++) {
    for (let i = 0; i < voxels; i++) channel[i] = data[i * CHANNELS + c]!;
    equalise(channel);
    for (let i = 0; i < voxels; i++) data[i * CHANNELS + c] = channel[i]!;
  }
  const levels: Float32Array[] = [data];
  for (let n = size; n > 1; n >>= 1) levels.push(downsampleVolume(levels[levels.length - 1]!, n, CHANNELS));
  const std0 = channelStd(data, CHANNELS, 0);
  const fade = levels.map((l) => Math.min(1, Math.max(0, 1 - channelStd(l, CHANNELS, 0) / std0)));
  return {
    levels: levels.map((level) => {
      const bytes = new Uint8Array(level.length);
      for (let i = 0; i < level.length; i++) bytes[i] = Math.min(255, Math.max(0, Math.round(level[i]! * 255)));
      return bytes;
    }),
    fade,
  };
}

/** Every level of a finished volume, for the message's transfer list. */
export function noiseTransfer(volume: NoiseVolume): ArrayBuffer[] {
  return volume.levels.map((l) => l.buffer);
}
