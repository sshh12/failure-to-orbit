/**
 * The model-based fuzzer of ARCHITECTURE 28.2: thousands of random sequences of spawn, warp, jump, hold,
 * attach, link, admit, reserve, claim, dock, undock, logout, crash and expiry against one small universe
 * each, with the invariants checked after EVERY operation:
 *
 *   heads never decrease; one holder and at most one reservation per vessel; no interaction between
 *   vessels on different clocks; no touch without a reservation; no claim outside a solid window or past a
 *   carry limit; no jump arrival with a predicted approach inside Ra + Rb + 50 m within 30 s; no U5 pair
 *   overlapping for more than 30 s; pad slots never overlap; vessel ids unique and never reused; no clock
 *   past the lead cap; the passive count and the indexes agree with the rows.
 *
 * A failing sequence prints its seed and its operations. `FUZZ_SEQUENCES` overrides the count (the gate
 * runs 10,000).
 */
import { appendFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import type { PersonDoc } from '@/core/contracts/person';
import { v3, type Vec3 } from '@/core/math/vec3';
import { pileOf } from '@/universe/footprint';
import { padsOf } from '@/universe/pads';
import type { Effect, VehicleFacts } from '@/universe/records';
import type { TimeRequest } from '@/core/contracts/net';
import { carryLimit, mayInteract, solidWindow } from '@/universe/solid';
import { encodeDoc } from '@/universe/stored';
import type { Universe } from '@/universe/universe';
import { restoredFrom } from './restore-audit';
import { TPS, aboutBody, at, beside, circular, coast, craft, LENT, rig, rulesWith, type Rig } from './fixtures';
import { lookAtPads, padFaults, padWatch, padWatchReset, type PadWatch } from './padView';

const SEQUENCES = Number(process.env.FUZZ_SEQUENCES ?? 10_000);
/** The pad crowd (below): sequences that are almost all pad operations, on pad rules of seconds. */
const PAD_SEQUENCES = Number(process.env.FUZZ_PAD_SEQUENCES ?? 1_000);
/** Sequences of piles on the ground with people in them. */
const PILE_SEQUENCES = Number(process.env.FUZZ_PILE_SEQUENCES ?? 1_000);
/** Sequences of each lane that are run a second time with the directory killed and restored every few operations (the gate runs 1,000). */
const RESTORE_SEQUENCES = Number(process.env.FUZZ_RESTORE_SEQUENCES ?? 60);
/** The first seed (a failing seed is re-run alone with FUZZ_FROM=<seed> FUZZ_SEQUENCES=1). */
const FROM = Number(process.env.FUZZ_FROM ?? 1);
const OPS = 120;
const ACCOUNTS = ['ann', 'bob', 'cat', 'dan'];
const LIGHT: VehicleFacts = { vehicleId: 'light-test', massKg: 40_000, diameter: 2, radius: 12, command: true };

function rng(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0;
  return () => {
    s = (Math.imul(s ^ (s >>> 15), 2246822507) + 0x9e3779b9) >>> 0;
    s = Math.imul(s ^ (s >>> 13), 3266489909) >>> 0;
    return ((s ^= s >>> 16) >>> 0) / 4294967296;
  };
}

interface Model {
  rg: Rig;
  next: () => number;
  log: string[];
  heads: Map<string, number>;
  /** The live tick of the last look at them, and what the directory had told by then. */
  live: number;
  told: { effects: Effect[]; count: number };
  ever: Set<string>;
  n: number;
  reqId: number;
  /** A jump that was accepted: the vessel and the tick it arrived at, to check the arrival rule against. `home`: it came home, where ships of its own company may be nearer. */
  arrivals: { vesselId: string; tick: number; home?: true }[];
  /** What a player sees of the pads (./padView.ts): looked at after every operation, its faults counted, not thrown. */
  pads: PadWatch;
  seed: number;
  /**
   * The lane of the restore: THE MODEL'S OWN CHOICES do not read the order of the directory's maps (a restored
   * directory holds them in key order): it picks from, and walks, lists in id order. (The other lanes keep the
   * order things happened in: their sequences are the sequences of every gate so far.)
   */
  ordered: boolean;
}

const nameOf = (x: unknown): string => (typeof x === 'string' ? x : x === null || typeof x !== 'object' ? String(x) : String((x as { id?: string; key?: string; vesselId?: string }).id ?? (x as { key?: string }).key ?? (x as { vesselId?: string }).vesselId ?? ''));
/** A list as the model walks it: as it is, or by id in the lane of the restore. */
const inOrder = <T>(m: Model, list: Iterable<T>): T[] => (m.ordered ? [...list].sort((a, b) => (nameOf(a) < nameOf(b) ? -1 : nameOf(a) > nameOf(b) ? 1 : 0)) : [...list]);
const pickOf = <T>(m: Model, list: readonly T[]): T | undefined => {
  const from = inOrder(m, list);
  return from[Math.floor(m.next() * from.length)];
};

/** The hub every vessel is born near: a high clear orbit, so that warps and jumps are allowed and vessels meet. */
function hub(rg: Rig, tick: number): { r: Vec3; v: Vec3 } {
  return coast(rg, circular(rg.mu, 30_000_000, 0.4), 0, tick);
}

function stateOf(rg: Rig, id: string, tick: number): { r: Vec3; v: Vec3 } | null {
  const rec = rg.u.vessels.get(id);
  if (!rec || rec.landed) return null;
  const s = aboutBody(rg, rec, Math.max(tick, rec.headTick));
  return s ? { r: s.r, v: s.v } : null;
}

/** Report an island at the tick of its clock, every vessel where its coast puts it. */
/**
 * A time request of a pilot, with THE INVARIANT OF U11 (review 1, finding 20 (a)): a vessel that is in contact or
 * in soft capture, in an island, when its pilot asks is on the SAME clock afterwards, whatever was answered. A
 * departure during contact is never granted (`clockPlan.mayLeave`: a rate request on a clock the pilot does not
 * hold, a jump onto another clock and a hold all fork), and the host of a clock moves the clock, not the vessel.
 */
function timed(m: Model, account: string, tick: number, request: TimeRequest): ReturnType<Universe['timeRequest']> {
  const u = m.rg.u;
  const p = u.pilots.get(account);
  const rec = p && p.vesselId !== null ? u.vessel(p.vesselId) : null;
  const before = rec && rec.islandId !== null && (rec.inContact || rec.softCapture) ? rec.clockId : null;
  const answer = u.timeRequest(account, tick, request);
  if (rec && before !== null && u.vessel(rec.id) && rec.clockId !== before) throw new Error(`${rec.id} was in contact on clock ${before} and is on ${rec.clockId} after ${account}'s ${request.kind} (U11: no departure during contact)`);
  return answer;
}

function reportIsland(m: Model, islandId: string, flags: { integrated?: boolean; inContact?: boolean } = {}): void {
  const { rg } = m;
  const island = rg.u.islands.get(islandId);
  const clock = island ? rg.u.clocks.get(island.clockId) : null;
  if (!island || !clock) return;
  const tick = Math.max(island.tick, Math.min(rg.u.tickOf(clock), island.mergeTick ?? Infinity));
  const reports = [];
  for (const id of inOrder(m, island.vessels)) {
    const rec = rg.u.vessels.get(id);
    if (!rec) continue;
    if (rec.landed) {
      reports.push({ vesselId: id, bodyId: rec.bodyId, landed: true, r: { x: rec.x, y: rec.y, z: rec.z }, v: v3.zero(), integrated: flags.integrated ?? rec.integrated, inContact: flags.inContact ?? rec.inContact, softCapture: false, replan: false });
      continue;
    }
    const s = coast(rg, { r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } }, rec.headTick, tick);
    reports.push(at(id, rec.bodyId, s, { integrated: flags.integrated ?? rec.integrated, inContact: flags.inContact ?? rec.inContact }));
  }
  rg.u.report(island.id, island.epoch, tick, reports);
}

