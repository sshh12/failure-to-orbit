/**
 * THE ROOMS OF A PART as whoever draws it needs them: which of its models stand in a room nobody can look into while its doors are
 * shut, who is in such a room, whether a door stands open, and which faces look into a room the sky does not reach.
 */
import type { DoorDef, FormDef, PaneDef, PartChannels, ZoneDef } from '@/core/contracts/form';
import type { Pose } from '@/core/contracts/frames';
import { channelValue, jointPose, jointPosition } from '@/core/form/pose';
import { inZone, present } from '@/core/form/zones';
import { quat, v3, type Vec3, type Vec3Tuple } from '@/core/math';
import type { BuiltMesh } from './geom/builder';

/** The room of the part this one is mounted on, as a door names it. */
const PARENT = '@parent';
/** A door this far from where it stands shut can be looked past, m or degrees. */
const AJAR = 0.01;

/** What lies between a part's own door and the outside: open to whoever stands before it. */
const outer = (form: FormDef, zone: string): boolean => form.doors.some((d) => (d.zoneA === PARENT && d.zoneB === zone) || (d.zoneB === PARENT && d.zoneA === zone));

const known = new WeakMap<FormDef, ZoneDef[]>();
/** The rooms that can be seen into only through a door that stands open. (Asked for every person in every picture.) */
export function shutRoomsOf(form: FormDef): readonly ZoneDef[] {
  let rooms = known.get(form);
  if (!rooms) known.set(form, (rooms = form.zones.filter((z) => z.sealed && !outer(form, z.id))));
  return rooms;
}
/** Whether a point of a part is in such a room. */
export const inShutRoom = (form: FormDef, p: Vec3, channels: PartChannels | null): boolean => shutRoomsOf(form).some((z) => present(form, z.when, channels) && inZone(z, p));

/** The models of a part that stand in such a room, by name. */
export function modelsInRooms(form: FormDef | null | undefined, models: Readonly<Record<string, { piece?: { zone: string | null } }>>): ReadonlySet<string> {
  const rooms = new Set(form ? shutRoomsOf(form).map((z) => z.id) : []);
  return new Set(Object.keys(models).filter((name) => rooms.has(models[name]!.piece?.zone ?? '')));
}

/** Whether a door of the part is open, or cannot be shut. */
export const ajar = (form: FormDef, channels: PartChannels | null): boolean =>
  form.doors.some(({ joint }) => {
    const j = form.joints.find((x) => x.id === joint);
    return !j || Math.abs(jointPosition(j, channelValue(form, channels, j.channel)) - jointPosition(j, channelValue(form, null, j.channel))) > AJAR;
  });

/**
 * What of the sky's light comes into a room whose doors are shut. None does; but a room without a lamp would be seen by nobody who
 * stands in it, so this much is let in until its own light is reckoned with.
 */
export const SEALED_SKY = 0.1;
/** A piece looks into a room when what lies this far before it is in the room, m. */
const BEFORE = 0.1;
/** The inner side of a wall is this near to the room it is round, m: a drum's stands off from the boxes its room is made of. */
const BEHIND = 1.2;
/** The openings of a wall are as deep as the wall is thick: their sides belong to the room up to this far out of it, m. */
const DEEP = 0.35;
/** The cosine to the way to the room from which on a face looks along it. */
const ASLANT = 0.35;

/** Whether a face of a wall, `p` with the normal `n`, is on the side of a room: its inner side, which stands off from the room, or the side of an opening. */
function ofRoom({ pieces }: ZoneDef, p: Vec3, n: Vec3): boolean {
  let [nearest, towards] = [Infinity, 0];
  for (const { at, size } of pieces) {
    const [x, y, z] = [p.x, p.y, p.z].map((c, a) => Math.max(at[a]! - size[a]! / 2, Math.min(at[a]! + size[a]! / 2, c)) - c) as Vec3Tuple;
    const d = Math.hypot(x, y, z);
    if (d < nearest) [nearest, towards] = [d, x * n.x + y * n.y + z * n.z];
  }
  return (nearest < BEHIND && towards > nearest * ASLANT) || (nearest < DEEP && towards >= -nearest * ASLANT);
}

