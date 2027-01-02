/**
 * THE ROOMS OF THE THINGS IN A PICTURE: which there are, through which doors and panes one is open to the next or to the open, in
 * which one a point is, and which of them can be seen from where. Worked out from the forms and the values their doors stand at, so
 * that what is drawn, what is lit and what is walked through cannot disagree. They stand in the axes their parts are given in, which
 * move with them: a house stays as it is while only the eye moves. No GPU.
 */
import type { DoorDef, FormDef, PartChannels, SocketDef, ZoneDef } from '@/core/contracts/form';
import { channelValue, jointPose, jointPosition } from '@/core/form/pose';
import { inZone, present } from '@/core/form/zones';
import { quat, v3, type Quat, type Vec3, type Vec3Tuple } from '@/core/math';

/** The number of what is no room: the open. */
export const OPEN = 0;
/** The room of the part that a part is mounted on, as doors name it. */
export const PARENT = '@parent';
/** The room of what is mounted at a socket of a part, as its pieces name it. */
export const beforeSocket = (socket: string): string => `@socket:${socket}`;

/** Whether pieces of a zone are seen from outside with every door shut: what stands round a socket. */
export const seenOutside = (form: FormDef, zone: string): boolean => zone.startsWith(beforeSocket('')) || form.zones.some((z) => z.id === zone && form.sockets.some((s) => endsAt(z, s) !== null));
/** Whether glass of a zone is a window of it, and not something that stands in it. */
export const hasPane = (form: FormDef, zone: string): boolean => form.panes.some((x) => x.zoneA === zone || x.zoneB === zone);

/** A part that may have rooms, where it stands. */
export interface RoomPart {
  /** No two parts of a picture have the same. */
  key: string;
  form: FormDef;
  channels: PartChannels | null;
  p: Vec3;
  q: Quat;
}

/** A way between two doorways that is no part: the four corners of each, sill left and right, lintel right and left. */
export interface Passage {
  key: string;
  rings: readonly (readonly Vec3[])[];
}

interface Box {
  at: Vec3;
  q: Quat;
  half: Vec3;
}

export interface Room {
  /** Its place in the house; OPEN is the open. */
  n: number;
  /** The part or the passage it is of, and its name there ('' of a passage). */
  key: string;
  zone: string;
  boxes: readonly Box[];
  /** A ball round all of it. */
  centre: Vec3;
  radius: number;
  /** Of its walls, floor and ceiling, m^2. */
  area: number;
  /** Null: it has none. */
  up: Vec3 | null;
  /** The lamps it has where none are marked; '' = none. */
  light: string;
}

/** A door, a pane or the end of a passage. */
export interface Opening {
  a: number;
  b: number;
  /** Its middle, and its way from `a` to `b`. */
  at: Vec3;
  way: Vec3;
  up: Vec3;
  width: number;
  height: number;
  /** How far it is open, 0..1: of a pane, how much of it nothing stands before. */
  open: number;
  /** The share of the light that comes through what is in it. */
  clear: number;
  /** There is glass in it, which is drawn while nobody sees through it. */
  pane: boolean;
  /** What is free round its leaf while it is shut, m: no light to speak of comes through, but one sees what is behind. */
  crack?: number;
}

/** What an eye has in its picture. */
export interface Sight {
  eye: Vec3;
  right: Vec3;
  up: Vec3;
  forward: Vec3;
  /** Half the picture at distance 1. */
  half: [number, number];
  /** Pixels across something of size 1 at distance 1. */
  scale: number;
}

/** A door this far from shut lets light and eye through. */
const AJAR = 0.01;
/** Two openings between the same rooms this near to each other are the two doors of one doorway, m: both have to be open. */
const ONE_DOORWAY = 0.7;
/** What lies behind a door is looked for this far before it, m: walls and the ends of ports are between. */
const BEYOND = [0.1, 0.25, 0.4, 0.6, 0.9];
/** A point this near to a room is at its edge, m. */
const EDGE = 0.05;
/** So far beside a room one may still be in its doorway, between two walls, m. */
const DOORSTEP = 0.2;
/** Through a pane under this many pixels nothing is made out; a doorway has nothing in it that could be seen instead. */
const PANE_PIXELS = 8;
const DOOR_PIXELS = 1;
/** Round a leaf on hinges this much is free, m; what is bright behind it is seen through so small a share of a pixel. */
const CRACK = 0.015;
const CRACK_PIXELS = 0.25;
/** And nothing is seen through more doors than this. */
const MOST_DOORS = 8;
const MOST_LOOKS = 600;
/** Rooms of two parts that meet over less than this are not open to each other, m. */
const LEAST_WAY = 0.3;
/** What can be run before a pane stands this near to it, m. */
const COVER = 0.25;

