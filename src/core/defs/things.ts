/**
 * THINGS FROM THEIR FILES. `data/defs/things/<id>/` states a thing in three: form.json (its shape as people, wheels, doors and
 * the drawing know it), physics.json (masses, tanks, modules, impact zones) and look.json (picture and voice; may be missing,
 * then it is drawn from its solids). `data/defs/kits/<id>.json` are pieces many things share: a wheel, a seat, a door ring.
 * Here the kits are put in, walls and floors cut, every name looked up, and the result made a `PartDef` like any other.
 *
 * A folder of the name of a part in data/defs/parts gives that part its form and its look; its numbers stay in the part's file.
 *
 * Pure. Whatever is wrong is a `ThingError` with the file, the list, the entry and what was expected.
 *
 * What a loaded library holds is hashed on the server and on every page, and the last digit of a sine is not the same in all
 * browsers: every length, direction and turn worked out here is rounded.
 */
import type { CollisionShapeDef, ContactPointDef, MaterialLibrary, ModuleDef, PartDef, PartVisualDef, SurfaceLibrary } from '../contracts/defs';
import type { DoorDef, DriveDef, FormDef, FormSource, JointDef, JointSource, KitDef, KitUse, LookDef, LookPiece, LookPieceSource, LookSource, PaneDef, PhysicsDef, SolidDef, StationDef, StationSource, WallDef } from '../contracts/form';
import type { QuatTuple } from '../math/quat';
import type { Vec3Tuple } from '../math/vec3';
import { add, cross, cutOutline, cutWall, dot, type WallCell } from '../form/cut';
import { jointPosition } from '../form/pose';
import { DEG } from '../math/scalar';
import { moduleProblem } from './moduleKinds';
import { ENVELOPE, FORM_LISTS, isObject, KIT, KIT_USE, LOOK, PHYSICS, PIECE, REST, type FormList } from './formFields';

export class ThingError extends Error {
  constructor(
    readonly file: string,
    readonly what: string,
  ) {
    super(`${file}: ${what}`);
    this.name = 'ThingError';
  }
}

/** Most kits inside each other, joints on each other, solids of one thing, corners of a patch wheels roll on. */
const KITS_DEEP = 3;
const JOINTS_DEEP = 6;
const SOLIDS_MOST = 400;
const PATCH_CORNERS = 12;

/** The ids other files give a meaning to. A table that is left out is not asked: nobody has written it yet. */
export interface KnownNames {
  surfaces?: SurfaceLibrary;
  resources?: ReadonlySet<string>;
  /** Control profiles of stations; rooms' sounds; lamps, of rooms too; sources of sound; tyres. */
  profiles?: ReadonlySet<string>;
  rooms?: ReadonlySet<string>;
  lamps?: ReadonlySet<string>;
  sounds?: ReadonlySet<string>;
  tyres?: ReadonlySet<string>;
  materials?: MaterialLibrary;
}

/** A form with its kits put in, and what only the look needs of them. */
export interface ExpandedForm {
  form: FormDef;
  /** Its walls and what their openings left of them: the cells its solids are made of. */
  walls: { def: WallDef; cells: WallCell[] }[];
  /** Pieces its kits bring, each with the name of the use it came with. */
  pieces: { use: string; piece: LookPiece }[];
  /** Names of its uses of kits. */
  uses: string[];
  /** What is allowed and looks like a slip: a door in no wall of a thing that has walls. */
  warnings: string[];
}

/** things/<id>/physics.json. Without a name it is called by its id; a whole vehicle of one part is the common case. */
export type PhysicsSource = Omit<PhysicsDef, 'thermal'> & Partial<Pick<PhysicsDef, 'thermal'>> & { name?: string; category?: PartDef['category'] };

type Entry = Record<string, unknown>;
type Lists = Record<FormList, Entry[]>;
interface Gathered {
  lists: Lists;
  rest: Record<string, number>;
  pieces: { use: string; piece: LookPiece }[];
}

const LIST_NAMES = Object.keys(FORM_LISTS) as FormList[];
/** Lists whose entries can ride on a joint. A kit that brings anything else stands on the thing itself. */
const RIDES: ReadonlySet<FormList> = new Set<FormList>(['joints', 'solids', 'walls', 'drive', 'ladders', 'marks', 'rails', 'uses']);

const finest = (x: number, per: number): number => Math.round(x * per) / per + 0;
const length = (x: number): number => finest(x, 1e5);
const share = (x: number): number => finest(x, 1e7);

// ------------------------------------------------------------------------------------- where a kit is put

/** The way from a kit's own axes into its user's: a turn, a step, and for the second of a pair a mirror at x = 0. */
interface Placing {
  mirrored: boolean;
  turn: QuatTuple;
  point(p: Vec3Tuple): Vec3Tuple;
  /** Not made one long. */
  carry(d: Vec3Tuple): Vec3Tuple;
  direction(d: Vec3Tuple): Vec3Tuple;
}

/** Quarter turns are exact. */
function cosSin(deg: number): [number, number] {
  const q = deg / 90;
  if (Number.isInteger(q)) return ([[1, 0], [0, 1], [-1, 0], [0, -1]] as [number, number][])[((q % 4) + 4) % 4]!;
  return [Math.cos(deg * DEG), Math.sin(deg * DEG)];
}

const mulQuat = (a: QuatTuple, b: QuatTuple): QuatTuple => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
/** Turned about x first, then y, then z. */
function quatOf([x, y, z]: Vec3Tuple): QuatTuple {
  const half = (deg: number): [number, number] => [Math.cos((deg * DEG) / 2), Math.sin((deg * DEG) / 2)];
  const [[cx, sx], [cy, sy], [cz, sz]] = [half(x), half(y), half(z)];
  return mulQuat(mulQuat([0, 0, sz, cz], [0, sy, 0, cy]), [sx, 0, 0, cx]);
}
const mirroredQuat = (q: QuatTuple): QuatTuple => [q[0], -q[1], -q[2], q[3]];
const roundedQuat = (q: QuatTuple): QuatTuple => {
  const s = q[3] < 0 ? -1 : 1;
  return [share(s * q[0]), share(s * q[1]), share(s * q[2]), share(s * q[3])];
};

