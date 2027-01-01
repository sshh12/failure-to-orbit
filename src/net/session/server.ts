/**
 * The server half of the session layer: what the gateway runs per socket
 * (U16). A pure state machine with no I/O, like the client half: the driver feeds it decoded client
 * messages, transport events, the time and the host's answers (the account and resume checks, what an enter came to,
 * the shard's input applications, everything to send downstream), and carries out what it asks (send encoded
 * records, close, verify a signature or a resume, forward a client message to the universe, declare the
 * socket lost).
 *
 * What it does:
 *  - the handshake: version, build and definition hash checked (`refused` 'protocol' / 'build' /
 *    'defsHash'), a nonce, the device key's signature checked by the host, the welcome. A RESUME is challenged
 *    like a new session: the host gets the session token AND the signature over the fresh nonce, so a token
 *    alone takes no flight. The host is given the client's own build (the one it signed) and its cpuScore.
 *    A role in standby refuses at once; a handshake not done in `handshakeTimeoutMs` is refused ('timeout');
 *    at most `handshakeMessages` messages are accepted before the welcome;
 *  - malformed frames and messages out of order are refused with a typed reason, and the socket is closed;
 *  - a limit for every kind of client message (`wireLimits(rules)`, `PER_SECOND`), and for the input samples of a frame. The windows can be the ACCOUNT's (`AccountLimits`, given by the host with the auth or resume
 *    answer), so a reconnect does not reset them. What a limit drops is answered by ONE `rateLimited` message
 *    per kind per window; the rate is checked before a repeated request is answered from memory;
 *  - a WATCHER may only look: anything outside `WATCHER_MESSAGES` ends its session ('kind');
 *  - stamps: an input, an act or a time request stamped outside [clock(up) - inputBufferMs,
 *    clock(up) + roundTripAllowance] is dropped (inputs) or refused (requests); without a pilot clock every
 *    stamped message is refused (fail closed);
 *  - the gateway's input buffer with acknowledged ticks and the `inputAck` sent with keys and deltas (the
 *    margin reported at most once per second);
 *  - the per-client downstream budget (DownstreamBudget) with session-local handles; an island delta is cut
 *    into the members NEAR the pilot's own vessel and the FAR ones, which the budget sends at rates of their
 *    own (`setOwnSlot`; `limits.deltaNearDistance`, `deltaFarRateFloor`);
 *  - NO POSE AHEAD OF AN OUTCOME (budget.ts, "OUTCOMES AT A BREAK-UP"): only
 *    this layer knows what a session has been SENT. While an `outcome` of a member waits in the session's budget,
 *    the member's slot is left out of every key and delta offered: such a frame was made after the contact, and
 *    a replica that has not been sent the outcome would find the pose out of its bounds and ask for the whole
 *    island. A member a key left out stays out of the deltas against that key (the client holds no key state of
 *    it) and is back with the next key, a second later at most; the outcome is the member's whole state, and the
 *    replica steps it from there meanwhile. The outcomes leave in the order of their RANK: the pilot's own craft
 *    first, then the members by their distance from it between the positions of the last key (one the key does
 *    not hold after those), debris last (`setDebris`: the host says which vessels are). AN OPERATION OR AN
 *    OUTCOME OF THE PILOT'S OWN CRAFT is told to the budget as such (`OfferInfo.own`): it leaves in the flush
 *    that follows its offer, ahead of other members' outcomes and whatever the bucket holds (budget.ts, "THE OWN
 *    CRAFT");
 *  - declared loss: a ping every `disconnect.pingInterval` when idle, the socket lost after
 *    `disconnect.lossTimeout` without a frame.
 */
import type { ClockState, RemovedShip, SessionRefusal, UniverseRules, WireLimits } from '@/core/contracts/net';
import { TICKS_PER_SECOND, WIRE_CONSTANTS, wireLimits } from '@/core/contracts/net';
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import type { Subscriptions } from '@/core/contracts/session';
import { clockTickAt } from '@/core/contracts/universe';
import type { SessionRates } from '@/core/contracts/view';
import { WATCHER_MESSAGES, WIRE_PROTOCOL_VERSION, type ClientMessage, type EnteredMessage, type EnterQueuedMessage, type IslandKeyMessage, type RateLimitedMessage, type ServerMessage, type WelcomeMessage } from '@/core/contracts/wire';
import type { DecodeError } from '../codec/bytes';
import { encodeMessage } from '../codec/framing';
import { HandleTableOut } from '../codec/handles';
import { farDeltaKey, isControlFrame, MAX_DROP_RANGES, obsoletedKeys, operationRole, supersedeKey } from '../codec/messages';
import type { CloseInfo } from '../transport/types';
import { CLOSE } from '../transport/types';
import { budgetClassOf, DownstreamBudget, OUTCOME_TIER, type BudgetAccount, type BudgetOptions } from './budget';
import { InputBuffer } from './inputs';
import { PER_SECOND, RateWindow, TimeWindow } from './limits';

export type ServerPhase = 'awaitHello' | 'challenged' | 'verifying' | 'resuming' | 'online' | 'closed';

/** Longest an input acknowledgement waits for a key or a delta to ride with: one control tick, ms. */
const ACK_MAX_DELAY_MS = (CONTROL_TICK_STEPS * 1000) / TICKS_PER_SECOND;
/** How many vessel names a session remembers as debris (`ServerSession.setDebris`). */
const DEBRIS_KEPT = 4096;
/** How many ends of followings named ahead of their outcome a session remembers (`ServerSession.setClosing`), and how many vessels a split made (`noteOperation`). */
const CLOSING_KEPT = 1024;
const NEWBORN_KEPT = 1024;
/**
 * THE KINDS OF A THRESHOLD OUTCOME THAT CHANGE WHAT A MEMBER IS (the lead's decision point
 * 1; src/sim/island api.ts `ThresholdOutcome`): a part destroyed and a joint broken (a break), a crew lost, a canopy
 * failed, a splashdown confirmed, a sleep and a wake (the family the island tells at its tick). A whole outcome that
 * names one is a RECORD (budget.ts, "RECORDS AND POSITIONS"). `touchdown` and `splash` are events that change nothing of
 * the member: an outcome that names only those says where the member is - a POSITION.
 */
const RECORD_KINDS: ReadonlySet<string> = new Set(['partDestroyed', 'jointBroken', 'crewLost', 'chuteFailed', 'splashed', 'asleep', 'awake']);
/** The ranks of the outcomes (`OfferInfo.rank`): the tier's base plus the member's distance from the pilot's own vessel, m; a member whose distance is not known is behind those of its tier whose is. */
const RANK_TIER = OUTCOME_TIER;
const RANK_UNKNOWN_DISTANCE = 1e12;

type LimitedKind = RateLimitedMessage['what'] | 'away' | 'ping' | 'timeSync';

/** A page that was hidden for so long is sent its island beside its budget, as one that comes in is, ms. */
const AWAY_FREE_MS = 10_000;

/** The least a device may ask for, bytes a second: what its own craft needs at the floor rate. */
const LEAST_BUDGET = 4000;

/** What the server sends at of what a device asked for. The rules name one rate for whatever is near, people among it. */
export function ratesInForce(asked: SessionRates, l: WireLimits): SessionRates {
  const near = (hz: number): 5 | 10 | 20 => ([20, 10, 5] as const).find((x) => x <= Math.min(hz, l.nearRate)) ?? 5;
  return { ...asked, budget: Math.min(l.downstreamBytesPerSecond, Math.max(LEAST_BUDGET, asked.budget)), islandHz: ([30, 15, 10] as const).find((hz) => hz <= Math.min(asked.islandHz, l.deltaRateTarget)) ?? 10, nearHz: near(asked.nearHz), peopleHz: near(asked.peopleHz) };
}

