/**
 * WHAT THERE IS TO SEE ABOUT A BODY ON A CLOCK, gathered once for everybody who looks in the same pass: what moves with its state at
 * the clock's tick, what rests as a place on the body that is said once. Whoever looks then only measures and compares.
 */
import type { BodyId } from '@/core/contracts/defs';
import type { FrameRef, FrameState, Motion } from '@/core/contracts/frames';
import type { NearMotion } from '@/core/contracts/view';
import type { NearSetMessage } from '@/core/contracts/wire';
import { sameFrame } from '@/core/form/frame';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { accessBits } from '@/core/rights';
import { ALOFT, type FarObject } from '@/sim/island';
import { passing } from '@/sim/person/frames';
import { piecesAt } from '@/sim/modules/told';
import { standsAt } from '@/sim/support/hold';
import { structureOf, type Vessel } from '@/sim/vessel';
import { accessOf } from './access';
import { vesselOfRows } from './core';
import type { Built, Structures } from './documentsOut';
import { farSetNumber, islandNumber } from './frameTable';
import type { HostedIsland, Still, UniverseHost } from './host';
import type { DirectoryPort } from './port';
import { TPS } from './records';

/** An exact Kepler orbit about a body through `r`, `v` at `tick`: what the samples of an island are counted from. */
export interface NearOrigin {
  bodyId: BodyId;
  tick: number;
  r: Vec3;
  v: Vec3;
}

export interface Interest {
  id: string;
  what: 'vessel' | 'person' | 'settlement';
  motion: NearMotion;
  radius: number;
  piloted: boolean;
  /** The island it is in; null: outside every one. */
  islandId: string | null;
  /** Another number whenever it came to rest in another place. */
  stamp: number;
}

/** What moves: its state about the body at the tick of the gathering. */
export interface Moving extends Interest {
  motion: 'arc';
  r: Vec3;
  v: Vec3;
  q: Quat;
  /** The number its samples name the island by, or what is outside every one. */
  island: number;
  /** Its island's own orbit; null: whoever looks makes one. */
  origin: NearOrigin | null;
  vessel: Vessel | Still;
  /** What it stands, rolls or floats on, a ship or the ground, and how it goes there; null: it flies. */
  on: { ref: FrameRef; m: Motion } | null;
}

/** What rests: its place on the body, or on the ship it lies on while she goes her way. */
export interface Resting extends Interest {
  motion: 'resting';
  /** The part it lies on; null: the body. */
  on: FrameRef | null;
  p: Vec3;
  q: Quat;
  /** Where that is on the body now. */
  at: Vec3;
  /** Where its moving pieces stand (`piecesAt`). Undefined: it is put away, and nobody was told of it yet (`Interests.piecesAtRest`). */
  pieces: Uint8Array | null | undefined;
}

/** What is about a body on a clock, and of each that is told in the frame of a ship, which ship that is. */
export interface Gathered {
  things: readonly (Moving | Resting)[];
  bearers: ReadonlyMap<string, string>;
}

/** What is said once of a vessel: how it is built, whose it is, and who may do what with it. The same object until one of them changes. */
export type Card = Extract<NearSetMessage['entries'][number], { is: 'came' }>;

/** Where one vessel is, whoever paces it. */
export interface Whereabouts {
  clockId: string;
  bodyId: BodyId;
  tick: number;
  r: Vec3;
  v: Vec3;
  q: Quat;
}

/** What rested is looked at again after this long, ms: a parked fleet costs its neighbours nothing in between. What starts to move is seen at once, among what moves. */
const LOOK_MS = 400;
/** The pieces of what rests are looked at again so soon while they move, ms. */
const STIR_MS = 100;
/** It rests elsewhere when it is further than this from where it was, m, or turned by more than about this, rad. */
const MOVED_M = 0.001;
const TURNED = 1e-4;
/** What nobody asked for so long is forgotten, ms. */
const FORGET_MS = 30_000;

