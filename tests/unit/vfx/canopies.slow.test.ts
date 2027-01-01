/**
 * What becomes of a parachute when the craft under it is down: the canopy goes on from where it hung, comes down beside the
 * craft, lies on the sea or the ground there and never under it, and its end is not seen. Flown here with a craft that falls,
 * stops at the surface and then rides the swell with its lines pointing straight down, as the simulation reports them. Heights
 * are measured over the body's own sea and terrain, not over what the canopies take for it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ModuleDef } from '@/core/contracts/defs';
import type { FrameContext } from '@/core/contracts/render';
import type { PartSnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { oceanSwellHeight } from '@/core/geo/oceanSwell';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { loadVfxData, type VfxData } from '@/render/vfx';
import { canopyProfile, CLOTH_SOFT, clearance, clothDrag, clothLift, type CanopyProfile } from '@/render/vfx/canopyModel';
import { CanopyField, type CanopyPlacement } from '@/render/vfx/chutes';
import { EffectDomain } from '@/render/vfx/domain';

type Chute = Extract<ModuleDef, { type: 'parachute' }>;
let defs: DefLibrary;
let data: VfxData;
let base: SimSnapshot;
let part: string;

beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
  data = loadVfxData(defs);
  base = createFakeSim(defs, { scene: 'pad' }).peek();
  part = Object.keys(defs.parts).find((id) => defs.parts[id]!.modules.some((m) => m.type === 'parachute' && m.mode === 'main'))!;
});

const chuteOf = (mode: Chute['mode']): Chute => defs.parts[part]!.modules.find((m): m is Chute => m.type === 'parachute' && m.mode === mode)!;
const UP = v3.unitX();

/** Shapes of the cloth worked out so far. */
const profiles = new Map<string, CanopyProfile>();

/** Height of the terrain over the reference radius `east` and `north` of the place, t seconds into the flight, m. */
type Terrain = (east: number, north: number, t: number) => number;

interface Flight {
  body?: string;
  mode?: Chute['mode'];
  /** Height at the start, m, speed of the fall, m/s, and the terrain, land or sea bed (none: the open sea). */
  from?: number;
  fall?: number;
  terrain?: Terrain;
  /** Whether the effects are told the terrain's heights. */
  told?: boolean;
  /** The craft the viewer flies stands on a plateau this high, 2 km from here, m. */
  viewer?: number;
  /** Seconds after the touch-down at which the canopies are let go of. */
  cut?: number;
  dt?: number;
  /** The moment of the swell it begins in, s. */
  ut?: number;
}

/** A craft under one set of open canopies over the body's equator, its scene, and what is drawn of the canopies in it. */
class Splashdown {
  readonly field: CanopyField;
  private readonly domain = new EffectDomain();
  readonly dt: number;
  t = 0;
  /** Time of the touch-down (null: in the air), height of the craft over the reference radius. */
  touched: number | null = null;
  height: number;
  looksAway = false;
  drawn: CanopyPlacement[] = [];
  craft: Vec3 = v3.zero();
  private readonly eye: Vec3;

  constructor(private readonly f: Flight) {
    this.dt = f.dt ?? 1 / 60;
    this.height = this.surface(UP) + (f.from ?? 5);
    this.eye = v3.add(v3.scale(UP, this.radius + (f.terrain?.(0, 0, 0) ?? 0) + 10), { x: 0, y: -150, z: 0 });
    this.field = new CanopyField(defs, data, f.told === false ? undefined : (_body, dir) => this.land(dir));
  }

  private get radius(): number {
    return defs.bodies[this.f.body ?? 'earth']!.radius;
  }
  private land(dir: Vec3): number {
    const [east, north] = [dir.y * this.radius, dir.z * this.radius];
    if (this.f.viewer !== undefined && east > 1500) return this.f.viewer;
    return this.f.terrain?.(east, north, this.t) ?? -4000;
  }
  /** Of the ground or the sea under a direction, m over the reference radius. */
  private surface(dir: Vec3): number {
    const { ocean, mu, radius } = defs.bodies[this.f.body ?? 'earth']!;
    return Math.max(this.land(dir), ocean ? oceanSwellHeight(ocean.swell, mu / (radius * radius), radius, dir, (this.f.ut ?? 0) + this.t) : -Infinity);
  }

