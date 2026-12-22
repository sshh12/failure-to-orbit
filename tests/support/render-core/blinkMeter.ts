/**
 * THE PICTURE'S SINGLE-FRAME BLINKS, measured on the product's real frame loop (round picture-stability).
 *
 * HOW THE FRAMES ARE TAKEN. Not `deterministic=1` (it freezes the animation, and the resolve then behaves
 * otherwise) and not screenshots (they skip frames): K + 2 CONSECUTIVE frames of the game's own loop, each
 * copied on the GPU the moment it is drawn. The capture is a requestAnimationFrame callback registered after
 * the game's own (`game.ts` loop re-registers itself at the end of its callback, so a callback registered
 * from outside a frame, and re-registered from within itself, runs after the game's in every animation frame):
 * it copies the canvas the game has just drawn (`queue.copyExternalImageToTexture` from the page's WebGPU
 * canvas, on the renderer's own device: `__core.renderer`, a page opened with `coredebug=1`) into a ring of
 * textures. The loop is the game's: real time steps, the jitter sequence, the exposure's adaptation, the
 * features' animation. What the capture costs the frame is a texture copy and one compute pass (well under a
 * millisecond on the machine's GPU) and the main-thread time of joining the blink pixels into events.
 * Continuity is checked: the game's frame counter steps by exactly one between two captures, and a frame
 * that does not differ from the one before (a duplicate) is counted.
 *
 * WHAT A BLINK IS. A pixel of frame i whose luma exceeds that of BOTH frames i - 1 and i + 1 by more than T
 * levels (luma = Rec. 709 weights of the displayed 8-bit sRGB values, 0..255, as the harness's pngStats).
 * Blink pixels within `link` pixels of each other (Chebyshev) are one EVENT. Per frame: the blink pixels and
 * events at each threshold, the largest event (pixels and box), the peak excess, the dips (pixels DARKER than
 * both neighbours by the lowest T), the mean luma, the exposure (EV100 and its target). Per run: events per
 * 100 frames by size, the largest event, the period of the blinks (the autocorrelation of the blink pixels
 * per frame with its trend taken out, and the share of them the frame counter's phase explains: `blinkPeriod`),
 * the exposure's range and its largest step. The largest events are kept with pictures: the crop
 * around the event in frames i - 1, i, i + 1 side by side, and the whole frame i.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { PNG } from 'pngjs';

export interface BlinkCaptureOptions {
  /** Frames judged (K): K + 2 consecutive frames are captured (a judged frame needs one on each side). */
  frames: number;
  /** Levels by which a pixel must exceed both neighbours in time to be kept at all (the lowest threshold). */
  keepAbove: number;
  /** Thresholds the events are counted at (each >= keepAbove); the LAST is the one the pictures follow. */
  thresholds: number[];
  /** Blink pixels located per frame at most (beyond it they are counted, not located). */
  cap: number;
  /** Frames held on the GPU for the pictures (the readback's latency must be under it). */
  ring: number;
  /** Side of the crops around an event, px. */
  crop: number;
  /** The largest events kept with their pictures. */
  keep: number;
  /** Blink pixels this near each other (px, Chebyshev) are one event. */
  link: number;
  /** A page expression evaluated every `extraEvery` captured frames; its value is kept with the frame. */
  extra?: string;
  extraEvery?: number;
  /** A page expression: the capture ends early once it is true (checked every captured frame). */
  until?: string;
}

export const DEFAULT_CAPTURE: BlinkCaptureOptions = { frames: 360, keepAbove: 16, thresholds: [16, 32], cap: 65536, ring: 10, crop: 320, keep: 3, link: 2 };

export interface ThresholdCount {
  /** Blink pixels (located ones; `kept` counts every pixel at keepAbove). */
  pixels: number;
  events: number;
  /** Pixels of the largest event and its box [x, y, w, h] (null: none). */
  largest: number;
  box: [number, number, number, number] | null;
  /** Events of at least 16 and of at least 256 pixels. */
  over16: number;
  over256: number;
}

export interface BlinkFrame {
  /** Index of the judged frame in the capture (1..K). */
  i: number;
  /** The game's frame counter when the frame was captured, and the animation frame's time stamp, ms. */
  app: number;
  t: number;
  ev: number;
  target: number;
  meanLuma: number;
  /** Pixels whose luma differs from the frame before by more than one level (0: a duplicate frame). */
  changed: number;
  /** Blink pixels at keepAbove (all of them), how many were located, and dips at keepAbove. */
  kept: number;
  located: number;
  dips: number;
  /** Largest excess of a pixel over both neighbours, levels. */
  peak: number;
  at: Record<string, ThresholdCount>;
  extra?: unknown;
}

export interface BlinkEvent {
  i: number;
  threshold: number;
  pixels: number;
  box: [number, number, number, number];
  peak: number;
  /** The crop's rectangle in the frame, when the pictures were taken (null: the ring had moved on). */
  crop: [number, number, number, number] | null;
}

export interface BlinkCapture {
  width: number;
  height: number;
  options: BlinkCaptureOptions;
  frames: BlinkFrame[];
  top: BlinkEvent[];
  /** Steps of the game's frame counter between consecutive captures that were not exactly one. */
  counterGaps: number;
  duplicates: number;
  wallMs: number;
  /** What the capture cost: the display's rate before it, ms of the main thread per frame (the copy call, the whole callback, the joining into events), ms of the pictures' encoding. */
  cost: { hzBefore: number; copyMsPerFrame: number; tickMsPerFrame: number; analyseMsPerFrame: number; pictureMs: number };
}

