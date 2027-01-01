/**
 * WHAT STANDS KEEPS ITS INSTANCES ON THE CARD. A town is thousands of pieces that stand still on sixty houses. Placed, culled and written
 * anew in every frame they cost the page's thread more than all the rest of the renderer. Here a thing is a `Stand`: its pieces keep their
 * places in the axes of the thing, and what is drawn of it is listed once and again only when the caller says so. A frame sends one
 * place a thing and, for each pass, the numbers of the pieces that pass takes; the vertex shader puts the two together (`placedNow`).
 *
 * A pass looks at a thing first and at its pieces only where the thing lies across an edge of it.
 */
import type { FrameContext, ShadowCascadeView } from '@/core/contracts/render';
import type { Mat4 } from '@/core/math';
import { frustumTangents, lensShiftOf } from '../frame/math';
import { heldInTurn } from '../shadows/cascadeMath';
import { createBufferChecked } from '../util/gpu';
import { INSTANCE_FLOATS, INSTANCE_PLACE, PLACE_FLOATS, type InstanceLook, type ModelHandle } from './meshSystem';

/** What a piece is drawn for: the camera, the fine shadow maps, the coarse ones. */
export const SEEN = 0;
export const FINE = 1;
export const COARSE = 2;
export type Layer = typeof SEEN | typeof FINE | typeof COARSE;

/** How a piece looks; what of an instance goes by the frame is said elsewhere (`Stand.draw`, `Stand.show`). */
export type PieceLook = Pick<InstanceLook, 'temperature' | 'soot' | 'frost' | 'emissiveScale' | 'sky' | 'tint'>;

/** A thing whose pieces keep their places in it. */
export interface Stand {
  /** It was not shown for so long that its room was given away: whoever wants it again makes another. */
  readonly gone: boolean;
  /** Nothing is drawn of it until it is listed anew (`draw`). */
  clear(): void;
  /** Where its `i`th piece stands in it, now and in the picture before (3x4, row by row), and how it looks (null: nobody sees it, it only casts). */
  put(i: number, rows: Float64Array, before: Float64Array, look: PieceLook | null): void;
  /**
   * The `i`th piece, which has been put, is drawn as this model of one level; `scale`: the largest in its rows; `fade`: its coverage, 1 =
   * solid; `moved`: how far it goes on the thing in a picture, m: no shadow map that is taken in turn holds it while that would show.
   */
  draw(layer: Layer, model: ModelHandle, i: number, scale: number, fade: number, moved: number): void;
  /**
   * It is in this frame, or its shadow is: its place relative to the eye, now and in the frame before relative to the eye of then.
   * `moved`: how far it comes over the body in a frame, m; 0 for what is fixed to it, Infinity when nobody knows.
   */
  show(rows: Float64Array, before: Float64Array, moved: number): void;
}

/** Everything that stands, in one batch. */
export interface StandBatch {
  /** Start a new frame: nothing is shown. Call in `prepare`. */
  begin(frame: FrameContext): void;
  stand(): Stand;
  /** Write what has changed, and the places. Call once after the last `show`, still in `prepare`. */
  finish(): void;
  drawGBuffer(pass: GPURenderPassEncoder): void;
  drawShadow(pass: GPURenderPassEncoder, cascade: ShadowCascadeView, layer: typeof FINE | typeof COARSE): void;
  drawSpotShadow(pass: GPURenderPassEncoder, viewProj: Mat4, frameIndex: number): void;
  /** Of the last frame. */
  readonly stats: { triangles: number; shadowTriangles: number };
  destroy(): void;
}

/** A model as the draws take it. */
interface Model extends ModelHandle {
  destroyed: boolean;
  texturesSeen: unknown;
}

