/**
 * WHAT MAY BE DONE TO A SETTLEMENT. Every rule is here, and every refusal is a whole sentence for whoever asked. Nothing is changed:
 * a yes is the change that has then happened (./change.ts). What the rules need to know of the world beside the document (who
 * stands where on which clock, what is docked, where a craft flies) comes in as `Facts`.
 */
import type { Access, Owned } from '@/core/contracts/assembly';
import type { BodyId } from '@/core/contracts/defs';
import type { Pose } from '@/core/contracts/frames';
import type { AccountId, CraftId, OwnerId, PartKey, PrincipalId, SettlementId } from '@/core/contracts/ids';
import { WIRE_RANGES } from '@/core/contracts/net';
import type { CraftDoc, LinkDoc, SettlementAsk, SettlementChange, SettlementDeed, SettlementDoc, SettlementModule, SettlementReport } from '@/core/contracts/settlement';
import { DEFAULT_ACCESS, type CrewView } from '@/core/contracts/things';
import type { PlanSite, PlanSlot, TownPlan } from '@/core/contracts/townPlan';
import { dirToLatLon, latLonToDir } from '@/core/geo/cubeSphere';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { mayUse, ownerAsked } from '@/core/rights';
import { spanText } from '@/core/spans';
import { modulesOf, type DocumentOf } from './anchor';
import type { Vessel } from '../vessel/types';
import { emptyBox, facing, overlap, portAt, portsMate, relative, rollBetween, standing, tunnelPieces, type Makers, type PortFace, type Standing } from './build';
import { applyChange, joins } from './change';
import { claimOf, doors, inSlot, offPlace, originOfDoc, PLAN_RULES } from './plan';
import { standsAt } from '../support/hold';

export const SETTLEMENT_RULES = {
  /** A slot is kept for whoever claimed it, ms of up-time. */
  claimMs: 48 * 3_600_000,
  /** A module this near is one of the town, and nobody else founds one here, m. */
  townReach: 500,
  /** Solids of two modules may stand in each other this deep, m: feet and rings that touch. */
  overlap: 0.05,
  /** Two doors that touch: m, degrees, degrees from upright. */
  mated: { distance: 0.05, angleDeg: 1, uprightDeg: 1 },
  /** A tunnel's two ends may lean this far against each other, degrees. */
  tunnelLeanDeg: 8,
  /** What fills the first slot of a station: m from the plan's height, degrees from its inclination. */
  orbit: { height: 5000, inclinationDeg: 0.2 },
  /** Nobody is this near when a craft is taken away for good, m. */
  scrapSight: 300,
} as const;

/** Somebody the rules have to ask after, on whatever clock they are. */
export interface Someone {
  account: AccountId | null;
  name: string;
  /** The part whose frame they are in; null = on the ground or in free space. */
  key: PartKey | null;
  /** In a room of it, not on its roof. */
  inside: boolean;
  suit: boolean;
  /** In the axes of the body, m; null = not on this body. */
  at: Vec3 | null;
  /** How far their clock is ahead of the live one, s. */
  ahead: number;
}

/** A vessel near the settlement on whatever clock, as solid as it is. */
export interface Bystander {
  name: string;
  p: Vec3;
  q: Quat;
  solid: Pick<Standing, 'pieces' | 'box'>;
  ahead: number;
  /** Whoever asks sits in it: it brought the module and is about to go. */
  own: boolean;
}

export interface Facts {
  /** Who asks: an account, or one of its goals. */
  by: PrincipalId;
  account: AccountId;
  crews: CrewView;
  upMs: number;
  /** Whoever asks is on the live clock. */
  live: boolean;
  plan: TownPlan | null;
  make: Makers;
  bodyRadius: number;
  /** `VehicleDef.slotClass` of a craft. */
  classOf(craft: Pick<CraftDoc, 'vehicle' | 'design'>): string | null;
  /** An account, a crew, a goal's account, the world, as players call them. */
  nameOf(owner: OwnerId | PrincipalId): string;
  /** A goal acts for the account that gave it. */
  accountOf(by: PrincipalId): AccountId;
  people: readonly Someone[];
  /** For `anchor` and `lift`: whatever is where the module stands. */
  bystanders: readonly Bystander[];
  /** Ships held at a port of the settlement, on any clock. */
  berths: readonly { host: PartKey; name: string; ahead: number }[];
  /** The door of a port is not shut. */
  open(port: PartKey): boolean;
  /** How many more modules the account may place. */
  room: number;
}

/** The vessel that `anchor` names. */
export interface Candidate {
  vessel: Vessel;
  documentOf: DocumentOf;
  /** Of its clock before the live one, s. */
  ahead: number;
  body: BodyId;
  /** It rests on a module of this settlement; null = on the ground. */
  on: SettlementId | null;
  /** A hoist, a bed or a berth holds it, or it holds something: the name of the other. */
  held: string | null;
  pumping: boolean;
}

/** The craft that `fill` names, in flight. */
export interface Flyer {
  craft: Pick<CraftDoc, 'craft' | 'name' | 'vehicle' | 'design' | keyof Owned>;
  /** Null: it is on no closed orbit. Heights over the body's radius, m. */
  orbit: { body: BodyId; periapsis: number; apoapsis: number; inclinationDeg: number } | null;
  /** Its own ports that hold, and what each holds. */
  docked: readonly { own: string; host: PartKey }[];
}