/**
 * The rate windows of one account (limits are per account). The host keeps one per account
 * and hands it to each new session of it with the auth or resume answer, so a reconnect does not reset them.
 */
export class AccountLimits {
  readonly windows: Record<LimitedKind, RateWindow>;
  /** The `time` messages' window, which counts what the directory counts (./limits.ts `TimeWindow`; request -27): `windows.time` is its counted part. */
  readonly time: TimeWindow;
  /** Up-time (ms) of the last resume catch-up granted beyond the input rate (one per input-buffer span). */
  lastCatchUpMs = -Infinity;

  constructor(rules: Pick<UniverseRules, 'limits'>) {
    const l = wireLimits(rules);
    this.time = new TimeWindow(l.timeMessages, l.timeMessageWindow * 1000);
    // (An island asked for again is as dear as one entered, and counted with it.)
    const enter = new RateWindow(l.seatRequestsPerSecond, 1000);
    this.windows = {
      input: new RateWindow(l.inputsPerSecond, 1000),
      act: new RateWindow(l.commandsPerSecond, 1000),
      time: this.time.counted,
      enter,
      resync: enter,
      manage: new RateWindow(PER_SECOND.manage, 1000),
      goal: new RateWindow(PER_SECOND.goal, 1000),
      view: new RateWindow(PER_SECOND.view, 1000),
      want: new RateWindow(PER_SECOND.want, 1000),
      rates: new RateWindow(PER_SECOND.rates, 1000),
      away: new RateWindow(PER_SECOND.away, 1000),
      names: new RateWindow(l.nameRequestsPerSecond, 1000),
      subscribe: new RateWindow(l.subscriptionsPerSecond, 1000),
      quick: new RateWindow(l.quicksPerSecond, 1000),
      target: new RateWindow(l.targetsPerSecond, 1000),
      ping: new RateWindow(l.pingsPerSecond, 1000),
      timeSync: new RateWindow(l.timeSyncsPerSecond, 1000),
    };
  }

  /**
   * Whether these windows are the same as new ones at `nowMs` (the gateway's wall clock) and `upMs` (up-time): every window
   * empty, and the last catch-up a whole input-buffer span ago. A host may forget such an account's windows once it has no
   * socket (review 2 of server-persistence, finding 9): a reconnect then gets what it would have had.
   */
  idle(nowMs: number, upMs: number): boolean {
    for (const w of Object.values(this.windows)) if (w.emptyAt() > nowMs) return false;
    return upMs - this.lastCatchUpMs >= WIRE_CONSTANTS.inputBufferMs;
  }
}

export interface ServerConfig {
  protocol?: number;
  /** The build this gateway serves, and older builds still accepted while they drain. */
  build: string;
  acceptBuilds?: readonly string[];
  defsHash: string;
  serverId: string;
  rules: UniverseRules;
  /** Random bytes for a nonce (the host's secure random source). */
  nonce: () => Uint8Array;
  budget?: BudgetOptions;
  /** True while the role is in standby (a stage move): every Hello is refused with 'standby'. */
  standby?: boolean;
}

/**
 * The host's answer to `verifyAuth`. `limits`: the account's rate windows (else the session keeps its own).
 * `budget`: the account's part of the downstream budget (`BudgetAccount`: the bucket, the burst and the
 * structure reserve go on where the account's last session left them; else they are this socket's).
 */
export type AuthResult =
  | { ok: true; accountId: string; callsign: string; session: string; liveTick: number; serverMs: number; upMs: number; limits?: AccountLimits; budget?: BudgetAccount }
  | { ok: false; reason: SessionRefusal; text: string; retryAfterMs?: number | null; queue?: { position: number; etaSeconds: number } | null };

/** The host's answer to `resume` (which carries the signature as well as the token). */
export type ResumeResult =
  | { ok: true; accountId: string; callsign: string; session: string; liveTick: number; serverMs: number; upMs: number; seat: WelcomeMessage['resumed']; limits?: AccountLimits; budget?: BudgetAccount }
  | { ok: false; reason?: 'resume' | 'auth' | 'rateLimited' | 'full'; text: string; retryAfterMs?: number | null };

/** What the host must check before it answers: the signature of nonce || serverId || build by the account's device key. */
export interface IdentityProof {
  accountId: string;
  signature: Uint8Array;
  nonce: Uint8Array;
  serverId: string;
  /** The CLIENT's build (from its Hello: the one it signed). */
  build: string;
  cpuScore: number | null;
  /** The session only looks on. */
  watching: boolean;
}

export type ServerAction =
  /** Encoded message records to send, in order, with their supersede keys (the driver frames them). */
  | { kind: 'send'; records: Uint8Array[]; keys: (string | null)[] }
  | { kind: 'close'; code: number; reason: string }
  | ({ kind: 'verifyAuth' } & IdentityProof)
  | ({ kind: 'resume'; session: string; relevantSeq: number | null } & IdentityProof)
  /** A client message for the universe (inputs: the accepted samples only). */
  | { kind: 'forward'; message: ClientMessage }
  /** The pilot lost the socket (U16): declared loss, a close, a refusal, an abort. */
  | { kind: 'lost'; info: CloseInfo }
  | { kind: 'phase'; phase: ServerPhase }
  /**
   * THIS SESSION WAS NOT SENT A STATE-FORM OUTCOME OF A MEMBER (the budget let it go: too many waited). The host
   * tells the island that it no longer knows what a replica holds of the member (`Island.replicaLost(vesselId)`):
   * the member's next outcome is then whole.
   */
  | { kind: 'replicaLost'; island: number; vesselId: string };

/** Why the server refused a client's message (kept for tests and logs). */
export interface ServerRefusalRecord {
  reason: SessionRefusal;
  detail: string;
}

export class ServerSession {
  phase: ServerPhase = 'awaitHello';
  private readonly cfg: ServerConfig;
  private readonly limits: WireLimits;
  private now = 0;
  private up = 0;
  private readonly actions: ServerAction[] = [];
  readonly handles = new HandleTableOut();
  readonly budget: DownstreamBudget;
  readonly inputs: InputBuffer;
  private account: AccountLimits;
  private nonce: Uint8Array | null = null;
  private hello: Extract<ClientMessage, { type: 'hello' }> | null = null;
  private handshakeCount = 0;
  /** Inputs up to this seq were applied by the session this one resumes (the host says so). */
  private resumeAfterSeq = 0;
  private openedAt = 0;
  private lastAckAt = 0;
  private lastFrameAt = 0;
  private lastSentAt = 0;
  private pingSeq = 0;
  /** The slot of the pilot's own vessel in the island's keys and deltas (`setOwnSlot`); null: not known. */
  private ownSlot: number | null = null;
  /** The host's wall clock less this session's clock, ms, as the welcome stated it; null before the welcome. */
  private wallOffset: number | null = null;
  /**
   * The last key offered: the slots of its members that are FAR from the pilot's own vessel, each member's
   * distance from that vessel, m (empty while the own slot is not known or not in the key), and the slots that
   * were LEFT OUT of it because their member's outcome was unsent (they stay out of the deltas against this key).
   */
  private keyView: { island: number; tick: number; far: Set<number>; dist: Map<number, number>; cut: Set<number>; ids: Map<number, string> | null; distById: Map<string, number>; ownId: string | null } | null = null;
  /** The vessel id of each entry of the key that is pushed next (`setKeyMembers`); null: the host named none. */
  private keyIds: readonly string[] | null = null;
  /** The members whose `outcome` was offered and may still wait in the budget: `island:vesselId` -> the island and the member's slot in the frames offered now. */
  private readonly outcomesOffered = new Map<string, { island: number; slot: number }>();
  /** The vessels the host called debris (`setDebris`): their outcomes take their turn after every other member's. */
  private readonly debris = new Set<string>();
  /** A `resync` was forwarded and the `islandEnter` that answers it is not offered yet: that enter is paid in full (`OfferInfo.enterCharged`). */
  private resyncAnswerDue = false;
  /** Outcomes the host named the ends of followings before they were offered (`setClosing`): `island:vesselId@tick`. */
  private readonly closing = new Set<string>();
  /** Vessels a `split` made, `island:vesselId`, with the split's stamp: the first outcome of each within a control tick of it is a record (`noteOperation`). */
  private readonly newborn = new Map<string, number>();
  /** Drops per kind waiting for their one `rateLimited` answer, and when the window ends. */
  private readonly drops = new Map<RateLimitedMessage['what'], { count: number; ids: number[]; until: number }>();