const OPERATIONS: [string, number, (m: Model) => void][] = [
  ['ship', 5, (m) => {
    const owner = pickOf(m, [...ACCOUNTS, null]) ?? null;
    const live = m.rg.u.liveTick();
    let tick = live + Math.round((m.next() - 0.3) * 4000) * TPS;
    let centre = hub(m.rg, tick);
    // More often than not beside a vessel some island holds, at or before that island's tick: what islands meet.
    const island = pickOf(m, [...m.rg.u.islands.values()]);
    const member = island ? m.rg.u.vessels.get(inOrder(m, island.vessels)[0] ?? '') : null;
    if (island && member && !member.landed && m.next() < 0.6) {
      const here = stateOf(m.rg, member.id, island.tick);
      if (here) {
        tick = island.tick - Math.round(m.next() * m.next() * 600) * TPS;
        centre = coast(m.rg, here, island.tick, tick);
      }
    }
    const reach = m.next() < 0.5 ? 300 : 1600;
    const s = beside(centre, { x: (m.next() - 0.5) * reach, y: (m.next() - 0.5) * reach, z: (m.next() - 0.5) * 200 }, { x: (m.next() - 0.5) * 2, y: (m.next() - 0.5) * 2, z: 0 });
    const id = `v${m.n++}`;
    m.rg.u.addPassive({ id, kind: owner ? 'ship' : 'debris', crafts: [craft(id, owner, { command: owner !== null, station: m.next() < 0.2, advanceLimit: m.next() < 0.2 ? Math.round(m.next() * 5000) : null })], tick, bodyId: m.rg.earth, landed: false, r: s.r, v: s.v, radius: 2 + m.next() * 6, massKg: 5000 }, 'live');
    m.log.push(`ship ${id} of ${owner} at ${tick - live}`);
  }],
  ['attach', 6, (m) => {
    const account = pickOf(m, ACCOUNTS)!;
    m.rg.u.connect(account);
    const mine = [...(m.rg.u.owned.get(account) ?? [])];
    const id = pickOf(m, mine);
    if (!id) return;
    const clockId = m.next() < 0.4 ? pickOf(m, [...m.rg.u.clocks.keys()]) ?? null : null;
    const a = m.rg.u.attach(account, id, clockId);
    m.log.push(`attach ${account} ${id} ${clockId} -> ${a.ok ? a.clockId : a.reason}`);
  }],
  ['rate', 6, (m) => {
    const account = pickOf(m, ACCOUNTS)!;
    const p = m.rg.u.pilots.get(account);
    const clock = p?.clockId ? m.rg.u.clocks.get(p.clockId) : null;
    if (!clock) return;
    const a = timed(m, account, m.rg.u.tickOf(clock), { kind: 'setRate', warpIndex: Math.floor(m.next() * WARP_LEVELS.length) });
    m.log.push(`rate ${account} -> ${a.ok ? a.rate : a.reason}`);
  }],
  ['jump', 5, (m) => {
    const account = pickOf(m, ACCOUNTS)!;
    const p = m.rg.u.pilots.get(account);
    const clock = p?.clockId ? m.rg.u.clocks.get(p.clockId) : null;
    if (!p || !clock) return;
    const tick = m.rg.u.tickOf(clock);
    const to = tick + Math.round(m.next() * m.next() * 86400 * 40) * TPS + 1;
    const a = timed(m, account, tick, { kind: 'jumpToTick', tick: to });
    if (a.ok && p.vesselId) m.arrivals.push({ vesselId: p.vesselId, tick: to });
    m.log.push(`jump ${account} +${to - tick} -> ${a.ok ? 'ok' : a.reason}`);
  }],
  ['jumpClock', 3, (m) => {
    const account = pickOf(m, ACCOUNTS)!;
    const p = m.rg.u.pilots.get(account);
    const clock = p?.clockId ? m.rg.u.clocks.get(p.clockId) : null;
    const to = pickOf(m, [...m.rg.u.clocks.keys()]);
    if (!clock || !to) return;
    const a = timed(m, account, m.rg.u.tickOf(clock), { kind: 'jumpToClock', clockId: to });
    m.log.push(`jumpClock ${account} ${to} -> ${a.ok ? 'ok' : a.reason}`);
  }],
  ['hold', 2, (m) => {
    const account = pickOf(m, ACCOUNTS)!;
    const p = m.rg.u.pilots.get(account);
    const clock = p?.clockId ? m.rg.u.clocks.get(p.clockId) : null;
    if (!p || !clock) return;
    const a = timed(m, account, m.rg.u.tickOf(clock), { kind: 'hold', on: !p.holding });
    m.log.push(`hold ${account} ${!p.holding} -> ${a.ok ? 'ok' : a.reason}`);
  }],
  ['link', 2, (m) => {
    const a = pickOf(m, ACCOUNTS)!;
    const b = pickOf(m, ACCOUNTS)!;
    const pa = m.rg.u.pilots.get(a);
    if (!pa || a === b) return;
    const ask = m.rg.u.timeRequest(a, pa.lastStampedTick, m.next() < 0.7 ? { kind: 'link', accountId: b } : { kind: 'follow', accountId: b });
    if (ask.proposalId && m.rg.u.pilots.has(b)) m.rg.u.timeRequest(b, 0, { kind: 'reply', proposalId: ask.proposalId, accept: m.next() < 0.7 });
    m.log.push(`link ${a} ${b}`);
  }],
  ['advance', 2, (m) => {
    const account = pickOf(m, ACCOUNTS)!;
    const p = m.rg.u.pilots.get(account);
    const clock = p?.clockId ? m.rg.u.clocks.get(p.clockId) : null;
    const target = pickOf(m, [...m.rg.u.vessels.keys()]);
    if (!clock || !target) return;
    const a = m.rg.u.timeRequest(account, m.rg.u.tickOf(clock), { kind: 'askAdvance', vesselId: target });
    if (a.proposalId) for (const other of ACCOUNTS) if (m.rg.u.pilots.has(other) && m.next() < 0.6) m.rg.u.timeRequest(other, 0, { kind: 'reply', proposalId: a.proposalId, accept: m.next() < 0.8 });
    m.log.push(`advance ${account} ${target} -> ${a.ok ? 'asked' : a.reason}`);
  }],
  ['wait', 10, (m) => {
    const seconds = m.next() < 0.7 ? m.next() * 3 : m.next() * 40;
    m.rg.wait(seconds);
    for (const id of inOrder(m, m.rg.u.islands.keys())) reportIsland(m, id);
    m.log.push(`wait ${seconds.toFixed(2)}`);
  }],
  ['flags', 2, (m) => {
    const id = pickOf(m, [...m.rg.u.islands.keys()]);
    if (!id) return;
    const flags = { integrated: m.next() < 0.4, inContact: m.next() < 0.15 };
    reportIsland(m, id, flags);
    m.log.push(`flags ${id} ${JSON.stringify(flags)}`);
  }],
  ['claim', 9, (m) => {
    const island = pickOf(m, [...m.rg.u.islands.values()]);
    const passive = [...m.rg.u.vessels.values()].filter((r) => r.status === 'passive' && !r.landed);
    if (!island || passive.length === 0) return;
    // Mostly the passive vessel nearest the island (that is what an island meets), sometimes any.
    let rec = pickOf(m, passive)!;
    const member = m.rg.u.vessels.get(inOrder(m, island.vessels)[0] ?? '');
    const taken = passive.filter((r) => r.reservation !== null && r.reservation.islandId !== island.id);
    // Sometimes a vessel another island has reserved: the loser's path.
    if (taken.length > 0 && m.next() < 0.3) rec = pickOf(m, taken)!;
    else if (member && m.next() < 0.75) {
      let best = Infinity;
      for (const candidate of passive) {
        const sep = candidate.headTick <= island.tick ? m.rg.u.separation(member, candidate, island.tick) : null;
        if (sep && sep.distance < best) {
          best = sep.distance;
          rec = candidate;
        }
      }
    }
    const a = m.rg.u.admit(island.id, rec.id);
    let line = `admit ${island.id} ${rec.id} -> ${a.ok ? 'ok' : a.reason}`;
    if (island.copies.has(rec.id) && m.next() < 0.8) {
      const r = m.rg.u.reserve(island.id, m.next() < 0.05 ? island.epoch - 1 : island.epoch, rec.id);
      line += `; reserve -> ${r.ok ? 'ok' : r.reason}`;
      if (r.ok) {
        // No claim outside a solid window: checked against the window computed afresh.
        const party = new Set<string>();
        for (const p of m.rg.u.pilots.values()) if (p.vesselId && island.vessels.has(p.vesselId)) party.add(p.accountId);
        const w = solidWindow(m.rg.u, rec, party.size > 0 ? party : null, island.tick);
        const widest = solidWindow(m.rg.u, rec, new Set(ACCOUNTS), island.tick);
        if (island.tick < rec.headTick || island.tick > widest.toTick) throw new Error(`a reservation of ${rec.id} was granted outside its solid window (${w.toTick})`);
      }
    }
    // A commit is refused without a reservation of this island (no touch without a reservation).
    if (m.next() < 0.3) {
      const reserved = rec.reservation?.islandId === island.id || rec.islandId === island.id;
      const c = m.rg.u.commit(island.id, island.epoch, rec.id);
      if (c.ok && !reserved) throw new Error(`${rec.id} was committed to ${island.id} without its reservation`);
      line += `; commit -> ${c.ok ? 'ok' : c.reason}`;
    }
    m.log.push(line);
  }],
  ['commit', 3, (m) => {
    const island = pickOf(m, [...m.rg.u.islands.values()].filter((i) => i.copies.size > 0));
    const copy = island ? pickOf(m, [...island.copies.values()]) : undefined;
    if (!island || !copy) return;
    const rec = m.rg.u.vessels.get(copy.vesselId)!;
    const reserved = rec.reservation?.islandId === island.id;
    const head = rec.headTick;
    const c = m.rg.u.commit(island.id, island.epoch, rec.id);
    if (c.ok && !reserved) throw new Error(`${rec.id} was committed to ${island.id} without its reservation`);
    if (!c.ok && rec.headTick !== head) throw new Error(`a refused commit moved the head of ${rec.id}`);
    m.log.push(`commit ${island.id} ${rec.id} -> ${c.ok ? 'ok' : c.reason}`);
  }],
  ['move', 4, (m) => {
    // A vessel of an island flies somewhere else relative to what the island holds copies of: claims are released, pairs clear.
    const island = pickOf(m, [...m.rg.u.islands.values()]);
    const rec = island ? m.rg.u.vessels.get(inOrder(m, island.vessels)[0] ?? '') : null;
    const clock = island ? m.rg.u.clocks.get(island.clockId) : null;
    if (!island || !rec || !clock || rec.landed) return;
    const tick = Math.max(island.tick, Math.min(m.rg.u.tickOf(clock), island.mergeTick ?? Infinity));
    const s = coast(m.rg, { r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } }, rec.headTick, tick);
    const far = m.next() < 0.5 ? 5000 : 400;
    const ok = m.rg.u.report(island.id, island.epoch, tick, [at(rec.id, rec.bodyId, beside(s, { x: (m.next() - 0.5) * far, y: (m.next() - 0.5) * far, z: 0 }), { replan: true })]);
    m.log.push(`move ${rec.id} in ${island.id} -> ${ok}`);
  }],
  ['dock', 4, (m) => {
    const island = pickOf(m, [...m.rg.u.islands.values()].filter((i) => i.vessels.size > 1)) ?? pickOf(m, [...m.rg.u.islands.values()]);
    if (!island) return;
    const ids = [...island.vessels];
    const a = pickOf(m, ids);
    const b = pickOf(m, ids);
    if (!a || !b || a === b) return;
    const ra = m.rg.u.vessels.get(a)!;
    const rb = m.rg.u.vessels.get(b)!;
    const may = mayInteract(m.rg.u, ra, rb);
    const made = m.rg.u.dock(a, b);
    if (made && !may) throw new Error(`${a} and ${b} docked although they may not interact`);
    m.log.push(`dock ${a} ${b} -> ${made ? made.id : 'refused'}`);
  }],
  ['undock', 3, (m) => {
    const assemblies = [...m.rg.u.vessels.values()].filter((r) => r.crafts.length > 1 && r.islandId !== null && !r.landed);
    const rec = pickOf(m, assemblies);
    if (!rec) return;
    const cut = 1 + Math.floor(m.next() * (rec.crafts.length - 1));
    const groups = [rec.crafts.slice(0, cut).map((c) => c.craftId), rec.crafts.slice(cut).map((c) => c.craftId)];
    const s = { r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } };
    const pieces = groups.map((craftIds, i) => ({ craftIds, bodyId: rec.bodyId, landed: false, ...beside(s, { x: i * 30, y: 0, z: 0 }), radius: 3 + craftIds.length, massKg: 4000 * craftIds.length }));
    const out = m.rg.u.undock(rec.id, pieces);
    m.log.push(`undock ${rec.id} -> ${out.map((r) => r.id).join(',')}`);
  }],
  ['merge', 2, (m) => {
    const a = pickOf(m, [...m.rg.u.islands.values()]);
    const b = pickOf(m, [...m.rg.u.islands.values()]);
    if (!a || !b || a === b || a.clockId !== b.clockId) return;
    const tick = Math.max(a.tick, b.tick);
    if (!m.rg.u.decideMerge(a.id, b.id, tick)) return;
    reportIsland(m, a.id);
    reportIsland(m, b.id);
    const kept = m.rg.u.completeMerge(a.id, b.id);
    m.log.push(`merge ${a.id} ${b.id} -> ${kept?.id}`);
  }],
  ['split', 2, (m) => {
    const island = pickOf(m, [...m.rg.u.islands.values()].filter((i) => i.vessels.size > 1));
    if (!island) return;
    const made = m.rg.u.split(island.id, [inOrder(m, island.vessels)[0]!]);
    m.log.push(`split ${island.id} -> ${made?.id}`);
  }],
  ['fence', 1, (m) => {
    const island = pickOf(m, [...m.rg.u.islands.values()]);
    if (island) m.log.push(`fence ${island.id} -> ${m.rg.u.fence(island.id)}`);
  }],
  ['logout', 5, (m) => {
    const account = pickOf(m, ACCOUNTS)!;
    const kind = m.next();
    if (kind < 0.4) m.rg.u.socketLost(account);
    else if (kind < 0.6) m.rg.u.socketBack(account);
    else m.rg.u.leave(account);
    m.log.push(`logout ${account} ${kind.toFixed(2)}`);
  }],
  ['passive', 3, (m) => {
    const rec = pickOf(m, [...m.rg.u.vessels.values()].filter((r) => r.status === 'unattended'));
    if (rec) m.log.push(`toPassive ${rec.id} -> ${m.rg.u.toPassive(rec.id)}`);
  }],
  ['crash', 2, (m) => {
    const rec = pickOf(m, [...m.rg.u.vessels.values()].filter((r) => r.status !== 'tombstone'));
    if (rec) m.log.push(`crash ${rec.id} -> ${m.rg.u.remove(rec.id, 'destroyed', m.next() < 0.5)}`);
  }],
  ['expiry', 2, (m) => {
    m.rg.time.down(Math.round(m.next() * 3 * 3600_000));
    const report = m.rg.u.sweep();
    m.log.push(`sweep removed ${report.removed.length} deferred ${report.deferred.length}`);
  }],
  ['pad', 4, (m) => {
    const account = pickOf(m, ACCOUNTS)!;
    m.rg.u.connect(account);
    const pad = pickOf(m, [...padsOf(m.rg.u).values()].slice(0, 3))!;
    const kind = m.next();
    if (kind < 0.55) {
      const bucket = m.rg.u.rules.time.cohortBucket * TPS;
      const slot = m.next() < 0.7 ? ({ kind: 'live' } as const) : ({ kind: 'cohort', tick: m.rg.u.liveTick() + Math.floor(m.next() * 3) * bucket } as const);
      const a = m.rg.u.spawn(account, m.reqId++, { vehicleId: 'x', site: pad.siteId, pad: pad.padId, slot, name: 'F' }, { ...LIGHT, massKg: pad.class === 'light' && m.next() < 0.5 ? 40_000 : 400_000, diameter: 2 });
      m.log.push(`spawn ${account} ${pad.key} -> ${a.state}`);
    } else if (kind < 0.7) m.log.push(`cancel ${account} -> ${m.rg.u.cancelSpawn(account)}`);
    else if (kind < 0.85) m.log.push(`flown ${account} -> ${m.rg.u.flownTo(account)}`);
    else {
      const p = m.rg.u.pilots.get(account);
      const rec = p?.vesselId ? m.rg.u.vessels.get(p.vesselId) : null;
      if (rec?.pad) m.log.push(`cleared ${rec.id} -> ${m.rg.u.padCleared(rec.id, m.rg.u.liveTick())}`);
    }
  }],
];

