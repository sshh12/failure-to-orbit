/**
 * Many craft in one scene: what of each the vessel feature hands to the mesh batches - nothing of a craft out of
 * the picture, body-fixed items of one at rest, one model of one that is far away.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { firstPresentableVehicleId } from '@/core/access/presentable';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState, FrameContext, LocalLight, ModelData, PbrMaterialDef, RenderContext } from '@/core/contracts/render';
import type { PartSnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { StandingSnapshot } from '@/core/contracts/viewer';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { mat4, quat, v3, type Vec3 } from '@/core/math';
import { registerCore, type CoreApi } from '@/render/core/coreApi';
import { buildBodyPoses, buildProjection, buildStandingPoses, buildVesselPoses } from '@/render/core/frame/math';
import { RestTracker } from '@/render/core/frame/rest';
import type { InstanceLook } from '@/render/core';
import { directModelSource } from '@/render/vehicle/modelSource';
import { canBeDrawn } from '@/render/vehicle/parts';
import { kitPart } from '@/render/vehicle/parts/kit';
import { createVesselVisualFeature, type VesselVisualOptions } from '@/render/vehicle/vesselFeature';
import { assembleVessel, vesselPartSnapshots } from '@/sim/vessel/public';
import { standsInBatches } from './onCard';

interface Drawn {
  batch: string;
  model: string;
  at: Vec3;
  /** Where the model's axis tip, 1 m from its origin, stands relative to the camera, and where it is said to have stood a picture ago. */
  tip: Vec3;
  tipBefore: Vec3;
  bodyFixed: boolean;
  moved: number | undefined;
  tint: InstanceLook['tint'];
  materials: readonly PbrMaterialDef[];
}

let defs: DefLibrary;
let base: SimSnapshot;
let parts: PartSnapshot[];

beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
  base = createFakeSim(defs, { scene: 'pad' }).peek();
  parts = vesselPartSnapshots(assembleVessel(defs, firstPresentableVehicleId(defs)!, { craft: { craftId: 'craft-1', ownerId: null, name: 'one', joinedTick: 0 } }));
});

const partsOf = (vehicle: string): PartSnapshot[] => vesselPartSnapshots(assembleVessel(defs, vehicle, { craft: { craftId: 'craft-1', ownerId: null, name: 'one', joinedTick: 0 } }));

/** Things that stand about: how many, how far apart, and how far all of them have come, m. */
interface Row {
  vehicle: string;
  things?: number;
  spacing?: number;
  along?: number;
  /** How much farther off one of them stands, m. */
  farther?: (i: number) => number;
  /** What one of them is otherwise. */
  each?: (i: number) => Partial<StandingSnapshot>;
}
const kinds = new Map<string, PartSnapshot[]>();
/** (All things of a vehicle share one list, as a session gives it.) */
const partsOfKind = (vehicle: string): PartSnapshot[] => kinds.get(vehicle) ?? kinds.set(vehicle, partsOf(vehicle)).get(vehicle)!;

const HOUSE_HULL = 'module-hab';
const directParts = (def: string) => ({ models: kitPart(defs.parts[def]!, defs.parts[def]!.form!).models });

