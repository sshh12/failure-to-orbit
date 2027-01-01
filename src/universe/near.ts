/**
 * THE NEAR TIER OF ONE SESSION: what is said of everything that is about the place it looks at and not in the island it is sent.
 *
 *   nearSet   once: what came near and what it is, where it stands if it rests, that it left;
 *   near      again and again: what moves, what matters most first, as far as the session's share of the line goes.
 *
 * WHAT RESTS IS NEVER SAMPLED: it is told once as a place on its body, or on the ship it lies on, and again only when it rests in another
 * place. What moves on something is told in the frame of that, be it a deck or the ground: so it stays on it, however late it is heard of.
 * Of the pieces that move on a vessel (src/sim/modules/told.ts) the same holds: they are told when they move, and while the vessel does all
 * of them again now and then, for a sample may never arrive.
 */
import type { NearOriginMessage, UniverseRules } from '@/core/contracts/net';
import type { FrameRef } from '@/core/contracts/frames';
import type { PersonDoc } from '@/core/contracts/person';
import { craftOfView, type View } from '@/core/contracts/view';
import type { FramesMessage, NearArc, NearMessage, NearSample, NearSetMessage, NearSupported } from '@/core/contracts/wire';
import { conicApsides } from '@/core/math/conic';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { sayPieces } from '@/sim/modules/told';
import { makeOrbit, propagate } from '@/sim/orbit';
import type { Vessel } from '@/sim/vessel';
import type { FrameTable } from './frameTable';
import type { Still, UniverseHost } from './host';
import type { Card, Interests, Moving, NearOrigin, Resting } from './interest';
import { personId } from './persons';
import { TPS } from './records';

/** The wire's near-tier attitude (`toAttitude15` of src/net: the index of the largest component and the three others on its grid). */
export type NearAttitude = (q: Quat) => [0 | 1 | 2 | 3, number, number, number];
/** The wire's grid of an acceleration felt, m/s^2, or of a turning rate, rad/s (`toByte` of src/net with the greatest it carries). */
export type NearByte = (a: number) => number;

/** What the tier is asked with: the wire's grids. The distances are the rules' unless a session has others. */
export interface NearOptions {
  /** What is within this distance of the place looked at is in the tier, m. Absent: `limits.nearReach`. */
  reach?: number;
  /** Within this distance a vessel is in the `near` band (fine grid); beyond it in the `far` band (coarse grid), m. Absent: `limits.nearBand`. */
  nearBand?: number;
  /** False: the slow turn is not due. With it goes the far band, and what is said once of what rests or left. */
  far?: boolean;
  /** Bytes a second the session is sent in all, of which the tier takes its share. Absent: no bound. */
  budget?: number;
  /** Up-time of the pass, ms: what is gathered is shared by everybody who asks with the same. Absent: gathered for this call. */
  pass?: number;
  attitude: NearAttitude;
  felt: NearByte;
  turn: NearByte;
}

/** The near tier of one session at one time, to be sent in this order; null is nothing to say. */
export interface NearTier {
  /** The numbers of frames that `set` states places by. */
  frames: FramesMessage | null;
  set: NearSetMessage | null;
  origins: NearOriginMessage[];
  near: NearMessage | null;
  far: NearMessage | null;
}

/** Where somebody looks from. */
export interface Eye {
  clockId: string;
  bodyId: string;
  tick: number;
  r: Vec3;
  v: Vec3;
  /** What it follows wherever it is about the body. */
  followed: ReadonlySet<string>;
}

