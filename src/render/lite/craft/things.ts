/**
 * Craft and structures as a phone draws them. Of what is in the picture (shared/placeThings.ts) each thing is ONE mesh, put together
 * from its parts at the level each needs (assembly.ts), and another, coarser one for its shadow; all things alike share them. A
 * part that moves is left out of the mesh and drawn by itself until it stands again; a hot wall and a lit lamp are drawn with
 * numbers of their own. Something small, or one too many, is drawn from a look of all of it in one piece. Where the memory has no
 * room for a mesh the thing is put together from its coarsest looks; it is never left out.
 */
import type { FrameContext } from '@/core/contracts/render';
import type { Quat, QuatTuple } from '@/core/math/quat';
import type { Vec3, Vec3Tuple } from '@/core/math/vec3';
import type { PbrMaterialDef } from '@/core/contracts/render';
import type { FormDef } from '@/core/contracts/form';
import type { Level, MeshMaterial } from '@/core/packs';
import { instanceRows } from '../../core/mesh/instanceRows';
import type { LookMesh, LookPiece, LookStore } from '../../shared/looks';
import { centreOf, ThingPlacer, type PartOfThing, type PlaceLimits, type Placing, type Thing } from '../../shared/placeThings';
import { hasPane, seenOutside } from '../../shared/rooms';
import { assemble, type Assembled, type AssemblyItem } from '../assembly';
import { HIDDEN, type LiteRooms } from '../rooms';
import { GLOWS_FROM, type LiteBatch, type LiteLook, type LiteMeshes, type LiteModel, type Span } from '../meshes';
import type { FarPiece, GeneratedLooks } from './generated';

/** A posed piece of a part. */
export interface Posed {
  joint: string;
  /** Piece -> part, 3x4 row by row, and the largest scale in it. */
  rows: Float64Array;
  scale: number;
  /** Heat of its own, K; `cold`: it never glows, whatever the part does. */
  temperature: number;
  cold: boolean;
  fade: number;
  /** Times the light its materials give; null: as they are. */
  emissive: number | null;
  /** Where it takes other wear than its part. */
  soot: number | null;
  frost: number | null;
  casts: boolean;
  /** Not drawn, only its shadow is: it stands in for what is too thin for the shadow map. */
  standIn: boolean;
}

export interface DrawnPart extends PartOfThing {
  key: string;
  p: Vec3;
  q: Quat;
  /** Null: its pieces stand as its look has them. */
  posed: readonly Posed[] | null;
  /** It is a piece of its look (a petal of a fairing): a level that shows the look as it stands at rest is not it. */
  broken: boolean;
  /** Changes whenever the part does not look or stand as before; when it last did. */
  version: number;
  changedAt: number;
  temperature: number;
  soot: number;
  frost: number;
  /** Its form, where it has rooms, and its name among the parts with rooms. */
  form: FormDef | null;
  room: string;
}

export interface DrawnThing extends Thing {
  parts: DrawnPart[];
  tint: readonly [number, number, number, number] | null;
  /** Whose ground its stone is of: what `material` is asked with. */
  ground: string;
  fade: number;
  /** The eye is in it: its panes are the cabin's to draw. */
  inside: boolean;
}

export interface ThingStats {
  things: number;
  /** Things whose looks are not in: they are not drawn yet. */
  waiting: number;
  /** Meshes put together in the frame, and things drawn in one piece. */
  assembled: number;
  whole: number;
  /** Parts drawn by themselves because they move or have just moved. */
  moving: number;
  /** Parts drawn, in a mesh or by themselves, of the things that are not drawn in one piece. */
  parts: number;
  triangles: number;
  shadowTriangles: number;
}

/** A part that has stood this long belongs to the mesh again, s. */
const SETTLED = 1.5;
/** Seconds between two meshes of one thing, and for one to go over into the next. */
const REBUILD_EVERY = 0.4;
const FADE_SECONDS = 0.25;
/** Milliseconds of a frame for putting meshes together: the rest waits a frame. */
const BUILD_MS = 4;
/** And for things that are not in the picture before: a stage that parts from its craft has to be there at once. */
const FIRST_BUILD_MS = 12;
/** Wear may be this far off before the mesh is made anew. */
const WEAR_SLACK = 0.1;
/** Frames a mesh that nothing draws is kept. */
const KEPT_FRAMES = 240;
/** Steps in a metre by which things are told apart from afar: houses whose legs reach a hand deeper into the ground share a far look. */
const FAR_STEPS = 5;
/** Rooms are drawn from this near, m: further off nothing of them is seen through a pane. */
const ROOM_REACH = 40;
/** Whether the rooms of a thing are drawn. */
export const roomsShow = ({ origin: { x, y, z }, radius }: Pick<Thing, 'origin' | 'radius'>): boolean => Math.sqrt(x * x + y * y + z * z) - radius < ROOM_REACH;
/** A lamp shines from this share of its light on. */
const LIT = 0.02;

const IDENTITY = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
const AT_REST: Posed = { joint: '', rows: IDENTITY, scale: 1, temperature: 0, cold: false, fade: 1, emissive: null, soot: null, frost: null, casts: true, standIn: false };

