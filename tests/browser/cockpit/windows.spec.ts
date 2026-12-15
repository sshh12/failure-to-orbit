/**
 * WHAT A COCKPIT WINDOW SHOWS, layer by layer, and the cabin at its own exposure beside the world at the chase
 * view's (the lead's law of the round after the mission critic's fault 1; request core-22).
 *
 * The integration lab (the real world, every feature), frame-exact captures (renderExact). For each moment:
 *   chase       the chase view of the same moment (the lab's orbit of the vessel, kind 'external'): its EV100
 *               is the outside's exposure;
 *   before      the seat's view as the game draws it today (one exposure, the core's interior meter);
 *   outside     the window panes not drawn: what lies behind them, at the frame's exposure;
 *   reflection  the panes' image of the cabin alone (what lies behind them hidden);
 *   film        the panes' dust and scratches in the sun alone (what lies behind them hidden);
 *   outsideEv   the window panes not drawn, the frame pinned at the chase view's EV100;
 *   shut        the windows shut in the G-buffer: the core's interior meter meters the cabin alone (its
 *               EV100 is the stand-in for the cabin's exposure the core will state, request core-22);
 *   after       THE TWO EXPOSURES WITH STAND-INS: the frame pinned at the chase view's EV100, the cabin's
 *               light carried at the shut view's EV100 by the cockpit's gain (setCabinExposure).
 * Pictures out/screens/cockpit/windows/<moment>-<what>.png, the sheets windows/sheet-layers.png and
 * windows/sheet-two-exposures.png (chase | before | after), the numbers in windows/<moment>.json.
 *
 *   WINDOWS_MOMENTS=orbit-game,orbit-day node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/cockpit/windows.spec.ts --project=functional --workers=1
 */
