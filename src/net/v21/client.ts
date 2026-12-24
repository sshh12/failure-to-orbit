/**
 * The client half of the session layer (U16): a pure state machine with no I/O.
 * The driver (driver.ts) feeds it what happened (a transport opened or closed, decoded messages, a signature,
 * the time) and carries out what it asks (open a transport, send, close, sign, deliver a message to the app,
 * report the link state). `netcode-client` builds `NetSession` on it; the same transcripts that drive it
 * against the server half (tests/unit/net/transcripts) can be replayed against any client built on it.
 *
 * What it does:
 *  - the handshake Hello / Challenge / Auth / Welcome, with the protocol version, the build and the
 *    definition hash; a refusal by version is final ('refused', the HUD's "a new version is ready");
 *  - resume: after a session was welcomed, a lost socket is reconnected with `Hello.resume` (the session token
 *    and the last relevant-set sequence number); the subscriptions, the unacknowledged inputs and the requests
 *    without an answer are sent again; a refused resume starts a new session;
 *  - takenOver: another session of the account attached; this one stops sending and does not reconnect;
 *  - subscriptions, merged, sent at most `limits.subscriptionsPerSecond` times a second;
 *  - inputs: numbered, repeated until acknowledged within `inputRepeatMs` (InputWindow);
 *  - declared loss: a ping every `disconnect.pingInterval` when idle; no frame for `disconnect.lossTimeout`
 *    closes the socket; then attempts 0.5, 1 and 2 s apart while the seat is held, up to 15 s apart after it, with jitter;
 *  - time sync (minimum-round-trip filter), the input margin, and the link state for the HUD.
 * A malformed or out-of-order server message is refused with a typed reason: the socket is closed and the
 * client reconnects.
 */
import type {
  ClientMessage,
  InputAckMessage,
  InputMessage,
  LinkState,
  ServerMessage,
  SessionRefusal,
  TargetRef,
  TimeRequest,
  UniverseRules,
  WireCommand,
  WireControls,
} from '@/core/contracts/net';
import { DEFAULT_UNIVERSE_RULES, WIRE_PROTOCOL_VERSION, wireLimits } from '@/core/contracts/net';
import type { LaunchQueueEntry, SpawnRequest, Subscriptions } from '@/core/contracts/session';
import type { Vec3 } from '@/core/math/vec3';
import type { DecodeError } from '../codec/bytes';
import { encodeMessage } from '../codec/v21/framing';
import { addSample, estimateClock, upAnchorMoved, type SyncEstimate, type SyncSample } from '../time/sync';
import type { CloseInfo } from '../transport/types';
import { CLOSE } from '../transport/types';
import { InputWindow } from './inputs';
import { backoffMs, HELD_ATTEMPT, RateWindow, TimeWindow } from '../session/limits';

export type ClientPhase = 'idle' | 'connecting' | 'hello' | 'signing' | 'auth' | 'online' | 'backoff' | 'refused' | 'takenOver' | 'closed';

/** Why the client refused something the server sent. */
export type ClientRefusal = 'malformed' | 'outOfOrder';

export interface ClientConfig {
  protocol?: number;
  build: string;
  defsHash: string;
  cpuScore: number | null;
  accountId: string;
  /** The rules the client starts with (replaced by `rules` messages). */
  rules?: UniverseRules;
  /** Random numbers in [0, 1) for the backoff jitter. */
  random: () => number;
}

/**
 * The session's waiting launch request: `LaunchQueueEntry` of the session contract (what
 * `ClientStores.launchQueue` holds), with the wire's request id and the server wall time the estimate was made
 * at (`etaSeconds` counts from `serverMs`). It belongs to the session: a resume keeps it, a new session or a
 * take-over does not.
 */
export type LaunchQueueState = LaunchQueueEntry & { reqId: number; serverMs: number };

export type ClientAction =
  /** Open a transport to the gateway; `nextCandidate`: the last one is in standby, try the next of the endpoint list. */
  | { kind: 'open'; attempt: number; nextCandidate: boolean }
  | { kind: 'send'; message: ClientMessage }
  | { kind: 'close'; code: number; reason: string }
  /** Sign nonce || serverId || build with the device key; answer with `signed`. */
  | { kind: 'sign'; nonce: Uint8Array; serverId: string; build: string }
  /** A server message for the app (everything but the session's own: challenge, ping, pong, time-sync replies). */
  | { kind: 'deliver'; message: ServerMessage }
  | { kind: 'status'; link: LinkState };