/** How a piece is drawn: in the mesh; there with its lamps off; with the lamps that burn; by itself. */
type Kind = 'solid' | 'dark' | 'lit' | 'own';
const kindOf = (part: DrawnPart, x: Posed): Kind => {
  if (x.fade < 0.99 || (!x.cold && Math.max(part.temperature, x.temperature) > GLOWS_FROM)) return 'own';
  return x.emissive === null ? 'solid' : x.emissive > LIT ? 'lit' : 'dark';
};

/** Whether two poses of a part look the same, to a millimetre. */
function alike(a: readonly Posed[] | null, b: readonly Posed[] | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.length === b.length &&
    a.every((x, i) => {
      const y = b[i]!;
      return x.joint === y.joint && x.casts === y.casts && x.standIn === y.standIn && Math.abs(x.fade - y.fade) < 0.02 && Math.abs((x.soot ?? 0) - (y.soot ?? 0)) < WEAR_SLACK && Math.abs((x.frost ?? 0) - (y.frost ?? 0)) < WEAR_SLACK && x.rows.every((v, k) => Math.abs(v - y.rows[k]!) < (k % 4 === 3 ? 1e-3 : 1e-4));
    })
  );
}

/** Give a part the pose it has now. */
export function setPose(part: DrawnPart, posed: readonly Posed[] | null, now: number): void {
  const same = alike(part.posed, posed) && (posed === null || posed.every((x, i) => kindOf(part, x) === kindOf(part, part.posed![i]!)));
  part.posed = posed;
  if (!same) moved(part, now);
}

export function moved(part: DrawnPart, now: number): void {
  part.version++;
  part.changedAt = now;
}

export const posedAt = (joint: string, p: Readonly<Vec3Tuple> | null, q: Readonly<QuatTuple> | null, scale: Readonly<Vec3Tuple> | undefined): Pick<Posed, 'joint' | 'rows' | 'scale'> => {
  const rows = new Float64Array(12);
  const [sx, sy, sz] = scale ?? [1, 1, 1];
  instanceRows(rows, p ? { x: p[0], y: p[1], z: p[2] } : { x: 0, y: 0, z: 0 }, q ? { x: q[0], y: q[1], z: q[2], w: q[3] } : { x: 0, y: 0, z: 0, w: 1 }, sx, sy, sz);
  return { joint, rows, scale: scale ? Math.max(Math.abs(sx), Math.abs(sy), Math.abs(sz)) : 1 };
};

/** out = a b, both 3x4 row by row. */
function mul(out: Float64Array, a: Float64Array, b: Float64Array): Float64Array {
  for (let r = 0; r < 12; r += 4) {
    const [x, y, z, w] = [a[r]!, a[r + 1]!, a[r + 2]!, a[r + 3]!];
    for (let c = 0; c < 4; c++) out[r + c] = x * b[c]! + y * b[4 + c]! + z * b[8 + c]! + (c === 3 ? w : 0);
  }
  return out;
}

/** A piece of a part as it is posed. */
interface Item {
  part: number;
  mesh: LookMesh;
  piece: LookPiece;
  nth: number;
  pose: Posed;
  kind: Kind;
}

/** Indices of a mesh that are of one part and by one light: of a room, of a door, or neither. */
interface Stretch {
  part: number;
  zone: string | null;
  joint: string | null;
  /** It is the glass of a room's windows: there only while nothing of the room is drawn. */
  window: boolean;
  span: Span;
}

/** The mesh of a thing, and what is drawn beside it. */
interface Made {
  model: LiteModel | null;
  lit: LiteModel | null;
  caster: { model: LiteModel; stretches: Stretch[] } | null;
  stretches: Stretch[];
  own: Item[];
  /** Triangles of a frame it is drawn in, its shadow's among them; those of the model alone. */
  cost: number;
  bare: number;
  usedAt: number;
}

/** What a thing was put together from. */
interface Shown {
  /** Null: let go while the thing was drawn in one piece. */
  made: Made | null;
  /** Every part stands as in its look, and the middle of all of them. */
  atRest: boolean;
  middle: Vec3Tuple;
  parts: Map<string, { nth: number; version: number; mesh: string; soot: number; frost: number }>;
  soot: number;
  frost: number;
  inside: boolean;
  rooms: boolean;
}

interface State {
  shown: Shown | null;
  leaving: { made: Made; from: number } | null;
  builtAt: number;
  far: string | null;
  /** The memory had no room for a mesh of these looks, of so many bytes: until there is, the coarsest looks are taken. */
  refused: { of: string; bytes: number } | null;
  usedAt: number;
}

/** A thing of the frame: what it is to be drawn from, and what it costs as it is drawn now. */
interface Plan {
  t: DrawnThing;
  s: State;
  placing: Placing;
  rooms: boolean;
  meshes: (LookMesh | null)[];
  /** Parts that are not in the mesh as they are now. */
  live: boolean[];
  /** One that was too small to be in the mesh is large now: the eye has gone from afar to close by in one step. */
  leapt: boolean;
  cost: number;
}

