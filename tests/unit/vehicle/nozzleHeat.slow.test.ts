/**
 * THE HEAT OF A NOZZLE (fleet-pads builder 4, item 1; src/render/vehicle/nozzleHeat.ts): a nozzle glows by its
 * temperature and cools, after cut-off through orange and dull red to nothing in a time its data states, THE SAME
 * whether the seconds pass at x1, under physics warp or on rails; a nozzle that is off and cold shows its material.
 *
 *  - every engine's visual file states its wall, and what its numbers give: the seconds from a full-thrust burn
 *    to 800 K (the glow gone to the eye) and to 600 K;
 *  - the law is exact for any step: N seconds in one step, in frames of x1, of physics warp x4 and of rails x10
 *    give the same temperature, at 0, 5, 60 s, an hour and two days after a cut, and after a burn;
 *  - THE VESSEL FEATURE keeps it so: the lunar stack's ascent engine burnt for 10 s and cut, then 60 s of the
 *    universe's time in frames at x1, at x4, and in one frame (a rails jump of a minute), the same temperature to
 *    a millionth of a kelvin; two days in one frame (more than the hour the feature's other states take a frame)
 *    as two days in frames of an hour; and a craft first seen firing stands at its wall's equilibrium, one first
 *    seen off stands cold;
 *  - a cold wall emits nothing: the engine's pose hands its hot sections no temperature the mesh shader lights.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState, FrameContext, ModelData, RenderContext } from '@/core/contracts/render';
import type { ModuleState, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { mat4, quat, v3 } from '@/core/math';
import { registerCore, type CoreApi } from '@/render/core/coreApi';
import { buildBodyPoses, buildProjection, buildVesselPoses } from '@/render/core/frame/math';
import { directModelSource } from '@/render/vehicle/modelSource';
import { nozzleCoolingSeconds, nozzleEquilibrium, nozzleWallOf, stepNozzleTemp, type NozzleWall } from '@/render/vehicle/nozzleHeat';
import { generatePart } from '@/render/vehicle/parts';
import { Params } from '@/render/vehicle/parts/types';
import { createVesselVisualFeature } from '@/render/vehicle/vesselFeature';
import { assembleVessel, vesselPartSnapshots } from '@/sim/vessel/public';
import { standsInBatches } from './onCard';

let defs: DefLibrary;
/** Every part whose visual is an `engine.liquid`, with its wall. */
let walls: { id: string; wall: NozzleWall }[];

beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
  walls = Object.values(defs.parts)
    .filter((p) => p.visual?.generator === 'engine.liquid')
    .map((p) => ({ id: p.id, wall: nozzleWallOf(new Params(p.visual!.params, p.id), p.id) }));
});

/** The temperature N s on, in steps of `step` seconds (the last one shorter). */
const stepped = (wall: NozzleWall, T: number, firing: boolean, seconds: number, step: number): number => {
  let left = seconds;
  while (left > 1e-12) {
    const h = Math.min(step, left);
    T = stepNozzleTemp(wall, T, firing, 1, h);
    left -= h;
  }
  return T;
};

