/** Patience with a network: a read that failed for what a network can do is asked again, after pauses that grow. */
import type { PackTileSource } from './packSource';

/** The read failed on its way: asked again it may well be answered. (Any other error of a source is one that asking again does not mend.) */
export class OutOfReach extends Error {}

export const RETRY_FIRST_MS = 250;
export const RETRY_MOST_MS = 4000;

/** Ask until it is answered; `again` says whether to, given what went wrong and the pause that would come before it. */
export async function askAgain<T>(ask: () => Promise<T>, sleep: (ms: number) => Promise<void>, again: (e: unknown, waitMs: number) => boolean): Promise<T> {
  for (let wait = RETRY_FIRST_MS; ; wait = Math.min(RETRY_MOST_MS, wait * 2)) {
    try {
      return await ask();
    } catch (e) {
      if (!again(e, wait)) throw e;
      await sleep(wait);
    }
  }
}

/** The source of a page: a read waits for as long as the network is away, so nobody behind it has to know what a network is. */
export function untilReached(source: PackTileSource, sleep: (ms: number) => Promise<void>): PackTileSource {
  // (However many reads wait, one of them asks for the pack list none has yet.)
  let listed: Promise<unknown> | null = null;
  const pause = async (ms: number): Promise<void> => {
    await sleep(ms);
    listed ??= askAgain(() => source.packList(), sleep, (e) => e instanceof OutOfReach).finally(() => (listed = null));
    await listed.catch(() => undefined);
  };
  const patient =
    <A extends unknown[], T>(read: (...a: A) => Promise<T>) =>
    (...a: A): Promise<T> =>
      askAgain(() => read(...a), pause, (e) => e instanceof OutOfReach);
  return { ...source, manifest: patient(source.manifest), tile: patient(source.tile), file: patient(source.file), fileRange: patient(source.fileRange), packList: patient(source.packList), sets: patient(source.sets) };
}
