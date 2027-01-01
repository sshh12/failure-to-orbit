import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { BodyPose } from '@/core/contracts/render';
import { fsDefSource } from '@/core/defs/fsSource';
import { homeBodyId } from '@/core/defs/home';
import { loadDefs } from '@/core/defs/loader';
import { mat3, quat, v3 } from '@/core/math';
import { airglowTop } from '@/render/atmosphere/airglow';
import { ringDue, ringRects } from '@/render/atmosphere/cloudField';
import { cloudClock, cloudMotion, cloudShadowAxes } from '@/render/atmosphere/clouds';
import { channelStd, downsampleVolume, equalise } from '@/render/atmosphere/noiseVolume';
import { CLOUD_PARAM_KEYS, resolveCloudParams, lowCeiling } from '@/render/atmosphere/params';
import { distanceToTop, hitsGround, luminanceOf, mediumAt, multiScatter, opticalDepth, referenceAtmosphere, skyRadiance, transmittanceToTop } from '@/render/atmosphere/reference';
import { atmosphereLayers, FINE_TILE_SIZE, fitsFineTile, scissorOf, selectMarchBodies, sphereScreenBounds, type ViewFrustum } from '@/render/atmosphere/select';
import { ATMO_UNIFORM_BYTES, ATMO_UNIFORM_WGSL, AtmoUniforms } from '@/render/atmosphere/uniforms';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});

const pose = (id: string, center: [number, number, number], altitude: number): BodyPose => ({
  id,
  centerRelCam: { x: center[0], y: center[1], z: center[2] },
  qFixedToRoot: quat.identity(),
  prevCenterRelCam: { x: center[0], y: center[1], z: center[2] },
  prevQFixedToRoot: quat.identity(),
  cameraFixed: { x: -center[0], y: -center[1], z: -center[2] },
  cameraAltitude: altitude,
  sunDir: { x: 1, y: 0, z: 0 },
});

const view: ViewFrustum = { right: { x: 1, y: 0, z: 0 }, up: { x: 0, y: 1, z: 0 }, forward: { x: 0, y: 0, z: -1 }, tanHalfFovX: Math.tan(Math.PI / 6) * (16 / 9), tanHalfFovY: Math.tan(Math.PI / 6) };