function turning([x, y, z]: Vec3Tuple): (p: Vec3Tuple) => Vec3Tuple {
  const [[cx, sx], [cy, sy], [cz, sz]] = [cosSin(x), cosSin(y), cosSin(z)];
  return ([a, b, c]) => {
    const [b1, c1] = [cx * b - sx * c, sx * b + cx * c];
    const [a2, c2] = [cy * a + sy * c1, -sy * a + cy * c1];
    return [cz * a2 - sz * b1, sz * a2 + cz * b1, c2];
  };
}

function placing(at: Vec3Tuple, rotDeg: Vec3Tuple, mirrored: boolean): Placing {
  const R = turning(rotDeg);
  const M = (p: Vec3Tuple): Vec3Tuple => (mirrored ? [-p[0], p[1], p[2]] : p);
  const carry = (d: Vec3Tuple): Vec3Tuple => M(R(d));
  return {
    mirrored,
    turn: quatOf(rotDeg),
    carry,
    point: (p) => {
      const q = M(add(R(p), at));
      return [length(q[0]), length(q[1]), length(q[2])];
    },
    direction: (d) => {
      const q = carry(d);
      const l = Math.sqrt(dot(q, q));
      return [share(q[0] / l), share(q[1] / l), share(q[2] / l)];
    },
  };
}
const NOWHERE: Vec3Tuple = [0, 0, 0];
const AS_IT_IS = placing(NOWHERE, NOWHERE, false);
/** What rides on a joint of its own kit stays in that joint's axes; only the mirror goes through. */
const ON_ITS_JOINT = placing(NOWHERE, NOWHERE, true);

type Move = (x: never, f: Placing) => unknown;
const point: Move = (x: Vec3Tuple, f) => f.point(x);
const direction: Move = (x: Vec3Tuple, f) => f.direction(x);
const points: Move = (x: Vec3Tuple[], f) => x.map(f.point);
/** In a mirror an outline runs the other way round, and the side things stand on would be its underside. */
const outline = (x: Vec3Tuple[], f: Placing): Vec3Tuple[] => (f.mirrored ? x.map(f.point).reverse() : x.map(f.point));
/** The left one of a mirrored pair is the right one's image. */
const pair: Move = (x: [Vec3Tuple, Vec3Tuple], f) => (f.mirrored ? [f.point(x[1]), f.point(x[0])] : [f.point(x[0]), f.point(x[1])]);

/** How each field that is a place or a direction moves with its entry. What is not named stays. */
const MOVES: { readonly [K in FormList]: Readonly<Record<string, Move>> } = {
  joints: { at: point, axis: direction },
  solids: { at: point, axis: direction, points },
  walls: { at: point, u: direction, v: direction, axis: direction, zero: direction, out: direction, up: direction },
  drive: { outline, holes: (x: Vec3Tuple[][], f) => x.map((h) => outline(h, f)), axis: points },
  ladders: { from: point, to: point, out: direction, foot: point, head: point },
  doors: { at: point, up: direction },
  zones: { up: direction },
  stations: { eye: point, look: direction, up: direction, at: point, hands: pair, feet: pair, paths: (x: StationDef['paths'], f) => x.map((p) => ({ ...p, points: p.points.map(f.point) })) },
  sockets: { at: point, out: direction, up: direction },
  marks: { at: point, out: direction },
  rails: { points },
  uses: { at: point },
  panes: { at: point, normal: direction, up: direction },
  contactPoints: { pos: point },
};

/** The three edges of a box after its turns, halved, and its size when they still run along the axes. */
function turnedBox(size: Vec3Tuple, rotDeg: Vec3Tuple, f: Placing): { edges: Vec3Tuple[]; size: Vec3Tuple | null } {
  const R = turning(rotDeg);
  const edges = [0, 1, 2].map((a) => f.carry(R([a === 0 ? size[0] / 2 : 0, a === 1 ? size[1] / 2 : 0, a === 2 ? size[2] / 2 : 0])));
  const straight = edges.every((e) => e.filter((c) => Math.abs(c) > 1e-9).length === 1);
  return { edges, size: straight ? ([0, 1, 2].map((a) => length(2 * edges.reduce((s, e) => s + Math.abs(e[a]!), 0))) as Vec3Tuple) : null };
}

const SIGNS = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [i & 1 ? 1 : -1, i & 2 ? 1 : -1, i & 4 ? 1 : -1] as const);

function movedSolid(e: Entry, f: Placing): Entry {
  if (e['kind'] !== 'box') return e;
  const { rotDeg, ...box } = e as unknown as Extract<SolidDef, { kind: 'box' }>;
  const { edges, size } = turnedBox(box.size, rotDeg ?? NOWHERE, f);
  if (size !== null) return { ...box, size };
  const { at, size: _size, ...rest } = box;
  return { ...rest, kind: 'hull', points: SIGNS.map((s) => add(add(add(at, edges[0]!, s[0]), edges[1]!, s[1]), edges[2]!, s[2]).map(length) as Vec3Tuple) };
}

/** A wall seen in a mirror: the directions its cells are counted in turn over with it, so its thickness stays on its inner side. */
function movedWall(e: Entry, f: Placing): Entry {
  if (!f.mirrored) return e;
  const w = e as unknown as WallDef;
  const back = (width: number): WallDef['openings'] => w.openings.map((o) => (typeof o === 'string' ? o : [width - o[2], o[1], width - o[0], o[3]]));
  if (w.kind !== 'flat') return { ...w, openings: back(0) };
  const u = w.u.map((c) => -c + 0) as Vec3Tuple;
  return { ...w, at: add(w.at, w.u, w.size[0]).map(length), u, openings: back(w.size[0]) };
}

// ------------------------------------------------------------------------------------------ names in a form

type NameKind = 'joint' | 'zone' | 'door' | 'opening';
type Naming = (kind: NameKind, id: string, field: string) => string;
type SetPoints = { joint: string; to: number | string }[];

