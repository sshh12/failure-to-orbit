/** What somebody in a town sees of its rooms, and by what light. No GPU: the table the renderer is given is read here as it reads it. */
import { describe, expect, it, vi } from 'vitest';
import type { FrameContext } from '@/core/contracts/render';
import type { PartChannels } from '@/core/contracts/form';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { quat, v3, type Quat, type Vec3 } from '@/core/math';
import { HIDDEN, LiteRooms, type HousePart } from '@/render/lite/rooms';
import { LAMP_FLOATS, LITE_ROOMS, ROOM_FLOATS } from '@/render/lite/shaders';
import { evFor, exposureFromEv100, shownAt } from '@/render/shared/exposure';
import type { Outdoors } from '@/render/shared/lamps';
import type { Passage } from '@/render/shared/rooms';
import { assembleVessel, vesselPartSnapshots } from '@/sim/vessel/public';

vi.stubGlobal('GPUBufferUsage', { UNIFORM: 64 });
const defs = await loadDefs(fsDefSource('data/defs'));

/** From the middle of one module to that of the next, port to port, m. */
const APART = 6.6;
/** How far the door of a port slides, m. */
const OPEN = 0.62;
const NIGHT: Outdoors = { around: [0, 0, 0], sun: [0, 0, 0], sunDir: { x: 0, y: 0, z: -1 } };
/** Sunlit ground under a black sky; the Sun on the other side of the house than the window. */
const NOON: Outdoors = { around: [2500, 2450, 2300], sun: [128000, 128000, 128000], sunDir: v3.normalize({ x: -1, y: 0, z: 1 }) };

interface Module {
  vehicle: string;
  at: Vec3;
  /** How far the doors of its ports stand open, and its shutters. */
  doors?: number;
  shutter?: number;
  power?: number;
  /** Values of other channels of its parts. */
  more?: Readonly<Record<string, number>>;
}

/** What the renderer has been given of the rooms last. */
const tables = new WeakMap<LiteRooms, Float32Array>();
function theRooms(): LiteRooms {
  const rooms: LiteRooms = new LiteRooms({ buffer: () => ({}) as GPUBuffer, device: { queue: { writeBuffer: (_b: GPUBuffer, _at: number, data: Float32Array) => void tables.set(rooms, data.slice()) } } as unknown as GPUDevice });
  return rooms;
}

