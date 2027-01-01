/**
 * One flight session for the page, whichever session flies: the page's own universe (the menu's scene and Practice)
 * or the shared one (a `NetSession`, once the pilot has a seat there). The renderer, the camera, the map and the HUD
 * hold this object for the page's life.
 *
 * Every holder of a position across frames follows `frame.epoch` and moves by the rebase the snapshot states
 * (src/core/math/frame.ts). Two sessions count their epochs separately and know nothing of each other's origins, so
 * the count, the rebase and the history are stated here over all of them: to a holder a change of session is one more
 * change of the origin.
 */
import type { FlightSession, SimSession } from '@/core/contracts/session';
import type { FrameOrigin, SimSnapshot } from '@/core/contracts/sim';
import { FRAME_HISTORY_EPOCHS, type FrameEpochOrigin } from '@/core/math/frame';

export interface FlightSwitch extends Omit<SimSession, 'ready' | 'dispose'> {
  /** The session that flies now. */
  readonly active: FlightSession;
  /** Another session flies from the next `advance` or `snapshot` on. The one before it is not disposed: whoever made it lets it go. */
  use(session: FlightSession): void;
}

interface Epoch {
  /** The page's own count, and the session (by its turn) and that session's count it stands for. */
  epoch: number;
  turn: number;
  inner: number;
  origin: FrameOrigin;
}

export function createFlightSwitch(first: FlightSession): FlightSwitch {
  let active = first;
  let turn = 0;
  /** The origins handed out, newest first; [0] is the last one. */
  const epochs: Epoch[] = [];
  /** The epoch of the last snapshot that was presented. */
  let presented: number | null = null;
  let revisionBase = 0;
  let lastRevision = -1;

  const present = (s: SimSnapshot, drained: boolean): SimSnapshot => {
    if (epochs.length === 0 || epochs[0]!.turn !== turn || epochs[0]!.inner !== s.frame.epoch) {
      if (epochs.length === 0 || epochs[0]!.turn !== turn) revisionBase = lastRevision + 1 - s.revision;
      epochs.unshift({ epoch: (epochs[0]?.epoch ?? 0) + 1, turn, inner: s.frame.epoch, origin: s.frame.origin });
      epochs.length = Math.min(epochs.length, FRAME_HISTORY_EPOCHS + 1);
    }
    const now = epochs[0]!.epoch;
    const previous: FrameEpochOrigin[] = [];
    for (const e of epochs.slice(1)) {
      const known = e.turn === turn ? s.frame.previous?.find((p) => p.epoch === e.inner) : undefined;
      if (known) previous.push({ ...known, epoch: e.epoch });
      else {
        const { origin } = e;
        const body = origin.kind === 'body' ? s.bodies.find((b) => b.id === origin.bodyId) : undefined;
        if (body) previous.push({ epoch: e.epoch, offset: body.rRoot, velocity: body.vRoot });
      }
    }
    const from = presented !== null && presented !== now ? previous.find((p) => p.epoch === presented) : undefined;
    if (drained) presented = now;
    lastRevision = Math.max(lastRevision, revisionBase + s.revision);
    return { ...s, revision: revisionBase + s.revision, frame: { ...s.frame, epoch: now, previous, rebase: from ? { offset: from.offset, velocity: from.velocity } : null } };
  };

  return {
    get active() {
      return active;
    },
    use(session) {
      if (session === active) return;
      active = session;
      turn++;
    },
    get defs() {
      return active.defs;
    },
    get commands() {
      return active.commands;
    },
    advance: (realDt, onControlTick) => active.advance(realDt, onControlTick),
    setControls: (inputs) => active.setControls(inputs),
    setHands: (hands) => active.setHands(hands),
    act: (action, arg) => active.act(action, arg),
    snapshot: () => present(active.snapshot(), true),
    peek: () => present(active.peek(), false),
    terrainPending: () => active.terrainPending(),
    get held() {
      return active.held;
    },
    terrainRefusal: () => active.terrainRefusal(),
  };
}