const zonesOf = (e: Entry, name: Naming): Entry => ({ zoneA: name('zone', e['zoneA'] as string, 'zoneA'), zoneB: name('zone', e['zoneB'] as string, 'zoneB') });
const setOf = (set: SetPoints, name: Naming, field: string): SetPoints => set.map((s) => ({ ...s, joint: name('joint', s.joint, field) }));

/** The names an entry gives of others of its form, by the fields that hold them. Asked once to give them their full names and once to look them up. */
const NAMED: { readonly [K in FormList]?: (e: Entry, name: Naming) => Entry } = {
  joints: (e, name) => ({ parent: e['parent'] === '' ? '' : name('joint', e['parent'] as string, 'parent') }),
  walls: (e, name) => ({ openings: (e['openings'] as WallDef['openings']).map((o) => (typeof o === 'string' ? name('opening', o, 'openings') : o)) }),
  doors: (e, name) => ({ ...zonesOf(e, name), joint: e['joint'] === null ? null : name('joint', e['joint'] as string, 'joint') }),
  panes: zonesOf,
  stations: (e, name) => ({
    ...(typeof e['handsOn'] === 'string' ? { handsOn: name('joint', e['handsOn'], 'handsOn') } : {}),
    paths: (e['paths'] as StationDef['paths']).map((p) => (p.door === null ? p : { ...p, door: name('door', p.door, 'paths') })),
  }),
  uses: (e, name) => {
    const back = e['back'] as { label: string; set: SetPoints } | undefined;
    return { ...(e['set'] === undefined ? {} : { set: setOf(e['set'] as SetPoints, name, 'set') }), ...(back === undefined ? {} : { back: { ...back, set: setOf(back.set, name, 'back') } }) };
  },
};

function named(list: FormList, e: Entry, name: Naming): Entry {
  return { ...e, ...(e['on'] === undefined ? {} : { on: name('joint', e['on'] as string, 'on') }), ...NAMED[list]?.(e, name) };
}

// ---------------------------------------------------------------------------------------------- expansion

/** "[-]$name[*k][+k]" of a kit's parameter. */
const PARAMETER = /^(-?)\$([A-Za-z][\w-]*?)(?:\*(-?\d+(?:\.\d+)?))?(?:\+(-?\d+(?:\.\d+)?))?$/;

function filled(x: unknown, args: Readonly<Record<string, unknown>>, bad: (what: string) => never): unknown {
  if (Array.isArray(x)) return x.map((v) => filled(v, args, bad));
  if (isObject(x)) return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, filled(v, args, bad)]));
  if (typeof x !== 'string' || !x.includes('$')) return x;
  const m = PARAMETER.exec(x);
  if (m === null) return bad(`"${x}" is not "[-]$name[*k][+k]"`);
  const [, minus, name, times, plus] = m;
  if (!Object.hasOwn(args, name!)) return bad(`"${x}" names no parameter of the kit (${Object.keys(args).join(', ') || 'it has none'})`);
  const value = args[name!];
  if (typeof value === 'number') return length((minus ? -value : value) * (times === undefined ? 1 : Number(times)) + (plus === undefined ? 0 : Number(plus)));
  return minus || times !== undefined || plus !== undefined ? bad(`"${x}" reckons with ${JSON.stringify(value)}, which is no number`) : value;
}

class Expansion {
  /** Where each entry was written, for what is found wrong with it later. */
  private readonly origin = new WeakMap<object, { file: string; place: string }>();

  constructor(
    private readonly kits: Readonly<Record<string, KitDef>>,
    private readonly file: string,
  ) {}

  refuse(e: object, what: string): never {
    const from = this.origin.get(e);
    if (from === undefined) throw new ThingError(this.file, what);
    throw new ThingError(from.file, `${from.place}: ${what}${from.file === this.file ? '' : ` (as ${this.file} uses it)`}`);
  }

  /** `copy`, known by the place `original` was written at. */
  from<T extends object>(copy: T, original: object): T {
    const from = this.origin.get(original);
    if (from !== undefined) this.origin.set(copy, from);
    return copy;
  }

  /** The entries a source states itself, checked, and those of the kits it uses. `source` has its parameters filled in. */
  gather(source: Entry, look: readonly unknown[], file: string, depth: number): Gathered {
    const bad = (what: string): never => {
      throw new ThingError(file, what);
    };
    const lists = Object.fromEntries(LIST_NAMES.map((l) => [l, [] as Entry[]])) as Lists;
    for (const k of Object.keys(source)) {
      if (k !== 'kits' && k !== 'rest' && !Object.hasOwn(FORM_LISTS, k)) bad(`"${k}" is no list of a form (kits, rest, ${LIST_NAMES.join(', ')})`);
    }
    for (const list of LIST_NAMES) {
      const entries = source[list] ?? [];
      if (!Array.isArray(entries)) return bad(`"${list}" must be a list`);
      entries.forEach((raw: unknown, i) => {
        const place = isObject(raw) && typeof raw['id'] === 'string' && raw['id'] !== '' ? `${list} "${raw['id']}"` : `${list}[${i}]`;
        const wrong = FORM_LISTS[list](raw, '');
        if (wrong !== null) bad(`${place}: ${wrong}`);
        const e = this.move(list, raw as Entry, AS_IT_IS, (what) => bad(`${place}: ${what}`));
        this.origin.set(e, { file, place });
        lists[list].push(e);
      });
    }
    const rest = source['rest'] ?? {};
    const wrong = REST(rest, 'rest');
    if (wrong !== null) bad(wrong);
    const out: Gathered = { lists, rest: { ...(rest as Record<string, number>) }, pieces: look.flatMap((p, i) => spreadPiece(p, `look[${i}]`, file)).map((piece) => ({ use: '', piece })) };
    const uses = source['kits'] ?? [];
    if (!Array.isArray(uses)) return bad('"kits" must be a list');
    uses.forEach((u: unknown, i) => this.use(u, i, out, file, depth));
    return out;
  }

