/**
 * THE STATE OF THE DIRECTORY AS A STORE KEEPS IT, AND BACK (review 1,
 * finding 3). Two halves that must stay each other's inverse, side by side:
 *
 *   collectState   at every batch: the document of every record that changed since the last one
 *                  (`UniverseCore.changed`: what was set, deleted or touched), the vessel rows that changed,
 *                  whole, and the live part of those of which only that moved;
 *   loadState      at a restart: every record made again from its document, and everything DERIVED made
 *                  again from the records (the passive index, the owner index, the vessels of a clock and of
 *                  an island, the count of passive rows). What is derived is never stored.
 *
 * WHAT IS STORED OF EACH RECORD is the record itself (`encodeDoc`: every member it has, so a member a later
 * builder adds is stored without anybody remembering to) less the members named in `NOT_STORED`, each for a
 * reason stated there. `tests/universe/restore-audit.ts` compares a directory with the one restored from its
 * store member by member, after every batch of every suite that asks for it: a member that is neither stored
 * nor derived shows there.
 */
import { DIRECTORY_TABLES, DOCUMENT_TABLES, HOST_TABLES, type DirectoryTable, type DirectoryWrite, type StoredUniverse, type StoredValue, type VesselLive, type VesselRow } from '@/core/contracts/universe';
import type { UniverseRules } from '@/core/contracts/net';
import { createChain, extendChain, type ForecastChain } from '@/sim/orbit/conjunction';
import { crewsOf } from './access';
import { BOOKING_DOCUMENT } from './bookings';
import type { Timer, UniverseCore } from './core';
import { CREW_DOCUMENT } from './crews';
import { footCopy } from './footprint';
import { readDocument, writeDocument } from './documents';
import { padsOf } from './pads';
import { isGone, PERSON_DOCUMENT } from './persons';
import { sessionOf } from './principal';
import { ROSTER_SLOT_DOCUMENT } from './rosterKeeper';
import { VesselRec, type AccountRec, type ClockRec, type DeferredAct, type Effect, type IslandRec, type MemberRec, type PendingPrompt, type PilotRec, type QueueEntry } from './records';
import { decodeDoc, docText, encodeDoc } from './stored';
import { intervalName, type PadInterval } from './timetable';

/**
 * The members of a record that are NOT in its document:
 *   clock    `vessels` (derived: the rows whose `clockId` it is), `planning` (true only inside one call),
 *            `members` and `acceptedBy` (documents of their own, one per account: `member`, `accepted`);
 *   island   `vessels` (derived: the rows it holds) and the five members of `look` (`refused`, which refused
 *            calls were said already, IS in it since builder F3: a restored directory said one twice);
 *   account  `cpuSpent` (the CPU books of 26: of a clock a restart does not have);
 *   session  the two members of `input`.
 */
const NOT_STORED = {
  clock: ['vessels', 'planning', 'members', 'acceptedBy'],
  island: ['vessels', 'tick', 'lastReportTick', 'lastReportUpMs', 'prevReportTick', 'prevReportUpMs'],
  account: ['cpuSpent'],
  session: ['lastInputUpMs', 'lastStampedTick'],
} as const;

/** Members below which a clock that was touched has all its members looked at (a bound of work, not a rule: `collectState`). */
const SMALL_CLOCK = 32;

/** The tables whose documents are written at every touch, without comparing them with what the store holds (they move at every control tick, and hold state vectors: `docText`). */
const UNCOMPARED: readonly DirectoryTable[] = ['mirror', 'look'];

/** The documents whose records are the directory's own. */
export const OWN_DOCUMENTS = ['person', 'crew', 'rosterSlot', 'booking'] as const;

/** The key of an interval's document: its pad and its name (`intervalName`: the vehicle in it, or `#` and its first tick; a pad's key holds no `@`). */
const intervalKey = (padKey: string, interval: PadInterval): string => `${padKey}@${intervalName(interval)}`;

