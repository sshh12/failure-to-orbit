/**
 * WHERE THE THINGS OF A PLAN GO: slots and spots on the round ground, the height a module's floor gets there, what a craft would fill,
 * and what a driver must keep off. A plan is advice; the ground decides whether a module stands (`stand`).
 */
import type { Pose } from '@/core/contracts/frames';
import type { CraftId, PartKey, PrincipalId } from '@/core/contracts/ids';
import type { SettlementDoc, SettlementModule } from '@/core/contracts/settlement';
import type { PlanSlot, PlanSpot, TownPlan } from '@/core/contracts/townPlan';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { mat3 } from '@/core/math/mat';
import { quat } from '@/core/math/quat';
import { clamp, DEG, RAD } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { addBox, emptyBox, portAt, standing, type Makers, type Standing } from './build';

export const PLAN_RULES = {
  /** Ground kept free under the hull of a module on its jacks, m. */
  belly: 0.1,
  /** A set-down this near its slot fills it: m, degrees. The tunnels take what is left. */
  reach: 0.3,
  turnDeg: 5,
} as const;

/** The origin of a plan on a body: latitude, east longitude and compass heading of its +y, rad. */
export interface Origin {
  lat: number;
  lon: number;
  heading: number;
}

/** The ground of one body: its radius of reference, m, and the height over that along a direction. */
export interface Ground {
  radius: number;
  height(dir: Vec3): number;
}

/** [x0, y0, x1, y1] in a slot's own axes, m. */
export type Outline = readonly [number, number, number, number];

// --------------------------------------------------------------------------------------------------------- places

/** Axes of a place in those of the body: up, and what is right and ahead of somebody who looks along its heading. */
interface Axes {
  up: Vec3;
  x: Vec3;
  y: Vec3;
}

function axesOf(o: Origin): Axes {
  const up = latLonToDir(o.lat, o.lon);
  const east = v3.new(-Math.sin(o.lon), Math.cos(o.lon), 0);
  const north = v3.cross(up, east);
  const y = v3.addScaled(v3.scale(north, Math.cos(o.heading)), east, Math.sin(o.heading));
  return { up, x: v3.cross(y, up), y };
}

/** The axes `at` metres from the plan's origin, turned by `headingDeg` in the plan. The ground is round: up is up there. */
function axesAt(plan: Axes, radius: number, at: readonly [number, number], headingDeg: number): Axes {
  const up = v3.normalize(v3.addScaled(v3.addScaled(plan.up, plan.x, at[0] / radius), plan.y, at[1] / radius));
  const h = headingDeg * DEG;
  const y = v3.normalize(v3.reject(v3.addScaled(v3.scale(plan.y, Math.cos(h)), plan.x, Math.sin(h)), up));
  return { up, x: v3.cross(y, up), y };
}

/** A slot or a spot as its axes stand at `radius` metres from the middle of the body. */
export function placePose(origin: Origin, place: { at: readonly [number, number]; headingDeg: number }, bodyRadius: number, radius: number): Pose {
  const a = axesAt(axesOf(origin), bodyRadius, place.at, place.headingDeg);
  return { p: v3.scale(a.up, radius), q: quat.fromBasis(a.x, a.y, a.up) };
}

/** Where it is on a map. */
export function placeOnMap(origin: Origin, place: { at: readonly [number, number]; headingDeg: number }, bodyRadius: number): Origin {
  const { up, y } = axesAt(axesOf(origin), bodyRadius, place.at, place.headingDeg);
  const lat = Math.asin(clamp(up.z, -1, 1));
  const lon = Math.atan2(up.y, up.x);
  const east = v3.new(-Math.sin(lon), Math.cos(lon), 0);
  return { lat, lon, heading: Math.atan2(v3.dot(y, east), v3.dot(y, v3.cross(up, east))) };
}

/** How far something stands from a slot over the ground, m, and how it is turned against it, degrees. */
export function offPlace(pose: Pose, origin: Origin, place: { at: readonly [number, number]; headingDeg: number }, bodyRadius: number): { distance: number; turnDeg: number } {
  const slot = placePose(origin, place, bodyRadius, v3.len(pose.p));
  const turn = quat.mul(quat.conj(slot.q), pose.q);
  return { distance: v3.dist(slot.p, pose.p), turnDeg: 2 * Math.atan2(Math.hypot(turn.x, turn.y, turn.z), Math.abs(turn.w)) * RAD };
}