describe('atmosphere and cloud definitions of the shipped bodies', () => {
  it('every body with clouds has an atmosphere and tunables that resolve without problems', () => {
    let withClouds = 0;
    for (const b of Object.values(defs.bodies)) {
      if (!b.render.clouds) continue;
      withClouds++;
      expect(b.render.atmosphere, `${b.id}: clouds need an atmosphere`).not.toBeNull();
      const r = resolveCloudParams(b.render.clouds);
      expect(r.problems, b.id).toEqual([]);
      expect(r.params.topAltitude).toBeLessThan(b.render.atmosphere!.topAltitude);
      expect(lowCeiling(r.params), `${b.id}: its low clouds fit into the shell`).toBeLessThan(r.params.topAltitude);
      // The data file states every tunable explicitly (no silent defaults in shipped content).
      for (const key of CLOUD_PARAM_KEYS) expect(b.render.clouds.params, `${b.id}.clouds.params.${key}`).toHaveProperty(key);
    }
    expect(withClouds).toBeGreaterThan(0);
  });

  it('rejects unknown and invalid tunables with a message', () => {
    const r = resolveCloudParams({ coverageMap: 'c', bottomAltitude: 1000, topAltitude: 9000, params: { lowExtinction: -1, nonsense: 3, shadowMapSize: 1000 } });
    expect(r.problems).toHaveLength(3);
    expect(r.problems.join(' ')).toMatch(/nonsense/);
    expect(r.params.shadowMapSize).toBe(1024);
    expect(resolveCloudParams({ coverageMap: 'c', bottomAltitude: 5000, topAltitude: 4000, params: {} }).problems[0]).toMatch(/empty/);
  });

  it('keeps tunables inside the range in which the model means something', () => {
    const shell = { coverageMap: 'c', bottomAltitude: 1000, topAltitude: 9000 };
    const defaults = resolveCloudParams({ ...shell, params: {} });
    expect(defaults.problems).toEqual([]);
    // A low layer deeper than the shell, billows deeper than the sheet they are carved into, an edge with no
    // width, steps whose minimum exceeds their maximum: each is reported and replaced by its default.
    const r = resolveCloudParams({ ...shell, params: { lowThicknessM: 20000, topReliefM: 5000, lowEdgeSoftness: 0, stepMinM: 900, stepMaxM: 300, phaseG1: 1.2 } });
    expect(r.problems).toHaveLength(5);
    for (const key of ['lowThicknessM', 'topReliefM', 'lowEdgeSoftness', 'stepMaxM', 'phaseG1'] as const) {
      expect(r.problems.join(' '), key).toContain(`"${key}"`);
      if (key !== 'stepMaxM') expect(r.params[key], key).toBe(defaults.params[key]);
    }
    // (Or by what of the default fits: the longest step is no shorter than the shortest.)
    expect(r.params.stepMaxM).toBe(900);
    // Values inside the range pass untouched.
    const ok = resolveCloudParams({ ...shell, params: { lowThicknessM: 600, topReliefM: 0, lowEdgeSoftness: 0.6, detailErosion: 0.45 } });
    expect(ok.problems).toEqual([]);
    expect(ok.params.lowThicknessM).toBe(600);
  });

  it('marches a shell at full resolution only while its rectangle fits the tile', () => {
    expect(fitsFineTile([100, 100, 46, 46])).toBe(true);
    expect(fitsFineTile([0, 0, FINE_TILE_SIZE, FINE_TILE_SIZE])).toBe(true);
    expect(fitsFineTile([0, 0, FINE_TILE_SIZE + 1, 40])).toBe(false);
    expect(fitsFineTile([0, 0, 2560, 1440])).toBe(false);
    expect(fitsFineTile([10, 10, 0, 30])).toBe(false);
  });

  it('... and only where a half-resolution texel is coarse against the depth of the atmosphere', () => {
    // Earth from 60,000 km at 1440p (a 645 px disc, a half-resolution texel of 41 km against a 100 km shell): the tile.
    expect(fitsFineTile([957, 397, 646, 646], 41_000, 100_000)).toBe(true);
    // The same rectangle seen from so near that a texel is 5 km: half resolution carries the shell.
    expect(fitsFineTile([957, 397, 646, 646], 5_000, 100_000)).toBe(false);
    // The threshold is a fifth of the shell's depth.
    expect(fitsFineTile([0, 0, 300, 300], 20_001, 100_000)).toBe(true);
    expect(fitsFineTile([0, 0, 300, 300], 19_999, 100_000)).toBe(false);
  });

  it('atmosphere bodies are physically sensible', () => {
    for (const b of Object.values(defs.bodies)) {
      const a = b.render.atmosphere;
      if (!a) continue;
      expect(a.topAltitude).toBeGreaterThan(5 * a.rayleighScaleHeight);
      // Blue scatters more than red.
      expect(a.rayleighScattering[2]).toBeGreaterThan(a.rayleighScattering[0] * 3);
      expect(a.miePhaseG).toBeGreaterThan(0);
      expect(a.miePhaseG).toBeLessThan(1);
      expect(a.groundAlbedo).toBeGreaterThan(0);
      expect(a.groundAlbedo).toBeLessThan(1);
    }
  });

  it("the root body's Rayleigh and ozone coefficients are those of the sRGB primaries, not of three wavelengths", () => {
    // The renderer works in linear sRGB: a channel is a band, not a wavelength. For a thin layer the
    // coefficient of a band is the average of the spectral coefficient weighted by the sunlight the band
    // sees: sum(S c k) / sum(S c), with c = the colour-matching function of the primary (CIE 1931 2 degree
    // observer through the XYZ -> sRGB matrix) and S = a 5,778 K black body. For ozone this matters a great
    // deal: the red primary sits at 600-610 nm, on the peak of the Chappuis band, where ozone absorbs four
    // times more than at the 680 nm of the usual three-wavelength table (0.650, 1.881, 0.085) x 1e-6. With
    // the three-wavelength values the twilight zenith comes out purple (red above green).
    const cmf: [number, number, number, number][] = [
      [400, 0.0143, 0.0004, 0.0679], [410, 0.0435, 0.0012, 0.2074], [420, 0.1344, 0.004, 0.6456], [430, 0.2839, 0.0116, 1.3856],
      [440, 0.3483, 0.023, 1.7471], [450, 0.3362, 0.038, 1.7721], [460, 0.2908, 0.06, 1.6692], [470, 0.1954, 0.091, 1.2876],
      [480, 0.0956, 0.139, 0.813], [490, 0.032, 0.208, 0.4652], [500, 0.0049, 0.323, 0.272], [510, 0.0093, 0.503, 0.1582],
      [520, 0.0633, 0.71, 0.0782], [530, 0.1655, 0.862, 0.0422], [540, 0.2904, 0.954, 0.0203], [550, 0.4334, 0.995, 0.0087],
      [560, 0.5945, 0.995, 0.0039], [570, 0.7621, 0.952, 0.0021], [580, 0.9163, 0.87, 0.0017], [590, 1.0263, 0.757, 0.0011],
      [600, 1.0622, 0.631, 0.0008], [610, 1.0026, 0.503, 0.0003], [620, 0.8544, 0.381, 0.0002], [630, 0.6424, 0.265, 0],
      [640, 0.4479, 0.175, 0], [650, 0.2835, 0.107, 0], [660, 0.1649, 0.061, 0], [670, 0.0874, 0.032, 0], [680, 0.0468, 0.017, 0],
      [690, 0.0227, 0.0082, 0], [700, 0.0114, 0.0041, 0],
    ];
    // Ozone absorption cross-section in the Chappuis band, 1e-21 cm^2 (Serdyuchenko et al. 2014, 293 K, rounded).
    const o3Table: [number, number][] = [[400, 0.01], [420, 0.04], [440, 0.13], [460, 0.36], [480, 0.71], [500, 1.22], [520, 1.82], [540, 2.86], [560, 3.94], [575, 4.75], [590, 4.59], [603, 5.18], [620, 4.0], [640, 2.96], [660, 2.09], [680, 1.37], [700, 0.9]];
    const o3 = (l: number): number => {
      for (let i = 1; i < o3Table.length; i++) {
        const [l1, v1] = o3Table[i]!;
        const [l0, v0] = o3Table[i - 1]!;
        if (l <= l1) return v0 + ((v1 - v0) * (l - l0)) / (l1 - l0);
      }
      return o3Table[o3Table.length - 1]![1];
    };
    const sun = (l: number): number => 1 / ((l * 1e-9) ** 5 * (Math.exp(1.4388e-2 / (l * 1e-9 * 5778)) - 1));
    const toSrgb = [
      [3.2406, -1.5372, -0.4986],
      [-0.9689, 1.8758, 0.0415],
      [0.0557, -0.204, 1.057],
    ];
    const weight = [0, 0, 0];
    const rayleigh = [0, 0, 0];
    const ozone = [0, 0, 0];
    for (const [l, x, y, z] of cmf) {
      for (let c = 0; c < 3; c++) {
        const w = sun(l) * (toSrgb[c]![0]! * x + toSrgb[c]![1]! * y + toSrgb[c]![2]! * z);
        weight[c]! += w;
        // Rayleigh: 5.802e-6 / m at 680 nm, lambda^-4. Ozone: 1.881e-6 / m at 550 nm at the layer's peak.
        rayleigh[c]! += w * 5.802e-6 * (680 / l) ** 4;
        ozone[c]! += (w * 1.881e-6 * o3(l)) / o3(550);
      }
    }
    const a = defs.bodies[homeBodyId(defs)]!.render.atmosphere!;
    for (let c = 0; c < 3; c++) {
      const r = rayleigh[c]! / weight[c]!;
      expect(a.rayleighScattering[c]! / r, `Rayleigh channel ${c}: band value ${r.toExponential(3)}`).toBeGreaterThan(0.95);
      expect(a.rayleighScattering[c]! / r, `Rayleigh channel ${c}: band value ${r.toExponential(3)}`).toBeLessThan(1.05);
    }
    const oz = ozone.map((v, c) => v / weight[c]!);
    // Green within 10 %; the blue band is not absorbed at all (its average comes out at zero within the
    // accuracy of the tables). Red lies between the 680 nm value and the band average (2.7e-6): the band
    // average holds for white sunlight, but the light of the twilight arch has been reddened by a thousand
    // kilometres of air before the ozone absorbs from it, and what is left of its red band sits at the long
    // end, where ozone absorbs least. One coefficient per channel cannot follow that; the value is the one at
    // which both the pink of the arch and the blue of the twilight zenith hold (sky.spec.ts measures both).
    const red680 = (1.881e-6 * o3(680)) / o3(550);
    expect(oz[0]!, 'band average of the red primary').toBeGreaterThan(3 * red680);
    expect(a.absorberAbsorption[0]).toBeGreaterThan(red680);
    expect(a.absorberAbsorption[0]).toBeLessThan(oz[0]! * 1.05);
    expect(a.absorberAbsorption[1] / oz[1]!, `ozone green: band value ${oz[1]!.toExponential(3)}`).toBeGreaterThan(0.9);
    expect(a.absorberAbsorption[1] / oz[1]!).toBeLessThan(1.1);
    expect(Math.abs(oz[2]!)).toBeLessThan(1e-7);
    expect(a.absorberAbsorption[2]).toBeLessThan(1e-7);
    // Red is absorbed at least as much as green: what keeps the twilight zenith blue instead of purple.
    expect(a.absorberAbsorption[0]).toBeGreaterThanOrEqual(a.absorberAbsorption[1]);
  });
});