/** The same with the way back to the live clock, asked for in any state; whoever else sits in the ship answers. */
const HOME_OPERATIONS: typeof OPERATIONS = [...OPERATIONS, ['home', 6, (m) => {
  const account = pickOf(m, ACCOUNTS)!;
  const p = m.rg.u.pilots.get(account);
  const clock = p?.clockId ? m.rg.u.clocks.get(p.clockId) : null;
  if (!p || !clock) return;
  const vesselId = p.vesselId;
  const live = m.rg.u.liveTick();
  const a = timed(m, account, m.rg.u.tickOf(clock), { kind: 'home' });
  if (a.proposalId) for (const other of ACCOUNTS) if (m.rg.u.pilots.has(other) && m.next() < 0.8) m.rg.u.timeRequest(other, 0, { kind: 'reply', proposalId: a.proposalId, accept: m.next() < 0.8 });
  const came = vesselId !== null && m.rg.u.vessels.get(vesselId)?.clockId === 'live' && clock.kind !== 'live';
  if (a.ok && !a.proposalId && (!came || m.rg.u.vessels.get(vesselId)!.headTick !== live)) throw new Error(`${account} came home and ${vesselId} is not at the live tick`);
  if (came) m.arrivals.push({ vesselId, tick: live, home: true });
  m.log.push(`home ${account} -> ${came ? 'ok' : a.ok ? 'proposed' : a.reason}`);
}]];

