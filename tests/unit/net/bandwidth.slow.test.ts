/**
 * The downstream budget against real frames, ON A NARROW LINE (7 kB/s sustained per client, refilled at
 * 28 kB/s for at most 60 s in any 600 s while island or near records wait) and WITH THE FLOORS HELD BY PRIORITY
 * (lead decisions of 2026-12-01): every figure comes from the real gateway session (`TestGateway`: the cut of an
 * island delta into its near and far parts, the role of every operation, the budget's levels) and from encoded
 * records. Per scenario: what the island would cost at its target rate (the demand), what is delivered while the
 * burst allowance lasts and after it (the sustained figure, which is the one the 7 kB/s is about), the rate of
 * the NEAR members' deltas (never under 10 Hz), of the FAR members', of the near-tier message and of class 3
 * (what was shed), the largest island the budget carries at the floor, what a break-up draws of the structure
 * reserve of the burst allowance, and whether what waits ever reaches the caps at which a gateway closes the
 * socket.
 *
 * The break-up rows are a REAL one: the 42-part stack and the capsule of the island's own replica tests,
 * thrown at the air too steep and too fast on an authoritative island that journals its operations; every
 * `islandOp`, key and delta is encoded from that island's state.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type * as Net from '@/core/contracts/net';
import { DEFAULT_UNIVERSE_RULES, wireLimits } from '@/core/contracts/net';
import type { CensusEntry, IslandDeltaMessage, IslandKeyMessage, IslandOpMessage, NearSample, ServerMessage } from '@/core/contracts/wire';
import { assembleFrame, decodeFrame, encodeDocument, encodeMessage } from '@/net/codec/framing';
import { HandleTableOut } from '@/net/codec/handles';
import { farDeltaKey, randomMessage } from '@/net/codec/messages';
import type { IslandPose } from '@/net/codec/quant';
import { Gen } from '@/net/codec/schema';
import { budgetClassOf, type BudgetOptions, type DownstreamBudget } from '@/net/session/budget';
import { budgetOptionsOf } from '@/net/session/server';
import * as scenes from '@/net/testing/scenes';
import { advance, SCENE_CRAFT, scenePoses, type Motion } from '@/net/testing/scenes';
import { controlsOfWire } from '@/sim/island';
import { hand } from '../../support/words';
import { loadLibrary, setup } from '../sim-island/helpers';
import { flyBreakup, type FlownStep } from './helpers/breakup';
import { TestGateway } from './helpers/gateway';
import { blobOf, deltaOnWire, helm, keyOnWire, opOnWire } from './helpers/onWire';

/** A narrow line, a burst of four times as much: wide enough for the floors of ten ships at 3 g whose pilots all steer (6.2 kB/s) and little more, so that every scenario makes the budget choose. */
const LINE = { downstreamBytesPerSecond: 7000, downstreamBurstBytesPerSecond: 28_000 };
const limits = wireLimits({ ...DEFAULT_UNIVERSE_RULES, limits: { ...DEFAULT_UNIVERSE_RULES.limits, ...LINE } });
const ISLAND = 7;
const RATE = limits.downstreamBytesPerSecond;
const FLOOR = limits.deltaRateFloor;
const NEAR_KEY = `islandDelta:${ISLAND}`;
const FAR_KEY = farDeltaKey(ISLAND);
/** How far the FAR members of a scene stand from the pilot's own vessel, m (the rule is `limits.deltaNearDistance`, 1 km). */
const FAR_AWAY = 5000;

/** The key of a scene as the poses are quantised against it. */
const keyOf = scenes.keyOf;
/** A delta of a scene; whoever steers has the whole hand of a helm in it. */
function deltaOf(key: Net.IslandKeyMessage, tick: number, now: readonly IslandPose[], steering: readonly number[] = []): IslandDeltaMessage {
  const d = scenes.deltaOf(key, tick, now, steering);
  return { ...deltaOnWire(d), vessels: deltaOnWire(d).vessels.map((v, i) => (v.stations ? { ...v, stations: [{ ...helm(0), controls: hand(controlsOfWire(d.vessels[i]!.controls!), null) }] } : v)) };
}
const coastingEntry = (i: number, tick: number): CensusEntry => ({ ...scenes.coastingEntry(i, tick), landed: null, structureRevision: 0, access: [0] });

/** One 60 Hz step of a flown break-up as the wire carries it. */
type Step = Omit<FlownStep, 'ops' | 'key' | 'delta'> & { ops: IslandOpMessage[]; key: IslandKeyMessage | null; delta: IslandDeltaMessage | null };
const stepsOnWire = (steps: readonly FlownStep[]): Step[] => steps.map((s) => ({ ...s, ops: s.ops.map(opOnWire), key: s.key && keyOnWire(s.key), delta: s.delta && deltaOnWire(s.delta) }));

/** What an island offers at step `k` (60 Hz steps): a key every second, a delta at every step. The pilot's own vessel is slot 0. */
interface Scenario {
  name: string;
  near: number;
  far: number;
  island(k: number): { key: IslandKeyMessage | null; delta: IslandDeltaMessage };
}

/**
 * `near` vessels within 500 m of each other (the pilot's own is slot 0) and `far` more of them 5 km away,
 * streamed as the first measurements streamed them (the motion of every 60 Hz step added to the last, fresh
 * noise at every step, a key every second). The members keep their places in the island's frame from key to
 * key (a formation: the island's reference follows it), so who is near and who is far stays as stated.
 */
function freeFlight(name: string, near: number, far: number, motion: Motion, steering: readonly number[]): Scenario {
  const place = (): IslandPose[] => {
    const p = scenePoses(near + far, 5, 500, motion);
    for (let i = near; i < near + far; i++) p[i]!.pos.x += FAR_AWAY;
    return p;
  };
  const home = place();
  let poses = home;
  let key = keyOf(ISLAND, 1_000_000, poses, motion);
  return {
    name,
    near,
    far,
    island(k) {
      poses = advance(poses, 2, 9 + k, motion);
      const tick = 1_000_000 + 2 * k;
      if (k % 60 === 0) {
        poses.forEach((p, i) => (p.pos = { ...home[i]!.pos }));
        key = keyOf(ISLAND, tick, poses, motion);
        return { key: keyOnWire(key), delta: deltaOf(key, tick, poses, steering) };
      }
      return { key: null, delta: deltaOf(key, tick, poses, steering) };
    },
  };
}

const ALL_TEN = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
const SCENARIOS: (() => Scenario)[] = [
  () => freeFlight('ten vessels docking (two steering)', 10, 0, 'docking', [2, 7]),
  () => freeFlight('ten vessels at 3 g, all steering', 10, 0, 'ascent', ALL_TEN),
  () => freeFlight('ten vessels docking (two steering), four of them far', 6, 4, 'docking', [2, 7]),
  () => freeFlight('ten vessels at 3 g, all steering, four of them far', 6, 4, 'ascent', ALL_TEN),
];