  private move(list: FormList, e: Entry, f: Placing, bad: (what: string) => never): Entry {
    const moves = MOVES[list];
    const o: Entry = {};
    for (const [k, x] of Object.entries(e)) o[k] = x === null || moves[k] === undefined ? x : moves[k](x as never, f);
    if (list === 'solids') return movedSolid(o, f);
    if (list === 'walls') return movedWall(o, f);
    if (list === 'zones') {
      o['pieces'] = (e['pieces'] as { at: Vec3Tuple; size: Vec3Tuple }[]).map((p) => {
        const { size } = turnedBox(p.size, NOWHERE, f);
        return size === null ? bad('a room turns by quarter turns only') : { at: f.point(p.at), size };
      });
    }
    return o;
  }

  /** A joint in its user's axes. A hinge or spin of the second of a pair turns as in a mirror, unless it keeps its sense. */
  private moveJoint(e: Entry, f: Placing, inside: boolean): Entry {
    const j = e as unknown as JointSource;
    const o = this.move('joints', e, f, (what) => this.refuse(e, what));
    if (f.mirrored && j.type !== 'slide' && j.sense !== 'same') o['axis'] = (o['axis'] as Vec3Tuple).map((c) => -c + 0);
    let turn = j.turn ?? ([0, 0, 0, 1] as QuatTuple);
    if (!inside) turn = mulQuat(f.turn, turn);
    turn = roundedQuat(f.mirrored ? mirroredQuat(turn) : turn);
    if (turn[3] < 1) o['turn'] = turn;
    else delete o['turn'];
    return o;
  }

  private use(raw: unknown, index: number, into: Gathered, file: string, depth: number): void {
    const place = isObject(raw) && typeof raw['as'] === 'string' ? `kits "${raw['as']}"` : `kits[${index}]`;
    const bad = (what: string): never => {
      throw new ThingError(file, `${place}: ${what}`);
    };
    const wrong = KIT_USE(raw, '');
    if (wrong !== null) bad(wrong);
    const u = raw as KitUse & { at?: Vec3Tuple; rotDeg?: Vec3Tuple };
    const kit = this.kits[u.kit];
    if (kit === undefined) return bad(`there is no kit "${u.kit}" (${Object.keys(this.kits).join(', ')})`);
    if (depth >= KITS_DEEP) bad(`kits are nested over ${KITS_DEEP} deep`);
    const kitFile = `kits/${kit.id}.json`;
    for (const k of Object.keys(u.args ?? {})) if (!Object.hasOwn(kit.params, k)) bad(`kit "${u.kit}" has no parameter "${k}" (${Object.keys(kit.params).join(', ')})`);
    const args = { ...kit.params, ...u.args };
    const fill = (x: unknown, what: string): unknown =>
      filled(x, args, (why) => {
        throw new ThingError(kitFile, `${what}: ${why}`);
      });
    const form = Object.fromEntries(Object.entries(kit.form ?? {}).map(([k, x]) => [k, Array.isArray(x) ? x.map((e, i) => fill(e, `${k}[${i}]`)) : fill(x, k)]));
    const inner = this.gather(form, (kit.look ?? []).map((p, i) => fill(p, `look[${i}]`)), kitFile, depth + 1);

    if (u.on !== undefined) {
      for (const list of LIST_NAMES) if (!RIDES.has(list) && inner.lists[list].length > 0) bad(`it stands "on" a joint, and its ${list} ride on none`);
    }
    const ids = (list: FormList): Set<string> => new Set(inner.lists[list].map((e) => e['id'] as string));
    const own: Record<NameKind, Set<string>> = { joint: ids('joints'), zone: ids('zones'), door: ids('doors'), opening: new Set([...ids('doors'), ...ids('panes')]) };

    for (let i = 0; i < (u.repeat?.count ?? 1); i++) {
      for (const mirrored of u.mirror ? [false, true] : [false]) {
        const as = `${u.as}${u.repeat ? `-${i + 1}` : ''}${u.mirror ? (mirrored ? '-r' : '-l') : ''}`;
        const full = (id: string): string => (id === '' ? as : `${as}.${id}`);
        // A channel of the kit's own begins with a dot until the thing itself is reached: only then is its whole name known.
        const channel = (c: string): string => (c.startsWith('.') ? `${depth > 0 ? '.' : ''}${as}${c}` : c);
        const channels = <T>(of: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(of).map(([c, x]) => [channel(c), x]));
        const f = placing(add(u.at ?? NOWHERE, u.repeat?.step ?? NOWHERE, i), u.rotDeg ?? NOWHERE, mirrored);
        const riding = mirrored ? ON_ITS_JOINT : AS_IT_IS;
        const name: Naming = (kind, id) => (own[kind].has(id) ? full(id) : id);

        for (const list of LIST_NAMES) {
          for (const e of inner.lists[list]) {
            const rider = list === 'joints' ? e['parent'] : e['on'];
            const inside = typeof rider === 'string' && own.joint.has(rider);
            const at = inside ? riding : f;
            let o = named(list, list === 'joints' ? this.moveJoint(e, at, inside) : this.move(list, e, at, (what) => this.refuse(e, what)), name);
            if (typeof o['id'] === 'string') o['id'] = full(o['id']);
            if (list === 'joints') o = { ...o, parent: o['parent'] === '' ? (u.on ?? '') : o['parent'], channel: channel(o['channel'] as string) };
            else if (o['on'] === undefined && u.on !== undefined) o['on'] = u.on;
            if (o['when'] !== undefined) o['when'] = channels(o['when'] as Record<string, 0 | 1>);
            into.lists[list].push(this.from(o, e));
          }
        }
        // What the user says of a channel of the kit holds over what the kit says.
        into.rest = { ...channels(inner.rest), ...into.rest };
        for (const { piece } of inner.pieces) {
          const inside = piece.on !== undefined && own.joint.has(piece.on);
          const at = inside ? riding : f;
          let turn = inside ? piece.turn : mulQuat(f.turn, piece.turn);
          if (mirrored) turn = mirroredQuat(turn);
          const on = piece.on === undefined ? u.on : name('joint', piece.on, 'on');
          const { on: _on, ...rest } = piece;
          into.pieces.push({
            use: u.as,
            piece: { ...rest, ...(on === undefined ? {} : { on }), zone: piece.zone === null ? null : name('zone', piece.zone, 'zone'), at: at.point(piece.at), turn: roundedQuat(turn), mirrored: piece.mirrored !== mirrored },
          });
        }
      }
    }
  }
}