  accountId: string | null = null;
  callsign: string | null = null;
  session: string | null = null;
  /** The pilot's clock (for the stamp windows and the margin), set by the host. */
  clock: ClockState | null = null;
  subscriptions: Subscriptions = {};
  /** What the device asked for, held to what the rules allow; null before its `auth`. */
  rates: SessionRates | null = null;
  /** The page is hidden, as the universe was told. */
  away = false;
  /** What the page said last of it, which a full window holds back and never loses. */
  private awayAsked = false;
  /** When the page was hidden last. */
  private awayFrom = -Infinity;
  /** Refusals this side made, newest last. */
  readonly refusals: ServerRefusalRecord[] = [];
  /** Requests handled, by id (bounded: the last `requestMemory`), with their answer once known. */
  private readonly seen = new Map<number, ServerMessage | null>();
  readonly dropped: Record<LimitedKind | 'repeats' | 'stamp', number> = { input: 0, act: 0, time: 0, enter: 0, manage: 0, goal: 0, view: 0, want: 0, rates: 0, away: 0, resync: 0, subscribe: 0, quick: 0, target: 0, names: 0, ping: 0, timeSync: 0, repeats: 0, stamp: 0 };
  /** `resync` requests forwarded, by the reason the client gave. */
  readonly resyncs: Record<Extract<ClientMessage, { type: 'resync' }>['reason'], number> = { ring: 0, checksum: 0, bound: 0, operation: 0 };

  constructor(cfg: ServerConfig, nowMs: number, upMs: number) {
    this.cfg = cfg;
    this.limits = wireLimits(cfg.rules);
    this.now = nowMs;
    this.up = upMs;
    this.openedAt = nowMs;
    this.lastFrameAt = nowMs;
    this.lastSentAt = nowMs;
    this.budget = new DownstreamBudget({ ...budgetOptionsOf(this.limits), ...cfg.budget });
    this.inputs = new InputBuffer(this.limits.inputsPerSecond);
    this.account = new AccountLimits(cfg.rules);
  }

  drain(): ServerAction[] {
    return this.actions.splice(0, this.actions.length);
  }

  nextDeadline(): number | null {
    if (this.phase === 'closed') return null;
    const d = [this.lastFrameAt + this.cfg.rules.disconnect.lossTimeout * 1000, this.lastSentAt + this.cfg.rules.disconnect.pingInterval * 1000];
    if (this.phase !== 'online') d.push(this.openedAt + WIRE_CONSTANTS.handshakeTimeoutMs);
    if (this.budget.waitingCount > 0) d.push(this.now + ACK_MAX_DELAY_MS);
    if (this.phase === 'online' && this.inputs.hasAck(this.now)) d.push(Math.max(this.now, this.lastAckAt + ACK_MAX_DELAY_MS));
    for (const v of this.drops.values()) d.push(v.until);
    const away = this.phase === 'online' ? this.awayDue() : null;
    if (away !== null) d.push(away);
    return Math.min(...d);
  }

  /** Time passes: `nowMs` the gateway's wall clock, `upMs` the directory up-time. */
  tick(nowMs: number, upMs: number): void {
    this.now = nowMs;
    this.up = upMs;
    if (this.phase === 'closed') return;
    // Deadlines are compared as `now >= base + interval`, exactly as nextDeadline() computes them.
    if (this.phase !== 'online' && nowMs >= this.openedAt + WIRE_CONSTANTS.handshakeTimeoutMs) {
      this.refuse('timeout', 'the handshake did not finish in time');
      return;
    }
    if (nowMs >= this.lastFrameAt + this.cfg.rules.disconnect.lossTimeout * 1000) {
      this.close(CLOSE.lost, 'declared loss: no frame for the loss timeout');
      return;
    }
    if (nowMs >= this.lastSentAt + this.cfg.rules.disconnect.pingInterval * 1000) this.queue({ type: 'ping', seq: ++this.pingSeq });
    // Acknowledgements ride with the next key or delta; with none within a control tick they go alone.
    if (this.phase === 'online' && this.inputs.hasAck(nowMs) && nowMs >= this.lastAckAt + ACK_MAX_DELAY_MS) this.queueAck();
    this.reportDrops(false);
    if (this.phase === 'online') this.turnAway();
    this.inputs.prune(nowMs);
    this.flush();
  }

  // ------------------------------------------------------------------------------------- client side

  messages(list: readonly ClientMessage[]): void {
    if (this.phase === 'closed') return;
    this.lastFrameAt = this.now;
    let samples = 0;
    for (const m of list) if (m.type === 'input') samples += m.samples.length;
    if (samples > this.limits.inputSamplesPerFrame) {
      this.refuse('rateLimited', `${samples} input samples in one frame`);
      return;
    }
    for (const m of list) {
      if ((this.phase as ServerPhase) === 'closed') return;
      this.onMessage(m);
    }
    this.flush();
  }

  malformed(error: DecodeError): void {
    this.refuse('malformed', `${error.code} at ${error.offset} in ${error.where}`);
  }

  transportClosed(info: CloseInfo): void {
    if (this.phase === 'closed') return;
    const wasOnline = this.phase === 'online';
    this.setPhase('closed');
    if (wasOnline) this.out({ kind: 'lost', info });
  }

  /** Close the socket at once, for a reason of the server's own (the driver after an internal error, a slow consumer). */
  abort(code: number, reason: string): void {
    this.close(code, reason);
  }

  // ------------------------------------------------------------------------------------- host side

  authResult(r: AuthResult): void {
    if (this.phase !== 'verifying') return;
    if (!r.ok) {
      this.refuse(r.reason, r.text, r.retryAfterMs ?? null, r.queue ?? null);
      return;
    }
    if (r.limits) this.account = r.limits;
    if (r.budget) this.budget.adopt(r.budget, this.now);
    this.welcome(r.accountId, r.callsign, r.session, r.liveTick, r.serverMs, r.upMs, null);
  }

  resumeResult(r: ResumeResult): void {
    if (this.phase !== 'resuming') return;
    if (!r.ok) {
      this.refuse(r.reason ?? 'resume', r.text, r.retryAfterMs ?? null);
      return;
    }
    if (r.limits) this.account = r.limits;
    if (r.budget) this.budget.adopt(r.budget, this.now);
    this.resumeAfterSeq = r.seat?.lastInputSeq ?? 0;
    // The resumed client sends the inputs the outage swallowed once: admitted beyond the input rate, once per
    // input-buffer span per account (a reconnect loop gets no second catch-up).
    if (this.up - this.account.lastCatchUpMs >= WIRE_CONSTANTS.inputBufferMs) {
      this.account.lastCatchUpMs = this.up;
      this.inputs.grantBurst(Math.ceil((this.limits.inputsPerSecond * WIRE_CONSTANTS.inputBufferMs) / 1000));
    }
    this.welcome(r.accountId, r.callsign, r.session, r.liveTick, r.serverMs, r.upMs, r.seat);
  }

