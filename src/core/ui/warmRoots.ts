/**
 * WARM ROOTS: DOM RASTERED ONCE BEFORE IT IS NEEDED - one mechanism for the shell's next screens (`warmAhead`)
 * and the HUD's later looks (`warm`); shared here by request
 * shell-menu-14 (the lead's answer: src/core/ui/warmRoots.ts, imported by src/shell and src/ui).
 *
 * Chrome's GPU process compiles a raster pipeline (Skia Graphite on D3D11) for each kind of paint the first time a
 * frame rasters it - a rounded box with a picture or a glow in it, a gradient in a rounded box, a layer drawn
 * through a rounded clip - and that frame's raster WAITS for the compile (33 to 77 ms in the mission's `tli:align`,
 * when the HUD first showed its burn panel and its maneuver hold; 62 to 101 ms when the shell first showed its
 * hub). Chrome rasters what it DRAWS: nothing at an opacity of 0, nor under `hidden` or `display: none`, nor what
 * lies outside the frame or a clip. So a copy of what will be shown later goes into the page beside the live root,
 * drawn at an opacity of WARM_OPACITY (0.001 of any colour moves a channel of the 8-bit frame by at most 0.255 of a
 * level, which rounds away), for WARM_FRAMES displayed frames, and is removed: its pipelines are compiled then,
 * where nothing moves, not when the page first shows it.
 *
 * A warm root (`asWarmRoot`): drawn at WARM_OPACITY with `will-change: opacity`, `contain: strict`, taking no
 * pointer, `inert`, `aria-hidden`, with no id, test id or tab stop anywhere in it (no query of the page meets it).
 * `showWarmRoots` puts roots in for WARM_FRAMES frames counted by requestAnimationFrame and takes them out; its
 * `touch` is a change of the roots' own in the frames after the first (the shell's scroll cue comes in a frame after
 * its list; the HUD repaints parts of its tiles over what is drawn, as the live HUD does: Graphite's "w/ msaa load"
 * passes, which a fresh tile never uses).
 *
 * Pure DOM; imports nothing.
 */

/** The opacity a warm root is drawn at. */
export const WARM_OPACITY = 0.001;
/** Displayed frames a warm root stays: it goes in before the first, comes out in the callback of the last. */
export const WARM_FRAMES = 3;

/**
 * Where a warm-up stands, for a test hook: 'off' (the host said no), 'waiting' (for its moment), 'loading' (what it
 * needs first, e.g. the shell's pictures), 'shown' (in the page), 'done'; how many roots; and when (the page's clock,
 * ms) they went in and came out.
 */
export interface WarmState {
  state: 'off' | 'waiting' | 'loading' | 'shown' | 'done';
  roots: number;
  shownAt: number | null;
  removedAt: number | null;
}

/** Make `r` a warm root (see the header). */
export function asWarmRoot(r: HTMLElement): HTMLElement {
  for (const e of [r, ...Array.from(r.querySelectorAll<HTMLElement>('*'))]) {
    e.removeAttribute('id');
    e.removeAttribute('data-testid');
    e.removeAttribute('tabindex');
  }
  r.inert = true;
  r.setAttribute('aria-hidden', 'true');
  r.style.opacity = String(WARM_OPACITY);
  r.style.willChange = 'opacity';
  r.style.contain = 'strict';
  r.style.pointerEvents = 'none';
  return r;
}

/**
 * Put `roots` (made warm roots) into `container` for WARM_FRAMES displayed frames, then take them out; `state` is
 * kept up to date. Returns a function that takes them out at once (a disposal before the frames have passed).
 */
export function showWarmRoots(
  container: HTMLElement,
  roots: readonly HTMLElement[],
  state: WarmState,
  /** Called at each displayed frame after the first (n = 1, 2): a change of the roots' own that Chrome rasters. */
  touch: ((n: number) => void) | null = null,
  raf: (cb: () => void) => void = (cb) => requestAnimationFrame(cb),
  now: () => number = () => performance.now(),
): () => void {
  for (const r of roots) container.append(asWarmRoot(r));
  state.state = 'shown';
  state.roots = roots.length;
  state.shownAt = now();
  const end = (): void => {
    if (state.state !== 'shown') return;
    for (const r of roots) r.remove();
    state.state = 'done';
    state.removedAt = now();
  };
  let n = 0;
  const next = (): void => {
    if (state.state !== 'shown') return;
    if (++n < WARM_FRAMES) {
      touch?.(n);
      raf(next);
    } else end();
  };
  raf(next);
  return end;
}
