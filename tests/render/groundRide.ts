/**
 * The lite renderer's ground on a journey, without a graphics device: the real choice of tiles over the real ground, a worker that
 * takes as long as a phone's, and what would be drawn taken from the bytes the graphics device is given.
 */
import { existsSync } from 'node:fs';
import type { BodyDef, DefLibrary } from '@/core/contracts/defs';
import type { BodyPose, FrameContext } from '@/core/contracts/render';
import type { TileSource } from '@/core/contracts/terrain';
import { quat, v3, type Vec3 } from '@/core/math';
import { LiteGround } from '@/render/lite/ground';
import type { GroundAnswer, GroundJob, GroundRequest } from '@/render/lite/ground/protocol';
import { TileMaker } from '@/render/lite/ground/tile';
import { LiteMemory } from '@/render/lite/memory';
import type { MipMaker } from '@/render/lite/textures';
import { createTerrainProvider, type TerrainAuthority } from '@/terrain';
import { bodyStrips, segmentEnds } from '@/terrain/earthworks';
import { createFsTileSource } from '@/terrain/fsTileSource';

export const TILES = 'data/tiles';
/** The ground of a body is baked in this checkout. */
export const hasGround = (body: BodyDef): boolean => existsSync(`${TILES}/${body.terrain!.tileset}/manifest.json`);

/** Seconds of a phone's one core that a tile takes: four times this machine's. */
const PHONE_TILE = 0.08;
/** The part of that a tile takes whose ground is baked. */
const CUT = 0.1;
const HZ = 30;
const FOV = 0.95;

const constants = { GPUBufferUsage: { VERTEX: 32, INDEX: 16, COPY_DST: 8, UNIFORM: 64 }, GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 } };
for (const [k, v] of Object.entries(constants)) (globalThis as Record<string, unknown>)[k] ??= v;

export interface Ride {
  readonly ground: LiteGround;
  readonly authority: TerrainAuthority;
  /** Seconds of worker time asked for so far, tiles made. */
  readonly work: { seconds: number; tiles: number };
  /** The eye at a body-fixed place looking along a direction; time goes on by one frame. */
  frame(eye: Vec3, ahead: Vec3): Promise<void>;
  /** Frames until nothing of the view is on its way. */
  settle(eye: Vec3, ahead: Vec3): Promise<void>;
  /** Height over the datum of what is drawn at a direction, and the width of its quads; null: a hole. */
  drawnAt(dir: Vec3): { height: number; quad: number } | null;
}