  /** What an `enter` came to. */
  entered(reqId: number, result: EnteredMessage['result']): void {
    this.answer(reqId, { type: 'entered', reqId, result });
  }

  /** An `enter` waits for a pad. */
  enterQueued(m: Omit<EnterQueuedMessage, 'type'>): void {
    this.push({ type: 'enterQueued', ...m });
  }

  /** The answer to an act, a time request, whatever was managed, or an exit. */
  commandResult(cmdId: number, ok: boolean, appliedTick: number | null, reason: string | null, alternative: Extract<ServerMessage, { type: 'commandResult' }>['alternative'] = null, founded?: string): void {
    this.answer(cmdId, { type: 'commandResult', cmdId, ok, appliedTick, reason, alternative, ...(founded === undefined ? {} : { founded }) });
  }

  /** The pilot's clock changed (the stamp windows and the margin are measured on it). */
  setClock(clock: ClockState): void {
    this.clock = clock;
  }

  /**
   * The slot of the pilot's OWN vessel in the keys and deltas of its island (the vessel's index in the island's
   * member order), or null when the pilot has none. With it the session sends the members farther than
   * `limits.deltaNearDistance` from that vessel (between the positions of the last key) in deltas of their own,
   * which give way before the near members' do (the budget's levels 5 and 7). The host sets it when it seats
   * the pilot in an island and whenever the island's member order changes; it takes effect with the next key.
   * While it is null every member is NEAR: no delta is cut.
   */
  setOwnSlot(slot: number | null): void {
    this.ownSlot = slot;
  }

  /**
   * THE MEMBERS OF THE KEY THAT IS PUSHED NEXT, BY ID: `vesselIds[i]` is the vessel of the key's `vessels[i]` (the
   * universe's `KeyFrame.vesselIds`). The host says it before it pushes a key (as it says the own slot). With it
   * the session knows which member a slot of that key, and of every delta against it, IS: it withholds the poses
   * of a member whose outcome is unsent by the member's id, gives the pilot's own craft the first turn by its
   * id and ranks the others by theirs. A host that names none is served by the slots the outcomes named
   * (`unsentSlots`).
   */
  setKeyMembers(vesselIds: readonly string[]): void {
    this.keyIds = vesselIds;
  }

  /**
   * These vessels are DEBRIS (no craft anybody can sit in): among the outcomes that wait, theirs take their turn
   * after every other member's. The host says so before it pushes an outcome of one (a host that never does has
   * every member ranked by its distance alone). The set is the session's and is bounded: it is emptied when it
   * has grown past `DEBRIS_KEPT` names.
   */
  setDebris(vesselIds: readonly string[]): void {
    if (this.debris.size + vesselIds.length > DEBRIS_KEPT) this.debris.clear();
    for (const id of vesselIds) this.debris.add(id);
  }

  /**
   * THE ENDS OF FOLLOWINGS (the lead's decision point 1): each named outcome - an island's
   * number, a member, a stamp - is THE LAST OUTCOME THE ISLAND REPORTED OF THE MEMBER BEFORE ITS WORD ON IT WENT NULL,
   * and is a RECORD (budget.ts, "RECORDS AND POSITIONS"). The host says it before it pushes the frame that may carry
   * the outcome; one that waits in the budget already (the word went null after it was offered) is named a record
   * there (`DownstreamBudget.promote`); one not yet offered is a record when it is. The names are the session's and
   * bounded (`CLOSING_KEPT`).
   */
  setClosing(marks: readonly { island: number; vesselId: string; tick: number }[]): void {
    for (const c of marks) {
      const member = `${c.island}:${c.vesselId}`;
      if (this.budget.promote(member, c.tick)) continue;
      if (this.closing.size >= CLOSING_KEPT) this.closing.clear();
      this.closing.add(`${member}@${c.tick}`);
    }
  }

  /**
   * The shard applied input `seq` at `tick`: acknowledged with the next key or delta. `atOnce`: the island stood at
   * the stamp or past it and applied the input within the call (it is acknowledged under `late`, whatever the
   * tick); else it waited in the island's queue for its stamp. False when this session does not hold that input.
   */
  inputApplied(seq: number, tick: number, atOnce = false): boolean {
    return this.inputs.applied(seq, tick, atOnce);
  }

  /**
   * The shard did NOT take input `seq` (its sender did not hold that station at its tick, or the directory or the island's
   * holder refused it): it will never be applied, and the client is told at once (`inputDropped`). False when this session does
   * not hold that input.
   */
  inputRefused(seq: number, reason: 'refused' | 'station' = 'refused'): boolean {
    if (!this.inputs.refused(seq, reason)) return false;
    if (this.phase === 'online') {
      this.queueDropped(null);
      this.flush();
    }
    return true;
  }

  /** Send a message downstream (through the budget; keys and deltas take the input acknowledgement first). */
  push(m: ServerMessage): void {
    if (this.phase !== 'online') return;
    // AN OUTCOME WAITS FOR THE FLUSH OF WHAT FOLLOWS IT (the next message pushed, or the next tick: a control tick
    // at most): the outcomes of one tick are offered one after another, and their order under the budget is
    // their rank, never their arrival, which a flush after each would make of it.
    if (m.type === 'islandOp' && m.body.op === 'outcome') {
      this.queue(m);
      return;
    }
    if (m.type === 'islandKey' || m.type === 'islandDelta') {
      // (A frame is cut by the outcomes that are UNSENT when it is offered: what can leave leaves first.)
      this.flush();
      this.queueAck();
    }
    this.queue(m);
    this.flush();
  }

  /** Another session of the account attached: this one is told and closed. */
  takeOver(text = 'This account is flying in another session.'): void {
    if (this.phase === 'closed') return;
    this.queue({ type: 'takenOver', text });
    this.flush(true);
    this.close(CLOSE.takenOver, 'taken over');
  }

  /** End the session in order (a drain, maintenance). */
  end(reason: 'drain' | 'maintenance', text: string): void {
    if (this.phase === 'closed') return;
    this.queue({ type: 'bye', reason, text });
    this.flush(true);
    this.close(CLOSE.goingAway, reason);
  }

  /** The inputs of the last `inputBufferMs` with their applied ticks (for a recovering shard). */
  retainedInputs() {
    return this.inputs.retained();
  }

  /** The tick of the pilot's clock now (0 without a clock). */
  clockTick(): number {
    return this.clock ? clockTickAt(this.clock, this.up) : 0;
  }

  // ------------------------------------------------------------------------------------- internals