/** The document's own origin; null in orbit. */
export const originOfDoc = (doc: SettlementDoc): Origin | null => doc.site;

/** Slots and spots of the plan, and the landing places measured where this town stands. */
export function placesOf(doc: SettlementDoc, plan: TownPlan): (PlanSlot | PlanSpot)[] {
  const site = doc.site === null ? undefined : plan.sites.find((s) => s.id === doc.site!.id);
  return [...plan.slots, ...plan.spots, ...(site?.spots ?? [])];
}

// ------------------------------------------------------------------------------------------------- on its own feet

/** How a module stands: heights over its origin, m, up. */
export interface Stance {
  /** Under each jack: where its foot is with the jack in, and how far it runs out at least and at most. */
  feet: readonly { x: number; y: number; z: number; min: number; max: number }[];
  /** The lowest of its hull, and the ground the hull covers. */
  belly: number;
  hull: Outline;
  /** Without feet it lies on the ground, and ground steeper than this is none for it, degrees. */
  lies?: number;
}

/**
 * The jacks of a module are the drives that run straight down until they reach under everything else of it; nothing in a file has to
 * call them jacks. They may hang on arms that swing: how it stands is told of the arms as they are now.
 */
export function stanceOf(s: Standing, make: Makers): Stance {
  const feet: { x: number; y: number; z: number; min: number; max: number }[] = [];
  const body = emptyBox();
  s.parts.forEach((part, i) => {
    const { set } = s.sets[i]!;
    const joints = part.def.form?.joints ?? [];
    const jacks = new Map<number, { range: [number, number]; out: number }>();
    /** A sleeve between a jack and its arm runs down with the jack: neither hull nor foot. */
    const sleeves = new Set<number>();
    /** How far a joint has run out along its slide, when that points straight down; null = it is no such slide. */
    const runsDown = (i: number): number | null => {
      const j = joints[i]!;
      if (j.type !== 'slide') return null;
      const arm = make.joint(part, joints.findIndex((x) => x.id === j.parent) + 1);
      const down = quat.rotate(arm.q, v3.fromTuple(j.axis));
      if (quat.rotate(part.rot, down).z >= -0.999) return null;
      return v3.dot(v3.sub(make.joint(part, i + 1).p, v3.add(arm.p, quat.rotate(arm.q, v3.fromTuple(j.at)))), down);
    };
    for (const m of part.def.modules) {
      if (m.type !== 'drive') continue;
      const at = joints.findIndex((j) => j.id === m.joint);
      const range = joints[at]?.range;
      const out = range === undefined ? null : runsDown(at);
      if (out === null) continue;
      jacks.set(at + 1, { range: range!, out });
      joints.forEach((j, i) => {
        if (i !== at && j.channel === joints[at]!.channel && runsDown(i) !== null) sleeves.add(i + 1);
      });
    }
    for (const g of set.groups) {
      if (g.pieces.length === 0 || sleeves.has(g.joint)) continue;
      const own = make.joint(part, g.joint);
      const box = emptyBox();
      addBox(g.tree.bounds, mat3.fromQuat(quat.mul(part.rot, own.q)), v3.add(part.pos, quat.rotate(part.rot, own.p)), box);
      const jack = jacks.get(g.joint);
      if (jack === undefined) {
        for (let k = 0; k < 3; k++) [body[k], body[k + 3]] = [Math.min(body[k]!, box[k]!), Math.max(body[k + 3]!, box[k + 3]!)];
        continue;
      }
      feet.push({ x: (box[0]! + box[3]!) / 2, y: (box[1]! + box[4]!) / 2, z: box[2]! + jack.out, min: jack.range[0], max: jack.range[1] });
    }
  });
  return { feet: feet.filter((f) => f.z - f.max < body[2]!), belly: body[2]!, hull: [body[0]!, body[1]!, body[3]!, body[4]!] };
}

/** Between which distances from the middle of the body the origin of a module can be, level, at a place; null = the ground is too steep. */
export interface Span {
  lo: number;
  hi: number;
}

