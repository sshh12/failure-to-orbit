/**
 * The rooms of a frame for the lite renderer: which are drawn, by what light and at what exposure. A room has a row in a small table
 * that every mesh can read, its lamps lie together in another; an instance says which row is its own. So no lamp is asked about a
 * surface of another room, and none needs a shadow for it.
 */
import type { FormDef, LookDef } from '@/core/contracts/form';
import type { FrameContext, LocalLight } from '@/core/contracts/render';
import { quat, v3, type Quat, type Vec3 } from '@/core/math';
import { cameraBasis, lensShiftOf } from '../core/frame/math';
import { exposureFromEv100, shownAt } from '../shared/exposure';
import { evOf, lampOutside, lampsOf, lightOf, lightOutOf, lumens, type Lamp, type MarkedLamp, type Outdoors, type RoomLight } from '../shared/lamps';
import { House, OPEN, roomState, type Passage, type RoomPart, type Sight } from '../shared/rooms';
import type { LiteMemory } from './memory';
import { LAMP_FLOATS, LITE_LIGHTS, LITE_ROOM_LAMPS, LITE_ROOMS, ROOM_FLOATS } from './shaders';

/** The row of a room that is not in the picture. */
export const HIDDEN = -1;
/** A lamp on a wall is in the room it shines into: this far before it, m, and as much beside the room's edge. */
const BEFORE = 0.1;

/** What stands nearer than this to where it stood has not moved, m, nor what has turned by less than this (the sum of a turn's numbers). */
const STILL = 1e-3;
const UNTURNED = 2e-4;
/** A door or a shutter that has moved by less has not, m or degrees; light that has changed by less has not, a share of it. */
const SAME = 1e-4;
const SAME_LIGHT = 0.01;

/** A part with rooms or with lamps, in the eye's axes. */
export interface HousePart extends RoomPart {
  craft: string;
  lamps: LookDef['lamps'];
  /** What its lamps get, 0..1. */
  power: number;
  /** Near enough for its rooms to be looked into. */
  near: boolean;
}

/** A house, and what it was made of. */
interface Kept {
  house: House;
  parts: { key: string; form: FormDef; p: Vec3; q: Quat; state: readonly number[] }[];
  passages: readonly Passage[];
}

/** The light of a house, and what made it. */
interface Lit {
  house: House;
  by: readonly number[];
  rooms: RoomLight[];
  /** What falls out of its doors and panes. */
  out: Lamp[];
}

const NOTHING = new House([]);

export class LiteRooms {
  readonly buffer: GPUBuffer;
  /** Stands in axes of its own, those of its first part, so that it stays as it is while the eye moves. */
  house = NOTHING;
  /** EV100 at which the room the eye is in shows as day; null: it is in none. */
  eyeEv: number | null = null;
  /** Houses and their light made anew since the start. */
  made = { houses: 0, light: 0 };
  private kept: Kept | null = null;
  private lit: Lit | null = null;
  /** House -> the eye's axes. */
  private p = v3.zero();
  private q = quat.identity();
  /** The eye in the house's axes. */
  private eye = v3.zero();
  private readonly data = new Float32Array(LITE_ROOMS * ROOM_FLOATS + LITE_ROOM_LAMPS * LAMP_FLOATS);
  /** The rows of the rooms that are in the picture, the nearest first. */
  private rows = new Map<number, number>([[OPEN, 0]]);
  /** In the house's axes. */
  private marked = new Map<number, MarkedLamp[]>();
  private power = new Map<string, number>();
  /** The room each lamp of a part shines into, and where the lamp was then: it is looked for again when either the lamp or the house is another. */
  private readonly lampsIn = new Map<string, { at: Vec3; n: number }[]>();
  /** Lights of this frame that are known to be in no room. */
  private outside = new Set<LocalLight>();

  constructor(private readonly memory: Pick<LiteMemory, 'buffer' | 'device'>) {
    this.buffer = memory.buffer('rooms', this.data.byteLength, GPUBufferUsage.UNIFORM);
  }

  /** Until somebody says what stands there, a frame has no rooms. */
  begin(): void {
    this.house = NOTHING;
    this.rows = new Map([[OPEN, 0]]);
    this.marked = new Map();
    this.power = new Map();
    this.outside = new Set();
  }