/** A piece of a look with its copies, each where it stands. */
function spreadPiece(raw: unknown, place: string, file: string): LookPiece[] {
  const wrong = PIECE(raw, '');
  if (wrong !== null) throw new ThingError(file, `${place}: ${wrong}`);
  const p = raw as LookPieceSource & { at?: Vec3Tuple; rotDeg?: Vec3Tuple };
  const turn = quatOf(p.rotDeg ?? NOWHERE);
  const out: LookPiece[] = [];
  for (let i = 0; i < (p.repeat?.count ?? 1); i++) {
    for (const mirrored of p.mirror ? [false, true] : [false]) {
      out.push({
        piece: p.piece,
        ...(p.on === undefined ? {} : { on: p.on }),
        zone: p.zone ?? null,
        at: placing(add(p.at ?? NOWHERE, p.repeat?.step ?? NOWHERE, i), NOWHERE, mirrored).point(NOWHERE),
        turn: roundedQuat(mirrored ? mirroredQuat(turn) : turn),
        mirrored,
        materials: { ...(p.material === undefined ? {} : { '*': p.material }), ...p.materials },
        args: p.args,
      });
    }
  }
  return out;
}

/** Whether a hull's points span a body and not a sheet. */
function isSolid(p: readonly Vec3Tuple[]): boolean {
  const far = (score: (q: Vec3Tuple) => number): Vec3Tuple => p.reduce((best, q) => (score(q) > score(best) ? q : best));
  const a = p[0]!;
  const b = add(far((q) => dot(add(q, a, -1), add(q, a, -1))), a, -1);
  const off = (q: Vec3Tuple): Vec3Tuple => cross(b, add(q, a, -1));
  const n = off(far((q) => dot(off(q), off(q))));
  const l = Math.sqrt(dot(n, n));
  return l > 1e-6 && p.some((q) => Math.abs(dot(add(q, a, -1), n)) / l > 1e-3);
}

/** Kits, walls and floors of a form put in and cut, and every name in it looked up. */
export function expandForm(source: FormSource, kits: Readonly<Record<string, KitDef>>, known: KnownNames = {}, file = `things/${source.id}/form.json`): ExpandedForm {
  const { id, envelope, ...content } = source;
  const bad = (what: string): never => {
    throw new ThingError(file, what);
  };
  const misshapen = ENVELOPE(envelope, 'envelope');
  if (misshapen !== null) bad(misshapen);
  const work = new Expansion(kits, file);
  const { lists, rest, pieces } = work.gather(content as Entry, [], file, 0);

  const loose = (e: object, c: string): void => void (c.startsWith('.') && work.refuse(e, `the channel "${c}" begins with a dot outside a kit`));
  for (const j of lists.joints) loose(j, j['channel'] as string);
  for (const list of LIST_NAMES) for (const e of lists[list]) for (const c of Object.keys((e['when'] ?? {}) as object)) loose(e, c);

  // Every list keeps each name once: people, doors and links are saved by them.
  for (const list of LIST_NAMES) {
    const seen = new Set<string>();
    for (const e of lists[list]) {
      if (e['id'] === undefined) continue;
      const name = e['id'] as string;
      if (name === '') work.refuse(e, '"id" is empty: only an entry of a kit takes its name from the use');
      if (seen.has(name)) work.refuse(e, `there are two ${list} named "${name}"`);
      seen.add(name);
    }
  }
  const ids = (list: FormList): Set<string> => new Set(lists[list].map((e) => e['id'] as string));
  const names: Record<NameKind, Set<string>> = { joint: ids('joints'), zone: ids('zones'), door: ids('doors'), opening: new Set([...ids('doors'), ...ids('panes')]) };
  for (const list of LIST_NAMES) {
    for (const e of lists[list]) {
      named(list, e, (kind, name, field) => {
        if (kind === 'zone' && (name === '' || name === '@parent')) return name;
        if (names[kind].has(name)) return name;
        return work.refuse(e, `"${field}" names the ${kind === 'opening' ? 'door or pane' : kind} "${name}", which the form does not have`);
      });
      const surface = e['surface'] as string | undefined;
      if (surface !== undefined && known.surfaces && !known.surfaces.classes[surface]) work.refuse(e, `there is no surface "${surface}" (surfaces.json)`);
    }
  }
  const among = (e: Entry, field: string, table: ReadonlySet<string> | undefined, what: string): void => {
    const name = e[field];
    if (table && name !== null && !table.has(name as string)) work.refuse(e, `"${field}" names the unknown ${what} "${String(name)}"`);
  };
  for (const s of lists.stations) among(s, 'profile', known.profiles, 'control profile');
  for (const z of lists.zones) {
    among(z, 'sound', known.rooms, 'sound of a room');
    among(z, 'light', known.lamps, 'lamp');
  }

  const joints = new Map(lists.joints.map((j) => [j['id'] as string, j as unknown as JointDef]));
  for (const j of joints.values()) {
    if (j.type !== 'spin' && j.range === undefined) work.refuse(j, `a ${j.type} needs a "range"`);
    let steps = 1;
    for (let p = j.parent; p !== ''; p = joints.get(p)!.parent) {
      if (p === j.id) work.refuse(j, 'it hangs on itself, by way of its parents');
      if (++steps > JOINTS_DEEP) work.refuse(j, `it is over ${JOINTS_DEEP} joints from the part`);
    }
    const at = jointPosition({ ...j, range: undefined } as JointDef, rest[j.channel] ?? 0);
    if (j.range && (at < j.range[0] - 1e-6 || at > j.range[1] + 1e-6)) {
      const where = `${at}, outside its range ${j.range[0]} to ${j.range[1]}`;
      if (source.rest?.[j.channel] !== undefined) bad(`"rest": "${j.channel}" puts the joint "${j.id}" at ${where}`);
      work.refuse(j, `at rest it stands at ${where} ("rest" gives "${j.channel}" ${rest[j.channel] ?? 'nothing, so 0'})`);
    }
  }
  const channels = new Set([...lists.joints.map((j) => j['channel'] as string), ...LIST_NAMES.flatMap((l) => lists[l].flatMap((e) => Object.keys((e['when'] ?? {}) as object)))]);
  for (const c of Object.keys(rest)) if (!channels.has(c)) bad(`"rest" gives a value to "${c}", which moves nothing of it`);

  const doors = lists.doors as unknown as DoorDef[];
  const walls = (lists.walls as unknown as WallDef[]).map((def) => {
    const { solids, cells } = cutWall(def, doors, lists.panes as unknown as PaneDef[], (what) => work.refuse(def, what));
    if (solids.length === 0) work.refuse(def, 'its openings leave nothing of it');
    lists.solids.push(...solids.map((s) => work.from(s, def) as unknown as Entry));
    return { def, cells: cells.map((c) => c.map(length) as WallCell) };
  });
  if (lists.solids.length > SOLIDS_MOST) bad(`"solids": ${lists.solids.length} with those of its walls and kits, where ${SOLIDS_MOST} is the most`);
  for (const s of lists.solids as unknown as SolidDef[]) if (s.kind === 'hull' && !isSolid(s.points)) work.refuse(s, 'it is no body: its points lie in one plane');

  const drive = (lists.drive as unknown as (DriveDef & { holes?: Vec3Tuple[][] })[]).flatMap((d): DriveDef[] => {
    const { holes = [], ...patch } = d;
    // The strip is known by its first patch: the others are only more floor.
    const { role: _role, axis: _axis, aim: _aim, glide: _glide, ...floor } = patch;
    return cutOutline(d.outline, holes, PATCH_CORNERS, (what) => work.refuse(d, what)).map((outline, i) => (i === 0 ? { ...patch, outline } : { ...floor, id: `${d.id}-${i + 1}`, outline }));
  });
  const patches = new Set<string>();
  for (const d of drive) {
    if (patches.has(d.id)) bad(`drive "${d.id}": a floor cut in pieces has a piece of this name too`);
    patches.add(d.id);
  }

  const inWalls = new Set(walls.flatMap((w) => w.def.openings.filter((o) => typeof o === 'string')));
  const form: FormDef = {
    id,
    envelope,
    joints: (lists.joints as unknown as JointSource[]).map(({ sense: _sense, ...j }) => j),
    solids: lists.solids as unknown as SolidDef[],
    drive,
    ladders: lists.ladders as unknown as FormDef['ladders'],
    doors,
    zones: lists.zones as unknown as FormDef['zones'],
    stations: (lists.stations as unknown as StationSource[]).map(({ handsOn, ...s }) => ({ ...s, hands: s.hands ?? null, ...(handsOn ? { handsOn } : {}), feet: s.feet ?? null, back: s.back ?? 0 })),
    sockets: lists.sockets as unknown as FormDef['sockets'],
    marks: lists.marks as unknown as FormDef['marks'],
    rails: lists.rails as unknown as FormDef['rails'],
    uses: lists.uses as unknown as FormDef['uses'],
    panes: lists.panes as unknown as FormDef['panes'],
    rest,
    ...(lists.contactPoints.length > 0 ? { contactPoints: lists.contactPoints as unknown as ContactPointDef[] } : {}),
  };
  return {
    form: frozen(form),
    walls: frozen(walls),
    pieces: frozen(pieces),
    uses: (source.kits ?? []).map((u) => u.as),
    warnings: walls.length === 0 ? [] : doors.filter((d) => !inWalls.has(d.id)).map((d) => `${file}: doors "${d.id}": no wall of the form names it among its openings`),
  };
}