/** Piles on the ground, some of them days ahead, with people in them: who sits, who rides, who comes home with whom. */
const PILE_OPERATIONS: typeof OPERATIONS = [...HOME_OPERATIONS, ['pile', 9, (m) => {
  const { u } = m.rg;
  const tick = u.liveTick() + Math.round((m.next() - 0.3) * 4000) * TPS;
  const lat = 0.2 + Math.floor(m.next() * 4) * 2e-5;
  let under: string | null = null;
  for (let i = 0; i <= Math.floor(m.next() * 3); i++) {
    const owner = pickOf(m, ACCOUNTS)!;
    const id = `g${m.n++}`;
    u.addPassive({ id, kind: 'ship', crafts: [craft(id, owner)], tick, bodyId: m.rg.moon, radius: 4, massKg: 1000, landed: true, r: { x: lat, y: 1, z: 3 * i + 1.5 }, v: v3.zero(), foot: { reach: new Array<number>(8).fill(2), on: under ? [under] : [], by: [] } });
    if (m.next() < 0.5) {
      const doc = { format: 1, id: `p-${id}`, account: pickOf(m, ACCOUNTS)!, name: id, frame: { kind: 'part', craft: id, part: 'cabin' }, clockId: null, tick, upMs: u.up } as unknown as PersonDoc;
      u.persons.set(doc.id, { doc, island: null, goneUpMs: u.up });
    }
    m.log.push(`pile ${id} of ${owner} on ${under ?? 'the ground'} at ${tick - u.liveTick()}`);
    under = id;
  }
}]];

/**
 * THE PAD CROWD (review 1, finding 20 (a): "four accounts and 120 operations a sequence make two clocks on one
 * pad rare"). Eight accounts on three pads, live and cohort slots mixed, sessions that fly to their craft and
 * sessions that never do, sockets that drop, and the jump from a pad of finding 9: the ordinary state of a
 * busy complex (5.9: the reservoir IS live and cohort clocks on the same pads).
 */
