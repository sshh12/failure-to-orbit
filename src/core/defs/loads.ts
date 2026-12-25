/**
 * A LAUNCH WITH LOADS. What rides in the bays of a vehicle is a craft of its own from the pad on: it has its own definition, its own
 * name and its own id, and the carrier's definition knows of it only what a bay takes. Here a request is made into what stands on
 * the pad, or into the sentence for whoever asked why it cannot.
 *
 * A bay says what fits by class, by weight and by room, all three with everything the load itself carries. Its box is in the
 * axes of the vehicle it is of, measured from the face the load is held at.
 */
import type { LinkJoin } from '../contracts/assembly';
import type { DefLibrary, PartDef, ResourceId, VehicleDef, VehicleId } from '../contracts/defs';
import type { LoadRequest } from '../contracts/things';
import { quat } from '../math/quat';
import { v3, type Vec3 } from '../math/vec3';
import { posesOf, within, type PartPose } from './placement';
import { facesFit, facesOf, faceToFace, type PartFace } from './sockets';

/** How deep loads ride in loads: a truck on a pallet under a hoist. */
export const LOADS_DEEP = 2;
/** A load may reach this far out of its bay's box, m: rounding, not room. */
const ROOM = 1e-6;
const AROUND = 32;

export interface LaunchCraft {
  /** The id it is on record under already; absent: whoever builds it gives it one. */
  craftId?: string;
  vehicle: VehicleId;
  name: string;
  /** Of the parts that do not stand as their file says, by part. */
  resources: Record<string, Record<ResourceId, number>>;
  /** Its frame in the frame of the launched vehicle. */
  pose: PartPose;
  /** What holds it; null for the launched vehicle itself. */
  held: { by: number; bay: string } | null;
}

/** Everything that stands on the pad, whatever craft it is of. */
export interface LaunchBuild {
  /** The launched vehicle, then every load, each followed by what it carries. */
  crafts: LaunchCraft[];
  /** Where every part stands in the frame of the launched vehicle, craft by craft. */
  parts: { craft: number; id: string; def: PartDef; pose: PartPose }[];
  /** `a` holds and `b` is held, by craft and part. */
  links: { a: { craft: number; part: string }; b: { craft: number; part: string }; join: LinkJoin }[];
  /** At lift-off, without what stays behind on the pad: kg, m, m. */
  mass: number;
  height: number;
  diameter: number;
}

type Bay = NonNullable<VehicleDef['bays']>[number];
type Placed = LaunchBuild['parts'][number];

const isClamp = (def: PartDef): boolean => def.modules.some((m) => m.type === 'launchClamp');
const tonnes = (kg: number): string => (kg < 1000 ? `${Math.round(kg)} kg` : `${(kg / 1000).toFixed(1)} t`);
const metres = (m: number): string => `${m.toFixed(1)} m`;

/** Points of a part between which all of it is: the corners of its form, folded legs' feet and hinges, else its bounds. */
function cornersOf(def: PartDef): Vec3[] {
  const legs = def.modules.find((m) => m.type === 'legs');
  if (legs) return legs.legs.flatMap((l) => [v3.fromTuple(l.footStowed), v3.fromTuple(l.hinge)]);
  if (def.form) {
    const ends = [def.form.envelope.min, def.form.envelope.max];
    return ends.flatMap((x) => ends.flatMap((y) => ends.map((z) => ({ x: x[0], y: y[1], z: z[2] }))));
  }
  const { radius, yMin, yMax } = def.bounds;
  return Array.from({ length: AROUND }, (_, k) => (k * 2 * Math.PI) / AROUND).flatMap((a) => [yMin, yMax].map((y) => ({ x: radius * Math.sin(a), y, z: radius * Math.cos(a) })));
}

function* cornersIn(parts: readonly Placed[]): Generator<Vec3> {
  for (const { def, pose } of parts) if (!isClamp(def)) for (const c of cornersOf(def)) yield v3.add(pose.pos, quat.rotate(pose.rot, c));
}

const AXES = ['x', 'y', 'z'] as const;

