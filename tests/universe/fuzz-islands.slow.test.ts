/**
 * THE SECOND LANE OF THE FUZZER, ON REAL ISLANDS (ARCHITECTURE 28.2; lead remark (d)): seeded sequences of the
 * model-based fuzzer's operations driving `UniverseHost` through the rig of the island suites (./hostRig.ts):
 * real vessels of the definition library on one low orbit, the directory's effects carried out on islands of
 * src/sim/island, the in-process executor bringing every island to its clock. After EVERY operation, and after
 * every second of a wait, the invariants of the first lane (./fuzz.test.ts) are checked on the directory, the
 * host is checked against it, and the one the first lane cannot check:
 *
 *   NO VESSEL IS SOLID FOR A CLOCK WHILE OVERLAPPING ONE THAT WAS THERE FIRST.
 *   U2 says what is solid for a clock that reads t: a vessel on the clock, or a passive vessel that no other
 *   clock has reserved with head <= t <= min(horizon, limit, chainEnd). U5 says what happens when one BECOMES
 *   solid inside another (a hold, a logout, a released claim, a head the clock has just reached): contact and
 *   capture are off for that pair, the later arrival is cleared, and "if clearance is not reached within 30 s
 *   the later vessel is recovered. Nothing stays inside another ship". So: for every vessel ON a clock and
 *   every other vessel solid for that clock whose bounding sphere overlaps it, where the two did not come
 *   together by their own motion (they were not both solid and apart at the look before), (i) while both are
 *   members of one island the pair is a U5 pair of that island, in the directory's record and in the island
 *   itself; (ii) one that is not in the island yet is in it within `claim.neighbourRefresh` (7.3: the list of
 *   passive neighbours); (iii) the overlap is over, by clearance or by recovery, within `claim.clearingTimeout`
 *   of the island's ticks after that; (iv) whatever is removed as `recovered` is the later arrival of a pair.
 *   Two passive vessels are on no clock and have no "when" (U12): they are not a pair of this invariant.
 *
 * THE GENERATOR IS BIASED TOWARD CONTESTED REQUESTS: every sequence opens with two accounts on two clocks
 * closing on one parked ship (one grant, one denial with its offer), and goes on with ships parked where a
 * pilot will be, claims past an owner's limit, jumps through what is ahead, joins of other pilots' clocks.
 * Every refusal is counted by kind and reported.
 *
 * HOW MANY: `FUZZ_ISLAND_SEQUENCES` (default 24) sequences of 40 operations. A sequence is about 400 s of
 * simulation on real islands, a second or so of wall time: 24 keep the suite's time (the first lane's 10,000
 * sequences on records take ten seconds; the gate runs this one with FUZZ_ISLAND_SEQUENCES=1000). A failing
 * sequence prints its seed (FUZZ_ISLAND_FROM=<seed> FUZZ_ISLAND_SEQUENCES=1 runs it alone) and its last
 * operations. What is NOT here: dock and undock (no operation joins two real vessels before contact-docking)
 * and the pads (a vehicle standing on a pad under `UniverseHost` needs the start placement that only
 * LocalSession has; the pad crowd of ./fuzz.test.ts drives the pads on records). The three pad invariants of
 * ./padView.ts are looked at here all the same.
 */
import { appendFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import type { TimeRequest } from '@/core/contracts/net';
import { v3 } from '@/core/math/vec3';
import { quantizePose } from '@/net/codec/quant';
import { comStateOf, type Island } from '@/sim/island';
import { islandParty } from '@/universe/claims';
import { rowRadius } from '@/universe/host';
import { HostMessages, shipsOf, type SessionKey } from '@/universe/messages';
import { localDirectory } from '@/universe/port';
import type { VesselRec } from '@/universe/records';
import { switchRulesOff, type RuleSwitch } from '@/universe/ruleSwitch';
import { isSolidFor } from '@/universe/solid';
import { controls } from '../unit/sim-island/helpers';
import { DAY, TPS, pick, rulesWith } from './fixtures';
import { report } from './hostRestore';
import { FERRY, hostRig, type HostRig } from './hostRig';
import { rule } from './mutation';
import { lookAtPads, padFaults, padWatch, type PadWatch } from './padView';
import { messagesOver, type PortKind } from './portRig';

// `FUZZ_RULE_OFF=<switch>` runs this lane with that ONE rule switched off, as the first lane's (./fuzz.test.ts):
// the lane must go red on the invariant that states the rule (review 1, finding 20 (a)).
// (F26: or several, comma-separated - a trace of which rules a seed's path goes through.)
if (process.env.FUZZ_RULE_OFF) switchRulesOff(process.env.FUZZ_RULE_OFF.split(',') as RuleSwitch[]);
const SEQUENCES = Number(process.env.FUZZ_ISLAND_SEQUENCES ?? 24);
const FROM = Number(process.env.FUZZ_ISLAND_FROM ?? 1);
const OPS = 40;
const PILOTS = ['ann', 'bob', 'cat', 'dan'];
const OWNERS = ['own1', 'own2', 'own3', null];

function rng(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0;
  return () => {
    s = (Math.imul(s ^ (s >>> 15), 2246822507) + 0x9e3779b9) >>> 0;
    s = Math.imul(s ^ (s >>> 13), 3266489909) >>> 0;
    return ((s ^= s >>> 16) >>> 0) / 4294967296;
  };
}

interface Model {
  rg: HostRig;
  seed: number;
  next: () => number;
  log: string[];
  n: number;
  /** Where each vessel was put on the orbit (m ahead of the reference point) and whether it keeps that place (no speed of its own, no burn). */
  spots: Map<string, { ahead: number; still: boolean }>;
  heads: Map<string, number>;
  /** Who sat in each vessel at the last look. */
  aboard: Map<string, string[]>;
  ever: Set<string>;
  /** Refusals by kind, over all sequences. */
  denials: Map<string, number>;
  /** The overlap invariant: pairs that were both solid for a clock and apart at the last look, and the overlaps that stand. */
  apart: Set<string>;
  /** Pairs that came together by their own motion and have not parted since (contact's business for as long). */
  met: Set<string>;
  overlaps: Map<string, { sinceTick: number; memberSinceTick: number | null }>;
  /** The later arrivals of the U5 pairs the directory opened. */
  laters: Set<string>;
  /** Pairs of vessels that overlapped while both were passive (U12), and the pairs of them seen after one was claimed. */
  parked: Set<string>;
  claimedBeside: Set<string>;
  /** Copies seen outside the Armed tier without a grant at the last look. */
  unreserved: Set<string>;
  seenEffects: number;
  counts: Map<string, number>;
  pads: PadWatch;
  /** Copies that stayed out of the Armed tier without a grant and without being asked for (the expected failure below). */
  notAsked: Set<string>;
  /** The model walks the directory's maps by key (`walk`). */
  ordered: boolean;
}

/** The centre of mass of a member where the island has it at its tick (the point a row holds: `UniverseHost.rowState`). */
const comOf = (island: Island, id: string): { x: number; y: number; z: number } => {
  const vessel = island.member(id)!.vessel;
  return v3.add(island.stateOf(id)!.r, v3.sub(comStateOf(vessel).r, vessel.r));
};

const pickOf = <T>(m: Model, list: readonly T[]): T | undefined => list[Math.floor(m.next() * list.length)];
const count = (map: Map<string, number>, key: string, n = 1): void => void map.set(key, (map.get(key) ?? 0) + n);
/** A refusal's reason without the names in it: the KIND of the denial. */
const kindOf = (reason: string): string => reason.replace(/\b(s\d+|i\d+|c\d+|[A-Z]{3})\b/g, '*').replace(/\d+(\.\d+)?/g, '#');
const clockOfPilot = (m: Model, accountId: string) => {
  const p = m.rg.u.pilots.get(accountId);
  return p?.clockId ? m.rg.u.clocks.get(p.clockId) ?? null : null;
};

/** A new real vessel on the orbit. */
function put(m: Model, owner: string | null, ahead: number, tick: number, along = 0, ferry = false): string {
  const id = `s${m.n++}`;
  m.rg.parked(id, owner, ahead, tick, ferry ? FERRY : undefined, along);
  m.spots.set(id, { ahead, still: along === 0 });
  return id;
}

/**
 * THE HOST AND THE DIRECTORY HOLD THE SAME THINGS IN THE SAME ISLANDS (builder F6; seeds 1268 and 1842), looked at
 * AFTER EVERY CALL OF AN OPERATION ONCE ITS EFFECTS ARE CARRIED OUT (`settled`), before the executor's next pass
 * can mend anything, and at every look of `invariants`:
 *   - every vessel the directory counts in an island has a row that names that island, IS A MEMBER of the island
 *     the host runs, as THE VESSEL ITSELF (not a copy made by value), and is in no far set;
 *   - every copy the directory counts in an island is a member of it, of a row that is PASSIVE (U4: a copy is a
 *     copy of a passive vessel), and a granted one is reserved by that island AT ITS EPOCH;
 *   - every member of every island is one of the two, and every copy the host made by value is a copy for the
 *     directory;
 *   - every reservation is fenced by the epoch its island has now;
 *   - the vessel itself is held ONCE: in one island, or in one far set, never in two places.
 * (Before, the first three were looked at after an executor pass only, and a copy of a vessel that had stopped
 * being passive stayed in the records until its island's next report: `claims.dropCopies`.)
 */
function membership(m: Model, where: string): void {
  const { u, host } = m.rg;
  const fail = (text: string): never => {
    throw new Error(`${text} [${where}]`);
  };
  if (host.islands.size !== u.islands.size) fail(`the host runs ${host.islands.size} islands, the directory has ${u.islands.size}`);
  /** Where the host holds each vessel ITSELF. */
  const itself = new Map<string, string[]>();
  const hold = (id: string, at: string): void => void itself.set(id, [...(itself.get(id) ?? []), at]);
  for (const rec of u.islands.values()) {
    const h = host.islands.get(rec.id);
    if (!h) return fail(`island ${rec.id} of the directory is not on the host`);
    const members = new Set(h.island.members.map((x) => x.vessel.id));
    const clones = new Set(host.clonesOf(rec.id));
    for (const id of members) if (!clones.has(id)) hold(id, `island ${rec.id}`);
    for (const id of rec.vessels) {
      const row = u.vessels.get(id);
      if (!row) fail(`${id} is in island ${rec.id} for the directory and has no row`);
      if (row!.islandId !== rec.id) fail(`${id} is in island ${rec.id} for the directory and its row names ${row!.islandId}`);
      if (!members.has(id)) fail(`${id} is in island ${rec.id} for the directory and not in the island`);
      if (clones.has(id)) fail(`${id} is a vessel of island ${rec.id} for the directory, and the island holds a copy made by value under its id`);
    }
    for (const copy of rec.copies.values()) {
      const row = u.vessels.get(copy.vesselId);
      if (!row) fail(`island ${rec.id} holds a copy of ${copy.vesselId}, which has no row`);
      if (row!.status !== 'passive') fail(`island ${rec.id} holds a copy of ${copy.vesselId}, which is ${row!.status}`);
      if (!members.has(copy.vesselId)) fail(`island ${rec.id} holds a copy of ${copy.vesselId} for the directory and not in the island`);
      if (copy.reservation === 'granted' && (row!.reservation?.islandId !== rec.id || row!.reservation.epoch !== rec.epoch)) fail(`island ${rec.id} (epoch ${rec.epoch}) holds a granted copy of ${copy.vesselId}, whose row is reserved by ${row!.reservation?.islandId} at epoch ${row!.reservation?.epoch}`);
    }
    for (const id of members) if (!rec.vessels.has(id) && !rec.copies.has(id)) fail(`the island ${rec.id} holds ${id}, which the directory does not count in it`);
    for (const id of clones) if (!rec.copies.has(id)) fail(`the island ${rec.id} holds a copy of ${id} made by value, which is no copy for the directory`);
  }
  for (const [id, row] of u.vessels) {
    const at = host.farObject(id);
    if (at && !at.object.removed) hold(id, `the far set of ${at.clockId}`);
    const places = itself.get(id) ?? [];
    if (places.length > 1) fail(`${id} is held twice: in ${places.join(' and in ')}`);
    if (row.islandId !== null && places[0] !== `island ${row.islandId}`) fail(`${id} is in island ${row.islandId} for its row; the host holds it in ${places[0] ?? 'nothing'}`);
    if (row.reservation) {
      const island = u.islands.get(row.reservation.islandId);
      if (island && row.reservation.epoch !== island.epoch) fail(`${id} is reserved by ${island.id} at epoch ${row.reservation.epoch}; the island is at epoch ${island.epoch}`);
    }
  }
}

/** The effects of a call of an operation are carried out, and the host is looked at against the directory at once (`membership`). */
function settled(m: Model, what: string): void {
  m.rg.host.settle();
  membership(m, `after ${what}, before the executor's pass`);
}

function seat(m: Model, accountId: string, vesselId: string, clockId: string | null = null): boolean {
  m.rg.u.connect(accountId, accountId.toUpperCase());
  const a = m.rg.u.attach(accountId, vesselId, clockId);
  settled(m, `attach ${accountId} ${vesselId}`);
  m.log.push(`attach ${accountId} ${vesselId} ${clockId} -> ${a.ok ? a.clockId : a.reason}`);
  return a.ok;
}

function ask(m: Model, accountId: string, request: TimeRequest): boolean {
  const clock = clockOfPilot(m, accountId);
  if (!clock) return false;
  const a = m.rg.u.timeRequest(accountId, m.rg.u.tickOf(clock), request);
  settled(m, `${request.kind} of ${accountId}`);
  m.log.push(`${request.kind} ${accountId} ${JSON.stringify(request)} -> ${a.ok ? 'ok' : a.reason}`);
  return a.ok;
}

/** Up-time moves by whole seconds, the executor brings every island to its plan, and every invariant is looked at after each second. */
function wait(m: Model, seconds: number): void {
  for (let s = 0; s < seconds; s++) {
    m.rg.run(1, { maxSteps: 4000 });
    invariants(m);
  }
}

const unseated = (m: Model): string[] => PILOTS.filter((a) => (m.rg.u.pilots.get(a)?.vesselId ?? null) === null);
/**
 * The records of one of the directory's maps as the model walks them: in the map's own order, or BY KEY when
 * the run is compared with another run of its seed (`Model.ordered`, the restore lane: a restored directory
 * holds its maps in key order, and the model must pick the same record in both).
 */
const walk = <T>(m: Model, list: Iterable<T>, key: (x: T) => string): T[] => (m.ordered ? [...list].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)) : [...list]);
const self = (x: string): string => x;
const seatedVessels = (m: Model): VesselRec[] => walk(m, m.rg.u.pilots.values(), (p) => p.accountId).map((p) => (p.vesselId ? m.rg.u.vessels.get(p.vesselId) : undefined)).filter((r): r is VesselRec => !!r && r.islandId !== null);
const freeSpot = (m: Model): number => 4000 * (1 + m.spots.size) * (m.next() < 0.5 ? 1 : -1) * (0.5 + m.next());