/** The feature over a store that writes down what each batch is given. */
function crowd({ forgets = false, ...options }: VesselVisualOptions & { forgets?: boolean } = {}) {
  let drawn: Drawn[] = [];
  /** Whether the rest of the picture is in. */
  const picture = { whole: true };
  const made: string[] = [];
  /** The models whose maps nobody has asked for. */
  const bare = new Set<string>();
  /** The maps that are on their way while the line is slow: those somebody waits for, and the others. */
  const maps = { slow: false, waited: 0, behind: 0 };
  const write = (batch: string, model: { name: string }, rows: Float64Array, prev: Float64Array, look: InstanceLook): void => {
    const tip = (m: Float64Array): Vec3 => ({ x: m[1]! + m[3]!, y: m[5]! + m[7]!, z: m[9]! + m[11]! });
    drawn.push({ batch, model: model.name, at: { x: rows[3]!, y: rows[7]!, z: rows[11]! }, tip: tip(rows), tipBefore: tip(prev), bodyFixed: look.bodyFixed, moved: look.moved, tint: look.tint, materials: (model as { name: string; materials?: readonly PbrMaterialDef[] }).materials ?? [] });
  };
  const meshes = {
    createModel: (data: ModelData) => {
      made.push(data.name);
      bare.add(data.name);
      const { min, max } = data.lods[0]!.bounds;
      const boundsCenter = min.map((v, i) => (v + max[i]!) / 2);
      /** Whether somebody waits for its maps; null: they were not asked for. */
      let waited: boolean | null = null;
      const requestTextures = (behind = false): Promise<void> => {
        bare.delete(data.name);
        if (maps.slow && waited !== true && !(waited === false && behind)) {
          if (waited === false) maps.behind--;
          maps[behind ? 'behind' : 'waited']++;
          waited = !behind;
        }
        return Promise.resolve();
      };
      return { name: data.name, materials: data.materials, lodCount: data.lods.length, boundsCenter, boundsRadius: Math.hypot(...max.map((v, i) => v - min[i]!)) / 2, triangles: data.lods.map((l) => l.indices.length / 3), requestTextures, destroy() {} };
    },
    createBatch: (batch: string) => ({
      begin() {
        drawn = drawn.filter((d) => d.batch !== batch);
      },
      addRows: (model: { name: string }, rows: Float64Array, prev: Float64Array, _scale: number, look: InstanceLook) => write(batch, model, rows, prev, look),
      finish() {},
      destroy() {},
      stats: { instances: 0, triangles: 0, shadowTriangles: 0 },
    }),
    createStands: standsInBatches((batch, model, rows, before, _scale, look) => write(batch, model, rows, before, look), forgets),
    registerCoarseTexture() {},
    isIdle: () => maps.waited === 0,
    loads: () => ({ behind: maps.behind }),
  };
  const ctx = { defs, perf: { cpuBegin() {}, cpuEnd() {}, counter() {} } } as unknown as RenderContext;
  let complete = (): boolean => true;
  registerCore(ctx, { meshes, isIdle: () => picture.whole, completeWhen: (all: () => boolean) => void (complete = all) } as unknown as CoreApi);
  const feature = createVesselVisualFeature({ models: directModelSource(defs), ...options });
  feature.init!(ctx);
  let index = 0;
  let lights: LocalLight[] = [];
  const rest = new RestTracker();
  /** One frame from `distance` m south of the craft; `ahead`: looking at it, or away from it. */
  const frame = (o: { distance: number; ahead?: boolean; atRest?: boolean; parts?: PartSnapshot[]; count?: number; standing?: Row; wentHome?: boolean; ownParts?: PartSnapshot[] }): void => {
    const vessel: VesselSnapshot = { ...base.vessels[0]!, parts: o.parts ?? parts, crafts: [{ ...base.vessels[0]!.crafts[0]!, id: 'craft-1', parent: null }] };
    const up = v3.normalize(vessel.r);
    const back = v3.normalize(v3.cross(up, { x: 0.3, y: 0.5, z: 0.8 }));
    const others = Array.from({ length: (o.count ?? 1) - 1 }, (_, i): VesselSnapshot => {
      const id = `craft-${i + 2}`;
      return { ...vessel, id, rRoot: v3.addScaled(vessel.rRoot, back, -40 * (i + 1)), parts: vessel.parts.map((p) => ({ ...p, craftId: id })), crafts: [{ ...vessel.crafts[0]!, id }] };
    });
    const before = { ...base, vessels: [vessel, ...others] };
    // What stands about is in a row across the picture, beside where the craft is and in its place.
    const { vehicle, things = 1, spacing = 20, along = 0, farther = () => 0, each }: Row = o.standing ?? { vehicle: '', things: 0 };
    const side = v3.cross(up, back);
    const standing = Array.from({ length: things }, (_, i): StandingSnapshot => ({
      craft: `thing-${i}`, settlement: null, vehicleId: vehicle, body: vessel.bodyId, radius: 200, parts: partsOfKind(vehicle), channels: {}, revision: 0,
      poseRoot: { p: v3.addScaled(v3.addScaled(vessel.rRoot, side, (i - (things - 1) / 2) * spacing + along), back, -farther(i)), q: quat.fromBasis(v3.cross(back, up), back, up) },
      ...each?.(i),
    }));
    const snapshot: SimSnapshot = { ...before, ...(o.standing ? { vessels: o.ownParts ? [{ ...vessel, parts: o.ownParts }] : [], standing } : {}), ...(o.wentHome ? { standing: [{ ...standing[0]!, craft: 'craft-1' }] } : {}) };
    // (Between two pictures the ground runs a long way through space, and all that is on it.)
    const ran = v3.scale(back, 15);
    const prevSnapshot: SimSnapshot = o.wentHome ? { ...before, bodies: before.bodies.map((b) => ({ ...b, rRoot: v3.add(b.rRoot, ran) })), vessels: before.vessels.map((v) => ({ ...v, rRoot: v3.add(v.rRoot, ran), boundingRadius: 3 })) } : snapshot;
    const z = o.ahead === false ? v3.neg(back) : back;
    const camera: CameraState = { mode: 'chase', kind: 'external', positionRoot: v3.addScaled(vessel.rRoot, back, o.distance), qViewToRoot: quat.fromBasis(v3.cross(up, z), up, z), fovY: 0.8, insideVesselId: null, focusVesselId: null, focusBodyId: null, exposureCompensation: 0, minEv100: null, fillLight: 0 };
    const vessels = [...buildVesselPoses(snapshot, snapshot, camera, camera).map((v) => ({ ...v, atRest: o.atRest ?? false })), ...buildStandingPoses(snapshot, snapshot, camera, camera, rest, rest.update(snapshot))];
    const bodies = buildBodyPoses(snapshot, snapshot, camera, camera, defs).map((b) => ({ ...b, sunDir: up }));
    const projection = buildProjection(camera.fovY, 1280, 720, [0, 0]);
    lights = [];
    index++;
    feature.prepare!({
      frameIndex: index, realTime: index / 60, realDt: 1 / 60, snapshot, prevSnapshot, camera, prevCamera: camera, renderSize: [1280, 720], displaySize: [1280, 720],
      view: mat4.viewRotation(camera.qViewToRoot), proj: projection.proj, projUnjittered: projection.projUnjittered, bodies, vessels,
      vesselPose: (id: string) => vessels.find((v) => v.id === id), bodyPose: (id: string) => bodies.find((b) => b.id === id)!, sun: { dirRoot: up }, lights, animate: true,
    } as unknown as FrameContext);
  };
  const settle = async (o: Parameters<typeof frame>[0]): Promise<void> => {
    for (let i = 0; i < 4000; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      frame(o);
      if (feature.isIdle!() && complete() && i > 30) return;
    }
    throw new Error('the feature did not come to rest');
  };
  /** From now on, how many parts were posed since it was last asked. */
  const countPoses = (of = parts): (() => number) => {
    let n = 0;
    for (const def of new Set(of.map((p) => p.def))) {
      const visual = feature.partVisual(def)!;
      const pose = visual.pose.bind(visual);
      visual.pose = (input, emit) => {
        n++;
        pose(input, emit);
      };
    }
    return () => {
      const was = n;
      n = 0;
      return was;
    };
  };
  return { feature, picture, maps, complete: () => complete(), made, bare, frame, settle, countPoses, of: (batch: string) => drawn.filter((d) => d.batch === batch), lights: () => lights };
}