function intervalOf(u: UniverseCore, key: string): PadInterval | null {
  const at = key.indexOf('@');
  return u.pads.get(key.slice(0, at))?.timetable.named(key.slice(at + 1)) ?? null;
}

/** The document of the record `key` of `table` as it stands; null when there is none (it is deleted from the store). */
export function docOf(u: UniverseCore, table: DirectoryTable, key: string): StoredValue | null {
  switch (table) {
    case 'mirror': {
      // As a list, in the order of `MIRROR` (it is written at every control tick of an island for every member it reports: no member names).
      const rec = u.vessels.get(key);
      return rec ? [rec.headTick, rec.bodyId, rec.landed, rec.x, rec.y, rec.z, rec.vx, rec.vy, rec.vz, rec.radius, rec.massKg, rec.integrated, rec.inContact, rec.softCapture, rec.committedUpMs, rec.revision, rec.toldUpMs, rec.restSinceTick, rec.clearedTick, rec.liftoffTick, rec.underRange, rec.rangeWarnedTick, footCopy(rec.foot)] : null;
    }
    case 'chain': {
      const chain = u.chains.get(key);
      return chain ? { headTick: chain.headTick, bodyId: chain.start.bodyId, r: { ...chain.start.r }, v: { ...chain.start.v }, asked: [...(chain.asked ?? [])] } : null;
    }
    case 'clock': {
      const clock = u.clocks.get(key);
      return clock ? encodeDoc(clock, NOT_STORED.clock) : null;
    }
    case 'member': {
      const at = key.indexOf('/');
      const member = u.clocks.get(key.slice(0, at))?.members.get(key.slice(at + 1));
      return member ? encodeDoc(member) : null;
    }
    case 'accepted': {
      const at = key.indexOf('/');
      return u.clocks.get(key.slice(0, at))?.acceptedBy.has(key.slice(at + 1)) ? 1 : null;
    }
    case 'island': {
      const island = u.islands.get(key);
      return island ? encodeDoc(island, NOT_STORED.island) : null;
    }
    case 'look': {
      const island = u.islands.get(key);
      return island ? [island.tick, island.lastReportTick, island.lastReportUpMs, island.prevReportTick, island.prevReportUpMs] : null;
    }
    case 'account': {
      const account = u.accounts.get(key);
      return account ? encodeDoc(account, NOT_STORED.account) : null;
    }
    case 'session': {
      const pilot = u.pilots.get(key);
      return pilot ? encodeDoc(pilot, NOT_STORED.session) : null;
    }
    case 'input': {
      const pilot = u.pilots.get(key);
      return pilot ? [pilot.lastInputUpMs, pilot.lastStampedTick] : null;
    }
    case 'pad': {
      const pad = u.pads.get(key);
      return pad && pad.withdrawn ? { withdrawn: true } : null;
    }
    case 'interval': {
      const interval = intervalOf(u, key);
      return interval ? encodeDoc(interval) : null;
    }
    case 'queue': {
      const entry = u.queueEntry(Number(key));
      return entry ? encodeDoc(entry) : null;
    }
    case 'prompt': {
      const prompt = u.pendingLinks.get(key);
      return prompt ? encodeDoc(prompt) : null;
    }
    case 'meeting': {
      const meet = u.meets.get(key);
      return meet ? encodeDoc(meet) : null;
    }
    case 'deferred': {
      const acts = u.deferred.get(key);
      return acts ? encodeDoc(acts) : null;
    }
    case 'denied': {
      const islands = u.denied.get(key);
      return islands ? encodeDoc(islands) : null;
    }
    case 'busy':
      return u.busy.get(key) ?? null;
    case 'timer': {
      const t = u.stateOfTimers().timer(key);
      return t ? { upMs: t.upMs, seq: t.seq, kind: t.kind, args: [...t.args] } : null;
    }
    case 'meta':
      switch (key) {
        case 'ids': {
          const s = u.stateOfTimers();
          return { counter: s.counter, timerSeq: s.timerSeq, craft: encodeDoc(u.craftIssued) };
        }
        case 'rules':
          return encodeDoc(u.rules);
        case 'live':
          return u.liveHeldUntilUpMs === null ? null : { heldUntilUpMs: u.liveHeldUntilUpMs };
        case 'sweep':
          return u.lastSweepWallMs === null ? null : { lastSweepWallMs: u.lastSweepWallMs };
        case 'effects':
          return u.effects.length > 0 ? encodeDoc(u.effects) : null;
        default:
          return null;
      }
    case 'person': {
      const person = u.persons.get(key);
      return person ? writeDocument(PERSON_DOCUMENT, person.doc) : null;
    }
    case 'crew': {
      const crew = u.crewBook.get(key);
      return crew ? writeDocument(CREW_DOCUMENT, crew) : null;
    }
    case 'rosterSlot': {
      const slot = u.slots.get(key);
      return slot ? writeDocument(ROSTER_SLOT_DOCUMENT, { format: 1, ...slot }) : null;
    }
    case 'booking': {
      const booking = u.booked.get(key);
      return booking ? writeDocument(BOOKING_DOCUMENT, booking) : null;
    }
    // (The host's tables and the other documents are written by who keeps them: the directory holds no record of them.)
    default:
      return null;
  }
}

