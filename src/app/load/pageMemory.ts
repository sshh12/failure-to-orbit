/**
 * The page's memory and its line as one: the limits of the device's class at the level of safety this page starts with, the owner
 * everything large claims from, and the queue everything late is loaded through.
 */
import { createAlive, createMemoryOwner, limitsAt, RENEW_MS, type Alive, type MemoryClass, type MemoryLimits, type MemoryOwner, type MemoryShares } from '@/core/memory';
import { createLoadQueue, type LoadQueue } from './queue';

/** Out of sight for so long, a page gives back what it can, ms. */
const HIDDEN_MS = 5000;
/** From this level of safety on nothing is loaded that only makes things better. */
const PLAIN_LEVEL = 3;
/** Requests on their way at once. */
const REQUESTS = { phone: 4, desk: 6 } as const;
/** What the pack reader may have on its way on a desk while no ship flies on a socket: more than it ever asks for at once. */
const ALONE_BYTES = 64e6;
/** A page that has lived so long and dies then has died of what it gathered, ms. */
const SETTLED_MS = 5 * 60_000;

/** The class a device is taken for by its renderer and its pointer: a touch screen is the smallest phone until more is known of it. */
export const memoryClass = (graphics: 'full' | 'lite', touch: boolean): MemoryClass => (graphics === 'full' ? 'desk-full' : touch ? 'P1' : 'desk-lite');

/** What a browser says of its line, where it says anything. */
export interface Connection {
  saveData?: boolean;
  type?: string;
  /** Mbit/s, capped at 10 by the browsers. */
  downlink?: number;
}

/** What the page's memory reads and hears of the browser. */
export interface PageHost {
  now(): number;
  wallClock(): number;
  random(): number;
  site: Storage | null;
  tab: Storage | null;
  connection: Connection | null;
  isHidden(): boolean;
  /** The page is out of sight, seen again, left. */
  onSeen(told: (seen: boolean) => void): void;
  after(ms: number, run: () => void): () => void;
  every(ms: number, run: () => void): void;
}

export interface PageMemory {
  readonly class: MemoryClass;
  readonly limits: MemoryLimits & MemoryShares;
  readonly owner: MemoryOwner;
  readonly alive: Alive;
  readonly queue: LoadQueue;
  /** The pack reader's memory of recent reads is the page's to take back: `keep` tells the reader how much it may have. */
  reader(keep: (bytes: number) => void): void;
}

export function createPageMemory(cls: MemoryClass, host: PageHost): PageMemory {
  const phone = cls.startsWith('P');
  const alive = createAlive({ site: host.site, tab: host.tab, now: host.wallClock, class: cls, random: host.random });
  const limits = limitsAt(cls, alive.level);
  const owner = createMemoryOwner({ page: limits.page, gpu: limits.gpu, level: alive.level });
  const line = host.connection;
  const queue = createLoadQueue({
    now: host.now,
    requests: phone ? REQUESTS.phone : REQUESTS.desk,
    onWay: limits.onWay,
    ...(phone ? {} : { onWayAlone: ALONE_BYTES }),
    metered: phone && (line?.saveData === true || line?.type === 'cellular'),
    firstRate: line?.downlink ? line.downlink * 1e6 : null,
    plain: alive.level >= PLAIN_LEVEL,
    fits: (bytes) => owner.fits(bytes),
  });
  queue.onGrowth((what) => alive.growing(what));
  host.every(RENEW_MS, () => alive.renew());
  host.after(SETTLED_MS, () => alive.growing('settled'));

  const lease = owner.claim('documents', limits.reader, { gpu: false, keep: 'nice' });
  let keepRead: ((bytes: number) => void) | null = null;
  owner.onPressure('documents', () => {
    if (!keepRead || !lease || lease.bytes === 0) return 0;
    const had = lease.bytes;
    keepRead(0);
    lease.grow(-had);
    return had;
  });

  let away: (() => void) | null = null;
  const seen = (on: boolean): void => {
    alive.seen(on);
    away?.();
    away = on ? null : host.after(HIDDEN_MS, () => owner.shed('hidden'));
    if (on && lease && lease.bytes === 0 && lease.grow(limits.reader)) keepRead?.(limits.reader);
  };
  if (host.isHidden()) seen(false);
  host.onSeen(seen);

  return { class: cls, limits, owner, alive, queue, reader: (keep) => void (keepRead = keep) };
}

/** The browser as the page's memory sees it. */
export function browserHost(): PageHost {
  const kept = (get: () => Storage): Storage | null => {
    try {
      return get();
    } catch {
      return null;
    }
  };
  return {
    now: () => performance.now(),
    wallClock: () => Date.now(),
    random: () => Math.random(),
    site: kept(() => window.localStorage),
    tab: kept(() => window.sessionStorage),
    connection: (navigator as { connection?: Connection }).connection ?? null,
    isHidden: () => document.hidden,
    onSeen(told) {
      document.addEventListener('visibilitychange', () => told(!document.hidden));
      window.addEventListener('pagehide', () => told(false));
      window.addEventListener('pageshow', (e) => e.persisted && told(true));
    },
    after(ms, run) {
      const id = window.setTimeout(run, ms);
      return () => window.clearTimeout(id);
    },
    every: (ms, run) => void window.setInterval(run, ms),
  };
}