describe('a crowd of craft', () => {
  it('a craft behind the camera is not posed; turned to, it is drawn whole in that frame', async () => {
    const c = crowd();
    await c.settle({ distance: 400 });
    const whole = c.of('vehicle').length;
    expect(whole).toBeGreaterThan(parts.length / 2);
    c.frame({ distance: 400, ahead: false });
    expect([c.feature.stats.culled, c.of('vehicle').length, c.of('vehicle-casters-coarse').length]).toEqual([1, 0, 0]);
    c.frame({ distance: 400 });
    expect([c.feature.stats.culled, c.of('vehicle').length]).toEqual([0, whole]);
  });

  it('a craft at rest is a body-fixed caster where it was posed; one that moves is not; a part that changes is seen in the next frame', async () => {
    const c = crowd();
    await c.settle({ distance: 100 });
    const moving = c.of('vehicle');
    expect(new Set([...moving, ...c.of('vehicle-casters-coarse')].map((d) => d.bodyFixed))).toEqual(new Set([false]));
    for (let i = 0; i < 3; i++) c.frame({ distance: 100, atRest: true });
    const resting = c.of('vehicle');
    expect(c.feature.stats.resting).toBe(1);
    expect(new Set([...resting, ...c.of('vehicle-casters-coarse')].map((d) => d.bodyFixed))).toEqual(new Set([true]));
    expect(resting.map((d) => d.model)).toEqual(moving.map((d) => d.model));
    resting.forEach((d, i) => expect(v3.dist(d.at, moving[i]!.at), d.model).toBeLessThan(1e-6));
    const shifted = parts.map((p, i) => (i === parts.length - 1 ? { ...p, localPos: v3.add(p.localPos, { x: 0, y: 1, z: 0 }) } : p));
    c.frame({ distance: 100, atRest: true, parts: shifted });
    expect(c.of('vehicle').filter((d, i) => v3.dist(d.at, resting[i]!.at) > 0.9).length).toBeGreaterThan(0);
  });

  it('a craft at rest is not posed again for what no one can see of it; for what one can, the parts are that have changed', async () => {
    const c = crowd();
    await c.settle({ distance: 100, atRest: true });
    const poses = c.countPoses();
    /** The parts as a snapshot states them, every object new: the engines' air pressure a rounding error off, their nozzles turned by `gimbal`. */
    const stated = (k: number, gimbal: number): PartSnapshot[] =>
      parts.map((p) => ({ ...p, localPos: { ...p.localPos }, localRot: { ...p.localRot }, modules: p.modules.map((m) => (m.type === 'engine' ? { ...m, ambientPressure: 100_399.3125 + (k % 2) * 1e-8, massFlow: k * 1e-12, gimbal: [gimbal, 0] } : { ...m })) }));
    for (let k = 0; k < 20; k++) c.frame({ distance: 100, atRest: true, parts: stated(k, 0) });
    expect(poses()).toBe(0);
    c.frame({ distance: 100, atRest: true, parts: stated(0, 0.08) });
    const engines = poses();
    expect(engines).toBe(parts.filter((p) => p.modules.some((m) => m.type === 'engine')).length);
    // A nozzle that turns by less than shows in any one frame still arrives where it goes.
    for (let k = 0; k < 40; k++) c.frame({ distance: 100, atRest: true, parts: stated(k, 0.08 - 0.00005 * k) });
    expect(poses()).toBeGreaterThan(10 * engines);
  });

  it('what moves on a craft tells the resolve where it stood a picture ago: a nozzle that swings leaves no smear', async () => {
    const swung = (gimbal: number): PartSnapshot[] => parts.map((p) => ({ ...p, modules: p.modules.map((m) => (m.type === 'engine' ? { ...m, gimbal: [gimbal, 0] } : m)) }));
    for (const atRest of [false, true]) {
      const c = crowd();
      await c.settle({ distance: 60, atRest, parts: swung(0) });
      c.frame({ distance: 60, atRest, parts: swung(0.02) });
      const was = c.of('vehicle');
      c.frame({ distance: 60, atRest, parts: swung(0.05) });
      const now = c.of('vehicle');
      expect(now.map((d) => d.model)).toEqual(was.map((d) => d.model));
      expect(now.filter((d, i) => v3.dist(d.tip, was[i]!.tip) > 0.02).length, 'items that swing').toBeGreaterThan(0);
      now.forEach((d, i) => expect(v3.dist(d.tipBefore, was[i]!.tip), d.model).toBeLessThan(1e-6));
    }
  });

  it('a hatch that falls shut within one long picture has come to rest in the next', async () => {
    const cabin = partsOf('solstice-egret').find((p) => p.def === 'egret-cabin')!;
    const names = [...new Set(defs.parts[cabin.def]!.form!.joints.map((j) => j.channel))];
    const hatch = (way: number): PartSnapshot[] => [{ ...cabin, localPos: v3.zero(), channels: { names, values: Float64Array.from(names, (n) => (n === 'hatch' ? way : 0)) } }];
    const c = crowd();
    await c.settle({ distance: 12, atRest: true, parts: hatch(40) });
    const running = (): number => c.of('vehicle').filter((d) => v3.dist(d.tip, d.tipBefore) > 1e-6).length;
    c.frame({ distance: 12, atRest: true, parts: hatch(0) });
    expect(running()).toBeGreaterThan(0);
    c.frame({ distance: 12, atRest: true, parts: hatch(0) });
    expect(running()).toBe(0);
  });

  it('distant craft that come into range together are looked at a few a frame, and cost the same in every frame after', async () => {
    const c = crowd();
    await c.settle({ distance: 300, count: 12 });
    const poses = c.countPoses();
    let most = 0;
    for (let k = 0; k < 40; k++) {
      c.frame({ distance: 9000, atRest: true, count: 12 });
      const posed = poses();
      // (The first also poses each for its parts, as one that has just come to rest.)
      if (k > 0) most = Math.max(most, posed);
    }
    expect(most).toBeLessThanOrEqual(4 * parts.length);
    await c.settle({ distance: 9000, atRest: true, count: 12 });
    expect(c.feature.stats.far).toBe(12);
    poses();
    // (What could shine is posed every frame, for itself; no frame poses more than that.)
    const each = Array.from({ length: 70 }, () => {
      c.frame({ distance: 9000, atRest: true, count: 12 });
      return poses();
    });
    expect(Math.max(...each)).toBe(Math.min(...each));
    expect(each[0]).toBeLessThan(12 * parts.length);
  });

  it('a craft some pixels across is one model where the craft was, that also casts its shadow; nearer, it has its parts again', async () => {
    const c = crowd();
    await c.settle({ distance: 8000 });
    expect(c.feature.stats.far).toBe(1);
    expect(c.of('vehicle').map((d) => d.model)).toEqual(['far']);
    expect(c.of('vehicle-casters-coarse').map((d) => d.model)).toEqual(['far']);
    for (let i = 0; i < 30; i++) c.frame({ distance: 300 });
    expect(c.feature.stats.far).toBe(0);
    expect(c.of('vehicle').length).toBeGreaterThan(parts.length / 2);
  });

  it('a craft hot enough to glow keeps its parts at any distance', async () => {
    const c = crowd();
    await c.settle({ distance: 8000 });
    const hot = parts.map((p, i) => (i === 0 ? { ...p, tempSkin: 1200 } : p));
    for (let i = 0; i < 30; i++) c.frame({ distance: 8000, parts: hot });
    expect([c.feature.stats.far, c.of('vehicle').length > parts.length / 2]).toEqual([0, true]);
  });

  it('a livery colours every item of its craft, near and far', async () => {
    const red = [1, 0.2, 0.2, 0.8] as const;
    const c = crowd({ livery: (craft) => (craft.id === 'craft-1' ? red : null) });
    await c.settle({ distance: 300 });
    expect(new Set(c.of('vehicle').map((d) => d.tint))).toEqual(new Set([red]));
    await c.settle({ distance: 8000 });
    expect(c.of('vehicle').map((d) => [d.model, d.tint])).toEqual([['far', red]]);
  });
});

