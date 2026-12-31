/**
 * THE AUDIT OF THE RESTORE (review 1, finding 3): a directory and the directory restored from its store are
 * compared MEMBER BY MEMBER, generically: every own member of `UniverseCore` and of every record it reaches,
 * maps by key and sets by member whatever their order. A member that is neither written ahead nor derived at
 * the restore shows here, with its path, whoever added it and whenever.
 *
 * What is NOT compared is named in `TRANSIENT`, each with its reason: that list is "what is deliberately not
 * stored" (hand-off, "the storage contract").
 *
 * `auditing(rig)` makes a rig audit itself after every batch, every `run` and every drain of its effects when
 * the environment says `RESTORE_AUDIT=1` (the gate: `RESTORE_AUDIT=1 npx vitest run tests/universe`); a
 * difference throws in the test that made it.
 */
import type { UniverseRules } from '@/core/contracts/net';
import type { StoredUniverse } from '@/core/contracts/universe';
import type { DefLibrary } from '@/core/contracts/defs';
import type { BodySystem } from '@/sim/bodies/bodySystem';
import { ManualTime, MemoryStorage } from '@/universe/memory';
import { padsOf } from '@/universe/pads';
import { Universe, restoreUniverse } from '@/universe/universe';

/** Members that are not state of the directory: what it is given, what it derives lazily, what is true inside one call only. */
const TRANSIENT: Record<string, string> = {
  defs: 'given',
  system: 'given',
  time: 'given',
  storage: 'given',
  terrainHeight: 'given',
  craftIds: 'given (the default source counts in `craftIssued`, which is compared)',
  issuedIds: 'a view of `vessels` and `goneIds`',
  changed: 'what the next batch writes: empty after a batch; `written` is a copy of the store',
  pending: 'the events of the next batch: empty after a batch',
  upOverride: 'set inside `run` only',
  screenWork: 'a count for an operator',
  shellLog: 'for kept screenings: a cache',
  shellSeq: 'for kept screenings: a cache',
  towns: 'said by whoever keeps the towns',
  hostJournals: 'said by the host that is attached',
  present: 'what the attached host sees',
  timers: 'compared as `timerByKey` (the heap holds cancelled timers too)',
  restoredAt: 'that this directory was restored, and from which batch: until `restarted` is said',
  rowWatch: 'the sets of `changed`',
  roster: 'read of the library; what it keeps is worked out again',
  strips: 'since when something stands on a strip: it stands there a minute more after a restart',
};

/** Members of the records that are not state, wherever they are. */
const TRANSIENT_OF_RECORDS: Record<string, string> = {
  planning: 'a clock: true inside `planClock` only',
  refused: 'an island: which refused calls are journaled already (a restart journals one once more)',
  cpuSpent: 'an account: the CPU books of 26, of a clock a restart does not have',
  work: 'a chain: what it cost to compute',
  mark: 'the watcher of a `RecordMap`',
  watch: 'a row: the sets it tells its changes to',
};

/** Derived maps of sets in which an empty set and no set are the same thing. */
const EMPTY_IS_ABSENT = new Set(['fateWatch', 'shells', 'owned']);

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Map) && !(v instanceof Set);

function diff(a: unknown, b: unknown, path: string, out: string[], name = ''): void {
  if (out.length >= 12) return;
  if (typeof a === 'function' || typeof b === 'function') return;
  if (a instanceof Map && b instanceof Map) {
    const drop = EMPTY_IS_ABSENT.has(name);
    const keep = (m: Map<unknown, unknown>): string[] => [...m.entries()].filter(([, v]) => !(drop && v instanceof Set && v.size === 0)).map(([k]) => String(k)).sort();
    const ka = keep(a);
    const kb = keep(b);
    if (ka.join('\n') !== kb.join('\n')) {
      out.push(`${path}: keys differ: only before [${ka.filter((k) => !kb.includes(k)).slice(0, 5).join(', ')}], only restored [${kb.filter((k) => !ka.includes(k)).slice(0, 5).join(', ')}]`);
      return;
    }
    for (const k of ka) diff(a.get(k), b.get(k), `${path}[${k}]`, out);
    return;
  }
  if (a instanceof Set && b instanceof Set) {
    const sa = [...a].map(String).sort().join(',');
    const sb = [...b].map(String).sort().join(',');
    if (sa !== sb) out.push(`${path}: set {${sa.slice(0, 120)}} restored as {${sb.slice(0, 120)}}`);
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      out.push(`${path}: length ${a.length} restored as ${b.length}`);
      return;
    }
    for (let i = 0; i < a.length; i++) diff(a[i], b[i], `${path}[${i}]`, out);
    return;
  }
  if (isPlain(a) && isPlain(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of [...keys].sort()) {
      if (path === '' ? k in TRANSIENT : k in TRANSIENT_OF_RECORDS) continue;
      if (a[k] === undefined && b[k] === undefined) continue;
      diff(a[k], b[k], path === '' ? k : `${path}.${k}`, out, k);
    }
    return;
  }
  if (!Object.is(a, b)) out.push(`${path}: ${show(a)} restored as ${show(b)}`);
}

