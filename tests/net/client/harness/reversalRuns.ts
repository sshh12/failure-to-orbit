/**
 * THE SEEDED RUNS OF THE ZERO-REVERSAL LINE (brief `netcode-client`, acceptance: "ZERO REVERSALS in 1,000
 * seeded runs of staging, overheating at the limit and a hard landing at crash tolerance, at every latency
 * profile including 200 ms stalls (assert on the event stream the view emits); a stalled stage command is
 * re-timed and counted as a correction, and the pieces never rejoin on screen").
 *
 * One seed is one flight of one bot: its kind is `seed mod 3`, its latency profile `floor(seed / 3) mod 6`, so
 * every 18 consecutive seeds fly every kind at every profile once; everything else of the flight (when the
 * pilot stages, how it steers, how much ablator the capsule has, how fast the lander falls) is drawn from a
 * generator seeded with it, and so is the injector (its jitter and its stalls).
 *
 *   staging   the scenario's stack from the pad: lift-off by staging, the first separation (a timed sequence:
 *             shutdown, retro motors, the decoupler two seconds later, the next engines three and a half) and
 *             the tower and fairing jettison, under thrust, with pitch inputs;
 *   overheat  the capsule alone at 70 km and orbital speed on a steep path, with a seeded rest of ablator and
 *             a pilot that tumbles it off its shield and stages its parachutes into the flow: parts reach
 *             their temperature limit, and on some seeds pass it;
 *   landing   the lander above the lunar ground, falling: it meets the ground at 4 to 11 m/s, about the crash
 *             tolerance of its legs; the pilot toggles the legs on the way down and on some seeds stages.
 *
 * WHAT A RUN ASSERTS ON (`RunResult`): the session's own count of reversals (a predicted event or a structural
 * command the server never confirmed); the view's event stream (each staging event once and as often as the
 * server told of it; every threshold outcome shown only at or after the server made it); the pieces drawn
 * (a vessel that vanished and came back, a vessel that gained parts: pieces that rejoined).
 */
import type { ControlInputs } from '@/core/contracts/controls';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import { DEFAULT_UNIVERSE_RULES, TICKS_PER_SECOND, type UniverseRules } from '@/core/contracts/net';
import { eventKey, type NetStats } from '@/client/net';
import { isStateOutcome } from '@/sim/island';
import { PROFILE_NAMES, profileOf, seeded, World, type Bot, type BotPilot, type ProfileName } from './world';

export const RUN_KINDS = ['staging', 'overheat', 'landing'] as const;
export type RunKind = (typeof RUN_KINDS)[number];

/** Events that are threshold outcomes: never shown before the server's. */
const THRESHOLD: ReadonlySet<SimEvent['type']> = new Set<SimEvent['type']>(['partDestroyed', 'explosion', 'jointBroken', 'crewLost', 'chuteFailed', 'touchdown', 'splash', 'vesselRemoved', 'collision']);

export interface RunResult {
  seed: number;
  kind: RunKind;
  profile: ProfileName;
  /** The session's count: predicted events and structural commands the server never confirmed. */
  reversals: number;
  reversalKeys: readonly string[];
  /**
   * THE PIECES ON SCREEN AGAINST THE SERVER'S ISLAND AT THE SAME TICK (`Bot.rejoined`, `reappeared`, `partsMissing` of
   * ./world.ts; restated by builder 8: a weld of the server is no rejoining). A vessel drawn with more parts than
   * a frame before and than the server's has there; a vessel left out of the picture at a tick the server held
   * it at, and drawn again; frames that drew fewer parts in all than the server's island holds and held through
   * the second before (absent in reports of before builder 8, where the first two were counted whatever the
   * server had done). `partsLate`, stated and not a fault: frames without parts the server's island had GAINED
   * within the second before (a fairing jettisoned into its panels by a stage that is shown where the server's
   * answer says).
   */
  reappeared: number;
  rejoined: number;
  partsMissing?: number;
  partsLate?: number;
  /** Frames that drew more parts in all than the server's island held at their tick and through the second before: parts drawn twice (a weld shown in halves). */
  partsDoubled?: number;
  pieceFaults?: readonly string[];
  /**
   * What the server's islands did to their pieces in the run (`InProcessServer.welded`, `brokeOff`): members that
   * gained parts by a weld, and pieces that broke off a body a weld had made, with the fewest ticks between a
   * weld and such a break. (Reports of before contact-docking's 3a66d9f1 state `returned` and
   * `soonestReturnTicks`: there a welded piece came back under the id it had; an id a weld ended is retired now.)
   */
  pile?: {
    welded: number;
    /** The ticks at which a member gained parts by a weld. */
    weldTicks?: readonly number[];
    brokeOff: number;
    soonestBreakTicks: number | null;
    /** The pieces that broke off a welded body: their id (a new one), the body, the tick, and the tick of the first frame that drew them (null: none did). */
    pieces?: readonly { id: string; from: string; tick: number; drawnFirst: number | null }[];
  };
  /** Staging events in the view's stream and in the server's; a (vessel, stage) shown more than once. */
  stageEventsShown: number;
  stageEventsServer: number;
  stageEventsTwice: number;
  /** Threshold outcomes shown, and those shown before the server had made them (or that it never made). */
  thresholdShown: number;
  thresholdBeforeServer: number;
  unmatched: readonly string[];
  resyncReasons: readonly string[];
  /** What the server's flight held: its threshold outcomes by type. */
  serverOutcomes: Record<string, number>;
  corrections: number;
  maxCorrection: number;
  retimed: number;
  resynced: number;
  enters: number;
  resyncsAsked: number;
  /** Structural commands the pilot gave, and those shown at once (the presentation rule let them). */
  commands: number;
  predictedOpen: number;
  wallMs: number;
  /** What the player saw of the first destructive outcome and of the break-up after it; null when the server made none (absent in reports of before 2026-12-03). */
  crash?: CrashPicture | null;
  /** The order of the stream as it arrived (`watchOutcomeOrder`; absent in reports of before builder 7). */
  outcomeOrder?: OutcomeOrder;
  /** The corrections of a contact against the line as the lead restated it (`ContactBound`; absent in reports of before it). */
  contact?: ContactBound;
  /** The stands of the picture before a foreseen outcome of the pilot's own craft (`NetStats.foreseen`; absent in reports of before builder 8). */
  foreseen?: NetStats['foreseen'];
  /** Commands that are not shown before the server whose answer came before the server's frame of their tick and waited for it, those the wait was given up for, and the frames that made no new step for such a staging with a canopy at risk (`ReplicaStats.answersHeld`, `answersGivenUp`, `answerWaits`). */
  answers?: { held: number; givenUp: number; waits: number; heldMs: number; longestMs: number };
  /** The members the server's island held in contact, as the replica held them at each frame, against the server's at the same tick, and the slides (`Bot.grind`; absent in reports of before contact-docking's 4565507d). Counted, not held. */
  grind?: Bot['grind'];
  /**
   * Members the session's budget let a state form of go and the island was told so by `Island.outcomeLost` (the
   * harness's dropped-form path, `InProcessServer.replicaLost`; absent in reports of
   * before builder 9): each is due a whole outcome at the next control tick.
   */
  outcomesLost?: number;
}