/** A kept event's pictures in the page (RGBA bytes), and as the spec receives them (base64). */
interface RawPicture {
  crops: Uint8Array[];
  full: Uint8Array;
  rect: [number, number, number, number];
}
interface PagePicture {
  crops: string[];
  full: string;
  rect: [number, number, number, number];
}
/** The blink counts per pixel over the capture (base64 of a Uint32Array: low 16 bits over keepAbove, high 16 over the main threshold) and the last judged frame (RGBA, base64). */
export interface HeatMap {
  counts: string;
  last: string;
}

/** Runs in the page: installs the capture, runs it to the end, resolves with the frames and the largest events. */
async function pageCapture(o: BlinkCaptureOptions): Promise<BlinkCapture> {
  type Core = { renderer: { context: { device: GPUDevice }; canvas: HTMLCanvasElement } };
  type App = { exposure(): { ev100: number; targetEv100: number }; frames(): number };
  const core = (globalThis as unknown as { __core?: Core }).__core;
  if (!core) throw new Error('blink capture: no __core on this page (open it with coredebug=1)');
  const app = (window as unknown as { __app?: App }).__app;
  if (!app) throw new Error('blink capture: no __app on this page (the game page only)');
  const device = core.renderer.context.device;
  const canvas = core.renderer.canvas;
  const W = canvas.width;
  const H = canvas.height;
  const N = o.ring;
  const HEAD = 8;
  const outBytes = (HEAD + 2 * o.cap) * 4;
  const usage = GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC;
  const ring = Array.from({ length: N }, (_, k) => device.createTexture({ label: `blink.ring${k}`, size: [W, H], format: 'rgba8unorm', usage }));
  const views = ring.map((t) => t.createView());
  const out = device.createBuffer({ label: 'blink.out', size: outBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
  // Per pixel over the whole capture: how often it blinked (low 16 bits: over keepAbove; high 16 bits: over the main threshold).
  const heat = device.createBuffer({ label: 'blink.heat', size: W * H * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const uni = device.createBuffer({ label: 'blink.uniforms', size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(uni, 0, new Uint32Array([W, H, o.cap, o.keepAbove, o.thresholds[o.thresholds.length - 1]!, 0, 0, 0]));
  const code = /* wgsl */ `
struct U { w: u32, h: u32, cap: u32, keep: u32, main: u32, r0: u32, r1: u32, r2: u32 }
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var prevT: texture_2d<f32>;
@group(0) @binding(2) var curT: texture_2d<f32>;
@group(0) @binding(3) var nextT: texture_2d<f32>;
struct Out { kept: atomic<u32>, dips: atomic<u32>, sum: atomic<u32>, changed: atomic<u32>, peak: atomic<u32>, r0: u32, r1: u32, r2: u32, pts: array<u32> }
@group(0) @binding(4) var<storage, read_write> o: Out;
@group(0) @binding(5) var<storage, read_write> heat: array<u32>;
var<workgroup> wsum: atomic<u32>;
fn luma(c: vec4f) -> f32 { return 255.0 * dot(c.rgb, vec3f(0.2126, 0.7152, 0.0722)); }
@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) g: vec3u, @builtin(local_invocation_index) li: u32) {
  if (li == 0u) { atomicStore(&wsum, 0u); }
  workgroupBarrier();
  if (g.x < u.w && g.y < u.h) {
    let q = vec2i(g.xy);
    let a = luma(textureLoad(prevT, q, 0));
    let b = luma(textureLoad(curT, q, 0));
    let c = luma(textureLoad(nextT, q, 0));
    atomicAdd(&wsum, u32(round(b)));
    if (abs(b - a) > 1.0) { atomicAdd(&o.changed, 1u); }
    let e = b - max(a, c);
    if (e > f32(u.keep)) {
      let k = atomicAdd(&o.kept, 1u);
      atomicMax(&o.peak, u32(e));
      let hi = g.y * u.w + g.x;
      heat[hi] = heat[hi] + select(1u, 0x10001u, e > f32(u.main));
      if (k < u.cap) {
        o.pts[2u * k] = g.x | (g.y << 16u);
        o.pts[2u * k + 1u] = min(u32(e), 255u) | (u32(round(b)) << 8u);
      }
    }
    if (min(a, c) - b > f32(u.keep)) { atomicAdd(&o.dips, 1u); }
  }
  workgroupBarrier();
  if (li == 0u) { atomicAdd(&o.sum, atomicLoad(&wsum)); }
}`;
  const pipeline = await device.createComputePipelineAsync({ label: 'blink', layout: 'auto', compute: { module: device.createShaderModule({ label: 'blink', code }), entryPoint: 'main' } });
  const groups = new Map<number, GPUBindGroup>();
  const pool: GPUBuffer[] = [];
  const pending = new Set<Promise<void>>();
  const extraFn = o.extra ? (new Function(`return (${o.extra});`) as () => unknown) : null;
  const untilFn = o.until ? (new Function(`return (${o.until});`) as () => boolean) : null;
  const meta: { app: number; t: number; ev: number; target: number; extra?: unknown }[] = [];
  const frames: BlinkFrame[] = [];
  const top: (BlinkEvent & { pic: RawPicture | null })[] = [];
  const grid = new Int32Array(W * H).fill(-1);
  const parent = new Int32Array(o.cap);
  const main = o.thresholds[o.thresholds.length - 1]!;
  let f = 0;
  let failure: string | null = null;
  let copyMs = 0;
  let tickMs = 0;
  let analyseMs = 0;
  let pictureMs = 0;
  const t0 = performance.now();

  const find = (k: number): number => {
    while (parent[k] !== k) {
      parent[k] = parent[parent[k]!]!;
      k = parent[k]!;
    }
    return k;
  };
  /** Copy a rectangle of a ring texture into tightly packed RGBA bytes. */
  const readRect = (tex: GPUTexture, x: number, y: number, w: number, h: number): Promise<Uint8Array> => {
    const row = Math.ceil((w * 4) / 256) * 256;
    const buf = device.createBuffer({ label: 'blink.picture', size: row * h, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = device.createCommandEncoder({ label: 'blink.picture' });
    enc.copyTextureToBuffer({ texture: tex, origin: [x, y, 0] }, { buffer: buf, bytesPerRow: row }, [w, h, 1]);
    device.queue.submit([enc.finish()]);
    return buf.mapAsync(GPUMapMode.READ).then(() => {
      const src = new Uint8Array(buf.getMappedRange());
      const dst = new Uint8Array(w * h * 4);
      for (let r = 0; r < h; r++) dst.set(src.subarray(r * row, r * row + w * 4), r * w * 4);
      buf.unmap();
      buf.destroy();
      return dst;
    });
  };

  const analyse = (m: number, u: Uint32Array): void => {
    const kept = u[0]!;
    const n = Math.min(kept, o.cap);
    const at: Record<string, ThresholdCount> = {};
    let mainEvent: { pixels: number; box: [number, number, number, number]; peak: number } | null = null;
    for (const T of o.thresholds) {
      const idx: number[] = [];
      for (let k = 0; k < n; k++) {
        const e = u[HEAD + 2 * k + 1]! & 0xff;
        if (e > T) {
          const xy = u[HEAD + 2 * k]!;
          const x = xy & 0xffff;
          const y = xy >>> 16;
          parent[k] = k;
          grid[y * W + x] = k;
          idx.push(k);
        }
      }
      const r = o.link;
      for (const k of idx) {
        const xy = u[HEAD + 2 * k]!;
        const x = xy & 0xffff;
        const y = xy >>> 16;
        for (let dy = -r; dy <= r; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= H) continue;
          for (let dx = -r; dx <= r; dx++) {
            const xx = x + dx;
            if ((dx === 0 && dy === 0) || xx < 0 || xx >= W) continue;
            const j = grid[yy * W + xx]!;
            if (j < 0) continue;
            const a = find(k);
            const b = find(j);
            if (a !== b) parent[a] = b;
          }
        }
      }
      const ev = new Map<number, { pixels: number; x0: number; y0: number; x1: number; y1: number; peak: number }>();
      for (const k of idx) {
        const xy = u[HEAD + 2 * k]!;
        const x = xy & 0xffff;
        const y = xy >>> 16;
        const e = u[HEAD + 2 * k + 1]! & 0xff;
        const root = find(k);
        const s = ev.get(root);
        if (s) {
          s.pixels++;
          s.x0 = Math.min(s.x0, x);
          s.y0 = Math.min(s.y0, y);
          s.x1 = Math.max(s.x1, x);
          s.y1 = Math.max(s.y1, y);
          s.peak = Math.max(s.peak, e);
        } else ev.set(root, { pixels: 1, x0: x, y0: y, x1: x, y1: y, peak: e });
        grid[y * W + x] = -1;
      }
      let largest: { pixels: number; x0: number; y0: number; x1: number; y1: number; peak: number } | null = null;
      let over16 = 0;
      let over256 = 0;
      for (const s of ev.values()) {
        if (!largest || s.pixels > largest.pixels) largest = s;
        if (s.pixels >= 16) over16++;
        if (s.pixels >= 256) over256++;
      }
      const box: [number, number, number, number] | null = largest ? [largest.x0, largest.y0, largest.x1 - largest.x0 + 1, largest.y1 - largest.y0 + 1] : null;
      at[String(T)] = { pixels: idx.length, events: ev.size, largest: largest?.pixels ?? 0, box, over16, over256 };
      if (T === main && largest && box) mainEvent = { pixels: largest.pixels, box, peak: largest.peak };
    }
    const md = meta[m]!;
    frames.push({ i: m, app: md.app, t: md.t, ev: md.ev, target: md.target, meanLuma: u[2]! / (W * H), changed: u[3]!, kept, located: n, dips: u[1]!, peak: u[4]!, at, ...(md.extra !== undefined ? { extra: md.extra } : {}) });
    // The largest events keep their pictures (while the ring still holds frames m - 1 .. m + 1). The bytes are
    // kept raw here and encoded for the spec only after the capture (encoding them took the loop to 30 Hz).
    if (mainEvent && (top.length < o.keep || mainEvent.pixels > top[top.length - 1]!.pixels)) {
      const event: BlinkEvent & { pic: RawPicture | null } = { i: m, threshold: main, pixels: mainEvent.pixels, box: mainEvent.box, peak: mainEvent.peak, crop: null, pic: null };
      top.push(event);
      top.sort((a, b) => b.pixels - a.pixels);
      top.length = Math.min(top.length, o.keep);
      if (top.includes(event) && f - (m - 1) < N - 1) {
        // A crop six times the event's size, between 64 px and `crop`.
        const c = Math.min(o.crop, W, H, Math.max(64, 6 * Math.max(mainEvent.box[2], mainEvent.box[3])));
        const cx = mainEvent.box[0] + mainEvent.box[2] / 2;
        const cy = mainEvent.box[1] + mainEvent.box[3] / 2;
        const x = Math.max(0, Math.min(W - c, Math.round(cx - c / 2)));
        const y = Math.max(0, Math.min(H - c, Math.round(cy - c / 2)));
        event.crop = [x, y, c, c];
        const p = Promise.all([readRect(ring[(m - 1) % N]!, x, y, c, c), readRect(ring[m % N]!, x, y, c, c), readRect(ring[(m + 1) % N]!, x, y, c, c), readRect(ring[m % N]!, 0, 0, W, H)]).then(
          ([a, b, d, full]) => {
            event.pic = { crops: [a, b, d], full, rect: [x, y, c, c] };
          },
        );
        pending.add(p);
        void p.finally(() => pending.delete(p));
      }
    }
  };

  const judge = (m: number): void => {
    let g = groups.get(m % N);
    if (!g) {
      g = device.createBindGroup({
        label: 'blink',
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uni } },
          { binding: 1, resource: views[(m - 1) % N]! },
          { binding: 2, resource: views[m % N]! },
          { binding: 3, resource: views[(m + 1) % N]! },
          { binding: 4, resource: { buffer: out } },
          { binding: 5, resource: { buffer: heat } },
        ],
      });
      groups.set(m % N, g);
    }
    const enc = device.createCommandEncoder({ label: 'blink' });
    enc.clearBuffer(out, 0, HEAD * 4);
    const pass = enc.beginComputePass({ label: 'blink' });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, g);
    pass.dispatchWorkgroups(Math.ceil(W / 16), Math.ceil(H / 16));
    pass.end();
    const rb = pool.pop() ?? device.createBuffer({ label: 'blink.read', size: outBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    enc.copyBufferToBuffer(out, 0, rb, 0, outBytes);
    device.queue.submit([enc.finish()]);
    const p = rb.mapAsync(GPUMapMode.READ).then(() => {
      const a0 = performance.now();
      const u = new Uint32Array(rb.getMappedRange().slice(0));
      rb.unmap();
      pool.push(rb);
      analyse(m, u);
      analyseMs += performance.now() - a0;
    });
    pending.add(p);
    void p.finally(() => pending.delete(p));
  };

  // The display's rate without the capture, over 60 frames, for the record.
  const before: number[] = [];
  await new Promise<void>((resolve) => {
    const count = (now: number): void => {
      before.push(now);
      if (before.length < 61) requestAnimationFrame(count);
      else resolve();
    };
    requestAnimationFrame(count);
  });
  const hzBefore = 60000 / (before[60]! - before[0]!);
  await new Promise<void>((resolve) => {
    const tick = (now: number): void => {
      try {
        const c0 = performance.now();
        device.queue.copyExternalImageToTexture({ source: canvas }, { texture: ring[f % N]! }, [W, H]);
        copyMs += performance.now() - c0;
        const e = app.exposure();
        const extra = extraFn && f % (o.extraEvery ?? 1) === 0 ? extraFn() : undefined;
        meta[f] = { app: app.frames(), t: now, ev: e.ev100, target: e.targetEv100, ...(extra !== undefined ? { extra } : {}) };
        if (f >= 2) judge(f - 1);
        tickMs += performance.now() - c0;
        f++;
        if (f >= o.frames + 2 || (untilFn !== null && f >= 3 && untilFn())) resolve();
        else requestAnimationFrame(tick);
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
        resolve();
      }
    };
    requestAnimationFrame(tick);
  });
  while (pending.size > 0) await Promise.all([...pending]);
  if (failure) throw new Error(`blink capture: ${failure}`);
  // The heat map's counts and the last judged frame (its background).
  const p0 = performance.now();
  const heatRead = device.createBuffer({ label: 'blink.heatRead', size: W * H * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const enc = device.createCommandEncoder({ label: 'blink.heat' });
  enc.copyBufferToBuffer(heat, 0, heatRead, 0, W * H * 4);
  device.queue.submit([enc.finish()]);
  const lastFrame = await readRect(ring[(f - 2) % N]!, 0, 0, W, H);
  await heatRead.mapAsync(GPUMapMode.READ);
  const heatCounts = new Uint32Array(heatRead.getMappedRange().slice(0));
  heatRead.unmap();
  heatRead.destroy();
  pictureMs += performance.now() - p0;
  for (const t of ring) t.destroy();
  out.destroy();
  heat.destroy();
  uni.destroy();
  for (const b of pool) b.destroy();
  frames.sort((a, b) => a.i - b.i);
  let counterGaps = 0;
  for (let k = 1; k < f; k++) if (meta[k]!.app - meta[k - 1]!.app !== 1) counterGaps++;
  const duplicates = frames.filter((x) => x.changed === 0).length;
  (window as unknown as { __blinkRaw?: { pictures: (RawPicture | null)[]; heat: Uint32Array; last: Uint8Array } }).__blinkRaw = { pictures: top.map((t) => t.pic), heat: heatCounts, last: lastFrame };
  return {
    width: W,
    height: H,
    options: o,
    frames,
    top: top.map(({ pic: _pic, ...rest }) => rest),
    counterGaps,
    duplicates,
    wallMs: performance.now() - t0,
    cost: { hzBefore: +hzBefore.toFixed(1), copyMsPerFrame: +(copyMs / f).toFixed(3), tickMsPerFrame: +(tickMs / f).toFixed(3), analyseMsPerFrame: +(analyseMs / Math.max(1, frames.length)).toFixed(3), pictureMs: +pictureMs.toFixed(0) },
  };
}

type RawStore = { __blinkRaw?: { pictures: (RawPicture | null)[]; heat: Uint32Array; last: Uint8Array } };

/** Run a capture of `opts.frames` judged frames on the page as it is now (the game's loop running). */
export async function captureBlinks(page: Page, opts: Partial<BlinkCaptureOptions> = {}): Promise<{ capture: BlinkCapture; pictures: (PagePicture | null)[]; heat: HeatMap }> {
  const o: BlinkCaptureOptions = { ...DEFAULT_CAPTURE, ...opts };
  const capture = await page.evaluate(pageCapture, o);
  // The bytes are encoded only now, after the capture: the loop is not slowed by them.
  const pictures: (PagePicture | null)[] = [];
  for (let k = 0; k < capture.top.length; k++) {
    pictures.push(
      await page.evaluate((j) => {
        const b64 = (bytes: Uint8Array): string => {
          let s = '';
          for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          return btoa(s);
        };
        const p = (window as unknown as RawStore).__blinkRaw!.pictures[j];
        return p ? { crops: p.crops.map(b64), full: b64(p.full), rect: p.rect } : null;
      }, k),
    );
  }
  const heat = await page.evaluate(() => {
    const b64 = (bytes: Uint8Array): string => {
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(s);
    };
    const r = (window as unknown as RawStore).__blinkRaw!;
    const out = { counts: b64(new Uint8Array(r.heat.buffer, r.heat.byteOffset, r.heat.byteLength)), last: b64(r.last) };
    delete (window as unknown as RawStore).__blinkRaw;
    return out;
  });
  return { capture, pictures, heat };
}

// ------------------------------------------------------------------------------------------ the numbers

/**
 * THE PERIOD OF THE BLINKS (round picture-stability 8). Until this round the meter reported as "period"
 * the first of the lags 2..48 at which the autocorrelation of log(1 + blink pixels per frame) passed 0.3, on the series
 * as it was: a series with a slow trend (the night lift-off's many blinks at the ignition, few in mid-flight, many from
 * 300 m up) correlates with itself at about 0.97 at every small lag, so lag 2 always won and every record of B11 said
 * "period 2" whatever the blinks did. Now:
 *   1. The trend is taken out first: the series less its centred running mean over PERIOD_DETREND_FRAMES (9) frames
 *      (fewer at the ends). What a period of up to about eight frames does survives it (a two-frame alternation and the
 *      TAA jitter's eight-frame cycle whole); a drift over tens of frames does not.
 *   2. The autocorrelation r(L) of that series (the sum over the n - L pairs over the sum of squares) at lags 1 to
 *      PERIOD_MAX_LAG (48, at most a third of the frames). A PEAK is a lag of 2 or more whose r is over its left
 *      neighbour's and not under its right one's.
 *   3. A period repeats at each of its multiples, so each peak P is scored by its COMB: the mean r over P and its
 *      multiples within the lags searched. A likeness inside one cycle is a peak and no period: the night lift-off's
 *      eight-frame cycle correlates at lag 5 (r 0.33 in vfx round 2's wip1-base, T > 16) and at 13, 21, 29 a little, but
 *      not at 10, 15, 20 (comb of 5: 0.06; of 8: 0.39). Whether there is a period is the highest comb's to say: NONE where
 *      it is under PERIOD_FLOOR (0.2) - less than a fifth of the detrended series repeats. (White flicker of 360 frames,
 *      detrended so, has its highest peak at lag 5 at about 0.06 plus its noise, 0.05 a lag: under the floor; a true
 *      period of 2 or 5 frames stands at 0.9 and more.) Where it stands out, THE PERIOD is the shortest peak whose comb
 *      is within PERIOD_HARMONIC (three quarters) of the highest and at the floor or more: a period's multiples have
 *      combs of about its own, and on a recorded run the noise between them is a tenth of it - the eight-frame cycle of
 *      picture-stability 4 j5 (T > 32) peaks at 8, 16, 24, 32, 40, 48 with r 0.33, 0.32, 0.39, 0.40, 0.35, 0.33: its
 *      period is 8, not 32. Reported: the period's own r and its comb, and the HIGHEST PEAK beside them.
 *   4. Beside it, always: r at lag 1 (a blink is a frame brighter than both neighbours: negative, about -0.4, by the
 *      definition) and at lag 2 (a two-frame alternation stands high there), the highest peak whether it stands out or
 *      not, and the share of the detrended series' variance that the game's frame counter explains mod 2 and mod 8 (the
 *      TAA jitter's cycle at native resolution, the scale of these runs) - the measure of "depends on the frame number" -
 *      with its chance level (the cycle over the frames).
 * The analysis is vfx round 2's (out/scratch/vfx/b11-analyse.cjs), taken over.
 */
export const PERIOD_DETREND_FRAMES = 9;
export const PERIOD_MAX_LAG = 48;
export const PERIOD_FLOOR = 0.2;
export const PERIOD_HARMONIC = 0.75;
export const PHASE_CYCLES = [2, 8] as const;

export interface BlinkPeriod {
  /** The period (frames), its r and its comb (the mean r over it and its multiples); null: none stands out (no comb at PERIOD_FLOOR or more), or the series is constant. */
  lag: number | null;
  r: number | null;
  comb: number | null;
  /** The highest peak of the detrended autocorrelation over lags 2..PERIOD_MAX_LAG, standing out or not (null: none). */
  peak: { lag: number; r: number } | null;
  /** The detrended autocorrelation at lags 1 and 2 (null: a constant series). */
  r1: number | null;
  r2: number | null;
  /** The share of the detrended series' variance explained by the frame counter mod 2 and mod 8, and their chance levels (cycle / frames). */
  phase2: number | null;
  phase8: number | null;
  chance2: number;
  chance8: number;
  /** The rule's constants, so that a record says what it was read with. */
  detrend: number;
  floor: number;
}

/**
 * The period of a series of blink pixels per frame (`pixels`, in the order of the frames) and the share of it that the
 * frame counter's phase explains (`counter`: the game's frame counter of each frame). See PERIOD_DETREND_FRAMES.
 */
export function blinkPeriod(pixels: readonly number[], counter: readonly number[]): BlinkPeriod {
  const n = pixels.length;
  const round = (x: number): number => +x.toFixed(3);
  const empty: BlinkPeriod = { lag: null, r: null, comb: null, peak: null, r1: null, r2: null, phase2: null, phase8: null, chance2: round(PHASE_CYCLES[0] / Math.max(1, n)), chance8: round(PHASE_CYCLES[1] / Math.max(1, n)), detrend: PERIOD_DETREND_FRAMES, floor: PERIOD_FLOOR };
  const s = pixels.map((p) => Math.log1p(Math.max(0, p)));
  const half = (PERIOD_DETREND_FRAMES - 1) / 2;
  const d = s.map((x, i) => {
    let a = 0;
    let c = 0;
    for (let k = Math.max(0, i - half); k <= Math.min(n - 1, i + half); k++) {
      a += s[k]!;
      c++;
    }
    return x - a / c;
  });
  const v = d.reduce((a, x) => a + x * x, 0);
  if (!(v > 1e-12) || n < 3) return empty;
  const maxLag = Math.min(PERIOD_MAX_LAG, Math.floor(n / 3));
  const r: number[] = [1];
  for (let lag = 1; lag <= Math.min(maxLag + 1, n - 1); lag++) {
    let acc = 0;
    for (let k = 0; k + lag < n; k++) acc += d[k]! * d[k + lag]!;
    r.push(acc / v);
  }
  const peaks: { lag: number; r: number; comb: number }[] = [];
  for (let lag = 2; lag <= maxLag && lag + 1 < r.length; lag++) {
    if (!(r[lag]! > r[lag - 1]! && r[lag]! >= r[lag + 1]!)) continue;
    let sum = 0;
    let k = 0;
    for (let m = lag; m <= maxLag; m += lag, k++) sum += r[m]!;
    peaks.push({ lag, r: r[lag]!, comb: sum / k });
  }
  let peak: { lag: number; r: number } | null = null;
  let best = -Infinity;
  for (const p of peaks) {
    if (!peak || p.r > peak.r) peak = p;
    best = Math.max(best, p.comb);
  }
  const period = best >= PERIOD_FLOOR ? (peaks.find((p) => p.comb >= Math.max(PERIOD_FLOOR, PERIOD_HARMONIC * best)) ?? null) : null;
  const share = (cycle: number): number => {
    const sum = new Array<number>(cycle).fill(0);
    const count = new Array<number>(cycle).fill(0);
    for (let i = 0; i < n; i++) {
      const k = (((counter[i] ?? i) % cycle) + cycle) % cycle;
      sum[k]! += d[i]!;
      count[k]!++;
    }
    let e = 0;
    for (let k = 0; k < cycle; k++) if (count[k]! > 0) e += (sum[k]! * sum[k]!) / count[k]!;
    return e / v;
  };
  return {
    ...empty,
    lag: period ? period.lag : null,
    r: period ? round(period.r) : null,
    comb: period ? round(period.comb) : null,
    peak: peak ? { lag: peak.lag, r: round(peak.r) } : null,
    r1: r.length > 1 ? round(r[1]!) : null,
    r2: r.length > 2 ? round(r[2]!) : null,
    phase2: round(share(PHASE_CYCLES[0])),
    phase8: round(share(PHASE_CYCLES[1])),
  };
}

/** The period's reading as one phrase of the summary line. */
export function describePeriod(p: BlinkPeriod): string {
  const beside = `lag 1 ${p.r1 ?? '-'}, lag 2 ${p.r2 ?? '-'}; phase share mod 2 ${p.phase2 ?? '-'}, mod 8 ${p.phase8 ?? '-'} (chance ${p.chance2} / ${p.chance8})`;
  const highest = p.peak ? `highest peak lag ${p.peak.lag} r ${p.peak.r}` : 'no peak';
  if (p.lag !== null) return `period ${p.lag} (r ${p.r}, comb ${p.comb}; ${highest}; ${beside})`;
  return `period none (${highest}, floor ${p.floor}; ${beside})`;
}

export interface BlinkSummary {
  frames: number;
  threshold: number;
  /** Events per 100 frames: all, of 16 px and more, of 256 px and more; frames with an event of 16 px and more. */
  eventsPer100: number;
  over16Per100: number;
  over256Per100: number;
  framesWithOver16: number;
  blinkPixelsPer100: number;
  largest: { pixels: number; i: number; box: [number, number, number, number] | null };
  /** The period of the blinks, the autocorrelation at lags 1 and 2 and the share the frame counter's phase explains (`blinkPeriod`). */
  period: BlinkPeriod;
  /** Lags between frames with an event of 16 px and more, most frequent first: [lag, count]. */
  intervals: [number, number][];
  ev: { first: number; last: number; min: number; max: number; maxStep: number; maxStepAt: number; maxRise1s: number; maxFall1s: number };
  targetRange: [number, number];
  /** Frames whose mean luma is over 40 of 255 (the washed frames of a sunrise; round picture-stability 2). */
  framesOverLuma40: number;
  counterGaps: number;
  duplicates: number;
  dipsPer100: number;
  hz: number;
}

/** The run's numbers at one threshold. */
export function summarise(c: BlinkCapture, threshold = c.options.thresholds[c.options.thresholds.length - 1]!): BlinkSummary {
  const fr = c.frames;
  const n = Math.max(1, fr.length);
  const key = String(threshold);
  let events = 0;
  let over16 = 0;
  let over256 = 0;
  let pixels = 0;
  let dips = 0;
  const withEvent: number[] = [];
  let largest: BlinkSummary['largest'] = { pixels: 0, i: -1, box: null };
  for (const x of fr) {
    const a = x.at[key]!;
    events += a.events;
    over16 += a.over16;
    over256 += a.over256;
    pixels += a.pixels;
    dips += x.dips;
    if (a.over16 > 0) withEvent.push(x.i);
    if (a.largest > largest.pixels) largest = { pixels: a.largest, i: x.i, box: a.box };
  }
  // Period: the detrended autocorrelation of the blink pixels per frame (log-compressed: one huge frame must not dominate).
  const period = blinkPeriod(
    fr.map((x) => x.at[key]!.pixels),
    fr.map((x) => x.app),
  );
  const gaps = new Map<number, number>();
  for (let k = 1; k < withEvent.length; k++) gaps.set(withEvent[k]! - withEvent[k - 1]!, (gaps.get(withEvent[k]! - withEvent[k - 1]!) ?? 0) + 1);
  const intervals = [...gaps.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  // Exposure.
  const evs = fr.map((x) => x.ev);
  let maxStep = 0;
  let maxStepAt = -1;
  for (let k = 1; k < fr.length; k++) {
    const d = Math.abs(fr[k]!.ev - fr[k - 1]!.ev);
    if (d > maxStep) {
      maxStep = d;
      maxStepAt = fr[k]!.i;
    }
  }
  let maxRise1s = 0;
  let maxFall1s = 0;
  for (let a = 0, b = 0; a < fr.length; a++) {
    while (b < fr.length - 1 && fr[b]!.t - fr[a]!.t < 1000) b++;
    const d = fr[b]!.ev - fr[a]!.ev;
    maxRise1s = Math.max(maxRise1s, d);
    maxFall1s = Math.min(maxFall1s, d);
  }
  const span = fr.length > 1 ? (fr[fr.length - 1]!.t - fr[0]!.t) / 1000 : 0;
  const targets = fr.map((x) => x.target);
  return {
    frames: fr.length,
    threshold,
    eventsPer100: +((100 * events) / n).toFixed(2),
    over16Per100: +((100 * over16) / n).toFixed(2),
    over256Per100: +((100 * over256) / n).toFixed(2),
    framesWithOver16: withEvent.length,
    blinkPixelsPer100: +((100 * pixels) / n).toFixed(1),
    largest,
    period,
    intervals,
    ev: { first: +evs[0]!.toFixed(2), last: +evs[evs.length - 1]!.toFixed(2), min: +Math.min(...evs).toFixed(2), max: +Math.max(...evs).toFixed(2), maxStep: +maxStep.toFixed(3), maxStepAt, maxRise1s: +maxRise1s.toFixed(2), maxFall1s: +maxFall1s.toFixed(2) },
    targetRange: [+Math.min(...targets).toFixed(2), +Math.max(...targets).toFixed(2)],
    framesOverLuma40: fr.filter((x) => x.meanLuma > 40).length,
    counterGaps: c.counterGaps,
    duplicates: c.duplicates,
    dipsPer100: +((100 * dips) / n).toFixed(1),
    hz: span > 0 ? +((fr.length - 1) / span).toFixed(1) : 0,
  };
}

export function describeSummary(id: string, s: BlinkSummary): string {
  return (
    `[stability] ${id} T>${s.threshold}: ${s.frames} frames at ${s.hz} Hz; events ${s.eventsPer100}/100 frames ` +
    `(>=16 px ${s.over16Per100}, >=256 px ${s.over256Per100}; frames with >=16 px ${s.framesWithOver16}); blink px ${s.blinkPixelsPer100}/100; ` +
    `largest ${s.largest.pixels} px at frame ${s.largest.i}${s.largest.box ? ` box ${s.largest.box.join(',')}` : ''}; ${describePeriod(s.period)}; ` +
    `intervals ${s.intervals.map(([l, k]) => `${l}x${k}`).join(' ') || '-'}; EV ${s.ev.first} -> ${s.ev.last} [${s.ev.min}, ${s.ev.max}] step<=${s.ev.maxStep} 1s +${s.ev.maxRise1s}/${s.ev.maxFall1s}; ` +
    `target [${s.targetRange.join(', ')}]; frames over mean luma 40: ${s.framesOverLuma40}; dips ${s.dipsPer100}/100; counter gaps ${s.counterGaps}, duplicates ${s.duplicates}`
  );
}

// ------------------------------------------------------------------------------------------ the pictures

const decode = (b64: string): Buffer => Buffer.from(b64, 'base64');

function pngOf(rgba: Uint8Array | Buffer, w: number, h: number): Buffer {
  const png = new PNG({ width: w, height: h });
  png.data = Buffer.from(rgba);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
  return PNG.sync.write(png);
}

/** The three crops (i - 1, i, i + 1) side by side, each scaled `scale` times (nearest), on a dark strip with gaps. */
function triplet(crops: Buffer[], c: number, scale: number): Buffer {
  const gap = 8;
  const w = 3 * c * scale + 2 * gap;
  const h = c * scale;
  const out = new PNG({ width: w, height: h });
  out.data.fill(40);
  for (let k = 0; k < 3; k++) {
    const src = crops[k]!;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < c * scale; x++) {
        const s = (Math.floor(y / scale) * c + Math.floor(x / scale)) * 4;
        const d = (y * w + k * (c * scale + gap) + x) * 4;
        out.data[d] = src[s]!;
        out.data[d + 1] = src[s + 1]!;
        out.data[d + 2] = src[s + 2]!;
        out.data[d + 3] = 255;
      }
    }
  }
  return PNG.sync.write(out);
}

/**
 * The exposure over the frames (EV100 white, its target orange; one grid line per EV) above the blink pixels
 * per frame at the main threshold (red bars, log scale), as a PNG of `w` x `h`.
 */
export function exposureChart(c: BlinkCapture, w = 1200, h = 420): Buffer {
  const png = new PNG({ width: w, height: h });
  png.data.fill(0);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
  const fr = c.frames;
  if (fr.length < 2) return PNG.sync.write(png);
  const set = (x: number, y: number, r: number, g: number, b: number): void => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const d = (Math.round(y) * w + Math.round(x)) * 4;
    png.data[d] = r;
    png.data[d + 1] = g;
    png.data[d + 2] = b;
  };
  const top = 300;
  const all = fr.flatMap((x) => [x.ev, x.target]);
  const lo = Math.floor(Math.min(...all)) - 1;
  const hi = Math.ceil(Math.max(...all)) + 1;
  const yOf = (ev: number): number => top - 10 - ((ev - lo) / Math.max(1e-6, hi - lo)) * (top - 20);
  const xOf = (k: number): number => (k / (fr.length - 1)) * (w - 1);
  for (let e = lo; e <= hi; e++) for (let x = 0; x < w; x += 2) set(x, yOf(e), e % 5 === 0 ? 110 : 55, e % 5 === 0 ? 110 : 55, e % 5 === 0 ? 110 : 55);
  for (let k = 0; k < fr.length; k++) {
    const x = xOf(k);
    for (let s = 0; s < 3; s++) {
      set(x, yOf(fr[k]!.target) + s - 1, 255, 150, 30);
      set(x, yOf(fr[k]!.ev) + s - 1, 255, 255, 255);
    }
  }
  const key = String(c.options.thresholds[c.options.thresholds.length - 1]!);
  const maxP = Math.max(1, ...fr.map((x) => x.at[key]!.pixels));
  for (let k = 0; k < fr.length; k++) {
    const p = fr[k]!.at[key]!.pixels;
    if (p <= 0) continue;
    const bar = (Math.log1p(p) / Math.log1p(maxP)) * (h - top - 12);
    for (let y = 0; y < bar; y++) set(xOf(k), h - 2 - y, 230, 40, 40);
  }
  return PNG.sync.write(png);
}

export interface HeatStats {
  /** Pixels that blinked at least once over the main threshold, and in at least 5 % of the judged frames. */
  anyMain: number;
  chronicMain: number;
  /** The same over the lowest threshold. */
  anyLow: number;
  chronicLow: number;
}

/**
 * The heat map: the last judged frame darkened to a third, every pixel that blinked over the lowest threshold
 * tinted yellow and over the main one red, brighter the more often (full at a fifth of the frames).
 */
function heatPicture(capture: BlinkCapture, heat: HeatMap): { png: Buffer; stats: HeatStats } {
  const W = capture.width;
  const H = capture.height;
  const raw = Buffer.from(heat.counts, 'base64');
  const counts = new Uint32Array(raw.buffer, raw.byteOffset, W * H);
  const last = Buffer.from(heat.last, 'base64');
  const png = new PNG({ width: W, height: H });
  const n = Math.max(1, capture.frames.length);
  const chronic = Math.max(1, Math.ceil(0.05 * n));
  const stats: HeatStats = { anyMain: 0, chronicMain: 0, anyLow: 0, chronicLow: 0 };
  for (let p = 0; p < W * H; p++) {
    const lo = counts[p]! & 0xffff;
    const hi = counts[p]! >>> 16;
    const d = 4 * p;
    const g = (0.2126 * last[d]! + 0.7152 * last[d + 1]! + 0.0722 * last[d + 2]!) / 3;
    let r = g;
    let gg = g;
    let b = g;
    if (hi > 0) {
      const k = Math.min(1, 0.35 + (hi / (0.2 * n)) * 0.65);
      r = 255 * k + g * (1 - k);
      gg = 40 * k + g * (1 - k);
      b = 30 * k + g * (1 - k);
      stats.anyMain++;
      if (hi >= chronic) stats.chronicMain++;
    } else if (lo > 0) {
      const k = Math.min(1, 0.3 + (lo / (0.2 * n)) * 0.7);
      r = 230 * k + g * (1 - k);
      gg = 200 * k + g * (1 - k);
      b = 40 * k + g * (1 - k);
    }
    if (lo > 0) {
      stats.anyLow++;
      if (lo >= chronic) stats.chronicLow++;
    }
    png.data[d] = r;
    png.data[d + 1] = gg;
    png.data[d + 2] = b;
    png.data[d + 3] = 255;
  }
  return { png: PNG.sync.write(png), stats };
}

/** Write the capture's JSON, its summary, the exposure chart, the heat map and the pictures of its largest events under `dir`. */
export function writeCapture(dir: string, id: string, result: { capture: BlinkCapture; pictures: (PagePicture | null)[]; heat: HeatMap }, extra: Record<string, unknown> = {}): { summary: BlinkSummary; summaries: BlinkSummary[]; heat: HeatStats; files: string[] } {
  fs.mkdirSync(dir, { recursive: true });
  // The pictures of an earlier capture of this id go (their frame numbers are in their names).
  for (const f of fs.readdirSync(dir)) if (f.startsWith(`${id}-top`)) fs.rmSync(path.join(dir, f));
  const { capture, pictures } = result;
  const summaries = capture.options.thresholds.map((t) => summarise(capture, t));
  const summary = summaries[summaries.length - 1]!;
  const files: string[] = [];
  const hm = heatPicture(capture, result.heat);
  const heatFile = path.join(dir, `${id}-heat.png`);
  fs.writeFileSync(heatFile, hm.png);
  files.push(heatFile);
  const json = path.join(dir, `${id}.json`);
  fs.writeFileSync(json, JSON.stringify({ id, ...extra, summaries, heat: hm.stats, cost: capture.cost, width: capture.width, height: capture.height, options: capture.options, top: capture.top, counterGaps: capture.counterGaps, duplicates: capture.duplicates, wallMs: capture.wallMs, frames: capture.frames }));
  files.push(json);
  const chart = path.join(dir, `${id}-ev.png`);
  fs.writeFileSync(chart, exposureChart(capture));
  files.push(chart);
  capture.top.forEach((ev, k) => {
    const pic = pictures[k];
    if (!pic) return;
    const c = pic.rect[2];
    const crops = pic.crops.map(decode);
    const scale = Math.max(1, Math.min(8, Math.floor(640 / c)));
    const tri = path.join(dir, `${id}-top${k + 1}-f${ev.i}-${ev.pixels}px-prev-blink-next.png`);
    fs.writeFileSync(tri, triplet(crops, c, scale));
    files.push(tri);
    const full = path.join(dir, `${id}-top${k + 1}-f${ev.i}-full.png`);
    fs.writeFileSync(full, pngOf(decode(pic.full), capture.width, capture.height));
    files.push(full);
  });
  return { summary, summaries, heat: hm.stats, files };
}