import type { Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import { assertDiscreteGpu, captureDeterministic, expect, openPage, test } from '../harness';

test.use({ viewport: { width: 1280, height: 720 } });

const OUT = path.join(process.cwd(), 'out', 'screens', 'cockpit', 'windows');

interface Moment {
  name: string;
  what: string;
  query: string;
  /** The sun: through a window onto a display (as world-leo-pilot-seat), behind the body, or the scene's. */
  sun?: 'console' | 'eclipse' | [number, number, number];
  /** The seat's view: yaw right and pitch up from the seat's look, degrees. */
  seat: [number, number];
  /** Instead of the seat: a free camera in the cabin (eye and point looked at in the command part's frame, m). */
  cabin?: { eye: [number, number, number]; look: [number, number, number]; up: 'seat' | 'nose'; fovDeg: number };
  /** The chase view: the lab's orbit of the vessel (yaw, pitch, distance). */
  chase: [number, number, number];
  /**
   * A stated stand-in for the outside's EV100 where the chase frame's own is not what the exterior meter gives the
   * windows' picture (the night: what the meter gives a frame with nothing lit, EV_DARK_FLOOR); default: the chase
   * view's EV100.
   */
  outsideEv?: { ev100: number; why: string };
}

const MOMENTS: Moment[] = [
  { name: 'orbit-game', what: "the parking orbit as the mission flew it (the real simulation, qa-leo: 06-earth-orbit-cockpit's moment)", query: 'sim=real&scenario=qa-leo&vehicle=meridian-lunar', seat: [0, 20], chase: [30, 12, 40] },
  { name: 'orbit-day', what: 'Earth orbit by day, the Earth in the forward windows (FakeSim lowOrbit, rolled 180 degrees)', query: 'scene=lowOrbit&roll=180&vehicle=meridian-lunar', sun: 'console', seat: [0, 20], chase: [30, 12, 40] },
  { name: 'orbit-limb', what: 'Earth orbit by day, rolled 135 degrees (the limb in a forward window)', query: 'scene=lowOrbit&roll=135&vehicle=meridian-lunar', sun: 'console', seat: [0, 20], chase: [30, 12, 40] },
  {
    name: 'orbit-night',
    what: 'Earth orbit by night (the sun behind the Earth)',
    query: 'scene=lowOrbit&roll=180&vehicle=meridian-lunar',
    sun: 'eclipse',
    seat: [0, 20],
    chase: [30, 12, 40],
    outsideEv: { ev100: -6, why: "the exterior meter's dark floor (EV_DARK_FLOOR) for windows with nothing lit in them; the chase frame here meters 10.75 and shows nothing" },
  },
  { name: 'pad', what: 'on the pad (the boost cover over every window but the port of one forward window)', query: 'scene=pad&vehicle=meridian-lunar', seat: [0, 20], chase: [30, 8, 60] },
  { name: 'moon', what: "on the Moon's surface (the sun 12 degrees up), from the seat (10-lunar-touchdown-cockpit's view: the forward windows look up)", query: 'scene=lunarSurface&vehicle=meridian-lunar', seat: [0, 20], chase: [30, 10, 30] },
  {
    name: 'moon-window',
    what: "on the Moon's surface: the head at the left side window, looking down its well (the image gate's lunar-surface-cockpit view)",
    query: 'scene=lunarSurface&vehicle=meridian-lunar',
    sun: [0.35, 0.3, 0.89],
    seat: [0, 0],
    cabin: { eye: [-0.84, 1.13, 0], look: [-11, -0.45, 0.6], up: 'nose', fovDeg: 62 },
    chase: [30, 10, 30],
  },
  { name: 'entry', what: "at the entry's peak heating (FakeSim reentry, plasma 0.85)", query: 'scene=reentry&vehicle=meridian-lunar', seat: [0, 30], chase: [30, 10, 30] },
];

const wanted = (process.env['WINDOWS_MOMENTS'] ?? '').split(',').filter((x) => x !== '');

/** The GLASS bits of src/render/cockpit/shaders.ts. */
const GLASS = { transmit: 1, reflection: 2, film: 4, hideOutside: 8 };
const GLASS_ALL = 7;

type Feature = {
  setGlassLayers(mask: number): void;
  setCabinExposure(ev: number | null): void;
  setWindowsShut(on: boolean): void;
  stats(): { cabinGain: number; inside: boolean; active: boolean; sunLit: boolean; covered: string[] };
};

async function call(page: Page, what: 'layers' | 'cabinEv' | 'shut' | 'override' | 'seat' | 'cabin' | 'chase' | 'sun', arg: unknown): Promise<unknown> {
  return page.evaluate(
    ([w, a]) => {
      const lab = window.__integration!;
      const f = (lab.handles['cockpit.createCockpitFeature'] as { feature?: unknown } | undefined)?.feature as Feature | undefined;
      if (!f) throw new Error('no cockpit feature in the page');
      switch (w) {
        case 'layers':
          f.setGlassLayers(a as number);
          return null;
        case 'cabinEv':
          f.setCabinExposure(a as number | null);
          return null;
        case 'shut':
          f.setWindowsShut(a as boolean);
          return null;
        case 'override':
          window.__lab!.renderer.setExposureOverride(a as number | null);
          return null;
        case 'seat': {
          const [yaw, pitch] = a as [number, number];
          return lab.sitInCockpit(yaw, pitch);
        }
        case 'chase': {
          const [yaw, pitch, d] = a as [number, number, number];
          lab.orbitVesselPoint(yaw, pitch, d);
          lab.app.camera.settings.kind = 'external';
          return true;
        }
        case 'cabin': {
          const c = a as { eye: [number, number, number]; look: [number, number, number]; up: 'seat' | 'nose'; fovDeg: number };
          const v = (t: [number, number, number]): { x: number; y: number; z: number } => ({ x: t[0], y: t[1], z: t[2] });
          return lab.cabinView(v(c.eye), v(c.look), c.up, c.fovDeg);
        }
        case 'sun': {
          if (Array.isArray(a)) {
            const [x, y, z] = a as number[];
            lab.setSunInVesselFrame({ x: x!, y: y!, z: z! });
          } else if (a === 'eclipse') {
            const s = lab.app.snapshot();
            const v = s.vessels.find((x) => x.id === s.activeVesselId)!;
            const b = s.bodies.find((x) => x.id === v.bodyId)!;
            const d = { x: b.rRoot.x - v.rRoot.x, y: b.rRoot.y - v.rRoot.y, z: b.rRoot.z - v.rRoot.z };
            // (Into the vessel frame: the conjugate of its attitude.)
            const q = v.q;
            const u = { x: -q.x, y: -q.y, z: -q.z };
            const t = { x: 2 * (u.y * d.z - u.z * d.y), y: 2 * (u.z * d.x - u.x * d.z), z: 2 * (u.x * d.y - u.y * d.x) };
            const r = { x: d.x + q.w * t.x + (u.y * t.z - u.z * t.y), y: d.y + q.w * t.y + (u.z * t.x - u.x * t.z), z: d.z + q.w * t.z + (u.x * t.y - u.y * t.x) };
            const n = Math.hypot(r.x, r.y, r.z);
            lab.setSunInVesselFrame({ x: r.x / n, y: r.y / n, z: r.z / n });
          } else if (a === 'console') {
            const s = lab.app.snapshot();
            const v = s.vessels.find((x) => x.id === s.activeVesselId)!;
            const cabin = lab.cabinOf(v);
            const model = cabin ? (f as unknown as { model(id: string): { displays: { frame: { o: { x: number; y: number; z: number } } }[] } | undefined }).model(cabin.cockpitId) : undefined;
            if (model) lab.sunThroughWindowOnto(model.displays[0]!.frame.o);
          }
          return null;
        }
      }
      return null;
    },
    [what, arg] as const,
  );
}

interface Shot {
  what: string;
  file: string;
  ev100: number;
  target: number;
  farGain: number;
  farWeight: number;
  outsideFraction: number;
  cabinGain: number;
  /** The windows' centres: median luma of a 41 x 41 patch in the picture. */
  panes: Record<string, number>;
}

async function windowCentres(page: Page): Promise<Record<string, { x: number; y: number } | null>> {
  return page.evaluate(() => {
    const lab = window.__integration!;
    const app = lab.app;
    const snap = app.snapshot();
    const vessel = snap.vessels.find((v) => v.id === snap.activeVesselId)!;
    const cabin = lab.cabinOf(vessel);
    type V = { x: number; y: number; z: number };
    type Q = V & { w: number };
    const f = (lab.handles['cockpit.createCockpitFeature'] as { feature?: { model(id: string): { windows: { id: string; centre: V }[] } | undefined } } | undefined)?.feature;
    const model = cabin ? f?.model(cabin.cockpitId) : undefined;
    const fc = app.renderer.frameContext;
    const out: Record<string, { x: number; y: number } | null> = {};
    if (!fc || !model || !cabin) return out;
    const part = cabin.part;
    const qrot = (q: Q, v: V): V => {
      const tx = 2 * (q.y * v.z - q.z * v.y);
      const ty = 2 * (q.z * v.x - q.x * v.z);
      const tz = 2 * (q.x * v.y - q.y * v.x);
      return { x: v.x + q.w * tx + q.y * tz - q.z * ty, y: v.y + q.w * ty + q.z * tx - q.x * tz, z: v.z + q.w * tz + q.x * ty - q.y * tx };
    };
    const cam = app.cameraState().positionRoot as V;
    const view = fc.view as ArrayLike<number>;
    const proj = fc.projUnjittered as ArrayLike<number>;
    const mul = (m: ArrayLike<number>, v: number[]): number[] => [0, 1, 2, 3].map((r) => m[r]! * v[0]! + m[4 + r]! * v[1]! + m[8 + r]! * v[2]! + m[12 + r]! * v[3]!);
    for (const w of model.windows) {
      const a = qrot(part.localRot as Q, w.centre);
      const b = qrot(vessel.q as Q, { x: a.x + part.localPos.x, y: a.y + part.localPos.y, z: a.z + part.localPos.z });
      const c = mul(proj, mul(view, [b.x + vessel.rRoot.x - cam.x, b.y + vessel.rRoot.y - cam.y, b.z + vessel.rRoot.z - cam.z, 1]));
      // (Shares of the frame's width and height.)
      out[w.id] = c[3]! > 0 ? { x: 0.5 + (0.5 * c[0]!) / c[3]!, y: 0.5 - (0.5 * c[1]!) / c[3]! } : null;
    }
    return out;
  });
}

const lum = (d: Buffer | Uint8Array, k: number): number => 0.2126 * d[k]! + 0.7152 * d[k + 1]! + 0.0722 * d[k + 2]!;

async function shoot(page: Page, moment: Moment, what: string): Promise<Shot> {
  const image = await captureDeterministic(page, 64);
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, `${moment.name}-${what}.png`);
  fs.writeFileSync(file, image);
  const info = await page.evaluate(() => {
    const e = window.__lab!.renderer.exposureInfo();
    const f = (window.__integration!.handles['cockpit.createCockpitFeature'] as { feature?: unknown } | undefined)?.feature as Feature | undefined;
    return { e, gain: f?.stats().cabinGain ?? 1 };
  });
  const centres = await windowCentres(page);
  const png = PNG.sync.read(image);
  const panes: Record<string, number> = {};
  for (const [id, c] of Object.entries(centres)) {
    if (!c) continue;
    const x0 = Math.round(c.x * png.width);
    const y0 = Math.round(c.y * png.height);
    if (x0 < 20 || y0 < 20 || x0 >= png.width - 20 || y0 >= png.height - 20) continue;
    const l: number[] = [];
    for (let y = y0 - 20; y <= y0 + 20; y++) for (let x = x0 - 20; x <= x0 + 20; x++) l.push(lum(png.data, 4 * (y * png.width + x)));
    l.sort((a, b) => a - b);
    panes[id] = Math.round(l[l.length >> 1]! * 10) / 10;
  }
  const e = info.e;
  const shot: Shot = { what, file: path.relative(process.cwd(), file), ev100: e.ev100, target: e.targetEv100, farGain: e.farGain, farWeight: e.farWeight, outsideFraction: e.outsideFraction, cabinGain: info.gain, panes };
  console.log(`  ${moment.name} ${what}: ev100 ${e.ev100.toFixed(2)} (target ${e.targetEv100.toFixed(2)}), far gain ${e.farGain.toFixed(4)} (weight ${e.farWeight.toFixed(2)}, level ${e.farLevel.toFixed(1)} cd/m2), outside ${e.outsideFraction.toFixed(3)}, cabin gain ${info.gain.toFixed(1)}; panes ${JSON.stringify(panes)}`);
  return shot;
}

