import { describe, expect, it, vi } from 'vitest';
import type { ZoneDef } from '@/core/contracts/form';
import type { PbrMaterialDef } from '@/core/contracts/render';
import type { VesselSnapshot } from '@/core/contracts/sim';
import type { MeshEntry } from '@/core/packs';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { GeneratedLooks } from '@/render/lite/craft/generated';
import type { LitePeople } from '@/render/lite/craft/people';
import { ThingDrawer } from '@/render/lite/craft/things';
import { createLiteVessels } from '@/render/lite/craft/vessels';
import { LiteFrames } from '@/render/lite/frame';
import type { LiteLook, LiteMeshes, PackedMesh, Span } from '@/render/lite/meshes';
import { LiteRooms } from '@/render/lite/rooms';
import { lookMesh, LookStore as LookSources, type LookSource } from '@/render/shared/looks';
import { seenOutside } from '@/render/shared/rooms';
import { assembleVessel, vesselPartSnapshots } from '@/sim/vessel/public';
import { LookStore } from '../../tools/pack/lookStore';
import { sceneOf, TOWN_SCENES } from './liteScenes';
import { D, defs, GROUND, MOST_DRAWS, MOST_TRIANGLES, PLAIN, stage } from './liteStage';

/** The looks a page gets out of packs, made here. */
function asPacked(): LookSource {
  const store = new LookStore(defs);
  return {
    async ask(look, level) {
      if (!defs.parts[look] && !look.startsWith('vehicle:')) return null;
      const of = store.levels(look).levels.map(({ entry, bytes }) => ({ entry: entry as MeshEntry, bytes })).filter((l) => l.entry.level <= level);
      const best = of[of.length - 1];
      return best ? lookMesh({ ...best.entry, hash: best.entry.id }, new Uint8Array(best.bytes)) : null;
    },
  };
}

type Three = readonly [number, number, number];
/** Triangles to look at; each belongs to something. */
interface Seen<Of> {
  corners: number[];
  of: Of[];
}
/** What an eye sees first in a direction, and how far off. Null: nothing. */
function firstSeen<Of>({ corners: p, of }: Seen<Of>, [x, y, z]: Three, [u, v, w]: Three): { of: Of; far: number } | null {
  let best = -1;
  let near = Infinity;
  for (let i = 0, a = 0; i < of.length; i++, a += 9) {
    const [ex, ey, ez] = [p[a + 3]! - p[a]!, p[a + 4]! - p[a + 1]!, p[a + 5]! - p[a + 2]!];
    const [fx, fy, fz] = [p[a + 6]! - p[a]!, p[a + 7]! - p[a + 1]!, p[a + 8]! - p[a + 2]!];
    const [hx, hy, hz] = [v * fz - w * fy, w * fx - u * fz, u * fy - v * fx];
    const k = ex * hx + ey * hy + ez * hz;
    // (Its back is not drawn.)
    if (k < 1e-12) continue;
    const [sx, sy, sz] = [x - p[a]!, y - p[a + 1]!, z - p[a + 2]!];
    const m = (sx * hx + sy * hy + sz * hz) / k;
    if (m < 0 || m > 1) continue;
    const [qx, qy, qz] = [sy * ez - sz * ey, sz * ex - sx * ez, sx * ey - sy * ex];
    const n = (u * qx + v * qy + w * qz) / k;
    if (n < 0 || m + n > 1) continue;
    const t = (fx * qx + fy * qy + fz * qz) / k;
    if (t > 1e-3 && t < near) [near, best] = [t, i];
  }
  return best < 0 ? null : { of: of[best]!, far: near };
}
/** The same numbers every time, 0..1. */
function dice(): () => number {
  let seed = 12345;
  return () => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff;
}
const onBall = (a: number, b: number): Three => {
  const h = a * 2 - 1;
  const r = Math.sqrt(1 - h * h);
  return [r * Math.cos(b * 2 * Math.PI), r * Math.sin(b * 2 * Math.PI), h];
};