/** Every key a table has now (a table that is looked through whole). */
function keysOf(u: UniverseCore, table: DirectoryTable): string[] {
  switch (table) {
    case 'queue':
      return u.queueKeys();
    case 'pad':
      return [...u.pads.keys()];
    case 'interval': {
      const out: string[] = [];
      for (const pad of u.pads.values()) for (const i of pad.timetable.intervals) out.push(intervalKey(pad.key, i));
      return out;
    }
    case 'timer':
      return u.stateOfTimers().keys();
    case 'meta':
      return ['ids', 'rules', 'live', 'sweep', 'effects'];
    default:
      return [];
  }
}

const inOrder = (keys: Iterable<string>): string[] => [...keys].sort();

/**
 * Add to `out` the writes of everything that changed since the last batch, and forget that it changed. The
 * order is fixed (vessel rows by id, then the live parts, then the tables in the order of `DIRECTORY_TABLES`,
 * each by key), so two directories that hold the same changes write the same batch.
 */
export function collectState(u: UniverseCore, out: DirectoryWrite[]): void {
  const c = u.changed;
  const cache = (table: DirectoryTable): Map<string, string> => {
    let m = c.written.get(table);
    if (!m) c.written.set(table, (m = new Map()));
    return m;
  };
  if (c.rows.size > 0) {
    const mirrors = cache('mirror');
    for (const id of inOrder(c.rows)) {
      const rec = u.vessels.get(id);
      if (!rec) continue;
      out.push({ kind: 'vessel', row: u.rowOf(rec) });
      // (The store drops the live part it held beside the row: the row holds it.)
      mirrors.delete(id);
      c.mirrors.delete(id);
    }
    c.rows.clear();
  }
  if (c.mirrors.size > 0) {
    let set = c.keys.get('mirror');
    if (!set) c.keys.set('mirror', (set = new Set()));
    for (const id of c.mirrors) set.add(id);
    c.mirrors.clear();
  }
  // A clock that was touched and has few members: its members are looked at with it (whoever changed one of
  // them in place had the clock in hand). A crowd (the live clock, a cohort) is not walked: its members are
  // looked at when they are set, deleted or named (`UniverseCore.touchMembers`).
  const clocks = c.keys.get('clock');
  if (clocks) {
    for (const id of clocks) {
      const clock = u.clocks.get(id);
      if (clock && clock.members.size <= SMALL_CLOCK) u.touchMembers(clock);
    }
  }
  // What is still to be handed to the host is part of the batch (`meta/effects`), and gone from it once it was handed out.
  if (u.effects.length > 0 || c.written.get('meta')?.has('effects')) u.touch('meta', 'effects');
  if (c.keys.size === 0 && c.tables.size === 0) return;
  for (const table of DIRECTORY_TABLES) {
    const whole = c.tables.has(table);
    const touched = c.keys.get(table);
    if (!whole && !touched) continue;
    const written = cache(table);
    let keys: Iterable<string> = touched ?? [];
    if (whole) {
      const all = new Set<string>(touched ?? []);
      for (const k of keysOf(u, table)) all.add(k);
      for (const k of written.keys()) all.add(k);
      keys = all;
    }
    const compared = !UNCOMPARED.includes(table);
    for (const key of inOrder(keys)) {
      const doc = docOf(u, table, key);
      const before = written.get(key);
      if (doc === null) {
        if (before === undefined) continue;
        written.delete(key);
        out.push({ kind: 'row', table, key, row: null });
        continue;
      }
      const text = compared ? docText(doc) : '';
      if (compared && text === before) continue;
      written.set(key, text);
      out.push({ kind: 'row', table, key, row: doc });
    }
  }
  c.keys.clear();
  c.tables.clear();
}

