/**
 * A WIRE-LEVEL CLIENT: the session layer's client half of src/net (`ClientSession` on a `ClientDriver`) over a
 * real WebSocket, with a device key of its own. No replica, no src/client: it sends what a pilot's seat sends
 * (stamped inputs, commands, a spawn) and keeps what it is sent. It finds the gateway through the stack's
 * endpoint document at every connection attempt, as a browser does: it is never handed an address.
 */
import { webcrypto } from 'node:crypto';
import type { ClockState, TimeRequest } from '@/core/contracts/net';
import type { SpawnRequest } from '@/core/contracts/session';
import type { EnterRequest } from '@/core/contracts/things';
import type { ServerMessage } from '@/core/contracts/wire';
import type { SeatCommand } from '@/sim/control/words';
import { board, launch, levers, press } from '../../support/words';
import { clockTickAt } from '@/core/contracts/universe';
import { ClientDriver, ClientSession, connectWebSocket, isControlFrame, RealScheduler, type Transport } from '@/net';
import { proofBytes } from '../../../server/gate/identity';
import { endpoints, until } from './stack';

/** Message types that arrive tens of times a second: counted, and only the newest of each is kept. */
const HIGH_RATE = new Set(['islandKey', 'islandDelta', 'islandSlow', 'inputAck', 'near', 'relevantDelta', 'durable', 'timeSyncReply']);

/** The answer to a launch or a seat asked for; a ship of one craft has its name. */
export type Seat = { ok: true; vesselId: string; station: number } | { ok: false; reason: string };

export class WireClient {
  readonly session: ClientSession;
  readonly driver: ClientDriver;
  readonly scheduler = new RealScheduler();
  /** Every message that is not high-rate, in order. */
  readonly kept: ServerMessage[] = [];
  readonly counts = new Map<string, number>();
  readonly newest = new Map<string, ServerMessage>();
  /** Every message as it arrives, for a suite that measures the stream. */
  onMessage: ((m: ServerMessage) => void) | null = null;
  /** Inputs the server applied later than they were stamped for. */
  lateInputs = 0;
  /** Each of them: the client's number of the sample and the tick it was applied at. */
  readonly lateSamples: { seq: number; appliedTick: number }[] = [];
  ackedInputs = 0;
  /** The newest of the client's own sample numbers that was acknowledged (the server's promise that it is durable). */
  lastAckedSeq = 0;
  /** Samples the server said it did not apply (`inputDropped`, protocol 7). */
  droppedInputs = 0;
  /** Each of them: the client's number of the sample and the server's reason. */
  readonly droppedSamples: { seq: number; reason: string }[] = [];
  /** The client's own sample numbers that were acknowledged or told dropped (what `silentUpTo` looks in). */
  readonly answeredSeqs = new Set<number>();
  /** The tick of the newest frame of the pilot's island that arrived (an enter, a key, a delta that is no control frame), and of the newest `durable`; -1 before the first. */
  frameTick = -1;
  durableTick = -1;
  /** The pilot's own clock as last stated, else the live clock. */
  ownClock: ClockState | null = null;
  liveClock: ClockState | null = null;
  /** While true every connection attempt goes nowhere (the client's network is down). */
  blocked = false;
  connects = 0;
  refusals: string[] = [];
  /** How every socket of this client ended: the close code and reason. */
  readonly closes: string[] = [];
  /** The number of the station the pilot sits at, as last told. */
  station = 0;
  private candidate = 0;