const isRoom = (z: ZoneDef): boolean => !z.canopy;
const ofKit = (part: string): boolean => !!defs.parts[part]!.look && 'kit' in defs.parts[part]!.look!.model;
/** Of everything that is drawn from pieces and has rooms, one vehicle that has it. */
const withRooms = (): string[] => {
  const parts = Object.values(defs.parts).filter((p) => ofKit(p.id) && p.form?.zones.some(isRoom));
  return [...new Set(parts.flatMap((p) => Object.values(defs.vehicles).find((v) => v.parts.some((x) => x.def === p.id))?.id ?? []))];
};

/** Everything of a vehicle that is made of pieces, its doors shut, and the boxes of its rooms. */
function wholeOf(store: LookStore, id: string): { all: Seen<{ room: boolean; outer: boolean }>; rooms: { at: Vec3; size: Three; q: Quat }[]; low: number[]; high: number[] } {
  const all: Seen<{ room: boolean; outer: boolean }> = { corners: [], of: [] };
  const rooms: { at: Vec3; size: Three; q: Quat }[] = [];
  for (const { def, localPos, localRot } of vesselPartSnapshots(assembleVessel(defs, id))) {
    if (!ofKit(def)) continue;
    const form = defs.parts[def]!.form!;
    const place = (p: Vec3): Vec3 => v3.add(localPos, quat.rotate(localRot, p));
    // (What ends at a socket is a recess here: nothing is mounted there.)
    for (const z of form.zones) if (isRoom(z) && !seenOutside(form, z.id)) for (const { at, size } of z.pieces) rooms.push({ at: place(v3.fromTuple(at)), size, q: localRot });
    for (const { shape, rest, zone, glass, joint } of store.look(def).pieces) {
      for (const { p, q } of rest) {
        for (const i of shape.index) {
          const { x, y, z } = place(v3.add(v3.fromTuple(p), quat.rotate({ x: q[0], y: q[1], z: q[2], w: q[3] }, { x: shape.p[i * 3]!, y: shape.p[i * 3 + 1]!, z: shape.p[i * 3 + 2]! })));
          all.corners.push(x, y, z);
        }
        const room = zone !== null && !glass && !seenOutside(form, zone);
        for (let i = 0; i < shape.material.length; i++) all.of.push({ room, outer: zone === null && joint === null && !glass });
      }
    }
  }
  const [low, high] = [Math.min, Math.max].map((m) => [0, 1, 2].map((a) => all.corners.reduce((x, c, i) => (i % 3 === a ? m(x, c) : x), m === Math.min ? Infinity : -Infinity))) as [number[], number[]];
  return { all, rooms, low, high };
}
/** Made of pieces altogether. */
const ships = (): string[] => withRooms().filter((id) => defs.vehicles[id]!.parts.every((p) => ofKit(p.def)));

