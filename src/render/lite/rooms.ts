/**
 * The rooms of a frame for the lite renderer: which are drawn, by what light and at what exposure. A room has a row in a small table
 * that every mesh can read, its lamps lie together in another; an instance says which row is its own. So no lamp is asked about a
 * surface of another room, and none needs a shadow for it.
 */
import type { LookDef } from '@/core/contracts/form';
import type { FrameContext, LocalLight } from '@/core/contracts/render';
import { v3, type Vec3 } from '@/core/math';
import { cameraBasis, lensShiftOf } from '../core/frame/math';
import { exposureFromEv100, shownAt } from '../shared/exposure';
import { evOf, lampOutside, lampsOf, lightOf, lightOutOf, lumens, type Lamp, type MarkedLamp, type Outdoors } from '../shared/lamps';
import { House, OPEN, type Passage, type RoomPart, type Sight } from '../shared/rooms';
import type { LiteMemory } from './memory';
import { LAMP_FLOATS, LITE_LIGHTS, LITE_ROOM_LAMPS, LITE_ROOMS, ROOM_FLOATS } from './shaders';

/** The row of a room that is not in the picture. */
export const HIDDEN = -1;
/** A lamp on a wall is in the room it shines into: this far before it, m, and as much beside the room's edge. */
const BEFORE = 0.1;

/** A part with rooms or with lamps. */
export interface HousePart extends RoomPart {
  craft: string;
  lamps: LookDef['lamps'];
  /** What its lamps get, 0..1. */
  power: number;
  /** Near enough for its rooms to be looked into. */
  near: boolean;
}

export class LiteRooms {
  readonly buffer: GPUBuffer;
  house = new House([]);
  /** EV100 at which the room the eye is in shows as day; null: it is in none. */
  eyeEv: number | null = null;
  private readonly data = new Float32Array(LITE_ROOMS * ROOM_FLOATS + LITE_ROOM_LAMPS * LAMP_FLOATS);
  /** The rows of the rooms that are in the picture, the nearest first. */
  private rows = new Map<number, number>([[OPEN, 0]]);
  private marked = new Map<number, MarkedLamp[]>();
  private power = new Map<string, number>();

  constructor(private readonly memory: Pick<LiteMemory, 'buffer' | 'device'>) {
    this.buffer = memory.buffer('rooms', this.data.byteLength, GPUBufferUsage.UNIFORM);
  }

  /** Until somebody says what stands there, a frame has no rooms. */
  begin(): void {
    if (this.house.rooms.length > 1) this.house = new House([]);
    this.rows = new Map([[OPEN, 0]]);
    this.marked = new Map();
    this.power = new Map();
  }

  /** The things of the frame that have rooms or lamps. Returns the lamps that light the open, which the frame has now. */
  look(frame: FrameContext, parts: readonly HousePart[], passages: readonly Passage[]): Lamp[] {
    const near = parts.filter((x) => x.near && x.form.zones.length > 0);
    if (near.length > 0) this.house = new House(near, passages);
    for (const x of near) this.power.set(x.key, x.power);
    const { house } = this;
    const eye = house.ofEye;
    const seen = [...house.seen(eye, sightOf(frame))].filter(([n]) => n !== OPEN);
    const far = ([n, doors]: [number, number]): number => doors * 1e3 + v3.len(house.rooms[n]!.centre);
    for (const [n] of seen.sort((a, b) => far(a) - far(b)).slice(0, LITE_ROOMS - 1)) this.rows.set(n, this.rows.size);
    const open: Lamp[] = [];
    for (const part of parts) {
      if (part.lamps.length === 0) continue;
      for (const lamp of lampsOf(part, part.lamps, part.power, frame.snapshot.ut, part.craft)) {
        const n = part.near ? house.at(lamp.out ? v3.addScaled(lamp.at, lamp.out, BEFORE) : lamp.at, BEFORE) : OPEN;
        const outside = n === OPEN ? lampOutside(lamp) : null;
        if (outside) open.push(outside);
        else if (n !== OPEN) this.marked.set(n, [...(this.marked.get(n) ?? []), lamp]);
      }
    }
    for (const lamp of open) frame.lights.push(asLight(lamp));
    return open;
  }

  /** The row of a part's room: 0 the open, HIDDEN what is not in the picture. */
  of(key: string, zone: string | null): number {
    return this.rows.get(this.house.of(key, zone)) ?? HIDDEN;
  }

  /** The row a piece of a part is lit by that moves with a joint: a door is of the room it is seen from. */
  ofJoint(part: Pick<RoomPart, 'key' | 'form'>, joint: string): number {
    const sides = this.house.byDoor(part, joint);
    if (!sides) return OPEN;
    return this.rows.get(sides[0]) ?? this.rows.get(sides[1]) ?? HIDDEN;
  }

  /** The row of the room a point of the eye's axes is in: what a person or a thing there is lit by. */
  at(p: Vec3): number {
    return this.rows.get(this.house.at(p)) ?? HIDDEN;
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
      const n = house.at(l.posRelCam);
      if (n !== OPEN) within.set(n, [...(within.get(n) ?? []), asLamp(l)]);
      return n === OPEN;
    });
    frame.lights.length = 0;
    const light = lightOf(house, this.marked, (r) => this.power.get(r.key) ?? 1, out);
    frame.lights.push(...left, ...lightOutOf(house, light).map(asLight));
    const ofEye = house.ofEye;
    if (ofEye !== OPEN) this.eyeEv = evOf(light[ofEye]!);
    let next = 0;
    for (const [n, row] of this.rows) {
      if (n === OPEN) continue;
      const { ambient, lamps } = light[n]!;
      const mine = [...lamps, ...(within.get(n) ?? [])];
      const count = Math.min(mine.length, n === ofEye ? LITE_LIGHTS : Math.max(1, most), LITE_ROOM_LAMPS - next);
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
}

const asLight = ({ at, dir, intensity, range, cone, radius }: Lamp): LocalLight => ({ posRelCam: at, intensity: [...intensity], range, radius, ...(dir ? { kind: 'spot', dirRelCam: dir, cone } : { kind: 'point' }) });
const asLamp = ({ posRelCam, endRelCam, dirRelCam, intensity, range, cone, radius }: LocalLight): Lamp => ({ at: endRelCam ? v3.lerp(posRelCam, endRelCam, 0.5) : posRelCam, dir: dirRelCam ?? null, intensity, range, cone: cone ?? [0, Math.PI / 4], radius: radius ?? 0, halo: 0 });

function sightOf({ camera, renderSize: [w, h] }: FrameContext): Sight {
  const { right, up, forward } = cameraBasis(camera);
  const tan = Math.tan(camera.fovY / 2);
  const [x, y] = lensShiftOf(camera);
  return { right, up, forward, half: [((tan * w) / h) * (1 + Math.abs(x)), tan * (1 + Math.abs(y))], scale: h / (2 * tan) };
}