export class ThingDrawer {
  readonly stats: ThingStats = { things: 0, waiting: 0, assembled: 0, whole: 0, moving: 0, parts: 0, triangles: 0, shadowTriangles: 0 };
  private readonly batch: LiteBatch;
  private readonly placer = new ThingPlacer();
  private readonly states = new Map<string, State>();
  private readonly made = new Map<string, Made>();
  private readonly pieces = new Map<string, { model: LiteModel; usedAt: number }>();
  private readonly tables = new Map<string, { lit: Uint8Array; dark: Uint8Array }>();
  private readonly rows = new Float64Array(12);
  private readonly thingRows = new Float64Array(12);
  private readonly partRows = new Float64Array(12);
  private readonly look: LiteLook = { bodyFixed: false, fade: 1 };
  private frame = 0;
  private now = 0;
  private stale = 0;
  private spent = 0;
  private limits: PlaceLimits;
  /** Triangles of the frame's things, as they are drawn. */
  load = 0;

  constructor(
    label: string,
    private readonly meshes: LiteMeshes,
    private readonly looks: LookStore,
    private readonly generated: GeneratedLooks,
    /** What all the things of a frame may cost now, shadows included. */
    private readonly allowed: () => PlaceLimits,
    /** A material of a look by its name, on the ground of a place. */
    private readonly material: (id: string, ground: string) => PbrMaterialDef,
    /** The rooms of the frame; null: none of these things has any. */
    private readonly rooms: LiteRooms | null = null,
  ) {
    this.batch = meshes.createBatch(label);
    this.limits = allowed();
  }

  /** Nothing of what was drawn last is still to come. */
  get idle(): boolean {
    return this.stats.waiting === 0 && this.stale === 0;
  }

  draw(frame: FrameContext, things: readonly DrawnThing[]): void {
    this.frame = frame.frameIndex;
    this.now = frame.realTime;
    this.spent = 0;
    this.stale = 0;
    this.limits = this.allowed();
    const { stats } = this;
    stats.waiting = stats.assembled = stats.whole = stats.moving = stats.parts = 0;
    this.batch.begin(frame);
    // A thing is drawn whole or not at all: until something of every part's look is in, it is not there.
    const ready = things.filter((t) => {
      const whole = t.parts.every((p) => this.looks.at(p.look, 3) !== null || this.looks.missing(p.look, 3));
      if (!whole) stats.waiting++;
      return whole;
    });
    for (const t of ready) {
      const { shown } = this.stateOf(t.id);
      for (const p of t.parts) p.apart = !!shown?.made && shown.parts.get(p.key)?.version !== p.version;
    }
    const faced = ready.map((t) => ({ ...t, whole: this.wholeOf(t) }));
    const placed = this.placer.place(faced, this.meshes.view, this.limits, this.weigh, (c, r) => this.meshes.casts(c, r));
    stats.things = placed.size;
    const plans = faced.flatMap((t) => (placed.has(t.id) ? [this.plan(t, placed.get(t.id)!)] : []));
    this.load = plans.reduce((sum, p) => sum + p.cost, 0);
    for (const p of plans) this.drawThing(p);
    this.batch.finish();
    this.forget();
  }

  /** Something of a thing is on the screen, or would be if it were in the view. */
  has(id: string): boolean {
    return !!this.states.get(id)?.shown;
  }

  /** The materials of looks are on the screen, or cannot be had. */
  async mapsOf(look: string, level: Level, ground: string): Promise<void> {
    const mesh = await this.looks.ask(look, level);
    if (mesh) await this.meshes.mapsOf(mesh.materials.map((m) => this.material(m.id, ground)));
  }

  drawShadow(pass: GPURenderPassEncoder): void {
    this.batch.drawShadow(pass);
    this.stats.shadowTriangles = this.batch.stats.shadowTriangles;
  }

  drawPicture(pass: GPURenderPassEncoder): void {
    this.batch.drawGBuffer(pass);
    this.stats.triangles = this.batch.stats.triangles;
  }

  dispose(): void {
    this.batch.destroy();
    for (const m of this.made.values()) drop(m);
    for (const p of this.pieces.values()) p.model.destroy();
    this.made.clear();
    this.pieces.clear();
    this.states.clear();
  }

  private stateOf(id: string): State {
    let s = this.states.get(id);
    if (!s) this.states.set(id, (s = { shown: null, leaving: null, builtAt: -Infinity, far: null, refused: null, usedAt: 0 }));
    s.usedAt = this.frame;
    return s;
  }

  /** The look of all of it that can be drawn now: the library's of a vehicle that is whole, or one made of its pieces. */
  private wholeOf(t: DrawnThing): Thing['whole'] {
    const { shown, far } = this.stateOf(t.id);
    if (t.inside || !shown || shown.parts.size !== t.parts.length || t.parts.some((p) => shown.parts.get(p.key)?.version !== p.version)) return null;
    if (t.whole && shown.atRest) {
      const mesh = this.looks.at(t.whole.look, t.whole.from);
      if (mesh && mesh.level >= t.whole.from && Math.abs(mesh.radius / t.radius - 1) < 0.25) return t.whole;
    }
    return far !== null && this.looks.at(far, 3) ? { look: far, from: 3 } : null;
  }

  /** (What casts is a level coarser, but for a part drawn by itself.) */
  private readonly weigh = (look: string, level: Level, apart = false): number => {
    const own = this.looks.at(look, level)?.triangles ?? 0;
    return level === 3 || apart ? own * 2 : own + (this.looks.at(look, (level + 1) as Level)?.triangles ?? 0);
  };

  // ------------------------------------------------------------------------------------------------ drawing

