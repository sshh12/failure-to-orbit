/**
 * THE GATEWAY: sockets and the SERVER HALF OF THE SESSION LAYER of
 * src/net, one `ServerDriver` per socket (the handshake, the session token, resume before a new session,
 * takenOver, the rate limits, the input window with the acknowledged ticks, the downstream budget and
 * drop-superseded, declared loss, are the session layer's: they exist once). What is the gateway's own: who an
 * account is (`Accounts.verify` over the device key), one flying session per account, the session's number on
 * the role link, and the carrying: accepted client messages to the shard as wire frames, one batch per flush
 * interval, and the shard's frames to the socket through the session's budget.
 *
 * A gateway in standby (the process does not hold the lease yet, or is draining) refuses every Hello at once
 * with the reason `standby`: a client then moves to the next candidate of its endpoint document.
 */
import { randomBytes } from 'node:crypto';
import type { UniverseRules } from '@/core/contracts/net';
import type { ClientMessage, ServerMessage } from '@/core/contracts/wire';
import { AccountLimits, BudgetAccount, decodeFrame, encodeFrame, HandleTableIn, MAX_CLIENT_FRAME_MESSAGES, nodeWsTransport, RealScheduler, ServerDriver, type IdentityProof, type Scheduler, type ServerHost, type Transport, type WsSocketLike } from '@/net';
import type { FromShard, ToShard } from '../link/messages';
import { AddressCount, DayBudget, DayShare, slowedWords } from '../pub/budget';
import { WATCH_SETTINGS, type AdmissionQueue, type WatchSettings } from './admission';
import type { Accounts } from './identity';
import { sessionToken } from './sessionToken';

export interface GatewayOptions {
  rules: UniverseRules;
  build: string;
  defsHash: string;
  /** Names this lobby's gateway in what a client signs (25). */
  serverId: string;
  accounts: Accounts;
  toShard: (message: ToShard) => void;
  /** Something waits to be forwarded: the caller flushes it with its next batch (`flushForwarded`). */
  kick: () => void;
  standby: () => boolean;
  /** The directory's up-time now, ms (the shard states it with every batch; between batches it runs on). */
  upMs: () => number;
  /** Bytes sent to a socket (the egress meter's `sockets` route and the cost numbers). */
  sent: (bytes: number, address: string) => void;
  log: (event: string, fields?: Record<string, unknown>) => void;
  /** THE ADMISSION CAP (16.2): the sessions that may stand at once; null: lifted. A new session beyond it is refused `full`; a resume and a take-over of an account that is in are not. */
  admissionCap?: () => number | null;
  /** The cap is this low because the server is busy, not because the lobby is full: whoever is refused is told which. */
  busy?: () => boolean;
  /** The admission queue (`./admission.ts`): who waits for a place, and what a refused account is told of its own. */
  admission?: AdmissionQueue;
  /** SOCKETS WITHOUT A WELCOME (review 1, finding 10): how many may stand at once in all and from one address (absent: unbounded, a test's gateway). */
  socketsBeforeWelcome?: { total: number; perAddress: number };
  /** PROOFS AN ADDRESS MAY PRESENT IN A MINUTE (review 2, finding 11; `AUTH_PER_ADDRESS_MINUTE`): beyond, the socket is answered busy without a query (absent: unbounded, a test's gateway). */
  authPerAddressMinute?: number;
  /** The thread's time in the gateway, by direction (`../meter.ts`): `gate.up` a client's frame through its session, `gate.forward` the frames for the shard, `gate.down.decode` and `gate.down.push` a shard's frame read and pushed through a session's budget to its socket. */
  timed?: (section: 'gate.up' | 'gate.forward' | 'gate.down.decode' | 'gate.down.push', ms: number) => void;
  /**
   * THE CLOCKS (a rig flies the client's sessions through this gateway on a clock the
   * test moves). `scheduler`: the timers of every session's driver (heartbeats, the budget's flush, the input window);
   * default the machine's (`RealScheduler`). `wallMs`: every read of the wall clock (the driver's, the welcome's
   * `serverMs`, the budget's account, the admission queue); default `Date.now`. A deployment states neither.
   */
  scheduler?: Scheduler;
  wallMs?: () => number;
}

type Notice = Extract<ServerMessage, { type: 'notice' }>;

/** What the sessions did with their pilots' input samples: accepted for the shard, or dropped and why. */
export interface GatewayInputs {
  accepted: number;
  /** Dropped by the input buffer: a number seen before, the rate, a stamp beyond the allowance, a stamp before the buffer's span, no pilot clock. */
  repeat: number;
  rate: number;
  future: number;
  past: number;
  noClock: number;
  /** Samples numbered at or below what the resumed session had applied (and requests repeated by their id: the session counts both as one). */
  resumed: number;
  /** Acknowledgements of the shard that found no buffered input (the session was gone, or the input older than the buffer's span). */
  acksUnmatched: number;
  acks: number;
  /** Samples the gateway placed and the universe did not take, told to their client (`inputDropped`, reason 'refused' or 'station'). */
  refusedTold: number;
  /** `resync` requests forwarded to the shard (protocol 7), by the reason the client gave. */
  resyncs: { ring: number; checksum: number; bound: number; operation: number };
}