export type Verdict = SettlementChange | string;
type Order<K extends string> = Extract<SettlementAsk | SettlementDeed, { op: K }>;
/** What changes a document. `found` makes one (`found`), `drive` moves what the document does not hold. */
export type Decidable =
  | (Order<'anchor'> & { what: Candidate })
  | (Order<'fill'> & { what: Flyer })
  | Order<'join'>
  | Order<'part'>
  | Order<'lift'>
  | Order<'edit'>
  | Order<'claimSlot'>
  | Order<'mend'>
  | Order<'vacate'>;

export function decide(doc: SettlementDoc, op: Decidable, facts: Facts): Verdict {
  switch (op.op) {
    case 'anchor':
      return anchor(doc, op, facts);
    case 'join':
      return join(doc, op, facts);
    case 'part':
      return part(doc, op, facts);
    case 'lift':
      return lift(doc, op, facts);
    case 'edit':
      return edit(doc, op, facts);
    case 'claimSlot':
      return claimSlot(doc, op, facts);
    case 'fill':
      return fill(doc, op, facts);
    case 'mend':
      return mend(doc, op);
    case 'vacate':
      return vacate(doc, op);
  }
}

const change = (doc: SettlementDoc, what: Omit<SettlementChange, 'settlement' | 'revision'>): SettlementChange => ({ settlement: doc.id, revision: doc.revision + 1, ...what });

// ---------------------------------------------------------------------------------------------------- who, and words

const kindOf = (doc: SettlementDoc): string => (doc.site === null ? 'station' : 'town');

/** Why somebody may not do this to a thing; null = they may. */
function noRight(facts: Facts, thing: Owned, act: keyof Access, what: string): string | null {
  if (mayUse(facts.account, thing, act, facts.crews)) return null;
  return thing.owner === null ? 'Take it first' : `${what} belongs to ${facts.nameOf(thing.owner)}`;
}

const later = (ahead: number): string => (ahead >= 1 ? `, ${spanText(ahead)} ahead` : '');
/** "Bob is still inside, 3 days ahead", "You are still inside". */
const says = (facts: Facts, who: Someone, are: string): string => (who.account === facts.account ? `You are ${are}` : `${who.name} is ${are}${later(who.ahead)}`);

/** Somebody in, on or at one of these crafts, whichever clock they are on. */
function aboard(facts: Facts, crafts: ReadonlySet<CraftId>): string | null {
  const who = facts.people.find((p) => p.key !== null && crafts.has(p.key.craft));
  return who ? says(facts, who, who.inside ? 'still inside' : 'standing on it') : null;
}

/** As fine as the limits are: nobody reads "0.6 m, at most 0.6 m". */
const metres = (m: number): string => `${m < 10 ? Number(m.toFixed(2)) : Math.round(m)} m`;
const degrees = (d: number): string => {
  const r = Number(d.toFixed(1));
  return `${r} degree${r === 1 ? '' : 's'}`;
};

const utf8 = new TextEncoder();
function badName(name: string): string | null {
  if (name.trim() === '') return 'Give it a name';
  return utf8.encode(name).length > WIRE_RANGES.maxNameBytes ? 'This name is too long' : null;
}

const moduleIn = (doc: SettlementDoc, craft: CraftId): SettlementModule | undefined => doc.modules.find((m) => m.craft === craft);
const sameKey = (a: PartKey, b: PartKey): boolean => a.craft === b.craft && a.part === b.part;
const linkAt = (doc: SettlementDoc, port: PartKey): LinkDoc | undefined => doc.links.find((l) => sameKey(l.a, port) || sameKey(l.b, port));

/** Claims that still hold, without those on `slot`. */
const claimsBut = (doc: SettlementDoc, slot: string | null, upMs: number): SettlementDoc['claims'] => doc.claims.filter((c) => c.slot !== slot && c.untilUpMs > upMs);

/** Why this slot is not for whoever asks. */
function slotTaken(doc: SettlementDoc, slot: PlanSlot, facts: Facts, but?: CraftId): string | null {
  const there = inSlot(doc, slot.id);
  if (there !== null && there !== but) return `${moduleIn(doc, there)?.name ?? 'Another module'} is there already`;
  const by = claimOf(doc, slot.id, facts.upMs);
  return by !== null && facts.accountOf(by) !== facts.account ? `${facts.nameOf(by)} has reserved this place` : null;
}

function slotOf(doc: SettlementDoc, plan: TownPlan | null, id: string): PlanSlot | string {
  if (plan === null || plan.id !== doc.plan) return `This ${kindOf(doc)} follows no plan`;
  return plan.slots.find((s) => s.id === id) ?? 'The plan has no such place';
}

// ----------------------------------------------------------------------------------------------------------- found

export interface Ground {
  /** The body has ground to stand on. */
  solid(body: BodyId): boolean;
  /** Radius of reference, m. */
  radius(body: BodyId): number;
}