  get cut(): boolean {
    return this.touched !== null && this.f.cut !== undefined && this.t - this.touched >= this.f.cut;
  }

  private vessel(id: string, r: Vec3, v: Vec3, modules: PartSnapshot['modules'], on: 'air' | 'water' | 'ground'): VesselSnapshot {
    const body = defs.bodies[this.f.body ?? 'earth']!;
    return {
      ...base.vessels[0]!,
      id,
      bodyId: body.id,
      parts: [{ ...base.vessels[0]!.parts[0]!, def: part, instanceId: 'capsule', localPos: v3.zero(), localRot: quat.identity(), modules }],
      boundingRadius: 3,
      q: quat.fromTo(v3.unitY(), UP),
      r,
      v,
      rRoot: r,
      vRoot: v,
      contact: { anyContact: on === 'ground', maxForce: 0, waterSubmersion: on === 'water' ? 0.3 : 0 },
      aero: { ...base.vessels[0]!.aero, airDensity: body.atmosphere ? 1.2 : 0 },
    };
  }

  step(): void {
    const { f, dt, eye } = this;
    const fall = f.fall ?? 8;
    const body = defs.bodies[f.body ?? 'earth']!;
    this.t += dt;
    const ground = this.surface(UP);
    if (this.touched === null) this.height -= fall * dt;
    if (this.height <= ground && this.touched === null) this.touched = this.t;
    const down = this.touched !== null;
    const afloat = body.ocean !== null && this.land(UP) < body.ocean.seaLevel;
    if (down) this.height = ground;
    const r = v3.scale(UP, body.radius + this.height);
    const v = v3.scale(UP, down ? 0.3 * Math.cos(this.t) : -fall);
    // On the way down the lines point up; a craft that bobs in the water has them turned under it.
    const lineDir = { x: 0, y: down && this.t - this.touched! > 1 ? -1 : 1, z: 0 };
    const chutes = (mode: Chute['mode'] | null): PartSnapshot['modules'] =>
      defs.parts[part]!.modules.map((m) =>
        m.type === 'parachute' ? { type: 'parachute', state: m.mode !== mode ? 'stowed' : this.cut ? 'cut' : 'full', inflation: m.mode === mode && !this.cut ? 1 : 0, deployAge: 100, envelope: 'safe', lineDir } : { type: m.type },
      ) as unknown as PartSnapshot['modules'];
    const vessels = [this.vessel('craft', r, v, chutes(f.mode ?? 'main'), !down ? 'air' : afloat ? 'water' : 'ground')];
    if (f.viewer !== undefined) vessels.unshift(this.vessel('viewer', v3.scale(v3.normalize({ x: body.radius, y: 2000, z: 0 }), body.radius + f.viewer), v3.zero(), chutes(null), 'ground'));
    const focus = vessels[0]!;
    const snapshot: SimSnapshot = {
      ...base,
      ut: (f.ut ?? 0) + this.t,
      vessels,
      activeVesselId: focus.id,
      bodies: [{ ...base.bodies[0]!, id: body.id, rRoot: v3.zero(), vRoot: v3.zero(), spinRoot: v3.zero(), qFixedToRoot: quat.identity() }],
    };
    const dom = this.domain.update(defs, snapshot, focus, dt);
    // The eye stands beside the place and looks at it, or the other way.
    const qView = quat.fromTo({ x: 0, y: 0, z: -1 }, { x: 0, y: this.looksAway ? -1 : 1, z: 0 });
    const pose = (id: string): unknown => {
      const s = vessels.find((x) => x.id === id)!;
      return { id, originRelCam: v3.sub(s.r, eye), q: s.q, prevOriginRelCam: v3.sub(v3.addScaled(s.r, s.v, -dt), eye), prevQ: s.q };
    };
    const frame = { snapshot, prevSnapshot: { ut: snapshot.ut - dt }, camera: { positionRoot: eye, qViewToRoot: qView, fovY: 1 }, prevEyeOffset: v3.zero(), displaySize: [1920, 1080], vesselPose: pose } as unknown as FrameContext;
    // (Under the viewer's own craft: over water the higher of the calm sea and the wave.)
    const floor = body.radius + Math.max(body.ocean?.seaLevel ?? -Infinity, this.surface(v3.normalize(focus.r))) - v3.len(dom.state.origin);
    this.drawn = this.field.update(frame, dom, this.t, floor).drawn;
    this.craft = v3.sub(r, eye);
  }

