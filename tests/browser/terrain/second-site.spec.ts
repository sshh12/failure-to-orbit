/**
 * The second launch site (round second-site): the same cameras at
 * Madrakah and at Ka Lae, by day and at sunset, in the integration lab on the real terrain, and the ocean's
 * terms one at a time where the shelf sea is in view. Pictures only; nothing is asserted but the page's errors.
 * Skipped unless SECOND_SITE is set:
 *
 *   SECOND_SITE=1 SECOND_SITE_TAG=<name> node tools/dev/heavy.mjs --class=gpu-shared -- \
 *     npx playwright test tests/browser/terrain/second-site.spec.ts --project=functional
 *
 * SECOND_SITE=<group>,<group> takes only those groups: `madrakah` (five cameras at noon and at sunset, and the
 * camera of the lead's filed picture), `kalae` (the same five at noon), `diag` (the ocean's terms at the
 * shelf). Pictures: out/screens/second-site/<tag>/.
 *
 * The five cameras of a site, from its pad P towards the next pad Q along the row, with the sea at azimuth A:
 * the pad from 120 m, the row from 600 m, the row from 2 km (120 m up, a long lens: the lead's filed picture
 * at Madrakah), the site from 20 km up on the climb (25 km out to sea), and the shore from the cliff's edge
 * (30 m over the ground 60 m before it first falls 10 m below the pad on the way to the sea, looking out along A).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import type { IntegrationLab } from '../../../labs/integration/main';
import { captureDeterministic, expect, openPage, pngStats, test, waitIdle } from '../harness';
import { COAST_TERMS, termConfigs } from '../ocean/foamTerms';

const only = (process.env.SECOND_SITE ?? '').split(',').filter((v) => v.length > 0 && v !== '1');
const wants = (group: string): boolean => only.length === 0 || only.includes(group);
const tag = process.env.SECOND_SITE_TAG ?? 'now';

test.skip(!process.env.SECOND_SITE, 'set SECOND_SITE');

interface SiteCams {
  id: string;
  site: string;
  pad: string;
  next: string;
  seaAzDeg: number;
  /**
   * The foam group's coast cameras stand this far round from the sea's azimuth, seen from the shoreline point. At
   * Madrakah 120 degrees put the camera from 100 m 50 m inland of the shoreline at 40 m, 46 m INSIDE THE CLIFF (the
   * height authority: ground 86.3 m under it), and the faces it saw were the rock's far side from within - a black wall
   * with pale veins (second-site builder 3, item 2): 60 there, over the sea; Ka Lae's as they were.
   */
  coastSideDeg: number;
}
const MADRAKAH: SiteCams = { id: 'madrakah', site: 'madrakah', pad: 'lc-8', next: 'lc-9', seaAzDeg: 90, coastSideDeg: 60 };
const KALAE: SiteCams = { id: 'kalae', site: 'ka-lae', pad: 'pad', next: 'lc-4', seaAzDeg: 120, coastSideDeg: 120 };

/** A camera: from a point (east, north of the pad in m, up over the pad's elevation) to a point near a pad. */
interface Cam {
  name: string;
  fovDeg: number;
  from: [string, number, number, number];
  to: [string, number, number, number];
}

function cams(s: SiteCams): Cam[] {
  return [
    { name: 'pad-100m', fovDeg: 50, from: [s.pad, 85, -85, 15], to: [s.pad, 0, 0, 12] },
    { name: 'row-600m', fovDeg: 24, from: [s.pad, 250, -600, 60], to: [s.next, 0, 0, 25] },
    { name: 'row-2km', fovDeg: 24, from: [s.pad, 1700, -1000, 120], to: [s.next, 0, 0, 20] },
    { name: 'climb-20km', fovDeg: 50, from: [s.pad, 25000, 0, 20000], to: [s.pad, 0, 0, 0] },
  ];
}

