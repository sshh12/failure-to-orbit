/**
 * WHAT IS UNDER A POINT, for everybody who asks: feet, wheels, legs, hooks, hulls. The ground with what was built into it, the
 * sea, and every thing that can carry another: a town, a ship under way, the lift on her. The answer comes with the surface's
 * own velocity and the frame it belongs to, so a jeep on a deck and a jeep on a road run the same code.
 *
 * The page and the server ask the same question of the same things and get the same answer.
 */
import type { BodyDef, SurfaceLibrary } from '@/core/contracts/defs';
import type { FrameRef, FrameSource, FrameState } from '@/core/contracts/frames';
import type { CraftId } from '@/core/contracts/ids';
import type { DeviceHit, SupportHit, SupportQuery } from '@/core/contracts/support';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { newSeaSample } from '@/core/geo/oceanSwell';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { hasNoSurface } from '../bodies/shape';
import { newPiece, transformPiece, type Piece } from '../vessel/collide/convex';
import { castGroup, newFloorHit, PATCH_SKIN } from './cast';
import { findDevices, NOBODY, type PlacedDevice, type Taken } from './devices';
import { boxTree, matrixOf, pieceBox, surfaceIndex, treeOverlap } from './set';
import type { BoxTree, GroundHit, NearPiece, SupportGroup, SupportSet, SupportWorld } from './types';
import type { Sea } from './water';

/** The solid ground and the sea of the body a step is about, in its turning axes; heights over its reference radius, m. */
export interface Ground {
  frame: FrameRef & { kind: 'body' };
  radius: number;
  /** Nothing of the body is ground above this; it is not asked there. */
  top: number;
  height(dir: Vec3): number;
  normal(dir: Vec3, baseline: number): Vec3;
  /** Index of the surface (`surfaceIndex`). */
  surface(dir: Vec3): number;
  sea: Sea | null;
}

/** The ground of a body whose terrain its holder has loaded; null where there is none at any depth. A body without heights is a smooth ball. */
export function groundOf(terrain: TerrainProvider, body: BodyDef, surfaces: SurfaceLibrary, sea: Sea | null): Ground | null {
  if (hasNoSurface(body)) return null;
  const frame = { kind: 'body' as const, body: body.id };
  if (body.terrain === null) {
    const surface = surfaceIndex(surfaces, surfaces.default);
    return { frame, radius: body.radius, top: 0, height: () => 0, normal: (dir) => dir, surface: () => surface, sea };
  }
  return {
    frame,
    radius: body.radius,
    top: body.terrain.maxElevation,
    height: (dir) => terrain.heightAt(body.id, dir),
    normal: (dir, baseline) => terrain.normalAt(body.id, dir, baseline),
    surface: (dir) => surfaceIndex(surfaces, terrain.surfaceAt(body.id, dir).id),
    sea,
  };
}

/** A group of solids where it hangs in a thing. */
export interface Placed {
  frame: FrameRef;
  group: SupportGroup;
  /** Its axes in the thing's. */
  p: Vec3;
  q: Quat;
  /** It moves against the rest of the thing: where it is in island axes. `p` and `q` do not count then. Null = gone. */
  at?: (sub: number) => FrameState | null;
  /** It is moved by a drive, and goes no further in a tick than `STRAYS`. */
  slow?: boolean;
}

/**
 * One thing others may stand on or take hold of: a vessel, a settlement, a world thing at home. The same object serves from tick to
 * tick; when a part comes, goes or folds it is made anew.
 */
export interface Stand {
  /** Its place in the step's carrier list; -1 = a settlement: it feels nothing. */
  carrier: number;
  /** Where the thing is; null = gone. Within a tick the answers for one `sub` are the same. */
  at(sub: number): FrameState | null;
  placed: readonly Placed[];
  devices?: readonly PlacedDevice[];
  /** With full tanks, kg. */
  nominalMass?: number;
  /** Where riders lay their weight: force and moment about the thing's origin, island axes, 6 numbers. Absent = it feels nothing. */
  load?: Float64Array;
}

/** The groups of one part's set as they hang in its craft; `at`: the track of a joint, for the joints that move. */
export function placeSet(set: SupportSet, craft: CraftId, part: string, joints: readonly { id: string }[], p: Vec3, q: Quat, at: (joint: string) => (sub: number) => FrameState | null): Placed[] {
  return set.groups.map((group) => {
    if (group.joint === 0) return { frame: { kind: 'part', craft, part }, group, p, q };
    const joint = joints[group.joint - 1]!.id;
    return { frame: { kind: 'part', craft, part, joint }, group, p, q, at: at(joint) };
  });
}