/** What is mounted at a socket has its door this far out of it, m: a wall that stands out further is seen by who is before that door. */
const DOOR_AT = 0.1;
/** Whether a point of a wall, with the normal `n`, is of an opening's side that stands out into what is mounted at one of the sockets. */
const inSocket = ({ sockets }: FormDef, p: Vec3, n: Vec3): boolean =>
  sockets.some(({ at, out, size }) => {
    const [off, way] = [v3.sub(p, v3.fromTuple(at)), v3.fromTuple(out)];
    const far = v3.dot(off, way);
    return far > DOOR_AT && Math.abs(v3.dot(n, way)) < ASLANT && v3.dot(off, off) - far * far < (size * size) / 4;
  });

/** The sides of a wall round a door or a pane reach this far over its edge, m. */
const FRAME = 0.05;
/** The frame of a pane reaches this far over its edge, m, and what can be run before it, a shutter. */
const PANE_FRAME = 0.15;
const COVER = 0.35;
/** The cosine to the way out from which on a cover looks back at the house. */
const LOOKS_BACK = -0.6;

const middleOf = ({ pieces }: ZoneDef): Vec3 => v3.scale(pieces.reduce((sum, p) => v3.add(sum, v3.fromTuple(p.at)), v3.zero()), 1 / pieces.length);

/** Whether a point is before an opening with its middle at `at`, not further than `over` beside it. */
function facing(p: Vec3, at: Vec3, way: Vec3, up: Vec3, width: number, height: number, over = FRAME): boolean {
  const off = v3.sub(p, at);
  return Math.abs(v3.dot(off, up)) < height / 2 + over && Math.abs(v3.dot(off, v3.cross(up, way))) < width / 2 + over;
}

/**
 * Whether what is at `p` with the normal `n` belongs to the room of the part this one is mounted on: it lies on that side of its own
 * door, in the doorway or looking into the room.
 */
function behindDoor(form: FormDef, d: DoorDef): ((p: Vec3, n: Vec3) => boolean) | null {
  const lip = form.zones.find((z) => z.id === (d.zoneA === PARENT ? d.zoneB : d.zoneA));
  if (!lip) return null;
  const [at, up] = [v3.fromTuple(d.at), v3.fromTuple(d.up)];
  const off = v3.sub(at, middleOf(lip));
  const way = v3.normalize(v3.addScaled(off, up, -v3.dot(off, up)));
  const middle = v3.addScaled(at, up, d.height / 2);
  return (p, n) => {
    const looks = v3.dot(n, way);
    return v3.dot(v3.sub(v3.addScaled(p, n, BEFORE), at), way) > 0 && (looks > ASLANT || (looks > -0.5 && facing(p, middle, way, up, d.width, d.height)));
  };
}

/** The way out through a pane of a room, whether a point is in its opening, or `over` metres beside it, and whether on the room's side of it. Null: it is between two rooms. */
function throughPane(rooms: readonly ZoneDef[], pane: PaneDef): { out: Vec3; frames: (p: Vec3, over?: number) => boolean; within: (p: Vec3) => boolean } | null {
  const room = rooms.find((z) => z.id === pane.zoneA || z.id === pane.zoneB);
  if (!room || (pane.zoneA !== '' && pane.zoneB !== '')) return null;
  const [at, up, n] = [v3.fromTuple(pane.at), v3.fromTuple(pane.up), v3.fromTuple(pane.normal)];
  const out = v3.dot(v3.sub(at, middleOf(room)), n) < 0 ? v3.scale(n, -1) : n;
  return { out, within: (p) => v3.dot(v3.sub(p, at), out) < 0, frames: (p, over) => Math.abs(v3.dot(v3.sub(p, at), out)) < DEEP && facing(p, at, out, up, pane.width, pane.height, over) };
}

/** Where a joint of a part has its piece at rest and at both ends of its way. */
function placesOf(form: FormDef, joint: string | null): Pose[] {
  const j = form.joints.find((x) => x.id === joint);
  if (!j) return [{ p: v3.zero(), q: quat.identity() }];
  const ends = j.curve?.length ? [j.curve[0]![0], j.curve[j.curve.length - 1]![0]] : (j.range ?? []);
  return [form.rest[j.channel] ?? 0, ...ends].map((value) => jointPose(form, j.id, { names: [j.channel], values: Float64Array.of(value) }, { p: v3.zero(), q: quat.identity() }));
}
const cornerOf = ({ x, y, z }: Vec3): string => [x, y, z].map((v) => Math.round(v * 1e3)).join();