/** The lab in deterministic mode with the session's clock stopped: a view is one picture on every load (captureDeterministic). */
async function openLab(page: Page): Promise<void> {
  await openPage(page, `/labs/integration/?hud=0&governor=off&without=cockpit&scene=pad${live ? '' : '&deterministic=1&paused=1'}`, { timeoutMs: 240_000 });
}
/** SECOND_SITE_LIVE=1: the lab as fleet-pads opened it (its clock running), pictures after the page settles. */
const live = process.env.SECOND_SITE_LIVE === '1';

/** Place the camera (and the sun, azimuth / elevation at the pad) and wait for the page to settle. */
async function place(page: Page, s: SiteCams, cam: Cam, sun: [number, number]): Promise<void> {
  await page.evaluate(
    ([site, c, sunAz, sunEl]) => {
      type Lab = Window & { __integration?: IntegrationLab };
      const lab = (window as Lab).__integration!;
      const def = lab.app.defs.sites[site.site]!;
      const R = lab.app.defs.bodies[def.bodyId]!.radius;
      const rad = Math.PI / 180;
      const padAt = (id: string) => (id === 'pad' ? { latDeg: def.location.latDeg, lonDeg: def.location.lonDeg, padElevation: def.location.padElevation } : def.location.pads![id]!);
      const at = ([id, e, n, up]: [string, number, number, number]) => {
        const p = padAt(id);
        return { bodyId: def.bodyId, latDeg: p.latDeg + n / (R * rad), lonDeg: p.lonDeg + e / (R * rad * Math.cos(p.latDeg * rad)), alt: (typeof p.padElevation === 'number' ? p.padElevation : 0) + up };
      };
      lab.app.camera.settings.fovY = c.fovDeg * rad;
      lab.setSun(at([site.pad, 0, 0, 0]), sunAz, sunEl);
      lab.lookFromTo(at(c.from), at(c.to));
    },
    [s, cam, sun[0], sun[1]] as const,
  );
  await waitIdle(page, 120, 300_000);
}

/** The shore camera: march from the pad towards the sea to where the ground first lies 10 m below the pad. */
async function shoreCam(page: Page, s: SiteCams): Promise<Cam> {
  const r = await page.evaluate(async (site) => {
    type Lab = Window & { __integration?: IntegrationLab };
    const lab = (window as Lab).__integration!;
    const def = lab.app.defs.sites[site.site]!;
    const R = lab.app.defs.bodies[def.bodyId]!.radius;
    const rad = Math.PI / 180;
    const p = site.pad === 'pad' ? { latDeg: def.location.latDeg, lonDeg: def.location.lonDeg } : def.location.pads![site.pad]!;
    const a = site.seaAzDeg * rad;
    const h0 = await lab.groundHeight(def.bodyId, p.latDeg, p.lonDeg);
    const heightAt = (d: number) => lab.groundHeight(def.bodyId, p.latDeg + (d * Math.cos(a)) / (R * rad), p.lonDeg + (d * Math.sin(a)) / (R * rad * Math.cos(p.latDeg * rad)));
    let shore = 0;
    let edge = 0;
    for (let d = 200; d <= 4000; d += 10) {
      const h = await heightAt(d);
      if (edge === 0 && h < h0 - 10) edge = d;
      if (h < 0.5) {
        shore = d;
        break;
      }
    }
    edge = Math.max(edge - 60, 150);
    return { edge, hEdge: await heightAt(edge), shore, h0 };
  }, s);
  console.log(`[${s.id}] shore camera: cliff edge ${r.edge} m from the pad (ground ${r.hEdge.toFixed(1)} m), shoreline ${r.shore} m (pad ground ${r.h0.toFixed(1)} m)`);
  const a = (s.seaAzDeg * Math.PI) / 180;
  const ahead = r.shore + 600;
  // Heights relative to the pad's ground: 30 m over the ground behind the edge, the sea's level ahead.
  return { name: 'shore', fovDeg: 60, from: [s.pad, r.edge * Math.sin(a), r.edge * Math.cos(a), r.hEdge - r.h0 + 30], to: [s.pad, ahead * Math.sin(a + 0.35), ahead * Math.cos(a + 0.35), -r.h0] };
}