/** A stand made ready for questions. */
interface Ready {
  stand: Stand;
  /** Of the groups that keep their place: about the thing's origin. */
  radius: number;
  tree: BoxTree;
  still: number[];
  moving: number[];
  /** Per group: its rotation in the thing (row-major), and how far it goes from its own origin. */
  turn: Float64Array[];
  reach: number[];
  /** Where the origins of the slow groups were in the thing as the tick began, by their place in `moving`; `from`: where the thing was then. Null: it has none. */
  origins: Origins | null;
}

interface Origins {
  from: FrameState | null;
  moving: readonly number[];
  at: Float64Array;
}
const NONE = new Float64Array(0);

/** No group goes further in its thing from the start of a tick to any sub-step that is asked for, m. */
const STRAYS = 0.5;

const readied = new WeakMap<Stand, Ready>();

function ready(stand: Stand): Ready {
  const have = readied.get(stand);
  if (have !== undefined) return have;
  const { placed } = stand;
  const turn = placed.map((x) => matrixOf(x.q, new Float64Array(9)));
  const box = placed.map((x) => groupBox(x.group));
  const still = placed.flatMap((x, i) => (x.at === undefined ? [i] : []));
  const moving = placed.flatMap((x, i) => (x.at === undefined ? [] : [i]));
  const tree = boxTree(still.length, (k, out) => boxIn(box[still[k]!]!, turn[still[k]!]!, placed[still[k]!]!.p, out));
  const b = tree.bounds;
  const radius = still.length === 0 ? 0 : Math.hypot(Math.max(-b[0]!, b[3]!), Math.max(-b[1]!, b[4]!), Math.max(-b[2]!, b[5]!));
  const reach = box.map((x) => Math.hypot(Math.abs(x[0]!) + x[3]!, Math.abs(x[1]!) + x[4]!, Math.abs(x[2]!) + x[5]!));
  const made: Ready = { stand, radius, tree, still, moving, turn, reach, origins: moving.some((i) => placed[i]!.slow) ? { from: null, moving, at: new Float64Array(3 * moving.length) } : null };
  readied.set(stand, made);
  return made;
}

/** Centre and half sizes of the box about a group, its patches included. */
function groupBox(g: SupportGroup): Float64Array {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  if (g.pieces.length > 0) for (let k = 0; k < 3; k++) [lo[k], hi[k]] = [g.tree.bounds[k]!, g.tree.bounds[k + 3]!];
  for (const { corners: c } of g.patches) {
    for (let k = 0; k < c.length; k++) {
      // (A patch has no thickness, a box must have some.)
      lo[k % 3] = Math.min(lo[k % 3]!, c[k]! - PATCH_SKIN);
      hi[k % 3] = Math.max(hi[k % 3]!, c[k]! + PATCH_SKIN);
    }
  }
  const out = new Float64Array(6);
  for (let k = 0; k < 3; k++) {
    out[k] = (lo[k]! + hi[k]!) / 2;
    out[k + 3] = (hi[k]! - lo[k]!) / 2;
  }
  return out;
}

/** The box about a turned and moved box (centre and half sizes), as least and greatest corner. */
function boxIn(b: Float64Array, R: Float64Array, p: Vec3, out: Float64Array): void {
  for (let k = 0; k < 3; k++) {
    const r0 = R[3 * k]!;
    const r1 = R[3 * k + 1]!;
    const r2 = R[3 * k + 2]!;
    const c = r0 * b[0]! + r1 * b[1]! + r2 * b[2]! + (k === 0 ? p.x : k === 1 ? p.y : p.z);
    const h = Math.abs(r0) * b[3]! + Math.abs(r1) * b[4]! + Math.abs(r2) * b[5]!;
    out[k] = c - h;
    out[k + 3] = c + h;
  }
}

/** Of two answers this near each other the later source has the say: a deck laid level with the quay is the deck, m. */
const SAME = 1e-3;
/** Seconds of one sub-step. */
const SUB = 1 / 480;
/** The ground is met by a line that leans no more than this from its slope; what runs along it meets nothing. */
const GRAZE = 0.05;
/** A line that lands this far beside the point under its start asks for the height there too, m. */
const ASIDE = 0.01;
/** Heights asked for one line at most. */
const LOOKS = 6;
/** Within this of where a normal of the ground was taken in the same tick it is taken again, m: a wheel at 80 m/s goes 0.5 m. */
const NORMAL_WITHIN = 0.6;
const NORMALS = 64;
/** Length over which the ground under a foot is levelled, m. */
const SOLE = 0.3;
/** Above the highest ground by this nobody is told what is under them, m. */
const GROUND_IN_SIGHT = 5000;