export async function ride(defs: DefLibrary, body: BodyDef, on: { tile?: number; hz?: number; workers?: number; fov?: number; size?: [number, number] } = {}): Promise<Ride> {
  const source: TileSource = createFsTileSource(TILES);
  const authority = await createTerrainProvider(defs, source, { bodies: [body.id] });
  const work = { seconds: 0, tiles: 0 };
  const dt = 1 / (on.hz ?? HZ);
  let now = 0;
  const due: { at: number; send(): void; ready: Promise<void> }[] = [];

  class Baker {
    onmessage: ((ev: { data: GroundAnswer }) => void) | null = null;
    private free = 0;
    private readonly families = new Set<string>();
    postMessage(m: GroundRequest): void {
      if (m.type === 'init') return void queueMicrotask(() => this.onmessage?.({ data: { type: 'ready' } as GroundAnswer }));
      // (A tile whose sibling came before it is cut from the same bake.)
      const family = `${m.key.face}/${m.key.level}/${m.key.x >> 1}/${m.key.y >> 1}`;
      const cost = (on.tile ?? PHONE_TILE) * (this.families.delete(family) ? CUT : 1);
      this.families.add(family);
      if (this.families.size > 16) this.families.delete(this.families.values().next().value!);
      this.free = Math.max(this.free, now) + cost;
      work.seconds += cost;
      work.tiles++;
      let answer: GroundAnswer | null = null;
      const ready = this.bake(m).then((r) => void (answer = r));
      due.push({ at: this.free, ready, send: () => this.onmessage?.({ data: answer! }) });
    }
    private readonly maker = new TileMaker(authority, defs.bodies);
    private async bake(job: GroundJob): Promise<GroundAnswer> {
      const shape = await this.maker.make(body.id, job.key, () => Promise.resolve(() => [0.2, 0.2, 0.2]));
      const albedo = job.image ? ({ width: 256, height: 256, close: () => undefined } as unknown as ImageBitmap) : null;
      return { ...shape, type: 'tile', id: job.id, albedo, water: null, night: null, dark: job.night };
    }
    terminate(): void {
      this.onmessage = null;
    }
  }
  Object.assign(globalThis, { Worker: Baker, location: globalThis.location ?? { href: 'http://phone.test/' } });

  /** Of each slot: the vertices the device holds. */
  const rows = new Map<number, Float32Array>();
  let instances = new Float32Array();
  const thing = (d: { label?: string }): object => ({ label: d.label, destroy: () => undefined, createView: () => ({}) });
  const device = {
    createTexture: thing,
    createBuffer: thing,
    queue: {
      writeTexture(to: { texture: { label: string }; origin?: number[] }, data: ArrayBuffer) {
        if (to.texture.label === 'lite.ground.vertices') rows.set(to.origin![1]!, new Float32Array(data));
      },
      writeBuffer(b: { label: string }, _at: number, data: Float32Array) {
        if (b.label === 'lite.ground.instances') instances = Float32Array.from(data);
      },
      copyExternalImageToTexture: () => undefined,
    },
  } as unknown as GPUDevice;
  const complaints: string[] = [];
  const ground = new LiteGround(new LiteMemory(device, (m) => complaints.push(m)), { ask: () => undefined } as unknown as MipMaker, defs, { kind: 'fetch', baseUrl: '/tiles' }, () => source, Promise.resolve(), on.workers ?? 1, (m) => complaints.push(m));

  let index = 0;
  let eyeNow = v3.zero();
  const [columns, lines] = on.size ?? [1472, 680];
  const frame: Ride['frame'] = async (eye, ahead) => {
    now += dt;
    for (let i = 0; i < due.length; ) {
      const d = due[i]!;
      if (d.at > now) {
        i++;
        continue;
      }
      due.splice(i, 1);
      await d.ready;
      d.send();
    }
    eyeNow = eye;
    const up = v3.normalize(eye);
    const right = v3.normalize(v3.cross(ahead, up));
    const camera = { qViewToRoot: quat.fromBasis(right, v3.cross(right, ahead), v3.neg(ahead)), fovY: on.fov ?? FOV };
    const pose = { id: body.id, centerRelCam: v3.neg(eye), qFixedToRoot: quat.identity(), cameraFixed: eye, cameraAltitude: v3.len(eye) - body.radius } as unknown as BodyPose;
    ground.prepare({ frameIndex: ++index, realDt: dt, camera, renderSize: [columns, lines], snapshot: { ut: now } } as unknown as FrameContext, [pose], body.id);
    // (Opening the body and the workers' starts are promises.)
    if (index < 20) await new Promise((r) => setImmediate(r));
    if (complaints.length > 0) throw new Error(complaints[0]);
  };

  interface Row { node: { frame: { edgeNormals: Vec3[]; cHat: Vec3 }; origin: Vec3; heightLayer: number; level: number; key: { x: number; y: number } } }
  const inner = ground as unknown as { lands: Map<string, { tree: { allNodes(): Iterable<Row['node']>; faceSize: number } }>; draws: { quadrant: number; slot: number; row: number }[] };
  /** Whose tile each slot holds, as of a frame. */
  const bySlot = new Map<number, Row['node']>();
  let slotsOf = -1;
  const drawnAt: Ride['drawnAt'] = (dir) => {
    const land = inner.lands.get(body.id);
    if (!land) return null;
    if (slotsOf !== index) {
      slotsOf = index;
      bySlot.clear();
      for (const n of land.tree.allNodes()) if (n.heightLayer >= 0) bySlot.set(n.heightLayer, n);
    }
    for (const d of inner.draws) {
      const n = bySlot.get(d.slot);
      if (!n || !(v3.dot(n.frame.cHat, dir) > 0) || !n.frame.edgeNormals.every((e) => v3.dot(e, dir) >= -1e-12)) continue;
      const hit = through(rows.get(d.slot)!, instances.subarray(d.row * 40, d.row * 40 + 40), n.origin, d.quadrant, dir, eyeNow);
      if (hit === null) continue;
      return { height: hit - body.radius, quad: land.tree.faceSize / 2 ** n.level / QUADS };
    }
    return null;
  };
  return {
    ground,
    authority,
    work,
    frame,
    drawnAt,
    async settle(eye, ahead) {
      for (let i = 0, calm = 0; i < 6000 && calm < 30; i++) {
        await frame(eye, ahead);
        calm = ground.isIdle() ? calm + 1 : 0;
      }
    },
  };
}