/** Whoever's ship ended sees what is about the place for so long, ms, unless they go sooner: a page in its menu says nothing of having gone. */
const STAYS_MS = 300_000;
/** The share of a session's bytes the tier may take. */
const SHARE = 0.3;
/** A turn may spend what this long has saved, s. */
const SAVED_S = 1;
/** About what each takes on the line, bytes: a sample without its numbers, what a vessel is with the handles of its names, a place, a message. */
const SAMPLE_BYTES = 14;
const CAME_BYTES = 60;
const REST_BYTES = 20;
const ON_BYTES = 34;
const MESSAGE_BYTES = 14;
/** Nothing within reach waits longer than this for its turn, s, while the line has room at all. */
const LONGEST_S = 4;
/** Whatever had to wait for room is not sampled again sooner than this, s, by the turns that catch up. */
const CAUGHT_UP_S = 0.4;
/** As many of what rests are tried again by a turn that catches up. */
const CATCH_UP = 64;
/** What crosses the view at this rate matters twice as much as what stands in it, rad/s. */
const CROSSING = 0.05;
const FOLLOWED = 8;
const OWN = 4;
const PILOTED = 2;
/** A town is told of this far off, m, and that it is gone from sight that much farther out, or whoever goes along the edge is told again and again. */
const TOWN_REACH = 40_000;
const TOWN_KEPT = 50_000;
/** No more towns than a small device has room for. The nearest; one that was told of stays until another is nearer by more than this share. */
const TOWNS = 8;
const TOWN_STAYS = 0.8;
/** A place on a body is told within this of its anchor on any axis, m: the wire's grid ends at 8.3 km. */
const ANCHOR_REACH = 8000;

/** Units per metre of the near tier's fine and coarse grids (1 mm and 1 m; the wire's `NEAR_FINE`, `NEAR_COARSE`). */
const NEAR_FINE_GRID = 1000;
const NEAR_COARSE_GRID = 1;
/** A pose on something is in short numbers: m from its frame's origin or anchor, and m/s. What is beyond them is told as if it flew. */
const ON_REACH = 8388;
const ON_SPEED = 327;
/** Of the moving pieces in a sample, and when whatever moves is told all of them again, ms. */
const PIECES_BYTES = 64;
const PIECES_MS = 1000;
const THRUST_GRID = 65535;

/** The thrust of each engine that burns, in the order of the parts. */
function thrustOf(vessel: Vessel | Still): number[] {
  const out: number[] = [];
  if (!('parts' in vessel) || !(vessel.thrust > 0)) return out;
  for (const p of vessel.parts) {
    p.modules.forEach((m, i) => {
      const def = p.def.modules[i];
      if (m.type === 'engine' && m.thrust > 0 && def?.type === 'engine') out.push(Math.max(0, Math.min(THRUST_GRID, Math.round((m.thrust / def.thrustVac) * THRUST_GRID))));
    });
  }
  return out;
}

function arcOf(m: Moving, thrust: number[], at: { r: Vec3; v: Vec3 }, coarse: boolean, o: NearOptions): NearArc {
  const grid = coarse ? NEAR_COARSE_GRID : NEAR_FINE_GRID;
  const [attLargest, qa, qb, qc] = o.attitude(m.q);
  const a = 'parts' in m.vessel && m.vessel.thrust > 0 ? quat.rotate(m.q, m.vessel.properAccel) : null;
  return {
    island: m.island,
    // (An integer of the grid, never a negative zero: what the wire's decoder gives back is what was sent.)
    px: Math.round((m.r.x - at.r.x) * grid) + 0,
    py: Math.round((m.r.y - at.r.y) * grid) + 0,
    pz: Math.round((m.r.z - at.r.z) * grid) + 0,
    vx: Math.round((m.v.x - at.v.x) * grid) + 0,
    vy: Math.round((m.v.y - at.v.y) * grid) + 0,
    vz: Math.round((m.v.z - at.v.z) * grid) + 0,
    attLargest,
    qa: qa + 0,
    qb: qb + 0,
    qc: qc + 0,
    ax: a ? o.felt(a.x) + 0 : 0,
    ay: a ? o.felt(a.y) + 0 : 0,
    az: a ? o.felt(a.z) + 0 : 0,
    thrust,
  };
}

