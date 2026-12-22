/**
 * A TURN OF THE PAGE'S EVENT LOOP, for work that is done in slices and must let the page's frames through
 * between two of them: the height authority's intake (`TerrainProviderOptions.yieldTurn`;
 * the authority owns no clock and takes its tiles up in slices only when its host gives it a turn), and the
 * boot's own steps (two features' starts do not begin in one task).
 *
 * The turn is a message posted to a channel of its own: a task of the posted-message queue, which the browser
 * runs in the order of posting with everything else - a frame that was due when a slice ended is drawn first.
 * It is not clamped to 4 ms as a nested timer is and does not pause in a hidden page; and it is a LATER TASK,
 * never a promise job (`Promise.resolve()`, `queueMicrotask`): a burst of continuations lets no frame through,
 * which is the fault this cures.
 */
export type TaskTurn = () => Promise<void>;

/** The part of a message port used here (a test hands its own channel). */
interface TurnPort {
  postMessage(message: unknown): void;
  onmessage: ((ev: unknown) => void) | null;
}

/** A source of turns: every call resolves in a later task, in the order of the calls. */
export function taskTurn(channel: { port1: TurnPort; port2: TurnPort } = new MessageChannel() as unknown as { port1: TurnPort; port2: TurnPort }): TaskTurn {
  const due: (() => void)[] = [];
  channel.port1.onmessage = () => due.shift()?.();
  return () =>
    new Promise<void>((resolve) => {
      due.push(resolve);
      channel.port2.postMessage(0);
    });
}
