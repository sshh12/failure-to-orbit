/** The cloud of a launch as the player sees it: how large it is, where it stands, and that it is the same for everybody. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { FrameContext } from '@/core/contracts/render';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { DEG, quat, v3, type Vec3 } from '@/core/math';
import { loadVfxData, type VfxData } from '@/render/vfx';
import { BILLOW_FLOATS, PadCloud, type CloudAir, type CloudJet } from '@/render/vfx/billows';
import { inFrame, LaunchJets } from '@/render/vfx/launchJets';
import type { PlacedCluster } from '@/render/vfx/plumes';

const AIR: CloudAir = { pressure: 101325, density: 1.2, gravity: 9.81, wind: [6, 3] };
const MOST = 1024;
const cloudOf = (): PadCloud => new PadCloud({ soot: 0.012, steam: 0.022 });

interface Rocket { key: string; thrust: number; mount: number; radius: number; under: CloudJet['mount'] }
const HEAVY: Rocket = { key: 'heavy', thrust: 37.6e6, mount: 18, radius: 4.6, under: { x: 0, z: 0, dir: [0, 1], reach: 78, halfWidth: 6, trench: true } };
const SMALL: Rocket = { key: 'small', thrust: 400e3, mount: 4, radius: 0.8, under: { x: 0, z: 0, dir: [0, 1], reach: 26, halfWidth: 1.6, trench: true } };
/** Three seconds in the clamps, then up at 3 m/s^2. */
const climb = (t: number): number => 1.5 * Math.max(0, t - 3) ** 2;
const jets = (r: Rocket, t: number): CloudJet[] => {
  const flow = r.thrust / 2750;
  return t <= 0 ? [] : [{ key: r.key, x: 0, z: 0, height: r.mount + climb(t), climb: climb(t), radius: r.radius, thrust: r.thrust, speed: 2750, soot: 8 * flow, steam: 40 * flow * Math.min(1, t / 1.5) * (t < 14 ? 1 : Math.exp((14 - t) / 2)), mount: r.under }];
};
/** What a picture shows of one billow: middle and radius, m; how many mean free paths deep it is, how firm its skin; its number, that of a body from 1 on. */
interface Billow { id: number; x: number; y: number; z: number; r: number; deep: number; firm: number }
const buffer = new Float32Array(1536 * BILLOW_FLOATS);
const drawn = (cloud: PadCloud, most = MOST): Billow[] => {
  const n = cloud.pack(buffer, most);
  return Array.from({ length: n }, (_, i) => {
    const [x, y, z, r, , , , , soot, steam, id, firm] = buffer.subarray(i * BILLOW_FLOATS) as unknown as number[];
    return { id: id!, x: x!, y: y!, z: z!, r: r!, deep: (soot! + steam!) * r!, firm: firm! };
  });
};
/** Those one can see, not the thinnest haze (half the light goes through that), and of one without a skin the middle part. */
const seen = (all: Billow[]): Billow[] => all.filter((b) => b.deep > 0.4).map((b) => ({ ...b, r: b.r * (b.firm > 0.1 ? 1 : 0.6) }));
const top = (all: Billow[]): number => Math.max(...seen(all).map((b) => b.y + b.r));
const half = (all: Billow[]): number => Math.max(...seen(all).map((b) => Math.abs(b.z) + b.r));

/** One picture after the other, as the game draws them. */
const fly = (r: Rocket, seconds: number, fps = 60, air = AIR, cloud = cloudOf()): PadCloud => {
  for (let n = 1; n <= Math.round(seconds * fps); n++) { cloud.advance(1 / fps, jets(r, n / fps), air); cloud.pack(buffer, MOST); }
  return cloud;
};