/**
 * THE ORDER IN WHICH A MEMBER'S OUTCOMES AND THE FRAMES THAT STATE IT ARRIVE (the cause of the staging resyncs
 * since vessel contact is real, traced on both sides on 2026-12-03: at a break-up the shard reports some thirty
 * whole-member `outcome` operations, the session's downstream budget lets them out over tens of ticks, and the
 * frames do not wait). The line of the server's cure: A FRAME NAMES NO MEMBER OF WHICH AN OUTCOME STAMPED AT OR
 * BEFORE THE FRAME'S TICK HAS NOT BEEN SENT TO THE SESSION. Counted where the stream arrives, at the replica's
 * door: the outcomes heard, those of a member that a frame of the outcome's own tick or a later one had stated
 * before the outcome arrived (`overtaken`), and by how many ticks at most.
 *
 * THE LINE IS ABOUT AN OUTCOME THAT IS DUE (restated on contact-docking's 4565507d, the lead's word). Since that
 * commit a piece of debris that grinds in a lasting contact is told when it has left a quarter of a metre and a
 * quarter of a metre a second against what a replica predicts of it, and while it stands inside that tolerance
 * NO OUTCOME OF IT IS DUE (`Island.outcomePending` is false): its poses arrive in the frames, and such a pose is
 * ahead of nothing. What is counted is unchanged and is exactly that: an outcome that EXISTS, stamped at or
 * before a frame that had already stated its member. A pose of a grinding piece between two of its outcomes is
 * not counted, and how far such a piece stands from the server's meanwhile is `RunResult.grind`.
 */
export interface OutcomeOrder {
  outcomes: number;
  overtaken: number;
  overtakenByTicks: number;
  /**
   * The outcomes by the FORM of their member and its bytes (`isStateOutcome`: the codec's state form of a contact
   * that changed nothing but the member's state, contact-docking's 9788028f; else the whole member): all that
   * arrived, and those stamped within a second of the first one (the first burst of a break-up). Absent in
   * reports of before the state form.
   */
  forms?: { all: OutcomeForms; firstSecond: OutcomeForms };
}

export interface OutcomeForms {
  whole: number;
  wholeBytes: number;
  state: number;
  stateBytes: number;
}

/**
 * THE LINE OF A CONTACT'S CORRECTIONS, AS THE LEAD RESTATED IT (2026-12-03, after the compact outcome's measure:
 * a replica draws ahead of the server by its lead, so what the server decides without the client being able to
 * predict it reaches a picture that has passed the stamp; no sender cures that). OUTSIDE A STALL'S SECOND:
 * (1) THE PILOT'S OWN CRAFT is never put back by more than half a metre (a collision it can see coming arms
 * the watch and the lead is drained before the contact); (2) A PIECE is never put back by more than the larger
 * of 5 m and (the speed by which the correction changed it) x 0.3 s: its own speed times the outcome's
 * lateness explains that much, and what is put back further is a fault. Inside a stall's second the moves are
 * counted and not held. Read at the replica's door (`watchCorrections`): every member a correction moved by
 * more than half a metre, with the speed it changed by and how many ticks the picture had passed the stamp.
 * A MEMBER THAT LOST PARTS IN THE CORRECTION is its own break arriving (the wreck is where the server has it,
 * and its origin moves with what it lost: no flight of what is drawn): for the pilot's own craft the line is
 * the crash picture's, the break shown within two frames of the picture reaching its tick; for a piece it is
 * stated and not held.
 */