interface Conn {
  driver: ServerDriver;
  address: string;
  /** The session's number on the link, once the identity check passed; null before. */
  n: number | null;
  accountId: string | null;
  /** It only looks on. */
  watches: boolean;
  /** Whose rate windows and downstream budget are its own: the account's, or those of its place among the account's watchers. */
  purse: string;
  callsign: string;
  token: string;
  /**
   * THE TOKEN A RESUME CLAIMS, kept apart until the shard has said it is the account's session (review 2's finding 7): until
   * then the client's chosen string is no live session's token (`liveToken`, `accountOfToken`) and the session that stands
   * is not taken over (finding 4: `takeOverFor`). Null for an auth, and once the shard has answered.
   */
  claimed: string | null;
  /** What the shard's `opened` answers: an auth or a resume. */
  pending: 'auth' | 'resume' | null;
  /** It has no session yet and is counted among the sockets before their welcome. */
  waiting: boolean;
  /** The shard was told of it (`open`), and not yet that it is lost. */
  open: boolean;
  over: boolean;
  /** Its pilot was told that the day's bytes are spent and that she is slowed. */
  slowed: boolean;
  forward: ClientMessage[];
}

export interface GatewayStats {
  sockets: number;
  online: number;
  /** Sessions that only look on, now; they are not among `online`. And those refused because as many did already. */
  watching: number;
  refusedWatching: number;
  accepted: number;
  refusedStandby: number;
  authFailed: number;
  takenOver: number;
  framesToShard: number;
  bytesOut: number;
  /** New sessions refused `full` at the admission cap. */
  refusedFull: number;
  /** Sockets that have no welcome yet, now; and sockets refused because as many stood already (in all before their upgrade; from their address before it, or at the sessions one address may have). */
  beforeWelcome: number;
  refusedSockets: number;
  refusedSocketsOfAddress: number;
  /** Members whose state-form outcomes a session's budget let go, told to the shard (`replicaLost`). */
  replicasLost: number;
  /** Handshakes answered busy (`rateLimited`): an address over its proofs a minute, or a query of the keys refused or failed (review 2, finding 11). */
  authBusy: number;
}

/** When a handshake whose query of the keys was refused or failed is told to try again, ms. */
const AUTH_BUSY_RETRY_MS = 2000;
const BUSY = 'The server is busy: trying again in a moment.';

export class Gateway implements ServerHost {
  private readonly scheduler: Scheduler;
  private readonly wallMs: () => number;
  private readonly conns = new Map<ServerDriver, Conn>();
  private readonly bySession = new Map<number, Conn>();
  private readonly byAccount = new Map<string, Conn>();
  /**
   * WHO LOOKS ON, by the place among the account's watchers (`Conn.purse`). Every place has rate windows and a budget of its
   * own, so that looking on takes nothing from the pilot's; a place that is left and taken again goes on with the same ones.
   */
  private readonly watchers = new Map<string, Conn>();
  private readonly watch: WatchSettings;
  private readonly limits = new Map<string, AccountLimits>();
  private handles = new HandleTableIn();
  private nextSession = 1;
  private dirty = new Set<Conn>();
  readonly stats: GatewayStats = { sockets: 0, online: 0, watching: 0, refusedWatching: 0, accepted: 0, refusedStandby: 0, authFailed: 0, takenOver: 0, framesToShard: 0, bytesOut: 0, refusedFull: 0, beforeWelcome: 0, refusedSockets: 0, refusedSocketsOfAddress: 0, replicasLost: 0, authBusy: 0 };
  /** Proofs presented per address in the last minute (`GatewayOptions.authPerAddressMinute`); null: unbounded. */
  private readonly authAttempts: AddressCount | null;
  /** The sockets that have no session yet, per address (their sum is `stats.beforeWelcome`). */
  private readonly waitingBy = new Map<string, number>();
  /** The input counts of the sessions that are closed (the open ones are read where they stand: `inputs`). */
  private readonly closedInputs: GatewayInputs = { accepted: 0, repeat: 0, rate: 0, future: 0, past: 0, noClock: 0, resumed: 0, acksUnmatched: 0, acks: 0, refusedTold: 0, resyncs: { ring: 0, checksum: 0, bound: 0, operation: 0 } };
  /**
   * THE DOWNSTREAM BUDGET IS THE ACCOUNT'S (the brief's lead note 2): each account's bucket, burst intervals and
   * structure reserve, handed to every session of the account with its welcome and kept after its last socket
   * for the burst's window (`limits.downstreamBurstWindow`), so that a reconnect, a resume or a take-over goes
   * on where the account stood.
   */
  private readonly buckets = new Map<string, BudgetAccount>();
  /** The sockets' bytes of the UTC day, and each account's share of them (`SocketBytes`). */
  private readonly day: DayBudget;
  private readonly accountDay: DayShare;
  /** The daily limits that slowed somebody today, told once each: the operator's sign. */
  private readonly toldSlow = new Set<string>();
  /** What everybody who comes is told (`noticeToAll`). */
  private toAll: (() => Notice) | null = null;
  /** The bytes by class of the sessions that are closed (`bytesByClass`). */
  private readonly closedClassBytes: [number, number, number, number] = [0, 0, 0, 0];