/** A picture made smaller by an integer factor (box filter) toward a width, as a PNG data URL. */
function thumb(file: string, width: number): string {
  const src = PNG.sync.read(fs.readFileSync(file));
  const factor = Math.max(1, Math.floor(src.width / width));
  const w = Math.floor(src.width / factor);
  const h = Math.floor(src.height / factor);
  const out = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const acc = [0, 0, 0];
      for (let dy = 0; dy < factor; dy++) for (let dx = 0; dx < factor; dx++) for (let c = 0; c < 3; c++) acc[c]! += src.data[4 * ((y * factor + dy) * src.width + x * factor + dx) + c]!;
      const o = 4 * (y * w + x);
      for (let c = 0; c < 3; c++) out.data[o + c] = Math.round(acc[c]! / (factor * factor));
      out.data[o + 3] = 255;
    }
  }
  return `data:image/png;base64,${PNG.sync.write(out).toString('base64')}`;
}

/** A sheet of pictures, drawn on a canvas in the page (labels in the page's font), saved as a PNG. */
async function sheet(page: Page, file: string, title: string, rows: { label: string; cells: { label: string; file: string }[] }[], cellWidth = 640): Promise<void> {
  const payload = rows.map((r) => ({ label: r.label, cells: r.cells.map((c) => ({ label: c.label, data: thumb(c.file, cellWidth) })) }));
  const dataUrl = await page.evaluate(
    async ({ title, rows, cw }) => {
      const ch = Math.round((cw * 9) / 16);
      const head = 44;
      const rowHead = 26;
      const cols = Math.max(...rows.map((r) => r.cells.length));
      const canvas = document.createElement('canvas');
      canvas.width = cols * cw + (cols + 1) * 6;
      canvas.height = head + rows.length * (ch + rowHead + 20) + 6;
      const g = canvas.getContext('2d')!;
      g.fillStyle = '#16181c';
      g.fillRect(0, 0, canvas.width, canvas.height);
      g.fillStyle = '#e8e8e8';
      g.font = 'bold 20px sans-serif';
      g.fillText(title, 8, 28);
      let y = head;
      for (const r of rows) {
        g.font = 'bold 15px sans-serif';
        g.fillStyle = '#9fd0ff';
        g.fillText(r.label, 8, y + 17);
        y += rowHead;
        let x = 6;
        for (const c of r.cells) {
          const img = new Image();
          img.src = c.data;
          await img.decode();
          g.drawImage(img, x, y, cw, ch);
          g.font = '13px sans-serif';
          g.fillStyle = '#e8e8e8';
          g.fillText(c.label, x + 2, y + ch + 15);
          x += cw + 6;
        }
        y += ch + 20;
      }
      return canvas.toDataURL('image/png');
    },
    { title, rows: payload, cw: cellWidth },
  );
  fs.writeFileSync(file, Buffer.from(dataUrl.split(',')[1]!, 'base64'));
}