/** What an eye sees that stands at `eye` and looks along `ahead`: Z is up. */
function seen(modules: readonly Module[], eye: Vec3, ahead: Vec3, out: Outdoors = NIGHT, { ev = null as number | null, passages = [] as Passage[], rooms = theRooms() } = {}) {
  const parts = modules.flatMap(({ vehicle, at, doors = 0, shutter = 0, power = 1, more = {} }, i): HousePart[] =>
    vesselPartSnapshots(assembleVessel(defs, vehicle)).flatMap((p) => {
      const def = defs.parts[p.def]!;
      if (!def.form) return [];
      const channels: PartChannels = { names: ['door', 'shutter', ...Object.keys(more)], values: Float64Array.of(doors, shutter, ...Object.values(more)) };
      return [{ key: `${i}/${p.instanceId}`, craft: String(i), form: def.form, channels, p: v3.sub(v3.add(at, p.localPos), eye), q: p.localRot, lamps: def.look?.lamps ?? [], power, near: true }];
    }),
  );
  const open = evFor(Math.max(out.sun[0] + Math.PI * out.around[0], 0.12), []);
  const right = v3.normalize(v3.cross(ahead, { x: 0, y: 0, z: 1 }));
  const look: Quat = quat.fromBasis(right, v3.cross(right, ahead), v3.neg(ahead));
  const frame = (exposure: number): FrameContext => ({ camera: { qViewToRoot: look, fovY: 1.1 }, renderSize: [1400, 640], exposure, lights: [], snapshot: { ut: 0 } }) as unknown as FrameContext;
  const say = (exposure: number, used: number): void => {
    rooms.begin();
    rooms.look(frame(exposure), parts, passages);
    rooms.finish(frame(exposure), out, used, 8);
  };
  // (The eye gets used to the room it is in, which the frame before has found.)
  say(1, 0);
  const used = ev ?? rooms.eyeEv ?? open;
  const exposure = exposureFromEv100(shownAt(used, open));
  say(exposure, used);
  const table = tables.get(rooms)!;
  const row = (module: number, part: string, zone: string): number => rooms.of(`${module}/${part}`, zone);
  return {
    row,
    rooms,
    exposure,
    /** Whether the Sun itself shines into a room. */
    sunny: (of: number): boolean => table[of * ROOM_FLOATS + 7] === 1,
    /** What a white surface at a place is shown at. */
    shown(at: Vec3, n: Vec3, of: number): number {
      const r = table.subarray(of * ROOM_FLOATS, (of + 1) * ROOM_FLOATS);
      let sum = r[0]!;
      for (let i = r[5]!; i < r[5]! + r[6]!; i++) {
        const l = table.subarray(LITE_ROOMS * ROOM_FLOATS + i * LAMP_FLOATS).subarray(0, LAMP_FLOATS);
        const to = v3.sub({ x: l[0]!, y: l[1]!, z: l[2]! }, v3.sub(at, eye));
        const d2 = v3.lenSq(to);
        const beam = l[11]! < -1 ? 1 : Math.max(0, -v3.dot(v3.normalize(to), { x: l[8]!, y: l[9]!, z: l[10]! }));
        sum += (l[4]! * Math.max(0, v3.dot(v3.normalize(to), n)) * beam * Math.max(0, 1 - d2 / l[3]! ** 2) ** 2) / Math.max(d2, l[7]!);
      }
      return sum * r[4]!;
    },
  };
}

const ROOM = 'hull.room';
const [HAB, NODE, COMMONS] = [0, 1, 2];
/** Three modules in a row along Y: one sleeps in the first, the second joins them. */
const row = (doors: number, more: Partial<Module> = {}): Module[] => ['module-hab', 'module-node', 'module-commons'].map((vehicle, i) => ({ vehicle, at: { x: 0, y: i * APART, z: 0 }, doors, ...(i === NODE ? more : {}) }));
const EYES = 0.55;
const inHab: Vec3 = { x: 0, y: -1, z: EYES };
const along: Vec3 = { x: 0, y: 1, z: 0 };
/** On the floor of the hab before the door to the node. */
const floorByDoor: Vec3 = { x: 0, y: 1.8, z: -1.05 };
const up: Vec3 = { x: 0, y: 0, z: 1 };

