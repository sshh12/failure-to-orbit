/**
 * THE OWNER OF THE PAGE'S MEMORY: whoever keeps something large claims it here first and gives it back here. When a claim
 * finds no room, the pools are asked for some, the least missed first. One a page; a worker's share is claimed for it by the
 * page that starts it.
 */
import type { MemoryLimits } from './limits';

export type Pool = 'targets' | 'maps' | 'ground' | 'bodies' | 'meshes' | 'heights' | 'sound' | 'decode' | 'documents' | 'other';

/**
 * How much it is missed: 'must' is always granted and never asked back; 'near' is what the player is close to; 'nice' only makes
 * the picture or the next visit better.
 */
export type Keep = 'must' | 'near' | 'nice';

export interface Lease {
  readonly bytes: number;
  /** So many bytes more, or fewer (negative). False: not now, and nothing changed. */
  grow(bytes: number): boolean;
  free(): void;
}

/** Give back at least `bytes` if that much of `upTo` or less is there, the least wanted first, by freeing or shrinking its leases. Answers what it gave. */
export type Give = (bytes: number, upTo: 'near' | 'nice') => number;

export interface PoolUse {
  bytes: number;
  peak: number;
}

export interface MemoryOwner {
  readonly limits: Readonly<MemoryLimits>;
  /** The level of safety this page runs at (./alive.ts). */
  readonly level: number;
  /** Null: not now, the caller goes on with what it has. `gpu`: it counts to both limits. */
  claim(pool: Pool, bytes: number, o: { gpu: boolean; keep: Keep }): Lease | null;
  /** Would so much more fit without asking anybody for room? */
  fits(bytes: number, gpu?: boolean): boolean;
  /** Called when room is needed. Returns the way to stop being asked. */
  onPressure(pool: Pool, give: Give): () => void;
  /** Give back down to what a page may hold that is out of sight, in the menu, or on a device that has run short (then for good). */
  shed(to: 'hidden' | 'menu' | 'low'): void;
  readonly used: { page: number; gpu: number; pools: Record<Pool, PoolUse> };
}

/** The order in which pools are asked. */
const GIVING: readonly Pool[] = ['meshes', 'bodies', 'maps', 'ground', 'sound', 'heights', 'decode', 'documents', 'other', 'targets'];
const SHED = { hidden: 0.4, menu: 0.6, low: 0.75 } as const;

export function createMemoryOwner(at: MemoryLimits & { level?: number }): MemoryOwner {
  const limits = { page: at.page, gpu: at.gpu };
  const pools = Object.fromEntries(GIVING.map((p) => [p, { bytes: 0, peak: 0 }])) as Record<Pool, PoolUse>;
  const onGpu = new Map<Pool, number>();
  const used = { page: 0, gpu: 0, pools };
  const givers: { pool: Pool; give: Give }[] = [];
  /** The pools are being asked: what is claimed meanwhile asks nobody again. */
  let asking = false;

  const count = (pool: Pool, bytes: number, gpu: boolean): void => {
    used.page += bytes;
    if (gpu) {
      used.gpu += bytes;
      onGpu.set(pool, (onGpu.get(pool) ?? 0) + bytes);
    }
    const p = pools[pool];
    p.bytes += bytes;
    p.peak = Math.max(p.peak, p.bytes);
  };

  /** Ask for room until the page holds no more than `to`. */
  const makeRoom = (to: MemoryLimits, upTo: 'near' | 'nice'): void => {
    if (asking) return;
    asking = true;
    try {
      for (const kind of upTo === 'nice' ? (['nice'] as const) : (['nice', 'near'] as const)) {
        for (const pool of GIVING) {
          for (const g of givers.filter((x) => x.pool === pool)) {
            const [page, gpu] = [used.page - to.page, used.gpu - to.gpu];
            if (page <= 0 && gpu <= 0) return;
            // (Where only the GPU is full, what lies outside it is no help.)
            if (page <= 0 && !(onGpu.get(pool)! > 0)) continue;
            g.give(Math.max(page, gpu), kind);
          }
        }
      }
    } finally {
      asking = false;
    }
  };

  const over = (gpu: boolean): boolean => used.page > limits.page || (gpu && used.gpu > limits.gpu);

  /** Count `bytes` more; false, with nothing counted, when there is no room for them. */
  const take = (pool: Pool, bytes: number, gpu: boolean, keep: Keep): boolean => {
    // (Counted before room is asked for: who gives some back meanwhile sees true sums.)
    count(pool, bytes, gpu);
    if (bytes <= 0 || !over(gpu)) return true;
    if (keep !== 'nice') makeRoom(limits, 'near');
    if (keep === 'must' || !over(gpu)) return true;
    count(pool, -bytes, gpu);
    return false;
  };

  return {
    limits,
    level: at.level ?? 0,
    used,
    claim(pool, bytes, { gpu, keep }) {
      if (!take(pool, bytes, gpu, keep)) return null;
      let held = bytes;
      let freed = false;
      return {
        get bytes() {
          return held;
        },
        grow(more) {
          if (freed) return false;
          const change = Math.max(-held, more);
          held += change;
          if (take(pool, change, gpu, keep)) return true;
          held -= change;
          return false;
        },
        free() {
          if (freed) return;
          freed = true;
          count(pool, -held, gpu);
          held = 0;
        },
      };
    },
    fits: (bytes, gpu = false) => used.page + bytes <= limits.page && (!gpu || used.gpu + bytes <= limits.gpu),
    onPressure(pool, give) {
      const g = { pool, give };
      givers.push(g);
      return () => void (givers.includes(g) && givers.splice(givers.indexOf(g), 1));
    },
    shed(to) {
      const goal = { page: limits.page * SHED[to], gpu: limits.gpu * SHED[to] };
      if (to === 'low') Object.assign(limits, goal);
      makeRoom(goal, 'near');
    },
  };
}
