/**
 * THE MAP ROUND TRIP ON THE PAD, BY WHAT THE POOLS GAVE AND TOOK BACK (round 2 of 2026-12-03: the integration's
 * tests/browser/integration/pad-pools.spec.ts holds "tiles streamed again after the return <= 8" by the number
 * of uploads after the return, and had 30 with this round's pool rule - what a view needs now takes the layer of
 * a tile no view has needed for 90 frames, so the map camera's own tiles and the tiles of the camera's flight
 * back now ARRIVE in a full pool where they waited before).
 *
 * The same page and the same round trip as that spec (the app on the pad at 2560 x 1440, at rest, three seconds
 * in the map, back, at rest), read with the streamer's own counters:
 *  - `evictedOfViewTotal`: evictions of a tile a camera selection or the parked view had used at some time;
 *  - `streamedAgainTotal`: uploads of a tile that had been evicted before - a tile the page held and had to
 *    stream a second time.
 * Printed: what was uploaded and evicted in the map and after the return, and of it what a view had used and
 * what was streamed again. Held: the finest level stays under the map camera and in the first frame back; OF
 * WHAT IS UPLOADED AFTER THE RETURN AT MOST 8 TILES ARE STREAMED AGAIN (the view that was left is still there:
 * what arrives is new ground of the flight back, not the view's own), and the pools hold no waiter at the end.
 *
 *   node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/terrain/map-round-trip.spec.ts --project=functional
 *
 * Numbers: out/terrain/map-round-trip.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, test, waitIdle } from '../harness';

test.setTimeout(15 * 60_000);
test.use({ viewport: { width: 2560, height: 1440 } });

interface Read {
  uploaded: number;
  evicted: number;
  evictedOfView: number;
  streamedAgain: number;
  cancelled: number;
  ready: number;
  free: number;
  stalled: number;
  dropped: number;
  demand: number;
  deepest: number;
}

const read = (page: Page): Promise<Read> =>
  page.evaluate(() => {
    const t = window.__app!.terrainStats();
    const s = t.stream;
    return {
      uploaded: s['uploadedTotal'] ?? 0,
      evicted: s['evictedTotal'] ?? 0,
      evictedOfView: s['evictedOfViewTotal'] ?? -1,
      streamedAgain: s['streamedAgainTotal'] ?? -1,
      cancelled: s['cancelledTotal'] ?? 0,
      ready: s['ready'] ?? 0,
      free: s['freeTileLayers'] ?? 0,
      stalled: s['stalled'] ?? 0,
      dropped: s['droppedTotal'] ?? 0,
      demand: s['demandTiles'] ?? 0,
      deepest: t.bodies['earth']?.deepestLevel ?? -1,
    };
  });

test('the map round trip on the pad: what arrives in the map and on the way back is new ground, and the view that was left is not streamed again', async ({ page, pageLog }) => {
  await openPage(page, '/?scenario=lunar-direct&capture=0&scale=1&governor=off&mute=1', { timeoutMs: 240_000 });
  await assertDiscreteGpu(page);
  await waitIdle(page, 30, 180_000);
  const rest = await read(page);
  expect(rest.streamedAgain, 'the page serves the read-outs of this spec (StreamStats.streamedAgainTotal)').toBeGreaterThanOrEqual(0);

  // Into the map for three seconds and back (the integration spec's round trip).
  await page.evaluate(() => window.__test!.setView!('map'));
  await page.waitForFunction(() => !window.__app!.viewBlending(), undefined, { timeout: 30_000, polling: 'raf' });
  await page.evaluate(() => window.__test!.waitFrames(180));
  const inMap = await read(page);
  await page.evaluate(() => window.__test!.setView!('chase'));
  await page.waitForFunction(() => !window.__app!.viewBlending(), undefined, { timeout: 30_000, polling: 'raf' });
  const back = await read(page);
  await waitIdle(page, 8, 60_000);
  const idle = await read(page);

  const d = (a: Read, b: Read): { uploaded: number; evicted: number; evictedOfView: number; streamedAgain: number; cancelled: number } => ({
    uploaded: b.uploaded - a.uploaded,
    evicted: b.evicted - a.evicted,
    evictedOfView: b.evictedOfView - a.evictedOfView,
    streamedAgain: b.streamedAgain - a.streamedAgain,
    cancelled: b.cancelled - a.cancelled,
  });
  const round = { rest, inTheMap: d(rest, inMap), onTheWayBack: d(inMap, back), afterTheReturn: d(inMap, idle), atTheEnd: idle, deepest: { rest: rest.deepest, inMap: inMap.deepest, firstFrameBack: back.deepest, atTheEnd: idle.deepest } };
  const dir = path.join(process.cwd(), 'out', 'terrain');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'map-round-trip.json'), JSON.stringify({ when: new Date().toISOString(), commit: process.env.FTO_HARNESS_COMMIT?.slice(0, 8) ?? '', ...round }, null, 1));
  const say = (x: { uploaded: number; evicted: number; evictedOfView: number; streamedAgain: number; cancelled: number }): string =>
    `${x.uploaded} uploaded (${x.streamedAgain} of them streamed again), ${x.evicted} evicted (${x.evictedOfView} of them a view had used at some time), ${x.cancelled} cancelled`;
  console.log(
    `[map-round-trip] at rest on the pad: ${rest.ready} tiles ready, ${rest.free} layers free, live demand ${rest.demand}, level ${rest.deepest}, ${rest.uploaded} uploaded and ${rest.evicted} evicted since the page opened (${rest.evictedOfView} of a view's, ${rest.streamedAgain} streamed again). ` +
      `IN THE MAP (180 frames): ${say(round.inTheMap)}; level ${inMap.deepest}. ON THE WAY BACK (the blend): ${say(round.onTheWayBack)}; level ${back.deepest} in the first frame. ` +
      `AFTER THE RETURN, to rest (the blend included): ${say(round.afterTheReturn)}; at the end ${idle.ready} ready, ${idle.free} free, ${idle.stalled} waiting for a layer, ${idle.dropped} given up, level ${idle.deepest}`,
  );

  expect(inMap.deepest, "the vessel's ground keeps its depth under the map camera").toBe(rest.deepest);
  expect(back.deepest, 'the finest level is there in the first frame back').toBe(rest.deepest);
  expect(idle.deepest).toBe(rest.deepest);
  // The line the round trip is about: the view that was left did not have to be streamed a second time.
  expect(round.afterTheReturn.streamedAgain, 'tiles streamed AGAIN after the return (resident before, evicted, uploaded once more)').toBeLessThanOrEqual(8);
  expect(idle.stalled, 'tiles waiting for a layer at the end').toBe(0);
  expect(idle.dropped, 'tiles given up for want of room').toBe(0);
  await expectNoErrors(page, pageLog);
});
