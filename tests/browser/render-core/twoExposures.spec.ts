/**
 * TWO EXPOSURES IN AN INTERIOR VIEW (round picture-stability 9; RENDER_API 13, "Two exposures in an
 * interior view"). The lead's law: in the cockpit the eye sees both - the world through the windows exposed as the chase
 * view of the same moment exposes it, the cabin as rule 9 exposes it, meeting at the window's frame.
 *
 * The integration lab (every feature, the cockpit's included), frame-exact captures. For each moment: the chase view (the
 * lab's orbit of the vessel, kind 'external'), then the seat's view with ONE exposure (the stage `meterTwoExposures` off)
 * and with TWO (on). Each shot's exposure read-out (the frame's EV100 - the outside's with two -, the cabin's, the
 * outside's share of the samples, the far gain) and the median luma of a 41 px patch at each window pane's centre.
 * Pictures out/screens/picture-stability-<TWO_ROUND>/two/<moment>-<chase|one|two>.png, the sheet two/sheet-two-exposures.png
 * (chase | one exposure | two exposures), the numbers in two/<moment>.json.
 *
 * The moments are the cockpit's window diagnostic's (tests/browser/cockpit/windows.spec.ts; the lead's five: the orbit by
 * day and by night, the pad, the Moon, the entry's peak heating; and the mission's own parking orbit). THE CABIN IS THE
 * COCKPIT's TO TELL (`MATERIAL_INTERIOR`, its light at `frame.cabinExposure`): on pages without the cockpit's side of the
 * request the cabin is outside to the meter and the two pictures say so (`outsideShare` 1).
 *
 *   TWO_ROUND=picture-stability-9 TWO_MOMENTS=orbit-day,pad node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/render-core/twoExposures.spec.ts --project=functional --workers=1
 */