  private plan(t: DrawnThing, placing: Placing): Plan {
    const s = this.stateOf(t.id);
    if (placing.whole !== null) return { t, s, placing, rooms: false, meshes: [], live: [], leapt: false, cost: placing.triangles };
    const rooms = roomsShow(t);
    let meshes = this.meshesOf(t, placing);
    if (s.refused) {
      if (s.refused.of !== keysOf(meshes) || this.meshes.fits(s.refused.bytes)) s.refused = null;
      else meshes = this.meshesOf(t, placing, 3);
    }
    const leftOut = t.parts.map((p, i) => meshes[i] !== null && s.shown?.parts.get(p.key)?.mesh === '');
    const live = t.parts.map((p, i) => leftOut[i]! || (meshes[i] !== null && s.shown?.parts.get(p.key)?.version !== p.version));
    const leapt = leftOut.some((is, i) => is && placing.levels[i]! < 3);
    let cost = placing.triangles;
    if (s.shown?.made) {
      cost = s.shown.made.cost;
      live.forEach((is, i) => (cost += is ? meshes[i]!.triangles * 2 : 0));
    }
    return { t, s, placing, rooms, meshes, live, leapt, cost };
  }

  /** The looks of a thing's parts at the levels they need, or at a coarser one. */
  private meshesOf(t: DrawnThing, placing: Placing, from: Level = 1): (LookMesh | null)[] {
    return t.parts.map((p, i) => {
      const placed = placing.levels[i] ?? null;
      if (placed === null) return null;
      const level = Math.max(placed, from) as Level;
      return this.looks.at(p.look, p.broken && level === 3 ? 2 : level);
    });
  }

  private drawThing(plan: Plan): void {
    const { t, s, placing, rooms, meshes, live } = plan;
    instanceRows(this.thingRows, t.origin, t.q, 1, 1, 1);
    this.look.tint = t.tint;
    if (placing.whole !== null) {
      this.drawWhole(t, placing.whole);
      return;
    }
    if (this.due(plan)) this.build(plan);
    const { shown } = s;
    if (!shown?.made) {
      // (No time for it in this frame: what it was drawn as from further off is there for a frame more.)
      if (t.whole) this.drawWhole(t, 3);
      else this.stats.waiting++;
      return;
    }
    {
      this.look.soot = most(t.parts, 'soot');
      this.look.frost = most(t.parts, 'frost');
      this.look.fade = t.fade;
      const still = t.parts.map((p, i) => ({ nth: shown.parts.get(p.key)?.nth ?? -1, here: !live[i] }));
      this.drawMade(shown.made, still, t);
      t.parts.forEach((p, i) => (this.stats.parts += live[i] || shown.parts.get(p.key)?.mesh ? 1 : 0));
      if (s.leaving) {
        const left = 1 - (this.now - s.leaving.from) / FADE_SECONDS;
        // (Two meshes of one thing are drawn at once only where the frame has room for both.)
        if (left <= 0 || live.some(Boolean) || !s.leaving.made.model || this.load + s.leaving.made.bare > this.limits.triangles) s.leaving = null;
        else {
          this.load += s.leaving.made.bare;
          s.leaving.made.usedAt = this.frame;
          this.look.fade = t.fade * left;
          this.look.castShadow = false;
          this.drawStretches(s.leaving.made, null, t);
        }
      }
    }
    t.parts.forEach((p, i) => {
      if (!live[i]) return;
      this.stats.moving++;
      for (const item of this.itemsOf(p, i, meshes[i]!, t, rooms)) this.drawItem(p, item, t, rooms);
    });
  }

  /** The thing's mesh without the parts that are live, its shadow, its lamps and what it draws by itself. */
  private drawMade(made: Made, parts: readonly { nth: number; here: boolean }[], t: DrawnThing): void {
    made.usedAt = this.frame;
    const here = new Set(parts.filter((p) => p.here).map((p) => p.nth));
    const { look } = this;
    look.temperature = 0;
    look.emissiveScale = undefined;
    look.castShadow = false;
    this.drawStretches(made, here, t);
    const casts = t.fade >= 0.99 && this.meshes.casts(centreOf(t), t.radius);
    if (casts && made.caster) {
      look.castShadow = look.casterOnly = true;
      const { model, stretches } = made.caster;
      this.batch.addSpans(model, this.thingRows, 1, look, stretches.every((x) => here.has(x.part)) ? null : runsOf(stretches.filter((x) => here.has(x.part))));
      look.casterOnly = false;
    }
    if (made.lit) {
      let brightest = 0;
      t.parts.forEach((p, i) => {
        if (parts[i]!.here) for (const x of p.posed ?? []) brightest = Math.max(brightest, x.emissive ?? 0);
      });
      look.castShadow = false;
      look.emissiveScale = brightest;
      this.batch.addSpans(made.lit, this.thingRows, 1, look, null);
    }
    const byNumber = new Map(parts.map((p, i) => [p.nth, i]));
    for (const item of made.own) {
      const i = byNumber.get(item.part);
      if (i === undefined || !parts[i]!.here) continue;
      const part = t.parts[i]!;
      // (It is posed as it was, or it would be live; how hot it is and how much of it shows is said anew.)
      const pose = part.posed?.find((x) => x.joint === item.pose.joint && x.rows[3] === item.pose.rows[3] && x.rows[7] === item.pose.rows[7] && x.rows[11] === item.pose.rows[11]) ?? item.pose;
      this.drawItem(part, { ...item, pose }, t, true);
    }
  }

