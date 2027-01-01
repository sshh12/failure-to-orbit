/**
 * LAMPS, and the light of rooms. What a lamp is stands in data/defs/render/lamps.json, where it is and which value switches it in the
 * look of its thing. A room has the light of its own lamps and what comes in by its doors and panes; through a wall comes none. All
 * of it is worked out from the definitions: nothing is read back from a picture. No GPU.
 */
import type { LookDef } from '@/core/contracts/form';
import { channelValue, jointPose, posePoint } from '@/core/form/pose';
import { quat, v3, type Vec3, type Vec3Tuple } from '@/core/math';
import table from '../../../data/defs/render/lamps.json';
import { DARKEST_LUX, evFor } from './exposure';
import { OPEN, type House, type Opening, type Room, type RoomPart } from './rooms';

export type Rgb = readonly [number, number, number];

export interface LampKind {
  id: string;
  color: Vec3Tuple;
  /** In a room it is as bright as it takes to give the walls so much, lux. */
  lux?: number;
  /** Anywhere else, at 1 on its channel. */
  candela?: number;
  range?: number;
  /** Degrees from its middle: to the first all of its light, past the second none. Absent: to all sides. */
  cone?: [number, number];
  /** Radius of the glow it is seen by, m. */
  halo?: number;
  blink?: { period: number; on: number; own: boolean };
}

const KINDS: ReadonlyMap<string, LampKind> = new Map((table as unknown as LampKind[]).map((k) => [k.id, k]));

/** A lamp as it burns now, in the eye's axes. */
export interface Lamp {
  at: Vec3;
  /** Null: to all sides. */
  dir: Vec3 | null;
  /** Colour times candela. */
  intensity: Rgb;
  range: number;
  /** Rad. */
  cone: [number, number];
  /** Half its size, m: nothing is nearer to it than this. */
  radius: number;
  halo: number;
}

/** What of an intensity goes into the room, lumens for a candela. */
export const lumens = ({ dir, cone }: Lamp): number => (dir === null ? 4 * Math.PI : 2 * Math.PI * (1 - Math.cos((cone[0] + cone[1]) / 2)));

/** The part of its light the walls of a room throw back. */
const WALLS = 0.5;
/** A lamp of a room is a panel, not a point, m. */
const PANEL = 0.25;
/** Under a ceiling, m. */
const HANGS = 0.3;
/** What comes in by an opening goes to all sides but along the wall it is in, rad. */
const INWARD: [number, number] = [0.6, 1.45];
/** Two lamps stand for those of a room longer than so many times its width. */
const LONG = 1.3;

const scaled = (c: Rgb, k: number): Rgb => [c[0] * k, c[1] * k, c[2] * k];
const sum = (a: Rgb, b: Rgb): Rgb => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const peak = (c: Rgb): number => Math.max(c[0], c[1], c[2]);
const NONE: Rgb = [0, 0, 0];

/** When in its turn a craft's lamps blink: everybody sees the same. */
function beat(craft: string): number {
  let h = 0;
  for (let i = 0; i < craft.length; i++) h = (Math.imul(h, 31) + craft.charCodeAt(i)) | 0;
  return ((h >>> 0) % 1000) / 1000;
}

/** How bright a lamp of a kind is now of what it can be, 0..1; `ut`: the simulation's time, s. */
export function burning({ blink }: LampKind, ut: number, craft: string): number {
  if (!blink) return 1;
  const t = ut / blink.period + (blink.own ? beat(craft) : 0);
  return (t - Math.floor(t)) * blink.period < blink.on ? 1 : 0;
}

/** A lamp a look has marked. `share`: what its channel, its craft's power and its beat leave of its light. */
export interface MarkedLamp {
  kind: LampKind;
  at: Vec3;
  out: Vec3 | null;
  share: number;
}