const QUADS = 32;
const VERTS = QUADS + 1;

/** Where the ray from the body's middle meets a drawn tile (its vertices as the vertex shader places them), as a distance from the middle. */
function through(v: Float32Array, inst: Float32Array, origin: Vec3, quadrant: number, dir: Vec3, eye: Vec3): number | null {
  const at = (k: number): Vec3 => {
    const o = k * 8;
    const p = { x: v[o]! + origin.x, y: v[o + 1]! + origin.y, z: v[o + 2]! + origin.z };
    const f = Math.min(1, Math.max(0, (v3.dist(p, eye) * inst[27]! - inst[38]!) / (inst[39]! - inst[38]!)));
    return v3.addScaled(p, { x: v[o + 3]!, y: v[o + 4]!, z: v[o + 5]! }, Math.max(f, inst[31]!));
  };
  const i0 = quadrant < 0 ? 0 : (quadrant & 1) * 16;
  const j0 = quadrant < 0 ? 0 : (quadrant >> 1) * 16;
  const n = quadrant < 0 ? QUADS : 16;
  const meets = (a: Vec3, b: Vec3, c: Vec3): number | null => {
    const e1 = v3.sub(b, a);
    const e2 = v3.sub(c, a);
    const h = v3.cross(dir, e2);
    const det = v3.dot(e1, h);
    if (Math.abs(det) < 1e-12) return null;
    const s = v3.neg(a);
    const u = v3.dot(s, h) / det;
    const q = v3.cross(s, e1);
    const w = v3.dot(dir, q) / det;
    return u < -1e-4 || w < -1e-4 || u + w > 1.0001 ? null : v3.dot(e2, q) / det;
  };
  // The cell is found from the tile's own rows and columns: a tile is nearly a square.
  const a = at(j0 * VERTS + i0);
  const b = at(j0 * VERTS + i0 + n);
  const c = at((j0 + n) * VERTS + i0);
  const e1 = v3.sub(b, a);
  const e2 = v3.sub(c, a);
  const normal = v3.cross(e1, e2);
  const p = v3.sub(v3.scale(dir, v3.dot(a, normal) / v3.dot(dir, normal)), a);
  const [d11, d12, d22, d1, d2] = [v3.dot(e1, e1), v3.dot(e1, e2), v3.dot(e2, e2), v3.dot(p, e1), v3.dot(p, e2)];
  const det = d11 * d22 - d12 * d12;
  const i = i0 + Math.floor(((d1 * d22 - d2 * d12) / det) * n);
  const j = j0 + Math.floor(((d2 * d11 - d1 * d12) / det) * n);
  for (let r = 0; r < 25; r++) {
    // (The cell itself first, then those round it.)
    const x = i + [0, 1, -1, 2, -2][r % 5]!;
    const y = j + [0, 1, -1, 2, -2][Math.floor(r / 5)]!;
    if (x < i0 || y < j0 || x >= i0 + n || y >= j0 + n) continue;
    const k = y * VERTS + x;
    const hit = meets(at(k), at(k + 1), at(k + VERTS)) ?? meets(at(k + 1), at(k + VERTS + 1), at(k + VERTS));
    if (hit !== null) return hit;
  }
  return null;
}