const EMPTY: readonly Stand[] = [];
const ray = { x: 0, y: 0, z: 0 };
const rayDir = { x: 0, y: 0, z: 0 };
const dirAt = { x: 0, y: 0, z: 0 };
const local = { x: 0, y: 0, z: 0 };
const localDir = { x: 0, y: 0, z: 0 };
const was = { x: 0, y: 0, z: 0 };
const seaAt = newSeaSample();

/** rotate(conj(q), v) into `out`, nothing allocated. */
function unturn(q: Quat, x: number, y: number, z: number, out: Vec3): void {
  const tx = 2 * (q.z * y - q.y * z);
  const ty = 2 * (q.x * z - q.z * x);
  const tz = 2 * (q.y * x - q.x * y);
  out.x = x + q.w * tx + (q.z * ty - q.y * tz);
  out.y = y + q.w * ty + (q.x * tz - q.z * tx);
  out.z = z + q.w * tz + (q.y * tx - q.x * ty);
}
/** rotate(q, v) into `out`. */
function turn(q: Quat, x: number, y: number, z: number, out: Vec3): void {
  const tx = 2 * (q.y * z - q.z * y);
  const ty = 2 * (q.z * x - q.x * z);
  const tz = 2 * (q.x * y - q.y * x);
  out.x = x + q.w * tx + (q.y * tz - q.z * ty);
  out.y = y + q.w * ty + (q.z * tx - q.x * tz);
  out.z = z + q.w * tz + (q.x * ty - q.y * tx);
}

/** The velocity of the point met on what turns evenly, as it was over the sub-step just past: half of one behind this instant's. */
function lagging(f: FrameState, out: SupportHit): void {
  const w = f.w;
  unturn(f.r, out.v.x - f.v.x, out.v.y - f.v.y, out.v.z - f.v.z, local);
  turn(f.r, w.y * local.z - w.z * local.y, w.z * local.x - w.x * local.z, w.x * local.y - w.y * local.x, local);
  out.v.x -= (SUB / 2) * local.x;
  out.v.y -= (SUB / 2) * local.y;
  out.v.z -= (SUB / 2) * local.z;
}

const sameRef = (a: FrameRef, b: FrameRef): boolean =>
  a === b || (a.kind === 'part' ? b.kind === 'part' && a.craft === b.craft && a.part === b.part && (a.joint ?? '') === (b.joint ?? '') : b.kind === a.kind && a.body === b.body);

/** The supports of one island, for a tick at a time: `begin`, then any number of questions about it. */
export class StepSupport implements SupportWorld {
  /** Of who asks now, with full tanks, kg: whoever steps the vessel says it. Too light, and what it stands on feels nothing. */
  rider = 0;

  private stands: Ready[] = [];
  private taken: Taken = NOBODY;
  private ground_: Ground | null = null;
  /** Seconds at the start of the tick. */
  private ut = 0;
  private last = 0;
  private readonly bodyStates: (FrameState | null | undefined)[] = new Array(17).fill(undefined);

  // Normals of the ground already taken in this tick, by who asked and where. The nearest is as good as a new one, and which
  // of two near ones is found makes no difference beyond how near they lie.
  private readonly normalAt = new Float64Array(8 * NORMALS);
  private readonly normalSurface = new Int32Array(NORMALS);
  private normals = 0;
  private slot = -1;

  private readonly floor = newFloorHit();
  private readonly met: number[] = [];
  private readonly found: number[] = [];
  private readonly matrix = new Float64Array(9);
  private readonly bounds = new Float64Array(6);

  constructor(
    /** What it hands out stays as it is until the next `begin`. */
    private readonly frames: FrameSource,
    private readonly heavyRatio: number,
  ) {}

  /**
   * A new tick, which starts at `ut`: what is there in it, always in the same order. Of two supports level with each other the later
   * one is met. A vessel's step that is taken again begins again. `taken`: the devices somebody has hold of.
   */
  begin(ut: number, ground: Ground | null, stands: readonly Stand[] = EMPTY, taken: Taken = NOBODY): void {
    this.ut = ut;
    this.taken = taken;
    this.ground_ = ground;
    this.stands = stands.map(ready);
    this.bodyStates.fill(undefined);
    this.normals = 0;
    this.last = 0;
  }

  // ------------------------------------------------------------------------------------------------------ cast