const AXES = ['x', 'y', 'z'] as const;

/** A room before it has its number. */
type Plan = Omit<Room, 'n'>;

export class House {
  /** By number. */
  readonly rooms: Room[] = [];
  readonly openings: Opening[] = [];
  private readonly byName = new Map<string, number>();
  /** Doors, and windows with a shutter before them, by part and the channel that moves them. */
  private readonly doors = new Map<string, Opening>();

  constructor(parts: readonly RoomPart[], passages: readonly Passage[] = []) {
    const plans = parts.flatMap((part) => part.form.zones.flatMap((z) => (present(part.form, z.when, part.channels) && !z.canopy ? [{ plan: planOf(part.key, z.id, z.pieces.map((x) => boxOf(part, x)), z.up && quat.rotate(part.q, v3.fromTuple(z.up)), z.light), part, zone: z }] : [])));
    const ways = passages.map(({ key, rings }) => planOf(key, '', [boxBetween(rings)], v3.normalize(v3.sub(rings[0]![3]!, rings[0]![0]!)), ''));
    this.number([...plans.map((x) => x.plan), ...ways]);
    // A recess at a socket where nothing is mounted is as light as the open it is in.
    const rooms = plans.filter(({ part, zone }) => !this.isRecess(part, zone));
    if (rooms.length < plans.length) this.number([...rooms.map((x) => x.plan), ...ways]);
    if (this.rooms.length === 1) return;
    for (const part of parts) this.open(part);
    this.meet();
  }

  /** The number of a room of a part, or by `PARENT` and `beforeSocket` of one beside it: OPEN where there is none, or one as light as the open. */
  of(key: string, zone: string | null): number {
    return zone === null ? OPEN : (this.byName.get(`${key}|${zone}`) ?? OPEN);
  }

  /** The rooms before and behind the door or the shutter of a part that a joint is of, the eye's side first. Null: the joint is of none. */
  byDoor({ key, form }: Pick<RoomPart, 'key' | 'form'>, joint: string, eye: Vec3): [number, number] | null {
    const channel = form.joints.find((j) => j.id === joint)?.channel;
    const door = channel === undefined ? undefined : this.doors.get(`${key}|${channel}`);
    if (!door) return null;
    return v3.dot(v3.sub(door.at, eye), door.way) > 0 ? [door.a, door.b] : [door.b, door.a];
  }

  /** The room a point is in, or at most `slack` metres beside; OPEN: in none. */
  at(p: Vec3, slack = 0): number {
    let best = OPEN;
    let least = slack;
    for (const r of this.rooms) {
      if (v3.dist(r.centre, p) > r.radius + slack) continue;
      const d = distance(r, p);
      if (d === 0) return r.n;
      if (d < least) [best, least] = [r.n, d];
    }
    return best;
  }

  /** The room an eye is in. */
  ofEye(eye: Vec3): number {
    return this.around(eye)[0]!;
  }

  /** The room somebody is in; who stands in an open doorway is in both, first in that of their side. Outside a wall or a shut door one is in none, however thin it is. */
  around(p: Vec3): number[] {
    const beside = this.at(p, DOORSTEP);
    if (beside === OPEN || this.at(p, EDGE) !== OPEN) return [beside];
    const door = this.openings.find((o) => !o.pane && (o.a === beside || o.b === beside) && inFrame(o, p));
    if (!door) return [OPEN];
    const sides = v3.dot(v3.sub(p, door.at), door.way) > 0 ? [door.b, door.a] : [door.a, door.b];
    return door.open < AJAR ? sides.slice(0, 1) : sides;
  }