interface Rested {
  thing: Resting;
  lookedMs: number;
  /** When its pieces were looked at, and whether they had moved by then. */
  piecesMs: number;
  stirs: boolean;
}

/** A card, what it was made of, and when that was looked at last. */
interface Stated {
  card: Card;
  row: unknown;
  revision: number;
  built: Built | null;
  turn: number;
  lookedMs: number;
}

const vehicleNumbers = new WeakMap<object, ReadonlyMap<string, number>>();
/** The number of a vehicle on the wire: its place in the sorted list, from 1; 0 for one that is not in it. */
function vehicleNumber(defs: Pick<DirectoryPort['defs'], 'vehicles'>, vehicleId: string): number {
  let known = vehicleNumbers.get(defs.vehicles);
  if (known === undefined) vehicleNumbers.set(defs.vehicles, (known = new Map(Object.keys(defs.vehicles).sort().map((id, i) => [id, i + 1]))));
  return known.get(vehicleId) ?? 0;
}

/** On what it lies and is not moved: a place on the body, or on a part of what bears it; null: it moves. */
const restsOn = (v: Vessel): { on: FrameRef | null; p: Vec3; q: Quat } | null => {
  if (v.thrust > 0 || v.hold === null) return null;
  if (v.hold.frame.kind === 'part') return { on: v.hold.frame, p: v.hold.p, q: v.hold.q };
  const at = standsAt(v);
  return at && { on: null, p: at.p, q: at.q };
};

/** `a`: as they were told last; undefined: they were not. */
const samePieces = (a: Uint8Array | null | undefined, b: Uint8Array | null | undefined): boolean => a === b || a === undefined || (a !== null && b !== null && b !== undefined && a.length === b.length && a.every((x, i) => x === b[i]));

/** How something moves for somebody who rides a frame. */
function motionIn(f: FrameState, { r, v, q, w }: { r: Vec3; v: Vec3; q: Quat; w: Vec3 }): Motion {
  const p = quat.rotateInv(f.r, v3.sub(r, f.o));
  const own = quat.normalize(quat.mul(quat.conj(f.r), q));
  const by = passing({ o: r, r: q, v, w }, f, p);
  return { p, q: own, v: by.v, w: quat.rotateInv(own, by.w) };
}

export class Interests {
  /** The pass the lists are of; what is asked for no pass is made for the one who asks. */
  private pass: number | null = null;
  private readonly ticks = new Map<string, number>();
  private readonly lists = new Map<string, Gathered>();
  /** By clock and body, by id. */
  private readonly rested = new Map<string, Map<string, Rested>>();
  private readonly cards = new Map<string, Stated>();
  /** Of this pass, where the moving pieces of each stand. */
  private readonly pieces = new Map<string, Uint8Array | null>();
  private stamps = 0;
  private sweptMs = 0;
  /** Counts the passes. */
  private turn = 0;

  constructor(
    private readonly host: UniverseHost,
    private readonly structures: Structures,
  ) {}

  /** Everything asked until the next call is of one pass. `pass`: up-time, ms; null: look again whatever was asked before. */
  begin(pass: number | null): void {
    if (pass !== null && pass === this.pass) return;
    this.pass = pass;
    this.turn++;
    this.ticks.clear();
    this.lists.clear();
    this.pieces.clear();
    const now = this.host.u.up;
    if (now - this.sweptMs < FORGET_MS) return;
    this.sweptMs = now;
    for (const [key, there] of this.rested) {
      for (const [id, r] of there) if (now - r.lookedMs > FORGET_MS) there.delete(id);
      if (there.size === 0) this.rested.delete(key);
    }
    for (const id of this.cards.keys()) if (!this.host.u.vessels.has(id)) this.cards.delete(id);
  }

  /** The tick everything of a clock is shown at: no island of it stands later. */
  tickOf(clockId: string): number {
    let tick = this.ticks.get(clockId);
    if (tick === undefined) {
      const clock = this.host.u.clocks.get(clockId);
      tick = clock ? this.host.u.tickOf(clock) : 0;
      for (const h of this.host.islands.values()) if (h.clockId === clockId) tick = Math.max(tick, h.island.tick);
      this.ticks.set(clockId, tick);
    }
    return tick;
  }