  private constructor(
    readonly accountId: string,
    readonly callsign: string,
    private readonly key: webcrypto.CryptoKey,
    build: string,
    defsHash: string,
  ) {
    let seed = 0x9e3779b9;
    this.session = new ClientSession({
      build,
      defsHash,
      cpuScore: null,
      accountId,
      random: () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 2 ** 32;
      },
    });
    this.driver = new ClientDriver({
      session: this.session,
      scheduler: this.scheduler,
      connect: (_attempt, next) => this.open(next),
      sign: async (nonce, serverId, signedBuild) => new Uint8Array(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.key, proofBytes(nonce, serverId, signedBuild))),
      onMessage: (m) => this.heard(m),
      onError: (e) => {
        throw e;
      },
    });
  }

  /** A new account with a new device key (POST /api/account on the endpoint document's API), ready to connect. */
  static async create(callsign: string, build: string, defsHash: string): Promise<WireClient> {
    const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const publicKey = Buffer.from(await webcrypto.subtle.exportKey('raw', pair.publicKey)).toString('base64');
    const res = await fetch(`${endpoints().api[0]}/api/account`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ callsign, publicKey }) });
    const body = (await res.json()) as { accountId?: string; callsign?: string; error?: string };
    if (res.status !== 201 || !body.accountId) throw new Error(`account "${callsign}" was not made: ${res.status} ${body.error ?? ''}`);
    return new WireClient(body.accountId, body.callsign!, pair.privateKey, build, defsHash);
  }

  /** A client of an account that exists, with a device key of it (a key bound by a recovery code). */
  static of(accountId: string, callsign: string, privateKey: webcrypto.CryptoKey, build: string, defsHash: string): WireClient {
    return new WireClient(accountId, callsign, privateKey, build, defsHash);
  }

  /** The same player on the page as it is served now: a page joins a server of another build by itself, on a new session (src/app/universeLink.ts). */
  onBuild(build: string, defsHash: string): WireClient {
    return new WireClient(this.accountId, this.callsign, this.key, build, defsHash);
  }

  /** The token of the session's last welcome (what a request of a player in flight carries: `authorization: Bearer`). */
  get token(): string | null {
    return this.session.session;
  }

  /** Why the server refused the session's last Hello (the session layer keeps it; it delivers no message for it); null: it did not. */
  get refusal(): { reason: string; retryAfterMs: number | null } | null {
    const r = this.session.refusal;
    return r ? { reason: r.reason, retryAfterMs: r.retryAfterMs } : null;
  }

  /** The device key's signature (r || s, base64) over a sentence: what the API asks outside a session (`renew:`, `rename:`, `delete:`). */
  async sign(text: string): Promise<string> {
    return Buffer.from(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.key, new TextEncoder().encode(text))).toString('base64');
  }

  private open(next: boolean): Transport {
    this.connects++;
    if (this.blocked) return connectWebSocket('ws://127.0.0.1:9');
    const gates = endpoints().gate;
    if (next) this.candidate++;
    const t = connectWebSocket(gates[this.candidate % gates.length]!);
    // How each socket ended, as the transport says it (the code and the server's reason): a suite's diagnosis.
    const closes = this.closes;
    return {
      kind: t.kind,
      get state() {
        return t.state;
      },
      get bufferedAmount() {
        return t.bufferedAmount;
      },
      setHandler: (h) =>
        t.setHandler(
          h && {
            open: () => h.open?.(),
            frame: (bytes) => h.frame(bytes),
            close: (info) => {
              closes.push(`${info.code} ${info.reason}`);
              h.close(info);
            },
          },
        ),
      send: (frame) => t.send(frame),
      close: (code, reason) => t.close(code, reason),
    };
  }

  private heard(m: ServerMessage): void {
    this.counts.set(m.type, (this.counts.get(m.type) ?? 0) + 1);
    this.newest.set(m.type, m);
    this.onMessage?.(m);
    if (m.type === 'clock') {
      if (m.role === 'own') this.ownClock = m.clock;
      else this.liveClock = m.clock;
    } else if (m.type === 'welcome') {
      this.ownClock = null;
      this.station = m.resumed?.station ?? 0;
    } else if (m.type === 'entered') {
      if (m.result.ok) this.station = m.result.station;
    } else if (m.type === 'inputAck') {
      this.lateInputs += m.late.length;
      this.ackedInputs += m.late.length + m.stamped.reduce((n, r) => n + r.to - r.from + 1, 0);
      for (const r of m.stamped) {
        this.lastAckedSeq = Math.max(this.lastAckedSeq, r.to);
        for (let seq = r.from; seq <= r.to; seq++) this.answeredSeqs.add(seq);
      }
      for (const l of m.late) {
        this.lastAckedSeq = Math.max(this.lastAckedSeq, l.seq);
        this.answeredSeqs.add(l.seq);
        this.lateSamples.push({ seq: l.seq, appliedTick: l.appliedTick });
      }
    } else if (m.type === 'inputDropped') {
      for (const r of m.ranges) {
        this.droppedInputs += r.to - r.from + 1;
        for (let seq = r.from; seq <= r.to; seq++) {
          this.answeredSeqs.add(seq);
          this.droppedSamples.push({ seq, reason: r.reason });
        }
      }
    } else if (m.type === 'durable') this.durableTick = m.tick;
    else if (m.type === 'islandKey' || (m.type === 'islandDelta' && !isControlFrame(m))) this.frameTick = m.tick;
    else if (m.type === 'islandEnter') this.frameTick = m.tick;
    else if (m.type === 'refused') this.refusals.push(m.reason);
    if (!HIGH_RATE.has(m.type)) this.kept.push(m);
  }

  get online(): boolean {
    return this.session.phase === 'online';
  }

  connect(): void {
    this.driver.start();
  }

  async untilOnline(timeoutMs: number): Promise<number> {
    return until(`${this.callsign} online (phase ${this.session.phase}, refusals ${this.refusals.join(',')})`, () => this.online, timeoutMs, 20);
  }

  /** The tick of the pilot's clock now, by the session's estimate of the directory's up-time; null without a clock. */
  tickNow(): number | null {
    const clock = this.ownClock ?? this.liveClock;
    const sync = this.session.clock;
    if (!clock || !sync) return null;
    return clockTickAt(clock, this.scheduler.now() + sync.upOffsetMs);
  }

  async spawn(request: SpawnRequest, timeoutMs = 20_000): Promise<Seat> {
    const reqId = this.sendSpawn(request);
    await until(`the answer to the launch of ${this.callsign}`, () => this.answerTo(reqId) !== null, timeoutMs, 20);
    return this.answerTo(reqId)!;
  }

  private sendEnter(request: EnterRequest): number {
    let reqId = -1;
    this.driver.enter((s) => {
      reqId = s.enter(request);
    });
    return reqId;
  }

  /** Ask for a launch and do not wait for its answer (`answerTo` reads it once it is there). */
  sendSpawn(request: SpawnRequest): number {
    return this.sendEnter(launch(0, request).request);
  }

  /** Ask for the helm of a craft and do not wait for the answer. */
  sendAttach(vesselId: string): number {
    return this.sendEnter(board(0, vesselId).request);
  }

  /** The answer to a launch or a seat asked for, if it has arrived. */
  answerTo(reqId: number): Seat | null {
    const m = this.kept.find((x) => x.type === 'entered' && x.reqId === reqId);
    if (m?.type !== 'entered') return null;
    return m.result.ok ? { ok: true, vesselId: m.result.craft!, station: m.result.station } : { ok: false, reason: m.result.reason };
  }

  /** Leave the seat; resolves with the server's answer. */
  async detach(timeoutMs = 10_000): Promise<{ ok: boolean; reason: string | null }> {
    let id = -1;
    this.driver.enter((s) => {
      id = s.exit();
    });
    let answer: { ok: boolean; reason: string | null } | null = null;
    await until(`the answer to the leave of ${this.callsign}`, () => {
      const m = this.kept.find((x) => x.type === 'commandResult' && x.cmdId === id);
      if (m && m.type === 'commandResult') answer = { ok: m.ok, reason: m.reason };
      return answer !== null;
    }, timeoutMs, 20);
    return answer!;
  }

  /** The levers for a tick: throttle of 255, the stick of 127. */
  input(c: { throttle: number; pitch: number; yaw: number }, applyTick: number): void {
    this.sample(levers(0, applyTick, c.throttle, c.pitch, c.yaw).controls, applyTick);
  }

  /** What the hands do at the station, packed by its profile. */
  sample(controls: Uint8Array, applyTick: number): void {
    this.driver.enter((s) => s.input(this.station, controls, applyTick));
  }

  /** The number the session's next lever sample gets (the samples sent so far are those below it, from `first`). */
  nextInputSeq(): number {
    let next = 0;
    this.driver.enter((s) => {
      next = s.inputs.next;
    });
    return next;
  }

  /** The samples numbered `from` to below `to` that were neither acknowledged nor told dropped. */
  silent(from: number, to: number): number[] {
    const out: number[] = [];
    for (let seq = from; seq < to; seq++) if (!this.answeredSeqs.has(seq)) out.push(seq);
    return out;
  }

  command(tick: number, command: SeatCommand): number {
    const { action, arg } = press(0, tick, command);
    let id = -1;
    this.driver.enter((s) => {
      id = s.act(tick, this.station, action, arg);
    });
    return id;
  }

  /** Out of the universe with a craft of one's own. */
  scrap(craft: string): number {
    let id = -1;
    this.driver.enter((s) => {
      id = s.manage({ kind: 'scrap', craft });
    });
    return id;
  }

  /** A time request (`time` of the session layer, which paces it as the directory counts it); its id. */
  time(tick: number, request: TimeRequest): number {
    let id = -1;
    this.driver.enter((s) => {
      id = s.time(tick, request);
    });
    return id;
  }

  /** The server's answer to a command or a time request by its id, once it has arrived (the session's own refusal included). */
  resultOf(cmdId: number): { ok: boolean; reason: string | null } | null {
    const m = this.kept.find((x) => x.type === 'commandResult' && x.cmdId === cmdId);
    return m && m.type === 'commandResult' ? { ok: m.ok, reason: m.reason } : null;
  }

  /** The messages of a type that were kept (not the high-rate ones: `newest` and `counts` have those). */
  of<T extends ServerMessage['type']>(type: T): Extract<ServerMessage, { type: T }>[] {
    return this.kept.filter((m) => m.type === type) as Extract<ServerMessage, { type: T }>[];
  }

  stop(): void {
    this.driver.stop();
  }
}
