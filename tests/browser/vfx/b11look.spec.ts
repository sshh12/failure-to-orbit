/**
 * B11's CURE LOOKED AT (vfx round 2 of 2026-12-15): the day lift-off and the pad's steam, a still and a strip of twelve
 * consecutive frames each, so that a pair of runs - the pages before the cure and after it (out/scratch/vfx/at.mjs, the
 * pages' commit in AT_COMMIT) - can be laid side by side: the cure must not smear the flame nor blur the steam.
 *
 * The vfx lab on its pad (the sun of the lab's day), the game's frame loop with its jitter and temporal resolve (not
 * deterministic): the lab is run to the moment, then stepped one frame of 1/60 s at a time, a picture after each step.
 * Pictures: out/screens/vfx/b11-look/<AT_COMMIT or 'tree'>/<view>-still.png, <view>-strip.png (the twelve frames,
 * four a row, at half size) and <view>-strip-crop.png (the plume's foot and the cloud at full size, four a row).
 *
 * Run (class gpu: pictures): node out/scratch/vfx/at.mjs <sha>[,<sha>] -- tests/browser/vfx/b11look.spec.ts --project=functional
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { expect, expectNoErrors, test } from '../harness';
import { openLab, runAndSettle } from './helpers';

test.use({ viewport: { width: 1280, height: 720 } });
test.describe.configure({ timeout: 8 * 60_000 });

const TAG = process.env['AT_COMMIT'] ?? 'tree';
const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'out', 'screens', 'vfx', 'b11-look', TAG);

/**
 * The views: the lab's pad by day from its own chase camera (the lift-off) and from 150 m (the steam), at the moment
 * `t`; and (the sheath's rim) the lab's reentry by night and by day. LOOK_VIEWS: a comma list of names
 * (default the two of B11).
 */
const ALL_VIEWS = [
  { name: 'day-liftoff', query: 'scene=pad', t: 4.0, crop: [0.3, 0.35, 0.4, 0.6] as const },
  { name: 'day-steam', query: 'scene=pad&dist=150&pitch=4', t: 6.0, crop: [0.2, 0.4, 0.6, 0.55] as const },
  { name: 'night-entry', query: 'scene=reentry&plasma=1&night=1', t: 3.0, crop: [0.25, 0.2, 0.5, 0.6] as const },
  { name: 'night-entry-front', query: 'scene=reentry&plasma=1&night=1&dist=16&yaw=40&pitch=8', t: 3.0, crop: [0.25, 0.2, 0.5, 0.6] as const },
  { name: 'day-entry', query: 'scene=reentry&plasma=1', t: 3.0, crop: [0.25, 0.2, 0.5, 0.6] as const },
];
const WANTED_VIEWS = (process.env['LOOK_VIEWS'] ?? 'day-liftoff,day-steam').split(',');
const VIEWS = ALL_VIEWS.filter((v) => WANTED_VIEWS.includes(v.name));

function crop(buf: Buffer, f: readonly [number, number, number, number]): PNG {
  const src = PNG.sync.read(buf);
  const x0 = Math.round(f[0] * src.width);
  const y0 = Math.round(f[1] * src.height);
  const w = Math.round(f[2] * src.width);
  const h = Math.round(f[3] * src.height);
  const out = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) src.data.copy(out.data, y * w * 4, ((y0 + y) * src.width + x0) * 4, ((y0 + y) * src.width + x0 + w) * 4);
  return out;
}

function sheet(images: PNG[], columns: number, half: boolean): PNG {
  const s = half ? 2 : 1;
  const w = Math.floor(images[0]!.width / s);
  const h = Math.floor(images[0]!.height / s);
  const rows = Math.ceil(images.length / columns);
  const out = new PNG({ width: w * columns + 4 * (columns - 1), height: h * rows + 4 * (rows - 1) });
  out.data.fill(255);
  images.forEach((img, i) => {
    const ox = (i % columns) * (w + 4);
    const oy = Math.floor(i / columns) * (h + 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = ((oy + y) * out.width + ox + x) * 4;
        for (let c = 0; c < 4; c++) {
          let v = 0;
          for (let dy = 0; dy < s; dy++) for (let dx = 0; dx < s; dx++) v += img.data[((y * s + dy) * img.width + x * s + dx) * 4 + c]!;
          out.data[o + c] = Math.round(v / (s * s));
        }
      }
    }
  });
  return out;
}

for (const view of VIEWS) {
  test(`B11 look: ${view.name}, a still and twelve consecutive frames`, async ({ page, pageLog }) => {
    fs.mkdirSync(OUT, { recursive: true });
    await openLab(page, view.query);
    // The game's own loop (the jitter's cycle and the temporal resolve), not the lab's deterministic frames.
    await page.evaluate(() => window.__test!.setDeterministic(false));
    await runAndSettle(page, view.t);
    const still = await page.screenshot();
    fs.writeFileSync(path.join(OUT, `${view.name}-still.png`), still);
    const frames: Buffer[] = [];
    for (let k = 0; k < 12; k++) {
      await page.evaluate(() => window.__vfx!.step(1));
      frames.push(await page.screenshot());
    }
    fs.writeFileSync(path.join(OUT, `${view.name}-strip.png`), PNG.sync.write(sheet(frames.map((b) => PNG.sync.read(b)), 4, true)));
    fs.writeFileSync(path.join(OUT, `${view.name}-strip-crop.png`), PNG.sync.write(sheet(frames.map((b) => crop(b, view.crop)), 4, false)));
    console.log(`[b11look] ${TAG} ${view.name}: ${path.relative(process.cwd(), OUT)}/${view.name}-{still,strip,strip-crop}.png`);
    expect(frames.length).toBe(12);
    await expectNoErrors(page, pageLog);
  });
}
