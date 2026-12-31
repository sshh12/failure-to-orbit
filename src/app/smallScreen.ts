/**
 * A page on a screen smaller than the panels are laid out for: the browser is asked to lay it out at the least size they fit in
 * and to show it smaller, as phones do with any page made for a desk. A window somebody can make larger is left as it is.
 */

/** The least width and height, CSS pixels, the menu and the flight panels are laid out for (with some to spare: dom/kit.ts). */
const LEAST = { width: 1040, height: 610 };

/** The width to lay the page out at on a screen `across` CSS pixels wide, of this shape (width over height); null: it is large enough. */
export function layoutWidth(across: number, shape: number): number | null {
  const least = Math.ceil(Math.max(LEAST.width, LEAST.height * shape));
  return across >= least ? null : least;
}

/** Fingers are as large as they are: what thumbs fly with is laid out at the glass's own size, out to its edges. */
const TRUE_SIZE = 'width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=1, viewport-fit=cover';
let trueSize = false;
let refit: () => void = () => undefined;

/** The flight's controls have the page (true), or panels made for a desk (false). */
export function showTrueSize(on: boolean): void {
  if (on === trueSize) return;
  trueSize = on;
  refit();
}

export function fitSmallScreen(page: Window): void {
  const meta = page.document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (!meta || !page.matchMedia('(pointer: coarse)').matches) return;
  const own = meta.content;
  let shape = 0;
  const fit = (): void => {
    if (trueSize) {
      shape = 0;
      if (meta.content !== TRUE_SIZE) meta.content = TRUE_SIZE;
      return;
    }
    const now = page.innerWidth / page.innerHeight;
    // (The new layout is itself a change of size, of the same shape.)
    if (Math.abs(now / shape - 1) < 0.02) return;
    shape = now;
    // (A phone may give its screen's sizes as it is held upright, however it is held.)
    const { width, height } = page.screen;
    const least = layoutWidth(now > 1 ? Math.max(width, height) : Math.min(width, height), now);
    meta.content = least === null ? own : `width=${least}`;
  };
  refit = fit;
  fit();
  page.addEventListener('resize', fit);
}
