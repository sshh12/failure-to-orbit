/**
 * People in the picture: what the vessel feature hands to the mesh batches of whoever stands, walks, sits and climbs in a snapshot, and
 * what it leaves out.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState, FrameContext, ModelData, RenderContext } from '@/core/contracts/render';
import type { PartSnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { PersonSnapshot, StandingSnapshot, ViewerSnapshot } from '@/core/contracts/viewer';
import type { Pose } from '@/core/contracts/frames';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { mat4, quat, v3, type Quat, type Vec3, type Vec3Tuple } from '@/core/math';
import { registerCore, type CoreApi } from '@/render/core/coreApi';
import { buildBodyPoses, buildProjection, buildStandingPoses, buildVesselPoses } from '@/render/core/frame/math';
import { RestTracker } from '@/render/core/frame/rest';
import type { InstanceLook } from '@/render/core';
import { BODY } from '@/render/shared/human';
import { WARDROBE } from '@/render/shared/outfits';
import { materialDef } from '@/render/vehicle/materials';
import type { ModelRequest, PersonRequest } from '@/render/vehicle/modelBuild';
import { directModelSource } from '@/render/vehicle/modelSource';
import { outfitModels } from '@/render/vehicle/outfitModels';
import { createVesselVisualFeature, type VesselVisualOptions } from '@/render/vehicle/vesselFeature';
import { assembleVessel, vesselPartSnapshots } from '@/sim/vessel/public';
import { standsInBatches } from './onCard';

interface Item {
  batch: string;
  model: string;
  rows: Float64Array;
  prev: Float64Array;
  look: InstanceLook;
}
const SEEN = 'vehicle';
const FINE = 'vehicle-casters-fine';
const COARSE = 'vehicle-casters-coarse';

let defs: DefLibrary;
let base: SimSnapshot;
/** The ground where everything here is, and its axes: east, north, up. */
let origin: Vec3;
let axes: Quat;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
  base = createFakeSim(defs, { scene: 'pad' }).peek();
  origin = base.vessels[0]!.rRoot;
  const up = v3.normalize(base.vessels[0]!.r), east = v3.normalize(v3.cross({ x: 0.3, y: 0.5, z: 0.8 }, up));
  axes = quat.fromBasis(east, v3.cross(up, east), up);
});
const place = (x: number, y: number, z = 0): Vec3 => v3.add(origin, quat.rotate(axes, v3.new(x, y, z)));
const poseAt = (x: number, y: number, turn = 0, z = 0): Pose => ({ p: place(x, y, z), q: quat.mul(axes, quat.fromAxisAngle(v3.unitZ(), turn)) });
const compose = (a: Pose, b: Pose): Pose => ({ p: v3.add(a.p, quat.rotate(a.q, b.p)), q: quat.mul(a.q, b.q) });

const lists = new Map<string, PartSnapshot[]>();
/** Some parts of a vehicle of the library, or all: one list for all things of it, as a session gives it. */
function partsOf(vehicle: string, ...only: string[]): PartSnapshot[] {
  const key = [vehicle, ...only].join();
  let list = lists.get(key);
  if (!list) {
    list = vesselPartSnapshots(assembleVessel(defs, vehicle, { craft: { craftId: 'made', ownerId: null, name: 'one', joinedTick: 0 } })).filter((p) => only.length === 0 || only.includes(p.instanceId));
    lists.set(key, list);
  }
  return list;
}
const thing = (craft: string, parts: readonly PartSnapshot[], poseRoot: Pose, more: Partial<StandingSnapshot> = {}): StandingSnapshot => ({ craft, settlement: null, vehicleId: 'one', body: base.vessels[0]!.bodyId, poseRoot, radius: 20, parts, channels: {}, revision: 0, ...more });
const craftOf = (parts: readonly PartSnapshot[], poseRoot: Pose, craft: Partial<VesselSnapshot['crafts'][number]> = {}): VesselSnapshot => {
  const was = base.vessels[0]!;
  return { ...was, id: 'ship', rRoot: poseRoot.p, q: poseRoot.q, crafts: [{ ...was.crafts[0]!, id: 'ship', parent: null, cockpit: null, commandPart: null, ...craft }], parts: parts.map((p) => ({ ...p, craftId: 'ship' })) };
};

const G = 9.81;
const somebody = (id: string, more: Partial<PersonSnapshot> & Pick<PersonSnapshot, 'frame' | 'poseRoot'>): PersonSnapshot => ({
  id, name: id, own: false, mode: 'stand', velocity: v3.zero(), look: {}, suit: null, helmet: false, heading: 0, pitch: 0, q: null, felt: v3.new(0, 0, G), hold: null, station: null, lamp: false, tool: null, hurt: 0, ...more,
});
/** Somebody on the ground, who looks along `turn` (from the east) and goes that way. */
const onGround = (id: string, x: number, y: number, turn = 0, speed = 0, more: Partial<PersonSnapshot> = {}): PersonSnapshot => {
  const body = base.bodies.find((b) => b.id === base.vessels[0]!.bodyId)!;
  const way = quat.rotate(axes, v3.new(speed * Math.cos(turn), speed * Math.sin(turn), 0));
  return somebody(id, { frame: { kind: 'body', body: body.id }, poseRoot: poseAt(x, y, turn), velocity: quat.rotateInv(body.qFixedToRoot, way), ...more });
};
/** Somebody in a part of a thing: `p` in the axes of the part, looking along `ahead` with `up` over them. */
const inPart = (id: string, on: { craft: string; poseRoot: Pose; parts: readonly PartSnapshot[] }, part: string, [p, ahead, up]: readonly [Vec3Tuple, Vec3Tuple, Vec3Tuple], more: Partial<PersonSnapshot> = {}): PersonSnapshot => {
  const at = on.parts.find((x) => x.instanceId === part)!;
  const [x, z] = [v3.normalize(v3.fromTuple(ahead)), v3.normalize(v3.fromTuple(up))];
  return somebody(id, { frame: { kind: 'part', craft: on.craft, part }, poseRoot: compose(compose(on.poseRoot, { p: at.localPos, q: at.localRot }), { p: v3.fromTuple(p), q: quat.fromBasis(x, v3.cross(z, x), z) }), ...more });
};
const seated = (id: string, on: Parameters<typeof inPart>[1], part: string, station: string, more: Partial<PersonSnapshot> = {}): PersonSnapshot => {
  const s = defs.parts[on.parts.find((x) => x.instanceId === part)!.def]!.form!.stations.find((x) => x.id === station)!;
  const key = { craft: on.craft, part };
  return inPart(id, on, part, [s.at, s.look, s.up], { mode: 'station', hold: { key, item: station, s: 0 }, station: { key, station }, ...more });
};

interface Shot {
  people?: readonly PersonSnapshot[];
  things?: readonly StandingSnapshot[];
  craft?: VesselSnapshot | readonly VesselSnapshot[];
  /** Where the eye is and what it looks at. */
  eye: Vec3;
  to: Vec3;
  mode?: string;
  viewer?: ViewerSnapshot;
  /** How far the origin of ROOT has gone. */
  shift?: Vec3;
  light?: Vec3;
  /** Seconds of the universe, if not those of the pictures, and how fast it runs. */
  ut?: number;
  warp?: number;
}