/** Forms and looks are shared by every craft of a kind and by both ends of the wire: nobody may change one. */
function frozen<T>(x: T): T {
  if (typeof x === 'object' && x !== null && !Object.isFrozen(x)) {
    Object.freeze(x);
    Object.values(x).forEach(frozen);
  }
  return x;
}

// --------------------------------------------------------------------------------------------------- looks

/**
 * A look with its pieces, those of the form's kits and one per wall. The arguments of a piece "wall" are the wall and its
 * cells, `{ def, cells }`: what the piece is given as its wall when it is made.
 */
export function expandLook(source: LookSource, of: ExpandedForm, known: KnownNames = {}, file = `things/${source.form}/look.json`): LookDef {
  const bad = (what: string): never => {
    throw new ThingError(file, what);
  };
  const wrong = LOOK(source, '');
  if (wrong !== null) bad(wrong);
  const { form } = of;
  if (source.form !== form.id) bad(`"form" is "${source.form}", and the folder's form is "${form.id}"`);
  const paint = source.paint ?? {};
  const marks = new Set(form.marks.map((m) => m.id));
  const joints = new Set(form.joints.map((j) => j.id));
  const zones = new Set(form.zones.map((z) => z.id));
  const at = (mark: string, place: string): void => void (marks.has(mark) || bad(`${place}: there is no mark "${mark}" in the form`));
  source.sounds?.forEach((s, i) => {
    at(s.mark, `sounds[${i}]`);
    if (known.sounds && !known.sounds.has(s.profile)) bad(`sounds[${i}]: there is no sound "${s.profile}"`);
  });
  source.lamps?.forEach((l, i) => {
    at(l.mark, `lamps[${i}]`);
    if (known.lamps && !known.lamps.has(l.kind)) bad(`lamps[${i}]: there is no lamp "${l.kind}"`);
  });
  source.screens?.forEach((s, i) => at(s.mark, `screens[${i}]`));
  for (const s of source.skip ?? []) if (!of.uses.includes(s)) bad(`"skip" names "${s}", which is no use of a kit in the form (${of.uses.join(', ')})`);
  for (const w of Object.keys(source.walls ?? {})) if (!of.walls.some((x) => x.def.id === w)) bad(`"walls" names "${w}", which is no wall of the form`);
  if (known.materials) {
    for (const [slot, { default: first, choices }] of Object.entries(paint)) {
      for (const c of [first, ...choices]) if (!known.materials.paints[c]) bad(`paint "${slot}": there is no paint "${c}"`);
    }
  }

  let model: LookDef['model'];
  if ('kit' in source.model) {
    const kit: { place: string; piece: LookPiece }[] = source.model.kit.flatMap((p, i) => spreadPiece(p, `model.kit[${i}]`, file).map((piece) => ({ place: `model.kit[${i}]`, piece })));
    for (const { use, piece } of of.pieces) if (!source.skip?.includes(use)) kit.push({ place: `kits "${use}": piece "${piece.piece}"`, piece });
    for (const { def, cells } of of.walls) {
      const skin = source.walls?.[def.id];
      kit.push({
        place: `walls "${def.id}"`,
        piece: { piece: 'wall', ...(def.on === undefined ? {} : { on: def.on }), zone: null, at: NOWHERE, turn: [0, 0, 0, 1], mirrored: false, materials: skin ? { '*': skin.out, in: skin.in } : { '*': def.surface }, args: { def, cells } },
      });
    }
    for (const { place, piece } of kit) {
      if (piece.on !== undefined && !joints.has(piece.on)) bad(`${place}: "on" names the joint "${piece.on}", which the form does not have`);
      if (piece.zone !== null && !zones.has(piece.zone)) bad(`${place}: "zone" names the room "${piece.zone}", which the form does not have`);
      for (const m of Object.values(piece.materials)) {
        if (m.startsWith('@')) {
          if (!Object.hasOwn(paint, m.slice(1))) bad(`${place}: "${m}" is no slot of "paint" (${Object.keys(paint).join(', ') || 'it has none'})`);
        } else if (known.materials && !known.materials.materials[m]) bad(`${place}: there is no material "${m}"`);
      }
    }
    model = { kit: kit.map((k) => k.piece) };
  } else model = source.model;
  return frozen({ form: source.form, model, paint, sounds: source.sounds ?? [], lamps: source.lamps ?? [], screens: source.screens ?? [] });
}