/** Steps over the ground under a hull, m. */
const STEP = 0.55;

export function stand(origin: Origin, place: { at: readonly [number, number]; headingDeg: number }, s: Stance, ground: Ground): Span | null {
  const a = axesAt(axesOf(origin), ground.radius, place.at, place.headingDeg);
  const at = (x: number, y: number): number => ground.radius + ground.height(v3.normalize(v3.addScaled(v3.addScaled(a.up, a.x, x / ground.radius), a.y, y / ground.radius)));
  let top = -Infinity;
  const [x0, y0, x1, y1] = s.hull;
  const nx = Math.max(1, Math.ceil((x1 - x0) / STEP));
  const ny = Math.max(1, Math.ceil((y1 - y0) / STEP));
  const under: number[] = [];
  for (let i = 0; i <= nx; i++) for (let j = 0; j <= ny; j++) under.push(at(x0 + ((x1 - x0) * i) / nx, y0 + ((y1 - y0) * j) / ny));
  for (const z of under) top = Math.max(top, z);
  if (s.feet.length === 0) {
    const steep = Math.tan((s.lies ?? PLAN_RULES.turnDeg) * DEG);
    const mean = (pick: (i: number, j: number) => boolean): number => {
      const some = under.filter((_, k) => pick(Math.floor(k / (ny + 1)), k % (ny + 1)));
      return some.reduce((sum, z) => sum + z, 0) / some.length;
    };
    const across = (mean((i) => i === nx) - mean((i) => i === 0)) / (x1 - x0);
    const along = (mean((_, j) => j === ny) - mean((_, j) => j === 0)) / (y1 - y0);
    return Math.hypot(across, along) > steep ? null : { lo: top - s.belly, hi: top - s.belly };
  }
  let lo = top + PLAN_RULES.belly - s.belly;
  let hi = Infinity;
  for (const f of s.feet) {
    const z = at(f.x, f.y) - f.z;
    lo = Math.max(lo, z + f.min);
    hi = Math.min(hi, z + f.max);
  }
  return lo <= hi ? { lo, hi } : null;
}

/** How far each jack runs out until its foot is on the ground, m, for a module whose origin stands at `pose`. */
export function jacksAt(pose: Pose, s: Stance, ground: Ground): number[] {
  const up = v3.normalize(pose.p);
  return s.feet.map((f) => {
    const foot = v3.add(pose.p, quat.rotate(pose.q, v3.new(f.x, f.y, f.z)));
    const over = v3.dot(foot, up) - ground.radius - ground.height(v3.normalize(foot));
    return clamp(over, f.min, f.max);
  });
}

// -------------------------------------------------------------------------------------------------- floors in a row

/** Slots that a join leads to and from, as pairs. */
export const joinedSlots = (plan: TownPlan, slot: string): string[] => [
  ...(plan.slots.find((s) => s.id === slot)?.join.map((j) => j.slot) ?? []),
  ...plan.slots.filter((s) => s.join.some((j) => j.slot === slot)).map((s) => s.id),
];

/** The slots that hang together with `slot`, nearest first. */
function together(plan: TownPlan, slot: string): string[] {
  const out = [slot];
  for (let i = 0; i < out.length; i++) for (const next of joinedSlots(plan, out[i]!)) if (!out.includes(next)) out.push(next);
  return out;
}

/**
 * The height each slot's module would get if the whole plan stood: one for all that hang together when the ground allows it, else as
 * even as the jacks can make them. Slots of `spans` only.
 */
export function floors(plan: TownPlan, spans: ReadonlyMap<string, Span>): Map<string, number> {
  const out = new Map<string, number>();
  for (const slot of spans.keys()) {
    if (out.has(slot)) continue;
    const row = together(plan, slot).filter((s) => spans.has(s));
    const lo = Math.max(...row.map((s) => spans.get(s)!.lo));
    const hi = Math.min(...row.map((s) => spans.get(s)!.hi));
    for (const s of row) out.set(s, clamp((lo + hi) / 2, spans.get(s)!.lo, spans.get(s)!.hi));
    if (lo <= hi) continue;
    for (let round = 0; round < 400; round++) {
      for (const s of row) {
        const next = joinedSlots(plan, s).filter((n) => spans.has(n));
        if (next.length === 0) continue;
        const { lo: least, hi: most } = spans.get(s)!;
        out.set(s, clamp(next.reduce((sum, n) => sum + out.get(n)!, 0) / next.length, least, most));
      }
    }
  }
  return out;
}

