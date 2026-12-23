/**
 * "CHOOSE A CRAFT" ON A COLD PAGE: HOW LONG UNTIL THE TURNTABLE'S CRAFT IS DRAWN, WHAT THE WAIT IS MADE OF, AND THAT ITS
 * ARRIVAL IS A CROSS-FADE OF THE STAGE (the lead's decision "a screen never offers what is
 * not there"). By keyboard from the title as a player goes (the key pressed as soon as it is offered), at 2560 x 1440:
 *
 *   - the seconds from "Choose a craft" on the page (the shell's state) to the stage drawing the craft (the host's
 *     `heroShown`, as the shell reads it), with the moments between: the craft's ground in (the turntable has a pose:
 *     the stage leaves the planet), the craft's models drawn;
 *   - what crossed the link meanwhile, by kind (the packs by name, tiles, the craft's maps, the rest);
 *   - pictures: the screen's first frame, during the wait (the shell's ARRIVING line, no TAKE APART / TURN / ZOOM), the
 *     cross-fade held at its middle (the page's own animation paused for the picture), and after the arrival;
 *   - THE CROSS-FADE: a fade begun in the frame the stage changed (`stageFade.fades`), the kept frame a picture (its
 *     mean luma), and no frame of the wait drawn with the craft's keys offered;
 *   - then THE SECOND VISIT (the page reloaded in the same browser: its cache and its pack cache warm), the same
 *     seconds without pictures;
 *   - (builder 7) THE ARRIVAL UNDER COVER (menu.ts `cover`): what it waited for and when (the craft's parts, maps not
 *     on screen, the ground of the view, the exposure), the pack reader's megabytes meanwhile (a worker's: not in the
 *     page's network events), when each row of the page's table was asked for, and a picture of what the cover hides.
 *
 * `HERO_CRAFT=<vehicle id>`: the craft is chosen by name on "Choose a craft" (menuDriver.ts `focusCraft`) and the
 * seconds run from that move; without it, the craft the list opens on. `HERO_LINK_MBIT` (default 50) puts the cold
 * start's link in front of the page; `HERO_QUERY` adds switches (`packcache=0` on the production page).
 *
 *   STACK_NAME=fto-app-integration-1 STACK_BOOT_PACK=<pack> npm run stack -- --page=build -- node tools/dev/heavy.mjs --class=gpu-quiet -- npx playwright test tests/browser/app/heroArrival.perf.spec.ts --project=perf
 *
 * Record: out/app-integration-1/hero-arrival-<production|dev>[-<HERO_RUN>].json. Nothing is asserted on a time; the
 * line asserted is the lead's: no key of the craft offered while it is not drawn, and the arrival a cross-fade.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { CDPSession, Page } from '@playwright/test';
import { assertDiscreteGpu, expect, openPage, saveScreenshot, test, withGpuLock } from '../harness';
import { focusCraft, hooks, key, waitState } from './menuDriver';

test.use({ viewport: { width: 2560, height: 1440 }, deviceScaleFactor: 1 });
test.setTimeout(20 * 60_000);

const PRODUCTION = !!process.env.STACK_URL;
const CRAFT = process.env.HERO_CRAFT ?? '';
const RUN = (process.env.HERO_RUN ?? '').replace(/[^A-Za-z0-9]+/g, '-');
const LINK_MBIT = Number(process.env.HERO_LINK_MBIT ?? 50);
const SHOTS = 'app-integration-1';
const shot = (what: string): string => `hero-arrival${RUN ? `-${RUN}` : ''}-${PRODUCTION ? 'production' : 'dev'}-${what}`;

interface Stage {
  subject: string;
  vehicleId: string | null;
  arriving: { unit: string; done: number; total: number | null } | null;
}

/** A watcher in the page, every frame: the moments the stage left the planet and drew the craft, the frames whose screen offered the craft's keys while the craft was not drawn, and the fades. */
async function watchStage(page: Page, craft: string): Promise<void> {
  await page.evaluate((c) => {
    const w = { from: performance.now(), groundAt: null as number | null, drawnAt: null as number | null, keysWhileNotDrawn: 0, frames: 0, fadesAtStart: 0, fadeAt: null as number | null, lastArriving: null as unknown };
    (window as unknown as { __heroWatch: typeof w }).__heroWatch = w;
    const h0 = window.__menu!.hooks() as { stageFade?: { fades: number } | null };
    w.fadesAtStart = h0.stageFade?.fades ?? 0;
    // (The shell writes its labels in mixed case and shows them in capitals by its style: the words are matched as written.)
    const keysOffered = (): boolean => [...document.querySelectorAll('[data-shell] *')].some((e) => e.children.length === 0 && /take apart|put together/i.test(e.textContent ?? '') && (e as HTMLElement).offsetParent !== null);
    const tick = (): void => {
      const h = window.__menu!.hooks() as { heroShown: { subject: string; vehicleId: string | null; arriving: unknown }; stageFade?: { fades: number } | null };
      w.frames++;
      const now = performance.now();
      if (w.groundAt === null && h.heroShown.subject === 'turntable') w.groundAt = now;
      if (w.drawnAt === null && h.heroShown.vehicleId === c) w.drawnAt = now;
      if (w.fadeAt === null && (h.stageFade?.fades ?? 0) > w.fadesAtStart) w.fadeAt = now;
      if (h.heroShown.vehicleId !== c && keysOffered()) w.keysWhileNotDrawn++;
      if (h.heroShown.arriving) w.lastArriving = h.heroShown.arriving;
      if (w.drawnAt === null || now - w.drawnAt < 1000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, craft);
}

/** What crossed the link, by kind: the packs by file, tiles, the models' maps, the rest. */
function byKind(done: { t: number; bytes: number; path: string }[], from: number, to: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const d of done) {
    if (d.t < from || d.t > to) continue;
    const kind = d.path.startsWith('/packs/') || /\.pack$/.test(d.path) ? `pack ${path.basename(d.path)}` : d.path.includes('/tiles/') ? 'tiles' : d.path.startsWith('/assets/vehicle/') ? 'the craft and pads\' maps' : d.path.startsWith('/assets/') ? `assets/${d.path.split('/')[2] ?? ''}` : d.path.startsWith('/defs/') ? 'definitions' : `other: /${d.path.split('/')[1] ?? ''}/${d.path.split('/')[2] ?? ''}`;
    out[kind] = (out[kind] ?? 0) + d.bytes;
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, Number((v / 1e6).toFixed(2))]));
}

