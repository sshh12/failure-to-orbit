/**
 * WHO AND WHAT IS AT A PLACE, by shape. A row says where a vessel stands and how far it reaches; whether a rover fits between a
 * module and a parked ship only their solids say. Everything here is stated in the axes of the body, which turn with it: what
 * stands has one place in them at every tick, and of what moves its island's last tick is as good as now.
 */
import type { CraftId, PersonId } from '@/core/contracts/ids';
import type { FrameRef } from '@/core/contracts/frames';
import { mat3 } from '@/core/math/mat';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { ReachInput } from '@/sim/assembly/types';
import { fixedPosition } from '@/sim/frames/bodyFrames';
import { solesOf } from '@/sim/person/afloat';
import { addBox, emptyBox, overlap, type Standing } from '@/sim/settlement/build';
import { SETTLEMENT_RULES } from '@/sim/settlement/ops';
import { pieceBox } from '@/sim/support/set';
import { structureOf, type Vessel } from '@/sim/vessel';
import { collidersOf } from '@/sim/vessel/collide/colliders';
import { newPiece, SEGMENT } from '@/sim/vessel/collide/convex';
import type { Present } from '../core';
import { restsAs } from '../footprint';
import type { HostImpl } from '../host';
import { clockWith } from '../persons';
import { craftText } from '../pilotList';
import type { PortVessel } from '../port';
import { TPS } from '../records';
import { islandOfMember } from './world';

type Solid = Pick<Standing, 'pieces' | 'box'>;
interface Pose {
  p: Vec3;
  q: Quat;
}

/** A craft where it stands or flies, about the body it was asked for at. */
export interface Vessels extends Pose {
  id: string;
  name: string;
  solid: Solid;
  /** How far its clock, or its head when it is parked, is ahead of the live clock, s. */
  ahead: number;
  clockId: string | null;
}

/** Somebody at a place: their soles, and which way up they are. */
export interface Persons {
  id: PersonId;
  account: string;
  name: string;
  p: Vec3;
  up: Vec3;
  ahead: number;
}

/** What towns say of their modules, in the axes of their body. (Which module is where only whoever keeps the towns knows.) */
export interface Settled {
  near(bodyId: string, at: Vec3, reach: number): readonly (Pose & { name: string; solid: Solid })[];
  /** A part of a module, or one moving piece of it; null when there is no such module. */
  frame(ref: Extract<FrameRef, { kind: 'part' }>): (Pose & { bodyId: string }) | null;
  /** The town a module is part of, and which of its doors are shut to the air now; null when there is no such module. */
  rooms(craft: CraftId): ReachInput | null;
}

/** An upright capsule of radius `r` about a line of length `l`, its middle `up` above the origin. */
export function capsule(r: number, l: number, up = 0): Solid {
  const piece = newPiece();
  Object.assign(piece, { kind: SEGMENT, cy: up, hh: l / 2, margin: r, bound: l / 2 + r, thin: 2 * r });
  const box = new Float64Array(6);
  pieceBox(piece, box);
  return { pieces: [piece], box };
}

const boxes = new WeakMap<object, Float64Array>();

/** The solids of a vessel in its own axes, with the box about them. One that is only a row is the ball it fits in. */
function solidOf(rec: PortVessel, vessel: Vessel | null): Solid & { reach: number } {
  if (!vessel) return { ...capsule(rec.radius, 0), reach: rec.radius };
  const set = collidersOf(vessel);
  let box = boxes.get(set);
  if (box === undefined) {
    box = emptyBox();
    const own = new Float64Array(6);
    for (const p of set.pieces) {
      pieceBox(p, own);
      addBox(own, ONE, v3.zero(), box);
    }
    boxes.set(set, box);
  }
  const tyres = tyresOf(vessel);
  if (tyres.length === 0) return { pieces: set.pieces, box, reach: set.radius };
  const around = box.slice();
  for (const t of tyres) addBox(t.box, ONE, v3.zero(), around);
  return { pieces: [...set.pieces, ...tyres.flatMap((t) => t.pieces)], box: around, reach: set.radius };
}
/** What it rolls on is no solid of its form: here it is a ball at each wheel, for what stands on its wheels stands there too. */
function tyresOf(vessel: Vessel): Solid[] {
  return structureOf(vessel).fitted.wheels.flatMap(({ def, state, hub, up }) =>
    hub.flatMap((h, i) => {
      if (state.broken[i]) return [];
      const at = v3.addScaled(h, up[i]!, state.travel[i]!);
      const piece = newPiece();
      const { radius } = def.tread;
      Object.assign(piece, { kind: SEGMENT, cx: at.x, cy: at.y, cz: at.z, hh: 0, margin: radius, bound: radius, thin: 2 * radius });
      const box = new Float64Array(6);
      pieceBox(piece, box);
      return [{ pieces: [piece], box }];
    }),
  );
}
const ONE = mat3.fromQuat(quat.identity());

