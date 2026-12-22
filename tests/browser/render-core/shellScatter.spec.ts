/**
 * THE SHELL's IN-SCATTER, PUBLISHED (request atmosphere-clouds-16, core-19's second half; round picture-stability 8, item
 * 3): the shared resource 'atmosphere.shellScatter' read back on a held frame - rgb the in-scatter the atmosphere's
 * composite added to each pixel (pre-exposed), a = 1 where the pixel's ray crosses a shell - for a camera OUTSIDE the
 * shell: Saturn's limb from 1,000 km over its deck (the request's lab view: the shell's top 600 km) and the Earth from
 * low orbit (the gate's leo-day page, 400 km over a shell of 100 km); and for a camera INSIDE a shell (the pad at noon):
 * nothing published, (0, 0, 0, 0) everywhere. Per view: the share of the frame at a = 1, the in-scatter's level there
 * (cd/m^2, the pre-exposed value over the exposure), and how it stands against the HDR target of the frame where a = 1.
 * Pictures `<view>-scatter.png` (rgb over its 99th percentile, sRGB) and `<view>-frame.png` under
 * out/screens/<SHELL_SCATTER_ROUND>/shell-scatter/; measures.json there.
 *   node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/render-core/shellScatter.spec.ts --project=functional
 */
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, test } from '../harness';
import { repoRoot } from '../integration/helpers';

const OUT = path.join(repoRoot, 'out', 'screens', process.env['SHELL_SCATTER_ROUND'] ?? 'picture-stability-8', 'shell-scatter');

test.use({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
test.describe.configure({ timeout: 6 * 60_000 });
test.beforeAll(() => fs.mkdirSync(OUT, { recursive: true }));

interface Read {
  width: number;
  height: number;
  scatter: number[];
  hdr: number[];
  exposure: number;
}

/** The published 'atmosphere.shellScatter' (copied by a compute pass on the renderer's device) and the frame's HDR target, rgba float. */
function readScatter(page: Page): Promise<Read> {
  return page.evaluate(async () => {
    type Renderer = {
      context: { device: GPUDevice };
      resources: { get(k: string): GPUTextureView };
      frameContext: { renderSize: [number, number] } | null;
      exposureInfo(): { exposure: number };
      readHdrPixels(t: 'hdr' | 'resolved'): Promise<{ width: number; height: number; data: Float32Array }>;
    };
    const r = (globalThis as unknown as { __core: { renderer: Renderer } }).__core.renderer;
    const device = r.context.device;
    const [w, h] = r.frameContext!.renderSize;
    const module = device.createShaderModule({
      code: `@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> dst: array<vec4f>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3u) {
  let s = textureDimensions(src);
  if (g.x >= ${w}u || g.y >= ${h}u) { return; }
  dst[g.y * ${w}u + g.x] = select(vec4f(0.0), textureLoad(src, vec2i(min(g.xy, s - vec2u(1u))), 0), g.x < s.x && g.y < s.y);
}`,
    });
    const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } });
    const bytes = w * h * 16;
    const storage = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const readback = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: r.resources.get('atmosphere.shellScatter') }, { binding: 1, resource: { buffer: storage } }] });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
    pass.end();
    enc.copyBufferToBuffer(storage, 0, readback, 0, bytes);
    device.queue.submit([enc.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const scatter = Array.from(new Float32Array(readback.getMappedRange().slice(0)));
    readback.unmap();
    storage.destroy();
    readback.destroy();
    const hdr = await r.readHdrPixels('hdr');
    return { width: w, height: h, scatter, hdr: Array.from(hdr.data), exposure: r.exposureInfo().exposure };
  });
}

