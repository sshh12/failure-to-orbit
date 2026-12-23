/**
 * Main-thread time of every render feature's hooks, measured at the contract: `timedFeature` returns a
 * RenderFeature that stands in for the feature it wraps and books the time of each frame hook to the app's
 * frame timings (timing.ts). The wrapped feature is untouched and every call reaches it with itself as `this`.
 *
 * The wrapper carries EVERY member of the contract (`RenderFeature`, and `TemporalFeature`: the core's
 * `resetTemporal` call before a frame-exact capture), each in the way `MEMBERS` says:
 *   value   read through (a getter on the wrapper: `id`, `order`, `quality`, `requires`);
 *   call    forwarded untimed (`init`, `isIdle`, `dispose`, `resetTemporal`);
 *   timed   forwarded and timed (the ten frame hooks).
 * A member the feature does not have is absent from the wrapper as well, so the core sees the same set of
 * hooks and the same optional calls as without the wrapper. `MEMBERS` is typed by the contract's keys: a
 * member added to the contract does not compile until it is listed here (a wrapper that copied
 * named members dropped `resetTemporal` and `quality`).
 * Cost: two clock reads per hook call (a few microseconds per frame over all features).
 *
 * THE REGISTRATION ORDER, STATED IN `order` (`rankedOrder`, the wrapper's `order` option). The core runs a hook's
 * features in ascending `order` and breaks ties by the order in which their starts ENDED (it numbers a feature
 * when its `init` is over). A page that starts features side by side, or some of them behind its first frame
 * (stagedStart.ts), would have every tie decided by which start happened to end first. So the page states its
 * registration order in the tie itself: the wrapper's `order` is the feature's own plus `rank / 1024`, `rank`
 * being the feature's place in the page's list. Features' orders are whole numbers, so this never moves a
 * feature past one of another order; among equals the hooks run in the page's list order, whenever each start
 * ended - the order they ran in when the starts were one after the other.
 */
import type { RenderFeature } from '@/core/contracts/render';
import type { TemporalFeature } from '@/render/core';

type Contract = RenderFeature & TemporalFeature;

/** How each member of the contract is carried by the wrapper. */
export const MEMBERS: Record<keyof Required<Contract>, 'value' | 'call' | 'timed'> = {
  id: 'value',
  order: 'value',
  quality: 'value',
  requires: 'value',
  init: 'call',
  isIdle: 'call',
  dispose: 'call',
  resetTemporal: 'call',
  // The per-frame hooks, in the order the core calls them.
  prepare: 'timed',
  compute: 'timed',
  drawShadow: 'timed',
  drawGBuffer: 'timed',
  hasWater: 'call',
  drawWater: 'timed',
  drawBackground: 'timed',
  compositeAtmosphere: 'timed',
  preTransparent: 'timed',
  drawTransparent: 'timed',
  drawOverlay: 'timed',
};

/** `key` is `<featureId>.<hook>`. */
export type HookSink = (featureId: string, key: string, ms: number) => void;

/** Ranks a page may state: places 0 to 1023 of its list. */
export const ORDER_RANKS = 1024;

/**
 * A feature's `order` with its place in the page's list as the tie-break: `order + rank / 1024`. Throws for an
 * order that is not a whole number (a fraction could be passed by a rank) and for a rank outside 0..1023.
 */
export function rankedOrder(order: number | undefined, rank: number): number {
  const own = order ?? 0;
  if (!Number.isInteger(own)) throw new Error(`rankedOrder: a feature's order is a whole number, not ${own}`);
  if (!Number.isInteger(rank) || rank < 0 || rank >= ORDER_RANKS) throw new Error(`rankedOrder: a rank is a place 0 to ${ORDER_RANKS - 1} of the page's list, not ${rank}`);
  return own + rank / ORDER_RANKS;
}

export function timedFeature(feature: RenderFeature, sink: HookSink, opts: { /** The `order` the wrapper states in place of the feature's own (`rankedOrder`). */ order?: number } = {}): RenderFeature {
  const bare = feature as unknown as Record<string, unknown>;
  const id = feature.id;
  const timed: Record<string, unknown> = {};
  for (const [name, how] of Object.entries(MEMBERS)) {
    if (name === 'order' && opts.order !== undefined) {
      Object.defineProperty(timed, name, { value: opts.order, enumerable: true });
      continue;
    }
    if (bare[name] === undefined) continue;
    if (how === 'value') {
      Object.defineProperty(timed, name, { get: () => bare[name], enumerable: true });
      continue;
    }
    // No member of the contract takes more than three arguments (frame, encoder or pass, cascade or target).
    const fn = bare[name] as (a: unknown, b: unknown, c: unknown) => unknown;
    if (how === 'call') {
      timed[name] = (a: unknown, b: unknown, c: unknown): unknown => fn.call(feature, a, b, c);
      continue;
    }
    const key = `${id}.${name}`;
    timed[name] = (a: unknown, b: unknown, c: unknown): void => {
      const t0 = performance.now();
      try {
        fn.call(feature, a, b, c);
      } finally {
        sink(id, key, performance.now() - t0);
      }
    };
  }
  return timed as unknown as RenderFeature;
}