/** The vessel as it is held now, without waking what is only a document. (The directory may have moved it already and the host not yet: then it is where it was.) */
function heldAs(host: HostImpl, id: string): Vessel | null {
  const member = host.islands.get(host.u.vessels.get(id)?.islandId ?? '')?.island.member(id);
  if (member) return member.vessel;
  const held = host.arriving.get(id)?.vessel ?? host.fars.get(host.home.get(id) ?? '')?.find(id)?.vessel;
  if (held) return held;
  const away = host.documents.awayAs(id);
  if (away) return host.documents.read(away.text, host.u.vessels.get(id)!.bodyId).vessel;
  return islandOfMember(host, id)?.island.member(id)?.vessel ?? null;
}

/** Where the origin of a vessel is and how it is turned, in the axes of its body. */
function poseOf(host: HostImpl, rec: PortVessel, vessel: Vessel | null): Pose {
  if (rec.landed) return { p: fixedPosition(rec.x, rec.y, host.u.system.body(rec.bodyId).radius + rec.z), q: restsAs(rec) };
  const h = rec.islandId !== null ? host.islands.get(rec.islandId) : undefined;
  const s = h?.island.stateOf(rec.id);
  const back = quat.conj(host.frames.orientAt(rec.bodyId, h && s ? h.island.ut : rec.headTick / TPS));
  return { p: quat.rotate(back, s?.r ?? { x: rec.x, y: rec.y, z: rec.z }), q: vessel ? quat.normalize(quat.mul(back, vessel.q)) : back };
}

function vesselsAt(host: HostImpl, bodyId: string, at: Vec3, reach: number, everywhere: boolean, but: ReadonlySet<string>): Vessels[] {
  const { u } = host;
  const live = u.liveTick();
  const ids = new Set(u.resting.nearFixed(bodyId, at, reach + 2 * u.resting.widestOn(bodyId)));
  for (const clock of everywhere ? u.clocks.values() : [u.live]) for (const id of clock.vessels) ids.add(id);
  const out: Vessels[] = [];
  for (const id of [...ids].sort()) {
    const rec = u.vessels.get(id);
    if (!rec || rec.status === 'tombstone' || rec.bodyId !== bodyId || but.has(id)) continue;
    const clock = rec.status !== 'passive' && rec.clockId !== null ? u.clocks.get(rec.clockId) : undefined;
    const tick = clock ? u.tickOf(clock) : rec.headTick;
    if (!everywhere && clock?.id !== u.live.id && tick > live) continue;
    // (What flies past in orbit is not looked at closer. The radius of a row is about its centre of mass.)
    const far = (p: Vec3, r: number): boolean => v3.dist(p, at) > reach + r;
    if (!rec.landed && Math.abs(v3.len({ x: rec.x, y: rec.y, z: rec.z }) - v3.len(at)) > reach + 2 * rec.radius + v3.len({ x: rec.vx, y: rec.vy, z: rec.vz })) continue;
    if (rec.landed && far(fixedPosition(rec.x, rec.y, u.system.body(bodyId).radius + rec.z), 2 * rec.radius)) continue;
    const vessel = heldAs(host, id);
    const pose = poseOf(host, rec, vessel);
    const { reach: own, ...solid } = solidOf(rec, vessel);
    if (far(pose.p, own)) continue;
    const craft = rec.crafts.find((c) => c.command) ?? rec.crafts[0];
    out.push({ id, name: craft ? craft.name : id, ...pose, solid, ahead: Math.max(0, tick - live) / TPS, clockId: clock?.id ?? null });
  }
  return out;
}

/** The axes somebody is in, on the body that carries them; null in free space, and in a craft that is not there. */
function frameOf(host: HostImpl, ref: FrameRef): (Pose & { bodyId: string }) | null {
  if (ref.kind === 'body') return { bodyId: ref.body, p: v3.zero(), q: quat.identity() };
  if (ref.kind === 'orbit') return null;
  const carrier = host.u.carriers.of(ref.craft);
  if (carrier === null) {
    // (Of the world's things at home nobody has a row.)
    const home = host.homes.at(ref.craft, host.u.liveTick());
    return home && { bodyId: home.body, ...partAt(host.homes.built(ref.craft)!, ref, home) };
  }
  if (carrier.kind !== 'vessel') return host.settled?.frame(ref) ?? null;
  const rec = host.u.vessels.get(carrier.vesselId);
  const vessel = rec ? heldAs(host, rec.id) : null;
  if (!rec || !vessel) return null;
  return { bodyId: rec.bodyId, ...partAt(vessel, ref, poseOf(host, rec, vessel)) };
}

function partAt(vessel: Vessel, ref: Extract<FrameRef, { kind: 'part' }>, { p, q }: Pose): Pose {
  // (What stands at home is built as its kind is, under that kind's own name.)
  const part = vessel.parts.find((x) => x.instanceId === ref.part && (vessel.crafts.length === 1 || vessel.crafts[x.craft]?.craftId === ref.craft));
  return part ? { p: v3.add(p, quat.rotate(q, part.pos)), q: quat.normalize(quat.mul(q, part.rot)) } : { p, q };
}

