/**
 * WHAT A THING PROMISES THOSE WHO WALK, SIT, DRIVE AND LOOK: its look lies on its solids, joints turn where they are fastened, a body fits
 * through every open door and through no shut one, one can climb its ladders and get to its seats, its rooms are closed, its wheels
 * stand on the ground, and it can be drawn often enough. No GPU, no files: tools/things and the tests run the same function.
 *
 * A thing without a look is drawn from its solids; what asks about the look is then left out.
 */
import type { PartDef, VehicleKind } from '@/core/contracts/defs';
import type { DoorDef, FormDef, JointDef, SolidDef, StationDef, ZoneDef } from '@/core/contracts/form';
import type { ExpandedForm } from '@/core/defs/things';
import { jointPosition } from '@/core/form/pose';
import { present } from '@/core/form/zones';
import { DEG } from '@/core/math/scalar';
import type { Vec3Tuple as V } from '@/core/math/vec3';
import { LADDER_AHEAD } from '../../shared/human';
import { xf, type BuiltMesh, type Xf } from '../geom/builder';
import { checkMesh } from '../geom/validate';
import { across, add, around, boundsOf, cross, dot, endsOf, farEnd, gapTo, hangsOn, long, moved, placeAt, Skin, solidBody, spread, sub, through, unit, type Body, type Face, type State } from './bodies';
import { makeLook } from './make';

export interface Thing {
  part: PartDef;
  /** Its walls and what their openings left of them, as `expandForm` gives them. */
  walls: ExpandedForm['walls'];
  /** The kind of the vehicle it is, or is part of. */
  kind: VehicleKind;
}
export type Rule = 'joint' | 'envelope' | 'door' | 'ladder' | 'path' | 'way' | 'floor' | 'skin' | 'room' | 'physics' | 'budget' | 'mesh';
export interface Fault {
  rule: Rule;
  /** The entry of its files that is wrong. */
  where: string;
  what: string;
}
export interface Report {
  faults: Fault[];
  /** What was not asked, and why. */
  notes: string[];
}

/** Somebody in the stiffest suit, and in clothes: radius and height, m. */
const SUITED = { r: 0.4, h: 1.95 };
const CLOTHED = { r: 0.28, h: 1.8 };
type Person = typeof SUITED;
/** A touch is no blow, m. */
const TOUCH = 0.01;
/** What one steps up without a jump in a suit, m; the steepest floor one stands on. */
const STEP = 0.3;
const STEEPEST = Math.cos(35 * DEG);
/** A door lower than this is a hatch: nobody goes through it upright. */
const HATCH = 1.5;
/** Least thickness between a room and the sky, m: a thinner wall lets the sun through its shadow. */
const WALL = 0.2;
/** What the flat pieces of a round wall take from it, m. */
const ROUNDED = 0.025;

const cm = (x: number): string => `${(100 * x).toFixed(Math.abs(x) < 0.1 ? 1 : 0)} cm`;
const at3 = (p: V): string => p.map((x) => (Math.round(x * 100) / 100 + 0).toString()).join(' ');

// ------------------------------------------------------------------------------------------------- the thing in space

/** One piece of the look as a mesh. */
export interface PieceMesh {
  name: string;
  joint: string | null;
  mesh: BuiltMesh;
  soft: boolean;
}

/** Pieces nothing is behind and nobody leans on: they may stand further from the solids. */
const SOFT = new Set(['wheel', 'plants', 'text', 'mast', 'dish', 'fender', 'rail']);
/** A piece thinner than this in two directions, however it is bent, is a rail, a handwheel or an aerial. */
const THIN = 0.05;
const bar = (args: Readonly<Record<string, unknown>>): number => 2 * Number(args['tube'] ?? args['radius'] ?? Infinity);

/** The pieces of a look one by one, so that what is wrong has a name; null when it is made by other means, or there is none. */
export function pieceMeshes({ part, walls }: Pick<Thing, 'part' | 'walls'>): PieceMesh[] | null {
  const model = part.look?.model;
  if (!model || !('kit' in model)) return null;
  return model.kit.flatMap((piece, i) => {
    const wall = piece.piece === 'wall' ? walls.find((w) => w.def.id === (piece.args['def'] as { id: string }).id) : undefined;
    const name = wall ? `wall "${wall.def.id}"` : `piece ${i + 1} "${piece.piece}"${piece.on ? ` on "${piece.on}"` : ''}`;
    return makeLook([piece], 0, name).map(({ joint, mesh }): PieceMesh => {
      const size = [0, 1, 2].map((a) => mesh.bounds.max[a]! - mesh.bounds.min[a]!).sort((a, b) => a - b);
      return { name, joint, mesh, soft: SOFT.has(piece.piece) || size[1]! < THIN || (/^(tube|ring-tube|rod)$/.test(piece.piece) && bar(piece.args) < THIN) };
    });
  });
}

export interface StandingSolid {
  index: number;
  def: SolidDef;
  body: Body;
}

/** The solids that are there in a state, each where its joint has carried it. */
export function solidsAt(form: FormDef, state: State): StandingSolid[] {
  const places = new Map<string, Xf>();
  const channels = { names: Object.keys(state), values: Float64Array.from(Object.values(state)) };
  return form.solids.flatMap((def, index) => {
    if (!present(form, def.when, channels)) return [];
    const body = solidBody(def);
    if (!def.on) return [{ index, def, body }];
    let m = places.get(def.on);
    if (!m) places.set(def.on, (m = placeAt(form, def.on, state)));
    return [{ index, def, body: moved(body, m) }];
  });
}

/** Up as a whole thing stands: as its first room says, else on its tail as a rocket's parts do, or on its keel as everything else. */
export const uprightOf = (form: FormDef, kind: VehicleKind): V => unit(form.zones.find((z) => z.up)?.up ?? (kind === 'launcher' || kind === 'spacecraft' ? [0, 1, 0] : [0, 0, 1]));

