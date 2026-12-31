/**
 * WHAT KIND OF DEVICE THIS IS, and how much is drawn on it. A browser tells a page little of its graphics card and no phone tells
 * its memory, so a device is taken for the lower of two classes it could be of, and climbs one after a visit that held its pace.
 */
import type { MemoryClass } from '@/core/memory';

/** What the lite renderer draws on a device of a class. The memory of each class is in src/core/memory/limits.ts. */
export interface DeviceBudget {
  /** Pixels of the scene at first, and the fewest the governor goes down to, millions. */
  megapixels: number;
  leastMegapixels: number;
  /** Frames a second, at most. */
  hz: 30 | 60;
  /** Triangles of a frame, shadows included. */
  triangles: number;
  /** Side of the shadow map, texels. */
  shadow: number;
  /** Lamps that light the scene at once. */
  lamps: number;
  /** Workers that decode the ground's tiles. */
  tileWorkers: number;
}

/**
 * THE ONE TABLE of what is drawn, on the careful side: no number here has been measured on many phones. A device that can carry the
 * full renderer begins with the lite one and has its last row until then; the full one's numbers are data/defs/render/quality.json.
 */
export const DEVICE_CLASSES: Readonly<Record<MemoryClass, DeviceBudget>> = {
  P1: { megapixels: 0.75, leastMegapixels: 0.5, hz: 30, triangles: 385_000, shadow: 1024, lamps: 8, tileWorkers: 1 },
  P2: { megapixels: 0.9, leastMegapixels: 0.6, hz: 60, triangles: 385_000, shadow: 1024, lamps: 8, tileWorkers: 2 },
  P3: { megapixels: 1.3, leastMegapixels: 0.6, hz: 60, triangles: 600_000, shadow: 1536, lamps: 8, tileWorkers: 2 },
  'desk-lite': { megapixels: 1.5, leastMegapixels: 0.6, hz: 60, triangles: 1_000_000, shadow: 2048, lamps: 8, tileWorkers: 3 },
  'desk-full': { megapixels: 1.5, leastMegapixels: 0.6, hz: 60, triangles: 1_000_000, shadow: 2048, lamps: 8, tileWorkers: 3 },
};

/** What the browser says of the device. */
export interface Seen {
  /** What it can draw with at best (the gate). */
  best: 'lite' | 'full';
  /** A finger is its first pointer. */
  touch: boolean;
  /** It says of itself that it is a phone or a tablet, whatever is plugged into it. */
  mobile: boolean;
  /** The browser draws without a graphics card. */
  software: boolean;
  cores: number;
  /** Null: not said (every browser of Apple's and Mozilla's). */
  memoryGB: number | null;
}

/** What earlier visits found out. */
export interface Remembered {
  /** The class of the last visit, and whether it held its pace with nothing taken away. */
  cls: MemoryClass | null;
  held: boolean;
  /** A class that asked too much of the device, not long ago (seen.ts). */
  fell: MemoryClass | null;
  /** How long the first picture's pipelines took, ms. */
  pipelinesMs: number | null;
}

export const NOTHING_REMEMBERED: Remembered = { cls: null, held: false, fell: null, pipelinesMs: null };

const PHONES: readonly MemoryClass[] = ['P1', 'P2', 'P3'];
/** A phone whose first picture's pipelines took no longer is no slow one, ms. */
const QUICK_PIPELINES_MS = 1500;

export interface Classified {
  cls: MemoryClass;
  budget: DeviceBudget;
  /** For the report of a slow or failed page. */
  why: string;
}

export function classify(seen: Seen, remembered: Remembered): Classified {
  const is = (cls: MemoryClass, why: string): Classified => ({ cls, budget: DEVICE_CLASSES[cls], why });
  if (seen.software) return is('P1', 'drawn without a graphics card');
  if (seen.best === 'full') return is('desk-full', 'has what the full renderer needs');
  if (!seen.touch && !seen.mobile) return is('desk-lite', 'a computer without what the full renderer needs');
  const said = seen.memoryGB !== null && seen.memoryGB >= 8 && seen.cores >= 8 && remembered.pipelinesMs !== null && remembered.pipelinesMs <= QUICK_PIPELINES_MS;
  let at = said ? 1 : 0;
  let why = said ? 'a phone or tablet with memory, cores and a quick first picture' : 'a phone or tablet of which nothing better is known';
  const last = remembered.cls === null ? -1 : PHONES.indexOf(remembered.cls);
  if (last >= at) {
    at = Math.min(last + (remembered.held ? 1 : 0), PHONES.length - 1);
    why = remembered.held ? `held its pace as ${remembered.cls} on the last visit` : `was ${remembered.cls} on the last visit`;
  }
  const fell = remembered.fell === null ? -1 : PHONES.indexOf(remembered.fell);
  if (fell >= 0 && at >= fell) {
    at = Math.max(fell - 1, 0);
    why = `${remembered.fell} asked too much of it`;
  }
  return is(PHONES[at]!, why);
}

/**
 * Whether the end of the page before this one says that its class was too much for the device. A phone's page that dies without a
 * word has most likely grown too large. A computer's has more often lost its power or been closed by force, and the level of
 * safety answers that already: only one that dies again within days, with less memory, is not to go on to the full renderer.
 */
export function diedOfItsClass(cls: MemoryClass, died: { readonly class: string } | null, level: number): boolean {
  if (died?.class !== cls) return false;
  return cls === 'desk-full' ? level >= 2 : cls === 'P2' || cls === 'P3';
}