/** A way over the body by the metre: along its longest road of made ground there and back, or straight on from the road's middle. */
export function wayOf(defs: DefLibrary, body: BodyDef, straight = false): (d: number, left?: number) => Vec3 {
  const strip = bodyStrips(body, Object.values(defs.sites))
    .filter((s) => s.half > 1 && s.half < 8)
    .sort((a, b) => b.length - a.length)[0]!;
  const { origin, east, north } = strip.frame;
  const legs = Array.from({ length: strip.count }, (_, i) => segmentEnds(strip, i)).map(([ax, ay, bx, by]) => ({ ax, ay, long: Math.hypot(bx - ax, by - ay), ux: (bx - ax) / Math.hypot(bx - ax, by - ay), uy: (by - ay) / Math.hypot(bx - ax, by - ay) }));
  const from = legs[legs.length >> 1]!;
  return (d, left = 0) => {
    let leg = { ...from, x: d };
    if (!straight) {
      const out = Math.floor(d / strip.length) % 2 === 0;
      let x = out ? d % strip.length : strip.length - (d % strip.length);
      let i = 0;
      while (i < legs.length - 1 && x > legs[i]!.long) x -= legs[i++]!.long;
      leg = { ...legs[i]!, x };
    }
    const e = leg.ax + leg.ux * leg.x - leg.uy * left;
    const n = leg.ay + leg.uy * leg.x + leg.ux * left;
    return v3.normalize(v3.addScaled(v3.addScaled(v3.scale(origin, Math.sqrt(body.radius ** 2 - e * e - n * n)), east, e), north, n));
  };
}

export interface Trip {
  /** Places in the picture looked at, and how many of them had no ground. */
  looks: number;
  holes: number;
  /** The most the drawn ground was off the ground wheels are on, a few metres in front of the eye, metres. */
  wheels: number;
  /** Of a phone's core, the part the tiles took. */
  load: number;
}

/** Travel a way at `speed` m/s and `high` metres over the ground, looking along it. */
export async function travel(r: Ride, body: BodyDef, way: (d: number, left?: number) => Vec3, speed: number, metres: number, high: number): Promise<Trip> {
  const { authority } = r;
  const sea = body.ocean?.seaLevel ?? -Infinity;
  const ground = (dir: Vec3): number => Math.max(authority.heightAt(body.id, dir), sea);
  const out: Trip = { looks: 0, holes: 0, wheels: 0, load: 0 };
  const seen = (eye: Vec3, ahead: Vec3, dir: Vec3): boolean => {
    const p = v3.sub(v3.scale(dir, body.radius + Math.max(authority.heightAt(body.id, dir, 200), sea)), eye);
    const right = v3.normalize(v3.cross(ahead, eye));
    const z = v3.dot(p, ahead);
    const wide = z * Math.tan(FOV / 2) * 0.98;
    const low = body.radius + (body.ocean ? sea - 100 : body.terrain!.minElevation);
    return z > 1 && Math.abs(v3.dot(p, right)) < (wide * 1688) / 780 && Math.abs(v3.dot(p, v3.cross(right, ahead))) < wide && Math.acos(Math.min(1, v3.dot(v3.normalize(eye), dir))) < Math.acos(low / v3.len(eye));
  };
  const viewAt = (d: number): { eye: Vec3; ahead: Vec3 } => {
    const here = way(d);
    return { eye: v3.scale(here, body.radius + ground(here) + high), ahead: v3.normalize(v3.addScaled(v3.normalize(v3.sub(way(d + 1), here)), here, -0.12)) };
  };
  let disc = 0;
  await authority.loadDisc(body.id, way(0), 1500, 'travel');
  const first = viewAt(0);
  await r.settle(first.eye, first.ahead);
  r.work.seconds = 0;
  const frames = Math.round((metres / speed) * HZ);
  for (let i = 0; i < frames; i++) {
    const d = (i / HZ) * speed;
    if (d - disc > 500) {
      await authority.loadDisc(body.id, way(d), 1500, 'travel');
      disc = d;
    }
    const { eye, ahead } = viewAt(d);
    await r.frame(eye, ahead);
    if (i % 10 !== 0) continue;
    for (const far of [6, 9, 20, 60, 200, 700, 2000, 6000]) {
      for (const side of far < 10 ? [-0.9 / far, 0.9 / far] : [-0.4, 0, 0.4]) {
        const place = way(d + far + (high > 20 ? 2.5 * high : 0), side * far);
        if (!seen(eye, ahead, place)) continue;
        const drawn = r.drawnAt(place);
        out.looks++;
        if (!drawn) out.holes++;
        else if (far < 10 && high < 20) out.wheels = Math.max(out.wheels, Math.abs(drawn.height - ground(place)));
      }
    }
  }
  out.load = r.work.seconds / (frames / HZ);
  return out;
}