  /**
   * The nearest floor along the line, from `reach` behind its start (then it is inside already) to `reach` ahead. The ground has no
   * underside: under it one is always inside. Heights are asked at any altitude the body's mountains reach, so who is known to be
   * clear of the ground does not ask.
   */
  cast(q: SupportQuery, out: SupportHit): boolean {
    this.last = q.sub;
    let best = Infinity;
    /** -2 nothing, -1 the ground, -3 water, else the stand. */
    let from = -2;
    const g = q.built ? null : this.ground_;
    const body = g === null ? null : this.bodyAt(q.sub);
    if (g !== null && body !== null) {
      best = this.castGround(g, body, q);
      if (best < Infinity) from = -1;
      if (q.probe === 'hull' && g.sea !== null) {
        const t = this.castSea(g.sea, g.radius, q);
        if (t <= best + SAME && t < Infinity) {
          best = t;
          from = -3;
        }
      }
    }
    if (q.probe !== 'hull') {
      const smooth = q.probe !== 'foot';
      let group = -1;
      let index = -1;
      let patch = false;
      let nx = 0;
      let ny = 0;
      let nz = 0;
      for (let s = 0; s < this.stands.length; s++) {
        const r = this.stands[s]!;
        if (r.stand.carrier >= 0 && r.stand.carrier === q.self) continue;
        const hit = this.floor;
        hit.solid = hit.patch = Infinity;
        this.castStand(r, q, Math.min(q.reach, best + SAME), smooth, hit);
        // Wheels roll on the smooth patch; what stands out of it is a step.
        const onPatch = hit.patch < Infinity && hit.solid >= hit.patch - PATCH_SKIN;
        const t = onPatch ? hit.patch : hit.solid;
        if (t === Infinity || t > best + SAME) continue;
        best = t;
        from = s;
        patch = onPatch;
        group = onPatch ? hit.patchGroup : hit.solidGroup;
        index = onPatch ? hit.patchIndex : hit.solidPiece;
        if (!onPatch) {
          nx = hit.nx;
          ny = hit.ny;
          nz = hit.nz;
        }
      }
      if (from >= 0) {
        const { stand, turn: turns } = this.stands[from]!;
        const placed = stand.placed[group]!;
        if (patch) {
          const n = placed.group.patches[index]!.n;
          nx = n.x;
          ny = n.y;
          nz = n.z;
        }
        const f = placed.at === undefined ? stand.at(q.sub)! : placed.at(q.sub)!;
        if (placed.at === undefined) {
          const R = turns[group]!;
          turn(f.r, R[0]! * nx + R[1]! * ny + R[2]! * nz, R[3]! * nx + R[4]! * ny + R[5]! * nz, R[6]! * nx + R[7]! * ny + R[8]! * nz, out.n);
        } else turn(f.r, nx, ny, nz, out.n);
        out.frame = placed.frame;
        out.surface = patch ? placed.group.patches[index]!.surface : placed.group.surface[index]!;
        out.carrier = stand.carrier;
        out.wet = false;
        this.place(q, best, f, out);
        if (q.probe === 'wheel') this.past(placed.at ?? stand.at, q.sub, f, out);
        return true;
      }
    }
    if (from === -2 || g === null || body === null) return false;
    out.frame = g.frame;
    out.carrier = -1;
    this.place(q, best, body, out);
    if (q.probe === 'wheel') lagging(body, out);
    // The point of the body that was met.
    const x = ray.x + best * rayDir.x;
    const y = ray.y + best * rayDir.y;
    const z = ray.z + best * rayDir.z;
    const l = Math.sqrt(x * x + y * y + z * z);
    dirAt.x = x / l;
    dirAt.y = y / l;
    dirAt.z = z / l;
    if (from === -3) {
      const s = g.sea!.sample(dirAt, this.ut + q.sub * SUB, seaAt);
      const k = 1 / Math.sqrt(1 + s.slope.x ** 2 + s.slope.y ** 2 + s.slope.z ** 2);
      turn(body.r, k * (dirAt.x - s.slope.x), k * (dirAt.y - s.slope.y), k * (dirAt.z - s.slope.z), out.n);
      turn(body.r, s.rise * dirAt.x, s.rise * dirAt.y, s.rise * dirAt.z, local);
      v3.addTo(out.v, out.v, local);
      out.surface = -1;
      out.wet = true;
      return true;
    }
    const n = 8 * this.slot;
    turn(body.r, this.normalAt[n + 5]!, this.normalAt[n + 6]!, this.normalAt[n + 7]!, out.n);
    if (this.normalSurface[this.slot] === -1) this.normalSurface[this.slot] = g.surface(dirAt);
    out.surface = this.normalSurface[this.slot]!;
    const sea = g.sea;
    out.wet = sea !== null && l - g.radius < sea.level + sea.crest && l - g.radius < sea.height(dirAt, this.ut + q.sub * SUB);
    return true;
  }

  /** The point met and how the frame carries it. */
  private place(q: SupportQuery, t: number, f: FrameState, out: SupportHit): void {
    out.gap = t;
    out.at.x = q.from.x + t * q.dir.x;
    out.at.y = q.from.y + t * q.dir.y;
    out.at.z = q.from.z + t * q.dir.z;
    unturn(f.r, out.at.x - f.o.x, out.at.y - f.o.y, out.at.z - f.o.z, local);
    const w = f.w;
    turn(f.r, w.y * local.z - w.z * local.y, w.z * local.x - w.x * local.z, w.x * local.y - w.y * local.x, out.v);
    out.v.x += f.v.x;
    out.v.y += f.v.y;
    out.v.z += f.v.z;
  }