/**
 * True when the next batch would hold a record that is NOT what the report of a stepped island moves at every
 * control tick (`look`: where the directory holds the island; `mirror`: the live part of the rows it reports):
 * a vessel row written whole, a table looked through whole, or a touched document of any other table that
 * DIFFERS from what the store holds (a report touches the island's record and discards a forecast at every
 * control tick, and neither changes). Nothing is written or forgotten by asking (`UniverseCore.decided`).
 */
export function changedBeyondState(u: UniverseCore): boolean {
  const c = u.changed;
  if (c.rows.size > 0 || c.tables.size > 0) return true;
  const differs = (table: DirectoryTable, key: string): boolean => {
    const doc = docOf(u, table, key);
    const before = c.written.get(table)?.get(key);
    return doc === null ? before !== undefined : docText(doc) !== before;
  };
  for (const [table, keys] of c.keys) {
    if (UNCOMPARED.includes(table)) continue;
    for (const key of keys) {
      if (differs(table, key)) return true;
      if (table !== 'clock') continue;
      // (The members of a small clock are looked at with it: `collectState`.)
      const clock = u.clocks.get(key);
      if (clock && clock.members.size <= SMALL_CLOCK) for (const accountId of clock.members.keys()) if (differs('member', `${key}/${accountId}`)) return true;
    }
  }
  return false;
}

// ------------------------------------------------------------------------------------------- restart

function stateInto(rec: VesselRec, live: VesselLive): void {
  rec.headTick = live.headTick;
  const s = live.state;
  rec.bodyId = s.bodyId;
  if (s.kind === 'landed') {
    rec.landed = true;
    rec.x = s.latitude;
    rec.y = s.longitude;
    rec.z = s.altitude;
    rec.vx = 0;
    rec.vy = 0;
    rec.vz = 0;
  } else {
    rec.landed = false;
    rec.x = s.r.x;
    rec.y = s.r.y;
    rec.z = s.r.z;
    rec.vx = s.v.x;
    rec.vy = s.v.y;
    rec.vz = s.v.z;
  }
  rec.radius = live.radius;
  rec.massKg = live.massKg;
  rec.foot = live.foot;
  rec.integrated = live.integrated;
  rec.inContact = live.inContact;
  rec.softCapture = live.softCapture;
  rec.committedUpMs = live.committedUpMs;
  rec.revision = live.revision;
  rec.toldUpMs = live.toldUpMs;
  rec.restSinceTick = live.restSinceTick;
  rec.clearedTick = live.clearedTick;
  rec.liftoffTick = live.liftoffTick;
  rec.underRange = live.underRange;
  rec.rangeWarnedTick = live.rangeWarnedTick;
}

