/**
 * A MENU GLIDE WHOSE TARGET CHANGES ON ITS WAY IS FLOWN ON FROM WHERE THE CAMERA IS (builder 6's f6a1aad3, generalised
 * by builder 7 to every change of the target: the craft on the turntable, the pad, the turntable's pose; the lead's
 * item 2 of 2026-12-08). By keyboard on the game's page, as a player goes:
 *
 *   1. on "Choose a craft", the light and the medium pads' turntables seen once (each arrives under its cover), the
 *      camera GLIDES from the Kestrel LF to the Pelican (the same medium pad, another height: another distance), and a
 *      third of the way the focus goes back to the Kestrel LF, so the glide's target changes under it;
 *   2. the glide to the Pelican again, and a third of the way the focus goes on to the Albatross (heavy: ANOTHER PAD,
 *      request app-integration-42, never seen on the page): the stage arrives under the cover, the camera's step to the
 *      other pad taken under the held frame, and the arrival a cross-fade. (On "Choose a pad" the stage is the site:
 *      the focus moving from pad to pad changes no target, as the first flight of this spec found.)
 *
 * Every frame the camera's eye and its forward direction are taken in the frame of the planet (body-fixed: the planet
 * turns and moves under the root frame). THE BOUND, STATED: no frame's step of the eye is more than JUMP_RATIO times
 * the larger of the steps of the frames before and after it (a step of under JUMP_FLOOR_M is no jump), and the same of
 * the forward direction's angle (JUMP_FLOOR_RAD). A target that changed under a glide was a jump of k times the change
 * in one frame (k: how far the glide had come), several times its neighbours' steps beside the pad. With the full picture from
 * the start the steps are those of consecutive frames, whatever their length. On the page as it opens the full picture is made
 * behind the simple one meanwhile and single frames last several times as long: there a step is a jump when the camera was also
 * that many times as fast as in the frames before and after (class gpu-shared):
 *
 *   node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/app/glideRetarget.spec.ts --project=functional
 *
 * Pictures: out/screens/app-integration-1/glide-retarget-*.png (looked at); record out/app-integration-1/glide-retarget.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, saveScreenshot, test } from '../harness';
import { focusCraft, heroSettled, hooks, key, settle } from './menuDriver';

test.setTimeout(12 * 60_000);

const SHOTS = 'app-integration-1';
/** A step of the camera more than this many times the larger of its neighbours' is a jump. */
const JUMP_RATIO = 3;
/** Steps under these are no jump, whatever their neighbours (a camera at rest next to one that moves a hair). */
const JUMP_FLOOR_M = 0.05;
const JUMP_FLOOR_RAD = 0.0005;

interface Sample {
  /** The display's time of the frame, ms. */
  t: number;
  eye: [number, number, number];
  fwd: [number, number, number];
  gliding: boolean;
  subject: string;
  vehicleId: string | null;
  /** The pad the turntable's craft stands on (else the hero's pad). */
  padId: string | null;
  /** The turntable's cover held over this frame (menu.ts `cover`): what is seen is the frame it holds, not this one. */
  covered: boolean;
}

