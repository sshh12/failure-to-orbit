/** The device as this browser tells it, and what this browser keeps of earlier visits. */
import type { MemoryClass } from '@/core/memory';
import { DEVICE_CLASSES, NOTHING_REMEMBERED, type Remembered, type Seen } from './tier';

const KEY = 'fto.device';
/** That a class was too much is forgotten after so long, ms: a game beside this one, a driver or a warm day may have been the reason. */
const FELL_MS = 7 * 86_400_000;

export function seenHere({ best, software, mobile }: Pick<Seen, 'best' | 'software' | 'mobile'>): Seen {
  return {
    best,
    software,
    mobile,
    touch: window.matchMedia('(pointer: coarse)').matches,
    cores: navigator.hardwareConcurrency || 1,
    memoryGB: (navigator as { deviceMemory?: number }).deviceMemory ?? null,
  };
}

export interface Visits {
  /** As the last visit left it; what was too much long ago is not in it. */
  readonly before: Remembered;
  /** For the visits after this one. */
  note(found: Partial<Remembered>): void;
}

interface Kept extends Remembered {
  /** When `fell` was found out, wall clock, ms. */
  fellAt: number;
}

export function createVisits(store: Pick<Storage, 'getItem' | 'setItem'> | null, wallClock: () => number = Date.now): Visits {
  const known = (cls: unknown): MemoryClass | null => (typeof cls === 'string' && cls in DEVICE_CLASSES ? (cls as MemoryClass) : null);
  let before = NOTHING_REMEMBERED;
  let fellAt = 0;
  try {
    const kept = JSON.parse(store?.getItem(KEY) ?? 'null') as Partial<Kept> | null;
    if (kept) {
      fellAt = typeof kept.fellAt === 'number' ? kept.fellAt : 0;
      before = { cls: known(kept.cls), held: kept.held === true, fell: Math.abs(wallClock() - fellAt) < FELL_MS ? known(kept.fell) : null, pipelinesMs: typeof kept.pipelinesMs === 'number' ? kept.pipelinesMs : null };
    }
  } catch {
    // Nothing kept, or nothing that can be read: the device is met for the first time.
  }
  let now = before;
  return {
    before,
    note(found) {
      now = { ...now, ...found };
      if (found.fell) fellAt = wallClock();
      try {
        store?.setItem(KEY, JSON.stringify({ ...now, fellAt } satisfies Kept));
      } catch {
        // A browser that keeps nothing.
      }
    },
  };
}