  constructor(private readonly opts: GatewayOptions) {
    this.scheduler = opts.scheduler ?? new RealScheduler();
    this.wallMs = opts.wallMs ?? (() => Date.now());
    this.watch = opts.admission?.settings.watch ?? WATCH_SETTINGS;
    this.day = new DayBudget(opts.admission?.settings.sockets?.bytesPerDay ?? Infinity, this.wallMs);
    this.accountDay = new DayShare(opts.admission?.settings.sockets?.perAccountBytesPerDay ?? Infinity, this.wallMs);
    this.authAttempts = opts.authPerAddressMinute !== undefined ? new AddressCount(opts.authPerAddressMinute, 60_000) : null;
  }

  private addInputs(into: GatewayInputs, driver: ServerDriver): void {
    const s = driver.session;
    const st = s.inputs.stats;
    into.accepted += st.accepted;
    into.repeat += st.dropped.repeat;
    into.rate += st.dropped.rate;
    into.future += st.dropped.future;
    into.past += st.dropped.past;
    into.noClock += st.dropped.noClock;
    into.resumed += s.dropped.repeats;
    into.resyncs.ring += s.resyncs.ring;
    into.resyncs.checksum += s.resyncs.checksum;
    into.resyncs.bound += s.resyncs.bound;
    into.resyncs.operation += s.resyncs.operation;
  }

  /** The pilots' input samples over every session this gateway has had: accepted, dropped by reason, acknowledged. */
  get inputs(): GatewayInputs {
    const out = { ...this.closedInputs, resyncs: { ...this.closedInputs.resyncs } };
    for (const conn of this.conns.values()) this.addInputs(out, conn.driver);
    return out;
  }

  /** A new shard link (the isolate was started again): its frames are against a new handle table. */
  linkRenewed(): void {
    this.handles = new HandleTableIn();
  }

  /**
   * Whether one more socket may be taken from `address` (review 1, finding 10: 2,000 idle sockets were all
   * accepted and held 25 to 35 kB each until the loss timeout ended them): false, and counted, when as many
   * sockets as the setting allows stand WITHOUT A WELCOME, in all or from this address. The caller refuses the
   * upgrade. A socket stops counting when its session is identified or it closes.
   */
  mayAccept(address: string): boolean {
    const cap = this.opts.socketsBeforeWelcome;
    if (!cap) return true;
    if (this.stats.beforeWelcome >= cap.total) {
      this.stats.refusedSockets++;
      return false;
    }
    if ((this.waitingBy.get(address) ?? 0) >= cap.perAddress) {
      this.stats.refusedSocketsOfAddress++;
      return false;
    }
    return true;
  }

  private welcomed(conn: Conn): void {
    if (!conn.waiting) return;
    conn.waiting = false;
    this.stats.beforeWelcome--;
    const n = (this.waitingBy.get(conn.address) ?? 1) - 1;
    if (n <= 0) this.waitingBy.delete(conn.address);
    else this.waitingBy.set(conn.address, n);
  }

  accept(ws: WsSocketLike, address: string): void {
    const inner = nodeWsTransport(ws);
    const opts = this.opts;
    const stats = this.stats;
    // Every byte that leaves for a client is counted (the socket route of the egress meter).
    const transport: Transport = {
      kind: inner.kind,
      get state() {
        return inner.state;
      },
      get bufferedAmount() {
        return inner.bufferedAmount;
      },
      setHandler: (h) => {
        const timed = opts.timed;
        // (A client's frame through its session: decoded, limited, stamped, forwarded.)
        inner.setHandler(
          timed && h
            ? {
                open: () => h.open?.(),
                close: (info) => h.close(info),
                frame: (bytes) => {
                  const t = performance.now();
                  try {
                    h.frame(bytes);
                  } finally {
                    timed('gate.up', performance.now() - t);
                  }
                },
              }
            : h,
        );
      },
      send: (frame) => {
        stats.bytesOut += frame.length;
        opts.sent(frame.length, address);
        inner.send(frame);
        this.count(conn, frame.length);
      },
      close: (code, reason) => inner.close(code, reason),
    };
    let conn: Conn | null = null;
    const standby = opts.standby();
    if (standby) stats.refusedStandby++;
    const driver = new ServerDriver({
      transport,
      scheduler: this.scheduler,
      upMs: opts.upMs,
      wallMs: this.wallMs,
      host: this,
      config: { build: opts.build, defsHash: opts.defsHash, serverId: opts.serverId, rules: opts.rules, nonce: () => new Uint8Array(randomBytes(16)), standby },
    });
    conn = { driver, address, n: null, accountId: null, watches: false, purse: '', callsign: '', token: '', claimed: null, pending: null, waiting: true, open: false, over: false, slowed: false, forward: [] };
    this.conns.set(driver, conn);
    stats.beforeWelcome++;
    this.waitingBy.set(address, (this.waitingBy.get(address) ?? 0) + 1);
    stats.accepted++;
    stats.sockets = this.conns.size;
  }