  /** The row of the room a piece is lit by. */
  private rowOf(p: DrawnPart, { zone, joint, window }: Pick<Stretch, 'zone' | 'joint' | 'window'>): number {
    if (!this.rooms || !p.form) return 0;
    if (window) return this.rooms.of(p.room, zone) === HIDDEN ? 0 : HIDDEN;
    if (zone !== null) return this.rooms.of(p.room, zone);
    return joint === null ? 0 : this.rooms.ofJoint({ key: p.room, form: p.form }, joint);
  }

  /** What is seen of a thing's mesh, each room of it by its own light. `here`: the parts that are drawn with it; null: all. */
  private drawStretches({ model, stretches }: Made, here: ReadonlySet<number> | null, t: DrawnThing): void {
    if (!model) return;
    const { look } = this;
    const by = new Map<number, { of: Stretch[]; glow: number | undefined }>();
    let whole = true;
    for (const x of stretches) {
      const p = t.parts[x.part];
      // (What a thing was drawn as a moment ago may have had parts it has no more.)
      const row = here && !here.has(x.part) ? HIDDEN : p ? this.rowOf(p, x) : 0;
      if (row === HIDDEN) {
        whole = false;
        continue;
      }
      const had = by.get(row);
      if (had) had.of.push(x);
      else by.set(row, { of: [x], glow: row === 0 || !p ? undefined : this.rooms!.glow(p.room, x.zone) });
    }
    for (const [row, { of, glow }] of by) {
      look.room = row;
      look.emissiveScale = glow;
      this.batch.addSpans(model, this.thingRows, 1, look, whole && by.size === 1 ? null : runsOf(of));
    }
    look.room = 0;
    look.emissiveScale = undefined;
  }

  private drawItem(p: DrawnPart, { mesh, piece, nth, pose }: Item, t: DrawnThing, rooms: boolean): void {
    if (pose.standIn || pose.fade * t.fade < 0.01) return;
    const row = rooms ? this.rowOf(p, { ...piece, window: isWindow(p, piece) }) : 0;
    if (row === HIDDEN) return;
    const model = this.pieceOf(mesh, piece, nth, t.ground);
    const { look } = this;
    look.soot = pose.soot ?? p.soot;
    look.frost = pose.frost ?? p.frost;
    look.temperature = pose.cold ? 0 : Math.max(p.temperature, pose.temperature);
    look.emissiveScale = pose.emissive ?? undefined;
    look.fade = pose.fade * t.fade;
    look.castShadow = pose.casts && look.fade >= 0.99;
    mul(this.rows, mul(this.partRows, this.thingRows, placeOf(p)), pose.rows);
    look.room = row;
    this.batch.addSpans(model, this.rows, pose.scale, look, null);
    look.room = 0;
  }

  private drawWhole(t: DrawnThing, level: Level): void {
    const { look: id } = t.whole!;
    const mesh = this.looks.at(id, level)!;
    const { look } = this;
    this.stats.whole++;
    // (One made of its pieces has their wear in it.)
    const own = id.startsWith('far:');
    look.soot = own ? 1 : mean(t.parts, 'soot');
    look.frost = own ? 1 : mean(t.parts, 'frost');
    look.temperature = 0;
    look.emissiveScale = undefined;
    look.fade = t.fade;
    look.castShadow = false;
    const caster = this.looks.at(id, 3) ?? mesh;
    // (A vehicle of the library stands in axes of its own beside this one's: they are laid middle on middle.)
    const place = this.rows;
    place.set(IDENTITY);
    const { middle } = this.stateOf(t.id).shown!;
    if (!own) for (let a = 0; a < 3; a++) place[a * 4 + 3] = middle[a]! - mesh.centre[a]!;
    const rows = mul(this.partRows, this.thingRows, place);
    mesh.pieces.forEach((piece, nth) => this.batch.addSpans(this.pieceOf(mesh, piece, nth, t.ground), rows, 1, look, null));
    if (t.fade >= 0.99) {
      look.castShadow = look.casterOnly = true;
      caster.pieces.forEach((piece, nth) => this.batch.addSpans(this.pieceOf(caster, piece, nth, t.ground), rows, 1, look, null));
      look.casterOnly = false;
    }
    // What shines is seen from as far as the thing itself.
    t.parts.forEach((p, i) => {
      if (!p.posed?.some((x) => shines(kindOf(p, x)))) return;
      const near = this.looks.at(p.look, 2);
      if (near) for (const item of this.itemsOf(p, i, near, t, false)) if (shines(item.kind)) this.drawItem(p, item, t, false);
    });
  }

  /** The pieces of a part as they are posed. */
  private itemsOf(p: DrawnPart, part: number, mesh: LookMesh, t: DrawnThing, rooms: boolean): Item[] {
    const out: Item[] = [];
    mesh.pieces.forEach((piece, nth) => {
      // (Where no rooms are drawn there is what is seen of them from outside: their windows, and what stands round a socket.)
      if ((piece.glass && t.inside) || (piece.zone !== null && !rooms && !isWindow(p, piece) && !(p.form && seenOutside(p.form, piece.zone)))) return;
      const at = (pose: Posed): void => void out.push({ part, mesh, piece, nth, pose, kind: kindOf(p, pose) });
      if (piece.joint === null) at(AT_REST);
      else if (p.posed === null) for (const r of piece.rest) at({ ...AT_REST, ...posedAt(piece.joint, r.p, r.q, undefined) });
      else for (const pose of p.posed) if (pose.joint === piece.joint) at(pose);
    });
    return out;
  }