  /**
   * How the point that was met went in the sub-step just past (`SupportHit.v`), from where the thing was. At the start of the tick, of
   * which nobody keeps what went before, it is as much slower than in the first sub-step as that is than the second.
   */
  private past(at: (sub: number) => FrameState | null, sub: number, now: FrameState, out: SupportHit): void {
    unturn(now.r, out.at.x - now.o.x, out.at.y - now.o.y, out.at.z - now.o.z, local);
    const { x, y, z } = local;
    const a = sub > 0 ? at(sub - 1) : at(1);
    const b = sub > 0 ? now : at(2);
    if (a === null || b === null) return;
    turn(a.r, x, y, z, was);
    turn(b.r, x, y, z, local);
    // From the later pose less the earlier one: b - a, and at the start 3 a - 2 now - b.
    const [i, j, k] = sub > 0 ? [1, -1, 0] : [-1, 3, -2];
    const p = out.at;
    out.v.x = (i * (local.x + b.o.x) + j * (was.x + a.o.x) + k * p.x) / SUB;
    out.v.y = (i * (local.y + b.o.y) + j * (was.y + a.o.y) + k * p.y) / SUB;
    out.v.z = (i * (local.z + b.o.z) + j * (was.z + a.o.z) + k * p.z) / SUB;
  }

  private castStand(r: Ready, q: SupportQuery, most: number, smooth: boolean, hit: ReturnType<typeof newFloorHit>): void {
    const { placed } = r.stand;
    const least = -q.reach;
    const f = r.stand.at(q.sub);
    if (f !== null && r.still.length > 0 && toFrame(f, q, r.radius)) {
      const px = local.x;
      const py = local.y;
      const pz = local.z;
      const dx = localDir.x;
      const dy = localDir.y;
      const dz = localDir.z;
      // The stretch of the line that counts, as a box: few groups of a thing are near it.
      const a = least;
      const h = (most - a) / 2;
      const m = (most + a) / 2;
      const n = treeOverlap(r.tree, px + m * dx, py + m * dy, pz + m * dz, Math.abs(h * dx), Math.abs(h * dy), Math.abs(h * dz), this.met);
      for (let k = 0; k < n; k++) {
        const i = r.still[this.met[k]!]!;
        const R = r.turn[i]!;
        const p = placed[i]!.p;
        const x = px - p.x;
        const y = py - p.y;
        const z = pz - p.z;
        castGroup(
          placed[i]!.group, i,
          R[0]! * x + R[3]! * y + R[6]! * z, R[1]! * x + R[4]! * y + R[7]! * z, R[2]! * x + R[5]! * y + R[8]! * z,
          R[0]! * dx + R[3]! * dy + R[6]! * dz, R[1]! * dx + R[4]! * dy + R[7]! * dz, R[2]! * dx + R[5]! * dy + R[8]! * dz,
          least, most, smooth, hit,
        );
      }
    }
    if (r.moving.length === 0) return;
    // (To ask where a group is costs more than to see that it is nowhere near.)
    const known = f !== null && r.origins !== null && originsOf(r.stand, r.origins);
    if (known) {
      unturn(f.r, q.from.x - f.o.x, q.from.y - f.o.y, q.from.z - f.o.z, local);
      unturn(f.r, q.dir.x, q.dir.y, q.dir.z, localDir);
    }
    const { x: px, y: py, z: pz } = local;
    const { x: dx, y: dy, z: dz } = localDir;
    const o = r.origins?.at ?? NONE;
    for (let k = 0; k < r.moving.length; k++) {
      const i = r.moving[k]!;
      if (known && placed[i]!.slow === true) {
        const x = px - o[3 * k]!;
        const y = py - o[3 * k + 1]!;
        const z = pz - o[3 * k + 2]!;
        const along = -(x * dx + y * dy + z * dz);
        const radius = r.reach[i]! + STRAYS;
        if (Math.abs(along) > q.reach + radius || x * x + y * y + z * z - along * along > radius * radius) continue;
      }
      const own = placed[i]!.at!(q.sub);
      if (own !== null && toFrame(own, q, r.reach[i]!)) castGroup(placed[i]!.group, i, local.x, local.y, local.z, localDir.x, localDir.y, localDir.z, least, most, smooth, hit);
    }
  }

  private bodyAt(sub: number): FrameState | null {
    let s = this.bodyStates[sub + 12];
    if (s === undefined) s = this.bodyStates[sub + 12] = this.frames.at(this.ground_!.frame, sub);
    return s;
  }