describe('a thing with rooms', () => {
  it('has every face on the side it is seen from: with its doors shut none of a room from outside, and none of the outside from within', () => {
    const LOOKS = 1500;
    const store = new LookStore(defs);
    const vehicles = withRooms();
    expect(vehicles.length).toBeGreaterThan(5);
    for (const id of vehicles) {
      const { all, rooms, low, high } = wholeOf(store, id);
      const next = dice();
      const far = Math.hypot(...high.map((h, a) => h - low[a]!));
      let wrong = 0;
      for (let i = 0; i < LOOKS; i++) {
        const way = onBall(next(), next());
        const to = low.map((l, a) => l + (high[a]! - l) * next());
        if (firstSeen(all, to.map((c, a) => c - way[a]! * far) as unknown as Three, way)?.of.room) wrong++;
      }
      expect.soft(wrong, `${id} from outside`).toBe(0);
      wrong = 0;
      for (let i = 0; i < LOOKS; i++) {
        const { at, size, q } = rooms[i % rooms.length]!;
        const eye = v3.add(at, quat.rotate(q, { x: (next() - 0.5) * 0.7 * size[0], y: (next() - 0.5) * 0.7 * size[1], z: (next() - 0.5) * 0.7 * size[2] }));
        if (firstSeen(all, v3.toTuple(eye), onBall(next(), next()))?.of.outer) wrong++;
      }
      // (A seam of a few millimetres may be.)
      expect.soft(wrong, `${id} from within`).toBeLessThan(LOOKS / 100);
    }
  }, 300_000);

  it('shows its rooms or the glass before them in each window, however far off one is', async () => {
    const { look } = drawnByPhone();
    for (const id of ships()) {
      const panes = vesselPartSnapshots(assembleVessel(defs, id)).flatMap(({ def, localPos, localRot }) =>
        defs.parts[def]!.form!.panes.map((pane) => {
          const inside = v3.fromTuple(defs.parts[def]!.form!.zones.find((z) => z.id === (pane.zoneA || pane.zoneB))!.pieces[0]!.at);
          const [mid, n, up] = [pane.at, pane.normal, pane.up].map((x) => v3.fromTuple(x)) as [Vec3, Vec3, Vec3];
          const out = v3.dot(v3.sub(mid, inside), n) < 0 ? v3.neg(n) : n;
          const [o, u, side] = [out, up, v3.cross(up, out)].map((x) => quat.rotate(localRot, x)) as [Vec3, Vec3, Vec3];
          return { mid: v3.add(localPos, quat.rotate(localRot, mid)), out: o, up: u, side, width: pane.width, height: pane.height };
        }),
      );
      /** Whether a way leads out again by a window on another side of the room. */
      const outAgain = (eye: Vec3, way: Vec3): boolean =>
        panes.some(({ mid, out, up, side, width, height }) => {
          const k = v3.dot(way, out);
          const at = v3.sub(v3.addScaled(eye, way, v3.dot(v3.sub(mid, eye), out) / k), mid);
          return k > 0 && Math.abs(v3.dot(at, up)) < height / 2 && Math.abs(v3.dot(at, side)) < width / 2;
        });
      for (const far of [12, 30, 45, 70, 110, 170, 260]) {
        for (const aside of [0, 1.1]) {
          let through = 0;
          for (const { mid, out, up, side, width, height } of panes.filter((_, i) => i % 4 === 0)) {
            const eye = v3.addScaled(v3.addScaled(mid, out, far * Math.cos(aside)), side, far * Math.sin(aside));
            const picture = await look(id, eye, mid);
            const inRoom = picture.of.some((room) => room > 0);
            for (const [u, v] of [[0, 0], [-0.3, -0.3], [0.3, -0.3], [0.3, 0.3], [-0.3, 0.3]] as const) {
              const way = v3.normalize(v3.sub(v3.addScaled(v3.addScaled(mid, side, u * width), up, v * height), eye));
              if (!firstSeen(picture, [0, 0, 0], v3.toTuple(way)) && !(inRoom && outAgain(eye, way))) through++;
            }
          }
          expect.soft(through, `${id}'s windows from ${far} m`).toBe(0);
        }
      }
    }
  }, 600_000);

  it('is not seen through round the leaf of a shut door', async () => {
    const { look } = drawnByPhone();
    let doors = 0;
    for (const id of ships()) {
      for (const { def, localPos, localRot } of vesselPartSnapshots(assembleVessel(defs, id))) {
        const form = defs.parts[def]!.form!;
        const place = (p: Vec3): Vec3 => v3.add(localPos, quat.rotate(localRot, p));
        for (const d of form.doors) {
          // (Of a door to the outside one may see the day.)
          const [a, b] = [d.zoneA, d.zoneB].map((zone) => form.zones.find((z) => z.id === zone));
          if (!a || !b) continue;
          doors++;
          const up = v3.fromTuple(d.up);
          const mid = v3.addScaled(v3.fromTuple(d.at), up, d.height / 2);
          const joint = form.joints.find((j) => j.id === d.joint)!;
          const across = v3.normalize(v3.sub(v3.fromTuple(joint.at), v3.fromTuple(d.at)));
          const flat = v3.normalize(v3.addScaled(across, up, -v3.dot(across, up)));
          for (const off of [1.5, -1.5, 4, -4]) {
            const eye = v3.addScaled(mid, v3.cross(flat, up), off);
            if (![a, b].some((z) => z.pieces.some(({ at, size }) => v3.toTuple(eye).every((c, i) => Math.abs(c - at[i]!) < size[i]! / 2)))) continue;
            const picture = await look(id, place(eye), place(mid));
            let through = 0;
            for (let u = -0.56; u <= 0.56; u += 0.004) {
              // (Down at the floor of the next room: over that one may look out of its windows.)
              const way = v3.normalize(v3.sub(place(v3.addScaled(v3.addScaled(mid, flat, u * d.width), up, -d.height / 4)), place(eye)));
              if (!firstSeen(picture, [0, 0, 0], v3.toTuple(way))?.of) through++;
            }
            expect.soft(through, `${d.id} of ${id} from ${off} m`).toBe(0);
          }
        }
      }
    }
    expect(doors).toBeGreaterThan(0);
  }, 300_000);

  it('has all of its decks and roofs from afar, where its rooms are not drawn', async () => {
    const LOOKS = 800;
    const { look } = drawnByPhone();
    const store = new LookStore(defs);
    for (const id of ships()) {
      const { all, low, high } = wholeOf(store, id);
      const middle = v3.fromTuple(low.map((l, a) => (l + high[a]!) / 2) as unknown as Three);
      const radius = Math.hypot(...high.map((h, a) => h - low[a]!)) / 2;
      const next = dice();
      for (const far of [20, 45, 70, 150]) {
        const eye = v3.addScaled(middle, v3.normalize({ x: 1, y: -1.7, z: 2 }), radius + far);
        const picture = await look(id, eye, middle);
        let missing = 0;
        for (let i = 0; i < LOOKS; i++) {
          const way = v3.normalize(v3.sub(v3.fromTuple(low.map((l, a) => l + (high[a]! - l) * next()) as unknown as Three), eye));
          const there = firstSeen(all, v3.toTuple(eye), v3.toTuple(way));
          if (!there) continue;
          const drawn = firstSeen(picture, [0, 0, 0], v3.toTuple(way));
          if (!drawn || drawn.far > there.far + 1) missing++;
        }
        // (A rail or a cord is too thin to be there from so far.)
        expect.soft(missing / LOOKS, `${id} from ${far} m`).toBeLessThan(0.03);
      }
    }
  }, 600_000);
});