/** A new town or station, still empty; a sentence when it may not be. `id`: a new one. `towns`: all there are. */
export function found(ask: Extract<SettlementAsk, { op: 'found' }>, id: SettlementId, towns: readonly SettlementDoc[], ground: Ground, facts: Pick<Facts, 'account' | 'crews' | 'plan' | 'nameOf' | 'room'>): SettlementDoc | string {
  const wrong = badName(ask.name);
  if (wrong !== null) return wrong;
  const owner = ownerAsked(facts.account, ask.owner, facts.crews);
  if (owner === null) return 'It can be yours or belong to a crew you are in';
  if (facts.room <= 0) return 'You have as many modules as one player may have';
  const plan = ask.plan === null ? null : facts.plan;
  if (ask.plan !== null && plan?.id !== ask.plan) return 'There is no such plan';
  const make = (body: BodyId, site: SettlementDoc['site']): SettlementDoc => ({ format: 1, id, name: ask.name.trim(), body, revision: 1, plan: plan?.id ?? null, site, owner, access: { ...DEFAULT_ACCESS.structure }, modules: [], links: [], claims: [], ...(site === null ? { filled: {} } : {}) });

  if (plan !== null && plan.orbit !== null) return ask.at === null ? make(plan.orbit.body, null) : 'This plan is for a station in orbit: it needs no place on the ground';

  const near = (body: BodyId, lat: number, lon: number): string | null => {
    const at = v3.scale(latLonToDir(lat, lon), ground.radius(body));
    for (const t of towns) {
      if (t.body !== body || !(fromTown(t, at, ground.radius(body)) <= SETTLEMENT_RULES.townReach)) continue;
      if (!mayUse(facts.account, t, 'edit', facts.crews)) return `${t.name} is too near: it belongs to ${t.owner === null ? 'nobody' : facts.nameOf(t.owner)}`;
    }
    return null;
  };
  const atSite = (s: PlanSite): SettlementDoc | string => {
    const lat = s.lat * DEG;
    const lon = s.lon * DEG;
    const there = towns.find((t) => t.plan === plan!.id && t.site?.id === s.id);
    return there ? `${there.name} stands there already` : (near(s.body, lat, lon) ?? make(s.body, { id: s.id, lat, lon, heading: s.headingDeg * DEG }));
  };

  if (ask.at === null) {
    if (plan === null) return 'Say where it is to stand';
    let first: string | null = null;
    for (const s of plan.sites) {
      const made = atSite(s);
      if (typeof made !== 'string') return made;
      first ??= made;
    }
    return plan.sites.length > 1 ? 'Every measured place of this plan is taken: choose another yourself' : (first ?? 'This plan has no measured place: choose one yourself');
  }
  if (typeof ask.at === 'string') {
    const site = plan?.sites.find((s) => s.id === ask.at);
    return site ? atSite(site) : 'The plan has no such place';
  }
  const { body, lat, lon, heading } = ask.at;
  if (![lat, lon, heading].every(Number.isFinite) || Math.abs(lat) > Math.PI / 2 || !ground.solid(body)) return 'Nothing can stand there';
  return near(body, lat, lon) ?? make(body, { id: null, lat, lon, heading });
}

/** How far a place is from the nearest module of a town, or from its origin, m. */
function fromTown(town: SettlementDoc, at: Vec3, radius: number): number {
  let d = town.site === null ? Infinity : v3.dist(at, v3.scale(latLonToDir(town.site.lat, town.site.lon), radius));
  for (const m of town.modules) d = Math.min(d, v3.dist(v3.scale(v3.normalize(v3.fromTuple(m.p)), radius), at));
  return d;
}

/** The town that something set down here belongs to; null = none is near enough. */
export function townAt(p: Vec3, body: BodyId, towns: readonly SettlementDoc[], radius: number): SettlementDoc | null {
  const at = v3.scale(v3.normalize(p), radius);
  let best: SettlementDoc | null = null;
  let least: number = SETTLEMENT_RULES.townReach;
  for (const t of towns) {
    const d = t.body === body && t.site !== null ? fromTown(t, at, radius) : Infinity;
    if (d <= least) [best, least] = [t, d];
  }
  return best;
}

/** What `found` is asked for the first module that is set down where no town is: its place, and which way it looks. */
export function placeUnder(p: Vec3, q: Quat): { lat: number; lon: number; heading: number } {
  const { lat, lon } = dirToLatLon(p);
  const y = quat.rotate(q, v3.new(0, 1, 0));
  const east = v3.new(-Math.sin(lon), Math.cos(lon), 0);
  return { lat, lon, heading: Math.atan2(v3.dot(y, east), v3.dot(y, v3.cross(v3.normalize(p), east))) };
}

// ---------------------------------------------------------------------------------------------------------- anchor

