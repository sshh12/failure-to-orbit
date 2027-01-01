/**
 * WHAT A SESSION IS TOLD, IN PARTS. Each file of this folder is one: it says when it has something to say to a session, puts it into the
 * session's frame, and keeps its own notes of what that session was told. The shard asks them in turn, once a pass.
 */
import type { SessionRates } from '@/core/contracts/view';
import type { ServerMessage } from '@/core/contracts/wire';

/** A session as the parts know it: the socket's number, whose it is and the token its numbering goes by. A socket that comes back is another one. */
export interface ShardSession {
  readonly n: number;
  /** Whose it is in the universe. A session that only watches goes by a name that is nobody's there. */
  readonly accountId: string;
  readonly token: string;
  /** It only watches, and this is the account behind it. */
  readonly watches?: string;
  /** What its device is sent at, within the rules; absent until the gateway has said it: the rules'. */
  rates?: SessionRates;
  /** Its page is hidden. */
  away?: boolean;
}

export interface Out {
  /** Asked once a pass, `nowMs` of up-time. True: `push` follows in this pass, and whatever beat this part keeps has been taken. */
  due(s: ShardSession, nowMs: number): boolean;
  push(s: ShardSession, out: ServerMessage[]): void;
}

/** So many times a second for each session, counted from when a turn was due and not from the pass that came to it. */
export class Beat {
  private readonly at = new WeakMap<ShardSession, number>();

  constructor(private readonly everyMs: (s: ShardSession) => number) {}

  take(s: ShardSession, nowMs: number): boolean {
    const at = this.at.get(s);
    const every = this.everyMs(s);
    if (at !== undefined && nowMs - at < every) return false;
    this.at.set(s, at !== undefined && nowMs - at < 2 * every ? at + every : nowMs);
    return true;
  }

  /** The session's next turn is now. */
  again(s: ShardSession): void {
    this.at.delete(s);
  }
}