describe('uniform block', () => {
  it('WGSL struct and CPU offsets come from one table', () => {
    const fields = [...ATMO_UNIFORM_WGSL.matchAll(/^ {2}(\w+): (vec4f|vec4i),/gm)].map((m) => m[1]!);
    expect(fields.length * 16).toBe(ATMO_UNIFORM_BYTES);
    expect(new Set(fields).size).toBe(fields.length);
    const u = new AtmoUniforms();
    u.set('bodies', 1, -1, 2, 1);
    u.set('steps', 24, 8, 32, 96);
    expect(u.get('bodies')).toEqual([1, -1, 2, 1]);
    expect(u.get('steps')).toEqual([24, 8, 32, 96]);
    // Integer fields are stored as integers: the first field's bytes are 1, -1 as i32.
    expect(new Int32Array(u.buffer, 0, 2)).toEqual(new Int32Array([1, -1]));
    expect(new Float32Array(u.buffer, fields.indexOf('steps') * 16, 1)[0]).toBe(24);
  });
});

describe('body selection', () => {
  it('lists atmosphere bodies as table layers in frame order and ignores airless ones', () => {
    const ids = Object.values(defs.bodies).map((b) => b.id);
    const poses = ids.map((id) => pose(id, [0, 0, -1e9], 1e9));
    const layers = atmosphereLayers(poses, defs, 4);
    const expected = ids.slice(0, 4).filter((id) => defs.bodies[id]!.render.atmosphere);
    expect(layers.map((l) => l.bodyId)).toEqual(expected);
    layers.forEach((l, i) => expect(l.layer).toBe(i));
    for (const l of layers) expect(poses[l.bodyIndex]!.id).toBe(l.bodyId);
  });

  it('marches a body only when its shell reaches into the view, with samples by angular size', () => {
    const body = Object.values(defs.bodies).find((b) => b.render.atmosphere)!;
    // (The shell that bounds the march: the scattering atmosphere, or its airglow where that reaches higher.)
    const rt = body.radius + Math.max(body.render.atmosphere!.topAltitude, airglowTop(body.render.atmosphere!));
    const layers = [{ bodyIndex: 0, layer: 0, bodyId: body.id }];
    const opts = { baseSteps: 24, qualityScale: 1, renderHeight: 1440, fovY: Math.PI / 3 };
    // Standing on it: full screen, full samples.
    const ground = selectMarchBodies(layers, [pose(body.id, [0, -(body.radius + 2), 0], 2)], defs, view, opts);
    expect(ground.bodies).toHaveLength(1);
    expect(ground.bodies[0]!.steps).toBe(24);
    expect(ground.bounds).toEqual([-1, -1, 1, 1]);
    // Behind the camera: not marched at all.
    expect(selectMarchBodies(layers, [pose(body.id, [0, 0, 5e7], 5e7 - body.radius)], defs, view, opts).bodies).toHaveLength(0);
    // Behind the camera and near, as under a station in orbit: what the picture shows stands in its light, so its sky and
    // its clouds are there to be asked, and still nothing of it is marched.
    const under = selectMarchBodies(layers, [pose(body.id, [0, 0, 1.07 * body.radius], 0.07 * body.radius)], defs, view, opts);
    expect(under.bodies.map((b) => b.bounds)).toEqual([null]);
    expect(under.bounds).toBeNull();
    // In front, 60 radii away: a small disc, fewer samples, a tight rectangle around it.
    const far = selectMarchBodies(layers, [pose(body.id, [0, 0, -60 * body.radius], 59 * body.radius)], defs, view, opts);
    expect(far.bodies[0]!.steps).toBeGreaterThanOrEqual(8);
    expect(far.bodies[0]!.steps).toBeLessThan(24);
    const b = far.bounds!;
    const expectedHalf = Math.tan(Math.asin(rt / (60 * body.radius))) / view.tanHalfFovY;
    expect(b[3]).toBeCloseTo(expectedHalf, 4);
    expect(b[1]).toBeCloseTo(-expectedHalf, 4);
    expect(b[2] - b[0]).toBeLessThan(0.1);
    // The governor scales the samples.
    expect(selectMarchBodies(layers, [pose(body.id, [0, -(body.radius + 2), 0], 2)], defs, view, { ...opts, qualityScale: 0.5 }).bodies[0]!.steps).toBe(12);
    // Too small to matter: under half a pixel.
    expect(selectMarchBodies(layers, [pose(body.id, [0, 0, -1e13], 1e13)], defs, view, opts).bodies).toHaveLength(0);
  });

  it('screen bounds of a sphere are exact tangent bounds', () => {
    // Sphere of radius 1 at distance 2 on the axis: half-angle 30 degrees.
    const b = sphereScreenBounds({ x: 0, y: 0, z: -2 }, 1, view) as [number, number, number, number];
    expect(b[3]).toBeCloseTo(Math.tan(Math.PI / 6) / view.tanHalfFovY, 9);
    expect(sphereScreenBounds({ x: 0, y: 0, z: -0.5 }, 1, view)).toBe('full');
    expect(sphereScreenBounds({ x: 0, y: 0, z: 2 }, 1, view)).toBeNull();
    expect(sphereScreenBounds({ x: 100, y: 0, z: -1 }, 1, view)).toBeNull();
    // Scissor rectangles stay inside the target and include the margin.
    expect(scissorOf([-1, -1, 1, 1], 640, 360, 2)).toEqual([0, 0, 640, 360]);
    const s = scissorOf([-0.1, -0.2, 0.1, 0.2], 1000, 500, 2);
    expect(s).toEqual([448, 198, 104, 104]);
  });
});