/** In the frame `frame`, from whose origin or anchor `p` is; null: it is beyond the numbers of that. */
function supportedOf({ v, q, w }: NonNullable<Moving['on']>['m'], frame: number, p: Vec3, vessel: Moving['vessel'], o: NearOptions): NearSupported | null {
  const reach = (a: Vec3): number => Math.max(Math.abs(a.x), Math.abs(a.y), Math.abs(a.z));
  if (!(reach(p) < ON_REACH && reach(v) < ON_SPEED)) return null;
  const [attLargest, qa, qb, qc] = o.attitude(q);
  const a = 'parts' in vessel ? quat.rotate(q, vessel.properAccel) : v3.zero();
  const on = (x: number, steps: number): number => Math.round(x * steps) + 0;
  return {
    frame, px: on(p.x, 1000), py: on(p.y, 1000), pz: on(p.z, 1000), vx: on(v.x, 100), vy: on(v.y, 100), vz: on(v.z, 100),
    attLargest, qa: qa + 0, qb: qb + 0, qc: qc + 0, tx: o.turn(w.x) + 0, ty: o.turn(w.y) + 0, tz: o.turn(w.z) + 0, ax: o.felt(a.x) + 0, ay: o.felt(a.y) + 0, az: o.felt(a.z) + 0,
  };
}

/** Bytes of a whole number as the wire writes one. */
function lengthOf(x: number): number {
  let n = 1;
  for (let left = 2 * Math.abs(x); left >= 128; left /= 128) n++;
  return n;
}
const bytesOf = (a: NearArc): number => SAMPLE_BYTES + lengthOf(a.px) + lengthOf(a.py) + lengthOf(a.pz) + lengthOf(a.vx) + lengthOf(a.vy) + lengthOf(a.vz) + 2 * a.thrust.length;

const flamedOut = (vessel: Vessel | Still): boolean => 'parts' in vessel && vessel.parts.some((p) => p.modules.some((m) => m.type === 'engine' && m.flameout));
const sameOrigin = (a: NearOrigin, b: NearOrigin): boolean => a.bodyId === b.bodyId && a.tick === b.tick && v3.dist(a.r, b.r) === 0 && v3.dist(a.v, b.v) === 0;

/** What a session was told of one thing. */
interface Told {
  card: Card;
  /** `Interest.stamp` of the place it was said to rest at; 0: it was last said to move. */
  stamp: number;
  sampledMs: number;
  /** Where its pieces were said to stand (-1: nothing was said), and when all of them were last. */
  pieces: Int16Array;
  piecesMs: number;
}

/** What the tier keeps for a session. */
export class NearView {
  private view: View = { mode: 'ride' };
  private viewMs = 0;
  /** Where it last looked from as the view went with a craft, its pilot's own or another. */
  private last: Eye | null = null;
  /** Up-time its pilot was last seen aboard. */
  private aboardMs = 0;
  private readonly origins = new Map<number, NearOrigin>();
  private readonly told = new Map<string, Told>();
  /** The towns it was told of. What changes in them it is told as a document. */
  private readonly towns = new Set<string>();
  /** Those near are to be said once more, also the ones it was told of. */
  private townsAnew = false;
  /** Bytes saved, and when it was last counted. */
  private saved = NaN;
  private savedMs = 0;
  /** Everything is to be looked at with the next turn, whether or not a slow one is due. */
  private anew = false;
  /** There is more to say of what the slow turn looks at than was said: the turns before the next one go on with it. */
  private behind = false;
  /** What rests and is still to be said, what matters most first. */
  private waiting: Resting[] = [];

  /** The clock of what it looks at without anybody of its own there; null: of nothing, or it is where its pilot is. */
  viewedClock: string | null = null;

  constructor(
    private readonly host: UniverseHost,
    private readonly interests: Interests,
    private readonly frames: FrameTable,
    private readonly accountId: string,
  ) {}

  /** What it looks at from here on. What is near both views stays as it was told. */
  look(view: View): void {
    // (A camera that moves about a craft says so again and again: also of one that is no more by now.)
    if (craftOfView(view) !== craftOfView(this.view)) this.last = null;
    this.view = view;
    this.viewMs = this.host.u.up;
    this.anew = true;
  }

  /** Whether it looks at anything, or was told of something it does not see any more. */
  get looks(): boolean {
    return this.view.mode !== 'ride' || this.pilotsVessel !== null || this.last !== null || this.told.size > 0 || this.towns.size > 0 || this.onFoot() !== null;
  }

  /** Where it looks from; null: from nowhere. `pass`: as `NearOptions.pass`. */
  place(pass: number | null): Eye | null {
    this.interests.begin(pass);
    return this.eye();
  }

