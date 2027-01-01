/**
 * Craft at, over and beside the water, as the sea takes them from a snapshot: which of them change it, and where. Among them one
 * on the other side of the planet from the camera, which has no place on the near field's chart.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FrameContext, RenderContext } from '@/core/contracts/render';
import type { PartSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { Pose } from '@/core/contracts/frames';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { DEG, quat, v3, type Vec3 } from '@/core/math';
import { anchorChart, chartReference } from '@/render/ocean/nearField';
import { oceanTunables } from '@/render/ocean/params';
import type { OceanPipelines } from '@/render/ocean/pipelines';
import { OceanVessels, physicsWaterHeight, type VesselFrame } from '@/render/ocean/vessels';
import { WAKE_RIM } from '@/render/ocean/wakeMap';
import type { Track } from '@/render/shared/wake';

const defs = await loadDefs(fsDefSource());
const planet = Object.values(defs.bodies).find((b) => b.ocean !== null)!;
const t = oceanTunables(planet)!;
const UT = 1000;

beforeAll(() => {
  vi.stubGlobal('GPUTextureUsage', { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 });
  vi.stubGlobal('GPUBufferUsage', { UNIFORM: 1, COPY_DST: 2, STORAGE: 4 });
  vi.stubGlobal('GPUShaderStage', { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 });
});
afterAll(() => vi.unstubAllGlobals());

function vessels(): OceanVessels {
  const device = {
    createTexture: () => ({ createView: () => ({}), destroy: () => {} }),
    createBuffer: () => ({ size: 0, destroy: () => {} }),
    createBindGroupLayout: () => ({}),
    createBindGroup: () => ({}),
    createPipelineLayout: () => ({}),
    queue: { writeBuffer: () => {} },
  };
  return new OceanVessels({ device, defs } as unknown as RenderContext, { add: () => ({}) } as unknown as OceanPipelines);
}

const place = latLonToDir(18.95 * DEG, -155.6 * DEG);
const east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, place));
const north = v3.cross(place, east);
const eastOf = (m: number): Vec3 => v3.normalize(v3.add(place, v3.scale(east, m / t.seaRadius)));
/** A craft's axes: its y (a ship's bow, a capsule's nose) north or, `upright`, to the sky. */
const lying = quat.fromBasis(east, north, place);
const upright = quat.fromBasis(east, place, v3.neg(north));

interface Craft {
  id?: string;
  /** Null: a craft without parts. */
  part: string | null;
  /** Its place to the east and north of the others, height of its origin over the water, m, and its speed north, m/s. */
  east?: number;
  north?: number;
  height?: number;
  speed?: number;
  wet?: number;
  situation?: string;
  upright?: boolean;
  /** Rate of its turn, rad/s, anticlockwise from above. */
  turn?: number;
  /** How far open its canopies are. */
  canopies?: number;
}
/** A frame with craft on the sea of a body that turns with `spin`, rad/s. The first is the one the view follows. */
function frame(craft: readonly Craft[], ut = UT, spin = 0): FrameContext {
  const spinRoot = { x: 0, y: 0, z: spin };
  const list = craft.map((c, i) => {
    const dir = v3.normalize(v3.addScaled(eastOf(c.east ?? 0), north, (c.north ?? 0) / t.seaRadius));
    const r = v3.scale(dir, t.radius + physicsWaterHeight(t, t.seaRadius - t.radius, dir, ut) + (c.height ?? 0));
    const modules = c.canopies === undefined ? [] : [{ type: 'parachute', inflation: c.canopies }];
    const part = c.part === null ? [] : [{ def: c.part, craftId: c.id ?? `craft${i}`, localPos: v3.zero(), localRot: quat.identity(), modules } as unknown as PartSnapshot];
    const q = c.upright ? upright : lying;
    return { id: c.id ?? `craft${i}`, bodyId: planet.id, r, rRoot: r, v: v3.addScaled(v3.cross(spinRoot, r), north, c.speed ?? 0), q, w: quat.rotateInv(q, v3.addScaled(spinRoot, dir, c.turn ?? 0)), boundingRadius: 400, parts: part, contact: { waterSubmersion: c.wet ?? 0, anyContact: c.situation === 'landed' }, situation: c.situation ?? 'flying' } as unknown as VesselSnapshot;
  });
  const body = { id: planet.id, qFixedToRoot: quat.identity(), rRoot: v3.zero(), spinRoot };
  const snapshot = { ut, vessels: list, bodies: [body], events: [], followedVesselId: list[0]!.id };
  return { displaySize: [2560, 1440], projUnjittered: [1, 0, 0, 0, 0, 2, 0, 0], snapshot, prevSnapshot: { ...snapshot, ut: ut - 0.02 }, vesselPose: () => ({ originRelCam: v3.scale(north, 60) }) } as unknown as FrameContext;
}
const swellAt = (dir: Vec3, ut = UT): number => physicsWaterHeight(t, 0, dir, ut);
const trackOf = (v: OceanVessels, key: string): Track => (v as unknown as { tracks: Map<string, Track> }).tracks.get(key)!;
/** What the sea makes of a frame, the camera over `eye`, 20 m up. */
function see(v: OceanVessels, f: FrameContext, eye = place): VesselFrame {
  const chart = anchorChart(eye, t.seaRadius);
  const bodyPose = { qFixedToRoot: quat.identity(), cameraFixed: v3.scale(eye, t.seaRadius + 20) };
  return v.update({ ...f, bodyPose: () => bodyPose } as unknown as FrameContext, t, t.seaRadius - t.radius, planet.id, chart, chartReference(chart, eye));
}