/** A gap in a wall somebody may walk through: a door of the form, or an opening for what is fastened there. */
export interface Doorway {
  name: string;
  door: DoorDef | null;
  /** Middle of the sill; the way through it. */
  sill: V;
  up: V;
  through: V;
  width: number;
  height: number;
  /** Rooms on its two sides that this form has. */
  rooms: ZoneDef[];
  open: State;
}

const wallSide = (def: ExpandedForm['walls'][number]['def'], p: V): V => {
  if (def.kind === 'flat') return unit(cross(def.u, def.v));
  if (def.kind === 'disc') return def.out;
  const r = sub(p, def.at);
  return unit(add(r, def.axis, -dot(r, def.axis)));
};

export function doorwaysOf({ part, walls, kind }: Thing): Doorway[] {
  const form = part.form!;
  const room = (id: string): ZoneDef[] => form.zones.filter((z) => z.id === id);
  const stateOf = (zones: readonly ZoneDef[]): State => Object.assign({ ...form.rest }, ...zones.map((z) => z.when ?? {})) as State;
  const out = form.doors.map((door): Doorway => {
    const rooms = [...room(door.zoneA), ...room(door.zoneB)];
    const joint = form.joints.find((j) => j.id === door.joint);
    const shut = stateOf(rooms);
    const up = unit(door.up);
    const middle = add(door.at, up, door.height / 2);
    const wall = walls.find((w) => w.def.openings.includes(door.id));
    let way: V | null = wall ? wallSide(wall.def, middle) : null;
    if (!way && joint) {
      // A leaf is thinnest the way one goes through it.
      const leaf = solidsAt(form, shut).filter((s) => s.def.on && hangsOn(form, s.def.on, joint.id)).sort((a, b) => volume(b.body) - volume(a.body))[0];
      if (leaf) way = thinnest(leaf.body);
    }
    if (!way && rooms[0]) way = unit(flat(sub(middle, middleOf(rooms[0])), up));
    way = unit(flat(way ?? across(up)[0], up));
    return { name: `door "${door.id}"`, door, sill: door.at, up, through: way, width: door.width, height: door.height, rooms, open: joint ? { ...shut, [joint.channel]: farEnd(form, joint) } : shut };
  });
  for (const { def } of walls) {
    def.openings.forEach((o, i) => {
      if (typeof o === 'string') return;
      const [u, v] = [(o[0] + o[2]) / 2, (o[1] + o[3]) / 2];
      let middle: V;
      let [width, height] = [o[2] - o[0], o[3] - o[1]];
      let up: V;
      if (def.kind === 'drum') {
        const side = cross(def.axis, def.zero);
        const inner = def.radius - def.thick;
        const radial = add(add([0, 0, 0], def.zero, Math.cos(u * DEG)), side, Math.sin(u * DEG));
        middle = add(add(def.at, def.axis, v), radial, inner);
        up = cross(radial, def.axis);
        [width, height] = [height, 2 * inner * Math.sin((width / 2) * DEG)];
      } else if (def.kind === 'disc') {
        middle = add(add(def.at, cross(def.up, def.out), u), def.up, v);
        up = def.up;
      } else {
        middle = add(add(def.at, def.u, u), def.v, v);
        up = def.v;
      }
      const upright = uprightOf(form, kind);
      if (dot(up, upright) < 0) up = add([0, 0, 0], up, -1);
      const rooms = form.zones.filter((z) => [-0.5, 0.5].some((s) => within(z, add(middle, wallSide(def, middle), s), 0.05)));
      out.push({ name: `opening ${i + 1} of wall "${def.id}"`, door: null, sill: add(middle, up, -height / 2), up, through: wallSide(def, middle), width, height, rooms, open: stateOf(rooms) });
    });
  }
  // Two doors one behind the other are one way through.
  const opened = out.map((w) => Object.assign({}, w.open, ...out.filter((o) => long(sub(o.sill, w.sill)) < 1).map((o) => (o.door?.joint ? pick(o.open, form.joints.find((j) => j.id === o.door!.joint)!.channel) : {}))) as State);
  return out.map((w, i) => ({ ...w, open: opened[i]! }));
}

const pick = (of: State, channel: string): State => ({ [channel]: of[channel]! });
const flat = (d: V, up: V): V => add(d, up, -dot(d, up));
const volume = (b: Body): number => b.faces.reduce((s, f) => s + (f.d - dot(f.n, b.points[0]!)) * f.corners.reduce((a, p, i) => a + dot(f.n, cross(sub(p, f.corners[0]!), sub(f.corners[(i + 1) % f.corners.length]!, f.corners[0]!))) / 6, 0), 0);
function thinnest(b: Body): V {
  const wide = (n: V): number => {
    const d = b.points.map((p) => dot(p, n));
    return Math.max(...d) - Math.min(...d);
  };
  return b.faces.reduce((best, f) => (wide(f.n) < wide(best) - 1e-6 ? f.n : best), b.faces[0]!.n);
}
export function middleOf(z: ZoneDef): V {
  const whole = z.pieces.reduce((s, p) => s + p.size[0] * p.size[1] * p.size[2], 0);
  return z.pieces.reduce<V>((s, p) => add(s, p.at, (p.size[0] * p.size[1] * p.size[2]) / whole), [0, 0, 0]);
}
const within = (z: ZoneDef, p: V, slack: number): boolean => z.pieces.some(({ at, size }) => [0, 1, 2].every((a) => Math.abs(p[a]! - at[a]!) <= size[a]! / 2 + slack));

// ------------------------------------------------------------------------------------------------------- the check

class Check {
  readonly faults: Fault[] = [];
  readonly notes: string[] = [];
  private readonly form: FormDef;
  private readonly up: V;
  /** Nobody walks about a boat or an aircraft in a pressure suit; everywhere else somebody will. */
  private readonly person: Person;
  private readonly pieces: PieceMesh[] | null;
  private readonly rest: StandingSolid[];
  private readonly ways: Doorway[];
  /** Solids of walls stand at the end of the form's, one a cell. */
  private readonly wallAt: string[];