  /** Whether the Sun can shine into a room by an opening of its own. (Further in it lights little, and a shadow map lets it in at the seams of walls.) */
  sunlit(room: number): boolean {
    return this.openings.some((o) => ((o.a === room && o.b === OPEN) || (o.b === room && o.a === OPEN)) && o.open * o.clear >= AJAR);
  }

  /** What an eye in a room has in its picture: the rooms, and how many openings away each is. The eye's own is always among them. */
  seen(from: number, sight: Sight): Map<number, number> {
    const out = new Map([[from, 0]]);
    let looks = 0;
    const look = (room: number, view: Rect, doors: number, came: Opening | null): void => {
      if (doors > MOST_DOORS) return;
      for (const o of this.openings) {
        if (o === came || (o.a !== room && o.b !== room)) continue;
        if (o.open * o.clear < AJAR && ((o.crack ?? 0) * sight.scale) / Math.max(distanceTo(o, sight.eye), NEAR) < CRACK_PIXELS) continue;
        if (++looks > MOST_LOOKS) continue;
        // (Whoever stands in a doorway has it on both sides of them.)
        if (v3.dot(v3.sub(o.at, sight.eye), o.way) * (o.a === room ? 1 : -1) < -DOORSTEP) continue;
        const rect = distanceTo(o, sight.eye) < DOORSTEP * 2 ? view : both(view, outlineOf(o, sight));
        const least = (o.pane ? PANE_PIXELS : DOOR_PIXELS) / sight.scale;
        if (rect[2] - rect[0] < least || rect[3] - rect[1] < least) continue;
        const next = o.a === room ? o.b : o.a;
        out.set(next, Math.min(out.get(next) ?? Infinity, doors + 1));
        look(next, rect, doors + 1, o);
      }
    };
    look(from, [-sight.half[0], -sight.half[1], sight.half[0], sight.half[1]], 0, null);
    return out;
  }

  private number(plans: readonly Plan[]): void {
    this.byName.clear();
    this.rooms.length = 0;
    this.rooms.push({ n: OPEN, key: '', zone: '', boxes: [], centre: v3.zero(), radius: -Infinity, area: Infinity, up: null, light: '' });
    for (const plan of plans) {
      this.byName.set(`${plan.key}|${plan.zone}`, this.rooms.length);
      this.rooms.push({ n: this.rooms.length, ...plan });
    }
  }

  /** Whether a room is no more than a hollow in the outside of its part: it ends at sockets alone, with nothing before them, and is not as deep as it is wide. */
  private isRecess(part: RoomPart, zone: ZoneDef): boolean {
    const ends = part.form.sockets.flatMap((s) => endsAt(zone, s) ?? []);
    return ends.length > 0 && ends.every(({ at, out, width, height, deep }) => deep < Math.min(width, height) && this.beyond(part.key, toHouse(part, at), quat.rotate(part.q, out)) === OPEN);
  }