  /** Where the line meets the ground, or Infinity; the line in the body's axes stays in `ray` and `rayDir`. */
  private castGround(g: Ground, f: FrameState, q: SupportQuery): number {
    unturn(f.r, q.from.x - f.o.x, q.from.y - f.o.y, q.from.z - f.o.z, ray);
    unturn(f.r, q.dir.x, q.dir.y, q.dir.z, rayDir);
    const r = Math.sqrt(ray.x * ray.x + ray.y * ray.y + ray.z * ray.z);
    if (r - g.radius - g.top > q.reach) return Infinity;
    dirAt.x = ray.x / r;
    dirAt.y = ray.y / r;
    dirAt.z = ray.z / r;
    const over = r - g.radius - g.height(dirAt);
    // Too high above it, whatever its slope.
    if (over * GRAZE > q.reach) return Infinity;
    const i = 8 * this.normalNear(g, q, r);
    const nx = this.normalAt[i + 5]!;
    const ny = this.normalAt[i + 6]!;
    const nz = this.normalAt[i + 7]!;
    const facing = nx * rayDir.x + ny * rayDir.y + nz * rayDir.z;
    if (facing > -GRAZE) return Infinity;
    // How far the ground's own plane is met along the line, for what the line stands over it.
    const per = (nx * dirAt.x + ny * dirAt.y + nz * dirAt.z) / -facing;
    let t = over * per;
    const along = rayDir.x * dirAt.x + rayDir.y * dirAt.y + rayDir.z * dirAt.z;
    const aside = Math.sqrt(Math.max(0, 1 - along * along));
    let step = t;
    for (let k = 1; k < LOOKS && Math.abs(step) * aside > ASIDE && t * GRAZE <= q.reach; k++) {
      const x = ray.x + t * rayDir.x;
      const y = ray.y + t * rayDir.y;
      const z = ray.z + t * rayDir.z;
      const l = Math.sqrt(x * x + y * y + z * z);
      dirAt.x = x / l;
      dirAt.y = y / l;
      dirAt.z = z / l;
      step = (l - g.radius - g.height(dirAt)) * per;
      t += step;
    }
    return t <= q.reach ? t : Infinity;
  }

  /** The normal of the ground at `dirAt`; its place in the table (also `slot`). */
  private normalNear(g: Ground, q: SupportQuery, r: number): number {
    const a = this.normalAt;
    let best = NORMAL_WITHIN * NORMAL_WITHIN;
    this.slot = -1;
    // The first sub-step takes its own, the others go on with it.
    if (q.sub > 0) {
      for (let k = Math.min(this.normals, NORMALS) - 1; k >= 0; k--) {
        const o = 8 * k;
        if (a[o + 3] !== q.self || a[o + 4] !== q.baseline) continue;
        const d = (a[o]! - r * dirAt.x) ** 2 + (a[o + 1]! - r * dirAt.y) ** 2 + (a[o + 2]! - r * dirAt.z) ** 2;
        if (d < best) {
          best = d;
          this.slot = k;
        }
      }
      if (this.slot >= 0) return this.slot;
    }
    const k = this.normals++ % NORMALS;
    const n = g.normal(dirAt, q.baseline);
    a[8 * k] = r * dirAt.x;
    a[8 * k + 1] = r * dirAt.y;
    a[8 * k + 2] = r * dirAt.z;
    a[8 * k + 3] = q.self;
    a[8 * k + 4] = q.baseline;
    a[8 * k + 5] = n.x;
    a[8 * k + 6] = n.y;
    a[8 * k + 7] = n.z;
    this.normalSurface[k] = -1;
    return (this.slot = k);
  }

  /** Where the line of `ray` meets the sea's surface, or Infinity. */
  private castSea(sea: Sea, radius: number, q: SupportQuery): number {
    const r = Math.sqrt(ray.x * ray.x + ray.y * ray.y + ray.z * ray.z);
    if (r - radius - sea.level - sea.crest > q.reach) return Infinity;
    const ut = this.ut + q.sub * SUB;
    let t = 0;
    let step = 0;
    for (let k = 0; k < LOOKS; k++) {
      const x = ray.x + t * rayDir.x;
      const y = ray.y + t * rayDir.y;
      const z = ray.z + t * rayDir.z;
      const l = Math.sqrt(x * x + y * y + z * z);
      dirAt.x = x / l;
      dirAt.y = y / l;
      dirAt.z = z / l;
      const facing = rayDir.x * dirAt.x + rayDir.y * dirAt.y + rayDir.z * dirAt.z;
      if (facing > -GRAZE) return Infinity;
      step = (l - radius - sea.height(dirAt, ut)) / -facing;
      t += step;
      if (Math.abs(step) * Math.sqrt(Math.max(0, 1 - facing * facing)) < ASIDE) break;
    }
    return t <= q.reach ? t : Infinity;
  }