const CROWD = ['ann', 'bob', 'cat', 'dan', 'eve', 'fay', 'gus', 'hal'];
const seatedOnPad = (m: Model, account: string) => {
  const p = m.rg.u.pilots.get(account);
  const rec = p?.vesselId ? m.rg.u.vessels.get(p.vesselId) : null;
  return p && rec && rec.pad !== null ? { pilot: p, rec } : null;
};
const PAD_OPERATIONS: [string, number, (m: Model) => void][] = [
  ['spawn', 10, (m) => {
    const account = pickOf(m, CROWD)!;
    m.rg.u.connect(account);
    const pad = pickOf(m, [...padsOf(m.rg.u).values()].filter((p) => p.class === 'light').slice(0, 3))!;
    const bucket = m.rg.u.rules.time.cohortBucket * TPS;
    const slot = m.next() < 0.5 ? ({ kind: 'live' } as const) : ({ kind: 'cohort', tick: m.rg.u.liveTick() + (1 + Math.floor(m.next() * 2)) * bucket } as const);
    const a = m.rg.u.spawn(account, m.reqId++, { vehicleId: 'x', site: pad.siteId, pad: pad.padId, slot, name: 'F' }, { ...LIGHT });
    m.log.push(`spawn ${account} ${pad.key} ${slot.kind} -> ${a.state}`);
  }],
  ['flown', 5, (m) => {
    const account = pickOf(m, CROWD)!;
    m.log.push(`flown ${account} -> ${m.rg.u.flownTo(account)}`);
  }],
  ['cleared', 3, (m) => {
    const seat = seatedOnPad(m, pickOf(m, CROWD)!);
    const clock = seat?.pilot.clockId ? m.rg.u.clocks.get(seat.pilot.clockId) : null;
    if (seat && clock && seat.pilot.flown) m.log.push(`cleared ${seat.rec.id} -> ${m.rg.u.padCleared(seat.rec.id, m.rg.u.tickOf(clock))}`);
  }],
  ['cancel', 1, (m) => {
    const account = pickOf(m, CROWD)!;
    m.log.push(`cancel ${account} -> ${m.rg.u.cancelSpawn(account)}`);
  }],
  ['wait', 12, (m) => {
    const seconds = m.next() < 0.7 ? m.next() * 4 : m.next() * 25;
    m.rg.wait(seconds);
    for (const id of inOrder(m, m.rg.u.islands.keys())) reportIsland(m, id);
    m.log.push(`wait ${seconds.toFixed(2)}`);
  }],
  ['socket', 2, (m) => {
    const account = pickOf(m, CROWD)!;
    const kind = m.next();
    if (kind < 0.5) m.rg.u.socketLost(account);
    else if (kind < 0.8) m.rg.u.socketBack(account);
    else m.rg.u.leave(account);
    m.log.push(`socket ${account} ${kind.toFixed(2)}`);
  }],
  ['jump', 1, (m) => {
    // Finding 9: a vehicle on its pad asks to jump, to a tick or onto a cohort clock.
    const account = pickOf(m, CROWD)!;
    const seat = seatedOnPad(m, account);
    const clock = seat?.pilot.clockId ? m.rg.u.clocks.get(seat.pilot.clockId) : null;
    if (!seat || !clock) return;
    const tick = m.rg.u.tickOf(clock);
    const cohort = pickOf(m, [...m.rg.u.clocks.values()].filter((c) => c.kind === 'cohort'));
    const a = cohort && m.next() < 0.5 ? m.rg.u.timeRequest(account, tick, { kind: 'jumpToClock', clockId: cohort.id }) : m.rg.u.timeRequest(account, tick, { kind: 'jumpToTick', tick: tick + 600 * TPS });
    m.log.push(`jump from the pad ${account} -> ${a.ok ? 'ok' : a.reason}`);
  }],
];