  /** The doors, panes and open ends of a part. */
  private open(part: RoomPart): void {
    const { form } = part;
    /** (Null: it is folded away.) */
    const numberOf = (zone: string): number | null => (form.zones.some((z) => z.id === zone && !present(form, z.when, part.channels)) ? null : this.of(part.key, zone));
    for (const d of form.doors) {
      const inner = form.zones.find((z) => z.id === (d.zoneA === '' || d.zoneA === PARENT ? d.zoneB : d.zoneA));
      const own = inner && numberOf(inner.id);
      if (!inner || own === null || own === undefined) continue;
      const up = v3.fromTuple(d.up);
      const mid = v3.addScaled(v3.fromTuple(d.at), up, d.height / 2);
      const way = wayOut(inner, mid, up);
      const [at, out] = [toHouse(part, mid), quat.rotate(part.q, way)];
      const other = d.zoneA === inner.id ? d.zoneB : d.zoneA;
      // (A door to the open leads into what stands before it, and one to the part under it into the room behind it there.)
      const to = other === '' || other === PARENT ? this.beyond(part.key, at, out) : numberOf(other);
      if (to === null || to === own) continue;
      if (other === PARENT) this.byName.set(`${part.key}|${PARENT}`, to);
      const joint = form.joints.find((j) => j.id === d.joint);
      const opening = this.add({ a: own, b: to, at, way: out, up: quat.rotate(part.q, up), width: d.width, height: d.height, open: openness(form, d, part.channels), clear: 1, pane: false, crack: joint?.type === 'hinge' ? CRACK : 0 });
      const channel = joint?.channel;
      if (channel !== undefined) this.doors.set(`${part.key}|${channel}`, opening);
    }
    for (const pane of form.panes) {
      const own = numberOf(pane.zoneA === '' ? pane.zoneB : pane.zoneA);
      const to = pane.zoneA === '' ? OPEN : numberOf(pane.zoneB);
      if (own === null || own === OPEN || to === null) continue;
      const zone = form.zones.find((z) => z.id === this.rooms[own]!.zone)!;
      const [mid, n] = [v3.fromTuple(pane.at), v3.fromTuple(pane.normal)];
      const way = v3.dot(v3.sub(mid, v3.fromTuple(zone.pieces[0]!.at)), n) < 0 ? v3.neg(n) : n;
      const { share, by } = covered(part, mid, way, pane);
      const opening = this.add({ a: own, b: to, at: toHouse(part, mid), way: quat.rotate(part.q, way), up: quat.rotate(part.q, v3.fromTuple(pane.up)), width: pane.width, height: pane.height, open: 1 - share, clear: pane.clear, pane: true });
      // (From within one sees a shutter by the light of the room, as a door.)
      const channel = form.joints.find((j) => j.id === by)?.channel;
      if (channel !== undefined) this.doors.set(`${part.key}|${channel}`, opening);
    }
    for (const s of form.sockets) {
      const [at, way] = [toHouse(part, v3.fromTuple(s.at)), quat.rotate(part.q, v3.fromTuple(s.out))];
      const to = this.beyond(part.key, at, way);
      if (to !== OPEN) this.byName.set(`${part.key}|${beforeSocket(s.id)}`, to);
      // A room that reaches as far as the face of a socket is open there: it ends at what is joined to it, or in the open.
      for (const z of form.zones) {
        const own = numberOf(z.id);
        const end = own === null || own === OPEN ? null : endsAt(z, s);
        if (end) this.add({ a: own!, b: to, at, way, up: quat.rotate(part.q, end.up), width: end.width, height: end.height, open: 1, clear: 1, pane: false });
      }
    }
  }

  /** Rooms of two parts that touch each other are one room in two: a stair goes on from a hull into what stands on it. */
  private meet(): void {
    for (const a of this.rooms) {
      for (const b of this.rooms) {
        if (b.n <= a.n || a.key === b.key || v3.dist(a.centre, b.centre) > a.radius + b.radius + EDGE) continue;
        if (this.openings.some((o) => (o.a === a.n && o.b === b.n) || (o.a === b.n && o.b === a.n))) continue;
        for (const way of a.boxes.flatMap((x) => b.boxes.flatMap((y) => between(x, y) ?? []))) this.add({ a: a.n, b: b.n, ...way, open: 1, clear: 1, pane: false });
      }
    }
  }

  /** The room of another thing that begins at a point in a direction. */
  private beyond(key: string, at: Vec3, way: Vec3): number {
    for (const far of BEYOND) {
      const p = v3.addScaled(at, way, far);
      for (const r of this.rooms) if (r.key !== key && v3.dist(r.centre, p) < r.radius + EDGE && distance(r, p) <= EDGE) return r.n;
    }
    return OPEN;
  }

  private add(o: Opening): Opening {
    const same = this.openings.find((x) => ((x.a === o.a && x.b === o.b) || (x.a === o.b && x.b === o.a)) && o.b !== OPEN && v3.dist(x.at, o.at) < ONE_DOORWAY);
    if (same) same.open = Math.min(same.open, o.open);
    else this.openings.push(o);
    return same ?? o;
  }
}