/** Points in a triangle, by the share of its corners. */
const SPREAD = [[1, 1, 1], [3, 1, 1], [1, 3, 1], [1, 1, 3], [2, 2, 1], [2, 1, 2], [1, 2, 2]].map((w) => w.map((x) => x / (w[0]! + w[1]! + w[2]!)) as Vec3Tuple);

/** Takes the sky from the faces of a part that look into a shut room of its own or of the part it is mounted on. Null: it has none. */
export function closeRooms(form: FormDef): ((mesh: BuiltMesh, joint: string | null, zone: string | null) => void) | null {
  const rooms = shutRoomsOf(form);
  const inward = form.doors.flatMap((d) => (d.zoneA === PARENT || d.zoneB === PARENT ? (behindDoor(form, d) ?? []) : []));
  if (rooms.length === 0 && inward.length === 0) return null;
  const panes = form.panes.flatMap((pane) => throughPane(rooms, pane) ?? []);
  return ({ positions: P, normals: N, masks, indices, meta }, joint, zone) => {
    if (!masks) return;
    const within = rooms.some((z) => z.id === zone);
    const places = placesOf(form, joint);
    const inPlace = (A: Float32Array, i: number, { p, q }: Pose, point: boolean): Vec3 => {
      const v = quat.rotate(q, { x: A[i * 3]!, y: A[i * 3 + 1]!, z: A[i * 3 + 2]! });
      return point ? v3.add(p, v) : v;
    };
    const [points, normals] = [P, N].map((A, k) => Array.from({ length: P.length / 3 }, (_, i) => inPlace(A, i, places[0]!, k === 0))) as [Vec3[], Vec3[]];
    /** Whether a point belongs to a room by one of its panes: it is of the frame within, or of what can be run before the pane and looks back at the house wherever it is. */
    const byPane = (i: number): boolean =>
      panes.some(({ out, frames, within: inside }) =>
        joint === null
          ? inside(points[i]!) && v3.dot(normals[i]!, out) < ASLANT && frames(points[i]!, PANE_FRAME)
          : places.every((to) => v3.dot(inPlace(N, i, to, false), out) < LOOKS_BACK) && places.some((to) => frames(inPlace(P, i, to, true), COVER)),
      );
    // A wall that ends a room goes on beside it, to where it meets the next: all of a flat side is in the room if some of it is.
    const sides = new Map<string, { corners: number[]; inRoom: boolean }>();
    const ofWall = new Uint8Array(points.length);
    for (let i = 0; i < indices.length; i += 3) {
      const c = meta.triComponent[i / 3]!;
      if (meta.tags[c] !== 'wall') continue;
      const corners = [indices[i]!, indices[i + 1]!, indices[i + 2]!];
      const n = normals[corners[0]!]!;
      const side = [c, ...v3.toTuple(n).map((x) => Math.round(x * 1e3)), Math.round(v3.dot(points[corners[0]!]!, n) * 1e3)].join();
      let of = sides.get(side);
      if (!of) sides.set(side, (of = { corners: [], inRoom: false }));
      of.corners.push(...corners);
      for (const v of corners) ofWall[v] = 1;
      of.inRoom ||= SPREAD.some((w) => {
        const before = corners.reduce((sum, v, k) => v3.addScaled(sum, points[v]!, w[k]!), v3.scale(n, BEFORE));
        return rooms.some((z) => inZone(z, before));
      });
    }
    // (The sides of a window belong to the room as far as its glass: not where they meet the outer skin.)
    const outdoors = new Set(points.flatMap((p, i) => (ofWall[i] && panes.some(({ out, frames }) => v3.dot(normals[i]!, out) > 0.5 && frames(p)) ? cornerOf(p) : [])));
    const inRoom = new Set([...sides.values()].flatMap((of) => (of.inRoom ? of.corners : [])));
    points.forEach((p, i) => {
      const n = normals[i]!;
      const before = v3.addScaled(p, n, BEFORE);
      const looksIn = (z: ZoneDef): boolean => inZone(z, before) || (ofWall[i] === 1 && ofRoom(z, p, n));
      if (within || inward.some((of) => of(p, n)) || (ofWall[i] === 0 && byPane(i)) || ((inRoom.has(i) || rooms.some(looksIn)) && !(ofWall[i] && (outdoors.has(cornerOf(p)) || inSocket(form, p, n))))) masks[i * 4 + 1] = Math.round(masks[i * 4 + 1]! * SEALED_SKY);
    });
  };
}