describe('the law of a nozzle wall', () => {
  it("every engine's visual file states its wall; the seconds its numbers give from a full-thrust burn to 800 K and to 600 K are tens of seconds", () => {
    expect(walls.length).toBeGreaterThanOrEqual(9);
    for (const { id, wall } of walls) {
      const to800 = nozzleCoolingSeconds(wall, wall.hotTemp, 800);
      const to600 = nozzleCoolingSeconds(wall, wall.hotTemp, 600);
      console.log(`${id}: hot ${wall.hotTemp} K, cold ${wall.coldTemp} K, wall ${wall.heatCapacity} J/(m2 K), emissivity ${wall.emissivity}: 800 K after ${to800.toFixed(1)} s, 600 K after ${to600.toFixed(1)} s`);
      expect(to800, id).toBeGreaterThan(5);
      expect(to800, id).toBeLessThan(120);
      // The law solved forward lands where the time says.
      expect(stepNozzleTemp(wall, wall.hotTemp, false, 0, to800), id).toBeCloseTo(800, 6);
    }
  });

  it('a burn stands at hotTemp x throttle^0.2 (never under the cold), and heats there from cold without overshoot', () => {
    for (const { id, wall } of walls) {
      expect(nozzleEquilibrium(wall, 1), id).toBe(wall.hotTemp);
      expect(nozzleEquilibrium(wall, 7), id).toBe(wall.hotTemp);
      expect(nozzleEquilibrium(wall, 0), id).toBe(wall.coldTemp);
      expect(nozzleEquilibrium(wall, 0.5), id).toBeCloseTo(wall.hotTemp * Math.pow(0.5, 0.2), 9);
      let T = wall.coldTemp;
      let prev = T;
      for (let i = 0; i < 60 * 60; i++) {
        T = stepNozzleTemp(wall, T, true, 1, 1 / 60);
        expect(T, id).toBeGreaterThanOrEqual(prev);
        expect(T, id).toBeLessThanOrEqual(wall.hotTemp);
        prev = T;
      }
      expect(T, `${id}: a minute of burning`).toBeGreaterThan(wall.hotTemp * 0.98);
    }
  });

  it('THE SAME AT x1, UNDER PHYSICS WARP AND ON RAILS: 0, 5, 60 s, an hour and two days after a cut, and a burn, in frames of x1, x4, x10 and in one step', () => {
    for (const { id, wall } of walls) {
      for (const s of [0, 5, 60, 3600, 2 * 86400]) {
        const one = stepNozzleTemp(wall, wall.hotTemp, false, 0, s);
        // (Two days in frames of x1 is 10 million steps: frames of x1 to an hour, then of the hour.)
        const x1 = s <= 3600 ? stepped(wall, wall.hotTemp, false, s, 1 / 60) : stepped(wall, stepped(wall, wall.hotTemp, false, 3600, 1 / 60), false, s - 3600, 3600);
        const x4 = s <= 3600 ? stepped(wall, wall.hotTemp, false, s, 4 / 60) : one;
        const rails = s <= 3600 ? stepped(wall, wall.hotTemp, false, s, 10 / 60) : one;
        expect(Math.abs(x1 - one), `${id} ${s} s: x1 against one step`).toBeLessThan(1e-6);
        expect(Math.abs(x4 - one), `${id} ${s} s: x4 against one step`).toBeLessThan(1e-6);
        expect(Math.abs(rails - one), `${id} ${s} s: x10 against one step`).toBeLessThan(1e-6);
        if (s === 0) expect(one).toBe(wall.hotTemp);
        if (s === 2 * 86400) expect(one - wall.coldTemp, `${id}: two days on`).toBeLessThan(1);
      }
      const burn = stepNozzleTemp(wall, wall.coldTemp, true, 1, 10);
      expect(Math.abs(stepped(wall, wall.coldTemp, true, 10, 1 / 60) - burn), `${id}: 10 s of burning`).toBeLessThan(1e-6);
    }
  });

  it('a cold wall emits nothing: the engine hands its hot sections no temperature the mesh shader lights (over 500 K)', () => {
    for (const { id, wall } of walls) {
      const visual = generatePart(defs, defs.parts[id]!);
      expect(visual.nozzle, id).toEqual(wall);
      const temps = (nozzleTemp: number): number[] => {
        const out: number[] = [];
        visual.pose({ def: defs.parts[id]!, modules: [], panel: null, anim: { nozzleTemp, soot: 0, frost: 0, clamp: 0, antenna: 0, lamp: 0 } }, (_m, _p, _r, opts) => out.push(opts?.temperature ?? 0));
        return out;
      };
      for (const T of [0, wall.coldTemp, stepNozzleTemp(wall, wall.hotTemp, false, 0, 3600)]) expect(Math.max(...temps(T)), `${id} at ${T} K`).toBeLessThanOrEqual(500);
      expect(Math.max(...temps(wall.hotTemp)), `${id} in a burn`).toBeGreaterThan(900);
    }
  });
});

// ------------------------------------------------------------------------------------------------ the feature

/** A mesh store that keeps nothing: the vessel feature's state is what these cases read. */
function emptyStore(): { meshes: unknown } {
  const meshes = {
    createModel: (data: ModelData) => ({ name: data.name, lodCount: data.lods.length, boundsCenter: [0, 0, 0], boundsRadius: 1, triangles: [], requestTextures() {}, destroy() {} }),
    createBatch: () => ({ begin() {}, add() {}, addRows() {}, finish() {}, drawGBuffer() {}, drawShadow() {}, drawSpotShadow() {}, destroy() {}, stats: { instances: 0, triangles: 0, shadowTriangles: 0 } }),
    createStands: standsInBatches(() => undefined),
    registerCoarseTexture() {},
    isIdle: () => true,
    takeUploadBytes: () => true,
  };
  return { meshes };
}

function frameOf(snapshot: SimSnapshot, index: number): FrameContext {
  const v = snapshot.vessels[0]!;
  const camera: CameraState = { mode: 'chase', kind: 'external', positionRoot: v3.add(v.rRoot, v3.new(0, 0, 30)), qViewToRoot: quat.identity(), fovY: 0.8, insideVesselId: null, focusVesselId: null, focusBodyId: null, exposureCompensation: 0, minEv100: null, fillLight: 0 };
  const vessels = buildVesselPoses(snapshot, snapshot, camera, camera);
  const projection = buildProjection(camera.fovY, 1280, 720, [0, 0]);
  return {
    frameIndex: index,
    realTime: index / 60,
    realDt: 1 / 60,
    snapshot,
    prevSnapshot: snapshot,
    camera,
    prevCamera: camera,
    renderSize: [1280, 720],
    displaySize: [1280, 720],
    view: mat4.viewRotation(camera.qViewToRoot),
    proj: projection.proj,
    projUnjittered: projection.projUnjittered,
    bodies: buildBodyPoses(snapshot, snapshot, camera, camera, defs),
    vessels,
    vesselPose: (id: string) => vessels.find((v) => v.id === id),
    bodyPose: (id: string) => buildBodyPoses(snapshot, snapshot, camera, camera, defs).find((b) => b.id === id)!,
    sun: { dirRoot: v3.new(1, 0, 0) },
    lights: [],
    animate: true,
  } as unknown as FrameContext;
}

