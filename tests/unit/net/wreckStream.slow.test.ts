/**
 * A WRECK'S STREAM, END TO END, WITH THE STRUCTURAL LOAN AND WITHOUT (the lead's order of 2026-12-03 to builder 11
 * of server-persistence: "the wreck is sent less with the loan and nobody has shown why; show the cause and PROVE
 * NOTHING IS LOST: every member a contact touched is told its outcome, in order, and the replica's island equals
 * the server's when the wreck has come to rest - hash, not eyes").
 *
 * WHERE: the predicting client's harness (tests/net/client/harness: one in-process server with real islands, the
 * assembler of their messages, the REAL gateway session with its downstream budget, and a predicting `NetSession`
 * with its replica behind a 50 ms link, all on one virtual clock). A flight there is a function of its inputs, so
 * THE SAME WRECK can be flown under two senders, which no stack can do (a stack's thrust is cut by wall time: its
 * two flights are two wrecks). The contact stream is the one the client's line was flown on: the compact outcome
 * and both withheld-pose rules (`NET_CONTACT=compact,withhold`, set here for this file).
 *
 * WHAT IS READ, per flight:
 *   - THE TRUTH: every operation the island reported (`HostListener.ops`: one `islandOp` each), and the server's
 *     hash of the island at every tick of its frames' grid;
 *   - THE STREAM: what the session's budget released, by kind and time, and its own counters;
 *   - THE REPLICA'S DOOR: every operation the replica was given (`Replica.op`), with the time it arrived, and the
 *     replica's island against the server's, bit for bit, at the ticks no correction reaches any more
 *     (`Bot.hashes`), by phase: before the first part breaks, during the wreck, at rest.
 *
 * THE FLIGHTS: (1) the scenario's stack lifts off, burns four seconds, closes its throttle and falls back: forty
 * parts destroyed, some thirty vessels, the pilot's own craft lost at the end; with the rules' loan and with none;
 * (2) a lander that falls on another that stands on the ground: both are wrecked and both REMAIN, at rest; flown
 * with no burst allowance and no structure reserve, so that the loan carries its records.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, type IslandOpMessage, type UniverseRules } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import type { IslandOpMessage as WireOpMessage } from '@/core/contracts/wire';
import type { Quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { assembleFrame, decodeFrame } from '@/net/codec/framing';
import { specByCode } from '@/net/codec/messages';
import type { BudgetStats } from '@/net/session/budget';
import type { ServerSession } from '@/net/session/server';
import { decodeIsland, isStateOutcome, islandHash, type Island, type IslandDeps } from '@/sim/island';
import { encodeVessel } from '@/sim/vessel/codec';
import { structureOf } from '@/sim/vessel/structure';
import { library, profileOf, World } from '../../net/client/harness/world';
import { pileAHostWelds, shedPieces, wreckOfTens, type SharedScene } from '../docking/wreckScenes';
import { setup } from '../sim-island/helpers';
import { NARROW_LIMITS } from './helpers/narrow';

/** An operation as the island reported it, or as the replica was given it. */
interface Told {
  tick: number;
  vesselId: string;
  /** The kind of the operation; for an outcome its form. */
  op: string;
  form: 'whole' | 'state' | null;
  bytes: number;
  atMs: number;
  /** Its place in the flight's one order of what the island reported and what the host's stream handed the session (`Flight.takes`). */
  seq: number;
  /**
   * Of an operation the island reported: THE STATE IT YIELDS, the vessel's state in the server's island when it was
   * reported (position and velocity about the island's body, and its parts; null: no member any more), whatever its
   * form; of an operation given to the replica: null.
   */
  yields: string | null;
}

interface Spec {
  /**
   * `pad`, `pile`: of a scenario (below). `weld`: contact-docking's SHARED SCENE "a pile a host welds"
   * (tests/unit/docking/wreckScenes.ts `pileAHostWelds`, 9074a58a; its guarantees at that
   * file's top), entered by value at one tick, flown under the scene's own rules (the pair budget stated at 1).
   * `tens`: contact-docking's SHARED SCENE "a wreck of tens of outcomes" (`wreckOfTens`, 22c51866), entered the same way,
   * flown under the scene's rules with the limits stated here.
   */
  kind: 'pad' | 'pile' | 'weld' | 'tens';
  /** Fields of the rules' limits this flight states (the loan's cap, the burst). */
  limits: Partial<UniverseRules['limits']>;
  /** Numbers of contact this flight states (`contactTuning(rules)` takes each from `rules.contact` where it is stated). */
  contact?: Record<string, number>;
  /** Seconds flown from the first part that breaks. */
  watchS: number;
}

interface Flight {
  spec: Spec;
  /** One digest of every island hash the server took: the same flight, or another. */
  digest: string;
  hashesTaken: number;
  firstBreakMs: number;
  /** The tick of every island the replica was given whole (`islandEnter`), in order. */
  enterTicks: number[];
  /**
   * EVERY TAKE OF THE HOST'S STREAM FOR THE SESSION (`HostMessages.take`), with its place in the flight's order
   * (`Told.seq`) and the tick of the island it handed whole in it (`islandEnter`; null: none). BY THE STREAM'S RULE
   * (src/universe/messages.ts, "ORDER IS THE RULE": the island of an `islandEnter` holds everything that precedes it
   * in the session's stream) a take that hands the island whole hands none of the operations reported since the take
   * before it: they are IN that island (builder 17, item 1: a pair of reserved copies committed at its first touch is
   * a call the wire has no carrier for, and its island is sent whole two ticks after their first outcomes). Why each
   * island was sent: `entersByReason` (`HostMessages.entersOf`).
   */
  takes: { seq: number; enterTick: number | null }[];
  entersByReason: Record<string, number>;
  reported: Told[];
  heard: Told[];
  /** The `stepped` records the replica was given (protocol 9: where the server's island integrated), kept apart from the operations. */
  runsHeard: { first: number; count: number; atMs: number }[];
  /** The `input` operations the replica was given (protocol 10: the stream's carriers of island inputs), kept apart from the operations. */
  inputsHeard: { tick: number; atMs: number }[];
  stats: BudgetStats;
  loanOpenAtEnd: number;
  released: { atMs: number; bytes: number; kind: string }[];
  /** The replica's island against the server's at the ticks no correction reaches, as the harness compares them, in order of time. */
  hashLine: { atMs: number; compared: number; different: number }[];
  /**
   * The last tick both hold, whether the two islands are the same bytes there, and the harness's kinds of the tick
   * (`Bot.compare`: `inContact`, a member the server follows through a contact, held to the reconciliation
   * tolerances and not to the bit; `atOperation`, `resting`, `atEnter`; empty: none).
   */
  final: { tick: number; equal: boolean; kind: string } | null;
  /**
   * WHAT THE REPLICA BECAME, MEMBER BY MEMBER, at that last tick against the server's island there: the members whose
   * motion (position, velocity, attitude and body rate about the island's body) is the server's to the bit; those that
   * are not and that the server's island held IN CONTACT there (`Island.contactTolerance`: what the island holds a
   * replica's copy of such a member to, "not to the bit"), each with its differences and THE RULES' FIELDS it is held
   * to (`UniverseRules.contact`: `debrisOutcomePositionTolerance` for a piece of debris - its origin, and its rim by the
   * attitude times its bounding radius; else `outcomePositionTolerance` and `outcomeAngleTolerance`); and every other
   * member, in words (one not in contact and not to the bit; one missing on a side).
   */
  finalMembers: FinalMembers | null;
  /** The two islands' bytes at that tick and what the server's held of each member's contact there: what `finalMembers` is judged from (`membersAgainst`). */
  finalAt: FinalAt | null;
  serverMembersAtEnd: number | null;
  replicaMembersAtEnd: number | null;
  /** The pilot's own craft, and whether the pilot still has a vessel when the flight ends. */
  ownId: string;
  pilotHasAVessel: boolean;
  endMs: number;
  largestCorrectionM: number;
  resyncsAsked: number;
  /** The session's own count of reversals: a predicted event or a structural command the server never confirmed. */
  reversals: number;
  events: Record<string, number>;
}

const DESTRUCTIVE: ReadonlySet<SimEvent['type']> = new Set<SimEvent['type']>(['partDestroyed', 'explosion', 'jointBroken']);
const THRUST_S = 4.5;
const neutral = (throttle: number) => ({ pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle });
const formOf = (member: Uint8Array): 'whole' | 'state' => (isStateOutcome(member) ? 'state' : 'whole');

/** `Flight.finalMembers`: to the bit, in contact (with its differences and the rules' field it is held to), or beyond, in words. */
type FinalMembers = { exact: number; inContact: { id: string; field: 'debrisOutcomePositionTolerance' | 'outcomePositionTolerance'; positionM: number; positionTolM: number; angleRad: number; angleTolRad: number }[]; beyond: string[] };
/** `Flight.finalAt`: the replica's and the server's island at the last tick both hold, and each server member's contact tolerance there as the harness read it from the server's island (null: not in contact). */
type FinalAt = { deps: IslandDeps; mine: Uint8Array; server: Uint8Array; tols: Map<string, number | null>; contact: UniverseRules['contact'] };