  until(seconds: number, each: () => void = () => undefined): void {
    while (this.t < seconds - 1e-9) {
      this.step();
      each();
    }
  }
  /** On for so long after the touch-down. */
  after(seconds: number, each?: () => void): void {
    while (this.touched === null) {
      this.step();
      each?.();
    }
    this.until(this.touched + seconds, each);
  }

  /** Points of the cloth where they are drawn, relative to the eye, with their height over the sea or the ground there, and over the sea bed, m. */
  cloth(list = this.drawn): { at: Vec3; height: number; bed: number }[] {
    const out: { at: Vec3; height: number; bed: number }[] = [];
    for (const p of list) {
      const kind = `${p.style} ${p.inflation}`;
      const profile = profiles.get(kind) ?? canopyProfile(data.parachutes[p.style], p.inflation);
      profiles.set(kind, profile);
      const s = p.surface;
      for (let i = 0; i < profile.r.length; i += 4) {
        for (let k = 0; k < 12; k++) {
          const a = (k * Math.PI) / 6;
          const r = profile.r[i]! * p.radius;
          const held = v3.add(v3.addScaled(v3.addScaled(p.origin, p.X, r * Math.cos(a)), p.Z, r * Math.sin(a)), v3.scale(p.Y, profile.y[i]! * p.radius));
          let at = held;
          if (s) {
            const over = v3.add(held, clothDrag(p, s.up, held));
            at = v3.addScaled(over, s.up, clothLift(clearance(over, s), CLOTH_SOFT * p.radius));
          }
          const fixed = v3.add(at, this.eye);
          const [high, dir] = [v3.len(fixed) - this.radius, v3.normalize(fixed)];
          out.push({ at, height: high - this.surface(dir), bed: high - this.land(dir) });
        }
      }
    }
    return out;
  }
  get heights(): number[] {
    return this.cloth().map((c) => c.height);
  }
  get points(): Vec3[] {
    return this.cloth().map((c) => c.at);
  }
}

const farthest = (a: Vec3[], b: Vec3[]): number => Math.max(...a.map((p, i) => v3.dist(p, b[i]!)));