  /** The things of the frame that have rooms or lamps. Returns the lamps that light the open, which the frame has now. */
  look(frame: FrameContext, parts: readonly HousePart[], passages: readonly Passage[]): Lamp[] {
    const near = parts.filter((x) => x.near && x.form.zones.some((z) => !z.canopy));
    if (near.length > 0) this.standing(near, passages);
    for (const x of near) this.power.set(x.key, x.power);
    const { house } = this;
    const seen = [...house.seen(house.ofEye(this.eye), this.sightOf(frame))].filter(([n]) => n !== OPEN);
    const far = ([n, doors]: [number, number]): number => doors * 1e3 + v3.dist(house.rooms[n]!.centre, this.eye);
    for (const [n] of seen.sort((a, b) => far(a) - far(b)).slice(0, LITE_ROOMS - 1)) this.rows.set(n, this.rows.size);
    const open: Lamp[] = [];
    for (const part of parts) {
      if (part.lamps.length === 0) continue;
      for (const [i, lamp] of lampsOf(part, part.lamps, part.power, frame.snapshot.ut, part.craft).entries()) {
        const n = part.near && near.length > 0 ? this.lampIn(part.key, i, this.inHouse(lamp.out ? v3.addScaled(lamp.at, lamp.out, BEFORE) : lamp.at)) : OPEN;
        const outside = n === OPEN ? lampOutside(lamp) : null;
        if (outside) open.push(outside);
        else if (n !== OPEN) this.marked.set(n, [...(this.marked.get(n) ?? []), { ...lamp, at: this.inHouse(lamp.at), out: lamp.out && quat.rotateInv(this.q, lamp.out) }]);
      }
    }
    this.outside = new Set(open.map(asLight));
    frame.lights.push(...this.outside);
    return open;
  }

  /** The house of these parts: the one there is, unless one of them is another, stands elsewhere or has moved a door. */
  private standing(parts: readonly HousePart[], passages: readonly Passage[]): void {
    this.p = parts[0]!.p;
    this.q = parts[0]!.q;
    this.eye = this.inHouse(v3.zero());
    const back = quat.conj(this.q);
    const now = parts.map(({ key, form, channels, p, q }) => ({ key, form, channels, p: this.inHouse(p), q: quat.mul(back, q), state: roomState(form, channels) }));
    const ways = passages.map(({ key, rings }) => ({ key, rings: rings.map((ring) => ring.map((c) => this.inHouse(c))) }));
    const { kept } = this;
    const same =
      kept !== null &&
      kept.parts.length === now.length &&
      kept.passages.length === ways.length &&
      now.every((x, i) => {
        const was = kept.parts[i]!;
        return was.key === x.key && was.form === x.form && v3.dist(was.p, x.p) < STILL && turned(was.q, x.q) < UNTURNED && x.state.every((v, k) => Math.abs(v - was.state[k]!) < SAME);
      }) &&
      ways.every(({ key, rings }, i) => kept.passages[i]!.key === key && rings.every((ring, k) => ring.every((c, j) => v3.dist(c, kept.passages[i]!.rings[k]![j]!) < STILL)));
    if (!same) {
      this.kept = { house: new House(now, ways), parts: now, passages: ways };
      this.lampsIn.clear();
      this.made.houses++;
    }
    this.house = this.kept!.house;
  }

  private lampIn(part: string, i: number, at: Vec3): number {
    let all = this.lampsIn.get(part);
    if (!all) this.lampsIn.set(part, (all = []));
    const was = all[i];
    if (was && v3.dist(was.at, at) < STILL) return was.n;
    const n = this.house.at(at, BEFORE);
    all[i] = { at, n };
    return n;
  }

  private inHouse(p: Vec3): Vec3 {
    return quat.rotateInv(this.q, v3.sub(p, this.p));
  }

  /** A lamp of the house as the eye has it. */
  private forEye(l: Lamp): Lamp {
    return { ...l, at: v3.add(this.p, quat.rotate(this.q, l.at)), dir: l.dir && quat.rotate(this.q, l.dir) };
  }

  /** The row of a part's room: 0 the open, HIDDEN what is not in the picture. */
  of(key: string, zone: string | null): number {
    return this.rows.get(this.house.of(key, zone)) ?? HIDDEN;
  }

  /** The row a piece of a part is lit by that moves with a joint: a door is of the room it is seen from. */
  ofJoint(part: Pick<RoomPart, 'key' | 'form'>, joint: string): number {
    const sides = this.house.byDoor(part, joint, this.eye);
    if (!sides) return OPEN;
    return this.rows.get(sides[0]) ?? this.rows.get(sides[1]) ?? HIDDEN;
  }

  /** The row of the room a point of the eye's axes is in: what a person or a thing there is lit by. */
  at(p: Vec3): number {
    for (const n of this.house.around(this.inHouse(p))) {
      const row = this.rows.get(n);
      if (row !== undefined) return row;
    }
    return HIDDEN;
  }

  /** What burns of the lamps a room is seen to have, 0..1. */
  glow(key: string, zone: string | null): number {
    const n = this.house.of(key, zone);
    const own = (this.marked.get(n) ?? []).filter((m) => m.kind.lux !== undefined);
    return own.length > 0 ? own.reduce((sum, m) => sum + m.share, 0) / own.length : (this.power.get(this.house.rooms[n]!.key) ?? 1);
  }

