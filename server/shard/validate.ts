/**
 * A CLIENT'S MESSAGE IS VALIDATED WHOLE BEFORE IT TOUCHES STATE (review 2 of server-persistence, finding 1, and the lead's
 * law of 2026-12-15: (i) every id, name and key a client can state is looked up in a Map or by an own-property test against
 * the set it must belong to - never by indexing a plain object -, and a message that fails is refused to its sender with a
 * reason and counted against her; (ii) nothing a client can send reaches a throw in the pass).
 *
 * WHAT WENT WRONG: the library's tables (`defs.sites`, `defs.vehicles`, `defs.bodies`, `defs.resources`) are plain objects,
 * and `defs.sites['constructor']` is the function `Object`: a `spawn` naming the site `constructor` threw inside the
 * shard's pass (`padGround`), and a pass that throws is the process's end (`fatal`).
 *
 * THE BOUNDARY: `refusalOf` below, called by the shard's core for every message of a session BEFORE the message is
 * carried out (`ShardCore.carryOut`, case `client`). It only reads (the library, the directory's records through Maps); a
 * message it refuses has changed nothing anywhere - the directory, an island, the shard's own caches - and its sender is
 * told why (a request with an answer: its `entered` or `cmd` refused with the reason; an input: `drop`; a message with no
 * answer of its own - `target`, `subscribe`, `names`, `resync`, `enterCancel` - the shard's log and the account's count).
 * PAST IT a throw is no client's: what the message names is the library's and the directory's own, and a throw there is
 * the server's state or code at fault - the process says `fatal` and restarts from the store, whose batches are whole
 * (the persistence design: a kill at any point leaves a prefix of whole batches). That a client cannot get there is held
 * by tests/unit/server/hostileSweep.test.ts: every message kind the shard carries, every field with the hostile values,
 * against the product's isolate.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { QUICK_PHRASES } from '@/core/contracts/net';
import type { EnterRequest, LoadRequest } from '@/core/contracts/things';
import type { ClientMessage, ManageMessage } from '@/core/contracts/wire';

import { padsOf } from '@/core/defs/sites';
import { shipNameRefusal } from '../gate/callsign';

/** THE ONE LOOKUP BY A NAME THAT CAME OVER THE WIRE: the table's own entry, never one of its prototype's. */
export function own<T>(table: Readonly<Record<string, T>>, id: string): T | undefined {
  return typeof id === 'string' && Object.hasOwn(table, id) ? table[id] : undefined;
}

/** The most entries a list of ids in one message may name (`names`, `subscribe`): what a screen shows, not a dump of the directory. */
const LIST_MAX = 256;

/** No place anybody looks at is further from its body than this, m: beyond it the sums of a view are no numbers. */
const FARTHEST = 1e15;

/** Whether `x` is a whole number a tick or a count can be (the codec admits any finite float64 where it carries one). */
const whole = (x: number): boolean => Number.isSafeInteger(x);

/**
 * Why a session's message may NOT be carried out (null: it may). Pure: reads the library and the directory's clocks (a Map:
 * a clock a message names must be one). Ownership and the rules of the universe stay the directory's to answer, with
 * their own reasons: this says only that every name in the message names something of the set it must belong to, and
 * every number is one the message's field can mean.
 */
export function refusalOf(m: ClientMessage, defs: DefLibrary, clocks: ReadonlyMap<string, unknown>): string | null {
  switch (m.type) {
    case 'enter':
      return enterRefusal(m.request, defs, clocks);
    case 'manage':
      return manageRefusal(m.ask, defs);
    case 'subscribe': {
      const c = m.change;
      if ((c.censusBodies?.length ?? 0) > LIST_MAX) return 'Too many names in one subscription';
      for (const id of c.censusBodies ?? []) if (!own(defs.bodies, id)) return `No such body: ${id}`;
      if (c.relevantDistance !== undefined && !(Number.isFinite(c.relevantDistance) && c.relevantDistance >= 0)) return 'The relevant distance is no distance';
      return null;
    }
    case 'names':
      return m.vessels.length + m.accounts.length > LIST_MAX ? 'Too many names in one request' : null;
    case 'act':
      if (!whole(m.tick)) return 'The act names no tick';
      return (m.arg.kind === 'number' || m.arg.kind === 'partNumber') && !Number.isFinite(m.arg.value) ? 'The act names no number' : null;
    case 'want':
      return m.docs.length > LIST_MAX ? 'Too many documents in one request' : null;
    case 'time': {
      if (!whole(m.tick)) return 'The request names no tick';
      const q = m.request;
      if ((q.kind === 'warpTo' || q.kind === 'jumpToTick') && !whole(q.tick)) return 'The request names no tick';
      if (q.kind === 'meet' && !whole(q.atTick)) return 'The request names no tick';
      if (q.kind === 'setRate' && !(whole(q.warpIndex) && q.warpIndex >= 0)) return 'No such warp level';
      if (q.kind === 'jumpToClock' && !clocks.has(q.clockId)) return `No such clock: ${q.clockId}`;
      return null;
    }
    case 'input':
      for (const s of m.samples) if (!whole(s.applyTick)) return 'An input names no tick';
      return null;
    case 'view': {
      if (m.view.mode !== 'free') return null;
      const { clock, frame, pos, vel } = m.view;
      if (!clocks.has(clock)) return `No such clock: ${clock}`;
      if (frame.kind !== 'part' && !own(defs.bodies, frame.body)) return `No such body: ${frame.body}`;
      return [...pos, ...vel].every((x) => Math.abs(x) <= FARTHEST) ? null : 'The view is at no place';
    }
    case 'quick':
      return own(QUICK_PHRASES, m.phrase) === undefined ? 'No such phrase' : null;
    case 'resync':
      return whole(m.island) && whole(m.epoch) ? null : 'No such island';
    default:
      return null;
  }
}