async function shot(page: Page, name: string): Promise<void> {
  const image = live ? await page.screenshot() : await captureDeterministic(page, 64, 300_000);
  const file = path.join(process.cwd(), 'out', 'screens', 'second-site', tag, `${name}.png`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, image);
  const ev = await page.evaluate(() => (window as Window & { __lab?: { renderer: { exposureInfo(): { ev100: number } } } }).__lab?.renderer.exposureInfo().ev100 ?? null);
  console.log(`[second-site] ${file} mean ${pngStats(image).meanLuma.toFixed(1)} ev100 ${ev === null ? '-' : ev.toFixed(3)}`);
}

/** Fail at once when the ocean does not draw (a page error, or no near field): every picture after it would be void. */
async function oceanDrawing(page: Page): Promise<void> {
  const r = await page.evaluate(() => {
    const lab = (window as Window & { __integration?: IntegrationLab }).__integration!;
    const o = lab.handles['ocean.createOceanFeature'] as { debug: { state(): { active: boolean } } } | undefined;
    return { errors: window.__test!.errors, active: o?.debug.state().active ?? false, quarantined: JSON.stringify(lab.quarantined ?? null) };
  });
  if (r.errors.length > 0 || !r.active) throw new Error(`the ocean does not draw: ${JSON.stringify(r)}`);
}

/**
 * THE FOAM AGAINST THE LIT WHITE REFERENCE OF THE SAME FRAME. The held frame is rendered again four
 * times, each read back from the HDR target (pre-exposed, before any post pass): the picture, the ocean's whiteCard view
 * (each water pixel's white Lambertian card square to the sun, in the sun, under that pixel's air, cloud and sky), its
 * foamRadiance view (the foam layer's own radiance: the pixel wholly covered by its foam) and its surfAge view (the
 * foam's coverage of the pixel, 0.6 = 1). The water's pixels are those the surfAge view changed; its foam pixels those
 * with a coverage over 0.02. layer = foamRadiance / whiteCard (the foam's own brightness), pixel = picture / whiteCard
 * (the whole pixel, the water's glitter between the foam included). null on pages without those views.
 */