const results: Record<string, Shot[]> = {};

for (const m of MOMENTS) {
  test(`what the windows show: ${m.name}`, async ({ page }) => {
    test.skip(wanted.length > 0 && !wanted.includes(m.name), 'not asked for (WINDOWS_MOMENTS)');
    test.setTimeout(900_000);
    await openPage(page, `/labs/integration/?${m.query}&hud=0&governor=off&deterministic=1&paused=1`, { timeoutMs: 300_000 });
    await assertDiscreteGpu(page);
    await page.evaluate(() => window.__test!.waitFrames(5));
    if (m.sun) await call(page, 'sun', m.sun);
    const shots: Shot[] = [];
    // The chase view first: its exposure is the outside's.
    await call(page, 'chase', m.chase);
    shots.push(await shoot(page, m, 'chase'));
    // (The outside's stand-in: the chase view's EV100, or the moment's stated value.)
    const evChase = m.outsideEv?.ev100 ?? shots[0]!.ev100;
    if (m.outsideEv) console.log(`  ${m.name}: the outside's stand-in EV ${m.outsideEv.ev100} (${m.outsideEv.why}), not the chase frame's ${shots[0]!.ev100.toFixed(2)}`);
    expect(await call(page, m.cabin ? 'cabin' : 'seat', m.cabin ?? m.seat), 'the cabin view').toBe(true);
    shots.push(await shoot(page, m, 'before'));
    await call(page, 'layers', 0);
    shots.push(await shoot(page, m, 'outside'));
    await call(page, 'layers', GLASS.reflection | GLASS.hideOutside);
    shots.push(await shoot(page, m, 'reflection'));
    await call(page, 'layers', GLASS.film | GLASS.hideOutside);
    shots.push(await shoot(page, m, 'film'));
    await call(page, 'layers', 0);
    await call(page, 'override', evChase);
    shots.push(await shoot(page, m, 'outsideEv'));
    await call(page, 'override', null);
    await call(page, 'layers', GLASS_ALL);
    await call(page, 'shut', true);
    shots.push(await shoot(page, m, 'shut'));
    const evCabin = shots[shots.length - 1]!.ev100;
    await call(page, 'shut', false);
    await call(page, 'override', evChase);
    await call(page, 'cabinEv', evCabin);
    shots.push(await shoot(page, m, 'after'));
    await call(page, 'cabinEv', null);
    await call(page, 'override', null);
    const errors = await page.evaluate(() => window.__test!.errors.filter((e) => /cockpit/i.test(e)));
    expect(errors).toEqual([]);
    results[m.name] = shots;
    fs.writeFileSync(path.join(OUT, `${m.name}.json`), JSON.stringify({ moment: m, evChase, evCabin, shots }, null, 1));
    // This moment's layers, then (by the last moment run) the sheets of every moment of this run.
    const done = MOMENTS.filter((x) => results[x.name]);
    const ev = (n: string, w: string): string => results[n]!.find((s) => s.what === w)!.ev100.toFixed(2);
    await sheet(
      page,
      path.join(OUT, 'sheet-layers.png'),
      'What a cockpit window shows, one layer at a time (pages of the commit the run names)',
      done.map((x) => ({
        label: `${x.name}: ${x.what}`,
        cells: [
          { label: `as the game draws it, EV ${ev(x.name, 'before')}`, file: byWhatOf(x.name, 'before') },
          { label: 'the outside alone (no window glass)', file: byWhatOf(x.name, 'outside') },
          { label: "the glass's reflection of the cabin alone", file: byWhatOf(x.name, 'reflection') },
          { label: "the glass's dust and scratches in the sun alone", file: byWhatOf(x.name, 'film') },
          { label: `the outside at EV ${ev(x.name, 'outsideEv')} (${x.outsideEv ? 'stated' : "the chase view's"})`, file: byWhatOf(x.name, 'outsideEv') },
        ],
      })),
      400,
    );
    await sheet(
      page,
      path.join(OUT, 'sheet-two-exposures.png'),
      'The cockpit at its moments: chase view | before (one exposure) | after (the world at the chase EV, the cabin at its own: stand-ins for core-22)',
      done.map((x) => ({
        label: `${x.name}: ${x.what}`,
        cells: [
          { label: `chase view, EV ${ev(x.name, 'chase')}`, file: byWhatOf(x.name, 'chase') },
          { label: `before: EV ${ev(x.name, 'before')}`, file: byWhatOf(x.name, 'before') },
          { label: `after: frame EV ${ev(x.name, 'after')}${x.outsideEv ? ' (stated)' : ''}, cabin EV ${ev(x.name, 'shut')}`, file: byWhatOf(x.name, 'after') },
        ],
      })),
      560,
    );
  });
}

