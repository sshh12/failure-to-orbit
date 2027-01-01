/**
 * THE FLIGHT's LAW IN THE GAME's OWN PICTURES (app builder 8, the lead's items 1 to 4 of 2026-12-15; mission-pictures
 * review 1, faults 2, 5, 11, 20, 24): the later moments of the mission through the app, each flown by the scripted test
 * pilot from a QA scenario of the game and held by the game's picture stops, in the chase view at the rig's DEFAULT
 * framing (nobody turns the camera), with the HUD as a player has it (the pilot's banner hidden: it is the test's).
 *
 *  - `entry`   /?scenario=qa-entry-day  the capsule five minutes before the entry interface (by day), flown down (it
 *              lands on land): just past the peak of the heating and of the load (the entry's view outside the wake;
 *              the recovery panel through the entry), the drogues at their deploy and +3 s, the mains at their deploy
 *              and +8 s, the touchdown +1 s;
 *  - `splash`  /?scenario=qa-drogues    the capsule under drogues at 7 km over the recovery zone, flown to the water:
 *              the mains +8 s, the splash +1 s and +33 s (the altitude heading and the radar afloat; the canopy);
 *  - `descent` /?scenario=qa-powered-descent  the lander from its descent orbit to the lunar surface: 30 m, 10 m
 *              (the engine and the ground under it), the contact.
 *
 *   CHASE_LAW_ARMS=entry node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/app/chaseLaw.spec.ts --project=functional
 *   (one arm a job: each is a flight of up to a quarter of an hour)
 *
 * Pictures: out/screens/app-integration-1/b8-law/<tag>-<arm>-<stop>.png (CHASE_LAW_TAG, default 'after'); each stop's
 * framing, free area, warp note and landing-target panel in <tag>-<arm>.json. Looked at by the builder; asserted:
 * the default framing at every stop, no page error.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import type { PictureStop } from '../../../src/app/pictureStops';
import { assertDiscreteGpu, expect, openPage, saveScreenshot, test, waitIdle } from '../harness';

test.use({ viewport: { width: 2560, height: 1440 }, deviceScaleFactor: 1 });

const DIR = path.join('app-integration-1', 'b8-law');
const TAG = process.env.CHASE_LAW_TAG || 'after';
const ARMS = (process.env.CHASE_LAW_ARMS || 'entry,descent').split(',').map((s) => s.trim()).filter(Boolean);

interface Arm {
  scenario: string;
  stops: PictureStop[];
  /** Wall time the flight may take, ms. */
  limitMs: number;
}

const ARM: Record<string, Arm> = {
  entry: {
    scenario: 'qa-entry-day',
    limitMs: 17 * 60_000,
    stops: [
      { id: 'peak-heating', trigger: { peak: 'heatFlux', floor: 1e6, drop: 0.03 } },
      { id: 'peak-g', trigger: { peak: 'gLoad', floor: 3, drop: 0.05 } },
      { id: 'drogues', trigger: { event: 'chuteDeployed', active: true, match: { mode: 'drogue' } } },
      { id: 'drogues+3s', trigger: { event: 'chuteDeployed', active: true, match: { mode: 'drogue' } }, seconds: 3 },
      { id: 'mains', trigger: { event: 'chuteDeployed', active: true, match: { mode: 'main' } } },
      { id: 'mains+8s', trigger: { event: 'chuteDeployed', active: true, match: { mode: 'main' } }, seconds: 8 },
      // (It comes down on high land, harder than its crew can take: the way to the ground is the other arms'.)
    ],
  },
  splash: {
    scenario: 'qa-drogues',
    limitMs: 12 * 60_000,
    stops: [
      { id: 'mains+8s', trigger: { event: 'chuteDeployed', active: true, match: { mode: 'main' } }, seconds: 8 },
      { id: 'splash+1s', trigger: { event: 'splash', active: true }, seconds: 1 },
      { id: 'splash+33s', trigger: { event: 'splash', active: true }, seconds: 33 },
    ],
  },
  descent: {
    scenario: 'qa-powered-descent',
    limitMs: 17 * 60_000,
    stops: [
      { id: 'descent-30m', trigger: { radarBelow: 30, bodyId: 'moon' } },
      { id: 'descent-10m', trigger: { radarBelow: 10, bodyId: 'moon' } },
      { id: 'contact', trigger: { event: 'touchdown', active: true, match: { surface: 'land' } } },
    ],
  },
};