/** The lamps of a part, also those that are dark now, in the eye's axes. */
export function lampsOf(part: Pick<RoomPart, 'form' | 'channels' | 'p' | 'q'>, lamps: LookDef['lamps'], power: number, ut: number, craft: string): MarkedLamp[] {
  const { form, channels, p, q } = part;
  return lamps.flatMap(({ mark, channel, kind: id }) => {
    const kind = KINDS.get(id);
    const m = form.marks.find((x) => x.id === mark);
    if (!kind || !m) return [];
    const share = Math.min(1, Math.max(0, channelValue(form, channels, channel))) * power * burning(kind, ut, craft);
    const pose = jointPose(form, m.on ?? '', channels, { p: v3.zero(), q: quat.identity() });
    const at = posePoint(pose, m.at[0], m.at[1], m.at[2], v3.zero());
    return [{ kind, share, at: v3.add(p, quat.rotate(q, at)), out: m.out ? v3.normalize(quat.rotate(q, quat.rotate(pose.q, v3.fromTuple(m.out)))) : null }];
  });
}

/** A marked lamp that lights the open, or stands in a room without being one of its lamps. Null: it is dark, or its kind is for rooms alone. */
export function lampOutside({ kind, at, out, share }: MarkedLamp): Lamp | null {
  if (kind.candela === undefined || share <= 0) return null;
  const cone: [number, number] = kind.cone ? [(kind.cone[0] * Math.PI) / 180, (kind.cone[1] * Math.PI) / 180] : [Math.PI, Math.PI];
  return { at, dir: kind.cone ? out : null, intensity: scaled(kind.color, kind.candela * share), range: kind.range ?? 20, cone, radius: 0.05, halo: kind.halo ?? 0 };
}

/** The light outside the rooms. */
export interface Outdoors {
  /** What the sky and the ground send to a wall that stands, cd/m^2. */
  around: Rgb;
  /** The Sun on a face turned to it, lux, and where it is. */
  sun: Rgb;
  sunDir: Vec3;
}

export interface RoomLight {
  /** On its walls, lux. */
  lux: Rgb;
  /** What comes to a surface in it from everywhere, cd/m^2: thrown back by the walls. */
  ambient: Rgb;
  /** What lights it from somewhere, the brightest first: its lamps, its doors and its panes. */
  lamps: Lamp[];
}

/** Light goes from room to room through so many doorways. */
const PASSES = 6;

/**
 * The light of every room of a house, by number (the open has none here). `own`: the lamps marked in each. `power`: what the lamps of
 * a room without marked ones get, 0..1.
 */
export function lightOf(house: House, own: ReadonlyMap<number, readonly MarkedLamp[]>, power: (room: Room) => number, out: Outdoors): RoomLight[] {
  const { rooms, openings } = house;
  const lamps = rooms.map((r) => (r.n === OPEN ? [] : lampsIn(r, own.get(r.n) ?? [], power(r))));
  const gaps = rooms.map(() => 0);
  /** What comes into each room from its own lamps and from outdoors, lm. */
  const from = rooms.map((_, n) => lamps[n]!.reduce((all, l) => sum(all, scaled(l.intensity, lumens(l))), NONE));
  for (const o of openings) {
    const through = o.width * o.height * o.open;
    gaps[o.a]! += through;
    gaps[o.b]! += through;
    for (const [room, sign] of [[o.a, 1], [o.b, -1]] as const) {
      if (room === OPEN || other(o, room) !== OPEN) continue;
      const facing = Math.max(0, v3.dot(out.sunDir, o.way) * sign);
      from[room] = sum(from[room]!, scaled(sum(scaled(out.around, Math.PI), scaled(out.sun, facing)), through * o.clear));
    }
  }
  const takes = (r: Room): number => {
    const gap = Math.min(gaps[r.n]!, r.area * 0.9);
    return (1 - WALLS) * (r.area - gap) + gap;
  };
  let lux: Rgb[] = rooms.map(() => NONE);
  for (let i = 0; i < PASSES; i++) {
    const into = [...from];
    for (const o of openings) {
      if (o.a === OPEN || o.b === OPEN) continue;
      const through = o.width * o.height * o.open * o.clear;
      into[o.a] = sum(into[o.a]!, scaled(lux[o.b]!, through));
      into[o.b] = sum(into[o.b]!, scaled(lux[o.a]!, through));
    }
    lux = rooms.map((r) => (r.n === OPEN ? NONE : scaled(into[r.n]!, 1 / takes(r))));
  }
  for (const o of openings) {
    for (const room of [o.a, o.b]) {
      if (room === OPEN) continue;
      const side = other(o, room);
      const shine = side === OPEN ? scaled(out.around, Math.PI) : lux[side]!;
      const lamp = openingAsLamp(o, room, shine);
      if (lamp) lamps[room]!.push(lamp);
    }
  }
  return rooms.map((r) => {
    const mine = lamps[r.n]!.sort((a, b) => peak(b.intensity) - peak(a.intensity));
    return { lux: lux[r.n]!, ambient: scaled(lux[r.n]!, WALLS / Math.PI), lamps: mine };
  });
}