/** A request that waits for an answer, kept for a resume. */
interface PendingRequest {
  id: number;
  message: ClientMessage;
  /** Sent on a session (false: made before the first welcome, sent after it). */
  sent: boolean;
}

/** Time sync: a burst of probes after the welcome (one every `SYNC_BURST_GAP_MS`), then one every 10 ping intervals. */
const SYNC_BURST = 4;
const SYNC_BURST_GAP_MS = 250;
const SYNC_EVERY_PINGS = 10;
/** Longest wait a server may ask for before a retry, ms. */
const MAX_RETRY_AFTER_MS = 10 * 60_000;

export class ClientSession {
  phase: ClientPhase = 'idle';
  private readonly cfg: Required<Omit<ClientConfig, 'rules'>> & { rules: UniverseRules };
  private now = 0;
  private readonly actions: ClientAction[] = [];

  /** The session token of the last welcome (null before the first). */
  session: string | null = null;
  accountId: string | null = null;
  callsign: string | null = null;
  /** The seat (from a seat result or a resume). */
  vesselId: string | null = null;
  clockId: string | null = null;
  /** The last relevant-set sequence number delivered. */
  relevantSeq: number | null = null;
  /** The last refusal received, and the last one this client made of the server. */
  refusal: { reason: SessionRefusal; text: string; retryAfterMs: number | null } | null = null;
  ownRefusal: { reason: ClientRefusal; detail: string } | null = null;
  /**
   * The two queues (lead ruling of 2026-11-16): the ADMISSION queue (a full lobby: `refused.queue`, no session)
   * and the LAUNCH queue (an admitted player waiting for a pad slot: `spawnQueued`, or the resumed seat's
   * `queued`).
   */
  admissionQueue: { position: number; etaSeconds: number } | null = null;
  launchQueue: LaunchQueueState | null = null;
  private readonly pendingCancels = new Set<number>();
  durableTick: number | null = null;
  inputMarginMs: number | null = null;

  readonly inputs = new InputWindow();
  /** What a resume sends again and has not sent yet (`sendResend`). */
  private resend: InputMessage[] = [];
  private subscriptions: Subscriptions = {};
  private subscriptionsDirty = false;
  private subscriptionRate: RateWindow;
  private pending = new Map<number, PendingRequest>();
  private nextId = 1;

  private attempt = 0;
  private wakeAt: number | null = null;
  private lastFrameAt = 0;
  private lastSentAt = 0;
  private pingSeq = 0;
  private nextSyncAt = Infinity;
  private syncCount = 0;
  private syncSeq = 0;
  private syncSent = new Map<number, number>();
  private samples: SyncSample[] = [];
  clock: SyncEstimate | null = null;
  private lostAt: number | null = null;
  private nextCandidate = false;
  private everWelcomed = false;
  private lastReason: string | null = null;
  private standbyStreak = 0;

  constructor(cfg: ClientConfig) {
    this.cfg = { protocol: cfg.protocol ?? WIRE_PROTOCOL_VERSION, build: cfg.build, defsHash: cfg.defsHash, cpuScore: cfg.cpuScore, accountId: cfg.accountId, random: cfg.random, rules: cfg.rules ?? DEFAULT_UNIVERSE_RULES };
    this.subscriptionRate = new RateWindow(this.cfg.rules.limits.subscriptionsPerSecond, 1000);
    const l = wireLimits(this.cfg.rules);
    // (The time requests counted as the directory counts them: what slows or stops time never, the ladder as one walk; ./limits.ts `TimeWindow`, request server-persistence-27.)
    this.pace = { command: new RateWindow(l.commandsPerSecond, 1000), time: new TimeWindow(l.timeMessages, l.timeMessageWindow * 1000), seat: new RateWindow(l.seatRequestsPerSecond, 1000) };
  }

  private readonly pace: { command: RateWindow; time: TimeWindow; seat: RateWindow };

  // ------------------------------------------------------------------------------------- the driver

  /** Take the actions produced since the last call. */
  drain(): ClientAction[] {
    return this.actions.splice(0, this.actions.length);
  }