describe('a craft drawn from the looks of its parts', () => {
  it('nothing is built for a craft that is too far away to be seen; nearer by, all of it is', async () => {
    const c = crowd();
    for (let i = 0; i < 5; i++) c.frame({ distance: 2e5 });
    expect([c.feature.stats.building, c.feature.stats.culled]).toEqual([0, 1]);
    await c.settle({ distance: 400 });
    expect(c.of('vehicle').length).toBeGreaterThan(0);
  });

  it('every vehicle of the library has something to draw for each of its parts', () => {
    for (const v of Object.values(defs.vehicles)) for (const p of v.parts) expect(canBeDrawn(defs.parts[p.def]), `${v.id}: ${p.def}`).toBe(true);
  });

  it('a craft is drawn without a part nobody can draw, and the page says so once', async () => {
    const said = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const c = crowd();
    const odd = [...parts, { ...parts[0]!, instanceId: 'odd', def: 'a-part-of-tomorrow' }];
    await c.settle({ distance: 100, parts: odd });
    const drawn = c.of('vehicle').length;
    await c.settle({ distance: 100 });
    expect(drawn).toBe(c.of('vehicle').length);
    await c.settle({ distance: 100, parts: odd });
    expect(said.mock.calls.map((call) => String(call[0])).filter((text) => text.includes('a-part-of-tomorrow'))).toHaveLength(1);
    said.mockRestore();
  });

  it('a jet stands in the colours its look names, near and far, and not in white', async () => {
    const jet = partsOf('carrier-jet');
    const c = crowd();
    const { paint } = defs.parts[jet[0]!.def]!.look!;
    const colours = Object.values(paint).map((slot) => defs.materials!.paints[slot.default]!.color);
    await c.settle({ distance: 25, parts: jet });
    const near = c.of('vehicle').flatMap((d) => d.materials.map((m) => m.baseColor));
    for (const colour of colours) expect(near).toContainEqual(colour);
    expect(near).not.toContainEqual([1, 1, 1]);
    await c.settle({ distance: 3000, parts: jet });
    expect(c.of('vehicle')[0]!.model).toBe('far');
    expect(c.of('vehicle')[0]!.materials.map((m) => m.baseColor.map((x) => x.toFixed(3)))).toContainEqual(colours[0]!.map((x) => x.toFixed(3)));
  });

  it('what moves on a jet is drawn as long as the jet is large enough for its level, however small it is by itself', async () => {
    const jet = partsOf('carrier-jet');
    const c = crowd();
    const joints = (): Set<string> => new Set(c.of('vehicle').map((d) => /\.([^|]+)\|/.exec(d.model)?.[1]).filter((j) => j !== undefined));
    await c.settle({ distance: 25, parts: jet });
    const all = joints();
    expect(all.size).toBeGreaterThan(15);
    // (The jet is some 150 pixels long here and the smallest of its pieces two. The rods of its ladder are finer than a pixel.)
    await c.settle({ distance: 110, parts: jet });
    expect([...all].filter((j) => !joints().has(j))).toEqual(['ladder']);
  });

  it('whoever sits in a jeep looks out: its panes are drawn to an eye outside and not to one inside', async () => {
    const jeep = partsOf('jeep');
    const c = crowd();
    const panes = (): number => c.of('vehicle').filter((d) => d.model.includes('|pane')).length;
    for (const atRest of [false, true]) {
      await c.settle({ distance: 8, parts: jeep, atRest });
      expect(panes()).toBeGreaterThan(0);
      const others = c.of('vehicle').length - panes();
      await c.settle({ distance: 0.4, parts: jeep, atRest });
      expect([panes(), c.of('vehicle').length]).toEqual([0, others]);
    }
  });

  it('whoever stands beside a jet sees its canopy, and whoever is in a room of a craft looks out of every window of it', async () => {
    /** The craft moved so that the eye, at the craft's origin, is at a point of its first part. */
    const seenFrom = (craft: PartSnapshot[], [x, y, z]: readonly number[]): PartSnapshot[] => {
      const { localPos, localRot } = craft[0]!;
      const eye = v3.add(localPos, quat.rotate(localRot, { x: x!, y: y!, z: z! }));
      return craft.map((p) => ({ ...p, localPos: v3.sub(p.localPos, eye) }));
    };
    let c = crowd();
    const panes = async (parts: PartSnapshot[]): Promise<number> => {
      await c.settle({ distance: 0.001, parts });
      return c.of('vehicle').filter((d) => d.model.includes('|pane')).length;
    };
    const formOf = (craft: PartSnapshot[]) => defs.parts[craft[0]!.def]!.form!;
    const roomOf = (craft: PartSnapshot[]) => formOf(craft).zones[0]!.pieces[0]!.at;
    const jet = partsOf('carrier-jet');
    expect(await panes(seenFrom(jet, [3, 4.75, -0.4]))).toBeGreaterThan(0);
    expect(await panes(seenFrom(jet, roomOf(jet)))).toBe(0);
    // (Nor is the sight before the pilot's eyes a dark plate.)
    const clear = () => c.of('vehicle').filter((d) => d.materials.some((m) => m.name.endsWith('glass-clear')));
    expect(clear()).toEqual([]);
    // (Its doors are parts of their own.)
    const home = partsOf('module-hab');
    expect(await panes(seenFrom(home, [0, 0, 20]))).toBeGreaterThan(1);
    expect(await panes(seenFrom(home, roomOf(home)))).toBe(0);
    // (What is in a cabin is told by its name, which a mesh has from the first craft it was made for.)
    c = crowd();
    // Who steers a boat from her open bridge looks over the foredeck and through no dark glass; who is below has the lamps of the cabin.
    const boat = partsOf('rescue-boat');
    expect(await panes(seenFrom(boat, formOf(boat).stations.find((s) => s.id.startsWith('bridge'))!.eye))).toBe(0);
    expect(await panes(seenFrom(boat, roomOf(boat)))).toBe(0);
    expect(c.of('vehicle').filter((d) => d.model.includes('|cabin') && d.materials.some((m) => m.name.endsWith('lamp-white')))).not.toEqual([]);
    // Who lands the jets stands in the open at the edge of the deck and sees the windows of the ship.
    const ship = partsOf('fleet-carrier');
    expect(await panes(seenFrom(ship, formOf(ship).stations.find((s) => s.id === 'lso')!.eye))).toBeGreaterThan(1);
    // On the ladder of a lander one stands between its legs, and in no room of it.
    const lander = partsOf('heavy-lander').filter((p) => p.def.startsWith('straddle')).sort((a) => (a.def === 'straddle-legs' ? -1 : 1));
    expect(await panes(seenFrom(lander, [3.15, 3, 2.4]))).toBeGreaterThan(0);
  });

  it('a round plate no larger than a table is round for as long as one can see that it is', async () => {
    const c = crowd();
    const plate = partsOf('module-hab').filter((p) => p.def === 'cargo-top');
    expect(plate).toHaveLength(1);
    await c.settle({ distance: 10, parts: plate });
    expect(c.of('vehicle').map((d) => d.model)).toEqual(['cargo-top.|.lod0']);
  });

  it('a pane casts no shadow, and the shadow of a ship as long as a street is that of the ship drawn', async () => {
    const c = crowd();
    await c.settle({ distance: 300, parts: partsOf('fleet-carrier') });
    const cast = c.of('vehicle-casters-coarse').map((d) => d.model);
    expect(cast.filter((m) => m.includes('|pane'))).toEqual([]);
    expect(cast.filter((m) => m.startsWith('carrier-hull.|.'))).toEqual(['carrier-hull.|.lod0']);
  });
});