export interface ContactBound {
  /** Moves of the pilot's own craft above half a metre outside a stall's second, the craft whole before and after, and the largest of them, m. */
  ownBeyond: number;
  ownLargest: number;
  /**
   * THE OWN CRAFT'S OWN BREAK (a move in which it lost parts: what is left of it is where the server has it, and
   * its origin moves with what it lost) SHOWN LATE: outside a stall's second, more than two frames
   * (`OWN_BREAK_TICKS`) after the picture had reached the tick it broke at. The count, the largest lateness in
   * ticks, the largest move, m.
   */
  ownBreaksLate: number;
  ownBreakLateTicks: number;
  ownBreakLargest: number;
  /** Moves of another member beyond its bound outside a stall's second (the member the same parts before and after). */
  pieceBeyond: number;
  /** The largest move of another member outside a stall's second, beside its bound; and the move that exceeds its bound by most (null: none does). */
  worst: MemberMove | null;
  worstBeyond: MemberMove | null;
  /** Moves of another member in which it lost or gained parts (a break of its own arriving: stated, not held): the count, the largest, m, and the largest lateness, ticks. */
  pieceBreaks: { moves: number; largest: number; lateTicks: number };
  /** Inside a stall's second: the moves above half a metre, and the largest of the own craft and of a piece, m. */
  inStall: { moves: number; ownLargest: number; pieceLargest: number };
}

/** One member put back by a correction of what was drawn. */
export interface MemberMove {
  atMs: number;
  vesselId: string;
  own: boolean;
  /** The member had other parts after the correction than before it: its own break arrived with it. */
  broke: boolean;
  /** How far, m; the speed the correction changed the member by, m/s; the bound that speed gives, m; how many ticks the picture had passed the tick the correction was replayed from. */
  size: number;
  speed: number;
  bound: number;
  lateTicks: number;
  causes: readonly string[];
}

const OWN_BOUND = 0.5;
const PIECE_BOUND = 5;
const PIECE_LATENESS = 0.3;
/** Two frames of 60 a second, in ticks: within them a break is shown as the picture comes to its tick (the crash picture's line). */
const OWN_BREAK_TICKS = 4;

interface Held {
  x: number;
  y: number;
  z: number;
  parts: number;
}

export function watchCorrections(world: World, bot: Bot, ownId: string): MemberMove[] {
  const replica = bot.session.replica;
  const moves: MemberMove[] = [];
  const heldNow = (): Map<string, Held> => {
    const out = new Map<string, Held>();
    if (replica.island) for (const m of replica.island.members) out.set(m.vessel.id, { x: m.vessel.v.x, y: m.vessel.v.y, z: m.vessel.v.z, parts: m.vessel.parts.length });
    return out;
  };
  const note = (c: ReturnType<typeof replica.advance>, before: Map<string, Held>): void => {
    if (!c) return;
    for (const [id, off] of c.offsets) {
      const size = Math.hypot(off.move.x, off.move.y, off.move.z);
      if (size <= OWN_BOUND) continue;
      const was = before.get(id);
      const now = replica.island?.member(id)?.vessel;
      const speed = was && now ? Math.hypot(was.x - now.v.x, was.y - now.v.y, was.z - now.v.z) : 0;
      const broke = was !== undefined && now !== undefined && was.parts !== now.parts.length;
      // (The craft the pilot sits in now: the seat follows her through a staging.)
      const own = id === (bot.session.activeVesselId ?? ownId);
      moves.push({ atMs: world.scheduler.now(), vesselId: id, own, broke, size, speed, bound: own ? OWN_BOUND : Math.max(PIECE_BOUND, speed * PIECE_LATENESS), lateTicks: c.tick - c.fromTick, causes: c.causes });
    }
  };
  const advance = replica.advance.bind(replica);
  replica.advance = (target, nowMs) => {
    const before = heldNow();
    const c = advance(target, nowMs);
    note(c, before);
    return c;
  };
  const enter = replica.enter.bind(replica);
  replica.enter = (message, bytes) => {
    const before = heldNow();
    const c = enter(message, bytes);
    note(c, before);
    return c;
  };
  return moves;
}