const OPERATIONS: [string, number, (m: Model) => void][] = [
  // TWO ACCOUNTS AT ONE TARGET, on two clocks: both hold a copy before either is inside the armed margin; the first to ask is granted, the other denied.
  ['contest', 3, (m) => {
    const free = unseated(m);
    if (free.length < 2) return;
    const [a, b] = [free[0]!, free[1]!];
    const live = m.rg.u.liveTick();
    const at = freeSpot(m);
    const target = put(m, pickOf(m, OWNERS) ?? null, at, live);
    const d = 320 + m.next() * 300;
    const c = 2 + m.next() * 4;
    const lead = Math.round(20 + m.next() * 100) * TPS;
    const first = put(m, a, at - d, live, c);
    const second = put(m, b, at + d, live + lead, -c);
    if (!seat(m, a, first) || !seat(m, b, second)) return;
    m.log.push(`contest ${a} and ${b} (+${lead / TPS} s) at ${target}, ${d.toFixed(0)} m, ${c.toFixed(1)} m/s`);
    const decided = (): number => (m.rg.u.flush(), m.rg.storage.writes('reservation').filter((w) => w.vesselId === target).length);
    const before = decided();
    for (let s = 0; s < 200 && decided() < before + 2; s++) wait(m, 1);
  }],
  ['ship', 5, (m) => {
    // A parked ship beside something that is there: inside an armed margin, inside the join distance, or further.
    const near = pickOf(m, [...m.spots.keys()].filter((id) => m.rg.u.vessels.has(id)));
    const base = near ? m.spots.get(near)!.ahead : 0;
    const r = m.next();
    const off = (r < 0.5 ? 40 + m.next() * 140 : r < 0.85 ? 250 + m.next() * 600 : 1500 + m.next() * 3000) * (m.next() < 0.5 ? 1 : -1);
    const id = put(m, pickOf(m, [...PILOTS, ...OWNERS]) ?? null, base + off, m.rg.u.liveTick(), 0, m.next() < 0.2);
    m.log.push(`ship ${id} ${off.toFixed(0)} m from ${near}`);
  }],
  ['echoPark', 4, (m) => {
    // A ship parked where a pilot IS or WILL BE (inside its bounding sphere), with its head at, behind or a few seconds ahead of that pilot's island: U5.
    const victim = pickOf(m, seatedVessels(m).filter((r) => m.spots.get(r.id)?.still));
    if (!victim) return;
    const tick = m.rg.host.islands.get(victim.islandId!)?.island.tick;
    if (tick === undefined) return;
    const head = m.next() < 0.5 ? tick + Math.round(1 + m.next() * 12) * TPS : Math.min(tick, m.rg.u.liveTick());
    const id = put(m, pickOf(m, OWNERS) ?? null, m.spots.get(victim.id)!.ahead + (3 + m.next() * 4) * (m.next() < 0.5 ? 1 : -1), head);
    m.log.push(`echoPark ${id} inside ${victim.id}, head ${head - tick} ticks from its island`);
  }],
  ['farClaim', 2, (m) => {
    // A pilot comes to a parked ship of another owner past that owner's limit (31 to 45 days ahead).
    const account = unseated(m)[0];
    const target = pickOf(m, walk(m, m.rg.u.vessels.values(), (r) => r.id).filter((r) => r.status === 'passive' && m.spots.has(r.id) && r.crafts.some((c) => c.ownerId !== null && c.ownerId !== account)));
    if (!account || !target) return;
    const id = put(m, account, m.spots.get(target.id)!.ahead + 150, m.rg.u.liveTick() + Math.round(31 + m.next() * 14) * DAY);
    seat(m, account, id);
  }],
  ['attach', 4, (m) => {
    const account = pickOf(m, PILOTS)!;
    const mine = walk(m, m.rg.u.owned.get(account) ?? [], self).filter((id) => m.rg.u.vessels.get(id)?.status === 'passive');
    const id = pickOf(m, mine);
    if (!id) return;
    seat(m, account, id, m.next() < 0.4 ? pickOf(m, walk(m, m.rg.u.clocks.keys(), self)) ?? null : null);
  }],
  ['wait', 12, (m) => {
    const seconds = m.next() < 0.7 ? 1 + Math.floor(m.next() * 3) : 5 + Math.floor(m.next() * 30);
    wait(m, seconds);
    m.log.push(`wait ${seconds}`);
  }],
  ['commit', 4, (m) => {
    // The first touch, as contact-docking's detection will call it: of a copy the island has reserved, or (it must be refused) of one it has not.
    const island = pickOf(m, walk(m, m.rg.u.islands.values(), (i) => i.id).filter((i) => i.copies.size > 0));
    const copy = island ? pickOf(m, walk(m, island.copies.values(), (c) => c.vesselId)) : undefined;
    if (!island || !copy) return;
    const rec = m.rg.u.vessels.get(copy.vesselId)!;
    const reserved = rec.reservation?.islandId === island.id;
    const head = rec.headTick;
    const c = m.rg.u.commit(island.id, m.next() < 0.1 ? island.epoch - 1 : island.epoch, rec.id);
    settled(m, `commit ${island.id} ${rec.id}`);
    if (c.ok && !reserved) throw new Error(`${rec.id} was committed to ${island.id} without its reservation`);
    if (!c.ok && rec.headTick !== head) throw new Error(`a refused commit moved the head of ${rec.id}`);
    m.log.push(`commit ${island.id} ${rec.id} -> ${c.ok ? 'ok' : c.reason}`);
  }],
  ['jump', 5, (m) => {
    const account = pickOf(m, PILOTS)!;
    const clock = clockOfPilot(m, account);
    if (!clock) return;
    const r = m.next();
    const seconds = r < 0.5 ? 30 + m.next() * 300 : r < 0.8 ? 3600 * (1 + m.next() * 30) : 86400 * (20 + m.next() * 30);
    ask(m, account, { kind: 'jumpToTick', tick: m.rg.u.tickOf(clock) + Math.round(seconds) * TPS });
  }],
  ['jumpClock', 4, (m) => {
    const account = pickOf(m, PILOTS)!;
    const to = pickOf(m, walk(m, m.rg.u.clocks.keys(), self));
    if (to) ask(m, account, { kind: 'jumpToClock', clockId: to });
  }],
  ['rate', 3, (m) => {
    const account = pickOf(m, PILOTS)!;
    ask(m, account, { kind: 'setRate', warpIndex: m.next() < 0.7 ? Math.floor(m.next() * 3) : Math.floor(m.next() * WARP_LEVELS.length) });
    wait(m, 1);
  }],
  ['hold', 2, (m) => {
    const account = pickOf(m, PILOTS)!;
    const p = m.rg.u.pilots.get(account);
    if (p) ask(m, account, { kind: 'hold', on: !p.holding });
  }],
  ['burn', 2, (m) => {
    // A pilot of a craft with an engine opens the throttle for two seconds (and is then not coasting: its requests say so).
    const p = pickOf(m, walk(m, m.rg.u.pilots.values(), (x) => x.accountId).filter((x) => x.vesselId !== null && !x.holding && m.rg.u.vessels.get(x.vesselId)?.status === 'attended'));
    if (!p || !p.vesselId) return;
    const spot = m.spots.get(p.vesselId);
    if (spot) spot.still = false;
    m.rg.host.input(p.accountId, { kind: 'controls', vesselId: p.vesselId, controls: controls({ throttle: 1 }), sasHold: null });
    m.rg.run(0.2, { maxSteps: 4000 });
    ask(m, p.accountId, { kind: 'jumpToTick', tick: m.rg.u.tickOf(clockOfPilot(m, p.accountId)!) + 600 * TPS });
    wait(m, 2);
    m.rg.host.input(p.accountId, { kind: 'controls', vesselId: p.vesselId, controls: controls({ throttle: 0 }), sasHold: null });
    wait(m, 1);
    m.log.push(`burn ${p.accountId} ${p.vesselId}`);
  }],
  ['link', 1, (m) => {
    const a = pickOf(m, PILOTS)!;
    const b = pickOf(m, PILOTS)!;
    const pa = m.rg.u.pilots.get(a);
    if (!pa || a === b) return;
    const asked = m.rg.u.timeRequest(a, pa.lastStampedTick, { kind: 'link', accountId: b });
    if (asked.proposalId && m.rg.u.pilots.has(b)) m.rg.u.timeRequest(b, 0, { kind: 'reply', proposalId: asked.proposalId, accept: m.next() < 0.8 });
    settled(m, `link ${a} ${b}`);
    m.log.push(`link ${a} ${b}`);
  }],
  ['advance', 2, (m) => {
    const account = pickOf(m, PILOTS)!;
    const target = pickOf(m, walk(m, m.rg.u.vessels.keys(), self));
    if (target) ask(m, account, { kind: 'askAdvance', vesselId: target });
  }],
  ['logout', 3, (m) => {
    const account = pickOf(m, PILOTS)!;
    const kind = m.next();
    if (kind < 0.4) m.rg.u.socketLost(account);
    else if (kind < 0.6) m.rg.u.socketBack(account);
    else m.rg.u.leave(account);
    settled(m, `logout ${account}`);
    m.log.push(`logout ${account} ${kind.toFixed(2)}`);
  }],
  ['fence', 1, (m) => {
    const island = pickOf(m, walk(m, m.rg.u.islands.values(), (i) => i.id));
    if (!island) return;
    m.rg.u.fence(island.id);
    // (NOT looked at before the executor's pass: a fence tells the island NOTHING, on purpose. The holder it
    // fences is presumed gone, its copies are released in the records at once, and the host that goes on with
    // the island, here the same one, gives them back at its next look: `UniverseHost.reconcile`.)
    m.rg.host.settle();
    m.log.push(`fence ${island.id}`);
  }],
  ['crash', 1, (m) => {
    const rec = pickOf(m, walk(m, m.rg.u.vessels.values(), (r) => r.id).filter((r) => r.status === 'passive'));
    if (!rec) return;
    m.rg.u.remove(rec.id, 'destroyed', m.next() < 0.5);
    settled(m, `crash ${rec.id}`);
    m.log.push(`crash ${rec.id}`);
  }],
];
const TOTAL = OPERATIONS.reduce((n, o) => n + o[1], 0);

