/**
 * Which of the two renderers this page draws with: the full one (src/render/core and its features) or the lite one
 * (src/render/lite). The gate says what the device can do at best; a player whose device can run both chooses in Settings, where
 * lite is the lowest of the presets. A change takes a new page: a renderer owns its canvas and its device.
 */
import type { GraphicsTier } from '@/core/gpu/device';

const KEY = 'fto.graphics.tier';

type Store = Pick<Storage, 'getItem' | 'setItem'>;

/** `asked`: the page's address; `best`: what the gate found (null on a page without a gate). */
export function graphicsTier(asked: GraphicsTier | null, best: GraphicsTier | null, store: Store | null): GraphicsTier {
  if (asked) return asked;
  if (best === 'lite') return 'lite';
  try {
    return store?.getItem(KEY) === 'lite' ? 'lite' : 'full';
  } catch {
    return 'full';
  }
}

export function storeTier(tier: GraphicsTier, store: Store | null): void {
  try {
    store?.setItem(KEY, tier);
  } catch {
    // A browser that keeps nothing: the next page starts as this one did.
  }
}

/** This page's address without a renderer it names: the player's stored choice is what the next page follows. */
export function withoutTier(href: string): string {
  const url = new URL(href);
  url.searchParams.delete('graphics');
  return url.href;
}