describe('cloud clock', () => {
  it('shows everyone the clouds of the same moment, however they came to it', () => {
    // One joins, one has watched for a minute at 1x, one comes out of a time warp, one goes back to an earlier moment.
    expect(cloudClock(0, null, 5000, 1 / 60, 12, 1)).toBe(5000);
    let watched = cloudClock(0, null, 4940, 1 / 60, 12, 1);
    for (let i = 1; i <= 3600; i++) watched = cloudClock(watched, 4940 + (i - 1) / 60, 4940 + i / 60, 1 / 60, 12, 1);
    expect(watched).toBe(5000);
    expect(cloudClock(77, 5000 - 1 / 60, 5000, 1 / 60, 12, 1)).toBe(5000);
    expect(cloudClock(9000, 9000, 5000, 1 / 60, 12, 1)).toBe(5000);
  });
  it('holds the clouds of the beginning while time runs too fast to follow, and lets them run at a slow warp', () => {
    let shown = 5000;
    let ut = 5000;
    for (let i = 0; i < 600; i++) shown = cloudClock(shown, ut, (ut += i % 7 ? 1000 / 60 : 0), 1 / 60, 12, 1000);   // (now and then its clock stands)
    expect(shown).toBe(5000);
    expect(cloudClock(5000, 5000, 5000 + 4 / 60, 1 / 60, 12, 4)).toBe(5000 + 4 / 60);
    // A page that hung for two seconds while the server's clock ran on is right again a frame later.
    const held = cloudClock(5000, 5000, 5002, 0.1, 12, 1);
    expect(cloudClock(held, 5002, 5002 + 1 / 60, 1 / 60, 12, 1)).toBe(5002 + 1 / 60);
  });
});