  /**
   * THE ACCOUNT's RATE WINDOWS, handed to each of its sessions so that a reconnect does not reset them. THE WINDOWS OF AN
   * ACCOUNT WITH NO SOCKET ARE FORGOTTEN once they are the same as new ones (`AccountLimits.idle`: every window empty, the
   * last catch-up an input-buffer span ago; review 2's finding 9: every account that ever connected kept its set for the
   * process's life) - looked at whenever an account's windows are asked for, as the buckets are.
   */
  private limitsOf(purse: string): AccountLimits {
    const now = this.wallMs();
    const up = this.opts.upMs();
    for (const [id, w] of this.limits) if (id !== purse && !this.stands(id) && w.idle(now, up)) this.limits.delete(id);
    let l = this.limits.get(purse);
    if (!l) this.limits.set(purse, (l = new AccountLimits(this.opts.rules)));
    return l;
  }

  /** Whether a session with this purse is in. */
  private stands(purse: string): boolean {
    return this.byAccount.has(purse) || this.watchers.has(purse);
  }

  /** How many accounts' rate windows are kept (the metrics; review 2's finding 9). */
  get limitsKept(): number {
    return this.limits.size;
  }

  /** The account's part of the downstream budget; the buckets of accounts with no socket and no use for a burst window are forgotten here. */
  private bucketOf(purse: string): BudgetAccount {
    const now = this.wallMs();
    const keepMs = this.opts.rules.limits.downstreamBurstWindow * 1000;
    for (const [id, b] of this.buckets) if (id !== purse && !this.stands(id) && b.last !== null && now - b.last > keepMs) this.buckets.delete(id);
    let b = this.buckets.get(purse);
    if (!b) this.buckets.set(purse, (b = new BudgetAccount()));
    return b;
  }

  /** Bytes sent to a socket count against the day and its account's share of it; past either the account is slowed until 00:00 UTC, and told so. */
  private count(conn: Conn | null, bytes: number): void {
    this.day.add(bytes);
    const settings = this.opts.admission?.settings.sockets;
    const account = conn?.accountId;
    if (!settings || !conn || !account) return;
    this.accountDay.add(account, bytes);
    const of = !this.day.open ? 'day' : !this.accountDay.open(account) ? 'account' : null;
    const bucket = this.buckets.get(conn.purse);
    if (bucket) bucket.slow = of === null ? null : settings.slowBytesPerS;
    if (of === null) conn.slowed = false;
    if (of === null || conn.slowed || !conn.open) return;
    conn.slowed = true;
    const endsS = this.day.secondsToReset();
    // (Behind the frame that is being sent.)
    this.scheduler.setTimer(0, () => conn.driver.push({ type: 'notice', kind: 'info', text: slowedWords(of, endsS), untilUpMs: null }));
    const limit = of === 'day' ? 'SOCKET_BYTES_PER_DAY' : 'SOCKET_PER_ACCOUNT_BYTES_PER_DAY';
    const once = `${limit} ${new Date(this.wallMs()).toISOString().slice(0, 10)}`;
    if (this.toldSlow.has(once)) return;
    this.toldSlow.add(once);
    this.opts.log('sockets-slowed', { limit, opensInS: endsS });
  }

  /** How many accounts' buckets are kept (the metrics). */
  get bucketsKept(): number {
    return this.buckets.size;
  }

  /**
   * BYTES RELEASED TO THE SOCKETS BY CLASS, over every session this gateway has had (the budget's own account,
   * records without the frame headers): [control, the pilot's island, the near-tier message, the relevant set
   * and the view models]. "Bytes per client per tier" of the load rows is this over the clients and the seconds.
   */
  get bytesByClass(): [number, number, number, number] {
    const out: [number, number, number, number] = [...this.closedClassBytes];
    for (const conn of this.conns.values()) {
      const sent = conn.driver.session.budget.stats.sentBytes;
      for (let i = 0; i < 4; i++) out[i]! += sent[i]!;
    }
    return out;
  }