function invariants(m: Model): void {
  const { u } = m.rg;
  const fail = (text: string): never => {
    throw new Error(text);
  };
  let passive = 0;
  const live = u.liveTick();
  // Who came home since the last look: all of a pile and whoever is aboard, or none of them.
  const news = u.effects.slice(m.told.effects === u.effects ? m.told.count : 0);
  m.told = { effects: u.effects, count: u.effects.length };
  const home = new Set<string>();
  // (And with one that docked ahead, the rows its craft had before.)
  const cameHome = (id: string): boolean => home.has(id) || (u.vessels.get(id)!.status === 'tombstone' && [...home].some((h) => u.vessel(id)?.id === h || u.vessels.get(h)!.crafts.some((c) => c.craftId === id)));
  for (const e of news) {
    if (e.kind !== 'home') continue;
    for (const id of e.vesselIds) home.add(id);
    for (const id of e.vesselIds) {
      const rec = u.vessels.get(id)!;
      for (const other of rec.landed ? pileOf(u, rec) : []) if (other.status === 'passive' && other.headTick > live) fail(`${id} came home and ${other.id}, of the same pile, did not`);
      for (const { doc } of u.persons.values()) if (doc.frame.kind === 'part' && rec.crafts.some((c) => doc.frame.kind === 'part' && c.craftId === doc.frame.craft) && (doc.clockId !== 'live' || !e.personIds.includes(doc.id))) fail(`${id} came home without ${doc.id}, who is aboard`);
    }
  }
  for (const [id, rec] of u.vessels) {
    if (rec.id !== id) fail(`row ${id} carries the id ${rec.id}`);
    // Heads never decrease, but from ahead of the live clock to where it stood since the last look, by a home-coming that names them.
    const before = m.heads.get(id);
    if (before !== undefined && rec.headTick < before && (!cameHome(id) || before <= m.live || rec.headTick < m.live)) fail(`the head of ${id} went back from ${before} to ${rec.headTick}, the live clock stands at ${live}`);
    m.heads.set(id, rec.headTick);
    m.ever.add(id);
    if (!u.issuedIds.has(id)) fail(`${id} lives without having been issued`);
    if (rec.status === 'passive') passive++;
    // One holder.
    if (rec.islandId !== null) {
      const island = u.islands.get(rec.islandId);
      if (!island || !island.vessels.has(id)) fail(`${id} names the holder ${rec.islandId}, which does not hold it`);
      if (rec.status === 'passive' || rec.status === 'cruising' || rec.status === 'tombstone') fail(`${id} is ${rec.status} and held by an island`);
      if (rec.clockId !== island!.clockId) fail(`${id} is on clock ${rec.clockId} in an island of ${island!.clockId}`);
    } else if (rec.status === 'attended' || rec.status === 'unattended' || rec.status === 'reduced') fail(`${id} is ${rec.status} and held by nobody`);
    // At most one reservation, of an island that exists and holds its copy or the vessel.
    if (rec.reservation) {
      const island = u.islands.get(rec.reservation.islandId);
      if (!island) fail(`${id} is reserved by ${rec.reservation.islandId}, which is gone`);
      if (!rec.reservation.committed && rec.status !== 'passive') fail(`${id} has an uncommitted reservation and is ${rec.status}`);
      if (!rec.reservation.committed && island!.copies.get(id)?.reservation !== 'granted') fail(`${id} is reserved by ${island!.id}, which holds no granted copy`);
      if (rec.reservation.clockId !== island!.clockId) fail(`the reservation of ${id} names clock ${rec.reservation.clockId}, its island is on ${island!.clockId}`);
    }
    if (rec.status === 'passive' && (rec.clockId !== null && !u.fateWatch.get(rec.clockId)?.has(id))) fail(`passive ${id} names the clock ${rec.clockId} that does not watch it`);
    if (rec.status !== 'passive' && rec.status !== 'tombstone') {
      const clock = rec.clockId ? u.clocks.get(rec.clockId) : null;
      if (!clock || !clock.vessels.has(id)) fail(`${id} (${rec.status}) is on no clock that lists it`);
    }
  }
  if (passive !== u.passiveCount) fail(`the passive count is ${u.passiveCount}, there are ${passive} passive rows`);
  for (const id of m.ever) if (!u.issuedIds.has(id)) fail(`${id} was live and is not in the issued ids`);
  for (const island of u.islands.values()) {
    const clock = u.clocks.get(island.clockId);
    if (!clock) fail(`island ${island.id} is on clock ${island.clockId}, which is gone`);
    for (const id of island.vessels) if (u.vessels.get(id)?.islandId !== island.id) fail(`island ${island.id} lists ${id}, which it does not hold`);
    for (const copy of island.copies.values()) {
      const rec = u.vessels.get(copy.vesselId);
      if (!rec) fail(`island ${island.id} holds a copy of ${copy.vesselId}, which is gone`);
      if (copy.reservation === 'granted' && rec!.reservation?.islandId !== island.id) fail(`island ${island.id} holds a granted copy of ${copy.vesselId} that it has not reserved`);
    }
    // No U5 pair overlaps for more than the timeout (the report after it recovers the later arrival).
    for (const pair of island.clearing.values()) {
      if (island.tick - pair.sinceTick > (u.rules.claim.clearingTimeout + 45) * TPS) fail(`the U5 pair ${pair.a}|${pair.b} has stood for ${(island.tick - pair.sinceTick) / TPS} s`);
    }
  }
  for (const clock of u.clocks.values()) {
    const tick = u.tickOf(clock);
    if (tick - live > u.rules.time.leadCap * TPS + TPS) fail(`clock ${clock.id} is ${(tick - live) / TPS} s ahead of the live clock`);
    // 5.2, THE CARRY LIMIT (review 1, finding 20 (a)), ASSERTED AFTER EVERY OPERATION, OF EVERY VESSEL OF THE CLOCK AND
    // EVERY COPY ITS ISLANDS HAVE RESERVED (the directory's own `carryLimit`, derived afresh here): a clock that runs
    // faster than real time has a plan that stops at or before the limit of every craft whose owner has not
    // accepted, and does not stand past it. (The limit is anchored to the live clock: at 1x or below a clock keeps
    // its lead, and 5.2 does not stop it.) Before builder F5 this was counted and failed with every rule on (seed
    // 549, operation 119: a clock at 4x, 11.8 days past the limit of a ship its island had claimed; seed 146,
    // operations 76 and 82: a claim and a commit by a clock days ahead at 3x): nothing planned a clock again when
    // what it carries changed. `clockPlan.settleCarry` does.
    const carry = carryLimit(u, clock);
    if (carry !== null && clock.rate > 1) {
      const who = `${carry.vesselIds.join(', ')}: ${carry.accountIds.join(', ')} have not accepted`;
      if (clock.untilTick === null || clock.untilTick > carry.tick) fail(`clock ${clock.id} runs at ${clock.rate}x on a plan that ${clock.untilTick === null ? 'never stops' : `stops ${Math.round((clock.untilTick - carry.tick) / TPS)} s past its carry limit`} (${who})`);
      if (tick > carry.tick) fail(`clock ${clock.id} runs at ${clock.rate}x and stands ${Math.round((tick - carry.tick) / TPS)} s past its carry limit (${who})`);
    }
    for (const m2 of clock.members.values()) {
      const p = u.pilots.get(m2.principal);
      if (!p || p.clockId !== clock.id) fail(`${m2.accountId} is a member of ${clock.id} and sits on ${p?.clockId}`);
    }
  }
  for (const p of u.pilots.values()) {
    if (p.clockId !== null && !u.clocks.get(p.clockId)?.members.has(p.principal)) fail(`${p.accountId} sits on ${p.clockId}, which does not list it`);
    // THE ONE FACT OF A SEAT (review 3, findings 4 and 7): not "sits in X, which is gone" through the lineage - a seat in a
    // tombstone and a seated pilot on no clock passed it. The row she sits in is the row itself; a seated pilot is on a clock.
    if (p.vesselId !== null) {
      const row = u.vessels.get(p.vesselId);
      if (!row || row.status === 'tombstone') fail(`${p.accountId} sits in ${p.vesselId}, which is ${row ? `a tombstone (it names ${row.mergedInto})` : 'gone'}`);
      if (p.clockId === null) fail(`${p.accountId} is seated in ${p.vesselId}${p.holding ? ' at hold' : ''} and on no clock`);
    }
  }
  m.live = live;
  for (const pad of u.pads.values()) if (!pad.timetable.consistent()) fail(`the timetable of ${pad.key} overlaps`);
  // What a player SEES of a pad: two vehicles on one pad on one clock, a seat unflown past its hold, a stay past
  // its cap. COUNTED, not thrown: review 1 (findings 1 and 9) says they fail today, and the tests below say so.
  lookAtPads(u, m.pads, `seed ${m.seed}`);
  // No jump arrived with an approach inside Ra + Rb + clearance in the look-ahead: checked by brute force.
  for (const arrival of m.arrivals.splice(0)) {
    const rec = u.vessels.get(arrival.vesselId);
    if (!rec || rec.landed) continue;
    for (const other of u.vessels.values()) {
      if (other === rec || other.status !== 'passive' || other.landed || other.headTick > arrival.tick) continue;
      if (other.reservation !== null) continue;
      const owners = u.ownersOf(other);
      const strangers = owners.length > 0 && !owners.every((o) => u.pilotsAboard(rec.id).some((p) => p.accountId === o || u.accounts.get(p.accountId)?.links.has(o)));
      if (strangers && arrival.tick > live + u.rules.time.advanceLimitDefault * TPS) continue;
      const clearance = arrival.home && owners.length > 0 && !strangers ? u.rules.claim.materialiseClearance - 0.5 : u.rules.time.jumpArrivalClearance - 5;
      for (let s = 0; s <= u.rules.time.jumpArrivalLookahead * 4; s++) {
        const tick = arrival.tick + s * 30;
        const a = stateOf(m.rg, rec.id, tick);
        const b = stateOf(m.rg, other.id, tick);
        if (!a || !b) break;
        const d = v3.dist(a.r, b.r);
        if (d < rec.radius + other.radius + clearance) {
          const w = solidWindow(u, other, new Set(u.pilotsAboard(rec.id).map((p) => p.accountId)), tick);
          if (tick <= w.toTick) fail(`a jump of ${rec.id} arrived ${d.toFixed(1)} m from ${other.id}, ${s / 4} s after the arrival`);
        }
      }
    }
  }
}

/**
 * THE LANE OF THE RESTORE (review 1, finding 3). `told`: what the directory says after every operation is
 * written down: what the operation logged of its answers, every effect, every write of the batches, the
 * up-time of the next timer. `killEvery`: before every n-th operation THE DIRECTORY IS KILLED AND RESTORED FROM
 * ITS STORE, at the batch that holds the operation before, with the effects of that operation not yet handed
 * out (a crash between the write and the telling): the rest of the sequence runs on the restored directory.
 */
interface RestoreLane {
  told: string[];
  killEvery?: number;
  kills?: number;
}