function anchor(doc: SettlementDoc, op: Order<'anchor'> & { what: Candidate }, facts: Facts): Verdict {
  const { vessel, documentOf, ahead, body, on, held, pumping } = op.what;
  if (doc.site === null) return 'A station in orbit has no ground: dock it there';
  const no = noRight(facts, doc, 'edit', `This ${kindOf(doc)}`);
  if (no !== null) return no;
  if (body !== doc.body) return `It is not where ${doc.name} is`;
  if (ahead > 0) return 'Bring it home first';
  if (vessel.hold?.kind !== 'asleep' || standsAt(vessel) === null || (on !== null && on !== doc.id)) return 'It is still moving';
  const there = aboard(facts, new Set(vessel.crafts.map((c) => c.craftId)));
  if (there !== null) return there;
  if (pumping) return 'It is still pumping';
  if (held !== null) return `${held} still holds it`;

  const { modules, links } = modulesOf(vessel, documentOf, facts.make);
  for (const m of modules) {
    const mine = noRight(facts, m, 'edit', m.name);
    if (mine !== null) return mine;
    if (moduleIn(doc, m.craft)) return `${m.name} stands here already`;
  }
  if (facts.room < modules.length) return 'You have as many modules as one player may have';
  if (op.name !== undefined) {
    const wrong = badName(op.name);
    if (wrong !== null) return wrong;
    modules[0]!.name = op.name.trim();
  }

  let slot: PlanSlot | null = null;
  if (op.slot !== null) {
    const found = slotOf(doc, facts.plan, op.slot);
    if (typeof found === 'string') return found;
    slot = found;
    const taken = slotTaken(doc, slot, facts);
    if (taken !== null) return taken;
    const which = intoSlot(doc, slot, modules, facts);
    if (typeof which === 'string') return which;
    which.slot = slot.id;
  }

  const stands = inTheWay(doc, modules, facts);
  if (stands !== null) return stands;

  const made = change(doc, { add: modules, ...(links.length > 0 ? { link: links } : {}), ...(slot !== null ? { claims: claimsBut(doc, slot.id, facts.upMs) } : {}) });
  if (slot === null) return made;
  // Every tunnel the plan has here runs out by itself, whichever side came first.
  const after = applyChange(doc, made);
  const tunnels: LinkDoc[] = [];
  const filler = after.modules.find((m) => m.slot === slot.id)!;
  for (const { host, own, other } of doors(after, facts.plan!, slot)) {
    const pair = pairOf({ ...after, links: [...after.links, ...tunnels] }, { craft: filler.craft, part: own }, { craft: host.craft, part: other }, facts);
    // (A port that is lost or in use leaves the module standing without this tunnel; so does something in between.)
    if (typeof pair === 'string') continue;
    const link = bridge(pair);
    // Better said now, while it hangs on the truck, than when all is anchored and a door leads nowhere.
    if (typeof link === 'string') return `The tunnel to ${host.name} does not reach. ${link}`;
    if (between(after, link, facts) === null) tunnels.push(link);
  }
  return tunnels.length > 0 ? { ...made, link: [...links, ...tunnels] } : made;
}

/** Which of these modules fills the slot, or why none does. */
function intoSlot(doc: SettlementDoc, slot: PlanSlot, modules: readonly SettlementModule[], facts: Facts): SettlementModule | string {
  const right = modules.filter((m) => slot.accepts.includes(facts.classOf(m) ?? ''));
  if (right.length === 0) return `${modules[0]!.name} does not fit this place`;
  let nearest = { m: right[0]!, distance: Infinity, turnDeg: 0 };
  for (const m of right) {
    const off = offPlace({ p: v3.fromTuple(m.p), q: quat.fromTuple(m.q) }, originOfDoc(doc)!, { at: slot.at!, headingDeg: slot.headingDeg }, facts.bodyRadius);
    if (off.distance < nearest.distance) nearest = { m, ...off };
  }
  if (nearest.distance > PLAN_RULES.reach) return `${metres(nearest.distance)} from the slot`;
  if (nearest.turnDeg > PLAN_RULES.turnDeg) return `Turned ${degrees(nearest.turnDeg)} from the slot`;
  return nearest.m;
}

type Solid = Pick<Standing, 'pieces' | 'box'>;
/** `b`, placed in the axes of `a`, stands in it deeper than things that touch. */
const inside = (a: Solid, b: Solid, at: Pose): boolean => (overlap(a, b, at.p, at.q)?.depth ?? 0) > SETTLEMENT_RULES.overlap;

/** What stands where these modules would, or will when they and what stands already have unfolded. */
function inTheWay(doc: SettlementDoc, modules: readonly SettlementModule[], facts: Facts): string | null {
  const there = doc.modules.map((m) => ({ m, s: standing(m, facts.make), soon: unfolding(doc, m, facts) }));
  const tunnels = doc.links.flatMap((l) => (l.join === 'flex' ? [{ from: moduleIn(doc, l.a.craft)!, s: tunnel(doc, l, facts) }] : []));
  for (const m of modules) {
    const s = standing(m, facts.make);
    const soon = unfolding(doc, m, facts);
    for (const other of there) {
      const at = relative(m, other.m);
      if (inside(s, other.s, at)) return `It stands in ${other.m.name}`;
      if (soon.some((room) => inside(room, other.s, at))) return `${other.m.name} stands where it will unfold`;
      if (other.soon.some((room) => [s, ...soon].some((mine) => inside(mine, room, at)))) return `${other.m.name} will unfold there`;
    }
    // (What came with it stands beside it already; only its unfolding can meet that.)
    for (const other of modules) if (other !== m && soon.some((room) => inside(room, standing(other, facts.make), relative(m, other)))) return `${other.name} stands where it will unfold`;
    for (const t of tunnels) {
      const at = relative(m, t.from);
      if (inside(s, t.s, at)) return `It stands in a tunnel of ${t.from.name}`;
      if (soon.some((room) => inside(room, t.s, at))) return `A tunnel of ${t.from.name} runs where it will unfold`;
    }
    for (const b of facts.bystanders) {
      const turn = quat.conj(quat.fromTuple(m.q));
      const at = { p: quat.rotate(turn, v3.sub(b.p, v3.fromTuple(m.p))), q: quat.mul(turn, b.q) };
      if (inside(s, b.solid, at) || (!b.own && soon.some((room) => inside(room, b.solid, at)))) return `${b.name} stands there${later(b.ahead)}`;
    }
  }
  return null;
}

