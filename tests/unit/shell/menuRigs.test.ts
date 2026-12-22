/**
 * The menu's camera paths (src/camera/menuRigs.ts): the transit starts at the eye and ends at the chase pose over
 * the pad, its altitude falls monotonically in log space, the hold sits at the hold altitude, the exposure hint
 * reaches the pad's exposure at the end, and the menu eye stands over the day side of the dawn line with the limb and
 * the line where the framing puts them.
 */
import { describe, expect, it } from 'vitest';
import { belowHoldExposure, holdPointFixed, holdProgress, MENU_EXPOSURE, MENU_ORBIT, menuEye, menuExposureHint, menuFraming, padFrameFixed, TRANSIT_DARK_PACE, TRANSIT_S, transitExposure, transitMayWait, transitPace, TRANSIT_TURN_IN_S, transitPathLength, transitSample, transitTurnIn, turntableDrifts, type TransitPlan } from '@/camera/menuRigs';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';

const R = 6_371_000;
const plan: TransitPlan = {
  radius: R,
  padLatDeg: 19,
  padLonDeg: -155.6,
  padHeight: 21.6,
  startFixed: v3.scale(latLonToDir(-5 * DEG, -120 * DEG), R + 800_000),
  endOffsetEnu: v3.new(-60, -160, 60),
  holdAltitude: 3000,
  startEv: 13,
  padEv: 5,
  duration: 10,
};

describe('the transit path', () => {
  it('starts at the eye, ends at the chase pose over the pad, and falls monotonically', () => {
    const a = transitSample(plan, 0);
    expect(v3.len(v3.sub(a.positionFixed, plan.startFixed))).toBeLessThan(1);
    const end = transitSample(plan, 1);
    const pad = v3.scale(latLonToDir(plan.padLatDeg * DEG, plan.padLonDeg * DEG), R + plan.padHeight);
    expect(end.altitude).toBeCloseTo(plan.endOffsetEnu.z, 3);
    expect(v3.len(v3.sub(end.positionFixed, pad))).toBeLessThan(v3.len(plan.endOffsetEnu) * 1.05);
    let prev = Infinity;
    for (let i = 0; i <= 200; i++) {
      const s = transitSample(plan, i / 200);
      expect(s.altitude).toBeLessThanOrEqual(prev + 1e-6);
      prev = s.altitude;
    }
  });

  it('holds at the hold altitude and drifts about the pad without changing its height', () => {
    const u = holdProgress(plan);
    const s = transitSample(plan, u);
    expect(s.altitude / plan.holdAltitude).toBeCloseTo(1, 3);
    const turned = transitSample(plan, u, 30 * DEG);
    expect(turned.altitude).toBeCloseTo(s.altitude, 6);
    expect(v3.len(v3.sub(turned.positionFixed, s.positionFixed))).toBeGreaterThan(0);
  });

  it('waits at its hold for ground that never comes only until it can still be on the pad ten seconds after Launch', () => {
    for (const duration of [4.5, 7, TRANSIT_S]) {
      const dive = { ...plan, duration };
      const down = (1 - holdProgress(dive)) * duration;
      // The time to the hold at the dive's own pace, then a wait in vain, frame by frame.
      let elapsed = duration - down;
      while (transitMayWait(dive, elapsed)) elapsed += 1 / 60;
      expect(elapsed + down).toBeLessThan(10);
      expect(elapsed + down).toBeGreaterThanOrEqual(TRANSIT_S - 1e-9);
    }
  });

  it('bounds a frame step by the path length between its two points, and a step off the path exceeds it', () => {
    const hold = holdProgress(plan);
    for (const [u0, u1, a0, a1] of [
      [0, 0.002, 0, 0],
      [0.4, 0.401, 0, 0],
      [hold, hold, 0, 0.01],
      [0.999, 1, 0, 0],
    ] as const) {
      const step = v3.len(v3.sub(transitSample(plan, u1, a1).positionFixed, transitSample(plan, u0, a0).positionFixed));
      const bound = transitPathLength(plan, u0, a0, u1, a1);
      expect(step).toBeLessThanOrEqual(bound + 1e-6);
      // The chord and the arc of a short step agree to well under a per cent: the bound is tight, not a licence.
      if (step > 1e-3) expect(bound / step).toBeLessThan(1.01);
    }
    // A cut to another pose (a jump of 50 m at the end) is outside the bound of the step it was made in.
    const end = transitSample(plan, 1).positionFixed;
    const jumped = v3.add(end, v3.new(50, 0, 0));
    expect(v3.len(v3.sub(jumped, transitSample(plan, 0.9999).positionFixed))).toBeGreaterThan(transitPathLength(plan, 0.9999, 0, 1, 0) + 1);
  });

});