const deciding = new WeakMap<FormDef, readonly string[]>();
/** The values that decide which rooms a part has and how far its doors and shutters stand open: while they stay, its rooms do. */
export function roomState(form: FormDef, channels: PartChannels | null): number[] {
  let names = deciding.get(form);
  if (!names) {
    const moving = new Set([...form.doors.map((d) => d.joint), ...(form.panes.length > 0 ? carriedBy(form).map((s) => s.joint) : [])]);
    // (What a joint is mounted on moves it too.)
    for (const id of moving) {
      const parent = form.joints.find((j) => j.id === id)?.parent;
      if (parent) moving.add(parent);
    }
    deciding.set(form, (names = [...new Set([...form.joints.flatMap((j) => (moving.has(j.id) ? [j.channel] : [])), ...form.zones.flatMap((z) => Object.keys(z.when ?? {}))])]));
  }
  return names.map((name) => channelValue(form, channels, name));
}

const toHouse = ({ p, q }: RoomPart, at: Vec3): Vec3 => v3.add(p, quat.rotate(q, at));
const boxOf = (part: RoomPart, { at, size }: ZoneDef['pieces'][number]): Box => ({ at: toHouse(part, v3.fromTuple(at)), q: part.q, half: v3.scale(v3.fromTuple(size), 0.5) });

function planOf(key: string, zone: string, boxes: readonly Box[], up: Vec3 | null, light: string): Plan {
  // (Boxes that lie in each other count by the largest of them: a room with a niche is hardly larger for it.)
  const area = boxes.reduce((most, { half: h }) => Math.max(most, 8 * (h.x * h.y + h.y * h.z + h.z * h.x)), 0);
  const centre = v3.scale(boxes.reduce((sum, b) => v3.add(sum, b.at), v3.zero()), 1 / boxes.length);
  const radius = Math.max(...boxes.map((b) => v3.dist(b.at, centre) + v3.len(b.half)));
  return { key, zone, boxes, centre, radius, area, up, light };
}

/** Where a room ends at the face of a socket: how large it is there and how deep behind it. Null: it does not reach so far, or goes on past it. */
function endsAt(z: ZoneDef, s: SocketDef): { at: Vec3; out: Vec3; up: Vec3; width: number; height: number; deep: number } | null {
  const [at, out] = [v3.fromTuple(s.at), v3.fromTuple(s.out)];
  const within = v3.addScaled(at, out, -EDGE);
  if (!inZone(z, within, EDGE / 2) || inZone(z, v3.addScaled(at, out, EDGE * 2))) return null;
  const { size } = z.pieces.find((x) => inZone({ ...z, pieces: [x] }, within, EDGE / 2))!;
  const up = s.up ? v3.fromTuple(s.up) : across(out);
  return { at, out, up, width: Math.min(reach(size, v3.cross(out, up)), s.size), height: Math.min(reach(size, up), s.size), deep: reach(size, out) };
}

/** The face two boxes have in common, looking from the first into the second. Null: they have none. */
function between(x: Box, y: Box): Pick<Opening, 'at' | 'way' | 'up' | 'width' | 'height'> | null {
  const turn = quat.mul(quat.conj(x.q), y.q);
  const middle = quat.rotateInv(x.q, v3.sub(y.at, x.at));
  const sides = AXES.map((axis) => quat.rotate(turn, { x: 0, y: 0, z: 0, [axis]: y.half[axis] }));
  // (Both stand square to each other, or what they have in common is no rectangle.)
  if (sides.some((s, i) => AXES.filter((a) => Math.abs(s[a]) > 0.01 * y.half[AXES[i]!]).length !== 1)) return null;
  const common = AXES.map((a) => {
    const h = sides.reduce((sum, s) => sum + Math.abs(s[a]), 0);
    return [Math.max(-x.half[a], middle[a] - h), Math.min(x.half[a], middle[a] + h)] as const;
  });
  const through = common.findIndex(([low, high]) => Math.abs(high - low) <= EDGE);
  if (through < 0 || common.some(([low, high], i) => i !== through && high - low < LEAST_WAY)) return null;
  const axis = AXES[through]!;
  const [u, v] = AXES.filter((a) => a !== axis) as ['x' | 'y' | 'z', 'x' | 'y' | 'z'];
  const wide = (a: 'x' | 'y' | 'z'): number => common[AXES.indexOf(a)]![1] - common[AXES.indexOf(a)]![0];
  const mid = { x: 0, y: 0, z: 0 };
  AXES.forEach((a, i) => (mid[a] = (common[i]![0] + common[i]![1]) / 2));
  const along = (a: 'x' | 'y' | 'z', k = 1): Vec3 => quat.rotate(x.q, { x: 0, y: 0, z: 0, [a]: k });
  return { at: v3.add(x.at, quat.rotate(x.q, mid)), way: along(axis, Math.sign(middle[axis]) || 1), up: along(v), width: wide(u), height: wide(v) };
}