  /**
   * EACH OPEN SESSION'S DOWNSTREAM BUDGET AS IT STANDS (the operator's reading and a suite's: what one pilot's link
   * was sent by class, what the budget shed of it, the rate of its island's deltas and the longest a record that
   * nothing replaces has waited): the budget's own account, read where it stands. WITH THE STRUCTURAL LOAN
   * (src/net/session/budget.ts): the bytes that left on it, the deepest it stood, what is open now, the records
   * that waited for its cap, what the structure reserve paid; and the state-form outcomes taken and let go.
   * (`superseded[1]` counts EVERY record of the island's class that a newer one replaced, deltas and keys with
   * the outcomes: it is no count of outcomes.)
   */
  sessionLines(): { accountId: string; callsign: string; sentBytes: [number, number, number, number]; superseded: [number, number, number, number]; outcomes: number; outcomesWaiting: number; outcomesFromReserve: number; outcomeReserveBytes: number; posesWithheld: number; pinned: number; deltas: number; deltaRateHz: number; farDeltas: number; framesDropped: number; nearDropped: number; maxReliableWaitMs: number; burstSeconds: number; stateOutcomes: number; stateOutcomesLost: number; structureReserveBytes: number; loanBytes: number; loanPeakBytes: number; loanOpen: number; capHeld: number }[] {
    const out: ReturnType<Gateway['sessionLines']> = [];
    for (const conn of this.byAccount.values()) {
      if (!conn.open || conn.accountId === null) continue;
      const budget = conn.driver.session.budget;
      const b = budget.stats;
      out.push({ accountId: conn.accountId, callsign: conn.callsign, sentBytes: [...b.sentBytes], superseded: [...b.superseded], outcomes: b.outcomes, outcomesWaiting: budget.outcomesWaiting, outcomesFromReserve: b.outcomesFromReserve, outcomeReserveBytes: b.outcomeReserveBytes, posesWithheld: b.posesWithheld, pinned: b.pinned, deltas: b.deltas, deltaRateHz: b.deltaRateHz, farDeltas: b.farDeltas, framesDropped: b.framesDropped, nearDropped: b.nearDropped, maxReliableWaitMs: b.maxReliableWaitMs, burstSeconds: b.burstSeconds, stateOutcomes: b.stateOutcomes, stateOutcomesLost: b.stateOutcomesLost, structureReserveBytes: b.structureReserveBytes, loanBytes: b.loanBytes, loanPeakBytes: b.loanPeakBytes, loanOpen: budget.loan, capHeld: b.capHeld });
    }
    return out;
  }

  /**
   * A PROOF IS CHECKED AGAINST THE ACCOUNT's KEYS (one query on the spare connection), BOUNDED (review 2's finding 11):
   * an address that has presented `authPerAddressMinute` proofs in the last minute is answered `busy` without a query; and
   * a query the store refuses for its queue's bound (`DbBusy`) or that fails (a statement timeout) is `busy` too, never "the
   * key is not known" - the client tries again after `retryAfterMs`.
   */
  private identify(req: IdentityProof, driver: ServerDriver, then: (conn: Conn, account: { accountId: string; callsign: string }) => void, refuse: () => void, busy: (retryAfterMs: number, text?: string) => void): void {
    const conn = this.conns.get(driver);
    if (!conn) return;
    const wait = this.authAttempts?.take(conn.address, this.wallMs()) ?? null;
    if (wait !== null) {
      this.stats.authBusy++;
      busy(wait * 1000);
      return;
    }
    this.opts.accounts.verify(req).then(
      (account) => {
        if (!this.conns.has(driver)) return;
        if (!account) {
          this.stats.authFailed++;
          refuse();
          return;
        }
        // (A session taken up again is sent its island whole; who only looks on is sent none.)
        const owes = req.watching ? 0 : this.buckets.get(account.accountId)?.enterWaitMs(this.wallMs(), this.opts.rules.limits.downstreamBytesPerSecond) ?? 0;
        if (owes > 0) {
          busy(owes, `You have been sent more than one pilot may be for now. The game tries again in ${Math.ceil(owes / 1000)} s.`);
          return;
        }
        then(conn, account);
      },
      (e: unknown) => {
        this.stats.authBusy++;
        this.opts.log('identity-failed', { error: (e as Error).message });
        if (this.conns.has(driver)) busy(AUTH_BUSY_RETRY_MS);
      },
    );
  }

  private open(conn: Conn, account: { accountId: string; callsign: string }, token: string, kind: 'auth' | 'resume'): void {
    // One session per account flies at a time. AN AUTH (a new session, which the shard always opens) takes the one that
    // stands over now: it is told and closed, and the shard hears of it before the new one. A RESUME TAKES NOTHING OVER
    // AND ITS TOKEN IS NOBODY's UNTIL THE SHARD HAS SAID IT IS THE ACCOUNT's SESSION (review 2's findings 4 and 7: a resume
    // the shard refused had closed the standing session and told the shard it was `over`, leaving the ship flying with
    // no socket; and the client's chosen string was a live token meanwhile): `opened` ok then takes over (`takeOverFor`).
    if (kind === 'auth') this.takeOverFor(conn, account.accountId);
    this.welcomed(conn);
    conn.n = this.nextSession++;
    conn.accountId = conn.purse = account.accountId;
    conn.callsign = account.callsign;
    conn.token = kind === 'auth' ? token : '';
    conn.claimed = kind === 'resume' ? token : null;
    conn.pending = kind;
    conn.open = true;
    this.bySession.set(conn.n, conn);
    if (kind === 'auth') this.byAccount.set(account.accountId, conn);
    this.opts.toShard({ t: 'open', session: conn.n, accountId: account.accountId, callsign: account.callsign, token, resume: kind === 'resume' });
  }