function invariants(m: Model): void {
  const { rg } = m;
  const u = rg.u;
  const host = rg.host;
  const fail = (text: string): never => {
    throw new Error(text);
  };
  const live = u.liveTick();
  // FUZZ_ISLAND_TRACE=<file>: every look, one line: each island on its clock, where the directory holds it and where it stands, what holds it, what is in it.
  if (process.env.FUZZ_ISLAND_TRACE) {
    // (F21: and the island's clock - where it stands, its rate, its anchor - and whether the host has it behind.)
    const clockOf = (id: string): string => {
      const c = u.clocks.get(id);
      return c ? `clk ${u.tickOf(c) - live} r${c.rate} t0 ${c.tick0 - live} up0 ${c.anchorUpMs}${c.behind ? ' BEHIND' : ''}` : 'clk gone';
    };
    const line = [...u.islands.values()].map((r) => `${r.id}@${r.clockId} ${clockOf(r.clockId)} dir ${r.tick - live} real ${(host.islands.get(r.id)?.island.tick ?? NaN) - live}${host.islands.get(r.id)?.behind ? ' hb' : ''} held [${[...r.heldFor]}] v[${[...r.vessels]}] c[${[...r.copies.values()].map((x) => `${x.vesselId}:${x.reservation}`)}] members[${host.islands.get(r.id)?.island.members.map((x) => x.vessel.id) ?? 'NO ISLAND'}]`);
    appendFileSync(process.env.FUZZ_ISLAND_TRACE, `${m.log.length} ${m.log.at(-1) ?? ''} || ${line.join(' | ')}\n`);
  }
  // ---- The first lane's invariants, on the directory under the host.
  let passive = 0;
  for (const [id, rec] of u.vessels) {
    const before = m.heads.get(id);
    if (before !== undefined && rec.headTick < before) fail(`the head of ${id} went back from ${before} to ${rec.headTick}`);
    // NO HEAD GOES PAST liveTick + advanceLimit OF A CRAFT WHOSE OWNER IS NEITHER ABOARD NOR ACCEPTING (5.2, U2).
    if (before !== undefined && rec.headTick > before) {
      const clock = rec.clockId !== null ? u.clocks.get(rec.clockId) : null;
      // (Aboard: at a seat of it, at hold too. An owner who left a moment ago took it there herself: the look before had her aboard.)
      const aboard = new Set([...u.pilots.values()].filter((p) => p.vesselId === id).map((p) => p.accountId));
      for (const account of m.aboard.get(id) ?? []) aboard.add(account);
      // (U2: "`limit` is infinite for the viewer's own vessels, for party members' vessels": an owner who is in the
      // party of the island that took her ship, or reserved it, is not limited by it. Before builder F6 the lane
      // did not know a party: seed 2946, a pilot linked with the owner of a ship she had parked beside, 32 days
      // ahead; the link made the ship solid for her, and the first touch took it there.)
      const taker = rec.islandId !== null ? u.islands.get(rec.islandId) : rec.reservation ? u.islands.get(rec.reservation.islandId) : undefined;
      const party = taker ? islandParty(u, taker) : new Set<string>();
      for (const c of rec.crafts) {
        if (c.ownerId === null || aboard.has(c.ownerId) || clock?.acceptedBy.has(c.ownerId) || party.has(c.ownerId)) continue;
        if (rec.headTick > live + u.advancePolicyTicks(c) + TPS) fail(`${id} was taken to ${(rec.headTick - live) / DAY} days ahead: past the limit of ${c.ownerId}, who is not aboard and has not agreed`);
      }
    }
    m.heads.set(id, rec.headTick);
    m.aboard.set(id, [...u.pilots.values()].filter((p) => p.vesselId === id).map((p) => p.accountId));
    m.ever.add(id);
    if (!u.issuedIds.has(id)) fail(`${id} lives without having been issued`);
    if (rec.status === 'passive') passive++;
    if (rec.islandId !== null) {
      const island = u.islands.get(rec.islandId);
      if (!island || !island.vessels.has(id)) fail(`${id} names the holder ${rec.islandId}, which does not hold it`);
      if (rec.status === 'passive' || rec.status === 'cruising' || rec.status === 'tombstone') fail(`${id} is ${rec.status} and held by an island`);
      if (rec.clockId !== island!.clockId) fail(`${id} is on clock ${rec.clockId} in an island of ${island!.clockId}`);
    } else if (rec.status === 'attended' || rec.status === 'unattended') fail(`${id} is ${rec.status} and held by nobody`);
    if (rec.reservation) {
      const island = u.islands.get(rec.reservation.islandId);
      if (!island) fail(`${id} is reserved by ${rec.reservation.islandId}, which is gone`);
      if (!rec.reservation.committed && rec.status !== 'passive') fail(`${id} has an uncommitted reservation and is ${rec.status}`);
      if (!rec.reservation.committed && island!.copies.get(id)?.reservation !== 'granted') fail(`${id} is reserved by ${island!.id}, which holds no granted copy`);
      if (rec.reservation.clockId !== island!.clockId) fail(`the reservation of ${id} names clock ${rec.reservation.clockId}, its island is on ${island!.clockId}`);
    }
    if (rec.status !== 'passive' && rec.status !== 'tombstone') {
      const clock = rec.clockId ? u.clocks.get(rec.clockId) : null;
      if (!clock || !clock.vessels.has(id)) fail(`${id} (${rec.status}) is on no clock that lists it`);
    }
  }
  if (passive !== u.passiveCount) fail(`the passive count is ${u.passiveCount}, there are ${passive} passive rows`);
  for (const id of m.ever) if (!u.issuedIds.has(id)) fail(`${id} was live and is not in the issued ids`);
  for (const clock of u.clocks.values()) {
    if (u.tickOf(clock) - live > u.rules.time.leadCap * TPS + TPS) fail(`clock ${clock.id} is past the lead cap`);
    for (const member of clock.members.values()) if (u.pilots.get(member.accountId)?.clockId !== clock.id) fail(`${member.accountId} is a member of ${clock.id} and sits elsewhere`);
  }
  for (const p of u.pilots.values()) {
    if (p.clockId !== null && !u.clocks.get(p.clockId)?.members.has(p.accountId)) fail(`${p.accountId} sits on ${p.clockId}, which does not list it`);
    // THE ONE FACT OF A SEAT (review 3, findings 4 and 7; request -55, F4: "its pilot invariant is restated so that it sees
    // this finding and F7"). It read "sits in X, which is gone" THROUGH THE LINEAGE: a seat in a tombstone and a seated pilot
    // on no clock passed. The row she sits in is the row itself, not a tombstone; a seated pilot is on a clock.
    if (p.vesselId !== null) {
      const row = u.vessels.get(p.vesselId);
      if (!row || row.status === 'tombstone') fail(`${p.accountId} sits in ${p.vesselId}, which is ${row ? `a tombstone (it names ${row.mergedInto})` : 'gone'}`);
      if (p.clockId === null) fail(`${p.accountId} is seated in ${p.vesselId}${p.holding ? ' at hold' : ''} and on no clock`);
    }
  }
  lookAtPads(u, m.pads, `seed ${m.seed}`);

  // ---- The host against the directory: every island is real, holds what the directory says, and nothing is held twice.
  for (const fx of rg.seen.slice(m.seenEffects)) {
    if (fx.kind === 'clearing' && fx.on) m.laters.add(fx.later);
    if (fx.kind === 'removed' && fx.reason === 'recovered' && !m.laters.has(fx.vesselId)) fail(`${fx.vesselId} was recovered and was not the later arrival of a U5 pair`);
  }
  m.seenEffects = rg.seen.length;
  membership(m, 'at a look');
  if (host.islands.size !== u.islands.size) fail(`the host runs ${host.islands.size} islands, the directory has ${u.islands.size}`);
  const unreserved = new Set<string>();
  for (const rec of u.islands.values()) {
    const h = host.islands.get(rec.id);
    if (!h) return fail(`island ${rec.id} of the directory is not on the host`);
    const island = h.island;
    if (h.clockId !== rec.clockId) fail(`island ${rec.id} is on ${rec.clockId}; the host runs it on ${h.clockId}`);
    const clock = u.clocks.get(rec.clockId);
    if (!clock) return fail(`island ${rec.id} is on clock ${rec.clockId}, which is gone`);
    // It stands where the directory holds it (a jump lands before anything looks), and not ahead of its clock.
    if (rec.tick > island.tick && !island.mustIntegrate()) fail(`island ${rec.id} stands at ${island.tick}; the directory holds it at ${rec.tick} (clock ${rec.clockId} at ${u.tickOf(clock)}, held for [${[...rec.heldFor]}], merge tick ${island.mergeTick}, members ${island.members.map((x) => `${x.vessel.id}:${island.tierOf(x.vessel.id)}`).join(' ')})`);
    if (island.tick > u.tickOf(clock) + 1) fail(`island ${rec.id} is ${island.tick - u.tickOf(clock)} ticks ahead of its clock`);
    const members = new Set(island.members.map((x) => x.vessel.id));
    for (const id of rec.vessels) if (!members.has(id)) fail(`${id} is in island ${rec.id} for the directory and not in the island`);
    for (const id of rec.copies.keys()) if (!members.has(id)) fail(`island ${rec.id} holds a copy of ${id} for the directory and not in the island`);
    for (const id of members) if (!rec.vessels.has(id) && !rec.copies.has(id)) fail(`the island ${rec.id} holds ${id}, which the directory does not count in it`);
    for (const id of rec.vessels) if (host.farObject(id)) fail(`${id} is in island ${rec.id} and in a far set`);
    // NO TOUCH WITHOUT A RESERVATION: a copy the island has not been granted has never left the Armed tier.
    for (const copy of rec.copies.values()) {
      const row = u.vessels.get(copy.vesselId);
      if (!row) fail(`island ${rec.id} holds a copy of ${copy.vesselId}, which is gone`);
      if (copy.reservation === 'granted' && row!.reservation?.islandId !== rec.id) fail(`island ${rec.id} holds a granted copy of ${copy.vesselId} that it has not reserved`);
      // (The island sorts its members into tiers when one is admitted, and asks at its next control tick: a copy
      // that comes in inside the margin of another member is out of the Armed tier for that one control tick. Two
      // looks in a row, three control ticks apart, would be a copy that is stepped without being asked for.)
      if (copy.reservation !== 'granted' && !rec.heldFor.has('reservation') && island.tierOf(copy.vesselId) !== 'armed') {
        const key = `${rec.id}|${copy.vesselId}`;
        // COUNTED, NOT THROWN (found by seed 238, for the lead; the last test of this file is the expected failure):
        // a copy inside the armed margin of a RESERVED COPY, not of one of the island's own vessels, is stepped out
        // of the Armed tier and the host does not ask for it; the directory, which measures the margin against the
        // island's own vessels only, does not hold the island either.
        if (m.unreserved.has(key)) m.notAsked.add(`seed ${m.seed}: the copy of ${copy.vesselId} in island ${rec.id} is ${island.tierOf(copy.vesselId)} (${island.integrationCause(copy.vesselId)}) without a reservation at two looks in a row`);
        unreserved.add(key);
      }
    }
    // U5 is bounded in the directory's own books too (the first lane's check).
    for (const pair of rec.clearing.values()) if (rec.tick - pair.sinceTick > (u.rules.claim.clearingTimeout + 2) * TPS) fail(`the U5 pair ${pair.a}|${pair.b} has stood for ${(rec.tick - pair.sinceTick) / TPS} s`);
  }
  m.unreserved = unreserved;
  // A seated pilot is at the helm of an attended member (U7: before a control input is accepted).
  for (const p of u.pilots.values()) {
    const row = p.vesselId !== null ? u.vessels.get(p.vesselId) : null;
    if (!row || row.status !== 'attended' || row.islandId === null) continue;
    const island = host.islands.get(row.islandId)!.island;
    if (!island.member(row.id)?.attended || island.seatOf(p.accountId)?.vesselId !== row.id) fail(`${p.accountId} is seated in ${row.id} and is not at a seat of it in island ${row.islandId}`);
    // NEVER IN ANOTHER PILOT's CRAFT (review 3, finding 4): the craft her island seat sits in is hers, or nobody's.
    const seat = island.seatOf(p.accountId)!;
    const owner = seat.craftId !== null ? island.member(row.id)!.vessel.crafts.find((c) => c.craftId === seat.craftId)?.ownerId ?? null : null;
    if (owner !== null && owner !== p.accountId) fail(`${p.accountId} is seated in the craft ${seat.craftId} of ${row.id}, which is ${owner}'s`);
  }

  // ---- NO VESSEL IS SOLID FOR A CLOCK WHILE OVERLAPPING ONE THAT WAS THERE FIRST (the module comment).
  // Two PASSIVE vessels that overlap are on no clock (U12; decision 53 leaves them). They are remembered: when one
  // of such a pair is later claimed, neither became solid inside the other, and U5 as written opens no pair.
  // That case is COUNTED and told to the lead, not failed (hand-off 0.0).
  const parked = walk(m, u.vessels.values(), (r) => r.id).filter((r) => r.status === 'passive' && !r.landed);
  for (let i = 0; i < parked.length; i++) {
    for (let j = i + 1; j < parked.length; j++) {
      const [a, b] = [parked[i]!, parked[j]!];
      const d = u.separation(a, b, Math.max(a.headTick, b.headTick))?.distance;
      if (d !== undefined && d < a.radius + b.radius - 2) m.parked.add(a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`);
    }
  }
  const c = u.rules.claim;
  const apart = new Set<string>();
  const standing = new Set<string>();
  // (By key when the run is compared with another: asking whether a row is solid computes its chain, and how far a chain is computed is state.)
  for (const rec of walk(m, u.islands.values(), (x) => x.id)) {
    const h = host.islands.get(rec.id)!;
    const clock = u.clocks.get(rec.clockId)!;
    const t = h.island.tick;
    const party = islandParty(u, rec);
    const inIsland = new Set(h.island.members.map((x) => x.vessel.id));
    for (const aId of walk(m, rec.vessels, self)) {
      const a = u.vessels.get(aId);
      if (!a || a.landed) continue;
      for (const b of walk(m, u.vessels.values(), (x) => x.id)) {
        if (b === a || b.landed || b.status === 'tombstone') continue;
        const onClock = b.status !== 'passive' && b.clockId === clock.id;
        if (onClock && (b.islandId !== rec.id || b.id < a.id)) continue;
        if (!onClock && !(b.status === 'passive' && isSolidFor(u, b, clock, party, t))) continue;
        const member = inIsland.has(b.id);
        // THE MEASURE IS ONE (builder F7; review 2, N4; seeds 446, 747, 931): THE VESSELS' EXTENTS ABOUT THEIR
        // CENTRES OF MASS (`host.rowRadius`), between the centres of mass. Two members of one island: where the
        // ISLAND has them at its tick, with the extents of the vessels as the island holds them now. A vessel that
        // is not in the island: the directory's rows, the centres of mass on their conics with the rows' radii,
        // which are that same extent as last reported. (F5 measured two members as the island does, between
        // origins with the island's bounding radii about the origins, while a row held the sum of that radius and
        // the distance of the centre of mass from the origin; with a row that holds the extent itself that measure
        // would call for a U5 pair between two craft whose hulls are fifteen metres apart: seed 446.)
        let distance: number | null = null;
        let reach = a.radius + b.radius;
        if (member) {
          distance = v3.dist(comOf(h.island, a.id), comOf(h.island, b.id));
          reach = rowRadius(h.island.member(a.id)!.vessel) + rowRadius(h.island.member(b.id)!.vessel);
        } else if (a.headTick <= t) distance = u.separation(a, b, t)?.distance ?? null;
        if (distance === null) continue;
        const key = `${rec.id}|${a.id}|${b.id}`;
        if (distance >= reach - 2) {
          apart.add(key);
          m.met.delete(key);
          continue;
        }
        standing.add(key);
        // They came together by their own motion: contact's business, not a materialisation, FOR AS LONG AS THEY
        // STAY TOGETHER (two bounding spheres overlap for many seconds before two hulls touch, and while two craft
        // lie alongside: before builder F5 the pair was passed over at the first look only and held to a U5 pair
        // at the second; seed 931, a capsule that drifted back onto a parked ferry after a burn).
        // A VESSEL BORN INSIDE THE ISLAND (a division of a member: a stage, an undock, a joint a collision broke) is in
        // contact with what it was born of, and with what broke it off, from its first tick: they came together by the
        // island's own motion - no materialisation, no U5 pair - and are held as such for as long as they stay together
        // (F23, seed 1696: the ascent stage of s5, its joint broken by s7 at 7.3 m/s, born 2.8 m from s5 - "handed over from
        // the directory" is how `lineage.bornInIsland` enters a birth - was held to a U5 pair at its first look).
        if (!m.overlaps.has(key) && !m.apart.has(key) && m.rg.born.some((x) => x.islandId === rec.id && (x.vesselId === a.id || x.vesselId === b.id))) m.met.add(key);
        if ((m.apart.has(key) && !m.overlaps.has(key)) || m.met.has(key)) {
          m.met.add(key);
          continue;
        }
        // Two ships that were parked inside each other (U12), one of which is now on a clock (claimed, or its owner
        // took the seat): A U5 PAIR LIKE ANY OTHER since the lead's decision F4 (it was counted and passed over
        // before): the invariant below holds it to the pair and its 30 s.
        if (m.parked.has(a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`) && !m.claimedBeside.has(key)) {
          count(m.counts, 'on a clock while overlapping a ship it was parked inside (a U5 pair since F4)');
          m.claimedBeside.add(key);
        }
        let o = m.overlaps.get(key);
        if (!o) m.overlaps.set(key, (o = { sinceTick: t, memberSinceTick: null }));
        // (With what the directory measures the pair by: the distance between the rows' states at the island's tick, the two radii, and how far each row's head is behind that tick.)
        const rows = u.separation(a, b, Math.max(t, a.headTick, b.headTick))?.distance;
        const say = `${b.id} (${b.status}) is solid for clock ${clock.id} and ${distance.toFixed(1)} m from ${a.id} of island ${rec.id}, which was there [rows ${rows === undefined ? 'not computed' : `${rows.toFixed(1)} m`} apart, radii ${a.radius.toFixed(1)} + ${b.radius.toFixed(1)} m, heads ${a.headTick - t} and ${b.headTick - t} ticks from the island's, ${a.id} ${a.status}]`;
        if (!member) {
          if (t - o.sinceTick > (c.neighbourRefresh + 2) * TPS) fail(`${say}: ${(t - o.sinceTick) / TPS} s, and it is not in the island`);
          continue;
        }
        o.memberSinceTick ??= t;
        const pair = rec.clearing.get(a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`);
        if (!pair) fail(`${say}: in one island, and no U5 pair`);
        if (!h.island.clearingPairs.some((x) => (x.a === a.id && x.b === b.id) || (x.a === b.id && x.b === a.id))) fail(`${say}: the directory has the U5 pair and the island has contact on`);
        if (t - o.memberSinceTick > (c.clearingTimeout + 2) * TPS) fail(`${say}: ${(t - o.memberSinceTick) / TPS} s inside it, past the ${c.clearingTimeout} s of U5`);
      }
    }
  }
  for (const key of [...m.overlaps.keys()]) {
    if (standing.has(key)) continue;
    m.overlaps.delete(key);
    count(m.counts, 'overlaps ended');
  }
  // (A pair that is no longer looked at, because one of the two left the island or is gone, has not "met" any more.)
  for (const key of [...m.met]) if (!standing.has(key)) m.met.delete(key);
  m.apart = apart;
}

/**
 * What a run of a sequence leaves to be compared with another run of the same seed (the restore lane): per
 * operation, what it logged of its answers, everything the host told since (effects, events, fates,
 * acknowledgements), every island's tick and hash, the next timer; and every batch the store was handed.
 */
interface Trace {
  lines: string[];
  batches: string[];
  restores: number;
}

/** Where the texts of two batches part: the first write that differs, both sides (`FUZZ_ISLAND_WINDOW=1`: with the writes around it). */
function firstDifferentWrite(restored: string, never: string): string {
  const x = JSON.parse(restored) as [number, number, number, unknown[]];
  const y = JSON.parse(never) as [number, number, number, unknown[]];
  for (let w = 0; w < Math.max(x[3].length, y[3].length); w++) {
    const p = JSON.stringify(x[3][w] ?? null);
    const q = JSON.stringify(y[3][w] ?? null);
    if (p !== q) {
      let more = '';
      if (process.env.FUZZ_ISLAND_WINDOW) {
        const show = (list: unknown[]): string => list.slice(Math.max(0, w - 4), w + 8).map((s) => JSON.stringify(s).slice(0, 330)).join('\n      ');
        more += `\n  RESTORED around:\n      ${show(x[3])}\n  NEVER around:\n      ${show(y[3])}`;
      }
      return `write ${w}: ${p.slice(0, 1500)}\n   never: ${q.slice(0, 1500)}${more}`;
    }
  }
  return `the head: ${JSON.stringify(x.slice(0, 3))} against ${JSON.stringify(y.slice(0, 3))}`;
}

/** A value as the text two equal values share (bytes as their length and a sum of them; a number that is not finite by its name). */
const text = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (x instanceof Uint8Array ? `bytes(${x.length}:${x.reduce((n, b) => (n * 31 + b) >>> 0, 7)})` : typeof x === 'number' && !Number.isFinite(x) ? String(x) : x));

/**
 * `kill`: THE PROCESS DIES BEFORE EVERY `kill`-th OPERATION and the universe is made again from its store (a new
 * directory, a new host: `HostRig.restore`), again and again; a run that is never stopped writes its pending
 * batch at the same places and goes on. `trace`: what the run leaves to be compared.
 */
async function sequence(seed: number, rg: HostRig, shared: Pick<Model, 'denials' | 'counts' | 'pads' | 'notAsked'>, kill: { every: number; restore: boolean } | null = null, trace: Trace | null = null, each: ((i: number) => void) | null = null): Promise<Model> {
  const m: Model = { rg, seed, next: rng(seed), log: [], n: 0, spots: new Map(), heads: new Map(), aboard: new Map(), ever: new Set(), apart: new Set(), met: new Set(), overlaps: new Map(), laters: new Set(), parked: new Set(), claimedBeside: new Set(), unreserved: new Set(), seenEffects: 0, ...shared, ordered: kill !== null };
  // Every refusal the directory makes is counted by kind: the host's own asks (admit, reserve) and the pilots'.
  const counting = (): void => {
    const u = rg.u as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const name of ['admit', 'reserve', 'commit', 'attach', 'timeRequest']) {
      const inner = u[name]!.bind(rg.u);
      u[name] = (...args: unknown[]) => {
        const out = inner(...args) as { ok: boolean; reason?: string };
        const what = name === 'timeRequest' ? (args[2] as TimeRequest).kind : name;
        count(m.counts, `${what} asked`);
        if (!out.ok) count(m.denials, `${what}: ${kindOf(out.reason ?? 'refused')}`);
        return out;
      };
    }
    // (`FUZZ_ISLAND_TRACE`: every effect the host carries out, in order, between the looks.)
    if (process.env.FUZZ_ISLAND_TRACE) {
      const file = process.env.FUZZ_ISLAND_TRACE;
      const drain = rg.u.drainEffects.bind(rg.u);
      rg.u.drainEffects = () => {
        const effects = drain();
        for (const e of effects) appendFileSync(file, `    effect ${text(e).slice(0, 400)}\n`);
        return effects;
      };
      // (F23: and every island's events and every birth the host is told of - a vessel born of a division enters its
      // island "handed over from the directory", `lineage.bornInIsland`, and only these say it was born.)
      const told = rg.host.listener;
      rg.host.listener = {
        ...told,
        events: (source, events) => {
          for (const ev of events) appendFileSync(file, `    event ${source.islandId}@${source.tick} ${text(ev).slice(0, 300)}\n`);
          told.events?.(source, events);
        },
        born: (islandId, vesselId, fromVesselId) => {
          appendFileSync(file, `    born ${vesselId} of ${fromVesselId} in ${islandId}\n`);
          told.born?.(islandId, vesselId, fromVesselId);
        },
      };
    }
    if (!trace) return;
    const storage = rg.storage;
    const write = storage.write.bind(storage);
    storage.write = (batch): void => {
      write(batch);
      trace.batches.push(text([batch.seq, batch.upMs, batch.wallMs, batch.writes]));
    };
  };
  counting();
  const told = { log: 0, seen: 0, events: 0, fates: 0, acks: 0 };
  for (let i = 0; i < OPS; i++) {
    let roll = m.next() * TOTAL;
    let op = OPERATIONS[0]!;
    if (i > 0) {
      for (const candidate of OPERATIONS) {
        roll -= candidate[1];
        if (roll < 0) {
          op = candidate;
          break;
        }
      }
    }
    try {
      if (kill && i > 0 && i % kill.every === 0) {
        // (Both runs write a batch here, an empty one when nothing is pending: the store then holds the up-time of
        // this moment, which is where a universe restored from it goes on. One of them then dies.)
        rg.u.flush(true);
        if (kill.restore) {
          await rg.restore(rg.storage.read()!);
          counting();
          if (trace) trace.restores++;
          // The restored universe holds every invariant where the one before it stood.
          invariants(m);
        }
      }
      op[2](m);
      // One pass of the executor after every operation, as a shard makes ten a second: a jump lands, a seat is taken.
      rg.run(0.1, { maxSteps: 4000 });
      invariants(m);
      // (`each`: what a gateway does after the pass, as the lane that compares the sessions' streams does it.)
      each?.(i);
      if (trace) {
        const islands = [...rg.host.islands.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map((h) => `${h.id}@${h.island.tick}=${h.island.hash()}`);
        trace.lines.push(`${i} ${op[0]}: ${m.log.slice(told.log).join(' ; ')} || ${text(rg.seen.slice(told.seen))} || ${text(rg.events.slice(told.events))} || ${text(rg.fates.slice(told.fates).map((x) => [x.vesselId, x.reason, x.bodyId, x.ut, x.latitude, x.longitude, x.from]))} || ${text(rg.acks.slice(told.acks))} || ${islands.join(' ')} || timer ${rg.u.nextDueUpMs()}`);
        told.log = m.log.length;
        told.seen = rg.seen.length;
        told.events = rg.events.length;
        told.fates = rg.fates.length;
        told.acks = rg.acks.length;
      }
    } catch (error) {
      const refused = [...m.denials].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${v} x ${k}`).join('; ');
      throw new Error(`island fuzz seed ${seed}, operation ${i} (${op[0]}): ${(error as Error).message}\n${m.log.slice(-25).join('\n')}\nrefusals so far: ${refused}`, { cause: error });
    }
  }
  // AT THE END OF THE FLIGHT, THE DIRECTORY AND THE ISLANDS (review 4 of contact-docking, finding N1, the reviewer's own check,
  // universe F24): every row that names an island of the host is a member of it, and every member has its row there - or is
  // a copy the directory's record of the island lists (U4: a passive vessel's row names no island).
  for (const [islandId, h] of rg.host.islands) {
    for (const mem of h.island.members) {
      const row = rg.u.vessels.get(mem.vessel.id);
      if (rg.u.islands.get(islandId)?.copies.has(mem.vessel.id) && row && row.status !== 'tombstone') continue;
      if (!row || row.islandId !== islandId) throw new Error(`island fuzz seed ${seed}, at the end: member "${mem.vessel.id}" of ${islandId} - its row ${row ? `says island ${row.islandId} (${row.status})` : 'is none'}\n${m.log.slice(-25).join('\n')}`);
    }
  }
  for (const [id, row] of rg.u.vessels) {
    if (row.islandId === null || !rg.host.islands.has(row.islandId) || rg.host.islands.get(row.islandId)!.island.member(id)) continue;
    throw new Error(`island fuzz seed ${seed}, at the end: the row "${id}" (${row.status}) says island ${row.islandId} - no such member\n${m.log.slice(-25).join('\n')}`);
  }
  count(m.counts, 'operations', OPS);
  count(m.counts, 'vessels', m.ever.size);
  rg.u.flush();
  for (const w of rg.storage.writes('reservation')) count(m.counts, `reservation ${w.result}`);
  if (pick(rg.seen, 'offer').length > 0) count(m.counts, 'offers by relation', pick(rg.seen, 'offer').length);
  count(m.counts, 'U5 pairs', pick(rg.seen, 'clearing').filter((e) => e.on).length);
  count(m.counts, 'recovered', pick(rg.seen, 'removed').filter((e) => e.reason === 'recovered').length);
  count(m.counts, 'simulated seconds', Math.round((rg.u.liveTick() - m.rg.u.live.tick0) / TPS));
  rg.host.dispose();
  return m;
}