  /** Its client was sent an island and holds nothing of the tier but orbits and numbers. */
  sayAnew(): void {
    this.told.clear();
    this.townsAnew = true;
    this.anew = true;
  }

  /** Its pilot goes: there is nothing they stay to see. */
  leaves(): void {
    this.last = null;
    this.anew = true;
  }

  /** Its client begins anew. */
  clear(): void {
    this.sayAnew();
    this.last = null;
    this.origins.clear();
    this.frames.clear();
  }

  private get pilotsVessel(): string | null {
    return this.host.u.pilots.get(this.accountId)?.vesselId ?? null;
  }

  /** `sent`: the island the session is sent, whose members it holds. */
  take(sent: string | null, o: NearOptions): NearTier {
    this.interests.begin(o.pass ?? null);
    const due = o.far !== false || this.anew;
    const slow = due || this.behind;
    const out: NearTier = { frames: null, set: null, origins: [], near: null, far: null };
    // (A seat was given and its island is still to be sent: nobody looks from there yet.)
    if (this.pilotsVessel !== null && sent === null) return out;
    this.anew = false;
    const eye = this.eye();
    this.viewedClock = this.pilotsVessel === null && eye !== null ? eye.clockId : null;
    const entries: NearSetMessage['entries'] = [];
    const here = new Set<string>();
    if (eye) this.fill(eye, sent, due, slow, o, here, entries, out);
    let tick = eye?.tick ?? 0;
    if (due) {
      if (!eye && this.told.size + this.towns.size > 0) tick = this.interests.tickOf(this.host.u.live.id);
      for (const id of [...this.told.keys()]) {
        if (here.has(id)) continue;
        this.told.delete(id);
        entries.push({ is: 'gone', id });
      }
      this.tellTowns(eye, entries);
    }
    if (entries.length > 0) out.set = { type: 'nearSet', tick, entries };
    out.frames = this.frames.take();
    return out;
  }

  /** The towns and bases about the place it looks from: each once as it stands now, and that it is out of sight. */
  private tellTowns(eye: Eye | null, entries: NearSetMessage['entries']): void {
    const { u, frames } = this.host;
    const about = eye === null || u.towns === null ? [] : this.townsAbout(eye.bodyId, quat.rotateInv(frames.orientAt(eye.bodyId, eye.tick / TPS), eye.r));
    const here = new Set(about);
    for (const id of [...this.towns]) {
      if (here.has(id)) continue;
      this.towns.delete(id);
      entries.push({ is: 'gone', id });
    }
    for (const id of about) {
      if (this.towns.has(id) && !this.townsAnew) continue;
      this.towns.add(id);
      entries.push({ is: 'came', what: 'settlement', id, vehicle: 0, revision: u.towns!.now(id)!.doc.revision, rights: null });
    }
    this.townsAnew = false;
  }

  /** `at`: in the axes of the body. */
  private townsAbout(bodyId: string, at: Vec3): string[] {
    const { resting, towns } = this.host.u;
    const { fixtures } = resting;
    const kept = fixtures.touching(bodyId, at, TOWN_KEPT);
    if (kept.length === 0) return kept;
    const close = new Set(fixtures.touching(bodyId, at, TOWN_REACH));
    const about = kept.filter((id) => close.has(id) || this.towns.has(id));
    if (about.length <= TOWNS) return about;
    const far = new Map(about.map((id) => [id, v3.dist(v3.fromTuple(towns!.now(id)!.doc.modules[0]!.p), at) * (this.towns.has(id) ? TOWN_STAYS : 1)]));
    return about.sort((a, b) => far.get(a)! - far.get(b)!).slice(0, TOWNS);
  }