/** The moves of a run against the restated line; `bot` was made with its link's units kept (the stalls). */
export function contactBoundOf(moves: readonly MemberMove[], bot: Bot): ContactBound {
  const stallEnds: number[] = [];
  for (const link of bot.link) for (const u of link.log) if (u.stalled) stallEnds.push(u.arriveMs);
  const inStall = (atMs: number): boolean => stallEnds.some((t) => atMs >= t - 20 && atMs <= t + 1000);
  const out: ContactBound = { ownBeyond: 0, ownLargest: 0, ownBreaksLate: 0, ownBreakLateTicks: 0, ownBreakLargest: 0, pieceBeyond: 0, worst: null, worstBeyond: null, pieceBreaks: { moves: 0, largest: 0, lateTicks: 0 }, inStall: { moves: 0, ownLargest: 0, pieceLargest: 0 } };
  for (const m of moves) {
    if (inStall(m.atMs)) {
      out.inStall.moves++;
      if (m.own) out.inStall.ownLargest = Math.max(out.inStall.ownLargest, m.size);
      else out.inStall.pieceLargest = Math.max(out.inStall.pieceLargest, m.size);
      continue;
    }
    if (m.own) {
      if (!m.broke) {
        out.ownBeyond++;
        out.ownLargest = Math.max(out.ownLargest, m.size);
      } else if (m.lateTicks > OWN_BREAK_TICKS) {
        out.ownBreaksLate++;
        out.ownBreakLateTicks = Math.max(out.ownBreakLateTicks, m.lateTicks);
        out.ownBreakLargest = Math.max(out.ownBreakLargest, m.size);
      }
      continue;
    }
    if (m.broke) {
      out.pieceBreaks.moves++;
      out.pieceBreaks.largest = Math.max(out.pieceBreaks.largest, m.size);
      out.pieceBreaks.lateTicks = Math.max(out.pieceBreaks.lateTicks, m.lateTicks);
      continue;
    }
    if (out.worst === null || m.size > out.worst.size) out.worst = m;
    if (m.size > m.bound) {
      out.pieceBeyond++;
      if (out.worstBeyond === null || m.size - m.bound > out.worstBeyond.size - out.worstBeyond.bound) out.worstBeyond = m;
    }
  }
  return out;
}

/** One way a run misses the restated line: the own craft put back whole, its own break shown late, a piece beyond its bound. */
export interface ContactMiss {
  what: 'own' | 'ownBreak' | 'piece';
  text: string;
}

/** What the restated line asks of a run; empty = it holds. */
export function contactMissesOf(r: RunResult): ContactMiss[] {
  const c = r.contact;
  if (!c) return [];
  const out: ContactMiss[] = [];
  if (c.ownBeyond > 0) out.push({ what: 'own', text: `the pilot's own craft was put back by more than half a metre ${c.ownBeyond} time(s) outside a stall's second, the largest ${c.ownLargest.toFixed(2)} m` });
  if (c.ownBreaksLate > 0) out.push({ what: 'ownBreak', text: `the pilot's own craft broke ${c.ownBreakLateTicks} ticks after the picture had reached the tick it broke at (${c.ownBreaksLate} time(s) more than two frames late outside a stall's second; what was left of it ${c.ownBreakLargest.toFixed(2)} m from where the craft was drawn)` });
  if (c.pieceBeyond > 0 && c.worstBeyond) {
    const w = c.worstBeyond;
    out.push({ what: 'piece', text: `${c.pieceBeyond} piece move(s) beyond what the piece's speed and the link explain, outside a stall's second: ${w.size.toFixed(2)} m of ${w.vesselId} where the bound is ${w.bound.toFixed(2)} m (its speed changed by ${w.speed.toFixed(1)} m/s; the picture ${w.lateTicks} ticks past the stamp; ${w.causes.join(',')})` });
  }
  return out;
}

/**
 * EVERY MISS OF THE RESTATED LINE IS A FAULT (builder 8, after review 1). Two names stood here until then and
 * both are gone with what they covered:
 *   'the picture at 300 ms'  a landing or an overheat run whose own craft's outcome met a picture that was not
 *                         wholly drained (38 runs of 1,000; and without a name the watch that armed late at
 *                         150 ms: the review's finding 2). The picture now STANDS before a foreseen outcome of
 *                         the pilot's own craft (`NetSession.stand`): a miss of this kind is the client's fault.
 *   'the server's rule'   a staging run whose own craft's own break was shown late because a record of it
 *                         waited in the session's budget. The server's loan (6e6e8535, the cap at 6 s:
 *                         8541177e) and its backlog rule (da2614a7: the review's seed 1116) cured it: a miss of
 *                         this kind is the sender's, and it is named to the lead with its seed, not hidden.
 * The faults of a run against the restated line, on the compact stream.
 */
export function contactFaultsOf(r: RunResult): string[] {
  return contactMissesOf(r).map((m) => m.text);
}

/**
 * THE OWN CRAFT'S LINE WHERE IT DOES NOT DEPEND ON THE STREAM (builder 8): a landing and an overheat run have
 * no vessel contact that waits in a budget, and the own craft's line (within half a metre whole; its own break
 * within two frames of the picture reaching its tick; outside a stall's second) is the client's alone to hold:
 * on BOTH contact streams. A staging run's own craft is held on the compact stream with the whole restated line
 * (`contactFaultsOf`); on the stated-pose stream its island is asked for again, which is that stream's fault.
 */
export function ownCraftFaultsOf(r: RunResult): string[] {
  if (r.kind === 'staging') return [];
  return contactMissesOf(r)
    .filter((m) => m.what !== 'piece')
    .map((m) => m.text);
}