describe('the canopies of a craft that has come down', () => {
  it('are never under the sea, wherever the lines point and whatever wave the craft meets', () => {
    for (const mode of ['main', 'drogue'] as const) {
      for (let i = 0; i < 16; i++) {
        const f = new Splashdown({ mode, cut: 3, dt: 1 / 15, ut: 61.7 * i, told: i % 2 === 0 });
        f.after(16, () => {
          expect(f.drawn).toHaveLength(chuteOf(mode).count);
          expect(Math.min(...f.heights)).toBeGreaterThan(-0.02);
        });
        // They ride the waves: they do not lie on a sheet of their own over the troughs.
        expect(Math.max(...f.heights)).toBeLessThan(0.5);
      }
    }
  });

  it('go on without a jump through the touch-down and the cut, whenever it comes', () => {
    for (const cut of [0, 3, 30]) {
      const f = new Splashdown({ cut });
      let last: Vec3[] | null = null;
      f.until(45, () => {
        const now = f.points;
        // (Nothing here moves faster than the craft fell, but for the cloth that folds in.)
        if (last) expect(farthest(now, last)).toBeLessThan(2 * 8 * f.dt);
        last = now;
      });
    }
  });

  it('say in every picture where and in what shape they were in the one before', () => {
    const f = new Splashdown({ cut: 3 });
    let last: CanopyPlacement[] = [];
    f.until(20, () => {
      for (const was of last) {
        const p = f.drawn.find((x) => x.seed === was.seed)!;
        expect(p.before).toEqual({ time: was.time, inflation: was.inflation, flutter: was.flutter, high: was.high });
        // (Nothing was under it then: no point of the cloth was as low as what is there now.)
        if (!was.surface) expect(p.before.high).toBeGreaterThan(p.radius);
        expect(v3.dist(p.prevOrigin, was.origin)).toBeLessThan(1e-3);
        expect(v3.dist(p.prevX, was.X) + v3.dist(p.prevZ, was.Z)).toBeLessThan(1e-3);
      }
      last = f.drawn;
    });
    expect(last).not.toHaveLength(0);
  });

  it('do not notice the cut once they lie there', () => {
    const kept = new Splashdown({});
    const released = new Splashdown({ cut: 14 });
    for (const f of [kept, released]) f.until(25);
    expect(released.cut).toBe(true);
    expect(farthest(kept.points, released.points)).toBeLessThan(0.05);
  });

  it('lie flat 20 s after the cut, also when it comes with the touch-down, and beside the craft', () => {
    for (const mode of ['main', 'drogue'] as const) {
      const f = new Splashdown({ mode, cut: 0 });
      f.after(20);
      expect(Math.max(...f.heights)).toBeLessThan(2);
      for (const p of f.points) expect(v3.dist(p, f.craft)).toBeGreaterThan(3);
    }
  });

  it('sink at last as they lie, and are gone only when all of the cloth is too deep to be seen', () => {
    for (const mode of ['main', 'drogue'] as const) {
      const f = new Splashdown({ mode, cut: 3, dt: 1 / 10 });
      f.after(30);
      let left = f.drawn.map((p) => ({ seed: p.seed, top: Infinity, bottom: Infinity }));
      f.until(600, () => {
        left = left.filter((was) => {
          const p = f.drawn.find((x) => x.seed === was.seed);
          if (!p) {
            // (A fiftieth of the light is left of it: the clearest water of the body takes it on 70 m there and back.)
            expect(was.top).toBeLessThan(-60);
            return false;
          }
          const h = f.cloth([p]).map((c) => c.height);
          [was.top, was.bottom] = [Math.max(...h), Math.min(...h)];
          expect(was.top - was.bottom).toBeLessThan(1);
          return true;
        });
      });
      expect(left).toHaveLength(0);
    }
  });

  it('come to lie still on the bed of shallow water, not in it', () => {
    for (const bed of [-1.5, -3, -8]) {
      const f = new Splashdown({ terrain: () => bed, cut: 3, dt: 1 / 10 });
      f.after(16);
      f.until(110, () => expect(Math.min(...f.cloth().map((c) => c.bed))).toBeGreaterThan(-0.05));
      expect(Math.max(...f.cloth().map((c) => c.bed))).toBeLessThan(1);
      const lies = f.points;
      f.until(115);
      expect(farthest(f.points, lies)).toBeLessThan(0.05);
    }
  });

  it('are found lying by one who comes later', () => {
    for (const ut of [0, 61.7, 185]) {
      const f = new Splashdown({ from: -1, ut });
      f.step();
      expect(f.drawn).toHaveLength(chuteOf('main').count);
      expect(Math.max(...f.heights)).toBeLessThan(2);
      expect(Math.min(...f.heights)).toBeGreaterThan(-0.02);
    }
  });

  it('come down in a warped clock as they do in a slow one', () => {
    const f = new Splashdown({ from: 60, fall: 8, cut: 5, dt: 5 });
    f.until(60);
    expect(f.drawn).toHaveLength(chuteOf('main').count);
    expect(Math.max(...f.heights)).toBeLessThan(2);
  });

  it('lie on the ground of a world without a sea, stay there while they are looked at and go when they are not', () => {
    const f = new Splashdown({ body: 'mars', terrain: () => 250, fall: 20, cut: 2, dt: 1 / 20 });
    f.until(120, () => expect(Math.min(...f.heights)).toBeGreaterThan(-0.02));
    expect(f.drawn).toHaveLength(chuteOf('main').count);
    expect(Math.max(...f.heights)).toBeLessThan(2);
    for (const p of f.points) expect(v3.dist(p, f.craft)).toBeGreaterThan(3);
    f.looksAway = true;
    f.step();
    expect(f.drawn).toHaveLength(0);
  });

  it('lie on the hillside they come down on, not in it and not over it, and without a jump on the way', () => {
    // (With the wind up the hill and down it.)
    for (const [mode, tilt] of [['main', 0.2], ['main', -0.2], ['drogue', 0.2], ['drogue', -0.2]] as const) {
      const hill: Terrain = (east, north) => 900 + tilt * (east - north / 2) + 0.8 * Math.sin(east / 9) * Math.cos(north / 11);
      const f = new Splashdown({ mode, terrain: hill, cut: 6 });
      let last: Vec3[] | null = null;
      f.after(26, () => {
        const now = f.points;
        if (last) expect(farthest(now, last)).toBeLessThan(2 * 8 * f.dt);
        last = now;
      });
      expect(f.drawn).toHaveLength(chuteOf(mode).count);
      expect(Math.min(...f.heights)).toBeGreaterThan(-0.25);
      expect(Math.max(...f.heights)).toBeLessThan(1);
      // As sheets: no slot stands open, no light is caught in them.
      for (const p of f.drawn) expect(p.lies).toBe(1);
    }
  });

  it('lie half on a beach and half in the sea, in neither of them and without a jump', () => {
    // (The beach falls off to one side or the other, and the craft comes down before, on or behind the water's edge.)
    for (const slope of [0.08, -0.08])
      for (const at of [0.7, -0.5]) {
        const f = new Splashdown({ terrain: (east, north) => at + slope * (east - north / 3), cut: 2, dt: 1 / 20, ut: 40 * at });
        let last: Vec3[] | null = null;
        let lowest = Infinity;
        f.after(25, () => {
          const now = f.cloth();
          if (last) expect(farthest(now.map((c) => c.at), last)).toBeLessThan(2 * 8 * f.dt);
          last = now.map((c) => c.at);
          lowest = Math.min(lowest, ...now.map((c) => (f.t - f.touched! < 10 ? c.height : c.bed)));
        });
        expect(lowest).toBeGreaterThan(-0.1);
        expect(Math.max(...f.heights)).toBeLessThan(1);
      }
  });

  it('sink to the bed of a shallow sea with lines that are not seen again', () => {
    const f = new Splashdown({ terrain: () => -3, cut: 2, dt: 1 / 10 });
    f.after(20);
    const lines: number[] = [];
    f.after(60, () => lines.push(...f.drawn.map((c) => c.lineFade)));
    expect(lines.length).toBeGreaterThan(0);
    expect(Math.max(...lines)).toBeLessThan(0.01);
  });

  it('come up with the ground when its finer heights arrive late', () => {
    const f = new Splashdown({ terrain: (_e, _n, t) => (t < 20 ? 250 : 253), dt: 1 / 20 });
    f.after(30);
    expect(Math.min(...f.heights)).toBeGreaterThan(-0.02);
    expect(Math.max(...f.heights)).toBeLessThan(1);
  });

  it('come down on the sea without a jump when somebody else watches from high ground, whether or not the terrain is known', () => {
    for (const [viewer, told] of [[60, true], [300, true], [300, false]] as const) {
      const f = new Splashdown({ viewer, from: 25, cut: 3, told, dt: 1 / 30 });
      let last: Vec3[] | null = null;
      f.after(14, () => {
        const now = f.points;
        if (last) expect(farthest(now, last)).toBeLessThan(2 * 8 * f.dt);
        last = now;
      });
      expect(f.drawn).toHaveLength(chuteOf('main').count);
      expect(Math.min(...f.heights)).toBeGreaterThan(-0.02);
      expect(Math.max(...f.heights)).toBeLessThan(0.5);
    }
  });
});