/** What a module in its slot covers when unfolded and does not yet: up to four blocks round it, as high as it is; in its own axes. */
function unfolding(doc: SettlementDoc, m: SettlementModule, facts: Facts): Solid[] {
  const outline = m.slot === null || facts.plan?.id !== doc.plan ? undefined : facts.plan?.slots.find((s) => s.id === m.slot)?.outline;
  if (outline === undefined) return [];
  const { box } = standing(m, facts.make);
  const [x0, y0, x1, y1] = outline;
  const a0 = box[0]!;
  const b0 = box[1]!;
  const a1 = box[3]!;
  const b1 = box[4]!;
  const parts: [number, number, number, number][] = [
    [x0, y0, x1, b0],
    [x0, b1, x1, y1],
    [x0, Math.max(y0, b0), a0, Math.min(y1, b1)],
    [a1, Math.max(y0, b0), x1, Math.min(y1, b1)],
  ];
  return parts
    .filter(([l, n, r, f]) => r - l > SETTLEMENT_RULES.overlap && f - n > SETTLEMENT_RULES.overlap)
    .map(([l, n, r, f]) => {
      const corners: Vec3Tuple[] = [];
      for (const x of [l, r]) for (const y of [n, f]) for (const z of [box[2]!, box[5]!]) corners.push([x, y, z]);
      return { pieces: facts.make.hulls([corners], 0).groups.flatMap((g) => g.pieces), box: Float64Array.of(l, n, box[2]!, r, f, box[5]!) };
    });
}

/** The solids of a tunnel, as something that can stand in the way. */
function tunnel(doc: SettlementDoc, l: LinkDoc, facts: Facts): Solid {
  const a = moduleIn(doc, l.a.craft);
  const b = moduleIn(doc, l.b.craft);
  const pieces = a && b ? tunnelPieces(l, standing(a, facts.make), standing(b, facts.make), facts.make) : [];
  const box = emptyBox();
  for (const p of pieces) {
    [p.cx, p.cy, p.cz].forEach((c, k) => {
      box[k] = Math.min(box[k]!, c - p.bound);
      box[k + 3] = Math.max(box[k + 3]!, c + p.bound);
    });
  }
  return { pieces, box };
}

// ------------------------------------------------------------------------------------------------------ join, part

function join(doc: SettlementDoc, op: Order<'join'>, facts: Facts): Verdict {
  const no = noRight(facts, doc, 'edit', `This ${kindOf(doc)}`);
  if (no !== null) return no;
  const link = linkOf(doc, op.a, op.b, facts);
  return typeof link === 'string' ? link : change(doc, { link: [link] });
}

/** What joins two ports as they stand, or why nothing does. */
function linkOf(doc: SettlementDoc, a: PartKey, b: PartKey, facts: Facts): LinkDoc | string {
  const pair = pairOf(doc, a, b, facts);
  if (typeof pair === 'string') return pair;
  const link = bridge(pair);
  if (typeof link === 'string') return link;
  return (link.join === 'flex' ? between(doc, link, facts) : null) ?? link;
}

interface End {
  s: Standing;
  f: PortFace;
}

/** Two free ports of one kind; the one whose tunnel it would be comes first. */
function pairOf(doc: SettlementDoc, a: PartKey, b: PartKey, facts: Facts): [End, End] | string {
  const at = (key: PartKey): End | null => {
    const m = moduleIn(doc, key.craft);
    const s = m && standing(m, facts.make);
    const f = s?.ports.find((x) => x.key.part === key.part);
    return s && f ? { s, f } : null;
  };
  const pa = at(a);
  const pb = at(b);
  if (pa === null || pb === null) return 'There is no port there';
  if (a.craft === b.craft) return `Both ports are of ${pa.s.module.name}`;
  for (const { s, f } of [pa, pb]) {
    if (linkAt(doc, f.key)) return `This port of ${s.module.name} is joined already`;
    const guest = facts.berths.find((x) => sameKey(x.host, f.key));
    if (guest) return `${guest.name} is docked there${later(guest.ahead)}`;
  }
  if (!portsMate(pa.f, pb.f)) return 'These two ports do not fit each other';
  // When both have a tunnel, it is that of the one whose name comes first.
  const first = a.craft < b.craft;
  return (pa.f.flex ? pb.f.flex && !first : pb.f.flex) ? [pb, pa] : [pa, pb];
}