/**
 * Where to set a craft down in a slot: level, on its jacks, its door at the height of the doors it will be joined to; a sentence when
 * that cannot be. `craft`: made ready as it will stand there.
 */
export function setDown(doc: SettlementDoc, plan: TownPlan, slot: PlanSlot, craft: Standing, ground: Ground, make: Makers): Pose | string {
  const origin = originOfDoc(doc);
  if (origin === null || slot.at === null) return 'It is docked there, not set down';
  const place = { at: slot.at, headingDeg: slot.headingDeg };
  const span = stand(origin, place, stanceOf(craft, make), ground);
  if (span === null) return 'The ground is too steep here';
  const flat = placePose(origin, place, ground.radius, (span.lo + span.hi) / 2);
  const up = v3.normalize(flat.p);

  // What each door that waits for it asks: this height, or as near to it as the tunnel bends.
  let wanted: number | null = null;
  let { lo, hi } = span;
  for (const { host, own, other } of doors(doc, plan, slot)) {
    const theirs = standing(host, make).ports.find((f) => f.key.part === other);
    const mine = craft.ports.find((f) => f.key.part === own);
    if (theirs === undefined || mine === undefined) continue;
    const rise = v3.dot(portAt(theirs, v3.fromTuple(host.p), quat.fromTuple(host.q)).at, up) - v3.dot(quat.rotate(flat.q, mine.at), up);
    const bend = Math.max(theirs.flex?.offset ?? 0, mine.flex?.offset ?? 0);
    wanted ??= rise;
    lo = Math.max(lo, rise - bend);
    hi = Math.min(hi, rise + bend);
  }
  if (lo > hi) return 'The ground here is too high or too low for the tunnel';
  if (wanted === null) {
    // Nobody waits yet, but somebody will: the height of the nearest that it will be joined with in the end.
    for (const s of together(plan, slot.id)) {
      const m = doc.modules.find((x) => x.slot === s);
      if (m === undefined) continue;
      wanted = v3.dot(v3.fromTuple(m.p), up);
      break;
    }
  }
  return placePose(origin, place, ground.radius, clamp(wanted ?? (lo + hi) / 2, lo, hi));
}