/** Beside the island: the near-tier message (8 vessels at 10 Hz), the relevant set (2 entries a second), the pads (1 Hz), input acks (1 Hz). */
function background() {
  const g = new Gen(5);
  const near = randomMessage('near', g);
  near.band = 'near';
  // Eight vessels near by, as the allocation test builds them (two thirds with thrust on).
  near.vessels = Array.from({ length: 8 }, (_, i): NearSample => ({
    id: coastingEntry(i, 0).vesselId,
    arc: { island: 40 + i, px: 1200 * i, py: -300, pz: 77, vx: 15, vy: -2, vz: 0, attLargest: 3, qa: 120, qb: -800, qc: 3, ax: 0, ay: i % 3 ? 127 : 0, az: 0, thrust: i % 3 ? [40_000] : [] },
    supported: null,
    flameout: false,
    piloted: false,
    channels: null,
  }));
  const pads = randomMessage('pads', new Gen(6));
  return {
    near: (k: number): ServerMessage => ({ ...near, tick: 1_000_000 + 2 * k }),
    relevant: (k: number): ServerMessage => ({ type: 'relevantDelta', seq: k + 1, baseSeq: k, tick: 1_000_000 + 2 * k, changed: [coastingEntry(k % 30, 1_000_000), coastingEntry((k + 7) % 30, 1_000_000)], removed: [], elements: [] }),
    pads: (): ServerMessage => pads,
    ack: (k: number): ServerMessage => ({ type: 'inputAck', marginMs: 41.5, stamped: [{ from: k * 60, to: k * 60 + 59 }], late: [] }),
  };
}

/** What a run of the gateway did, second by second. */
interface Tally {
  /** Bytes released in each second; near deltas, far deltas, keys and near-tier messages released in each; bytes of class 3 in each. */
  bytes: number[];
  near: number[];
  far: number[];
  keys: number[];
  tier: number[];
  census: number[];
  /** Bytes of pinned outcomes released in each second, and bytes paid from the structure reserve in each. */
  pinned: number[];
  reserve: number[];
  /** Released `islandOp` messages in the order they left, each with the time it left, s. */
  ops: { atS: number; op: IslandOpMessage }[];
  /** The first time at which the gateway's driver would close the socket as a slow consumer (driver.ts: what waits is over `sendQueueBytes`, or a record that nothing replaces is older than `sendQueueAge`); null = never. */
  closed: { atS: number; why: string } | null;
  maxWaitingBytes: number;
  /** The longest a record that nothing replaces has waited, and the longest a latest-wins stream was kept waiting, s. */
  maxAgeS: number;
  maxStaleS: number;
  /** When the burst allowance of the window ran out, s (null: it never did). */
  burstEndS: number | null;
  /** Bytes of class 3 offered (the relevant set and the pads), in all. */
  censusOffered: number;
  budget: DownstreamBudget;
}

/**
 * Drive a gateway session at 60 Hz for `seconds`, with the near-tier message, the relevant set, the pads and
 * the input acks alongside: `each(k, gw)` pushes the island's messages of step `k`.
 */
function run(seconds: number, opts: BudgetOptions, each: (k: number, gw: TestGateway) => void): Tally {
  const zeros = () => new Array<number>(seconds).fill(0);
  let second = 0;
  const t: Tally = { bytes: zeros(), near: zeros(), far: zeros(), keys: zeros(), tier: zeros(), census: zeros(), pinned: zeros(), reserve: zeros(), ops: [], closed: null, maxWaitingBytes: 0, maxAgeS: 0, maxStaleS: 0, burstEndS: null, censusOffered: 0, budget: null as unknown as DownstreamBudget };
  const gw = new TestGateway(opts, (sent) => {
    t.bytes[second]! += sent.record.length;
    if (sent.key === NEAR_KEY) t.near[second]!++;
    else if (sent.key === FAR_KEY) t.far[second]!++;
    else if (sent.type === 'near') t.tier[second]!++;
    else if (sent.type === 'islandKey') t.keys[second]!++;
    else if (sent.type === 'islandOp') t.ops.push({ atS: sent.atMs / 1000, op: decodeFrame(assembleFrame([sent.record]), { source: 'server' }).messages[0] as IslandOpMessage });
    if (budgetClassOf({ type: sent.type } as ServerMessage) === 3) t.census[second]! += sent.record.length;
  });
  const b = gw.session.budget;
  t.budget = b;
  const bg = background();
  const sizes = new HandleTableOut();
  let pinnedBefore = 0;
  let reserveBefore = 0;
  const class3 = (m: ServerMessage): ServerMessage => {
    // What the record will weigh (its strings as handles after the first sight).
    t.censusOffered += encodeMessage(m, sizes).length;
    sizes.takePending();
    return m;
  };
  for (let k = 0; k < seconds * 60; k++) {
    const now = (k * 1000) / 60;
    second = Math.floor(k / 60);
    gw.at(now);
    each(k, gw);
    if (k % 6 === 0) gw.push(bg.near(k));
    if (k % 60 === 0) {
      gw.push(class3(bg.relevant(k / 60)));
      gw.push(class3(bg.pads()));
      gw.push(bg.ack(k / 60));
    }
    t.pinned[second]! += b.stats.pinnedBytes - pinnedBefore;
    t.reserve[second]! += b.stats.structureReserveBytes - reserveBefore;
    pinnedBefore = b.stats.pinnedBytes;
    reserveBefore = b.stats.structureReserveBytes;
    const waiting = b.waitingBytes();
    const age = b.oldestWaitMs(now) / 1000;
    t.maxWaitingBytes = Math.max(t.maxWaitingBytes, waiting);
    t.maxAgeS = Math.max(t.maxAgeS, age);
    t.maxStaleS = Math.max(t.maxStaleS, b.oldestLatestWaitMs(now) / 1000);
    if (t.burstEndS === null && b.burstLeft(now) <= 0) t.burstEndS = now / 1000;
    if (t.closed === null && waiting > limits.sendQueueBytes) t.closed = { atS: now / 1000, why: `${(waiting / 1000).toFixed(0)} kB wait (cap ${(limits.sendQueueBytes / 1024).toFixed(0)} KiB)` };
    if (t.closed === null && age > limits.sendQueueAge) t.closed = { atS: now / 1000, why: `a record has waited ${limits.sendQueueAge} s` };
  }
  return t;
}

/** Push the island's messages of a step: the pilot's own vessel is slot 0. */
function pushIsland(gw: TestGateway, isl: ReturnType<Scenario['island']>): void {
  if (isl.key) {
    gw.session.setOwnSlot(0);
    gw.push(isl.key);
  }
  gw.push(isl.delta);
}

const mean = (xs: readonly number[], from = 0, to = xs.length): number => xs.slice(from, to).reduce((s, x) => s + x, 0) / Math.max(1, Math.min(to, xs.length) - from);
const least = (xs: readonly number[], from = 0, to = xs.length): number => Math.min(...xs.slice(from, to));
/** The largest mean over `span` consecutive seconds from `from` on. */
function worstWindow(xs: readonly number[], span: number, from = 0): number {
  let worst = 0;
  for (let i = from; i + span <= xs.length; i++) worst = Math.max(worst, mean(xs, i, i + span));
  return worst;
}
const kB = (bytesPerSecond: number, digits = 2): string => (bytesPerSecond / 1000).toFixed(digits);