  /** The members of the islands of a clock about a body, and what else of it moves there. What rests or coasts outside every island is asked of its surroundings (`parked`, `UniverseHost.stillNear`). */
  gather(bodyId: BodyId, clockId: string): Gathered {
    const key = `${clockId}|${bodyId}`;
    const had = this.lists.get(key);
    if (had) return had;
    const { host } = this;
    const tick = this.tickOf(clockId);
    const out: (Moving | Resting)[] = [];
    for (const h of host.islands.values()) {
      if (h.clockId !== clockId || h.island.bodyId !== bodyId) continue;
      const ref = h.island.reference;
      const origin = ref ? { bodyId, tick: ref.tick, r: ref.r0, v: ref.v0 } : null;
      const turned = host.frames.orientAt(bodyId, tick / TPS);
      for (const m of h.island.members) {
        const { vessel } = m;
        const lies = restsOn(vessel);
        if (lies === null) out.push(this.moves(vessel, host.memberShownAt(h, m, tick), h.id, islandNumber(h.id), origin, m.pilot !== null, this.upon(h, vessel, tick)));
        else out.push(this.stands(key, vessel.id, lies, lies.on === null ? lies.p : quat.rotateInv(turned, host.memberShownAt(h, m, tick).r), tick, structureOf(vessel).boundingRadius, m.pilot !== null, h.id));
      }
    }
    const far = host.far(clockId);
    for (const o of far.moving) if (!o.removed && o.bodyId === bodyId) out.push(this.adrift(far, o, tick, clockId, key));
    const bearers = new Map<string, string>();
    for (const { id, on } of out) {
      const ref = on === null || 'kind' in on ? on : on.ref;
      const ship = ref?.kind === 'part' ? host.u.carriers.of(ref.craft) : null;
      if (ship?.kind === 'vessel') bearers.set(id, ship.vesselId);
    }
    const gathered = { things: out, bearers };
    this.lists.set(key, gathered);
    return gathered;
  }

  /** What rests on a body within `distance` of the point `p` of its own frame on this clock and is in no island, and those of `also` that do wherever they are; some lie a little beyond. */
  parked(bodyId: BodyId, clockId: string, p: Vec3, distance: number, also: Iterable<string>): Resting[] {
    const u = this.host.u;
    const out: Resting[] = [];
    const key = `${clockId}|${bodyId}`;
    const look = (id: string): void => {
      const thing = this.stood(key, id, clockId, bodyId);
      if (thing) out.push(thing);
    };
    const near = u.resting.on(bodyId) > 0 ? u.resting.nearFixed(bodyId, p, distance + 2 * u.resting.widestOn(bodyId)) : [];
    for (const id of near) look(id);
    const there = new Set(near);
    for (const id of also) if (!there.has(id)) look(id);
    return out;
  }

  /** Something that coasts clear of everything, as what moves. */
  coasting(clockId: string, s: Still): Moving {
    return this.moves(s, s, null, farSetNumber(clockId), null, this.host.u.pilotsAboard(s.id).length > 0, null, this.radiusOf(s.id));
  }

  /** Whether a craft of this account is part of a vessel. */
  owns(accountId: string, id: string): boolean {
    return vesselOfRows(this.host.u.vessels, id)?.crafts.some((c) => c.ownerId === accountId) ?? false;
  }