  private onMessage(m: ClientMessage): void {
    // Before the welcome a ping only proves the socket alive (it costs no answer: the server's own idle pings
    // keep the client's side alive); after it, pings are answered at the rules' rate.
    if (m.type === 'ping') {
      if (this.phase !== 'online') return;
      if (this.account.windows.ping.admit(this.now)) this.queue({ type: 'pong', seq: m.seq });
      else this.dropped.ping++;
      return;
    }
    if (m.type === 'pong') return;
    if (this.phase !== 'online' && ++this.handshakeCount > this.limits.handshakeMessages) {
      this.refuse('rateLimited', 'too many messages before the welcome');
      return;
    }
    if (m.type === 'timeSync') {
      if (this.phase !== 'online') return this.refuse('outOfOrder', 'timeSync before the welcome');
      if (this.account.windows.timeSync.admit(this.now)) this.queue({ type: 'timeSyncReply', seq: m.seq, clientMs: m.clientMs, serverRecvMs: this.now, serverSendMs: this.now, upMs: this.up });
      else this.dropped.timeSync++;
      return;
    }
    if (m.type === 'bye') {
      this.out({ kind: 'forward', message: m });
      this.close(CLOSE.normal, 'client left');
      return;
    }
    switch (this.phase) {
      case 'awaitHello':
        if (m.type !== 'hello') return this.refuse('outOfOrder', `${m.type} before hello`);
        return this.onHello(m);
      case 'challenged': {
        if (m.type !== 'auth') return this.refuse('outOfOrder', `${m.type} during the handshake`);
        const hello = this.hello!;
        this.rates = ratesInForce(m.rates, this.limits);
        const proof: IdentityProof = { accountId: m.accountId, signature: m.signature, nonce: this.nonce!, serverId: this.cfg.serverId, build: hello.build, cpuScore: hello.cpuScore, watching: m.rates.kind === 'watch' };
        if (hello.resume) {
          this.setPhase('resuming');
          this.out({ kind: 'resume', session: hello.resume.session, relevantSeq: hello.resume.relevantSeq, ...proof });
        } else {
          this.setPhase('verifying');
          this.out({ kind: 'verifyAuth', ...proof });
        }
        return;
      }
      case 'verifying':
      case 'resuming':
        return this.refuse('outOfOrder', `${m.type} while the handshake is checked`);
      case 'online':
        return this.onSessionMessage(m);
      default:
        return;
    }
  }

  private onHello(m: Extract<ClientMessage, { type: 'hello' }>): void {
    if (this.cfg.standby) return this.refuse('standby', 'This server is in standby; try the next.');
    if (m.protocol !== (this.cfg.protocol ?? WIRE_PROTOCOL_VERSION)) return this.refuse('protocol', 'A new version is ready.');
    if (m.build !== this.cfg.build && !(this.cfg.acceptBuilds ?? []).includes(m.build)) return this.refuse('build', 'A new version is ready.');
    if (m.defsHash !== this.cfg.defsHash) return this.refuse('defsHash', 'A new version is ready.');
    // A new session and a resume alike prove the device key over a fresh nonce.
    this.hello = m;
    this.nonce = this.cfg.nonce();
    this.setPhase('challenged');
    this.queue({ type: 'challenge', nonce: this.nonce, serverId: this.cfg.serverId });
  }

  private welcome(accountId: string, callsign: string, session: string, liveTick: number, serverMs: number, upMs: number, seat: WelcomeMessage['resumed']): void {
    this.accountId = accountId;
    this.callsign = callsign;
    this.session = session;
    this.wallOffset = serverMs - this.now;
    this.setPhase('online');
    this.takeRates(this.rates!);
    this.queue({ type: 'welcome', session, serverMs, upMs, liveTick, callsign, rates: this.rates!, resumed: seat });
    this.flush();
  }

  /** The rates in force from now on: the budget's here, and the universe's for what it samples. */
  private takeRates(rates: SessionRates): void {
    this.rates = rates;
    this.budget.ask(rates.budget, rates.islandHz);
    this.out({ kind: 'forward', message: { type: 'rates', rates } });
  }

  /**
   * The ticks a stamp may name on the pilot's clock: [clock(up) - inputBufferMs, clock(up) + roundTripAllowance]; null without
   * a clock. While the clock stands (flights wait for a pilot) an order is for the tick it goes on with, so the allowance counts
   * in ticks as at 1x: nothing a pilot does meanwhile is refused.
   */
  private stampWindow(): { min: number; max: number; tick: number; rate: number } | null {
    const c = this.clock;
    if (!c) return null;
    const tick = clockTickAt(c, this.up);
    const allowance = this.cfg.rules.time.roundTripAllowance;
    const max = Math.max(tick + Math.ceil(allowance * TICKS_PER_SECOND), clockTickAt({ ...c, untilTick: null }, this.up + allowance * 1000));
    const rate = c.pending && this.up >= c.pending.upMs ? c.pending.rate : c.rate;
    const min = tick - Math.ceil((Math.max(rate, 0) * TICKS_PER_SECOND * WIRE_CONSTANTS.inputBufferMs) / 1000);
    return { min, max, tick, rate };
  }

  private onSessionMessage(m: ClientMessage): void {
    if (this.rates!.kind === 'watch' && !WATCHER_MESSAGES.includes(m.type)) return this.refuse('kind', 'A session that only watches cannot do that.');
    switch (m.type) {
      case 'hello':
      case 'auth':
        return this.refuse('outOfOrder', `${m.type} after the welcome`);
      case 'input': {
        if (m.presence) {
          // (Counted on the axis people move on, and nobody has a body to move.)
          this.inputs.spend(m, 'station');
          this.queueDropped(null);
          return;
        }
        const win = this.stampWindow();
        const fresh = m.samples.filter((s) => s.seq > this.resumeAfterSeq);
        if (fresh.length !== m.samples.length) this.dropped.repeats += m.samples.length - fresh.length;
        if (!win) {
          this.inputs.spend({ type: 'input', presence: false, samples: fresh }, 'noClock');
          this.queueDropped(null);
          return;
        }
        this.inputs.useWindow(this.account.windows.input);
        const before = this.inputs.stats.dropped.rate;
        const accepted = this.inputs.accept({ type: 'input', presence: false, samples: fresh }, this.now, win.tick, win.rate, win.max, win.min);
        const rated = this.inputs.stats.dropped.rate - before;
        if (rated > 0) this.noteDrop('input', rated, []);
        // What was not placed is said AT ONCE (protocol 7): the client flies on those levers until it hears.
        this.queueDropped(win.tick);
        if (accepted.length) this.out({ kind: 'forward', message: { type: 'input', presence: false, samples: accepted } });
        return;
      }
      case 'resync':
        // Answered by the `islandEnter` of the session's next frame, WHICH IS PAID IN FULL from the session's budget: with the
        // enter's free allowance a client that asks again twice a second would get an island's bytes the budget never charged.
        if (!this.admitsEnter('resync', [])) return;
        this.resyncs[m.reason]++;
        this.resyncAnswerDue = true;
        this.out({ kind: 'forward', message: m });
        return;
      case 'act':
      case 'time': {
        // The rate first: a request repeated past the limit is not answered from memory either. (A time request is counted
        // as the directory counts it: what slows or stops time never, the ladder climbed key by key as one walk; request -27.)
        const admitted = m.type === 'time' ? this.account.time.admit(m.request, this.now) : this.account.windows.act.admit(this.now);
        if (!admitted) return this.noteDrop(m.type, 1, [m.cmdId]);
        if (this.repeat(m.cmdId)) return;
        // ARCHITECTURE 26: a stamp beyond clock(up) + roundTripAllowance is refused. A late request is re-timed
        // by the universe, never refused for being late (6.2): an island at rest can stand behind any stamp and would take
        // an old one at its word, so an act older than any lever that is still taken is for now.
        const win = this.stampWindow();
        if (!win || m.tick > win.max) {
          this.dropped.stamp++;
          this.commandResult(m.cmdId, false, null, win ? 'The request is stamped outside the time window.' : 'No clock: the request cannot be applied.');
          return;
        }
        this.out({ kind: 'forward', message: m.type === 'act' && m.tick < win.min ? { ...m, tick: win.tick } : m });
        return;
      }
      case 'enter':
        if (!this.admitsEnter('enter', [m.reqId])) return;
        if (this.repeat(m.reqId)) return;
        this.out({ kind: 'forward', message: m });
        return;
      case 'exit':
        if (!this.account.windows.enter.admit(this.now)) return this.noteDrop('enter', 1, [m.reqId]);
        if (this.repeat(m.reqId)) return;
        this.out({ kind: 'forward', message: m });
        return;
      case 'enterCancel':
        if (!this.account.windows.enter.admit(this.now)) return this.noteDrop('enter', 1, [m.reqId]);
        this.out({ kind: 'forward', message: m });
        return;
      case 'manage':
      case 'goal':
        if (!this.account.windows[m.type].admit(this.now)) return this.noteDrop(m.type, 1, [m.cmdId]);
        if (this.repeat(m.cmdId)) return;
        this.out({ kind: 'forward', message: m });
        return;
      case 'rates':
        // (What a session is for does not change in it.)
        if (!this.account.windows.rates.admit(this.now)) return this.noteDrop('rates', 1, []);
        this.takeRates(ratesInForce({ ...m.rates, kind: this.rates!.kind }, this.limits));
        return;
      case 'away':
        // (Nobody looks, so nothing is sent: the page connects again when it is shown.)
        if (this.rates!.kind === 'watch') return m.on ? this.close(CLOSE.normal, 'nobody is looking') : undefined;
        this.awayAsked = m.on;
        this.turnAway();
        return;
      case 'subscribe':
        if (!this.account.windows.subscribe.admit(this.now)) return this.noteDrop('subscribe', 1, []);
        this.subscriptions = { ...this.subscriptions, ...m.change };
        this.out({ kind: 'forward', message: m });
        return;
      case 'names':
        if (!this.account.windows.names.admit(this.now) || m.vessels.length + m.accounts.length > this.limits.namesPerRequest) return this.noteDrop('names', 1, []);
        this.out({ kind: 'forward', message: m });
        return;
      case 'quick':
      case 'target':
      case 'view':
      case 'want':
        if (!this.account.windows[m.type].admit(this.now)) return this.noteDrop(m.type, 1, []);
        this.out({ kind: 'forward', message: m });
        return;
      default:
        return;
    }
  }