/** As many billows as each quality level has. */
const LEVELS = [1536, MOST, 448, 256];
/** One launch of the heavy one for each level: what is drawn at some seconds; and of the first half minute the longest list, and by how much the radius and the skin of one billow changed at most from a picture to the next. */
interface Flight { at: Map<number, Billow[]>; longest: number; radius: number; skin: number }
const flights = new Map<number, Flight>();
const flight = (most: number): Flight => {
  const known = flights.get(most);
  if (known) return known;
  const f: Flight = { at: new Map(), longest: 0, radius: 0, skin: 0 };
  const c = cloudOf();
  let before = new Map<number, [number, number]>();
  for (let n = 1; n <= 62 * 60; n++) {
    c.advance(1 / 60, jets(HEAVY, n / 60), AIR);
    const count = c.pack(buffer, most);
    if (n <= 30 * 60) {
      const now = new Map<number, [number, number]>();
      for (let o = 0; o < count * BILLOW_FLOATS; o += BILLOW_FLOATS) {
        const id = buffer[o + 10]!, r = buffer[o + 3]!, firm = buffer[o + 11]!;
        const was = before.get(id);
        now.set(id, [r, firm]);
        f.radius = Math.max(f.radius, Math.abs(r - (was?.[0] ?? 0)));
        if (was) f.skin = Math.max(f.skin, Math.abs(firm - was[1]));
      }
      for (const [id, [r]] of before) if (!now.has(id)) f.radius = Math.max(f.radius, r);
      before = now;
      f.longest = Math.max(f.longest, count);
    }
    if (n % 60 === 0) f.at.set(n / 60, drawn(c, most));
  }
  flights.set(most, f);
  return f;
};
const after = (seconds: number, most = MOST): Billow[] => flight(most).at.get(seconds)!;