interface FoamMeasure {
  pixels: number;
  waterPx: number;
  foamPx: number;
  covMean: number;
  layerMax: number;
  layerP999: number;
  layerMean: number;
  pixelMax: number;
  pixelP999: number;
  /**
   * The same over the WHITECAPS alone (round terrain-sea 4): the foam pixels where the surf has no share (the surfAge
   * view's green under 0.01) - the open sea's breakers, the wake, an impact.
   */
  wcPx: number;
  wcLayerMax: number;
  wcLayerP999: number;
  wcPixelMax: number;
}
async function foamMeasure(page: Page): Promise<FoamMeasure | null> {
  type Handle = { debug: { setDebugView(v: string): void; setTimeOffset?(s: number): void } };
  type Hdr = {
    readHdrPixels(target: 'hdr'): Promise<{ width: number; height: number; data: ArrayLike<number> }>;
    exposureInfo(): { ev100: number };
    setExposureOverride(ev: number | null): void;
  };
  type W = Window & { __integration?: IntegrationLab; __lab?: { renderer: Hdr }; __foamGrab?: Record<string, ArrayLike<number>> };
  const has = await page.evaluate(() => typeof ((window as W).__integration!.handles['ocean.createOceanFeature'] as Handle).debug.setTimeOffset === 'function');
  if (!has) return null;
  // The four renders at the picture's exposure (the meter restarts with each capture's frames, and a debug view is
  // another picture to it: every pixel would differ, the water's mask and the ratios with them).
  const ev = await page.evaluate(() => {
    const r = (window as W).__lab!.renderer;
    const e = r.exposureInfo().ev100;
    r.setExposureOverride(e);
    return e;
  });
  for (const view of ['none', 'whiteCard', 'foamRadiance', 'surfAge']) {
    await page.evaluate((v) => ((window as W).__integration!.handles['ocean.createOceanFeature'] as Handle).debug.setDebugView(v), view);
    for (let attempt = 1; ; attempt++) {
      await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 120_000 });
      const held = await page.evaluate(() => window.__test!.renderExact!(64));
      if (held.idle) break;
      if (attempt >= 4) throw new Error(`foamMeasure: streaming did not stay idle for the ${view} view`);
    }
    await page.evaluate(async (v) => {
      const w = window as W;
      (w.__foamGrab ??= {})[v] = (await w.__lab!.renderer.readHdrPixels('hdr')).data;
    }, view);
  }
  await page.evaluate(() => {
    const w = window as W;
    (w.__integration!.handles['ocean.createOceanFeature'] as Handle).debug.setDebugView('none');
    w.__lab!.renderer.setExposureOverride(null);
  });
  const m = await page.evaluate(() => {
    const w = window as W;
    const g = w.__foamGrab!;
    delete w.__foamGrab;
    const P = g.none!;
    const C = g.whiteCard!;
    const F = g.foamRadiance!;
    const A = g.surfAge!;
    const Y = (d: ArrayLike<number>, i: number): number => 0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]!;
    let waterPx = 0;
    let covSum = 0;
    let layerSum = 0;
    const layer: number[] = [];
    const pixel: number[] = [];
    const wcLayer: number[] = [];
    const wcPixel: number[] = [];
    for (let i = 0; i < P.length; i += 4) {
      if (P[i] === A[i] && P[i + 1] === A[i + 1] && P[i + 2] === A[i + 2]) continue;
      waterPx++;
      const cov = A[i]! / 0.6;
      const card = Y(C, i);
      if (cov <= 0.02 || !(card > 0)) continue;
      covSum += cov;
      const l = Y(F, i) / card;
      layerSum += l;
      layer.push(l);
      pixel.push(Y(P, i) / card);
      if (A[i + 1]! / 0.6 < 0.01) {
        wcLayer.push(l);
        wcPixel.push(Y(P, i) / card);
      }
    }
    const q = (v: number[], p: number): number => (v.length === 0 ? 0 : [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(p * v.length))]!);
    const n = layer.length;
    return {
      pixels: P.length / 4,
      waterPx,
      foamPx: n,
      covMean: n ? covSum / n : 0,
      layerMax: q(layer, 1),
      layerP999: q(layer, 0.999),
      layerMean: n ? layerSum / n : 0,
      pixelMax: q(pixel, 1),
      pixelP999: q(pixel, 0.999),
      wcPx: wcLayer.length,
      wcLayerMax: q(wcLayer, 1),
      wcLayerP999: q(wcLayer, 0.999),
      wcPixelMax: q(wcPixel, 1),
    };
  });
  // (Every pixel of the frame a water pixel: the four renders were not at one exposure - no measure.)
  if (m.waterPx >= m.pixels) throw new Error(`foamMeasure: every pixel differs between the picture and the surfAge view (ev100 ${ev}): the renders were not at one exposure`);
  return m;
}

const NOON: [number, number] = [170, 58];
const SUNSET: [number, number] = [250, 4];