  private fill(eye: Eye, sent: string | null, due: boolean, slow: boolean, o: NearOptions, here: Set<string>, entries: NearSetMessage['entries'], out: NearTier): void {
    const { host, interests } = this;
    const limits: UniverseRules['limits'] = host.u.rules.limits;
    const reach = o.reach ?? limits.nearReach;
    const nearBand = o.nearBand ?? limits.nearBand;
    const nowMs = o.pass ?? host.u.up;
    let left = this.purse(o.budget, nowMs) - MESSAGE_BYTES;
    const turned = host.frames.orientAt(eye.bodyId, eye.tick / TPS);
    const at = quat.rotateInv(turned, eye.r);
    const drift = v3.sub(quat.rotateInv(turned, eye.v), v3.cross(quat.rotateInv(turned, host.u.system.spin(eye.bodyId)), at));

    interface Turn {
      thing: Moving | Resting;
      told: Told | undefined;
      /** Null: it was told nothing of it yet, and how it is built is looked at when its turn comes. */
      card: Card | null;
      distance: number;
      /** 2: whatever the line has room for; 1: it has waited too long; 0: by its score. */
      first: 0 | 1 | 2;
      score: number;
    }
    const turns: Turn[] = [];
    const orbits = new Set<number>();
    const { things, bearers } = interests.gather(eye.bodyId, eye.clockId);
    const distanceTo = (thing: Moving | Resting): number => (thing.motion === 'arc' ? v3.dist(thing.r, eye.r) : v3.dist(thing.at, at));
    const isSeen = (thing: Moving | Resting, distance: number): boolean => distance <= reach || thing.piloted || eye.followed.has(thing.id);
    // WHAT BEARS SOMETHING THAT IS TOLD IS TOLD WITH IT, however far off and whoever's it is, and as often: the place of that is in its frame.
    const followed = new Set(eye.followed);
    const bears = new Set<string>();
    if (bearers.size > 0) {
      for (const thing of things) {
        if (!bearers.has(thing.id) || !isSeen(thing, distanceTo(thing))) continue;
        const along = eye.followed.has(thing.id) ? followed : bears;
        for (let id = bearers.get(thing.id); id !== undefined && !along.has(id); id = bearers.get(id)) along.add(id);
      }
    }
    const consider = (thing: Moving | Resting): void => {
      if (thing.islandId !== null && thing.islandId === sent) return;
      const moves = thing.motion === 'arc';
      const distance = distanceTo(thing);
      const isFollowed = followed.has(thing.id);
      if (!isSeen(thing, distance) && !isFollowed && !bears.has(thing.id)) return;
      if (here.has(thing.id)) return;
      // (Whoever drifts out into the other band has not left.)
      here.add(thing.id);
      if (moves) orbits.add(thing.island);
      const told = this.told.get(thing.id);
      const card = told ? interests.cardOf(thing) : null;
      const since = told && told.sampledMs >= 0 ? (nowMs - told.sampledMs) / 1000 : LONGEST_S;
      if (!moves) {
        if (told?.stamp === thing.stamp && told.card === card) return;
      } else if (distance > nearBand || (!('parts' in thing.vessel) && !isFollowed)) {
        // (What is far off, and what its last sample still says the way of.)
        if (!slow || (!due && since < CAUGHT_UP_S)) return;
      }
      const d = Math.max(1, distance - thing.radius);
      const closing = moves ? v3.dist(thing.v, eye.v) : v3.len(drift);
      const relation = isFollowed ? FOLLOWED : interests.owns(this.accountId, thing.id) ? OWN : thing.piloted ? PILOTED : 1;
      const score = Math.max(1e-5, Math.min(1, thing.radius / d)) * (1 + Math.min(4, closing / d / CROSSING)) * relation * since;
      turns.push({ thing, told, card, distance, first: isFollowed ? 2 : since >= LONGEST_S ? 1 : 0, score });
    };
    for (const thing of things) consider(thing);
    const coasting = (within: number, followed: readonly string[]): void => {
      for (const s of host.stillNear({ clockId: eye.clockId, bodyId: eye.bodyId, at: eye.r, tick: eye.tick, reach: within, resting: false, followed })) if (s.coasts) consider(interests.coasting(eye.clockId, s));
    };
    if (slow) {
      // (A vessel with a pilot is seen wherever it is about the body: it may rest or coast outside every island too.)
      const also = [...eye.followed, ...(host.u.clocks.get(eye.clockId)?.vessels ?? [])];
      coasting(reach, also);
      for (const thing of due ? interests.parked(eye.bodyId, eye.clockId, at, reach, also) : this.waiting.slice(0, CATCH_UP)) consider(thing);
    } else {
      // (What coasts is where its last sample says it will be: the slow turn is often enough for all but what is followed.)
      const missing = [...eye.followed].filter((id) => !here.has(id));
      if (missing.length > 0) coasting(0, missing);
    }
    turns.sort((a, b) => b.first - a.first || b.score - a.score);

    const near: NearSample[] = [];
    const far: NearSample[] = [];
    /** The reference orbits this turn is told against, where each is at its tick: most of a crowd shares one. */
    const used = new Map<number, { r: Vec3; v: Vec3 }>();
    let waits = false;
    for (const { thing, told, card: known, distance, first } of turns) {
      if (first < 2 && left <= 0) {
        waits = true;
        break;
      }
      const place = thing.motion === 'arc' ? null : this.placeOn(eye, thing.on, thing.p);
      if (thing.motion === 'resting' && place === null) {
        waits = true;
        continue;
      }
      const card = known ?? interests.cardOf(thing);
      const t: Told = told ?? { card, stamp: 0, sampledMs: -1, pieces: new Int16Array(0), piecesMs: -Infinity };
      if (told?.card !== card) {
        // (It may be built otherwise, and its pieces are others.)
        t.piecesMs = -Infinity;
        entries.push(card);
        left -= CAME_BYTES;
      }
      t.card = card;
      this.told.set(thing.id, t);
      if (thing.motion === 'resting') {
        t.stamp = thing.stamp;
        const pieces = interests.piecesAtRest(thing, eye.tick);
        entries.push({ is: 'rest', id: thing.id, frame: place!.frame, p: place!.p, q: thing.q, channels: pieces && sayPieces(pieces, new Int16Array(pieces.length).fill(-1), Infinity) });
        t.piecesMs = -Infinity;
        left -= REST_BYTES + (pieces?.length ?? 0);
        continue;
      }
      t.stamp = 0;
      t.sampledMs = nowMs;
      const coarse = distance > nearBand;
      const thrust = thrustOf(thing.vessel);
      const channels = this.piecesFor(t, interests.piecesOf(thing.id, eye.tick), nowMs);
      left -= channels?.length ?? 0;
      const about = { id: thing.id, flameout: flamedOut(thing.vessel), piloted: thing.piloted, channels };
      const supported = thing.on !== null && thrust.length === 0 ? this.supported(eye, thing.on, thing.vessel, o) : null;
      if (supported !== null) {
        left -= ON_BYTES;
        (coarse ? far : near).push({ ...about, arc: null, supported });
        continue;
      }
      const from = used.get(thing.island) ?? this.origin(thing, eye, reach, out.origins);
      used.set(thing.island, from);
      const arc = arcOf(thing, thrust, from, coarse, o);
      left -= bytesOf(arc);
      (coarse ? far : near).push({ ...about, arc, supported: null });
    }
    if (due) this.waiting = waits ? turns.flatMap(({ thing }) => (thing.motion === 'resting' && this.told.get(thing.id)?.stamp !== thing.stamp ? [thing] : [])) : [];
    else if (slow) this.waiting = this.waiting.filter((thing) => this.told.get(thing.id)?.stamp !== thing.stamp);
    if (slow) this.behind = waits || this.waiting.length > 0;
    if (o.budget !== undefined) this.saved = near.length + far.length + entries.length > 0 ? left : left + MESSAGE_BYTES;
    // (Which orbits are still used is known when both bands were looked at.)
    if (due) for (const island of [...this.origins.keys()]) if (!orbits.has(island)) this.origins.delete(island);
    if (near.length > 0) out.near = { type: 'near', band: 'near', tick: eye.tick, vessels: near };
    if (far.length > 0) out.far = { type: 'near', band: 'far', tick: eye.tick, vessels: far };
  }

