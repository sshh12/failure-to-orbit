/**
 * The far sea is ONE picture on every load. Each reference checkpoint with the sea to the horizon
 * is opened on fresh page loads and captured as the image gate captures it (the first-capture rule: a lead-in, then
 * two captures that must be identical); every load's picture must be the first load's, bit for bit.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/ocean/states.spec.ts --project=functional
 *   OCEAN_STATES_LOADS=20                               fresh loads per checkpoint (default 20)
 *   OCEAN_STATES_CHECKPOINTS=pad-noon,shoreline         the checkpoints (default: the four of the request); also
 *                                                       `near-sea-stepped` and `splashdown-stepped`, the stepped
 *                                                       views of exact.spec.ts (no checkpoints of the manifest:
 *                                                       OWN_VIEWS below)
 *   OCEAN_STATES_QUERY="&without=atmosphere"            appended to every page (whose state is it?)
 *   OCEAN_STATES_DIAG=1                                 on the first load of every distinct picture: the same view
 *                                                       with one term of the near pass off at a time, and the rows of
 *                                                       every input, so that two states can be told apart term by term
 *   OCEAN_STATES_STOP=3                                 with DIAG: stop a checkpoint once another state has shown this often
 *
 * What a load that differs prints: where the pixels are, and which of the sea's inputs were not the same as on the
 * first load (OceanDebug.fingerprint: the frame, the ocean's own state and textures, every shared resource its passes
 * read). At the end, per checkpoint: the states by load, and the inputs whose hash separates the loads exactly as the
 * picture does. Files: out/screens/ocean/states-<checkpoint>-state<k>.png (the first load of each state),
 * -state<k>.marks.png (its differing pixels against state 1), out/screens/ocean/states-<checkpoint>.json (every
 * load's hashes; with DIAG the rows of each state's first load).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { describeDifferenceMap, differenceMap, markDifferences } from '../exactProbe';
import { assertDiscreteGpu, captureDeterministic, captureReference, expect, openCheckpoint, openPage, readBaselineManifest, runBaselineSteps, test } from '../harness';

const manifest = readBaselineManifest();
const [width, height] = manifest.viewport;
const LOADS = Math.max(2, Number(process.env.OCEAN_STATES_LOADS ?? 20));
const NAMES = (process.env.OCEAN_STATES_CHECKPOINTS ?? 'sweep-app-pad,pad-noon,ocean-climb-2m,shoreline').split(',').map((s) => s.trim()).filter(Boolean);
const QUERY = process.env.OCEAN_STATES_QUERY ?? '';

/**
 * Views that are no checkpoint of the manifest. `near-sea-stepped`: the framing of request lead-7 as exact.spec.ts
 * asserts it (a ground camera 3 km east of the pad, 60 m above the sea, looking at the ascending vehicle over the
 * near sea; 180 steps of 1/60 s with the loop stopped, then frozen; without the atmosphere package, whose own state
 * differs from load to load after a stepped simulation).
 */
const OWN_VIEWS: Record<string, { page: string; setup: Parameters<typeof runBaselineSteps>[1]; frames: number }> = {
  'near-sea-stepped': {
    page: '/labs/integration/?scene=ascent&start=450&throttle=1&sun=140,50&sunsite=earth,18.987556,-155.603239&hud=0&governor=off&deterministic=1&paused=1&without=atmosphere',
    setup: [
      { call: '__integration.watchVesselFrom', args: [{ bodyId: 'earth', latDeg: 18.987556, lonDeg: -155.574706, alt: 60 }] },
      { call: '__lab.setLoop', args: [false] },
      { call: '__lab.setPaused', args: [false] },
      { call: '__lab.renderFrame', args: [1 / 60], repeat: 180 },
      { call: '__lab.setPaused', args: [true] },
      { call: '__lab.setLoop', args: [true] },
      { waitIdle: true },
    ],
    frames: 64,
  },
  // exact.spec's other stepped view: the capsule under its chutes from 20 m, 240 steps to the water, frozen.
  'splashdown-stepped': {
    page: '/labs/integration/?scene=chutes&start=20&hud=0&governor=off&deterministic=1&paused=1&without=atmosphere',
    setup: [
      { call: '__lab.setLoop', args: [false] },
      { call: '__lab.setPaused', args: [false] },
      { call: '__lab.renderFrame', args: [1 / 60], repeat: 240 },
      { call: '__lab.setPaused', args: [true] },
      { call: '__lab.setLoop', args: [true] },
      { waitIdle: true },
    ],
    frames: 64,
  },
};
const DIAG = process.env.OCEAN_STATES_DIAG === '1';
const STOP = Math.max(1, Number(process.env.OCEAN_STATES_STOP ?? 3));

