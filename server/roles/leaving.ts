/**
 * A DEPLOY THAT WAITS. A server that is told to stop and whose successor flies another version hands it documents and no flights: what
 * is in the air or under thrust would be put back to where it last stood or coasted. So it stays a while: nobody is given a pad any
 * more, everybody is told, and it goes as soon as nothing is under way, or when the time is up. (Whoever sits on a pad already may
 * still lift off: they have been told what becomes of a flight that is not over by then.) For a successor of its own version it
 * does not wait at all: that one goes on with every flight.
 */
import type { UnderWay } from '../link/messages';

/** How long at the most, as a pilot is told it. */
export function atMost(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return `in ${minutes === 1 ? 'a minute' : `${minutes} minutes`} at the latest`;
}

export interface LeavingDeps {
  /** What this build flies, and what the process that waits for the lease says that it flies (null: none waits). */
  flight: string;
  wanted: () => Promise<string | null>;
  /** The longest it stays, s. */
  maxS: number;
  /** Of the time the platform gives, what the freeze and the last batch are to have, s. */
  lastS: number;
  /** Wall clock, ms. */
  now: () => number;
  /** A timer; the answer stops it. */
  timer: (ms: number, fn: () => void) => () => void;
  /** It stays, until `untilMs` at the latest: the shard and the pilots are told. */
  stay: (untilMs: number) => void;
  log: { info(event: string, fields?: Record<string, unknown>): void; warn(event: string, fields?: Record<string, unknown>): void };
}

export class Leaving {
  private stands: { wanted: string; since: number; until: number; vessels: readonly UnderWay[] | null; go: (why: string) => void } | null = null;

  constructor(private readonly deps: LeavingDeps) {}

  /** It is told to stop, by `deadlineMs` (Infinity: nobody says). Resolves when it may. */
  async wait(deadlineMs: number): Promise<void> {
    const { deps } = this;
    const wanted = await deps.wanted().catch(() => null);
    const since = deps.now();
    const until = Math.min(since + deps.maxS * 1000, deadlineMs - deps.lastS * 1000);
    if (wanted === null || wanted === deps.flight || until <= since) return;
    await new Promise<void>((resolve) => {
      const go = (why: string): void => {
        stop();
        const left = this.stands?.vessels ?? [];
        this.stands = null;
        const fields = { why, waitedS: Math.round((deps.now() - since) / 1000), stillUnderWay: left };
        if (left.length > 0) deps.log.warn('deploy-wait-over', fields);
        else deps.log.info('deploy-wait-over', fields);
        resolve();
      };
      const stop = deps.timer(until - since, () => go('the time is up'));
      this.stands = { wanted, since, until, vessels: null, go };
      deps.log.info('deploy-wait', { flies: deps.flight, wanted, atMostS: Math.round((until - since) / 1000) });
      deps.stay(until);
    });
  }

  /** What the shard says is under way. */
  underWay(vessels: readonly UnderWay[]): void {
    if (this.stands === null) return;
    this.stands.vessels = vessels;
    if (vessels.length === 0) this.stands.go('nothing is under way');
  }

  get waits(): boolean {
    return this.stands !== null;
  }

  view(): { wanted: string; forS: number; atMostS: number; underWay: readonly UnderWay[] | null } | null {
    if (this.stands === null) return null;
    const { wanted, since, until, vessels } = this.stands;
    return { wanted, forS: Math.round((this.deps.now() - since) / 1000), atMostS: Math.round((until - since) / 1000), underWay: vessels };
  }
}