describe('what the menu asks of the exposure (RENDER_API 19.4; the values are chosen by looking)', () => {
  const X = MENU_EXPOSURE;
  const dive = { startEv: X.earthEv, padEv: 15, startAltitude: 800_000 };

  it('by day the dive takes on the sunlit prior at once and follows the meter as soon as it reads the sunlit ground', () => {
    // Over the night side the meter reads a long exposure: following it is what left the globe white.
    expect(transitExposure(dive, 700_000, false, -2.6).targetEv100).toBe(15);
    expect(transitExposure(dive, 200_000, false, 11.9).targetEv100).toBe(15);
    // The sunlit ground is in view: the meter leads.
    expect(transitExposure(dive, 14_000, false, 14.6).targetEv100).toBe(14.6);
    expect(transitExposure(dive, 3_000, false, 15.4).targetEv100).toBe(15.4);
    // Fast enough to cross ten stops inside two seconds of a ten-second dive.
    expect(transitExposure(dive, 700_000, false, -2.6).rateEvPerS).toBeGreaterThanOrEqual(5);
  });

  it('by night the dive is exposed as the night screens are, never by a meter that sees a black sea', () => {
    const at = (altitude: number): number => transitExposure(dive, altitude, true, -6).targetEv100;
    expect(at(800_000)).toBeCloseTo(X.earthEv, 6);
    expect(at(150_000)).toBeCloseTo(X.siteNightEv, 6);
    expect(at(3_000)).toBeCloseTo(X.padNightEv, 6);
    expect(at(400)).toBeCloseTo(X.padNightEv, 6);
    // Between the two it moves one way only.
    let last = at(150_000);
    for (let h = 140_000; h >= 3_000; h -= 1_000) {
      expect(at(h)).toBeGreaterThanOrEqual(last - 1e-9);
      last = at(h);
    }
    // A dive that begins low (from the briefing's view of the pad) begins on the pad's exposure.
    expect(transitExposure({ startEv: X.padNightEv, padEv: 5, startAltitude: 135 }, 135, true, -6).targetEv100).toBeCloseTo(X.padNightEv, 6);
    // Below the hold the meter leads to the hand-over, and by night never to a longer exposure than the floodlit pad's.
    expect(belowHoldExposure(11.4, true)).toBe(11.4);
    expect(belowHoldExposure(-6, true)).toBe(X.padNightEv);
    expect(belowHoldExposure(14.6, false)).toBe(14.6);
  });

  it('the dive hurries through the stretch where nothing of its goal is in the picture, by day and by night', () => {
    const plan = { padEv: 15 };
    // By day: dark while the meter still reads the night side under the menu orbit; its own speed once the sunlit side is in the frame.
    expect(transitPace(plan, false, false, -3)).toBe(TRANSIT_DARK_PACE);
    expect(transitPace(plan, false, false, 15 - X.dayFollowEv - 0.01)).toBe(TRANSIT_DARK_PACE);
    expect(transitPace(plan, false, false, 15 - X.dayFollowEv)).toBe(1);
    expect(transitPace(plan, false, true, 14.6)).toBe(1);
    // A pad at dawn reads far under its sunlit prior: once it is in the frame the dive is not hurried.
    expect(transitPace(plan, false, true, 9)).toBe(1);
    // By night the meter never reads the goal (a dark sea): the pad in the frame decides.
    expect(transitPace(plan, true, false, -6)).toBe(TRANSIT_DARK_PACE);
    expect(transitPace(plan, true, false, 14)).toBe(TRANSIT_DARK_PACE);
    expect(transitPace(plan, true, true, -6)).toBe(1);
    expect(TRANSIT_DARK_PACE).toBeGreaterThan(1);
  });

  it('a screen asks for an exposure only where the meter cannot know the subject', () => {
    expect(menuExposureHint({ subject: 'earth', exploded: false }, false, 0.7)).toEqual({ targetEv100: X.earthEv, rateEvPerS: X.rateEvPerS });
    expect(menuExposureHint({ subject: 'site', exploded: false }, false, 15)).toBeNull();
    expect(menuExposureHint({ subject: 'site', exploded: false }, true, -6)?.targetEv100).toBe(X.siteNightEv);
    expect(menuExposureHint({ subject: 'pad', exploded: false }, false, 15)).toBeNull();
    expect(menuExposureHint({ subject: 'pad', exploded: false }, true, -6)?.targetEv100).toBe(X.padNightEv);
    // The craft whole on its floodlit pad is the meter's; its stages lifted above the floodlights are not.
    expect(menuExposureHint({ subject: 'turntable', exploded: false }, true, 11.4)).toBeNull();
    expect(menuExposureHint({ subject: 'turntable', exploded: true }, true, 11.4)?.targetEv100).toBeCloseTo(11.4 + X.stagesNightBiasEv, 6);
    expect(menuExposureHint({ subject: 'turntable', exploded: true }, false, 15)).toBeNull();
    // The flight is never the menu's to expose: with the menu closed, or open over a flight, nothing is asked.
    expect(menuExposureHint({ subject: 'flight', exploded: false }, true, 3)).toBeNull();
    expect(menuExposureHint({ subject: 'flight', exploded: false }, true, 3, X, true)).toBeNull();
  });

  it('while the camera arrives at a hero the exposure is led there fast; a sunlit hero is the meter own again once it has', () => {
    // From the hub's dark orbit to the craft at noon: ten stops. The meter's own stop-down would take six seconds
    // over the last three; the menu leads the exposure to the meter's reading at the dive's rate instead.
    expect(menuExposureHint({ subject: 'turntable', exploded: false }, false, 14.6, X, true)).toEqual({ targetEv100: 14.6, rateEvPerS: X.transitRateEvPerS });
    expect(menuExposureHint({ subject: 'site', exploded: false }, false, 15.1, X, true)).toEqual({ targetEv100: 15.1, rateEvPerS: X.transitRateEvPerS });
    expect(menuExposureHint({ subject: 'pad', exploded: false }, false, 14.9, X, true)).toEqual({ targetEv100: 14.9, rateEvPerS: X.transitRateEvPerS });
    // Arrived: nothing is asked of a sunlit scene.
    expect(menuExposureHint({ subject: 'turntable', exploded: false }, false, 14.6, X, false)).toBeNull();
    // What a screen asks for by itself is taken on as fast while arriving.
    expect(menuExposureHint({ subject: 'earth', exploded: false }, false, 0.7, X, true)).toEqual({ targetEv100: X.earthEv, rateEvPerS: X.transitRateEvPerS });
    expect(menuExposureHint({ subject: 'pad', exploded: false }, true, -6, X, true)).toEqual({ targetEv100: X.padNightEv, rateEvPerS: X.transitRateEvPerS });
    expect(X.transitRateEvPerS).toBeGreaterThan(X.rateEvPerS);
  });
});