/** The modules that stand where a slot's joins lead, with the port of each and the slot's own; the slot's own list first. */
export function doors(doc: SettlementDoc, plan: TownPlan, slot: PlanSlot): { host: SettlementModule; own: string; other: string }[] {
  const out: { host: SettlementModule; own: string; other: string }[] = [];
  const at = (id: string): SettlementModule | undefined => doc.modules.find((m) => m.slot === id);
  for (const j of slot.join) {
    const host = at(j.slot);
    if (host) out.push({ host, own: j.own, other: j.socket });
  }
  for (const s of plan.slots) {
    for (const j of s.join) {
      const host = j.slot === slot.id ? at(s.id) : undefined;
      if (host) out.push({ host, own: j.socket, other: j.own });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------- what is free, for whom

/** The craft in a slot, on the ground or in orbit. */
export const inSlot = (doc: SettlementDoc, slot: string): CraftId | null => doc.modules.find((m) => m.slot === slot)?.craft ?? doc.filled?.[slot] ?? null;

/** Who keeps a slot for themself now; null = nobody. */
export const claimOf = (doc: SettlementDoc, slot: string, upMs: number): PrincipalId | null => doc.claims.find((c) => c.slot === slot && c.untilUpMs > upMs)?.by ?? null;

/** Where a slot or a spot is, for whoever goes there. */
export type Resolved =
  | { kind: 'ground'; at: Origin; radius: number | null }
  /** In orbit: dock `own` to this port. */
  | { kind: 'port'; host: PartKey; own: string }
  /** In orbit: the first piece of it comes to this orbit; `wait`: the slot that has to be filled before there is anything to dock to. */
  | { kind: 'orbit'; orbit: NonNullable<TownPlan['orbit']>; wait: string | null };

export function resolveSlot(doc: SettlementDoc, plan: TownPlan, id: string, bodyRadius: number): Resolved | null {
  const place = placesOf(doc, plan).find((s) => s.id === id);
  if (place === undefined) return null;
  const origin = originOfDoc(doc);
  if (origin !== null) return place.at === null ? null : { kind: 'ground', at: placeOnMap(origin, { at: place.at, headingDeg: place.headingDeg }, bodyRadius), radius: 'radius' in place ? place.radius : null };
  if (plan.orbit === null || !('join' in place)) return null;
  for (const j of place.join) {
    const craft = inSlot(doc, j.slot);
    if (craft !== null) return { kind: 'port', host: { craft, part: j.socket }, own: j.own };
  }
  return { kind: 'orbit', orbit: plan.orbit, wait: place.join[0]?.slot ?? null };
}

export interface Fit {
  slot: string;
  /** waits-for: it may be filled, but what it is joined to does not stand yet. */
  state: 'free' | 'mine' | 'taken' | 'waits-for';
  /** Over the ground, m; null in orbit or for a craft that is nowhere near. */
  distance: number | null;
}

/** Every slot a craft of this class would fill, nearest first. `mine`: whether a principal acts for whoever asks. */
export function fits(doc: SettlementDoc, plan: TownPlan, slotClass: string | null, pose: Pose | null, who: { mine(by: PrincipalId): boolean; upMs: number }, bodyRadius: number): Fit[] {
  if (slotClass === null) return [];
  const origin = originOfDoc(doc);
  const out = plan.slots
    .filter((s) => s.accepts.includes(slotClass))
    .map((s): Fit => {
      const by = claimOf(doc, s.id, who.upMs);
      const taken = inSlot(doc, s.id) !== null || (by !== null && !who.mine(by));
      const waits = s.after.some((a) => inSlot(doc, a) === null);
      const distance = pose === null || origin === null || s.at === null ? null : offPlace(pose, origin, { at: s.at, headingDeg: s.headingDeg }, bodyRadius).distance;
      return { slot: s.id, state: taken ? 'taken' : waits ? 'waits-for' : by !== null ? 'mine' : 'free', distance };
    });
  return out.sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0));
}

/** Ground a driver goes round: four corners in the axes of the body, m, in order. */
export interface KeptOut {
  what: { craft: CraftId } | { slot: string };
  corners: [Vec3, Vec3, Vec3, Vec3];
}

/** What stands, as wide as it will be when it has unfolded, and what is kept for somebody. `envelope`: the ground a craft of a class covers. */
export function keepOut(doc: SettlementDoc, plan: TownPlan | null, make: Makers, upMs: number, bodyRadius: number, envelope: (slotClass: string) => Outline | null): KeptOut[] {
  const outlineIn = (id: string | null): Outline | null => plan?.slots.find((s) => s.id === id)?.outline ?? null;
  const ring = (pose: Pose, [x0, y0, x1, y1]: Outline): KeptOut['corners'] => {
    const at = (x: number, y: number): Vec3 => v3.add(pose.p, quat.rotate(pose.q, v3.new(x, y, 0)));
    return [at(x0, y0), at(x1, y0), at(x1, y1), at(x0, y1)];
  };
  const out: KeptOut[] = doc.modules.map((m) => {
    const { box } = standing(m, make);
    const wide = outlineIn(m.slot) ?? [Infinity, Infinity, -Infinity, -Infinity];
    const all: Outline = [Math.min(box[0]!, wide[0]), Math.min(box[1]!, wide[1]), Math.max(box[3]!, wide[2]), Math.max(box[4]!, wide[3])];
    return { what: { craft: m.craft }, corners: ring({ p: v3.fromTuple(m.p), q: quat.fromTuple(m.q) }, all) };
  });
  const origin = originOfDoc(doc);
  if (origin === null) return out;
  for (const s of plan?.slots ?? []) {
    if (s.at === null || inSlot(doc, s.id) !== null || claimOf(doc, s.id, upMs) === null) continue;
    const outline = s.outline ?? s.accepts.map(envelope).find((e) => e !== null);
    if (outline) out.push({ what: { slot: s.id }, corners: ring(placePose(origin, { at: s.at, headingDeg: s.headingDeg }, bodyRadius, bodyRadius), outline) });
  }
  return out;
}
