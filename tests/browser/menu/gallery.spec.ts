/**
 * The screens at every tested size, over a bright backdrop (day at the pad) and a dark one (night at the pad):
 * 1280x720, 1920x1080, 2560x1440, 3440x1440 and 3840x2160. At each size and on every screen nothing is clipped
 * (a plate inside the viewport, a bar's content inside the bar, a scrolling box with its cue) and no text is
 * under the brief's floors (body 14 px, labels 12 px, key caps 11 px). The pictures are saved as
 * out/screens/shell-menu/<screen>-<width>x<height>-<day|night>.png and LOOKED AT.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/menu/gallery.spec.ts --project=functional
 */
import { PNG } from 'pngjs';
import { expect, expectNoErrors, saveScreenshot, test } from '../harness';
import { clipped, heroSettled, openLab, press, settle, smallText, waitModal, waitState } from './menuPage';

test.setTimeout(20 * 60_000);

/** The plate's mean level (0..255) may differ by this much between screens, and no pixel of it may be brighter than this. */
const PLATE_SPREAD_MAX = 5;
const PLATE_LEVEL_MAX = 24;

const SIZES: readonly (readonly [number, number])[] = [
  [1280, 720],
  [1920, 1080],
  [2560, 1440],
  [3440, 1440],
  [3840, 2160],
];

