/** What of a snapshot a phone is given to draw: vessels, and what stands about in the world. */
import { beforeAll, describe, expect, it } from 'vitest';
import { firstPresentableVehicleId } from '@/core/access/presentable';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState, FrameContext } from '@/core/contracts/render';
import type { PartSnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { StandingSnapshot } from '@/core/contracts/viewer';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { quat, v3 } from '@/core/math';
import type { GeneratedLooks } from '@/render/lite/craft/generated';
import type { DrawnThing, ThingDrawer } from '@/render/lite/craft/things';
import type { LitePeople } from '@/render/lite/craft/people';
import { createLiteVessels, type LiteVessels } from '@/render/lite/craft/vessels';
import type { LiteMeshes } from '@/render/lite/meshes';
import type { LiteRooms } from '@/render/lite/rooms';
import { LiteFrames } from '@/render/lite/frame';
import type { LookStore } from '@/render/shared/looks';
import { assembleVessel, vesselPartSnapshots } from '@/sim/vessel/public';

let defs: DefLibrary;
let base: SimSnapshot;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
  base = createFakeSim(defs, { scene: 'pad' }).peek();
});

/** A vehicle all of whose parts are drawn from a form, with a joint that slides, whichever the library has: its parts tell where their joints are. */
function vehicleWithJoints(): { vehicleId: string; parts: PartSnapshot[]; moving: PartSnapshot } {
  for (const v of Object.values(defs.vehicles)) {
    if (!v.parts.every((p) => defs.parts[p.def]!.form && !defs.parts[p.def]!.visual)) continue;
    const parts = vesselPartSnapshots(assembleVessel(defs, v.id)).map((p) => {
      const names = [...new Set(defs.parts[p.def]!.form!.joints.map((j) => j.channel))];
      return names.length === 0 ? p : { ...p, channels: { names, values: Float64Array.from(names, (n) => defs.parts[p.def]!.form!.rest[n] ?? 0) } };
    });
    const moving = parts.find((p) => defs.parts[p.def]!.form!.joints.some((j) => j.type === 'slide'));
    if (moving) return { vehicleId: v.id, parts, moving };
  }
  throw new Error('no vehicle with a joint that slides');
}

function phone(): { vessels: LiteVessels; picture: (more: Partial<SimSnapshot>) => DrawnThing[] } {
  let drawn: DrawnThing[] = [];
  const looks = { begin() {}, at: () => null, pending: 0 } as unknown as LookStore;
  const generated = { finish() {}, step() {}, poser: () => ({ pose() {} }), idle: true } as unknown as GeneratedLooks;
  const drawer = { stats: { waiting: 0 }, idle: true, draw: (_: FrameContext, things: DrawnThing[]) => void (drawn = things.map((t) => ({ ...t, parts: [...t.parts] }))) } as unknown as ThingDrawer;
  const vessels = createLiteVessels(defs, looks, generated, drawer, { rooms: { look: () => [] } as unknown as LiteRooms, effects: { sprite() {} }, meshes: { createBatch: () => ({ begin() {}, finish() {} }) } as unknown as LiteMeshes, people: { draw() {}, stats: { people: 0 } } as unknown as LitePeople });
  const frames = new LiteFrames(defs, null);
  const at = base.vessels[0]!.rRoot;
  const camera: CameraState = { mode: 'chase', kind: 'external', positionRoot: v3.addScaled(at, v3.normalize(at), 100), qViewToRoot: quat.identity(), fovY: 0.9, insideVesselId: null, focusVesselId: null, focusBodyId: null, exposureCompensation: 0, minEv100: null, fillLight: 0 };
  return {
    vessels,
    picture(more) {
      vessels.prepare!(frames.begin({ ...base, ...more }, camera, [], 1 / 60, [844, 390], [844, 390], true));
      return drawn;
    },
  };
}

describe('the craft on a phone', () => {
  it('are there without a part nobody can draw, and are waited for no longer than their looks take', () => {
    const { vessels, picture } = phone();
    const vehicleId = firstPresentableVehicleId(defs)!;
    const own: VesselSnapshot = { ...base.vessels[0]!, vehicleId, parts: vesselPartSnapshots(assembleVessel(defs, vehicleId)) };
    const unknown = { ...own.parts[1]!, instanceId: 'of-tomorrow', def: 'a-part-of-tomorrow' };
    const shown = picture({ vessels: [{ ...own, parts: [...own.parts, unknown] }] });
    expect(shown.flatMap((t) => t.parts.map((p) => p.key)).sort()).toEqual(own.parts.map((p) => p.instanceId).sort());
    expect(vessels.stats).toMatchObject({ waiting: 0, notShown: 0 });
    picture({ vessels: [{ ...own, parts: [unknown] }] });
    expect(vessels.stats).toMatchObject({ waiting: 0, notShown: 1 });
  });

  it('and what stands about beside them: where it stands, with its joints as they are now, until it is gone', () => {
    const { picture } = phone();
    const { vehicleId, parts, moving } = vehicleWithJoints();
    const at = v3.addScaled(base.vessels[0]!.rRoot, { x: 0, y: 0, z: 1 }, 40);
    const thing: StandingSnapshot = { craft: 'on-its-stand', settlement: null, vehicleId, body: base.vessels[0]!.bodyId, poseRoot: { p: at, q: quat.identity() }, radius: 10, parts, channels: {}, revision: 0 };
    const of = (things: DrawnThing[]): DrawnThing | undefined => things.find((t) => t.id === thing.craft);
    const rowsOf = (t: DrawnThing | undefined): string => JSON.stringify(t!.parts.find((p) => p.key === moving.instanceId)!.posed!.map((x) => Array.from(x.rows)));

    const first = picture({ standing: [thing] });
    expect(first.length).toBe(picture({}).length + 1);
    expect(of(first)!.parts.map((p) => p.key)).toEqual(parts.map((p) => p.instanceId));
    const nearer = of(picture({ standing: [{ ...thing, poseRoot: { p: v3.addScaled(at, { x: 0, y: 0, z: 1 }, -15), q: quat.identity() } }] }))!;
    expect(v3.dist(nearer.origin, of(first)!.origin)).toBeCloseTo(15, 6);

    const moved = { ...thing, channels: { [moving.instanceId]: Array.from(moving.channels!.values, (x) => x + 0.3) } };
    expect(rowsOf(of(picture({ standing: [moved] })))).not.toEqual(rowsOf(of(first)));
    expect(rowsOf(of(picture({ standing: [thing] })))).toEqual(rowsOf(of(first)));
    expect(of(picture({ standing: [] }))).toBeUndefined();
  });
});