/** What the HUD and the rig say at a stop (read from the page). */
async function readStop(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(() => {
    const w = { __app: window.__app!, __test: window.__test! };
    const text = (sel: string): string | null => document.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
    const box = (sel: string): { w: number; h: number } | null => {
      const e = document.querySelector(sel);
      if (!e) return null;
      const r = e.getBoundingClientRect();
      return { w: r.width, h: r.height };
    };
    const s = w.__test.state()!;
    const v = s.vessels.find((x) => x.id === s.activeVesselId);
    const chutes = (v?.parts ?? []).flatMap((p) => p.modules.flatMap((m) => (m.type === 'parachute' ? [{ part: p.instanceId, state: m.state, inflation: m.inflation, lineDir: m.lineDir }] : [])));
    return {
      stop: w.__app.pictureStop(),
      framing: w.__app.chaseFraming(),
      situation: v?.situation ?? null,
      chutes,
      plasma: v?.aero?.plasmaIntensity ?? null,
      radarSim: s.readouts.altitudeRadar,
      heatFlux: s.readouts.heatFlux,
      gLoad: s.readouts.gLoad,
      landingTargetSim: s.readouts.landingTarget,
      altTitle: text('.hud .alt .ptitle'),
      altTitleBox: box('.hud .alt .ptitle'),
      altValue: text('.hud .alt .val'),
      warpNote: text('.hud .warp-limit'),
      recovery: text('.hud .lt'),
    };
  });
}

for (const arm of Object.keys(ARM)) {
  test(`the chase view's law and the HUD at the later moments, ${ARM[arm]!.scenario} (${arm})`, async ({ page }) => {
    test.skip(!ARMS.includes(arm), `CHASE_LAW_ARMS has no "${arm}"`);
    const a = ARM[arm]!;
    test.setTimeout(a.limitMs + 5 * 60_000);
    await openPage(page, `/?scenario=${a.scenario}&pilot=1&view=chase&scale=1&governor=off&mute=1&pilotlabel=0`, { timeoutMs: 300_000 });
    await assertDiscreteGpu(page);
    await page.evaluate((stops) => window.__app!.setPictureStops(stops), a.stops);
    const record: Record<string, unknown>[] = [];
    const t0 = Date.now();
    for (const stop of a.stops) {
      await page.waitForFunction((want) => window.__app!.pictureStop()?.id === want, stop.id, { timeout: a.limitMs, polling: 250 });
      await waitIdle(page, 8);
      const at = await readStop(page);
      const framing = at['framing'] as { auto: boolean; pitch: number; zoom: number };
      expect.soft(framing.auto && Math.abs(framing.pitch) < 1e-9 && Math.abs(framing.zoom - 1) < 1e-9, `${arm} ${stop.id}: the chase rig's default framing (${JSON.stringify(framing)})`).toBe(true);
      // (b) the altitude heading on one line (one line of its 0.78 x 1.85 u type is about 27 px at 1440 rows; two, 52).
      const title = at['altTitleBox'] as { h: number } | null;
      expect.soft(title !== null && title.h < 40, `${arm} ${stop.id}: the altitude heading on one line (${JSON.stringify(title)}: "${String(at['altTitle'])}")`).toBe(true);
      const shot = await saveScreenshot(page, DIR, `${TAG}-${arm}-${stop.id}`);
      record.push({ ...at, picture: shot.file, wallSeconds: (Date.now() - t0) / 1000 });
      console.log(`[chase-law] ${TAG} ${arm} ${stop.id}: ${JSON.stringify(at)}`);
      await page.evaluate(() => window.__app!.resumeFromPictureStop());
    }
    fs.mkdirSync(path.join(process.cwd(), 'out', 'screens', DIR), { recursive: true });
    fs.writeFileSync(path.join(process.cwd(), 'out', 'screens', DIR, `${TAG}-${arm}.json`), JSON.stringify(record, null, 2));
    const errors = await page.evaluate(() => window.__test!.errors);
    expect(errors).toEqual([]);
  });
}