  /** A place on a part, or on the body: the number of its frame, and where it is from there. Null: there is no number free. */
  private placeOn(eye: Eye, on: FrameRef | null, p: Vec3): { frame: number; p: Vec3 } | null {
    return on === null || on.kind === 'body' ? this.frames.placeOf(eye.bodyId, p, ANCHOR_REACH) : { frame: this.frames.numberOf(on), p };
  }

  private supported(eye: Eye, { ref, m }: NonNullable<Moving['on']>, vessel: Moving['vessel'], o: NearOptions): NearSupported | null {
    const at = this.placeOn(eye, ref, m.p);
    return at && supportedOf(m, at.frame, at.p, vessel, o);
  }

  /** What a sample says of the pieces of a thing. */
  private piecesFor(t: Told, now: Uint8Array | null, nowMs: number): Uint8Array | null {
    if (now === null) return null;
    if (nowMs - t.piecesMs >= PIECES_MS || t.pieces.length !== now.length) {
      t.pieces = new Int16Array(now.length).fill(-1);
      t.piecesMs = nowMs;
    }
    return sayPieces(now, t.pieces, PIECES_BYTES);
  }

  /** Bytes there are for this turn. */
  private purse(budget: number | undefined, nowMs: number): number {
    if (budget === undefined) return Infinity;
    const rate = SHARE * budget;
    this.saved = Number.isFinite(this.saved) ? Math.min(rate * SAVED_S, Math.max(-rate * SAVED_S, this.saved) + (rate * (nowMs - this.savedMs)) / 1000) : rate * SAVED_S;
    this.savedMs = nowMs;
    return this.saved;
  }