/** The angle between two attitudes, rad (of the relative rotation's vector part against its scalar part: exact for small angles). */
function angleBetween(a: Quat, b: Quat): number {
  const dot = a.w * b.w + a.x * b.x + a.y * b.y + a.z * b.z;
  const cx = a.w * b.x - b.w * a.x - (a.y * b.z - a.z * b.y);
  const cy = a.w * b.y - b.w * a.y - (a.z * b.x - a.x * b.z);
  const cz = a.w * b.z - b.w * a.z - (a.x * b.y - a.y * b.x);
  return 2 * Math.atan2(Math.hypot(cx, cy, cz), Math.abs(dot));
}

/**
 * MEMBER BY MEMBER, the replica's island against the server's at the last tick both hold (`Flight.finalMembers`): a
 * member that is the server's to the bit (its whole dynamic state as the vessel codec writes it, `encodeVessel`: the
 * same bytes) is exact; one that is not and that the server's island held in contact
 * there is judged by THE RULES' FIELD its contact tolerance is (`Island.contactTolerance`: a piece of debris by
 * `contact.debrisOutcomePositionTolerance` - its origin, and its rim by the attitude times its bounding radius; any
 * other member by `contact.outcomePositionTolerance` and `contact.outcomeAngleTolerance`); every other member is beyond.
 * `alter` changes the replica's decoded island before it is judged (the twins).
 */
