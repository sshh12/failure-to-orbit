/**
 * Worker of the giants feature: fetches and decodes a map off the main thread and hands the decoded image back
 * (transferred, not copied). An equirectangular cloud-top map is UN-PRINTED here (round 4, photometry.ts): the map is
 * measured into row histograms, the transform per channel is fitted to the deck data's light, contrast and ceiling,
 * and the DECK's ALBEDO is written as the image that is handed back (sRGB-encoded, as the map was: the texture decodes
 * it); with it the deck's mean albedo, the fit, and the deck's zonal rows (the vortices' cores, weather.ts). Asked for
 * the weather's potential volume, it makes it.
 */
import { workerArrived } from '@/core/pageWorker';
import type { MapWorkerReply, MapWorkerRequest } from './mapStats';
import { addToBlock, axisBlocks, axisOfBlocks, LUMA, unprintFit, type MapHistograms, type Rgb } from './photometry';
import { potentialVolume } from './weather';

const scope = self as unknown as { onmessage: ((e: MessageEvent<MapWorkerRequest>) => void) | null; postMessage(m: MapWorkerReply, transfer?: Transferable[]): void };
workerArrived();

const LINEAR = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  LINEAR[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
/** Linear (0..1, ENCODE_STEPS steps) to 8-bit sRGB. */
const ENCODE_STEPS = 8192;
const ENCODE = new Uint8Array(ENCODE_STEPS + 1);
for (let i = 0; i <= ENCODE_STEPS; i++) {
  const v = i / ENCODE_STEPS;
  ENCODE[i] = Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));
}
const encode = (v: number): number => ENCODE[Math.round(Math.min(Math.max(v, 0), 1) * ENCODE_STEPS)]!;
/** Bins of a map's luminance for a 'luminance' fit. */
const LUMA_BINS = 1024;