  constructor(private readonly thing: Thing) {
    const { part, walls, kind } = thing;
    this.form = part.form!;
    this.up = uprightOf(this.form, kind);
    this.person = kind === 'sea' || kind === 'aircraft' ? CLOTHED : SUITED;
    this.pieces = pieceMeshes(thing);
    this.rest = solidsAt(this.form, this.form.rest);
    this.ways = doorwaysOf(thing);
    const cells = walls.flatMap((w) => w.cells.map(() => `wall "${w.def.id}"`));
    this.wallAt = [...Array.from({ length: this.form.solids.length - cells.length }, () => ''), ...cells];
  }

  private fault(rule: Rule, where: string, what: string): void {
    this.faults.push({ rule, where, what });
  }
  private name(s: StandingSolid): string {
    const { min, max } = solidBody(s.def);
    return this.wallAt[s.index] || `solid ${s.index + 1} (${s.def.kind}${s.def.on ? ` on "${s.def.on}"` : ''} at ${at3(add(min, sub(max, min), 0.5))})`;
  }
  /** What of these is in the way of somebody of this size with the soles at `p`; `lift`: they may step up that much. */
  private blocks(solids: readonly StandingSolid[], p: V, up: V, { r, h }: Person, lift = 0): StandingSolid | null {
    let first: StandingSolid | null = null;
    for (const l of lift > 0 ? [0.03, lift / 2, lift] : [0.03]) {
      const foot = add(p, up, l);
      const met = solids.find((s) => !s.def.hullOnly && gapTo(s.body, add(foot, up, r), add(foot, up, h - r - 0.03), r - TOUCH) < r - TOUCH);
      if (!met) return null;
      first ??= met;
    }
    return first;
  }

  run(): Report {
    if (!this.pieces) this.notes.push(this.thing.part.look ? 'its look is not made of pieces: what is drawn was not held to its solids' : 'it has no look: it is drawn from its solids');
    this.joints();
    this.envelope();
    this.doors();
    this.ladders();
    this.stations();
    this.rooms();
    this.wayThrough();
    if (this.pieces) {
      this.floors();
      this.skin();
      this.meshes();
      this.budget();
    }
    this.drives();
    this.physics();
    return { faults: this.faults, notes: this.notes };
  }

  // ---------------------------------------------------------------------------------------------------- joints

  private joints(): void {
    const { form, pieces } = this;
    for (const j of form.joints) {
      const solids = form.solids.filter((s) => hangsOn(form, s.on, j.id));
      const meshes = (pieces ?? []).filter((p) => hangsOn(form, p.joint, j.id));
      if (pieces && solids.length + meshes.length === 0 && ![...form.drive, ...form.ladders, ...form.rails].some((e) => hangsOn(form, e.on, j.id))) this.fault('joint', `joint "${j.id}"`, 'nothing moves with it, neither a piece of the look nor a solid');
      if (j.type === 'slide' || solids.length + meshes.length === 0) continue;
      // Where it is fastened: the line it turns about goes through what it turns, or close by.
      const m = placeAt(form, j.id, form.rest);
      const [at, axis] = [[m[3]!, m[7]!, m[11]!] as V, unit(xf.dir(m, turnedAxis(j)))];
      const bodies = this.rest.filter((s) => hangsOn(form, s.def.on, j.id)).map((s) => s.body);
      const skin = new Skin(meshes.map((p, of) => ({ ...p.mesh, at: placeAt(form, p.joint, form.rest), of })));
      const corners = [...bodies.flatMap((b) => b.points), ...meshes.flatMap((p) => cornersOf(p.mesh, placeAt(form, p.joint, form.rest)))];
      const [lo, hi] = [Math.min, Math.max].map((f) => corners.reduce((x, p) => f(x, dot(sub(p, at), axis)), f === Math.min ? Infinity : -Infinity)) as [number, number];
      const { min, max } = boundsOf(corners);
      const allowed = Math.max(0.3, 0.1 * long(sub(max, min)));
      let gap = Infinity;
      for (let i = 0; i <= 16; i++) {
        const p = add(at, axis, lo + ((hi - lo) * i) / 16);
        gap = Math.min(gap, skin.distance(p, 1e3), ...bodies.map((b) => gapTo(b, p, p)));
      }
      if (gap > allowed) this.fault('joint', `joint "${j.id}"`, `its axis at ${at3(at)} passes ${cm(gap)} from what it turns: is "at" the place it is fastened?`);
    }
  }

  // -------------------------------------------------------------------------------------------------- envelope

  /** Every state worth looking at: at rest, and each channel at both ends of what it moves. */
  private states(): { name: string; state: State; joints: JointDef[] }[] {
    const { form } = this;
    const out: { name: string; state: State; joints: JointDef[] }[] = [];
    for (const channel of new Set(form.joints.map((j) => j.channel))) {
      const joints = form.joints.filter((j) => j.channel === channel);
      const ends = joints.flatMap((j) => endsOf(j) ?? []);
      if (ends.length === 0) continue;
      for (const x of new Set([Math.min(...ends), Math.max(...ends)])) {
        if (x !== (form.rest[channel] ?? 0)) out.push({ name: `with "${channel}" at ${x}`, state: { ...form.rest, [channel]: x }, joints });
      }
    }
    return out;
  }