  /** The earliest time `tick` has something to do (null: nothing until an event). */
  nextDeadline(): number | null {
    const d: number[] = [];
    if (this.wakeAt !== null) d.push(this.wakeAt);
    if (this.transportUp()) {
      d.push(this.lastFrameAt + this.lossMs());
      d.push(this.lastSentAt + this.pingMs());
    }
    if (this.phase === 'online' && this.subscriptionsDirty) d.push(this.subscriptionRate.nextFreeAt(this.now));
    if (this.phase === 'online') d.push(this.nextSyncAt);
    // (What a resume still has to send again goes a message a flush: the next one at once.)
    if (this.phase === 'online' && this.resend.length > 0) d.push(this.now);
    return d.length ? Math.min(...d) : null;
  }

  /** Time passes (call before every other entry point with the current time). */
  tick(nowMs: number): void {
    this.now = nowMs;
    if (this.phase === 'backoff' && this.wakeAt !== null && nowMs >= this.wakeAt) {
      this.wakeAt = null;
      this.open();
      return;
    }
    if (!this.transportUp()) return;
    // Deadlines are compared as `now >= base + interval`, exactly as nextDeadline() computes them (a
    // difference can round below the interval and leave a timer that fires at once for ever).
    if (nowMs >= this.lastFrameAt + this.lossMs()) {
      // Declared loss (U16): nothing for lossTimeout.
      this.dropTransport(CLOSE.lost, 'no frame for the loss timeout');
      return;
    }
    // Time-sync probes run on their own timer, whatever else is sent (a pilot at 30 Hz still syncs).
    if (this.phase === 'online' && nowMs >= this.nextSyncAt) {
      this.sendTimeSync();
      this.nextSyncAt = nowMs + (this.syncCount < SYNC_BURST ? SYNC_BURST_GAP_MS : SYNC_EVERY_PINGS * this.pingMs());
    }
    if (nowMs >= this.lastSentAt + this.pingMs()) this.send({ type: 'ping', seq: ++this.pingSeq });
    if (this.phase === 'online') this.flushSubscriptions();
    if (this.phase === 'online') this.sendResend();
    else this.resend = [];
  }

  // ------------------------------------------------------------------------------------- app entry points

  /** Start (or restart after a refusal) the session. */
  connect(): void {
    if (this.phase !== 'idle' && this.phase !== 'refused' && this.phase !== 'closed') return;
    this.attempt = 0;
    this.refusal = null;
    this.open();
  }

  /** Leave on purpose: `bye`, then close; no reconnect. */
  leave(text = 'left'): void {
    if (this.transportUp()) {
      this.send({ type: 'bye', reason: 'leave', text });
      this.out({ kind: 'close', code: CLOSE.normal, reason: 'leave' });
    }
    this.phase = 'closed';
    this.wakeAt = null;
    this.failPending(this.finalReason());
    this.status();
  }

  spawn(request: SpawnRequest): number {
    return this.request((reqId) => ({ type: 'spawn', reqId, request }));
  }

  attach(vesselId: string, clockId: string | null = null): number {
    return this.request((reqId) => ({ type: 'attach', reqId, vesselId, clockId }));
  }

  detach(): number {
    return this.request((reqId) => ({ type: 'detach', reqId }));
  }

  /** Leave the launch queue of a spawn request. */
  /**
   * Ask for the names of vessels and the callsigns of accounts seen without them (a census document carries
   * none): split into requests of the rules' `namesPerRequest`; answered by `nameInfo` messages. Sent only while
   * online (a client asks again for what it still lacks after a reconnect).
   */
  lookupNames(vessels: readonly string[], accounts: readonly string[]): void {
    if (this.phase !== 'online') return;
    const per = wireLimits(this.cfg.rules).namesPerRequest;
    const all = [...vessels.map((id) => ({ v: true, id })), ...accounts.map((id) => ({ v: false, id }))];
    for (let i = 0; i < all.length; i += per) {
      const part = all.slice(i, i + per);
      this.send({ type: 'names', vessels: part.filter((x) => x.v).map((x) => x.id), accounts: part.filter((x) => !x.v).map((x) => x.id) });
    }
  }

  /** Leave the launch queue: sent now, or remembered and sent when the session is resumed. */
  cancelSpawn(reqId: number): void {
    this.pending.delete(reqId);
    if (this.launchQueue?.reqId === reqId) this.launchQueue = null;
    if (this.phase === 'online') this.send({ type: 'spawnCancel', reqId });
    else this.pendingCancels.add(reqId);
  }