  // ----------------------------------------------------------------------------------------------- assembling

  /** Is the mesh a thing is drawn with no longer what it should be? */
  private due({ t, s, placing, rooms, meshes, leapt, cost }: Plan): boolean {
    const { shown } = s;
    let due = !shown?.made || leapt || shown.inside !== t.inside || shown.rooms !== rooms;
    if (shown && !due) {
      const here = new Set(t.parts.map((p) => p.key));
      for (const key of shown.parts.keys()) due ||= !here.has(key);
    }
    if (!due) {
      const [soot, frost] = [most(t.parts, 'soot'), most(t.parts, 'frost')];
      // What gets finer waits until what gets coarser has made room for it.
      const room = placing.triangles <= cost || this.load - cost + placing.triangles <= this.limits.triangles;
      due = t.parts.some((p, i) => {
        const was = shown!.parts.get(p.key);
        if (was?.version !== p.version) return this.now - p.changedAt >= SETTLED;
        if (was.mesh !== (meshes[i]?.key ?? '') && (room || was.mesh === '')) return true;
        return Math.abs(was.soot * soot - p.soot) > WEAR_SLACK || Math.abs(was.frost * frost - p.frost) > WEAR_SLACK;
      });
    }
    if (!due) return false;
    // What is drawn finer than the frame has room for does not wait its turn.
    const soon = !shown?.made || leapt || (this.load > this.limits.triangles && placing.triangles < cost);
    if (soon ? this.spent < FIRST_BUILD_MS : this.spent < BUILD_MS && this.now - s.builtAt >= REBUILD_EVERY) return true;
    this.stale++;
    return false;
  }

  private build(plan: Plan): void {
    const from = performance.now();
    if (!this.assembled(plan, plan.meshes, false)) this.assembled(plan, this.meshesOf(plan.t, plan.placing, 3), true);
    this.spent += performance.now() - from;
  }

  /** The thing is put together from these looks. False: the memory has no room for it, and it does not have to be (`must`). */
  private assembled({ t, s, rooms, live, cost }: Plan, meshes: readonly (LookMesh | null)[], must: boolean): boolean {
    const soot = most(t.parts, 'soot');
    const frost = most(t.parts, 'frost');
    const parts: Shown['parts'] = new Map();
    let key = `${t.ground}|${rooms}|${t.inside}`;
    let content = '';
    let fromAfar = '';
    const items: Item[] = [];
    t.parts.forEach((p, i) => {
      // (What moves now would be out of the mesh in the next frame; the first mesh takes everything as it is.)
      if (s.shown?.made && s.shown.parts.get(p.key)?.version !== p.version && this.now - p.changedAt < SETTLED) return;
      const worn = { soot: share(p.soot, soot), frost: share(p.frost, frost) };
      parts.set(p.key, { nth: i, version: p.version, mesh: meshes[i]?.key ?? '', ...worn });
      const mine = meshes[i] ? this.itemsOf(p, i, meshes[i]!, t, rooms) : [];
      items.push(...mine);
      const place = placeOf(p);
      const said = (steps: number): string => {
        const at = (r: Float64Array): string => Array.from(r, (v, k) => Math.round(v * (k % 4 === 3 ? steps : steps * 10))).join();
        return `;${p.look},${worn.soot},${worn.frost},${at(place)}${(p.posed ?? []).map((x) => `/${x.joint},${kindOf(p, x)},${x.soot ?? ''},${x.frost ?? ''},${at(x.rows)}`).join('')}`;
      };
      content += said(1e3);
      fromAfar += said(FAR_STEPS);
      // (The number too: a mesh says by it which of its indices are whose.)
      key += `|${i}:${meshes[i]?.key ?? ''}`;
    });
    key += content;
    let made = this.made.get(key);
    if (!made) {
      const put = this.put(t, items, parts, meshes, rooms, key, { soot, frost }, must);
      if (typeof put === 'number') {
        s.refused = { of: keysOf(meshes), bytes: put };
        return false;
      }
      this.made.set(key, (made = put));
      this.stats.assembled++;
    }
    made.usedAt = this.frame;
    t.parts.forEach((p, i) => (live[i] &&= !parts.has(p.key)));
    if (s.shown?.made?.model && s.shown.made !== made && !live.some(Boolean)) s.leaving = { made: s.shown.made, from: this.now };
    s.shown = { made, parts, soot, frost, inside: t.inside, rooms, middle: made.model?.boundsCenter ?? [0, 0, 0], atRest: t.whole !== null && t.parts.every((p) => this.atRest(p)) };
    s.builtAt = this.now;
    s.far = parts.size === t.parts.length && !t.inside ? this.generated.offer(hash(t.parts.reduce((name, p) => `${name}|${this.farMesh(p)?.key ?? ''}`, fromAfar)), () => this.farPieces(t)) : null;
    this.load += made.cost - cost;
    live.forEach((is, i) => (this.load += is ? meshes[i]!.triangles * 2 : 0));
    return true;
  }

