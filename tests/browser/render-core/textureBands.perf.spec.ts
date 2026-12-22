/**
 * WHAT A FRAME'S TEXTURE WRITES COST THE GPU PROCESS (round core-textures): the budget of
 * bytes a frame is derived from this. On the render-core lab at 2560 x 1440 (the stand, the renderer pinned), the
 * mesh store is given two of the launch site's 2048 maps (`tile_orm.png`, linear, and `concrete_albedo.png`, sRGB:
 * 32 MiB of level 0 and their chains) under each budget in turn, a Chrome trace recording the GPU process: per
 * display frame, the time of its main thread in WebGPU's command batches (`WebGPUDecoderImpl::HandleDawnCommands`:
 * where a write's payload is copied, nothing inside it instrumented) against the bytes the store's read-out says
 * the frame handed over (`MeshSystem.textureWrites`), and the display intervals of the same frames.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/render-core/textureBands.perf.spec.ts --project=perf
 *
 * `BANDS_BUDGETS=262144,1048576` picks the budgets (bytes). Record out/core-textures/textureBands.json, traces
 * out/scratch/core-textures/traces/bands-<bytes>.json. A MEASUREMENT FOR A DERIVATION, NOT A LINE: nothing here
 * asserts a time (tracing costs every process time; the numbers are the ratio of a band's bytes to the GPU
 * process's milliseconds, read beside the same run's frames without writes).
 */
import fs from 'node:fs';
import path from 'node:path';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, test, waitIdle, withGpuLock } from '../harness';

test.use({ viewport: { width: 2560, height: 1440 }, deviceScaleFactor: 1 });

const MiB = 1 << 20;
const BUDGETS = (process.env.BANDS_BUDGETS ?? `${MiB / 4},${MiB / 2},${MiB},${2 * MiB},${4 * MiB},${16 * MiB}`).split(',').map(Number);
const MAPS = ['/assets/vehicle/tile_orm.png', '/assets/vehicle/concrete_albedo.png'];
const CATEGORIES = ['toplevel', 'gpu', 'gpu.dawn', 'disabled-by-default-gpu.dawn', 'gpu.service', 'viz', 'blink.user_timing'];

interface TraceEvent {
  name: string;
  ph: string;
  ts: number;
  dur?: number;
  pid: number;
  tid: number;
  args?: { name?: string };
}

interface Round {
  budget: number;
  /** The page's clock at the mark `bands:begin:<budget>`, and the frames' beginnings (rAF) from it to the end. */
  markMs: number;
  frames: number[];
  writes: { at: number; bytes: number; bandBytes: number; mipBytes: number; pieces: string[] }[];
}

/** Least squares of y on the columns of x (with an intercept first). */
function fit(x: number[][], y: number[]): number[] {
  const k = x[0]!.length + 1;
  const a = Array.from({ length: k }, () => new Array<number>(k + 1).fill(0));
  for (let i = 0; i < y.length; i++) {
    const row = [1, ...x[i]!];
    for (let r = 0; r < k; r++) {
      for (let c = 0; c < k; c++) a[r]![c]! += row[r]! * row[c]!;
      a[r]![k]! += row[r]! * y[i]!;
    }
  }
  for (let p = 0; p < k; p++) {
    let best = p;
    for (let r = p + 1; r < k; r++) if (Math.abs(a[r]![p]!) > Math.abs(a[best]![p]!)) best = r;
    [a[p], a[best]] = [a[best]!, a[p]!];
    for (let r = 0; r < k; r++) {
      if (r === p || a[p]![p] === 0) continue;
      const f = a[r]![p]! / a[p]![p]!;
      for (let c = p; c <= k; c++) a[r]![c]! -= f * a[p]![c]!;
    }
  }
  return a.map((r, i) => (r[i] === 0 ? 0 : r[k]! / r[i]!));
}

const q = (xs: number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? 0 : s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
};