/** The live part of a row from its `mirror` document (the list `docOf` makes). */
function mirrorInto(rec: VesselRec, m: readonly StoredValue[]): void {
  rec.headTick = m[0] as number;
  rec.bodyId = m[1] as string;
  rec.landed = m[2] as boolean;
  rec.x = m[3] as number;
  rec.y = m[4] as number;
  rec.z = m[5] as number;
  rec.vx = m[6] as number;
  rec.vy = m[7] as number;
  rec.vz = m[8] as number;
  rec.radius = m[9] as number;
  rec.massKg = m[10] as number;
  rec.integrated = m[11] as boolean;
  rec.inContact = m[12] as boolean;
  rec.softCapture = m[13] as boolean;
  rec.committedUpMs = m[14] as number;
  rec.revision = m[15] as number;
  rec.toldUpMs = m[16] as number;
  rec.restSinceTick = m[17] as number | null;
  rec.clearedTick = m[18] as number | null;
  rec.liftoffTick = m[19] as number | null;
  rec.underRange = m[20] as boolean;
  rec.rangeWarnedTick = m[21] as number | null;
  rec.foot = m[22] as VesselLive['foot'];
}

/** A row of the store as the record it was. A row written before `live` existed (no restart needs one of those: a store begins with this contract) has its index columns alone. */
function recOf(row: VesselRow, mirror: readonly StoredValue[] | null): VesselRec {
  const state = row.state;
  const rec = new VesselRec(row.vesselId, row.kind, row.crafts.map((c) => ({ ...c })), row.headTick, state ? state.bodyId : '', row.radius, row.massKg);
  rec.status = row.status;
  rec.islandId = row.holder.kind === 'island' ? row.holder.islandId : null;
  rec.epoch = row.epoch;
  rec.clockId = row.clockId;
  rec.reservation = row.reservation ? { islandId: row.reservation.islandId, clockId: row.reservation.clockId, epoch: row.reservation.epoch, tick: row.reservationTick ?? row.headTick, committed: row.reservation.committed } : null;
  rec.mergedInto = row.mergedInto;
  rec.splitInto = row.splitInto ? [...row.splitInto] : null;
  rec.lineageTick = row.lineageTick;
  rec.expiryBaseWallMs = row.expiryBaseWallMs;
  rec.pad = row.pad ?? null;
  // The live part: the mirror the store kept after the row, else the row's own (its head, state, radius and mass are the row's columns).
  const own = row.live;
  const liveState = own?.state ?? row.state;
  if (mirror) mirrorInto(rec, mirror);
  else if (own && liveState) stateInto(rec, { ...own, headTick: row.headTick, state: liveState, radius: row.radius, massKg: row.massKg });
  return rec;
}

/** What `loadState` hands back to the core for the members it keeps to itself. */
export interface CoreLoader {
  ids(counter: number, timerSeq: number): void;
  timer(t: Timer): void;
}

/**
 * Make `u` (a core that has just been constructed and holds nothing) the directory `stored` describes. No
 * effect and no write comes of it: what the store holds is what the directory holds. The order of the store's
 * maps is not read: every table is taken in key order.
 */
