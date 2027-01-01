/**
 * THE TOWNS AND STATIONS OF THE UNIVERSE, and the only writer of them. What may be done is judged in one place (`decide`), and
 * what was done is one change of one revision: the document, whoever carries the crafts, the islands near it and the store follow
 * together before anybody else is asked, so in every batch a craft is in one place.
 *
 * Three ways lead here. `ask` is what players say, from anywhere: anything it does not know is refused. `order` and `report` are
 * for the server's own code, after it has judged reach, path and rights: nothing that reads a message may call them.
 */
import type { Access, Owned } from '@/core/contracts/assembly';
import type { BodyId, VehicleDef } from '@/core/contracts/defs';
import type { FrameRef } from '@/core/contracts/frames';
import { WORLD_OWNER, type AccountId, type CraftId, type OwnerId, type PartKey, type PersonId, type PrincipalId, type SettlementId } from '@/core/contracts/ids';
import type { PersonDoc, PersonRules } from '@/core/contracts/person';
import type { CraftDoc, SettlementAsk, SettlementChange, SettlementDeed, SettlementDoc, SettlementModule, SettlementOpResult, SettlementReport, SettlementState } from '@/core/contracts/settlement';
import type { TownPlan } from '@/core/contracts/townPlan';
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import type { StoredUniverse } from '@/core/contracts/universe';
import type { DocumentFormat, VesselDoc } from '@/core/contracts/versions';
import { driveRate } from '@/core/form/drive';
import { jointPose } from '@/core/form/pose';
import { zoneAt } from '@/core/form/zones';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { quat, type Quat } from '@/core/math/quat';
import { clamp, RAD } from '@/core/math/scalar';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { mayUse } from '@/core/rights';
import { fixedPosition } from '@/sim/frames/bodyFrames';
import type { ReachInput } from '@/sim/assembly/types';
import { type AdvanceReport, IslandEnv } from '@/sim/island';
import { makeOrbit } from '@/sim/orbit';
import { hipsOver } from '@/sim/person/afloat';
import { vesselOf } from '@/sim/settlement/anchor';
import { bodyOf, overlap, standing, type Makers, type Standing } from '@/sim/settlement/build';
import { applyChange } from '@/sim/settlement/change';
import { craftDocOf } from '@/sim/settlement/craft';
import { makersFor } from '@/sim/settlement/makers';
import { bears, decide, filledByDock, found, mayScrap, placeUnder, SETTLEMENT_RULES, struck, townAt, type Bystander, type Decidable, type Facts, type Flyer, type Someone } from '@/sim/settlement/ops';
import { advanceTo, asFilled, carryOver, jointAt, newState, openness, setDrive, townReach, type Town } from '@/sim/settlement/state';
import { partAt, townFrom } from '@/sim/settlement/town';
import type { SettlementBody } from '@/sim/settlement/types';
import { standsAt } from '@/sim/support/hold';
import { putHeld, type Vessel } from '@/sim/vessel';
import { accessOf, findCraft, ownersBehind, thingOf } from './access';
import { scheduleTick } from './clock';
import type { PersonRec } from './core';
import { readDocument, writeDocument } from './documents';
import type { Document, DocumentSource } from './documentsOut';
import { Exchange, type Inside } from './exchange';
import { startFate } from './fates';
import { FixtureWatch } from './fixtures';
import { uprightFoot } from './footprint';
import type { UniverseHost } from './host';
import { holdingOf, type Away } from './host/documents';
import { capsule, type Settled } from './host/present';
import { islandInput, isDebrisRow, stamp } from './islands';
import { placeRefusal, slotRefusal, slotsUsed } from './keep';
import { isStructure, kindOf } from './kinds';
import { padsOf } from './pads';
import { clockWith } from './persons';
import type { PortVessel } from './port';
import { mayHandle } from './prepared';
import type { Principal } from './principal';
import { TPS, type VesselRec } from './records';
import { keptClear } from './stands';
import { timerKind } from './timers';
import type { Universe } from './universe';

const DAY_MS = 86_400_000;
export const TOWN_RULES = {
  /** What was founded and never built on, and is claimed by nobody, is forgotten, ms of up-time. */
  emptyMs: 30 * DAY_MS,
  /** How far round what is set down others are looked for, m: farther than any slot reaches. */
  round: 40,
  /** Somebody in the way is put no farther off than this, m, and looked for in steps of the second. */
  aside: 60,
  step: 0.5,
  /** A station looks this often at what is docked to it, ms. */
  dockedEveryMs: 1000,
} as const;

// -------------------------------------------------------------------------------------------------- the documents