  /**
   * The light of the rooms, once everything that shines is known; what shines in a room leaves the frame's lights, and what falls out
   * of one joins them. `eye`: the EV100 the eye is used to. `most`: lamps of a room the eye is not in.
   */
  finish(frame: FrameContext, out: Outdoors, eye: number, most: number): void {
    const { house, data } = this;
    const { exposure } = frame;
    this.eyeEv = null;
    if (house.rooms.length === 1) return;
    const within = new Map<number, Lamp[]>();
    const left = frame.lights.filter((l) => {
      const n = this.outside.has(l) ? OPEN : house.at(this.inHouse(l.posRelCam));
      if (n !== OPEN) within.set(n, [...(within.get(n) ?? []), asLamp(l)]);
      return n === OPEN;
    });
    frame.lights.length = 0;
    const { rooms: light, out: falling } = this.lightNow({ ...out, sunDir: quat.rotateInv(this.q, out.sunDir) });
    frame.lights.push(...left, ...falling.map((l) => asLight(this.forEye(l))));
    const ofEye = house.ofEye(this.eye);
    if (ofEye !== OPEN) this.eyeEv = evOf(light[ofEye]!);
    let next = 0;
    for (const [n, row] of this.rows) {
      if (n === OPEN) continue;
      const { ambient, lamps } = light[n]!;
      const mine = [...lamps.map((l) => this.forEye(l)), ...(within.get(n) ?? [])];
      const count = Math.min(mine.length, n === ofEye ? LITE_LIGHTS : Math.max(1, most), LITE_ROOM_LAMPS - next);
      // (Of those of a hall there is room for the ones that do most where the eye is.)
      if (count < mine.length) mine.sort((a, b) => nearness(b) - nearness(a));
      // (The light of those there is no room for comes from everywhere.)
      const rest = mine.slice(count).reduce((sum, l) => sum.map((c, i) => c + (l.intensity[i]! * lumens(l)) / (house.rooms[n]!.area * Math.PI)), [0, 0, 0]);
      const own = exposureFromEv100(shownAt(eye, evOf(light[n]!)));
      data.set([...ambient.map((c, i) => (c + rest[i]!) * exposure), 0, own / exposure, next, count, house.sunlit(n) ? 1 : 0], row * ROOM_FLOATS);
      for (const l of mine.slice(0, count)) {
        const k = exposure / Math.PI;
        const d = l.dir ?? { x: 0, y: 0, z: 1 };
        data.set([l.at.x, l.at.y, l.at.z, l.range, l.intensity[0] * k, l.intensity[1] * k, l.intensity[2] * k, Math.max(l.radius * l.radius, 1e-3), d.x, d.y, d.z, l.dir ? Math.cos(l.cone[1]) : -2], LITE_ROOMS * ROOM_FLOATS + next++ * LAMP_FLOATS);
      }
    }
    this.memory.device.queue.writeBuffer(this.buffer, 0, data);
  }

  /** The light of the house: what it was, as long as nothing that makes it has changed by more than an eye would notice. */
  private lightNow(out: Outdoors): Lit {
    const { house } = this;
    const power = house.rooms.map((r) => this.power.get(r.key) ?? 1);
    const lamps = [...this.marked].flatMap(([n, all]) => all.flatMap(({ at, share }) => [n, at.x, at.y, at.z, share]));
    const by = [...out.around, ...out.sun, ...v3.toTuple(out.sunDir), ...power, ...lamps];
    const was = this.lit;
    if (was && was.house === house && was.by.length === by.length && by.every((x, i) => Math.abs(x - was.by[i]!) <= SAME_LIGHT * Math.abs(was.by[i]!) + SAME)) return was;
    const rooms = lightOf(house, this.marked, (r) => power[r.n]!, out);
    this.made.light++;
    return (this.lit = { house, by, rooms, out: lightOutOf(house, rooms) });
  }

  private sightOf({ camera, renderSize: [w, h] }: FrameContext): Sight {
    const { right, up, forward } = cameraBasis(camera);
    const tan = Math.tan(camera.fovY / 2);
    const [x, y] = lensShiftOf(camera);
    const [r, u, f] = [right, up, forward].map((a) => quat.rotateInv(this.q, a)) as [Vec3, Vec3, Vec3];
    return { eye: this.eye, right: r, up: u, forward: f, half: [((tan * w) / h) * (1 + Math.abs(x)), tan * (1 + Math.abs(y))], scale: h / (2 * tan) };
  }
}

/** What a lamp does at the eye, by its strength and its distance, m. */
const nearness = ({ at, intensity }: Lamp): number => Math.max(...intensity) / (v3.lenSq(at) + 1);

/** How far one turn is from another: two numbers of opposite signs are the same turn. */
const turned = (a: Quat, b: Quat): number => {
  const k = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w < 0 ? -1 : 1;
  return Math.abs(a.x - k * b.x) + Math.abs(a.y - k * b.y) + Math.abs(a.z - k * b.z) + Math.abs(a.w - k * b.w);
};

const asLight = ({ at, dir, intensity, range, cone, radius }: Lamp): LocalLight => ({ posRelCam: at, intensity: [...intensity], range, radius, ...(dir ? { kind: 'spot', dirRelCam: dir, cone } : { kind: 'point' }) });
const asLamp = ({ posRelCam, endRelCam, dirRelCam, intensity, range, cone, radius }: LocalLight): Lamp => ({ at: endRelCam ? v3.lerp(posRelCam, endRelCam, 0.5) : posRelCam, dir: dirRelCam ?? null, intensity, range, cone: cone ?? [0, Math.PI / 4], radius: radius ?? 0, halo: 0 });

