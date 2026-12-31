/** Whose shadow the cascades hold: the star's by day, the brightest other body's where the star cannot reach, and nothing that jumps between. */
import { describe, expect, it } from 'vitest';
import type { SimSnapshot } from '@/core/contracts/sim';
import { homeBodyId, homeMoonId, starBodyId } from '@/core/defs/home';
import { quat, v3, type Vec3 } from '@/core/math';
import { discVisibleFraction, frameShine, shineAtCamera } from '@/render/core/frame/math';
import { CascadeScheduler, type CascadeFrame, type PlanBody, type PlanInput, type PlanShine } from '@/render/core/shadows/cascadeMath';
import { loadLibrary } from '../../../tools/sim/realWorld';

const SUN_RADIUS = 0.00465;
const deg = Math.PI / 180;
const R = 1737400;

/** What lights the ground beside the star: a planet 40 degrees up. */
const planet: PlanShine = { body: 1, dirRoot: v3.normalize({ x: Math.sin(40 * deg), y: -0.5, z: 0.4 }), angularRadius: 0.0166, illuminance: 12, visible: 1, below: 1 };

function at(cam: Vec3, sunDirRoot: Vec3, shine: PlanShine[] = [planet], frame = 0, radius = R, flat: ((v: Vec3) => Vec3) | null = null): PlanInput {
  const sphere = flat ? { sphere: { centerRelCam: flat(v3.neg(cam)), sunDirRoot: v3.normalize(flat(sunDirRoot)), stretch: v3.len(flat({ x: 0, y: 0, z: 1 })) } } : {};
  const body: PlanBody = { id: 'a', radius, ...sphere, maxElevation: 10790, minElevation: -9130, hasTerrain: true, centerRelCam: v3.neg(cam), qFixedToRoot: quat.identity(), sunDirRoot };
  return { frame, bodies: [body], vessels: [], insideVesselId: null, fovY: 1, renderHeight: 1080, mapSize: 2048, sunDirRoot, sunAngularRadius: SUN_RADIUS, shine };
}
/** The share of the star's disc a body's sphere leaves at a point given from the body's centre. */
const starSeen = (p: Vec3, sunDir: Vec3, radius = R): number => discVisibleFraction(SUN_RADIUS, Math.asin(Math.min(1, radius / v3.len(p))), v3.angle(v3.neg(p), sunDir));
const near = (frames: CascadeFrame[]): CascadeFrame[] => frames.filter((c) => c.desired.fit === 'camera' && c.desired.radius <= 1500);

