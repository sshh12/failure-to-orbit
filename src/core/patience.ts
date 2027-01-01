/** Patience with a network: what failed for what a network can do is asked for again, after pauses that grow. */

/** It failed on its way: asked again it may well be answered. (Any other error is one that asking again does not mend.) */
export class OutOfReach extends Error {}

const FIRST_PAUSE_MS = 250;
const LONGEST_PAUSE_MS = 4000;
/** A server that says to come back later than this has spent its day's allowance: the player is told, not kept waiting, s. */
const WAITED_OUT_S = 60;

/** Ask until it is answered; `again` says whether to, given what went wrong and the pause that would come before it. */
export async function askAgain<T>(ask: () => Promise<T>, sleep: (ms: number) => Promise<void>, again: (e: unknown, waitMs: number) => boolean): Promise<T> {
  for (let wait = FIRST_PAUSE_MS; ; wait = Math.min(LONGEST_PAUSE_MS, wait * 2)) {
    try {
      return await ask();
    } catch (e) {
      if (!again(e, wait)) throw e;
      await sleep(wait);
    }
  }
}

/** What an answer that is not ok means: a server that restarts or is busy is out of reach, any other has said its last word. */
export function refusal(what: string, res: Response): Error {
  const passes = (res.status >= 500 || res.status === 429) && Number(res.headers.get('retry-after') ?? 0) <= WAITED_OUT_S;
  return new (passes ? OutOfReach : Error)(`${what} answered HTTP ${res.status}`);
}