  command(tick: number, command: WireCommand): number {
    return this.request((cmdId) => ({ type: 'command', cmdId, tick, command }));
  }

  time(tick: number, request: TimeRequest): number {
    return this.request((cmdId) => ({ type: 'time', cmdId, tick, request }));
  }

  target(ref: TargetRef | null): void {
    if (this.phase === 'online') this.send({ type: 'target', ref });
  }

  plan(craftId: string, data: Uint8Array): void {
    if (this.phase === 'online') this.send({ type: 'plan', craftId, data });
  }

  quick(phrase: string, toAccountId: string | null): void {
    if (this.phase === 'online') this.send({ type: 'quick', phrase, toAccountId });
  }

  /**
   * Ask for the pilot's island again (protocol 7): the replica made from the `islandEnter` of `island` at
   * `epoch` stands at `tick` and cannot be reconciled. The answer is the server's next `islandEnter`. False
   * when the session is not online (a resume brings the island anyway).
   */
  resync(island: number, epoch: number, tick: number, reason: Extract<ClientMessage, { type: 'resync' }>['reason']): boolean {
    if (this.phase !== 'online') return false;
    this.send({ type: 'resync', island, epoch, tick, reason });
    return true;
  }

  /** Change the subscriptions (absent keys keep their value); sent when the rate limit allows. */
  subscribe(change: Subscriptions): void {
    this.subscriptions = { ...this.subscriptions, ...change };
    this.subscriptionsDirty = true;
    if (this.phase === 'online') this.flushSubscriptions();
  }

  get currentSubscriptions(): Subscriptions {
    return { ...this.subscriptions };
  }

  /** The pilot's controls at `applyTick` (wire units). */
  input(controls: WireControls, applyTick: number, sasHold: Vec3 | null = null): void {
    if (this.phase === 'takenOver' || this.phase === 'closed') return;
    this.inputs.add(controls, applyTick, sasHold);
    if (this.phase === 'online') {
      const m = this.inputs.message();
      if (m) this.send(m);
    }
  }

  /** Requests without an answer yet, by id. */
  get pendingRequests(): number[] {
    return [...this.pending.keys()].sort((a, b) => a - b);
  }

  // ------------------------------------------------------------------------------------- transport events

  transportOpen(): void {
    if (this.phase !== 'connecting') return;
    this.lastFrameAt = this.now;
    this.phase = 'hello';
    const resume = this.session ? { session: this.session, relevantSeq: this.relevantSeq } : null;
    this.send({ type: 'hello', protocol: this.cfg.protocol, build: this.cfg.build, defsHash: this.cfg.defsHash, cpuScore: this.cfg.cpuScore, resume });
    this.status();
  }

  transportClosed(info: CloseInfo): void {
    if (this.phase === 'idle' || this.phase === 'backoff' || this.phase === 'closed' || this.phase === 'takenOver' || this.phase === 'refused') return;
    // The close code says it when the message itself was lost.
    if (info.code === CLOSE.takenOver) {
      this.phase = 'takenOver';
      this.wakeAt = null;
      this.launchQueue = null;
      this.failPending(this.finalReason());
      this.status();
      return;
    }
    // 4000 without its `refused` message: the reason is unknown, so it is a loss (backoff, then a resume).
    if (info.code === CLOSE.refused) return this.afterLoss('the server closed the session');
    this.afterLoss(info.reason || `closed (${info.code})`);
  }

  /** A frame that did not decode. */
  malformed(error: DecodeError): void {
    this.refuseServer('malformed', `${error.code} at ${error.offset} in ${error.where}`);
  }

  messages(list: readonly ServerMessage[]): void {
    for (const m of list) {
      if (!this.transportUp()) return;
      this.lastFrameAt = this.now;
      this.onMessage(m);
    }
  }

  /** The device key's signature of the challenge. */
  signed(signature: Uint8Array): void {
    if (this.phase !== 'signing') return;
    this.phase = 'auth';
    this.send({ type: 'auth', accountId: this.cfg.accountId, signature });
    this.status();
  }

  // ------------------------------------------------------------------------------------- internals