describe('nightfall on a body without air', () => {
  const cam = { x: R + 2, y: 0, z: 0 };
  const sunAt = (elevation: number): Vec3 => ({ x: Math.sin(elevation), y: Math.cos(elevation), z: 0 });

  it.each([
    ['at the reference radius', 2],
    ['on a floor 1,900 m under it', -1892],
    ['on a summit 9 km over it', 9000],
  ] as const)('gives each cascade to the planet only when no ground it serves can see the star, and brings the shadow in from nothing (%s)', (_where, altitude) => {
    const cam = { x: R + altitude, y: 0, z: 0 };
    const last = new Map<string, number>();
    const taken = new Map<string, number>();
    for (let e = 3; e > -40; e -= 0.02) {
      const s = sunAt(e * deg);
      for (const c of new CascadeScheduler().update(at(cam, s))) {
        if (c.desired.fit === 'body') continue;
        const before = last.get(c.desired.key) ?? 0;
        const share = c.light.body < 0 ? 0 : c.light.share;
        expect(share - before, `${c.desired.key} at ${e.toFixed(2)}`).toBeLessThan(0.12);
        expect(share, c.desired.key).toBeGreaterThanOrEqual(before - 1e-9);
        last.set(c.desired.key, share);
        if (c.light.body < 0) continue;
        if (!taken.has(c.desired.key)) taken.set(c.desired.key, e);
        // The ground all the way to the edge of the map towards the star: as low as the camera, and as high as summits stand
        // (beside the camera: as high as the map reaches).
        const reach = Math.SQRT2 * c.desired.radius;
        for (let k = 0; k <= 8; k++) {
          for (const height of [Math.min(altitude, 0), altitude, Math.min(altitude + reach, Math.max(10790, altitude + 20))]) {
            const round = ((k / 8) * reach) / R;
            const p = { x: (R + height) * Math.cos(round), y: (R + height) * Math.sin(round), z: 0 };
            if (v3.len(v3.sub(p, cam)) <= reach) expect(starSeen(p, s), `${c.desired.key} at ${e.toFixed(2)}, ${height} m`).toBe(0);
          }
        }
      }
    }
    // By the end of the night's first hours all of them are the planet's; what stands beside the camera within three degrees.
    for (const key of ['cam:0', 'cam:1', 'cam:2', 'cam:3', 'cam:4', 'cam:5']) if (last.has(key)) expect(last.get(key), key).toBe(1);
    expect(taken.get('cam:0')).toBeLessThan(0);
    if (altitude < 9000) expect(taken.get('cam:0')).toBeGreaterThan(-3);
  });

  it('draws the maps along the planet by night, and along the star by day', () => {
    for (const c of near(new CascadeScheduler().update(at(cam, sunAt(-20 * deg))))) {
      expect(c.light.body).toBe(1);
      expect(v3.angle(c.matrices.lightDirRoot, planet.dirRoot)).toBeLessThan(1e-6);
    }
    for (const c of near(new CascadeScheduler().update(at(cam, sunAt(10 * deg))))) {
      expect(c.light.body).toBe(-1);
      expect(c.light.share).toBe(1);
      expect(v3.angle(c.matrices.lightDirRoot, sunAt(10 * deg))).toBeLessThan(1e-6);
    }
  });

  it('keeps the star where nothing else lights the ground, or what does is under the horizon', () => {
    for (const shine of [[], [{ ...planet, illuminance: 0, visible: 0 }]]) {
      for (const c of new CascadeScheduler().update(at(cam, sunAt(-20 * deg), shine))) expect(c.light.body).toBe(-1);
    }
  });
});

it('no wider cascade is given to the planet before a finer one, whatever the relief: shadows would change their sharpness at once', () => {
  for (const [radius, maxElevation, height] of [[2574760, 3063, 919], [1352600, 2879, 864], [788900, 2898, 1739], [1737400, 10790, 9700]] as const) {
    let taken = 0;
    for (let e = 0; e > -20; e -= 0.01) {
      const plan = at({ x: radius + height, y: 0, z: 0 }, { x: Math.sin(e * deg), y: Math.cos(e * deg), z: 0 }, [planet], 0, radius);
      const vessels = [{ id: 'v', originRelCam: { x: 0, y: 20, z: 0 }, q: quat.identity(), boundingRadius: 6 }];
      const shares = new CascadeScheduler().update({ ...plan, bodies: [{ ...plan.bodies[0]!, maxElevation }], vessels }).filter((c) => c.desired.fit === 'camera').map((c) => (c.light.body < 0 ? 0 : c.light.share));
      taken += shares.filter((x) => x > 0).length;
      shares.forEach((x, i) => expect(x, `cascade ${i} at ${e.toFixed(2)}, ${height} m`).toBeLessThanOrEqual(shares[i - 1] ?? 1));
    }
    expect(taken).toBeGreaterThan(0);
  }
});

it('a craft that leaves the camera changes no shadow on the ground far below, whatever maps were there for its sake', () => {
  const radius = 6371000;
  const cam = { x: radius + 14160, y: 0, z: 0 };
  let taken = 0;
  for (let e = -3; e > -6; e -= 0.02) {
    const plan = at(cam, { x: Math.sin(e * deg), y: Math.cos(e * deg), z: 0 }, [planet], 0, radius);
    const [beside, gone] = [1509, 1511].map((d) => new CascadeScheduler().update({ ...plan, bodies: [{ ...plan.bodies[0]!, maxElevation: 8850 }], vessels: [{ id: 'v', originRelCam: { x: 0, y: 0, z: d }, q: quat.identity(), boundingRadius: 10 }] }));
    for (const c of gone!) {
      const same = beside!.find((x) => x.desired.key === c.desired.key)!;
      expect([c.light.body, c.light.share], `${c.desired.key} at ${e.toFixed(2)}`).toEqual([same.light.body, same.light.share]);
      if (c.light.body >= 0) taken++;
    }
  }
  expect(taken).toBeGreaterThan(0);
});