function measure(name: string, d: Read): Record<string, unknown> {
  const n = d.width * d.height;
  let crossing = 0;
  let outside = 0;
  const lum: number[] = [];
  const ratio: number[] = [];
  for (let i = 0; i < n; i++) {
    const [r, g, b, a] = [d.scatter[4 * i]!, d.scatter[4 * i + 1]!, d.scatter[4 * i + 2]!, d.scatter[4 * i + 3]!];
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (a >= 0.5) {
      crossing++;
      lum.push(y);
      const yh = 0.2126 * d.hdr[4 * i]! + 0.7152 * d.hdr[4 * i + 1]! + 0.0722 * d.hdr[4 * i + 2]!;
      if (yh > 0) ratio.push(y / yh);
    } else if (r !== 0 || g !== 0 || b !== 0) outside++;
  }
  const q = (xs: number[], p: number): number => (xs.length === 0 ? 0 : [...xs].sort((x, z) => x - z)[Math.min(xs.length - 1, Math.floor(p * xs.length))]!);
  const p99 = q(lum, 0.99);
  // The picture: the in-scatter over its 99th percentile, sRGB.
  const png = new PNG({ width: d.width, height: d.height });
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) {
      const v = p99 > 0 ? Math.min(1, d.scatter[4 * i + c]! / p99) : 0;
      png.data[4 * i + c] = Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
    }
    png.data[4 * i + 3] = 255;
  }
  fs.writeFileSync(path.join(OUT, `${name}-scatter.png`), PNG.sync.write(png));
  const row = {
    crossingShare: +(crossing / n).toFixed(4),
    rgbWithoutCrossing: outside,
    scatterCdM2: { median: +(q(lum, 0.5) / d.exposure).toPrecision(4), p99: +(p99 / d.exposure).toPrecision(4), max: +(q(lum, 1) / d.exposure).toPrecision(4) },
    scatterOverHdr: { p10: +q(ratio, 0.1).toFixed(3), median: +q(ratio, 0.5).toFixed(3), p90: +q(ratio, 0.9).toFixed(3) },
    exposure: d.exposure,
  };
  console.log(`[shell-scatter] ${name}: a = 1 on ${(100 * row.crossingShare).toFixed(2)} % of the frame (rgb without a: ${outside} px); in-scatter there median ${row.scatterCdM2.median} cd/m^2, p99 ${row.scatterCdM2.p99}, max ${row.scatterCdM2.max}; over the frame's HDR p10 ${row.scatterOverHdr.p10}, median ${row.scatterOverHdr.median}, p90 ${row.scatterOverHdr.p90}`);
  return row;
}

const VIEWS: { name: string; url: string; frames: number; outside: boolean }[] = [
  { name: 'saturn-limb-1000km', url: '/labs/giants/?giant=saturn&paused=1&alt=1000000&phase=45&hud=0&coredebug=1', frames: 16, outside: true },
  { name: 'leo-day', url: '/labs/integration/?scene=lowOrbit&orbit=30,15,60&hud=0&governor=off&deterministic=1&paused=1&vehicle=meridian-lunar&coredebug=1', frames: 64, outside: true },
  { name: 'pad-noon', url: '/labs/integration/?scene=pad&sun=180,65&sunsite=earth,18.987556,-155.603239&hud=0&governor=off&deterministic=1&paused=1&vehicle=meridian-lunar&coredebug=1', frames: 64, outside: false },
];

test("the shell's in-scatter for the transparents behind it: published for a camera outside the shell, nothing inside it (request atmosphere-clouds-16)", async ({ page, pageLog }) => {
  const out: Record<string, unknown> = { commit: process.env['FTO_HARNESS_COMMIT'] ?? null };
  for (const v of VIEWS) {
    await openPage(page, v.url, { timeoutMs: 180_000 });
    await assertDiscreteGpu(page);
    await page.evaluate(() => window.__test!.setDeterministic(true));
    let held = { idle: false };
    for (let k = 0; k < 4 && !held.idle; k++) {
      await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 180_000 }).catch(() => undefined);
      held = await page.evaluate((f) => window.__test!.renderExact!(f), v.frames);
    }
    await page.screenshot({ path: path.join(OUT, `${v.name}-frame.png`) });
    const row = measure(v.name, await readScatter(page));
    out[v.name] = { ...row, outsideTheShell: v.outside, held: held.idle };
    if (v.outside) {
      expect.soft(row.crossingShare, `${v.name}: some of the frame crosses the shell`).toBeGreaterThan(0.001);
      expect.soft((row.scatterCdM2 as { p99: number }).p99, `${v.name}: the in-scatter there is light`).toBeGreaterThan(0);
    } else {
      expect.soft(row.crossingShare, `${v.name}: nothing published from inside a shell`).toBe(0);
      expect.soft(row.rgbWithoutCrossing, `${v.name}: nothing published from inside a shell`).toBe(0);
    }
    await expectNoErrors(page, pageLog);
  }
  fs.writeFileSync(path.join(OUT, 'measures.json'), JSON.stringify(out, null, 1));
});