describe('the cloud of a launch', () => {
  it('is as wide as in the photographs of a moon rocket ten and twenty seconds after ignition, and high to a third; a small one stays small', () => {
    for (const [seconds, wide, high] of [[10, 320, 215], [20, 520, 405]] as const) {
      expect(Math.abs(half(after(seconds)) / wide - 1), `half its width after ${seconds} s`).toBeLessThan(0.15);
      expect(Math.abs(top(after(seconds)) / high - 1), `its top after ${seconds} s`).toBeLessThan(0.33);
    }
    const small = drawn(fly(SMALL, 10));
    expect(top(small)).toBeGreaterThan(30);
    expect(top(small)).toBeLessThan(110);
  });

  it('is solid gas nearly to its top, and that of a small rocket is solid too, not a handful of balls in a haze', () => {
    const solid = (all: Billow[]): Billow[] => all.filter((b) => b.firm > 0.3);
    const large = after(20, 1536);
    expect(top(solid(large)) / top(large)).toBeGreaterThan(0.75);
    for (const seconds of [3, 4, 5]) expect(half(solid(drawn(fly(SMALL, seconds)))), `${seconds} s`).toBeGreaterThan(15);
  });

  it('stays one cloud when a rocket has only burned in its clamps: its two banks do not run away from the pad', () => {
    const c = cloudOf();
    for (let n = 1; n <= 24 * 60; n++) {
      c.advance(1 / 60, n <= 8 * 60 ? jets(HEAVY, n / 60).map((j) => ({ ...j, height: HEAVY.mount, climb: 0 })) : [], AIR);
      c.pack(buffer, MOST);
    }
    const low = seen(drawn(c)).filter((b) => b.y - b.r < 20);
    const [south, north] = [Math.max(...low.filter((b) => b.z < 0).map((b) => b.z + b.r)), Math.min(...low.filter((b) => b.z > 0).map((b) => b.z - b.r))];
    expect(north - south).toBeLessThan(150);
  });

  it('comes out of the trench while the rocket stands, and wells up on the pad when it has climbed', () => {
    const volume = (all: Billow[]): number => all.reduce((s, b) => s + b.r ** 3, 0);
    const early = seen(after(3));
    expect(volume(early.filter((b) => Math.hypot(b.x, b.z) < 60)) / volume(early)).toBeLessThan(0.25);
    expect(seen(after(10)).filter((b) => Math.hypot(b.x, b.z) < 90 && b.y > 25).length).toBeGreaterThan(20);
  });

  it('raises a tower out of a lower bank on each side of the pad, with billows of all sizes on them', () => {
    const at = seen(after(13));
    const height = (from: number, to: number): number => Math.max(0, ...at.filter((b) => b.z + b.r > from && b.z - b.r < to).map((b) => b.y + b.r));
    // (The bank by itself is what has run ahead of the tower.)
    const [north, south] = [Math.max(...at.map((b) => b.z + b.r)), Math.min(...at.map((b) => b.z - b.r))];
    const towers = [height(60, 1e3), height(-1e3, -60)] as const;
    for (const [tower, bank] of [[towers[0], height(0.8 * north, 1e3)], [towers[1], height(-1e3, 0.8 * south)]] as const) {
      expect(bank).toBeGreaterThan(20);
      expect(tower / bank).toBeGreaterThan(1.3);
      expect(tower / height(-10, 10)).toBeGreaterThan(1.5);
    }
    expect(Math.abs(towers[0] - towers[1]) / Math.max(...towers)).toBeGreaterThan(0.02);
    const sizes = at.map((b) => b.r).sort((p, q) => p - q);
    expect(sizes[Math.floor(0.95 * sizes.length)]! / sizes[Math.floor(0.05 * sizes.length)]!).toBeGreaterThan(6);
  });

  it('is the same at 60 and at 144 pictures a second, and stands still while the game is paused', () => {
    const [a, b] = [after(9), drawn(fly(HEAVY, 9, 144))];
    expect(b.length).toBe(a.length);
    expect(Math.max(...a.map((p, i) => Math.hypot(p.x - b[i]!.x, p.y - b[i]!.y, p.z - b[i]!.z)))).toBeLessThan(0.5);
    const c = fly(HEAVY, 5);
    const before = drawn(c);
    c.advance(0, jets(HEAVY, 5), AIR);
    expect(drawn(c)).toEqual(before);
  });

  it('is the same for one who joins ten seconds after lift-off, as soon as it is there: within a second, and all of it at once', () => {
    const late = cloudOf();
    late.recall(13, (t) => jets(HEAVY, 13 + t), AIR);
    let n = 0;
    do {
      expect(late.owes).toBe(true);
      expect(late.empty).toBe(false);
      expect(drawn(late)).toHaveLength(0);
      n++;
      late.advance(1 / 60, jets(HEAVY, 13 + n / 60), AIR);
    } while (late.owes && n < 60);
    expect(late.owes).toBe(false);
    const there = drawn(fly(HEAVY, 13 + n / 60));
    for (const size of [top, half]) expect(Math.abs(size(drawn(late)) / size(there) - 1)).toBeLessThan(0.15);
  });

  it('thins out where it stands when it has to make room, and is whole again for the next one', () => {
    const c = fly(HEAVY, 9);
    const whole = drawn(c);
    c.fade = 0.5;
    const thin = drawn(c);
    expect(thin.map((b) => b.r)).toEqual(whole.map((b) => b.r));
    thin.forEach((b, i) => expect(b.deep).toBeCloseTo(0.5 * whole[i]!.deep, 4));
    c.fade = 0;
    expect(seen(drawn(c))).toHaveLength(0);
    c.clear();
    expect(seen(drawn(fly(HEAVY, 9, 60, AIR, c))).length).toBe(seen(whole).length);
  });

  it('drifts with the wind when the rocket is gone, and is gone itself after some minutes', () => {
    const c = fly(HEAVY, 20);
    const middle = (): number => { drawn(c); return c.bounds.x; };
    const x = middle();
    for (let t = 0; t < 40; t += 0.1) c.advance(0.1, [], AIR);
    expect(middle() - x).toBeGreaterThan(60);
    for (let t = 0; t < 240; t += 0.1) c.advance(0.1, [], AIR);
    expect(seen(drawn(c))).toHaveLength(0);
  });

  it('comes a second time for a second launch from the same pad', () => {
    const c = fly(HEAVY, 16);
    for (let t = 0; t < 60; t += 0.1) c.advance(0.1, [], AIR);
    const onPad = (): number => seen(drawn(c)).filter((b) => Math.hypot(b.x, b.z) < 200 && b.y < 60).length;
    const left = onPad();
    fly({ ...HEAVY, key: 'next' }, 6, 60, AIR, c);
    expect(onPad()).toBeGreaterThan(left + 100);
  });

  it('still comes out of the pad after two minutes in the clamps', () => {
    const c = cloudOf();
    const atMouths = (): number => seen(drawn(c)).filter((b) => Math.hypot(b.x, Math.abs(b.z) - HEAVY.under!.reach) < 60).reduce((sum, b) => sum + b.r ** 2, 0);
    let early = 0;
    for (let n = 1; n <= 120 * 10; n++) {
      c.advance(0.1, jets(HEAVY, n / 10).map((j) => ({ ...j, height: HEAVY.mount, climb: 0 })), AIR);
      c.pack(buffer, MOST);
      if (n === 300) early = atMouths();
    }
    expect(atMouths()).toBeGreaterThan(0.6 * early);
  });

  it('is not there where there is hardly any air: a jet spreads and shows nothing', () => {
    const lander = (t: number): CloudJet[] => [{ key: 'lander', x: 0, z: 0, height: Math.max(3, 40 - 6 * t), climb: 0, radius: 0.6, thrust: 50e3, speed: 3000, soot: 130, steam: 0, mount: null }];
    const c = cloudOf();
    for (let t = 0; t < 8; t += 1 / 60) c.advance(1 / 60, lander(t), { pressure: 636, density: 0.016, gravity: 3.7, wind: [0, 0] });
    expect(seen(drawn(c))).toHaveLength(0);
    for (let t = 0; t < 8; t += 1 / 60) c.advance(1 / 60, lander(t), { pressure: 0, density: 0, gravity: 1.6, wind: [0, 0] });
    expect(seen(drawn(c))).toHaveLength(0);
  });

  it('never has more billows than the setting allows, and keeps its size with few', () => {
    const c = fly(HEAVY, 12);
    expect(c.pack(buffer, 256)).toBeLessThanOrEqual(256);
    for (const size of [top, half]) expect(size(after(12, 256)) / size(after(12))).toBeGreaterThan(0.7);
  });
});