async function linkLog(page: Page): Promise<{ cdp: CDPSession; done: { t: number; bytes: number; path: string }[] }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  if (LINK_MBIT > 0) await cdp.send('Network.emulateNetworkConditions', { offline: false, downloadThroughput: ((LINK_MBIT * 1e6) / 8) | 0, uploadThroughput: ((LINK_MBIT * 1e6) / 8) | 0, latency: 20 });
  const urls = new Map<string, string>();
  const done: { t: number; bytes: number; path: string }[] = [];
  cdp.on('Network.requestWillBeSent', (e) => urls.set(e.requestId, e.request.url));
  cdp.on('Network.loadingFinished', (e) => {
    const url = urls.get(e.requestId);
    if (url === undefined || url.startsWith('data:') || url.startsWith('blob:')) return;
    done.push({ t: Date.now(), bytes: e.encodedDataLength, path: new URL(url).pathname });
  });
  return { cdp, done };
}

/** One visit: from the title to the craft drawn on "Choose a craft". `pictures`: the four of the cold visit. */
async function visit(page: Page, done: { t: number; bytes: number; path: string }[], pictures: boolean, label: string): Promise<Record<string, unknown>> {
  await key(page, 'Enter', 'hub/play');
  await key(page, 'Enter');
  // (A page with a game server asks a new player for a callsign first.)
  const callsign = page.locator('[data-focus="callsign-confirm"]:visible');
  await expect.poll(async () => (await hooks(page)).state === 'deploy/vehicle' || (await callsign.count()) > 0, { timeout: 30_000 }).toBe(true);
  if ((await hooks(page)).state !== 'deploy/vehicle') await callsign.click();
  await waitState(page, 'deploy/vehicle', 30_000);
  const shownWall = Date.now();
  const shownAt = await page.evaluate(() => performance.now());
  if (CRAFT) await focusCraft(page, CRAFT);
  const craft = CRAFT || ((await hooks(page)).focus ?? '').replace(/^vehicle-/, '');
  const askedWall = Date.now();
  const askedAt = await page.evaluate(() => performance.now());
  await watchStage(page, craft);
  const first = (await page.evaluate(() => (window.__menu!.hooks() as { heroShown: Stage }).heroShown)) as Stage;
  console.log(`hero (${label}): "Choose a craft" on the page; the craft asked ${craft}; the stage draws ${JSON.stringify(first)}`);
  if (pictures) await saveScreenshot(page, SHOTS, shot(`${label}-1-first-frame`));
  let waitPicture = false;
  let fadePicture = false;
  // What the reader (a worker: no network event of the page shows its bytes) had received when the screen opened.
  // (Asked of the reader now: `__delivery().packs` states its counters as the page last heard them.)
  const readerMB = (): Promise<number> => page.evaluate(async () => Object.values((await window.__deliveryRead?.())?.bytesReceived ?? {}).reduce((a, b) => a + b, 0) / 1e6);
  const readerAtShown = await readerMB();
  // (The turntable's arrival under cover, menu.ts `cover`: what it waited for, each reason with the second it was first and last seen.)
  const waits = new Map<string, [number, number]>();
  // A line a second of the wait: the cover's reasons with their counts, and the terrain's stream (queued, loading,
  // uploading, stalled, given up, the factor on K).
  const timeline: string[] = [];
  let nextLine = 0;
  // The wait: the stage's line and no keys (a picture while it lasts), then the cross-fade held at its middle.
  for (let i = 0; i < 1200; i++) {
    const s = await page.evaluate(() => ({ w: (window as unknown as { __heroWatch: { drawnAt: number | null; fadeAt: number | null } }).__heroWatch, fading: ((window.__menu!.hooks() as { stageFade?: { fading: boolean } | null }).stageFade?.fading ?? false), cover: (window.__menu!.hooks() as { cover?: { phase: string; waiting: string[] } | null }).cover ?? null, now: performance.now() }));
    const at = Number(((s.now - askedAt) / 1000).toFixed(2));
    for (const why of s.cover ? [`cover ${s.cover.phase}`, ...s.cover.waiting.map((x) => x.replace(/\(.*\)/, '').trim())] : []) {
      const seen = waits.get(why);
      if (seen) seen[1] = at;
      else waits.set(why, [at, at]);
    }
    if (s.cover && at >= nextLine) {
      nextLine = Math.floor(at) + 1;
      const st = await page.evaluate(() => (window as unknown as { __app?: { terrainStats?: () => { stream: Record<string, number> } } }).__app?.terrainStats?.().stream ?? null);
      const pick = st ? ['queued', 'loading', 'uploading', 'stalled', 'droppedTotal', 'lodScale'].map((k) => `${k} ${st[k] ?? '-'}`).join(', ') : 'no stream stats';
      timeline.push(`${at.toFixed(1)} s: ${s.cover.waiting.join('; ') || 'nothing'} | ${pick}`);
    }
    if (pictures && !waitPicture && s.w.drawnAt === null && i >= 8) {
      waitPicture = true;
      await saveScreenshot(page, SHOTS, shot(`${label}-2-waiting`));
      // What the cover hides at that moment (the stage arriving at the turntable), the held frame taken away for the picture alone.
      if (s.cover?.phase === 'held') {
        await page.evaluate(() => ((document.querySelector('canvas[data-stage-fade]') as HTMLCanvasElement).style.visibility = 'hidden'));
        await saveScreenshot(page, SHOTS, shot(`${label}-2b-under-the-cover`));
        await page.evaluate(() => ((document.querySelector('canvas[data-stage-fade]') as HTMLCanvasElement).style.visibility = 'visible'));
      }
    }
    if (pictures && s.fading && !fadePicture) {
      fadePicture = true;
      // The fade's own animation paused at its middle for the picture, then let run on.
      const luma = await page.evaluate(() => {
        const overlay = document.querySelector('canvas[data-stage-fade]') as HTMLCanvasElement | null;
        for (const a of overlay?.getAnimations() ?? []) {
          a.pause();
          a.currentTime = 165;
        }
        if (!overlay) return null;
        const probe = document.createElement('canvas');
        probe.width = 32;
        probe.height = 18;
        const p = probe.getContext('2d', { willReadFrequently: true })!;
        p.drawImage(overlay, 0, 0, 32, 18);
        const d = p.getImageData(0, 0, 32, 18).data;
        let sum = 0;
        for (let k = 0; k < d.length; k += 4) sum += 0.2126 * d[k]! + 0.7152 * d[k + 1]! + 0.0722 * d[k + 2]!;
        return sum / (d.length / 4);
      });
      console.log(`hero (${label}): THE CROSS-FADE held at its middle for the picture; the kept frame's mean luma ${luma === null ? 'no overlay' : luma.toFixed(1)}`);
      await saveScreenshot(page, SHOTS, shot(`${label}-3-cross-fade`));
      await page.evaluate(() => {
        for (const a of (document.querySelector('canvas[data-stage-fade]') as HTMLCanvasElement | null)?.getAnimations() ?? []) a.play();
      });
    }
    if (s.w.drawnAt !== null) break;
    await page.waitForTimeout(50);
  }
  await page.waitForFunction(() => {
    const w = (window as unknown as { __heroWatch: { drawnAt: number | null } }).__heroWatch;
    return w.drawnAt !== null && performance.now() - w.drawnAt > 1000;
  }, undefined, { timeout: 120_000 });
  const w = await page.evaluate(() => (window as unknown as { __heroWatch: { from: number; groundAt: number | null; drawnAt: number | null; keysWhileNotDrawn: number; frames: number; fadeAt: number | null; lastArriving: unknown } }).__heroWatch);
  const fade = await page.evaluate(() => (window.__menu!.hooks() as { stageFade?: unknown }).stageFade ?? null);
  const readerAtDrawn = await readerMB();
  // What the page's table asked for meanwhile, on the same clock.
  const table = await page.evaluate(() => window.__app!.arrivals());
  if (pictures) await saveScreenshot(page, SHOTS, shot(`${label}-4-arrived`));
  const s = (x: number | null): number | null => (x === null ? null : Number(((x - askedAt) / 1000).toFixed(2)));
  const drawnWall = askedWall + (w.drawnAt! - askedAt);
  const row = {
    label,
    craft,
    shownToAskedS: Number(((askedAt - shownAt) / 1000).toFixed(2)),
    groundS: s(w.groundAt),
    drawnS: s(w.drawnAt),
    fadeS: s(w.fadeAt),
    keysWhileNotDrawn: w.keysWhileNotDrawn,
    frames: w.frames,
    lastArriving: w.lastArriving,
    stageFade: fade,
    linkMB: byKind(done, shownWall, drawnWall),
    readerMB: Number((readerAtDrawn - readerAtShown).toFixed(2)),
    coverWaits: Object.fromEntries(waits),
    arrivals: table.filter((r) => r.askedAt !== null).map((r) => ({ what: r.what, askedS: s(r.askedAt), inS: s(r.inAt) })),
  };
  console.log(`hero (${label}): THE CRAFT DRAWN ${row.drawnS} s after it was asked (its ground in at ${row.groundS} s: the stage left the planet; the fade begun at ${row.fadeS} s); frames of the wait with the craft's keys offered: ${row.keysWhileNotDrawn}; the link meanwhile (MB): ${JSON.stringify(row.linkMB)}, the pack reader's ${row.readerMB} MB; the stage's fades ${JSON.stringify(fade)}`);
  console.log(`hero (${label}): the cover waited for (s, first and last seen) ${JSON.stringify(row.coverWaits)}; the page's table: ${JSON.stringify(row.arrivals)}`);
  for (const line of timeline) console.log(`hero (${label}) under cover at ${line}`);
  return row;
}