describe('the rings round the eye', () => {
  it('hold, wherever the eye has flown, what belongs to each place: no strip of an earlier one is left', () => {
    const size = 64;
    const held = new Map<string, string>();
    const at = (x: number, y: number): string => `${((x % size) + size) % size},${((y % size) + size) % size}`;
    const path = [[0, 0], [8, 0], [8, 8], [-16, 24], [-16, 24], [40, -32], [400, 0], [392, 8], [-8, -8]] as const;
    let from: { x: number; y: number } | null = null;
    for (const [x, y] of path) {
      const to = { x, y };
      const place = (v: number, c: number): number => c - size / 2 + (((v - (c - size / 2)) % size) + size) % size;
      let drawn = 0;
      for (const [rx, ry, w, h] of ringRects(size, from, to, -1)) {
        expect(rx >= 0 && ry >= 0 && rx + w <= size && ry + h <= size && w > 0 && h > 0).toBe(true);
        for (let i = rx; i < rx + w; i++) for (let j = ry; j < ry + h; j++) held.set(`${i},${j}`, `${place(i, x)},${place(j, y)}`);
        drawn += w * h;
      }
      if (from && from.x === x && from.y === y) expect(drawn).toBe(0);
      for (let i = x - size / 2; i < x + size / 2; i++) for (let j = y - size / 2; j < y + size / 2; j++) expect(held.get(at(i, j))).toBe(`${i},${j}`);
      from = to;
    }
  });
  it('are all drawn anew within nine seconds where the eye stands still, for the weather moves over them', () => {
    for (const [first, last] of [[0, 4], [0, 0], [3, 6], [5, 6]] as const) {
      const seen = new Map<number, Map<number, number>>();
      const wait = new Map<number, number>();
      for (let turn = 1; turn <= 1600; turn++) {
        const { ring, band } = ringDue(turn, first, last);
        for (const [, y, w, h] of ringRects(64, { x: 0, y: 0 }, { x: 0, y: 0 }, band)) {
          expect(w).toBe(64);
          const rows = seen.get(ring) ?? new Map<number, number>();
          seen.set(ring, rows);
          for (let j = y; j < y + h; j++) {
            wait.set(ring, Math.max(wait.get(ring) ?? 0, turn - (rows.get(j) ?? 0)));
            rows.set(j, turn);
          }
        }
      }
      for (let ring = first; ring <= last; ring++) expect(seen.get(ring)?.size).toBe(64);
      expect(2 * Math.max(...wait.values())).toBeLessThanOrEqual(540);   // (a turn is two frames)
    }
  });
});