/** What a phone draws of a vehicle, in the eye's axes: its own drawer with the looks a bake makes, and no GPU. */
function drawnByPhone(): { look(vehicle: string, eye: Vec3, at: Vec3): Promise<Seen<number>> } {
  vi.stubGlobal('GPUBufferUsage', { UNIFORM: 64 });
  type Model = { packed: PackedMesh; boundsCenter: Three; destroy(): void };
  let drawn: { model: Model; rows: number[]; look: LiteLook; spans: readonly Span[] | null }[] = [];
  const view = { forward: v3.unitZ(), cone: 1, scale: 1000, shadow: null };
  const meshes = {
    view,
    createBatch: () => ({ stats: { triangles: 0, shadowTriangles: 0 }, begin: () => void (drawn = []), finish() {}, destroy() {}, addSpans: (model: Model, rows: Float64Array, _scale: number, look: LiteLook, spans: readonly Span[] | null) => void drawn.push({ model, rows: [...rows], look: { ...look }, spans }) }),
    casts: () => false,
    fits: () => true,
    rowsOf: (all: readonly unknown[]) => new Uint8Array(all.length),
    model: (_name: string, [packed]: readonly PackedMesh[], _materials: unknown, { min, max }: { min: Three; max: Three }): Model => ({ packed: packed!, boundsCenter: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2], destroy() {} }),
  } as unknown as LiteMeshes;
  const generated = { finish() {}, step() {}, poser: () => null, offer: () => null, idle: true } as unknown as GeneratedLooks;
  const looks = new LookSources([asPacked()], () => undefined);
  const rooms = new LiteRooms({ buffer: () => ({}) as GPUBuffer, device: { queue: { writeBuffer() {} } } as unknown as GPUDevice });
  const drawer = new ThingDrawer('ship', meshes, looks, generated, () => ({ nearest: 100, triangles: Infinity }), () => ({}) as PbrMaterialDef, rooms);
  const vessels = createLiteVessels(defs, looks, generated, drawer, { rooms, effects: { sprite() {} }, meshes, people: { draw() {}, stats: { people: 0 } } as unknown as LitePeople });
  const frames = new LiteFrames(defs, null);
  const scene = sceneOf(defs, 'moon', () => GROUND);
  const stands = scene.snapshot.vessels[0]!;
  return {
    async look(vehicle, eye, at) {
      const craft = { ...stands.crafts[0]!, id: vehicle, vehicleId: vehicle };
      const vessel: VesselSnapshot = { ...stands, id: vehicle, vehicleId: vehicle, crafts: [craft], parts: vesselPartSnapshots(assembleVessel(defs, vehicle)).map((p) => ({ ...p, craftId: craft.id })) };
      const [from, to] = [eye, at].map((p) => v3.add(stands.rRoot, quat.rotate(stands.q, p))) as [Vec3, Vec3];
      const ahead = v3.normalize(v3.sub(to, from));
      const right = v3.normalize(v3.cross(ahead, Math.abs(ahead.z) > 0.9 ? v3.unitX() : v3.unitZ()));
      const camera = { ...scene.camera, positionRoot: from, qViewToRoot: quat.fromBasis(right, v3.cross(right, ahead), v3.neg(ahead)), focusVesselId: vessel.id };
      view.forward = ahead;
      for (let i = 0, calm = 0; calm < 3 && i < 500; i++) {
        const frame = frames.begin({ ...scene.snapshot, vessels: [vessel] }, camera, [], 1, [1688, 780], [1688, 780], true);
        rooms.begin();
        vessels.prepare!(frame);
        calm = vessels.isIdle!() ? calm + 1 : 0;
        await new Promise((done) => setImmediate(done));
      }
      const seen: Seen<number> = { corners: [], of: [] };
      const back = quat.conj(stands.q);
      for (const { model, rows: r, look, spans } of drawn) {
        if (look.casterOnly) continue;
        const { vertices, indices, box } = model.packed;
        const u16 = new Uint16Array(vertices);
        for (const [first, count] of spans ?? [[0, indices.length] as const]) {
          for (let i = first; i < first + count; i++) {
            const o = indices[i]! * 8;
            const p = [0, 1, 2].map((a) => box[a]! + (u16[o + a]! / 65535) * box[3]!);
            const at = quat.rotate(back, { x: r[0]! * p[0]! + r[1]! * p[1]! + r[2]! * p[2]! + r[3]!, y: r[4]! * p[0]! + r[5]! * p[1]! + r[6]! * p[2]! + r[7]!, z: r[8]! * p[0]! + r[9]! * p[1]! + r[10]! * p[2]! + r[11]! });
            seen.corners.push(at.x, at.y, at.z);
            if (i % 3 === 0) seen.of.push(look.room ?? 0);
          }
        }
      }
      return seen;
    },
  };
}