describe('the rooms of a town', () => {
  it('behind a shut door nothing is drawn and nothing shines through the wall; an open one shows the next room, and its light lies before the door', () => {
    const shut = seen(row(0), inHab, along);
    expect([shut.row(NODE, 'hull', ROOM), shut.row(COMMONS, 'hull', ROOM)]).toEqual([HIDDEN, HIDDEN]);
    const light = shut.shown(floorByDoor, up, shut.row(HAB, 'hull', ROOM));
    expect(light).toBeGreaterThan(0.1);
    const dark = seen(row(0, { power: 0 }), inHab, along);
    expect(dark.shown(floorByDoor, up, dark.row(HAB, 'hull', ROOM))).toBe(light);

    const own = { ...row(OPEN)[HAB]!, power: 0 };
    const night = (power: number) => seen([own, { ...row(OPEN, { power })[NODE]! }], inHab, along, NIGHT, { ev: 2 });
    const lit = night(1);
    expect(lit.row(NODE, 'hull', ROOM)).toBeGreaterThan(0);
    const hab = lit.row(HAB, 'hull', ROOM);
    const before = lit.shown(floorByDoor, up, hab);
    expect(before).toBeGreaterThan(0.02);
    expect(before).toBeGreaterThan(3 * lit.shown({ ...floorByDoor, y: -2.4 }, up, hab));
    expect(night(0).shown(floorByDoor, up, hab)).toBe(0);
  });

  it('one sees as far as the doors stand in a line, and not out of the corner of a room', () => {
    const through = seen(row(OPEN), inHab, along);
    expect(through.row(COMMONS, 'hull', ROOM)).toBeGreaterThan(0);
    const aside = seen(row(OPEN), { x: -1.5, y: 1.6, z: EYES }, along);
    expect(aside.row(COMMONS, 'hull', ROOM)).toBe(HIDDEN);
    const away = seen(row(OPEN), inHab, v3.neg(along));
    expect(away.row(NODE, 'hull', ROOM)).toBe(HIDDEN);
  });

  it('a tunnel between two ports is a way for the eye and keeps the day out', () => {
    const LONG = 2;
    const ring = (y: number): Vec3[] => [[-0.6, -1.05], [0.6, -1.05], [0.6, 1.05], [-0.6, 1.05]].map(([x, z]) => v3.sub({ x: x!, y, z: z! }, inHab));
    const modules = row(OPEN, { at: { x: 0, y: APART + LONG, z: 0 }, power: 0 }).slice(0, 2).map((m) => ({ ...m, power: 0 }));
    const day = (passages: Passage[]) => seen(modules, inHab, along, NOON, { ev: 8, passages });
    const before = (s: ReturnType<typeof day>): number => s.shown(floorByDoor, up, s.row(HAB, 'hull', ROOM));
    const apart = day([]);
    const joined = day([{ key: 'tunnel', rings: [ring(APART / 2), ring(APART / 2 + LONG)] }]);
    // (The other doors of both stand open to the day.)
    expect(before(apart)).toBeGreaterThan(0.1);
    expect(before(joined)).toBeLessThan(before(apart) / 3);
    expect(joined.row(NODE, 'hull', ROOM)).toBeGreaterThan(0);
    const tunnel = joined.rooms.of('tunnel', '');
    expect(tunnel).toBeGreaterThan(0);
    expect(joined.sunny(tunnel)).toBe(false);
  });

  it('at noon one reads in the room, sees the ground outside, and from there into the room: neither is white, neither is black', () => {
    const commons: Module = { vehicle: 'module-commons', at: v3.zero() };
    // A white face in full sunlight is shown at 1.9, a phone's picture ends at 4, and under a fiftieth nothing is made out.
    const white = (x: number): boolean => x > 4;
    const black = (x: number): boolean => x < 0.02;
    // (The ground throws back a fifth, the walls nearly all.)
    const ground = (exposure: number): number => (0.2 * 0.57 * 128000 * exposure) / Math.PI;
    const wall: [Vec3, Vec3] = [{ x: -1.9, y: 1.2, z: 0 }, { x: 1, y: 0, z: 0 }];

    const inside = seen([commons], { x: -0.8, y: 0, z: EYES }, v3.normalize({ x: 1, y: 0.5, z: -0.1 }), NOON);
    expect(inside.sunny(inside.row(0, 'hull', ROOM))).toBe(true);
    const ofWall = inside.shown(...wall, inside.row(0, 'hull', ROOM));
    expect(ofWall).toBeGreaterThan(0.15);
    expect(white(ofWall)).toBe(false);
    expect(white(ground(inside.exposure)) || black(ground(inside.exposure))).toBe(false);

    const outside = seen([commons], { x: 7, y: 1.2, z: 0 }, { x: -1, y: 0, z: 0 }, NOON);
    expect(ground(outside.exposure)).toBeLessThan(ground(inside.exposure));
    const room = outside.row(0, 'hull', ROOM);
    expect(room).toBeGreaterThan(0);
    const ofRoom = outside.shown(...wall, room);
    expect(white(ofRoom) || black(ofRoom)).toBe(false);
  });

  it('a shutter before the window keeps the day out', () => {
    const light = (shutter: number, out: Outdoors): number => {
      const s = seen([{ vehicle: 'module-commons', at: v3.zero(), shutter, power: 0 }], { x: -0.8, y: 0, z: EYES }, { x: 1, y: 0, z: 0 }, out, { ev: 8 });
      return s.shown({ x: -1.9, y: 1.2, z: 0 }, { x: 1, y: 0, z: 0 }, s.row(0, 'hull', ROOM));
    };
    const day = light(0, NOON);
    expect(day).toBeGreaterThan(0.01);
    expect(light(1.6, NOON)).toBeLessThan(day / 20);
  });

  it('a shutter that is run before the window is seen by the light of the room from within, and by day from outside', () => {
    const lightOfShutter = (eye: Vec3, ahead: Vec3): { shutter: number; room: number } => {
      const s = seen([{ vehicle: 'module-commons', at: v3.zero(), shutter: 1.6 }], eye, ahead, NOON);
      return { shutter: s.rooms.ofJoint({ key: '0/hull', form: defs.parts['module-commons']!.form! }, 'shutter'), room: s.row(0, 'hull', ROOM) };
    };
    const within = lightOfShutter({ x: -0.8, y: 0, z: EYES }, { x: 1, y: 0, z: 0 });
    expect(within.room).toBeGreaterThan(0);
    expect(within.shutter).toBe(within.room);
    expect(lightOfShutter({ x: 8, y: 1.2, z: 0 }, { x: -1, y: 0, z: 0 }).shutter).toBe(0);
  });

  it('the lamps of a ship\'s hangar light its floor, and its stairs go on into the island on her deck', () => {
    const ship = (lamps: number): Module[] => [{ vehicle: 'fleet-carrier', at: v3.zero(), more: { 'lamps.on': lamps, 'stair-door.leaf': 95 } }];
    const inHangar: Vec3 = { x: 0, y: 60, z: 10.2 };
    const floor: Vec3 = { x: -8, y: 78, z: 8.55 };
    const light = (lamps: number): number => {
      const s = seen(ship(lamps), inHangar, along, NIGHT, { ev: 6 });
      expect(s.row(0, 'hull', 'hangar')).toBeGreaterThan(0);
      return s.shown(floor, up, s.row(0, 'hull', 'hangar'));
    };
    expect(light(1)).toBeGreaterThan(0.1);
    expect(light(0)).toBeLessThan(light(1) / 20);

    const onStairs = seen(ship(1), { x: 34.2, y: -31, z: 12 }, v3.normalize({ x: 0, y: 0.2, z: 1 }));
    expect(onStairs.row(0, 'hull', 'stairs')).toBeGreaterThan(0);
    expect(onStairs.row(0, 'island', 'tower')).toBeGreaterThan(0);
  });

  it('the hollow before a port where nothing is joined is as light as the wall beside it, and is a room once a tunnel ends there', () => {
    const before: Vec3 = { x: 0, y: 9, z: 0 };
    const alone = seen([{ vehicle: 'module-hab', at: v3.zero() }], before, v3.neg(along), NOON);
    expect(alone.row(0, 'a', 'lip')).toBe(0);
    const within: Vec3 = { ...before, y: 4.5 };
    const ring = (y: number): Vec3[] => [[-0.6, -1.05], [0.6, -1.05], [0.6, 1.05], [-0.6, 1.05]].map(([x, z]) => v3.sub({ x: x!, y, z: z! }, within));
    const joined = seen([{ vehicle: 'module-hab', at: v3.zero() }], within, v3.neg(along), NOON, { passages: [{ key: 'tunnel', rings: [ring(3.3), ring(5.3)] }] });
    expect(joined.row(0, 'a', 'lip')).toBeGreaterThan(0);
  });

  it('the light and the sight of rooms follow whoever walks, a door that opens and a lamp that goes out, as if all had been found anew', () => {
    const rooms = theRooms();
    const walk: [Module[], Vec3, Vec3][] = [
      [row(0), inHab, along],
      [row(0), { ...inHab, x: 0.8 }, v3.normalize({ x: -0.4, y: 1, z: 0 })],
      [row(0.3), { ...inHab, x: 0.8 }, along],
      [row(OPEN), { ...inHab, y: 1 }, along],
      [row(OPEN, { power: 0 }), { ...inHab, y: 1 }, along],
      [row(OPEN, { at: { x: 0.5, y: APART, z: 0 } }), { ...inHab, y: 1 }, along],
    ];
    for (const [i, [modules, eye, ahead]] of walk.entries()) {
      const [kept, fresh] = [seen(modules, eye, ahead, NOON, { rooms }), seen(modules, eye, ahead, NOON)];
      for (const [module, part, zone] of [[HAB, 'hull', ROOM], [HAB, 'a', 'lip'], [NODE, 'b', 'lip'], [NODE, 'hull', ROOM], [COMMONS, 'hull', ROOM]] as const) expect(kept.row(module, part, zone), `step ${i}, ${zone} of ${module}`).toBe(fresh.row(module, part, zone));
      const light = (s: ReturnType<typeof seen>): number => s.shown(floorByDoor, up, s.row(HAB, 'hull', ROOM));
      expect(Math.abs(light(kept) / light(fresh) - 1), `step ${i}`).toBeLessThan(0.03);
    }
  });

  it('who hangs outside by the thin wall or the shut door of a cab has the light of the open, from wherever one looks; in an open doorway they are on one side of it', () => {
    const cab: Vec3 = { x: 0, y: 7.1, z: 1.6 };
    const from = (eye: Vec3, doors: number) => seen([{ vehicle: 'heavy-lander', at: v3.zero(), more: { door: doors } }], eye, v3.normalize(v3.sub(cab, eye)), NOON);
    for (const eye of [{ x: 8, y: 7.5, z: 1.6 }, { x: 2.5, y: 7.4, z: 9 }, { x: 2.5, y: 7.4, z: -9 }, { x: 0.3, y: 7.3, z: 1.5 }, { x: 1.5, y: 7.3, z: 1.6 }]) {
      const s = from(eye, 0);
      for (const chest of [{ x: 1.46, y: 7.4, z: 1.05 }, { x: 1.46, y: 7.2, z: 1.6 }, { x: 1.48, y: 7.3, z: 2.2 }]) expect(s.rooms.at(v3.sub(chest, eye)), `seen from ${JSON.stringify(eye)}`).toBe(0);
      expect(s.rooms.eyeEv === null, 'the eye itself').toBe(eye.x > 1.4);
    }
    const open = from({ x: 8, y: 7.5, z: 1.6 }, 3);
    expect(open.rooms.at({ x: 1.31 - 8, y: 7.1 - 7.5, z: 0 })).toBeGreaterThan(0);
    expect(open.rooms.at({ x: 1.48 - 8, y: 7.1 - 7.5, z: 0 })).toBe(0);
  });

  it('under a canopy it is as light as outside, by day and with the eye in the seat', () => {
    for (const [vehicle, zone, eye] of [['carrier-jet', 'cockpit', { x: 0, y: 4.6, z: 1.1 }], ['pickup', 'cab', { x: 0, y: -0.3, z: 1.4 }], ['utility-plane', 'cabin', { x: 0, y: 0.4, z: 0.4 }]] as const) {
      const s = seen([{ vehicle, at: v3.zero() }, { vehicle: 'module-hab', at: { x: 30, y: 0, z: 0 } }], eye, along, NOON);
      const part = assembleVessel(defs, vehicle).parts[0]!;
      expect(s.row(0, part.instanceId, zone), vehicle).toBe(0);
      expect(s.rooms.eyeEv, vehicle).toBeNull();
    }
  });
});