describe('cloud motion', () => {
  it('finds a cloud where it stood a frame ago: carried by the wind, on a body that turns, past an eye that flies', () => {
    const R = 6.371e6;
    const axis = { x: 0, y: 0, z: 1 };
    const dt = 1 / 60;
    const wind = (14 / R) * dt;   // 14 m/s at the equator
    const tilt = quat.fromAxisAngle({ x: 1, y: 0, z: 0 }, 0.41);
    const bodyAt = (k: number) => quat.mul(tilt, quat.fromAxisAngle(axis, 1.3 + 7.292e-5 * dt * k));
    const centre = (k: number) => ({ x: 1200 + 250 * dt * k, y: -3000, z: -(R + 2000) });
    // The cloud in body-fixed axes, a frame of wind further east now than then.
    const cloudAt = (k: number) => {
      const lon = 0.7 + wind * k;
      return { x: (R + 1500) * 0.9 * Math.cos(lon), y: (R + 1500) * 0.9 * Math.sin(lon), z: (R + 1500) * Math.sqrt(1 - 0.81) };
    };
    const seen = (k: number) => v3.add(centre(k), quat.rotate(bodyAt(k), cloudAt(k)));
    const { turn, shift } = cloudMotion({ centerRelCam: centre(1), qFixedToRoot: bodyAt(1), prevCenterRelCam: centre(0), prevQFixedToRoot: bodyAt(0) }, wind);
    const found = v3.add(mat3.mulVec(turn, seen(1)), shift);
    expect(v3.len(v3.sub(found, seen(0)))).toBeLessThan(1e-3);
    // (The wind of one frame alone is 0.2 m.)
    const still = cloudMotion({ centerRelCam: centre(1), qFixedToRoot: bodyAt(1), prevCenterRelCam: centre(0), prevQFixedToRoot: bodyAt(0) }, 0);
    expect(v3.len(v3.sub(v3.add(mat3.mulVec(still.turn, seen(1)), still.shift), seen(0)))).toBeGreaterThan(0.1);
  });
});