  private onMessage(m: ServerMessage): void {
    switch (m.type) {
      case 'ping':
        this.send({ type: 'pong', seq: m.seq });
        return;
      case 'pong':
        return;
      case 'timeSyncReply': {
        const sent = this.syncSent.get(m.seq);
        if (sent === undefined) return;
        this.syncSent.delete(m.seq);
        const sample = { clientSendMs: sent, serverRecvMs: m.serverRecvMs, serverSendMs: m.serverSendMs, clientRecvMs: this.now, upMs: m.upMs };
        if (upAnchorMoved(this.samples, sample)) {
          // The directory's up-time stood against the server's wall clock (a freeze the socket lives through,
          // 15.4): the estimate takes the new anchor from this sample, and the probes go as after a welcome until
          // two in a row agree, so that the anchor is the running clock's within a probe of the thaw.
          this.syncCount = 0;
          this.nextSyncAt = Math.min(this.nextSyncAt, this.now + SYNC_BURST_GAP_MS);
        }
        this.samples = addSample(this.samples, sample);
        this.clock = estimateClock(this.samples);
        this.status();
        return;
      }
      case 'refused':
        this.onRefused(m.reason, m.text, m.retryAfterMs, m.queue);
        return;
      case 'takenOver':
        this.phase = 'takenOver';
        this.wakeAt = null;
        // The place in the launch queue is the session's: the tab that took over does not inherit it.
        this.launchQueue = null;
        this.out({ kind: 'close', code: CLOSE.takenOver, reason: 'taken over' });
        this.out({ kind: 'deliver', message: m });
        this.failPending(this.finalReason());
        this.status();
        return;
      case 'bye':
        this.out({ kind: 'deliver', message: m });
        this.dropTransport(CLOSE.normal, m.text);
        return;
      case 'challenge':
        if (this.phase !== 'hello') return this.refuseServer('outOfOrder', 'challenge outside the handshake');
        this.phase = 'signing';
        this.out({ kind: 'sign', nonce: m.nonce, serverId: m.serverId, build: this.cfg.build });
        this.status();
        return;
      case 'welcome':
        // A resume is challenged like a new session: the welcome always follows the client's Auth.
        if (this.phase !== 'auth') return this.refuseServer('outOfOrder', 'welcome outside the handshake');
        this.onWelcome(m);
        return;
      default:
        if (this.phase !== 'online') return this.refuseServer('outOfOrder', `${m.type} before the welcome`);
        this.onSessionMessage(m);
    }
  }

  private onWelcome(m: Extract<ServerMessage, { type: 'welcome' }>): void {
    const resumed = m.resumed !== null && this.session !== null;
    const hadSession = this.session !== null;
    this.phase = 'online';
    this.session = m.session;
    this.accountId = m.accountId;
    this.callsign = m.callsign;
    this.attempt = 0;
    this.lostAt = null;
    this.admissionQueue = null;
    this.refusal = null;
    this.nextCandidate = false;
    this.standbyStreak = 0;
    this.everWelcomed = true;
    if (m.resumed) {
      this.vesselId = m.resumed.vesselId;
      this.clockId = m.resumed.clockId;
      this.relevantSeq = m.resumed.relevantSeq;
      this.launchQueue = m.resumed.queued ? this.queueEntry(m.resumed.queued) : null;
      this.inputs.retireThrough(m.resumed.lastInputSeq);
    } else {
      // A new session: what an old session waited for is gone with it.
      this.vesselId = null;
      this.clockId = null;
      this.relevantSeq = null;
      this.launchQueue = null;
      this.pendingCancels.clear();
      this.failPending('the session was not resumed', true);
      // Inputs of an ended session steer nothing in the new one.
      if (hadSession) this.inputs.retireThrough(this.inputs.next - 1);
    }
    // THE TIME SYNC IS THE CONNECTION'S: the directory's up-time does not run while it is down (15.4) and another
    // gateway has another wall clock, so a sample of before this welcome states a mapping that may no longer
    // hold, and the minimum-round-trip filter would keep it for as long as its round trip is the smallest (a
    // resumed pilot then stamps ahead by the length of the outage and every input is dropped as beyond the
    // allowance: found by the server's slice, 2026-12-03). The estimate is null until the first probe of this
    // connection is answered. The welcome is not a sample (its send and receive times are not the client's):
    // probes follow at once.
    this.samples = [];
    this.syncSent.clear();
    this.clock = null;
    this.syncCount = 0;
    this.nextSyncAt = this.now;
    this.out({ kind: 'deliver', message: m });
    if (Object.keys(this.subscriptions).length) this.subscriptionsDirty = true;
    this.flushSubscriptions();
    // A launch-queue cancel made while reconnecting goes now.
    for (const reqId of this.pendingCancels) this.send({ type: 'spawnCancel', reqId });
    this.pendingCancels.clear();
    // Requests made before this welcome, and on a resume every request still waiting, go now.
    for (const p of [...this.pending.values()].sort((a, b) => a.id - b.id)) {
      if (p.sent && !resumed) continue;
      p.sent = true;
      this.send(p.message);
    }
    if (resumed) {
      // ONE MESSAGE OF THE CATCH-UP A FLUSH (`sendResend`): the gateway reads a frame with more input samples than
      // `limits.inputSamplesPerFrame` (128) as malformed and closes the socket. Sent in one frame, the samples of
      // an outage of five seconds at 30 Hz were over it, the resume that followed sent them again, and the
      // session never came back (the server's kill point 17, 2026-12-03: 25 sockets, each closed 4000).
      this.resend = this.inputs.resendMessages();
      this.sendResend();
    } else {
      this.resend = [];
      const im = this.inputs.message();
      if (im) this.send(im);
    }
    this.status();
  }