for (const [w, h] of SIZES) {
  for (const light of ['day', 'night'] as const) {
    test(`the screens at ${w} x ${h}, ${light}`, async ({ page, pageLog }) => {
      await page.setViewportSize({ width: w, height: h });
      const problems: string[] = [];
      const plate: { name: string; mean: number; max: number }[] = [];
      const look = async (name: string): Promise<void> => {
        await heroSettled(page, 40);
        const shot = await saveScreenshot(page, 'shell-menu', `${name}-${w}x${h}-${light}`);
        // The plate's value: the empty margin at the rail's right edge, whatever the scene behind it.
        const strip = await page.evaluate(() => {
          const rail = document.querySelector<HTMLElement>('.sh-rail');
          if (!rail || rail.offsetParent === null || document.querySelector('.sh-modal[data-open="true"]')) return null;
          const r = rail.getBoundingClientRect();
          const pad = parseFloat(getComputedStyle(rail.querySelector('.sh-titles') ?? rail).paddingRight) || 28;
          return { x0: r.right - pad * 0.7, x1: r.right - 6, y0: r.top + 12, y1: r.bottom - 12, dpr: devicePixelRatio };
        });
        if (strip) {
          const img = PNG.sync.read(shot.buffer);
          let sum = 0;
          let n = 0;
          let max = 0;
          for (let y = Math.round(strip.y0 * strip.dpr); y < strip.y1 * strip.dpr; y += 3) {
            for (let x = Math.round(strip.x0 * strip.dpr); x < strip.x1 * strip.dpr; x += 2) {
              const i = (y * img.width + x) * 4;
              const l = 0.2126 * img.data[i]! + 0.7152 * img.data[i + 1]! + 0.0722 * img.data[i + 2]!;
              sum += l;
              n++;
              if (l > max) max = l;
            }
          }
          plate.push({ name, mean: sum / n, max });
        }
        for (const c of await clipped(page)) problems.push(`${name}: ${c}`);
        for (const s of await smallText(page)) problems.push(`${name}: "${s.text}" is ${s.px.toFixed(1)} px`);
      };
      await openLab(page, `&queue=full&padhour=${light === 'day' ? 12 : 23}`);
      await look('title');
      await press(page, 'Enter', 'hub/play', 'launch');
      await look('hub-play');
      // Play is whole at every size: the universe row stands in view under the cards (it was under the fold at 720).
      const play = await page.evaluate(() => {
        const box = document.querySelector<HTMLElement>('.sh-scroll[data-scroll="play"]')!;
        const row = box.querySelector<HTMLElement>('[data-focus^="lobby-"]')!;
        return { more: box.parentElement!.dataset['more'] === 'true', rowBottom: row.getBoundingClientRect().bottom, boxBottom: box.getBoundingClientRect().bottom };
      });
      expect(play.more, 'Play scrolls').toBe(false);
      expect(play.rowBottom, 'the universe row is in view').toBeLessThanOrEqual(play.boxBottom + 0.5);
      await press(page, 'KeyE', 'hub/hangar');
      await heroSettled(page, 60);
      await look('hub-hangar');
      await press(page, 'KeyX');
      await page.waitForFunction(() => window.__shell!.hero().explode === 1, undefined, { timeout: 10_000 });
      await heroSettled(page, 30);
      await look('hub-hangar-stages');
      await press(page, 'KeyX');
      await press(page, 'KeyE', 'hub/ships');
      await look('hub-ships');
      await press(page, 'KeyE', 'hub/universe');
      await look('hub-universe');
      await press(page, 'KeyE', 'hub/settings');
      await look('hub-settings');
      // Settings' pages: the graphics rows with the strip of the row in focus, the display rows, the callsign.
      await press(page, 'Enter');
      await page.waitForFunction(() => window.__shell!.hooks().settings === 'graphics');
      await heroSettled(page, 60);
      await look('hub-settings-graphics');
      for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowDown');
      await look('hub-settings-graphics-row');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => window.__shell!.hooks().settings === 'list');
      await press(page, 'ArrowDown', undefined, 'sec-performance');
      await press(page, 'ArrowDown', undefined, 'sec-display');
      await press(page, 'Enter', undefined, 'set-scale');
      await look('hub-settings-display');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => window.__shell!.hooks().settings === 'list');
      await press(page, 'ArrowDown', undefined, 'sec-sound');
      await press(page, 'Enter');
      await page.waitForFunction(() => window.__shell!.hooks().settings === 'sound');
      await look('hub-settings-sound');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => window.__shell!.hooks().settings === 'list');
      await press(page, 'ArrowDown', undefined, 'sec-controls');
      await press(page, 'ArrowDown', undefined, 'sec-callsign');
      await press(page, 'Enter');
      await page.waitForFunction(() => window.__shell!.hooks().settings === 'callsign');
      await look('hub-settings-callsign');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => window.__shell!.hooks().settings === 'list');
      await press(page, 'KeyE', 'hub/credits');
      await look('hub-credits');
      await press(page, 'KeyE', 'hub/play', 'launch');
      await press(page, 'Enter', 'deploy/vehicle', 'vehicle-*');
      await press(page, 'Enter', 'deploy/pad', 'pad-*');
      await heroSettled(page, 60);
      await look('deploy-pad');
      // The wall map of the site: drawn while its sun is down, not by day (the globe shows its own coast then).
      const map = await page.evaluate(() => {
        const m = document.querySelector<SVGSVGElement>('[data-testid="site-map"]');
        if (!m) return null;
        const scale = document.querySelector<HTMLElement>('[data-testid="map-scale"]');
        const stageBox = m.getBoundingClientRect();
        const labels = Array.from(m.querySelectorAll<SVGTextElement>('.sh-map-label')).filter((t) => getComputedStyle(t).display !== 'none').map((t) => ({ text: t.textContent ?? '', box: t.getBoundingClientRect() }));
        const inView = labels.filter((l) => l.box.right > stageBox.left && l.box.left < stageBox.right && l.box.bottom > stageBox.top && l.box.top < stageBox.bottom);
        // A crossing's name never stands on a pad's marker or on its name.
        const marks = Array.from(document.querySelectorAll<HTMLElement>('.sh-marker')).flatMap((k) => Array.from(k.children).map((c) => c.getBoundingClientRect())).filter((b) => b.width > 0);
        const hits = inView.filter((l) => marks.some((b) => l.box.left < b.right && l.box.right > b.left && l.box.top < b.bottom && l.box.bottom > b.top)).map((l) => l.text);
        return {
          opacity: Number(getComputedStyle(m).opacity),
          coast: m.querySelector('.sh-map-coast')?.getAttribute('d')?.length ?? 0,
          grid: m.querySelector('.sh-map-grid')?.getAttribute('d')?.length ?? 0,
          gridShown: getComputedStyle(m.querySelector('.sh-map-grid')!).display !== 'none',
          labels: inView.map((l) => l.text),
          hits,
          scale: scale ? { opacity: Number(getComputedStyle(scale).opacity), words: scale.textContent ?? '', barPx: scale.querySelector('i')?.getBoundingClientRect().width ?? 0 } : null,
        };
      });
      expect(map, 'the pad screen has its site map').not.toBeNull();
      if (light === 'night') {
        expect(map!.opacity).toBe(1);
        expect(map!.coast, 'the coast is drawn').toBeGreaterThan(400);
        // A wall map, not an outline: the graticule under the coast, crossings named in degrees, a scale of a round length.
        expect(map!.grid, 'the graticule is drawn').toBeGreaterThan(200);
        expect(map!.labels.length, 'named crossings in view').toBeGreaterThan(0);
        for (const l of map!.labels) expect(l).toMatch(/^\d+(\.\d+)?°( [NS])? \d+(\.\d+)?°( [EW])?$/);
        expect(map!.hits, 'a crossing name on a pad marker').toEqual([]);
        expect(map!.scale!.opacity).toBe(1);
        expect(map!.scale!.words).toMatch(/^[125]0*\s(km|m)$/);
        expect(map!.scale!.barPx).toBeGreaterThan(20);
      } else {
        // By day the site reads without its labels (review 2): the coast alone lies on the globe at low weight; no graticule, no names, no scale.
        expect(map!.opacity).toBe(0.5);
        expect(map!.coast, 'the coast is drawn by day').toBeGreaterThan(400);
        expect(map!.gridShown, 'the graticule by day').toBe(false);
        expect(map!.labels).toEqual([]);
        expect(map!.scale!.opacity).toBe(0);
      }
      // The site cards show the site at any hour: its map with its pads marked.
      expect(await page.locator('.sh-card-map svg rect').count(), 'pads marked on the site cards').toBeGreaterThan(0);
      await press(page, 'Enter', 'deploy/briefing');
      await heroSettled(page, 60);
      await look('deploy-briefing');
      // Every pad is taken: the briefing's primary action becomes the queue; then the chip, then the ready card.
      await press(page, 'Enter');
      await page.waitForFunction(() => window.__shell!.hooks().spawn === 'queued' && window.__shell!.hooks().state === 'deploy/briefing');
      await heroSettled(page, 60);
      await look('launch-queue');
      await press(page, 'Escape', 'deploy/pad');
      await press(page, 'Escape', 'deploy/vehicle');
      await heroSettled(page, 60);
      await look('deploy-vehicle-with-chip');
      await press(page, 'Escape', 'hub/play');
      await page.evaluate(() => window.__shell!.fixture.advance(120));
      await waitModal(page, 'padReady');
      await heroSettled(page, 30);
      await look('modal-pad-ready');
      await press(page, 'Enter', 'transit');
      await page.waitForFunction(() => (window.__shell!.transit()?.u ?? 1) > 0.45 || window.__shell!.hooks().main === 'flight', undefined, { timeout: 60_000 });
      await saveScreenshot(page, 'shell-menu', `transit-${w}x${h}-${light}`);
      await waitState(page, 'flight');
      await settle(page, 60);
      await saveScreenshot(page, 'shell-menu', `flight-${w}x${h}-${light}`);
      await press(page, 'Escape', 'flightMenu', 'fm-resume');
      await look('flight-menu');
      expect(problems).toEqual([]);
      // ONE constant dark plate (review, "across every screen"; lead decision 4): over the limb at full white, a
      // sunlit cloud deck or a night pad the rail has the same value, within a few levels of 255.
      const means = plate.map((p) => p.mean);
      console.log(`[plate ${w}x${h} ${light}] ${plate.map((p) => `${p.name} ${p.mean.toFixed(1)}/${p.max.toFixed(0)}`).join(', ')}`);
      expect(Math.max(...means) - Math.min(...means), 'the plate differs between screens').toBeLessThanOrEqual(PLATE_SPREAD_MAX);
      expect(Math.max(...plate.map((p) => p.max)), 'the brightest pixel of the plate').toBeLessThanOrEqual(PLATE_LEVEL_MAX);
      await expectNoErrors(page, pageLog);
    });
  }
}