test('"Choose a craft" on a cold page and a warm one: the seconds to the turntable\'s craft, what the wait is made of, the cross-fade', async ({ page }) => {
  const { done } = await linkLog(page);
  const extra = process.env.HERO_QUERY ?? '';
  const url = `/?mute=1&scale=1&governor=off${extra ? `&${extra}` : ''}`;
  const rows: Record<string, unknown>[] = [];
  await withGpuLock(async () => {
    await openPage(page, url, { timeoutMs: 600_000 });
    await assertDiscreteGpu(page);
    rows.push(await visit(page, done, true, 'cold'));
    // THE SECOND VISIT: the page reloaded in the same browser (its HTTP cache and its pack cache warm).
    await page.reload();
    await page.waitForFunction(() => (window.__menu?.hooks() as { state?: string } | undefined)?.state === 'title' && (window as unknown as { __boot?: () => { active?: boolean } }).__boot?.().active === false, undefined, { timeout: 600_000, polling: 250 });
    await waitState(page, 'title', 60_000);
    rows.push(await visit(page, done, false, 'warm'));
  });
  const out = path.resolve('out', 'app-integration-1');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, `hero-arrival-${PRODUCTION ? 'production' : 'dev'}${RUN ? `-${RUN}` : ''}.json`), JSON.stringify({ when: new Date().toISOString(), page: PRODUCTION ? `the local stack (production build), ${process.env.STACK_COMMIT ?? 'its header names the commit'}` : 'the dev server (a snapshot of HEAD)', link: LINK_MBIT > 0 ? `${LINK_MBIT} Mbit/s, 20 ms` : 'the local link', url, rows }, null, 2));
  for (const r of rows) {
    expect.soft(r['keysWhileNotDrawn'], `${String(r['label'])}: no frame offers the craft's keys while the craft is not drawn`).toBe(0);
  }
  const cold = rows[0]!;
  if (cold['groundS'] !== null && Number(cold['groundS']) > 0.05) expect.soft((cold['stageFade'] as { fades: number } | null)?.fades ?? 0, 'the craft\'s arrival is a cross-fade of the stage').toBeGreaterThan(0);
});