  /**
   * ONE MORE LOOKS ON: any number of an account's devices up to the setting, beside its pilot and never instead of them. `again`:
   * the token of the watch session its socket was lost of, whose place it takes when that socket still stands. A watch session
   * holds nothing, so it is a new one every time. Null: it is in; otherwise what it is refused with.
   */
  private openWatch(conn: Conn, account: { accountId: string; callsign: string }, kind: 'auth' | 'resume', again: string | null): { ok: false; reason: 'full'; text: string; retryAfterMs: number } | null {
    const { accountId, callsign } = account;
    const { total, perAccount, perAddress, retryMs } = this.watch;
    const all = [...this.watchers.values()];
    const old = again === null ? undefined : all.find((w) => w.accountId === accountId && w.token === again);
    const others = all.filter((w) => w !== old);
    const mine = others.filter((w) => w.accountId === accountId).length;
    const text =
      mine >= perAccount
        ? `You are watching on ${mine} devices already, as many as may be at once. Close one of them to watch here.`
        : others.length >= total
          ? `${others.length} people are watching already, as many as may be at once. The game keeps trying.`
          : others.filter((w) => w.address === conn.address).length >= perAddress
            ? 'As many are watching from your network address as may be at once. The game keeps trying.'
            : null;
    if (text !== null) {
      this.stats.refusedWatching++;
      return { ok: false, reason: 'full', text, retryAfterMs: retryMs };
    }
    const places = Array.from({ length: perAccount }, (_, i) => `${accountId}#${i}`);
    const purse = old?.purse ?? places.find((p) => !this.watchers.has(p))!;
    this.welcomed(conn);
    Object.assign(conn, { n: this.nextSession++, accountId, callsign, watches: true, purse, token: sessionToken(accountId), pending: kind, open: true } satisfies Partial<Conn>);
    this.watchers.set(purse, conn);
    this.bySession.set(conn.n!, conn);
    this.stats.watching = this.watchers.size;
    old?.driver.enter((s) => s.takeOver());
    this.opts.toShard({ t: 'open', session: conn.n!, accountId, callsign, token: conn.token, resume: false, watches: true });
    return null;
  }

  /** The account's session that stands, if another than `conn`, is told it is taken over and closed, and the shard hears of it (`over`: another session has the account). */
  private takeOverFor(conn: Conn, accountId: string): void {
    const old = this.byAccount.get(accountId);
    if (!old || old === conn) return;
    old.over = true;
    this.stats.takenOver++;
    if (old.open && old.n !== null) this.opts.toShard({ t: 'lost', session: old.n, over: true });
    old.open = false;
    old.driver.enter((s) => s.takeOver());
  }

  /**
   * The refusal of an address from which as many OTHER accounts are in as may be at once; null while there is room. Asked
   * of a resume too: it passes the admission queue, and sessions dropped and taken up again would pile up past the number.
   */
  private addressFull(conn: Conn, accountId: string): { ok: false; reason: 'full'; text: string; retryAfterMs: number } | null {
    const queue = this.opts.admission;
    if (!queue) return null;
    const others = new Set<string>();
    for (const c of this.conns.values()) if (c.open && !c.watches && c.address === conn.address && c.accountId !== null && c.accountId !== accountId) others.add(c.accountId);
    if (others.size < queue.perAddress(conn.address, this.wallMs())) return null;
    this.stats.refusedSocketsOfAddress++;
    return { ok: false, reason: 'full', text: `${others.size} pilots are in the game from your network address, as many as may be at once. You get a place as soon as one of them leaves; the game keeps trying.`, retryAfterMs: queue.settings.retryMs };
  }

  // ------------------------------------------------------------------------------ the session layer's host

  verifyAuth(req: IdentityProof, driver: ServerDriver): void {
    this.identify(
      req,
      driver,
      (conn, account) => {
        if (req.watching) {
          const refused = this.openWatch(conn, account, 'auth', null);
          if (refused) driver.authResult({ ...refused, queue: null });
          return;
        }
        const crowded = this.addressFull(conn, account.accountId);
        if (crowded) return driver.authResult({ ...crowded, queue: null });
        // THE ADMISSION CAP: a new session of an account that is not in is refused once the lobby is full (no
        // admission queue is kept yet: the client is told when to ask again, and watches from the public documents).
        const cap = this.opts.admissionCap?.() ?? null;
        if (cap !== null && !this.byAccount.has(account.accountId)) {
          // THE ADMISSION QUEUE (./admission.ts): the account is let in, or told its place and when to ask again;
          // a place that frees is the head's. (A gateway that was given no queue refuses at the cap and says no more.)
          const queue = this.opts.admission;
          if (queue) {
            const answer = queue.ask(account.accountId, this.byAccount.size, cap, this.wallMs());
            if (!answer.admit) {
              this.stats.refusedFull++;
              const why = this.opts.busy?.() ? 'The server is busy and lets nobody new in for the moment' : `The lobby is full (${cap} pilots)`;
              driver.authResult({ ok: false, reason: 'full', text: `${why}: you are number ${answer.position} in the queue.`, retryAfterMs: answer.retryAfterMs, queue: { position: answer.position, etaSeconds: answer.etaSeconds } });
              return;
            }
          } else if (this.byAccount.size >= cap) {
            this.stats.refusedFull++;
            driver.authResult({ ok: false, reason: 'full', text: `The lobby is full (${cap} pilots).`, retryAfterMs: null, queue: null });
            return;
          }
        }
        this.open(conn, account, sessionToken(account.accountId), 'auth');
      },
      () => driver.authResult({ ok: false, reason: 'auth', text: 'This device key is not known.' }),
      (retryAfterMs, text = BUSY) => driver.authResult({ ok: false, reason: 'rateLimited', text, retryAfterMs, queue: null }),
    );
  }