export function loadState(u: UniverseCore, stored: StoredUniverse, core: CoreLoader): void {
  const table = (name: DirectoryTable): [string, StoredValue][] => [...(stored.rows.get(name) ?? new Map<string, StoredValue>()).entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const meta = stored.rows.get('meta') ?? new Map<string, StoredValue>();

  // The rules in force, the counters, the live clock's hold, the sweep.
  const rules = meta.get('rules');
  if (rules !== undefined) u.rules = decodeDoc(rules) as UniverseRules;
  const ids = meta.get('ids') as { counter: number; timerSeq: number; craft: StoredValue } | undefined;
  if (ids) {
    core.ids(ids.counter, ids.timerSeq);
    for (const [vehicleId, n] of decodeDoc(ids.craft) as Map<string, number>) u.craftIssued.set(vehicleId, n);
  }
  const live = meta.get('live') as { heldUntilUpMs: number } | undefined;
  u.liveHeldUntilUpMs = live ? live.heldUntilUpMs : null;
  const sweep = meta.get('sweep') as { lastSweepWallMs: number } | undefined;
  u.lastSweepWallMs = sweep ? sweep.lastSweepWallMs : null;
  const effects = meta.get('effects');
  if (effects !== undefined) u.effects = decodeDoc(effects) as Effect[];

  // The crews before the rows: whoever is behind an owner is asked for each. One that this build cannot read stays in the store as it is.
  for (const [id, text] of table('crew')) {
    const read = readDocument(CREW_DOCUMENT, String(text));
    if (read.ok) u.crewBook.set(id, read.doc);
  }
  u.crews = crewsOf(u.crewBook.values());

  // Accounts before rows (an owner the directory had never heard of would be put on record as seen now).
  for (const [id, doc] of table('account')) u.accounts.set(id, { ...(decodeDoc(doc) as AccountRec), cpuSpent: [] });
  for (const [id, doc] of table('clock')) u.clocks.set(id, { ...(decodeDoc(doc) as ClockRec), vessels: new Set(), members: new Map(), acceptedBy: new Set() });
  for (const [key, doc] of table('member')) u.clocks.get(key.slice(0, key.indexOf('/')))?.members.set(key.slice(key.indexOf('/') + 1), decodeDoc(doc) as MemberRec);
  for (const [key] of table('accepted')) u.clocks.get(key.slice(0, key.indexOf('/')))?.acceptedBy.add(key.slice(key.indexOf('/') + 1));
  const liveClock = u.clocks.get('live');
  if (!liveClock) throw new Error('universe: the store holds no live clock');
  u.live = liveClock;
  const looks = stored.rows.get('look') ?? new Map<string, StoredValue>();
  for (const [id, doc] of table('island')) {
    const look = (looks.get(id) as number[] | undefined) ?? [0, 0, 0, 0, 0];
    u.islands.set(id, { ...(decodeDoc(doc) as IslandRec), vessels: new Set(), tick: look[0]!, lastReportTick: look[1]!, lastReportUpMs: look[2]!, prevReportTick: look[3]!, prevReportUpMs: look[4]! });
  }

  // The rows, and everything that is derived from them.
  for (const id of stored.removed.keys()) u.goneIds.add(id);
  const mirrors = stored.rows.get('mirror') ?? new Map<string, StoredValue>();
  for (const id of [...stored.vessels.keys()].sort()) {
    const row = stored.vessels.get(id)!;
    const rec = recOf(row, (mirrors.get(id) as StoredValue[] | undefined) ?? null);
    rec.watch = u.rowWatch;
    u.vessels.set(id, rec);
    if (rec.status === 'tombstone') continue;
    if (rec.status === 'passive') {
      u.passiveCount++;
      u.indexPassive(rec);
    }
    u.indexOwners(rec);
    if (rec.clockId !== null) {
      // (A passive row is PACED by its clock, for its fate: it is not one of the clock's vessels.)
      if (rec.status !== 'passive') u.clocks.get(rec.clockId)?.vessels.add(id);
      if (row.fate) {
        let set = u.fateWatch.get(rec.clockId);
        if (!set) u.fateWatch.set(rec.clockId, (set = new Set()));
        set.add(id);
      }
    }
    if (rec.islandId !== null) u.islands.get(rec.islandId)?.vessels.add(id);
  }
  // (The log of rows that entered a shell is for screenings that were kept: none is.)
  u.shellLog = [];
  u.shellSeq = 0;

  const inputs = stored.rows.get('input') ?? new Map<string, StoredValue>();
  for (const [id, doc] of table('session')) {
    const input = (inputs.get(id) as number[] | undefined) ?? [0, 0];
    u.pilots.set(id, { ...(decodeDoc(doc) as PilotRec), lastInputUpMs: input[0]!, lastStampedTick: input[1]! });
  }

  // One that this build cannot read stays in the store as it is: its account comes in like somebody new.
  for (const [id, text] of table('person')) {
    const read = readDocument(PERSON_DOCUMENT, String(text));
    if (read.ok) u.persons.set(id, { doc: read.doc, island: null, goneUpMs: isGone(sessionOf(u, read.doc.account)) ? read.doc.upMs : null });
  }

  for (const [key, text] of table('rosterSlot')) {
    const read = readDocument(ROSTER_SLOT_DOCUMENT, String(text));
    if (!read.ok) continue;
    const { format: _, ...slot } = read.doc;
    u.slots.set(key, slot);
  }
  for (const [key, text] of table('booking')) {
    const read = readDocument(BOOKING_DOCUMENT, String(text));
    if (read.ok) u.booked.set(key, read.doc);
  }

  // Pads: the site files make them; the store holds what an operator set and the timetables.
  const intervals = table('interval');
  const withdrawn = table('pad');
  if (intervals.length > 0 || withdrawn.length > 0) {
    const pads = padsOf(u);
    for (const [key] of withdrawn) {
      const pad = pads.get(key);
      if (pad) pad.withdrawn = true;
    }
    for (const [key, doc] of intervals) {
      const pad = pads.get(key.slice(0, key.indexOf('@')));
      if (pad) pad.timetable.intervals.push(decodeDoc(doc) as PadInterval);
    }
    // In tick order (an interval that was cut to nothing stands before the one that was booked at its tick after it: it ends first).
    for (const pad of pads.values()) pad.timetable.intervals.sort((a, b) => a.fromTick - b.fromTick || a.toTick - b.toTick);
  }
  u.queue = table('queue')
    .map(([, doc]) => decodeDoc(doc) as QueueEntry)
    .sort((a, b) => a.seq - b.seq);

  for (const [id, doc] of table('prompt')) u.pendingLinks.set(id, decodeDoc(doc) as PendingPrompt);
  for (const [id, doc] of table('meeting')) u.meets.set(id, decodeDoc(doc) as { with: string; tick: number });
  for (const [id, doc] of table('deferred')) u.deferred.set(id, decodeDoc(doc) as DeferredAct[]);
  for (const [id, doc] of table('denied')) u.denied.set(id, decodeDoc(doc) as Set<string>);
  for (const [id, doc] of table('busy')) u.busy.set(id, doc as 'removal' | 'fate' | 'attach');

  // Chains: the same start, asked for the same ticks in the same order, is the same chain (`ForecastChain.asked`).
  for (const [id, doc] of table('chain')) {
    const seed = doc as unknown as { headTick: number; bodyId: string; r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number }; asked: number[] };
    const chain: ForecastChain = createChain({ bodyId: seed.bodyId, r: seed.r, v: seed.v }, seed.headTick);
    for (const tick of seed.asked) extendChain(u.system, chain, tick, { maxPatches: u.rules.time.forecastMaxPatches, terrainHeight: u.terrainHeight, lostDistance: u.rules.expiry.lostDistance });
    if (seed.asked.length > 0) chain.asked = [...seed.asked];
    // (What it cost to make it again is not what it cost: the counter is no state.)
    chain.work = 0;
    u.chains.set(id, chain);
  }

  for (const [key, doc] of table('timer')) {
    const t = doc as unknown as { upMs: number; seq: number; kind: string; args: (string | number | null)[] };
    core.timer({ upMs: t.upMs, seq: t.seq, key, kind: t.kind, args: [...t.args], cancelled: false });
  }

  // What the store holds is what is written: nothing of the load is a change.
  const c = u.changed;
  c.keys.clear();
  c.tables.clear();
  c.rows.clear();
  c.mirrors.clear();
  for (const name of DIRECTORY_TABLES) {
    // (The host's tables are the host's to remember: ./host.ts.)
    if (HOST_TABLES.includes(name) || (!(OWN_DOCUMENTS as readonly DirectoryTable[]).includes(name) && (DOCUMENT_TABLES as readonly DirectoryTable[]).includes(name))) continue;
    const compared = !UNCOMPARED.includes(name);
    const written = new Map<string, string>();
    for (const [key, doc] of stored.rows.get(name) ?? []) written.set(key, compared ? docText(doc) : '');
    c.written.set(name, written);
  }
}