test.describe.configure({ timeout: 90 * 60_000 });
test.use({ viewport: { width, height }, deviceScaleFactor: 1 });

interface Entry {
  hash: string;
  size: number[];
  rows?: number[];
}
type Fingerprint = Record<string, Entry>;
interface OceanHandle {
  debug: {
    fingerprint(withRows?: boolean): Promise<Fingerprint>;
    setProfileSkip(mask: number): void;
    forceNearFieldOff(off: boolean): void;
    setChopScale(scale: number): void;
    setDebugView(view: string): void;
    state(): Record<string, unknown>;
  };
}

/** One term of the near pass off (OCEAN_PROFILE_SKIP), the near field off, the chop off, or one debug view. */
const TOGGLES = ['skip-sunShadow', 'skip-cloudLight', 'skip-glitter', 'skip-foam', 'skip-waveLayers', 'skip-seabed', 'skip-ambient', 'skip-directSun', 'near-off', 'chop-0', 'view-roughness', 'view-normal', 'view-skyReflection'] as const;

async function setToggle(page: Page, name: string | null): Promise<void> {
  await page.evaluate((n) => {
    const d = (window.__integration!.handles['ocean.createOceanFeature'] as unknown as OceanHandle).debug;
    d.setProfileSkip(0);
    d.forceNearFieldOff(false);
    d.setChopScale(1);
    d.setDebugView('none');
    const skip: Record<string, number> = { 'skip-sunShadow': 128, 'skip-cloudLight': 256, 'skip-glitter': 1, 'skip-foam': 2, 'skip-waveLayers': 32, 'skip-seabed': 4 | 16 | 4096, 'skip-ambient': 512, 'skip-directSun': 1024 };
    if (n === null) return;
    if (n in skip) d.setProfileSkip(skip[n]!);
    else if (n === 'near-off') d.forceNearFieldOff(true);
    else if (n === 'chop-0') d.setChopScale(0);
    else if (n.startsWith('view-')) d.setDebugView(n.slice(5));
  }, name);
}

const hasOcean = (page: Page): Promise<boolean> => page.evaluate(() => window.__integration?.handles['ocean.createOceanFeature'] !== undefined);

async function fingerprintOf(page: Page, withRows: boolean): Promise<Fingerprint | null> {
  if (!(await hasOcean(page))) return null;
  return page.evaluate((rows) => (window.__integration!.handles['ocean.createOceanFeature'] as unknown as OceanHandle).debug.fingerprint(rows), withRows);
}