describe('the hero path (a hold from which the pad is in view; lead decision 5 of the fix round)', () => {
  const hero: TransitPlan = { ...plan, endOffsetEnu: v3.new(-50, -130, 45), holdAltitude: 800, holdRadius: 2600, endLookHeight: 55 };
  const pad = padFrameFixed(R, hero.padLatDeg, hero.padLonDeg, hero.padHeight);
  const horizontal = (p: { x: number; y: number; z: number }): number => v3.len(v3.reject(v3.sub(p, pad.position), pad.u));

  it('is over the pad by 30 km: never a view of the pad sideways through the cloud from far away', () => {
    for (let i = 0; i <= 400; i++) {
      const s = transitSample(hero, i / 400);
      // Below 30 km the camera is within a few kilometres of the pad on the ground; the first path was hundreds away at its hold.
      if (s.altitude <= 30_000) expect(horizontal(s.positionFixed), `at ${Math.round(s.altitude)} m`).toBeLessThan(hero.holdRadius! * 1.05 + 1);
    }
    const first = transitSample(plan, holdProgress(plan));
    expect(horizontal(first.positionFixed)).toBeGreaterThan(100_000);
  });

  it('holds a few kilometres out with the pad below the horizon line of sight, and drifts about it at that radius', () => {
    const u = holdProgress(hero);
    const s = transitSample(hero, u);
    expect(s.altitude / hero.holdAltitude).toBeCloseTo(1, 2);
    expect(horizontal(s.positionFixed) / hero.holdRadius!).toBeCloseTo(1, 2);
    expect(v3.len(v3.sub(s.positionFixed, holdPointFixed(hero)))).toBeLessThan(30);
    // The line of sight to the pad dips under the horizontal: the pad is seen from above, at about 17 degrees.
    const toPad = v3.normalize(v3.sub(pad.position, s.positionFixed));
    const dip = Math.asin(-v3.dot(toPad, pad.u)) / DEG;
    expect(dip).toBeGreaterThan(10);
    expect(dip).toBeLessThan(30);
    const turned = transitSample(hero, u, 40 * DEG);
    expect(horizontal(turned.positionFixed) / hero.holdRadius!).toBeCloseTo(1, 2);
    expect(v3.len(v3.sub(turned.positionFixed, s.positionFixed))).toBeGreaterThan(1000);
    expect(v3.len(v3.sub(turned.positionFixed, holdPointFixed(hero, 40 * DEG)))).toBeLessThan(30);
  });

  it('a path that starts at the hold (the briefing\'s view of the pad) begins where the camera stands, holds there and drifts', () => {
    const low: TransitPlan = { ...hero, startFixed: holdPointFixed(hero) };
    // The hold is at the very start (the start stands half a metre above the hold altitude: the globe curves away).
    const u0 = holdProgress(low);
    expect(u0).toBeLessThan(0.05);
    const a = transitSample(low, 0);
    expect(v3.len(v3.sub(a.positionFixed, low.startFixed))).toBeLessThan(1);
    expect(v3.len(v3.sub(transitSample(low, u0).positionFixed, low.startFixed))).toBeLessThan(5);
    // Held there the drift moves it: a hold is never a stall.
    const drift = transitSample(low, u0, 0.5 * DEG);
    expect(v3.len(v3.sub(drift.positionFixed, transitSample(low, u0).positionFixed))).toBeGreaterThan(10);
    // Released, it comes down to the end pose with no jump: every step is bounded by the path's own length.
    let prev = a.positionFixed;
    for (let i = 1; i <= 300; i++) {
      const s = transitSample(low, i / 300);
      expect(v3.len(v3.sub(s.positionFixed, prev))).toBeLessThanOrEqual(transitPathLength(low, (i - 1) / 300, 0, i / 300, 0) + 1e-6);
      expect(v3.len(v3.sub(s.positionFixed, prev))).toBeLessThan(60);
      prev = s.positionFixed;
    }
    const end = transitSample(low, 1);
    expect(end.altitude).toBeCloseTo(hero.endOffsetEnu.z, 3);
    expect(horizontal(end.positionFixed)).toBeCloseTo(Math.hypot(hero.endOffsetEnu.x, hero.endOffsetEnu.y), 0);
    // It arrives looking at the middle of the stack.
    expect(v3.dot(v3.sub(end.targetFixed, pad.position), pad.u)).toBeCloseTo(hero.endLookHeight!, 3);
  });
});