const ships = Object.entries(defs.parts)
  .filter(([, p]) => p.modules.some((m) => m.type === 'hull'))
  .sort(([, a], [, b]) => b.form!.envelope.max[1] - a.form!.envelope.max[1])
  .map(([id]) => id);
const shipPart = ships[0]!;
const boatPart = ships.at(-1)!;
const stage = Object.entries(defs.parts).filter(([, p]) => !p.form).sort((a, b) => b[1].bounds.yMax - a[1].bounds.yMax)[0]!;
const capsule = Object.entries(defs.parts).find(([, p]) => !p.form && p.bounds.radius > 1 && p.bounds.radius < 4)!;

describe('craft and the sea', () => {
  it('a craft on the other side of the planet changes nothing of it, and stops nothing', () => {
    const out = see(vessels(), frame([{ part: shipPart, speed: 8 }]), latLonToDir(19.25 * DEG, 57.9 * DEG));
    expect(out.zones).toEqual([]);
    expect(out.wakes.size).toBe(0);
  });

  it('a ship has rough water up to her plating, and a wake as soon as she moves', () => {
    const moored = see(vessels(), frame([{ part: shipPart }]));
    expect(moored.zones.map((z) => z.quiet)).toEqual([0]);
    expect(moored.wakes.size).toBe(0);
    expect(see(vessels(), frame([{ part: shipPart, speed: 8 }])).wakes.size).toBeGreaterThan(0);
  });

  it('the craft one follows has the finest foam, however large the ship beside her', () => {
    const [, w] = see(vessels(), frame([{ part: boatPart, speed: 8 }, { part: shipPart, speed: 8, east: 300 }]), eastOf(200)).wakes.stacks;
    // (Under a tenth of her breadth, and about herself.)
    const box = defs.parts[boatPart]!.form!.envelope;
    expect(w!.texel).toBeLessThan((box.max[0] - box.min[0]) / 10);
    expect(Math.hypot(w!.x + 200, w!.y)).toBeLessThan(box.max[1]);
  });

  it('who flies along a wake has it sharp under them, and nothing leaps on the way from one ship to another', () => {
    const v = vessels();
    const two = frame([{ id: 'pilot', part: null, height: 5000 }, { part: shipPart, speed: 5 }, { part: shipPart, speed: 5, east: 2600 }]);
    const astern = v3.normalize(v3.add(place, v3.scale(north, -500 / t.seaRadius)));
    const [under] = see(v, two, astern).wakes.stacks;
    expect(Math.hypot(under!.x, under!.y)).toBeLessThan(20);
    expect(under!.texel).toBeLessThan(0.5);
    let was = 0;
    for (let m = 0; m <= 2600; m += 10) {
      const middle = see(v, two, eastOf(m)).wakes.stacks[0]!.x + m;
      expect(Math.abs(middle - was)).toBeLessThan(250);
      was = middle;
    }
    expect(was).toBeGreaterThan(2500);
  });

  it('a ship under way has her wake however many others lie at anchor', () => {
    const moored = Array.from({ length: 6 }, (_, i): Craft => ({ part: shipPart, east: 200 + 60 * i }));
    expect(see(vessels(), frame([{ part: null, height: 500 }, ...moored, { part: boatPart, speed: 8 }])).wakes.size).toBeGreaterThan(0);
  });

  it('a ship far off keeps her wake, as sharp as it was, when the boat one is in casts off', () => {
    const v = vessels();
    /** The finest texel of the map where she is, m. */
    const about = (boat: number, ut: number): number => {
      const { wakes } = see(v, frame([{ id: 'boat', part: boatPart, speed: boat }, { id: 'ship', part: shipPart, speed: 5, east: 2600 }], ut));
      const reach = wakes.size * WAKE_RIM[0];
      return Math.min(...wakes.stacks.flatMap((s) => s.levels.flatMap((l, i) => (Math.max(Math.abs(l.x - 2600), Math.abs(l.y)) < reach * s.texel * 2 ** i ? [s.texel * 2 ** i] : []))));
    };
    const still = about(0, UT);
    expect(still).toBeLessThan(5);
    expect(about(4, UT + 0.1)).toBe(still);
  });

  it('casting off takes nothing from the ships near by: each of two has windows of her own beside the boat', () => {
    const { stacks } = see(vessels(), frame([{ part: boatPart, speed: 4 }, { part: shipPart, speed: 5, east: 600 }, { part: shipPart, speed: 5, east: -900 }])).wakes;
    for (const at of [0, 600, -900]) expect(Math.min(...stacks.map((s) => Math.abs(s.x - at)))).toBeLessThan(30);
  });

  it('of two ships as far away the one that was first stays first', () => {
    const v = vessels();
    const first = (m: number): number => see(v, frame([{ id: 'pilot', part: null, height: 5000 }, { id: 'a', part: shipPart, speed: 5 }, { id: 'b', part: shipPart, speed: 5, east: 2600 }]), eastOf(m)).wakes.stacks[1]!.x + m;
    expect(first(1200)).toBeLessThan(500);
    expect(first(1400)).toBeLessThan(500);
    expect(first(2000)).toBeGreaterThan(2000);
    expect(first(1400)).toBeGreaterThan(2000);
  });

  it('the craft one follows throws its shadow on the water, however many lie nearer to the eye', () => {
    const boats = Array.from({ length: 12 }, (_, i): Craft => ({ part: boatPart, east: 40 * i }));
    const alone = see(vessels(), frame([{ part: shipPart, east: 700 }])).zones[0]!;
    expect(see(vessels(), frame([{ part: shipPart, east: 700 }, ...boats])).zones).toContainEqual(alone);
  });

  it('the shadow of a craft in the air is looked for on the open sea, whatever ship is near', () => {
    const jet: Craft = { part: stage[0], height: 60, speed: 90 };
    expect(see(vessels(), frame([{ ...jet, height: 400 }, { part: shipPart, east: 2000 }])).aloft).toBe(true);
    expect(see(vessels(), frame([{ part: shipPart }, { part: boatPart, east: 100 }])).aloft).toBe(false);
    // Low over the water it has a box of its own, like her.
    const low = see(vessels(), frame([{ part: shipPart, east: 300 }, { part: capsule[0], height: 5, speed: 60 }]));
    expect(low.zones.map((z) => z.top > 5 && z.top < 5 + 2 * capsule[1].bounds.yMax + 2).sort()).toEqual([false, true]);
    // (Once it is down, on the deck, there is nothing in the air.)
    const v = vessels();
    expect(see(v, frame([{ ...jet, height: 400 }, { part: shipPart }])).aloft).toBe(true);
    expect(see(v, frame([{ part: capsule[0], height: 20, situation: 'landed' }, { part: shipPart }])).aloft).toBe(false);
  });

  it('the shadow of canopies is looked for until they have come down beside their craft', () => {
    const v = vessels();
    const at = (s: number): Craft => ({ part: capsule[0], upright: true, canopies: 1, ...(s < 1 ? { height: 6 * (1 - s), speed: 0 } : { wet: 0.4, situation: 'splashed' }) });
    for (let s = 0; s < 14; s += 0.5) expect(see(v, frame([at(s)], UT + s)).aloft).toBe(true);
    expect(see(v, frame([at(40)], UT + 40)).aloft).toBe(false);
    // One that came down long before anybody was there.
    expect(see(vessels(), frame([at(40)], UT + 40)).aloft).toBe(false);
  });

  it('a ship moves over the sea, not with the body that turns under both', () => {
    const track = (spin: number): Track => {
      const v = vessels();
      see(v, frame([{ id: 'ship', part: shipPart, speed: 5, turn: 0.01 }], UT, spin));
      return trackOf(v, 'ship');
    };
    const [still, turning] = [track(0), track(7.3e-5)].map((x) => x.ways[0]!.points);
    expect(still!.length).toBeGreaterThan(5);
    expect(turning!.length).toBe(still!.length);
    turning!.forEach((p, i) => {
      expect(p.speed).toBeCloseTo(still![i]!.speed, 3);
      expect(v3.dist(p.at, still![i]!.at)).toBeLessThan(0.1);
    });
  });

  it('a wake too far off to be seen is none', () => {
    const f = frame([{ part: shipPart, speed: 8 }]);
    expect(see(vessels(), f, eastOf(10e3)).wakes.size).toBeGreaterThan(0);
    expect(see(vessels(), f, eastOf(100e3)).wakes.size).toBe(0);
  });

  it('her shadow and her image are sought as long and as broad as she is', () => {
    // On a crest: her box is over the still sea, and she rides the swell.
    let crest = UT;
    for (let s = UT; s < UT + 600; s++) if (swellAt(place, s) > swellAt(place, crest)) crest = s;
    expect(swellAt(place, crest)).toBeGreaterThan(0.8);
    const [zone] = see(vessels(), frame([{ part: shipPart }], crest)).zones;
    const box = defs.parts[shipPart]!.form!.envelope;
    expect(2 * Math.hypot(...zone!.bow)).toBeCloseTo(box.max[1] - box.min[1], 0);
    expect(2 * zone!.halfBreadth).toBeCloseTo(box.max[0] - box.min[0], 0);
    expect(zone!.top - swellAt(place, crest)).toBeCloseTo(box.max[2], 0);
    expect(zone!.bow[1]).toBeGreaterThan(Math.abs(zone!.bow[0]));
  });

  it('a ship is wet along the line of the still sea on her side, as high as the seas reach', () => {
    const v = vessels();
    see(v, frame([{ part: shipPart }]));
    const [count] = new Uint32Array((v as unknown as { wetData: ArrayBuffer }).wetData);
    const slot = [...new Float32Array((v as unknown as { wetData: ArrayBuffer }).wetData).slice(4, 16)];
    expect(count).toBe(1);
    // (Her origin, on that line, is 60 m north of the eye.)
    const at = v3.sub({ x: slot[0]!, y: slot[1]!, z: slot[2]! }, v3.scale(north, 60));
    const up = { x: slot[4]!, y: slot[5]!, z: slot[6]! };
    expect(v3.dot(at, place)).toBeCloseTo(0, 1);
    expect(v3.dot(up, place)).toBeCloseTo(1, 3);
    expect(slot[7]).toBeGreaterThan(0.3);
    expect(slot[7]).toBeLessThan(3);
  });

  it('a capsule afloat lies in quiet water no wider than its waterline needs, and leaves nothing while it lies still', () => {
    const [id, def] = capsule;
    const out = see(vessels(), frame([{ part: id, wet: 0.4, upright: true, situation: 'splashed' }]));
    expect(out.zones.length).toBe(1);
    expect(out.zones[0]!.quiet).toBeLessThanOrEqual(def.bounds.radius * 1.01);
    expect(out.zones[0]!.strength).toBeCloseTo(1, 2);
    expect(out.wakes.size).toBe(0);
    expect(see(vessels(), frame([{ part: id, wet: 0.4, upright: true, situation: 'splashed', speed: 3 }])).wakes.size).toBeGreaterThan(0);
  });

  it('it does so however many ships lie elsewhere on that sea', () => {
    const others = Array.from({ length: 12 }, (_, i): Craft => ({ part: shipPart, east: 40e3 + 500 * i, height: -1 }));
    const out = see(vessels(), frame([...others, { part: capsule[0], wet: 0.4, upright: true, situation: 'splashed' }]));
    expect(out.zones.map((z) => z.quiet > 0)).toEqual([true]);
  });

  describe('of the world, that nobody sails', () => {
    /** One picture of a ship `m` north of the others' place; the followed craft flies far above. */
    const passing = (m: number, ut: number, taken = false, world = ut): FrameContext => {
      const f = frame([{ part: null, height: 5000 }], ut);
      const p = v3.scale(v3.normalize(v3.add(place, v3.scale(north, m / t.seaRadius))), t.seaRadius);
      const parts = [{ def: shipPart, craftId: taken ? 'ship' : 'any', localPos: v3.zero(), localRot: quat.identity(), modules: [] } as unknown as PartSnapshot];
      if (taken) f.snapshot.vessels.push({ ...f.snapshot.vessels[0]!, id: 'her-new-name', r: p, rRoot: p, v: v3.scale(north, 5), q: lying, parts, contact: { waterSubmersion: 0.3, anyContact: false } } as unknown as VesselSnapshot);
      else f.snapshot.standing = [{ craft: 'ship', settlement: null, vehicleId: 'any', body: planet.id, poseRoot: { p, q: lying }, sails: { ut: world, came: [] }, radius: 170, parts, channels: {}, revision: 0 }];
      return f;
    };

    it('is in it like one that somebody sails: her box, her wet side, and her wake once she is seen to move', () => {
      const v = vessels();
      const first = see(v, passing(0, UT));
      expect(first.zones.map((z) => z.quiet)).toEqual([0]);
      expect(v.wetSlots).toBe(1);
      expect(first.wakes.size).toBe(0);
      expect(see(v, passing(0.1, UT + 0.02)).wakes.size).toBeGreaterThan(0);
      // (Time that stands still takes nothing away.)
      expect(see(v, passing(0.1, UT + 0.02)).wakes.size).toBeGreaterThan(0);
    });

    it('lies at anchor without a wake', () => {
      const v = vessels();
      see(v, passing(0, UT));
      expect(see(v, passing(0, UT + 1)).wakes.size).toBe(0);
    });

    it('keeps the wake she has when somebody takes her', () => {
      const v = vessels();
      const turned = (m: number, k: number): FrameContext => {
        const f = passing(m, UT + m / 5);
        // (She has come round a corner that how she sails now does not tell of.)
        if (k < 60) f.snapshot.standing![0]!.poseRoot.p = v3.scale(v3.normalize(v3.add(f.snapshot.standing![0]!.poseRoot.p, v3.scale(east, 2 * (60 - k)))), t.seaRadius);
        return f;
      };
      for (let k = 0; k <= 120; k++) see(v, turned(5 * k, k));
      const before = JSON.stringify(trackOf(v, 'ship').ways[0]!.points.slice(-3));
      see(v, passing(605, UT + 121, true));
      expect(JSON.stringify(trackOf(v, 'ship').ways[0]!.points.slice(-3))).toBe(before);
    });

    it('goes by the clock of the world while the pilot is on one of their own', () => {
      /** She makes 5 m/s of the world's time; the pilot's runs `rate` times as fast, or stands. */
      const speeds = (rate: number): number[] => {
        const v = vessels();
        return Array.from({ length: 80 }, (_, k) => {
          see(v, passing(k / 4, UT + 3600 + (rate * k) / 20, false, UT + k / 20));
          return trackOf(v, 'ship')?.ways[0]!.points[0]!.speed ?? 5;
        });
      };
      for (const rate of [0, 1, 1000]) for (const speed of speeds(rate)) expect(speed).toBeCloseTo(5, 1);
    });

    it('leaves the pilot of a boat beside her the time of their own', () => {
      const v = vessels();
      // Four times as fast as the world's: 8 m/s of the pilot's seconds.
      for (let k = 0; k <= 100; k++) {
        const f = frame([{ id: 'boat', part: boatPart, speed: 8, north: 0.8 * k }], UT + 3600 + k / 10);
        f.snapshot.standing = passing(k / 8, UT, false, UT + k / 40).snapshot.standing!;
        see(v, f);
      }
      const { points } = trackOf(v, 'boat').ways[0]!;
      expect(points[0]!.speed).toBeCloseTo(8, 1);
      expect(points[0]!.ut).toBeCloseTo(UT + 3610, 1);
      expect(trackOf(v, 'ship').ways[0]!.points[0]!.speed).toBeCloseTo(5, 1);
    });

    it('that is met on a curve has come along it', () => {
      const v = vessels();
      const [radius, speed] = [1500, 5];
      for (const s of [0, 0.3, 0.6]) {
        const a = (speed * s) / radius;
        const f = passing(0, UT + s);
        const pose = f.snapshot.standing![0]!.poseRoot;
        // Round a place west of her, anticlockwise.
        pose.p = v3.scale(v3.normalize(v3.addScaled(v3.addScaled(place, east, (radius * Math.cos(a)) / t.seaRadius), north, (radius * Math.sin(a)) / t.seaRadius)), t.seaRadius);
        pose.q = quat.mul(quat.fromAxisAngle(place, a), lying);
        see(v, f);
      }
      const { points } = trackOf(v, 'ship').ways[0]!;
      expect(points.length).toBeGreaterThan(8);
      const away = points.map((p) => v3.dist(p.at, v3.scale(place, t.seaRadius)));
      for (const d of away) expect(Math.abs(d - away[0]!)).toBeLessThan(2);
    });

    it('whose way is told has come along it, whatever she does now', () => {
      const v = vessels();
      /** She came from the east, and sails north since a minute. */
      const came = (then: number): Vec3 => v3.scale(v3.normalize(v3.addScaled(v3.addScaled(place, east, (5 * Math.max(0, UT - 60 - then)) / t.seaRadius), north, (-5 * Math.min(60, UT - then)) / t.seaRadius)), t.seaRadius);
      for (const s of [0, 0.3]) {
        const f = passing(5 * s, UT + s);
        f.snapshot.standing![0]!.sails = { ut: UT + s, came: Array.from({ length: 60 }, (_, i) => ({ ut: UT - 10 * i, p: came(UT - 10 * i), q: i < 6 ? lying : quat.mul(quat.fromAxisAngle(place, Math.PI / 2), lying) })) };
        see(v, f);
      }
      const { points } = trackOf(v, 'ship').ways[0]!;
      expect(UT - points.at(-1)!.ut).toBeGreaterThan(500);
      const off = v3.sub(points.at(-1)!.at, points[0]!.at);
      expect(v3.dot(off, east)).toBeGreaterThan(2000);
    });

    it('has her wake in the first picture of her where it is told how she came', () => {
      const v = vessels();
      const f = passing(0, UT);
      f.snapshot.standing![0]!.sails!.came = [0, 10, 20].map((s) => ({ ut: UT - s, p: v3.scale(v3.normalize(v3.add(place, v3.scale(north, (-5 * s) / t.seaRadius))), t.seaRadius), q: lying }));
      expect(see(v, f).wakes.size).toBeGreaterThan(0);
      expect(trackOf(v, 'ship').ways[0]!.points[0]!.speed).toBeCloseTo(5, 2);
    });

    it('nobody saw for a while has come the way she is told to have come, not straight from where she was seen', () => {
      const v = vessels();
      /** She sails round a place 400 m east of her first one, at 5 m/s. */
      const at = (ut: number): Pose => {
        const a = (5 * (ut - UT)) / 400;
        return { p: v3.scale(v3.normalize(v3.addScaled(v3.addScaled(place, east, (400 * (1 - Math.cos(a))) / t.seaRadius), north, (400 * Math.sin(a)) / t.seaRadius)), t.seaRadius), q: quat.mul(quat.fromAxisAngle(place, -a), lying) };
      };
      for (const s of [0, 0.3, 0.6, 180, 180.3, 180.6]) {
        const f = passing(0, UT + s);
        const thing = f.snapshot.standing![0]!;
        thing.poseRoot = at(UT + s);
        thing.sails = { ut: UT + s, came: Array.from({ length: 60 }, (_, i) => ({ ut: UT + s - 10 * i, ...at(UT + s - 10 * i) })) };
        see(v, f);
      }
      const middle = v3.scale(v3.normalize(v3.addScaled(place, east, 400 / t.seaRadius)), t.seaRadius);
      const { points } = trackOf(v, 'ship').ways[0]!;
      expect(UT + 180 - points.at(-1)!.ut).toBeGreaterThan(300);
      const away = v3.dist(points[0]!.at, middle);
      points.slice(1).forEach((p, i) => expect(Math.abs(v3.dist(v3.lerp(p.at, points[i]!.at, 0.5), middle) - away)).toBeLessThan(5));
    });

    it('has her wake in a picture that is taken anew while time stands', () => {
      const v = vessels();
      for (let k = 0; k < 40; k++) see(v, passing(k / 4, UT + k / 20));
      const still = passing(39 / 4, UT + 39 / 20);
      const size = see(v, still).wakes.size;
      v.resetTemporal();
      expect(see(v, still).wakes.size).toBe(size);
    });

    it('put elsewhere at once she leaves nothing on the way', () => {
      const v = vessels();
      for (let k = 0; k < 20; k++) see(v, passing(k, UT + k / 5));
      for (let k = 0; k < 20; k++) {
        see(v, passing(9e3 + k, UT + 4 + k / 5));
        // (Nor is she ever taken for as fast as that would be, or she would lie in a sheet of white.)
        expect(trackOf(v, 'ship').stirred).toBeLessThan(6);
      }
      const along = trackOf(v, 'ship').ways.flatMap((way) => way.points.map((p) => v3.dot(v3.sub(p.at, v3.scale(place, t.seaRadius)), north)));
      expect(Math.max(...along)).toBeGreaterThan(8e3);
      expect(along.filter((m) => m > 200 && m < 6e3)).toEqual([]);
      expect(Math.max(...trackOf(v, 'ship').ways.flatMap((way) => way.points.map((p) => p.speed)))).toBeLessThan(6);
    });
  });

  it('the sea is as ever over a craft that has sunk', () => {
    const out = see(vessels(), frame([{ part: capsule[0], wet: 1, height: -60, speed: 4, upright: true }]));
    expect(out.zones).toEqual([]);
    expect(out.wakes.size).toBe(0);
  });

  it('what stands on a deck does nothing to the water; it is seen in it with the ship', () => {
    const bare = see(vessels(), frame([{ part: shipPart }])).zones[0]!;
    const out = see(vessels(), frame([{ part: stage[0], height: bare.top, situation: 'landed', upright: true }, { part: shipPart }]));
    expect(out.zones.length).toBe(1);
    expect(out.zones[0]!.quiet).toBe(0);
    expect(out.zones[0]!.halfBreadth).toBeCloseTo(bare.halfBreadth, 6);
    expect(out.zones[0]!.top).toBeCloseTo(bare.top + swellAt(place) + stage[1].bounds.yMax, 3);
  });

  it('a wake goes on fading where it is when the ship is gone from the water', () => {
    const v = vessels();
    for (let k = 0; k < 60; k++) see(v, frame([{ part: capsule[0], north: 3 * k, wet: 0.4, speed: 3, upright: true }], UT + k));
    expect(see(v, frame([{ part: capsule[0], height: 30, upright: true }], UT + 60)).wakes.size).toBeGreaterThan(0);
    expect(see(v, frame([{ part: capsule[0], height: 30, upright: true }], UT + 3000)).wakes.size).toBe(0);
  });
});