it.each([20, 500, 1900])('as a moon sets nothing in shadow lights up, the ground does not shade what its last sliver shines on, and the shadows do not go from one frame to the next (%i m up)', async (height) => {
  const defs = await loadLibrary();
  const [star, home, moon] = [starBodyId(defs)!, homeBodyId(defs), homeMoonId(defs)!];
  const radius = defs.bodies[home]!.radius;
  const cam = { x: radius + height, y: 0, z: 0 };
  const sun = { x: Math.sin(-20 * deg), y: -Math.cos(-20 * deg), z: 0 };
  const ids = [home, moon, star];
  let last: number | null = null;
  let most = 0;
  const dip = Math.acos(radius / cam.x) / deg;
  for (let e = 0.8; e > -0.8 - dip; e -= 0.002) {
    const body = (id: string, rRoot: Vec3) => ({ id, rRoot, sunDir: sun, sunDistance: 1.496e11, qFixedToRoot: quat.identity() });
    const snapshot = { starId: star, frame: { origin: { bodyId: home } }, bodies: [body(star, v3.scale(sun, 1.496e11)), body(home, v3.zero()), body(moon, { x: 3.844e8 * Math.sin(e * deg), y: 3.844e8 * Math.cos(e * deg), z: 0 })] } as unknown as SimSnapshot;
    const shine = shineAtCamera(frameShine(ids, snapshot, defs, cam), ids, snapshot, defs, cam);
    const c = new CascadeScheduler().update(at(cam, sun, shine, 0, radius))[0]!;
    const share = c.light.body < 0 ? 0 : c.light.share;
    // (A step of this loop is half a second.)
    if (last !== null) expect(Math.abs(share - last), `${e.toFixed(3)} degrees up`).toBeLessThan(0.05);
    const light = shine[0]!;
    expect(light.visible * (1 - share), `${e.toFixed(3)} degrees up`).toBeLessThan(0.05);
    // (Over the horizon of the ground, which is higher than the camera's: walls down there still have the sliver.)
    if (light.visible > 0 && light.below > 0) expect(v3.angle(v3.scale(cam, -1), light.dirRoot) / deg, `${e.toFixed(3)} degrees up`).toBeGreaterThan(90 - 1e-3);
    last = share;
    most = Math.max(most, share);
  }
  expect(most).toBeGreaterThan(0.99);
  expect(last).toBe(0);
});

it('seen from high over a body, the planet that sets behind its limb is not lost before its disc is: the maps never look into the ground', async () => {
  const defs = await loadLibrary();
  const [star, planetId, home] = [starBodyId(defs)!, homeBodyId(defs), homeMoonId(defs)!];
  const radius = defs.bodies[home]!.radius;
  const sun = { x: 0, y: -1, z: 0 };
  const ids = [home, planetId, star];
  for (const height of [0.05, 0.4, 1, 3]) {
    const cam = { x: radius * (1 + height), y: 0, z: 0 };
    const dip = Math.acos(radius / cam.x) / deg;
    let half = false;
    for (let e = -dip + 2; e > -dip - 2; e -= 0.02) {
      const body = (id: string, rRoot: Vec3) => ({ id, rRoot, sunDir: sun, sunDistance: 1.496e11, qFixedToRoot: quat.identity() });
      const snapshot = { starId: star, frame: { origin: { bodyId: home } }, bodies: [body(star, v3.scale(sun, 1.496e11)), body(home, v3.zero()), body(planetId, { x: 3.844e8 * Math.sin(e * deg), y: 3.844e8 * Math.cos(e * deg), z: 0 })] } as unknown as SimSnapshot;
      const light = shineAtCamera(frameShine(ids, snapshot, defs, cam), ids, snapshot, defs, cam).find((l) => ids[l.body] === planetId);
      if (!light || light.visible <= 0) continue;
      expect(v3.angle(v3.scale(cam, -1), light.dirRoot) - Math.asin(radius / cam.x), `${height} radii up, ${(e + dip).toFixed(2)} degrees over the limb`).toBeGreaterThan(-1e-9);
      if (light.visible < 0.6 && light.visible > 0.4) half = true;
    }
    expect(half, `${height} radii up`).toBe(true);
  }
});