/** The box a passage fills, its length along Y. */
function boxBetween([near, far]: Passage['rings']): Box {
  const middle = (ring: readonly Vec3[]): Vec3 => v3.lerp(ring[0]!, ring[2]!, 0.5);
  const [from, to] = [middle(near!), middle(far!)];
  const along = v3.normalize(v3.sub(to, from));
  const rise = v3.sub(near![3]!, near![0]!);
  const up = v3.normalize(v3.addScaled(rise, along, -v3.dot(rise, along)));
  const right = v3.cross(along, up);
  return { at: v3.lerp(from, to, 0.5), q: quat.fromBasis(right, along, up), half: { x: v3.dist(near![0]!, near![1]!) / 2, y: v3.dist(from, to) / 2, z: v3.len(rise) / 2 } };
}

/** How far a point is from a room, m; 0: in it. */
function distance({ boxes }: Room, p: Vec3): number {
  let least = Infinity;
  for (const { at, q, half } of boxes) {
    const o = quat.rotateInv(q, v3.sub(p, at));
    least = Math.min(least, Math.hypot(Math.max(0, Math.abs(o.x) - half.x), Math.max(0, Math.abs(o.y) - half.y), Math.max(0, Math.abs(o.z) - half.z)));
  }
  return least;
}

/** The way out of a room through the wall a point is at: no door says it. */
function wayOut({ pieces }: ZoneDef, at: Vec3, up: Vec3): Vec3 {
  let way = v3.unitY();
  let least = Infinity;
  for (const { at: c, size } of pieces) {
    AXES.forEach((axis, i) => {
      if (Math.abs(up[axis]) > 0.7) return;
      const off = at[axis] - c[i]!;
      const beside = AXES.reduce((sum, other, k) => sum + (k === i ? 0 : Math.max(0, Math.abs(at[other] - c[k]!) - size[k]! / 2)), 0);
      const d = Math.abs(Math.abs(off) - size[i]! / 2) + beside;
      if (d < least) [least, way] = [d, { x: 0, y: 0, z: 0, [axis]: Math.sign(off) || 1 }];
    });
  }
  return way;
}

const across = (out: Vec3): Vec3 => v3.normalize(v3.cross(out, Math.abs(out.z) > 0.9 ? v3.unitX() : v3.unitZ()));
/** How long a box is in a direction. */
const reach = (size: Vec3Tuple, dir: Vec3): number => Math.abs(size[0] * dir.x) + Math.abs(size[1] * dir.y) + Math.abs(size[2] * dir.z);

/** How far a door stands open: 0 as it rests, 1 at the far end of its way. */
function openness(form: FormDef, { joint }: DoorDef, channels: PartChannels | null): number {
  const j = joint === null ? undefined : form.joints.find((x) => x.id === joint);
  if (!j) return 1;
  const shut = jointPosition(j, form.rest[j.channel] ?? 0);
  const ends = j.range ?? j.curve?.map(([, q]) => q) ?? [];
  const far = ends.reduce((most, q) => (Math.abs(q - shut) > Math.abs(most - shut) ? q : most), shut);
  return far === shut ? 0 : Math.min(1, Math.max(0, (jointPosition(j, channelValue(form, channels, j.channel)) - shut) / (far - shut)));
}

interface Span {
  joint: string;
  min: Vec3;
  max: Vec3;
}
const spans = new WeakMap<FormDef, Span[]>();
/** The boxes round what each joint of a form carries, in the joint's axes. */
function carriedBy(form: FormDef): Span[] {
  let list = spans.get(form);
  if (list) return list;
  const by = new Map<string, Span>();
  for (const s of form.solids) {
    if (!s.on || s.kind === 'cylinder') continue;
    const span = by.get(s.on) ?? { joint: s.on, min: { x: Infinity, y: Infinity, z: Infinity }, max: { x: -Infinity, y: -Infinity, z: -Infinity } };
    by.set(s.on, span);
    const points = s.kind === 'hull' ? s.points : [-0.5, 0.5].map((k) => s.at.map((c, i) => c + k * s.size[i]!) as Vec3Tuple);
    for (const p of points) AXES.forEach((axis, i) => ((span.min[axis] = Math.min(span.min[axis], p[i]!)), (span.max[axis] = Math.max(span.max[axis], p[i]!))));
  }
  spans.set(form, (list = [...by.values()]));
  return list;
}