/** The budget of the rules with the burst allowance of its window already used (the burst minute is behind the pilot). */
const SPENT: BudgetOptions = { ...budgetOptionsOf(limits), burstSeconds: 0 };

// ------------------------------------------------------------------------------------- a real break-up

/** What a flown break-up offers, measured on its encodings. */
function describeFlight(steps: readonly Step[]) {
  const kinds = new Map<string, { n: number; bytes: number }>();
  const outcomesPerSecond = new Array<number>(Math.ceil(steps.length / 60)).fill(0);
  const opBytesPerSecond = new Array<number>(Math.ceil(steps.length / 60)).fill(0);
  let idBytes = 0;
  let ops = 0;
  let peakMembers = 0;
  let lastOpStep = 0;
  let keys = 0;
  let keyBytes = 0;
  let deltas = 0;
  let deltaBytes = 0;
  const outcomeSizes: number[] = [];
  steps.forEach((st, k) => {
    peakMembers = Math.max(peakMembers, st.members.length);
    if (st.key) {
      keys++;
      keyBytes += encodeMessage(st.key).length;
    }
    if (st.delta) {
      deltas++;
      deltaBytes += encodeMessage(st.delta).length;
    }
    for (const op of st.ops) {
      const n = encodeMessage(op).length;
      const kind = kinds.get(op.body.op) ?? { n: 0, bytes: 0 };
      kind.n++;
      kind.bytes += n;
      kinds.set(op.body.op, kind);
      idBytes += op.vesselId.length + 1;
      ops++;
      lastOpStep = k;
      opBytesPerSecond[Math.floor(k / 60)]! += n;
      if (op.body.op === 'outcome') {
        outcomesPerSecond[Math.floor(k / 60)]!++;
        outcomeSizes.push(n);
      }
    }
  });
  return { kinds, ops, idBytes, peakMembers, lastOpS: lastOpStep / 60, outcomesPerSecond, opBytesPerSecond, keys, keyBytes, deltas, deltaBytes, outcomeSizes };
}