// --------------------------------------------------------------------------------------------- one part of it all

type Named = { field: string; kind: 'joint' | 'zone' | 'mark' | 'socket'; name: string };

/** The names a module gives of its part's form. */
function namesOf(m: ModuleDef): Named[] {
  const mark = (field: string, name: string): Named => ({ field, kind: 'mark', name });
  const joint = (field: string, name: string): Named => ({ field, kind: 'joint', name });
  switch (m.type) {
    case 'drive':
      return [joint('joint', m.joint), ...(m.waits?.equal ?? []).filter((z) => z !== '' && z !== '@parent').map((z): Named => ({ field: 'waits.equal', kind: 'zone', name: z })), ...(m.waits?.shut ?? []).map((j) => joint('waits.shut', j))];
    case 'valve':
      return [joint('joint', m.joint)];
    case 'airEngine':
      return (m.nozzle?.marks ?? []).map((name) => mark('nozzle.marks', name));
    case 'latch':
    case 'pad':
      return [mark('at', m.at), ...(m.on === undefined ? [] : [joint('on', m.on)])];
    case 'air':
      return [{ field: 'zone', kind: 'zone', name: m.zone }];
    case 'wheels':
      return m.wheels.flatMap((w) => (w.on === undefined ? [] : [joint(`wheels "${w.id}".on`, w.on)]));
    case 'fender':
    case 'wire':
    case 'catapult':
      return [mark('from', m.from), mark('to', m.to)];
    case 'line':
      return [mark('at', m.at)];
    case 'dockingPort':
      return [{ field: 'node', kind: 'socket', name: m.node }];
    default:
      return [];
  }
}

