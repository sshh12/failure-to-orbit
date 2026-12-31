/**
 * Many craft in one scene: what of each the vessel feature hands to the mesh batches - nothing of a craft out of
 * the picture, body-fixed items of one at rest, one model of one that is far away.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { firstPresentableVehicleId } from '@/core/access/presentable';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState, FrameContext, LocalLight, ModelData, RenderContext } from '@/core/contracts/render';
import type { PartSnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { mat4, quat, v3, type Vec3 } from '@/core/math';
import { registerCore, type CoreApi } from '@/render/core/coreApi';
import { buildBodyPoses, buildProjection, buildVesselPoses } from '@/render/core/frame/math';
import type { InstanceLook } from '@/render/core';
import { directModelSource } from '@/render/vehicle/modelSource';
import { createVesselVisualFeature, type VesselVisualOptions } from '@/render/vehicle/vesselFeature';
import { assembleVessel, vesselPartSnapshots } from '@/sim/vessel/public';

interface Drawn {
  batch: string;
  model: string;
  at: Vec3;
  /** Where the model's axis tip, 1 m from its origin, stands relative to the camera, and where it is said to have stood a picture ago. */
  tip: Vec3;
  tipBefore: Vec3;
  bodyFixed: boolean;
  tint: InstanceLook['tint'];
}

let defs: DefLibrary;
let base: SimSnapshot;
let parts: PartSnapshot[];

beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
  base = createFakeSim(defs, { scene: 'pad' }).peek();
  parts = vesselPartSnapshots(assembleVessel(defs, firstPresentableVehicleId(defs)!, { craft: { craftId: 'craft-1', ownerId: null, name: 'one', joinedTick: 0 } }));
});

