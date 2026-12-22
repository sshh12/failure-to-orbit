/**
 * WHAT CHROME DRAWS BESIDE THE HEIGHTS' KINDS OF WORK (request app-integration-33, item 1): a page of its own (no
 * game, no server: an https origin the test answers itself, a WebGPU canvas of 2560 x 1440 cleared every frame,
 * as a page that draws), and the main thread given, arm by
 * arm, the shapes of work a body's load gives it on the production page - the display intervals (rAF) of each arm
 * are recorded:
 *
 *   idle           nothing (the page's own rhythm);
 *   slices         1 ms of work, then a turn of a channel of the page's own (src/app/taskTurn.ts), and again, for
 *                  1.5 s: the intake draining a backlog;
 *   burst          a worker posts 1,530 messages at once, each a transferred buffer of 64 kB (the reader before the
 *                  pacing): their tasks only, nothing done with the bytes;
 *   burst+slices   the same burst, each arrival 0.33 ms of work taken up in slices of 1 ms with the turn between
 *                  (the reader before the pacing, with the intake);
 *   paced+slices   the same answers sent sixteen to a message, at most two messages in flight, the next when the
 *                  page says it has taken the last (the reader with `READER_PACING`), taken up as above.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/terrain-core/turns.perf.spec.ts --project=perf
 *
 * Writes out/terrain-core/turns.json. A measurement (PACKAGE_RULES 16): it asserts only that every arm ran.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

test('display intervals beside slices, turns and bursts of messages', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 2560, height: 1440 });
  // A page of an https origin of its own (a secure context: WebGPU), answered by the test itself.
  const html = '<!doctype html><html><body style="margin:0;background:#000"><canvas id="c" width="2560" height="1440" style="width:100vw;height:100vh;display:block"></canvas></body></html>';
  await page.route('https://turns.terrain-core.invalid/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: html }));
  await page.goto('https://turns.terrain-core.invalid/');
  const result = await page.evaluate(async () => {
    const canvas = document.getElementById('c') as HTMLCanvasElement;
    const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<any>; getPreferredCanvasFormat(): string } }).gpu;
    const adapter = gpu ? await gpu.requestAdapter() : null;
    const device = adapter ? await adapter.requestDevice() : null;
    const ctx = device ? (canvas.getContext('webgpu') as any) : null;
    if (ctx) ctx.configure({ device, format: gpu!.getPreferredCanvasFormat(), alphaMode: 'opaque' });
    const ctx2d = ctx ? null : canvas.getContext('2d');
    let frame = 0;
    const stamps: number[] = [];
    const draw = (t: number): void => {
      stamps.push(t);
      frame++;
      if (ctx) {
        const enc = device.createCommandEncoder();
        const pass = enc.beginRenderPass({ colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: (frame % 60) / 60, g: 0.1, b: 0.2, a: 1 } }] });
        pass.end();
        device.queue.submit([enc.finish()]);
      } else if (ctx2d) {
        ctx2d.fillStyle = `rgb(${(frame * 4) % 255},20,40)`;
        ctx2d.fillRect(0, 0, 64, 64);
      }
      requestAnimationFrame(draw);
    };
    requestAnimationFrame(draw);
    const busy = (ms: number): void => {
      const end = performance.now() + ms;
      while (performance.now() < end);
    };
    const { port1, port2 } = new MessageChannel();
    const due: (() => void)[] = [];
    port1.onmessage = () => due.shift()?.();
    const turn = (): Promise<void> =>
      new Promise<void>((resolve) => {
        due.push(resolve);
        port2.postMessage(0);
      });
    const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
    /** The intake's shape: what waits is taken up in slices of ~1 ms of work, a turn before each. */
    const intake = (() => {
      let waiting = 0;
      let running = false;
      let slices = 0;
      let taken = 0;
      const run = async (): Promise<void> => {
        running = true;
        while (waiting > 0) {
          await turn();
          const n = Math.min(3, waiting);
          busy(0.33 * n);
          waiting -= n;
          taken += n;
          slices++;
        }
        running = false;
      };
      return {
        enter(): void {
          waiting++;
          if (!running) void run();
        },
        stats: () => ({ slices, taken, waiting }),
        idle: () => !running && waiting === 0,
      };
    })();
    const workerSrc = `
      let pending = [];
      let inFlight = 0;
      let pacing = null;
      const pump = () => {
        while (pacing && pending.length && inFlight < pacing.inFlight) {
          const batch = pending.splice(0, pacing.batch);
          inFlight++;
          postMessage({ answers: batch, paced: true }, batch.map((b) => b.buffer));
        }
      };
      onmessage = (ev) => {
        const m = ev.data;
        if (m.t === 'taken') { inFlight--; pump(); return; }
        pacing = m.pacing;
        const all = [];
        for (let i = 0; i < m.n; i++) all.push(new Uint8Array(m.bytes));
        if (!pacing) { for (const b of all) postMessage({ answers: [b] }, [b.buffer]); return; }
        pending = all;
        pump();
      };`;
    const worker = new Worker(URL.createObjectURL(new Blob([workerSrc], { type: 'text/javascript' })));
    const arm = async (name: string, run: () => Promise<void>): Promise<Record<string, unknown>> => {
      await sleep(300);
      const from = stamps.length;
      const t0 = performance.now();
      await run();
      const ms = performance.now() - t0;
      await sleep(100);
      const s = stamps.slice(from);
      const intervals = s.slice(1).map((t, i) => +(t - s[i]!).toFixed(1));
      return { name, ms: +ms.toFixed(1), frames: intervals.length, of33: intervals.filter((x) => x >= 33).length, longest: Math.max(0, ...intervals), long: intervals.filter((x) => x >= 33), intake: intake.stats() };
    };
    const burst = (pacing: { batch: number; inFlight: number } | null, take: boolean): Promise<void> =>
      new Promise<void>((resolve) => {
        let got = 0;
        worker.onmessage = (ev) => {
          const m = ev.data as { answers: Uint8Array[]; paced?: boolean };
          got += m.answers.length;
          if (take) for (let i = 0; i < m.answers.length; i++) intake.enter();
          if (m.paced) worker.postMessage({ t: 'taken' });
          if (got === 1530) {
            const wait = async (): Promise<void> => {
              while (!intake.idle()) await sleep(5);
              resolve();
            };
            void wait();
          }
        };
        worker.postMessage({ t: 'go', n: 1530, bytes: 65536, pacing });
      });
    const arms: Record<string, unknown>[] = [];
    arms.push(await arm('idle', () => sleep(1500)));
    arms.push(
      await arm('slices', async () => {
        const end = performance.now() + 1500;
        while (performance.now() < end) {
          await turn();
          busy(1);
        }
      }),
    );
    arms.push(await arm('burst', () => burst(null, false)));
    arms.push(await arm('burst+slices', () => burst(null, true)));
    arms.push(await arm('paced+slices', () => burst({ batch: 16, inFlight: 2 }, true)));
    return { gpu: ctx !== null, ua: navigator.userAgent, arms };
  });
  const out = path.join('out', 'terrain-core');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'turns.json'), JSON.stringify({ when: new Date().toISOString(), ...result }, null, 1));
  console.log(JSON.stringify(result, null, 1));
  expect((result.arms as unknown[]).length).toBe(5);
  expect(result.gpu).toBe(true);
});