describe('to the eye the gas is one', () => {
  it.each(LEVELS)('with %i billows nothing comes, goes or changes its size or its skin within a picture', (most) => {
    const { longest, radius, skin } = flight(most);
    expect(longest).toBeLessThan(most);
    expect(radius).toBeLessThan(1.5);
    expect(skin).toBeLessThan(0.1);
  });

  it.each(LEVELS)('with %i billows no ball stands alone, neither while it is young nor when it is old', (most) => {
    const touches = (b: Billow) => (o: Billow): boolean => o !== b && Math.hypot(o.x - b.x, o.y - b.y, o.z - b.z) < o.r + b.r;
    for (const seconds of [16, 24, 36, 48]) {
      const bodies = after(seconds, most).filter((b) => b.id >= 1 && b.deep > 0.4);
      const skins = bodies.filter((b) => b.firm > 0.3);
      // (The last skins stand in the haze of those that have lost theirs.)
      const others = seconds < 40 ? skins : bodies;
      if (seconds < 40) expect(skins.length).toBeGreaterThan(15);
      expect(skins.filter((b) => !others.some(touches(b))).length, `${seconds} s`).toBe(0);
    }
  });

  it.each(LEVELS)('with %i billows it begins crisp and turns to soft vapour as it ages', (most) => {
    // (How firm the skins are that fill the view: by their area.)
    const crisp = (seconds: number): number => {
      const bodies = after(seconds, most).filter((b) => b.id >= 1 && b.deep > 0.4);
      return bodies.reduce((sum, b) => sum + b.firm * b.r ** 2, 0) / bodies.reduce((sum, b) => sum + b.r ** 2, 0);
    };
    const [young, middle, old] = [crisp(9), crisp(24), crisp(40)];
    expect(young).toBeGreaterThan(0.7);
    expect(middle).toBeLessThan(young);
    expect(old).toBeLessThan(0.6 * young);
  });

  it.each(LEVELS)('with %i billows the last skins go together: no few balls are left in the haze', (most) => {
    const few = [...flight(most).at].filter(([seconds, all]) => {
      const skins = all.filter((b) => b.id >= 1 && b.deep > 0.4 && b.firm > 0.3).length;
      return seconds > 30 && skins > 0 && skins < 5;
    });
    expect(few.length).toBeLessThan(4);
    expect(after(62, most).some((b) => b.firm > 0.3)).toBe(false);
  });

  it.each(LEVELS)('with %i billows two low banks run without a gap from the mouths of the trench outwards, and keep to the ground', (most) => {
    const at = after(16, most).filter((b) => b.firm > 0.3);
    for (const side of [1, -1]) for (let z = 80; z <= 220; z += 10) {
      expect(at.some((b) => Math.abs(b.z - side * z) < b.r && b.y - Math.sqrt(b.r ** 2 - (b.z - side * z) ** 2) < 8), `${side * z} m`).toBe(true);
    }
  });
});