export function watchOutcomeOrder(world: World, bot: Bot): OutcomeOrder {
  const replica = bot.session.replica;
  const forms = { all: { whole: 0, wholeBytes: 0, state: 0, stateBytes: 0 }, firstSecond: { whole: 0, wholeBytes: 0, state: 0, stateBytes: 0 } };
  const out: OutcomeOrder = { outcomes: 0, overtaken: 0, overtakenByTicks: 0, forms };
  let firstStamp: number | null = null;
  const count = (f: OutcomeForms, member: Uint8Array): void => {
    if (isStateOutcome(member)) {
      f.state++;
      f.stateBytes += member.byteLength;
    } else {
      f.whole++;
      f.wholeBytes += member.byteLength;
    }
  };
  /** The vessel at each slot of the key the frames are read against (the server's own record of the key it sent: the client's member list may be an operation behind). */
  let slots = new Map<number, string>();
  /** The newest tick at which a frame stated each vessel. */
  const stated = new Map<string, number>();
  const key = replica.key.bind(replica);
  replica.key = (m) => {
    // (By slot, from the key as the host made it: the session layer may have left members out of the one that arrived.)
    const sent = world.server.keysSent.findLast((k) => k.tick === m.tick);
    slots = new Map();
    if (sent) sent.slots.forEach((slot, i) => slots.set(slot, sent.vesselIds[i]!));
    key(m);
  };
  const pose = replica.pose.bind(replica);
  replica.pose = (tick, slot, pos, vel, att, rate) => {
    const id = slots.get(slot);
    if (id !== undefined && tick > (stated.get(id) ?? -Infinity)) stated.set(id, tick);
    pose(tick, slot, pos, vel, att, rate);
  };
  const op = replica.op.bind(replica);
  replica.op = (m) => {
    if (m.body.op === 'outcome') {
      out.outcomes++;
      firstStamp ??= m.tick;
      count(forms.all, m.body.member);
      if (m.tick - firstStamp < TICKS_PER_SECOND) count(forms.firstSecond, m.body.member);
      const by = (stated.get(m.vesselId) ?? -Infinity) - m.tick;
      if (by >= 0) {
        out.overtaken++;
        out.overtakenByTicks = Math.max(out.overtakenByTicks, by);
      }
    }
    op(m);
  };
  return out;
}

/** Outcomes that break something (a touchdown or a splash that breaks nothing is not one). */
const DESTRUCTIVE: ReadonlySet<string> = new Set(['partDestroyed', 'explosion', 'jointBroken', 'crewLost', 'chuteFailed', 'collision']);

/**
 * THE PICTURE OF A CRASH (the lead's question on the corrections above 5 m of these runs). The replica never
 * decides a threshold outcome: from the tick at which the server broke something it holds the part at its
 * limit, and draws the craft whole, until the server's outcome has reached it.
 */
export interface CrashPicture {
  type: string;
  /** From the frame that first drew the tick the server made the outcome at, to the frame the outcome was shown in, ms: how long the whole craft stood on screen after it had broken. */
  heldMs: number;
  /** In the frame the outcome landed: the largest move of a member that was on screen, and the move of the pilot's own craft, m. */
  jump: number;
  ownJump: number;
  /** The break-up from there on: corrections above half a metre, those above 5 m, the largest move of a member and of the pilot's own craft, m, and how long after the first outcome the last of them came, ms. */
  later: number;
  above5: number;
  largest: number;
  ownLargest: number;
  lastedMs: number;
  /** How late the server's outcomes were shown (shown minus made, ms): the median and the largest of the run. */
  lateMedianMs: number;
  lateMaxMs: number;
}

const neutral = (throttle: number, pitch = 0, yaw = 0, roll = 0): ControlInputs => ({ pitch, yaw, roll, translate: { x: 0, y: 0, z: 0 }, throttle });

interface Plan {
  scenario: ScenarioDef;
  seconds: number;
  pilot: (rnd: () => number, note: () => void) => BotPilot;
}

