/**
 * What a page may hold, by the class of its device. A browser ends a page that grows too large without an error anyone can
 * catch, and tells nobody how much is left, so the numbers for phones are on the careful side of what has been seen to live.
 */
const MB = 1e6;

export type MemoryClass = 'P1' | 'P2' | 'P3' | 'desk-lite' | 'desk-full';

export interface MemoryLimits {
  /** Everything the page holds, workers and GPU included, bytes: a phone charges the GPU's memory to the page. */
  page: number;
  /** Textures and buffers alone, bytes. */
  gpu: number;
}

/** What the parts with a fixed size of their own get of it, bytes. */
export interface MemoryShares {
  /** Decoded height tiles the page keeps when nobody holds them. */
  heights: number;
  /** Recent reads the pack reader keeps. */
  reader: number;
  /** What the pack reader keeps on the disk for the next visit. */
  disk: number;
  /** Undecoded bytes on their way over the line. */
  onWay: number;
}

export const MEMORY_LIMITS: Readonly<Record<MemoryClass, MemoryLimits & MemoryShares>> = {
  P1: { page: 700 * MB, gpu: 250 * MB, heights: 48 * MB, reader: 16 * MB, disk: 256 * MB, onWay: 1.5 * MB },
  P2: { page: 1000 * MB, gpu: 400 * MB, heights: 96 * MB, reader: 24 * MB, disk: 512 * MB, onWay: 1.5 * MB },
  P3: { page: 1200 * MB, gpu: 500 * MB, heights: 96 * MB, reader: 32 * MB, disk: 512 * MB, onWay: 1.5 * MB },
  'desk-lite': { page: 2000 * MB, gpu: 1000 * MB, heights: 256 * MB, reader: 64 * MB, disk: 2000 * MB, onWay: 4 * MB },
  'desk-full': { page: 6000 * MB, gpu: 4000 * MB, heights: 400 * MB, reader: 100 * MB, disk: 2000 * MB, onWay: 4 * MB },
};

/** Each level of safety (./alive.ts) takes this much of what the level before it left. */
const LEVEL_KEEPS = 0.75;
export const levelShare = (level: number): number => LEVEL_KEEPS ** level;

/** The limits of a class at a level of safety. What crosses the line and what lies on the disk is not what ends a page. */
export function limitsAt(cls: MemoryClass, level: number): MemoryLimits & MemoryShares {
  const l = MEMORY_LIMITS[cls];
  const k = levelShare(level);
  return { ...l, page: l.page * k, gpu: l.gpu * k, heights: l.heights * k, reader: l.reader * k };
}