export interface StandDeps<M extends Model> {
  device: GPUDevice;
  label: string;
  reportError(m: string): void;
  /** Changes when something else a bind group holds does. */
  version(): number;
  group(label: string, instances: GPUBuffer, places: GPUBuffer, drawn: GPUBuffer): GPUBindGroup;
  /** The draws of one pass with this bind group, model by model. */
  seen(pass: GPURenderPassEncoder, group: GPUBindGroup): (model: M, first: number, n: number) => void;
  casters(pass: GPURenderPassEncoder, group: GPUBindGroup): (model: M, first: number, n: number) => void;
}

/** A thing that was in no picture for so many gives its room to others. */
const KEPT_UNSEEN = 600;
/** Numbers of an entry of a list: the instance, its fade (`MeshDrawn`). */
const DRAWN = 2;

/** What the pass at hand takes of one model, and where that lies in its list. */
interface Take<M> {
  model: M;
  pass: number;
  /** Its place among the models of the pass. */
  at: number;
  first: number;
  n: number;
}

/** The pieces of a thing that are drawn in one layer. */
class Pieces<M> {
  n = 0;
  takes: Take<M>[] = [];
  numbers = new Uint32Array(8);
  fades = new Float32Array(8);
  moved = new Float32Array(8);
  /** Bounding sphere of each in the axes of the thing, and the least radius of all. */
  spheres = new Float64Array(32);
  least = Infinity;
  /** One of them moves on the thing. */
  stirs = false;

  clear(): void {
    this.n = this.takes.length = 0;
    this.least = Infinity;
    this.stirs = false;
  }

  add(take: Take<M>, piece: number, fade: number, moved: number, x: number, y: number, z: number, r: number): void {
    const i = this.n++;
    if (i === this.numbers.length) {
      const grown = <T extends Uint32Array | Float32Array | Float64Array>(a: T): T => {
        const b = new (a.constructor as new (n: number) => T)(a.length * 2);
        b.set(a);
        return b;
      };
      this.numbers = grown(this.numbers);
      this.fades = grown(this.fades);
      this.moved = grown(this.moved);
      this.spheres = grown(this.spheres);
    }
    this.takes.push(take);
    this.numbers[i] = piece;
    this.fades[i] = fade;
    this.moved[i] = moved;
    const { spheres } = this;
    spheres[4 * i] = x;
    spheres[4 * i + 1] = y;
    spheres[4 * i + 2] = z;
    spheres[4 * i + 3] = r;
    if (r < this.least) this.least = r;
    if (moved > 0) this.stirs = true;
  }
}