/** The seeds that found a fault of src/universe (each fixed with a test of its own; hand-off 0.0): run with every run of the lane. */
// (Builder F6, from the gate's third thousand and from the gate re-run after the commit order of review 2's N2: 2124
// and 2818, a seat taken in a ship that cruises (cruising-seat.test.ts); 2321 and 2430, a jump out of and into a
// ship the clock leaves behind, and 184, 1001 and 1707, the same with a ship its island had only reserved
// (rules-u6-u11.test.ts, `U8.leftBehind`); 2497, an island left held for a copy that was removed
// (rules-u1-u5.test.ts, `U4.removed.hold`); 2946, the lane's own: it did not know that a party is not limited, U2.)
const FOUND = [75, 105, 129, 162, 200, 238, 255, 1001, 2124, 2321, 2497, 2946];

describe('the model-based fuzzer on REAL ISLANDS (ARCHITECTURE 28.2; the second lane)', () => {
  const shared = { denials: new Map<string, number>(), counts: new Map<string, number>(), pads: padWatch(), notAsked: new Set<string>() };

  it(`${SEQUENCES} seeded sequences of ${OPS} operations through UniverseHost, and the ${FOUND.length} that found a fault, hold every invariant after every operation and every second, the overlap invariant among them`, async () => {
    // Lifetimes of minutes, as in the first lane, so that expiry happens inside a sequence.
    const rules = rulesWith({ expiry: { craftRetention: 7200, unownedCraftRetention: 1800, unownedAssemblyRetention: 1800, debrisRetention: 600, sweepInterval: 1 } });
    const seeds = [...new Set([...Array.from({ length: SEQUENCES }, (_, k) => FROM + k), ...(process.env.FUZZ_ISLAND_FROM ? [] : FOUND)])];
    // (`FUZZ_ISLAND_KEEP_GOING=1`, the gate's way: a sequence that fails is written down, with its seed and
    // operation, and the run goes on to the next seed; the test fails at the end with all of them. `FUZZ_REPORT=<file>`
    // takes each failure as it happens and a line of progress every hundred sequences. `FUZZ_SEED_LOG=<file>`: a line a
    // sequence, its seed and its own counts that are not zero, so that two runs' DONE lines that differ name the
    // seeds they differ in.)
    const failures: string[] = [];
    let ran = 0;
    for (const seed of seeds) {
      const was = new Map(shared.counts);
      try {
        await sequence(seed, await hostRig(rules), shared);
        if (process.env.FUZZ_SEED_LOG) appendFileSync(process.env.FUZZ_SEED_LOG, `${seed} ${[...shared.counts].sort().map(([k, v]) => `${k}=${v - (was.get(k) ?? 0)}`).filter((x) => !x.endsWith('=0')).join(',')}\n`);
      } catch (error) {
        if (!process.env.FUZZ_ISLAND_KEEP_GOING) throw error;
        failures.push((error as Error).message.split('\n')[0]!);
        if (process.env.FUZZ_REPORT) appendFileSync(process.env.FUZZ_REPORT, `${failures.at(-1)}\n`);
      }
      if (++ran % 100 === 0 && process.env.FUZZ_REPORT) appendFileSync(process.env.FUZZ_REPORT, `island fuzz: ${ran} sequences from ${FROM} run, ${failures.length} failed\n`);
    }
    if (process.env.FUZZ_REPORT) appendFileSync(process.env.FUZZ_REPORT, `island fuzz: DONE ${seeds.length} sequences from ${FROM}, ${failures.length} failed; ${[...shared.counts].sort().map(([k, v]) => `${k} ${v}`).join(', ')}\n`);
    expect(failures).toEqual([]);
    const denied = [...shared.denials].sort((a, b) => b[1] - a[1]);
    const total = denied.reduce((n, d) => n + d[1], 0);
    console.log(`island fuzz: ${seeds.length} sequences; ` + [...shared.counts].sort().map(([k, v]) => `${k} ${v}`).join(', '));
    console.log(`island fuzz: copies out of the Armed tier and not asked for: ${shared.notAsked.size}` + (shared.notAsked.size > 0 ? ` (first: ${[...shared.notAsked][0]})` : ''));
    console.log(`island fuzz: ${total} DENIALS of ${denied.length} kinds: ` + denied.map(([k, v]) => `${v} x ${k}`).join('; '));
    console.log(`island fuzz: what a player sees of a pad: two on one pad ${padFaults(shared.pads, 'twoOnPad')}, unflown past the hold ${padFaults(shared.pads, 'unflownPastHold')}, past the cap ${padFaults(shared.pads, 'stayPastCap')} (no pad operation in this lane)`);
    // The sequences did what they are for: contested requests were refused, U4 denied a second asker, U5 pairs were opened and ended.
    if (SEQUENCES < 12) return;
    expect(shared.counts.get('reservation denied') ?? 0).toBeGreaterThan(11);
    expect(shared.counts.get('reservation granted') ?? 0).toBeGreaterThan(SEQUENCES);
    expect(shared.counts.get('U5 pairs') ?? 0).toBeGreaterThan(0);
    expect(denied.length).toBeGreaterThan(8);
    // (The gate's lane, 3,000 sequences on the live library: 1,933 s and 33 minutes of a loaded machine in two
    // builders' gates, DONE with 0 failed and red on a limit of 30 minutes. Two hours, as the restore lane has.)
  }, 7_200_000);

  // MENDED BY THE FIX ROUND (found by seed 238): a copy beside a RESERVED COPY is measured against every other
  // member of its island, as the island measures it (`claims.nearestOther`, `hangsTogether`; the rule tests are
  // tests/universe/review1-claims.test.ts). Before: the directory parted it at every report and the host admitted
  // it again at the next, out of the Armed tier and without a grant.
  it('seed 238: no copy stays out of the Armed tier without a grant and without being asked for (U4: no touch without a reservation)', () => {
    expect([...shared.notAsked]).toEqual([]);
  });

  // SEED 255 (left open and not analysed by builder 3D: "island i13 holds a copy of s6 for the directory and not in
  // the island", after an attach onto an asked clock). ITS CAUSE IS SEED 238'S: with the measure of `claims.ts`
  // on the island's own vessels only (the switch `U4.reserve.member` off) it fails again with the same message;
  // with the island's measure it holds. The directory let a copy go at a report that the host admitted again in
  // the same pass. (Which effect of that pass left the directory with a copy the island did not hold was NOT
  // traced: `UniverseHost.admitCopy` takes none of its silent returns in the seed.)
  // SEED 294, FOUND BY THE FIX ROUND AND MENDED BY BUILDER F1b (the seeds after 255 had never been run). A parked
  // ship becomes solid 35 m ahead of a piloted one that closes at 4.4 m/s: U5 opens the pair (it "would reach
  // ballistically within 30 s"), and `tickClearing` ENDED IT AT THE NEXT REPORT because the two were still
  // Ra + Rb + 5 m apart: contact was live again, and 5.6 s later the piloted ship was 11.5 m inside the other
  // with no pair. A pair ends by clearance when the two are that far apart AND no longer reach each other within
  // `materialiseReachTime` (switch `U5.clear.met`; the rule test is in rules-u1-u5).
  it('seed 294 holds every invariant ("in one island, and no U5 pair")', async () => {
    const rules = rulesWith({ expiry: { craftRetention: 7200, unownedCraftRetention: 1800, unownedAssemblyRetention: 1800, debrisRetention: 600, sweepInterval: 1 } });
    await sequence(294, await hostRig(rules), { denials: new Map(), counts: new Map(), pads: padWatch(), notAsked: new Set() });
  });

  it('seed 255 holds every invariant', async () => {
    const rules = rulesWith({ expiry: { craftRetention: 7200, unownedCraftRetention: 1800, unownedAssemblyRetention: 1800, debrisRetention: 600, sweepInterval: 1 } });
    await sequence(255, await hostRig(rules), { denials: new Map(), counts: new Map(), pads: padWatch(), notAsked: new Set() });
  });

  // THE RESTORE LANE (review 1, finding 3; builder F3): each sequence twice from one seed, once never stopped
  // and once KILLED BEFORE EVERY n-th OPERATION (n = 3 to 11 by the seed) and made again from its store: a new
  // directory (`restoreUniverse`), a new host (`restoreHost`: every island from its checkpoint and its journal,
  // the far sets rebuilt), nothing else. Compared operation by operation: what it logged of its answers, every
  // effect, event, fate and acknowledgement the host told, every island's tick and hash, the next timer; and
  // every batch both stores were handed, write by write, bytes included. The invariants of the lane hold on
  // every restored universe. `FUZZ_ISLAND_RESTORE_SEQUENCES` (default 12; the gate runs 1,000).
  //
  // (Until island-core's request 11 was mended, 19f02178, an island decoded from its codec landed a rails advance
  // elsewhere than the island that was never encoded: seeds 412 and 727. The option that worked around it,
  // `HostOptions.renew`, is gone. EVERY RESTORE OF EVERY SUITE NOW REFUSES AN INEXACT REPLAY: `HostRig.restore`
  // throws when `UniverseHost.restoredInexact` names an island.)
  const RESTORES = Number(process.env.FUZZ_ISLAND_RESTORE_SEQUENCES ?? 12);
  const LANE_RULES = rulesWith({ expiry: { craftRetention: 7200, unownedCraftRetention: 1800, unownedAssemblyRetention: 1800, debrisRetention: 600, sweepInterval: 1 } });
  /**
   * THE WORK BOUND AS IT STOOD WHEN SEEDS 29, 126, 201 AND 485 WERE FOUND (F19 to F21): F17's count - a vessel step one, a pair
   * in the contact regime `subSteps` x `solverIterations` - against 69 a tick. Request universe-directory-49 C weighs the counts
   * in units of cost against 833 a tick, under which the lane's piles of seven or eight craft no longer fall behind: the faults
   * those seeds found (an island that falls behind or holds again between two control ticks; a bucket a restore lost) are
   * flown as they were found, the rule `host.work.cost` off and the allowance 69, so that each case still says its rule.
   */
  const F17_BOUND: RuleSwitch[] = ['host.work.cost'];
  const F17_RULES = { ...LANE_RULES, contact: { ...LANE_RULES.contact, islandWorkPerTick: 69 } };
  const underF17 = async <T>(fn: () => Promise<T>): Promise<T> => {
    const back = switchRulesOff(F17_BOUND);
    try {
      return await fn();
    } finally {
      back();
    }
  };
  /** One seed of the lane: the first difference between the run that was killed and restored and the one that never stopped ('' when there is none), and how many restores it held. */
  async function restoreLane(seed: number, shared?: boolean, rules = LANE_RULES): Promise<{ difference: string; kills: number; operations: number }> {
    const fresh = (): Pick<Model, 'denials' | 'counts' | 'pads' | 'notAsked'> => ({ denials: new Map(), counts: new Map(), pads: padWatch(), notAsked: new Set() });
    const every = 3 + (seed % 9);
    const stayed: Trace = { lines: [], batches: [], restores: 0 };
    const killed: Trace = { lines: [], batches: [], restores: 0 };
    // (A seed that fails an invariant of the lane, which is the lane's own finding, must fail both runs at the same place.)
    const failure = async (trace: Trace, restore: boolean): Promise<string> => {
      try {
        await sequence(seed, await hostRig(rules, shared === undefined ? {} : { shared }), fresh(), { every, restore }, trace);
        return '';
      } catch (error) {
        return (error as Error).message.split('\n')[0]!;
      }
    };
    const a = await failure(stayed, false);
    const b = await failure(killed, true);
    const say = `island fuzz seed ${seed}, killed before every ${every}th operation: `;
    const out = { difference: '', kills: killed.restores, operations: killed.lines.length };
    const line = stayed.lines.findIndex((l, i) => i < killed.lines.length && l !== killed.lines[i]);
    const batch = stayed.batches.findIndex((l, i) => i < killed.batches.length && l !== killed.batches[i]);
    if (line >= 0) out.difference = `${say}operation ${line}:\n restored: ${killed.lines[line]!.slice(0, 3000)}\n   never: ${stayed.lines[line]!.slice(0, 3000)}\n and the first batch that differs, ${batch + 1}:\n restored: ${batch < 0 ? '(none)' : firstDifferentWrite(killed.batches[batch]!, stayed.batches[batch]!)}`;
    else if (a !== b) out.difference = `${say}the restored run ended with "${b}", the one that never stopped with "${a}"`;
    else if (killed.lines.length !== stayed.lines.length) out.difference = `${say}${killed.lines.length} operations against ${stayed.lines.length}`;
    else if (batch >= 0) out.difference = `${say}batch ${batch + 1}:\n restored: ${firstDifferentWrite(killed.batches[batch]!, stayed.batches[batch]!)}`;
    else if (killed.batches.length !== stayed.batches.length) out.difference = `${say}${killed.batches.length} batches against ${stayed.batches.length}`;
    return out;
  }

  it(`${RESTORES} sequences, each also killed and restored from its store before every n-th operation, go on as the ones that never stopped: answers, effects, hashes, timers and batches equal`, async () => {
    let kills = 0;
    let compared = 0;
    const differences: string[] = [];
    for (let seed = FROM; seed < FROM + RESTORES; seed++) {
      const r = await restoreLane(seed);
      kills += r.kills;
      compared += r.operations;
      if (r.difference !== '') differences.push(r.difference);
    }
    report(`island fuzz, restore lane: ${RESTORES} sequences from ${FROM}, ${kills} kills and restores, ${compared} operations compared, ${differences.length} sequences differ${differences.length > 0 ? `: ${differences.map((d) => d.split(',')[0]).join('; ')}` : ''}`);
    expect(differences.slice(0, 3).join('\n\n')).toBe('');
    expect(kills).toBeGreaterThan(3 * RESTORES);
  }, 7_200_000);

  // SEEDS 412 AND 727, the two that met island-core-11 (412: the restored island coasted seven ticks where the other
  // did not move, `it.fails` at builder F3's stop; 727: the replay of a journaled advance landed eleven ticks past
  // its row). Plain tests since the island's fix: equal, and replayed exactly (an inexact replay throws in the rig).
  it('seeds 412 and 727 go on as the universe that never stopped, every island replayed exactly', async () => {
    expect((await restoreLane(412)).difference).toBe('');
    expect((await restoreLane(727)).difference).toBe('');
  }, 600_000);

  // SEED 29 ON HOSTS OF A SHARED UNIVERSE (found by builder F19 on ac8bd457, the lane with HOST_RIG_SHARED=1; traced and
  // mended by F20): killed before operation 25, the restored host gave island i16 - a step of 103 units of work, a bucket
  // of 4 - steps at once from an empty bucket (`HostedIsland.work` was transient), where the host that never stopped
  // waited for its bucket: there its clock c15 fell behind the island in each of the 20 passes of the next `wait`, here
  // not, and i16 stood 3 ticks apart after it. The bucket is written beside the island since (`hosted/<island>`).
  rule('restore.work', 'seed 29 on hosts of a shared universe goes on as the one that never stopped: the bucket of the work bound is restored as it stood at the batch (the bound as it stood when the seed was found)', async () => {
    expect((await underF17(() => restoreLane(29, true, F17_RULES))).difference).toBe('');
  }, 600_000);

  // SEED 126 ON HOSTS OF A SHARED UNIVERSE (the island gate with HOST_RIG_SHARED=1, never flown before F20: 25 of seeds
  // 1-1,000 failed, every one "island iN is 2 (or 3) ticks ahead of its clock"): island i2, stepping under the work bound,
  // fell behind between two control ticks; the clock c10 the directory made for its pilot was anchored at the island's
  // last report, two ticks behind where it stood. The island is reported where it stands before it falls behind.
  rule('behind.report', 'seed 126 on hosts of a shared universe holds every invariant (an island that falls behind between two control ticks: the clock made for it begins where it stands; the bound as it stood when the seed was found)', async () => {
    let failed: string | null = null;
    try {
      await underF17(async () => sequence(126, await hostRig(F17_RULES, { shared: true }), { denials: new Map(), counts: new Map(), pads: padWatch(), notAsked: new Set() }));
    } catch (error) {
      failed = (error as Error).message.split('\n')[0]!;
    }
    expect(failed).toBeNull();
  }, 600_000);

  // SEEDS 201 AND 485 ON HOSTS OF A SHARED UNIVERSE (F21: the 12 of seeds 1-1,000 F20's cure left, every one "island iN
  // is 2 (or 3) ticks ahead of its clock"; traced with FUZZ_ISLAND_TRACE, f21/t201.trace and t485.trace): a pile of seven
  // (eight) craft under the work bound falls behind and holds again pass after pass; at a `holdsAgain` between two
  // control ticks its clock was re-anchored at the island's last report (201: ..628, the island at ..630; 485: the same
  // two ticks, Bob's clock at 3x) - the fall's own fault on the way back. NOT the rate change's lead (request lead-20):
  // no rate decision is in either step. The island is reported where it stands before it holds again.
  rule('behind.holdsReport', 'seeds 201 and 485 on hosts of a shared universe hold every invariant (an island that holds real time again between two control ticks: its clock runs on from where it stands; the bound as it stood when the seeds were found)', async () => {
    const failed: string[] = [];
    for (const seed of [201, 485]) {
      try {
        await underF17(async () => sequence(seed, await hostRig(F17_RULES, { shared: true }), { denials: new Map(), counts: new Map(), pads: padWatch(), notAsked: new Set() }));
      } catch (error) {
        failed.push(`${seed}: ${(error as Error).message.split('\n')[0]!}`);
      }
    }
    expect(failed).toEqual([]);
  }, 600_000);

  // SEEDS 547 AND 977 ON HOSTS OF A SHARED UNIVERSE (the restore lane on 58e5730c, F26's commit: 547 killed before every 10th
  // operation differed at operation 10, a mirror row of s2 one ulp apart in a velocity; 977, every 8th, at operation 16, island
  // i5's checkpoint). TRACED BY F27 with every call each run made of each island and its hash after it: 977 differs with F26's
  // rule `hold.aboard` alone on (the reservation of a ship whose pilot holds aboard is refused) - the island beside her admits a
  // copy of her ship, is refused, removes it and admits it again at each look. A checkpoint written right after such an add
  // (tick ..976 in 977, ..160 in 547) decodes to the island that wrote it, hash for hash; the island that never stopped then
  // made ONE rails advance to ..980 (asked ..996, the cut ..984: a member Armed as it began bounded it there - shown by this
  // cure, which counts it), which the host judged implied by the rule because no member was armed AFTER it, and did not write.
  // The replay, brought to the next row's ..980 by the rule, asks the island for exactly ..980, short of the cut: an
  // authoritative island does not land there - it stood, and was stepped four ticks, one by one. An Armed member at the
  // advance's start now makes the landing a row (host.rails).
  rule('journal.armedBefore', 'seeds 547 and 977 on hosts of a shared universe go on as the ones that never stopped: a rails landing that an Armed member bounded is written, and the replay lands there by the same advance', async () => {
    expect((await restoreLane(547, true)).difference).toBe('');
    expect((await restoreLane(977, true)).difference).toBe('');
  }, 600_000);

  // SEED 345 (found by the gate of 1,000 sequences at builder F1b's stop: operation 38, `jumpClock`: "island i18
  // holds a copy of s3 for the directory and not in the island"; the symptom of seed 255). ITS CAUSE, found by
  // builder F4 on seed 3 once a coasting island rests: A MERGE. `islands.completeMerge` moved the copies of the
  // island that goes into the RECORD of the island that is kept, and the host dropped them with the island that
  // closed: the kept island's record counted a copy its island never held, for good (nothing admits what is
  // "already admitted"). The directory now tells the host of each copy that came with a merge: it enters the kept
  // island as a copy does, and a grant that came with it is that island's input.
  // SEEDS 446, 747 AND 931, found by the gate of 1,000 at builder F4's stop and left open there; ANALYSED AND MENDED
  // BY BUILDER F5. One symptom ("in one island, and no U5 pair"), two causes:
  //   446, operation 21 (`ship`), A FAULT OF src/universe: a ship entered 22.2 m ahead of a FERRY (a long vehicle)
  //   with its pilot aboard. The island measures a pair between the vessels' origins; the directory measured it
  //   between the rows' centres of mass WITH THE ISLAND'S RADII ABOUT THE ORIGINS: 31.9 m against 21.4 + 5.1 m,
  //   "apart", no pair. A row's radius is now the radius of the sphere about the row's point (`host.rowRadius`,
  //   switch `row.radius`; the reduced sequence with its twin is in clearing.test.ts). With that switch off this
  //   seed fails again as it did.
  //   747, operation 35 (`wait`), and 931, operation 8 (`contest`), THE LANE'S OWN BOOKKEEPING: two craft that CAME
  //   TOGETHER BY THEIR OWN MOTION (747: two committed ships closing at 1.3 m/s; 931: a capsule that drifted back
  //   onto a parked ferry after a burn, 1.3 m/s) were passed over at the first look at which their bounding
  //   spheres overlapped and held to a U5 pair at the second. They are contact's business for as long as they
  //   stay together (`Model.met`). And the lane compared the island's distance between origins with the ROWS'
  //   radii; it measures two members of one island as the island does, by its own radii.
  it('seed 446 holds every invariant (a ship entered 22 m ahead of a ferry: the rows\' spheres contain the island\'s, and the pair is opened)', async () => {
    const rules = rulesWith({ expiry: { craftRetention: 7200, unownedCraftRetention: 1800, unownedAssemblyRetention: 1800, debrisRetention: 600, sweepInterval: 1 } });
    await sequence(446, await hostRig(rules), { denials: new Map(), counts: new Map(), pads: padWatch(), notAsked: new Set() });
  });

  it('seed 747 holds every invariant (two committed ships that close on each other at 1.3 m/s are contact\'s business at every look, not at the first alone)', async () => {
    const rules = rulesWith({ expiry: { craftRetention: 7200, unownedCraftRetention: 1800, unownedAssemblyRetention: 1800, debrisRetention: 600, sweepInterval: 1 } });
    await sequence(747, await hostRig(rules), { denials: new Map(), counts: new Map(), pads: padWatch(), notAsked: new Set() });
  });

  it('seed 931 holds every invariant (a capsule that drifts back onto a parked ferry after a burn came there by its own motion)', async () => {
    const rules = rulesWith({ expiry: { craftRetention: 7200, unownedCraftRetention: 1800, unownedAssemblyRetention: 1800, debrisRetention: 600, sweepInterval: 1 } });
    await sequence(931, await hostRig(rules), { denials: new Map(), counts: new Map(), pads: padWatch(), notAsked: new Set() });
  });

  // SEEDS 1268 AND 1842, found by the gate's second thousand at builder F5's stop (operation 15 and operation 24, both
  // an `attach` that seats an owner in her parked ship ON THE LIVE CLOCK: "s3 is in island i2 for the directory and
  // not in the island") and left open there; THE CAUSE FOUND AND MENDED BY BUILDER F6. Island i2 of the live clock
  // held s3 ITSELF as an unreserved copy (an island of the clock that paces a parked ship takes the vessel out of
  // the far set); an island of ANOTHER clock, 110 s ahead, held a copy of s3 made by value; the seat opened an
  // island of the live clock for s3 (the vessel moved there, by value), which merged into i2 in the pass of the
  // seat. AT THE MERGE THE HOST LOOKED FOR THE VESSEL BY ITS ID (`UniverseHost.islandOfMember`): its row named i2
  // already, which did not hold it yet, and the first island that held a member of that id was the OTHER clock's,
  // with its clone: "no vessel to move". The ship stayed in the seat's island, which closed and gave it back to
  // the far set, and the directory counted it in an island that never held it. The host now looks for the vessel
  // ITSELF, and a copy of a vessel that is no longer passive leaves every island in the call that changed it
  // (`claims.dropCopies`: the clone was still there because nothing told the other island before its next
  // report). The reduced sequence with its twins is tests/universe/attach-copy.test.ts; `membership` above is the
  // invariant that names it at the call where it happens.
  for (const seed of [1268, 1842]) {
    it(`seed ${seed} holds every invariant (an owner's seat in a ship of which two islands hold copies, one of them a copy by value for another clock)`, async () => {
      const rules = rulesWith({ expiry: { craftRetention: 7200, unownedCraftRetention: 1800, unownedAssemblyRetention: 1800, debrisRetention: 600, sweepInterval: 1 } });
      await sequence(seed, await hostRig(rules), { denials: new Map(), counts: new Map(), pads: padWatch(), notAsked: new Set() });
    });
  }

  it('seed 345 holds every invariant (a merge hands the copies of the island that goes to the island that is kept)', async () => {
    const rules = rulesWith({ expiry: { craftRetention: 7200, unownedCraftRetention: 1800, unownedAssemblyRetention: 1800, debrisRetention: 600, sweepInterval: 1 } });
    await sequence(345, await hostRig(rules), { denials: new Map(), counts: new Map(), pads: padWatch(), notAsked: new Set() });
  });
});