/** The feature over a store that writes down what each batch is given. */
function stage(options: VesselVisualOptions & { rate?: number } = {}) {
  const { rate = 60, ...rest } = options;
  let items: Item[] = [];
  const errors: string[] = [];
  const write = (batch: string, model: { name: string }, rows: Float64Array, prev: Float64Array, _scale: number, look: InstanceLook): void => void items.push({ batch, model: model.name, rows: rows.slice(), prev: prev.slice(), look: { ...look } });
  const meshes = {
    createModel: (data: ModelData) => {
      const { min, max } = data.lods[0]!.bounds;
      return { name: data.name, lodCount: 1, boundsCenter: min.map((v, i) => (v + max[i]!) / 2), boundsRadius: Math.hypot(...max.map((v, i) => v - min[i]!)) / 2, triangles: [], requestTextures: () => Promise.resolve(), destroy() {} };
    },
    createBatch: (batch: string) => ({
      begin: () => void (items = items.filter((d) => d.batch !== batch)),
      addRows: write.bind(null, batch),
      finish() {}, destroy() {}, stats: { instances: 0, triangles: 0, shadowTriangles: 0 },
    }),
    createStands: standsInBatches(write),
    registerCoarseTexture() {}, isIdle: () => true, loads: () => ({ behind: 0 }),
  };
  const ctx = { defs, perf: { cpuBegin() {}, cpuEnd() {}, counter() {} } } as unknown as RenderContext;
  let complete = (): boolean => true;
  registerCore(ctx, { meshes, isIdle: () => true, completeWhen: (all: () => boolean) => void (complete = all), reportError: (m: string) => void errors.push(m) } as unknown as CoreApi);
  /** All the worker was asked for, and what of it it has not answered yet. */
  const asked: (ModelRequest | PersonRequest)[] = [];
  const open: (ModelRequest | PersonRequest)[] = [];
  /** What was on its way when an outfit was asked for. */
  const onTheWay = { outfits: 0, parts: 0 };
  const direct = directModelSource(defs);
  const feature = createVesselVisualFeature({
    models: {
      ...direct,
      build(request) {
        asked.push(request);
        if (request.kind === 'person') for (const r of open) onTheWay[r.kind === 'person' ? 'outfits' : 'parts']++;
        open.push(request);
        // (An outfit takes longer than a picture.)
        const made = request.kind === 'person' ? new Promise((resolve) => setTimeout(resolve, 20)).then(() => direct.build(request)) : direct.build(request);
        return made.finally(() => void open.splice(open.indexOf(request), 1));
      },
    },
    ...rest,
  });
  feature.init!(ctx);
  const tracker = new RestTracker();
  let index = 0;
  let before: { snapshot: SimSnapshot; camera: CameraState } | null = null;
  const draw = (o: Shot): void => {
    const shift = o.shift ?? v3.zero();
    const moved = <T extends { p: Vec3 }>(pose: T): T => ({ ...pose, p: v3.add(pose.p, shift) });
    index++;
    const ut = base.ut + (o.ut ?? index / rate);
    const snapshot: SimSnapshot = {
      ...base, ut, warp: { ...base.warp, factor: o.warp ?? 1 }, bodies: base.bodies.map((b) => ({ ...b, rRoot: v3.add(b.rRoot, shift) })), vessels: [o.craft ?? []].flat().map((v) => ({ ...v, rRoot: v3.add(v.rRoot, shift) })),
      standing: (o.things ?? []).map((t) => ({ ...t, poseRoot: moved(t.poseRoot) })), ...(o.people ? { people: o.people.map((p) => ({ ...p, poseRoot: moved(p.poseRoot) })) } : {}),
      ...(o.viewer ? { viewer: { ...o.viewer, eyeRoot: moved(o.viewer.eyeRoot) } } : {}),
    };
    const up = quat.rotate(axes, v3.unitZ()), z = v3.normalize(v3.sub(o.eye, o.to)), x = v3.normalize(v3.cross(Math.abs(v3.dot(z, up)) > 0.99 ? quat.rotate(axes, v3.unitX()) : up, z));
    const camera: CameraState = { mode: o.mode ?? 'chase', kind: 'external', positionRoot: v3.add(o.eye, shift), qViewToRoot: quat.fromBasis(x, v3.cross(z, x), z), fovY: 0.8, insideVesselId: null, focusVesselId: null, focusBodyId: null, exposureCompensation: 0, minEv100: null, fillLight: 0 };
    // (The core hands over the last picture in the axes of this one.)
    const last = before && { snapshot: before.snapshot, camera: before.camera };
    const prevSnapshot = last?.snapshot ?? snapshot, prevCamera = last?.camera ?? camera;
    const vessels = [...buildVesselPoses(snapshot, prevSnapshot, camera, prevCamera), ...buildStandingPoses(snapshot, prevSnapshot, camera, prevCamera, tracker, tracker.update(snapshot))];
    const light = quat.rotate(axes, v3.normalize(o.light ?? v3.new(0.3, 0.2, 1)));
    const bodies = buildBodyPoses(snapshot, prevSnapshot, camera, prevCamera, defs).map((b) => ({ ...b, sunDir: light }));
    const projection = buildProjection(camera.fovY, 1280, 720, [0, 0]);
    feature.prepare!({
      frameIndex: index, realTime: index / rate, realDt: 1 / rate, snapshot, prevSnapshot, camera, prevCamera, renderSize: [1280, 720], displaySize: [1280, 720], view: mat4.viewRotation(camera.qViewToRoot), proj: projection.proj, projUnjittered: projection.projUnjittered, bodies, vessels,
      vesselPose: (id: string) => vessels.find((v) => v.id === id), bodyPose: (id: string) => bodies.find((b) => b.id === id)!, sun: { dirRoot: light }, lights: [], animate: true,
    } as unknown as FrameContext);
    before = { snapshot, camera };
  };
  /** Until everything of it is there. */
  const settle = async (o: Shot | (() => Shot)): Promise<void> => {
    for (let i = 0; i < 4000; i++) {
      draw(typeof o === 'function' ? o() : o);
      if (i > 25 && feature.isIdle!() && complete()) return;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    throw new Error('the feature did not come to rest');
  };
  const people = (batch = SEEN): Item[] => items.filter((d) => d.batch === batch && OUTFITS.some((id) => d.model.startsWith(`${id}.`)));
  return { feature, draw, settle, errors, asked, onTheWay, complete: () => complete(), people, others: (batch = SEEN) => items.filter((d) => d.batch === batch && !people(batch).includes(d)), count: () => feature.stats.people };
}
const OUTFITS = [WARDROBE.clothes, WARDROBE.other, ...WARDROBE.suits.values()].map((o) => o.id);

const at = (m: Float64Array, x = 0, y = 0, z = 0): Vec3 => v3.new(m[0]! * x + m[1]! * y + m[2]! * z + m[3]!, m[4]! * x + m[5]! * y + m[6]! * z + m[7]!, m[8]! * x + m[9]! * y + m[10]! * z + m[11]!);
/** How far apart two places have any point of a limb. */
const between = (a: Float64Array, b: Float64Array): number => Math.max(...[[0, 0, 0], [0.3, 0, 0], [0, 0.3, 0], [0, 0, 0.3]].map(([x, y, z]) => v3.dist(at(a, x, y, z), at(b, x, y, z))));
const named = (items: readonly Item[], piece: string): Item[] => items.filter((d) => d.model.includes(`.${piece}`));
const headsOf = (items: readonly Item[]): Item[] => named(items, 'head|');
const levelOf = (d: Item): string => d.model.slice(-1);

describe('where people were a picture ago', () => {
  /** Every item says it was where the last picture had it. */
  const holds = (now: Item[], was: Item[]): void => {
    expect(now.length).toBeGreaterThan(10);
    expect(now.map((d) => d.model)).toEqual(was.map((d) => d.model));
    for (const [i, d] of now.entries()) expect(between(d.prev, was[i]!.rows), d.model).toBeLessThan(1e-6);
  };

  it('whoever walks on a boat that sails and turns leaves no smear, and the foot they stand on does not slide on her deck', async () => {
    const c = stage();
    const parts = partsOf('rescue-boat');
    let k = 0;
    const shot = (shift?: Vec3): Shot => {
      const t = k++ / 60;
      const boat = thing('boat', parts, poseAt(8 * t, 0, 0.3 * t));
      // (Round and round, 1.4 m/s.)
      const [x, y] = [Math.cos(0.7 * t), Math.sin(0.7 * t)];
      const walker = inPart('ann', boat, 'hull', [[2 * x, 2 * y, 3.5], [-y, x, 0], [0, 0, 1]], { velocity: v3.new(-1.4 * y, 1.4 * x, 0) });
      const eye = place(8 * t + 6 * Math.cos(t), 6 * Math.sin(t), 5);
      return { things: [boat], people: [walker], eye, to: walker.poseRoot.p, ...(shift ? { shift } : {}) };
    };
    await c.settle(shot);
    /** Heels and balls of the feet on the deck. */
    const soles = (o: Shot): Vec3[] =>
      named(c.people(), 'boot').flatMap((d) => [-BODY.heel, BODY.ball].map((x) => quat.rotateInv(o.things![0]!.poseRoot.q, v3.sub(v3.add(at(d.rows, x, 0, -BODY.ankle), o.eye), o.things![0]!.poseRoot.p))));
    for (let i = 0; i < 90; i++) c.draw(shot());
    let o = shot();
    c.draw(o);
    for (let i = 0; i < 120; i++) {
      const was = c.people(), stood = soles(o);
      c.draw((o = shot()));
      holds(c.people(), was);
      expect(Math.min(...soles(o).map((x, i) => v3.dist(x, stood[i]!))), 'the foot that stands').toBeLessThan(0.003);
      expect(Math.max(...c.people().map((d, n) => between(d.rows, was[n]!.rows))), 'what the picture shows moves').toBeGreaterThan(0.02);
    }
    // Another origin of everything between two pictures is nothing anybody sees.
    const was = c.people();
    c.draw(shot(v3.new(3e5, -7e6, 4e4)));
    holds(c.people(), was);
  });

  it.each([['near by', 0, 1.5], ['far off, slowly, where limbs are moved less often', 90, 6]])('nor whoever steps from the ground into a house, sits down in it and gets up again, %s', async (_where, distance, LENGTH) => {
    const c = stage();
    const parts = partsOf('module-commons', 'hull');
    const house = thing('house', parts, poseAt(0, 0, 0, 1.05));
    const bench = defs.parts[parts[0]!.def]!.form!.stations.find((s) => s.id === 'bench-1')!;
    const key = { craft: 'house', part: 'hull' }, up: Vec3Tuple = [0, 0, 1];
    const [from, to] = [bench.paths[0]!.points[0]!, bench.at];
    const eye = compose(house.poseRoot, { p: v3.new(1.2 + distance, 1.6, 0.6), q: quat.identity() }).p;
    const SAT = 0.8 + LENGTH + 0.7;
    const poseOf = (t: number): PersonSnapshot => {
      if (t < 0.4) return onGround('ann', from[0], from[1]);
      const standing = inPart('ann', house, 'hull', [from, [1, 0, 0], up]);
      const way = (u: number, s: number, does: 'station' | 'stand'): PersonSnapshot => inPart('ann', house, 'hull', [v3.toTuple(v3.lerp(v3.fromTuple(from), v3.fromTuple(to), u)), [1, 0, 0], up], { mode: 'path', velocity: v3.zero(), hold: { key, item: bench.paths[0]!.id, s, then: { do: does, item: bench.id, number: 1 }, length: LENGTH } });
      if (t < 0.8) return standing;
      if (t < 0.8 + LENGTH) return way((t - 0.8) / LENGTH, t - 0.8, 'station');
      if (t < SAT) return seated('ann', house, 'hull', bench.id);
      if (t < SAT + LENGTH) return way(1 - (t - SAT) / LENGTH, t - SAT, 'stand');
      return standing;
    };
    const shot = (t: number): Shot => ({ things: [house], people: [poseOf(t)], eye, to: compose(house.poseRoot, { p: v3.new(-1.2, 0.5, -0.4), q: quat.identity() }).p });
    await c.settle(shot(0));
    let furthest = 0;
    for (let t = 0; t < SAT + LENGTH + 0.5; t += 1 / 60) {
      const was = c.people();
      c.draw(shot(t));
      holds(c.people(), was);
      furthest = Math.max(furthest, ...c.people().map((d, i) => between(d.rows, was[i]!.rows)));
    }
    // (And nothing of them leaps.)
    expect(furthest).toBeLessThan(0.12);
  });

  it('whoever is in a seat from one picture to the next sits in it in that one, however far off', async () => {
    const c = stage();
    const jeep = thing('jeep', partsOf('jeep'), poseAt(0, 0, 0, 0.5));
    const shot = (sits: boolean): Shot => ({ things: [jeep], people: [sits ? seated('ann', jeep, 'chassis', 'driver') : onGround('ann', 3, 0)], eye: place(90, 0, 3), to: place(0, 0, 1) });
    await c.settle(shot(false));
    for (const still of [30, 31, 32, 33]) {
      for (let i = 0; i < still; i++) c.draw(shot(false));
      c.draw(shot(true));
      const head = at(headsOf(c.people())[0]!.rows);
      c.draw(shot(true));
      expect(v3.dist(at(headsOf(c.people())[0]!.rows), head)).toBeLessThan(0.05);
    }
  });

  it('whoever is new, has come back into the picture or is in the first one after a cut has come from nowhere', async () => {
    const c = stage();
    const shot: Shot = { people: [onGround('ann', 0, 0)], eye: place(5, 0, 1.6), to: place(0, 0, 1) };
    const away: Shot = { ...shot, eye: place(40, 0, 1.6), to: place(60, 0, 1) };
    const walks = (x: number): Shot => ({ ...shot, people: [onGround('ann', x, 0, 0, 1.4)] });
    await c.settle(away);
    expect(c.people()).toEqual([]);
    const fresh = (): void => {
      expect(c.people().length).toBeGreaterThan(10);
      for (const d of c.people()) expect(between(d.prev, d.rows)).toBe(0);
    };
    await c.settle({ ...shot, people: [onGround('bob', 0, 0)] });
    c.draw(shot);
    fresh();
    c.draw(walks(0.3));
    expect(Math.max(...c.people().map((d) => between(d.prev, d.rows)))).toBeGreaterThan(0.1);
    for (let i = 0; i < 10; i++) c.draw(away);
    expect(c.people()).toEqual([]);
    c.draw(walks(1));
    fresh();
    c.draw(walks(1.1));
    c.feature.resetTemporal!();
    c.draw(walks(1.2));
    fresh();
  });

  it('while one level gives way to the next both stand in one place and come from one, and then there is one of them', async () => {
    const c = stage();
    const shot = (k: number): Shot => ({ people: [onGround('ann', 0.02 * k, 0, 0, 1.2)], eye: place(0, -(6 + 0.16 * k), 1.6), to: place(0, 0, 1) });
    await c.settle(shot(0));
    let both = 0;
    for (let k = 1; k < 120; k++) {
      const was = c.people();
      c.draw(shot(k));
      const items = c.people(), levels = new Set(items.map(levelOf));
      expect(levels.size).toBeLessThanOrEqual(2);
      const solid = items.filter((d) => d.look.fade === 1);
      expect(new Set(solid.map(levelOf)).size).toBe(1);
      for (const d of items) {
        // (The limbs of one level are where those of the other are, now and a picture ago.)
        expect(Math.min(...solid.map((s) => between(s.rows, d.rows) + between(s.prev, d.prev)))).toBeLessThan(1e-9);
        expect(Math.min(...was.map((s) => between(s.rows, d.prev)))).toBeLessThan(1e-6);
      }
      if (levels.size === 2) both++;
    }
    expect(both).toBeGreaterThan(10);
    expect(both).toBeLessThan(35);
  });

  const limbsIn = (items: readonly Item[], eye: Vec3): Map<string, Vec3> => new Map(items.filter((d) => d.look.fade === 1).map((d) => [d.model.split('|')[0]!, v3.add(at(d.rows), eye)]));
  /** The furthest a piece seen from `distance` metres is from where it is seen to be from nearby, in pixels of the far picture. */
  const furthest = (near: readonly Map<string, Vec3>[], far: readonly Map<string, Vec3>[], distance: number): number => {
    const off = far.flatMap((places, k) => [...places].flatMap(([piece, p]) => (near[k]!.has(piece) ? [v3.dist(p, near[k]!.get(piece)!)] : [])));
    expect(off.length).toBeGreaterThan(far.length);
    return Math.max(...off) / ((2 * distance * Math.tan(0.4)) / 720);
  };
  it('far off no limb is further than a pixel from where it is, on a stair neither', async () => {
    const boat = thing('boat', partsOf('rescue-boat'), poseAt(0, 0));
    const [DISTANCE, RATE] = [60, 144];
    const climb = async (distance: number): Promise<Map<string, Vec3>[]> => {
      const c = stage({ rate: RATE });
      const shot = (k: number): Shot => {
        const x = (1.2 * k) / RATE, on: Vec3Tuple = [x, 0, 3.5 + 0.17 * Math.floor(x / 0.28)];
        return { things: [boat], people: [inPart('ann', boat, 'hull', [on, [1, 0, 0], [0, 0, 1]], { velocity: v3.new(k > 0 ? 1.2 : 0, 0, 0) })], eye: place(1, -distance, 4), to: place(1, 0, 4), ut: k / RATE };
      };
      await c.settle(shot(0));
      return Array.from({ length: 2 * RATE }, (_, k) => {
        c.draw(shot(k + 1));
        return limbsIn(c.people(), shot(k + 1).eye);
      });
    };
    expect(furthest(await climb(6), await climb(DISTANCE), DISTANCE)).toBeLessThan(1);
    // (At 60 pictures a second somebody who runs goes a long way in each.)
    const run = async (distance: number): Promise<Map<string, Vec3>[]> => {
      const c = stage();
      const shot = (k: number): Shot => ({ people: [onGround('ann', (3.5 * k) / 60 - 3, 0, 0, k > 0 ? 3.5 : 0)], eye: place(0, -distance, 1.6), to: place(0, 0, 1), ut: k / 60 });
      await c.settle(shot(0));
      return Array.from({ length: 90 }, (_, k) => {
        c.draw(shot(k + 1));
        return limbsIn(c.people(), shot(k + 1).eye);
      });
    };
    expect(furthest(await run(6), await run(30), 30)).toBeLessThan(1);
  });

  it('under warp they walk and climb as at any other time, and who stands still stands still', async () => {
    const lander = thing('lander', partsOf('heavy-lander', 'sc-frame'), poseAt(9, 9, 0, 5));
    const { from, to } = defs.parts[lander.parts[0]!.def]!.form!.ladders[0]!;
    const up = v3.scale(v3.normalize(v3.sub(v3.fromTuple(to), v3.fromTuple(from))), 0.6);
    const lives = async (warp: number): Promise<{ places: Vec3[][]; stirs: number }> => {
      const c = stage();
      const shot = (t: number): Shot => ({
        things: [lander], people: [onGround('ann', 1.4 * t, 0, 0, t > 0 ? 1.4 : 0), onGround('bob', 2, 3), onLadder('eve', lander, 1 + 0.6 * t, { velocity: t > 0 ? up : v3.zero() })],
        eye: place(2, -9, 4), to: place(4, 4, 3), ut: warp * (base.ut + t) - base.ut, warp,
      });
      await c.settle(shot(0));
      const places: Vec3[][] = [];
      let stirs = 0;
      for (let k = 1; k <= 120; k++) {
        const was = c.people();
        c.draw(shot(k / 60));
        const now = c.people();
        // (Bob is the second of them in every picture: the pieces of a body come one after the other.)
        const bob = (d: Item): boolean => v3.dist(v3.add(at(d.rows), shot(0).eye), place(2, 3, 1)) < 1.3;
        for (const [i, d] of now.entries()) if (bob(d) && was[i]?.model === d.model) stirs = Math.max(stirs, between(d.rows, was[i]!.rows));
        places.push(now.filter((d) => d.look.fade === 1).map((d) => at(d.rows)));
      }
      return { places, stirs };
    };
    const real = await lives(1);
    for (const warp of [4, 100]) {
      const { places, stirs } = await lives(warp);
      expect(stirs, `${warp}x: who stands still`).toBeLessThan(1.01 * real.stirs);
      expect(Math.max(...places.flatMap((all, k) => all.map((p, i) => v3.dist(p, real.places[k]![i]!)))), `${warp}x`).toBeLessThan(0.001);
    }
  });

  it('nobody falls over when the clock of the universe goes back', async () => {
    for (const back of [0.02, 0.4, 3, 60]) {
      const c = stage();
      const shot = (ut: number): Shot => ({ people: [onGround('ann', 0, 0, 1.2), onGround('me', 2, 0, 0, 0, { own: true })], eye: place(1, -6, 1.6), to: place(1, 0, 1), ut });
      await c.settle(shot(100));
      const upright = (): number => Math.min(...named(c.people(), 'chest|cloth').map((d) => quat.rotateInv(axes, v3.new(d.rows[2], d.rows[6], d.rows[10])).z));
      for (let k = 0; k < 60; k++) {
        c.draw(shot(100 - back + k / 60));
        expect(upright(), `${back} s back, picture ${k}`).toBeGreaterThan(0.98);
      }
    }
  });

  it('the same walk is the same at 60 and at 144 pictures a second, near and far', async () => {
    for (const distance of [5, 40]) {
      const walk = async (rate: number): Promise<Vec3[][]> => {
        const c = stage({ rate });
        const shot = (t: number): Shot => ({ people: [onGround('ann', 1.4 * t, 0, 0, 1.4)], eye: place(2, -distance, 1.6), to: place(2, 0, 1) });
        await c.settle(shot(0));
        const seen: Vec3[][] = [];
        for (let k = 1; k <= 3 * rate; k++) {
          c.draw(shot(k / rate));
          if (k % (rate / 12) === 0) seen.push(c.people().filter((d) => d.look.fade === 1).map((d) => at(d.rows)));
        }
        return seen;
      };
      const [slow, fast] = [await walk(60), await walk(144)];
      // (They stand about as they like before they set off: that is over after a step.)
      const apart = slow.slice(12).flatMap((places, i) => places.map((p, k) => v3.dist(p, fast[i + 12]![k]!)));
      expect(apart.length).toBeGreaterThan(200);
      expect(Math.max(...apart), `${distance} m away`).toBeLessThan(0.05);
    }
  });
});

/** The eyes of somebody on foot, over their soles, m. */
const EYES = 1.68;
const viewerAt = (p: Vec3): ViewerSnapshot => ({ mode: 'ride', eyeRoot: { p, q: quat.identity() } }) as unknown as ViewerSnapshot;
/** Somebody `share` of the way from the floor to a seat, turned as in it or else as they are told to be; `out`: who comes from there. */
const goingTo = (id: string, on: Parameters<typeof inPart>[1], part: string, station: string, share: number, more: Partial<PersonSnapshot> = {}, turned?: readonly [Vec3Tuple, Vec3Tuple], out = false): PersonSnapshot => {
  const s = defs.parts[on.parts.find((x) => x.instanceId === part)!.def]!.form!.stations.find((x) => x.id === station)!;
  const path = s.paths.find((p) => p.points.length > 0)!, points = [...path.points, s.at].map(v3.fromTuple);
  const legs = points.slice(1).map((p, i) => v3.dist(points[i]!, p)), length = legs.reduce((a, b) => a + b);
  let way = share * length, k = 0;
  while (k < legs.length - 1 && way > legs[k]!) way -= legs[k++]!;
  const at = v3.lerp(points[k]!, points[k + 1]!, way / (legs[k] || 1));
  return inPart(id, on, part, [v3.toTuple(at), ...(turned ?? ([s.look, s.up] as const))], { mode: 'path', hold: { key: { craft: on.craft, part }, item: path.id, s: (out ? 1 - share : share) * length, then: { do: out ? 'stand' : 'station', item: s.id, number: 1 }, length }, ...more });
};

describe('one’s own body', () => {

  it('has no head for its own eyes, but arms, boots and a whole shadow', async () => {
    const c = stage();
    const ann = onGround('ann', 0, 0, 0, 0, { own: true });
    const eye = place(0.02, 0, 1.66);
    const shot: Shot = { people: [ann], eye, to: place(1.2, 0, 0), mode: 'walk', viewer: viewerAt(eye) };
    await c.settle(shot);
    expect(headsOf(c.people())).toEqual([]);
    for (const piece of ['fore', 'boot', 'hand']) expect(named(c.people(), piece).length, piece).toBeGreaterThan(1);
    for (const batch of [FINE, COARSE]) expect(headsOf(c.people(batch)).length, batch).toBeGreaterThan(0);
    // The camera is told how far their head was from those eyes.
    const head = c.feature.head()!;
    expect(v3.len(head)).toBeLessThan(0.2);
    // (Seen from behind it is there, on the way into those eyes too, and as far from them as before.)
    for (const mode of ['follow', 'walk']) {
      c.draw({ ...shot, eye: place(-3, 0, 1.8), mode });
      expect(headsOf(c.people()).every((d) => d.look.fade === 1)).toBe(true);
      expect(headsOf(c.people()).length, mode).toBeGreaterThan(0);
      expect(v3.dist(c.feature.head()!, head)).toBeLessThan(0.02);
    }
    c.draw({ ...shot, people: [] });
    expect(c.feature.head()).toBeNull();
  });

  it('has none in a seat and on a ladder either', async () => {
    const c = stage();
    const jeep = thing('jeep', partsOf('jeep'), poseAt(0, 0, 0, 0.5));
    const { eye } = defs.parts['jeep']!.form!.stations.find((s) => s.id === 'driver')!;
    const seat = compose(jeep.poseRoot, { p: v3.fromTuple(eye), q: quat.identity() }).p;
    const driver = seated('ann', jeep, 'chassis', 'driver', { own: true });
    for (const mode of ['eyes', 'cockpit']) {
      await c.settle({ things: [jeep], people: [driver], eye: seat, to: v3.add(seat, quat.rotate(driver.poseRoot.q, v3.new(1, 0, -0.4))), mode, viewer: viewerAt(seat) });
      expect([headsOf(c.people()).length, named(c.people(), 'hand').length, named(c.people(), 'chest|cloth').map((d) => d.look.fade), headsOf(c.people(FINE)).length > 0], mode).toEqual([0, 2, [1], true]);
    }
    const lander = thing('lander', partsOf('heavy-lander', 'sc-frame'), poseAt(30, 0, 0, 5));
    const climber = onLadder('ann', lander, 2, { own: true });
    const over = v3.addScaled(climber.poseRoot.p, quat.rotate(climber.poseRoot.q, v3.unitZ()), 1.65);
    await c.settle({ things: [lander], people: [climber], eye: over, to: v3.add(over, quat.rotate(climber.poseRoot.q, v3.new(1, 0, -0.2))), mode: 'walk' });
    expect([headsOf(c.people()).length, named(c.people(), 'hand').length > 0]).toEqual([0, true]);
  });

  it('has none on the way into a seat or a bunk, nor when it lies on the ground, whether the camera goes down with the head or not', async () => {
    for (const [vehicle, part, station] of [['module-commons', 'hull', 'bench-1'], ['module-hab', 'hull', 'high-l'], ['jeep', 'chassis', 'driver'], ['', '', '']] as const) {
      for (const share of [0, 0.3, 1]) {
        const c = stage();
        const things = vehicle ? [thing('it', partsOf(vehicle), poseAt(0, 0, 0, 1.6))] : [];
        let head = v3.zero(), lowest = 0;
        const shot = (k: number): Shot => {
          const me = things[0] ? goingTo('ann', things[0], part, station, k / 60, { own: true }) : onGround('ann', 0, 0, 0, 0, { own: true, ...(k > 0 ? { mode: 'down' } : {}) });
          const { p, q } = me.poseRoot, eyes = v3.addScaled(p, quat.rotate(q, v3.unitZ()), EYES);
          const eye = v3.add(eyes, quat.rotate(q, v3.scale(head, share)));
          return { things, people: [me], eye, to: v3.add(eye, quat.rotate(q, v3.new(0.4, 0, -1))), mode: 'walk', viewer: viewerAt(eyes) };
        };
        await c.settle(shot(0));
        for (let k = 1; k <= 60; k++) {
          c.draw(shot(k));
          head = c.feature.head()!;
          lowest = Math.min(lowest, head.z);
          expect(headsOf(c.people()), `${station}, ${share} of the way, picture ${k}`).toEqual([]);
          expect(headsOf(c.people(FINE)).length).toBeGreaterThan(0);
        }
        expect(lowest, station).toBeLessThan(-0.6);
      }
    }
  });

  it('is where its head is said to be only when there is a body', () => {
    expect(createVesselVisualFeature({ models: directModelSource(defs) }).head()).toBeNull();
  });

  it('gives way to a camera that a wall has pressed against its back, and goes on throwing its shadow; nobody sees from within another’s head', async () => {
    const c = stage();
    const shot = (own: boolean, x: number, mode = 'follow'): Shot => ({ people: [onGround('ann', 0, 0, 0, 0, { own })], eye: place(x, 0, 1.65), to: place(3, 0, 1.4), mode });
    await c.settle(shot(true, -3));
    const fades = (): number[] => c.people().map((d) => d.look.fade!);
    expect(Math.min(...fades())).toBe(1);
    c.draw(shot(true, -0.5));
    expect(Math.max(...fades())).toBeLessThan(1);
    expect(c.feature.stats.fading).toBeGreaterThan(0);
    c.draw(shot(true, -0.1));
    expect(fades()).toEqual([]);
    expect(c.people(FINE).length).toBeGreaterThan(10);
    c.draw(shot(false, 0, 'cockpit'));
    expect([headsOf(c.people()).length, c.people().length > 8]).toEqual([0, true]);
    c.draw(shot(false, -0.6, 'cockpit'));
    expect(headsOf(c.people()).length).toBeGreaterThan(0);
  });
});

/** Somebody `s` metres up the first ladder of a lander's frame. */
const onLadder = (id: string, lander: StandingSnapshot, s: number, more: Partial<PersonSnapshot> = {}): PersonSnapshot => {
  const part = lander.parts[0]!, ladder = defs.parts[part.def]!.form!.ladders[0]!;
  const [from, to, out] = [ladder.from, ladder.to, ladder.out].map(v3.fromTuple) as [Vec3, Vec3, Vec3];
  const up = v3.normalize(v3.sub(to, from));
  return inPart(id, lander, part.instanceId, [v3.toTuple(v3.addScaled(v3.addScaled(from, up, s), v3.normalize(out), 0.33)), v3.toTuple(v3.neg(out)), v3.toTuple(up)], { mode: 'ladder', hold: { key: { craft: lander.craft, part: part.instanceId }, item: ladder.id, s }, ...more });
};

describe('what carries them', () => {
  it('whoever climbs has both hands on the rungs of the ladder that is drawn', async () => {
    const c = stage();
    const lander = thing('lander', partsOf('heavy-lander', 'sc-frame'), poseAt(0, 0, 0.7, 5));
    const { from, to, out } = defs.parts[lander.parts[0]!.def]!.form!.ladders[0]!;
    let k = 0;
    const eye = place(0, -9, 4);
    const shot = (): Shot => ({ things: [lander], people: [onLadder('ann', lander, 1 + 0.6 * (k++ / 60) % 2, { velocity: v3.scale(v3.normalize(v3.sub(v3.fromTuple(to), v3.fromTuple(from))), 0.6) })], eye, to: place(0, 0, 4) });
    await c.settle(shot);
    const { localPos: p, localRot: q } = lander.parts[0]!;
    const part = compose(lander.poseRoot, { p, q });
    let held = 0;
    for (let i = 0; i < 40; i++) {
      c.draw(shot());
      const off = named(c.people(), 'hand').map((d) => v3.dot(v3.sub(quat.rotateInv(part.q, v3.sub(v3.add(at(d.rows, 0, 0, -BODY.palm), eye), part.p)), v3.fromTuple(from)), v3.normalize(v3.fromTuple(out))));
      expect(off.length).toBeGreaterThanOrEqual(2);
      // (One of them may be on its way to the next.)
      expect(Math.min(...off.map(Math.abs))).toBeLessThan(0.01);
      if (Math.max(...off.map(Math.abs)) < 0.01) held++;
    }
    expect(held).toBeGreaterThan(5);
  });

  it('nobody hangs in the air where a house is still to come: they are there in the picture it is there in, in a town too', async () => {
    const c = stage();
    const parts = partsOf('module-commons');
    const eye = place(0, -70, 30), to = place(0, 0, 0);
    // (Their clothes are in: somebody has been about.)
    await c.settle({ people: [onGround('bob', 0, -60), onGround('eve', 1, -60)], eye, to: place(0, -60, 1) });
    const houses = Array.from({ length: 20 }, (_, i) => thing(`house-${i}`, parts, poseAt(12 * ((i % 5) - 2), 12 * Math.floor(i / 5), 0, 1.6)));
    const last = houses[19]!;
    const people = [inPart('ann', last, 'cargo-top', [[0, 0, 0.6], [1, 0, 0], [0, 0, 1]])];
    let without = 0, together = 0;
    for (let i = 0; i < 1500 && together < 10; i++) {
      c.draw({ things: houses, people, eye, to });
      const middle = v3.sub(last.poseRoot.p, eye);
      const house = c.others().some((d) => v3.dist(at(d.rows), middle) < 4);
      expect(c.people().length > 0, `picture ${i}`).toBe(house);
      if (house) together++;
      else without++;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(without).toBeGreaterThan(0);
    expect(together).toBe(10);
  });

  it('nor beside a craft that waits for a part it has just been joined to', async () => {
    const c = stage();
    const [frame, legs] = [partsOf('heavy-lander', 'sc-frame'), partsOf('heavy-lander', 'sc-frame', 'sc-legs')];
    const shot = (parts: PartSnapshot[]): Shot => {
      const craft = craftOf(parts, poseAt(0, 0, 0, 5));
      return { craft, people: [inPart('ann', { craft: 'ship', poseRoot: { p: craft.rRoot, q: craft.q }, parts }, 'sc-frame', [[0, 9, 0], [1, 0, 0], [0, 1, 0]])], eye: place(0, -25, 6), to: place(0, 0, 5) };
    };
    await c.settle(shot(frame));
    expect([c.count(), c.others().length > 0]).toEqual([1, true]);
    c.draw(shot(legs));
    expect([c.count(), c.others().length]).toEqual([0, 0]);
    for (let i = 0; i < 500 && c.others().length === 0; i++) {
      expect(c.count()).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 0));
      c.draw(shot(legs));
    }
    expect([c.count(), c.others().length > 0]).toEqual([1, true]);
  });

  it('nobody is seen in a room whose doors are shut but by who is in it; there the sky gives them no more light than its walls', async () => {
    const c = stage();
    // (A door says where it stands.)
    const parts = partsOf('module-commons').map((p) => (defs.parts[p.def]!.form!.doors.length > 0 ? { ...p, channels: { names: ['door'], values: Float64Array.of(0) } } : p));
    const shut = thing('house', parts, poseAt(0, 0, 0, 1.6), { vehicleId: 'module-commons' }), ajar = { ...shut, channels: { a: [0.62] } };
    const ann = inPart('ann', shut, 'hull', [[0.46, 0, -1.05], [0, 1, 0], [0, 0, 1]]);
    const within = compose(shut.poseRoot, { p: v3.new(0.46, 1.6, 0.4), q: quat.identity() }).p;
    const outside: Omit<Shot, 'things'> = { people: [ann], eye: place(0, 9, 2), to: place(0, 0, 1.6) }, inside = { ...outside, eye: within };
    await c.settle({ ...inside, things: [shut] });
    expect(c.people().length).toBeGreaterThan(10);
    for (const d of c.people()) expect(d.look.sky).toBeCloseTo(0.1, 6);
    // (The walls round them cast what shadow they have in the wide maps.)
    expect([c.people(COARSE).length, c.people(FINE).length > 10]).toEqual([0, true]);
    c.draw({ ...outside, things: [shut] });
    expect([c.count(), c.people().length, c.people(FINE).length]).toEqual([0, 0, 0]);
    c.draw({ ...outside, things: [ajar] });
    expect(c.people().length).toBeGreaterThan(10);
    for (const d of c.people()) expect(d.look.sky).toBeCloseTo(0.1, 6);
    // Out in the open they have all of it, not at a stroke.
    const out = (y: number): PersonSnapshot => inPart('ann', shut, 'hull', [[0, y, -1.05], [0, 1, 0], [0, 0, 1]]);
    const skies: number[] = [];
    for (let i = 0; i < 40; i++) {
      c.draw({ ...outside, things: [ajar], people: [out(6)] });
      skies.push(c.people()[0]!.look.sky!);
    }
    expect(skies[0]).toBeLessThan(0.3);
    expect(skies[39]).toBe(1);
    expect(c.people(COARSE).length).toBeGreaterThan(10);
  });

  it('nobody is put into a cabin that the cockpit draws and lights itself; whoever stands beside that craft is there', async () => {
    const c = stage();
    const parts = partsOf('solstice-egret', 'sc-cabin');
    const shot = (cockpit: boolean): Shot => {
      const craft = craftOf(parts, poseAt(0, 0, 0, 3), cockpit ? { cockpit: { id: 'made-by-hand', cameraSeat: 'left' }, commandPart: 'sc-cabin' } as never : {});
      const on = { craft: 'ship', poseRoot: { p: craft.rRoot, q: craft.q }, parts };
      return { craft, people: [seated('ann', on, 'sc-cabin', 'cdr'), onGround('bob', 4, 0)], eye: place(0.3, 0.1, 3.8), to: place(3, 0, 1.6), mode: 'cockpit' };
    };
    await c.settle(shot(true));
    expect(c.count()).toBe(1);
    c.draw(shot(false));
    expect(c.count()).toBe(2);
    // Who stands in it is in it as well.
    const standing = (o: Shot): Shot => ({ ...o, people: [...o.people!, inPart('eve', { craft: 'ship', poseRoot: poseAt(0, 0, 0, 3), parts }, 'sc-cabin', [[0, 0.3, 0], [0, 0, 1], [0, 1, 0]])] });
    c.draw(standing(shot(true)));
    expect(c.count()).toBe(1);
    c.draw(standing(shot(false)));
    expect(c.count()).toBe(3);
    // (One that is open above has no room, only its seats.)
    const jeep = craftOf(partsOf('jeep'), poseAt(0, 0, 0, 0.5), { cockpit: { id: 'made-by-hand', cameraSeat: 'left' }, commandPart: 'chassis' } as never);
    await c.settle({ craft: jeep, people: [seated('ann', { craft: 'ship', poseRoot: { p: jeep.rRoot, q: jeep.q }, parts: partsOf('jeep') }, 'chassis', 'driver')], eye: place(6, 0, 2), to: place(0, 0, 1) });
    expect([c.others().length > 0, c.count()]).toEqual([true, 0]);
  });
});

