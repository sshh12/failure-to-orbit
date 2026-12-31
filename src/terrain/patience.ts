import { askAgain, OutOfReach } from '../core/patience';
import type { PackTileSource } from './packSource';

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
