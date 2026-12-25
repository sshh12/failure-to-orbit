/** The device as this browser tells it, and what this browser keeps of earlier visits. */
import type { MemoryClass } from '@/core/memory';
import { DEVICE_CLASSES, NOTHING_REMEMBERED, type Remembered, type Seen } from './tier';

const KEY = 'fto.device';

export function seenHere(best: Seen['best'], software: boolean): Seen {
  return {
    best,
    software,
    touch: window.matchMedia('(pointer: coarse)').matches,
    cores: navigator.hardwareConcurrency || 1,
    memoryGB: (navigator as { deviceMemory?: number }).deviceMemory ?? null,
  };
}

export interface Visits {
  /** As the last visit left it. */
  readonly before: Remembered;
  /** For the visits after this one. */
  note(found: Partial<Remembered>): void;
}

export function createVisits(store: Pick<Storage, 'getItem' | 'setItem'> | null): Visits {
  const known = (cls: unknown): MemoryClass | null => (typeof cls === 'string' && cls in DEVICE_CLASSES ? (cls as MemoryClass) : null);
  let before = NOTHING_REMEMBERED;
  try {
    const kept = JSON.parse(store?.getItem(KEY) ?? 'null') as Partial<Remembered> | null;
    if (kept) before = { cls: known(kept.cls), held: kept.held === true, fell: known(kept.fell), pipelinesMs: typeof kept.pipelinesMs === 'number' ? kept.pipelinesMs : null };
  } catch {
    // Nothing kept, or nothing that can be read: the device is met for the first time.
  }
  let now = before;
  return {
    before,
    note(found) {
      now = { ...now, ...found };
      try {
        store?.setItem(KEY, JSON.stringify(now));
      } catch {
        // A browser that keeps nothing.
      }
    },
  };
}