  private onSessionMessage(m: ServerMessage): void {
    switch (m.type) {
      case 'seatResult':
        this.pending.delete(m.reqId);
        if (this.launchQueue?.reqId === m.reqId) this.launchQueue = null;
        if (m.result.ok) {
          this.vesselId = m.result.vesselId;
          this.clockId = m.result.clockId;
        }
        break;
      case 'spawnQueued': {
        this.launchQueue = this.queueEntry(m);
        break;
      }
      case 'rateLimited':
        // The requests the server dropped are answered here as refused (one message per kind per window).
        for (const id of m.ids) {
          const p = this.pending.get(id);
          if (!p) continue;
          this.pending.delete(id);
          this.deliverRefusal(p, `Too many requests: wait ${Math.ceil(m.retryAfterMs / 1000)} s.`);
        }
        break;
      case 'commandResult':
        this.pending.delete(m.cmdId);
        break;
      case 'inputAck':
        this.onAck(m);
        break;
      case 'inputDropped':
        // Never applied and never acknowledged (protocol 7): they are not sent again; the app, which is handed
        // the message, takes them out of its replica and states its levers again.
        this.inputs.dropped(m);
        break;
      case 'relevantFull':
        this.relevantSeq = m.seq;
        break;
      case 'relevantDelta':
        this.relevantSeq = m.seq;
        break;
      case 'durable':
        this.durableTick = m.tick;
        break;
      case 'rules':
        this.cfg.rules = m.rules;
        this.subscriptionRate.max = m.rules.limits.subscriptionsPerSecond;
        break;
      case 'clock':
        if (m.role === 'own') this.clockId = m.clock.id;
        break;
      case 'notice':
        // `recovering`: the directory's clocks are about to stand (15.4). The probes go at the burst's rate from
        // now, so that the mapping is the new one within a probe of the clocks running again (`upAnchorMoved`
        // keeps the burst going for as long as the up-time stands).
        if (m.kind === 'recovering') {
          this.syncCount = 0;
          this.nextSyncAt = this.now;
        }
        break;
      default:
        break;
    }
    this.out({ kind: 'deliver', message: m });
  }

  private onAck(m: InputAckMessage): void {
    this.inputs.acknowledge(m);
    if (m.marginMs !== null) this.inputMarginMs = m.marginMs;
  }