function sequence(seed: number, rg: Rig, pads: PadWatch, operations: [string, number, (m: Model) => void][] = OPERATIONS, count = OPS, lane: RestoreLane | null = null): Model {
  padWatchReset(pads);
  const m: Model = { rg, next: rng(seed), log: [], heads: new Map(), live: rg.u.liveTick(), told: { effects: rg.u.effects, count: rg.u.effects.length }, ever: new Set(), n: 0, reqId: 1, arrivals: [], pads, seed, ordered: lane !== null };
  const total = operations.reduce((n, o) => n + o[1], 0);
  let batches = rg.storage.batches.length;
  for (let i = 0; i < count; i++) {
    if (lane) {
      // The batch of the operation before is written; what it decided for the outside is not handed out yet.
      rg.u.flush();
      if (lane.killEvery && i > 0 && i % lane.killEvery === 0) {
        const kept = rg.storage.batches.slice(batches);
        const r = restoredFrom(rg, rg.storage.read()!, rg.u.rules);
        rg.u = r.u;
        rg.time = r.time;
        rg.storage = r.storage;
        // (The store that was read took those batches before the kill: they are part of what is told of the operation.)
        rg.storage.batches.push(...kept);
        batches = 0;
        lane.kills = (lane.kills ?? 0) + 1;
      }
    }
    const logged = m.log.length;
    let roll = m.next() * total;
    let op = operations[0]!;
    for (const candidate of operations) {
      roll -= candidate[1];
      if (roll < 0) {
        op = candidate;
        break;
      }
    }
    try {
      // FUZZ_TRACE=<file>: the operation about to run and the log so far, written before it runs (to find one that does not end).
      if (process.env.FUZZ_TRACE) appendFileSync(process.env.FUZZ_TRACE, `${i} ${op[0]} | ${m.log.at(-1) ?? ''}\n`);
      if (lane && i > 0) {
        // What the operation before decided is told now (after the kill, when there was one), then this one runs.
        const effects = rg.u.drainEffects();
        rg.u.flush();
        const written = rg.storage.batches.slice(batches);
        batches = rg.storage.batches.length;
        lane.told.push(`${i - 1} fx ${JSON.stringify(encodeDoc(effects))} w ${JSON.stringify(encodeDoc(written))} due ${rg.u.nextDueUpMs()}`);
      }
      op[2](m);
      invariants(m);
      if (lane) lane.told.push(`${i} ${op[0]} ${m.log.slice(logged).join(' ; ')}`);
    } catch (error) {
      throw new Error(`fuzz seed ${seed}, operation ${i} (${op[0]}): ${(error as Error).message}\n${m.log.slice(-25).join('\n')}`);
    }
  }
  return m;
}

describe('the model-based fuzzer (ARCHITECTURE 28.2)', () => {
  it(`${SEQUENCES} random sequences of ${OPS} operations hold every invariant after every operation`, async () => {
    // Lifetimes of minutes (the staging values), so that expiry happens inside a sequence.
    const rules = rulesWith({ expiry: { craftRetention: 7200, debrisRetention: 600, sweepInterval: 1 }, time: { cohortHorizon: 1800 } });
    // (Every other sequence among owners who lend their parked ships to whoever is ahead: by default nobody does.)
    const lent = { ...rules, time: { ...rules.time, advanceLimitDefault: LENT.time.advanceLimitDefault, advanceLimitStation: LENT.time.advanceLimitStation } };
    let operations = 0;
    let vessels = 0;
    let grants = 0;
    const seen = new Map<string, number>();
    const count = (what: string, n = 1): void => void seen.set(what, (seen.get(what) ?? 0) + n);
    let slowest = { seed: 0, ms: 0 };
    const pads = padWatch();
    for (let seed = FROM; seed < FROM + SEQUENCES; seed++) {
      const rg = await rig(seed % 2 === 0 ? rules : lent);
      const started = performance.now();
      const m = sequence(seed, rg, pads, HOME_OPERATIONS);
      const took = performance.now() - started;
      if (took > slowest.ms) slowest = { seed, ms: took };
      // A sequence is a few hundred microseconds of rules: one that takes seconds has found a loop that does not end by itself.
      if (took > 5000) throw new Error(`fuzz seed ${seed} took ${took.toFixed(0)} ms\n${m.log.slice(-25).join('\n')}`);
      operations += m.log.length;
      vessels += m.ever.size;
      rg.u.flush();
      grants += rg.storage.writes('reservation').filter((w) => w.result === 'granted').length;
      for (const w of rg.storage.writes('reservation')) count(`reservation ${w.result}`);
      for (const line of m.log) {
        const head = line.split(' ')[0]!;
        if (/-> (ok|true|seated|queued|asked|\d|c\d|live|cohort|a~|i\d|v\d)/.test(line) || head === 'ship' || head === 'wait') count(head);
      }
      count('removed', rg.storage.counts.get('removed') ?? 0);
      count('handover', rg.storage.counts.get('holder') ?? 0);
    }
    console.log(`fuzz: slowest sequence ${slowest.seed} (${slowest.ms.toFixed(1)} ms)`);
    console.log(`fuzz: ${SEQUENCES} sequences, ${operations} operations, ${vessels} vessels; ` + [...seen].sort().map(([k, v]) => `${k} ${v}`).join(', '));
    console.log(`fuzz: what a player sees of a pad in these sequences: two vehicles on one pad on one clock ${padFaults(pads, 'twoOnPad')}, seats unflown past the hold ${padFaults(pads, 'unflownPastHold')}, stays past the up-time cap ${padFaults(pads, 'stayPastCap')}`);
    if (process.env.FUZZ_REPORT) appendFileSync(process.env.FUZZ_REPORT, `fuzz: ${SEQUENCES} sequences from ${FROM}, ${operations} operations, ${vessels} vessels, ${grants} grants; ${[...seen].sort().map(([k, v]) => `${k} ${v}`).join(', ')}\n`);
    // The three pad invariants of review 1 hold in this lane too (asserted; the pad crowd below is where they are dense).
    for (const fault of ['twoOnPad', 'unflownPastHold', 'stayPastCap'] as const) expect(padFaults(pads, fault), pads.faults.get(fault)?.first).toBe(0);
    // The sequences did something: vessels were made, flown and claimed.
    if (SEQUENCES < 1000) return;
    expect(operations).toBeGreaterThan(SEQUENCES * 10);
    expect(vessels).toBeGreaterThan(SEQUENCES * 2);
    expect(grants).toBeGreaterThan(SEQUENCES / 20);
  }, 1_800_000);

  // REVIEW 1, FINDING 20 (a), THE CARRY LIMIT: the sequences that found, with every rule on, that nothing planned a
  // clock again when what it carries changed (builder F4's count: seed 549, a clock at 4x 11.8 days past the limit
  // of a ship its island had claimed and docked to; seed 146, a claim and a commit by a clock days ahead at 3x),
  // and the first sequences that go red with either rule of the limit removed (seed 20, operation 81, without the
  // stop at the limit; seed 89, operation 93, without the plan made again). The invariant is the lane's own.
  it('the carry limit holds through the sequences that found it open (seeds 549, 146, 20 and 89): no clock runs faster than real time on a plan that passes the limit of a craft whose owner has not accepted', async () => {
    const rules = rulesWith({ expiry: { craftRetention: 7200, debrisRetention: 600, sweepInterval: 1 }, time: { ...LENT.time, cohortHorizon: 1800 } });
    const faults: string[] = [];
    for (const seed of [549, 146, 20, 89]) {
      try {
        sequence(seed, await rig(rules), padWatch());
      } catch (error) {
        faults.push((error as Error).message.split('\n')[0]!);
      }
    }
    expect(faults).toEqual([]);
  });
});

describe('piles on the ground and people in them', () => {
  it(`${PILE_SEQUENCES} random sequences hold every invariant: a pile and who is in it comes home whole or stays`, async () => {
    const rules = rulesWith({ expiry: { craftRetention: 7200, debrisRetention: 600, sweepInterval: 1 }, time: { cohortHorizon: 1800 } });
    let home = 0;
    let together = 0;
    for (let seed = FROM; seed < FROM + PILE_SEQUENCES; seed++) {
      const rg = await rig(rules);
      sequence(seed, rg, padWatch(), PILE_OPERATIONS);
      for (const e of rg.u.drainEffects()) {
        if (e.kind !== 'home') continue;
        home++;
        if (e.vesselIds.length > 1 && e.personIds.length > 0) together++;
      }
    }
    console.log(`fuzz, piles: ${PILE_SEQUENCES} sequences, ${home} home-comings, ${together} of several vessels with people aboard`);
    expect(home).toBeGreaterThan(PILE_SEQUENCES);
    expect(together).toBeGreaterThan(PILE_SEQUENCES / 20);
  }, 600_000);
});