it('a craft over the flattened poles of a planet without ground, nearer to its middle than the mean radius, keeps its shadow by moonlight', () => {
  const r = 69911000;
  for (const height of [-2500e3, -1, 0, 1, 500e3]) {
    const plan = at({ x: 0, y: 0, z: r + height }, { x: 0, y: 0.05, z: -1 }, [planet], 0, r, (v) => ({ x: v.x / 1.02, y: v.y / 1.02, z: v.z * 1.05 }));
    const bodies = [{ ...plan.bodies[0]!, maxElevation: 0, minElevation: 0, hasTerrain: false }];
    const shares = new CascadeScheduler().update({ ...plan, bodies, vessels: [{ id: 'v', originRelCam: { x: 0, y: 40, z: 0 }, q: quat.identity(), boundingRadius: 15 }] }).map((c) => [c.light.body, c.light.share]);
    expect(shares.slice(0, 2), `${height} m`).toEqual([[planet.body, 1], [planet.body, 1]]);
  }
});

it('a craft high over the pole of a flattened planet keeps the shadows of the star as long as it is in its light', () => {
  const r = 58232000;
  const flat = (v: Vec3): Vec3 => ({ x: v.x, y: v.y, z: v.z / 0.9336 });
  const cam = { x: 0, y: 0, z: 0.9336 * r + 500e3 };
  const lights = (elevation: number): number[] =>
    near(new CascadeScheduler().update(at(cam, { x: Math.cos(elevation * deg), y: 0, z: Math.sin(elevation * deg) }, [planet], 0, r, flat))).map((c) => c.light.body);
  for (const e of [10, -2, -4, -6]) {
    expect(lights(e).length).toBeGreaterThan(0);
    for (const body of lights(e)) expect(body, `${e} degrees up`).toBe(-1);
  }
  for (const body of lights(-15)) expect(body).toBe(planet.body);
});

it('on a small body no cascade changes its light because a craft beside the camera comes to rest', () => {
  const r = 6200;
  const cam = { x: r + 20, y: 0, z: 0 };
  let ofThePlanet = 0;
  for (let e = -40; e > -85; e -= 0.25) {
    const sun = { x: Math.sin(e * deg), y: Math.cos(e * deg), z: 0 };
    const frames = [false, true].map((atRest) => {
      const plan = at(cam, sun, [planet], 0, r);
      const body = { ...plan.bodies[0]!, maxElevation: 1630, minElevation: -1290 };
      return new CascadeScheduler().update({ ...plan, bodies: [body], vessels: [{ id: 'v', originRelCam: { x: 0, y: 180, z: 0 }, q: quat.identity(), boundingRadius: 30, atRest }] });
    });
    for (const c of frames[0]!) {
      const same = frames[1]!.find((x) => x.desired.key === c.desired.key);
      if (same) expect(same.light, `${c.desired.key} at ${e}`).toEqual(c.light);
      if (c.light.body >= 0) ofThePlanet++;
    }
  }
  expect(ofThePlanet).toBeGreaterThan(100);
});