/** Face to face, or by the tunnel of the first. */
function bridge([pa, pb]: [End, End]): LinkDoc | string {
  const there = relative(pa.s.module, pb.s.module);
  const f = facing(pa.f, portAt(pb.f, there.p, there.q));
  const link = (join: LinkDoc['join'], gap: number): LinkDoc => ({ a: pa.f.key, b: pb.f.key, roll: rollBetween(pa.s, pa.f.key.part, pb.s, pb.f.key.part), join, gap });

  const { mated } = SETTLEMENT_RULES;
  if (f.distance <= mated.distance && f.askewDeg <= mated.angleDeg && f.leanDeg <= mated.uprightDeg) return link('mated', 0);
  const { flex } = pa.f;
  if (!flex) return `${metres(f.distance)} apart, and neither port has a tunnel`;
  if (f.askewDeg > 90 || f.gap < 0) return 'The two ports look away from each other';
  if (f.gap > flex.max) return `${metres(f.gap)} apart: a tunnel reaches ${metres(flex.max)}`;
  if (f.gap < flex.min) return `${metres(f.gap)} apart: a tunnel needs ${metres(flex.min)}`;
  if (f.aside > flex.offset) return `${metres(f.aside)} aside: a tunnel takes ${metres(flex.offset)}`;
  if (f.askewDeg > flex.angleDeg) return `Turned ${degrees(f.askewDeg)} against each other: a tunnel takes ${degrees(flex.angleDeg)}`;
  if (f.leanDeg > SETTLEMENT_RULES.tunnelLeanDeg) return `One leans ${degrees(f.leanDeg)} against the other: a tunnel takes ${degrees(SETTLEMENT_RULES.tunnelLeanDeg)}`;
  return link('flex', f.gap);
}

/** What stands, or will unfold, where a tunnel would run. */
function between(doc: SettlementDoc, link: LinkDoc, facts: Facts): string | null {
  const tube = tunnel(doc, link, facts);
  const from = moduleIn(doc, link.a.craft)!;
  for (const m of doc.modules) {
    if (m.craft === link.a.craft || m.craft === link.b.craft) continue;
    const at = relative(from, m);
    if (inside(tube, standing(m, facts.make), at)) return `${m.name} stands where the tunnel would run`;
    if (unfolding(doc, m, facts).some((room) => inside(tube, room, at))) return `${m.name} will unfold where the tunnel would run`;
  }
  return null;
}

function part(doc: SettlementDoc, op: Order<'part'>, facts: Facts): Verdict {
  const no = noRight(facts, doc, 'edit', `This ${kindOf(doc)}`);
  if (no !== null) return no;
  const l = doc.links.find((x) => joins(x, op.a, op.b));
  if (l === undefined) return 'These two are not joined';
  return notCut(doc, [l], 'Shut both doors first', facts) ?? change(doc, { cut: [[l.a, l.b]] });
}

/** Why these links have to stay; null = they may go. A tunnel is gone with its link, so nobody may be in it, at whichever of its two ends. */
function notCut(doc: SettlementDoc, cut: readonly LinkDoc[], open: string, facts: Facts): string | null {
  const within = facts.people.find((p) => p.key !== null && cut.some((l) => sameKey(p.key!, l.a) || sameKey(p.key!, l.b)));
  if (within) return says(facts, within, 'in the tunnel');
  if (cut.some((l) => facts.open(l.a) || facts.open(l.b))) return open;
  const shut = shutIn(doc, cut, facts);
  return shut ? `${says(facts, shut, 'inside without a suit')}: this is the only way out` : null;
}

/** Somebody without a suit who can walk to a door to the outside now, and could not when these links are cut. */
function shutIn(doc: SettlementDoc, cut: readonly LinkDoc[], facts: Facts): Someone | null {
  const wayOut = (from: CraftId, links: readonly LinkDoc[]): boolean => {
    const seen = new Set([from]);
    for (const craft of seen) {
      const m = moduleIn(doc, craft);
      if (m && standing(m, facts.make).parts.some((p) => p.def.form?.doors.some((d) => d.zoneA === '' || d.zoneB === ''))) return true;
      for (const l of links) {
        if (l.a.craft === craft) seen.add(l.b.craft);
        else if (l.b.craft === craft) seen.add(l.a.craft);
      }
    }
    return false;
  };
  const left = doc.links.filter((l) => !cut.includes(l));
  return facts.people.find((p) => p.inside && !p.suit && p.key !== null && moduleIn(doc, p.key.craft) && wayOut(p.key.craft, doc.links) && !wayOut(p.key.craft, left)) ?? null;
}

// ------------------------------------------------------------------------------------------------------------ lift

/** Whatever would sink into something if it were let down a little stands on it. `at` and `up` are in the axes of what bears. */
export function bears(s: Solid, other: Solid, at: Pose, up: Vec3): boolean {
  const hit = overlap(s, other, v3.addScaled(at.p, up, -2 * SETTLEMENT_RULES.overlap), at.q);
  return hit !== null && hit.depth > SETTLEMENT_RULES.overlap / 2 && v3.dot(hit.way, up) > 0.7;
}