/** What else the page can say about its state: the exposure, who was at work around the capture, the terrain's selection. */
async function pageState(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(() => {
    const out: Record<string, unknown> = {};
    const lab = window.__lab;
    if (lab) {
      const e = lab.renderer.exposureInfo();
      out.ev100 = e.ev100;
      const x = lab.renderer.exactInfo();
      out.exact = x ? { rounds: x.rounds, busyLeadIn: x.busyLeadIn, busyBefore: x.busyBefore, busyAfter: x.busyAfter } : null;
    }
    const handles = window.__integration?.handles ?? {};
    for (const [key, h] of Object.entries(handles)) {
      const stats = (h as { debug?: { stats?: () => unknown } } | null)?.debug?.stats;
      if (typeof stats !== 'function') continue;
      try {
        const s = (h as { debug: { stats(): Record<string, unknown> } }).debug.stats();
        // (Timings differ from load to load by nature: left out.)
        const { cpu: _cpu, selectMs: _s, prefetchMs: _p, ...rest } = s;
        out[key] = rest;
      } catch (err) {
        out[key] = `stats() threw: ${String(err)}`;
      }
    }
    const ocean = handles['ocean.createOceanFeature'] as unknown as OceanHandle | undefined;
    if (ocean) out.ocean = ocean.debug.state();
    return JSON.parse(JSON.stringify(out)) as Record<string, unknown>;
  });
}

const differingKeys = (a: Fingerprint, b: Fingerprint): string[] => Object.keys({ ...a, ...b }).filter((k) => a[k]?.hash !== b[k]?.hash);

/** Rows of two entries that differ: how many, from where to where. */
function rowDifference(a: Entry | undefined, b: Entry | undefined): string {
  if (!a?.rows || !b?.rows) return 'no rows';
  const rows: number[] = [];
  for (let i = 0; i < Math.max(a.rows.length, b.rows.length); i++) if (a.rows[i] !== b.rows[i]) rows.push(i);
  if (rows.length === 0) return 'rows equal';
  return `${rows.length} of ${a.rows.length} rows / words differ, ${rows[0]} to ${rows[rows.length - 1]}${rows.length <= 24 ? ` (${rows.join(', ')})` : ''}`;
}