describe('the dive turns in (the cut to the path showed an unloaded quarter of the globe: one frame of 600 ms)', () => {
  it('the view turns onto the path over the first seconds, eased at both ends, and is the path own from then on', () => {
    expect(transitTurnIn(0)).toBe(0);
    expect(transitTurnIn(TRANSIT_TURN_IN_S)).toBe(1);
    expect(transitTurnIn(TRANSIT_TURN_IN_S * 3)).toBe(1);
    expect(transitTurnIn(TRANSIT_TURN_IN_S / 2)).toBeCloseTo(0.5, 6);
    // No frame turns the view by more than a small share of the whole turn (at 60 frames a second: under 2 %).
    let last = 0;
    for (let t = 1 / 60; t <= TRANSIT_TURN_IN_S; t += 1 / 60) {
      const k = transitTurnIn(t);
      expect(k).toBeGreaterThanOrEqual(last);
      expect(k - last).toBeLessThan(0.02);
      last = k;
    }
    // Slow at both ends: the first and the last frame turn it least.
    expect(transitTurnIn(1 / 60)).toBeLessThan(0.0001);
    expect(1 - transitTurnIn(TRANSIT_TURN_IN_S - 1 / 60)).toBeLessThan(0.0001);
  });
});

describe('the turntable (review 2, N-A)', () => {
  it('turns by itself by day only: by night it stands unless the player turns it, and less motion stops it at any hour', () => {
    expect(turntableDrifts(false, false)).toBe(true);
    expect(turntableDrifts(true, false)).toBe(false);
    expect(turntableDrifts(false, true)).toBe(false);
    expect(turntableDrifts(true, true)).toBe(false);
  });
});