  /** Whether `token` is the token of a session whose socket stands (the publisher: such a request is not anonymous, 13.1). */
  liveToken(token: string): boolean {
    return this.accountOfToken(token) !== null;
  }

  /**
   * The account of the session whose socket stands with `token` (null: none): the scope of what the API answers a pilot in
   * flight. ONLY A SESSION THE SHARD HAS OPENED (review 2's finding 7: a resume's claimed token is nobody's until the shard
   * has said it is the account's session, `Conn.claimed`).
   */
  accountOfToken(token: string): string | null {
    if (token.length === 0) return null;
    for (const kept of [this.byAccount, this.watchers]) for (const conn of kept.values()) if (conn.open && conn.pending === null && conn.token === token) return conn.accountId;
    return null;
  }

  resume(req: IdentityProof & { session: string; relevantSeq: number | null }, driver: ServerDriver): void {
    // The token alone takes no flight: the device key signs the fresh nonce, and the shard holds the token's session.
    this.identify(
      req,
      driver,
      (conn, account) => {
        const refused = req.watching ? this.openWatch(conn, account, 'resume', req.session) : this.addressFull(conn, account.accountId);
        if (refused) driver.resumeResult(refused);
        else if (!req.watching) this.open(conn, account, req.session, 'resume');
      },
      () => driver.resumeResult({ ok: false, reason: 'auth', text: 'This device key is not known.' }),
      (retryAfterMs, text = BUSY) => driver.resumeResult({ ok: false, reason: 'rateLimited', text, retryAfterMs }),
    );
  }

  forward(message: ClientMessage, driver: ServerDriver): void {
    const conn = this.conns.get(driver);
    if (!conn || conn.n === null || !conn.open) return;
    conn.forward.push(message);
    this.dirty.add(conn);
    this.opts.kick();
  }

  lost(_info: unknown, driver: ServerDriver): void {
    const conn = this.conns.get(driver);
    if (!conn) return;
    if (conn.open && conn.n !== null) this.opts.toShard({ t: 'lost', session: conn.n, over: false });
    conn.open = false;
  }

  phase(phase: string, driver: ServerDriver): void {
    if (phase !== 'closed') return;
    const conn = this.conns.get(driver);
    if (!conn) return;
    if (conn.open && conn.n !== null) this.opts.toShard({ t: 'lost', session: conn.n, over: conn.over });
    conn.open = false;
    this.welcomed(conn);
    this.addInputs(this.closedInputs, driver);
    for (let i = 0; i < 4; i++) this.closedClassBytes[i]! += driver.session.budget.stats.sentBytes[i]!;
    this.conns.delete(driver);
    if (conn.n !== null) this.bySession.delete(conn.n);
    if (conn.accountId !== null && this.byAccount.get(conn.accountId) === conn) {
      this.byAccount.delete(conn.accountId);
      // (A place is free: the queue's estimate is made of when places free.)
      this.opts.admission?.freed(this.wallMs());
    }
    if (this.watchers.get(conn.purse) === conn) this.watchers.delete(conn.purse);
    this.stats.watching = this.watchers.size;
    this.dirty.delete(conn);
    this.stats.sockets = this.conns.size;
    this.stats.online = this.byAccount.size;
  }

  error(e: unknown): void {
    this.opts.log('session-error', { error: e instanceof Error ? e.message : String(e) });
  }

  /** A session's budget let go of a state-form outcome: the shard tells the island (the member's next outcome is whole). */
  replicaLost(island: number, vesselId: string): void {
    this.stats.replicasLost++;
    this.opts.toShard({ t: 'replicaLost', island, vesselId });
    this.opts.kick();
  }

  // ---------------------------------------------------------------------------------------- the link

  /** What the sessions accepted since the last flush, one frame per session (the caller sends the batch). */
  flushForwarded(): void {
    if (this.dirty.size === 0) return;
    const t = performance.now();
    this.forwardAll();
    this.opts.timed?.('gate.forward', performance.now() - t);
  }

  private forwardAll(): void {
    for (const conn of this.dirty) {
      if (conn.n === null || !conn.open) continue;
      const list = conn.forward;
      conn.forward = [];
      for (let i = 0; i < list.length; i += MAX_CLIENT_FRAME_MESSAGES) {
        this.opts.toShard({ t: 'client', session: conn.n, frame: encodeFrame(list.slice(i, i + MAX_CLIENT_FRAME_MESSAGES)) });
        this.stats.framesToShard++;
      }
    }
    this.dirty.clear();
  }