/** Why what stands at `corners` (from the bay's face, in the carrier's axes) is not in the box; null = it is. */
function roomFor(name: string, corners: readonly Vec3[], bay: Bay, carrier: string): string | null {
  const { min, max } = bay.takes.box;
  const of = AXES.map((a, i) => {
    const from = corners.reduce((m, c) => Math.min(m, c[a]), Infinity);
    const to = corners.reduce((m, c) => Math.max(m, c[a]), -Infinity);
    return { size: to - from, room: max[i]! - min[i]!, out: Math.max(min[i]! - from, to - max[i]!) };
  });
  const longest = of.reduce((k, x, i) => (x.size > of[k]!.size + ROOM ? i : k), 0);
  const what = (i: number): string => (i === longest ? 'long' : i === 1 ? 'high' : 'wide');
  const larger = of.findIndex((x) => x.size > x.room + ROOM);
  if (larger >= 0) return `${name} is ${metres(of[larger]!.size)} ${what(larger)}, and the bay of ${carrier} has room for ${metres(of[larger]!.room)}`;
  const worst = Math.max(...of.map((x) => x.out));
  return worst > ROOM ? `${name} would stand ${worst.toFixed(2)} m out of the bay of ${carrier}` : null;
}

/** The first part of a vehicle that is held at such a face, and the face; `face` null: any. Nothing of its own stands on that face. */
function holdOf(parts: readonly Placed[], vehicle: VehicleDef, port: boolean, face: PartFace): { part: Placed; face: PartFace } | null {
  for (const part of parts) {
    for (const own of facesOf(part.def)) {
      if (own.port !== port || !facesFit(face, own)) continue;
      const taken = vehicle.parts.some((p) => (p.id === part.id && p.parent !== null && p.node === own.node) || (p.parent === part.id && p.parentNode === own.node));
      if (!taken) return { part, face: own };
    }
  }
  return null;
}

/** kg of a part as it is launched. */
function massOf(def: PartDef, full: Readonly<Record<ResourceId, number>> | undefined, asked: Readonly<Record<ResourceId, number>> | undefined): number {
  return (def.resources ?? []).reduce((m, r) => m + (asked?.[r.resource] ?? full?.[r.resource] ?? r.capacity), def.dryMass);
}

/** What the amounts asked for name that is not there; null = all of it is, and fits. */
function amountsFault(vehicle: VehicleDef, parts: DefLibrary['parts'], asked: LaunchCraft['resources']): string | null {
  for (const [part, amounts] of Object.entries(asked)) {
    const def = parts[vehicle.parts.find((p) => p.id === part)?.def ?? ''];
    if (def === undefined) return `${vehicle.name} has no part "${part}"`;
    for (const [resource, kg] of Object.entries(amounts)) {
      const tank = def.resources?.find((r) => r.resource === resource);
      if (tank === undefined) return `The ${def.name} of ${vehicle.name} has no tank for ${resource}`;
      if (!(kg >= 0 && kg <= tank.capacity)) return `The ${def.name} of ${vehicle.name} holds 0 to ${tonnes(tank.capacity)} of ${resource}`;
    }
  }
  return null;
}

/**
 * What a vehicle and its loads are on the pad. A string is the sentence why not. The definitions must be a library's, checked when
 * it was loaded: a vehicle whose file cannot be put together throws.
 */