function lift(doc: SettlementDoc, op: Order<'lift'>, facts: Facts): Verdict {
  const m = moduleIn(doc, op.craft);
  if (m === undefined) return `It does not stand in ${doc.name}`;
  const no = noRight(facts, m, 'take', m.name);
  if (no !== null) return no;
  if (!facts.live) return 'Come home to use it';
  const there = aboard(facts, new Set([m.craft]));
  if (there !== null) return there;
  const guest = facts.berths.find((b) => b.host.craft === m.craft);
  if (guest) return `${guest.name} is docked to it${later(guest.ahead)}`;
  const s = standing(m, facts.make);
  const turn = quat.conj(quat.fromTuple(m.q));
  const up = quat.rotate(turn, v3.normalize(v3.fromTuple(m.p)));
  for (const other of doc.modules) if (other !== m && bears(s, standing(other, facts.make), relative(m, other), up)) return `${other.name} stands on it`;
  for (const b of facts.bystanders) {
    const at = { p: quat.rotate(turn, v3.sub(b.p, v3.fromTuple(m.p))), q: quat.mul(turn, b.q) };
    if (bears(s, b.solid, at, up)) return `${b.name} stands on it${later(b.ahead)}`;
  }
  const cut = doc.links.filter((l) => l.a.craft === m.craft || l.b.craft === m.craft);
  return notCut(doc, cut, `Shut the doors of ${m.name} first`, facts) ?? change(doc, { remove: [m.craft] });
}

// ----------------------------------------------------------------------------------------------------- names, claims

function edit(doc: SettlementDoc, op: Order<'edit'>, facts: Facts): Verdict {
  const m = op.craft === null ? null : moduleIn(doc, op.craft);
  if (m === undefined) return `It does not stand in ${doc.name}`;
  const no = noRight(facts, m ?? doc, 'edit', m?.name ?? `This ${kindOf(doc)}`);
  if (no !== null) return no;
  const set: { name?: string; access?: Access; owner?: OwnerId } = {};
  if (op.name !== undefined) {
    const wrong = badName(op.name);
    if (wrong !== null) return wrong;
    set.name = op.name.trim();
  }
  if (op.access !== undefined) set.access = op.access;
  if (op.owner !== undefined) {
    const owner = ownerAsked(facts.account, op.owner, facts.crews);
    if (owner === null) return 'It can be yours or belong to a crew you are in';
    set.owner = owner;
  }
  if (Object.keys(set).length === 0) return 'Nothing to change';
  return change(doc, m === null ? { doc: set } : { set: [{ craft: m.craft, ...set }] });
}

function claimSlot(doc: SettlementDoc, op: Order<'claimSlot'>, facts: Facts): Verdict {
  const no = noRight(facts, doc, 'edit', `This ${kindOf(doc)}`);
  if (no !== null) return no;
  const slot = slotOf(doc, facts.plan, op.slot);
  if (typeof slot === 'string') return slot;
  const taken = slotTaken(doc, slot, facts);
  if (taken !== null) return taken;
  return change(doc, { claims: [...claimsBut(doc, slot.id, facts.upMs), { slot: slot.id, by: facts.by, untilUpMs: facts.upMs + SETTLEMENT_RULES.claimMs }] });
}

// ----------------------------------------------------------------------------------------------------------- orbit

function fill(doc: SettlementDoc, op: Order<'fill'> & { what: Flyer }, facts: Facts): Verdict {
  const { craft, orbit, docked } = op.what;
  if (doc.site !== null) return 'On the ground a module is set down in its slot and anchored';
  const no = noRight(facts, doc, 'edit', `This ${kindOf(doc)}`) ?? noRight(facts, craft, 'edit', craft.name);
  if (no !== null) return no;
  const slot = slotOf(doc, facts.plan, op.slot);
  if (typeof slot === 'string') return slot;
  if (Object.values(doc.filled ?? {}).includes(craft.craft)) return `${craft.name} has its place already`;
  const taken = slotTaken(doc, slot, facts);
  if (taken !== null) return taken;
  if (!slot.accepts.includes(facts.classOf(craft) ?? '')) return `${craft.name} does not fit this place`;
  if (slot.join.length > 0) {
    const holds = slot.join.some((j) => docked.some((d) => d.own === j.own && d.host.craft === inSlot(doc, j.slot) && d.host.part === j.socket));
    if (!holds) return `Dock ${craft.name} to its place first`;
  } else {
    const wrong = offOrbit(orbit, facts.plan!.orbit!);
    if (wrong !== null) return wrong;
  }
  return filling(doc, slot, craft.craft, facts.upMs);
}

const filling = (doc: SettlementDoc, slot: PlanSlot, craft: CraftId, upMs: number): SettlementChange => change(doc, { filled: { ...doc.filled, [slot.id]: craft }, claims: claimsBut(doc, slot.id, upMs) });

/** Why an orbit is not the plan's. */
function offOrbit(orbit: Flyer['orbit'], plan: NonNullable<TownPlan['orbit']>): string | null {
  const rules = SETTLEMENT_RULES.orbit;
  if (orbit === null || orbit.body !== plan.body) return 'It is not in the orbit of the plan yet';
  const km = (m: number): string => `${Math.round(m / 1000)} km`;
  for (const [height, where] of [
    [orbit.periapsis, 'lowest'],
    [orbit.apoapsis, 'highest'],
  ] as const) {
    if (Math.abs(height - plan.altitude) > rules.height) return `At its ${where} it is at ${km(height)}: the plan asks for ${km(plan.altitude)}`;
  }
  const lean = Math.abs(orbit.inclinationDeg - plan.inclinationDeg);
  return lean > rules.inclinationDeg ? `Its orbit is tilted ${degrees(lean)} from the plan's` : null;
}