  /** The meshes of a thing, or the bytes they would take where there is no room for them. */
  private put(t: DrawnThing, items: readonly Item[], parts: Shown['parts'], meshes: readonly (LookMesh | null)[], rooms: boolean, key: string, all: { soot: number; frost: number }, must: boolean): Made | number {
    const wear = (i: number): { soot: number; frost: number } => parts.get(t.parts[i]!.key)!;
    const entry = (it: Item): AssemblyItem => {
      const part = t.parts[it.part]!;
      const { soot, frost } = wear(it.part);
      return { piece: it.piece, materials: this.tableOf(it.mesh, t.ground)[it.kind === 'dark' ? 'dark' : 'lit'], rows: mul(new Float64Array(12), placeOf(part), it.pose.rows), soot: it.pose.soot === null ? soot : share(it.pose.soot, all.soot), frost: it.pose.frost === null ? frost : share(it.pose.frost, all.frost) };
    };
    const together = (list: readonly Item[], casters = false): (Assembled & { list: readonly Item[] }) | null => {
      if (list.length === 0) return null;
      const one = assemble(list.map(entry), casters);
      return one.packed.indices.length === 0 ? null : { ...one, list };
    };
    /** Of which light an item is: only what has rooms is asked. */
    const lightOf = (it: Item): Pick<Stretch, 'zone' | 'joint' | 'window'> => {
      const { zone, joint } = it.piece;
      const part = t.parts[it.part]!;
      return rooms && part.form ? { zone, joint: zone === null ? joint : null, window: isWindow(part, it.piece) } : { zone: null, joint: null, window: false };
    };
    /** One model, and where in it what is: items of one part and one light that follow each other are one stretch. */
    const modelOf = (one: ReturnType<typeof together>, name: string): { model: LiteModel; stretches: Stretch[] } | null => {
      if (!one) return null;
      const { packed, spans, bounds, list } = one;
      const stretches: Stretch[] = [];
      list.forEach((it, i) => {
        const [first, count] = spans[i]!;
        const last = stretches[stretches.length - 1];
        const light = lightOf(it);
        if (last && last.part === it.part && last.zone === light.zone && last.joint === light.joint && last.window === light.window) last.span = [last.span[0], first + count - last.span[0]];
        else stretches.push({ part: it.part, ...light, span: [first, count] });
      });
      const defs = [...new Map(list.map((it) => [it.mesh.key, it.mesh])).values()].flatMap((m) => m.materials.map((x) => this.material(x.id, t.ground)));
      return { model: this.meshes.model(`${name}.${hash(key)}`, [packed], defs, bounds, []), stretches };
    };
    const drawn = items.filter((it) => !it.pose.standIn);
    // What the open lights comes first, then the windows: it is one draw however many rooms there are.
    const inRoom = (it: Item): number => {
      const { zone, joint, window } = lightOf(it);
      return window ? 1 : zone === null && joint === null ? 0 : 2;
    };
    const solid = together(drawn.filter((it) => it.kind === 'solid' || it.kind === 'dark').sort((a, b) => inRoom(a) - inRoom(b)));
    const lit = together(drawn.filter((it) => it.kind === 'lit'));
    const coarse = t.parts.flatMap((p, i): Item[] => {
      const mesh = meshes[i];
      if (!mesh || !parts.has(p.key)) return [];
      const caster = mesh.level === 3 ? mesh : (this.looks.at(p.look, (mesh.level + 1) as Level) ?? mesh);
      // (Through a window of a room that may be looked into the Sun shines.)
      return this.itemsOf(p, i, caster, t, rooms).filter((it) => it.kind !== 'own' && (it.pose.casts || it.pose.standIn) && !(rooms && isWindow(p, it.piece)));
    });
    const caster = together(coarse, true);
    const meshed = [solid, lit, caster];
    const bytes = meshed.reduce((sum, one) => sum + (one ? one.packed.vertices.byteLength + one.packed.indices.byteLength : 0), 0);
    if (!must && !this.meshes.fits(bytes)) return bytes;
    const own = drawn.filter((it) => it.kind === 'own');
    const model = modelOf(solid, 'thing');
    const cost = meshed.reduce((sum, one) => sum + (one?.packed.indices.length ?? 0) / 3, 0) + own.reduce((sum, it) => sum + (it.piece.indices.length / 3) * (it.pose.casts ? 2 : 1), 0);
    return { model: model?.model ?? null, stretches: model?.stretches ?? [], lit: modelOf(lit, 'lamps')?.model ?? null, caster: modelOf(caster, 'caster'), own, cost, bare: (solid?.packed.indices.length ?? 0) / 3, usedAt: this.frame };
  }

  /** Does the part stand as its look has it? Known for looks that say how they stand. */
  private atRest(p: DrawnPart): boolean {
    const mesh = this.looks.at(p.look, 2);
    if (p.broken || !mesh) return false;
    if (p.posed === null) return true;
    return mesh.pieces.every((piece) => {
      const posed = p.posed!.filter((x) => x.joint === piece.joint);
      return piece.joint === null || (posed.length === piece.rest.length && posed.every((x, i) => alike([{ ...AT_REST, ...posedAt(piece.joint!, piece.rest[i]!.p, piece.rest[i]!.q, undefined) }], [{ ...AT_REST, joint: x.joint, rows: x.rows }])));
    });
  }