  /** When the page's last word on whether anybody looks may be passed on; null: it was. (Who comes back is sent the island whole, which a slowed account waits for.) */
  private awayDue(): number | null {
    if (this.awayAsked === this.away) return null;
    return Math.max(this.account.windows.away.nextFreeAt(this.now), this.awayAsked ? 0 : this.now + this.budget.enterWaitMs(this.now));
  }

  private turnAway(): void {
    const due = this.awayDue();
    if (due === null || due > this.now || !this.account.windows.away.admit(this.now)) return;
    this.away = this.awayAsked;
    if (this.away) this.awayFrom = this.now;
    // (A page that is hidden and shown in turn is sent no island beside its budget.)
    else if (this.now - this.awayFrom < AWAY_FREE_MS && this.keyView !== null) this.resyncAnswerDue = true;
    this.out({ kind: 'forward', message: { type: 'away', on: this.away } });
  }

  /** Whether a request may go on that is answered with an island sent whole: within the seat window, and by a slowed account once it has paid for the last one. */
  private admitsEnter(what: 'enter' | 'resync', ids: number[]): boolean {
    const wait = this.budget.enterWaitMs(this.now);
    if (wait === 0 && this.account.windows[what].admit(this.now)) return true;
    this.noteDrop(what, 1, ids, this.now + wait);
    return false;
  }

  /** Count a drop; its one `rateLimited` answer goes when the window that caused it ends, or at `until` if that is later. */
  private noteDrop(what: RateLimitedMessage['what'], n: number, ids: number[], until = 0): void {
    this.dropped[what] += n;
    let d = this.drops.get(what);
    if (!d) {
      d = { count: 0, ids: [], until: Math.max(until, this.account.windows[what].nextFreeAt(this.now)) };
      this.drops.set(what, d);
    }
    d.count += n;
    for (const id of ids) if (d.ids.length < 64) d.ids.push(id);
  }

  /** Send the `rateLimited` answers of the windows that ended (all of them when `all`). */
  private reportDrops(all: boolean): void {
    for (const [what, d] of this.drops) {
      if (!all && this.now < d.until) continue;
      this.drops.delete(what);
      this.queue({ type: 'rateLimited', what, dropped: d.count, ids: d.ids, retryAfterMs: Math.max(0, d.until - this.now) });
    }
  }

  /** True (and the cached answer re-sent, if any) when request `id` was seen before. */
  private repeat(id: number): boolean {
    if (!this.seen.has(id)) {
      this.seen.set(id, null);
      if (this.seen.size > WIRE_CONSTANTS.requestMemory) this.seen.delete(this.seen.keys().next().value!);
      return false;
    }
    this.dropped.repeats++;
    const answer = this.seen.get(id);
    if (answer) this.queue(answer);
    return true;
  }

  private answer(id: number, m: ServerMessage): void {
    if (this.seen.has(id)) this.seen.set(id, m);
    this.push(m);
  }

  private queueAck(): void {
    const ack = this.inputs.takeAck(this.now);
    if (!ack) return;
    this.lastAckAt = this.now;
    this.queue(ack);
  }

  /** Tell the samples dropped since the last call (`inputDropped`); `clockTick`: the pilot's clock when the session looked, null without one. */
  private queueDropped(clockTick: number | null): void {
    const ranges = this.inputs.takeDropped();
    if (!ranges) return;
    for (let i = 0; i < ranges.length; i += MAX_DROP_RANGES) this.queue({ type: 'inputDropped', clockTick, ranges: ranges.slice(i, i + MAX_DROP_RANGES) });
  }

  private refuse(reason: SessionRefusal, text: string, retryAfterMs: number | null = null, queue: { position: number; etaSeconds: number } | null = null): void {
    if (this.phase === 'closed') return;
    this.refusals.push({ reason, detail: text });
    this.queue({ type: 'refused', reason, text, retryAfterMs, queue });
    this.flush(true);
    this.close(CLOSE.refused, reason);
  }

  /** Close the socket; a pilot who was online has lost it (U16), unless the account moved to another session. */
  private close(code: number, reason: string): void {
    if (this.phase === 'closed') return;
    const wasOnline = this.phase === 'online';
    this.setPhase('closed');
    this.out({ kind: 'close', code, reason });
    if (wasOnline && code !== CLOSE.takenOver) this.out({ kind: 'lost', info: { code, reason, clean: code === CLOSE.normal } });
  }

  private setPhase(p: ServerPhase): void {
    if (this.phase === p) return;
    this.phase = p;
    this.out({ kind: 'phase', phase: p });
  }