  /** What is said once of a vessel. How it is built is read off its parts or its document, which is worth doing once for everybody. */
  cardOf({ id, motion }: Pick<Interest, 'id' | 'motion'>): Card {
    const u = this.host.u;
    const known = this.cards.get(id);
    if (known && (known.turn === this.turn || (motion === 'resting' && this.pass !== null && u.up - known.lookedMs < LOOK_MS))) return known.card;
    const row = vesselOfRows(u.vessels, id);
    const built = this.structures.of(id);
    const revision = row?.revision ?? 0;
    let card = known?.card;
    if (!card || known!.row !== row || known!.revision !== revision || known!.built !== built) {
      const made: Card = {
        is: 'came',
        what: 'vessel',
        id,
        vehicle: built?.vehicle ? vehicleNumber(u.defs, built.vehicle) : 0,
        revision: built?.revision ?? 0,
        rights: (row?.crafts ?? []).map((c) => ({ owner: c.ownerId, access: accessBits(accessOf(u, c)) })),
      };
      if (!card || JSON.stringify(card) !== JSON.stringify(made)) card = made;
    }
    this.cards.set(id, { card, row, revision, built, turn: this.turn, lookedMs: u.up });
    return card;
  }

  /** Where a vessel is now on its own clock; null: it is nowhere to be seen. */
  whereIs(vesselId: string): Whereabouts | null {
    const { host } = this;
    const h = host.islandOfMember(vesselId);
    if (h) {
      const tick = this.tickOf(h.clockId);
      return { clockId: h.clockId, bodyId: h.island.bodyId, tick, ...host.memberShownAt(h, h.island.member(vesselId)!, tick) };
    }
    const out = host.outside(vesselId);
    if (!out) return null;
    const tick = this.tickOf(out.clockId);
    if (out.still) {
      const [s] = host.stillNear({ clockId: out.clockId, bodyId: out.bodyId, at: v3.zero(), tick, reach: 0, resting: false, followed: [vesselId] });
      return s ? { clockId: out.clockId, bodyId: out.bodyId, tick, r: s.r, v: s.v, q: s.q } : null;
    }
    const far = host.far(out.clockId);
    const o = far.find(vesselId);
    return o && !o.removed ? { clockId: out.clockId, bodyId: o.bodyId, tick, ...host.farStateAt(far, o, tick), q: o.vessel.q } : null;
  }

  private adrift(far: ReturnType<UniverseHost['far']>, o: FarObject, tick: number, clockId: string, key: string): Moving | Resting {
    const v = o.vessel;
    const piloted = this.host.u.pilotsAboard(v.id).length > 0;
    const lies = restsOn(v);
    if (lies !== null && lies.on === null) return this.stands(key, v.id, lies, lies.p, tick, structureOf(v).boundingRadius, piloted, null);
    return this.moves(v, { ...this.host.farStateAt(far, o, tick), q: v.q }, null, farSetNumber(clockId), null, piloted, null);
  }

  /**
   * What a member is borne by, and how it goes there: the ship it stands on, be it through another that stands there too, else the
   * ground or the sea. All of it is of one tick of the island, so nothing of the way they go together is in it.
   */
  private upon({ island }: HostedIsland, vessel: Vessel, tick: number): Moving['on'] {
    const id = island.ridesOn(vessel.id);
    if (id === null && !(vessel.contact.waterSubmersion > 0) && vessel.airborneTime > ALOFT) return null;
    const borne = (ref: FrameRef, f: FrameState): Moving['on'] => {
      const m = motionIn(f, { ...island.stateOf(vessel.id)!, q: vessel.q, w: vessel.w });
      // (An island that stands a step behind the others: it has gone on meanwhile.)
      return { ref, m: { ...m, p: v3.addScaled(m.p, m.v, (tick - island.tick) / TPS) } };
    };
    if (id === null) {
      const { bodyId } = island;
      const r = this.host.frames.orientAt(bodyId, island.tick / TPS);
      return borne({ kind: 'body', body: bodyId }, { o: v3.zero(), r, v: v3.zero(), w: quat.rotateInv(r, this.host.u.system.spin(bodyId)) });
    }
    const bearer = island.member(id)!.vessel;
    const part = bearer.parts[0]!;
    const at = island.stateOf(id)!;
    const arm = quat.rotate(bearer.q, part.pos);
    const turns = quat.rotate(bearer.q, bearer.w);
    const r = quat.normalize(quat.mul(bearer.q, part.rot));
    return borne({ kind: 'part', craft: bearer.crafts[part.craft]!.craftId, part: part.instanceId }, { o: v3.add(at.r, arm), r, v: v3.add(at.v, v3.cross(turns, arm)), w: quat.rotateInv(r, turns) });
  }

