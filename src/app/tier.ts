/**
 * Which of the two renderers this page draws with: the lite one (src/render/lite) or the full one (src/render/core and its
 * features). The gate says what the device can do at best. A page that opens in the menu draws its first picture with the lite
 * one, which is there soonest, and goes on to the full one behind it (device/pictures.ts); a player whose device can run both
 * chooses in Settings, where lite is the lowest of the presets.
 */
import type { GraphicsTier } from '@/core/gpu/device';

const KEY = 'fto.graphics.tier';

type Store = Pick<Storage, 'getItem' | 'setItem'>;

export interface PictureChoice {
  first: GraphicsTier;
  /** The page goes on to the full renderer by itself. */
  goesOn: boolean;
  /** The best the player can have on this page. */
  best: GraphicsTier;
  /** It would, but the full one was too much for the device not long ago: the player may ask for it all the same. */
  heldBack: boolean;
}

export interface ChoiceInput {
  /** The page's address names one: that one and no other. */
  asked: GraphicsTier | null;
  /** What the gate found. */
  best: GraphicsTier;
  /** The page is flown at once, or its picture is measured: one renderer from the first frame to the last. */
  fixed: boolean;
  /** An earlier visit had the full renderer, not long ago, and it was too much. */
  fullFell: boolean;
  store: Store | null;
}

export function pictureChoice({ asked, best, fixed, fullFell, store }: ChoiceInput): PictureChoice {
  const only = (first: GraphicsTier): PictureChoice => ({ first, goesOn: false, best, heldBack: false });
  if (asked) return { ...only(asked), best: asked };
  if (best === 'lite') return only('lite');
  let kept: string | null = null;
  try {
    kept = store?.getItem(KEY) ?? null;
  } catch {
    // A browser that keeps nothing.
  }
  if (kept === 'lite') return only('lite');
  if (fixed) return only('full');
  const goesOn = kept === 'full' || !fullFell;
  return { ...only('lite'), goesOn, heldBack: !goesOn };
}

export function storeTier(tier: GraphicsTier, store: Store | null): void {
  try {
    store?.setItem(KEY, tier);
  } catch {
    // A browser that keeps nothing: the next page starts as this one did.
  }
}