/** The feature over a store that writes down what each batch is given. */
function crowd(options: VesselVisualOptions = {}) {
  let drawn: Drawn[] = [];
  const meshes = {
    createModel: (data: ModelData) => {
      const { min, max } = data.lods[0]!.bounds;
      const boundsCenter = min.map((v, i) => (v + max[i]!) / 2);
      return { name: data.name, lodCount: data.lods.length, boundsCenter, boundsRadius: Math.hypot(...max.map((v, i) => v - min[i]!)) / 2, triangles: data.lods.map((l) => l.indices.length / 3), requestTextures() {}, destroy() {} };
    },
    createBatch: (batch: string) => ({
      begin() {
        drawn = drawn.filter((d) => d.batch !== batch);
      },
      addRows(model: { name: string }, rows: Float64Array, prev: Float64Array, _scale: number, look: InstanceLook) {
        const tip = (m: Float64Array): Vec3 => ({ x: m[1]! + m[3]!, y: m[5]! + m[7]!, z: m[9]! + m[11]! });
        drawn.push({ batch, model: model.name, at: { x: rows[3]!, y: rows[7]!, z: rows[11]! }, tip: tip(rows), tipBefore: tip(prev), bodyFixed: look.bodyFixed, tint: look.tint });
      },
      finish() {},
      destroy() {},
      stats: { instances: 0, triangles: 0, shadowTriangles: 0 },
    }),
    registerCoarseTexture() {},
    isIdle: () => true,
  };
  const ctx = { defs, perf: { cpuBegin() {}, cpuEnd() {}, counter() {} } } as unknown as RenderContext;
  registerCore(ctx, { meshes } as unknown as CoreApi);
  const feature = createVesselVisualFeature({ models: directModelSource(defs), ...options });
  feature.init!(ctx);
  let index = 0;
  let lights: LocalLight[] = [];
  /** One frame from `distance` m south of the craft; `ahead`: looking at it, or away from it. */
  const frame = (o: { distance: number; ahead?: boolean; atRest?: boolean; parts?: PartSnapshot[]; count?: number }): void => {
    const vessel: VesselSnapshot = { ...base.vessels[0]!, parts: o.parts ?? parts, crafts: [{ ...base.vessels[0]!.crafts[0]!, id: 'craft-1', parent: null }] };
    const up = v3.normalize(vessel.r);
    const back = v3.normalize(v3.cross(up, { x: 0.3, y: 0.5, z: 0.8 }));
    const others = Array.from({ length: (o.count ?? 1) - 1 }, (_, i): VesselSnapshot => {
      const id = `craft-${i + 2}`;
      return { ...vessel, id, rRoot: v3.addScaled(vessel.rRoot, back, -40 * (i + 1)), parts: vessel.parts.map((p) => ({ ...p, craftId: id })), crafts: [{ ...vessel.crafts[0]!, id }] };
    });
    const snapshot = { ...base, vessels: [vessel, ...others] };
    const z = o.ahead === false ? v3.neg(back) : back;
    const camera: CameraState = { mode: 'chase', kind: 'external', positionRoot: v3.addScaled(vessel.rRoot, back, o.distance), qViewToRoot: quat.fromBasis(v3.cross(up, z), up, z), fovY: 0.8, insideVesselId: null, focusVesselId: null, focusBodyId: null, exposureCompensation: 0, minEv100: null, fillLight: 0 };
    const vessels = buildVesselPoses(snapshot, snapshot, camera, camera).map((v) => ({ ...v, atRest: o.atRest ?? false }));
    const bodies = buildBodyPoses(snapshot, snapshot, camera, camera, defs).map((b) => ({ ...b, sunDir: up }));
    const projection = buildProjection(camera.fovY, 1280, 720, [0, 0]);
    lights = [];
    index++;
    feature.prepare!({
      frameIndex: index, realTime: index / 60, realDt: 1 / 60, snapshot, prevSnapshot: snapshot, camera, prevCamera: camera, renderSize: [1280, 720], displaySize: [1280, 720],
      view: mat4.viewRotation(camera.qViewToRoot), proj: projection.proj, projUnjittered: projection.projUnjittered, bodies, vessels,
      vesselPose: (id: string) => vessels.find((v) => v.id === id), bodyPose: (id: string) => bodies.find((b) => b.id === id)!, sun: { dirRoot: up }, lights, animate: true,
    } as unknown as FrameContext);
  };
  const settle = async (o: Parameters<typeof frame>[0]): Promise<void> => {
    for (let i = 0; i < 4000; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      frame(o);
      if (feature.isIdle!() && i > 30) return;
    }
    throw new Error('the feature did not come to rest');
  };
  /** From now on, how many parts were posed since it was last asked. */
  const countPoses = (): (() => number) => {
    let n = 0;
    for (const def of new Set(parts.map((p) => p.def))) {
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
  return { feature, frame, settle, countPoses, of: (batch: string) => drawn.filter((d) => d.batch === batch), lights: () => lights };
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

  it('a craft at rest is not posed again for what no one can see of it, and is for what one can', async () => {
    const c = crowd();
    await c.settle({ distance: 100, atRest: true });
    const poses = c.countPoses();
    /** The parts as a snapshot states them, every object new: the engines' air pressure a rounding error off, their nozzles turned by `gimbal`. */
    const stated = (k: number, gimbal: number): PartSnapshot[] =>
      parts.map((p) => ({ ...p, localPos: { ...p.localPos }, localRot: { ...p.localRot }, modules: p.modules.map((m) => (m.type === 'engine' ? { ...m, ambientPressure: 100_399.3125 + (k % 2) * 1e-8, massFlow: k * 1e-12, gimbal: [gimbal, 0] } : { ...m })) }));
    for (let k = 0; k < 20; k++) c.frame({ distance: 100, atRest: true, parts: stated(k, 0) });
    expect(poses()).toBe(0);
    c.frame({ distance: 100, atRest: true, parts: stated(0, 0.08) });
    expect(poses()).toBe(parts.length);
    // A nozzle that turns by less than shows in any one frame still arrives where it goes.
    for (let k = 0; k < 40; k++) c.frame({ distance: 100, atRest: true, parts: stated(k, 0.08 - 0.00005 * k) });
    expect(poses()).toBeGreaterThan(10 * parts.length);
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