/** Every frame from now on: the camera's eye and forward direction in the frame of the body nearest to it, and the menu's hero. */
async function record(page: Page): Promise<void> {
  await page.evaluate(() => {
    const out: unknown[] = [];
    (window as unknown as { __glidePath: unknown[]; __glideRecording: boolean }).__glidePath = out;
    (window as unknown as { __glideRecording: boolean }).__glideRecording = true;
    type V = { x: number; y: number; z: number };
    type Q = { x: number; y: number; z: number; w: number };
    // v rotated by the inverse of q (unit quaternion): q* v q.
    const rotInv = (q: Q, v: V): V => {
      const x = -q.x, y = -q.y, z = -q.z, w = q.w;
      const tx = 2 * (y * v.z - z * v.y), ty = 2 * (z * v.x - x * v.z), tz = 2 * (x * v.y - y * v.x);
      return { x: v.x + w * tx + (y * tz - z * ty), y: v.y + w * ty + (z * tx - x * tz), z: v.z + w * tz + (x * ty - y * tx) };
    };
    const rot = (q: Q, v: V): V => rotInv({ x: -q.x, y: -q.y, z: -q.z, w: q.w }, v);
    const tick = (t: number): void => {
      if (!(window as unknown as { __glideRecording: boolean }).__glideRecording) return;
      const cam = window.__test!.camera!();
      const snap = window.__test!.state();
      if (!cam || !snap) {
        requestAnimationFrame(tick);
        return;
      }
      let body = snap.bodies[0]!;
      let best = Infinity;
      for (const b of snap.bodies) {
        const d = Math.hypot(cam.positionRoot.x - b.rRoot.x, cam.positionRoot.y - b.rRoot.y, cam.positionRoot.z - b.rRoot.z);
        if (d < best) {
          best = d;
          body = b;
        }
      }
      const rel = { x: cam.positionRoot.x - body.rRoot.x, y: cam.positionRoot.y - body.rRoot.y, z: cam.positionRoot.z - body.rRoot.z };
      const eye = rotInv(body.qFixedToRoot, rel);
      const fwd = rotInv(body.qFixedToRoot, rot(cam.qViewToRoot, { x: 0, y: 0, z: -1 }));
      const h = window.__menu!.hooks() as { hero: { subject: string; gliding: boolean; vehicleId: string | null; padId: string | null }; display: { padId: string } | null; cover: { phase: string } | null; stageFade?: { holding: boolean } | null };
      // (Covered: the menu's cover held AND the stage's overlay holding the kept frame over the canvas - what is seen.)
      out.push({ t, eye: [eye.x, eye.y, eye.z], fwd: [fwd.x, fwd.y, fwd.z], gliding: h.hero.gliding, subject: h.hero.subject, vehicleId: h.hero.vehicleId, padId: h.display?.padId ?? h.hero.padId, covered: h.cover?.phase === 'held' && h.stageFade?.holding === true });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

async function stop(page: Page): Promise<Sample[]> {
  return page.evaluate(() => {
    (window as unknown as { __glideRecording: boolean }).__glideRecording = false;
    return (window as unknown as { __glidePath: Sample[] }).__glidePath;
  });
}

/** Wait until the glide under way has gone `frames` frames, and say whether it was still under way then. */
async function intoGlide(page: Page, frames: number): Promise<boolean> {
  await page.waitForFunction(() => (window.__menu!.hooks() as { hero: { gliding: boolean } }).hero.gliding, undefined, { polling: 'raf', timeout: 30_000 });
  await settle(page, frames);
  return ((await hooks(page)).hero as { gliding: boolean }).gliding;
}

/** The steps of the eye (m) and of the forward direction (rad) between consecutive frames, and the jumps against the stated bound. `uneven`: a long frame may have a long step. */
function judge(samples: Sample[], uneven: boolean): { steps: number[]; turns: number[]; jumps: { frame: number; what: string; step: number; before: number; after: number }[] } {
  const steps: number[] = [];
  const turns: number[] = [];
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1]!;
    const b = samples[i]!;
    steps.push(Math.hypot(b.eye[0] - a.eye[0], b.eye[1] - a.eye[1], b.eye[2] - a.eye[2]));
    const dot = Math.max(-1, Math.min(1, a.fwd[0] * b.fwd[0] + a.fwd[1] * b.fwd[1] + a.fwd[2] * b.fwd[2]));
    turns.push(Math.acos(dot));
  }
  const jumps: { frame: number; what: string; step: number; before: number; after: number }[] = [];
  const speeds = (xs: number[]): number[] => xs.map((x, i) => x / Math.max(samples[i + 1]!.t - samples[i]!.t, 1));
  const scan = (xs: number[], floor: number, what: string): void => {
    const fast = speeds(xs);
    for (let i = 1; i < xs.length - 1; i++) {
      // (A step into or under the cover is not seen: the frame the cover holds is.)
      if (samples[i + 1]!.covered || samples[i]!.covered) continue;
      const s = xs[i]!;
      const near = Math.max(xs[i - 1]!, xs[i + 1]!);
      if (uneven && fast[i]! <= JUMP_RATIO * Math.max(fast[i - 1]!, fast[i + 1]!)) continue;
      if (s > floor && s > JUMP_RATIO * near) jumps.push({ frame: i + 1, what, step: s, before: xs[i - 1]!, after: xs[i + 1]! });
    }
  };
  scan(steps, JUMP_FLOOR_M, 'eye (m)');
  scan(turns, JUMP_FLOOR_RAD, 'forward (rad)');
  return { steps, turns, jumps };
}

for (const { on, query, uneven } of [
  { on: 'the page as it opens', query: '', uneven: true },
  { on: 'the full picture', query: '&graphics=full', uneven: false },
]) test(`a menu glide whose target changes on its way (the craft, the pad) flies on from where the camera is: no frame-to-frame jump, on ${on}`, async ({ page }) => {
  const shot = `glide-retarget${uneven ? '-opens' : ''}`;
  await openPage(page, `/?mute=1${query}`, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await key(page, 'Enter', 'hub/play');
  // The turntables of the light and the medium class are seen whole once (each arrives under its cover, menu.ts
  // `cover`; a craft stands on a pad of its class): the Pathfinder on its light pad, then
  // the Kestrel LF on its medium pad.
  await key(page, 'Enter', 'deploy/vehicle');
  await heroSettled(page);
  await focusCraft(page, 'solstice-kestrel');
  // (The camera goes to a craft a moment after its row has the focus: until then the one before it stands there, settled.)
  await page.waitForFunction(() => (window.__menu!.hooks() as { hero: { vehicleId: string | null } }).hero.vehicleId === 'solstice-kestrel', undefined, { timeout: 30_000 });
  await heroSettled(page);
  const fades0 = ((await page.evaluate(() => (window.__menu!.hooks() as { stageFade?: { fades: number } | null }).stageFade?.fades ?? 0)) as number);

  // 1. THE CRAFT CHANGES, THE PAD STAYS: to the Pelican (medium: the same pad, another height), and a third of the way
  //    into that glide back to the Kestrel LF - the glide's target changes under it.
  await record(page);
  await page.keyboard.press('ArrowDown');
  const craftMid = await intoGlide(page, 30);
  const before = (await hooks(page)) as unknown as { focus: string | null };
  await page.keyboard.press('ArrowUp');
  await settle(page, 2);
  const after = (await hooks(page)) as unknown as { focus: string | null; hero: { vehicleId: string | null; gliding: boolean } };
  console.log(`glide-retarget: the craft changed ${craftMid ? 'while the glide was under way' : 'AFTER THE GLIDE HAD ENDED'}: ${before.focus} -> ${after.focus} (the hero's craft ${after.hero.vehicleId}, gliding ${after.hero.gliding})`);
  await saveScreenshot(page, SHOTS, `${shot}-1-craft-changed-mid-glide`);
  await heroSettled(page);
  await saveScreenshot(page, SHOTS, `${shot}-2-craft-arrived`);

  // 2. THE CRAFT AND THE PAD CHANGE: to the Pelican again, and a third of the way into that glide down to the Albatross
  //    (heavy: another pad, never seen on this page) - its stage arrives under the cover, the camera's step to the other
  //    pad is taken under the held frame and the arrival is a cross-fade.
  await page.keyboard.press('ArrowDown');
  const padMid = await intoGlide(page, 30);
  const padBefore = (await hooks(page)) as unknown as { focus: string | null; display: { padId: string } | null };
  await page.keyboard.press('ArrowDown');
  await settle(page, 2);
  const padAfter = (await hooks(page)) as unknown as { focus: string | null; display: { padId: string } | null; cover: { phase: string } | null };
  console.log(`glide-retarget: the craft and its pad changed ${padMid ? 'while the glide was under way' : 'AFTER THE GLIDE HAD ENDED'}: ${padBefore.focus} on ${padBefore.display?.padId} -> ${padAfter.focus} on ${padAfter.display?.padId} (cover ${padAfter.cover?.phase ?? 'none'})`);
  await saveScreenshot(page, SHOTS, `${shot}-3-pad-changed-mid-glide`);
  await heroSettled(page);
  await saveScreenshot(page, SHOTS, `${shot}-4-pad-arrived`);
  const samples = await stop(page);
  const fades = ((await page.evaluate(() => (window.__menu!.hooks() as { stageFade?: { fades: number } | null }).stageFade?.fades ?? 0)) as number) - fades0;

  const j = judge(samples, uneven);
  const changes = samples.flatMap((s, i) => (i > 0 && (s.vehicleId !== samples[i - 1]!.vehicleId || s.padId !== samples[i - 1]!.padId || s.subject !== samples[i - 1]!.subject) ? [i] : []));
  for (const c of changes) {
    const w = (xs: number[]): string => xs.slice(Math.max(0, c - 4), c + 4).map((x) => x.toFixed(x < 1 ? 3 : 1)).join(' ');
    console.log(`glide-retarget: frame ${c} (${samples[c - 1]!.subject}/${samples[c - 1]!.vehicleId ?? '-'}/${samples[c - 1]!.padId ?? '-'} -> ${samples[c]!.subject}/${samples[c]!.vehicleId ?? '-'}/${samples[c]!.padId ?? '-'}, gliding ${samples[c]!.gliding}): eye steps (m) ${w(j.steps)}; turns (rad) ${w(j.turns)}`);
  }
  console.log(`glide-retarget: ${samples.length} frames, the largest eye step ${Math.max(...j.steps).toFixed(1)} m, the largest turn ${Math.max(...j.turns).toFixed(4)} rad; jumps over the bound (${JUMP_RATIO} x the neighbours'): ${j.jumps.length === 0 ? 'none' : j.jumps.map((x) => `frame ${x.frame} ${x.what} ${x.step.toFixed(3)} between ${x.before.toFixed(3)} and ${x.after.toFixed(3)}`).join('; ')}`);
  const out = path.resolve('out', 'app-integration-1');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, `${shot}.json`), JSON.stringify({ when: new Date().toISOString(), bound: { ratio: JUMP_RATIO, floorM: JUMP_FLOOR_M, floorRad: JUMP_FLOOR_RAD }, craftMid, padMid, changes, jumps: j.jumps, samples }, null, 1));

  const covered = samples.filter((s) => s.covered).length;
  console.log(`glide-retarget: frames under the cover ${covered}; the stage's fades meanwhile ${fades}`);
  expect(craftMid, 'the craft was changed while the glide to the turntable was under way').toBe(true);
  expect(padMid, 'the craft and its pad were changed while the glide was under way').toBe(true);
  // (Three changes recorded: the first key's change comes before the recording's first frame.)
  expect(changes.length, 'the hero changed in the recording (the craft, the pad)').toBeGreaterThanOrEqual(3);
  expect(changes.some((c) => samples[c]!.padId !== samples[c - 1]!.padId), 'the other class stands on another pad').toBe(true);
  expect(covered, 'the stage at the pad never seen arrived under the cover').toBeGreaterThan(0);
  expect(fades, 'and its arrival was a cross-fade').toBeGreaterThan(0);
  expect(j.jumps, 'no frame-to-frame jump of the camera over the stated bound in any frame that is seen').toEqual([]);
  await expectNoErrors(page);
});