function planOf(defs: DefLibrary, kind: RunKind, rnd: () => number): Plan {
  if (kind === 'staging') {
    const liftoff = 12 + Math.floor(rnd() * 20);
    const first = liftoff + 30 * (5 + rnd() * 3);
    const second = first + 30 * (4 + rnd() * 3);
    const amplitude = 0.01 + rnd() * 0.03;
    return {
      scenario: defs.scenarios['lunar-direct']!,
      seconds: 19,
      pilot: (_r, note) => {
        let k = 0;
        let fired = 0;
        return (_s, commands) => {
          k++;
          if ((fired === 0 && k >= liftoff) || (fired === 1 && k >= first) || (fired === 2 && k >= second)) {
            fired++;
            note();
            commands.stage();
          }
          return neutral(1, k > liftoff + 150 && k % 4 === 0 ? amplitude * Math.sin(k * 0.07) : 0);
        };
      },
    };
  }
  if (kind === 'overheat') {
    const base = defs.scenarios['qa-entry']!;
    const bodyId = stateBodyOf(base);
    const r = defs.bodies[bodyId]!.radius + 70_000 - rnd() * 8_000;
    const speed = 7400 + rnd() * 400;
    const gamma = ((4 + rnd() * 6) * Math.PI) / 180;
    const scenario: ScenarioDef = {
      ...base,
      id: 'reversal-overheat',
      start: { kind: 'state', bodyId, r: [r, 0, 0], v: [-speed * Math.sin(gamma), speed * Math.cos(gamma), 0], attitude: 'retrograde' },
      resources: { capsule: { RCSProp: 150, Ablator: rnd() * 12 } },
    };
    const tumble = 0.2 + rnd() * 0.8;
    const sasOff = 20 + Math.floor(rnd() * 60);
    const stageAt = 60 + Math.floor(rnd() * 240);
    const again = stageAt + 60 + Math.floor(rnd() * 120);
    return {
      scenario,
      seconds: 16,
      pilot: (_r, note) => {
        let k = 0;
        let fired = 0;
        return (_s, commands) => {
          k++;
          if (k === sasOff) commands.setSasEnabled(false);
          if ((fired === 0 && k >= stageAt) || (fired === 1 && k >= again)) {
            fired++;
            note();
            commands.stage();
          }
          return neutral(0, k >= sasOff ? tumble : 0, k >= sasOff ? tumble * 0.4 : 0);
        };
      },
    };
  }
  const base = defs.scenarios['qa-powered-descent']!;
  const bodyId = stateBodyOf(base);
  const height = 14 + rnd() * 22;
  const sink = rnd() * 7;
  const scenario: ScenarioDef = {
    ...base,
    id: 'reversal-landing',
    start: { kind: 'state', bodyId, r: [0, 0, defs.bodies[bodyId]!.radius + height], v: [0.05 * (rnd() - 0.5), 0, -sink], attitude: 'radialOut' },
  };
  const legsAt = 8 + Math.floor(rnd() * 70);
  const stages = rnd() < 0.3;
  const stageAt = 30 + Math.floor(rnd() * 150);
  const burn = rnd() < 0.5 ? rnd() * 0.4 : 0;
  return {
    scenario,
    seconds: 11,
    pilot: (_r, note) => {
      let k = 0;
      return (_s, commands) => {
        k++;
        if (k === legsAt) {
          note();
          commands.toggleLegs();
        }
        if (stages && k === stageAt) {
          note();
          commands.stage();
        }
        return neutral(k < 90 ? burn : 0);
      };
    },
  };
}

/** The body a scenario's state is about (the runs name no body: they take it from the scenario they are built on). */
export function stateBodyOf(scenario: ScenarioDef): string {
  if (scenario.start.kind !== 'state') throw new Error(`scenarios/${scenario.id}.json does not start from a state vector`);
  return scenario.start.bodyId;
}

/** What `seed` flies: its kind and its profile. */
export function runOf(seed: number): { kind: RunKind; profile: ProfileName } {
  return { kind: RUN_KINDS[seed % 3]!, profile: PROFILE_NAMES[Math.floor(seed / 3) % PROFILE_NAMES.length]! };
}

/** How a seed is flown when it is not flown as the session flies by default: `holdForeseen: false`, the picture as it was before it stood before a foreseen outcome (the comparison of tests/unit/client/foresee.test.ts). */
export interface RunOptions {
  holdForeseen?: boolean;
  /** The latency profile to fly the seed's flight at instead of its own (tests/net/client/landings.test.ts: the review's landings at 150 ms flown at 300 ms too). The flight, the pilot and the injector's seed are the seed's. */
  profile?: ProfileName;
  /** Limits of the rules other than the defaults (tests/unit/client/lostWord.test.ts: a downstream link that cannot carry a wreck, so that the session's budget lets state forms go). */
  limits?: Partial<UniverseRules['limits']>;
  /** A test's own eyes and hands in the run: called once the pilot is seated; what it returns is called after every frame (tests/unit/client/weldRing.test.ts feeds the replica a pose of an old tick to make it rewind). */
  watch?: (world: World, bot: Bot) => ((tick: number) => void) | void;
}