describe.skipIf(!D)('a town on a phone', () => {
  for (const device of [PLAIN, 'an Android phone in compatibility mode']) {
    it(`from outside, out of a window and along its doors, standing, walking and looking round, is inside a frame's cost on ${device}`, async () => {
      const s = await stage(device, asPacked());
      for (const id of TOWN_SCENES) {
        const scene = sceneOf(defs, id, () => GROUND);
        await s.settle(scene);
        s.most();
        const { positionRoot, qViewToRoot } = scene.camera;
        const ahead = quat.rotate(qViewToRoot, { x: 0, y: 0, z: -1 });
        const way = { town: 30, window: 0, doors: 12 }[id];
        for (let i = 0; i < 90; i++) await s.frame({ ...scene, camera: { ...scene.camera, positionRoot: v3.addScaled(positionRoot, ahead, (way * (1 - Math.cos((i / 45) * Math.PI))) / 2) } });
        for (let i = 0; i < 90; i++) await s.frame({ ...scene, camera: { ...scene.camera, qViewToRoot: quat.mul(quat.fromAxisAngle(v3.normalize(positionRoot), (i / 90) * 2 * Math.PI), qViewToRoot) } });
        const { draws, triangles } = s.most();
        expect.soft(draws, id).toBeLessThan(MOST_DRAWS);
        expect.soft(triangles, id).toBeLessThan(MOST_TRIANGLES);
        expect.soft(s.craft.vessels.stats.things, id).toBeGreaterThan(0);
      }
      expect(s.errors.map((e) => e.split('\n')[0])).toEqual([]);
      expect(s.said()).toEqual([]);
    }, 300_000);
  }
});