/** The share of a pane that something stands before, and the joint it moves with: a shutter that is run over it. */
function covered({ form, channels }: RoomPart, mid: Vec3, way: Vec3, pane: { up: Vec3Tuple; width: number; height: number }): { share: number; by: string | null } {
  const up = v3.fromTuple(pane.up);
  const side = v3.cross(up, way);
  const points = [-0.4, 0, 0.4].flatMap((u) => [-0.4, 0, 0.4].map((v) => v3.addScaled(v3.addScaled(mid, side, u * pane.width), up, v * pane.height)));
  let most: { share: number; by: string | null } = { share: 0, by: null };
  for (const { joint, min, max } of carriedBy(form)) {
    const pose = jointPose(form, joint, channels, { p: v3.zero(), q: quat.identity() });
    const hit = points.filter((p) =>
      [0, 0.5, 1].some((k) => {
        const o = quat.rotateInv(pose.q, v3.sub(v3.addScaled(p, way, k * COVER), pose.p));
        return AXES.every((axis) => o[axis] >= min[axis] - 0.02 && o[axis] <= max[axis] + 0.02);
      }),
    );
    if (hit.length / points.length > most.share) most = { share: hit.length / points.length, by: joint };
  }
  return most;
}

// ------------------------------------------------------------------------------------------------ what is seen

/** Left, low, right and high, as shares of the distance ahead. */
type Rect = readonly [number, number, number, number];
const NOTHING: Rect = [0, 0, 0, 0];
/** What is nearer ahead than this is cut off, m. */
const NEAR = 0.05;

const both = (a: Rect, b: Rect): Rect => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];

/** How far the eye is from an opening, m. */
function distanceTo({ at, way, up, width, height }: Opening, eye: Vec3): number {
  const side = v3.cross(up, way);
  const o = v3.sub(at, eye);
  return Math.hypot(Math.max(0, Math.abs(v3.dot(o, side)) - width / 2), Math.max(0, Math.abs(v3.dot(o, up)) - height / 2), v3.dot(o, way));
}

/** Whether a point is between the posts of an opening, before it or behind it. */
function inFrame({ at, way, up, width, height }: Opening, p: Vec3): boolean {
  const o = v3.sub(p, at);
  return Math.abs(v3.dot(o, v3.cross(up, way))) <= width / 2 && Math.abs(v3.dot(o, up)) <= height / 2;
}

/** The rectangle of the picture an opening is in. */
function outlineOf({ at, way, up, width, height }: Opening, sight: Sight): Rect {
  const side = v3.cross(up, way);
  const corners = ([[-1, -1], [1, -1], [1, 1], [-1, 1]] as const).map(([u, v]) => {
    const p = v3.addScaled(v3.addScaled(v3.sub(at, sight.eye), side, (u * width) / 2), up, (v * height) / 2);
    return { x: v3.dot(p, sight.right), y: v3.dot(p, sight.up), z: v3.dot(p, sight.forward) };
  });
  let [left, low, right, high] = [Infinity, Infinity, -Infinity, -Infinity];
  const see = (x: number, y: number, z: number): void => {
    left = Math.min(left, x / z);
    right = Math.max(right, x / z);
    low = Math.min(low, y / z);
    high = Math.max(high, y / z);
  };
  corners.forEach((c, i) => {
    const d = corners[(i + 1) % 4]!;
    if (c.z > NEAR) see(c.x, c.y, c.z);
    if (c.z > NEAR !== d.z > NEAR) {
      const t = (NEAR - c.z) / (d.z - c.z);
      see(c.x + (d.x - c.x) * t, c.y + (d.y - c.y) * t, NEAR);
    }
  });
  return left < right ? [left, low, right, high] : NOTHING;
}