describe('home-comings that found a fault', () => {
  it.each([
    [515, 'two that docked ahead of the live clock part in the present'],
    [23253, 'a pilot at hold in a ship that another flies home stays on her own clock'],
    [26381, 'a parked ship that the island of a later time had reserved is in the way like any other'],
  ])('seed %i holds every invariant: %s', async (seed) => {
    const rules = rulesWith({ expiry: { craftRetention: 7200, debrisRetention: 600, sweepInterval: 1 }, time: { ...LENT.time, cohortHorizon: 1800 } });
    sequence(seed, await rig(rules), padWatch(), HOME_OPERATIONS);
  });
});

describe('what a player sees of a pad, in a pad crowd on directory records (review 1, findings 1, 9 and 20 (a))', () => {
  const pads = padWatch();
  let seats = 0;

  it(`${PAD_SEQUENCES} sequences of ${OPS} pad operations (eight accounts, three pads, live and cohort slots) hold every invariant of the fuzzer after every operation`, async () => {
    // Pad timers of seconds, so that a hold, a stay and its cap all run out inside a sequence.
    const rules = rulesWith({ pads: { reservationHold: 20, maxStay: 30, stayExtension: 10, maxStayUpTime: 60, disconnectGrace: 10, safingTime: 4, meanCycle: 30 }, time: { cohortHorizon: 1800 }, expiry: { sweepInterval: 1 } });
    let operations = 0;
    for (let seed = FROM; seed < FROM + PAD_SEQUENCES; seed++) {
      const m = sequence(seed, await rig(rules), pads, PAD_OPERATIONS);
      operations += m.log.length;
      seats += m.log.filter((l) => l.startsWith('spawn') && l.endsWith('seated')).length;
    }
    const first = (fault: 'twoOnPad' | 'unflownPastHold' | 'stayPastCap'): string => pads.faults.get(fault)?.first ?? 'none';
    console.log(`fuzz, the pad crowd: ${PAD_SEQUENCES} sequences, ${operations} operations, ${seats} seats on a pad. WHAT A PLAYER SEES: two vehicles on one pad on one clock ${padFaults(pads, 'twoOnPad')} (first: ${first('twoOnPad')}); seats unflown past the hold ${padFaults(pads, 'unflownPastHold')} (first: ${first('unflownPastHold')}); stays past the up-time cap ${padFaults(pads, 'stayPastCap')} (first: ${first('stayPastCap')})`);
    expect(seats).toBeGreaterThan(PAD_SEQUENCES);
  }, 600_000);

  // MENDED BY THE FIX ROUND (review 1, finding 1: every timer of a pad is its interval's own; finding 9: a vehicle
  // on its pad neither jumps, holds nor joins; a pilot who leaves gives the pad up). Before: 1,902 pairs on one
  // pad on one clock, 4,235 seats unflown past the hold, 852 stays past the cap in these 1,000 sequences.
  it('findings 1 and 9: never two vehicles standing on one pad on one clock', () => {
    expect(seats).toBeGreaterThan(0);
    expect(padFaults(pads, 'twoOnPad'), pads.faults.get('twoOnPad')?.first).toBe(0);
  });
  it('finding 1: no seat its session has not flown to stands on its pad past reservationHold', () => {
    expect(seats).toBeGreaterThan(0);
    expect(padFaults(pads, 'unflownPastHold'), pads.faults.get('unflownPastHold')?.first).toBe(0);
  });
  it('finding 1: no vehicle stands on its pad past the up-time cap of its stay', () => {
    expect(seats).toBeGreaterThan(0);
    expect(padFaults(pads, 'stayPastCap'), pads.faults.get('stayPastCap')?.first).toBe(0);
  });
});

describe('a directory killed and restored from its store goes on as the one that never stopped (review 1, finding 3; 15.4)', () => {
  /**
   * Each sequence runs twice from the same seed: once on a directory that never stops, once on one that is
   * killed before every n-th operation (n from 5 to 17 by the seed) and restored from its store, again and again
   * (a restore of a restore of a restore). EVERYTHING THE TWO SAY IS COMPARED, operation by operation: the
   * answers the operations log, every effect, every write of every batch, the next timer's up-time. The
   * invariants of the lane hold on the restored directory throughout (they throw in `sequence`).
   */
  async function lane(name: string, rules: Parameters<typeof rig>[0], operations: [string, number, (m: Model) => void][]): Promise<void> {
    let kills = 0;
    let lines = 0;
    for (let seed = FROM; seed < FROM + RESTORE_SEQUENCES; seed++) {
      const whole: RestoreLane = { told: [] };
      sequence(seed, await rig(rules), padWatch(), operations, OPS, whole);
      const killed: RestoreLane = { told: [], killEvery: 5 + (seed % 13) };
      sequence(seed, await rig(rules), padWatch(), operations, OPS, killed);
      kills += killed.kills ?? 0;
      lines += whole.told.length;
      const at = whole.told.findIndex((line, i) => line !== killed.told[i]);
      if (at >= 0) {
        const a = whole.told[at]!;
        const b = killed.told[at] ?? '(nothing)';
        let c = 0;
        while (c < a.length && a[c] === b[c]) c++;
        throw new Error(`${name}, seed ${seed}, killed every ${killed.killEvery} operations: the restored directory first differs at line ${at} (${a.slice(0, 40)}), column ${c}:\n  never stopped: ...${a.slice(Math.max(0, c - 200), c + 300)}\n  restored:      ...${b.slice(Math.max(0, c - 200), c + 300)}\n  before: ${whole.told.slice(Math.max(0, at - 3), at).map((l) => l.slice(0, 200)).join('\n          ')}`);
      }
      expect(killed.told.length).toBe(whole.told.length);
    }
    const said = `fuzz, restored: ${name}: ${RESTORE_SEQUENCES} sequences from ${FROM}, ${kills} kills and restores, ${lines} lines of what the directory said, all equal`;
    console.log(said);
    if (process.env.FUZZ_REPORT) appendFileSync(process.env.FUZZ_REPORT, `${said}\n`);
    expect(kills).toBeGreaterThan(RESTORE_SEQUENCES * 5);
  }

  it(`the first lane: ${RESTORE_SEQUENCES} sequences, each also killed and restored every 5 to 17 operations: every answer, effect, write and timer equal`, async () => {
    await lane('the first lane', rulesWith({ expiry: { craftRetention: 7200, debrisRetention: 600, sweepInterval: 1 }, time: { cohortHorizon: 1800 } }), HOME_OPERATIONS);
  }, 1_800_000);

  it(`the pad crowd: ${RESTORE_SEQUENCES} sequences, each also killed and restored every 5 to 17 operations: every answer, effect, write and timer equal`, async () => {
    await lane('the pad crowd', rulesWith({ pads: { reservationHold: 20, maxStay: 30, stayExtension: 10, maxStayUpTime: 60, disconnectGrace: 10, safingTime: 4, meanCycle: 30 }, time: { cohortHorizon: 1800 }, expiry: { sweepInterval: 1 } }), PAD_OPERATIONS);
  }, 1_800_000);
});