  /** Where the moving pieces of something stand now, as others are told it; null: it has none, or nobody knows. */
  piecesOf(id: string, tick: number): Uint8Array | null {
    let now = this.pieces.get(id);
    if (now === undefined) this.pieces.set(id, (now = this.structures.pieces(id, tick)));
    return now;
  }

  /** The same of what rests, for whoever tells it. How something put away is built may not have been looked at yet, and that is work: ask when its turn comes, and not before. */
  piecesAtRest(thing: Resting, tick: number): Uint8Array | null {
    if (thing.pieces === undefined) thing.pieces = this.piecesOf(thing.id, tick);
    return thing.pieces;
  }

  private moves(vessel: Vessel | Still, s: { r: Vec3; v: Vec3; q: Quat }, islandId: string | null, island: number, origin: NearOrigin | null, piloted: boolean, on: Moving['on'], radius = structureOf(vessel as Vessel).boundingRadius): Moving {
    return { id: vessel.id, what: 'vessel', motion: 'arc', radius, piloted, islandId, stamp: 0, r: s.r, v: s.v, q: s.q, island, origin, vessel, on };
  }

  private radiusOf(id: string): number {
    return this.host.u.vessels.get(id)?.radius ?? 1;
  }

  /** What stands outside every island by its row; looked at now and then. */
  private stood(key: string, id: string, clockId: string, bodyId: BodyId): Resting | null {
    const { host } = this;
    const known = this.rested.get(key)?.get(id);
    if (known && this.pass !== null && host.u.up - known.lookedMs < LOOK_MS) return known.thing;
    const o = host.outside(id);
    if (!o || o.clockId !== clockId || o.bodyId !== bodyId || !o.still || o.still.orbit !== null) return null;
    return this.stands(key, id, { on: null, p: o.still.p, q: o.still.q }, o.still.p, this.tickOf(clockId), this.radiusOf(id), host.u.pilotsAboard(id).length > 0, null, true);
  }

  private stands(key: string, id: string, { on, p, q }: { on: FrameRef | null; p: Vec3; q: Quat }, at: Vec3, tick: number, radius: number, piloted: boolean, islandId: string | null, away = false): Resting {
    let there = this.rested.get(key);
    if (!there) this.rested.set(key, (there = new Map()));
    const now = this.host.u.up;
    const known = there.get(id);
    const was = known?.thing;
    const looks = !(away && was?.pieces === undefined) && (known === undefined || this.pass === null || now - known.piecesMs >= (known.stirs ? STIR_MS : LOOK_MS));
    const pieces = looks ? this.piecesOf(id, tick) : was?.pieces;
    const same = was !== undefined && samePieces(was.pieces, pieces);
    const stirs = looks ? was !== undefined && !same : (known?.stirs ?? false);
    const piecesMs = looks ? now : (known?.piecesMs ?? -Infinity);
    if (known && was && same && (on === null ? was.on === null : was.on !== null && sameFrame(was.on, on)) && v3.dist(was.p, p) <= MOVED_M && quat.angleBetween(was.q, q) <= TURNED) {
      Object.assign(known, { lookedMs: now, piecesMs, stirs });
      was.pieces = pieces;
      was.radius = radius;
      was.piloted = piloted;
      was.islandId = islandId;
      was.at = at;
      return was;
    }
    const thing: Resting = { id, what: 'vessel', motion: 'resting', radius, piloted, islandId, stamp: ++this.stamps, on, p: { ...p }, q: { ...q }, at, pieces };
    there.set(id, { thing, lookedMs: now, piecesMs, stirs });
    return thing;
  }
}