describe('what stands about', () => {
  const jets: Row = { vehicle: 'carrier-jet', things: 30 };

  it('of what nobody looks at nothing is built; seen, each is where it stands, and all that are alike are posed once between them', async () => {
    const c = crowd();
    for (let i = 0; i < 60; i++) c.frame({ distance: 400, ahead: false, standing: { ...jets, spacing: 1 } });
    expect([c.feature.stats.standing, c.feature.stats.standingDrawn, c.complete()]).toEqual([30, 0, true]);
    await c.settle({ distance: 400, ahead: false, standing: { ...jets, spacing: 1 } });
    expect(c.made).toEqual([]);
    await c.settle({ distance: 400, standing: jets });
    expect(c.feature.stats.standingDrawn).toBe(30);
    // (The body of a jet, which hangs on no joint, has the jet's own place.)
    const bodies = c.of('vehicle').filter((d) => d.model.includes('.|'));
    expect(new Set(bodies.map((d) => [d.at.x, d.at.y, d.at.z].map(Math.round).join())).size).toBe(30);
    const posed = c.countPoses(partsOfKind(jets.vehicle));
    for (let i = 0; i < 10; i++) c.frame({ distance: 400, standing: { ...jets, along: i } });
    expect(posed()).toBe(0);
  });

  it('holds up no launch: it is begun when the picture has been whole for a moment, and what a launch waits for never tells of it, nor of its maps on a slow line; whoever takes a picture of everything waits', async () => {
    const c = crowd();
    c.maps.slow = true;
    const near = { distance: 100, standing: { ...jets, things: 3 } };
    /** What the loading screen and the dive to a pad ask. */
    const free = (): boolean => c.feature.isIdle!() && c.feature.stats.building === 0 && c.feature.stats.waiting === 0;
    c.picture.whole = false;
    for (let i = 0; i < 300; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      c.frame(near);
    }
    expect([free(), c.complete(), c.made]).toEqual([true, false, []]);
    c.picture.whole = true;
    let held = 0;
    for (let i = 0; i < 4000 && c.feature.stats.standingDrawn === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      c.frame(near);
      if (!free()) held++;
    }
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      for (const distance of [100, 3000]) c.frame({ ...near, distance });
      if (!free()) held++;
    }
    expect([c.feature.stats.standingDrawn, held, c.complete()]).toEqual([3, 0, false]);
    // (Somebody flies one of them: now its maps are waited for.)
    c.frame({ ...near, ownParts: partsOfKind(jets.vehicle) });
    expect(free()).toBe(false);
    Object.assign(c.maps, { slow: false, waited: 0, behind: 0 });
    await c.settle(near);
    expect(c.complete()).toBe(true);
  });

  it('a craft that comes into the picture is built before what stands about in it', async () => {
    const c = crowd();
    await c.settle({ distance: 60, standing: { vehicle: 'jeep' } });
    c.made.length = 0;
    c.picture.whole = false;
    const boat = partsOfKind('rescue-boat');
    for (let i = 0; i < 300; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      c.frame({ distance: 60, ownParts: boat, standing: { ...jets, things: 1 } });
    }
    expect(c.feature.stats.vessels).toBe(1);
    const boats = new Set(boat.map((part) => part.def));
    expect(new Set(c.made.map((name) => name.split('.')[0]))).toEqual(boats);
    // The same when what stands about was begun a picture before it came and all of both comes in together.
    const late = crowd();
    await late.settle({ distance: 60, standing: { vehicle: 'jeep' } });
    late.made.length = 0;
    late.frame({ distance: 60, standing: { ...jets, things: 1 } });
    const both = { distance: 60, ownParts: boat, standing: { ...jets, things: 1 } };
    late.frame(both);
    await late.settle(both);
    const order = late.made.map((name) => boats.has(name.split('.')[0]!));
    expect([order.includes(true), order.includes(false)]).toEqual([true, true]);
    expect(order.lastIndexOf(true)).toBeLessThan(order.indexOf(false));
  });

  it('far away each is one model, made once for all of them, with what moves on it', async () => {
    const c = crowd();
    await c.settle({ distance: 3000, standing: jets });
    // (Its parts fade into it.)
    for (let i = 0; i < 20; i++) c.frame({ distance: 3000, standing: jets });
    const models = c.of('vehicle').map((d) => d.model);
    expect(models.filter((m) => m === 'far')).toHaveLength(30);
    expect(models.filter((m) => m !== 'far' && !m.includes('stab-roll'))).toEqual([]);
    expect(c.made.filter((name) => name === 'far')).toHaveLength(1);
    expect(c.bare.has('far')).toBe(false);
  });

  it('a ship under way is drawn with where it was a picture ago and casts as what moves does; what stands still casts as a building does', async () => {
    const c = crowd();
    const ship: Row = { vehicle: 'rescue-boat' };
    await c.settle({ distance: 60, standing: ship });
    const still = c.of('vehicle');
    expect(still.every((d) => d.bodyFixed && v3.dist(d.tip, d.tipBefore) < 1e-4)).toBe(true);
    for (let i = 1; i <= 40; i++) c.frame({ distance: 60, standing: { ...ship, along: 0.1 * i } });
    const moving = c.of('vehicle');
    expect(moving.length).toBe(still.length);
    for (const d of moving) {
      expect(d.bodyFixed).toBe(false);
      expect(d.moved).toBeGreaterThan(0.095);
      expect(d.moved).toBeLessThan(0.15);
      expect(v3.dist(d.tip, d.tipBefore)).toBeCloseTo(0.1, 3);
    }
  });

  it('a craft that goes home stands there at once, and does not fade out in the same place', async () => {
    const c = crowd();
    const jeep = partsOf('jeep');
    await c.settle({ distance: 20, parts: jeep });
    c.frame({ distance: 20, parts: jeep, standing: { vehicle: 'jeep' }, wentHome: true });
    expect([c.feature.stats.ghosts, c.feature.stats.standingDrawn]).toEqual([0, 1]);
    expect(c.of('vehicle').length).toBeGreaterThan(0);
    // (Sent home from somewhere else, it fades where it was.)
    const other = crowd();
    await other.settle({ distance: 20, parts: jeep });
    other.frame({ distance: 20, parts: jeep, standing: { vehicle: 'jeep', along: 200 }, wentHome: true });
    expect(other.feature.stats.ghosts).toBe(1);
  });
});