/** Longer than any id or name of the directory: what is looked up by it is a name, not a flood. */
const NAME_MAX = 200;
const isName = (x: unknown): boolean => typeof x === 'string' && x !== '' && x.length <= NAME_MAX;


/** Where somebody asks to be, by the names in it (`refusalOf`). What a person or a craft is called is asked of the directory, which looks it up in a Map. */
function enterRefusal(r: EnterRequest, defs: DefLibrary, clocks: ReadonlyMap<string, unknown>): string | null {
  if (r.kind === 'last') return null;
  // (One that waits for its ship is known all the same: another stands in for it.)
  if (r.kind === 'place') return defs.world && (own(defs.world.places, r.place) ?? own(defs.world.waiting, r.place)) !== undefined ? null : `No such place: ${r.place}`;
  if (r.kind === 'beside') return isName(r.account) ? null : 'The request names nobody';
  if (r.kind === 'station') return isName(r.craft) && (r.station === undefined || isName(r.station)) ? null : 'The request names no station';
  if (r.owner !== undefined && !isName(r.owner)) return 'The launch names no owner';
  const site = own(defs.sites, r.site);
  if (!site) return `No such site: ${r.site}`;
  if (r.pad !== null && !padsOf(site).some((p) => p.id === r.pad)) return `No such pad at ${site.id}: ${r.pad}`;
  if (!own(defs.vehicles, r.vehicle)) return `No such vehicle: ${r.vehicle}`;
  if (r.slot.kind === 'cohort' && !whole(r.slot.tick)) return 'The launch slot names no tick';
  if (r.slot.kind === 'clock' && !clocks.has(r.slot.clockId)) return `No such clock: ${r.slot.clockId}`;
  // (Every player reads it: in the list of pilots, over the ship, in the news.)
  return shipNameRefusal(r.name) ?? loadRefusal(r.load ?? [], defs);
}

/** What rides in a launch, by the names in it. (Whether there is such a bay, and whether it all fits, is the launch's own question: `composeLaunch`.) */
function loadRefusal(load: readonly LoadRequest[], defs: DefLibrary): string | null {
  for (const l of load) {
    if (!own(defs.vehicles, l.vehicle)) return `No such vehicle: ${l.vehicle}`;
    const no = (l.name === undefined ? null : shipNameRefusal(l.name)) ?? loadRefusal(l.load ?? [], defs);
    if (no !== null) return no;
  }
  return null;
}

/** What somebody asks of the directory, by the names in it (`refusalOf`). */
function manageRefusal(ask: ManageMessage['ask'], defs: DefLibrary): string | null {
  switch (ask.kind) {
    case 'settlement':
      return null;
    case 'thing':
      if (!isName(ask.craft) || (ask.owner !== undefined && !isName(ask.owner))) return 'The request names no craft';
      return ask.name === undefined ? null : shipNameRefusal(ask.name);
    case 'claim':
    case 'scrap':
      return isName(ask.craft) ? null : 'The request names no craft';
    case 'crew':
      if (ask.crew !== null && !isName(ask.crew)) return 'The request names no crew';
      if ([ask.invite, ask.remove, ask.lead].some((a) => a !== undefined && !isName(a))) return 'The request names nobody';
      return ask.name === undefined ? null : shipNameRefusal(ask.name);
    case 'prepare':
  }
  if (!own(defs.vehicles, ask.vehicle)) return `No such vehicle: ${ask.vehicle}`;
  const site = own(defs.sites, ask.site);
  if (!site) return `No such site: ${ask.site}`;
  if (ask.pad !== null && !padsOf(site).some((p) => p.id === ask.pad)) return `No such pad: ${ask.pad}`;
  return shipNameRefusal(ask.name);
}
