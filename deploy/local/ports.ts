/**
 * The ports of a local stack. Each slot of the heavy gate's class `stack` has a block of a hundred: the gate gives a slot to
 * one stack of the machine at a time, whichever checkout it is of, so no two stacks meet on a port. A stack that is alone
 * has the first.
 */
import net from 'node:net';

export interface StackPorts {
  page: number;
  bucket: number;
  shell: number;
  game: number;
  /** The game's next process while it takes over from the one before (the launcher's `rollout`); the two take turns. */
  gameNext: number;
  /** The launcher's control port (stop, kill, start a process of the stack). */
  ctl: number;
  pg: number;
}

const FIRST = 47200;
const BLOCK = 100;

/** The ports of the stack that runs in this process's slot; null outside one. `held`: the slots the process runs in, as the gate names them (`HEAVY_HELD_SLOTS`). */
export function portsOfSlot(held: string | undefined): StackPorts | null {
  const slot = /(?:^|,)heavy-stack-(\d+)\.lock(?:,|$)/.exec(held ?? '')?.[1];
  if (slot === undefined) return null;
  const base = FIRST + BLOCK * Number(slot);
  return { page: base, bucket: base + 1, shell: base + 2, game: base + 3, gameNext: base + 4, ctl: base + 12, pg: base + 20 };
}

/** Is something listening on the port (127.0.0.1)? */
export function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
  });
}