export async function reversalRun(defs: DefLibrary, seed: number, options: RunOptions = {}): Promise<RunResult> {
  const started = Date.now();
  const kind = runOf(seed).kind;
  const profile = options.profile ?? runOf(seed).profile;
  const rnd = seeded(seed * 7919 + 13);
  const plan = planOf(defs, kind, rnd);
  const lib: DefLibrary = { ...defs, scenarios: { ...defs.scenarios, [plan.scenario.id]: plan.scenario } };
  const world = await World.create({ scenario: plan.scenario.id, defs: lib, ...(options.limits ? { rules: { ...DEFAULT_UNIVERSE_RULES, limits: { ...DEFAULT_UNIVERSE_RULES.limits, ...options.limits } } } : {}) });
  if (options.holdForeseen !== undefined) {
    const base = world.botOptions;
    world.botOptions = (accountId) => ({ ...base(accountId), holdForeseen: options.holdForeseen! });
  }
  const serverEvents: { atMs: number; tick: number; key: string; type: string; used: boolean; shownAtMs: number | null }[] = [];
  world.server.host.taps.push({
    events: (source, events) => {
      for (const e of events) serverEvents.push({ atMs: world.scheduler.now(), tick: source.tick, key: eventKey(e), type: e.type, used: false, shownAtMs: null });
    },
    // (A vessel that is gone outside every island is told to its owner as `vesselRemoved` off its fate.)
    gone: (fate) => {
      if (fate.reason === 'destroyed') return;
      serverEvents.push({ atMs: world.scheduler.now(), tick: Math.round(fate.ut * 120), key: eventKey({ type: 'vesselRemoved', ut: fate.ut, vesselId: fate.vesselId, reason: fate.reason as never }), type: 'vesselRemoved', used: false, shownAtMs: null });
    },
  });
  const craft = await world.server.addScenarioCraft(plan.scenario.id, 'ann');
  // (The link's units are kept: a correction is judged by whether it lies in a stall's second.)
  const bot = world.addBot('ann', profileOf(profile, seed + 1), 5, true);
  await world.seat(bot, craft.vesselId);
  const outcomeOrder = watchOutcomeOrder(world, bot);
  const moves = watchCorrections(world, bot, craft.vesselId);
  /** Every frame: the scheduler's time and the tick it drew. */
  const frames: { atMs: number; tick: number }[] = [];
  const watching = options.watch?.(world, bot) ?? null;
  bot.onFrame = (snapshot) => {
    frames.push({ atMs: world.scheduler.now(), tick: snapshot.time!.myTick });
    watching?.(snapshot.time!.myTick);
  };
  let commands = 0;
  bot.pilot = plan.pilot(rnd, () => void commands++);
  await world.run(plan.seconds);
  // The pilot rests and the link drains: what was predicted last is confirmed, or it is a reversal.
  bot.pilot = () => null;
  await world.run(5);
  // (A stage that goes off by its timer in the last moment has its answer under way still.)
  if (bot.session.openPredictions > 0) await world.run(2, () => bot.session.openPredictions === 0);
  world.finish();
  const stats = bot.stats;
  const shownStage = new Map<string, number>();
  let thresholdShown = 0;
  let thresholdBeforeServer = 0;
  const unmatched: string[] = [];
  for (const { atMs, event } of bot.events) {
    if (event.type === 'stageFired') shownStage.set(eventKey(event), (shownStage.get(eventKey(event)) ?? 0) + 1);
    if (!THRESHOLD.has(event.type)) continue;
    thresholdShown++;
    const key = eventKey(event);
    // (A removal is told once however often the server's stream states it: any copy of it the server made by then counts.)
    const made = serverEvents.find((s) => (!s.used || s.type === 'vesselRemoved') && s.key === key && s.atMs <= atMs);
    if (made) {
      made.used = true;
      made.shownAtMs ??= atMs;
    } else {
      thresholdBeforeServer++;
      if (unmatched.length < 8) unmatched.push(`${key} shown at ${atMs.toFixed(0)} ms (the server made ${serverEvents.filter((s) => s.key === key).map((s) => s.atMs.toFixed(0)).join(', ') || 'none'})`);
    }
  }
  let stageEventsShown = 0;
  let stageEventsTwice = 0;
  for (const n of shownStage.values()) {
    stageEventsShown += n;
    if (n > 1) stageEventsTwice += n - 1;
  }
  const serverOutcomes: Record<string, number> = {};
  for (const s of serverEvents) if (THRESHOLD.has(s.type as SimEvent['type'])) serverOutcomes[s.type] = (serverOutcomes[s.type] ?? 0) + 1;
  const result: RunResult = {
    seed,
    kind,
    profile,
    reversals: stats.reversals,
    reversalKeys: stats.reversalKeys,
    reappeared: bot.reappeared,
    rejoined: bot.rejoined,
    partsMissing: bot.partsMissing,
    partsLate: bot.partsLate,
    partsDoubled: bot.partsDoubled,
    pieceFaults: bot.pieceFaults,
    pile: pileOf(world, bot),
    stageEventsShown,
    stageEventsServer: serverEvents.filter((s) => s.type === 'stageFired').length,
    stageEventsTwice,
    thresholdShown,
    thresholdBeforeServer,
    unmatched,
    resyncReasons: stats.resyncReasons,
    serverOutcomes,
    corrections: stats.corrections.count,
    maxCorrection: stats.corrections.maxSize,
    retimed: stats.retimed,
    resynced: stats.corrections.resynced,
    enters: stats.enters,
    resyncsAsked: stats.resyncsAsked,
    commands,
    predictedOpen: bot.session.openPredictions,
    wallMs: Date.now() - started,
    crash: crashOf(serverEvents, frames, bot.session.correctionLog),
    outcomeOrder,
    contact: contactBoundOf(moves, bot),
    foreseen: stats.foreseen,
    grind: bot.grind,
    outcomesLost: world.server.outcomesLost,
    answers: { held: bot.session.replica.stats.answersHeld, givenUp: bot.session.replica.stats.answersGivenUp, waits: bot.session.replica.stats.answerWaits, heldMs: bot.session.replica.stats.answersHeldMs, longestMs: bot.session.replica.stats.answersHeldLongestMs },
  };
  bot.session.dispose();
  return result;
}

/** The welds of a run on the server's side, and how soon a body a weld had made was broken again (`InProcessServer.brokeOff`). */
function pileOf(world: World, bot: Bot): NonNullable<RunResult['pile']> {
  const server = world.server;
  let soonest: number | null = null;
  for (const b of server.brokeOff) if (soonest === null || b.afterWeldTicks < soonest) soonest = b.afterWeldTicks;
  const pieces = server.brokeOff.map((b) => ({ id: b.vesselId, from: b.fromId, tick: b.tick, drawnFirst: bot.drawnIds.get(b.vesselId)?.first ?? null }));
  return {
    welded: server.welded.length,
    weldTicks: server.welded.map((w) => w.tick),
    brokeOff: server.brokeOff.length,
    soonestBreakTicks: soonest,
    pieces,
  };
}