export function createStandBatch<M extends Model>(deps: StandDeps<M>): StandBatch {
  const { device, label } = deps;

  class Thing implements Stand {
    gone = false;
    /** Its room among the instances, and its place. */
    first = 0;
    room = 0;
    place = 0;
    /** What of its pieces is to be written. */
    from = Infinity;
    to = 0;
    readonly layers = [new Pieces<M>(), new Pieces<M>(), new Pieces<M>()] as const;
    /** The sphere round all that is listed, in its own axes: the middle of the first piece, and as far as any reaches. */
    listed = false;
    readonly at = new Float64Array(3);
    radius = 0;
    shownAt = frameIndex;
    readonly rows = new Float64Array(12);
    moved = 0;

    clear(): void {
      this.listed = false;
      this.radius = 0;
      for (const pieces of this.layers) pieces.clear();
    }

    put(i: number, rows: Float64Array, before: Float64Array, look: PieceLook | null): void {
      if (i >= this.room) giveRoom(this, i + 1);
      const o = (this.first + i) * INSTANCE_FLOATS;
      const d = instances;
      let same = true;
      for (let k = 0; k < 12; k++) {
        const now = Math.fround(rows[k]!);
        const then = Math.fround(before[k]!);
        if (d[o + k] === now && d[o + 12 + k] === then) continue;
        d[o + k] = now;
        d[o + 12 + k] = then;
        same = false;
      }
      looks[INSTANCE_PLACE] = this.place;
      if (look) {
        looks[24] = look.temperature ?? 0;
        looks[25] = look.soot ?? 0;
        looks[26] = look.frost ?? 0;
        looks[30] = look.emissiveScale ?? 1;
        looks[31] = look.sky ?? 1;
        for (let k = 0; k < 4; k++) looks[32 + k] = look.tint ? look.tint[k]! : k < 3 ? 1 : 0;
      }
      for (let k = 24; k < INSTANCE_FLOATS; k++) {
        if (d[o + k] === looks[k] || (!look && k !== INSTANCE_PLACE)) continue;
        d[o + k] = looks[k]!;
        same = false;
      }
      if (same) return;
      this.from = Math.min(this.from, i);
      this.to = Math.max(this.to, i + 1);
    }

    draw(layer: Layer, handle: ModelHandle, i: number, scale: number, fade: number, moved: number): void {
      const model = handle as M;
      // In the scene from now on: its textures are asked for (once).
      if (!model.texturesSeen) void model.requestTextures();
      let take = takes.get(model);
      if (!take) takes.set(model, (take = { model, pass: -1, at: 0, first: 0, n: 0 }));
      const o = (this.first + i) * INSTANCE_FLOATS;
      const d = instances;
      const [cx, cy, cz] = model.boundsCenter;
      const x = d[o]! * cx + d[o + 1]! * cy + d[o + 2]! * cz + d[o + 3]!;
      const y = d[o + 4]! * cx + d[o + 5]! * cy + d[o + 6]! * cz + d[o + 7]!;
      const z = d[o + 8]! * cx + d[o + 9]! * cy + d[o + 10]! * cz + d[o + 11]!;
      const r = model.boundsRadius * scale;
      this.layers[layer].add(take, i, fade, moved, x, y, z, r);
      const { at } = this;
      if (!this.listed) {
        this.listed = true;
        at[0] = x;
        at[1] = y;
        at[2] = z;
      }
      this.radius = Math.max(this.radius, Math.hypot(x - at[0]!, y - at[1]!, z - at[2]!) + r);
    }

    show(rows: Float64Array, before: Float64Array, moved: number): void {
      this.rows.set(rows);
      places.set(rows, this.place * PLACE_FLOATS);
      places.set(before, this.place * PLACE_FLOATS + 12);
      this.moved = moved;
      if (this.shownAt !== frameIndex || !shown.includes(this)) shown.push(this);
      this.shownAt = frameIndex;
    }
  }

  // ---- what is kept: the instances of every thing, and a place for each (place 0 is nobody's)
  let things: Thing[] = [];
  let shown: Thing[] = [];
  const takes = new Map<M, Take<M>>();
  let frameIndex = 0;
  let frame: FrameContext | null = null;
  let instances = new Float32Array(INSTANCE_FLOATS * 256);
  /** How the piece at hand looks, as its instance says it. */
  const looks = new Float32Array(INSTANCE_FLOATS);
  /** Instances given out, from the first on. */
  let taken = 0;
  let places = new Float32Array(PLACE_FLOATS * 64);
  const freePlaces: number[] = [];
  let placesTaken = 1;
  let instanceBuffer: GPUBuffer | null = null;
  let placeBuffer: GPUBuffer | null = null;
  /** How many numbers each has room for. */
  let instanceRoom = 0;
  let placeRoom = 0;
  /** Changes with either of the two, for the bind groups. */
  let buffers = 0;

  const grown = (a: Float32Array<ArrayBuffer>, atLeast: number): Float32Array<ArrayBuffer> => {
    const b = new Float32Array(Math.max(atLeast, a.length * 2));
    b.set(a);
    return b;
  };
  /** Room for `n` pieces of a thing, its own where it lies last; the others close up when half of what is taken is nobody's. */
  const giveRoom = (thing: Thing, n: number): void => {
    const room = Math.max(8, n, Math.ceil(thing.room * 1.5));
    const own = instances.slice(thing.first * INSTANCE_FLOATS, (thing.first + thing.room) * INSTANCE_FLOATS);
    thing.room = 0;
    const lived = things.reduce((sum, t) => sum + t.room, 0);
    if ((taken + room) * INSTANCE_FLOATS > instances.length && lived < taken / 2) {
      let next = 0;
      for (const t of things.filter((x) => x.room > 0).sort((a, b) => a.first - b.first)) {
        instances.copyWithin(next * INSTANCE_FLOATS, t.first * INSTANCE_FLOATS, (t.first + t.room) * INSTANCE_FLOATS);
        t.first = next;
        t.from = 0;
        t.to = t.room;
        next += t.room;
      }
      taken = next;
    }
    if ((taken + room) * INSTANCE_FLOATS > instances.length) instances = grown(instances, (taken + room) * INSTANCE_FLOATS);
    thing.first = taken;
    thing.room = room;
    taken += room;
    instances.set(own, thing.first * INSTANCE_FLOATS);
    instances.fill(0, thing.first * INSTANCE_FLOATS + own.length, taken * INSTANCE_FLOATS);
    if (own.length > 0) {
      thing.from = 0;
      thing.to = Math.max(thing.to, own.length / INSTANCE_FLOATS);
    }
  };
  const kept = (what: string, data: Float32Array<ArrayBuffer>): GPUBuffer => {
    buffers++;
    return createBufferChecked(device, { label: `mesh.${what}.${label}`, size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }, deps.reportError);
  };

  // ---- the lists of the passes of a frame, each in a buffer of its own: all are written before any of them is drawn from
  interface List {
    buffer: GPUBuffer;
    room: number;
    group: GPUBindGroup;
    made: string;
  }
  const lists: List[] = [];
  let passes = 0;
  let numbers = new Uint32Array(DRAWN * 1024);
  let fades = new Float32Array(numbers.buffer);
  /** What a pass takes, in the order of the things: the instance, its fade, and which of the models it is. */
  let found = { numbers: new Uint32Array(1024), fades: new Float32Array(1024), models: new Uint32Array(1024) };
  /** Counts the passes of all frames. */
  let pass = 0;

  // ---- a pass: its planes (a sphere is out of one, in all, or across some), and what it takes
  const planes = new Float64Array(24);
  let planeCount = 0;
  const plane = (x: number, y: number, z: number, w: number): void => {
    const l = Math.hypot(x, y, z) || 1;
    planes.set([x / l, y / l, z / l, w / l], 4 * planeCount++);
  };
  const clipRow = (m: ArrayLike<number>, i: number): [number, number, number, number] => [m[i]!, m[4 + i]!, m[8 + i]!, m[12 + i]!];

  /** What the pass at hand takes, model by model. */
  const taking: Take<M>[] = [];

  /** Lists all of `layers` that stands in the planes: `taking` says where each model's lie. Null: nothing does. */
  const collect = (layers: readonly Layer[], leastRadius: number, holds: (moved: number) => boolean): GPUBindGroup | null => {
    taking.length = 0;
    pass++;
    let n = 0;
    for (const thing of shown) {
      if (!thing.listed || thing.radius < leastRadius) continue;
      const { rows: P, at, first } = thing;
      const x = P[0]! * at[0]! + P[1]! * at[1]! + P[2]! * at[2]! + P[3]!;
      const y = P[4]! * at[0]! + P[5]! * at[1]! + P[6]! * at[2]! + P[7]!;
      const z = P[8]! * at[0]! + P[9]! * at[1]! + P[10]! * at[2]! + P[11]!;
      let across = false;
      let out = false;
      for (let i = 0; i < planeCount && !out; i++) {
        const d = planes[4 * i]! * x + planes[4 * i + 1]! * y + planes[4 * i + 2]! * z + planes[4 * i + 3]!;
        out = d < -thing.radius;
        across ||= d < thing.radius;
      }
      if (out || !holds(thing.moved)) continue;
      for (const layer of layers) {
        const { n: count, takes: models, numbers: pieces, fades: covers, moved, spheres, least, stirs } = thing.layers[layer];
        if (n + count > found.numbers.length) {
          const room = Math.max(n + count, 2 * found.numbers.length);
          const more = { numbers: new Uint32Array(room), fades: new Float32Array(room), models: new Uint32Array(room) };
          more.numbers.set(found.numbers);
          more.fades.set(found.fades);
          more.models.set(found.models);
          found = more;
        }
        const whole = !across && !stirs && least >= leastRadius;
        for (let k = 0; k < count; k++) {
          if (!whole) {
            const r = spheres[4 * k + 3]!;
            if (r < leastRadius || (stirs && !holds(Math.max(thing.moved, moved[k]!)))) continue;
            const x0 = spheres[4 * k]!;
            const y0 = spheres[4 * k + 1]!;
            const z0 = spheres[4 * k + 2]!;
            const x = P[0]! * x0 + P[1]! * y0 + P[2]! * z0 + P[3]!;
            const y = P[4]! * x0 + P[5]! * y0 + P[6]! * z0 + P[7]!;
            const z = P[8]! * x0 + P[9]! * y0 + P[10]! * z0 + P[11]!;
            let out = false;
            for (let i = 0; i < planeCount && !out; i++) out = planes[4 * i]! * x + planes[4 * i + 1]! * y + planes[4 * i + 2]! * z + planes[4 * i + 3]! < -r;
            if (out) continue;
          }
          const take = models[k]!;
          if (take.model.destroyed) continue;
          if (take.pass !== pass) {
            take.pass = pass;
            take.at = taking.length;
            take.n = 0;
            taking.push(take);
          }
          take.n++;
          found.numbers[n] = first + pieces[k]!;
          found.fades[n] = covers[k]!;
          found.models[n] = take.at;
          n++;
        }
      }
    }
    if (numbers.length < DRAWN * n) {
      numbers = new Uint32Array(DRAWN * found.numbers.length);
      fades = new Float32Array(numbers.buffer);
    }
    let next = 0;
    for (const take of taking) {
      take.first = next;
      next += take.n;
      take.n = 0;
    }
    for (let k = 0; k < n; k++) {
      const take = taking[found.models[k]!]!;
      const to = DRAWN * (take.first + take.n++);
      numbers[to] = found.numbers[k]!;
      fades[to + 1] = found.fades[k]!;
    }
    if (n === 0) return null;
    const at = passes++;
    const made = `${buffers}/${deps.version()}`;
    let list = lists[at];
    if (!list || list.room < n) {
      list?.buffer.destroy();
      const room = Math.max(256, 2 ** Math.ceil(Math.log2(n)));
      const buffer = createBufferChecked(device, { label: `mesh.drawn.${label}`, size: room * DRAWN * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }, deps.reportError);
      lists[at] = list = { buffer, room, group: deps.group(label, instanceBuffer!, placeBuffer!, buffer), made };
    } else if (list.made !== made) {
      list.group = deps.group(label, instanceBuffer!, placeBuffer!, list.buffer);
      list.made = made;
    }
    device.queue.writeBuffer(list.buffer, 0, numbers, 0, DRAWN * n);
    return list.group;
  };

  const stats = { triangles: 0, shadowTriangles: 0 };
  const castInto = (pass: GPURenderPassEncoder, layers: readonly Layer[], leastRadius: number, holds: (moved: number) => boolean): void => {
    const group = collect(layers, leastRadius, holds);
    if (!group) return;
    const draw = deps.casters(pass, group);
    for (const { model, first, n } of taking) {
      // (An empty level is a model's way of saying "nothing from this far".)
      if (model.triangles[0] === 0) continue;
      draw(model, first, n);
      stats.shadowTriangles += model.triangles[0]! * n;
    }
  };

  return {
    stats,
    begin(f) {
      frame = f;
      frameIndex = f.frameIndex;
      shown = [];
      passes = 0;
      stats.shadowTriangles = 0;
      for (const model of takes.keys()) if (model.destroyed) takes.delete(model);
      if (!things.some((t) => frameIndex - t.shownAt > KEPT_UNSEEN)) return;
      things = things.filter((t) => {
        if (frameIndex - t.shownAt <= KEPT_UNSEEN) return true;
        t.gone = true;
        freePlaces.push(t.place);
        return false;
      });
    },

    stand() {
      const thing = new Thing();
      thing.place = freePlaces.pop() ?? placesTaken++;
      if (placesTaken * PLACE_FLOATS > places.length) places = grown(places, placesTaken * PLACE_FLOATS);
      things.push(thing);
      return thing;
    },

    finish() {
      if (shown.length === 0) return;
      if (!instanceBuffer || instanceRoom < instances.length) {
        instanceBuffer?.destroy();
        instanceBuffer = kept('stands', instances);
        instanceRoom = instances.length;
        for (const t of things) {
          t.from = 0;
          t.to = t.room;
        }
      }
      if (!placeBuffer || placeRoom < places.length) {
        placeBuffer?.destroy();
        placeBuffer = kept('places', places);
        placeRoom = places.length;
      }
      for (const t of things) {
        if (t.from >= t.to) continue;
        device.queue.writeBuffer(instanceBuffer, (t.first + t.from) * INSTANCE_FLOATS * 4, instances, (t.first + t.from) * INSTANCE_FLOATS, (t.to - t.from) * INSTANCE_FLOATS);
        t.from = Infinity;
        t.to = 0;
      }
      device.queue.writeBuffer(placeBuffer, 0, places, 0, placesTaken * PLACE_FLOATS);
    },

    drawGBuffer(pass) {
      stats.triangles = 0;
      if (shown.length === 0) return;
      const { view: m, projUnjittered, camera } = frame!;
      const side = frustumTangents(1 / projUnjittered[0]!, 1 / projUnjittered[5]!, lensShiftOf(camera));
      const [X, Y, Z] = [clipRow(m, 0), clipRow(m, 1), clipRow(m, 2)];
      planeCount = 0;
      for (const [row, tangent, sign] of [[X, side.right, -1], [X, side.left, 1], [Y, side.top, -1], [Y, side.bottom, 1]] as const) plane(-Z[0] * tangent + sign * row[0], -Z[1] * tangent + sign * row[1], -Z[2] * tangent + sign * row[2], 0);
      plane(-Z[0], -Z[1], -Z[2], 0);
      const group = collect([SEEN], 0, () => true);
      if (!group) return;
      const draw = deps.seen(pass, group);
      for (const { model, first, n } of taking) {
        draw(model, first, n);
        stats.triangles += model.triangles[0]! * n;
      }
    },

    drawShadow(pass, cascade, layer) {
      if (shown.length === 0) return;
      const m = cascade.viewProj;
      planeCount = 0;
      for (const i of [0, 1]) {
        const [x, y, z, w] = clipRow(m, i);
        plane(x, y, z, 1 + w);
        plane(-x, -y, -z, 1 - w);
      }
      castInto(pass, [layer], 0.5 * cascade.texelSize, (moved) => cascade.everyFrame || heldInTurn(moved, cascade.texelSize));
    },

    drawSpotShadow(pass, viewProj, index) {
      // Only what was shown in this frame (a feature that was switched off has the last frame's).
      if (shown.length === 0 || frame?.frameIndex !== index) return;
      planeCount = 0;
      const [X, Y, Z, W] = [clipRow(viewProj, 0), clipRow(viewProj, 1), clipRow(viewProj, 2), clipRow(viewProj, 3)];
      for (const [row, sign] of [[X, 1], [X, -1], [Y, 1], [Y, -1], [Z, -1]] as const) plane(W[0] + sign * row[0], W[1] + sign * row[1], W[2] + sign * row[2], W[3] + sign * row[3]);
      plane(Z[0], Z[1], Z[2], Z[3]);
      castInto(pass, [FINE, COARSE], 0, () => true);
    },

    destroy() {
      instanceBuffer?.destroy();
      placeBuffer?.destroy();
      for (const { buffer } of lists) buffer.destroy();
      instanceBuffer = placeBuffer = null;
      lists.length = 0;
      things = [];
      shown = [];
    },
  };
}