  private onRefused(reason: SessionRefusal, text: string, retryAfterMs: number | null, queue: { position: number; etaSeconds: number } | null): void {
    this.refusal = { reason, text, retryAfterMs };
    this.admissionQueue = queue;
    this.out({ kind: 'close', code: CLOSE.refused, reason });
    switch (reason) {
      case 'protocol':
      case 'build':
      case 'defsHash':
      case 'auth':
        // Final: a new version is ready, or the account cannot sign in (the app may connect again later).
        this.phase = 'refused';
        this.wakeAt = null;
        this.failPending(text);
        break;
      case 'resume':
        // The session is gone: start a new one at once.
        this.session = null;
        this.failPending('the session ended; what it was waiting for is not known', true);
        this.inputs.retireThrough(this.inputs.next - 1);
        this.beginBackoff(0);
        break;
      case 'standby':
        // The next candidate at once (a stage move); when that one is in standby too,
        // the ordinary backoff, so a list of candidates all in standby is not hammered.
        this.nextCandidate = true;
        this.beginBackoff(this.standbyStreak++ === 0 ? 0 : this.nextWait());
        break;
      default:
        this.beginBackoff(retryAfterMs !== null && retryAfterMs >= 0 ? Math.min(retryAfterMs, MAX_RETRY_AFTER_MS) : this.nextWait());
    }
    this.status();
  }

  private refuseServer(reason: ClientRefusal, detail: string): void {
    this.ownRefusal = { reason, detail };
    this.dropTransport(CLOSE.protocolError, `${reason}: ${detail}`);
  }

  private dropTransport(code: number, reason: string): void {
    this.out({ kind: 'close', code, reason });
    this.afterLoss(reason);
  }

  /**
   * The next message of a resume's catch-up (at most 64 samples: with a fresh message of the app in the same
   * frame it stays inside the per-frame limit). The rest follows a flush at a time (`nextDeadline` asks for the
   * next at once); a sample acknowledged or told dropped meanwhile is not sent again.
   */
  private sendResend(): void {
    const im = this.resend.shift();
    if (!im) return;
    const still = new Set(this.inputs.pending.map((s) => s.seq));
    const samples = im.samples.filter((s) => still.has(s.seq));
    if (samples.length > 0) this.send({ type: 'input', samples });
  }

  private afterLoss(reason: string): void {
    if (this.phase === 'takenOver' || this.phase === 'closed' || this.phase === 'refused') return;
    if (this.lostAt === null) this.lostAt = this.now;
    this.beginBackoff(this.nextWait());
    this.lastReason = reason;
    this.status();
  }

  /**
   * The wait before the next attempt, ms. While the seat is held it stays short, however many attempts there were:
   * whoever flew with this pilot waits for it after a restart, and pilots who flew together come back together.
   */
  private nextWait(): number {
    const attempt = this.attempt++;
    const held = this.session !== null && this.lostAt !== null && this.now - this.lostAt < this.cfg.rules.disconnect.reconnectGrace * 1000;
    return backoffMs(held ? Math.min(attempt, HELD_ATTEMPT) : attempt, this.cfg.random);
  }

  private beginBackoff(waitMs: number): void {
    this.phase = 'backoff';
    this.wakeAt = this.now + waitMs;
  }

  private open(): void {
    this.phase = 'connecting';
    this.out({ kind: 'open', attempt: this.attempt, nextCandidate: this.nextCandidate });
    this.nextCandidate = false;
    this.status();
  }

  private request(build: (id: number) => ClientMessage): number {
    const id = this.nextId++;
    const message = build(id);
    const online = this.phase === 'online';
    // Paced here at the rules' limits, so a well-behaved client never meets the server's limiter.
    // A request the encoder refuses (an app bug: a fractional tick, a field out of range) is answered as
    // refused at once and never queued, so it cannot fail again on every send and resume.
    try {
      encodeMessage(message);
    } catch (e) {
      this.deliverRefusal({ id, message, sent: false }, `The request is invalid: ${(e as Error).message}`);
      return id;
    }
    const admitted = message.type === 'time' ? this.pace.time.admit(message.request, this.now) : (message.type === 'command' ? this.pace.command : this.pace.seat).admit(this.now);
    if (!admitted) {
      this.deliverRefusal({ id, message, sent: false }, 'Too many requests: wait a moment.');
      return id;
    }
    this.pending.set(id, { id, message, sent: online });
    if (online) this.send(message);
    // A session that cannot go on answers at once (taken over, left, refused for good).
    else if (this.phase === 'takenOver' || this.phase === 'closed' || this.phase === 'refused') this.failPending(this.finalReason());
    return id;
  }

  private finalReason(): string {
    if (this.phase === 'takenOver') return 'the flight was taken over by another session';
    if (this.phase === 'closed') return 'the session was left';
    return this.refusal?.text ?? 'the session was refused';
  }