  // ------------------------------------------------------------------------------------------- what is near a person

  gather(ref: FrameRef, centre: Vec3, half: Vec3, sub: number, out: NearPiece[]): number {
    const me = this.frames.at(ref, sub);
    if (me === null) return 0;
    const reach = v3.len(half);
    let n = 0;
    for (const r of this.stands) {
      const { stand } = r;
      const home = stand.placed.findIndex((x) => sameRef(x.frame, ref));
      const f = r.still.length > 0 ? stand.at(sub) : null;
      if (f !== null) {
        // Of one's own ship the pieces are where they are drawn, to the last bit: nothing is taken through the island's axes.
        const own = home >= 0 && stand.placed[home]!.at === undefined ? stand.placed[home]! : null;
        const q = own ? quat.conj(own.q) : quat.mul(quat.conj(me.r), f.r);
        const o = own ? quat.rotate(q, v3.neg(own.p)) : quat.rotateInv(me.r, v3.sub(f.o, me.o));
        const c = quat.rotateInv(q, v3.sub(centre, o));
        if (v3.len(c) <= reach + r.radius) {
          const near = this.boxThere(q, half);
          const found = treeOverlap(r.tree, c.x, c.y, c.z, near.x, near.y, near.z, this.met);
          const flow = own ? null : passing(me, f);
          for (let k = 0; k < found; k++) {
            const i = r.still[this.met[k]!]!;
            const x = stand.placed[i]!;
            n = this.gatherGroup(x, quat.mul(q, x.q), v3.add(o, quat.rotate(q, x.p)), centre, half, flow, out, n);
          }
        }
      }
      for (const i of r.moving) {
        const x = stand.placed[i]!;
        const own = i === home;
        const g = own ? me : x.at!(sub);
        if (g === null || v3.dist(g.o, me.o) > reach + v3.len(centre) + r.reach[i]!) continue;
        n = this.gatherGroup(x, own ? quat.identity() : quat.mul(quat.conj(me.r), g.r), own ? v3.zero() : quat.rotateInv(me.r, v3.sub(g.o, me.o)), centre, half, own ? null : passing(me, g), out, n);
      }
    }
    return n;
  }

  /** Half sizes, in the axes of a thing turned by `q` (left in `matrix`), of the box about a box of these half sizes. */
  private boxThere(q: Quat, half: Vec3): Vec3 {
    const R = matrixOf(q, this.matrix);
    return {
      x: Math.abs(R[0]!) * half.x + Math.abs(R[3]!) * half.y + Math.abs(R[6]!) * half.z,
      y: Math.abs(R[1]!) * half.x + Math.abs(R[4]!) * half.y + Math.abs(R[7]!) * half.z,
      z: Math.abs(R[2]!) * half.x + Math.abs(R[5]!) * half.y + Math.abs(R[8]!) * half.z,
    };
  }

  /** The pieces of one group that meet the box, in the asker's axes. */
  private gatherGroup(x: Placed, q: Quat, o: Vec3, centre: Vec3, half: Vec3, flow: { v: Vec3; w: Vec3 } | null, out: NearPiece[], n: number): number {
    const g = x.group;
    const c = quat.rotateInv(q, v3.sub(centre, o));
    const near = this.boxThere(q, half);
    const count = treeOverlap(g.tree, c.x, c.y, c.z, near.x, near.y, near.z, this.found);
    const b = this.bounds;
    for (let k = 0; k < count; k++) {
      const i = this.found[k]!;
      if (g.hullOnly[i] === 1) continue;
      const slot = (out[n] ??= { piece: newPiece(), frame: x.frame, surface: 0, v: v3.zero(), w: v3.zero() });
      const piece: Piece = transformPiece(g.pieces[i]!, this.matrix, o.x, o.y, o.z, slot.piece);
      pieceBox(piece, b);
      if (b[0]! > centre.x + half.x || b[3]! < centre.x - half.x || b[1]! > centre.y + half.y || b[4]! < centre.y - half.y || b[2]! > centre.z + half.z || b[5]! < centre.z - half.z) continue;
      slot.frame = x.frame;
      slot.surface = g.surface[i]!;
      v3.copyTo(slot.v, flow?.v ?? NOTHING);
      v3.copyTo(slot.w, flow?.w ?? NOTHING);
      n++;
    }
    return n;
  }