/**
 * THE SESSIONS' STREAM AS TWO OBJECTS, EACH MADE ON ITS SIDE (request universe-directory-25, item 1; the lead's
 * line of 2026-12-03): every sequence of the lane is flown TWICE with a gateway's pass after every operation
 * (for every pilot: `take`, the key or a delta against the last key, the durable tick, the feed, the dropped
 * inputs).
 *
 *   IN ONE ISOLATE          `new HostMessages(host)` on a host that holds the `Universe` itself.
 *   EACH ON ITS SIDE        the host over a mirror WITH NO DIRECTORY BESIDE IT (`mirror-split`): an `IslandStream`
 *                           of the host alone, a `DirectoryDocuments` of the `Universe` alone, what the host told
 *                           handed on through the mirror's exchange, and the two JOINED BY THEIR PLACES.
 *
 * WHAT EVERY SESSION IS HANDED IS THE SAME, ENTRY FOR ENTRY: every message of every take in its order, bytes
 * included, and every frame. `FUZZ_SPLIT_SEQUENCES` (default 12; `FUZZ_SPLIT_REPORT=<file>` takes the line).
 */
describe('the sessions\' stream as two objects, each on its side (request universe-directory-25, item 1)', () => {
  const SPLITS = Number(process.env.FUZZ_SPLIT_SEQUENCES ?? 12);
  const RULES = rulesWith({ expiry: { craftRetention: 7200, unownedCraftRetention: 1800, unownedAssemblyRetention: 1800, debrisRetention: 600, sweepInterval: 1 } });

  /** One sequence with a gateway's pass after every operation: what every session was handed, a line an entry, and what the pass counted. */
  async function handed(seed: number, port: PortKind): Promise<{ lines: string[]; messages: number; decided: number; inputs: number; failure: string }> {
    const rg = await hostRig(RULES, { port, recordOps: true });
    // (PROTOCOL 10's CARRIER ON, request universe-directory-43: the island's inputs are handed as `input` operations, made
    // where the host stands - the host's answer to each, `inputTaken`, is a tap of the host on both sides.)
    const feed = messagesOver(rg.host, rg.u, { carryInputs: true });
    const keys = new Map<string, SessionKey>();
    const out = { lines: [] as string[], messages: 0, decided: 0, inputs: 0, failure: '' };
    const pass = (i: number): void => {
      for (const accountId of PILOTS) {
        if (!rg.u.pilots.has(accountId)) continue;
        const key = keys.get(accountId) ?? null;
        const messages = feed.take(accountId, key ? { key, quantise: quantizePose } : null);
        out.messages += messages.length;
        for (const m of messages) {
          if (m.type === 'notice' || m.type === 'seatResult' || m.type === 'spawnQueued' || m.type === 'clock' || m.type === 'prompts' || (m.type === 'event' && (m.event.type === 'claimLost' || m.event.type === 'padReleased'))) out.decided++;
          if (m.type === 'islandOp' && m.body.op === 'input') out.inputs++;
          out.lines.push(`${i} ${accountId} take ${text(m)}`);
        }
        // (A key when the members a key states changed or none is held, else a delta: the frames are the stream's too.)
        const delta = key ? feed.delta(accountId, key, quantizePose) : null;
        if (delta) out.lines.push(`${i} ${accountId} delta ${text(delta)}`);
        else {
          const next = feed.key(accountId);
          if (next) keys.set(accountId, next);
          else keys.delete(accountId);
          out.lines.push(`${i} ${accountId} key ${text(next)}`);
        }
        out.lines.push(`${i} ${accountId} durable ${text(feed.durable(accountId))} feed ${text(feed.feedOf(accountId))} dropped ${text(feed.dropped(accountId))} enters ${text([...feed.entersOf(accountId)])}`);
      }
    };
    try {
      await sequence(seed, rg, { denials: new Map(), counts: new Map(), pads: padWatch(), notAsked: new Set() }, null, null, pass);
    } catch (error) {
      // (A seed that fails an invariant of the lane, which is the lane's own finding, must fail both flights at the same place.)
      out.failure = (error as Error).message.split('\n')[0]!;
    }
    return out;
  }

  it(`${SPLITS} sequences: what the island's stream and the directory's documents hand every session, made each on its side of a mirror with no directory beside the host and joined by their places, is what HostMessages hands it in one isolate, entry for entry`, async () => {
    const differences: string[] = [];
    let entries = 0;
    let messages = 0;
    let decided = 0;
    let inputs = 0;
    for (let seed = FROM; seed < FROM + SPLITS; seed++) {
      const one = await handed(seed, 'direct');
      const two = await handed(seed, 'mirror-split');
      entries += one.lines.length;
      messages += one.messages;
      decided += one.decided;
      inputs += one.inputs;
      const at = one.lines.findIndex((l, i) => l !== two.lines[i]);
      if (at >= 0) differences.push(`island fuzz seed ${seed}, entry ${at}:\n each on its side: ${(two.lines[at] ?? '(none)').slice(0, 2000)}\n  in one isolate: ${one.lines[at]!.slice(0, 2000)}`);
      else if (two.lines.length !== one.lines.length) differences.push(`island fuzz seed ${seed}: ${two.lines.length} entries each on its side against ${one.lines.length} in one isolate`);
      else if (one.failure !== two.failure) differences.push(`island fuzz seed ${seed}: each on its side ended with "${two.failure}", in one isolate with "${one.failure}"`);
    }
    const line = `island fuzz, the stream as two objects: ${SPLITS} sequences from ${FROM}, ${entries} entries compared entry for entry (${messages} messages of takes, ${decided} of them what the directory decided, clocks and prompts, ${inputs} carried island inputs), ${differences.length} sequences differ${differences.length > 0 ? `: ${differences.map((d) => d.split('\n')[0]).join('; ')}` : ''}`;
    console.log(line);
    if (process.env.FUZZ_SPLIT_REPORT) appendFileSync(process.env.FUZZ_SPLIT_REPORT, `${line}\n`);
    expect(differences.slice(0, 3).join('\n\n')).toBe('');
    // (The flights did what the line is for: the sessions were handed operations, frames and decisions of the directory.)
    expect(messages).toBeGreaterThan(20 * SPLITS);
    expect(decided).toBeGreaterThan(SPLITS);
  }, 7_200_000);

  it('where the host stands alone a reach across throws: the directory is not to be had by the host, and the stream of such a host is made of the host alone', async () => {
    const rg = await hostRig(RULES, { port: 'mirror-split' });
    expect(() => localDirectory(rg.host)).toThrow(/does not stand in this isolate/);
    expect(() => new HostMessages(rg.host)).toThrow(/does not stand in this isolate/);
    expect(() => shipsOf(rg.host, 'ann')).toThrow(/does not stand in this isolate/);
    // The two objects: the stream has the host, the documents the directory, and neither names the other.
    const feed = messagesOver(rg.host, rg.u);
    expect(feed.stream.host).toBe(rg.host);
    expect(feed.documents.universe).toBe(rg.u);
    expect(rg.host.u === rg.u).toBe(false);
    rg.host.dispose();
  });
});
