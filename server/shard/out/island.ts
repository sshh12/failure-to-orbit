/** The island a session flies in: a key once a second, deltas between, and what changes slowly. */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { IslandDeltaMessage, IslandKeyMessage, ServerMessage } from '@/core/contracts/wire';
import { isControlFrame, quantizePose } from '@/net';
import type { UniverseHost } from '@/universe/host';
import type { IslandStream, SessionFrames, SessionKey, StreamTake } from '@/universe/messages';
import { Beat, type Out, type ShardSession } from './out';

/** What the gateway's session is told of a key before the frame that carries it: its members by id, and where the session's own vessel is among them. */
export interface KeyMembers {
  ids: string[];
  ownSlot: number | null;
  /** The session was told another place, or none yet. */
  moved: boolean;
}

interface Told {
  key: SessionKey | null;
  /** The island's tick at its last frame. */
  tick: number;
  ownSlot: number | null | undefined;
  /** This pass handed it somebody's input. */
  carried: boolean;
  members: KeyMembers | null;
}

export class IslandOut implements Out {
  private readonly told = new WeakMap<ShardSession, Told>();

  constructor(
    private readonly host: UniverseHost,
    private readonly stream: IslandStream,
  ) {}

  private of(s: ShardSession): Told {
    let t = this.told.get(s);
    if (!t) this.told.set(s, (t = { key: null, tick: -1, ownSlot: undefined, carried: false, members: null }));
    return t;
  }

  /** The key a session holds, for whoever makes messages against it. */
  frames(s: ShardSession): SessionFrames | null {
    const { key } = this.of(s);
    return key === null ? null : { key, quantise: quantizePose };
  }

  /** What the session was handed of its island in this pass, before its frame is made. */
  taken(s: ShardSession, take: StreamTake): void {
    const t = this.of(s);
    t.carried = false;
    t.members = null;
    for (const { message: m } of take.entries) {
      if (m.type === 'islandOp' && m.body.op === 'input') t.carried = true;
      if (m.type !== 'islandEnter') continue;
      // (The replica made of it holds no key, so the frame of this pass is one.)
      t.key = null;
      // (An outcome that says only what is different is against the replica that was: the next one of each member is whole.)
      const h = this.host.islands.get(m.islandId);
      if (h) for (const id of m.members) h.island.replicaLost(id);
    }
  }

  /**
   * When its island has moved since its last frame, and after every pass that handed it an input: the client places somebody else's input
   * by where the server stood when it took it, and reads that from the frame that follows.
   */
  due(s: ShardSession): boolean {
    const t = this.of(s);
    const h = this.islandOf(s);
    if (h === null) {
      t.key = null;
      t.tick = -1;
      return false;
    }
    return h.island.tick !== t.tick || t.carried;
  }

  push(s: ShardSession, out: ServerMessage[]): void {
    const t = this.of(s);
    const { tick } = this.islandOf(s)!.island;
    let frame: IslandDeltaMessage | IslandKeyMessage | null = t.key !== null && tick - t.key.message.tick < TICKS_PER_SECOND ? this.stream.delta(s.accountId, t.key, quantizePose) : null;
    // (A delta that states one member's stations alone looks like the change of somebody's hands, whose tick is not the island's.)
    if (frame !== null && t.carried && isControlFrame(frame)) frame = null;
    if (frame === null) {
      const key = this.stream.key(s.accountId);
      if (key) {
        t.members = { ids: key.vesselIds, ownSlot: key.ownSlot, moved: key.ownSlot !== t.ownSlot };
        t.ownSlot = key.ownSlot;
        t.key = key;
        frame = key.message;
      }
    }
    t.tick = tick;
    // (The numbers it uses for frames of reference go before it.)
    const numbers = this.stream.framesOf(s.accountId);
    if (numbers) out.push(numbers);
    if (frame) out.push(frame);
  }

  /** What the gateway's session must know of this pass's frame; null when it is no key. */
  members(s: ShardSession): KeyMembers | null {
    return this.of(s).members;
  }

  private islandOf(s: ShardSession) {
    const { u, islands } = this.host;
    const vesselId = u.pilots.get(s.accountId)?.vesselId ?? null;
    const islandId = vesselId === null ? null : (u.vessels.get(vesselId)?.islandId ?? null);
    return islandId === null ? null : (islands.get(islandId) ?? null);
  }
}

/** Twice a second, so many of its slow values at a time. */
export class SlowOut implements Out {
  private readonly beat = new Beat(() => 500);

  constructor(private readonly stream: IslandStream) {}

  due(s: ShardSession, nowMs: number): boolean {
    return this.beat.take(s, nowMs);
  }

  push(s: ShardSession, out: ServerMessage[]): void {
    const slow = this.stream.slow(s.accountId, 24);
    if (slow) out.push(slow);
  }
}