  /** What a part is taken of for the look of all of it; what is not in yet leaves another name, so the look is made again with it. */
  private farMesh(p: DrawnPart): LookMesh | null {
    return this.looks.at(p.look, p.broken ? 2 : 3);
  }

  /** The thing's pieces for a look of all of it. */
  private farPieces(t: DrawnThing): FarPiece[] {
    return t.parts.flatMap((p) => {
      const mesh = this.farMesh(p);
      if (!mesh) return [];
      return this.itemsOf(p, 0, mesh, t, false)
        .filter((it) => it.pose.fade > 0.5 && !it.pose.standIn)
        .map((it): FarPiece => ({ mesh, piece: it.piece, rows: mul(new Float64Array(12), placeOf(p), it.pose.rows), soot: it.pose.soot ?? p.soot, frost: it.pose.frost ?? p.frost }));
    });
  }

  /** One piece by itself. */
  private pieceOf(mesh: LookMesh, piece: LookPiece, nth: number, ground: string): LiteModel {
    const key = `${mesh.key}#${nth}|${ground}`;
    let p = this.pieces.get(key);
    if (!p) {
      const { packed, bounds } = assemble([{ piece, materials: this.tableOf(mesh, ground).lit, rows: IDENTITY, soot: 1, frost: 1 }]);
      packed.solid = piece.solid;
      p = { model: this.meshes.model(`piece.${key}`, [packed], mesh.materials.map((m) => this.material(m.id, ground)), bounds, []), usedAt: 0 };
      this.pieces.set(key, p);
    }
    p.usedAt = this.frame;
    return p.model;
  }

  /** Rows of the material table for a look's materials, and the same with their lamps off. */
  private tableOf(mesh: LookMesh, ground: string): { lit: Uint8Array; dark: Uint8Array } {
    const key = `${mesh.key}|${ground}`;
    let table = this.tables.get(key);
    if (!table) {
      const of = (change: (def: PbrMaterialDef) => PbrMaterialDef): Uint8Array => this.meshes.rowsOf(mesh.materials.map((m: MeshMaterial) => ({ def: change(this.material(m.id, ground)), tiles: m.tiles })));
      const lit = of((def) => def);
      const dark = mesh.materials.some((m) => this.material(m.id, ground).emissive) ? of(unlit) : lit;
      this.tables.set(key, (table = { lit, dark }));
    }
    return table;
  }

  private forget(): void {
    if (this.frame % 16 !== 0) return;
    const old = (usedAt: number): boolean => this.frame - usedAt > KEPT_FRAMES;
    for (const [id, s] of this.states) if (old(s.usedAt)) this.states.delete(id);
    for (const [key, m] of this.made) {
      if (!old(m.usedAt)) continue;
      for (const s of this.states.values()) {
        if (s.shown?.made === m) s.shown.made = null;
        if (s.leaving?.made === m) s.leaving = null;
      }
      drop(m);
      this.made.delete(key);
    }
    for (const [key, p] of this.pieces) {
      if (!old(p.usedAt)) continue;
      p.model.destroy();
      this.pieces.delete(key);
    }
  }
}

/** Whether a piece of a part is the glass of a room's windows. */
const isWindow = ({ form }: DrawnPart, { glass, joint, zone }: LookPiece): boolean => glass && joint === null && zone !== null && form !== null && hasPane(form, zone);
const keysOf = (meshes: readonly (LookMesh | null)[]): string => meshes.map((m) => m?.key ?? '').join();
const shines = (k: Kind): boolean => k === 'lit' || k === 'own';
const most = (parts: readonly DrawnPart[], what: 'soot' | 'frost'): number => {
  let m = 0;
  for (const p of parts) {
    m = Math.max(m, p[what]);
    for (const x of p.posed ?? []) m = Math.max(m, x[what] ?? 0);
  }
  return m;
};
/** What a vertex takes of the wear its whole thing is drawn with, in the steps it can hold. */
const share = (now: number, all: number): number => (all < 0.02 ? 1 : Math.min(1, Math.round((now / all) * 15) / 15));
const mean = (parts: readonly DrawnPart[], what: 'soot' | 'frost'): number => parts.reduce((m, p) => m + p[what] * p.radius, 0) / Math.max(parts.reduce((m, p) => m + p.radius, 0), 1e-6);

const placeOf = (p: DrawnPart): Float64Array => {
  const rows = new Float64Array(12);
  instanceRows(rows, p.p, p.q, 1, 1, 1);
  return rows;
};

const dark = new WeakMap<PbrMaterialDef, PbrMaterialDef>();
function unlit(def: PbrMaterialDef): PbrMaterialDef {
  if (!def.emissive) return def;
  let off = dark.get(def);
  if (!off) dark.set(def, (off = { ...def, emissive: [0, 0, 0] }));
  return off;
}

/** The indices of stretches, in as few runs as can be. */
function runsOf(stretches: readonly Stretch[]): Span[] {
  const out: Span[] = [];
  for (const { span } of stretches) {
    const last = out[out.length - 1];
    if (last && last[0] + last[1] === span[0]) out[out.length - 1] = [last[0], last[1] + span[1]];
    else out.push(span);
  }
  return out;
}

function drop(m: Made): void {
  m.model?.destroy();
  m.lit?.destroy();
  m.caster?.model.destroy();
}

/** A short name for a long one. */
function hash(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x9747b28c;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 13);
  }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}