  private envelope(): void {
    const { form, pieces } = this;
    const { min, max } = form.envelope;
    const slack = Math.max(0.02, 0.03 * Math.max(...sub(max, min)));
    const beyond = (p: { min: V; max: V }, of: { min: V; max: V }): { by: number; side: string } => {
      let worst = { by: 0, side: '' };
      for (let a = 0; a < 3; a++) {
        for (const [by, side] of [[of.min[a]! - p.min[a]!, '-'], [p.max[a]! - of.max[a]!, '+']] as const) if (by > worst.by) worst = { by, side: `${side}${'xyz'[a]}` };
      }
      return worst;
    };
    for (const s of this.rest) {
      const { by, side } = beyond(s.body, form.envelope);
      if (by > slack) this.fault('envelope', this.name(s), `stands ${cm(by)} out of the envelope at ${side}`);
    }
    for (const p of pieces ?? []) {
      const { by, side } = beyond(boundsOf(cornersOf(p.mesh, placeAt(form, p.joint, form.rest))), form.envelope);
      if (by > slack) this.fault('envelope', p.name, `reaches ${cm(by)} out of the envelope at ${side}`);
    }
    if (!pieces) return;
    for (const { name, state, joints } of this.states()) {
      const reach = boundsOf([min, max, ...solidsAt(form, state).filter((s) => joints.some((j) => hangsOn(form, s.def.on, j.id))).flatMap((s) => [s.body.min, s.body.max])]);
      for (const p of pieces) {
        if (p.soft || !joints.some((j) => hangsOn(form, p.joint, j.id))) continue;
        const { by, side } = beyond(boundsOf(cornersOf(p.mesh, placeAt(form, p.joint, state))), reach);
        if (by > slack) this.fault('joint', p.name, `${name} it is ${cm(by)} out of the envelope and of all solids that move with it, at ${side}`);
      }
    }
  }

  // ------------------------------------------------------------------------------------- doors, ladders, stations

  private doors(): void {
    const { form } = this;
    for (const w of this.ways) {
      const who = this.person;
      const led = w.door !== null && form.stations.some((s) => s.paths.some((p) => p.door === w.door!.id));
      if (w.height < HATCH || w.width < 2 * CLOTHED.r) {
        if (w.door && !led && form.joints.some((j) => j.id === w.door!.joint)) this.fault('door', w.name, `is ${w.width} x ${w.height} m: nobody goes through it upright, and no path of a station leads through it`);
        continue;
      }
      // A door of a car is got through by the path of its seat.
      if (w.rooms.length === 0 && led) continue;
      const met = (state: State): { solid: StandingSolid; t: number } | null => {
        const solids = solidsAt(form, state);
        for (let t = -0.8; t <= 0.801; t += 0.05) {
          const solid = this.blocks(solids, add(w.sill, w.through, t), w.up, who, STEP);
          if (solid) return { solid, t };
        }
        return null;
      };
      const open = met(w.open);
      if (open) this.fault('door', w.name, `is blocked when open: ${this.name(open.solid)} is in the way of a body ${2 * who.r} x ${who.h} m, ${cm(Math.abs(open.t))} ${Math.abs(open.t) < 0.01 ? 'from' : open.t < 0 ? 'on one side of' : 'on the other side of'} the sill`);
      if (w.door?.joint && !met({ ...w.open, ...channelAtRest(form, w.door.joint) })) this.fault('door', w.name, `lets a body through when it is shut: nothing on the joint "${w.door.joint}" stops one`);
    }
  }

  private ladders(): void {
    const { form } = this;
    for (const l of form.ladders) {
      const m = placeAt(form, l.on, form.rest);
      const who = this.person;
      const [from, to, out] = [xf.apply(m, l.from), xf.apply(m, l.to), unit(xf.dir(m, l.out))];
      const way = unit(sub(to, from));
      const off = Math.max(LADDER_AHEAD, who.r + 0.06);
      const length = long(sub(to, from));
      for (let s = 0; s <= length; s += 0.1) {
        const met = this.blocks(this.rest, add(add(from, out, off), way, s), way, who, s < STEP ? STEP : 0);
        if (!met) continue;
        this.fault('ladder', `ladder "${l.id}"`, `${this.name(met)} is in the way of who climbs it, ${s.toFixed(1)} m from its foot`);
        break;
      }
      for (const end of ['foot', 'head'] as const) {
        const p = l[end];
        const met = p && this.blocks(this.rest, xf.apply(m, p), this.uprightAt(xf.apply(m, p)), who, STEP);
        if (met) this.fault('ladder', `ladder "${l.id}"`, `one steps off its ${end} into ${this.name(met)}`);
      }
    }
  }

  private uprightAt(p: V): V {
    const z = this.form.zones.find((x) => within(x, add(p, this.up, 0.3), 0.1));
    return z?.up ? unit(z.up) : this.up;
  }

  private stations(): void {
    for (const s of this.form.stations) for (const p of s.paths) this.path(s, p);
    for (const s of this.form.stations) this.seat(s);
  }

  /** The body bows over its hips to get in: from there to the crown it goes along the points, and its legs come after. */
  private path(s: StationDef, p: StationDef['paths'][number]): void {
    const { form } = this;
    const where = `station "${s.id}", path "${p.id}"`;
    const door = this.ways.find((w) => w.door?.id === p.door);
    const state = door?.open ?? form.rest;
    const solids = solidsAt(form, state);
    const up = this.uprightAt(p.points[0]!);
    const start = this.blocks(solids, p.points[0]!, up, CLOTHED, STEP);
    if (start) this.fault('path', where, `there is no room to stand where it begins: ${this.name(start)}`);
    const sat = unit(sub(s.eye, s.at));
    const hips = p.points.map((q, i) => (i === 0 ? add(q, up, 0.95) : q));
    const last = hips.length - 1;
    for (let i = 0; i < last; i++) {
      for (let t = 0; t <= 1; t += 0.1) {
        const at = add(hips[i]!, sub(hips[i + 1]!, hips[i]!), t);
        // They sit down over the last piece of the way; who lies down does so beside the bunk, and is under the one above only then.
        const down = s.pose === 'lie' ? i + 2 - last + t : i + 1 - last + t;
        const trunk = down <= 0 ? up : down >= 1 ? sat : unit(add(add([0, 0, 0], up, 1 - down), sat, down));
        const met = solids.find((x) => !x.def.hullOnly && gapTo(x.body, add(at, trunk, 0.25), add(at, trunk, 0.7), 0.12) < 0.12);
        if (!met) continue;
        this.fault('path', where, `${this.name(met)} is in the way between its points ${i + 1} and ${i + 2}${p.door ? ', with the door open' : ''}`);
        return;
      }
    }
    if (long(sub(p.points[last]!, s.at)) > 0.3) this.fault('path', where, `ends ${cm(long(sub(p.points[last]!, s.at)))} from the seat`);
  }