describe('what burns over which ground', () => {
  let defs: DefLibrary;
  let data: VfxData;
  beforeAll(async () => {
    defs = await loadDefs(fsDefSource());
    data = loadVfxData(defs);
  });

  /** A craft with one engine `up` metres over a place of its body, blowing straight down; the eye stands 300 m beside it. */
  const scene = (bodyId: string, dir: Vec3, radius: number, up: number, eye = v3.add(v3.scale(dir, radius + up), v3.scale(v3.normalize(v3.cross(dir, v3.unitZ())), 300)), id = 'craft', density = 1.2): { frame: FrameContext; clusters: PlacedCluster[] } => {
    const at = v3.scale(dir, radius + up);
    const look = { ground: { smoke: 1, dust: 1 }, light: { efficacy: 1, color: [1, 1, 1], vacuum: 1 } };
    const frame = {
      snapshot: { bodies: [{ id: bodyId }], vessels: [{ id, bodyId, aero: { airDensity: density, pressure: 84437 * density } }] },
      bodyPose: () => ({ centerRelCam: v3.neg(eye), qFixedToRoot: quat.identity() }),
    } as unknown as FrameContext;
    const cluster = { key: `${id}|engine`, kind: 'engine', vesselId: id, look, thrust: 7e6, massFlow: 2500, merged: null, nozzles: [{ exitRadius: 1.2, shape: { coreLength: 20 } }] };
    return { frame, clusters: [{ cluster, originRelCam: v3.sub(at, eye), axisX: v3.neg(dir) }] as unknown as PlacedCluster[] };
  };
  const padWithTrench = (): { bodyId: string; dir: Vec3; radius: number; mount: number } => {
    for (const site of Object.values(defs.sites)) for (const pad of padsOf(site)) {
      const at = padLocationOf(site, pad.id);
      if (typeof at.padElevation === 'number' && pad.structures.some((s) => data.padSmoke.trenchModels.includes(s.model))) return { bodyId: site.bodyId, dir: latLonToDir(at.latDeg * DEG, at.lonDeg * DEG), radius: defs.bodies[site.bodyId]!.radius + at.padElevation, mount: pad.mountHeight };
    }
    throw new Error('no pad with a trench');
  };

  it('gives a craft on a pad that pad\'s trench and, after a moment, its water; the water runs again for the next launch', () => {
    const pad = padWithTrench();
    const law = new LaunchJets(defs, data);
    const go = (up: number, dt: number) => { const s = scene(pad.bodyId, pad.dir, pad.radius, up); return law.update(s.frame, s.clusters, dt, true)!; };
    let at = go(pad.mount, 0.1);
    for (let i = 0; i < 40; i++) at = go(pad.mount, 0.1);
    expect(at.jets).toHaveLength(1);
    expect(at.jets[0]!.mount!.trench).toBe(true);
    expect(at.jets[0]!.mount!.reach).toBeGreaterThan(at.jets[0]!.mount!.halfWidth);
    expect(at.jets[0]!.steam).toBeGreaterThan(at.jets[0]!.soot);
    for (let i = 0; i < 300; i++) at = go(pad.mount, 0.1);
    expect(at.jets[0]!.steam).toBeLessThan(at.jets[0]!.soot);
    const s = scene(pad.bodyId, pad.dir, pad.radius, pad.mount);
    for (let i = 0; i < 40; i++) law.update(s.frame, [], 0.1, true);
    for (let i = 0; i < 40; i++) at = go(pad.mount, 0.1);
    expect(at.jets[0]!.steam).toBeGreaterThan(at.jets[0]!.soot);
  });

  it('leaves the mouths of a trench where the pad has them while a craft burns beside it, and sends none of that gas through', () => {
    const pad = padWithTrench();
    const law = new LaunchJets(defs, data);
    const east = v3.normalize(v3.cross(v3.unitZ(), pad.dir));
    const c = cloudOf();
    for (let i = 0; i < 240; i++) {
      const s = scene(pad.bodyId, v3.normalize(v3.addScaled(v3.scale(pad.dir, pad.radius), east, 150 + i / 60)), pad.radius, 20);
      const at = law.update(s.frame, s.clusters, 1 / 60, true)!;
      expect(Math.hypot(at.jets[0]!.mount!.x, at.jets[0]!.mount!.z)).toBeLessThan(1);
      expect(at.jets[0]!.x).toBeCloseTo(150 + i / 60, 0);
      c.advance(1 / 60, at.jets, AIR);
    }
    const all = drawn(c);
    expect(all.length).toBeGreaterThan(50);
    // The gas lies round the craft, not at the mouths; and it is smoke alone, without the pad's water.
    expect(all.filter((b) => Math.hypot(b.x - 152, b.z) < 80).length / all.length).toBeGreaterThan(0.9);
    expect(c.sooty).toBeGreaterThan(0.99);
  });

  it('shows one who comes while a rocket climbs the cloud at the pad it left', () => {
    for (const site of Object.values(defs.sites)) for (const pad of padsOf(site)) {
      const loc = padLocationOf(site, pad.id);
      if (typeof loc.padElevation !== 'number') continue;
      const dir = latLonToDir(loc.latDeg * DEG, loc.lonDeg * DEG);
      const radius = defs.bodies[site.bodyId]!.radius + loc.padElevation;
      const law = new LaunchJets(defs, data);
      for (let i = 0; i < 2; i++) {
        const up = pad.mountHeight + 1.5 * (40 + i / 60) ** 2;
        const s = scene(site.bodyId, dir, radius, up);
        const at = law.update(s.frame, s.clusters, i ? 1 / 60 : 0, false)!;
        const pose = s.frame.bodyPose(site.bodyId);
        expect(v3.dist(at.frame.origin, v3.add(pose.centerRelCam, v3.scale(dir, radius))), pad.id).toBeLessThan(1);
      }
    }
  });

  it('gives the second rocket of a pad the air of the ground, however high the first still burns', () => {
    const pad = padWithTrench();
    const law = new LaunchJets(defs, data);
    const eye = v3.add(v3.scale(pad.dir, pad.radius + 50), v3.scale(v3.normalize(v3.cross(pad.dir, v3.unitZ())), 1500));
    const both = (high: number, density: number) => {
      const [a, b] = [scene(pad.bodyId, pad.dir, pad.radius, high, eye, 'first', density), scene(pad.bodyId, pad.dir, pad.radius, pad.mount, eye, 'second')];
      const vessels = [...a.frame.snapshot.vessels, ...b.frame.snapshot.vessels];
      return law.update({ ...b.frame, snapshot: { ...b.frame.snapshot, vessels } } as FrameContext, [...a.clusters, ...b.clusters], 1 / 60, true)!;
    };
    both(pad.mount, 1.2);
    for (const [high, density] of [[3000, 0.83], [25000, 0.05]] as const) {
      const at = both(high, density);
      expect(at.air.density).toBeCloseTo(1.2, 3);
      expect(at.jets.map((j) => j.key)).toEqual(['second']);
      // And its cloud is lit by its own flame.
      expect(at.flame!.a.y).toBeLessThan(100);
    }
  });

  it('knows from a rocket on its way up how long ago it left', () => {
    const pad = padWithTrench();
    const law = new LaunchJets(defs, data);
    const height = (t: number): number => pad.mount + 1.5 * t * t;
    let since = null;
    for (let i = 0; i < 3 && !since; i++) { const s = scene(pad.bodyId, pad.dir, pad.radius, height(10 + 0.02 * i)); since = law.update(s.frame, s.clusters, i ? 0.02 : 0, false)?.since ?? null; }
    expect(since!.seconds).toBeGreaterThan(11);
    expect(since!.seconds).toBeLessThan(15);
    expect(since!.jetsAt(-since!.seconds + 1)[0]!.climb).toBe(0);
    expect(since!.jetsAt(0)[0]!.climb).toBeCloseTo(150, -1);
  });

  it('keeps the flame of a craft over its place in the axes of the place', () => {
    const pad = padWithTrench();
    const s = scene(pad.bodyId, pad.dir, pad.radius, 60);
    const at = new LaunchJets(defs, data).update(s.frame, s.clusters, 0.1, false)!;
    expect(at.flame!.a.y).toBeGreaterThan(at.flame!.b.y);
    expect(at.flame!.b.y).toBeGreaterThanOrEqual(0);
    expect(inFrame(at.frame, at.frame.up).y).toBeCloseTo(1, 6);
  });
});