test('the GPU process\'s time for the mesh store\'s texture writes, by the bytes of a frame', async ({ page, pageLog }) => {
  test.setTimeout(15 * 60_000);
  const traceDir = path.resolve('out', 'scratch', 'core-textures', 'traces');
  fs.mkdirSync(traceDir, { recursive: true });
  const rows: Record<string, unknown>[] = [];
  const samples: { bandMiB: number; mipMiB: number; gpuMs: number }[] = [];
  await withGpuLock(async () => {
    await openPage(page, '/labs/render-core/?sun=110,32&hud=0&scale=1&governor=off');
    await assertDiscreteGpu(page);
    await waitIdle(page, 120);
    for (const budget of BUDGETS) {
      await page.context().browser()!.startTracing(page, { path: path.join(traceDir, `bands-${budget}.json`), categories: CATEGORIES });
      const round: Round = await page.evaluate(
        async ({ budget, maps }) => {
          const meshes = window.__lab!.renderer.core.meshes;
          meshes.setTextureUploadBytes(budget);
          const frames: number[] = [];
          let on = true;
          const tick = (): void => {
            frames.push(performance.now());
            if (on) requestAnimationFrame(tick);
          };
          // Frames without writes first (the GPU process's own share of a frame), then the writes.
          requestAnimationFrame(tick);
          await window.__test!.waitFrames(60);
          performance.mark(`bands:begin:${budget}`);
          const markMs = performance.now();
          const tri = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
          const model = meshes.createModel({
            name: `bands.${budget}`,
            lods: [{ positions: tri, normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), tangents: new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]), uvs: new Float32Array([0, 0, 1, 0, 0, 1]), indices: new Uint32Array([0, 1, 2]), groups: [{ material: 0, start: 0, count: 3 }], bounds: { min: [0, 0, 0], max: [1, 1, 0] } }],
            materials: [{ name: `bands.${budget}`, shading: 'standard', baseColor: [1, 1, 1], metallic: 0, roughness: 0.5, textures: { orm: `${maps[0]}?bands=${budget}`, baseColor: `${maps[1]}?bands=${budget}` } }],
          });
          model.requestTextures();
          // (The store keeps the last 64 frames that wrote: read every frame, each frame once.)
          const seen = new Map<number, ReturnType<typeof meshes.textureWrites>[number]>();
          const gather = (): void => {
            for (const f of meshes.textureWrites(markMs)) seen.set(f.frame, structuredClone(f));
          };
          while (!meshes.isIdle()) {
            await window.__test!.waitFrames(1);
            gather();
          }
          await window.__test!.waitFrames(30);
          gather();
          on = false;
          // (A texture's line holds its bands' bytes and its one mip level's. Both maps are 2048 x 2048, twelve
          // levels: the level made is 11 - mipsLeft, its bytes its texels x 4.)
          const writes = [...seen.values()].sort((a, b) => a.frame - b.frame).map((f) => {
            let mipBytes = 0;
            for (const t of f.textures) if (t.mips > 0) mipBytes += Math.max(1, 2048 >> (11 - t.mipsLeft)) ** 2 * 4;
            return { at: f.at, bytes: f.bytes, bandBytes: f.bytes - mipBytes, mipBytes, pieces: f.textures.map((t) => `${t.label.split('/').pop()}: ${t.bands} bands, ${t.mips} mips, ${t.bytes} B`) };
          });
          model.destroy();
          return { budget, markMs, frames, writes };
        },
        { budget, maps: MAPS },
      );
      const buffer = await page.context().browser()!.stopTracing();
      const events = (JSON.parse(buffer.toString('utf8')) as { traceEvents: TraceEvent[] }).traceEvents;
      const procs = new Map<number, string>();
      const threads = new Map<string, string>();
      for (const e of events) {
        if (e.ph === 'M' && e.name === 'process_name') procs.set(e.pid, e.args?.name ?? '');
        if (e.ph === 'M' && e.name === 'thread_name') threads.set(`${e.pid}:${e.tid}`, e.args?.name ?? '');
      }
      const mark = events.find((e) => e.name === `bands:begin:${budget}`);
      expect(mark, 'the mark of the round in the trace').toBeTruthy();
      const toTrace = (ms: number): number => mark!.ts + (ms - round.markMs) * 1000;
      const batches = events.filter((e) => e.name === 'WebGPUDecoderImpl::HandleDawnCommands' && e.ph === 'X' && procs.get(e.pid) === 'GPU Process');
      // Per display frame: the GPU process's time in batches that began in it, and the bytes the store wrote in it.
      const perFrame: { begin: number; interval: number; gpuMs: number; bytes: number; bandBytes: number; mipBytes: number }[] = [];
      for (let i = 0; i + 1 < round.frames.length; i++) {
        const [a, b] = [round.frames[i]!, round.frames[i + 1]!];
        const [ta, tb] = [toTrace(a), toTrace(b)];
        const gpuMs = batches.filter((e) => e.ts >= ta && e.ts < tb).reduce((s, e) => s + (e.dur ?? 0), 0) / 1000;
        const w = round.writes.filter((x) => x.at >= a && x.at < b);
        perFrame.push({ begin: a, interval: b - a, gpuMs, bytes: w.reduce((s, x) => s + x.bytes, 0), bandBytes: w.reduce((s, x) => s + x.bandBytes, 0), mipBytes: w.reduce((s, x) => s + x.mipBytes, 0) });
      }
      const idle = perFrame.filter((f) => f.begin < round.markMs);
      const writing = perFrame.filter((f) => f.bytes > 0);
      const span = perFrame.filter((f) => f.begin >= round.markMs && f.begin <= (round.writes[round.writes.length - 1]?.at ?? round.markMs));
      for (const f of [...idle, ...writing]) samples.push({ bandMiB: f.bandBytes / MiB, mipMiB: f.mipBytes / MiB, gpuMs: f.gpuMs });
      const own = fit(perFrame.filter((f) => f.begin < round.markMs || f.bytes > 0).map((f) => [f.bandBytes / MiB, f.mipBytes / MiB]), perFrame.filter((f) => f.begin < round.markMs || f.bytes > 0).map((f) => f.gpuMs));
      const longest = writing.reduce((m, f) => (f.gpuMs > m.gpuMs ? f : m), writing[0] ?? { gpuMs: 0, bytes: 0, interval: 0 });
      const row = {
        budget,
        writingFrames: round.writes.length,
        bytes: round.writes.reduce((s, x) => s + x.bytes, 0),
        maxFrameBytes: Math.max(0, ...round.writes.map((x) => x.bytes)),
        idleGpuMs: { p50: q(idle.map((f) => f.gpuMs), 0.5), max: q(idle.map((f) => f.gpuMs), 1) },
        writingGpuMs: { p50: q(writing.map((f) => f.gpuMs), 0.5), p90: q(writing.map((f) => f.gpuMs), 0.9), max: longest.gpuMs, maxFrameBytes: longest.bytes },
        fitMsPerMiB: { base: Number(own[0]!.toFixed(3)), band: Number(own[1]!.toFixed(3)), mip: Number(own[2]!.toFixed(3)) },
        intervals: { idleMax: q(idle.map((f) => f.interval), 1), writingMax: q(span.map((f) => f.interval), 1), of33: span.filter((f) => f.interval >= 33).length, frames: span.length },
        batchesOver10ms: batches.filter((e) => (e.dur ?? 0) >= 10_000).map((e) => Number(((e.dur ?? 0) / 1000).toFixed(1))),
      };
      rows.push(row);
      console.log(`bands ${budget / 1024} KiB: ${row.writingFrames} frames wrote ${(row.bytes / MiB).toFixed(1)} MiB (at most ${(row.maxFrameBytes / 1024).toFixed(0)} KiB); GPU process in batches a frame: idle p50 ${row.idleGpuMs.p50.toFixed(2)} max ${row.idleGpuMs.max.toFixed(2)} ms, writing p50 ${row.writingGpuMs.p50.toFixed(2)} p90 ${row.writingGpuMs.p90.toFixed(2)} max ${row.writingGpuMs.max.toFixed(2)} ms (that frame ${(row.writingGpuMs.maxFrameBytes / 1024).toFixed(0)} KiB); fit ms = ${row.fitMsPerMiB.base} + ${row.fitMsPerMiB.band} x band MiB + ${row.fitMsPerMiB.mip} x mip MiB; intervals idle max ${row.intervals.idleMax.toFixed(1)}, writing max ${row.intervals.writingMax.toFixed(1)} ms, ${row.intervals.of33} of 33 ms or more in ${row.intervals.frames}; batches of 10 ms or more: ${row.batchesOver10ms.join(', ') || 'none'}`);
      for (const w of round.writes.slice(0, 3)) console.log(`bands ${budget / 1024} KiB:   a frame: ${w.bytes} B - ${w.pieces.join('; ')}`);
      expect(row.bytes).toBeGreaterThan(32 * MiB);
    }
    const all = fit(samples.map((s) => [s.bandMiB, s.mipMiB]), samples.map((s) => s.gpuMs));
    console.log(`bands, every round: the GPU process's ms in batches a frame = ${all[0]!.toFixed(3)} + ${all[1]!.toFixed(3)} x MiB of bands + ${all[2]!.toFixed(3)} x MiB of mip levels (${samples.length} frames)`);
    const out = path.resolve('out', 'core-textures');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'textureBands.json'), JSON.stringify({ rounds: rows, fit: { base: all[0], band: all[1], mip: all[2] } }, null, 2));
    await expectNoErrors(page, pageLog);
  });
});