  private seat(s: StationDef): void {
    const where = `station "${s.id}"`;
    const head = add(s.eye, unit(sub(s.eye, s.at)), 0.05);
    const met = this.rest.find((x) => !x.def.hullOnly && gapTo(x.body, s.eye, head, 0.06) < 0.06);
    if (met) this.fault('path', where, `whoever is in it has the head in ${this.name(met)}`);
    const trunk = unit(sub(s.eye, s.at));
    const right = unit(cross(s.look, s.up));
    s.hands?.forEach((hand, i) => {
      const shoulder = add(add(s.at, trunk, 0.47), right, i === 0 ? -0.19 : 0.19);
      const far = long(sub(hand, shoulder));
      if (far > 0.63) this.fault('path', where, `its ${i === 0 ? 'left' : 'right'} grip is ${cm(far)} from the shoulder: an arm is 55 cm long to the wrist`);
    });
    s.feet?.forEach((foot, i) => {
      const far = long(sub(foot, s.at));
      if (far > 1.05) this.fault('path', where, `its ${i === 0 ? 'left' : 'right'} pedal is ${cm(far)} from the hips: a leg is 96 cm long`);
    });
  }

  // ----------------------------------------------------------------------------------------------------- rooms

  /** The state a room is there in, with its doors shut. */
  private stateOf(z: ZoneDef): State {
    return z.when ? { ...this.form.rest, ...z.when } : this.form.rest;
  }

  private rooms(): void {
    const { form } = this;
    const dirs = around(200);
    for (const z of form.zones) {
      if (!z.sealed) continue;
      const solids = solidsAt(form, this.stateOf(z));
      const open: V[] = [];
      const thin = new Map<string, number>();
      for (const { at } of z.pieces) {
        for (const d of dirs) {
          if (this.closed(at, d)) continue;
          const met = solids.flatMap((solid) => {
            const t = solid.def.hullOnly ? null : through(solid.body, at, d);
            return t ? [{ solid, ...t }] : [];
          }).sort((a, b) => b.far - a.far);
          // Bodies that touch one another are one wall; the thickest on the way is the room's.
          let wall = { deep: 0, near: Infinity, outer: met[0] };
          let best = wall;
          for (const t of met) {
            if (t.far < wall.near - 2e-3) wall = { deep: 0, near: Infinity, outer: t };
            wall.near = Math.min(wall.near, t.near);
            // Of 200 lines some go straight through any wall: the shortest way is its thickness.
            wall.deep = wall.outer!.far - wall.near;
            if (wall.deep >= best.deep) best = wall;
          }
          if (!best.outer) open.push(d);
          else if (best.deep < WALL - ROUNDED) {
            const name = this.name(best.outer.solid);
            thin.set(name, Math.min(best.deep, thin.get(name) ?? Infinity));
          }
        }
      }
      if (open.length > 0) this.fault('room', `room "${z.id}"`, `is not closed: ${open.length} of ${200 * z.pieces.length} lines from its middle get out, one of them towards ${at3(open[0]!)}`);
      for (const [name, deep] of thin) this.fault('room', name, `is ${cm(deep)} thick round the room "${z.id}": under ${cm(WALL)} the sun shines through its shadow`);
    }
  }

  /** Whether a line out of a room goes through a door, a pane or an opening for what is fastened there. */
  private closed(from: V, dir: V): boolean {
    const crosses = (middle: V, n: V, up: V, width: number, height: number): boolean => {
      const speed = dot(dir, n);
      if (Math.abs(speed) < 1e-9) return false;
      const t = dot(sub(middle, from), n) / speed;
      const off = sub(add(from, dir, t), middle);
      return t > 0 && Math.abs(dot(off, up)) < height / 2 + 0.06 && Math.abs(dot(off, cross(up, n))) < width / 2 + 0.06;
    };
    const { panes, sockets } = this.form;
    if (panes.some((p) => crosses(p.at, unit(p.normal), unit(p.up), p.width, p.height))) return true;
    return this.ways.some((w) => {
      const middle = add(w.sill, w.up, w.height / 2);
      return (w.door !== null || sockets.some((s) => long(sub(s.at, middle)) < Math.max(1, s.size / 2))) && crosses(middle, w.through, w.up, w.width, w.height);
    });
  }

  /** On foot from every doorway, seat and switch of a room to every other. */
  private wayThrough(): void {
    const { form } = this;
    const doorways = this.ways.filter((w) => w.height >= HATCH && w.width >= 2 * CLOTHED.r);
    for (const z of form.zones) {
      if (!z.up) continue;
      const up = unit(z.up);
      const who = this.person;
      const places: { name: string; p: V }[] = [];
      for (const w of doorways) {
        if (!w.rooms.includes(z)) continue;
        const inside = [-0.7, 0.7].map((t) => add(w.sill, w.through, t)).find((p) => within(z, add(p, up, 0.5), 0));
        if (inside) places.push({ name: w.name, p: inside });
      }
      for (const s of form.stations) for (const p of s.paths) if (within(z, add(p.points[0]!, up, 0.5), 0.05)) places.push({ name: `station "${s.id}"`, p: p.points[0]! });
      const uses = form.uses.map((u) => ({ u, at: xf.apply(placeAt(form, u.on, this.stateOf(z)), u.at) })).filter((x) => within(z, x.at, 0.05));
      if (places.length === 0 || places.length + uses.length < 2) continue;
      const solids = solidsAt(form, this.stateOf(z));
      // From the first of them one can stand at.
      const start = places.find((x) => !this.blocks(solids, x.p, up, who, STEP)) ?? places[0]!;
      const been = this.walk(z, up, who, solids, start.p);
      if (been === null) {
        this.notes.push(`the room "${z.id}" is too large to be walked through here`);
        continue;
      }
      for (const { name, p } of places) if (!been.some((q) => long(sub(q, p)) < 0.36)) this.fault('way', name, `cannot be walked to from ${start.name} by a body ${2 * who.r} m wide and ${who.h} m tall in the room "${z.id}"`);
      for (const { u, at } of uses) if (!been.some((q) => long(sub(add(q, up, 1.4), at)) < (u.reach ?? 2))) this.fault('way', `use "${u.id}"`, `is out of reach from everywhere one can walk to in the room "${z.id}"`);
    }
  }