/**
 * Request cockpit-25's figures on the checkpoint's own page (sweep-cockpit-leo: the real simulation at qa-leo, the
 * vehicle's seat, frozen): the attitude indicator's white and the console face beside it, cd/m^2, from the HDR target
 * (pre-exposed / exposure). The request's "before" (pages of 414353e7): the ADI's p99 118 cd/m^2, the face 3.5.
 */
test('cockpit-25: the displays against the panel at sweep-cockpit-leo', async ({ page }) => {
  test.skip(wanted.length > 0 && !wanted.includes('cockpit-25'), 'not asked for (WINDOWS_MOMENTS)');
  test.setTimeout(600_000);
  await openPage(page, '/labs/integration/?sim=real&scenario=qa-leo&hud=0&governor=off&deterministic=1&paused=1&vehicle=meridian-lunar', { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await page.evaluate(() => window.__integration!.sitInCockpit(0, 0));
  const image = await captureDeterministic(page, 64);
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'cockpit25-sweep-cockpit-leo.png'), image);
  const boxes: Record<string, [number, number, number, number]> = { adi: [60, 270, 170, 170], face: [360, 170, 100, 330], mfd2: [490, 245, 300, 220], mfd3: [990, 245, 290, 220] };
  const out = await page.evaluate(async (b) => {
    const r = window.__lab!.renderer;
    const e = r.exposureInfo();
    const res: Record<string, { p50: number; p90: number; p99: number }> = {};
    for (const [k, [x, y, w, h]] of Object.entries(b)) {
      const px = await r.readHdrPixels('hdr', { x, y, width: w, height: h });
      const l: number[] = [];
      for (let i = 0; i < px.width * px.height; i++) l.push((0.2126 * px.data[4 * i]! + 0.7152 * px.data[4 * i + 1]! + 0.0722 * px.data[4 * i + 2]!) / e.exposure);
      l.sort((a, c) => a - c);
      const q = (p: number): number => Math.round(l[Math.min(l.length - 1, Math.floor(p * l.length))]! * 100) / 100;
      res[k] = { p50: q(0.5), p90: q(0.9), p99: q(0.99) };
    }
    return { ev100: e.ev100, boxes: res };
  }, boxes);
  console.log(`  cockpit-25 at sweep-cockpit-leo: ev100 ${out.ev100.toFixed(2)}; cd/m2 by box (p50 / p90 / p99): ${Object.entries(out.boxes).map(([k, v]) => `${k} ${v.p50} / ${v.p90} / ${v.p99}`).join('; ')}`);
  fs.writeFileSync(path.join(OUT, 'cockpit25.json'), JSON.stringify(out, null, 1));
});