scope.onmessage = (e) => {
  const { id, url, unprint, row, noiseSeed } = e.data;
  void (async (): Promise<void> => {
    try {
      if (noiseSeed !== null) {
        const noise = new Uint8Array(potentialVolume(noiseSeed));
        scope.postMessage({ id, noise }, [noise.buffer]);
        return;
      }
      const res = await fetch(url);
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      const bitmap = await createImageBitmap(await res.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      if (row) {
        // The first row's texels (a 2D canvas keeps premultiplied colour: where the alpha is tiny the colour is
        // coarse, and it counts for as little as its alpha in the premultiplied strip that is built from it).
        const canvas = new OffscreenCanvas(bitmap.width, 1);
        const g = canvas.getContext('2d', { willReadFrequently: true });
        if (!g) throw new Error(`${url}: no 2D context in the worker`);
        g.drawImage(bitmap, 0, 0);
        const texels = new Uint8Array(g.getImageData(0, 0, bitmap.width, 1).data);
        const width = bitmap.width;
        bitmap.close();
        scope.postMessage({ id, row: texels, width }, [texels.buffer]);
        return;
      }
      if (!unprint) {
        scope.postMessage({ id, bitmap, stats: null }, [bitmap]);
        return;
      }
      const t0 = performance.now();
      const w = bitmap.width;
      const h = bitmap.height;
      const canvas = new OffscreenCanvas(w, h);
      const g = canvas.getContext('2d', { willReadFrequently: true });
      if (!g) throw new Error(`${url}: no 2D context in the worker`);
      g.drawImage(bitmap, 0, 0);
      bitmap.close();
      const image = g.getImageData(0, 0, w, h);
      const px = image.data;
      const latOf = (j: number): number => (0.5 - (j + 0.5) / h) * Math.PI;
      // The histograms of the fit: latitude bands of whole rows (at most 1024 bands), per source channel.
      const lumOnly = unprint.spec.unprint.channels === 'luminance';
      const sources = lumOnly ? 1 : 3;
      const bins = lumOnly ? LUMA_BINS : 256;
      const rowsPerBand = Math.max(1, Math.floor(h / 1024));
      if (h % rowsPerBand !== 0) throw new Error(`${url}: ${h} rows do not split into bands of ${rowsPerBand}`);
      const bands = h / rowsPerBand;
      const values = new Float64Array(sources * bins);
      for (let s = 0; s < sources; s++) for (let b = 0; b < bins; b++) values[s * bins + b] = lumOnly ? (b + 0.5) / bins : LINEAR[b]!;
      const counts = new Float64Array(bands * sources * bins);
      const lumBin = new Uint16Array(lumOnly ? w * h : 0);
      // The map's luminance per texel and its mean per row (the white clouds stand over their latitude's mean).
      const srcLum = new Float32Array(w * h);
      const rowLum = new Float64Array(h);
      for (let y = 0; y < h; y++) {
        const band = Math.floor(y / rowsPerBand);
        for (let x = 0; x < w; x++) {
          const o = (y * w + x) * 4;
          const l = LUMA[0] * LINEAR[px[o]!]! + LUMA[1] * LINEAR[px[o + 1]!]! + LUMA[2] * LINEAR[px[o + 2]!]!;
          srcLum[y * w + x] = l;
          rowLum[y]! += l / w;
          if (lumOnly) {
            const b = Math.min(bins - 1, Math.floor(l * bins));
            lumBin[y * w + x] = b;
            counts[band * bins + b]! += 1;
          } else {
            for (let c = 0; c < 3; c++) counts[(band * 3 + c) * bins + px[o + c]!]! += 1;
          }
        }
      }
      const clouds = unprint.spec.unprint.whiteClouds;
      const blueBound = unprint.spec.unprint.maxBlueOverRed;
      const lumOf = (r: number, g: number, b: number): number => LUMA[0] * r + LUMA[1] * g + LUMA[2] * b;
      const shellT = [0, 1, 2].map((c) => unprint.terms.down[c]! * unprint.terms.up[c]!);
      const shellS = [0, 1, 2].map((c) => unprint.terms.shell[c]! + unprint.spec.multipleScatteringIF[c]!);
      const latRad = Float64Array.from({ length: bands }, (_, j) => (0.5 - (j + 0.5) / bands) * Math.PI);
      const hist: MapHistograms = { sources, bins, values, bands, latRad, counts, perBand: w * rowsPerBand };
      const fit = unprintFit(unprint.spec, hist, unprint.terms);
      // The zones' cream: the fit's brightest row's albedo per unit luminance (a cyan texel is drawn toward it).
      const zoneY = Math.max(LUMA[0] * fit.zone[0] + LUMA[1] * fit.zone[1] + LUMA[2] * fit.zone[2], 1e-6);
      const creamR = fit.zone[0] / zoneY;
      const creamG = fit.zone[1] / zoneY;
      const creamB = fit.zone[2] / zoneY;
      // The deck's albedo per source value and channel (k s^gamma), then every texel, a texel over the ceiling scaled
      // down by its brightest channel.
      const lut = [0, 1, 2].map((c) => Float64Array.from({ length: bins }, (_, b) => fit.k[c]! * Math.pow(Math.max(values[(lumOnly ? 0 : c) * bins + b]!, 1e-6), fit.gamma[c]!)));
      const disc = [0, 0, 0];
      const area = [0, 0, 0];
      const rows = new Float64Array(h * 3);
      // The map's local light-dark axis (photometry.ts axisOfBlocks), from the albedo as written.
      const blocks = axisBlocks(w, h);
      let wDisc = 0;
      let wArea = 0;
      for (let y = 0; y < h; y++) {
        const blockRow = Math.floor(y / blocks.block) * blocks.aw;
        const ca = Math.cos(latOf(y));
        const c3 = ca * ca * ca;
        for (let x = 0; x < w; x++) {
          const i = y * w + x;
          const o = i * 4;
          let r: number;
          let gg: number;
          let b: number;
          if (lumOnly) {
            const q = lumBin[i]!;
            r = lut[0]![q]!;
            gg = lut[1]![q]!;
            b = lut[2]![q]!;
          } else {
            r = lut[0]![px[o]!]!;
            gg = lut[1]![px[o + 1]!]!;
            b = lut[2]![px[o + 2]!]!;
          }
          let m = Math.max(r, gg, b);
          if (clouds !== null) {
            // A white cloud: its channels drawn to its brightest as its luminance stands over its latitude's mean.
            const e = Math.min(Math.max((srcLum[i]! / Math.max(rowLum[y]!, 1e-6) - 1) / (clouds - 1), 0), 1);
            const s = e * e * (3 - 2 * e);
            r += (m - r) * s;
            gg += (m - gg) * s;
            b += (m - b) * s;
            m = Math.max(r, gg, b);
          }
          if (blueBound !== null) {
            // No cyan: the texel's I/F through the shell (the fit's model) has blue at most blueBound of its red. A texel
            // over it is drawn toward the zones' cream at its own luminance (the planet's white, not a green that a cut of
            // its blue alone would leave), as far as the bound needs.
            const over = (x: number): number => {
              const rr = r + (creamR * lumOf(r, gg, b) - r) * x;
              const bb = b + (creamB * lumOf(r, gg, b) - b) * x;
              return bb * shellT[2]! + shellS[2]! - blueBound * (rr * shellT[0]! + shellS[0]!);
            };
            const f0 = over(0);
            if (f0 > 0) {
              const f1 = over(1);
              const x = f1 >= 0 ? 1 : f0 / (f0 - f1);
              const y = lumOf(r, gg, b);
              r += (creamR * y - r) * x;
              gg += (creamG * y - gg) * x;
              b += (creamB * y - b) * x;
              m = Math.max(r, gg, b);
            }
          }
          if (m > fit.ceiling) {
            const f = fit.ceiling / m;
            r *= f;
            gg *= f;
            b *= f;
          }
          px[o] = encode(r);
          px[o + 1] = encode(gg);
          px[o + 2] = encode(b);
          px[o + 3] = 255;
          // (The statistics of the albedo as written: what the texture holds.)
          const lr = LINEAR[px[o]!]!;
          const lg = LINEAR[px[o + 1]!]!;
          const lb = LINEAR[px[o + 2]!]!;
          disc[0]! += lr * c3;
          disc[1]! += lg * c3;
          disc[2]! += lb * c3;
          area[0]! += lr * ca;
          area[1]! += lg * ca;
          area[2]! += lb * ca;
          rows[y * 3]! += lr / w;
          rows[y * 3 + 1]! += lg / w;
          rows[y * 3 + 2]! += lb / w;
          addToBlock(blocks.sums, blockRow + Math.floor(x / blocks.block), lr, lg, lb);
        }
        wDisc += c3 * w;
        wArea += ca * w;
      }
      const deck = await createImageBitmap(image, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      const deckRows = Float32Array.from(rows);
      const axis = axisOfBlocks(blocks.sums, blocks.aw, blocks.ah);
      const stats = {
        width: w,
        height: h,
        fit,
        discMean: [disc[0]! / wDisc, disc[1]! / wDisc, disc[2]! / wDisc] as Rgb,
        areaMean: [area[0]! / wArea, area[1]! / wArea, area[2]! / wArea] as Rgb,
        rows: deckRows,
        axis: { width: blocks.aw, height: blocks.ah, texels: axis },
        fitMs: performance.now() - t0,
      };
      scope.postMessage({ id, bitmap: deck, stats }, [deck, deckRows.buffer, axis.buffer]);
    } catch (err) {
      scope.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
    }
  })();
};