const show = (v: unknown): string => {
  if (v instanceof Map) return `Map(${v.size})`;
  if (v instanceof Set) return `Set(${v.size})`;
  const s = typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);
  return s.length > 120 ? `${s.slice(0, 120)}...` : s;
};

/** The members in which a directory and another differ, as `path: before restored as after` (at most twelve). Empty when they hold the same. */
export function stateDiff(a: Universe, b: Universe): string[] {
  const out: string[] = [];
  // (Pads are made from the site files the first time anybody asks: having asked is no state.)
  if (a.pads.size > 0) padsOf(b);
  else if (b.pads.size > 0) padsOf(a);
  const core = (u: Universe): Record<string, unknown> => {
    const o: Record<string, unknown> = { ...(u as unknown as Record<string, unknown>) };
    // The heap as what is armed: key, up-time, order, kind, arguments.
    o.timerByKey = new Map([...(o.timerByKey as Map<string, { upMs: number; seq: number; kind: string; args: unknown[] }>).entries()].map(([k, t]) => [k, { upMs: t.upMs, seq: t.seq, kind: t.kind, args: t.args }]));
    return o;
  };
  diff(core(a), core(b), '', out);
  return out;
}

export interface Restorable {
  u: Universe;
  time: ManualTime;
  storage: MemoryStorage;
  defs: DefLibrary;
  system: BodySystem;
}

/** A directory made from what a store holds, on clocks of its own that stand where `time` stands. */
export function restoredFrom(rg: Pick<Restorable, 'defs' | 'system' | 'time'>, stored: StoredUniverse, rules: UniverseRules, epochTick = 0): { u: Universe; time: ManualTime; storage: MemoryStorage } {
  const time = new ManualTime(rg.time.upMs(), rg.time.wallMs());
  // (The store of the restored directory is the store that was read: it holds what was written before and takes what is written from here.)
  const storage = new MemoryStorage(Infinity, stored);
  const u = restoreUniverse({ defs: rg.defs, system: rg.system, rules, time, storage, epochTick }, stored);
  return { u, time, storage };
}

/** Write what is pending, restore from the store, compare. Returns the differences. */
export function auditRestore(rg: Restorable): string[] {
  rg.u.flush();
  const stored = rg.storage.read();
  if (!stored) return [];
  return stateDiff(rg.u, restoredFrom(rg, stored, rg.u.rules).u);
}

let audits = 0;
/** How many audits ran in this process (a suite that asked for them and ran none proves nothing). */
export const auditCount = (): number => audits;

/** Under `RESTORE_AUDIT=1`: the rig audits itself after every `flush`, `run` and `drainEffects`. `every`: only each n-th time (a large universe). */
export function auditing<R extends Restorable>(rg: R, every = Number(process.env.RESTORE_AUDIT_EVERY ?? 1)): R {
  if (process.env.RESTORE_AUDIT !== '1') return rg;
  const u = rg.u as unknown as Record<string, (...args: unknown[]) => unknown>;
  let busy = false;
  let n = 0;
  const check = (): void => {
    // (Under a host of real islands the directory is flushed, run and drained at every tick of every island: every 97th time is looked at.)
    if (busy || ++n % (rg.u.hostJournals ? Math.max(every, 97) : every) !== 0) return;
    busy = true;
    try {
      const d = auditRestore(rg);
      audits++;
      if (d.length > 0) throw new Error(`restore audit: the directory restored from its store differs:\n  ${d.join('\n  ')}`);
    } finally {
      busy = false;
    }
  };
  for (const name of ['flush', 'run', 'drainEffects']) {
    const inner = u[name]!.bind(rg.u);
    u[name] = (...args: unknown[]): unknown => {
      const out = inner(...args);
      check();
      return out;
    };
  }
  return rg;
}
