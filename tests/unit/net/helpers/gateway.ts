/**
 * A gateway session brought online for the budget's tests: the REAL `ServerSession` (the cut of an island delta
 * into its near and far parts, the role of every operation, the downstream budget), driven on a virtual clock.
 * `at(now)` passes time (and a client ping a second, so the socket is not declared lost); `push(m)` hands the
 * session what a universe would; every record the budget releases is reported with the time it left.
 */
import type { ClockState, ServerMessage, UniverseRules, WireMessageType } from '@/core/contracts/net';
import { DEFAULT_UNIVERSE_RULES, WIRE_PROTOCOL_VERSION } from '@/core/contracts/net';
import { specByCode } from '@/net/codec/v21/messages';
import type { BudgetOptions } from '@/net/session/budget';
import { ServerSession } from '@/net/session/server';

/**
 * NO STRUCTURAL LOAN (src/net/session/budget.ts, "THE STRUCTURAL LOAN"): a case that states THE ORDER AND THE
 * WAITING OF THE LEVELS WHEN THE BUDGET BINDS runs with this, because that order is what holds beyond the loan's
 * cap; with the rules' loan the inelastic records of such a case would leave in the flush of their offer and
 * nothing would wait to be ordered. The loan's own cases run with the rules' value or name another.
 */
export const NO_LOAN: BudgetOptions = { structureBorrowSeconds: 0 };

const LIVE: ClockState ={ id: 'live', kind: 'live', tick0: 0, anchorUpMs: 0, rate: 1, untilTick: null, limitedBy: null, members: [], proposals: [], pending: null };

/** One record as it left the budget. */
export interface Sent {
  atMs: number;
  record: Uint8Array;
  /** The key a sender queue may still supersede it under (a delta's says near part or far part); null for a reliable record. */
  key: string | null;
  type: WireMessageType;
}

export class TestGateway {
  readonly session: ServerSession;
  /** Members whose state-form outcomes the session's budget let go (the host would tell the island). */
  readonly replicasLost: { island: number; vesselId: string }[] = [];
  now = 0;
  private pinged = -1;

  constructor(
    budget: BudgetOptions,
    private readonly onSent: (sent: Sent) => void,
    rules: UniverseRules = DEFAULT_UNIVERSE_RULES,
    /** `ServerConfig.withholdPoses`: no pose of a member while its outcome is unsent (a setting, off unless stated). */
    withholdPoses = false,
  ) {
    const s = new ServerSession({ build: 'b', defsHash: 'd', serverId: 'gw', rules, nonce: () => new Uint8Array(8), budget, withholdPoses }, 0, 0);
    s.messages([{ type: 'hello', protocol: WIRE_PROTOCOL_VERSION, build: 'b', defsHash: 'd', cpuScore: null, resume: null }]);
    s.messages([{ type: 'auth', accountId: 'a', signature: new Uint8Array(2) }]);
    s.authResult({ ok: true, accountId: 'a', callsign: 'A', session: 'tok', liveClock: LIVE, serverMs: 0, upMs: 0 });
    s.setClock(LIVE);
    s.drain();
    if (s.phase !== 'online') throw new Error(`the test gateway is ${s.phase}`);
    this.session = s;
  }

  /** Time passes to `nowMs`. */
  at(nowMs: number): void {
    this.now = nowMs;
    const second = Math.floor(nowMs / 1000);
    if (second !== this.pinged) {
      this.pinged = second;
      this.session.tick(nowMs, nowMs);
      this.session.messages([{ type: 'ping', seq: second }]);
    }
    this.session.tick(nowMs, nowMs);
    this.collect();
  }

  /** The universe hands the session a message. */
  push(m: ServerMessage): void {
    this.session.push(m);
    this.collect();
  }

  private collect(): void {
    for (const a of this.session.drain()) {
      if (a.kind === 'close') throw new Error(`the test gateway closed its socket: ${a.code} ${a.reason}`);
      if (a.kind === 'replicaLost') this.replicasLost.push({ island: a.island, vesselId: a.vesselId });
      if (a.kind !== 'send') continue;
      a.records.forEach((record, i) => this.onSent({ atMs: this.now, record, key: a.keys[i] ?? null, type: specByCode(record[0]!)!.type }));
    }
  }
}