/**
 * The slot that a dock of these two ports has filled; null = none. A slot that somebody has reserved is filled only by a craft they may
 * change, their own or their crew's: anybody may dock at a station, and a guest at the port does not end a reservation.
 */
export function filledByDock(doc: SettlementDoc, plan: TownPlan, ends: readonly [PartKey, PartKey], facts: Pick<Facts, 'classOf' | 'upMs' | 'accountOf' | 'crews'>, craftOf: (id: CraftId) => Pick<CraftDoc, 'vehicle' | 'design' | keyof Owned> | null): SettlementChange | null {
  if (doc.site !== null || doc.plan !== plan.id) return null;
  for (const [own, host] of [ends, [ends[1], ends[0]] as const]) {
    const craft = craftOf(own.craft);
    if (craft === null || Object.values(doc.filled ?? {}).includes(own.craft)) continue;
    for (const s of plan.slots) {
      if (inSlot(doc, s.id) !== null || !s.accepts.includes(facts.classOf(craft) ?? '')) continue;
      const by = claimOf(doc, s.id, facts.upMs);
      if (by !== null && !mayUse(facts.accountOf(by), craft, 'edit', facts.crews)) continue;
      if (s.join.some((j) => j.own === own.part && j.socket === host.part && inSlot(doc, j.slot) === host.craft)) return filling(doc, s, own.craft, facts.upMs);
    }
  }
  return null;
}

function vacate(doc: SettlementDoc, op: Order<'vacate'>): Verdict {
  const left = Object.entries(doc.filled ?? {}).filter(([, craft]) => craft !== op.craft);
  return left.length === Object.keys(doc.filled ?? {}).length ? 'It fills no place here' : change(doc, { filled: Object.fromEntries(left) });
}

// ------------------------------------------------------------------------------------------------ blows and mending

function mend(doc: SettlementDoc, op: Order<'mend'>): Verdict {
  const m = moduleIn(doc, op.key.craft);
  if (m === undefined) return `It does not stand in ${doc.name}`;
  const p = m.parts[op.key.part];
  if (p?.gone) return 'Nothing is left of it to mend';
  if (!p?.damage && Object.keys(p?.zones ?? {}).length === 0) return 'There is nothing to mend';
  return change(doc, { set: [{ craft: m.craft, part: op.key.part, damage: 0 }] });
}

/** What a blow has done; null = it hit what is not there any more, or did nothing. What hung on a lost part alone is lost with it. */
export function struck(doc: SettlementDoc, blow: Extract<SettlementReport, { report: 'strike' }>, make: Makers): SettlementChange | null {
  const m = moduleIn(doc, blow.key.craft);
  if (m === undefined || !(blow.damage > 0)) return null;
  const { parts } = standing(m, make);
  const hit = parts.findIndex((p) => p.instanceId === blow.key.part);
  if (hit < 0) return null;
  const was = m.parts[blow.key.part];
  const zone = blow.zone === '' ? undefined : blow.zone;
  const had = (zone === undefined ? was?.damage : was?.zones?.[zone]) ?? 0;
  const damage = Math.min(1, had + blow.damage);
  const lose = parts[hit]!.def.zones?.find((z) => z.id === blow.zone)?.lose ?? 'part';
  // (What rubs on a wreck hits it ten times a second: nothing new is no change.)
  if (damage < 1 || lose !== 'part') return damage === had ? null : change(doc, { set: [{ craft: m.craft, part: blow.key.part, ...(zone !== undefined ? { zone } : {}), damage }] });

  const gone = new Set([hit]);
  parts.forEach((p, i) => {
    if (gone.has(p.parent)) gone.add(i);
  });
  if (gone.size === parts.length) return change(doc, { remove: [m.craft] });
  const names = new Set([...gone].map((i) => parts[i]!.instanceId));
  const cut = doc.links.filter((l) => (l.a.craft === m.craft && names.has(l.a.part)) || (l.b.craft === m.craft && names.has(l.b.part)));
  return change(doc, { set: [...names].map((part) => ({ craft: m.craft, part, gone: true })), ...(cut.length > 0 ? { cut: cut.map((l) => [l.a, l.b]) } : {}) });
}

// ----------------------------------------------------------------------------------------------------------- scrap

/** Why a craft may not be taken away for good; null = it may. */
export function mayScrap(craft: Pick<CraftDoc, 'craft' | 'name' | keyof Owned>, state: { at: Vec3 | null; resting: boolean; held: string | null; town: string | null }, facts: Facts): string | null {
  const no = noRight(facts, craft, 'edit', craft.name);
  if (no !== null) return no;
  if (state.town !== null) return `It stands in ${state.town}: lift it first`;
  if (state.at === null || !state.resting) return 'It has to stand still on the ground first';
  if (state.held !== null) return `${state.held} still holds it`;
  const there = aboard(facts, new Set([craft.craft]));
  if (there !== null) return there;
  for (const p of facts.people) {
    const d = p.at === null ? Infinity : v3.dist(p.at, state.at);
    if (d < SETTLEMENT_RULES.scrapSight) return says(facts, p, `only ${metres(d)} away`);
  }
  return null;
}