/**
 * THE LEAD's SHEET, before | after: today's mission (out/screens/mission-menu/, pages of 32e4dea3: the cockpit at its
 * milestones) beside this spec's "after" of the same moment (the last run's pictures in out/screens/cockpit/windows/:
 * the two exposures with stand-ins) and the chase view of that moment. Run alone: WINDOWS_MOMENTS=sheet.
 */
test("the lead's sheet: today's mission | after", async ({ page }) => {
  test.skip(!wanted.includes('sheet'), 'run alone: WINDOWS_MOMENTS=sheet');
  test.setTimeout(300_000);
  const mission = path.join(process.cwd(), 'out', 'screens', 'mission-menu');
  const rows: [string, string, string][] = [
    ['06-earth-orbit-cockpit', 'orbit-game', "Earth orbit, the mission's attitude (the panes face black space; the Earth is under the craft)"],
    ['06-earth-orbit-cockpit', 'orbit-day', 'Earth orbit by day with the Earth in the forward windows (FakeSim, rolled 180; the mission picture is the nearest)'],
    ['00-pad-cockpit', 'pad', 'on the pad'],
    ['10-lunar-touchdown-cockpit', 'moon', "on the Moon's surface, from the seat"],
    ['10-lunar-touchdown-cockpit', 'moon-window', "on the Moon's surface, the head at the side window (the ground and the horizon)"],
    ['14-entry-interface-peak-heating-cockpit', 'entry', "the entry's peak heating"],
  ];
  const missing = rows.flatMap(([m, w]) => [path.join(mission, `${m}.png`), path.join(OUT, `${w}-after.png`), path.join(OUT, `${w}-chase.png`)]).filter((f) => !fs.existsSync(f));
  expect(missing, 'the pictures of the sheet').toEqual([]);
  await page.setContent('<html><body style="background:#16181c"></body></html>');
  await sheet(
    page,
    path.join(OUT, 'sheet-lead-before-after.png'),
    "The cockpit: today's mission (pages of 32e4dea3) | after: the world at the chase view's EV, the cabin at its own (stand-ins for core-22) | the chase view",
    rows.map(([m, w, what]) => ({
      label: what,
      cells: [
        { label: `before: today's mission, ${m}`, file: path.join(mission, `${m}.png`) },
        { label: `after: ${w}`, file: path.join(OUT, `${w}-after.png`) },
        { label: `the chase view of the after's moment`, file: path.join(OUT, `${w}-chase.png`) },
      ],
    })),
    560,
  );
});

function byWhatOf(moment: string, what: string): string {
  return results[moment]!.find((s) => s.what === what)!.file;
}