describe('how much of the night’s shadow lies on the ground, as the shading measures it', () => {
  const DISTANT = 384.4e6;
  const smooth = (a: number, b: number, x: number): number => {
    const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  /** (sampleShineShadow's measure.) */
  const laid = (frames: CascadeFrame[], relCam: Vec3): number =>
    Math.max(0, ...frames.map((c) => (c.light.body < 0 ? 0 : c.light.share * (1 - smooth(0.5, 0.95, v3.len(relCam) / c.capture.radius)))));
  /** The plan with the planet that shines in it as a body of its own, a craft beside the camera. */
  const plan = (cam: Vec3, sun: Vec3, planetAt: Vec3, frame: number): PlanInput => {
    const base = at(cam, sun, [{ ...planet, dirRoot: v3.normalize(v3.sub(planetAt, cam)) }], frame);
    const shining: PlanBody = { ...base.bodies[0]!, id: 'b', radius: 6371000, centerRelCam: v3.sub(planetAt, cam) };
    return { ...base, bodies: [...base.bodies, shining], vessels: [{ id: 'v', originRelCam: { x: 0, y: 20, z: 0 }, q: quat.identity(), boundingRadius: 6 }] };
  };
  const onGround = (angle: number, height: number): Vec3 => ({ x: (R + height) * Math.cos(angle), y: (R + height) * Math.sin(angle), z: 0 });
  const midnight = v3.normalize({ x: -1, y: 0.2, z: 0.1 });

  function worstStep(path: { cam: Vec3; around: number }[], sun: Vec3, planetAt: Vec3, height: number, spacing: number): { step: number; most: number } {
    const sched = new CascadeScheduler();
    let last: { cam: Vec3; frames: CascadeFrame[] } | null = null;
    let step = 0;
    let most = 0;
    path.forEach(({ cam, around }, f) => {
      const frames = sched.update(plan(cam, sun, planetAt, f));
      for (let k = -8; k <= 8; k++) {
        const g = onGround(around + (k * spacing) / R, height);
        const now = laid(frames, v3.sub(g, cam));
        most = Math.max(most, now);
        if (last) step = Math.max(step, Math.abs(now - laid(last.frames, v3.sub(g, last.cam))));
      }
      last = { cam, frames };
    });
    return { step, most };
  }

  it('no ground gains or loses it from one frame to the next: over an orbit at 100 km, in a climb out of its reach, in a descent over a floor under the reference radius', () => {
    const orbit = Array.from({ length: 10800 }, (_, i) => {
      const around = (-88 + i * 0.01) * deg;
      return { cam: onGround(around, 100000), around };
    });
    const terminator = v3.normalize({ x: -Math.cos(50 * deg), y: Math.sin(50 * deg), z: 0.02 });
    const over = worstStep(orbit, terminator, { x: DISTANT, y: 0, z: 0 }, 0, 24000);
    expect(over.most).toBeGreaterThan(0.9);
    expect(over.step).toBeLessThan(0.06); // (Eleven times as fast as the orbit.)

    const planetAt = { x: DISTANT * Math.sin(60 * deg), y: DISTANT * Math.cos(60 * deg), z: 0 };
    const climb = Array.from({ length: 1000 }, (_, i) => ({ cam: { x: R + 90000 + i * 130, y: 0, z: 0 }, around: 0 }));
    const out = worstStep(climb, midnight, planetAt, 0, 18000);
    expect(out.most).toBeGreaterThan(0.9);
    expect(out.step).toBeLessThan(0.05);

    const descent = Array.from({ length: 240 }, (_, i) => ({ cam: { x: R + 60 - i * 0.5, y: 0, z: 0 }, around: 0 }));
    const down = worstStep(descent, midnight, planetAt, -1900, 12000);
    expect(down.most).toBeGreaterThan(0.9);
    expect(down.step).toBeLessThan(0.05);

    // Down from orbit, where the reach of a map that is only there lower down comes to touch the summits, in the dusk in
    // which that reach would still see the star.
    const summits = plan(v3.zero(), midnight, planetAt, 0).bodies[0]!.maxElevation;
    for (const [reach, below] of [[80000, 21], [16000, 12]] as const) {
      const from = Array.from({ length: 20 }, (_, i) => ({ cam: { x: R + summits + reach + 16 - i * 1.7, y: 0, z: 0 }, around: 0 }));
      const dusk = worstStep(from, { x: -Math.sin(below * deg), y: Math.cos(below * deg), z: 0 }, planetAt, 0, 6000);
      expect(dusk.step, `${reach} m over the summits`).toBeLessThan(0.05);
    }
  });

  it('nor in a climb over a large smooth body, where a wider map comes to be there as the horizon opens', () => {
    const r = 3000000;
    const sched = new CascadeScheduler();
    let last: { cam: Vec3; frames: CascadeFrame[] } | null = null;
    let step = 0;
    let most = 0;
    for (let f = 0, height = 2; height < 20000; f++, height *= 1.003) {
      const cam = { x: r + height, y: 0, z: 0 };
      const base = at(cam, { x: -1, y: 0, z: 0 }, [planet], f, r);
      const frames = sched.update({ ...base, bodies: [{ ...base.bodies[0]!, maxElevation: 200, minElevation: -200 }] });
      const horizon = Math.acos(r / cam.x);
      for (let k = 1; k <= 20; k++) {
        const ground = { x: r * Math.cos((horizon * k) / 20), y: r * Math.sin((horizon * k) / 20), z: 0 };
        const now = laid(frames, v3.sub(ground, cam));
        most = Math.max(most, now);
        if (last) step = Math.max(step, Math.abs(now - laid(last.frames, v3.sub(ground, last.cam))));
      }
      last = { cam, frames };
    }
    expect(most).toBeGreaterThan(0.9);
    expect(step).toBeLessThan(0.05);
  });
});

it('a station that flies into a planet’s shadow changes over within seconds, not from one frame to the next', () => {
  const r = 6371000;
  const orbit = r + 400000;
  const s = { x: 1, y: 0, z: 0 };
  const moon: PlanShine = { body: 1, dirRoot: { x: -1, y: 0, z: 0 }, angularRadius: 0.0045, illuminance: 0.25, visible: 1, below: 1 };
  const sched = new CascadeScheduler();
  let last = 0;
  let from = -1;
  let to = -1;
  for (let f = 0; f < 60 * 40; f++) {
    // 40 s of flight round the edge of the shadow (70.2 degrees behind the terminator's normal), 7.67 km/s.
    const a = Math.PI - Math.asin(r / orbit) - 0.012 + (f / 60) * (7670 / orbit);
    const cam = { x: orbit * Math.cos(a), y: orbit * Math.sin(a), z: 0 };
    const c = sched.update(at(cam, s, [moon], f, r)).find((x) => x.desired.key === 'cam:1')!;
    const share = c.light.body < 0 ? 0 : c.light.share;
    if (share > 0) expect(starSeen(cam, s, r)).toBe(0);
    expect(Math.abs(share - last)).toBeLessThan(0.02);
    if (share > 0 && from < 0) {
      from = f;
      // The map of that frame is the other light's already, whatever was held.
      expect(c.render).toBe(true);
    }
    expect(v3.angle(c.matrices.lightDirRoot, share > 0 ? moon.dirRoot : s)).toBeLessThan(1e-3);
    if (share === 1 && to < 0) to = f;
    last = share;
  }
  expect(from).toBeGreaterThan(0);
  expect((to - from) / 60).toBeGreaterThan(1);
  expect((to - from) / 60).toBeLessThan(20);
});

it('of two bodies that light the ground the brighter casts the shadow, and it has faded where the other takes over', () => {
  const cam = { x: R + 2, y: 0, z: 0 };
  const night = { x: -1, y: 0, z: 0 };
  const other: PlanShine = { ...planet, body: 2, dirRoot: { x: 1, y: 0, z: 0 } };
  let last: { body: number; share: number } | null = null;
  const seen = new Set<number>();
  for (let k = 0; k <= 400; k++) {
    const shine = [{ ...planet, illuminance: 12 }, { ...other, illuminance: 4 + (k / 400) * 32 }].sort((a, b) => b.illuminance - a.illuminance);
    const { light } = new CascadeScheduler().update(at(cam, night, shine)).find((c) => c.desired.key === 'cam:0')!;
    if (last && last.body !== light.body) expect(Math.max(last.share, light.share)).toBeLessThan(0.05);
    else if (last) expect(Math.abs(light.share - last.share)).toBeLessThan(0.05);
    if (light.share === 1) seen.add(light.body);
    last = light;
  }
  expect([...seen].sort()).toEqual([1, 2]);
});