  /** Offer a message to the budget: a delta of an island with far members as its near part and its far part. */
  private queue(m: ServerMessage): void {
    if (m.type === 'ships' && m.removed !== undefined) m = { ...m, removed: this.boundRemoved(m.removed) };
    if (m.type === 'islandOp') {
      const noted = this.noteOperation(m);
      this.offer(m, supersedeKey(m), noted.rank, noted.alsoNames, noted.own, noted.record);
      // A member whose state-form outcomes the budget let go (too many waited): the host tells the island, whose
      // next outcome of the member is whole ("deliver each, or call `replicaLost`").
      for (const member of this.budget.takeLost()) {
        const at = member.indexOf(':');
        this.out({ kind: 'replicaLost', island: Number(member.slice(0, at)), vesselId: member.slice(at + 1) });
      }
      return;
    }
    if (m.type === 'islandKey') {
      this.classify(m);
      // NO POSE AHEAD OF AN OUTCOME: the members whose outcome this session has not been sent are left out of the key.
      const held = this.unsentSlots(m.island, this.keyView!);
      if (held !== null) {
        const vessels = m.vessels.filter((v) => !held.has(v.slot));
        this.budget.stats.posesWithheld += m.vessels.length - vessels.length;
        this.keyView!.cut = held;
        m = { ...m, vessels };
      }
      this.offer(m, supersedeKey(m));
      return;
    }
    const view = this.keyView;
    // A control frame names one member and is no 'latest' record: it is offered whole, near or far (protocol 7).
    if (m.type === 'islandDelta' && !isControlFrame(m)) {
      const ofView = view !== null && view.island === m.island && view.tick === m.keyTick ? view : null;
      // ... and out of the deltas: while the outcome waits, and for as long as the delta's key does not hold the member.
      const held = this.unsentSlots(m.island, ofView);
      // (A delta that loses members is still sent, with those it keeps, be it none: the stream of the island's
      // frames keeps its rate and its ticks while an outcome waits.)
      let cutSome = false;
      if (held !== null || (ofView !== null && ofView.cut.size > 0)) {
        const vessels = m.vessels.filter((v) => !(held !== null && held.has(v.slot)) && !(ofView !== null && ofView.cut.has(v.slot)));
        cutSome = vessels.length !== m.vessels.length;
        this.budget.stats.posesWithheld += m.vessels.length - vessels.length;
        if (cutSome) m = { ...m, vessels };
      }
      if (ofView !== null && ofView.far.size > 0) {
        // A delta lists the vessels it carries: each part is a delta against the same key, under a key of its own.
        const near = m.vessels.filter((v) => !ofView.far.has(v.slot));
        const far = m.vessels.filter((v) => ofView.far.has(v.slot));
        if (near.length > 0 || cutSome) this.offer({ ...m, vessels: near }, supersedeKey(m));
        if (far.length > 0) this.offer({ ...m, vessels: far }, farDeltaKey(m.island));
        return;
      }
    }
    this.offer(m, supersedeKey(m));
  }

  /**
   * An operation is offered. An `outcome`: its member is remembered with its slot (its poses are withheld while
   * the outcome waits) and its RANK among the waiting outcomes is returned: the pilot's own craft first, then
   * the members by their distance from it between the positions of the last key (one the key does not hold
   * after those), debris after every other member. An operation that takes a slot out of the member order
   * (`remove`, the `other` of a `merge`) moves the remembered slots behind it down, as it moves the island's.
   *
   * A `capture`, a `release` and a `merge` change what a replica holds of TWO members and carry the id of one
   * (`vesselId`: the first; the second by its slot alone): the member whose outcome waits at the second's slot is
   * returned in `alsoNames`, so that the budget pins that outcome before the operation as it pins the first's
   * (an operation applies to the state the waiting outcome of EVERY member it names establishes).
   */
  private noteOperation(m: Extract<ServerMessage, { type: 'islandOp' }>): { rank?: number; alsoNames?: string[]; own?: boolean; record?: boolean } {
    const body = m.body;
    const view = this.keyView !== null && this.keyView.island === m.island ? this.keyView : null;
    if (body.op === 'outcome') {
      // (What is remembered by slot is forgotten when its outcome has gone: here, where the host names its keys' members and nothing else looks.)
      if (this.outcomesOffered.size >= 256) for (const member of this.outcomesOffered.keys()) if (!this.budget.outcomeWaits(member)) this.outcomesOffered.delete(member);
      const member = `${m.island}:${m.vesselId}`;
      this.outcomesOffered.set(member, { island: m.island, slot: body.slot });
      // A RECORD OR A POSITION (budget.ts, "RECORDS AND POSITIONS"): what ends or changes what the member is - a kind that
      // changes it, the first outcome of a vessel a split made (within a control tick of the split: the island writes a
      // new vessel's outcome at the control tick after its step), the end of a following the host named.
      const bornAt = this.newborn.get(member);
      if (bornAt !== undefined) this.newborn.delete(member);
      const born = bornAt !== undefined && m.tick - bornAt <= CONTROL_TICK_STEPS;
      const closing = this.closing.delete(`${member}@${m.tick}`);
      const record = born || closing || body.outcomes.some((k) => RECORD_KINDS.has(k));
      // (BY THE VESSEL'S ID where the host named the last key's members: a slot is the member order's at the
      // operation's tick, and the order changes with every member that leaves.)
      if (view !== null && view.ids !== null) {
        if (m.vesselId === view.ownId) return { rank: 0, own: true, record };
        return { rank: (this.debris.has(m.vesselId) ? 2 : 1) * RANK_TIER + (view.distById.get(m.vesselId) ?? RANK_UNKNOWN_DISTANCE), record };
      }
      if (this.ownSlot !== null && body.slot === this.ownSlot) return { rank: 0, own: true, record };
      const distance = view !== null ? view.dist.get(body.slot) : undefined;
      return { rank: (this.debris.has(m.vesselId) ? 2 : 1) * RANK_TIER + (distance ?? RANK_UNKNOWN_DISTANCE), record };
    }
    if (body.op === 'split') {
      if (this.newborn.size + body.newVesselIds.length > NEWBORN_KEPT) this.newborn.clear();
      for (const id of body.newVesselIds) if (id !== m.vesselId) this.newborn.set(`${m.island}:${id}`, m.tick);
    }
    // AN OPERATION OF THE PILOT'S OWN CRAFT (a part of it destroyed, it split, it was captured): by the vessel's id
    // where the host named the last key's members, else by the slot the body names. The budget never holds it
    // behind another member's outcome nor for the bucket (budget.ts, "THE OWN CRAFT").
    const own =
      view !== null && view.ids !== null && view.ownId !== null
        ? m.vesselId === view.ownId
        : this.ownSlot !== null && ((body.op === 'split' || body.op === 'destroy' || body.op === 'replace' || body.op === 'pose' || body.op === 'remove') ? body.slot === this.ownSlot : body.op === 'merge' ? body.base === this.ownSlot || body.other === this.ownSlot : body.op === 'capture' || body.op === 'release' ? body.a === this.ownSlot || body.b === this.ownSlot : false);
    const seconds = body.op === 'merge' ? [body.base, body.other] : body.op === 'capture' || body.op === 'release' ? [body.a, body.b] : [];
    let alsoNames: string[] | undefined;
    if (view !== null && view.ids !== null) {
      for (const slot of seconds) {
        const id = view.ids.get(slot);
        if (id !== undefined && this.budget.outcomeWaits(`${m.island}:${id}`)) (alsoNames ??= []).push(`${m.island}:${id}`);
      }
    } else for (const [member, at] of this.outcomesOffered) if (at.island === m.island && seconds.includes(at.slot)) (alsoNames ??= []).push(member);
    const gone = body.op === 'remove' ? body.slot : body.op === 'merge' ? body.other : null;
    if (gone !== null) {
      for (const [member, at] of this.outcomesOffered) {
        if (at.island !== m.island) continue;
        if (at.slot === gone) this.outcomesOffered.delete(member);
        else if (at.slot > gone) at.slot--;
      }
    }
    return { ...(alsoNames ? { alsoNames } : {}), ...(own ? { own: true } : {}) };
  }