describe('the budget against real frames, per scenario', () => {
  it('the table at 7 kB/s: every scenario asks for more at its target rate; the burst allowance carries it, then the far members, the near-tier message and class 3 fall to their floors and the near members keep 10 Hz or more', () => {
    const rows: string[] = [];
    const SECONDS = 600;
    const BURST = limits.downstreamBurstSeconds;
    for (const make of SCENARIOS) {
      const sc = make();
      let deltaBytes = 0;
      let deltas = 0;
      let keyBytes = 0;
      const t = run(SECONDS, budgetOptionsOf(limits), (k, gw) => {
        const isl = sc.island(k);
        if (isl.key) keyBytes += encodeMessage(isl.key).length;
        deltaBytes += encodeMessage(isl.delta).length;
        deltas++;
        pushIsland(gw, isl);
      });
      const avgDelta = deltaBytes / deltas;
      const keyPerS = keyBytes / SECONDS;
      const alone = (hz: number) => avgDelta * hz + keyPerS;
      const s = t.budget.stats;
      // The allowance is 60 s of refill at the burst rate; it is used only while records wait, so it lasts longer than a minute of wall time.
      expect(t.burstEndS).not.toBeNull();
      const end = Math.ceil(t.burstEndS!) + 1;
      const sustained = mean(t.bytes, end, SECONDS);
      const worst10 = worstWindow(t.bytes, 10, end);
      const nearHz = mean(t.near, end, SECONDS);
      const nearWorst = least(t.near, end, SECONDS);
      const farHz = mean(t.far, end, SECONDS);
      const tierHz = mean(t.tier, end, SECONDS);
      const census = mean(t.census, end, SECONDS);
      const offered = t.censusOffered / SECONDS;
      rows.push(
        `${sc.name} (${sc.near} near, ${sc.far} far): delta ${avgDelta.toFixed(0)} B, key ${keyPerS.toFixed(0)} B/s; ASKED island alone ${kB(alone(30), 1)} kB/s at 30 Hz, ${kB(alone(60), 1)} kB/s at 60 Hz; ` +
          `while the burst allowance lasts (${end - 1} s) ${kB(mean(t.bytes, 0, end - 1), 1)} kB/s, near ${mean(t.near, 0, end - 1).toFixed(1)} Hz${sc.far ? `, far ${mean(t.far, 0, end - 1).toFixed(1)} Hz` : ''}, near-tier message ${mean(t.tier, 0, end - 1).toFixed(1)} Hz; ` +
          `SUSTAINED ${kB(sustained)} kB/s (worst 10 s ${kB(worst10)}): NEAR ${nearHz.toFixed(1)} Hz (worst second ${nearWorst})${sc.far ? `, FAR ${farHz.toFixed(1)} Hz` : ''}, near-tier message ${tierHz.toFixed(1)} Hz of 10 offered, class 3 ${census.toFixed(0)} of ${offered.toFixed(0)} B/s offered; ` +
          `mean of the 600 s with its one burst allowance ${kB(mean(t.bytes))} kB/s; longest wait of a reliable record ${t.maxAgeS.toFixed(2)} s, most waiting ${t.maxWaitingBytes} B, closed: ${t.closed ? t.closed.why : 'never'}`,
      );
      // Every scenario asks for more than the sustained rate at its target rate.
      expect(alone(30)).toBeGreaterThan(RATE);
      // After the allowance what is delivered holds the sustained rate (a full bucket may carry over).
      expect(sustained).toBeLessThanOrEqual(RATE * (1 + 2 / (SECONDS - end)));
      expect(worst10).toBeLessThanOrEqual(RATE * 1.1);
      expect(s.burstSeconds).toBeLessThanOrEqual(BURST + 1);
      expect(mean(t.bytes)).toBeLessThanOrEqual((RATE * (SECONDS - BURST) + limits.downstreamBurstBytesPerSecond * BURST) / SECONDS + 110);
      // THE FLOOR: the near members' deltas never under 10 Hz, in the mean and in every single second.
      expect(nearHz).toBeGreaterThanOrEqual(FLOOR - 0.05);
      expect(nearWorst).toBeGreaterThanOrEqual(FLOOR - 1);
      // What gives way: the far members and the near-tier message, to their floor and no further; class 3 is whole.
      if (sc.far) expect(farHz).toBeGreaterThanOrEqual(limits.deltaFarRateFloor - 0.05);
      expect(tierHz).toBeGreaterThanOrEqual(limits.deltaFarRateFloor - 0.05);
      expect(census).toBeGreaterThanOrEqual(offered * 0.98);
      expect(t.closed).toBeNull();
    }
    console.log(rows.join('\n'));
  });

  it('the capacity limit: the largest island whose near members keep 10 Hz at 7 kB/s with every floor held', () => {
    const blob = new Uint8Array(3000).map((_, i) => (i * 31) & 0xff);
    const outcomeRate = limits.outcomeFloorShare * RATE;
    /**
     * Whether the budget, its burst spent, carries `near` near and `far` far members with every floor held;
     * `breaking`: while one member breaks (an outcome of 3 kB at every control tick), the outcomes at their share too.
     */
    const carried = (near: number, far: number, motion: Motion, steering: readonly number[], breaking = false) => {
      const sc = freeFlight('', near, far, motion, steering);
      const SECONDS = 100;
      const FROM = 30;
      const t = run(SECONDS, SPENT, (k, gw) => {
        pushIsland(gw, sc.island(k));
        // (POSITIONS, latest-wins: a member's outcome at every control tick says where it is - request server-persistence-25.)
        if (breaking && k % 2 === 0) gw.push({ type: 'islandOp', island: ISLAND, epoch: 1, tick: 1_000_000 + 2 * k, seq: k + 1, vesselId: SCENE_CRAFT, body: { op: 'outcome', slot: 0, outcomes: [], whole: true, member: blobOf(blob) }, checksum: null });
      });
      const outcomes = t.ops.filter((o) => o.atS >= FROM).reduce((n, o) => n + encodeMessage(o.op).length, 0) / (SECONDS - FROM);
      const nearHz = mean(t.near, FROM);
      const farHz = far ? mean(t.far, FROM) : limits.deltaFarRateFloor;
      const tierHz = mean(t.tier, FROM);
      const census = mean(t.census, FROM) / (t.censusOffered / SECONDS);
      const nearHeld = nearHz >= FLOOR - 0.05 && least(t.near, FROM) >= FLOOR - 1 && t.closed === null;
      return { nearHz, farHz, tierHz, census, outcomes, nearHeld, held: nearHeld && farHz >= limits.deltaFarRateFloor - 0.05 && tierHz >= limits.deltaFarRateFloor - 0.05 && census >= 0.98 && (!breaking || outcomes >= 0.95 * outcomeRate) };
    };
    /** The largest n in [1, 64] for which `ok(n)` holds (it holds up to a limit and not beyond). */
    const largest = (ok: (n: number) => boolean): number => {
      let lo = 0;
      let hi = 65;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (ok(mid)) lo = mid;
        else hi = mid;
      }
      return lo;
    };
    const lines: string[] = [];
    for (const [name, motion, steering] of [
      ['docking, two steering', 'docking', [2, 7]],
      ['at 3 g, all steering', 'ascent', Array.from({ length: 64 }, (_, i) => i)],
    ] as const) {
      const allNear = largest((n) => carried(n, 0, motion, steering).held);
      const at = carried(allNear, 0, motion, steering);
      const beyond = carried(allNear + 1, 0, motion, steering);
      const nearOnly = largest((n) => carried(n, 0, motion, steering).nearHeld);
      const withTen = allNear >= 10 ? largest((f) => carried(10, f, motion, steering).held) : 0;
      const withSix = largest((f) => carried(6, f, motion, steering).held);
      const six = carried(6, withSix, motion, steering);
      const whileBreaking = largest((n) => carried(n, 0, motion, steering, true).held);
      const ten = carried(10, 0, motion, steering, true);
      lines.push(
        `${name}: ${allNear} near members with every floor held (near ${at.nearHz.toFixed(1)} Hz, near-tier message ${at.tierHz.toFixed(1)} Hz); with one more the near-tier message falls to ${beyond.tierHz.toFixed(1)} Hz (near ${beyond.nearHz.toFixed(1)} Hz); ` +
          `the near members alone keep 10 Hz up to ${nearOnly} (every other floor shed); 10 near carry ${withTen} far, 6 near carry ${withSix} far (far ${six.farHz.toFixed(1)} Hz, near ${six.nearHz.toFixed(1)} Hz); ` +
          `WHILE A MEMBER BREAKS, with the outcomes at their share (${outcomeRate} B/s) as well: ${whileBreaking} near members; ten near members leave the outcomes ${ten.outcomes.toFixed(0)} B/s (near ${ten.nearHz.toFixed(1)} Hz)`,
      );
      // The documented scenarios (ten near members) are inside the limit, with room.
      expect(allNear).toBeGreaterThanOrEqual(10);
      expect(nearOnly).toBeGreaterThanOrEqual(allNear);
      // A far member costs less than a near one: six near members carry more far ones than the four the all-near limit leaves.
      expect(withSix).toBeGreaterThan(allNear - 6);
    }
    // What a member costs at the floors, from the encodings: its share of a key a second and of the deltas.
    const cost = (motion: Motion, steering: readonly number[]) => {
      const sc = freeFlight('', 10, 0, motion, steering);
      let key = 0;
      let delta = 0;
      let n = 0;
      for (let k = 0; k < 600; k++) {
        const isl = sc.island(k);
        if (isl.key) key += encodeMessage(isl.key).length;
        delta += encodeMessage(isl.delta).length;
        n++;
      }
      const perDelta = delta / n / 10;
      const perKey = key / 10 / 10;
      return `a member costs ${perKey.toFixed(0)} B/s of keys and ${perDelta.toFixed(1)} B a delta: ${(perKey + FLOOR * perDelta).toFixed(0)} B/s NEAR at ${FLOOR} Hz, ${(perKey + limits.deltaFarRateFloor * perDelta).toFixed(0)} B/s FAR at ${limits.deltaFarRateFloor} Hz (${(perKey + 1 * perDelta).toFixed(0)} at 1 Hz, ${(perKey + 5 * perDelta).toFixed(0)} at 5 Hz)`;
    };
    lines.push(`docking: ${cost('docking', [2, 7])}`, `at 3 g: ${cost('ascent', ALL_TEN)}`);
    console.log(lines.join('\n'));
  }, 600_000);

  describe('a break-up: the operations of a real one, and the most the island may journal', () => {
    let stack: Step[];
    let capsule: Step[];
    const FLOWN = 40;
    beforeAll(async () => {
      const s = setup(await loadLibrary());
      stack = stepsOnWire(flyBreakup(s, 4, 3, FLOWN, ISLAND).steps);
      capsule = stepsOnWire(flyBreakup(s, 7, 3, FLOWN, ISLAND).steps);
    }, 600_000);

    /**
     * Replay a flown break-up through a gateway session, then let it drain for a minute. The pilot's own vessel is
     * the craft that breaks. `warm`: seconds of ten docking vessels before it, which spend the ORDINARY burst
     * allowance (the structure reserve stays), so the break-up comes to a client whose burst minute is behind it.
     */
    const replay = (steps: readonly Step[], opts: BudgetOptions, offered: Map<number, number>, warm = 0): Tally => {
      const before = freeFlight('', 10, 0, 'docking', [2, 7]);
      let ordinaryLeft = 0;
      const t = run(warm + steps.length / 60 + 60, opts, (k, gw) => {
        if (k < warm * 60) {
          pushIsland(gw, before.island(k));
          return;
        }
        if (warm > 0 && k === warm * 60) ordinaryLeft = gw.session.budget.burstLeft(gw.now);
        const st = steps[k - warm * 60];
        if (!st) return;
        for (const op of st.ops) {
          offered.set(op.seq, gw.now / 1000);
          gw.push(op);
        }
        if (st.key) {
          const own = st.members.indexOf(SCENE_CRAFT);
          gw.session.setOwnSlot(own < 0 ? null : own);
          gw.push(st.key);
        }
        if (st.delta) gw.push(st.delta);
      });
      if (warm > 0) expect(ordinaryLeft).toBeLessThanOrEqual(0);
      return t;
    };

    it('what a real break-up costs: every operation with its vessel id, measured', () => {
      const lines: string[] = [];
      for (const [name, steps] of [
        ['the 42-part stack', stack],
        ['the capsule', capsule],
      ] as const) {
        const d = describeFlight(steps);
        const kinds = [...d.kinds].map(([k, v]) => `${v.n} ${k} (${(v.bytes / v.n).toFixed(0)} B each)`).join(', ');
        const sizes = d.outcomeSizes.slice().sort((a, b) => a - b);
        const opBytes = [...d.kinds.values()].reduce((n, v) => n + v.bytes, 0);
        lines.push(
          `${name}: ${d.ops} operations in ${d.lastOpS.toFixed(1)} s, ${(opBytes / 1000).toFixed(1)} kB (${kinds}); the vessel ids are ${d.idBytes} B of it (${(d.idBytes / d.ops).toFixed(1)} B per operation, ${((100 * d.idBytes) / opBytes).toFixed(2)} %); outcomes ${sizes[0] ?? 0}-${sizes[sizes.length - 1] ?? 0} B, at most ${Math.max(...d.outcomesPerSecond)} in one second; the worst second ${kB(Math.max(...d.opBytesPerSecond), 1)} kB of operations; up to ${d.peakMembers} members; ${d.keys} keys (${(d.keyBytes / Math.max(1, d.keys)).toFixed(0)} B), ${d.deltas} deltas (${(d.deltaBytes / Math.max(1, d.deltas)).toFixed(0)} B)`,
        );
        expect(d.ops).toBeGreaterThan(0);
        // An id costs its characters and a length byte: 13 B for the craft, up to 40 B for a piece.
        expect(d.idBytes / d.ops).toBeGreaterThanOrEqual(8);
        expect(d.idBytes / d.ops).toBeLessThanOrEqual(40);
      }
      console.log(lines.join('\n'));
    });

    it('through the gateway, with the burst allowance and with the ORDINARY burst spent: every operation that is no outcome at once and in order, an outcome before the operation that names its member, the pinned outcomes paid from the structure reserve, and the near members at 10 Hz or more in every second', () => {
      const lines: string[] = [];
      const WARM = 300;
      const reserve = limits.downstreamBurstStructureShare * limits.downstreamBurstSeconds * (limits.downstreamBurstBytesPerSecond - RATE);
      const NO_RESERVE: BudgetOptions = { ...budgetOptionsOf(limits), burstStructureShare: 0 };
      for (const [name, steps] of [
        ['the 42-part stack', stack],
        ['the capsule', capsule],
      ] as const) {
        const d = describeFlight(steps);
        const all = steps.flatMap((st) => st.ops);
        const structural = all.filter((op) => op.body.op !== 'outcome');
        const outcomesOffered = all.length - structural.length;
        const during = Math.ceil(d.lastOpS) + 1;
        for (const [when, opts, warm] of [
          ['with the burst allowance', budgetOptionsOf(limits), 0],
          ['the ordinary burst spent, the structure reserve there', budgetOptionsOf(limits), WARM],
          ['the ordinary burst spent and NO reserve (the state before the reserve)', NO_RESERVE, WARM],
        ] as const) {
          const offered = new Map<number, number>();
          const t = replay(steps, opts, offered, warm);
          const span = (xs: readonly number[]): number[] => xs.slice(warm, warm + during);
          const near = span(t.near);
          const keys = span(t.keys);
          const pinned = span(t.pinned);
          const drawn = span(t.reserve).reduce((n, x) => n + x, 0);
          const got = t.ops.map((o) => o.op);
          const outcomes = got.filter((op) => op.body.op === 'outcome');
          const wait = (pick: (op: IslandOpMessage) => boolean): number => Math.max(0, ...t.ops.filter((o) => pick(o.op)).map((o) => o.atS - offered.get(o.op.seq)!));
          // While the craft breaks its pieces fly apart: who is near and who is far changes with every key.
          lines.push(
            `${name}, ${when}: ${outcomes.length} of ${outcomesOffered} outcomes (${t.budget.stats.pinned} of them pinned before an operation that names their member, ${outcomesOffered - outcomes.length} replaced) and ${got.length - outcomes.length} of ${structural.length} other operations delivered; ` +
              `an operation that is no outcome waited at most ${wait((op) => op.body.op !== 'outcome').toFixed(2)} s, an outcome at most ${wait((op) => op.body.op === 'outcome').toFixed(2)} s after it was journaled; ` +
              `NEAR deltas ${mean(near).toFixed(1)} Hz, worst second ${Math.min(...near)} (with the keys of that second ${Math.min(...near.map((n, i) => n + keys[i]!))} pose updates at the fewest), FAR ${mean(span(t.far)).toFixed(1)} Hz; ` +
              `pinned outcomes ${kB(pinned.reduce((n, x) => n + x, 0), 1)} kB in all, ${kB(worstWindow(pinned, 5) * 5, 1)} kB in the worst five seconds, ${kB(Math.max(...pinned), 1)} kB in the worst second; drawn from the reserve ${kB(drawn, 1)} of ${kB(opts === NO_RESERVE ? 0 : reserve, 1)} kB; ` +
              `delivered ${kB(mean(span(t.bytes)), 1)} kB/s over the ${during} s of the break-up (worst second ${kB(Math.max(...span(t.bytes)), 1)}); most waiting ${(t.maxWaitingBytes / 1000).toFixed(1)} kB; socket closed: ${t.closed ? `at +${t.closed.atS.toFixed(1)} s (${t.closed.why})` : 'never'}`,
          );
          // No operation other than an outcome is ever dropped, and they leave in their order.
          expect(got.filter((op) => op.body.op !== 'outcome').map((op) => op.seq)).toEqual(structural.map((op) => op.seq));
          // (a) An outcome never arrives after a later operation that names its member; and of every member the LAST outcome arrives.
          got.forEach((op, i) => {
            if (op.body.op !== 'outcome') return;
            for (const later of got.slice(0, i)) if (later.seq > op.seq && (later.vesselId === op.vesselId || (later.body.op === 'split' && later.body.newVesselIds.includes(op.vesselId)))) throw new Error(`${name}: outcome #${op.seq} of ${op.vesselId} arrived after ${later.body.op} #${later.seq}`);
          });
          const last = new Map<string, number>();
          for (const op of all) if (op.body.op === 'outcome') last.set(op.vesselId, op.seq);
          const arrived = new Set(outcomes.map((op) => op.seq));
          for (const [id, seq] of last) expect(arrived.has(seq), `the last outcome of ${id}`).toBe(true);
          expect(t.closed).toBeNull();
          if (opts === NO_RESERVE) continue;
          // THE FLOOR, with the reserve of the rules: 10 near deltas or more in EVERY second of the break-up, the
          // burst spent or not; the operations that are no outcome at once.
          expect(Math.min(...near)).toBeGreaterThanOrEqual(FLOOR);
          expect(wait((op) => op.body.op !== 'outcome')).toBeLessThanOrEqual(0.05);
          // What the break-up's OPERATIONS, PINNED OUTCOMES AND RECORDS draw is within the reserve. The outcomes that wait
          // their turn draw its upper half and no more (the lead's decision of 2026-12-03: the reserve covers contact
          // outcomes; src/net/session/budget.ts, level 1b). (Until request server-persistence-25's records the operations
          // and pinned outcomes of this break-up drew within half of it, 27.0 kB; its outcomes that name a break are
          // RECORDS now, paid as operations are, and that class draws 27.5 kB: within the reserve, past its half.)
          expect(t.budget.stats.outcomeReserveBytes).toBeLessThanOrEqual(reserve / 2);
          expect(drawn - t.budget.stats.outcomeReserveBytes).toBeLessThanOrEqual(reserve);
          lines.push(`    the reserve: operations, pinned outcomes and records ${kB(drawn - t.budget.stats.outcomeReserveBytes, 1)} kB, waiting outcomes ${kB(t.budget.stats.outcomeReserveBytes, 1)} kB, of ${kB(reserve, 1)} kB; records ${t.budget.stats.records} (forced ${t.budget.stats.recordsForced})`);
          // Past the burst the budget holds: the sustained rate, what was drawn of the reserve AND WHAT THE STRUCTURAL
          // LOAN LENT (budget.ts: the inelastic records of a break-up that neither the bucket nor the reserve pays
          // leave at their offer; the loan is bounded by the rules' cap), no more; and the loan is repaid when the
          // run ends, a minute after the break-up.
          lines.push(`    the structural loan: ${kB(t.budget.stats.loanBytes, 1)} kB lent in all, ${kB(t.budget.stats.loanPeakBytes, 1)} kB at its deepest (the cap ${kB(limits.downstreamStructureBorrow * RATE, 1)} kB), ${t.budget.stats.capHeld} records held for the cap; ${kB(t.budget.loan, 1)} kB open at the end`);
          expect(t.budget.stats.loanPeakBytes).toBeLessThanOrEqual(limits.downstreamStructureBorrow * RATE);
          expect(t.budget.loan).toBe(0);
          if (warm > 0) expect(worstWindow(t.bytes, 10, warm) * 10).toBeLessThanOrEqual(RATE * 10 * 1.1 + drawn + t.budget.stats.loanPeakBytes);
        }
      }
      console.log(lines.join('\n'));
    });

    it('the most the island may journal, one outcome per member per control tick for a minute - EACH A POSITION, latest-wins (request server-persistence-25: a record, what ends or changes what a member is, comes a handful of times a member and is never replaced): the near members keep 10 Hz, every member has its turn, and the final outcome arrives within the stated time (lead decision 1 (b), (c))', () => {
      // (The flights' largest outcome as a POSITION: its kinds dropped. Until the lead's decision of 2026-12-15 every whole
      // outcome was latest-wins, and these samples kept the kinds they were journaled with.)
      const largestOf = (steps: readonly Step[]): IslandOpMessage => {
        const op = steps.flatMap((st) => st.ops).filter((o) => o.body.op === 'outcome').reduce((a, b) => (encodeMessage(b).length > encodeMessage(a).length ? b : a));
        return op.body.op === 'outcome' ? { ...op, body: { ...op.body, outcomes: [] } } : op;
      };
      // The stack while it is whole journals no outcome in these flights; its member is 7,656 B in the island's own
      // measurement (490 kB for 64 of them), carried here as that many opaque bytes.
      const big = largestOf(stack);
      // (A WHOLE member: its first byte is never 0, which is the state form's mark, `isStateOutcome`. Until builder 9
      // this blob began with 0 and was carried as a state form since the sender's rule for that form: never replaced,
      // let go by the backlog rule, its "final outcome" delivered by the luck of the timing.)
      const whole: IslandOpMessage = { ...big, body: { op: 'outcome', slot: 0, outcomes: ['touchdown'], whole: true, member: blobOf(new Uint8Array(7656).map((_, i) => (1 + i * 31) & 0xff)) } };
      const lines: string[] = [];
      const SECONDS = 60;
      // (Beside ten vessels at 3 g the frames leave about 800 B a second: a loan filled to its cap is repaid in under a minute.)
      const AFTER = 65;
      const outcomeRate = limits.outcomeFloorShare * RATE;
      for (const [name, sample, members, island] of [
        ['the largest piece of the capsule', largestOf(capsule), 1, 0],
        ['the largest piece of the stack', big, 1, 0],
        ['eight pieces of the stack', big, 8, 0],
        ['the stack of 42 parts whole', whole, 1, 0],
        ['the largest piece of the stack, beside ten vessels at 3 g', big, 1, 1],
      ] as const) {
        const one = encodeMessage(sample).length;
        lines.push(`${name}: one outcome ${one} B, ${members * 30} a second = ${kB(one * members * 30, 1)} kB/s of operations (${((one * members * 30) / RATE).toFixed(0)} times the sustained budget)`);
        for (const [when, opts] of [
          ['with the burst allowance', budgetOptionsOf(limits)],
          ['after the burst minute', SPENT],
        ] as const) {
          // The island around it: the ten docking vessels, or the ten at 3 g (a key a second, deltas offered at 60 Hz).
          const around = SCENARIOS[island]!();
          const offered = new Map<number, number>();
          const t = run(SECONDS + AFTER, opts, (k, gw) => {
            pushIsland(gw, around.island(k));
            // A control tick is every second 60 Hz step.
            if (k >= SECONDS * 60 || k % 2 !== 0) return;
            for (let m = 0; m < members; m++) {
              const op: IslandOpMessage = { ...sample, tick: sample.tick + 2 * k, seq: k * members + m + 1, vesselId: members === 1 ? sample.vesselId : `${sample.vesselId}~${m}` };
              offered.set(op.seq, gw.now / 1000);
              gw.push(op);
            }
          });
          // Each member's turns, and when its FINAL outcome (the last one journaled) left.
          const turns = new Map<string, number>();
          for (const o of t.ops) turns.set(o.op.vesselId, (turns.get(o.op.vesselId) ?? 0) + 1);
          const finals = Array.from({ length: members }, (_, m) => (SECONDS * 60 - 2) * members + m + 1);
          const finalDelay = finals.map((seq) => {
            const sent = t.ops.find((o) => o.op.seq === seq);
            expect(sent, `the final outcome #${seq} (${name}, ${when}: ${t.ops.length} outcomes delivered, the socket ${t.closed === null ? 'open' : `closed: ${JSON.stringify(t.closed)}`})`).toBeDefined();
            return sent!.atS - offered.get(seq)!;
          });
          const counts = [...turns.values()];
          const age = Math.max(...t.ops.map((o) => o.atS - offered.get(o.op.seq)!));
          // (c) The stated time: the bytes of the final outcomes over the outcomes' floor rate, and half a second.
          const stated = (members * one) / outcomeRate + 0.5;
          lines.push(
            `  ${when}: ${t.ops.length} of ${members * 30 * SECONDS} outcomes delivered, ${(mean(counts) / SECONDS).toFixed(2)} a second per member (the members' turns: ${Math.min(...counts)} to ${Math.max(...counts)}); NEAR deltas ${mean(t.near, 0, SECONDS).toFixed(1)} Hz (worst second ${least(t.near, 0, SECONDS)}), near-tier message ${mean(t.tier, 0, SECONDS).toFixed(1)} Hz, class 3 ${mean(t.census, 0, SECONDS).toFixed(0)} B/s; ${kB(mean(t.bytes, 0, SECONDS), 1)} kB/s delivered; ` +
              `a delivered outcome was at most ${age.toFixed(1)} s old; THE FINAL OUTCOME ${Math.max(...finalDelay).toFixed(1)} s after the break-up ended (stated: ${stated.toFixed(1)} s); most waiting ${(t.maxWaitingBytes / 1000).toFixed(1)} kB, a reliable record at most ${t.maxAgeS.toFixed(1)} s; closed: ${t.closed ? `at +${t.closed.atS.toFixed(1)} s (${t.closed.why})` : 'never'}`,
          );
          // The floor of the near members holds through it, the socket stays open, at most one outcome per member waits.
          expect(mean(t.near, 0, SECONDS)).toBeGreaterThanOrEqual(FLOOR - 0.05);
          expect(least(t.near, 0, SECONDS)).toBeGreaterThanOrEqual(FLOOR - 1);
          expect(t.closed).toBeNull();
          expect(t.maxWaitingBytes).toBeLessThan(members * one + 8192);
          // (b) Every member has its turn: none is sent to the back by its own newer outcomes.
          expect(counts.length).toBe(members);
          expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
          // (c) The final outcome of every member within the stated time, where the island leaves the outcomes their share.
          if (island === 0) expect(Math.max(...finalDelay)).toBeLessThanOrEqual(stated);
          // THE SUSTAINED LINE, with the structural loan in it ONCE: the worst ten seconds are the sustained rate and
          // what the loan lent (the grind's first outcomes leave at their offer, up to the cap less the own craft's
          // second, and the outcomes take every byte the frames repay for as long as the grind lasts); the whole
          // minute is the sustained rate and that same loan, once; and the loan is repaid within AFTER seconds of its end.
          lines.push(`    the structural loan: ${kB(t.budget.stats.loanPeakBytes, 1)} kB at its deepest, ${t.budget.stats.capHeld} outcomes held for the cap, ${kB(t.budget.loan, 1)} kB open ${AFTER} s after the grind; the worst ten seconds ${kB(worstWindow(t.bytes, 10), 2)} kB/s, the minute ${kB(mean(t.bytes, 0, SECONDS), 2)} kB/s`);
          expect(t.budget.stats.loanPeakBytes).toBeLessThanOrEqual(limits.downstreamStructureBorrow * RATE);
          expect(t.budget.loan).toBe(0);
          if (opts === SPENT) {
            expect(worstWindow(t.bytes, 10)).toBeLessThanOrEqual(RATE * 1.2 + t.budget.stats.loanPeakBytes / 10);
            expect(mean(t.bytes, 0, SECONDS)).toBeLessThanOrEqual(RATE * 1.05 + t.budget.stats.loanPeakBytes / SECONDS);
          }
        }
      }
      console.log(lines.join('\n'));
    });
  });

  it('THE STRUCTURAL LOAN IS REPAID BY THE FRAMES (the lead\'s rule of 2026-12-03): a blast of 15 kB of state forms and events beside ten vessels, the burst and the reserve spent: every record of it leaves in the control tick of its offer, the near members keep their floor in every second, and a minute of that flight is sent what the same minute without the blast is sent', () => {
    const SECONDS = 100;
    const AT = 30;
    const lines: string[] = [];
    const stateForm = (k: number): IslandOpMessage => ({ type: 'islandOp', island: 1, epoch: 0, tick: 100_000 + 4 * Math.floor(k / 10), seq: k + 1, vesselId: `wreck~piece-${k % 10}`, body: { op: 'outcome', slot: 1 + (k % 9), outcomes: [], whole: false, member: blobOf(new Uint8Array(230).map((_, i) => (i === 0 ? 0 : i === 1 ? 1 : (k + i) & 0xff))) }, checksum: null });
    const event = (k: number): ServerMessage => ({ type: 'commandResult', cmdId: 1000 + k, ok: false, appliedTick: null, reason: 'a part of the wreck was destroyed by collision: an event of the blast, as long as one is', alternative: null });
    for (const scenario of [0, 1]) {
      const fly = (blast: boolean): Tally => {
        const around = SCENARIOS[scenario]!();
        return run(SECONDS, SPENT, (k, gw) => {
          pushIsland(gw, around.island(k));
          if (!blast || k < AT * 60 || k >= AT * 60 + 12 || k % 2 !== 0) return;
          // Six control ticks of the blast: ten events and nine state forms at each.
          const tick = (k - AT * 60) / 2;
          for (let i = 0; i < 10; i++) gw.push(event(tick * 10 + i));
          for (let i = 0; i < 9; i++) gw.push(stateForm(tick * 10 + i));
        });
      };
      const quiet = fly(false);
      const t = fly(true);
      const s = t.budget.stats;
      const blastBytes = t.bytes.slice(AT, AT + 60).reduce((n, x) => n + x, 0) - quiet.bytes.slice(AT, AT + 60).reduce((n, x) => n + x, 0);
      // How long the loan stood open: the seconds from the blast in which the near members ran under the quiet flight's rate.
      const thin = t.near.slice(AT, AT + 60).filter((n, i) => n < quiet.near[AT + i]!).length;
      const lastOp = Math.max(...t.ops.map((o) => o.atS));
      lines.push(
        `${scenario === 0 ? 'ten docking vessels' : 'ten vessels at 3 g'}, the burst spent, no reserve: the blast ${t.ops.length} state forms and 60 events in six control ticks; the last of them left ${(lastOp - AT).toFixed(3)} s after the blast began; THE LOAN ${kB(s.loanPeakBytes, 1)} kB at its deepest of ${kB(limits.downstreamStructureBorrow * RATE, 1)} kB, ${s.capHeld} records held for the cap, ${kB(t.budget.loan, 1)} kB open at the end; ` +
          `NEAR deltas before the blast ${mean(t.near, AT - 10, AT).toFixed(1)} Hz, in its second ${t.near[AT]}, the fewest in any second after it ${least(t.near, AT, AT + 60)} (the quiet flight ${least(quiet.near, AT, AT + 60)}), ${thin} seconds under the quiet flight's rate; ` +
          `THE MINUTE FROM THE BLAST: ${kB(mean(t.bytes, AT, AT + 60), 2)} kB/s with it, ${kB(mean(quiet.bytes, AT, AT + 60), 2)} kB/s without (${blastBytes >= 0 ? '+' : ''}${blastBytes} B in the minute); the worst second ${kB(Math.max(...t.bytes.slice(AT, AT + 60)), 1)} kB, the worst ten seconds ${kB(worstWindow(t.bytes, 10, AT), 2)} kB/s`,
      );
      // EVERY RECORD OF THE BLAST IN THE CONTROL TICK OF ITS OFFER (the state forms wait for the flush of what follows them: a step of the island).
      expect(t.ops).toHaveLength(54);
      expect(lastOp - AT).toBeLessThanOrEqual(0.2 + 2 / 60);
      expect(s.capHeld).toBe(0);
      expect(s.loanPeakBytes).toBeGreaterThan(0);
      expect(s.loanPeakBytes).toBeLessThanOrEqual(limits.downstreamStructureBorrow * RATE);
      // THE FRAMES REPAID IT: the loan is closed, the near members never fell under their floor, and they are back at the quiet flight's rate.
      expect(t.budget.loan).toBe(0);
      expect(least(t.near, AT, AT + 60)).toBeGreaterThanOrEqual(Math.min(FLOOR, least(quiet.near, AT, AT + 60)));
      expect(mean(t.near, AT + 50, AT + 60)).toBeGreaterThanOrEqual(mean(quiet.near, AT + 50, AT + 60) - 0.5);
      // THE BYTES OF A SESSION OVER A LONG SPAN DO NOT RISE: the minute with the blast is sent no more than the
      // minute without it and one second of the budget (where the bucket stood); the worst ten seconds hold the loan once.
      expect(blastBytes).toBeLessThanOrEqual(RATE);
      expect(worstWindow(t.bytes, 10, AT) * 10).toBeLessThanOrEqual(RATE * 10 * 1.1 + s.loanPeakBytes);
    }
    console.log(lines.join('\n'));
  });

  it('finding 13: the ten-vessel delta with all ten steering, and a census entry on first sight', () => {
    const all = freeFlight('ten vessels at 3 g, all steering', 10, 0, 'ascent', ALL_TEN);
    let n = 0;
    let bytes = 0;
    for (let k = 1; k < 600; k++) {
      const isl = all.island(k);
      if (k % 60 === 0) continue;
      bytes += encodeMessage(isl.delta).length;
      n++;
    }
    const table = new HandleTableOut();
    const entry: ServerMessage = { type: 'relevantDelta', seq: 2, baseSeq: 1, tick: 1_000_000, changed: [coastingEntry(3, 1_000_000)], removed: [], elements: [] };
    const empty: ServerMessage = { type: 'relevantDelta', seq: 2, baseSeq: 1, tick: 1_000_000, changed: [], removed: [], elements: [] };
    const rec = encodeMessage(entry, table);
    const handles = table.takePending();
    const first = rec.length - encodeMessage(empty).length + (handles ? encodeMessage(handles).length : 0);
    const again = encodeMessage(entry, table).length - encodeMessage(empty).length;
    console.log(`ten vessels, all steering: ${(bytes / n).toFixed(0)} B per delta; a census entry: ${first} B on first sight (with its handles), ${again} B after`);
    // At 3 g the residuals of a key-relative pose grow with the square of the time since the key; docking (the
    // brief's case) is measured in the next test against its own line.
    expect(bytes / n).toBeLessThan(440);
    expect(again).toBeLessThanOrEqual(90);
    expect(first).toBeLessThan(150);
  });

  it('the size lines after the review of 2026-11-17: ten docking vessels ALL steering within 360 B (each has the whole hand of its helm in it); 10,000 census objects', () => {
    // Worst of every 30 Hz send tick of a key interval, 20 seeds (the first delivery's method).
    let worst = 0;
    let sum = 0;
    let n = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const p0 = scenePoses(10, seed, 1000, 'docking');
      const key = keyOf(ISLAND, 1_000_000, p0, 'docking');
      for (let dt = 4; dt <= 120; dt += 4) {
        const b = encodeMessage(deltaOf(key, key.tick + dt, advance(p0, dt, 9 + seed, 'docking'), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])).length;
        worst = Math.max(worst, b);
        sum += b;
        n++;
      }
    }
    // The public census of one sphere: 10,000 coasting ships in one snapshot document (its own string table).
    const entries = Array.from({ length: 10_000 }, (_, i) => coastingEntry(i, 1_000_000_000));
    const doc = encodeDocument({ type: 'censusSnapshot', soi: 'earth', seq: 1, wallMs: 1_763_000_000_000, tick: 1_000_000_000, pollAfterS: 30, entries, unlisted: null });
    console.log(`ten docking vessels, all steering: worst ${worst} B, mean ${(sum / n).toFixed(1)} B; census of 10,000 objects: ${(doc.length / 1000).toFixed(0)} kB (${(doc.length / 10_000).toFixed(1)} B per object)`);
    expect(worst).toBeLessThanOrEqual(360);
    // ARCHITECTURE 14 plans 840 kB: met since names and callsigns left the documents (lead decision, 2026-11-17).
    expect(doc.length).toBeLessThanOrEqual(840_000);
  });

  it('ten vessels at 3 g, all steering: the acceleration term of the key against the same deltas without it', () => {
    const measure = (withAcc: boolean) => {
      let sum = 0;
      let worst = 0;
      let n = 0;
      let keyBytes = 0;
      for (let seed = 1; seed <= 20; seed++) {
        const p0 = scenePoses(10, seed, 1000, 'ascent');
        const k0 = keyOf(ISLAND, 1_000_000, p0, 'ascent');
        const key = withAcc ? k0 : { ...k0, vessels: k0.vessels.map((v) => ({ ...v, acc: null })) };
        keyBytes = encodeMessage(keyOnWire(key)).length;
        for (let dt = 4; dt <= 120; dt += 4) {
          const b = encodeMessage(deltaOf(key, key.tick + dt, advance(p0, dt, 9 + seed, 'ascent'), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])).length;
          sum += b;
          worst = Math.max(worst, b);
          n++;
        }
      }
      return { mean: sum / n, worst, key: keyBytes };
    };
    const a = measure(true);
    const b = measure(false);
    console.log(`3 g, all steering: with the term mean ${a.mean.toFixed(1)} B, worst ${a.worst} B, key ${a.key} B; without it mean ${b.mean.toFixed(1)} B, worst ${b.worst} B, key ${b.key} B`);
    expect(a.mean).toBeLessThan(b.mean - 40);
    // The term costs 12 B per thrusting vessel in the key, nothing for a coasting one.
    expect(a.key - b.key).toBe(12 * 10);
  });
});