function crashOf(
  serverEvents: readonly { atMs: number; tick: number; type: string; shownAtMs: number | null }[],
  frames: readonly { atMs: number; tick: number }[],
  corrections: readonly { atMs: number; size: number; own: number }[],
): CrashPicture | null {
  const shown = serverEvents.filter((s) => DESTRUCTIVE.has(s.type) && s.shownAtMs !== null);
  const first = shown[0];
  if (!first) return null;
  const landedAt = first.shownAtMs!;
  // The frame that first drew the tick the server broke the part at: from there the replica held it.
  const reached = frames.find((f) => f.tick >= first.tick);
  const inFrame = corrections.filter((c) => Math.abs(c.atMs - landedAt) < 9);
  const after = corrections.filter((c) => c.atMs > landedAt - 9 && c.size > 0.5);
  const late = shown.map((s) => s.shownAtMs! - s.atMs).sort((a, b) => a - b);
  const max = (xs: readonly number[]): number => xs.reduce((a, x) => Math.max(a, x), 0);
  return {
    type: first.type,
    heldMs: reached ? landedAt - reached.atMs : 0,
    jump: max(inFrame.map((c) => c.size)),
    ownJump: max(inFrame.map((c) => c.own)),
    later: after.length,
    above5: after.filter((c) => c.size > 5).length,
    largest: max(after.map((c) => c.size)),
    ownLargest: max(after.map((c) => c.own)),
    lastedMs: after.length > 0 ? after[after.length - 1]!.atMs - landedAt : 0,
    lateMedianMs: late[Math.floor(late.length / 2)]!,
    lateMaxMs: late[late.length - 1]!,
  };
}

/** The crash pictures of a report as a table per kind and profile: runs with a destructive outcome, and the median and the largest of each number. */
export function crashTableOf(results: readonly RunResult[]): string {
  const rows: string[] = ['kind      profile         crashes  held ms (median, max)  jump m of any member (median, max)  own craft m (median, max)  later >0.5 m (median)  >5 m (runs)  break-up largest m  own largest m  lasted ms (median, max)  outcome shown late by ms (median, max)'];
  const med = (xs: number[]): number => (xs.length === 0 ? 0 : xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)]!);
  const top = (xs: number[]): number => xs.reduce((a, x) => Math.max(a, x), 0);
  for (const kind of RUN_KINDS) {
    for (const profile of PROFILE_NAMES) {
      const cs = results.filter((r) => r.kind === kind && r.profile === profile && r.crash).map((r) => r.crash!);
      if (cs.length === 0) continue;
      const pair = (f: (c: CrashPicture) => number, digits: number): string => `${med(cs.map(f)).toFixed(digits)}, ${top(cs.map(f)).toFixed(digits)}`;
      rows.push(
        `${kind.padEnd(9)} ${profile.padEnd(14)} ${String(cs.length).padStart(8)}  ${pair((c) => c.heldMs, 0).padStart(21)}  ${pair((c) => c.jump, 2).padStart(34)}  ${pair((c) => c.ownJump, 2).padStart(25)}  ${String(med(cs.map((c) => c.later))).padStart(21)}  ${String(cs.filter((c) => c.above5 > 0).length).padStart(11)}  ${top(cs.map((c) => c.largest)).toFixed(1).padStart(18)}  ${top(cs.map((c) => c.ownLargest)).toFixed(1).padStart(13)}  ${pair((c) => c.lastedMs, 0).padStart(23)}  ${pair((c) => c.lateMedianMs, 0)} / ${top(cs.map((c) => c.lateMaxMs)).toFixed(0)}`,
      );
    }
  }
  return rows.join('\n');
}

/** The faults of a run against the zero-reversal line; empty = clean. */
export function faultsOf(r: RunResult): string[] {
  const out: string[] = [];
  if (r.reversals > 0) out.push(`${r.reversals} reversal(s): ${r.reversalKeys.join('; ')}`);
  if (r.predictedOpen > 0) out.push(`${r.predictedOpen} predicted event(s) still open at the end`);
  const first = r.pieceFaults && r.pieceFaults.length > 0 ? ` (${r.pieceFaults[0]})` : '';
  if (r.rejoined > 0) out.push(`a vessel gained parts the server's had not in ${r.rejoined} frame(s): pieces rejoined${first}`);
  if (r.reappeared > 0) out.push(`${r.reappeared} vessel(s) the server held vanished and were drawn again${first}`);
  if ((r.partsMissing ?? 0) > 0) out.push(`${r.partsMissing} frame(s) drew fewer parts than the server's island held at their tick and through the second before${first}`);
  if ((r.partsDoubled ?? 0) > 0) out.push(`${r.partsDoubled} frame(s) drew more parts than the server's island held at their tick and through the second before: parts drawn twice${first}`);
  if (r.stageEventsTwice > 0) out.push(`${r.stageEventsTwice} staging event(s) shown twice`);
  if (r.stageEventsShown !== r.stageEventsServer) out.push(`${r.stageEventsShown} staging events shown, the server told of ${r.stageEventsServer}`);
  if (r.thresholdBeforeServer > 0) out.push(`${r.thresholdBeforeServer} threshold outcome(s) shown that the server had not made`);
  return out;
}