function personAt(host: HostImpl, id: PersonId): { bodyId: string; p: Vec3; up: Vec3 } | null {
  const doc = host.u.persons.get(id)?.doc;
  const f = doc ? frameOf(host, doc.frame) : null;
  return doc && f ? { bodyId: f.bodyId, p: v3.add(f.p, quat.rotate(f.q, solesOf(doc))), up: quat.rotate(f.q, doc.up) } : null;
}

function personsAt(host: HostImpl, bodyId: string, at: Vec3, reach: number, everywhere: boolean, but: ReadonlySet<PersonId>): Persons[] {
  const { u } = host;
  const size = u.rules.person?.size;
  const out: Persons[] = [];
  if (!size) return out;
  for (const [id, person] of u.persons) {
    const { doc, island, goneUpMs } = person;
    const clock = clockWith(u, person);
    // (Who has gone, once their island has let go of them, and whose clock has ended is a document and stands nowhere until they
    // are back: nobody keeps a place by logging out on it.)
    if (but.has(id) || !clock || (goneUpMs !== null && island === null) || (!everywhere && clock.id !== u.live.id)) continue;
    const s = personAt(host, id);
    if (s?.bodyId !== bodyId || v3.dist(s.p, at) > reach + size.h) continue;
    out.push({ id, account: doc.account, name: doc.name, p: s.p, up: s.up, ahead: Math.max(0, u.tickOf(clock) - u.liveTick()) / TPS });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

const none: ReadonlySet<string> = new Set();

/** Who and what is within `reach` of a place now, on the live clock. */
export const presentAt = (host: HostImpl, bodyId: string, at: Vec3, reach: number): { vessels: Vessels[]; persons: Persons[] } => ({ vessels: vesselsAt(host, bodyId, at, reach, false, none), persons: personsAt(host, bodyId, at, reach, false, none) });

/** The same on whatever clock: a town grows on all of them at once. */
export const everywhereIn = (host: HostImpl, bodyId: string, at: Vec3, reach: number): { vessels: Vessels[]; persons: Persons[] } => ({ vessels: vesselsAt(host, bodyId, at, reach, true, none), persons: personsAt(host, bodyId, at, reach, true, none) });

const UP = v3.new(0, 1, 0);

/** How deep `b` stands in `a`, m; at most 0 when it does not. */
function depthOf(a: Pose & { solid: Solid }, b: Pose & { solid: Solid }): number {
  const turn = quat.conj(a.q);
  return overlap(a.solid, b.solid, quat.rotate(turn, v3.sub(b.p, a.p)), quat.normalize(quat.mul(turn, b.q)))?.depth ?? 0;
}

export function presentOf(host: HostImpl): Present {
  return {
    whereIs: (id) => personAt(host, id),
    inTheWay(vesselIds, personIds) {
      const { u } = host;
      const size = u.rules.person?.size;
      const body = size ? capsule(size.r, size.h - 2 * size.r, size.h / 2) : null;
      const vessels = new Map<string, number>();
      const places = new Map<string, number>();
      const persons = new Set<PersonId>();
      const own = new Set(vesselIds);
      const ours = new Set(personIds);
      const deeper = (of: Map<string, number>, key: string, depth: number): void => void (depth > SETTLEMENT_RULES.overlap && of.set(key, Math.max(depth, of.get(key) ?? 0)));
      const look = (bodyId: string, x: Pose & { solid: Solid }, reach: number): void => {
        for (const v of vesselsAt(host, bodyId, x.p, reach, false, own)) deeper(vessels, v.id, depthOf(x, v));
        for (const m of host.settled?.near(bodyId, x.p, reach) ?? []) deeper(places, m.name, depthOf(x, m));
        // (Who sits is in what they sit in, which was looked at.)
        for (const p of personsAt(host, bodyId, x.p, reach, false, ours)) if (u.persons.get(p.id)!.doc.mode !== 'station' && depthOf(x, { p: p.p, q: quat.fromTo(UP, p.up), solid: body! }) > 0) persons.add(p.id);
      };
      for (const id of vesselIds) {
        const rec = u.vessels.get(id);
        if (!rec) continue;
        const vessel = heldAs(host, id);
        const { reach, ...solid } = solidOf(rec, vessel);
        look(rec.bodyId, { ...poseOf(host, rec, vessel), solid }, reach);
      }
      // (Who rides in one of the vessels is where it is.)
      const rides = (craft: CraftId): boolean => {
        const c = u.carriers.of(craft);
        return c?.kind === 'vessel' && own.has(c.vesselId);
      };
      for (const id of personIds) {
        const doc = u.persons.get(id)?.doc;
        const s = doc && size && !(doc.frame.kind === 'part' && rides(doc.frame.craft)) ? personAt(host, id) : null;
        if (s) look(s.bodyId, { p: s.p, q: quat.fromTo(UP, s.up), solid: body! }, size!.h);
      }
      const deepest = <T extends { depth: number }>(a: T, b: T): number => b.depth - a.depth;
      return {
        vessels: [...vessels].map(([id, depth]) => ({ id, depth })).sort(deepest),
        places: [...places].map(([name, depth]) => ({ name, depth })).sort(deepest),
        persons: [...persons].sort(),
      };
    },
  };
}