  /** Every place of a room somebody gets to on foot, a tenth of a metre apart; null when there are too many. */
  private walk(z: ZoneDef, up: V, who: Person, solids: readonly StandingSolid[], from: V): V[] | null {
    const GRID = 0.1;
    const [e1, e2] = across(up);
    const down = add([0, 0, 0], up, -1);
    const floorAt = (p: V): V | null => {
      let best = Infinity;
      const eye = add(p, up, STEP);
      for (const s of solids) {
        if (s.def.hullOnly) continue;
        const t = through(s.body, eye, down);
        if (t && t.into && t.near < 2 * STEP && dot(t.into.n, up) > STEEPEST) best = Math.min(best, t.near);
      }
      return best === Infinity ? null : add(eye, down, best);
    };
    const start = floorAt(from) ?? from;
    const seen = new Set<string>();
    const been: V[] = [];
    const next: { i: number; j: number; p: V }[] = [{ i: 0, j: 0, p: start }];
    while (next.length > 0) {
      const { i, j, p } = next.pop()!;
      const height = dot(sub(p, start), up);
      const key = `${i},${j},${Math.round(height / 0.5)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (been.length > 400_000) return null;
      if (!within(z, add(p, up, 0.5), 0.1) || this.blocks(solids, p, up, who)) continue;
      been.push(p);
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const q = floorAt(add(add(add(start, e1, (i + di) * GRID), e2, (j + dj) * GRID), up, height));
        if (q) next.push({ i: i + di, j: j + dj, p: q });
      }
    }
    return been;
  }

  // ----------------------------------------------------------------------------------------- floors and the skin

  private skinAtRest: Skin | null = null;
  private restSkin(): Skin {
    return (this.skinAtRest ??= new Skin(this.pieces!.map((p, of) => ({ ...p.mesh, at: placeAt(this.form, p.joint, this.form.rest), of }))));
  }

  /** The sides of solids one stands on inside a room. */
  private readonly standing: { solid: StandingSolid; face: Face; up: V }[] = [];

  private floors(): void {
    const skin = this.restSkin();
    for (const solid of this.rest) {
      for (const face of solid.body.faces) {
        const mid = face.corners.reduce<V>((s, p) => add(s, p, 1 / face.corners.length), [0, 0, 0]);
        const up = this.uprightAt(mid);
        if (dot(face.n, up) < STEEPEST) continue;
        // A cushion gives, and nobody stands on one.
        const spots = spread(face, 0.2, 20).filter((p) => this.form.zones.some((z) => within(z, add(p, up, 0.3), 0.05)) && !this.form.stations.some((s) => long(sub(p, s.at)) < (s.pose === 'lie' ? 1.2 : 0.6)) && !this.blocks(this.rest, p, up, { r: 0.1, h: 1.5 }));
        if (spots.length === 0) continue;
        this.standing.push({ solid, face, up });
        this.meets(skin, spots, up, this.name(solid), 'floor');
      }
    }
    for (const d of this.form.drive) {
      if (d.when && Object.entries(d.when).some(([c, x]) => (this.form.rest[c] ?? 0) !== x)) continue;
      const m = placeAt(this.form, d.on, this.form.rest);
      const corners = d.outline.map((p) => xf.apply(m, p));
      this.meets(skin, spread({ corners }, 1, 20), unit(cross(sub(corners[1]!, corners[0]!), sub(corners[2]!, corners[0]!))), `drive "${d.id}"`, 'patch');
    }
  }

  /** The floor that is seen is the floor that is stood on. */
  private meets(skin: Skin, spots: readonly V[], up: V, where: string, what: string): void {
    let [worst, bad, bare] = [0, 0, 0];
    for (const p of spots) {
      const off = skin.hits(add(p, up, 0.3), add([0, 0, 0], up, -1), 0.6).map((h) => 0.3 - h.at).sort((a, b) => Math.abs(a) - Math.abs(b))[0];
      if (off === undefined) bare++;
      else if (Math.abs(off) > TOUCH) {
        bad++;
        if (Math.abs(off) > Math.abs(worst)) worst = off;
      }
    }
    if (bare > 0) this.fault('floor', where, `nothing is drawn within 30 cm of its ${what} at ${bare} of ${spots.length} places`);
    if (bad > 0) this.fault('floor', where, `the ${what} that is drawn lies ${cm(Math.abs(worst))} ${worst < 0 ? 'under' : 'over'} the one that is stood on, at ${bad} of ${spots.length} places`);
  }

  /** What stops a hand or a hull is seen, and what is seen stops them. */
  private skin(): void {
    const skin = this.restSkin();
    const overFloor = (p: V): boolean =>
      this.standing.some(({ face, up }) => {
        const over = dot(sub(p, face.corners[0]!), face.n);
        return over > 0.01 && over < 2.5 && face.corners.every((c, i) => dot(cross(unit(sub(face.corners[(i + 1) % face.corners.length]!, c)), up), sub(p, c)) < 0.05);
      });
    for (const s of this.rest) {
      let worst: { by: number; p: V } | null = null;
      for (const f of s.body.faces) {
        for (const p of spread(f, 0.3, 30)) {
          const allowed = !s.def.hullOnly && overFloor(add(p, f.n, 0.02)) ? 0.05 : 0.2;
          if (worst && worst.by >= 1) break;
          const by = skin.distance(p, 1);
          if (by <= allowed || (worst && by <= worst.by) || skin.holds(p)) continue;
          if (this.rest.some((o) => o !== s && !o.def.hullOnly && gapTo(o.body, p, p, 1e-3) === 0)) continue;
          worst = { by, p };
        }
      }
      if (worst) this.fault('skin', this.name(s), `stands ${worst.by >= 1 ? 'over 1 m' : cm(worst.by)} out of everything that is drawn, at ${at3(worst.p)}: one would run into nothing`);
    }
    if (this.form.solids.length === 0) return;
    for (const p of this.pieces!) {
      if (p.soft) continue;
      const m = placeAt(this.form, p.joint, this.form.rest);
      const { positions: P, indices: I } = p.mesh;
      const n = I.length / 3;
      let worst: { by: number; p: V } | null = null;
      for (let k = 0; k < Math.min(n, 400); k++) {
        const t = Math.floor((k * n) / Math.min(n, 400)) * 3;
        const c = [0, 1, 2].map((a) => (P[I[t]! * 3 + a]! + P[I[t + 1]! * 3 + a]! + P[I[t + 2]! * 3 + a]!) / 3) as V;
        const q = xf.apply(m, c);
        let by = Infinity;
        for (const s of this.rest) if ((by = Math.min(by, gapTo(s.body, q, q, by))) <= 0.2) break;
        if (by > 0.2 && by > (worst?.by ?? 0)) worst = { by, p: q };
      }
      if (worst) this.fault('skin', p.name, `is drawn ${cm(worst.by)} from every solid, at ${at3(worst.p)}: one would go through it`);
    }
  }

  private meshes(): void {
    for (const p of this.pieces!) {
      const r = checkMesh(p.mesh);
      const wrong = [
        [r.badNormals, 'bad normals'], [r.badTangents, 'bad tangents'], [r.degenerate, 'triangles without a size'], [r.flipped, 'triangles turned inside out'],
        [r.leaks.length, `bodies that are not closed (${r.leaks.map((l) => l[1]).join(', ')})`], [r.insideOut.length, 'bodies inside out'],
      ].filter(([n]) => (n as number) > 0);
      if (wrong.length > 0) this.fault('mesh', p.name, wrong.map(([n, what]) => `${n} ${what}`).join(', '));
    }
  }

  private budget(): void {
    const { part } = this.thing;
    const model = part.look!.model;
    if (!('kit' in model)) return;
    const { name, triangles, materials } = budgetOf(this.thing);
    // Where the coarse levels are drawn nobody sees into a room.
    const levels = ([0, 1, 2, 3] as const).map((level) => makeLook(model.kit, level, part.id).filter((m) => level < 2 || m.zone === null));
    levels.forEach((meshes, level) => {
      const n = trianglesOf(meshes);
      if (n > triangles[level]!) this.fault('budget', `level ${level}`, `${n} triangles, where ${name} has ${triangles[level]}`);
    });
    const used = new Set(levels[0]!.flatMap((m) => m.mesh.materialIds));
    if (used.size > materials) this.fault('budget', 'materials', `${used.size}, where ${name} has ${materials}: ${[...used].join(', ')}`);
  }

  // ----------------------------------------------------------------------------------------- wheels, mass, floats

  /** What wheels roll on lies on what carries them. */
  private drives(): void {
    for (const d of this.form.drive) {
      const state = d.when ? { ...this.form.rest, ...d.when } : this.form.rest;
      const solids = solidsAt(this.form, state);
      const m = placeAt(this.form, d.on, state);
      const corners = d.outline.map((p) => xf.apply(m, p));
      const up = unit(cross(sub(corners[1]!, corners[0]!), sub(corners[2]!, corners[0]!)));
      let [worst, bare] = [0, 0];
      const spots = spread({ corners }, 1, 20);
      for (const p of spots) {
        const top = Math.max(...solids.map((s) => through(s.body, add(p, up, 0.3), add([0, 0, 0], up, -1))).map((t) => (t && t.near < 0.6 ? 0.3 - t.near : -Infinity)));
        if (top === -Infinity) bare++;
        else if (Math.abs(top) > Math.abs(worst)) worst = top;
      }
      if (bare > 0) this.fault('floor', `drive "${d.id}"`, `has no solid under it at ${bare} of ${spots.length} places`);
      if (Math.abs(worst) > 0.02) this.fault('floor', `drive "${d.id}"`, `lies ${cm(Math.abs(worst))} ${worst > 0 ? 'under' : 'over'} the solids that carry it`);
    }
  }

  private physics(): void {
    const { part } = this.thing;
    const { min, max } = this.form.envelope;
    if (part.comOffset.some((x, a) => x < min[a]! || x > max[a]!)) this.fault('physics', 'comOffset', `the centre of mass at ${at3(part.comOffset)} is outside the envelope`);
    const shape = part.inertiaShape;
    if (shape.kind === 'tensor') {
      const [a, b, c] = [...shape.i].sort((x, y) => x - y) as V;
      if (!(a > 0)) this.fault('physics', 'inertiaShape', `a moment of ${a}: it would turn without being pushed`);
      if (c > a + b) this.fault('physics', 'inertiaShape', `no body has moments of ${shape.i.join(', ')}: the largest is over the sum of the others`);
    } else if (![shape.r, shape.h, ...(shape.size ?? [])].every((x) => x === undefined || x > 0)) this.fault('physics', 'inertiaShape', 'has a side of no length: it would turn without being pushed');
    for (const m of part.modules) {
      if (m.type === 'wheels') this.wheels(m);
      if (m.type === 'hull') this.floats(m);
    }
  }

  /** On level ground the springs that carry it stand where the form draws them at rest, whatever it weighs there. */
  private wheels(m: Extract<PartDef['modules'][number], { type: 'wheels' }>): void {
    const { form, thing } = this;
    const loads: { id: string; at: V; k: number; travel: number }[] = [];
    for (const w of m.wheels) {
      const j = form.joints.find((x) => x.channel === `${w.id}.travel`);
      if (!j) {
        this.fault('physics', `wheel "${w.id}"`, `no joint of the form listens to "${w.id}.travel": it would be drawn standing still`);
        continue;
      }
      const hub = placeAt(form, j.id, { ...form.rest, [j.channel]: 0 });
      const off = long(sub([hub[3]!, hub[7]!, hub[11]!], w.at));
      if (off > 0.02) this.fault('physics', `wheel "${w.id}"`, `rolls ${cm(off)} from where the form draws it, hanging free`);
      loads.push({ id: w.id, at: w.at, k: w.spring, travel: jointPosition(j, form.rest[j.channel] ?? 0) });
    }
    if (loads.length < 3) return;
    // Spring forces k (z + a x + b y) that hold a weight of 1 over the centre of mass.
    const [cx, cy] = [thing.part.comOffset[0], thing.part.comOffset[1]];
    const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (const { at, k } of loads) {
      const row = [1, at[0] - cx, at[1] - cy];
      for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) A[r]![c]! += k * row[r]! * row[c]!;
    }
    const s = solve3(A, [1, 0, 0]);
    if (!s) return;
    const perG = loads.map(({ at }) => s[0]! + s[1]! * (at[0] - cx) + s[2]! * (at[1] - cy));
    // Which world it was drawn on is its author's to choose.
    const g = Math.max(0, perG.reduce((n, x, i) => n + x * loads[i]!.travel, 0) / perG.reduce((n, x) => n + x * x, 0));
    loads.forEach(({ id, travel }, i) => {
      const off = travel - perG[i]! * g;
      if (Math.abs(off) > 0.02) this.fault('physics', `wheel "${id}"`, `at rest it stands ${cm(Math.abs(off))} too ${off > 0 ? 'high' : 'low'} for level ground and the weight on it`);
    });
  }

  /** She lies in the water as she is drawn: her keel where her stability has it, and no more of her under it than her weight pushes aside. */
  private floats(m: Extract<PartDef['modules'][number], { type: 'hull' }>): void {
    const { part } = this.thing;
    const { length, beam, draught, cwp } = m.waterline;
    const keel = Math.min(...this.rest.map((s) => s.body.min[2]));
    const off = keel - (part.comOffset[2] - m.kg);
    if (Math.abs(off) > 0.05) this.fault('physics', 'module "hull"', `her keel is drawn ${cm(Math.abs(off))} ${off > 0 ? 'over' : 'under'} where her centre of mass and "kg" put it`);
    const sinks = part.dryMass / (SEA_WATER * length * beam * cwp);
    if (sinks > draught + 0.05) this.fault('physics', 'module "hull"', `her weight sinks a waterplane of ${length} x ${beam} m by ${sinks.toFixed(2)} m, and she is to draw ${draught} m`);
  }
}

/** kg/m^3. */
const SEA_WATER = 1025;

const turnedAxis = (j: JointDef): V => {
  // The pose of a joint has its own turn in it; its axis is told before that.
  const { turn } = j;
  if (!turn) return j.axis;
  const [x, y, z, w] = turn;
  const q: V = [-x, -y, -z];
  const t = cross(q, j.axis);
  return add(add(j.axis, t, 2 * w), cross(q, t), 2);
};

/** The corners of a mesh, where it stands. */
function cornersOf(mesh: BuiltMesh, m: Xf): V[] {
  const P = mesh.positions;
  return Array.from({ length: P.length / 3 }, (_, i) => xf.apply(m, [P[i * 3]!, P[i * 3 + 1]!, P[i * 3 + 2]!]));
}

const channelAtRest = (form: FormDef, joint: string): State => {
  const channel = form.joints.find((j) => j.id === joint)?.channel;
  return channel ? { [channel]: form.rest[channel] ?? 0 } : {};
};

export const trianglesOf = (meshes: readonly { mesh: BuiltMesh }[]): number => meshes.reduce((n, m) => n + m.mesh.indices.length / 3, 0);

/** What may be spent on a thing: triangles at levels 0 to 3, and materials, for each is a draw call. */
export interface Budget {
  name: string;
  triangles: readonly [number, number, number, number];
  materials: number;
}
const BUDGETS = {
  car: { name: 'a car or a pallet', triangles: [15_000, 4_000, 1_200, 300], materials: 8 },
  aircraft: { name: 'an aircraft', triangles: [25_000, 6_000, 1_600, 300], materials: 10 },
  module: { name: 'a module or a lander', triangles: [20_000, 5_000, 1_300, 300], materials: 12 },
  boat: { name: 'a small ship', triangles: [30_000, 8_000, 2_000, 300], materials: 10 },
  ship: { name: 'a ship', triangles: [80_000, 20_000, 5_000, 300], materials: 14 },
} as const satisfies Record<string, Budget>;

export function budgetOf({ part, kind }: Pick<Thing, 'part' | 'kind'>): Budget {
  const { envelope, zones } = part.form!;
  const longest = Math.max(...sub(envelope.max, envelope.min));
  if (kind === 'sea') return longest > 60 ? BUDGETS.ship : BUDGETS.boat;
  if (kind === 'aircraft') return BUDGETS.aircraft;
  if (kind === 'ground') return zones.length > 0 ? BUDGETS.module : BUDGETS.car;
  return zones.length > 0 || longest > 4 ? BUDGETS.module : BUDGETS.car;
}

/** Three equations with three unknowns; null when they have no one answer. */
function solve3(A: readonly (readonly number[])[], b: readonly number[]): V | null {
  const det = (m: readonly (readonly number[])[]): number => dot(m[0] as V, cross(m[1] as V, m[2] as V));
  const d = det(A);
  if (Math.abs(d) < 1e-9 * Math.max(...A.flat().map(Math.abs)) ** 2) return null;
  return [0, 1, 2].map((c) => det(A.map((row, r) => row.map((x, k) => (k === c ? b[r]! : x)))) / d) as V;
}

/** Everything that is wrong with a thing, each fault with the entry of its files that has it. */
export const checkThing = (thing: Thing): Report => new Check(thing).run();