  /**
   * The slots of a frame of `island` whose member's outcome is UNSENT (it still waits in the budget for its turn);
   * null when there is none. BY THE VESSEL'S ID where the host named the members of the frame's key
   * (`setKeyMembers`: the truth of that key and of every delta against it; request server-persistence-8: a
   * `destroy` that leaves nothing of its vessel takes the member out of the island, a `split` adopts pieces, and
   * a slot remembered from the outcome's own tick is then another member's). Without the key's members, by the
   * slot the outcome named, moved by the operations that state a slot's end (`withheld`): right until a member
   * leaves in another way.
   */
  private unsentSlots(island: number, view: { ids: Map<number, string> | null } | null): Set<number> | null {
    if (view === null || view.ids === null) return this.withheld(island);
    if (this.budget.outcomesWaiting === 0) return null;
    let out: Set<number> | null = null;
    for (const [slot, id] of view.ids) if (this.budget.outcomeWaits(`${island}:${id}`)) (out ??= new Set()).add(slot);
    return out;
  }

  /** The slots of `island` whose member's outcome is unsent, by the slot each outcome named; null when there is none. */
  private withheld(island: number): Set<number> | null {
    if (this.outcomesOffered.size === 0) return null;
    let out: Set<number> | null = null;
    for (const [member, at] of this.outcomesOffered) {
      if (!this.budget.outcomeWaits(member)) {
        this.outcomesOffered.delete(member);
        continue;
      }
      if (at.island === island) (out ??= new Set()).add(at.slot);
    }
    return out;
  }

  /**
   * The removed craft a `ships` message carries (`ShipsMessage.removed`), whatever the host hands over: none
   * older than `expiry.accountRetention` on the wall clock the welcome stated, and of the rest the newest
   * `WIRE_CONSTANTS.removedShipsMax`, oldest first (craft removed at the same instant keep the order handed).
   */
  private boundRemoved(removed: readonly RemovedShip[]): RemovedShip[] {
    const oldest = this.wallOffset === null ? -Infinity : this.now + this.wallOffset - this.cfg.rules.expiry.accountRetention * 1000;
    const kept = removed.filter((r) => r.removedWallMs >= oldest).sort((a, b) => a.removedWallMs - b.removedWallMs);
    const max = WIRE_CONSTANTS.removedShipsMax;
    return kept.length > max ? kept.slice(kept.length - max) : kept;
  }

  /** The members of a key that are FAR from the pilot's own vessel (none while its slot is not known, or not in the key). */
  private classify(key: IslandKeyMessage): void {
    const far = new Set<number>();
    const dist = new Map<number, number>();
    const own = this.ownSlot === null ? undefined : key.vessels.find((v) => v.slot === this.ownSlot);
    if (own) {
      const reach = this.limits.deltaNearDistance;
      for (const v of key.vessels) {
        const dx = v.pos.x - own.pos.x;
        const dy = v.pos.y - own.pos.y;
        const dz = v.pos.z - own.pos.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        dist.set(v.slot, Math.sqrt(d2));
        if (d2 > reach * reach) far.add(v.slot);
      }
    }
    // The members of THIS key by id, where the host named them for it (`setKeyMembers`: one id an entry).
    const named = this.keyIds !== null && this.keyIds.length === key.vessels.length ? this.keyIds : null;
    this.keyIds = null;
    let ids: Map<number, string> | null = null;
    const distById = new Map<string, number>();
    if (named !== null) {
      ids = new Map();
      key.vessels.forEach((v, i) => {
        ids!.set(v.slot, named[i]!);
        const d = dist.get(v.slot);
        if (d !== undefined) distById.set(named[i]!, d);
      });
    }
    this.keyView = { island: key.island, tick: key.tick, far, dist, cut: new Set(), ids, distById, ownId: ids !== null && this.ownSlot !== null ? ids.get(this.ownSlot) ?? null : null };
  }

  /** Encode a message (against the session's handles) and offer it to the budget under `key`; `rank`: the turn of an outcome among the waiting ones; `alsoNames`: members an operation names beyond those its message states (`noteOperation`); `asRecord`: a whole outcome that is a RECORD (budget.ts, "RECORDS AND POSITIONS"). */
  private offer(m: ServerMessage, key: string | null, rank?: number, alsoNames?: string[], own?: boolean, asRecord?: boolean): void {
    const record = encodeMessage(m, this.handles);
    const handles = this.handles.takePending();
    if (handles) this.budget.offer(encodeMessage(handles), 0, null, this.now);
    const controlFrame = m.type === 'islandDelta' && isControlFrame(m);
    // The island of an operation, and of a frame read in the island's member list (THE ORDER OF THE STREAM: budget.ts).
    const frame = (m.type === 'islandEnter' || m.type === 'islandKey' || m.type === 'islandSlow' || m.type === 'islandDelta') && !controlFrame;
    const island = frame || m.type === 'islandOp' ? m.island : null;
    const stateOutcome = m.type === 'islandOp' && m.body.op === 'outcome' && !m.body.whole;
    let op = operationRole(m);
    // (Nothing takes its place, but the budget must know whose it is: a member with too many waiting is let go and told whole.)
    if (op !== null && stateOutcome) op = { ...op, outcomeOf: op.names[0]! };
    if (op !== null && alsoNames !== undefined) op = { outcomeOf: op.outcomeOf, names: [...op.names, ...alsoNames.filter((n) => !op!.names.includes(n))] };
    // (A CARRIED INPUT: a control record of the operations' lane, never held for the cap: budget.ts.)
    const carried = m.type === 'islandOp' && m.body.op === 'input';
    // (The enter that answers a `resync` the client asked: no free allowance - its bytes are the session's like any.)
    const enterCharged = m.type === 'islandEnter' && this.resyncAnswerDue;
    if (enterCharged) this.resyncAnswerDue = false;
    this.budget.offer(record, budgetClassOf(m), key, this.now, { obsoletes: obsoletedKeys(m), islandEnter: m.type === 'islandEnter', ...(enterCharged ? { enterCharged: true } : {}), op, island, frame, controlFrame, nearOrigin: m.type === 'nearOrigin', rank, stateOutcome, ...(own ? { own: true } : {}), ...(carried ? { carried: true } : {}), ...(asRecord === true && !stateOutcome ? { record: true } : {}), ...(m.type === 'islandOp' || m.type === 'islandEnter' ? { tick: m.tick } : {}) });
  }

  /** Release what the budget allows now (`closing`: everything, the socket is about to close). */
  private flush(closing = false): void {
    const released = closing ? this.budget.takeAll() : this.budget.take(this.now);
    if (released.length === 0) return;
    this.lastSentAt = this.now;
    this.out({ kind: 'send', records: released.map((r) => r.record), keys: released.map((r) => r.key) });
  }

  private out(a: ServerAction): void {
    this.actions.push(a);
  }
}

/** The budget's options from the rules' wire limits. */
export function budgetOptionsOf(l: WireLimits): BudgetOptions {
  return {
    bytesPerSecond: l.downstreamBytesPerSecond,
    burstBytesPerSecond: l.downstreamBurstBytesPerSecond,
    burstSeconds: l.downstreamBurstSeconds,
    burstWindowSeconds: l.downstreamBurstWindow,
    islandEnterFreeBytes: l.islandEnterFreeBytes,
    relevantFloorShare: l.relevantFloorShare,
    deltaRateTarget: l.deltaRateTarget,
    deltaRateFloor: l.deltaRateFloor,
    deltaFarRateFloor: l.deltaFarRateFloor,
    outcomeFloorShare: l.outcomeFloorShare,
    burstStructureShare: l.downstreamBurstStructureShare,
    structureBorrowSeconds: l.downstreamStructureBorrow,
    outcomeWaitSeconds: l.downstreamOutcomeWait,
  };
}