function membersAgainst(at: FinalAt, alter?: (mine: Island, theirs: Island) => void): FinalMembers {
  const mine = decodeIsland(at.deps, at.mine, { mode: 'predict' });
  const theirs = decodeIsland(at.deps, at.server, { mode: 'predict' });
  alter?.(mine, theirs);
  const out: FinalMembers = { exact: 0, inContact: [], beyond: [] };
  const c = at.contact;
  // (TO THE BIT: the member's whole dynamic state as the vessel codec writes it, the same bytes on both sides.)
  const bytesOf = (v: Island['members'][number]['vessel']): Uint8Array => encodeVessel(v, { defsHash: '' });
  const same = (x: Uint8Array, y: Uint8Array): boolean => x.length === y.length && x.every((n, i) => n === y[i]);
  for (const m of theirs.members) {
    const a = mine.stateOf(m.vessel.id);
    const b = theirs.stateOf(m.vessel.id);
    const va = mine.member(m.vessel.id)?.vessel;
    const vb = m.vessel;
    if (!a || !b || !va) {
      out.beyond.push(`${m.vessel.id}: not in the replica`);
      continue;
    }
    // (Its position by the island's state of it and by the vessel's own: the larger difference.)
    const dr = Math.max(v3.dist(a.r, b.r), v3.dist(va.r, vb.r));
    const dv = Math.max(v3.dist(a.v, b.v), v3.dist(va.v, vb.v));
    const angle = angleBetween(va.q, vb.q);
    const toTheBit = same(bytesOf(va), bytesOf(vb));
    const tol = at.tols.get(m.vessel.id) ?? null;
    if (toTheBit) out.exact++;
    else if (tol !== null && (tol === c.debrisOutcomePositionTolerance || tol === c.outcomePositionTolerance)) {
      const debris = tol === c.debrisOutcomePositionTolerance;
      out.inContact.push({ id: m.vessel.id, field: debris ? 'debrisOutcomePositionTolerance' : 'outcomePositionTolerance', positionM: dr, positionTolM: tol, angleRad: angle, angleTolRad: debris ? c.debrisOutcomePositionTolerance / structureOf(vb).boundingRadius : c.outcomeAngleTolerance });
    } else out.beyond.push(`${m.vessel.id}: ${dr.toExponential(2)} m, ${dv.toExponential(2)} m/s, ${angle.toExponential(2)} rad off${tol === null ? ', NOT IN CONTACT and not to the bit' : `, in contact held to ${tol} m, which is no field of the rules' contact`}`);
  }
  for (const m of mine.members) if (!theirs.member(m.vessel.id)) out.beyond.push(`${m.vessel.id}: not in the server's island`);
  mine.dispose();
  theirs.dispose();
  return out;
}

/**
 * THE LAW OF THE END STATE (the lead's decision of 2026-12-08 on request contact-docking-17; a replica solves no
 * contact): at the last tick both hold, EVERY MEMBER NOT IN RESTING CONTACT IS THE SERVER'S TO THE BIT; A MEMBER IN
 * RESTING CONTACT IS THE SERVER'S WITHIN THE CONTACT TOLERANCE THE RULES STATE, position and attitude (`membersAgainst`
 * names the field); and where the two islands' bytes differ there, THE TICK'S KIND IS THE HARNESS'S `inContact` AND
 * NOTHING ELSE. What breaks it, in words; empty when it holds.
 */
function endStateBroken(final: Flight['final'], members: FinalMembers | null): string[] {
  if (final === null || members === null) return ['no last tick both hold, or no island of the server at it'];
  const out = [...members.beyond];
  for (const m of members.inContact) {
    if (!(m.positionM <= m.positionTolM)) out.push(`${m.id} in contact: ${m.positionM.toExponential(3)} m off against ${m.field} ${m.positionTolM} m`);
    if (!(m.angleRad <= m.angleTolRad)) out.push(`${m.id} in contact: ${m.angleRad.toExponential(3)} rad off against ${m.field === 'outcomePositionTolerance' ? 'outcomeAngleTolerance' : `${m.field} over its bounding radius`}, ${m.angleTolRad.toExponential(3)} rad`);
  }
  if (!final.equal && final.kind !== 'inContact') out.push(`the islands differ at the last tick and its kind is '${final.kind}', not 'inContact' alone`);
  if (!final.equal && members.inContact.length === 0) out.push('the islands differ at the last tick and every member is the server\'s to the bit: the difference is no member\'s');
  return out;
}

async function fly(defs: DefLibrary, spec: Spec): Promise<Flight> {
  // (A shared scene is made anew for a flight, before anything takes its vessels: a scene is flown once.)
  const scene: SharedScene | null = spec.kind === 'weld' ? pileAHostWelds(setup(defs), shedPieces(setup(defs))) : spec.kind === 'tens' ? wreckOfTens(setup(defs), shedPieces(setup(defs))) : null;
  const base = scene ? scene.rules : DEFAULT_UNIVERSE_RULES;
  const rules: UniverseRules = { ...base, limits: { ...base.limits, ...NARROW_LIMITS, ...spec.limits }, contact: { ...base.contact, ...spec.contact } };
  let lib = defs;
  let scenarioId = 'lunar-direct';
  if (spec.kind === 'pile') {
    // Two landers above the lunar ground: one a metre above where it stands (nobody's seat), the pilot's 26 m above it and a metre aside.
    const base = defs.scenarios['qa-powered-descent']!;
    if (base.start.kind !== 'state') throw new Error('scenarios/qa-powered-descent.json does not start from a state vector');
    const bodyId = base.start.bodyId;
    const radius = defs.bodies[bodyId]!.radius;
    const at = (id: string, x: number, height: number): ScenarioDef => ({ ...base, id, start: { kind: 'state', bodyId, r: [x, 0, radius + height], v: [0, 0, 0], attitude: 'radialOut' } });
    scenarioId = 'wreck-stream-over';
    lib = { ...defs, scenarios: { ...defs.scenarios, 'wreck-stream-under': at('wreck-stream-under', 0, 10), [scenarioId]: at(scenarioId, 1, 36) } };
  }
  const world = await World.create({ scenario: scenarioId, defs: lib, rules });
  const server = world.server;
  const now = (): number => world.scheduler.now();
  const reported: Told[] = [];
  const events: Record<string, number> = {};
  let firstBreakMs: number | null = null;
  let seq = 0;
  server.host.taps.push({
    ops: (islandId, ops) => {
      const island = server.host.islands.get(islandId)?.island;
      for (const o of ops) {
        const s = island?.stateOf(o.vesselId);
        const parts = island?.member(o.vesselId)?.vessel.parts.length;
        const yields = s ? `r ${s.r.x} ${s.r.y} ${s.r.z} v ${s.v.x} ${s.v.y} ${s.v.z} parts ${parts}` : null;
        reported.push({ tick: o.tick, vesselId: o.vesselId, op: o.body.op, form: o.body.op === 'outcome' ? formOf(o.body.member) : null, bytes: o.body.op === 'outcome' ? o.body.member.length : 0, atMs: now(), seq: ++seq, yields });
      }
      // (A shared scene breaks nothing: its wreck begins with the first operation the island reports, the first touch.)
      if (scene && firstBreakMs === null && ops.length > 0) firstBreakMs = now();
    },
    events: (_source, list) => {
      for (const e of list) events[e.type] = (events[e.type] ?? 0) + 1;
      if (firstBreakMs === null && list.some((e) => DESTRUCTIVE.has(e.type))) firstBreakMs = now();
    },
  });
  if (spec.kind === 'pile') await server.addScenarioCraft('wreck-stream-under', 'bob', { seated: false });
  let craft: { vesselId: string };
  if (scene) {
    // THE SCENE BY VALUE AT ONE TICK ON THE LIVE CLOCK, as the scene's own case enters it (wreckScenes.test.ts
    // `flyHosted`): the piloted capsule is the pilot's ('ann'), entered for her seat; every other member enters the far
    // set and is admitted to her island as a copy, committed by the host on its touch.
    const tick = server.u.liveTick();
    server.u.account('ann');
    const own = scene.members.find((m) => m.pilot !== undefined)!.vessel;
    for (const c of own.crafts) c.ownerId = 'ann';
    for (const m of scene.members) server.host.enter(m.vessel, 'earth', tick, server.u.live.id, { seated: m.vessel === own });
    server.host.settle();
    craft = { vesselId: own.id };
  } else craft = await server.addScenarioCraft(scenarioId, 'ann');
  // THE SERVER'S ISLAND OF THE PILOT'S CRAFT at its hashed ticks, the newest few hundred (`Flight.finalMembers`).
  const serverBytes = new Map<string, Uint8Array>();
  server.host.taps.push({
    advanced: (islandId) => {
      const h = server.host.islands.get(islandId);
      const key = h ? `${islandId}@${h.island.tick}` : '';
      if (!h || !server.hashes.has(key) || serverBytes.has(key) || !h.island.member(craft.vesselId)) return;
      serverBytes.set(key, h.island.encode());
      if (serverBytes.size > 400) serverBytes.delete(serverBytes.keys().next().value as string);
    },
  });
  // EVERY TAKE OF THE HOST'S STREAM FOR THE SESSION, and the island it handed whole in it (`Flight.takes`), in the flight's one order with the island's reports.
  const takes: Flight['takes'] = [];
  const feedTake = server.feed.take.bind(server.feed);
  server.feed.take = ((accountId: string, frames: Parameters<typeof feedTake>[1]) => {
    const out = feedTake(accountId, frames);
    if (accountId === 'ann') takes.push({ seq: ++seq, enterTick: out.find((m) => m.type === 'islandEnter')?.tick ?? null });
    return out;
  }) as typeof server.feed.take;
  const bot = world.addBot('ann', profileOf('rtt50', 7), 5, true);
  const replica = bot.session.replica;
  const heard: Told[] = [];
  const runsHeard: Flight['runsHeard'] = [];
  const inputsHeard: Flight['inputsHeard'] = [];
  const enterTicks: number[] = [];
  const op = replica.op.bind(replica);
  replica.op = (m: IslandOpMessage) => {
    // A `stepped` RECORD (protocol 9; the law) is the server's schedule,
    // which this replica FOLLOWS (the session makes it with `followSchedule`, src/sim/island/schedule.ts the one rule
    // both sides read): no operation of the island, so the comparison of operations leaves it out by its kind.
    // AN `input` OPERATION (protocol 10, netcode-client's a0b3442c) is the stream's
    // carrier of an island input the replica replays (a directory's reservation of a copy, a settle, ...): no report of
    // the island either, so it is kept apart in the same way (`Flight.inputsHeard`).
    if (m.body.op === 'stepped') runsHeard.push({ first: m.body.first, count: m.body.count, atMs: now() });
    else if (m.body.op === 'input') inputsHeard.push({ tick: m.tick, atMs: now() });
    else heard.push({ tick: m.tick, vesselId: m.vesselId, op: m.body.op, form: m.body.op === 'outcome' ? formOf(m.body.member) : null, bytes: m.body.op === 'outcome' ? m.body.member.length : 0, atMs: now(), seq: ++seq, yields: null });
    op(m);
  };
  const enter = replica.enter.bind(replica);
  replica.enter = (message, bytes) => {
    enterTicks.push(message.tick);
    return enter(message, bytes);
  };
  await world.seat(bot, craft.vesselId);
  // THE STREAM: what the session's budget releases, by kind.
  const gates = (server as unknown as { gates: Set<{ driver: { session: ServerSession } }> }).gates;
  const { budget, handles } = [...gates][0]!.driver.session;
  const released: Flight['released'] = [];
  const take = budget.take.bind(budget);
  budget.take = (nowMs: number) => {
    const out = take(nowMs);
    for (const r of out) {
      let kind: string = specByCode(r.record[0]!)!.type;
      if (kind === 'islandOp') {
        const m = decodeFrame(assembleFrame([r.record]), { source: 'server', names: handles }).messages[0] as WireOpMessage;
        kind = m.body.op === 'outcome' ? (m.body.whole ? 'whole' : 'state') : m.body.op === 'stepped' ? 'stepped' : 'op';
      }
      released.push({ atMs: now(), bytes: r.record.length, kind });
    }
    return out;
  };
  const hashLine: Flight['hashLine'] = [];
  bot.onFrame = () => {
    const last = hashLine[hashLine.length - 1];
    if (!last || last.compared !== bot.hashes.compared || last.different !== bot.hashes.different) hashLine.push({ atMs: now(), compared: bot.hashes.compared, different: bot.hashes.different });
  };
  // THE FLIGHT. The pad: lift-off by staging, full throttle for `THRUST_S` seconds, then the throttle closed; the escape tower is off, or it
  // would take her out of the wreck, and what is shown here is how her end is told. The pile: no lever.
  let k = 0;
  let staged = false;
  bot.pilot = (_s, commands) => {
    k++;
    if (spec.kind !== 'pad') return neutral(0);
    if (k === 6) commands.armTower(false);
    if (!staged && k >= 12) {
      staged = true;
      commands.stage();
    }
    return neutral(k < 12 + 30 * THRUST_S ? 1 : 0);
  };
  await world.run(120, () => firstBreakMs !== null);
  if (firstBreakMs === null) throw new Error(`the ${spec.kind} flight broke nothing in two minutes`);
  await world.run(spec.watchS);
  bot.pilot = () => null;
  await world.run(3);
  const digest = createHash('sha256');
  const keys = [...server.hashes.keys()].sort();
  for (const key of keys) digest.update(`${key}=${server.hashes.get(key)};`);
  let final: Flight['final'] = null;
  let finalMembers: Flight['finalMembers'] = null;
  let finalAt: FinalAt | null = null;
  if (replica.island && replica.islandId !== null) {
    const ticks = replica.ringTicks().filter((t) => server.hashes.has(`${replica.islandId}@${t}`) && !server.inputQueuedAt(replica.islandId!, t) && !replica.ownQueuedAt(t));
    if (ticks.length > 0) {
      const tick = Math.max(...ticks);
      const key = `${replica.islandId}@${tick}`;
      // (The harness's kinds of a difference the replica is not asked to match there: `Bot.compare`.)
      const kind = [replica.opAt(tick) ? 'atOperation' : '', server.resting.has(key) ? 'resting' : '', server.contactTicks.has(key) ? 'inContact' : '', replica.enteredAt(tick) ? 'atEnter' : ''].filter((k) => k !== '').join('+');
      final = { tick, equal: islandHash(replica.bytesAt(tick)!) === server.hashes.get(key), kind };
      // MEMBER BY MEMBER (`Flight.finalMembers`): the replica's island and the server's at that tick, decoded alike.
      const theirs = serverBytes.get(key);
      if (theirs) {
        const d = replica.deps;
        const deps: IslandDeps = { defs: d.defs, system: d.system, terrain: d.terrain, rules: d.rules, ...(d.resolver ? { resolver: d.resolver } : {}), ...(d.ground ? { ground: d.ground } : {}) };
        const mineBytes = replica.bytesAt(tick)!;
        const tols = new Map<string, number | null>();
        const server_ = decodeIsland(deps, theirs, { mode: 'predict' });
        for (const m of server_.members) tols.set(m.vessel.id, server.poses.get(`${m.vessel.id}@${tick}`)?.tol ?? null);
        server_.dispose();
        finalAt = { deps, mine: mineBytes, server: theirs, tols, contact: rules.contact };
        finalMembers = membersAgainst(finalAt);
      }
    }
  }
  const hosted = server.host.islandOfMember(craft.vesselId);
  const stats = bot.stats;
  return {
    spec,
    digest: digest.digest('hex').slice(0, 16),
    hashesTaken: keys.length,
    firstBreakMs,
    enterTicks,
    takes,
    entersByReason: Object.fromEntries(server.feed.entersOf('ann')),
    reported,
    heard,
    runsHeard,
    inputsHeard,
    stats: { ...budget.stats, sentBytes: [...budget.stats.sentBytes], superseded: [...budget.stats.superseded] },
    loanOpenAtEnd: budget.loan,
    released,
    hashLine,
    final,
    finalMembers,
    finalAt,
    serverMembersAtEnd: hosted ? hosted.island.members.length : null,
    replicaMembersAtEnd: replica.island ? replica.island.members.length : null,
    ownId: craft.vesselId,
    pilotHasAVessel: (server.u.pilots.get('ann')?.vesselId ?? null) !== null,
    endMs: now(),
    largestCorrectionM: stats.corrections.maxSize,
    resyncsAsked: stats.resyncsAsked,
    reversals: stats.reversals,
    events,
  };
}

interface Proof {
  /** What contradicts "nothing is lost", in words; empty when nothing does. */
  faults: string[];
  /** Whole outcomes the replica was never given (a later whole outcome of their member took their place), and state forms it was never given. */
  skippedWhole: number;
  skippedState: number;
  /** Operations that are no outcome and were never given to the replica; and the outcomes that were not. */
  unheard: Told[];
  missing: Told[];
  /** The longest an outcome took from the island's report to the replica's door, ms. */
  lateMaxMs: number;
  members: number;
  /** The operations HELD BY AN ISLAND SENT WHOLE (`Flight.takes`): never handed as operations, in the island the replica was given. */
  inEnter: Told[];
}

/**
 * THE PROOF, member by member, over the operations stamped up to `to`. For every member that was told an outcome:
 * what the replica was given is what the island reported, IN ITS ORDER, but for whole outcomes that a later one of
 * the member replaced; NO STATE FORM is missing, and none was given after an outcome of its member that was not (a
 * state form is a difference against what the replica holds: the next one would be applied to a member that is not
 * the server's); THE LAST outcome of every member was given. And every operation that is no outcome was given, in
 * the island's order. AN OPERATION HELD BY AN ISLAND THE REPLICA WAS GIVEN WHOLE is in that island and is not asked
 * of the replica's door (`Flight.takes`: one reported before the session's first island and stamped at or before its
 * tick, as the proof always had it; and, builder 17, item 1, one whose next take of the stream handed the island
 * whole at its tick or after it); an island given whole puts its members where the server has them, so a member's
 * outcomes after it are read from there.
 */
function proofOf(f: Flight, to = Infinity): Proof {
  const given = new Set(f.enterTicks);
  const first = f.takes.find((t) => t.enterTick !== null && given.has(t.enterTick));
  const held = (o: Told): boolean => {
    if (first && o.seq < first.seq) return o.tick <= first.enterTick!;
    let next: Flight['takes'][number] | undefined;
    for (const t of f.takes) if (t.seq > o.seq) {
      next = t;
      break;
    }
    return next !== undefined && next.enterTick !== null && next.enterTick >= o.tick && given.has(next.enterTick);
  };
  const upTo = (o: Told): boolean => o.tick <= to;
  const inSpan = (o: Told): boolean => upTo(o) && !held(o);
  const same = (a: Told, b: Told): boolean => a.tick === b.tick && a.vesselId === b.vesselId && a.op === b.op && a.form === b.form && a.bytes === b.bytes;
  const faults: string[] = [];
  const inEnter = f.reported.filter((o) => upTo(o) && held(o));
  const outcomes = f.reported.filter((o) => o.op === 'outcome' && inSpan(o));
  const members = [...new Set(outcomes.map((o) => o.vesselId))];
  let skippedWhole = 0;
  let skippedState = 0;
  let lateMaxMs = 0;
  const missing: Told[] = [];
  for (const id of members) {
    // (Its outcomes in the island's order, those an island sent whole holds among them: the island puts the member where the server has it.)
    const mine = f.reported.filter((o) => o.op === 'outcome' && o.vesselId === id && upTo(o));
    const got = f.heard.filter((o) => o.op === 'outcome' && o.vesselId === id && upTo(o));
    let j = 0;
    let gap = false;
    for (const o of mine) {
      if (held(o)) {
        gap = false;
        continue;
      }
      if (j < got.length && same(got[j]!, o)) {
        if (o.form === 'state' && gap) faults.push(`${id}: the state form of tick ${o.tick} was given after an outcome of the member that was not`);
        if (o.form === 'whole') gap = false;
        lateMaxMs = Math.max(lateMaxMs, got[j]!.atMs - o.atMs);
        j++;
      } else {
        gap = true;
        missing.push(o);
        if (o.form === 'state') skippedState++;
        else skippedWhole++;
      }
    }
    if (j !== got.length) faults.push(`${id}: ${got.length - j} outcome(s) given that are not the reported ones in their order`);
    // THE LAST OUTCOME OF THE MEMBER IS GIVEN, unless an operation that is no outcome (a `destroy`, a `remove`) was
    // given of the vessel at that tick or after it: what the outcome stated is then no member any more.
    // (Its last outcome held by an island sent whole, or still waiting when a later one was sent whole: the replica holds
    // what it stated, or newer.)
    const last = mine[mine.length - 1]!;
    const ended = f.heard.some((o) => o.op !== 'outcome' && o.vesselId === id && o.tick >= last.tick && upTo(o));
    if (!held(last) && !f.enterTicks.some((t) => t >= last.tick) && !ended && (got.length === 0 || !same(got[got.length - 1]!, last))) faults.push(`${id}: its LAST outcome (tick ${last.tick}, ${last.form}) was not given`);
  }
  const structural = f.reported.filter((o) => o.op !== 'outcome' && inSpan(o));
  const heard = f.heard.filter((o) => o.op !== 'outcome' && upTo(o));
  const unheard: Told[] = [];
  let j = 0;
  for (const o of structural) {
    if (j < heard.length && same(heard[j]!, o)) j++;
    else unheard.push(o);
  }
  if (j !== heard.length) faults.push(`${heard.length - j} operation(s) given that are not the reported ones in their order`);
  return { faults, skippedWhole, skippedState, unheard, missing, lateMaxMs, members: members.length, inEnter };
}

/** What the replica was never given of the island's report from the tick the pilot's own craft was gone at, as text. */
function tailOf(f: Flight): string {
  const gone = ownGoneTickOf(f);
  if (!Number.isFinite(gone)) return 'the pilot has a vessel at the end: no tail';
  const p = proofOf(f);
  const lost = [...p.unheard, ...p.missing].filter((o) => o.tick >= gone).sort((a, b) => a.tick - b.tick);
  const after = f.reported.filter((o) => o.tick >= gone && o.tick > (f.enterTicks[0] ?? -Infinity));
  return `the pilot's own craft is gone at tick ${gone} (${((f.reported.find((o) => o.tick === gone)!.atMs - f.firstBreakMs) / 1000).toFixed(2)} s after the first break); the island reported ${after.length} operation(s) from that tick on and the replica was given ${after.length - lost.length}; NEVER GIVEN: ${lost.map((o) => `${o.op}${o.form ? ` (${o.form})` : ''} of ${o.vesselId} at +${o.tick - gone}`).join('; ') || 'none'}`;
}

/** The tick of the operation that left nothing of the pilot's own craft (the last `destroy` the island reported of it, in a flight that ends with a pilot without a vessel); else no tick. */
function ownGoneTickOf(f: Flight): number {
  const own = f.reported.filter((o) => o.op === 'destroy' && o.vesselId === f.ownId).at(-1);
  return own && !f.pilotHasAVessel ? own.tick : Infinity;
}

const sumOf = (f: Flight, fromMs: number, toMs: number, kind?: (k: string) => boolean): number => f.released.reduce((n, r) => (r.atMs >= fromMs && r.atMs < toMs && (!kind || kind(r.kind)) ? n + r.bytes : n), 0);
const countOf = (f: Flight, fromMs: number, toMs: number, kind: string): number => f.released.reduce((n, r) => (r.atMs >= fromMs && r.atMs < toMs && r.kind === kind ? n + 1 : n), 0);
/** The comparisons of the replica's island with the server's made in `[fromMs, toMs)`. */
function comparisons(f: Flight, fromMs: number, toMs: number): { compared: number; different: number } {
  const at = (ms: number): { compared: number; different: number } => f.hashLine.filter((h) => h.atMs < ms).at(-1) ?? { compared: 0, different: 0 };
  const a = at(fromMs);
  const b = at(toMs);
  return { compared: b.compared - a.compared, different: b.different - a.different };
}
const count = (list: readonly Told[], form: 'whole' | 'state'): number => list.filter((o) => o.form === form).length;
/** When the island reported its last operation of any kind: the wreck is AT REST from a second after it. */
const lastReportMs = (f: Flight): number => Math.max(f.firstBreakMs, ...f.reported.map((o) => o.atMs));
/** The operations that are no outcome, by kind: `split 3, destroy 31, remove 4, replace 4`. */
const kindsOf = (list: readonly Told[]): string => {
  const n = new Map<string, number>();
  for (const o of list) if (o.op !== 'outcome') n.set(o.op, (n.get(o.op) ?? 0) + 1);
  return [...n].map(([k, v]) => `${k} ${v}`).join(', ');
};

function lineOf(name: string, f: Flight, p: Proof): string {
  const t0 = f.firstBreakMs;
  const five = (kind?: (k: string) => boolean): number => sumOf(f, t0, t0 + 5000, kind);
  const wreck = comparisons(f, t0, lastReportMs(f) + 1000);
  const rest = comparisons(f, lastReportMs(f) + 1000, Infinity);
  return (
    `${name}: flight ${f.digest} (${f.hashesTaken} island hashes); the island reported ${count(f.reported, 'whole')} whole and ${count(f.reported, 'state')} state-form outcomes of ${p.members} members and ${f.reported.filter((o) => o.op !== 'outcome').length} other operations (${kindsOf(f.reported)}), the last ${((lastReportMs(f) - t0) / 1000).toFixed(1)} s after the first break; ` +
    `THE REPLICA WAS GIVEN ${count(f.heard, 'whole')} whole and ${count(f.heard, 'state')} state forms, ${f.heard.filter((o) => o.op !== 'outcome').length} other operations (whole outcomes replaced before they left ${p.skippedWhole}, state forms missing ${p.skippedState}, operations never given ${p.unheard.length}); an outcome at the replica's door at most ${Math.round(p.lateMaxMs)} ms after the island's report; ` +
    `THE ISLAND SENT WHOLE ${f.enterTicks.length} time(s) (${Object.entries(f.entersByReason).map(([k, v]) => `${k} ${v}`).join(', ')}), holding ${count(p.inEnter, 'whole')} whole and ${count(p.inEnter, 'state')} state-form outcomes and ${p.inEnter.filter((o) => o.op !== 'outcome').length} other operations of the island's report; ` +
    `the budget: ${f.stats.capHeld} records held for the cap, the loan ${Math.round(f.stats.loanBytes)} B lent and ${Math.round(f.stats.loanPeakBytes)} B at its deepest (${Math.round(f.loanOpenAtEnd)} B open at the end), the structure reserve ${f.stats.structureReserveBytes} B, state forms let go ${f.stats.stateOutcomesLost}; ` +
    `THE FIRST FIVE SECONDS FROM THE BREAK ${Math.round(five() / 5)} B/s (events ${five((k) => k === 'event')} B, operations ${five((k) => k === 'op')} B, state forms ${five((k) => k === 'state')} B, whole outcomes ${five((k) => k === 'whole')} B in ${countOf(f, t0, t0 + 5000, 'whole')}, deltas ${five((k) => k === 'islandDelta')} B in ${countOf(f, t0, t0 + 5000, 'islandDelta')}, keys ${five((k) => k === 'islandKey')} B), the ${f.spec.watchS} s from the break ${Math.round(sumOf(f, t0, t0 + f.spec.watchS * 1000) / f.spec.watchS)} B/s; ` +
    `the replica against the server bit for bit: before the break ${comparisons(f, 0, t0).different} of ${comparisons(f, 0, t0).compared} ticks differ, in the wreck ${wreck.different} of ${wreck.compared}, at rest ${rest.different} of ${rest.compared}; at the last tick both hold: ${f.final === null ? 'no island on one side' : `${f.final.equal ? 'THE SAME BYTES' : 'DIFFERENT'}${f.final.kind ? ` (the tick's kind: ${f.final.kind})` : ''}`}${f.finalMembers ? ` - member by member ${f.finalMembers.exact} the server's to the bit, ${f.finalMembers.inContact.length} in contact [${f.finalMembers.inContact.map((m) => `${m.id}: ${m.positionM.toExponential(2)} m of ${m.field} ${m.positionTolM}, ${m.angleRad.toExponential(2)} of ${m.angleTolRad.toExponential(2)} rad`).join('; ')}], others [${f.finalMembers.beyond.join('; ')}]; THE END STATE'S LAW: ${endStateBroken(f.final, f.finalMembers).join('; ') || 'held'}` : ''}; members at the end ${f.serverMembersAtEnd ?? 'none'} on the server, ${f.replicaMembersAtEnd ?? 'none'} in the replica; the client's largest correction ${(f.largestCorrectionM * 1000).toFixed(0)} mm, resyncs ${f.resyncsAsked}; THE SCHEDULE: ${f.runsHeard.length} stepped records given (${f.runsHeard.reduce((n, r) => n + r.count, 0)} ticks), ${sumOf(f, 0, Infinity, (k) => k === 'stepped')} B released, ${countOf(f, t0, t0 + 5000, 'stepped')} in the first five seconds; ${f.inputsHeard.length} input operations given (protocol 10)`
  );
}

describe('a wreck through the session layer to a predicting replica: the same flight with the structural loan and without', () => {
  let defs: DefLibrary;
  const lines: string[] = [];
  const contactBefore = process.env['NET_CONTACT'];
  beforeAll(async () => {
    process.env['NET_CONTACT'] = 'compact,withhold';
    defs = await library();
  });
  afterAll(() => {
    if (contactBefore === undefined) delete process.env['NET_CONTACT'];
    else process.env['NET_CONTACT'] = contactBefore;
    if (lines.length === 0) return;
    console.log(lines.join('\n'));
    const dir = process.env.SP_SCRATCH_DIR ?? path.join(process.cwd(), 'out', 'scratch', 'server-persistence');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'wreck-stream.txt'), `${lines.join('\n')}\n`);
  });

  /** The pad wreck's two arms (flown once, held by the cases below). */
  let arms: { none: Flight; loan: Flight; ownGoneTick: number } | null = null;
  const padArms = async (): Promise<NonNullable<typeof arms>> => {
    if (arms) return arms;
    const none = await fly(defs, { kind: 'pad', limits: { downstreamStructureBorrow: 0 }, watchS: 12 });
    const loan = await fly(defs, { kind: 'pad', limits: {}, watchS: 12 });
    arms = { none, loan, ownGoneTick: ownGoneTickOf(loan) };
    lines.push(lineOf('THE STACK FALLS BACK AFTER 4.5 s OF THRUST, NO LOAN', none, proofOf(none, arms.ownGoneTick - 1)), lineOf('THE SAME FLIGHT, THE RULES\' LOAN OF 6 s', loan, proofOf(loan, arms.ownGoneTick - 1)), `THE TAIL OF THAT FLIGHT (request universe-directory-29): ${tailOf(loan)}`);
    return arms;
  };

  /**
   * THE CAUSE, ON CONTACT-DOCKING'S "WRECK OF TENS OF OUTCOMES" (`wreckOfTens`; the falling stack no longer makes tens of
   * outcomes before the pilot's craft is gone: 44), ENTERED BY VALUE THROUGH THE HOST, ON A LINK THE CASE STATES
   * (builder 16's restatement; the law as the lead decided it on 2026-12-08, builder 17's item 2).
   *
   * THE LAW IS ABOUT WHAT THE ISLAND REPORTS AND WHAT THE REPLICA BECOMES, NOT ABOUT THE ENCODING: the two arms' reports
   * are compared by each operation's identity and content (its tick, vessel, kind, and the state it yields: the
   * vessel's state in the server's island when it was reported), the form left out, in the island's order; and in
   * both arms the replica's island at the last tick both hold is the server's, member by member, by the island's own
   * rule (to the bit, or for a member the server's island holds in contact there within its contact tolerance), with
   * no tick of the flight different but by the harness's kinds.
   *
   * WHY THE FORM, AND THE NUMBER, OF THE ISLAND'S OUTCOMES CAN FOLLOW THE SENDER (traced by builder 17, b17/tensTrace):
   * the island reports an outcome against what it holds a replica to know of the member (its shadow); A SESSION SENT
   * THE ISLAND WHOLE voids that for every member (the glue's `Island.replicaLost` on an `islandEnter`: "this session's
   * replica is a new one"), and the island then tells each member it follows whole and counts its thresholds from
   * there. Nothing re-encodes a held outcome: it leaves as it was offered. ON 2,000 B/s (builder 16's link) THE ARM
   * WITHOUT THE LOAN HOLDS AN OUTCOME 6.2 s, its replica is handed something for a tick older than its ring and ASKS A
   * RESYNC, the island is sent whole a second time at that arm only, and its report parts from the other's at the next
   * control tick (16 members told whole at once; 224 outcomes against 213 in all, 142 whole / 82 state-form against
   * 126 / 87): THE SAME OPERATIONS CANNOT BE ASKED ACROSS AN ISLAND SENT WHOLE TO ONE ARM ONLY, form left out or not.
   * The same on 3,000, 4,000 and the rules' own 6,000 B/s; from 9,000 B/s the arm without the loan waits (4.7 s) and
   * asks nothing, and the two reports are one, form included. (Most of the wreck's bytes through a host are not its
   * outcomes: every first touch of the scene's reserved copies commits them, a call the wire has no carrier for, and
   * the island of 35 members is sent whole, 5 times in its first 2.8 s, each followed by every member told whole.)
   * So on protocol 9 the link was 9,000 B/s (47b959d7). PROTOCOL 10 (netcode-client's a0b3442c and 84876910) CARRIES
   * THAT CALL as an `input` operation: no island is sent whole but the first, no member's shadow is voided, and the
   * scene is what it was made to be (b17/tensTrace on 2fb83e7b: 115 outcomes, every one a state form, in both arms at
   * every link from 1,000 to 9,000 B/s; no resync anywhere). The arm without the loan then waits only below the
   * rules' rate - and an outcome of it never more than a flush late (58 ms at 1,000 to 2,000 B/s: the outcomes leave
   * first, the frames wait) - so THE LINK IS 1,500 B/s (16 records held for the cap without the loan, none with it),
   * and the precondition asks the wait by its counts: records held for the cap, and an outcome later than with the
   * loan. And first that the island was sent whole at the same ticks in both arms and that neither replica asked a
   * resync. THE WATCH IS 30 s: the members that rest in contact are told in state forms to its end, and at 15 s
   * (builder 16's) the loan was still open (1,049 B) on protocol 9 and 10 members were in contact at the last tick both
   * hold (within their tolerance); at 30 s the loan is closed and the two islands are the same bytes.
   */
  it('THE CAUSE: IT IS ONE FLIGHT UNDER BOTH SENDERS AND THE ISLAND REPORTS THE SAME OPERATIONS (by identity and content, the form left out); WITH THE LOAN THE SESSION IS SENT NOT A BYTE LESS OF EVENTS, OPERATIONS AND OUTCOMES, every outcome in the flush of its offer (none replaced while it waits, none held for the cap), AND FEWER FRAMES: the deltas above their floor repay the loan; IN BOTH ARMS THE REPLICA ENDS AS THE SERVER\'S ISLAND', async () => {
    const LINK = 1_500;
    const none = await fly(defs, { kind: 'tens', limits: { downstreamBytesPerSecond: LINK, downstreamStructureBorrow: 0 }, watchS: 30 });
    const loan = await fly(defs, { kind: 'tens', limits: { downstreamBytesPerSecond: LINK }, watchS: 30 });
    const ownGoneTick = ownGoneTickOf(loan);
    const a = proofOf(none, ownGoneTick - 1);
    const b = proofOf(loan, ownGoneTick - 1);
    lines.push(lineOf(`A WRECK OF TENS OF OUTCOMES (the shared scene, entered through the host) ON A LINK OF ${LINK} B/s, NO LOAN`, none, a), lineOf(`THE SAME FLIGHT, THE RULES' LOAN OF ${DEFAULT_UNIVERSE_RULES.limits.downstreamStructureBorrow} s`, loan, b));
    // THE PRECONDITION FIRST, BY ITS COUNTS: a wreck of tens of outcomes of eight members or more; THE LINK WITHOUT THE
    // LOAN DOES NOT CARRY IT (its budget binds: records held for the cap, an outcome later than with the loan); and NO
    // ISLAND IS SENT WHOLE TO ONE ARM ONLY (the same ticks, the same reasons; no resync asked).
    expect(loan.reported.filter((o) => o.op === 'outcome').length).toBeGreaterThan(50);
    expect(b.members).toBeGreaterThanOrEqual(8);
    expect(none.stats.capHeld).toBeGreaterThan(0);
    expect(a.lateMaxMs).toBeGreaterThan(b.lateMaxMs);
    expect([none.resyncsAsked, loan.resyncsAsked]).toEqual([0, 0]);
    expect(none.enterTicks).toEqual(loan.enterTicks);
    expect(none.entersByReason).toEqual(loan.entersByReason);
    // ONE FLIGHT: the sender does not reach the island. Every hash the server took is the same, and so is every
    // operation it reported, by identity and content, in its order.
    expect(loan.digest).toBe(none.digest);
    expect(loan.hashesTaken).toBeGreaterThan(300);
    const content = (o: Told): string => `${o.tick} ${o.vesselId} ${o.op} ${o.yields}`;
    expect(loan.reported.map(content)).toEqual(none.reported.map(content));
    expect(none.stats.loanBytes).toBe(0);
    // WITH THE LOAN nothing waits: no record is held for the cap, every outcome is at the replica's door within the
    // link's one way and a control tick of the island's report, and no whole outcome is replaced before it leaves.
    expect(loan.stats.capHeld).toBe(0);
    expect(loan.stats.loanBytes).toBeGreaterThan(0);
    expect(loan.stats.loanPeakBytes).toBeLessThanOrEqual(DEFAULT_UNIVERSE_RULES.limits.downstreamStructureBorrow * LINK);
    expect(b.skippedWhole).toBe(0);
    expect(b.lateMaxMs).toBeLessThanOrEqual(25 + 1000 / 30 + 1);
    expect(a.lateMaxMs).toBeGreaterThan(b.lateMaxMs);
    expect(b.skippedWhole).toBeLessThanOrEqual(a.skippedWhole);
    // WHICH BYTES. THE INELASTIC PART IS WHOLE WITH THE LOAN: not a byte less of events, operations, state forms and
    // whole outcomes than without it, in the first five seconds from the break and over the whole watch.
    const t0 = loan.firstBreakMs;
    expect(none.firstBreakMs).toBe(t0);
    const inelastic = (k: string): boolean => k === 'event' || k === 'op' || k === 'state' || k === 'whole' || k === 'stepped';
    const frames = (k: string): boolean => !inelastic(k);
    for (const span of [5000, 12_000]) expect(sumOf(loan, t0, t0 + span, inelastic)).toBeGreaterThanOrEqual(sumOf(none, t0, t0 + span, inelastic));
    // WHAT IS SENT LESS IS FRAMES AND NOTHING ELSE: the deltas above their floor repay the loan (no more of them
    // than without it), and the session is not sent more in all (a twentieth is the room of the two orders).
    expect(countOf(loan, t0, t0 + 5000, 'islandDelta')).toBeLessThanOrEqual(countOf(none, t0, t0 + 5000, 'islandDelta'));
    expect(sumOf(loan, t0, t0 + 5000, frames)).toBeLessThanOrEqual(sumOf(none, t0, t0 + 5000, frames));
    expect(sumOf(loan, t0, t0 + 12_000)).toBeLessThanOrEqual(sumOf(none, t0, t0 + 12_000) * 1.05);
    expect(sumOf(loan, t0, t0 + 12_000)).toBeGreaterThanOrEqual(sumOf(none, t0, t0 + 12_000) * 0.9);
    // The loan is closed when the watch ends.
    expect(loan.loanOpenAtEnd).toBe(0);
    // WHAT THE REPLICA BECOMES, IN BOTH ARMS: nothing lost by the proof; no tick of the flight different but by the
    // harness's kinds; and at the last tick both hold THE END STATE'S LAW (`endStateBroken`: every member not in
    // resting contact the server's to the bit, one in resting contact within the rules' contact tolerance), with the
    // same members.
    for (const [f, p] of [[none, a], [loan, b]] as const) {
      expect(p.faults).toEqual([]);
      expect(p.unheard).toEqual([]);
      // (Unexplained: a few control ticks at a pair's first touch, before the outcome that corrects the replica arrives.)
      expect(comparisons(f, 0, Infinity).different).toBeLessThanOrEqual(0.02 * comparisons(f, 0, Infinity).compared);
      expect(endStateBroken(f.final, f.finalMembers)).toEqual([]);
      expect(f.finalMembers!.exact + f.finalMembers!.inContact.length).toBe(f.serverMembersAtEnd);
      expect(f.replicaMembersAtEnd).toBe(f.serverMembersAtEnd);
    }
  }, 240_000);

  it('NOTHING IS LOST UNDER EITHER SENDER, up to the tick the pilot\'s own craft is gone: every member that was told an outcome is given its outcomes in their order, no state form is missing or given after a gap, the last outcome of every member arrives, every operation that is no outcome arrives in the island\'s order; AN OUTCOME IS SKIPPED ONLY WHEN IT IS A WHOLE MEMBER THAT A LATER WHOLE ONE OF THE SAME MEMBER REPLACED BEFORE IT LEFT; before the first part breaks the replica is the server bit for bit', async () => {
    const { none, loan, ownGoneTick } = await padArms();
    for (const f of [none, loan]) {
      const p = proofOf(f, ownGoneTick - 1);
      expect(p.faults).toEqual([]);
      expect(p.skippedState).toBe(0);
      expect(p.unheard).toEqual([]);
      expect(f.stats.stateOutcomesLost).toBe(0);
      expect(f.enterTicks.filter((t) => t < ownGoneTick)).toHaveLength(1);
      expect(f.resyncsAsked).toBe(0);
      const before = comparisons(f, 0, f.firstBreakMs);
      expect(before.compared).toBeGreaterThan(100);
      expect(before.different).toBe(0);
    }
  }, 240_000);

  /**
   * THE OPERATION THAT ENDS THE PILOT'S OWN CRAFT REACHES ITS SESSION (found by this
   * proof: the assembler handed a session whose pilot had no vessel nothing more of its island, so neither that
   * `destroy` nor what followed it arrived, and the replica kept its own craft and the members that were left for
   * good; this case stated it as an expected failure). ANSWERED BY THE UNIVERSE: `MessagesOptions.followOut`
   * (c9848dc8), ON BY DEFAULT SINCE a7ba3fed: a session whose pilot's vessel is GONE is handed the rest of its
   * island's log, the `destroy` of her craft and the removal of what the island left when it ended, then the
   * feed lets go.
   */
  it('THE OPERATION THAT ENDS THE PILOT\'S OWN CRAFT REACHES THE REPLICA with everything the island reported up to it, in order; what the island left is removed after it; THE REPLICA ENDS AS THE SERVER\'S ISLAND DOES, with no member, under either sender', async () => {
    const { none, loan, ownGoneTick } = await padArms();
    expect(Number.isFinite(ownGoneTick)).toBe(true);
    for (const f of [none, loan]) {
      expect(f.pilotHasAVessel).toBe(false);
      // EVERYTHING THE ISLAND REPORTED, the `destroy` of the pilot's own craft included: given in the island's order, nothing unheard.
      // (What is left of the wreck can touch wreckage lying by it at the control tick after her end: the host puts it into
      // the island, a call the wire has no carrier for, and the island is sent whole with those last operations in it.)
      // (When nothing of the wreck outlives her craft, the stream removes what was left at the very tick of her end.)
      const left = f.heard.filter((o) => o.op === 'remove' && o.tick >= ownGoneTick && !f.reported.some((r) => r.op === 'remove' && r.tick === o.tick && r.vesselId === o.vesselId));
      const p = proofOf({ ...f, heard: f.heard.filter((o) => !left.includes(o)) }, ownGoneTick);
      const inIsland = new Set(proofOf(f).inEnter);
      expect(p.unheard.map((o) => `${o.op} ${o.vesselId}`)).toEqual([]);
      expect(p.faults).toEqual([]);
      const ends = (o: Told): boolean => o.op === 'destroy' && o.vesselId === f.ownId && o.tick === ownGoneTick;
      expect(f.heard.filter(ends).length + f.reported.filter((o) => ends(o) && inIsland.has(o)).length).toBe(1);
      // AFTER IT: what the island still reported up to its control tick (the outcomes of the pieces that were
      // left), in its order; and THE REMOVAL OF WHAT WAS LEFT WHEN THE ISLAND ENDED (the stream's own word, no
      // report of the island: of members that are not the pilot's craft, each once, after everything else).
      const line = (o: Told): string => `${o.tick} ${o.vesselId} ${o.op} ${o.form}`;
      const after = f.heard.filter((o) => o.tick > ownGoneTick || left.includes(o));
      const removed = left;
      expect(after.filter((o) => !left.includes(o)).map(line)).toEqual(f.reported.filter((o) => o.tick > ownGoneTick && !inIsland.has(o)).map(line));
      expect(removed.length).toBeGreaterThan(0);
      expect(after.slice(after.length - removed.length)).toEqual(removed);
      expect(removed.some((o) => o.vesselId === f.ownId)).toBe(false);
      expect(new Set(removed.map((o) => o.vesselId)).size).toBe(removed.length);
      // THE REPLICA ENDS AS THE SERVER'S ISLAND DOES: the server holds no island of the craft, the replica no member.
      expect(f.serverMembersAtEnd).toBeNull();
      expect(f.replicaMembersAtEnd ?? 0).toBe(0);
      // And no resync: the log's tail, in order, and the island whole at most once after her end.
      expect(f.enterTicks.filter((t) => t < ownGoneTick)).toHaveLength(1);
      expect(f.enterTicks.length).toBeLessThanOrEqual(2);
      expect(f.resyncsAsked).toBe(0);
    }
  }, 240_000);

  /**
   * ON A SHARED SCENE THAT GUARANTEES REST (builder 18, the lead's item 5): contact-docking's "a pile a host welds"
   * (tests/unit/docking/wreckScenes.ts `pileAHostWelds`; tests/unit/docking/wreckScenes.test.ts holds its guarantees on a
   * bare island: three pairs of covers close slower than every crash tolerance, the pair budget welds at least two of
   * them, AND THE PAIRS NOT WELDED AT THE END LIE IN CONTACT, THEIR SPEED AGAINST EACH OTHER GONE; the piloted craft
   * never touched; nothing broken), entered by value through the host as the weld case below enters it, on a link with
   * no burst and no reserve. THE LAW IS THE CASE'S AS IT WAS: every operation of the island reaches the replica in
   * order and nothing is skipped; the loan carried records of it, nothing waited for the cap, and it is closed at the
   * end; AT REST (from a second after the last operation the island reported) the replica's island is the server's at
   * every tick no correction reaches, and at the last tick both hold.
   * WHY NOT THE LANDER PILE ANY MORE (builder 17, item 3; bisected on exports to contact-docking's c4a1810e, the crushed
   * gear): two landers dropped on each other no longer make "both remain, at rest" - the tanks burst some 6 s after the
   * first break, the blast (src/sim/dynamics/failure.ts) flings the remnants, and the pilot's craft is destroyed when it
   * falls back (52.9 s); no drop from 16 to 36 m makes the wreck the case needs (b17/pileTrace).
   * THE END STATE, RESTATED (the lead's decision of 2026-12-08 on request contact-docking-17, which builder 18 wrote when
   * this line was red: the third pair of covers RESTS IN CONTACT, the scene's own guarantee, and a replica solves no
   * contact - the island holds such a member to its contact tolerance, not to the bit): at the last tick both hold
   * EVERY MEMBER NOT IN RESTING CONTACT IS THE SERVER'S TO THE BIT, A MEMBER IN RESTING CONTACT IS THE SERVER'S WITHIN
   * THE CONTACT TOLERANCE THE RULES STATE, position and attitude (`UniverseRules.contact.debrisOutcomePositionTolerance`
   * for a piece of debris, its rim by the attitude times its bounding radius; `outcomePositionTolerance` and
   * `outcomeAngleTolerance` for any other member), and where the islands' bytes differ there the tick's kind is the
   * harness's `inContact` and nothing else (`endStateBroken`). WITH ITS TWINS: the same end judged again with the
   * replica's island altered - a member in contact moved, or turned, by 1.01 times its tolerance; a member not in
   * contact off by one bit of its position - each breaks the law.
   */
  it('A WRECK THAT COMES TO REST, ON THE LOAN ALONE (no burst, no reserve): contact-docking\'s pile a host welds - covers meet, two pairs weld and the third comes to rest in contact, the pilot\'s craft untouched; every operation of the island reaches the replica in order, nothing is skipped, and AT REST THE REPLICA\'S ISLAND IS THE SERVER\'S, BIT FOR BIT', async () => {
    const f = await fly(defs, { kind: 'weld', limits: { downstreamBurstSeconds: 0 }, watchS: 30 });
    const p = proofOf(f);
    lines.push(lineOf('A PILE A HOST WELDS COMES TO REST; NO BURST, NO RESERVE, THE RULES\' LOAN', f, p));
    // THE WRECK, BY ITS COUNTS (the scene's guarantees): outcomes of the covers that meet, at least two welds, and every
    // member still there but the welded ones - on the server and in the replica.
    expect(f.reported.filter((o) => o.op === 'outcome').length).toBeGreaterThan(0);
    expect(f.reported.filter((o) => o.op === 'replace').length).toBeGreaterThanOrEqual(2);
    expect(f.pilotHasAVessel).toBe(true);
    expect(f.serverMembersAtEnd).toBeGreaterThanOrEqual(2);
    expect(f.replicaMembersAtEnd).toBe(f.serverMembersAtEnd);
    // The loan carried records of it, and nothing waited for its cap.
    expect(f.stats.loanBytes).toBeGreaterThan(0);
    expect(f.stats.capHeld).toBe(0);
    expect(f.loanOpenAtEnd).toBe(0);
    // NOTHING LOST: every outcome and every other operation, in order; none skipped.
    expect(p.faults).toEqual([]);
    expect(p.members).toBeGreaterThanOrEqual(2);
    expect([p.skippedWhole, p.skippedState]).toEqual([0, 0]);
    expect(p.unheard).toEqual([]);
    expect(f.stats.stateOutcomesLost).toBe(0);
    // AT REST (from a second after the last operation of any kind the island reported): the replica's island is
    // the server's at every tick no correction reaches any more.
    const rest = comparisons(f, lastReportMs(f) + 1000, Infinity);
    expect(rest.compared).toBeGreaterThan(100);
    expect(rest.different).toBe(0);
    // AT THE LAST TICK BOTH HOLD, THE END STATE'S LAW (the lead's decision of 2026-12-08; `endStateBroken`).
    expect(endStateBroken(f.final, f.finalMembers)).toEqual([]);
    expect(f.finalMembers!.exact + f.finalMembers!.inContact.length).toBe(f.serverMembersAtEnd);
    // THE TWINS: the same end judged with the replica's island altered breaks the law. (Their precondition: a member
    // in contact and one that is not, as the scene guarantees - the third pair rests in contact, the pilot's craft untouched.)
    const at = f.finalAt!;
    const touching = f.finalMembers!.inContact[0];
    const free = [...at.tols].find(([id, tol]) => tol === null && !f.finalMembers!.inContact.some((m) => m.id === id))?.[0];
    expect(touching, 'a member in resting contact at the last tick').toBeDefined();
    expect(free, 'a member not in contact at the last tick').toBeDefined();
    const judged = (alter: (mine: Island, theirs: Island) => void): string[] => endStateBroken(f.final, membersAgainst(at, alter));
    const moved = judged((mine, theirs) => {
      const v = mine.member(touching!.id)!.vessel;
      const s = theirs.member(touching!.id)!.vessel;
      v.r = { x: s.r.x + 1.01 * touching!.positionTolM, y: s.r.y, z: s.r.z };
    });
    expect(moved.some((w) => w.startsWith(`${touching!.id} in contact:`) && w.includes(' m off against ')), `moved by 1.01 times its tolerance: ${moved.join('; ')}`).toBe(true);
    const turned = judged((mine, theirs) => {
      const v = mine.member(touching!.id)!.vessel;
      const s = theirs.member(touching!.id)!.vessel.q;
      const h = (1.01 * touching!.angleTolRad) / 2;
      const [dw, dx] = [Math.cos(h), Math.sin(h)];
      v.q = { w: s.w * dw - s.x * dx, x: s.w * dx + s.x * dw, y: s.y * dw + s.z * dx, z: s.z * dw - s.y * dx };
    });
    expect(turned.some((w) => w.startsWith(`${touching!.id} in contact:`) && w.includes(' rad off against ')), `turned by 1.01 times its tolerance: ${turned.join('; ')}`).toBe(true);
    const bit = judged((mine) => {
      const v = mine.member(free!)!.vessel;
      const x = new Float64Array([v.r.x]);
      const u = new BigUint64Array(x.buffer);
      u[0] = u[0]! ^ 1n;
      v.r = { ...v.r, x: x[0]! };
    });
    expect(bit.some((w) => w.startsWith(`${free!}:`) && w.includes('NOT IN CONTACT and not to the bit')), `off by one bit of its position: ${bit.join('; ')}`).toBe(true);
    // (And unaltered, judged again the same way: held.)
    expect(judged(() => undefined)).toEqual([]);
  }, 240_000);

  /**
   * A MEMBER THAT IS LET GO (the backlog rule, src/net/session/budget.ts "THE ONE WAY OUT"; the client's seed 1116):
   * on a link that cannot carry the wreck the session drops the waiting state forms of the member of the worst
   * rank and tells the island (`replicaLost`), whose next outcome of that member is the WHOLE member. WHAT A
   * REPLICA SEES OF IT: the piece steps alone a little longer and is then put where the server has it, a
   * correction of a piece. NOT A REVERSAL, not a resync, and never a state form applied to a member that missed
   * the one before it. The falling stack on a link of 2 kB a second with no burst and no reserve.
   */
  it('A WRECK ON A LINK THAT CANNOT CARRY IT (no burst, no reserve): members are let go and told whole; no state form is given after one that was not, the last outcome of every member arrives, every operation that is no outcome arrives in the island\'s order, AND THE REPLICA COUNTS NO REVERSAL AND ASKS NO RESYNC; never the pilot\'s own craft while another member\'s forms wait', async () => {
    const f = await fly(defs, { kind: 'pad', limits: { downstreamBytesPerSecond: 2_000, downstreamBurstSeconds: 0 }, watchS: 12 });
    const ownGoneTick = ownGoneTickOf(f);
    const p = proofOf(f, ownGoneTick - 1);
    lines.push(lineOf('THE STACK FALLS BACK ON A LINK WITH NO BURST AND NO RESERVE: MEMBERS ARE LET GO', f, p));
    // Members were let go: state forms the island reported never reached the replica, and whole members did in their place.
    expect(f.stats.stateOutcomesLost).toBeGreaterThan(0);
    expect(p.skippedState).toBeGreaterThan(0);
    expect(count(f.heard, 'whole')).toBeGreaterThan(0);
    // (THE OWN CRAFT'S FORMS ARE LET GO TOO ON THIS LINK, when no other member's wait to be let go first: a quarter
    // second of this link is two forms. Counted in the flight's line; the law below holds for it as for all.)
    const ownLetGo = p.missing.filter((o) => o.vesselId === f.ownId && o.form === 'state').length;
    lines.push(`    of the pilot's own craft: ${ownLetGo} state form(s) let go of ${f.reported.filter((o) => o.vesselId === f.ownId && o.form === 'state' && o.tick < ownGoneTick).length}, ${f.heard.filter((o) => o.vesselId === f.ownId && o.form === 'whole').length} whole member(s) given; reversals ${f.reversals}, resyncs ${f.resyncsAsked}`);
    // THE LAW OF THE FORM HOLDS: no state form after a gap, the last outcome of every member, every other operation in order.
    expect(p.faults).toEqual([]);
    expect(p.unheard).toEqual([]);
    // WHAT THE PILOT SEES IS A CORRECTION, NOT A REVERSAL: none counted, no resync asked, the island entered once while she has a craft.
    expect(f.reversals).toBe(0);
    expect(f.resyncsAsked).toBe(0);
    expect(f.enterTicks.filter((t) => t < ownGoneTick)).toHaveLength(1);
  }, 240_000);

  /**
   * THE PILE (contact-docking's 57c41887): at a control tick an authoritative island whose pass solved more pairs
   * than `contactPairBudget` welds its touching debris, a `remove` and a `replace` each. They are operations that
   * are no outcome: the sender never drops one, keeps them in the island's order among the other operations, and
   * puts the waiting outcome of a member they name before them. The falling stack does not reach the rules'
   * budget of eight pairs of debris that touch (its flight is the flight of before that commit, hash for hash);
   * flown here with the pair budget stated at 1, it welds.
   */
  it('A WRECK THAT WELDS ITS DEBRIS (contact-docking\'s shared scene "a pile a host welds", entered by value; its pair budget of 1): every `remove` and `replace` of a weld reaches the replica in the island\'s order with every other operation, no outcome of a welded member is skipped or out of order, nothing is held for the cap', async () => {
    // (The falling stack with the pair budget at 1 no longer welds; the scene's last weld is 1.2 s before its end, which
    // is 3.0 s after its first touch: the watch from the first operation is 4 s.)
    const f = await fly(defs, { kind: 'weld', limits: {}, watchS: 4 });
    const ownGoneTick = ownGoneTickOf(f);
    const p = proofOf(f, ownGoneTick - 1);
    lines.push(lineOf('A PILE A HOST WELDS (the shared scene, a pair budget of 1); THE RULES\' LOAN', f, p));
    const upTo = (list: readonly Told[], kind: string): Told[] => list.filter((o) => o.op === kind && o.tick < ownGoneTick);
    const welds = upTo(f.reported, 'replace').length;
    // THE PRECONDITION, BY ITS COUNT: the scene's guarantee, two welds (three pairs of covers against a budget of one).
    expect(welds).toBeGreaterThanOrEqual(2);
    expect(upTo(f.reported, 'remove').length).toBeGreaterThanOrEqual(welds);
    // (WHAT THE STREAM SENT WHOLE IN THEIR PLACE ON PROTOCOL 9, builder 17's item 1: a pair's first touch commits its two
    // reserved copies, a call that wire had no carrier for ('input reservation'), and the host's stream handed the
    // session the island whole two ticks after the pair's first outcomes, state forms on this stream: the island held
    // them, and the proof does not ask them of the replica's door, `proofOf`. Protocol 10 carries that call as an
    // `input` operation, kept apart like a `stepped` record: the island is entered once and every state form is given.)
    expect(upTo(f.heard, 'replace').map((o) => `${o.tick} ${o.vesselId}`)).toEqual(upTo(f.reported, 'replace').map((o) => `${o.tick} ${o.vesselId}`));
    expect(upTo(f.heard, 'remove').map((o) => `${o.tick} ${o.vesselId}`)).toEqual(upTo(f.reported, 'remove').map((o) => `${o.tick} ${o.vesselId}`));
    // A WELD'S TWO OPERATIONS REACH THE REPLICA BACK TO BACK (the lead's word on contact-docking's 3a66d9f1: a replica
    // retires the welded id at the pair): every `replace` is DIRECTLY preceded by the `remove` of its tick, with no
    // other operation or outcome of the island between them, as the island reported the two and as the replica
    // is given them. The budget, the loan, the backlog's letting go and a flush's boundary may delay them
    // together; they never part them. (At the replica's door for operations: every operation and outcome it is
    // given, in the order of arrival.)
    const parted = (list: readonly Told[]): string[] =>
      list.flatMap((o, i) => {
        const before = list[i - 1];
        return o.op === 'replace' && o.tick < ownGoneTick && !(before && before.op === 'remove' && before.tick === o.tick) ? [`the replace of ${o.vesselId} at ${o.tick} follows ${before ? `${before.op} ${before.vesselId} at ${before.tick}` : 'nothing'}`] : [];
      });
    expect(parted(f.reported)).toEqual([]);
    expect(parted(f.heard)).toEqual([]);
    expect(p.faults).toEqual([]);
    expect([p.skippedWhole, p.skippedState]).toEqual([0, 0]);
    expect(p.unheard).toEqual([]);
    expect(f.stats.stateOutcomesLost).toBe(0);
    expect(f.stats.capHeld).toBe(0);
    expect(f.resyncsAsked).toBe(0);
  }, 240_000);
});