import type { Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import { assertDiscreteGpu, captureDeterministic, expect, expectNoErrors, openPage, test } from '../harness';

test.use({ viewport: { width: 1280, height: 720 } });

const ROUND = process.env['TWO_ROUND'] ?? 'picture-stability-9';
const OUT = path.join(process.cwd(), 'out', 'screens', ROUND, 'two');
const wanted = (process.env['TWO_MOMENTS'] ?? '').split(',').filter((x) => x !== '');

interface Moment {
  name: string;
  what: string;
  query: string;
  sun?: 'console' | 'eclipse';
  seat: [number, number];
  chase: [number, number, number];
}

const MOMENTS: Moment[] = [
  { name: 'orbit-game', what: "the parking orbit as the mission flew it (the real simulation, qa-leo: 06-earth-orbit-cockpit's moment)", query: 'sim=real&scenario=qa-leo&vehicle=meridian-lunar', seat: [0, 20], chase: [30, 12, 40] },
  { name: 'orbit-day', what: 'Earth orbit by day, the Earth in the forward windows (FakeSim lowOrbit, rolled 180 degrees)', query: 'scene=lowOrbit&roll=180&vehicle=meridian-lunar', sun: 'console', seat: [0, 20], chase: [30, 12, 40] },
  { name: 'orbit-night', what: 'Earth orbit by night (the sun behind the Earth)', query: 'scene=lowOrbit&roll=180&vehicle=meridian-lunar', sun: 'eclipse', seat: [0, 20], chase: [30, 12, 40] },
  { name: 'pad', what: 'on the pad (the boost cover over every window but the port of one forward window)', query: 'scene=pad&vehicle=meridian-lunar', seat: [0, 20], chase: [30, 8, 60] },
  { name: 'moon', what: "on the Moon's surface (the sun 12 degrees up), from the seat", query: 'scene=lunarSurface&vehicle=meridian-lunar', seat: [0, 20], chase: [30, 10, 30] },
  { name: 'entry', what: "at the entry's peak heating (FakeSim reentry, plasma 0.85)", query: 'scene=reentry&vehicle=meridian-lunar', seat: [0, 30], chase: [30, 10, 30] },
];

type Core = { renderer: { exposureInfo(): Record<string, unknown> }; setStages(s: Record<string, boolean>): unknown };

async function act(page: Page, what: 'seat' | 'chase' | 'sun' | 'two', arg: unknown): Promise<unknown> {
  return page.evaluate(
    ([w, a]) => {
      const lab = window.__integration!;
      switch (w) {
        case 'two':
          (globalThis as unknown as { __core: Core }).__core.setStages({ meterTwoExposures: a as boolean });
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
        case 'sun': {
          const s = lab.app.snapshot();
          const v = s.vessels.find((x) => x.id === s.activeVesselId)!;
          if (a === 'eclipse') {
            const b = s.bodies.find((x) => x.id === v.bodyId)!;
            const d = { x: b.rRoot.x - v.rRoot.x, y: b.rRoot.y - v.rRoot.y, z: b.rRoot.z - v.rRoot.z };
            const q = v.q;
            const u = { x: -q.x, y: -q.y, z: -q.z };
            const t = { x: 2 * (u.y * d.z - u.z * d.y), y: 2 * (u.z * d.x - u.x * d.z), z: 2 * (u.x * d.y - u.y * d.x) };
            const r = { x: d.x + q.w * t.x + (u.y * t.z - u.z * t.y), y: d.y + q.w * t.y + (u.z * t.x - u.x * t.z), z: d.z + q.w * t.z + (u.x * t.y - u.y * t.x) };
            const n = Math.hypot(r.x, r.y, r.z);
            lab.setSunInVesselFrame({ x: r.x / n, y: r.y / n, z: r.z / n });
          } else {
            const f = (lab.handles['cockpit.createCockpitFeature'] as { feature?: { model(id: string): { displays: { frame: { o: { x: number; y: number; z: number } } }[] } | undefined } } | undefined)?.feature;
            const cabin = lab.cabinOf(v);
            const model = cabin ? f?.model(cabin.cockpitId) : undefined;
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

/** The window panes' centres as shares of the frame (the cockpit's model, the camera of the last frame). */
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
      out[w.id] = c[3]! > 0 ? { x: 0.5 + (0.5 * c[0]!) / c[3]!, y: 0.5 - (0.5 * c[1]!) / c[3]! } : null;
    }
    return out;
  });
}

const lum = (d: Buffer | Uint8Array, k: number): number => 0.2126 * d[k]! + 0.7152 * d[k + 1]! + 0.0722 * d[k + 2]!;

interface Shot {
  what: string;
  file: string;
  info: Record<string, unknown>;
  cabinGain: number;
  panes: Record<string, number>;
  /** Median luma of the frame (0..255). */
  median: number;
}

async function shoot(page: Page, m: Moment, what: string): Promise<Shot> {
  const image = await captureDeterministic(page, 64);
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, `${m.name}-${what}.png`);
  fs.writeFileSync(file, image);
  const got = await page.evaluate(() => {
    const info = (globalThis as unknown as { __core: Core }).__core.renderer.exposureInfo();
    const f = (window.__integration!.handles['cockpit.createCockpitFeature'] as { feature?: { stats(): { cabinGain: number } } } | undefined)?.feature;
    return { info, gain: f?.stats().cabinGain ?? 1 };
  });
  const png = PNG.sync.read(image);
  const panes: Record<string, number> = {};
  if (what !== 'chase') {
    for (const [id, c] of Object.entries(await windowCentres(page))) {
      if (!c) continue;
      const x0 = Math.round(c.x * png.width);
      const y0 = Math.round(c.y * png.height);
      if (x0 < 20 || y0 < 20 || x0 >= png.width - 20 || y0 >= png.height - 20) continue;
      const l: number[] = [];
      for (let y = y0 - 20; y <= y0 + 20; y++) for (let x = x0 - 20; x <= x0 + 20; x++) l.push(lum(png.data, 4 * (y * png.width + x)));
      l.sort((a, b) => a - b);
      panes[id] = Math.round(l[l.length >> 1]! * 10) / 10;
    }
  }
  const all: number[] = [];
  for (let k = 0; k < png.data.length; k += 16) all.push(lum(png.data, k));
  all.sort((a, b) => a - b);
  const i = got.info;
  const n = (k: string): string => (typeof i[k] === 'number' ? (i[k] as number).toFixed(2) : String(i[k]));
  console.log(`  ${m.name} ${what}: ev100 ${n('ev100')} (target ${n('targetEv100')}), cabin ${n('cabinEv100')} (target ${n('cabinTargetEv100')}), two ${String(i['twoExposures'])}, outside share ${n('outsideShare')}, far gain ${n('farGain')}, cockpit gain ${got.gain.toFixed(3)}; panes ${JSON.stringify(panes)}`);
  return { what, file: path.relative(process.cwd(), file), info: i, cabinGain: got.gain, panes, median: all[all.length >> 1]! };
}

function thumb(file: string, factor: number): string {
  const src = PNG.sync.read(fs.readFileSync(file));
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

async function sheet(page: Page, file: string, title: string, rows: { label: string; cells: { label: string; file: string }[] }[]): Promise<void> {
  const cw = 640;
  const payload = rows.map((r) => ({ label: r.label, cells: r.cells.map((c) => ({ label: c.label, data: thumb(c.file, 2) })) }));
  const dataUrl = await page.evaluate(
    async ({ title, rows, cw }) => {
      const ch = Math.round((cw * 9) / 16);
      const cols = Math.max(...rows.map((r) => r.cells.length));
      const canvas = document.createElement('canvas');
      canvas.width = cols * cw + (cols + 1) * 6;
      canvas.height = 44 + rows.length * (ch + 46) + 6;
      const g = canvas.getContext('2d')!;
      g.fillStyle = '#16181c';
      g.fillRect(0, 0, canvas.width, canvas.height);
      g.fillStyle = '#e8e8e8';
      g.font = 'bold 20px sans-serif';
      g.fillText(title, 8, 28);
      let y = 44;
      for (const r of rows) {
        g.font = 'bold 15px sans-serif';
        g.fillStyle = '#9fd0ff';
        g.fillText(r.label, 8, y + 17);
        y += 26;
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
    { title, rows: payload, cw },
  );
  fs.writeFileSync(file, Buffer.from(dataUrl.split(',')[1]!, 'base64'));
}

/**
 * THE HISTORY WHERE A PIXEL CHANGES FROM CABIN TO WINDOW (the lead's care): the head turned at 1.5
 * degrees a frame for 24 frames from the seat's view (the live loop, one frame each), the resolved image of the last frame
 * against the same view settled; pixels off by more than 30 % of the settled one (the atmosphere suite's own rule),
 * counted in a band of 6 px either side of the window's edge (where the material id changes) and elsewhere - one exposure
 * and two. Pictures <moment>-turn-<one|two>-marked.png (the settled frame, the pixels off in red).
 */
async function headTurn(page: Page, m: Moment, two: boolean): Promise<{ edgeOffPct: number; elsewhereOffPct: number; edgePx: number }> {
  await act(page, 'two', two);
  await act(page, 'seat', m.seat);
  await captureDeterministic(page, 64);
  const r = await page.evaluate(
    async ({ seat }) => {
      const lab = window.__integration!;
      const app = lab.app;
      const read = async (): Promise<{ w: number; h: number; y: number[]; mat: number[] }> => {
        const px = await app.renderer.readHdrPixels('resolved');
        const y: number[] = [];
        for (let i = 0; i < px.data.length; i += 4) y.push(0.2126 * px.data[i]! + 0.7152 * px.data[i + 1]! + 0.0722 * px.data[i + 2]!);
        return { w: px.width, h: px.height, y, mat: [] };
      };
      window.__test!.setDeterministic(false);
      for (let k = 0; k < 24; k++) {
        lab.sitInCockpit(seat[0] + 1.5 * (k - 23), seat[1]);
        await window.__test!.waitFrames(1);
      }
      lab.sitInCockpit(seat[0], seat[1]);
      await window.__test!.waitFrames(1);
      const moving = await read();
      await window.__test!.waitFrames(90);
      const still = await read();
      // The cabin's pixels of the settled frame (the history's alpha: 0 the cabin, 1 the outside) for the edge band.
      const raw = await app.renderer.readHdrPixels('resolved');
      const cls: number[] = [];
      for (let i = 3; i < raw.data.length; i += 4) cls.push(raw.data[i]!);
      window.__test!.setDeterministic(true);
      return { moving, still, cls };
    },
    { seat: m.seat },
  );
  const { w, h } = r.still;
  const edge = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = r.cls[y * w + x]! > 0.5;
      // An edge pixel: the class changes within 6 px (checked on a cross).
      for (let d = 1; d <= 6 && !edge[y * w + x]; d++) {
        for (const [dx, dy] of [[d, 0], [-d, 0], [0, d], [0, -d]] as const) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx >= 0 && yy >= 0 && xx < w && yy < h && r.cls[yy * w + xx]! > 0.5 !== c) edge[y * w + x] = 1;
        }
      }
    }
  }
  const mean = r.still.y.reduce((s, v) => s + v, 0) / r.still.y.length;
  let edgeN = 0;
  let edgeOff = 0;
  let restN = 0;
  let restOff = 0;
  const png = new PNG({ width: w, height: h });
  for (let i = 0; i < w * h; i++) {
    const off = Math.abs(r.moving.y[i]! - r.still.y[i]!) > 0.3 * Math.max(r.still.y[i]!, 0.2 * mean);
    if (edge[i]) {
      edgeN++;
      if (off) edgeOff++;
    } else {
      restN++;
      if (off) restOff++;
    }
    const v = Math.round(255 * Math.min(1, r.still.y[i]! / (4 * mean)) ** (1 / 2.2));
    png.data[4 * i] = off ? 255 : v;
    png.data[4 * i + 1] = off ? 0 : v;
    png.data[4 * i + 2] = off ? 0 : edge[i] ? Math.min(255, v + 60) : v;
    png.data[4 * i + 3] = 255;
  }
  fs.writeFileSync(path.join(OUT, `${m.name}-turn-${two ? 'two' : 'one'}-marked.png`), PNG.sync.write(png));
  return { edgeOffPct: +((100 * edgeOff) / Math.max(1, edgeN)).toFixed(3), elsewhereOffPct: +((100 * restOff) / Math.max(1, restN)).toFixed(3), edgePx: edgeN };
}

for (const name of ['orbit-day', 'moon']) {
  test(`two exposures, the head turned: ${name}`, async ({ page, pageLog }) => {
    test.skip(wanted.length > 0 && !wanted.includes(`turn-${name}`), 'not asked for (TWO_MOMENTS: turn-<moment>)');
    test.setTimeout(600_000);
    const m = MOMENTS.find((x) => x.name === name)!;
    fs.mkdirSync(OUT, { recursive: true });
    await openPage(page, `/labs/integration/?${m.query}&hud=0&governor=off&deterministic=1&paused=1&coredebug=1`, { timeoutMs: 300_000 });
    await assertDiscreteGpu(page);
    await page.evaluate(() => window.__test!.waitFrames(5));
    if (m.sun) await act(page, 'sun', m.sun);
    const one = await headTurn(page, m, false);
    const two = await headTurn(page, m, true);
    console.log(`  ${name} head turn (1.5 deg a frame, 24 frames; pixels off by 30 % of the settled frame): one exposure - edge band ${one.edgeOffPct} % of ${one.edgePx} px, elsewhere ${one.elsewhereOffPct} %; two - edge band ${two.edgeOffPct} % of ${two.edgePx} px, elsewhere ${two.elsewhereOffPct} %`);
    fs.writeFileSync(path.join(OUT, `${name}-turn.json`), JSON.stringify({ one, two }, null, 1));
    await expectNoErrors(page, pageLog);
  });
}

const results: Record<string, Shot[]> = {};

for (const m of MOMENTS) {
  test(`two exposures: ${m.name}`, async ({ page, pageLog }) => {
    test.skip(wanted.length > 0 && !wanted.includes(m.name), 'not asked for (TWO_MOMENTS)');
    test.setTimeout(900_000);
    await openPage(page, `/labs/integration/?${m.query}&hud=0&governor=off&deterministic=1&paused=1&coredebug=1`, { timeoutMs: 300_000 });
    await assertDiscreteGpu(page);
    await page.evaluate(() => window.__test!.waitFrames(5));
    if (m.sun) await act(page, 'sun', m.sun);
    const shots: Shot[] = [];
    await act(page, 'two', true);
    await act(page, 'chase', m.chase);
    shots.push(await shoot(page, m, 'chase'));
    expect(await act(page, 'seat', m.seat), 'the cabin view').toBe(true);
    await act(page, 'two', false);
    shots.push(await shoot(page, m, 'one'));
    await act(page, 'two', true);
    shots.push(await shoot(page, m, 'two'));
    // The chase view is exterior: the switch moves nothing there; with two exposures the frame is the outside's.
    expect(shots[0]!.info['twoExposures']).toBe(false);
    expect(shots[2]!.info['twoExposures']).toBe(true);
    expect(shots[2]!.info['farGain']).toBe(1);
    await expectNoErrors(page, pageLog);
    results[m.name] = shots;
    fs.writeFileSync(path.join(OUT, `${m.name}.json`), JSON.stringify({ moment: m, shots }, null, 1));
    const done = MOMENTS.filter((x) => results[x.name]);
    const ev = (s: Shot, k: string): string => (typeof s.info[k] === 'number' ? (s.info[k] as number).toFixed(2) : '-');
    await sheet(
      page,
      path.join(OUT, 'sheet-two-exposures.png'),
      'Request core-22: the chase view | the seat, one exposure | the seat, two exposures (the outside at the frame EV, the cabin at its own)',
      done.map((x) => {
        const [c, one, two] = results[x.name]!;
        return {
          label: `${x.name}: ${x.what}`,
          cells: [
            { label: `chase  EV ${ev(c!, 'ev100')}`, file: c!.file },
            { label: `one exposure  EV ${ev(one!, 'ev100')}  far gain ${ev(one!, 'farGain')}`, file: one!.file },
            { label: `two  outside EV ${ev(two!, 'ev100')}  cabin EV ${ev(two!, 'cabinEv100')}  outside ${ev(two!, 'outsideShare')}`, file: two!.file },
          ],
        };
      }),
    );
  });
}