  /**
   * The plane of the ground under a point: `z` is where the frame's own upright (its third axis) through the point meets it, so for
   * any x on it n . (x - at) = n.z (z - at.z), however the frame stands. In a frame whose upright runs along the ground `z` is far
   * away and the plane is right all the same.
   */
  ground(ref: FrameRef, at: Vec3, sub: number, out: GroundHit): boolean {
    const g = this.ground_;
    if (g === null) return false;
    const own = ref.kind === 'body' && ref.body === g.frame.body;
    const me = own ? null : this.frames.at(ref, sub);
    const body = own ? null : this.bodyAt(sub);
    if (!own && (me === null || body === null)) return false;
    const p = own ? at : quat.rotateInv(body!.r, v3.add(v3.sub(me!.o, body!.o), quat.rotate(me!.r, at)));
    const r = v3.len(p);
    if (r - g.radius - g.top > GROUND_IN_SIGHT) return false;
    const dir = v3.scale(p, 1 / r);
    const height = g.height(dir);
    const n = g.normal(dir, SOLE);
    const above = (r - g.radius - height) * v3.dot(n, dir);
    out.n = own ? v3.clone(n) : quat.rotateInv(me!.r, quat.rotate(body!.r, n));
    if (Math.abs(out.n.z) < LEVEL) out.n.z = out.n.z < 0 ? -LEVEL : LEVEL;
    out.z = at.z - above / out.n.z;
    out.surface = g.surface(dir);
    out.water = g.sea === null || height >= g.sea.level + g.sea.crest ? 0 : Math.max(0, g.sea.height(dir, this.ut + sub * SUB) - height);
    return true;
  }

  // -------------------------------------------------------------------------------------------- devices and loads

  devices(type: string, at: Vec3, reach: number, sub: number, out: DeviceHit[]): number {
    let n = 0;
    for (const { stand } of this.stands) {
      if (!stand.devices?.some((d) => d.type === type)) continue;
      const f = stand.at(sub);
      if (f !== null) n = findDevices(stand.devices, f, stand.carrier, this.taken, type, at, reach, out, n);
    }
    return n;
  }

  react(carrier: number, at: Vec3, force: Vec3): void {
    if (carrier < 0) return;
    for (const { stand } of this.stands) {
      if (stand.carrier !== carrier) continue;
      const l = stand.load;
      const f = stand.at(this.last);
      if (l === undefined || f === null || this.rider * this.heavyRatio < (stand.nominalMass ?? Infinity)) return;
      const x = at.x - f.o.x;
      const y = at.y - f.o.y;
      const z = at.z - f.o.z;
      l[0]! += force.x;
      l[1]! += force.y;
      l[2]! += force.z;
      l[3]! += y * force.z - z * force.y;
      l[4]! += z * force.x - x * force.z;
      l[5]! += x * force.y - y * force.x;
      return;
    }
  }
}

const NOTHING: Vec3 = v3.zero();
/** An upright this near to lying in the ground's plane is taken as leaning this much. */
const LEVEL = 1e-9;

/** The line of a query in the axes of a frame, into `local` and `localDir`; false when it passes beyond `radius` of its origin. */
function toFrame(f: FrameState, q: SupportQuery, radius: number): boolean {
  const x = q.from.x - f.o.x;
  const y = q.from.y - f.o.y;
  const z = q.from.z - f.o.z;
  const along = -(x * q.dir.x + y * q.dir.y + z * q.dir.z);
  if (Math.abs(along) > q.reach + radius || x * x + y * y + z * z - along * along > radius * radius) return false;
  unturn(f.r, x, y, z, local);
  unturn(f.r, q.dir.x, q.dir.y, q.dir.z, localDir);
  return true;
}

/** Brings the origins of the slow groups up to the tick under way; false: not all of them are anywhere. */
function originsOf(stand: Stand, origins: Origins): boolean {
  const from = stand.at(0);
  if (from === null) return false;
  if (origins.from === from) return true;
  for (let k = 0; k < origins.moving.length; k++) {
    const group = stand.placed[origins.moving[k]!]!;
    if (group.slow !== true) continue;
    const f = group.at!(0);
    if (f === null) return false;
    unturn(from.r, f.o.x - from.o.x, f.o.y - from.o.y, f.o.z - from.o.z, local);
    origins.at[3 * k] = local.x;
    origins.at[3 * k + 1] = local.y;
    origins.at[3 * k + 2] = local.z;
  }
  origins.from = from;
  return true;
}

/** How a rigid thing moves for somebody who rides `me`: velocity at the asker's origin and turning, in the asker's axes. */
function passing(me: FrameState, f: FrameState): { v: Vec3; w: Vec3 } {
  const w = quat.rotate(f.r, f.w);
  const v = v3.sub(v3.add(f.v, v3.cross(w, v3.sub(me.o, f.o))), me.v);
  return { v: quat.rotateInv(me.r, v), w: v3.sub(quat.rotateInv(me.r, w), me.w) };
}