describe('the menu eye', () => {
  const spin = v3.new(0, 0, 7.29e-5);
  const opts = { altitude: MENU_ORBIT.altitude, dayDeg: MENU_ORBIT.dayDeg, alongDeg: MENU_ORBIT.alongDeg, rateDegPerS: MENU_ORBIT.rateDegPerS, t: 0, drift: false };
  /** Where a ROOT direction from the eye stands in the picture: the tangents of its angles right of and above the view axis. */
  const inPicture = (eye: ReturnType<typeof menuEye>, dir: ReturnType<typeof v3.new>): { x: number; y: number; ahead: boolean } => {
    const v = quat.rotateInv(eye.qViewToRoot, dir);
    return { x: v.x / -v.z, y: v.y / -v.z, ahead: v.z < 0 };
  };
  /** The point of the limb where the dawn line meets it, ahead of the eye (the one of the two that the eye heads for). */
  const dawnOnLimb = (eye: ReturnType<typeof menuEye>, sun: ReturnType<typeof v3.new>): ReturnType<typeof v3.new> => {
    const r = v3.len(eye.positionRoot);
    const up = v3.normalize(eye.positionRoot);
    // The horizon is the circle of the sphere's points p with p . up = R^2 / r; on the dawn line p . sun = 0.
    const centre = v3.scale(up, (R * R) / r);
    const rho = R * Math.sqrt(1 - (R / r) ** 2);
    const a = v3.normalize(v3.reject(sun, up));
    const b = v3.cross(up, a);
    const s = -v3.dot(centre, sun) / (rho * v3.dot(a, sun));
    const c = Math.sqrt(1 - s * s);
    const p1 = v3.add(centre, v3.scale(v3.add(v3.scale(a, s), v3.scale(b, c)), rho));
    const p2 = v3.add(centre, v3.scale(v3.add(v3.scale(a, s), v3.scale(b, -c)), rho));
    const fwd = quat.rotate(eye.qViewToRoot, v3.new(0, 0, -1));
    return v3.dot(v3.sub(p1, eye.positionRoot), fwd) > v3.dot(v3.sub(p2, eye.positionRoot), fwd) ? p1 : p2;
  };

  it('stands over the day side of the dawn line with the sun on its right, at any time of the day', () => {
    // The universe's hour is the sun's direction about the spin axis: the picture does not depend on it (nor on a longitude).
    for (const hour of [0, 5, 11, 17, 23]) {
      for (const tilt of [-23.4, 0, 23.4]) {
        const h = (hour / 24) * 2 * Math.PI;
        const sun = v3.normalize(v3.new(Math.cos(h) * Math.cos(tilt * DEG), Math.sin(h) * Math.cos(tilt * DEG), Math.sin(tilt * DEG)));
        const eye = menuEye({ rRoot: v3.new(4e10, -2e10, 1e9), sunDir: sun, spinRoot: spin }, R, { ...opts, ...menuFraming({ x0: 690, y0: 76, x1: 1920, y1: 1022 }, { width: 1920, height: 1080 }, 60 * DEG, false) });
        const rel = v3.sub(eye.positionRoot, v3.new(4e10, -2e10, 1e9));
        expect(v3.len(rel)).toBeCloseTo(R + MENU_ORBIT.altitude, 0);
        // The sun stands `dayDeg` above the level at the point under the eye: day, with long shadows.
        expect(Math.asin(v3.dot(v3.normalize(rel), sun)) / DEG).toBeCloseTo(MENU_ORBIT.dayDeg, 6);
        // The sun is on the right of the picture and the horizon is level.
        const right = quat.rotate(eye.qViewToRoot, v3.new(1, 0, 0));
        expect(v3.dot(right, sun)).toBeGreaterThan(0.8);
        expect(Math.abs(v3.dot(right, v3.normalize(rel)))).toBeLessThan(1e-9);
        // The spin carries the ground under the eye toward the sun: it is the DAWN line.
        const ground = v3.cross(spin, v3.normalize(rel));
        expect(v3.dot(ground, sun)).toBeGreaterThan(0);
      }
    }
  });

  it('puts the limb and the dawn line where the framing says, in a wide frame and a narrow one', () => {
    const sun = v3.normalize(v3.new(0.3, -0.9, 0.2));
    for (const [w, h] of [
      [1280, 720],
      [3440, 1440],
    ] as const) {
      for (const quiet of [false, true]) {
        const free = { x0: 0.36 * w, y0: 0.07 * h, x1: w, y1: 0.95 * h };
        const framing = menuFraming(free, { width: w, height: h }, 60 * DEG, quiet);
        const eye = menuEye({ rRoot: v3.zero(), sunDir: sun, spinRoot: spin }, R, { ...opts, ...framing });
        const at = inPicture(eye, v3.sub(dawnOnLimb(eye, sun), eye.positionRoot));
        expect(at.ahead).toBe(true);
        // In pixels of the frame: the point where the dawn line meets the limb.
        const t = Math.tan(30 * DEG);
        const px = ((at.x / (t * (w / h)) + 1) / 2) * w;
        const py = ((1 - at.y / t) / 2) * h;
        expect(px).toBeCloseTo(free.x0 + MENU_ORBIT.dawnAt * (free.x1 - free.x0), 0);
        expect(py).toBeCloseTo(free.y0 + (quiet ? MENU_ORBIT.limbAtQuiet : MENU_ORBIT.limbAt) * (free.y1 - free.y0), 0);
        // The lit globe is under the limb: the middle of the frame's lower edge looks at the ground.
        const down = quat.rotate(eye.qViewToRoot, v3.normalize(v3.new(0, -t, -1)));
        const b = v3.dot(eye.positionRoot, down);
        expect(b * b - (v3.dot(eye.positionRoot, eye.positionRoot) - R * R)).toBeGreaterThan(0);
      }
    }
  });

  it('rides along the dawn line: the sun keeps its height and the framing holds; less motion stands still', () => {
    const sun = v3.new(1, 0, 0);
    const body = { rRoot: v3.zero(), sunDir: sun, spinRoot: spin };
    const framing = menuFraming({ x0: 0, y0: 0, x1: 1920, y1: 1080 }, { width: 1920, height: 1080 }, 60 * DEG, false);
    const a = menuEye(body, R, { ...opts, ...framing, t: 0, drift: true });
    const b = menuEye(body, R, { ...opts, ...framing, t: 600, drift: true });
    const moved = Math.acos(v3.dot(v3.normalize(a.positionRoot), v3.normalize(b.positionRoot))) / DEG;
    expect(moved).toBeGreaterThan(0.5 * MENU_ORBIT.rateDegPerS * 600);
    expect(Math.asin(v3.dot(v3.normalize(b.positionRoot), sun)) / DEG).toBeCloseTo(MENU_ORBIT.dayDeg, 6);
    const at = inPicture(b, v3.sub(dawnOnLimb(b, sun), b.positionRoot));
    expect(at.x).toBeCloseTo(Math.tan(framing.dawnRight), 6);
    expect(at.y).toBeCloseTo(Math.tan(framing.limbRise), 6);
    const still = menuEye(body, R, { ...opts, ...framing, t: 600, drift: false });
    expect(v3.len(v3.sub(still.positionRoot, menuEye(body, R, { ...opts, ...framing, t: 0, drift: false }).positionRoot))).toBe(0);
  });
});
