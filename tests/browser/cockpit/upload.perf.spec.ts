/**
 * THE CABIN'S UPLOAD, STEP BY STEP (at the title's key one interval of 33 ms stood behind
 * `cockpit.prepare` 32 to 33 ms, a step of the cabin's upload). On the cockpit lab, whose scene has a capsule from
 * its first frame and asks for its cabin at once: every displayed frame from the start until the feature is idle,
 * what the feature said of its cabin and how long its `prepare` took (the upload's step runs inside it), and the
 * display interval that frame ended. The frames of the upload are the frames whose cabin was 'uploading' and the
 * one that made it 'ready'; each ran ONE step.
 *
 * Where the feature names its steps (`stats().upload`: name, main-thread ms, bytes handed to the GPU process, rows
 * of the label atlas) they are printed by name; on a page whose feature does not (before cockpit-24) the steps are
 * the frames in the generator's order. A frame's cost, not a line: class gpu, the perf project.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/cockpit/upload.perf.spec.ts --project=perf
 *   (UPLOAD_TAG names the record: out/cockpit/upload-<tag>.json; UPLOAD_LOADS loads of the page, default 3)
 */
import fs from 'node:fs';
import path from 'node:path';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, test, withGpuLock } from '../harness';

test.setTimeout(15 * 60_000);
test.use({ viewport: { width: 2560, height: 1440 } });

const TAG = (process.env.UPLOAD_TAG ?? 'run').replace(/[^A-Za-z0-9-]+/g, '-');
const LOADS = Number(process.env.UPLOAD_LOADS ?? 3);

/** One displayed frame as the logger saw it (the stats are those of the frame before: the logger runs first). */
interface Sample {
  t: number;
  cabin: string;
  prepareMs: number;
  steps: number;
}

/** A step of the upload as the feature names it (cockpit-24 on). */
interface NamedStep {
  step: string;
  ms: number;
  bytes: number;
  rows: number;
}

interface LoadRecord {
  frames: { cabin: string; prepareMs: number; intervalMs: number }[];
  upload: { prepareMs: number; intervalMs: number; named: NamedStep | null }[];
  named: NamedStep[] | null;
  longestIntervalInUpload: number;
  longestPrepareInUpload: number;
}

/** The generator's steps before cockpit-24, in order (feature.ts `uploadModel` at 644eedca). */
const HEAD_STEPS = ['vertex and index buffers', 'occlusion bake', 'small buffers', 'label atlas painted', 'label atlas: texture, copy, mips', 'the groups (ready)'];

test('the cabin\'s upload frame by frame: each step\'s main-thread time and the display interval it ended', async ({ page, pageLog }) => {
  await page.addInitScript(() => {
    const samples: { t: number; cabin: string; prepareMs: number; steps: number }[] = [];
    Object.assign(window, { __uploadLog: samples });
    const tick = (t: number): void => {
      const c = (window as unknown as { __cockpit?: { stats(): { cabin: string; prepareMs: number; upload?: unknown[] } } }).__cockpit;
      if (c) {
        const s = c.stats();
        samples.push({ t, cabin: s.cabin, prepareMs: s.prepareMs, steps: s.upload?.length ?? -1 });
      } else samples.push({ t, cabin: '(no lab yet)', prepareMs: 0, steps: -1 });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const loads: LoadRecord[] = [];
  await withGpuLock(async () => {
    for (let k = 0; k < LOADS; k++) {
      await openPage(page, '/labs/cockpit/?scene=leo&view=cockpit&aim=switches&hud=0&governor=off', { timeoutMs: 180_000 });
      if (k === 0) await assertDiscreteGpu(page);
      await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 120_000 });
      await page.evaluate(() => window.__test!.waitFrames(5));
      const got = await page.evaluate(() => ({
        samples: (window as unknown as { __uploadLog: Sample[] }).__uploadLog.slice(),
        named: ((window.__cockpit!.stats() as unknown as { upload?: NamedStep[] }).upload ?? null) as NamedStep[] | null,
      }));
      // Sample i holds the stats of frame i - 1 and the interval that ended at frame i.
      const frames = got.samples.slice(1).map((s, i) => ({ cabin: s.cabin, prepareMs: s.prepareMs, intervalMs: s.t - got.samples[i]!.t }));
      const first = frames.findIndex((f) => f.cabin === 'uploading');
      const last = frames.findIndex((f, i) => i > first && f.cabin === 'ready');
      expect(first, 'the cabin was written over frames').toBeGreaterThanOrEqual(0);
      expect(last, 'the cabin became ready').toBeGreaterThan(first);
      // The interval a frame's work delays is the one that ends at the NEXT sample.
      const upload = frames.slice(first, last + 1).map((f, i) => ({ prepareMs: f.prepareMs, intervalMs: frames[first + i + 1]?.intervalMs ?? 0, named: got.named?.[i] ?? null }));
      loads.push({
        frames,
        upload,
        named: got.named,
        longestIntervalInUpload: Math.max(...upload.map((u) => u.intervalMs)),
        longestPrepareInUpload: Math.max(...upload.map((u) => u.prepareMs)),
      });
      const label = (i: number): string => upload[i]!.named?.step ?? HEAD_STEPS[i] ?? `step ${i + 1}`;
      console.log(`[upload] load ${k + 1}: ${upload.length} frames of the upload; the longest prepare ${loads[k]!.longestPrepareInUpload.toFixed(1)} ms, the longest display interval ${loads[k]!.longestIntervalInUpload.toFixed(1)} ms`);
      upload.forEach((u, i) => console.log(`[upload]   ${String(i + 1).padStart(3)} ${label(i).padEnd(44)} prepare ${u.prepareMs.toFixed(2).padStart(6)} ms${u.named ? ` (the step ${u.named.ms.toFixed(2)} ms, ${u.named.bytes} bytes, ${u.named.rows} rows)` : ''}; interval after it ${u.intervalMs.toFixed(1)} ms`));
    }
    await expectNoErrors(page, pageLog);
  });
  const out = path.resolve('out', 'cockpit');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, `upload-${TAG}.json`), JSON.stringify({ when: new Date().toISOString(), loads }, null, 2));
  console.log(`[upload] record out/cockpit/upload-${TAG}.json; the longest prepare of the upload per load: ${loads.map((l) => l.longestPrepareInUpload.toFixed(1)).join(', ')} ms; the longest interval: ${loads.map((l) => l.longestIntervalInUpload.toFixed(1)).join(', ')} ms`);
});