  /** Where the orbit is that the samples of an island are counted from: its own, or one through the first vessel sampled of it, made again when that one is far from it. It is said when the session does not hold it. */
  private origin(thing: Moving, eye: Eye, reach: number, say: NearOriginMessage[]): { r: Vec3; v: Vec3 } {
    const held = this.origins.get(thing.island) ?? null;
    let origin = thing.origin ?? held;
    const place = (x: NearOrigin): { r: Vec3; v: Vec3 } => (x.tick === eye.tick ? { r: x.r, v: x.v } : propagate(makeOrbit(x.bodyId, this.host.u.system.body(x.bodyId).mu, x.r, x.v, x.tick / TPS), eye.tick / TPS));
    let at = origin && origin.bodyId === eye.bodyId ? place(origin) : null;
    if (!origin || !at || (thing.origin === null && v3.dist(thing.r, at.r) > reach)) {
      origin = { bodyId: eye.bodyId, tick: eye.tick, r: { ...thing.r }, v: { ...thing.v } };
      at = { r: origin.r, v: origin.v };
    }
    if (!held || !sameOrigin(held, origin)) {
      this.origins.set(thing.island, origin);
      say.push({ type: 'nearOrigin', island: thing.island, bodyId: origin.bodyId, tick: origin.tick, r: { ...origin.r }, v: { ...origin.v } });
    }
    return at;
  }

  /** Somebody who is there sees what surrounds them, whatever they look at beside. */
  private eye(): Eye | null {
    const { host, interests } = this;
    const u = host.u;
    const pilot = u.pilots.get(this.accountId);
    if (pilot?.vesselId != null) {
      const at = interests.whereIs(pilot.vesselId);
      this.aboardMs = u.up;
      const eye = at && { ...at, followed: new Set(pilot.target !== null ? [pilot.target] : []) };
      // (Kept where it was while a craft that is ending is in nobody's hands.)
      this.last = eye ?? this.last;
      return eye;
    }
    const own = this.onFoot();
    if (own !== null) {
      this.last = null;
      return this.standing(own, pilot!.clockId!, pilot!.target);
    }
    const now = this.viewed(this.view);
    const rode = this.view.mode === 'ride';
    if (!rode && craftOfView(this.view) === null) return now;
    // The craft may be no more, broken up or taken away. WHAT WAS ABOUT IT IS STILL THERE TO BE SEEN, from the same place, until
    // whoever looks says from where they do now.
    if (now !== null || this.last === null) return (this.last = now);
    const { clockId } = this.last;
    if (!u.clocks.has(clockId) || (rode && u.up - this.aboardMs > STAYS_MS)) return (this.last = null);
    return this.after(this.last, interests.tickOf(clockId));
  }