export function composeLaunch(vehicle: VehicleDef, loads: readonly LoadRequest[], defs: Pick<DefLibrary, 'parts' | 'vehicles'>): LaunchBuild | string {
  const crafts: LaunchCraft[] = [];
  const parts: Placed[] = [];
  const links: LaunchBuild['links'] = [];
  const masses: number[] = [];

  /** Puts a vehicle at `pose` and what it carries into its bays. */
  const stand = (v: VehicleDef, name: string, resources: LaunchCraft['resources'], pose: PartPose, held: LaunchCraft['held'], carries: readonly LoadRequest[], deep: number): string | null => {
    const fault = amountsFault(v, defs.parts, resources);
    if (fault !== null) return fault;
    const craft = crafts.length;
    crafts.push({ vehicle: v.id, name, resources, pose, held });
    const own = posesOf(v, defs.parts).map(({ placement, def, pose: at }): Placed => ({ craft, id: placement.id, def, pose: within(pose, at) }));
    parts.push(...own);
    masses.push(v.parts.reduce((m, p) => (isClamp(defs.parts[p.def]!) ? m : m + massOf(defs.parts[p.def]!, p.resources, resources[p.id])), 0));
    if (carries.length > 0 && deep === LOADS_DEEP) return `${name} rides as a load of a load, and carries nothing itself`;
    const filled = new Set<string>();
    for (const load of carries) {
      const bay = v.bays?.find((b) => b.id === load.bay);
      if (bay === undefined) return `${name} has no bay "${load.bay}"`;
      if (filled.has(bay.id)) return `The bay "${bay.id}" of ${name} holds one load`;
      filled.add(bay.id);
      const why = fill(craft, own, name, bay, load, deep);
      if (why !== null) return why;
    }
    return null;
  };

  const fill = (carrier: number, own: readonly Placed[], carrierName: string, bay: Bay, load: LoadRequest, deep: number): string | null => {
    const v = defs.vehicles[load.vehicle];
    if (v === undefined) return `There is no "${load.vehicle}" to load`;
    const name = load.name ?? v.name;
    if (v.parts.some((p) => isClamp(defs.parts[p.def]!))) return `${name} is launched from a pad, and cannot be a load`;
    const { slotClass, maxKg } = bay.takes;
    if (slotClass !== null && (v.slotClass === undefined || !slotClass.includes(v.slotClass))) return `${name} is not a load for the bay "${bay.id}" of ${carrierName}`;
    const port = own.find((p) => p.id === bay.port)!;
    const alone = posesOf(v, defs.parts).map(({ placement, def, pose }): Placed => ({ craft: 0, id: placement.id, def, pose }));
    let hold: { part: Placed; face: PartFace; at: PartFace } | null = null;
    for (const at of port === undefined ? [] : facesOf(port.def)) {
      if (at.port !== (bay.join === 'mated')) continue;
      const found = holdOf(alone, v, at.port, at);
      if (found !== null) {
        hold = { ...found, at };
        break;
      }
    }
    if (hold === null) return `${name} has nothing the bay "${bay.id}" of ${carrierName} could hold it by`;
    // The load's frame, from the place of the part it is held by.
    const back = quat.conj(hold.part.pose.rot);
    const pose = within(within(port.pose, faceToFace(hold.at, hold.face)), { rot: back, pos: v3.neg(quat.rotate(back, hold.part.pose.pos)) });
    const [craft, firstPart] = [crafts.length, parts.length];
    links.push({ a: { craft: carrier, part: bay.port }, b: { craft, part: hold.part.id }, join: bay.join });
    const why = stand(v, name, load.resources ?? {}, pose, { by: carrier, bay: bay.id }, load.load ?? [], deep + 1);
    if (why !== null) return why;
    const kg = masses.slice(craft).reduce((a, b) => a + b, 0);
    if (kg > maxKg) return `${name} weighs ${tonnes(kg)}${crafts.length > craft + 1 ? ' with what it carries' : ''}, and the bay of ${carrierName} holds ${tonnes(maxKg)}`;
    const face = v3.add(port.pose.pos, quat.rotate(port.pose.rot, hold.at.pos));
    const turn = quat.conj(crafts[carrier]!.pose.rot);
    return roomFor(name, [...cornersIn(parts.slice(firstPart))].map((c) => quat.rotate(turn, v3.sub(c, face))), bay, carrierName);
  };

  const why = stand(vehicle, vehicle.name, {}, { pos: v3.zero(), rot: quat.identity() }, null, loads, 0);
  if (why !== null) return why;
  let [low, high, across] = [Infinity, -Infinity, 0];
  for (const c of cornersIn(parts)) {
    low = Math.min(low, c.y);
    high = Math.max(high, c.y);
    across = Math.max(across, Math.hypot(c.x, c.z));
  }
  return { crafts, parts, links, mass: masses.reduce((a, b) => a + b, 0), height: Math.max(0, high - low), diameter: 2 * across };
}