/** What a room's lamps throw out through its doors and panes: by night a window lights the ground before it. */
export function lightOutOf(house: House, light: readonly RoomLight[]): Lamp[] {
  return house.openings.flatMap((o) => {
    if ((o.a === OPEN) === (o.b === OPEN)) return [];
    return openingAsLamp(o, OPEN, light[other(o, OPEN)]!.lux) ?? [];
  });
}

const other = (o: Opening, room: number): number => (o.a === room ? o.b : o.a);

/** An opening as what lights the room on one side of it: as bright as the light `lux` that falls on it from the other. */
function openingAsLamp(o: Opening, into: number, lux: Rgb): Lamp | null {
  const intensity = scaled(lux, (o.width * o.height * o.open * o.clear) / Math.PI);
  if (peak(intensity) < 0.01) return null;
  const dir = o.b === into ? o.way : v3.neg(o.way);
  const radius = Math.sqrt(o.width * o.height) / 2;
  return { at: o.at, dir, intensity, range: Math.max(4, Math.sqrt(peak(intensity)) * 1.5), cone: INWARD, radius, halo: 0 };
}

/** The lamps of a room: those marked in it, or where none is such as its definition names, under its ceiling. */
function lampsIn(room: Room, marked: readonly MarkedLamp[], power: number): Lamp[] {
  const out = marked.flatMap((m) => (m.kind.lux === undefined ? (lampOutside(m) ?? []) : []));
  const lit = marked.filter((m) => m.kind.lux !== undefined);
  const size = Math.sqrt(room.area / 2);
  const panel = (at: Vec3, kind: LampKind, share: number, of: number): Lamp => ({ at, dir: null, intensity: scaled(kind.color, ((kind.lux! * (1 - WALLS) * room.area) / (4 * Math.PI * of)) * share), range: size * 3, cone: [Math.PI, Math.PI], radius: PANEL, halo: 0 });
  if (lit.length > 0) return [...out, ...lit.map((m) => panel(m.at, m.kind, m.share, lit.length))];
  const kind = KINDS.get(room.light);
  if (kind?.lux === undefined || power <= 0) return out;
  const places = ceilingOf(room);
  return [...out, ...places.map((at) => panel(at, kind, power, places.length))];
}

/** Where the lamps of a room are of which nobody says it: under the ceiling of its largest box, two where it is long. */
function ceilingOf({ boxes, up }: Room): Vec3[] {
  const volume = ({ half: h }: Room['boxes'][number]): number => h.x * h.y * h.z;
  const { at, q, half } = boxes.reduce((a, b) => (volume(b) > volume(a) ? b : a));
  const axes = (['x', 'y', 'z'] as const).map((a) => ({ way: quat.rotate(q, { x: 0, y: 0, z: 0, [a]: 1 }), half: half[a] }));
  let top = at;
  let level = axes;
  if (up) {
    const rise = axes.reduce((a, b) => (Math.abs(v3.dot(b.way, up)) > Math.abs(v3.dot(a.way, up)) ? b : a));
    top = v3.addScaled(at, up, Math.max(0, rise.half - HANGS));
    level = axes.filter((a) => a !== rise);
  }
  const [long, wide] = level.sort((a, b) => b.half - a.half);
  return long!.half > wide!.half * LONG ? [-0.5, 0.5].map((k) => v3.addScaled(top, long!.way, long!.half * k)) : [top];
}

/** The EV100 at which a room shows as day. */
export const evOf = ({ lux }: RoomLight): number => evFor(Math.max(peak(lux), DARKEST_LUX), []);
