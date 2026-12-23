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
 * told why (a request with an answer: its `seat` or `cmd` refused with the reason; an input: `drop`; a message with no
 * answer of its own - `target`, `subscribe`, `names`, `resync`, `spawnCancel` - the shard's log and the account's count).
 * PAST IT a throw is no client's: what the message names is the library's and the directory's own, and a throw there is
 * the server's state or code at fault - the process says `fatal` and restarts from the store, whose batches are whole
 * (the persistence design: a kill at any point leaves a prefix of whole batches). That a client cannot get there is held
 * by tests/unit/server/hostileSweep.test.ts: every message kind the shard carries, every field with the hostile values,
 * against the product's isolate.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { QUICK_PHRASES, type ClientMessage, type WireCommand } from '@/core/contracts/net';
import { padsOf } from '@/core/defs/sites';
import { shipNameRefusal } from '../gate/callsign';

/** THE ONE LOOKUP BY A NAME THAT CAME OVER THE WIRE: the table's own entry, never one of its prototype's. */
export function own<T>(table: Readonly<Record<string, T>>, id: string): T | undefined {
  return typeof id === 'string' && Object.hasOwn(table, id) ? table[id] : undefined;
}

/** The most entries a list of ids in one message may name (`names`, `subscribe`): what a screen shows, not a dump of the directory. */
const LIST_MAX = 256;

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
    case 'spawn': {
      const r = m.request;
      const site = own(defs.sites, r.site);
      if (!site) return `No such site: ${r.site}`;
      if (!site.pads.some((p) => p.id === r.pad)) return `No such pad at ${site.id}: ${r.pad}`;
      if (!own(defs.vehicles, r.vehicleId)) return `No such vehicle: ${r.vehicleId}`;
      if (r.mission !== undefined && !own(defs.scenarios, r.mission)) return `No such mission: ${r.mission}`;
      if (r.slot.kind === 'cohort' && !whole(r.slot.tick)) return 'The launch slot names no tick';
      if (r.slot.kind === 'clock' && !clocks.has(r.slot.clockId)) return `No such clock: ${r.slot.clockId}`;
      // (Every player reads it: in the list of pilots, over the ship, in the news.)
      return shipNameRefusal(r.name);
    }
    case 'attach':
      // (A seat on a clock the directory does not hold is no seat: refused here, where the directory would pass over the name.)
      return m.clockId !== null && !clocks.has(m.clockId) ? `No such clock: ${m.clockId}` : null;
    case 'subscribe': {
      const c = m.change;
      for (const id of c.padSites ?? []) if (!own(defs.sites, id)) return `No such site: ${id}`;
      for (const id of c.censusBodies ?? []) if (!own(defs.bodies, id)) return `No such body: ${id}`;
      if ((c.padSites?.length ?? 0) > LIST_MAX || (c.censusBodies?.length ?? 0) > LIST_MAX) return 'Too many names in one subscription';
      if (c.relevantDistance !== undefined && !(Number.isFinite(c.relevantDistance) && c.relevantDistance >= 0)) return 'The relevant distance is no distance';
      return null;
    }
    case 'names':
      return m.vessels.length + m.accounts.length > LIST_MAX ? 'Too many names in one request' : null;
    case 'command':
      if (!whole(m.tick)) return 'The command names no tick';
      return commandRefusal(m.command, defs);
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
    case 'quick':
      return own(QUICK_PHRASES, m.phrase) === undefined ? 'No such phrase' : null;
    case 'resync':
      return whole(m.island) && whole(m.epoch) ? null : 'No such island';
    default:
      return null;
  }
}

/** A command's names and numbers (`refusalOf`). */
function commandRefusal(c: WireCommand, defs: DefLibrary): string | null {
  switch (c.kind) {
    case 'transfer':
      if (!own(defs.resources, c.resource)) return `No such resource: ${c.resource}`;
      return Number.isFinite(c.rate) ? null : 'The transfer names no rate';
    case 'advanceLimit':
      return Number.isFinite(c.seconds) && c.seconds >= 0 ? null : 'The limit names no time';
    case 'rename':
      return shipNameRefusal(c.name);
    case 'prepare': {
      if (!own(defs.vehicles, c.vehicleId)) return `No such vehicle: ${c.vehicleId}`;
      const site = own(defs.sites, c.site);
      if (!site) return `No such site: ${c.site}`;
      if (c.pad !== null && !padsOf(site).some((p) => p.id === c.pad)) return `No such pad: ${c.pad}`;
      return shipNameRefusal(c.name);
    }
    default:
      return null;
  }
}