describe('the vessel feature keeps the law by the universe time', () => {
  /** The lunar stack's ascent stage and capsule in translunar space; the Lyra-A firing at `throttle` at `ut`. */
  let base: SimSnapshot;
  let vessel: VesselSnapshot;
  beforeAll(() => {
    base = createFakeSim(defs, { scene: 'translunar' }).peek();
    const parts = vesselPartSnapshots(assembleVessel(defs, 'meridian-lunar', { stagesAlreadyFired: 7, craft: { craftId: 'craft-1', ownerId: null, name: 'one', joinedTick: 0 } }));
    vessel = { ...base.vessels[0]!, parts, crafts: [{ ...base.vessels[0]!.crafts![0]!, id: 'craft-1', parent: null }] };
  });
  const at = (ut: number, throttle: number): SimSnapshot => {
    const parts = vessel.parts.map((p) =>
      p.def !== 'lyra-a' ? p : { ...p, modules: p.modules.map((m): ModuleState => (m.type === 'engine' ? { ...m, active: true, throttleActual: throttle, thrust: throttle * 60_000 } : m)) },
    );
    return { ...base, ut, vessels: [{ ...vessel, parts }] };
  };
  /** A feature with the craft drawn: frames at `ut0` until its parts are in. */
  const ready = async (ut0: number, throttle: number) => {
    const feature = createVesselVisualFeature({ models: directModelSource(defs) });
    const ctx = { defs, perf: { cpuBegin() {}, cpuEnd() {}, counter() {} } } as unknown as RenderContext;
    registerCore(ctx, { meshes: emptyStore().meshes, completeWhen() {} } as unknown as CoreApi);
    feature.init!(ctx);
    let i = 0;
    for (; i < 400 && feature.stats.vessels === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      feature.prepare!(frameOf(at(ut0, throttle), i));
    }
    expect(feature.stats.vessels).toBe(1);
    const lyra = vessel.parts.find((p) => p.def === 'lyra-a')!;
    return { feature, temp: () => feature.anim('craft-1', lyra.instanceId).nozzleTemp, next: i };
  };
  const wall = (): NozzleWall => walls.find((w) => w.id === 'lyra-a')!.wall;

  it('first sight: a craft seen firing stands at its wall for the throttle, one seen off stands cold', async () => {
    expect((await ready(1000, 1)).temp()).toBe(nozzleEquilibrium(wall(), 1));
    expect((await ready(1000, 0)).temp()).toBe(wall().coldTemp);
  });

  it('10 s of burning and a minute after the cut: frames of x1, of x4 and one frame give the same temperature; two days in one frame as in frames of an hour', async () => {
    const run = async (step: number, seconds: number): Promise<{ cut: number; after: number }> => {
      const r = await ready(1000, 0);
      let i = r.next;
      let ut = 1000;
      for (let k = 1; k <= 600; k++) r.feature.prepare!(frameOf(at((ut = 1000 + k / 60), 1), i++));
      const cut = r.temp();
      // The cut: the engine off from the frame at the burn's last second on.
      const end = ut + seconds;
      while (ut < end - 1e-9) {
        ut = Math.min(end, ut + step);
        r.feature.prepare!(frameOf(at(ut, 0), i++));
      }
      return { cut, after: r.temp() };
    };
    const x1 = await run(1 / 60, 60);
    const x4 = await run(4 / 60, 60);
    const rails = await run(60, 60);
    console.log(`the vessel feature, Lyra-A: after 10 s of burning ${x1.cut.toFixed(3)} K; a minute after the cut ${x1.after.toFixed(6)} K (x1), ${x4.after.toFixed(6)} (x4), ${rails.after.toFixed(6)} (one frame)`);
    expect(Math.abs(x1.cut - stepNozzleTemp(wall(), wall().coldTemp, true, 1, 10))).toBeLessThan(1e-6);
    expect(Math.abs(x4.after - x1.after)).toBeLessThan(1e-6);
    expect(Math.abs(rails.after - x1.after)).toBeLessThan(1e-6);
    expect(Math.abs(x1.after - stepNozzleTemp(wall(), x1.cut, false, 0, 60))).toBeLessThan(1e-6);
    const days = await run(2 * 86400, 2 * 86400);
    const hours = await run(3600, 2 * 86400);
    expect(Math.abs(days.after - hours.after)).toBeLessThan(1e-6);
    expect(days.after - wall().coldTemp).toBeLessThan(1);
  }, 60_000);
});