describe('cloud shadow map axes', () => {
  const DEG = Math.PI / 180;
  /** East, north, up at a latitude (longitude 0) in body-fixed axes, z = spin axis. */
  const local = (latDeg: number): { e: [number, number, number]; n: [number, number, number]; u: [number, number, number] } => {
    const c = Math.cos(latDeg * DEG);
    const s = Math.sin(latDeg * DEG);
    return { e: [0, 1, 0], n: [-s, 0, c], u: [c, 0, s] };
  };
  const vec = (a: [number, number, number]): { x: number; y: number; z: number } => ({ x: a[0], y: a[1], z: a[2] });
  const dot = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number => a.x * b.x + a.y * b.y + a.z * b.z;
  /** Unit direction at azimuth (clockwise from north) and elevation, deg. */
  const towards = (f: ReturnType<typeof local>, azDeg: number, elDeg: number): { x: number; y: number; z: number } => {
    const ce = Math.cos(elDeg * DEG);
    const k = [Math.sin(azDeg * DEG) * ce, Math.cos(azDeg * DEG) * ce, Math.sin(elDeg * DEG)];
    return { x: f.e[0] * k[0]! + f.n[0] * k[1]! + f.u[0] * k[2]!, y: f.e[1] * k[0]! + f.n[1] * k[1]! + f.u[1] * k[2]!, z: f.e[2] * k[0]! + f.n[2] * k[1]! + f.u[2] * k[2]! };
  };

  it('under a low sun u is horizontal and across the azimuth, v upwards in the plane of the sun: at every latitude and azimuth', () => {
    // (The map is narrower along v by about the sine of the sun's elevation. With u across the spin axis
    // instead - nearly vertical for a sun in the west at 19 deg north - the narrow axis lay across the
    // azimuth and a texel was a needle of 175 m x 25 km on the ground: the comb behind every cloud.)
    for (const lat of [-60, -19, 0, 19, 45, 80]) {
      const f = local(lat);
      for (const az of [0, 45, 90, 180, 270, 315]) {
        for (const el of [3, 4, 10, 30, 55]) {
          const dir = towards(f, az, el);
          const { u, v } = cloudShadowAxes(vec(f.u), dir, { x: 0, y: 0, z: 1 });
          const where = `latitude ${lat}, azimuth ${az}, elevation ${el}`;
          expect(Math.abs(dot(u, vec(f.u))), `u horizontal: ${where}`).toBeLessThan(1e-9);
          expect(Math.abs(dot(u, dir)), `u across the sun: ${where}`).toBeLessThan(1e-9);
          expect(Math.abs(Math.hypot(u.x, u.y, u.z) - 1)).toBeLessThan(1e-9);
          expect(Math.abs(dot(v, dir)), `v across the sun: ${where}`).toBeLessThan(1e-9);
          // v points upwards, at the sun's elevation from the vertical: one texel along v is 1 / sin(elevation)
          // texels along the ground, along the azimuth and nowhere else.
          expect(dot(v, vec(f.u)), `v upwards: ${where}`).toBeCloseTo(Math.cos(el * DEG), 9);
        }
      }
    }
  });

  it('under a sun near the zenith the axes stay orthonormal and change over without a jump in direction', () => {
    const f = local(19);
    let last: { x: number; y: number; z: number } | null = null;
    for (let el = 55; el <= 89.5; el += 0.5) {
      const dir = towards(f, 250, el);
      const { u, v } = cloudShadowAxes(vec(f.u), dir, { x: 0, y: 0, z: 1 });
      expect(Math.abs(Math.hypot(u.x, u.y, u.z) - 1)).toBeLessThan(1e-9);
      expect(Math.abs(dot(u, dir))).toBeLessThan(1e-9);
      expect(Math.abs(dot(u, v))).toBeLessThan(1e-9);
      if (last) expect(dot(u, last), `elevation ${el}`).toBeGreaterThan(0.98);
      last = u;
    }
  });
});

describe('cloud noise helpers', () => {
  it('equalise makes any distribution uniform and keeps the order', () => {
    const n = 20000;
    const v = new Float32Array(n);
    for (let i = 0; i < n; i++) v[i] = ((Math.sin(i * 12.9898) * 43758.5453) % 1) ** 2 * 0.6 + 0.2;
    for (let i = 0; i < n; i++) v[i] = Math.abs(v[i]!) % 1;
    const before = Float32Array.from(v);
    equalise(v);
    const hist = new Array<number>(10).fill(0);
    for (const x of v) hist[Math.min(9, Math.floor(x * 10))]! += 1 / n;
    for (const h of hist) expect(h).toBeCloseTo(0.1, 1);
    // A threshold at 1 - c selects the fraction c.
    for (const c of [0.1, 0.35, 0.8]) {
      let above = 0;
      for (const x of v) if (x > 1 - c) above++;
      expect(above / n).toBeCloseTo(c, 2);
    }
    // Monotonic: order of any two samples is preserved.
    for (let i = 1; i < 500; i++) {
      if (before[i]! > before[i - 1]! + 1e-3) expect(v[i]!).toBeGreaterThanOrEqual(v[i - 1]!);
    }
  });

  it('downsampling a volume averages 2 x 2 x 2 blocks and lowers the spread', () => {
    const n = 8;
    const src = new Float32Array(n * n * n * 2);
    for (let i = 0; i < n * n * n; i++) {
      src[i * 2] = (i * 7919) % 13 / 12;
      src[i * 2 + 1] = 0.25;
    }
    const half = downsampleVolume(src, n, 2);
    expect(half.length).toBe(4 * 4 * 4 * 2);
    let sum = 0;
    for (let k = 0; k < 8; k++) sum += src[(((k >> 2) * n + ((k >> 1) & 1)) * n + (k & 1)) * 2]!;
    expect(half[0]).toBeCloseTo(sum / 8, 6);
    expect(half[1]).toBeCloseTo(0.25, 6);
    expect(channelStd(half, 2, 0)).toBeLessThan(channelStd(src, 2, 0));
    expect(channelStd(src, 2, 1)).toBeCloseTo(0, 6);
  });
});