/**
 * THE SAME SLICES WITH THE DECODE'S ALLOCATIONS (the production run of round 2: the long frames of the first
 * quarter second after the key are "in no script" while the intake drains): on a page that holds a heap of its
 * own (a million small objects), 1,530 arrivals taken up three a slice with the page's turn between, each as the
 * store takes a height tile up - a zlib stream of 134,162 B inflated by `DecompressionStream` into a new buffer, its
 * samples to metres in a new Float32Array of 259 x 259, the counts in a new Int16Array that is KEPT (as the store
 * keeps them) - and the same without the Float32Array.
 */
test('display intervals beside slices that allocate as the decode does', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 2560, height: 1440 });
  const html = '<!doctype html><html><body style="margin:0;background:#000"><canvas id="c" width="2560" height="1440" style="width:100vw;height:100vh;display:block"></canvas></body></html>';
  await page.route('https://turns.terrain-core.invalid/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: html }));
  await page.goto('https://turns.terrain-core.invalid/');
  const result = await page.evaluate(async () => {
    const canvas = document.getElementById('c') as HTMLCanvasElement;
    const gpu = (navigator as unknown as { gpu: { requestAdapter(): Promise<any>; getPreferredCanvasFormat(): string } }).gpu;
    const device = await (await gpu.requestAdapter()).requestDevice();
    const ctx = canvas.getContext('webgpu') as any;
    ctx.configure({ device, format: gpu.getPreferredCanvasFormat(), alphaMode: 'opaque' });
    let frame = 0;
    const stamps: number[] = [];
    const draw = (t: number): void => {
      stamps.push(t);
      frame++;
      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: (frame % 60) / 60, g: 0.1, b: 0.2, a: 1 } }] });
      pass.end();
      device.queue.submit([enc.finish()]);
      requestAnimationFrame(draw);
    };
    requestAnimationFrame(draw);
    // a heap of the page's own: what a collection has to mark
    const heap: { a: number; b: number[] }[] = [];
    for (let i = 0; i < 1_000_000; i++) heap.push({ a: i, b: [i, i + 1] });
    (globalThis as { __heap?: unknown }).__heap = heap;
    const { port1, port2 } = new MessageChannel();
    const due: (() => void)[] = [];
    port1.onmessage = () => due.shift()?.();
    const turn = (): Promise<void> =>
      new Promise<void>((resolve) => {
        due.push(resolve);
        port2.postMessage(0);
      });
    const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
    const N = 259 * 259;
    // one height tile's file: counts that change slowly, deflated (about the size of the baked ones)
    const raw = new Uint8Array(N * 2 + 16);
    for (let i = 0; i < N; i++) {
      const v = Math.round(3000 + 800 * Math.sin(i / 97) + 300 * Math.sin(i / 7.3) + (i % 13));
      raw[16 + 2 * i] = v & 255;
      raw[17 + 2 * i] = v >> 8;
    }
    const through = async (bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> => {
      const w = stream.writable.getWriter();
      void w.write(bytes as Uint8Array<ArrayBuffer>);
      void w.close();
      return new Uint8Array(await new Response(stream.readable).arrayBuffer());
    };
    const file = await through(raw, new CompressionStream('deflate'));
    const kept: Int16Array[] = [];
    const takeUp = async (metres: boolean): Promise<void> => {
      const inflated = await through(file, new DecompressionStream('deflate'));
      const dv = new DataView(inflated.buffer, 16);
      const q = new Int16Array(N);
      if (metres) {
        const h = new Float32Array(N);
        for (let i = 0; i < N; i++) h[i] = 0.5 * dv.getInt16(2 * i, true) - 100;
        for (let i = 0; i < N; i++) q[i] = Math.round((h[i]! + 100) / 0.5);
      } else for (let i = 0; i < N; i++) q[i] = dv.getInt16(2 * i, true);
      kept.push(q);
    };
    const arm = async (name: string, metres: boolean): Promise<Record<string, unknown>> => {
      kept.length = 0;
      await sleep(1500);
      const from = stamps.length;
      const t0 = performance.now();
      for (let done = 0; done < 1530; ) {
        await turn();
        const n = Math.min(3, 1530 - done);
        await Promise.all(Array.from({ length: n }, () => takeUp(metres)));
        done += n;
      }
      const ms = performance.now() - t0;
      await sleep(300);
      const s = stamps.slice(from);
      const intervals = s.slice(1).map((t, i) => +(t - s[i]!).toFixed(1));
      return { name, ms: +ms.toFixed(1), frames: intervals.length, of33: intervals.filter((x) => x >= 33).length, longest: Math.max(0, ...intervals), long: intervals.filter((x) => x >= 33), fileBytes: file.byteLength };
    };
    const arms: Record<string, unknown>[] = [];
    arms.push(await arm('decode as the store does (inflate, metres, counts kept)', true));
    arms.push(await arm('decode without the metres (inflate, counts kept)', false));
    arms.push(await arm('decode as the store does, again', true));
    return { arms };
  });
  const out = path.join('out', 'terrain-core');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'turns-decode.json'), JSON.stringify({ when: new Date().toISOString(), ...result }, null, 1));
  console.log(JSON.stringify(result, null, 1));
  expect(result.arms.length).toBe(3);
});