  /**
   * Requests that cannot be answered any more (their session ended) are answered here, as refused; with
   * `sentOnly`, only those that were sent (a request made while connecting waits for the new session).
   */
  private failPending(reason: string, sentOnly = false): void {
    for (const p of [...this.pending.values()]) {
      if (sentOnly && !p.sent) continue;
      this.deliverRefusal(p, reason);
      this.pending.delete(p.id);
    }
  }

  /** Answer a request to the app as refused (a seat result or a command result, by kind). */
  /** The launch-queue entry of a `spawnQueued` (or a resumed seat's `queued`), with the request as `spawn` was given it. */
  private queueEntry(q: { reqId: number; position: number; etaSeconds: number; serverMs: number; padClass: LaunchQueueEntry['padClass']; reason?: LaunchQueueEntry['reason'] }): LaunchQueueState | null {
    const p = this.pending.get(q.reqId);
    if (!p || p.message.type !== 'spawn') return null;
    // The store always states the reason: null while the estimate is the planned one.
    return { request: p.message.request, padClass: q.padClass, position: q.position, etaSeconds: q.etaSeconds, reason: q.reason ?? null, reqId: q.reqId, serverMs: q.serverMs };
  }

  private deliverRefusal(p: PendingRequest, reason: string): void {
    const m = p.message;
    if (m.type === 'spawn' || m.type === 'attach') this.out({ kind: 'deliver', message: { type: 'seatResult', reqId: p.id, result: { ok: false, reason, alternative: null } } });
    else this.out({ kind: 'deliver', message: { type: 'commandResult', cmdId: p.id, ok: false, appliedTick: null, reason, alternative: null } });
  }

  private flushSubscriptions(): void {
    if (!this.subscriptionsDirty || this.phase !== 'online') return;
    if (!this.subscriptionRate.admit(this.now)) return;
    this.subscriptionsDirty = false;
    this.send({ type: 'subscribe', change: { ...this.subscriptions } });
  }

  private sendTimeSync(): void {
    this.syncCount++;
    const seq = ++this.syncSeq;
    this.syncSent.set(seq, this.now);
    if (this.syncSent.size > 32) this.syncSent.delete(this.syncSent.keys().next().value!);
    this.send({ type: 'timeSync', seq, clientMs: this.now });
  }

  private send(message: ClientMessage): void {
    this.lastSentAt = this.now;
    this.out({ kind: 'send', message });
  }

  private out(a: ClientAction): void {
    this.actions.push(a);
  }

  private transportUp(): boolean {
    return this.phase === 'hello' || this.phase === 'signing' || this.phase === 'auth' || this.phase === 'online';
  }

  private lossMs(): number {
    return this.cfg.rules.disconnect.lossTimeout * 1000;
  }

  private pingMs(): number {
    return this.cfg.rules.disconnect.pingInterval * 1000;
  }

  /** The link state for the HUD and the stores (`LinkState`). */
  linkState(): LinkState {
    const state: LinkState['state'] =
      this.phase === 'online'
        ? 'online'
        : this.phase === 'takenOver'
          ? 'takenOver'
          : this.phase === 'refused'
            ? this.refusal?.reason === 'maintenance'
              ? 'maintenance'
              : 'incompatible'
            : this.phase === 'idle' || this.phase === 'closed'
              ? 'offline'
              : this.refusal?.reason === 'full'
                ? 'queued'
                : this.refusal?.reason === 'maintenance'
                  ? 'maintenance'
                  : this.everWelcomed
                    ? 'reconnecting'
                    : 'connecting';
    const grace = state === 'reconnecting' && this.lostAt !== null ? Math.max(0, this.cfg.rules.disconnect.reconnectGrace - (this.now - this.lostAt) / 1000) : null;
    const reason = state === 'online' || state === 'offline' ? null : (this.refusal?.text ?? this.lastReason);
    return {
      state,
      rttMs: this.clock ? this.clock.rttMs : null,
      inputMarginMs: this.inputMarginMs,
      graceRemaining: grace,
      queuePosition: state === 'queued' ? (this.admissionQueue?.position ?? null) : null,
      queueEtaSeconds: state === 'queued' ? (this.admissionQueue?.etaSeconds ?? null) : null,
      durableTick: this.durableTick,
      reason,
    };
  }

  private status(): void {
    this.out({ kind: 'status', link: this.linkState() });
  }
}
