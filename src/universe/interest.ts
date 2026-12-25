/**
 * WHAT THERE IS TO SEE ABOUT A BODY ON A CLOCK, gathered once for everybody who looks in the same pass: what moves with its state at
 * the clock's tick, what rests as a place on the body that is said once. Whoever looks then only measures and compares.
 */
import type { BodyId } from '@/core/contracts/defs';
import type { NearMotion } from '@/core/contracts/view';
import type { NearSetMessage } from '@/core/contracts/wire';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { accessBits } from '@/core/rights';
import type { FarObject } from '@/sim/island';
import { standsAt } from '@/sim/support/hold';
import { structureOf, type Vessel } from '@/sim/vessel';
import { accessOf } from './access';
import { vesselOfRows } from './core';
import type { Built, Structures } from './documentsOut';
import { farSetNumber, islandNumber } from './frameTable';
import type { Still, UniverseHost } from './host';
import type { DirectoryPort } from './port';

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
}

/** What rests: its place in the frame that turns with the body. */
export interface Resting extends Interest {
  motion: 'resting';
  p: Vec3;
  q: Quat;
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
/** It rests elsewhere when it is further than this from where it was, m, or turned by more than about this, rad. */
const MOVED_M = 0.001;
const TURNED = 1e-4;
/** What nobody asked for so long is forgotten, ms. */
const FORGET_MS = 30_000;

interface Rested {
  thing: Resting;
  lookedMs: number;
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

const rests = (v: Vessel): boolean => standsAt(v) !== null && !(v.thrust > 0);

export class Interests {
  /** The pass the lists are of; what is asked for no pass is made for the one who asks. */
  private pass: number | null = null;
  private readonly ticks = new Map<string, number>();
  private readonly lists = new Map<string, readonly (Moving | Resting)[]>();
  /** By clock and body, by id. */
  private readonly rested = new Map<string, Map<string, Rested>>();
  private readonly cards = new Map<string, Stated>();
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
  gather(bodyId: BodyId, clockId: string): readonly (Moving | Resting)[] {
    const key = `${clockId}|${bodyId}`;
    let list = this.lists.get(key);
    if (list) return list;
    const { host } = this;
    const tick = this.tickOf(clockId);
    const out: (Moving | Resting)[] = [];
    for (const h of host.islands.values()) {
      if (h.clockId !== clockId || h.island.bodyId !== bodyId) continue;
      const ref = h.island.reference;
      const origin = ref ? { bodyId, tick: ref.tick, r: ref.r0, v: ref.v0 } : null;
      for (const m of h.island.members) {
        if (rests(m.vessel)) out.push(this.stands(key, m.vessel.id, m.vessel.hold!.p, m.vessel.hold!.q, structureOf(m.vessel).boundingRadius, m.pilot !== null, h.id));
        else out.push(this.moves(m.vessel, host.memberShownAt(h, m, tick), h.id, islandNumber(h.id), origin, m.pilot !== null));
      }
    }
    const far = host.far(clockId);
    for (const o of far.moving) if (!o.removed && o.bodyId === bodyId) out.push(this.adrift(far, o, tick, clockId, key));
    this.lists.set(key, (list = out));
    return list;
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
    return this.moves(s, s, null, farSetNumber(clockId), null, this.host.u.pilotsAboard(s.id).length > 0, this.radiusOf(s.id));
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
    if (rests(v)) return this.stands(key, v.id, v.hold!.p, v.hold!.q, structureOf(v).boundingRadius, piloted, null);
    return this.moves(v, { ...this.host.farStateAt(far, o, tick), q: v.q }, null, farSetNumber(clockId), null, piloted);
  }

  private moves(vessel: Vessel | Still, s: { r: Vec3; v: Vec3; q: Quat }, islandId: string | null, island: number, origin: NearOrigin | null, piloted: boolean, radius = structureOf(vessel as Vessel).boundingRadius): Moving {
    return { id: vessel.id, what: 'vessel', motion: 'arc', radius, piloted, islandId, stamp: 0, r: s.r, v: s.v, q: s.q, island, origin, vessel };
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
    return this.stands(key, id, o.still.p, o.still.q, this.radiusOf(id), host.u.pilotsAboard(id).length > 0, null);
  }

  private stands(key: string, id: string, p: Vec3, q: Quat, radius: number, piloted: boolean, islandId: string | null): Resting {
    let there = this.rested.get(key);
    if (!there) this.rested.set(key, (there = new Map()));
    const known = there.get(id);
    const was = known?.thing;
    if (known && was && v3.dist(was.p, p) <= MOVED_M && quat.angleBetween(was.q, q) <= TURNED) {
      known.lookedMs = this.host.u.up;
      was.radius = radius;
      was.piloted = piloted;
      was.islandId = islandId;
      return was;
    }
    const thing: Resting = { id, what: 'vessel', motion: 'resting', radius, piloted, islandId, stamp: ++this.stamps, p: { ...p }, q: { ...q } };
    there.set(id, { thing, lookedMs: this.host.u.up });
    return thing;
  }
}