/** What was made of a thing, made at the first asking and kept as long as the thing is. */
function once<K extends object, T>(kept: WeakMap<K, T>, of: K, make: () => T): T {
  let x = kept.get(of);
  if (x === undefined) kept.set(of, (x = make()));
  return x;
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const lists = (doc: unknown, ...names: string[]): doc is Record<string, unknown> => isRecord(doc) && names.every((n) => Array.isArray(doc[n]) && (doc[n] as unknown[]).every(isRecord));

export const SETTLEMENT_DOCUMENT: DocumentFormat<SettlementDoc> = {
  kind: 'settlement',
  format: 1,
  upgrade: {},
  check: (doc): doc is SettlementDoc => lists(doc, 'modules', 'links', 'claims') && typeof doc['id'] === 'string' && typeof doc['body'] === 'string' && typeof doc['revision'] === 'number' && (doc['site'] === null || isRecord(doc['site'])),
};
type StateDoc = SettlementState & { format: 1 };
export const STATE_DOCUMENT: DocumentFormat<StateDoc> = {
  kind: 'settlementState',
  format: 1,
  upgrade: {},
  check: (doc): doc is StateDoc => lists(doc, 'drives', 'tanks', 'power', 'air', 'held') && typeof doc['seq'] === 'number' && typeof doc['upMs'] === 'number',
};

/**
 * A revision that is past, as what of the next one has to be put back. Kept for as long as a restart might find an island that
 * was told of it: the ground it stood on is that of then.
 */
interface PastDoc {
  format: 1;
  revision: number;
  /** What the document said, less its modules, where it says something else now. */
  was: Partial<Omit<SettlementDoc, 'modules'>>;
  /** Modules that are gone or changed since, and the ids of those that are new. */
  modules: SettlementModule[];
  added: CraftId[];
}
const PAST_DOCUMENT: DocumentFormat<PastDoc> = {
  kind: 'settlement',
  format: 1,
  upgrade: {},
  check: (doc): doc is PastDoc => lists(doc, 'modules') && isRecord(doc['was']) && Array.isArray(doc['added']) && typeof doc['revision'] === 'number',
};
/** The key of a past revision's row. */
const pastKey = (id: SettlementId, revision: number): string => `${id}@${revision}`;

function pastOf(before: SettlementDoc, after: SettlementDoc): PastDoc {
  const had = new Set(before.modules.map((m) => m.craft));
  const same = new Set(after.modules);
  const was = Object.fromEntries(Object.entries(before).filter(([k, v]) => k !== 'modules' && after[k as keyof SettlementDoc] !== v)) as PastDoc['was'];
  return { format: 1, revision: before.revision, was, modules: before.modules.filter((m) => !same.has(m)), added: after.modules.filter((m) => !had.has(m.craft)).map((m) => m.craft) };
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function before(after: SettlementDoc, { was, modules, added }: PastDoc): SettlementDoc {
  const other = new Set([...added, ...modules.map((m) => m.craft)]);
  return { ...after, ...was, modules: [...after.modules.filter((m) => !other.has(m.craft)), ...modules].sort((a, b) => byText(a.craft, b.craft)) };
}

/** Several changes that follow each other as one of the next revision. */
function together(first: SettlementChange, next: SettlementChange): SettlementChange {
  const gone = new Set([...(first.remove ?? []), ...(next.remove ?? [])]);
  const set = [...(first.set ?? []), ...(next.set ?? [])].filter((s) => !gone.has(s.craft));
  const cut = [...(first.cut ?? []), ...(next.cut ?? [])];
  return { settlement: first.settlement, revision: first.revision, ...(gone.size > 0 ? { remove: [...gone] } : {}), ...(set.length > 0 ? { set } : {}), ...(cut.length > 0 ? { cut } : {}) };
}

// ------------------------------------------------------------------------------------------------------ the store

interface Kept {
  doc: SettlementDoc;
  /** What can be used or read in it; null in orbit, where a station is a vessel. */
  state: SettlementState | null;
  /** `doc` made ready for its state; made when it is asked for. */
  town: Town | null;
  /** Past revisions that somebody may still ask for, the latest first, and which islands: until each has a checkpoint after the tick. */
  past: { doc: SettlementDoc; holders: Map<string, number> }[];
}

const FORGET = timerKind('emptyTown', (u, id: string) => u.towns?.forget(id), false);
const no = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

type Strike = Extract<SettlementReport, { report: 'strike' }>;

export class Settlements implements Settled {
  private readonly all = new Map<SettlementId, Kept>();
  /** Documents and states as they are written down and sent: neither is ever written into, and a hundred may ask for one at once. */
  private readonly texts = new WeakMap<SettlementDoc | SettlementState, Document>();
  private readonly make: Makers;
  private host: UniverseHost | null = null;
  private watch: FixtureWatch | null = null;
  /** Blows of this pass, by town, part and zone. */
  private readonly blows = new Map<SettlementId, Map<string, Strike>>();
  /** What people did to doors and lifts since the last pass, judged where they stood. */
  private readonly ordered: NonNullable<AdvanceReport['orders']> = [];
  private dockedAt = -Infinity;
  /** What ships pump out of the tanks of towns and into them. */
  readonly exchange: Exchange;
  /** Told every change of a document, in order. */
  onChange: (change: SettlementChange) => void = () => undefined;
  /** Told that something in a town can be used or read otherwise than it was: a door, a tank, its charge. */
  onState: (id: SettlementId) => void = () => undefined;

  /** `stored`: what the store holds when the universe is made again from it. Made before the host, which asks it for the ground the islands stand on. */
  constructor(
    private readonly u: Universe,
    stored: StoredUniverse | null = null,
    make?: Makers,
  ) {
    this.make = make ?? makersFor(u.defs);
    this.exchange = new Exchange(u, { make: this.make, now: (id) => this.now(id), inside: (id) => this.inside(id), documents: () => this.documents(), keep: (state) => this.keep(state) });
    u.towns = this;
    if (stored) this.load(stored);
  }

  private load(stored: StoredUniverse): void {
    const rows = stored.rows.get('settlement') ?? new Map<string, unknown>();
    const states = stored.rows.get('settlementState') ?? new Map<string, unknown>();
    const unread = (key: string, detail: string): void => this.u.effect({ kind: 'log', what: 'settlement', detail: `${key}: ${detail}` });
    const past = new Map<SettlementId, PastDoc[]>();
    for (const [key, text] of [...rows].sort(([a], [b]) => byText(a, b))) {
      const at = key.lastIndexOf('@');
      if (at < 0) {
        const read = readDocument(SETTLEMENT_DOCUMENT, text as string);
        // (Its row stays as it is: a build that reads it finds the town again.)
        if (!read.ok) unread(key, read.error);
        else this.put(read.doc);
        continue;
      }
      const read = readDocument(PAST_DOCUMENT, text as string);
      const id = key.slice(0, at);
      if (read.ok) past.set(id, [...(past.get(id) ?? []), read.doc]);
      else unread(key, read.error);
    }
    for (const [id, k] of this.all) {
      let doc = k.doc;
      for (const p of (past.get(id) ?? []).sort((a, b) => b.revision - a.revision)) {
        if (p.revision !== doc.revision - 1) break;
        doc = { ...before(doc, p), revision: p.revision };
        k.past.push({ doc, holders: new Map() });
      }
      const text = states.get(id);
      const read = text === undefined ? null : readDocument(STATE_DOCUMENT, text as string);
      if (read?.ok) {
        const { format: _format, ...state } = read.doc;
        k.state = state;
      } else if (read) unread(id, read.error);
    }
  }

  /** The host that has the islands: it is told of every town that comes near one, and asked who stands where. */
  attach(host: UniverseHost): void {
    this.host = host;
    host.settled = this;
    host.rights = (account, craft, act) => this.allows(account, craft, act);
    const watch = new FixtureWatch(this.u, host, this);
    this.watch = watch;
    watch.begin([...this.all.keys()]);
    this.exchange.attach(host);
    for (const k of this.all.values()) for (const p of k.past) for (const h of host.islands.values()) p.holders.set(h.id, h.checkpointTick);
    host.taps.push({
      ordered: (orders) => void this.ordered.push(...orders),
      islandOpened: (id) => {
        const h = host.islands.get(id);
        if (h) watch.look(h);
      },
      islandClosed: (id) => watch.closed(id),
      advanced: (id, report, rails) => {
        for (const { settlement, ...blow } of report.strikes ?? []) this.report(settlement, blow);
        // (A run that nobody watches falls kilometres in one pass: it is told of the town under it on the way.)
        const h = host.islands.get(id);
        if (h && (rails || h.island.tick % CONTROL_TICK_STEPS === 0) && watch.look(h)) host.settle();
      },
    });
  }

  // ------------------------------------------------------------------------------------------------ reading

  get count(): number {
    return this.all.size;
  }

  now(id: SettlementId): { doc: SettlementDoc; state: SettlementState | null } | null {
    return this.all.get(id) ?? null;
  }

  /** A town with everything that was due in it by now, and what reads its state. Null: there is no such town, or it is a station, which is a vessel. */
  inside(id: SettlementId): Inside | null {
    const k = this.all.get(id);
    if (!k || k.state === null) return null;
    const town = this.townOf(k);
    return { doc: k.doc, town, state: advanceTo(town, k.state, this.u.up) };
  }

  documents(): SettlementDoc[] {
    return [...this.all.values()].map((k) => k.doc);
  }

  /** What there is to stand on of a town, as an island was told of it (`IslandDeps.settlements`). */
  readonly body = (id: SettlementId, revision: number): SettlementBody | null => {
    const k = this.all.get(id);
    const doc = k?.doc.revision === revision ? k.doc : k?.past.find((p) => p.doc.revision === revision)?.doc;
    return doc ? bodyOf(doc, this.make) : null;
  };

  /** For whoever asks for a document by its id. */
  readonly sources: Record<'settlement' | 'settlementState', DocumentSource> = {
    settlement: (id) => {
      const k = this.all.get(id);
      return k ? this.asText(k.doc) : null;
    },
    settlementState: (id) => {
      const state = this.all.get(id)?.state;
      return state ? this.stateAsText(state) : null;
    },
  };

  private asText(doc: SettlementDoc): Document {
    return once(this.texts, doc, () => ({ revision: doc.revision, text: writeDocument(SETTLEMENT_DOCUMENT, doc) }));
  }

  private stateAsText(state: SettlementState): Document {
    return once(this.texts, state, () => ({ revision: state.seq, text: writeDocument(STATE_DOCUMENT, { format: 1, ...state }) }));
  }

  /** Modules on an account's quota: whoever placed one has it there, whoever owns it now. */
  placedBy(account: AccountId): number {
    let n = 0;
    for (const { doc } of this.all.values()) for (const m of doc.modules) if (m.placedBy === account) n++;
    return n;
  }

  // ------------------------------------------------------------------------------------------------ writing

  private put(doc: SettlementDoc): Kept {
    const k: Kept = { doc, state: null, town: null, past: [] };
    this.all.set(doc.id, k);
    for (const m of doc.modules) this.u.carriers.move(m.craft, null, { kind: 'settlement', settlement: doc.id });
    this.place(doc);
    return k;
  }

  /** Where it is found by whoever looks round a place; an empty one has nothing to be near to. */
  private place(doc: SettlementDoc): void {
    if (doc.modules.length === 0) return this.u.resting.unfix(doc.id);
    const { centre, radius } = bodyOf(doc, this.make);
    this.u.resting.fix(doc.id, doc.body, centre, radius);
  }

  private open(doc: SettlementDoc): Kept {
    const k = this.put(doc);
    if (doc.site !== null) k.state = newState(this.townOf(k), doc.id, this.u.up);
    this.write(k);
    this.keepOrForget(doc);
    return k;
  }

  private write({ doc, state }: Kept): void {
    this.u.write({ kind: 'row', table: 'settlement', key: doc.id, row: this.asText(doc).text });
    this.writeState(state);
  }

  private keep(state: SettlementState): void {
    this.all.get(state.id)!.state = state;
    this.writeState(state);
  }

  private writeState(state: SettlementState | null): void {
    if (!state) return;
    this.u.write({ kind: 'row', table: 'settlementState', key: state.id, row: this.stateAsText(state).text });
    this.onState(state.id);
  }

  /** What was decided has happened. */
  private commit(k: Kept, change: SettlementChange): SettlementOpResult {
    const { u } = this;
    const was = k.doc;
    const town = k.state === null ? null : this.townOf(k);
    const doc = applyChange(was, change);
    const holders = this.watch?.holders(doc.id) ?? new Map<string, number>();
    if (holders.size > 0) {
      const past = pastOf(was, doc);
      k.past.unshift({ doc: was, holders });
      u.write({ kind: 'row', table: 'settlement', key: pastKey(doc.id, was.revision), row: writeDocument(PAST_DOCUMENT, past) });
    } else this.letGo(k, 0);
    const left = this.leftBehind(was, doc, change);
    k.doc = doc;
    const settlement = { kind: 'settlement', settlement: doc.id } as const;
    const has = new Set(doc.modules.map((m) => m.craft));
    const had = new Set(was.modules.map((m) => m.craft));
    for (const craft of had) if (!has.has(craft)) u.carriers.move(craft, settlement, null);
    for (const craft of has) if (!had.has(craft)) u.carriers.move(craft, null, settlement);
    if (doc.modules !== was.modules || doc.links !== was.links) {
      this.place(doc);
      k.town = null;
      if (town !== null) k.state = carryOver(town, k.state!, this.townOf(k), u.up);
    }
    this.write(k);
    this.keepOrForget(doc);
    this.onChange(change);
    for (const [id, p] of left) this.move(id, u.persons.get(id)!, this.onGround(doc.body, p, v3.len(p)), { kind: 'body', body: doc.body });
    if (doc.site !== null && losesSolids(change)) this.letFall(was, doc);
    return this.done(k);
  }

  /** Whoever is in what goes, on whatever clock, and where: its axes go with it. */
  private leftBehind(was: SettlementDoc, doc: SettlementDoc, change: SettlementChange): [PersonId, Vec3][] {
    if (!losesSolids(change)) return [];
    const there = new Set(doc.modules.map((m) => m.craft));
    const goes = (key: PartKey): boolean => was.modules.some((m) => m.craft === key.craft) && (!there.has(key.craft) || (change.set ?? []).some((s) => s.gone === true && s.craft === key.craft && s.part === key.part));
    return [...this.u.persons].sort(([a], [b]) => byText(a, b)).flatMap(([id, { doc: person }]): [PersonId, Vec3][] => {
      const at = person.frame.kind === 'part' && goes(person.frame) ? this.u.present?.whereIs(id) : null;
      return at ? [[id, at.p]] : [];
    });
  }

  /**
   * What is parked on something that goes comes down, on the clock it is parked on. An island wakes its own; a craft that nobody is
   * near is in none, and would hang there until its owner comes back.
   */
  private letFall(was: SettlementDoc, doc: SettlementDoc): void {
    const { u } = this;
    const same = new Set(doc.modules);
    for (const m of was.modules) {
      if (same.has(m)) continue;
      for (const v of this.standsOn(doc.body, m)) {
        const rec = u.vessels.get(v.id)!;
        if (rec.status !== 'passive' || !rec.landed || this.under(doc.body, v) !== null) continue;
        const { x, y, z, vx, vy, vz } = rec;
        const foot = rec.foot ?? { reach: uprightFoot(2 * rec.radius), on: [], by: [] };
        // (Named among what bears it and nowhere to be found: so it hangs, and wakes in the next island that has it.)
        u.setState(rec, rec.headTick, rec.bodyId, true, { x, y, z }, { x: vx, y: vy, z: vz }, { ...foot, on: [...foot.on, m.craft].sort() });
        u.writeRow(rec);
        // (Wreckage, and what somebody holds where it is, waits for that island.)
        if (isDebrisRow(u, rec) || u.pilotsAboard(rec.id, true).length > 0) continue;
        const live = u.liveTick();
        startFate(u, rec, rec.headTick <= live ? u.live : null, Math.max(rec.headTick, live));
      }
    }
  }

  /** The vessels of any clock that a module bears. */
  private standsOn(body: BodyId, m: SettlementModule): ReturnType<UniverseHost['everywhereIn']>['vessels'] {
    const at: Placed = { p: v3.fromTuple(m.p), q: quat.fromTuple(m.q), solid: standing(m, this.make) };
    return this.host!.everywhereIn(body, at.p, reachOf(at.solid.box)).vessels.filter((v) => carries(at, v));
  }

  private done({ doc, state }: Kept): SettlementOpResult {
    return { ok: true, settlement: doc.id, revision: doc.revision, seq: state?.seq ?? 0 };
  }

  /** Past revisions from the `from`th on that nobody will ask for any more. */
  private letGo(k: Kept, from: number): void {
    for (const p of k.past.splice(from)) this.u.write({ kind: 'row', table: 'settlement', key: pastKey(k.doc.id, p.doc.revision), row: null });
  }

  /** An empty place on a plan is nobody's for ever. */
  private keepOrForget(doc: SettlementDoc): void {
    const key = `emptyTown/${doc.id}`;
    if (!isEmpty(doc)) return this.u.disarm(key);
    this.u.arm(key, Math.max(this.u.up, ...doc.claims.map((c) => c.untilUpMs)) + TOWN_RULES.emptyMs, FORGET, doc.id);
  }

  /** It was founded and never built on. */
  forget(id: SettlementId): void {
    const k = this.all.get(id);
    if (!k || !isEmpty(k.doc)) return;
    this.letGo(k, 0);
    this.all.delete(id);
    this.u.resting.unfix(id);
    this.u.write({ kind: 'row', table: 'settlement', key: id, row: null });
    this.u.write({ kind: 'row', table: 'settlementState', key: id, row: null });
  }

  /** Once in every pass of the islands, after it: what they did to the towns, and what has come near since. */
  pass(): void {
    const { u, host } = this;
    if (host === null || (this.all.size === 0 && this.blows.size === 0)) return;
    this.takeBlows();
    for (const { settlement, deed } of this.ordered.splice(0)) {
      const k = this.all.get(settlement);
      if (k && deed.op === 'drive') this.drive(k, deed);
    }
    this.exchange.pass();
    if (u.up - this.dockedAt >= TOWN_RULES.dockedEveryMs) {
      this.dockedAt = u.up;
      for (const k of this.all.values()) if (k.doc.site === null) this.lookAtDocks(k);
    }
    // (Once, when all of it is done: an island is told what there is now, not every step on the way.)
    this.watch!.pass();
    for (const k of this.all.values()) {
      // (The oldest first: one is read by way of all that came after it.)
      let from = k.past.length;
      while (from > 0 && !this.askedFor(k.past[from - 1]!)) from--;
      if (from < k.past.length) this.letGo(k, from);
    }
    host.settle();
  }

  private askedFor({ doc, holders }: Kept['past'][number]): boolean {
    for (const [id, tick] of holders) {
      const h = this.host!.islands.get(id);
      if (!h || (h.checkpointTick > tick && h.island.fixtures.every((f) => f.id !== doc.id || f.revision !== doc.revision))) holders.delete(id);
    }
    return holders.size > 0;
  }

  // ------------------------------------------------------------------------------------- what players ask for

  /** `by`: whoever acts, as the server knows them. `id`: the town that is meant; null where the ask itself says. */
  ask(by: PrincipalId, id: SettlementId | null, op: SettlementAsk): SettlementOpResult {
    const who = this.u.pilots.get(by);
    if (!who) return no('Come in first');
    const answer = this.judge(who, id, op);
    if (answer.ok) this.watch!.pass();
    this.host!.settle();
    return answer;
  }

  private judge(who: Principal, id: SettlementId | null, op: SettlementAsk): SettlementOpResult {
    if (op.op === 'found') return this.found(who, op);
    if (op.op === 'anchor') return this.anchor(who, op.settlement ?? id, op);
    const k = id === null ? null : this.all.get(id);
    if (k === null) return no('Say which town or station');
    if (k === undefined) return no('There is no such town or station');
    switch (op.op) {
      case 'join':
      case 'part':
      case 'edit':
      case 'claimSlot':
        return this.take(k, op, this.facts(who, k.doc, k));
      case 'lift':
        return this.lift(who, k, op);
      case 'fill':
        return this.fill(who, k, op);
      default:
        return no('The game cannot do that yet');
    }
  }

  private take(k: Kept, op: Decidable, facts: Facts): SettlementOpResult {
    const said = decide(k.doc, op, facts);
    return typeof said === 'string' ? no(said) : this.commit(k, said);
  }

  /** (What was founded for a crew counts for each of them, or a crew of one keeps strangers off without end.) */
  private found(who: Principal, op: Extract<SettlementAsk, { op: 'found' }>): SettlementOpResult {
    const doc = this.founded(who, op, this.room(who.accountId) - this.documents().filter((d) => isEmpty(d) && d.owner !== null && (d.owner === who.accountId || this.u.crews.role(d.owner, who.accountId) !== null)).length);
    return typeof doc === 'string' ? no(doc) : this.done(this.open(doc));
  }

  private founded(who: Principal, op: Extract<SettlementAsk, { op: 'found' }>, room: number): SettlementDoc | string {
    const { u } = this;
    const ground = { solid: (body: BodyId) => Object.hasOwn(u.defs.bodies, body) && u.defs.bodies[body]!.surface !== 'none', radius: (body: BodyId) => u.system.body(body).radius };
    // (Its number is taken only once it stands.)
    const doc = found(op, '', this.documents(), ground, { account: who.accountId, crews: u.crews, plan: this.planOf(op.plan), nameOf: this.nameOf, room });
    return typeof doc === 'string' ? doc : { ...doc, id: `settlement-${u.nextNumber()}` };
  }

  private anchor(who: Principal, id: SettlementId | null, op: Extract<SettlementAsk, { op: 'anchor' }>): SettlementOpResult {
    const { u } = this;
    const host = this.host!;
    const rec = u.vessels.get(op.vesselId);
    const held = rec && rec.status !== 'tombstone' ? host.vesselOf(rec.id) : null;
    if (!rec || !held) return no('It is not there any more');
    const { vessel } = held;
    const stood = standsAt(vessel);
    if (stood === null || !rec.landed) return no('It is still moving');
    const at = stood.p;
    // (A vessel in the way of a launch is towed off; a town cannot be.)
    if (this.byPad(rec.bodyId, at, rec.radius)) return no('Too near a launch pad: whatever stands here is in the way of every launch');
    const clear = keptClear(u, rec.bodyId, at, rec.radius);
    if (clear !== null) return no(clear);
    const stands = this.standsWith(rec);
    if (stands !== null) return no(stands);

    let k = id === null ? undefined : this.all.get(id);
    if (id !== null && k === undefined) return no('There is no such town or station');
    if (id === null) {
      const near = townAt(at, rec.bodyId, this.documents(), u.system.body(rec.bodyId).radius);
      k = near ? this.all.get(near.id) : undefined;
    }
    const own = vessel.crafts.filter((_, i) => this.counts(rec, i, who.accountId)).length;
    const room = this.room(who.accountId) + own;
    let doc = k?.doc;
    if (doc === undefined) {
      const mine = rec.crafts[0]!.ownerId;
      const owner = mine !== null && u.crews.role(mine, who.accountId) !== null ? mine : who.accountId;
      const said = this.founded(who, { op: 'found', plan: null, at: { body: rec.bodyId, ...placeUnder(at, stood.q) }, name: op.name ?? rec.crafts[0]!.name, owner }, room);
      if (typeof said === 'string') return no(said);
      doc = said;
    }
    const { vessels } = host.everywhereIn(rec.bodyId, at, rec.radius + TOWN_RULES.round);
    const bystanders = this.bystanders(who, vessels.filter((v) => v.id !== rec.id));
    const self = vessels.find((v) => v.id === rec.id);
    const facts: Facts = { ...this.facts(who, doc, k ?? null), room, bystanders };
    const documentOf = (v: Vessel, i: number): CraftDoc => craftDocOf(u.defs, v, i, holdingOf(rec.crafts.find((c) => c.craftId === v.crafts[i]!.craftId)!));
    const what = { vessel, documentOf, ahead: this.aheadOf(rec), body: rec.bodyId, on: self ? this.under(rec.bodyId, self) : null, held: null, pumping: vessel.flows.some((f) => f.rate > 0) };
    const said = decide(doc, { op: 'anchor', vesselId: rec.id, settlement: doc.id, slot: op.slot, ...(op.name !== undefined ? { name: op.name } : {}), what }, facts);
    if (typeof said === 'string') return no(said);

    u.remove(rec.id, 'anchored', true);
    k ??= this.open(doc);
    const answer = this.commit(k, said);
    this.clear(k.doc, new Set((said.add ?? []).map((m) => m.craft)));
    return answer;
  }

  private bystanders(who: Principal, vessels: ReturnType<UniverseHost['everywhereIn']>['vessels']): Bystander[] {
    const seat = this.u.pilots.get(who.principal)?.vesselId;
    return vessels.map(({ id, p, q, solid, ahead }) => ({ name: this.shipName(id, who.accountId), p, q, solid, ahead, own: id === seat }));
  }

  private byPad(body: BodyId, at: Vec3, radius: number): boolean {
    const high = v3.len(at);
    return [...padsOf(this.u).values()].some((pad) => pad.bodyId === body && v3.dist(at, fixedPosition(pad.latitude, pad.longitude, high)) < pad.towRadius + radius);
  }

  /** What stands on it, or what it stands on, when that is another craft: neither can be left alone. */
  private standsWith(rec: VesselRec): string | null {
    const nameOf = (id: string): string => this.u.vessels.get(id)?.crafts[0]?.name ?? 'Another craft';
    const on = rec.foot?.on[0];
    if (on !== undefined) return `It stands on ${nameOf(on)}: set it down first`;
    const { x, y, z, bodyId } = rec;
    const near = this.u.resting.nearFixed(bodyId, fixedPosition(x, y, this.u.system.body(bodyId).radius + z), rec.radius + this.u.resting.widestOn(bodyId));
    const over = near.sort().find((id) => this.u.vessels.get(id)?.foot?.on.includes(rec.id));
    return over === undefined ? null : `${nameOf(over)} stands on it`;
  }

  /** The town whose module bears something at rest; null: the ground does. */
  private under(body: BodyId, x: Placed): SettlementId | null {
    for (const m of this.modulesNear(body, x.p, reachOf(x.solid.box))) if (carries(m, x)) return m.town;
    return null;
  }

  /**
   * Whoever is where these modules stand now, or will when they have unfolded, is put on the nearest free ground beside them, on
   * whatever clock they are: a town grows on all of them at once, and nobody keeps a place by standing on it.
   */
  private clear(doc: SettlementDoc, added: ReadonlySet<CraftId>): void {
    const { u } = this;
    const { person } = u.rules;
    if (!person) return;
    const upright = (p: Vec3): Placed => onFeet(person, p);
    const plan = this.planOf(doc.plan);
    const fresh = doc.modules.filter((m) => added.has(m.craft)).map((m) => this.covered(m, plan));
    for (const [id, rec] of [...u.persons].sort(([a], [b]) => byText(a, b))) {
      if (rec.doc.frame.kind !== 'body' || rec.doc.frame.body !== doc.body || !blocked(upright(rec.doc.p), fresh)) continue;
      const from = rec.doc.p;
      const around = this.host!.everywhereIn(doc.body, from, TOWN_RULES.aside);
      const all: Placed[] = [...fresh, ...this.modulesNear(doc.body, from, TOWN_RULES.aside), ...around.vessels];
      const up = v3.normalize(from);
      const turn = quat.fromTo(v3.new(0, 0, 1), up);
      let free: Vec3 | null = null;
      for (let d = TOWN_RULES.step; free === null && d <= TOWN_RULES.aside; d += TOWN_RULES.step) {
        for (let n = 0; free === null && n < 16; n++) {
          const a = (n * Math.PI) / 8;
          const p = this.onGround(doc.body, v3.add(from, quat.rotate(turn, v3.new(d * Math.cos(a), d * Math.sin(a), 0))), v3.len(from));
          if (!blocked(upright(p), all)) free = p;
        }
      }
      if (free !== null) this.move(id, rec, free);
    }
  }

  private move(id: PersonId, rec: PersonRec, p: Vec3, frame = rec.doc.frame): void {
    const { u } = this;
    const doc: PersonDoc = { ...rec.doc, frame, mode: 'stand', p, v: v3.zero(), q: null, up: v3.normalize(p), hold: null };
    u.persons.set(id, { ...rec, doc });
    const island = rec.island === null ? undefined : u.islands.get(rec.island);
    // (An island has whoever floats by their hips, and lets them find their feet.)
    const at = v3.addScaled(p, doc.up, hipsOver(rec.doc));
    if (island) islandInput(u, island, { ...stamp(island, this.host!.islands.get(island.id)?.island.tick), kind: 'person', account: rec.doc.account, op: { op: 'frame', frame, p: at, v: v3.zero() } });
  }

  /** On the ground there; as high as `height` where the ground is not in. */
  private onGround(body: BodyId, p: Vec3, height: number): Vec3 {
    const { terrain } = this.host!;
    const dir = v3.normalize(p);
    return v3.scale(dir, terrain.bodyLoaded(body) ? this.u.system.body(body).radius + terrain.heightAt(body, dir) : height);
  }

  /** A module with all the room it takes when it has unfolded in its slot, as high as it is. */
  private covered(m: SettlementModule, plan: TownPlan | null): Placed {
    const s = standing(m, this.make);
    const outline = m.slot === null ? undefined : plan?.slots.find((x) => x.id === m.slot)?.outline;
    const at = { p: v3.fromTuple(m.p), q: quat.fromTuple(m.q) };
    if (outline === undefined) return { ...at, solid: s };
    const box = Float64Array.of(Math.min(outline[0], s.box[0]!), Math.min(outline[1], s.box[1]!), s.box[2]!, Math.max(outline[2], s.box[3]!), Math.max(outline[3], s.box[4]!), s.box[5]!);
    const corners: Vec3Tuple[] = [];
    for (const x of [box[0]!, box[3]!]) for (const y of [box[1]!, box[4]!]) for (const z of [box[2]!, box[5]!]) corners.push([x, y, z]);
    return { ...at, solid: { pieces: this.make.hulls([corners], 0).groups.flatMap((g) => g.pieces), box } };
  }

  private lift(who: Principal, k: Kept, op: Extract<SettlementAsk, { op: 'lift' }>): SettlementOpResult {
    const { u } = this;
    const host = this.host!;
    // (What a ship that is gone has not taken is back in the tank first.)
    this.exchange.pass();
    const m = k.doc.modules.find((x) => x.craft === op.craft);
    if (m === undefined) return no(`It does not stand in ${k.doc.name}`);
    const said = decide(k.doc, op, { ...this.facts(who, k.doc, k), bystanders: this.bystanders(who, this.standsOn(k.doc.body, m)) });
    if (typeof said === 'string') return no(said);
    // (A module is on its place of the quota either way; a jeep that comes out of a garage is one ship more.)
    const full = kindOf(u, m.vehicle) === 'structure' ? null : (placeRefusal(u, k.doc.body, v3.fromTuple(m.p)) ?? slotRefusal(u, m.owner ?? who.accountId, m.vehicle));
    if (full !== null) return no(full);
    const now = this.inside(k.doc.id);
    const vessel = vesselOf(now ? asFilled(now.town, now.state, m) : m, k.doc.body, this.make);
    const { frames, terrain } = host;
    const tick = u.liveTick();
    vessel.r = quat.rotate(frames.orientAt(k.doc.body, tick / TPS), vessel.hold!.p);
    putHeld(vessel, frames.aim(new IslandEnv(terrain, null), k.doc.body, vessel.r, tick / TPS));
    vessel.sun = frames.sunSample(k.doc.body, vessel.r, tick / TPS);
    const answer = this.commit(k, said);
    this.watch!.pass();
    const rec = u.vessels.get(host.enter(vessel, k.doc.body, tick).id)!;
    // (What a module says of whose it is no vessel can say: its row does.)
    u.unindexOwners(rec);
    Object.assign(rec.crafts[0]!, { ownerId: m.owner, access: m.access }, m.placedBy !== null && m.placedBy !== m.owner ? { placedBy: m.placedBy } : {});
    u.indexOwners(rec);
    u.writeRow(rec);
    return answer;
  }

  // ------------------------------------------------------------------------------------------------ in orbit

  private fill(who: Principal, k: Kept, op: Extract<SettlementAsk, { op: 'fill' }>): SettlementOpResult {
    const { u } = this;
    const at = findCraft(u, op.craft);
    if (!at) return no('It is not there any more');
    if (this.aheadOf(at.rec) > 0) return no('Bring it home first');
    const docked = this.linksOf(at.rec.id).flatMap(([a, b]) => (a.craft === op.craft ? [{ own: a.part, host: b }] : b.craft === op.craft ? [{ own: b.part, host: a }] : []));
    const { craftId, vehicleId, name, ownerId } = at.craft;
    const what: Flyer = { craft: { craft: craftId, name, vehicle: vehicleId, owner: ownerId, access: accessOf(u, at.craft) }, orbit: this.orbitOf(at.rec), docked };
    return this.take(k, { ...op, what }, this.facts(who, k.doc, k));
  }

  private orbitOf(rec: VesselRec): Flyer['orbit'] {
    if (rec.landed) return null;
    const body = this.u.system.body(rec.bodyId);
    const r = v3.new(rec.x, rec.y, rec.z);
    const v = v3.new(rec.vx, rec.vy, rec.vz);
    const { period, conic } = makeOrbit(rec.bodyId, body.mu, r, v, rec.headTick / TPS);
    if (period === null) return null;
    const lean = v3.dot(v3.normalize(v3.cross(r, v)), v3.normalize(body.spin));
    return { body: rec.bodyId, periapsis: conic.p / (1 + conic.e) - body.radius, apoapsis: conic.p / (1 - conic.e) - body.radius, inclinationDeg: Math.acos(clamp(lean, -1, 1)) * RAD };
  }

  /** What is docked to what in a vessel, whether it flies or is put away. */
  private linksOf(vesselId: string): readonly [PartKey, PartKey][] {
    const held = this.host!.heldAs(vesselId);
    if (held === null) return [];
    if (!('text' in held)) {
      const key = (i: number): PartKey => ({ craft: held.crafts[held.parts[i]!.craft]!.craftId, part: held.parts[i]!.instanceId });
      return held.links.map((l) => [key(l.a), key(l.b)]);
    }
    let links = this.linksAway.get(held);
    if (links === undefined) this.linksAway.set(held, (links = (JSON.parse(held.text) as VesselDoc).links.map((l) => [l.a, l.b])));
    return links;
  }
  private readonly linksAway = new WeakMap<Away, [PartKey, PartKey][]>();

  /** What is docked where the plan wants it fills its place; what has gone from its place leaves it. */
  private lookAtDocks(k: Kept): void {
    const { u } = this;
    const plan = this.planOf(k.doc.plan);
    if (plan === null || Object.keys(k.doc.filled ?? {}).length === 0) return;
    const rowOf = (craft: CraftId): VesselRec | null => {
      const c = u.carriers.of(craft);
      return c?.kind === 'vessel' ? (u.vessels.get(c.vesselId) ?? null) : null;
    };
    const facts = { classOf: this.classOf, upMs: u.up, accountOf: this.accountOf, crews: u.crews };
    const craftOf = (id: CraftId): Pick<CraftDoc, 'vehicle' | keyof Owned> | null => {
      const at = findCraft(u, id);
      return at ? { vehicle: at.craft.vehicleId, owner: at.craft.ownerId, access: accessOf(u, at.craft) } : null;
    };
    // (One change can make room or a host for the next; no more of them than the plan has places.)
    for (let guard = 0; guard < 2 * plan.slots.length; guard++) {
      const filled = k.doc.filled ?? {};
      let change: SettlementChange | string | null = null;
      for (const [slotId, craft] of Object.entries(filled).sort(([a], [b]) => byText(a, b))) {
        const rec = rowOf(craft);
        const join = plan.slots.find((s) => s.id === slotId)?.join ?? [];
        const holds = rec !== null && (join.length === 0 || this.linksOf(rec.id).some((l) => join.some((j) => [l, [l[1], l[0]] as const].some(([own, other]) => own.craft === craft && own.part === j.own && other.craft === filled[j.slot] && other.part === j.socket))));
        if (holds) continue;
        change = decide(k.doc, { op: 'vacate', craft }, this.ownFacts(k));
        break;
      }
      if (change === null) {
        const vessels = new Set(Object.values(filled).flatMap((craft) => rowOf(craft) ?? []));
        for (const rec of vessels) {
          // (Docked days ahead: it is so when they have come home with it.)
          if (this.aheadOf(rec) > 0) continue;
          for (const ends of this.linksOf(rec.id)) change ??= filledByDock(k.doc, plan, ends, facts, craftOf);
        }
      }
      if (change === null || typeof change === 'string') return;
      this.commit(k, change);
    }
  }

  // ------------------------------------------------------------------------------------------ away for good

  /**
   * A craft that stands on the ground, with nobody in it or in sight of it, is taken away for good. What flies, and a ship with a
   * helm, is given up as ever: whoever has left it is not asked to go and look at it.
   */
  scrap(by: PrincipalId, craft: CraftId): string | null {
    const { u } = this;
    const who = u.pilots.get(by);
    if (!who) return 'Come in first';
    const on = u.carriers.of(craft);
    const town = on?.kind === 'settlement' ? this.all.get(on.settlement)! : null;
    const at = findCraft(u, craft);
    const m = town?.doc.modules.find((x) => x.craft === craft);
    if (m || (at && isStructure(u, at.craft) && at.rec.pad === null)) {
      const thing = m ?? { craft, name: at!.craft.name, owner: at!.craft.ownerId, access: accessOf(u, at!.craft) };
      const others = at?.rec.crafts.find((c) => c.craftId !== craft);
      const said = mayScrap(thing, { at: at ? this.placeOf(at.rec) : null, resting: at?.rec.status === 'passive' && at.rec.landed, held: others?.name ?? null, town: town?.doc.name ?? null }, this.facts(who, null, null, at?.rec.bodyId));
      if (said !== null) return said;
    }
    const done = u.abandon(who.accountId, craft, true);
    this.host!.settle();
    return done ? null : 'That craft cannot be scrapped';
  }

  // --------------------------------------------------------------------------- what the server's own code says

  /** A deed that was judged where it was done: a door, a repair. NEVER called with what came in a message. */
  order(id: SettlementId, deed: SettlementDeed): SettlementOpResult {
    const k = this.all.get(id);
    if (!k) return no('There is no such town or station');
    const answer = deed.op === 'drive' ? this.drive(k, deed) : this.take(k, deed, this.ownFacts(k));
    this.watch!.pass();
    this.host!.settle();
    return answer;
  }

  /** Whether an account may do so with a craft, wherever it is. */
  private allows(account: AccountId, craft: CraftId, act: keyof Access): boolean {
    const { u } = this;
    const at = findCraft(u, craft);
    if (at) return mayHandle(u, account, act, at.rec, at.craft);
    const on = u.carriers.of(craft);
    const m = on?.kind === 'settlement' ? this.all.get(on.settlement)?.doc.modules.find((x) => x.craft === craft) : undefined;
    return m === undefined || mayUse(account, m, act, u.crews);
  }

  private drive(k: Kept, { key, joint, to }: Extract<SettlementDeed, { op: 'drive' }>): SettlementOpResult {
    const part = this.partOf(k.doc, key);
    const j = part?.def.form?.joints.find((x) => x.id === joint);
    const def = part?.def.modules.find((m) => m.type === 'drive' && m.joint === joint);
    if (k.state === null || !j || def?.type !== 'drive') return no('Nothing moves there');
    const want = typeof to === 'number' ? to : def.presets?.[to];
    if (want === undefined || !Number.isFinite(want)) return no('It does not go there');
    const town = this.townOf(k);
    const { up } = this.u;
    const [least, most] = j.range ?? [-Infinity, Infinity];
    k.state = setDrive(town, k.state, { key, joint, from: jointAt(town, k.state, key, joint, up), to: clamp(want, least, most), rate: driveRate(def, j), at: { upMs: up } });
    this.writeState(k.state);
    return this.done(k);
  }

  /** A blow an island has seen. What a pass brings is one change (`pass`). */
  report(id: SettlementId, blow: Omit<Strike, 'report'>): void {
    let of = this.blows.get(id);
    if (!of) this.blows.set(id, (of = new Map()));
    const name = `${blow.key.craft}/${blow.key.part}/${blow.zone}`;
    const had = of.get(name);
    of.set(name, { ...blow, report: 'strike', damage: blow.damage + (had?.damage ?? 0) });
  }

  private takeBlows(): void {
    for (const [id, blows] of [...this.blows].sort(([a], [b]) => byText(a, b))) {
      const k = this.all.get(id);
      if (!k) continue;
      let doc = k.doc;
      let change: SettlementChange | null = null;
      for (const [, blow] of [...blows].sort(([a], [b]) => byText(a, b))) {
        const next = struck(doc, blow, this.make);
        if (next === null) continue;
        doc = applyChange(doc, next);
        change = change === null ? next : together(change, next);
      }
      if (change === null) continue;
      const { name, modules } = k.doc;
      this.commit(k, change);
      for (const m of modules) if (m.owner !== null && change.remove?.includes(m.craft)) this.u.effect({ kind: 'notice', accountIds: [...ownersBehind(this.u, m.owner)], notice: 'info', text: `${m.name} in ${name} is destroyed`, vesselIds: [], untilUpMs: null });
    }
    this.blows.clear();
  }

  // ------------------------------------------------------------------------------------- what the rules ask for

  private readonly planOf = (id: string | null): TownPlan | null => (id !== null && this.u.defs.plans && Object.hasOwn(this.u.defs.plans, id) ? this.u.defs.plans[id]! : null);
  private readonly accountOf = (by: PrincipalId): AccountId => this.u.pilots.get(by)?.accountId ?? (by as string);
  private readonly classOf = (c: Pick<CraftDoc, 'vehicle' | 'design'>): string | null => ((c.design as VehicleDef | undefined) ?? this.u.defs.vehicles[c.vehicle])?.slotClass ?? null;
  private readonly nameOf = (owner: OwnerId | PrincipalId): string => (owner === WORLD_OWNER ? 'the world' : this.u.crews.has(owner) ? 'another crew' : this.u.callsignOf(this.accountOf(owner as string)));

  private room(account: AccountId): number {
    return this.u.rules.expiry.structureSlots - slotsUsed(this.u, account, true);
  }

  /** A craft of a vessel counts among the account's structures already. */
  private counts(rec: VesselRec, i: number, account: AccountId): boolean {
    const c = rec.crafts[i];
    return c !== undefined && isStructure(this.u, c) && (c.placedBy ?? c.ownerId) === account;
  }

  private facts(who: Principal, doc: SettlementDoc | null, k: Kept | null, body: BodyId | null = doc?.body ?? null): Facts {
    const { u } = this;
    const clockId = u.pilots.get(who.principal)?.clockId ?? null;
    return {
      by: who.principal,
      account: who.accountId,
      crews: u.crews,
      upMs: u.up,
      live: clockId === null || clockId === u.live.id,
      plan: this.planOf(doc?.plan ?? null),
      make: this.make,
      bodyRadius: body === null ? 0 : u.system.body(body).radius,
      classOf: this.classOf,
      nameOf: this.nameOf,
      accountOf: this.accountOf,
      people: this.people(body),
      bystanders: [],
      // (Nothing docks to a town yet: whoever pumps is at its port.)
      berths: doc === null ? [] : this.exchange.at(doc.id).flatMap(({ key, ship }) => {
        const at = findCraft(u, ship);
        return at ? [{ host: key, name: this.shipName(at.rec.id, who.accountId), ahead: this.aheadOf(at.rec) }] : [];
      }),
      open: (port) => this.isOpen(k, port),
      room: this.room(who.accountId),
    };
  }

  /** What the store orders of itself asks nobody's leave. */
  private ownFacts(k: Kept): Facts {
    return this.facts({ principal: WORLD_OWNER, accountId: WORLD_OWNER, kind: 'goal', person: null }, k.doc, k);
  }

  /** A door of a port that can be shut and is not. */
  private isOpen(k: Kept | null, port: PartKey): boolean {
    const part = k ? this.partOf(k.doc, port) : null;
    if (!k?.state || !part) return false;
    const { doors = [], joints = [] } = part.def.form ?? {};
    const how = openness(this.townOf(k), k.state, this.u.up);
    return doors.some((d) => d.joint !== null && joints.some((j) => j.id === d.joint) && how({ ...port, item: d.id }) > 1e-3);
  }

  /** Everybody the directory knows of, on whatever clock: on foot, on a ladder, in a seat. */
  private people(body: BodyId | null): Someone[] {
    const { u } = this;
    const out: Someone[] = [];
    const known = new Set<AccountId>();
    for (const [id, person] of [...u.persons].sort(([a], [b]) => byText(a, b))) {
      const { doc, island, goneUpMs } = person;
      const clock = clockWith(u, person);
      // (Who has gone, and whose clock has ended, is a document and stands nowhere.)
      if (clock === undefined || (goneUpMs !== null && island === null)) continue;
      const key: PartKey | null = doc.frame.kind === 'part' ? { craft: doc.frame.craft, part: doc.frame.part } : (doc.hold?.key ?? null);
      const at = u.present?.whereIs(id);
      const form = key === null ? undefined : this.formOf(key);
      // (Who sits in a part without a shape is in it.)
      const inside = doc.frame.kind === 'part' && (form === undefined ? doc.mode === 'station' : zoneAt(form, doc.p) !== '');
      out.push({ account: doc.account, name: doc.name, key, inside, suit: doc.body.suit !== null, at: at && at.bodyId === body ? at.p : null, ahead: Math.max(0, u.tickOf(clock) - u.liveTick()) / TPS });
      known.add(doc.account);
    }
    for (const p of [...u.pilots.values()].sort((a, b) => byText(a.principal, b.principal))) {
      const rec = p.vesselId === null ? undefined : u.vessels.get(p.vesselId);
      if (!rec || (p.kind === 'session' && known.has(p.accountId))) continue;
      // (A seat says which ship they are in; every craft of it has them aboard.)
      for (const c of rec.crafts) out.push({ account: p.accountId, name: u.callsignOf(p.accountId), key: { craft: c.craftId, part: '' }, inside: true, suit: true, at: rec.bodyId === body ? this.placeOf(rec) : null, ahead: this.aheadOf(rec) });
    }
    return out;
  }

  private formOf(key: PartKey): NonNullable<Standing['parts'][number]['def']['form']> | undefined {
    const { u } = this;
    const on = u.carriers.of(key.craft);
    const town = on?.kind === 'settlement' ? this.all.get(on.settlement) : undefined;
    if (town) return this.partOf(town.doc, key)?.def.form ?? undefined;
    const vehicle = findCraft(u, key.craft)?.craft.vehicleId;
    const def = vehicle === undefined ? undefined : u.defs.vehicles[vehicle]?.parts.find((p) => p.id === key.part)?.def;
    return def === undefined ? undefined : (u.defs.parts[def]?.form ?? undefined);
  }

  private partOf(doc: SettlementDoc, key: PartKey): Standing['parts'][number] | null {
    return partAt(doc, key, this.make);
  }

  private shipName(vesselId: string, asker: AccountId): string {
    const c = this.u.vessels.get(vesselId)?.crafts[0];
    if (!c) return 'Something';
    return c.ownerId === null || c.ownerId === asker || c.ownerId === WORLD_OWNER || this.u.crews.has(c.ownerId) ? c.name : `${this.u.callsignOf(c.ownerId)}'s ${c.name}`;
  }

  /** How far the clock of a vessel, or the vessel at rest, is ahead of the live one, s. */
  private aheadOf(rec: PortVessel): number {
    const { u } = this;
    const clock = rec.status !== 'passive' && rec.clockId !== null ? u.clocks.get(rec.clockId) : undefined;
    return Math.max(0, (clock ? u.tickOf(clock) : rec.headTick) - u.liveTick()) / TPS;
  }

  /** Where a vessel is in the axes of its body. */
  private placeOf(rec: VesselRec): Vec3 {
    if (rec.landed) return fixedPosition(rec.x, rec.y, this.u.system.body(rec.bodyId).radius + rec.z);
    return quat.rotateInv(this.host!.frames.orientAt(rec.bodyId, rec.headTick / TPS), v3.new(rec.x, rec.y, rec.z));
  }

  private townOf(k: Kept): Town {
    const { u } = this;
    return (k.town ??= townFrom(k.doc, { make: this.make, system: u.system, frames: this.host?.frames ?? null, utOf: (upMs) => scheduleTick(u.live, upMs) / TPS }));
  }

  // ------------------------------------------------------------------------------- what towns say of their place

  private modulesNear(body: BodyId, at: Vec3, reach: number): (Placed & { name: string; town: SettlementId })[] {
    return this.u.resting.fixtures.touching(body, at, reach).flatMap((id) =>
      this.all.get(id)!.doc.modules.flatMap((m) => {
        const solid = standing(m, this.make);
        const p = v3.fromTuple(m.p);
        return v3.dist(p, at) <= reach + reachOf(solid.box) ? [{ name: m.name, town: id, p, q: quat.fromTuple(m.q), solid }] : [];
      }),
    );
  }

  near(bodyId: string, at: Vec3, reach: number): (Placed & { name: string })[] {
    return this.modulesNear(bodyId, at, reach);
  }

  standsNear(bodyId: string, dir: Vec3, reach: number): boolean {
    const near = (p: Vec3, radius: number): boolean => v3.dist(v3.scale(dir, v3.len(p)), p) < reach + radius;
    for (const { doc } of this.all.values()) {
      if (doc.body !== bodyId || doc.site === null || doc.modules.length === 0) continue;
      const { centre, radius } = bodyOf(doc, this.make);
      if (near(centre, radius) && doc.modules.some((m) => near(v3.fromTuple(m.p), reachOf(standing(m, this.make).box)))) return true;
    }
    return false;
  }

  hasRoom(bodyId: string, p: Vec3): boolean {
    const { person } = this.u.rules;
    return !person || !blocked(onFeet(person, p), this.modulesNear(bodyId, p, person.size.h));
  }

  rooms(craft: CraftId): ReachInput | null {
    const on = this.u.carriers.of(craft);
    const inside = on?.kind === 'settlement' ? this.inside(on.settlement) : null;
    return inside && townReach(inside.town, inside.state, 'air', this.u.up);
  }

  /** Where a part of a module is, or one moving piece of it, now. */
  frame(ref: Extract<FrameRef, { kind: 'part' }>): { p: Vec3; q: Quat; bodyId: string } | null {
    const on = this.u.carriers.of(ref.craft);
    const k = on?.kind === 'settlement' ? this.all.get(on.settlement) : undefined;
    const m = k?.doc.modules.find((x) => x.craft === ref.craft);
    if (!k || !m) return null;
    const part = this.partOf(k.doc, ref);
    let at = { p: v3.fromTuple(m.p), q: quat.fromTuple(m.q) };
    const under = (o: { p: Vec3; q: Quat }): void => void (at = { p: v3.add(at.p, quat.rotate(at.q, o.p)), q: quat.normalize(quat.mul(at.q, o.q)) });
    if (part) under({ p: part.pos, q: part.rot });
    const form = part?.def.form;
    if (form && ref.joint !== undefined && ref.joint !== '' && k.state) {
      const { state } = k;
      const driven = form.joints.filter((j) => part.def.modules.some((x) => x.type === 'drive' && x.joint === j.id));
      const values = Float64Array.from(driven, (j) => jointAt(this.townOf(k), state, ref, j.id, this.u.up));
      under(jointPose(form, ref.joint, { names: driven.map((j) => j.channel), values }, { p: v3.zero(), q: quat.identity() }));
    }
    return { ...at, bodyId: k.doc.body };
  }
}

/** Something solid in the axes of its body. */
interface Placed {
  p: Vec3;
  q: Quat;
  solid: Pick<Standing, 'pieces' | 'box'>;
}

/** How `b` stands in `a`, in the axes of `a`. */
function meets(a: Placed, b: Placed): ReturnType<typeof overlap> {
  const turn = quat.conj(a.q);
  return overlap(a.solid, b.solid, quat.rotate(turn, v3.sub(b.p, a.p)), quat.normalize(quat.mul(turn, b.q)));
}

/** Somebody who stands upright at `p`. */
const onFeet = ({ size }: PersonRules, p: Vec3): Placed => ({ p, q: quat.fromTo(v3.new(0, 1, 0), v3.normalize(p)), solid: capsule(size.r, size.h - 2 * size.r, size.h / 2) });
const blocked = (at: Placed, by: readonly Placed[]): boolean => by.some((x) => (meets(x, at)?.depth ?? 0) > SETTLEMENT_RULES.overlap);

/** `m` bears `x`. */
function carries(m: Placed, x: Placed): boolean {
  const turn = quat.conj(m.q);
  return bears(m.solid, x.solid, { p: quat.rotate(turn, v3.sub(x.p, m.p)), q: quat.normalize(quat.mul(turn, x.q)) }, quat.rotate(turn, v3.normalize(x.p)));
}

/** Something that could be stood on is not there any more. */
const losesSolids = (change: SettlementChange): boolean => (change.remove?.length ?? 0) > 0 || (change.set ?? []).some((s) => s.gone === true);
const isEmpty = (doc: SettlementDoc): boolean => doc.modules.length === 0 && Object.keys(doc.filled ?? {}).length === 0;

const reachOf = (box: ArrayLike<number>): number => Math.hypot(...[0, 1, 2].map((k) => Math.max(Math.abs(box[k]!), Math.abs(box[k + 3]!))));