describe('reference atmosphere (float64 model)', () => {
  it('reddens the sun at the horizon and barely dims it at the zenith', () => {
    const body = Object.values(defs.bodies).find((b) => b.render.atmosphere)!;
    const a = referenceAtmosphere(body.radius, body.render.atmosphere!);
    const zenith = transmittanceToTop(a, 0, 1);
    // (Red band: Rayleigh 0.057 + aerosol 0.028 + ozone 0.041 of optical depth at the zenith.)
    expect(zenith[0]).toBeGreaterThan(0.85);
    expect(zenith[2]).toBeGreaterThan(0.6);
    expect(zenith[0]).toBeGreaterThan(zenith[2]);
    const horizon = transmittanceToTop(a, 0, 0.02);
    expect(horizon[0] / Math.max(horizon[2], 1e-12)).toBeGreaterThan(3);
    // Below the horizon: the planet's shadow.
    expect(transmittanceToTop(a, 0, -0.01)).toEqual([0, 0, 0]);
    expect(hitsGround(a, 10000, -0.1)).toBe(true);
    expect(hitsGround(a, 10000, -0.01)).toBe(false);
    expect(distanceToTop(a, 0, 1)).toBeCloseTo(body.render.atmosphere!.topAltitude, 3);
  });

  it('optical depth of the vertical Rayleigh column is beta x scale height', () => {
    const body = Object.values(defs.bodies).find((b) => b.render.atmosphere)!;
    const d = body.render.atmosphere!;
    const a = referenceAtmosphere(body.radius, { ...d, mieScattering: 0, mieAbsorption: 0, absorberAbsorption: [0, 0, 0] });
    const tau = opticalDepth(a, 0, 1, d.topAltitude, 2000);
    for (let c = 0; c < 3; c++) expect(tau[c]! / (d.rayleighScattering[c]! * d.rayleighScaleHeight)).toBeCloseTo(1, 3);
    expect(mediumAt(a, d.rayleighScaleHeight).scatR[1]).toBeCloseTo(d.rayleighScattering[1] / Math.E, 12);
  });

  it('multi-scattering transfer is positive, grows with the sun and vanishes at night', () => {
    const body = Object.values(defs.bodies).find((b) => b.render.atmosphere)!;
    const a = referenceAtmosphere(body.radius, body.render.atmosphere!);
    const noon = multiScatter(a, 1000, 1, 6, 12);
    const low = multiScatter(a, 1000, 0.1, 6, 12);
    const night = multiScatter(a, 1000, -0.5, 6, 12);
    expect(noon[2]).toBeGreaterThan(0);
    expect(luminanceOf(noon)).toBeGreaterThan(luminanceOf(low));
    expect(luminanceOf(night)).toBe(0);
    // An order-of-magnitude anchor: tenths of a steradian^-1 at noon near the ground.
    expect(luminanceOf(noon)).toBeGreaterThan(0.02);
    expect(luminanceOf(noon)).toBeLessThan(0.5);
  });

  it('clear noon sky: zenith luminance of a few thousand cd/m^2, a brighter horizon, blue', () => {
    const body = Object.values(defs.bodies).find((b) => b.render.atmosphere)!;
    const a = referenceAtmosphere(body.radius, body.render.atmosphere!);
    const sun: [number, number, number] = [1.036 * 128000, 0.994 * 128000, 0.953 * 128000];
    const muS = Math.sin((70 * Math.PI) / 180);
    const ms = (h: number, m: number): [number, number, number] => multiScatter(a, h, m, 4, 8);
    const cache = new Map<string, [number, number, number]>();
    const cached = (h: number, m: number): [number, number, number] => {
      const key = `${Math.round(h / 4000)}:${Math.round(m * 20)}`;
      let v = cache.get(key);
      if (!v) cache.set(key, (v = ms(Math.round(h / 4000) * 4000, Math.round(m * 20) / 20)));
      return v;
    };
    const zenith = skyRadiance(a, 2, 1, muS, muS, sun, { steps: 80, multiScatter: cached });
    const horizon = skyRadiance(a, 2, 0.03, muS, 0.03 * muS, sun, { steps: 120, multiScatter: cached });
    const lz = luminanceOf(zenith.luminance);
    expect(lz).toBeGreaterThan(4000 / 1.5);
    expect(lz).toBeLessThan(8000 * 1.5);
    expect(luminanceOf(horizon.luminance) / lz).toBeGreaterThan(2);
    expect(zenith.luminance[2]).toBeGreaterThan(zenith.luminance[0] * 1.5);
  });
});