/** The shapes other vessels meet: the solids that stand on the part itself, whatever is folded away left out. */
function collisionOf(form: FormDef): CollisionShapeDef[] {
  return form.solids
    .filter((s) => s.on === undefined && s.when === undefined)
    .map((s): CollisionShapeDef => {
      if (s.kind === 'box') return { kind: 'box', centre: s.at, size: s.size };
      if (s.kind === 'hull') return { kind: 'hull', points: s.points };
      const across = cross(s.axis, Math.abs(s.axis[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]);
      const l = Math.sqrt(dot(across, across));
      const other = cross(s.axis, across);
      const ring = Array.from({ length: 12 }, (_, i) => cosSin(i * 30)).map(([c, k]) => add(add(s.at, across, (s.radius * c) / l), other, (s.radius * k) / l));
      return { kind: 'hull', points: [-1, 1].flatMap((e) => ring.map((p) => add(p, s.axis, (e * s.height) / 2).map(length) as Vec3Tuple)) };
    });
}

/** Radius of a corner that meets the ground, m. */
const CORNER = 0.05;

/** What meets the ground when nothing that should does: the corners of the box round its solids. Without them the round body of a rocket stage would be taken. */
function cornersOf(shapes: readonly CollisionShapeDef[], crashTolerance: number): ContactPointDef[] {
  const all = shapes.flatMap((s): Vec3Tuple[] => (s.kind === 'box' ? SIGNS.map((k) => [s.centre[0] + (k[0] * s.size[0]) / 2, s.centre[1] + (k[1] * s.size[1]) / 2, s.centre[2] + (k[2] * s.size[2]) / 2]) : s.kind === 'hull' ? s.points : []));
  if (all.length === 0) return [];
  const [lo, hi] = [Math.min, Math.max].map((f) => [0, 1, 2].map((a) => all.reduce((m, p) => f(m, p[a]!), all[0]![a]!))) as [Vec3Tuple, Vec3Tuple];
  return SIGNS.map((k) => ({ pos: k.map((s, a) => length(s < 0 ? lo[a]! + CORNER : hi[a]! - CORNER)) as Vec3Tuple, radius: CORNER, crashTolerance }));
}

const nameOf = (id: string): string => id.charAt(0).toUpperCase() + id.slice(1).replaceAll('-', ' ');

export interface ThingFiles {
  form?: unknown;
  physics?: unknown;
  look?: unknown;
}

/**
 * The part one folder of data/defs/things makes. `part`: the part of that name in data/defs/parts, whose numbers then hold.
 * `warn` is told what loads and looks like a slip.
 */
export function composeThing(id: string, files: ThingFiles, kits: Readonly<Record<string, KitDef>>, known: KnownNames, part?: PartDef, warn: (what: string) => void = () => {}): PartDef {
  const fileOf = (name: keyof ThingFiles): string => `things/${id}/${name}.json`;
  if (!isObject(files.form) || files.form['id'] !== id) throw new ThingError(fileOf('form'), files.form === undefined ? 'is missing: a thing has a form' : `"id" must be the folder's name "${id}"`);
  if (part && files.physics !== undefined) throw new ThingError(fileOf('physics'), `the numbers of "${id}" are in parts/${id}.json: a part has one file of them`);
  const expanded = expandForm(files.form as unknown as FormSource, kits, known);
  const { form } = expanded;
  expanded.warnings.forEach(warn);
  if (files.look !== undefined && !isObject(files.look)) throw new ThingError(fileOf('look'), 'must be an object');
  const look = files.look === undefined ? null : expandLook(files.look as unknown as LookSource, expanded, known, fileOf('look'));
  const nodes = form.sockets.map((s): PartDef['attachNodes'][number] => ({ id: s.id, pos: s.at, dir: s.out, size: s.size }));

  if (part) {
    if (part.contactPoints && form.contactPoints) throw new ThingError(fileOf('form'), `"contactPoints": parts/${id}.json has them already`);
    checkAgainstForm(part, form, `parts/${id}.json`);
    const contactPoints = part.contactPoints ?? form.contactPoints;
    return { ...part, attachNodes: [...part.attachNodes, ...nodes.filter((n) => !part.attachNodes.some((m) => m.id === n.id))], ...(contactPoints ? { contactPoints } : {}), form, look };
  }

  const file = fileOf('physics');
  if (files.physics === undefined) throw new ThingError(file, `is missing, and there is no parts/${id}.json: what does it weigh?`);
  const wrong = PHYSICS(files.physics, '');
  if (wrong !== null) throw new ThingError(file, wrong);
  const { name, category, thermal, ...physics } = files.physics as unknown as PhysicsSource;
  for (const m of physics.modules) {
    const problem = moduleProblem(m);
    if (problem !== null) throw new ThingError(file, `modules: ${problem}`);
  }
  for (const r of physics.resources ?? []) if (known.resources && !known.resources.has(r.resource)) throw new ThingError(file, `resources: there is no "${r.resource}" (resources.json)`);
  const { min, max } = form.envelope;
  const side = (a: 0 | 2): number => Math.max(Math.abs(min[a]), Math.abs(max[a]));
  const ports = new Set(physics.modules.flatMap((m) => (m.type === 'dockingPort' ? [m.node] : [])));
  const collision = collisionOf(form);
  const def: PartDef = {
    id,
    name: name ?? nameOf(id),
    category: category ?? 'vehicle',
    ...physics,
    bounds: { radius: length(Math.sqrt(side(0) ** 2 + side(2) ** 2)), yMin: min[1], yMax: max[1] },
    attachNodes: nodes.map((n) => (ports.has(n.id) ? { ...n, kind: 'dock' } : n)),
    ...(collision.length > 0 ? { collision } : {}),
    contactPoints: form.contactPoints ?? cornersOf(collision, physics.crashTolerance!),
    thermal: thermal ?? { surfaces: [] },
    // A look that a generator of parts makes is made and posed like every other part's.
    visual: look && 'generator' in look.model ? (look.model as PartVisualDef) : null,
    form,
    look,
  };
  checkAgainstForm(def, form, file);
  if (known.tyres) for (const m of def.modules) if (m.type === 'wheels' && !known.tyres.has(m.tyre)) throw new ThingError(file, `modules "${m.id ?? m.type}": there is no tyre "${m.tyre}"`);
  return def;
}

/** What a part's numbers and its form say of each other. */
function checkAgainstForm(part: PartDef, form: FormDef, file: string): void {
  const bad = (what: string): never => {
    throw new ThingError(file, what);
  };
  const names: Record<Named['kind'], Set<string>> = {
    joint: new Set(form.joints.map((j) => j.id)),
    zone: new Set(form.zones.map((z) => z.id)),
    mark: new Set(form.marks.map((m) => m.id)),
    socket: new Set([...form.sockets.map((s) => s.id), ...part.attachNodes.map((n) => n.id)]),
  };
  const modules = new Set<string>();
  for (const m of part.modules) {
    const id = m.id ?? m.type;
    if (modules.has(id)) bad(`modules: there are two named "${id}" (one without an "id" is named by its type)`);
    modules.add(id);
    for (const n of namesOf(m)) if (!names[n.kind].has(n.name)) bad(`modules "${id}": "${n.field}" names the ${n.kind} "${n.name}", which the form does not have`);
  }
  for (const a of part.aero ?? []) if (a.kind === 'surface' && a.on !== undefined && !names.joint.has(a.on)) bad(`aero "${a.id}": "on" names the joint "${a.on}", which the form does not have`);
  const drives = new Map(part.modules.flatMap((m) => (m.type === 'drive' ? [[m.joint, m.presets ?? {}] as const] : [])));
  for (const u of form.uses) {
    for (const { joint, to } of [...(u.set ?? []), ...(u.back?.set ?? [])]) {
      const presets = drives.get(joint);
      if (presets === undefined) bad(`modules: no "drive" moves the joint "${joint}", which the place "${u.id}" of its form works`);
      else if (typeof to === 'string' && !Object.hasOwn(presets, to)) bad(`modules: the "drive" of "${joint}" has no preset "${to}", which the place "${u.id}" of its form asks for (${Object.keys(presets).join(', ') || 'it has none'})`);
    }
  }
  const zones = new Set((part.zones ?? []).map((z) => z.id));
  for (const z of part.zones ?? []) for (const f of z.fail ?? []) if (!modules.has(f.module)) bad(`zones "${z.id}": "fail" names the module "${f.module}", which it does not have`);
  for (const s of form.solids) if (s.zone !== undefined && !zones.has(s.zone)) bad(`"zones" has no "${s.zone}", which a ${s.kind} of its form belongs to (${[...zones].join(', ') || 'it has none'})`);
}

/** A kit as far as it can be checked without a use of it: what it brings is, when it is put in. */
export function checkKit(kit: KitDef): void {
  const wrong = KIT(kit, '');
  if (wrong !== null) throw new ThingError(`kits/${kit.id}.json`, wrong);
}