test('the second site: Madrakah and Ka Lae from the same cameras, the shelf sea term by term', async ({ page }) => {
  test.setTimeout(40 * 60_000);
  await openLab(page);
  const measures: (FoamMeasure & { view: string })[] = [];
  if (wants('madrakah')) {
    const list = [...cams(MADRAKAH), await shoreCam(page, MADRAKAH)];
    for (const [time, sun] of [['noon', NOON], ['sunset', SUNSET]] as const) {
      for (const c of list) {
        await place(page, MADRAKAH, c, sun);
        await shot(page, `madrakah-${time}-${c.name}`);
      }
    }
    // The lead's filed picture (fleet-pads 'row'): the same camera and the sun of a Madrakah morning.
    await place(page, MADRAKAH, { name: 'filed', fovDeg: 24, from: ['lc-8', 1700, -1000, 120], to: ['lc-9', 0, 0, 20] }, [115, 32]);
    await shot(page, 'madrakah-filed-2km');
  }
  if (wants('kalae')) {
    const list = [...cams(KALAE), await shoreCam(page, KALAE)];
    for (const c of list) {
      await place(page, KALAE, c, NOON);
      await shot(page, `kalae-noon-${c.name}`);
    }
  }
  if (wants('probe')) {
    // What the ocean does at the shelf: its state and the near field it publishes, at Ka Lae's pad and at the
    // filed camera, with what the lab loaded, switched off or could not make.
    type OceanProbe = { debug: { state(): Record<string, unknown>; nearField(): Record<string, unknown> } };
    for (const [s, c] of [
      [KALAE, cams(KALAE)[1]!],
      [MADRAKAH, { name: 'filed', fovDeg: 24, from: ['lc-8', 1700, -1000, 120], to: ['lc-9', 0, 0, 20] } as Cam],
    ] as const) {
      await place(page, s, c, [115, 32]);
      for (const when of ['settled', 'after 60 more frames']) {
        if (when !== 'settled') await waitIdle(page, 60, 120_000);
        const r = await page.evaluate(() => {
          const lab = (window as Window & { __integration?: IntegrationLab }).__integration!;
          const o = lab.handles['ocean.createOceanFeature'] as OceanProbe | undefined;
          const st = o?.debug.state() ?? null;
          return { loaded: lab.loaded, problems: lab.problems, quarantined: lab.quarantined, state: st && { active: st.active, bodyId: st.bodyId, patches: st.patches, cameraHeight: st.cameraHeight, chartAnchor: st.chartAnchor }, nearField: o?.debug.nearField() ?? null, errors: window.__test!.errors };
        });
        console.log(`[probe ${s.id}, ${when}] ${JSON.stringify(r)}`);
      }
      await shot(page, `probe-${s.id}-${c.name}`);
    }
  }
  if (wants('foam') || wants('foamdiag') || wants('foamseq') || wants('wallmask') || wants('foamterms')) {
    // Request ocean-24: the near-shore water at both sites from 100 m, 600 m and 2 km (a camera along the coast and a
    // little out to sea, looking at the shoreline the shore camera's march finds), and the two views of the request
    // (Madrakah's row from 2 km, Ka Lae's row from 600 m), each at noon, in a low sun over the sea and in a low sun
    // from the land (the shore in the cliff's shadow at Madrakah). `foamdiag` adds what the foam is made of: the foam
    // map's terms (breaker, density, mapped), the surf's inputs (depth, swell, film), the surf's foam (coverage, share,
    // age) and the picture without foam. `foamseq`: Ka Lae from 100 m for 10 s, a frame every third of a second.
    // ON PAGES THAT HAVE THEM (the ocean's whiteCard and foamRadiance views, second-site builder 3) every view is also
    // MEASURED: the foam's luminance against the lit white reference of the same frame (foamMeasure) - no pixel of foam
    // brighter than a white card square to the sun in that light.
    type OceanHandle = { debug: { setDebugView(v: string): void; setProfileSkip(mask: number): void; setTimeOffset?(s: number): void } };
    const toMeasure: { s: SiteCams; c: Cam; sun: [number, number]; view: string }[] = [];
    /** The ocean's debug view and its profile switches (2 = no foam). */
    const ocean = (view: string, skip: number): Promise<void> =>
      page.evaluate(
        ([v, k]) => {
          const o = (window as Window & { __integration?: IntegrationLab }).__integration!.handles['ocean.createOceanFeature'] as OceanHandle;
          o.debug.setDebugView(v);
          o.debug.setProfileSkip(k);
        },
        [view, skip] as const,
      );
    for (const s of [MADRAKAH, KALAE]) {
      // The shoreline point the shore camera looks past: where the ground first lies under 0.5 m on the way from the
      // pad along the sea's azimuth.
      const a = (s.seaAzDeg * Math.PI) / 180;
      const shoreAt = await page.evaluate(async (site) => {
        const lab = (window as Window & { __integration?: IntegrationLab }).__integration!;
        const def = lab.app.defs.sites[site.site]!;
        const R = lab.app.defs.bodies[def.bodyId]!.radius;
        const rad = Math.PI / 180;
        const p = site.pad === 'pad' ? { latDeg: def.location.latDeg, lonDeg: def.location.lonDeg } : def.location.pads![site.pad]!;
        const az = site.seaAzDeg * rad;
        for (let d = 200; d <= 6000; d += 10) {
          const h = await lab.groundHeight(def.bodyId, p.latDeg + (d * Math.cos(az)) / (R * rad), p.lonDeg + (d * Math.sin(az)) / (R * rad * Math.cos(p.latDeg * rad)));
          if (h < 0.5) return { d, h0: await lab.groundHeight(def.bodyId, p.latDeg, p.lonDeg) };
        }
        return { d: 0, h0: 0 };
      }, s);
      const S = [shoreAt.d * Math.sin(a), shoreAt.d * Math.cos(a)];
      const b = a + (s.coastSideDeg * Math.PI) / 180;
      const coast = [100, 600, 2000].map(
        (D): Cam => ({ name: `coast-${D < 1000 ? `${D}m` : `${D / 1000}km`}`, fovDeg: D <= 100 ? 50 : D <= 600 ? 35 : 24, from: [s.pad, S[0]! + D * Math.sin(b), S[1]! + D * Math.cos(b), -shoreAt.h0 + 0.3 * D + 10], to: [s.pad, S[0]!, S[1]!, -shoreAt.h0] }),
      );
      console.log(`[${s.id}] coast cameras about the shoreline ${shoreAt.d} m from the pad (pad ground ${shoreAt.h0.toFixed(1)} m)`);
      // Every coast camera at least 10 m over the ground under it (a camera inside the ground draws the rock from within).
      for (const c of coast) {
        const g = await page.evaluate(async ([site, e, n]) => {
          const lab = (window as Window & { __integration?: IntegrationLab }).__integration!;
          const def = lab.app.defs.sites[site.site]!;
          const R = lab.app.defs.bodies[def.bodyId]!.radius;
          const rad = Math.PI / 180;
          const p = site.pad === 'pad' ? { latDeg: def.location.latDeg, lonDeg: def.location.lonDeg, padElevation: def.location.padElevation } : def.location.pads![site.pad]!;
          const ground = await lab.groundHeight(def.bodyId, p.latDeg + n / (R * rad), p.lonDeg + e / (R * rad * Math.cos(p.latDeg * rad)));
          return { ground, padElevation: typeof p.padElevation === 'number' ? p.padElevation : 0 };
        }, [s, c.from[1], c.from[2]] as const);
        const up = Math.max(c.from[3], g.ground + 10 - g.padElevation);
        console.log(`[${s.id}] ${c.name}: camera ${(g.padElevation + c.from[3]).toFixed(1)} m up, ground under it ${g.ground.toFixed(1)} m${up > c.from[3] ? `: RAISED to ${(g.padElevation + up).toFixed(1)} m` : ''}`);
        c.from[3] = up;
      }
      const list = [...coast, s === MADRAKAH ? cams(s)[2]! : cams(s)[1]!];
      // The three lights: noon; the sun 5 degrees over the sea (a low, warm sun on the surf); 9 degrees over the land
      // behind the shore (Madrakah's shore in its cliff's shadow, Ka Lae's lit at a graze over its low coast).
      const lights: [string, [number, number]][] = [
        ['noon', NOON],
        ['lowsea', [s.seaAzDeg + 20, 5]],
        ['lowland', [s.seaAzDeg + 180, 9]],
      ];
      if (wants('foam') || wants('foamdiag')) {
        for (const [light, sun] of lights) {
          for (const c of list) {
            await place(page, s, c, sun);
            await oceanDrawing(page);
            await shot(page, `foam-${s.id}-${light}-${c.name}`);
            toMeasure.push({ s, c, sun, view: `${s.id}-${light}-${c.name}` });
            // (The terms at the camera from 100 m and at the request's own view, at noon.)
            if (!wants('foamdiag') || light !== 'noon' || (c.name.startsWith('coast') && c.name !== 'coast-100m')) continue;
            for (const [v, k, tagged] of [['foamMap', 0, 'foamMap'], ['surf', 0, 'surf'], ['surfAge', 0, 'surfAge'], ['none', 2, 'nofoam']] as const) {
              await ocean(v, k);
              await waitIdle(page, 30, 120_000);
              await shot(page, `foam-${s.id}-${c.name}-${tagged}`);
            }
            await ocean('none', 0);
          }
        }
      }
      // THE FOAM's TERMS ONE BY ONE (round terrain-sea 6, the lead: a flat white patch with a hard outline fills an enclosed
      // pool behind Ka Lae's shore rocks from 100 m at noon - which term fills it): `foamterms` - Ka Lae's coast from 100 m
      // at noon, each term of the coverage alone and each off (tests/browser/ocean/foamTerms.ts), the held page drawn again
      // after each switch.
      if (wants('foamterms') && s === KALAE) {
        await place(page, s, coast[0]!, NOON);
        await oceanDrawing(page);
        for (const cfg of termConfigs(COAST_TERMS)) {
          await ocean('none', cfg.mask);
          await waitIdle(page, 30, 120_000);
          await shot(page, `terms-${s.id}-noon-${coast[0]!.name}-${cfg.tag}`);
        }
        await ocean('none', 0);
      }
      // WHERE THE RUN-UP RULE FIRES (round terrain-sea 5, the lead: Madrakah's cliff foot shows no surf from 600 m or 2 km
      // and thin closed outlines from 100 m): `wallmask` - at Madrakah's three coast cameras, at noon and with the low sun
      // over the sea, the picture, the ocean's `wall` view (red the rule's weight, green the band's geometry alone, blue
      // the foam it makes) and its `surf` view (the bed's depth, the swell's height, the film). Pages without the view:
      // the pictures only.
      if (wants('wallmask') && s === MADRAKAH) {
        for (const [light, sun] of lights.slice(0, 2)) {
          for (const c of coast) {
            await place(page, s, c, sun);
            await oceanDrawing(page);
            await shot(page, `wall-${s.id}-${light}-${c.name}`);
            for (const v of ['wall', 'surf'] as const) {
              await ocean(v, 0);
              await waitIdle(page, 30, 120_000);
              await shot(page, `wall-${s.id}-${light}-${c.name}-${v}`);
            }
            await ocean('none', 0);
          }
        }
      }
      // THE FOAM IN MOTION, 10 s at noon, a frame every third of a second (the sea's clock moved by the ocean's time
      // offset; the session stays held): `foamseq` Ka Lae's coast from 100 m, `foamseqmad` Madrakah's cliff foot from
      // 100 m, `foamseqsea` the open sea from 100 m, 1.5 km out from Ka Lae's shore. ROUND TERRAIN-SEA 4: the clock is
      // moved a frame at a time (a thirtieth of a second), after 3 s of it before the first picture, and the ocean's
      // histories are KEPT through the frame-exact captures (debug.setTemporalReset(false)): until then every picture
      // started the whitecaps' foam map anew (resetTemporal) and none of it aged between the pictures - a whitecap
      // seen in one stood in every later one. On pages without the offset: not taken.
      const sequences: [string, Cam][] = [];
      if (wants('foamseq') && s === KALAE) sequences.push(['foamseq-kalae-coast-100m', coast[0]!]);
      if (wants('foamseqmad') && s === MADRAKAH) sequences.push(['foamseq-madrakah-coast-100m', coast[0]!]);
      if (wants('foamseqsea') && s === KALAE) {
        const out = (D: number, turn: number): [number, number] => [S[0]! + D * Math.sin(a + turn), S[1]! + D * Math.cos(a + turn)];
        sequences.push(['foamseq-kalae-sea-100m', { name: 'sea-100m', fovDeg: 50, from: [s.pad, ...out(1500, 0), -shoreAt.h0 + 100], to: [s.pad, ...out(1800, 0.3), -shoreAt.h0] }]);
      }
      for (const [name, c] of sequences) {
        await place(page, s, c, NOON);
        type SeqHandle = { debug: { setTimeOffset?(s: number): void; setTemporalReset?(on: boolean): void } };
        const has = await page.evaluate(() => {
          const d = ((window as Window & { __integration?: IntegrationLab }).__integration!.handles['ocean.createOceanFeature'] as SeqHandle).debug;
          return typeof d.setTimeOffset === 'function' && typeof d.setTemporalReset === 'function';
        });
        console.log(`[${name}] ${has ? '30 frames' : 'not taken: these pages have no ocean time offset'}`);
        if (!has) continue;
        const stepTo = (from: number, to: number): Promise<void> =>
          page.evaluate(
            async ([a0, a1]) => {
              const d = ((window as Window & { __integration?: IntegrationLab }).__integration!.handles['ocean.createOceanFeature'] as SeqHandle).debug;
              for (let j = 1; j <= 10; j++) {
                d.setTimeOffset!(a0 + ((a1 - a0) * j) / 10);
                await window.__test!.waitFrames(1);
              }
            },
            [from, to] as const,
          );
        await page.evaluate(() => ((window as Window & { __integration?: IntegrationLab }).__integration!.handles['ocean.createOceanFeature'] as SeqHandle).debug.setTemporalReset!(false));
        for (let k = 0; k < 9; k++) await stepTo(k / 3, (k + 1) / 3);
        for (let k = 0; k < 30; k++) {
          if (k > 0) await stepTo(3 + (k - 1) / 3, 3 + k / 3);
          await shot(page, `${name}-${String(k).padStart(2, '0')}`);
        }
        // The whitecaps against the lit white card at the sequence's last frame (its own measure: the histories held).
        if (name === 'foamseq-kalae-sea-100m') {
          const m = await foamMeasure(page);
          if (m) {
            measures.push({ view: name, ...m });
            console.log(`[foamMeasure] ${name}: ${JSON.stringify(m)}`);
          }
        }
        await page.evaluate(() => {
          const d = ((window as Window & { __integration?: IntegrationLab }).__integration!.handles['ocean.createOceanFeature'] as SeqHandle).debug;
          d.setTimeOffset!(0);
          d.setTemporalReset!(true);
        });
      }
    }
    // THE MEASURES, in a pass of their own after every picture: the exposure they pin is not given back to the meter for
    // the next frame-exact capture by releasing it (seen in job b3-j2: every view after a measure exposed as the one
    // before it), so no picture is taken after one.
    for (const t of toMeasure) {
      await place(page, t.s, t.c, t.sun);
      const m = await foamMeasure(page);
      if (!m) break;
      measures.push({ view: t.view, ...m });
      console.log(`[foamMeasure] ${t.view}: ${JSON.stringify(m)}`);
    }
    // No pixel of foam brighter than the white card square to the sun in that light (the foam layer's own radiance).
    if (measures.length > 0) expect(measures.filter((m) => m.layerMax > 1), 'foam brighter than the lit white card').toEqual([]);
  }
  if (wants('diag')) {
    type OceanHandle = { debug: { setDebugView(v: string): void; forceNearFieldOff(off: boolean): void; state(): { active: boolean; patches: number } } };
    const views = ['none', 'skyReflection', 'body', 'sunSpecular', 'refraction'];
    for (const c of [{ name: 'filed', fovDeg: 24, from: ['lc-8', 1700, -1000, 120], to: ['lc-9', 0, 0, 20] } as Cam, await shoreCam(page, MADRAKAH)]) {
      await place(page, MADRAKAH, c, [115, 32]);
      for (const v of views) {
        await page.evaluate((view) => ((window as Window & { __integration?: IntegrationLab }).__integration!.handles['ocean.createOceanFeature'] as OceanHandle).debug.setDebugView(view), v);
        await waitIdle(page, 30, 120_000);
        await shot(page, `diag-${c.name}-${v}`);
      }
      await page.evaluate(() => {
        const o = (window as Window & { __integration?: IntegrationLab }).__integration!.handles['ocean.createOceanFeature'] as OceanHandle;
        o.debug.setDebugView('none');
        o.debug.forceNearFieldOff(true);
      });
      await waitIdle(page, 30, 120_000);
      await shot(page, `diag-${c.name}-farform`);
      await page.evaluate(() => ((window as Window & { __integration?: IntegrationLab }).__integration!.handles['ocean.createOceanFeature'] as OceanHandle).debug.forceNearFieldOff(false));
    }
  }
  expect(await page.evaluate(() => window.__test!.errors), 'page errors').toEqual([]);
});