describe('a town', () => {
  const HOUSE = 'module-hab';
  /** The names by which what is drawn is told: the joint a mesh hangs on and the room it stands in. */
  const named = (drawn: readonly Drawn[], word: string): Drawn[] => drawn.filter((d) => d.model.includes(word));
  /** The parts of a house as a page has them of a town, with the channels their joints are moved by. */
  const kept = new Map<string, PartSnapshot[]>();
  const house = (vehicle = HOUSE): PartSnapshot[] =>
    kept.get(vehicle) ??
    kept
      .set(
        vehicle,
        partsOfKind(vehicle).map((p): PartSnapshot => {
          const form = defs.parts[p.def]!.form!;
          const names = [...new Set(form.joints.map((j) => j.channel))];
          return { ...p, channels: { names, values: Float64Array.from(names, (n) => form.rest[n] ?? 0) } };
        }),
      )
      .get(vehicle)!;
  const portOf = (parts: readonly PartSnapshot[]): PartSnapshot => parts.find((p) => p.def === 'port-h-door')!;
  /** The door of a house's first port run this far, m. */
  const open = (way: number): StandingSnapshot['channels'] => {
    const port = portOf(house());
    return { [port.instanceId]: port.channels!.names.map((n, i) => (n === 'door' ? way : port.channels!.values[i]!)) };
  };
  const houses = (channels: (i: number) => StandingSnapshot['channels'], more: Partial<Row> = {}): Row => ({ vehicle: HOUSE, things: 2, each: (i) => ({ parts: house(), channels: channels(i) }), ...more });

  it('a door that runs is where the server has it, on its own house alone; the resolve is told where it was, and no shadow map keeps it where it stood', async () => {
    const c = crowd();
    const at = (way: number): Row => houses((i) => (i === 0 ? open(way) : {}));
    await c.settle({ distance: 25, standing: at(0) });
    const shut = c.of('vehicle');
    const made = c.made.length;
    let was = shut;
    for (let k = 1; k <= 20; k++) {
      c.frame({ distance: 25, standing: at(0.02 * k) });
      const now = c.of('vehicle').filter((d) => !d.model.includes('|hull'));
      const before = was.filter((d) => !d.model.includes('|hull'));
      expect(now.map((d) => d.model)).toEqual(before.map((d) => d.model));
      const moving = now.filter((d, i) => v3.dist(d.at, before[i]!.at) > 1e-3);
      // (Two leaves go the whole way and two half of it, and what is fixed to them.)
      expect(moving.length).toBeGreaterThanOrEqual(4);
      expect(new Set(moving.map((d) => d.bodyFixed))).toEqual(new Set([false]));
      for (const d of moving) expect(d.moved).toBeCloseTo(v3.dist(d.tip, d.tipBefore), 2);
      now.forEach((d, i) => expect(v3.dist(d.tipBefore, before[i]!.tip), d.model).toBeLessThan(1e-6));
      // The house beside it, 20 m from it, has not stirred.
      expect(Math.max(...moving.map((d) => v3.dist(d.at, moving[0]!.at)))).toBeLessThan(8);
      expect(now.filter((d, i) => d.bodyFixed && v3.dist(d.at, before[i]!.at) < 1e-9).length + moving.length).toBe(now.length);
      was = c.of('vehicle');
    }
    for (let k = 0; k < 8; k++) c.frame({ distance: 25, standing: at(0.4) });
    expect(c.of('vehicle').every((d) => d.bodyFixed)).toBe(true);
    expect(c.made.length).toBe(made);
  });

  it('a room is drawn for whoever can look into it: in it, through a door that stands open, or where a part of the house is gone', async () => {
    const c = crowd();
    const inside = (): number => named(c.of('vehicle'), '|hull.room').length;
    const one = (channels: StandingSnapshot['channels'], parts = house()): Row => ({ vehicle: HOUSE, each: () => ({ channels, parts }) });
    await c.settle({ distance: 15, standing: one({}) });
    expect(inside()).toBe(0);
    await c.settle({ distance: 15, standing: one(open(0.3)) });
    expect(inside()).toBeGreaterThan(0);
    await c.settle({ distance: 0.001, standing: one({}) });
    expect(inside()).toBeGreaterThan(0);
    const port = portOf(house());
    const without = house().filter((p) => p !== port);
    await c.settle({ distance: 15, standing: one({}, without) });
    expect(inside()).toBeGreaterThan(0);
    // The hull round it casts its shadow.
    expect(named(c.of('vehicle-casters-coarse'), '|hull.room')).toEqual([]);
  });

  it('the house somebody is in waits for nothing', async () => {
    const c = crowd();
    c.picture.whole = false;
    for (let i = 0; i < 400 && c.feature.stats.standingDrawn === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      c.frame({ distance: 0.001, standing: { vehicle: HOUSE } });
    }
    expect(c.of('vehicle').length).toBeGreaterThan(0);
  });

  it('houses on uneven ground, each on legs of its own, are one model from afar, and nearby they share the meshes that are alike', async () => {
    const c = crowd();
    const jacks = (k: number): StandingSnapshot['channels'] =>
      Object.fromEntries(house().flatMap((p) => (p.channels?.names.some((n) => n.includes('jack')) ? [[p.instanceId, p.channels.names.map((n, i) => (n.includes('jack') ? p.channels!.values[i]! + 0.1 + ((k * 7 + i * 3) % 11) * 0.05 : p.channels!.values[i]!))]] : [])));
    expect(Object.keys(jacks(0))).toHaveLength(1);
    const town = houses(jacks, { things: 20 });
    await c.settle({ distance: 60, standing: town });
    const near = c.of('vehicle');
    // (Twelve pieces of legs a house, of three kinds.)
    expect(new Set(named(near, 'jack').map((d) => d.model)).size).toBeLessThan(named(near, 'jack').length / 8);
    await c.settle({ distance: 2500, standing: town });
    for (let i = 0; i < 20; i++) c.frame({ distance: 2500, standing: town });
    expect(c.feature.stats.far).toBe(20);
    expect(c.made.filter((name) => name === 'far')).toHaveLength(1);
  });

  it('past houses that stand one comes to the same picture as if each were looked at anew in every frame, whatever is opened, built or taken down on the way, or shut behind one\'s back', async () => {
    const ring = (x: number): Vec3[] => [[0.6, -1.05], [-0.6, -1.05], [-0.6, 1.05], [0.6, 1.05]].map(([y, z]) => ({ x, y: y!, z: z! }));
    const tunnels = [[ring(8), ring(10.5)]];
    const [kept, anew] = [crowd(), crowd({ forgets: true })];
    const door = (k: number): StandingSnapshot['channels'] => (k <= 40 ? {} : open(k < 80 ? Math.min(0.4, 0.02 * (k - 40)) : Math.max(0, 0.4 - 0.1 * (k - 80))));
    const way = (k: number): Parameters<typeof kept.frame>[0] => ({
      distance: 320 - 3 * k, atRest: true, ahead: k < 78 || k > 88,
      standing: houses(() => ({}), { things: k > 70 ? 3 : 4, each: (i) => ({ parts: house(i === 2 ? 'module-ops' : HOUSE), ...(i < 2 ? { tunnels } : {}), channels: i === 1 ? door(k) : {}, power: i === 0 && k > 55 ? 0.1 : 1 }) }),
    });
    for (const c of [kept, anew]) await c.settle(way(0));
    const told = (c: typeof kept): unknown[] => ['vehicle', 'vehicle-casters-fine', 'vehicle-casters-coarse'].map((batch) => c.of(batch).map(({ model, at, tip, tipBefore, bodyFixed, moved, tint }) => ({ model, at, tip, tipBefore, bodyFixed, moved, tint })));
    let listed = 0;
    for (let k = 0; k < 100; k++) {
      for (const c of [kept, anew]) c.frame(way(k));
      listed += kept.feature.stats.listed;
      expect(told(kept), `picture ${k}`).toEqual(told(anew));
      expect(kept.feature.stats.instances).toBe(anew.feature.stats.instances);
    }
    expect(listed).toBeLessThan(250);
  });

  /** A lander that stands on its legs. */
  const lander = (): PartSnapshot[] => {
    const ship = partsOfKind('heavy-lander').filter((p) => p.def.startsWith('straddle'));
    return ship.map((p): PartSnapshot => {
      const form = defs.parts[p.def]!.form!;
      const names = [...new Set(form.joints.map((j) => j.channel))];
      return { ...p, localPos: v3.sub(p.localPos, ship[0]!.localPos), channels: { names, values: Float64Array.from(names, (n) => (n === 'legs.deploy' ? 1 : (form.rest[n] ?? 0))) } };
    });
  };
  const legsOf = (c: ReturnType<typeof crowd>): number => named(c.of('vehicle'), 'leg').length;

  it('beyond the houses one comes back to, a lander some pixels across stands on its legs a moment later', async () => {
    const c = crowd();
    const ship = lander();
    const town = { distance: 110, standing: houses(() => ({}), { things: 14, spacing: 15, farther: (i) => (i < 12 ? 0 : 700), each: (i) => ({ parts: i < 12 ? house() : ship }) }) };
    await c.settle(town);
    for (let i = 0; i < 40; i++) c.frame(town);
    expect([legsOf(c), named(c.of('vehicle'), 'far').length]).toEqual([8, 2]);
    for (let i = 0; i < 60; i++) c.frame({ distance: 110, standing: { vehicle: HOUSE, things: 0 } });
    for (let i = 0; i < 5; i++) c.frame(town);
    expect(legsOf(c)).toBe(8);
  });

  it('landers far off that are all told of anew in one picture stay on their legs', async () => {
    const c = crowd();
    const row = (ships: PartSnapshot[][]) => ({ distance: 800, standing: houses(() => ({}), { things: ships.length, spacing: 30, each: (i) => ({ parts: ships[i]! }) }) });
    const told = (): PartSnapshot[][] => Array.from({ length: 9 }, () => lander());
    const first = row(told());
    await c.settle(first);
    for (let i = 0; i < 40; i++) c.frame(first);
    expect([legsOf(c), named(c.of('vehicle'), 'far').length]).toEqual([36, 9]);
    const again = row(told());
    for (let i = 0; i < 8; i++) c.frame(again);
    expect(legsOf(c)).toBe(36);
  });

  it('a tunnel is there between two houses, and another when it is built otherwise', async () => {
    const c = crowd();
    // (Sill left and right, lintel right and left, as one looks along x.)
    const ring = (x: number): Vec3[] => [[0.6, -1.05], [-0.6, -1.05], [-0.6, 1.05], [0.6, 1.05]].map(([y, z]) => ({ x, y: y!, z: z! }));
    const tunnel = (to: number) => [[ring(8), ring(to)]];
    const joined = (t: StandingSnapshot['tunnels'][], more: Partial<Row> = {}): Row => houses(() => ({}), { each: (i) => ({ parts: house(), ...(t[i] ? { tunnels: t[i] } : {}) }), ...more });
    const drawn = (batch = 'vehicle') => named(c.of(batch), 'tunnel');
    const one = joined([tunnel(10.5)]);
    await c.settle({ distance: 30, standing: one });
    expect(drawn()).toHaveLength(1);
    expect(drawn('vehicle-casters-coarse')).toHaveLength(1);
    // Where the port is, in the axes of its house.
    const stood = drawn()[0]!;
    const hull = c.of('vehicle').find((d) => d.model.startsWith(`${HOUSE_HULL}.|`))!;
    expect(v3.dist(stood.at, hull.at)).toBeCloseTo(Math.hypot(8, 0.6, 1.05), 6);
    const made = () => c.made.filter((m) => m === 'tunnel.lod0').length;
    // The same tunnel, said again and at another house, is no other mesh.
    await c.settle({ distance: 30, standing: joined([tunnel(10.5), tunnel(10.5)]) });
    expect([drawn().length, made()]).toEqual([2, 1]);
    await c.settle({ distance: 30, standing: joined([tunnel(10.5), tunnel(10)]) });
    expect([drawn().length, made()]).toEqual([2, 2]);
    await c.settle({ distance: 30, standing: joined([]) });
    expect(drawn()).toEqual([]);
    // A town one comes back to has its tunnels as soon as its houses, whatever else of the picture is still on its way.
    await c.settle({ distance: 30, standing: one });
    c.picture.whole = false;
    for (let i = 0; i < 5; i++) c.frame({ distance: 30, standing: { vehicle: HOUSE, things: 0 } });
    expect(c.of('vehicle')).toEqual([]);
    for (let i = 0; i < 3; i++) c.frame({ distance: 30, standing: one });
    expect(named(c.of('vehicle'), HOUSE_HULL).length).toBeGreaterThan(0);
    expect(drawn()).toHaveLength(1);
    // To an eye that turns to it from far away it is the fine one in the first picture, and so is its shadow.
    c.picture.whole = true;
    // (Beside the picture, then in it.)
    for (const spacing of [20, -20]) {
      for (let i = 0; i < 40; i++) c.frame({ distance: 400, ahead: false, standing: { ...one, spacing } });
      expect(drawn('vehicle-casters-coarse').map((d) => d.model)).toEqual(['tunnel.lod1']);
      c.frame({ distance: 14, standing: { ...one, spacing } });
      for (const batch of ['vehicle', 'vehicle-casters-fine', 'vehicle-casters-coarse']) expect(drawn(batch).map((d) => d.model)).toEqual(['tunnel.lod0']);
    }
  });

  it('a tunnel is there when its house is: none runs out of a house that is not in yet, and one behind the camera holds nothing up', async () => {
    const c = crowd();
    const ring = (x: number): Vec3[] => [[0.6, -1.05], [-0.6, -1.05], [-0.6, 1.05], [0.6, 1.05]].map(([y, z]) => ({ x, y: y!, z: z! }));
    const tunnels = [[ring(8), ring(10.5)]];
    const row = (more: Partial<Row> = {}): Row => houses(() => ({}), { each: () => ({ parts: house(), tunnels, radius: 12 }), ...more });
    await c.settle({ distance: 30, standing: row() });
    expect(named(c.of('vehicle'), 'tunnel')).toHaveLength(2);
    // (A third house, of another kind, comes while the rest of the picture is not in.)
    c.picture.whole = false;
    const other = row({ things: 3, each: (i) => ({ parts: house(i === 2 ? 'module-ops' : HOUSE), tunnels, radius: 12 }) });
    for (let i = 0; i < 30; i++) c.frame({ distance: 30, standing: other });
    expect([c.feature.stats.standingDrawn, named(c.of('vehicle'), 'tunnel').length]).toEqual([2, 2]);
    // Somebody who has looked away from a town since they came has a whole picture.
    const away = crowd();
    for (let i = 0; i < 200; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      away.frame({ distance: 300, ahead: false, standing: row() });
    }
    expect(away.complete()).toBe(true);
  });

  /** Where a thing stands that is so many metres to the side of the row, under it and behind it. */
  const standsAt = (side: number, under: number, behind: number): StandingSnapshot['poseRoot'] => {
    const { rRoot, r } = base.vessels[0]!;
    const up = v3.normalize(r);
    const back = v3.normalize(v3.cross(up, { x: 0.3, y: 0.5, z: 0.8 }));
    const p = v3.addScaled(v3.addScaled(v3.addScaled(rRoot, v3.cross(up, back), side), up, -under), back, -behind);
    return { p, q: quat.fromBasis(v3.cross(back, up), back, up) };
  };

  it('a mast that has been run up is in the picture when the house under it is not', async () => {
    const c = crowd();
    const vehicle = 'module-ops';
    const list = house(vehicle);
    const { instanceId, channels } = list.find((p) => p.channels?.names.includes('mast'))!;
    const row = (mast: number, under: number): Row => ({ vehicle, things: 1, each: () => ({ parts: list, channels: { [instanceId]: channels!.names.map((n, i) => (n === 'mast' ? mast : channels!.values[i]!)) }, poseRoot: standsAt(0, under, 0) }) });
    await c.settle({ distance: 20, standing: row(0, 0) });
    // (The picture ends 8.5 m under its middle there.)
    c.frame({ distance: 20, standing: row(1, 16) });
    c.frame({ distance: 20, standing: row(1, 16) });
    const mast = named(c.of('vehicle'), 'mast').length;
    expect(mast).toBeGreaterThan(0);
    // Nor does it matter that nobody was near when it ran up, or looked that way.
    for (const ahead of [true, false]) {
      const far = crowd();
      await far.settle({ distance: 400, standing: row(0, 0) });
      for (let i = 0; i <= 20; i++) far.frame({ distance: 400, ahead, standing: row(i / 20, 0) });
      for (let i = 0; i < 4; i++) far.frame({ distance: 20, standing: row(1, 16) });
      expect(named(far.of('vehicle'), 'mast').length).toBe(mast);
    }
  });

  it('a house that is there stays there when its list is another, while a town comes into the picture', async () => {
    const c = crowd();
    const things = 60;
    const lists = Array.from({ length: things }, () => [...house()]);
    // (It is the last to be drawn.)
    const row = (ids: number[], of = lists): Row => houses(() => ({}), { things: ids.length, each: (k) => ({ craft: `house-${ids[k]}`, parts: of[ids[k]!]!, radius: 12, poseRoot: standsAt(((ids[k]! % 15) - 7) * 12, 0, Math.floor(ids[k]! / 15) * 12) }) });
    const last = things - 1;
    await c.settle({ distance: 90, standing: row([last]) });
    const whole = c.of('vehicle').length;
    const at = c.of('vehicle')[0]!.at;
    expect(whole).toBeGreaterThan(0);
    const town = row(Array.from({ length: things }, (_, i) => i), lists.map((of, i) => (i === last ? [...of] : of)));
    for (let i = 0; i < 12; i++) {
      c.frame({ distance: 90, standing: town });
      expect(c.of('vehicle').filter((d) => v3.dist(d.at, at) < 6).length, `picture ${i}`).toBe(whole);
    }
    expect(c.of('vehicle').length).toBeGreaterThan(20 * whole);
  });
});