for (const name of NAMES) {
  test(`the far sea is one picture on every load: ${name}, ${LOADS} loads`, async ({ page }) => {
    const entry = manifest.checkpoints[name] ?? OWN_VIEWS[name];
    if (!entry || entry.page === null) throw new Error(`"${name}" is not a framed checkpoint of the manifest`);
    const dir = path.join(process.cwd(), 'out', 'screens', 'ocean');
    fs.mkdirSync(dir, { recursive: true });
    // The states seen: the picture of the first load that showed each, and what was taken on that load.
    const states: { load: number; image: Buffer; fingerprint: Fingerprint | null; toggles: Record<string, Buffer> }[] = [];
    const loads: { load: number; state: number; pixels: number; maxAbs: number; fingerprint: Fingerprint | null; page: Record<string, unknown> }[] = [];
    for (let load = 1; load <= LOADS; load++) {
      if (load > 1) await page.goto('about:blank');
      if (QUERY === '' && !(name in OWN_VIEWS)) await openCheckpoint(page, name, { timeoutMs: 300_000 });
      else {
        // (The checkpoint's page with something appended: opened as openCheckpoint opens it.)
        await openPage(page, `${entry.page}${QUERY}`, { timeoutMs: 300_000 });
        await assertDiscreteGpu(page);
        await runBaselineSteps(page, entry.setup ?? [], 300_000);
      }
      const { image } = await captureReference(page, entry.frames, `checkpoint "${name}", load ${load}`, 300_000);
      let state = states.findIndex((s) => s.image.equals(image));
      const isNew = state < 0;
      const fingerprint = await fingerprintOf(page, DIAG && isNew);
      const info = await pageState(page);
      let pixels = 0;
      let maxAbs = 0;
      if (isNew) {
        state = states.length;
        const toggles: Record<string, Buffer> = {};
        fs.writeFileSync(path.join(dir, `states-${name}-state${state + 1}.png`), image);
        if (state > 0) {
          const d = differenceMap(states[0]!.image, image);
          fs.writeFileSync(path.join(dir, `states-${name}-state${state + 1}.marks.png`), markDifferences(states[0]!.image, image));
          console.log(`[states] ${name} load ${load}: ANOTHER PICTURE (state ${state + 1}): ${describeDifferenceMap(d)}`);
        }
        if (DIAG && (await hasOcean(page))) {
          for (const t of TOGGLES) {
            await setToggle(page, t);
            toggles[t] = await captureDeterministic(page, entry.frames, 300_000);
          }
          await setToggle(page, null);
        }
        states.push({ load, image, fingerprint, toggles });
      }
      if (state > 0) {
        const d = differenceMap(states[0]!.image, image);
        pixels = d.differingPixels;
        maxAbs = d.maxAbs;
      }
      loads.push({ load, state, pixels, maxAbs, fingerprint, page: info });
      const first = loads[0]!;
      const keys = fingerprint && first.fingerprint ? differingKeys(first.fingerprint, fingerprint) : [];
      console.log(`[states] ${name} load ${load}: state ${state + 1}${pixels > 0 ? `, ${pixels} px differ from load 1 by up to ${maxAbs}` : ''}; EV ${String(info.ev100)}; inputs that differ from load 1: ${fingerprint ? (keys.length > 0 ? keys.join(', ') : 'none') : 'not read (no ocean handle on this page)'}`);
      const others = loads.filter((l) => l.state > 0).length;
      if (DIAG && others >= STOP && loads.length - others >= 2) break;
    }

    // Which inputs tell the states apart exactly as the picture does, and which differ without the picture differing.
    const first = loads[0]!;
    console.log(`[states] ${name}: states by load: ${loads.map((l) => l.state + 1).join(' ')}`);
    if (first.fingerprint) {
      const keys = Object.keys(first.fingerprint);
      const separates: string[] = [];
      const noisy: string[] = [];
      for (const k of keys) {
        const differs = loads.map((l) => l.fingerprint?.[k]?.hash !== first.fingerprint![k]?.hash);
        if (!differs.some(Boolean)) continue;
        if (loads.every((l, i) => differs[i] === l.state > 0)) separates.push(k);
        else noisy.push(`${k} (loads ${loads.filter((_, i) => differs[i]).map((l) => l.load).join(' ')})`);
      }
      console.log(`[states] ${name}: inputs that differ exactly where the picture does: ${separates.length > 0 ? separates.join(', ') : 'none'}`);
      console.log(`[states] ${name}: inputs that differ on loads of the first picture too, or not on every other: ${noisy.length > 0 ? noisy.join('; ') : 'none'}`);
      for (let s = 1; s < states.length; s++) {
        const a = states[0]!;
        const b = states[s]!;
        if (a.fingerprint && b.fingerprint) for (const k of differingKeys(a.fingerprint, b.fingerprint)) console.log(`[states] ${name} state ${s + 1} against state 1, ${k}: ${a.fingerprint[k]?.hash} / ${b.fingerprint[k]?.hash}; ${rowDifference(a.fingerprint[k], b.fingerprint[k])}`);
        for (const t of Object.keys(b.toggles)) {
          if (!a.toggles[t]) continue;
          const d = differenceMap(a.toggles[t]!, b.toggles[t]!);
          console.log(`[states] ${name} state ${s + 1} against state 1 with ${t}: ${d.differingPixels} px${d.differingPixels > 0 ? ` (${describeDifferenceMap(d)})` : ''}`);
          fs.writeFileSync(path.join(dir, `states-${name}-state${s + 1}-${t}.png`), b.toggles[t]!);
          fs.writeFileSync(path.join(dir, `states-${name}-state1-${t}.png`), a.toggles[t]!);
        }
        console.log(`[states] ${name} state ${s + 1} (load ${b.load}), the page: ${JSON.stringify(loads.find((l) => l.load === b.load)!.page)}`);
      }
      console.log(`[states] ${name} state 1 (load 1), the page: ${JSON.stringify(first.page)}`);
    }
    fs.writeFileSync(path.join(dir, `states-${name}.json`), JSON.stringify(loads));

    const other = loads.filter((l) => l.state > 0);
    expect(other.map((l) => `load ${l.load}: ${l.pixels} px by up to ${l.maxAbs}`), `${name}: loads whose picture is not the first load's (${loads.length} loads)`).toEqual([]);
  });
}