  get hasForwarded(): boolean {
    return this.dirty.size > 0;
  }

  /** A message of the shard for a session (the others are the directory's: the caller sorts them). */
  fromShard(m: FromShard): void {
    if (m.t === 'server') {
      // Decoded in the order sent, whether or not the session is still there: the frames share the link's handle table.
      const t0 = performance.now();
      const decoded = decodeFrame(m.frame, { source: 'server', handles: this.handles });
      const t1 = performance.now();
      this.opts.timed?.('gate.down.decode', t1 - t0);
      if (!decoded.ok) {
        this.opts.log('link-frame-bad', { session: m.session, error: decoded.error.code });
        return;
      }
      const conn = this.bySession.get(m.session);
      if (!conn || !conn.open) return;
      const list = (decoded.messages as ServerMessage[]).filter((x) => x.type !== 'handles');
      conn.driver.enter((s) => {
        for (const x of list) s.push(x);
      });
      this.opts.timed?.('gate.down.push', performance.now() - t1);
      return;
    }
    if (m.t !== 'opened' && m.t !== 'clock' && m.t !== 'ownSlot' && m.t !== 'debris' && m.t !== 'closing' && m.t !== 'keyMembers' && m.t !== 'ack' && m.t !== 'drop' && m.t !== 'entered' && m.t !== 'cmd') return;
    const conn = this.bySession.get(m.session);
    if (m.t === 'ack') {
      this.closedInputs.acks++;
      if (!conn) this.closedInputs.acksUnmatched++;
    }
    if (!conn) return;
    const d = conn.driver;
    switch (m.t) {
      case 'opened': {
        const kind = conn.pending;
        conn.pending = null;
        const claimed = conn.claimed;
        conn.claimed = null;
        if (!m.ok) {
          // (A refused resume took nothing over: the account's standing session, if one stands, flies on.)
          conn.open = false;
          if (kind === 'resume') d.resumeResult({ ok: false, reason: 'resume', text: m.text });
          else d.authResult({ ok: false, reason: 'auth', text: m.text });
          return;
        }
        if (kind === 'resume' && !conn.watches) {
          // THE SHARD SAID THE TOKEN IS THE ACCOUNT's SESSION: now it is taken over, and the token is this session's.
          this.takeOverFor(conn, conn.accountId!);
          conn.token = claimed ?? '';
          this.byAccount.set(conn.accountId!, conn);
        }
        const base = { ok: true as const, accountId: conn.accountId!, callsign: conn.callsign, session: conn.token, liveTick: m.liveTick, serverMs: this.wallMs(), upMs: m.upMs, limits: this.limitsOf(conn.purse), budget: this.bucketOf(conn.purse) };
        if (kind === 'resume') d.resumeResult({ ...base, seat: m.seat });
        else d.authResult(base);
        if (this.toAll !== null) d.push(this.toAll());
        this.stats.online = this.byAccount.size;
        return;
      }
      case 'clock':
        d.enter((s) => s.setClock(m.clock));
        return;
      case 'ownSlot':
        d.enter((s) => s.setOwnSlot(m.slot));
        return;
      case 'debris':
        d.enter((s) => s.setDebris(m.ids));
        return;
      case 'closing':
        // (The outcomes that ended a following: each a record in the session's budget, request server-persistence-25.)
        d.enter((s) => s.setClosing(m.marks));
        return;
      case 'keyMembers':
        d.enter((s) => s.setKeyMembers(m.ids));
        return;
      case 'ack':
        d.enter((s) => {
          if (!s.inputApplied(m.seq, m.tick, m.atOnce)) this.closedInputs.acksUnmatched++;
        });
        return;
      case 'drop':
        // The universe did not take the sample: its client is told at once, and whether it was for a station they had left.
        d.enter((s) => {
          if (s.inputRefused(m.seq, m.reason)) this.closedInputs.refusedTold++;
        });
        return;
      case 'entered':
        d.enter((s) => s.entered(m.reqId, m.result));
        return;
      case 'cmd':
        d.enter((s) => s.commandResult(m.cmdId, m.ok, m.appliedTick, m.reason, m.alternative, m.founded));
        return;
    }
  }

  /** Every session is told and closed in order (a drain): its client resumes on whoever accepts next. */
  endAll(reason: 'drain' | 'maintenance', text: string): void {
    for (const conn of [...this.conns.values()]) conn.driver.enter((s) => s.end(reason, text));
  }

  /** A notice to every session that is online (`recovering`, `draining`). */
  notice(message: Notice): void {
    for (const conn of this.conns.values()) if (conn.open) conn.driver.push(message);
  }

  /** One that whoever comes from now on is told too, as it reads then. */
  noticeToAll(of: () => Notice): void {
    this.toAll = of;
    this.notice(of());
  }
}