describe('several of a kind', () => {
  const cockpit = { cockpit: { id: 'made-by-hand', cameraSeat: 'left' }, commandPart: 'sc-cabin' } as never;
  const open = (): PartSnapshot[] => partsOf('solstice-egret', 'sc-cabin').map((p) => {
    const { doors, joints } = defs.parts[p.def]!.form!, names = doors.map((d) => joints.find((j) => j.id === d.joint)!.channel);
    return { ...p, channels: { names, values: Float64Array.from(names.map(() => 90)) } };
  });
  /** A ship that stands on her legs with her hatch open. */
  const ship = (id: string, x: number): VesselSnapshot => {
    const v = craftOf(open(), compose(poseAt(x, 0, 0, 3), { p: v3.zero(), q: quat.fromAxisAngle(v3.unitX(), Math.PI / 2) }), { id, ...(cockpit as object) });
    return { ...v, id, parts: v.parts.map((p) => ({ ...p, craftId: id })), helm: { ...v.helm, craftId: id } };
  };
  const aboard = (v: VesselSnapshot): Parameters<typeof inPart>[1] => ({ craft: v.id, poseRoot: { p: v.rRoot, q: v.q }, parts: v.parts });
  /** How whoever gets into the first or the second of two ships, or out of her, is drawn from the ground to the seat: how much of them, and in how much of the sky's light. */
  const boarding = async (number: 0 | 1, out: boolean): Promise<{ there: number[]; skies: number[] }> => {
    const c = stage();
    const fleet = [ship('one', 0), ship('two', 12)], on = aboard(fleet[number]!);
    const shot = (way: number): Shot => {
      const ann = way < 1 ? goingTo('ann', on, 'sc-cabin', 'cdr', way, {}, [[0, 0, 1], [0, 1, 0]], out) : seated('ann', on, 'sc-cabin', 'cdr');
      return { craft: fleet, people: [ann], eye: place(12 * number, 9, 4), to: place(12 * number, 0, 4) };
    };
    // (What they wear is there.)
    await c.settle(shot(0));
    const ways = Array.from({ length: 200 }, (_, k) => k / 180);
    if (out) await c.settle(shot(ways.reverse()[0]!));
    const looks = ways.map((way) => {
      c.draw(shot(way));
      const [chest] = named(c.people(), 'chest|cloth').sort((a, b) => b.look.fade! - a.look.fade!);
      return { there: chest?.look.fade ?? 0, sky: chest?.look.sky ?? NaN };
    });
    if (out) looks.reverse();
    return { there: looks.map((l) => l.there), skies: looks.map((l) => l.sky) };
  };
  const steps = (values: readonly number[]): number[] => values.slice(1).map((x, i) => values[i]! - x);
  /** From this picture on they are well inside. */
  const INSIDE = 135;

  it.each([['boards', false], ['gets out of', true]])('whoever %s the cabin that the cockpit draws is not seen in it, and neither goes nor comes at a stroke', async (_does, out) => {
    const { there } = await boarding(0, out);
    expect([there[0], Math.max(...there.slice(INSIDE))]).toEqual([1, 0]);
    expect(Math.min(...steps(there)), 'nobody is there again further in').toBeGreaterThanOrEqual(0);
    expect(Math.max(...steps(there))).toBeLessThan(0.1);
  });

  it('whoever is set down in a seat of it is not in it for a single picture', async () => {
    const c = stage();
    const one = ship('one', 0), eye = place(3, 3, EYES);
    await c.settle({ craft: one, people: [onGround('ann', 3, 3, 0, 0, { own: true })], eye, to: place(0, 0, 3), mode: 'walk', viewer: viewerAt(eye) });
    const me = seated('ann', aboard(one), 'sc-cabin', 'cdr', { own: true });
    const seat = v3.addScaled(me.poseRoot.p, quat.rotate(me.poseRoot.q, v3.unitZ()), 0.75);
    c.draw({ craft: one, people: [me], eye: seat, to: v3.add(seat, quat.rotate(me.poseRoot.q, v3.new(1, 0, -0.5))), mode: 'cockpit', viewer: viewerAt(seat) });
    expect(c.people()).toEqual([]);
  });

  it('whoever gets out of it in a suit that nobody has worn yet does not come at a stroke', async () => {
    const c = stage();
    const one = ship('one', 0), on = aboard(one), wears = { suit: defs.parts[one.parts[0]!.def]!.form!.stations[0]!.wear!, helmet: true };
    const view = { craft: one, eye: place(0, 9, 4), to: place(0, 0, 4) };
    await c.settle({ ...view, people: [onGround('bob', 0, -3)] });
    for (let i = 0; i < 60; i++) c.draw({ ...view, people: [seated('ann', on, 'sc-cabin', 'cdr', wears)] });
    const there: number[] = [0];
    for (let i = 0; i < 180; i++) {
      c.draw({ ...view, people: [goingTo('ann', on, 'sc-cabin', 'cdr', Math.max(0, 0.9 - i / 180), wears, [[0, 0, 1], [0, 1, 0]], true)] });
      there.push(Math.max(0, ...named(c.people(), 'chest|cloth').map((d) => d.look.fade!)));
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(there.at(-1)).toBe(1);
    expect(Math.max(...there.slice(1).map((x, i) => x - there[i]!))).toBeLessThan(0.1);
  });

  it('whoever is in it takes nobody’s place in a full picture', async () => {
    const c = stage({ people: 2 });
    const one = ship('one', 0);
    await c.settle({ craft: one, people: [...['cdr', 'plt', 'ms'].map((s) => seated(s, aboard(one), 'sc-cabin', s)), ...[0, 1].map((k) => goingTo(`in ${k}`, aboard(one), 'sc-cabin', 'cdr', 0.95, {}, [[0, 0, 1], [0, 1, 0]])), onGround('bob', 3, 1), onGround('eve', 4, 1)], eye: place(0, 9, 4), to: place(0, 0, 3) });
    expect(named(c.people(), 'chest|cloth')).toHaveLength(2);
  });

  it.each([['boards', false], ['gets out of', true]])('whoever %s another ship like it is there all the way, and the light on them changes once', async (_does, out) => {
    const { there, skies } = await boarding(1, out);
    expect(Math.min(...there)).toBe(1);
    expect(skies[0]).toBe(1);
    expect(Math.max(...skies.slice(INSIDE))).toBeCloseTo(0.1, 6);
    expect(Math.min(...steps(skies)), 'the sky does not come back further in').toBeGreaterThanOrEqual(0);
  });

  it('the cockpit draws one cabin: in that of another ship whose hatch is open her crew is seen', async () => {
    const c = stage();
    const fleet = [ship('one', 0), ship('two', 12)];
    await c.settle({ craft: fleet, people: fleet.map((v) => seated(`of ${v.id}`, aboard(v), 'sc-cabin', 'cdr')), eye: place(12, -20, 3), to: place(12, 0, 3) });
    const where = named(c.people(), 'chest|cloth').map((d) => Math.round(quat.rotateInv(axes, v3.sub(v3.add(at(d.rows), place(12, -20, 3)), origin)).x / 12));
    expect(where).toEqual([1]);
  });

  it('whoever climbs a craft that is joined to another like it is on that one', async () => {
    const parts = partsOf('heavy-lander', 'sc-frame');
    const there = parts.map((p) => ({ ...p, craftId: 'guest', localPos: v3.add(p.localPos, v3.new(20, 0, 0)) }));
    const both = craftOf(parts, poseAt(0, 0, 0, 5));
    const craft: VesselSnapshot = { ...both, crafts: [...both.crafts, { ...both.crafts[0]!, id: 'guest' }], parts: [...both.parts, ...there] };
    for (const [id, list] of [['ship', both.parts], ['guest', there]] as const) {
      const c = stage();
      const climber = onLadder('ann', thing(id, list, { p: craft.rRoot, q: craft.q }), 2);
      const eye = v3.add(climber.poseRoot.p, quat.rotate(axes, v3.new(0, -9, 1)));
      await c.settle({ craft, people: [climber], eye, to: climber.poseRoot.p });
      expect(v3.dist(v3.add(at(named(c.people(), 'hips')[0]!.rows), eye), climber.poseRoot.p), id).toBeLessThan(1.2);
    }
  });
});

describe('the light round them', () => {
  /** With a door that says how far it stands open. */
  const houseOf = (vehicle: string, door: number): PartSnapshot[] => partsOf(vehicle).map((p) => (defs.parts[p.def]!.form!.doors.length > 0 ? { ...p, channels: { names: ['door'], values: Float64Array.of(door) } } : p));

  it('on the way into a bunk under the ceiling it stays that of the room, and nobody sees them from outside', async () => {
    const hab = thing('hab', houseOf('module-hab', 0), poseAt(0, 0, 0, 1.6), { vehicleId: 'module-hab' });
    const within = compose(hab.poseRoot, { p: v3.new(0.6, -0.4, 0.5), q: quat.identity() }).p;
    const shot = (share: number, eye: Vec3): Shot => ({ things: [hab], people: [goingTo('ann', hab, 'hull', 'high-l', share)], eye, to: compose(hab.poseRoot, { p: v3.new(-0.8, -1.5, 0), q: quat.identity() }).p });
    for (const [eye, there] of [[within, true], [place(0, 9, 2), false]] as const) {
      const c = stage();
      await c.settle(shot(0, within));
      for (let k = 0; k <= 90; k++) {
        c.draw(shot(k / 90, eye));
        expect(c.count(), `picture ${k}`).toBe(there ? 1 : 0);
        for (const d of c.people()) expect(d.look.sky, `picture ${k}`).toBeCloseTo(0.1, 6);
      }
    }
  });

  it('from one house to the next it stays that of the rooms; whoever stands beside the tunnel has the whole sky', async () => {
    const c = stage();
    const parts = houseOf('module-commons', 0.62), FLOOR = -1.05, FACE = 3.3, LONG = 3;
    const ring = (y: number): Vec3[] => [[-0.6, 0], [0.6, 0], [0.6, 2.1], [-0.6, 2.1]].map(([x, z]) => v3.new(x, y, FLOOR + z!));
    const rings = [ring(FACE), ring(FACE + LONG)];
    // (As a town has it: what is its own ends at the far doorway.)
    const one = thing('one', parts, poseAt(0, 0, 0, 1.6), { vehicleId: 'module-commons', tunnels: [rings], radius: Math.max(...rings.flat().map(v3.len)) });
    const two = thing('two', parts, poseAt(0, 2 * FACE + LONG, Math.PI, 1.6), { vehicleId: 'module-commons' });
    const goes = (y: number): PersonSnapshot => (y < FACE + LONG / 2 ? inPart('ann', one, 'hull', [[0, y, FLOOR], [0, 1, 0], [0, 0, 1]]) : inPart('ann', two, 'hull', [[0, 2 * FACE + LONG - y, FLOOR], [0, -1, 0], [0, 0, 1]]));
    const shot = (who: PersonSnapshot): Shot => ({ things: [one, two], people: [who], eye: place(0.3, -1.5, 2.1), to: place(0, 9, 1.6) });
    await c.settle(shot(goes(1)));
    for (let y = 1; y < 2 * FACE + LONG - 1; y += 0.03) {
      c.draw(shot(goes(y)));
      expect(c.count()).toBe(1);
      for (const d of c.people()) expect(d.look.sky, `${y.toFixed(2)} m on the way`).toBeCloseTo(0.1, 6);
    }
    await c.settle(shot(inPart('ann', one, 'hull', [[1.3, FACE + 1, FLOOR], [0, 1, 0], [0, 0, 1]])));
    expect(c.people()[0]!.look.sky).toBe(1);
  });
});

describe('who is in the picture', () => {
  it('nobody behind the camera is drawn; a shadow that falls into the picture is', async () => {
    const c = stage();
    const shot: Shot = { people: [onGround('ann', 0, 0)], eye: place(20, 0, 1.6), to: place(0, 0, 1) };
    await c.settle(shot);
    expect(c.people().length).toBeGreaterThan(10);
    const away = { ...shot, to: place(40, 0, 1.6) };
    c.draw({ ...away, light: v3.new(1, 0, 0.3) });
    expect(c.count()).toBe(0);
    c.draw({ ...away, light: v3.new(-1, 0, 0.3) });
    expect([c.people().length, c.people(FINE).length > 10, c.people(COARSE).length > 10]).toEqual([0, true, true]);
  });

  it('in a crowd the nearest are, and oneself, and the same ones in the next picture', async () => {
    const c = stage({ people: 3 });
    // Two of them are as near as each other, now the one and now the other by a step.
    const crowd = (nudge: number): PersonSnapshot[] => [onGround('own', 0, 30, 0, 0, { own: true }), onGround('left', -1, 10 + nudge), onGround('right', 1, 10 - nudge), onGround('first', 0, 8), ...Array.from({ length: 6 }, (_, i) => onGround(`p${i}`, i - 4, 12 + 2 * i))];
    const shot = (nudge = 0): Shot => ({ people: crowd(nudge), eye: place(0, 0, 1.6), to: place(0, 10, 1) });
    await c.settle(shot());
    expect(c.count()).toBe(3);
    const where = (): string[] => named(c.people(), 'chest|cloth').map((d) => quat.rotateInv(axes, at(d.rows))).sort((a, b) => a.y - b.y).map(({ x, y }) => `${Math.round(x) || 0} ${Math.round(y)}`);
    const [first, second, own] = where();
    expect([first, second!.slice(-3), own]).toEqual(['0 8', ' 10', '0 30']);
    for (let i = 0; i < 20; i++) {
      c.draw(shot(i % 2 ? 0.3 : -0.3));
      expect(where()).toEqual([first, second, own]);
    }
  });

  it('whoever stands behind the camera takes nobody’s place before it, and there is always room for oneself', async () => {
    const c = stage();
    const five = Array.from({ length: 5 }, (_, i) => onGround(`five ${i}`, i - 2, 11));
    const forty = Array.from({ length: 40 }, (_, i) => onGround(`forty ${i}`, (i % 8) - 3.5, -2 - Math.floor(i / 8)));
    await c.settle({ people: [...forty, ...five], eye: place(0, 0, 1.6), to: place(0, 10, 1) });
    expect(c.count()).toBe(40);
    expect(named(c.people(), 'chest|cloth')).toHaveLength(5);
    const alone = stage({ people: 0 });
    await alone.settle({ people: [onGround('bob', 1, 4), onGround('ann', 0, 4, 0, 0, { own: true })], eye: place(0, 0, 1.6), to: place(0, 10, 1), mode: 'follow' });
    expect(alone.count()).toBe(1);
  });

  it('in a crowd too big for a picture nobody in the view comes or goes at a stroke', async () => {
    const c = stage({ people: 4 });
    const row = Array.from({ length: 14 }, (_, i) => onGround(`p${i}`, 2 * i, 8));
    const eyeAt = (k: number): number => 2 + (1.5 * k) / 60;
    const shot = (k: number): Shot => ({ people: row, eye: place(eyeAt(k), 0, 1.6), to: place(eyeAt(k), 10, 1) });
    await c.settle(shot(0));
    let before: number[] | null = null, came = 0;
    for (let k = 1; k < 800; k++) {
      c.draw(shot(k));
      const there = row.map(() => 0);
      for (const d of named(c.people(), 'chest|cloth')) there[Math.round((quat.rotateInv(axes, at(d.rows)).x + eyeAt(k)) / 2)] = d.look.fade!;
      for (const [i, now] of there.entries()) {
        if (!before || Math.abs(2 * i - eyeAt(k)) > 5.6) continue;
        expect(Math.abs(now - before[i]!), `number ${i} in picture ${k}`).toBeLessThan(0.1);
        if (now === 1 && before[i]! < 1) came++;
      }
      before = there;
    }
    expect(came).toBeGreaterThan(4);
  });

  it('whoever was nowhere for a moment is there again', async () => {
    const c = stage();
    const shot = (more: Partial<PersonSnapshot> = {}): Shot => ({ people: [{ ...onGround('ann', 0, 0), ...more }, onGround('bob', 1, 0)], eye: place(5, 0, 1.6), to: place(0, 0, 1) });
    await c.settle(shot());
    const nowhere = v3.new(NaN, NaN, NaN), { q } = onGround('ann', 0, 0).poseRoot;
    for (const lost of [{ poseRoot: { p: nowhere, q } }, { velocity: nowhere }, { felt: nowhere }]) {
      for (let i = 0; i < 3; i++) c.draw(shot(lost));
      expect(c.people().every((d) => d.rows.every(Number.isFinite))).toBe(true);
      for (let i = 0; i < 3; i++) c.draw(shot());
      expect([c.count(), c.people().every((d) => d.rows.every(Number.isFinite))]).toEqual([2, true]);
    }
  });

  it('they are as broad as their build and as colourful as their cloth', async () => {
    const c = stage();
    const [slim, stout] = [WARDROBE.builds[0]!, WARDROBE.builds.at(-1)!];
    await c.settle({ people: [onGround('ann', 0, 0, 0, 0, { look: { build: slim.id, cloth: 'red' } }), onGround('bob', 0, 2, 0, 0, { look: { build: stout.id, cloth: 'navy' } })], eye: place(6, 1, 1.6), to: place(0, 1, 1) });
    const of = (y: number, piece: string): Item => named(c.people(), piece).find((d) => Math.abs(quat.rotateInv(axes, v3.sub(v3.add(at(d.rows), place(6, 1, 1.6)), origin)).y - y) < 0.6)!;
    const width = (d: Item): number => Math.hypot(d.rows[1]!, d.rows[5]!, d.rows[9]!);
    for (const [piece, share] of [['chest|cloth', 1], ['thigh', 0.5], ['head|skin', 0]] as const) expect(width(of(2, piece)) - width(of(0, piece)), piece).toBeCloseTo(share * (stout.girth - slim.girth), 5);
    expect([0, 2].map((y) => of(y, 'chest|cloth').look.tint)).toEqual(['red', 'navy'].map((id) => [...WARDROBE.cloth.find((x) => x.id === id)!.color, 1]));
  });

  it('they are things that move, and what they cost a shadow map goes by their size', async () => {
    const c = stage();
    await c.settle({ people: [onGround('ann', 0, 0)], eye: place(3, 0, 1.6), to: place(0, 0, 1) });
    const chests = (batch: string): string[] => named(c.people(batch), 'chest|cloth').map(levelOf);
    expect([chests(SEEN), chests(FINE), chests(COARSE)]).toEqual([['0'], ['1'], ['2']]);
    for (const batch of [SEEN, FINE, COARSE]) expect(c.people(batch).every((d) => d.look.bodyFixed === false), batch).toBe(true);
    await c.settle({ people: [onGround('ann', 0, 0)], eye: place(90, 0, 1.6), to: place(0, 0, 1) });
    expect([c.count(), c.people(FINE).length, c.people(COARSE).length]).toEqual([1, 0, 0]);
  });

  it('their feet are on the ground of a slope where the terrain is known', async () => {
    const body = base.bodies.find((b) => b.id === base.vessels[0]!.bodyId)!, out = v3.sub(origin, body.rRoot);
    const [far, east, SLOPE] = [v3.len(out), quat.rotate(axes, v3.unitX()), Math.tan((15 * Math.PI) / 180)];
    const over = (x: Vec3): number => SLOPE * v3.dot(x, east);
    const groundHeight = (_body: string, dir: Vec3): number => far - defs.bodies[body.id]!.radius + over(v3.sub(v3.scale(quat.rotate(body.qFixedToRoot, dir), far), out));
    const eye = place(0, 4, 1.6);
    const gap = async (options: VesselVisualOptions): Promise<number> => {
      const c = stage(options);
      await c.settle({ people: [onGround('ann', 0, 0, Math.PI / 2)], eye, to: place(0, 0, 0.5) });
      return Math.max(...named(c.people(), 'boot').map((d) => v3.sub(v3.add(at(d.rows, 0, 0, -BODY.ankle), eye), origin)).map((x) => Math.abs(v3.dot(x, v3.normalize(out)) - over(x))));
    };
    expect(await gap({ groundHeight })).toBeLessThan(0.005);
    expect(await gap({ groundHeight: () => null })).toBeGreaterThan(0.02);
  });

  it('a dark face does not dye the helmet round it', async () => {
    const c = stage();
    const [suit] = Object.values(defs.gear!).filter((g) => g.kind === 'suit' && WARDROBE.suits.get(g.look)?.faces.visor === 'glass-clear').map((g) => g.id);
    const dark = WARDROBE.skin.find((s) => s.id === 'dark')!.color, light = WARDROBE.skin.find((s) => s.id === 'fair')!.color;
    const tints = (skin: string, helmet: boolean): Promise<Map<string, unknown>> =>
      c.settle({ people: [onGround('ann', 0, 0, 0, 0, { suit: suit!, helmet, look: { skin, cloth: 'white' } })], eye: place(4, 0, 1.6), to: place(0, 0, 1.4) }).then(() => new Map(headsOf(c.people()).map((d) => [d.model.replace(/^.*\|(\w+)\..*$/, '$1'), d.look.tint])));
    const [a, b] = [await tints('dark', true), await tints('fair', true)];
    expect([a.get('skin'), b.get('skin')]).toEqual([[...dark, 1], [...light, 1]]);
    expect([...a].filter(([dye]) => dye !== 'skin')).toEqual([...b].filter(([dye]) => dye !== 'skin'));
    expect(a.size).toBeGreaterThan(1);
    // With the visor up they still have a face, and one head.
    expect((await tints('dark', false)).get('skin')).toEqual([...dark, 1]);
    expect(headsOf(c.people()).filter((d) => d.model.includes('|skin'))).toHaveLength(1);
  });

  it('has two dark eyes in every outfit', () => {
    for (const { id } of [WARDROBE.clothes, ...WARDROBE.suits.values()]) {
      const meshes = Object.values(outfitModels(id, true)).map((m) => m.lods[0]!);
      // The darkest of what is met from in front of the face, between the nose and the brow, on either side.
      for (const side of [-1, 1]) {
        const met: number[] = [];
        for (let z = 0.16; z < 0.25; z += 0.003) {
          let near = Infinity, colour = 1;
          for (const mesh of meshes) for (const { material, start, count } of mesh.groups) for (let i = start; i < start + count; i += 3) {
            const [a, b, c] = [0, 1, 2].map((k) => Array.from(mesh.positions.subarray(3 * mesh.indices[i + k]!, 3 * mesh.indices[i + k]! + 3)) as Vec3Tuple) as [Vec3Tuple, Vec3Tuple, Vec3Tuple];
            const y = side * 0.031, area = (b[1] - a[1]) * (c[2] - a[2]) - (c[1] - a[1]) * (b[2] - a[2]);
            const v = ((y - a[1]) * (c[2] - a[2]) - (c[1] - a[1]) * (z - a[2])) / area, w = ((b[1] - a[1]) * (z - a[2]) - (y - a[1]) * (b[2] - a[2])) / area;
            if (!(v >= 0 && w >= 0 && v + w <= 1)) continue;
            const x = a[0] + v * (b[0] - a[0]) + w * (c[0] - a[0]);
            if (x < 0.115 && 0.115 - x < near) { near = 0.115 - x; colour = Math.max(...materialDef(mesh.materialIds[material]!).baseColor); }
          }
          met.push(colour);
        }
        expect(Math.min(...met), `${id}, ${side < 0 ? 'right' : 'left'}`).toBeLessThan(0.05);
      }
    }
  });

  it('behind a visor one cannot see through there is a face when it is up', async () => {
    const c = stage();
    const suit = Object.values(defs.gear!).find((g) => g.kind === 'suit' && WARDROBE.suits.get(g.look)?.faces.visor !== 'glass-clear')!.id;
    const faces = async (helmet: boolean): Promise<number> => {
      await c.settle({ people: [onGround('ann', 0, 0, 0, 0, { suit, helmet })], eye: place(4, 0, 1.6), to: place(0, 0, 1.4) });
      return headsOf(c.people()).filter((d) => d.model.includes('|skin')).length;
    };
    expect([await faces(true), await faces(false)]).toEqual([0, 1]);
  });
});

describe('what they wear', () => {
  const suits = (): string[] => Object.values(defs.gear!).filter((g) => g.kind === 'suit').map((g) => g.id);

  it('comes in behind everything a flight waits for, one outfit at a time', async () => {
    const c = stage();
    const parts = partsOf('heavy-lander', 'sc-frame', 'sc-legs', 'sc-eng-1', 'cap-cap');
    const people = [null, ...suits()].map((suit, i) => onGround(`p${i}`, 3 * i, -8, 0, 0, { suit, helmet: true }));
    const shot: Shot = { craft: craftOf(parts, poseAt(0, 0, 0, 5)), people, eye: place(3, -20, 3), to: place(3, 0, 3) };
    let idle = 0;
    for (let i = 0; i < 2000 && !(i > 5 && c.complete()); i++) {
      c.draw(shot);
      if (c.others().length > 0 && !c.complete()) {
        // The picture of the flight is taken without them.
        expect(c.feature.isIdle!()).toBe(true);
        idle++;
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(idle).toBeGreaterThan(0);
    expect(c.count()).toBe(people.length);
    expect(c.asked.filter((r) => r.kind === 'person')).toHaveLength(people.length);
    expect(c.onTheWay).toEqual({ outfits: 0, parts: 0 });
  });

  it('is what they had on until the other is there', async () => {
    const c = stage();
    const shot = (suit: string | null): Shot => ({ people: [onGround('ann', 0, 0, 0, 0, { suit, helmet: suit !== null })], eye: place(5, 0, 1.6), to: place(0, 0, 1) });
    await c.settle(shot(null));
    const outfit = (): string => c.people()[0]!.model.split('.')[0]!;
    const plain = outfit();
    c.draw(shot(suits()[0]!));
    expect(outfit()).toBe(plain);
    await c.settle(shot(suits()[0]!));
    expect(outfit()).not.toBe(plain);
  });

  it('that cannot be made is said once, and nothing waits for it', async () => {
    const direct = directModelSource(defs);
    const c = stage({ models: { ...direct, build: (request) => (request.kind === 'person' ? Promise.reject(new Error('no such cloth')) : direct.build(request)) } });
    await c.settle({ people: [onGround('ann', 0, 0), onGround('bob', 1, 0)], eye: place(5, 0, 1.6), to: place(0, 0, 1) });
    expect([c.errors.length, c.errors[0]!.includes('no such cloth'), c.count()]).toEqual([1, true, 0]);
  });

  it('is asked for by nobody where nobody is', async () => {
    const parts = partsOf('jeep');
    for (const people of [undefined, []]) {
      const c = stage();
      await c.settle({ things: [thing('jeep', parts, poseAt(0, 0))], ...(people ? { people } : {}), eye: place(6, 0, 3), to: place(0, 0, 1) });
      expect([c.asked.filter((r) => r.kind === 'person').length, c.people().length, c.count(), c.errors]).toEqual([0, 0, 0, []]);
      expect(c.others().length).toBeGreaterThan(0);
    }
  });
});