  /** Where a craft that is no more leaves whoever looked from it: on along its way when that clears the ground, else over the ground where it was. */
  private after(last: Eye, tick: number): Eye {
    const { bodyId, r, v } = last;
    const { frames, u } = this.host;
    const { mu, radius } = u.system.body(bodyId);
    const way = makeOrbit(bodyId, mu, r, v, last.tick / TPS);
    if (conicApsides(way.conic).rp > radius) return { ...last, tick, ...propagate(way, tick / TPS), followed: new Set() };
    const at = quat.rotate(frames.orientAt(bodyId, tick / TPS), quat.rotateInv(frames.orientAt(bodyId, last.tick / TPS), r));
    return { ...last, tick, r: at, v: v3.cross(u.system.spin(bodyId), at), followed: new Set() };
  }

  /** Somebody of the session's own who is up and about, and in no seat; null: there is nobody. */
  private onFoot(): Pick<PersonDoc, 'id' | 'frame' | 'p' | 'v' | 'tick'> | null {
    const { pilots, persons } = this.host.u;
    const pilot = pilots.get(this.accountId);
    const rec = pilot?.clockId != null && pilot.vesselId === null ? persons.get(personId(this.accountId)) : undefined;
    return rec !== undefined && rec.goneUpMs === null ? rec.doc : null;
  }

  /** Where they are, by what carries them. */
  private standing({ id, frame, p, v, tick: at }: Pick<PersonDoc, 'id' | 'frame' | 'p' | 'v' | 'tick'>, clockId: string, target: string | null): Eye | null {
    const { host, interests } = this;
    const { u } = host;
    const followed = new Set(target !== null ? [target] : []);
    const vesselId = frame.kind === 'part' ? this.carrierOf(frame.craft) : null;
    if (vesselId !== null) {
      const on = interests.whereIs(vesselId);
      return on && { ...on, followed };
    }
    const tick = interests.tickOf(clockId);
    if (frame.kind === 'orbit') return { clockId, bodyId: frame.body, tick, ...propagate(makeOrbit(frame.body, u.system.body(frame.body).mu, p, v, at / TPS), tick / TPS), followed };
    const place = u.present?.whereIs(id);
    if (!place) return null;
    const r = quat.rotate(host.frames.orientAt(place.bodyId, tick / TPS), place.p);
    return { clockId, bodyId: place.bodyId, tick, r, v: v3.cross(u.system.spin(place.bodyId), r), followed };
  }

  private viewed(view: View): Eye | null {
    const { host, interests } = this;
    const u = host.u;
    if (view.mode === 'ride') return null;
    if (view.mode === 'follow') {
      const vesselId = this.carrierOf(view.craft);
      const at = vesselId !== null ? interests.whereIs(vesselId) : null;
      return at && { ...at, followed: new Set([vesselId!]) };
    }
    if (!u.clocks.has(view.clock)) return null;
    const ahead = Math.min(1, Math.max(0, (u.up - this.viewMs) / 1000));
    const p = v3.add(v3.fromTuple(view.pos), v3.scale(v3.fromTuple(view.vel), ahead));
    const v = v3.fromTuple(view.vel);
    const followed: ReadonlySet<string> = new Set();
    if (view.frame.kind === 'part') {
      // (Beside the craft: where on it the part sits moves the middle of the view by no more than the craft is long.)
      const vesselId = this.carrierOf(view.frame.craft);
      const at = vesselId !== null ? interests.whereIs(vesselId) : null;
      return at && at.clockId === view.clock ? { ...at, r: v3.add(at.r, quat.rotate(at.q, p)), v: v3.add(at.v, quat.rotate(at.q, v)), followed } : null;
    }
    const bodyId = view.frame.body;
    const tick = interests.tickOf(view.clock);
    if (view.frame.kind === 'orbit') return { clockId: view.clock, bodyId, tick, r: p, v, followed };
    const turned = host.frames.orientAt(bodyId, tick / TPS);
    const r = quat.rotate(turned, p);
    return { clockId: view.clock, bodyId, tick, r, v: v3.add(v3.cross(u.system.spin(bodyId), r), quat.rotate(turned, v)), followed };
  }

  private carrierOf(craft: string): string | null {
    const c = this.host.u.carriers.of(craft);
    return c?.kind === 'vessel' ? c.vesselId : null;
  }
}
