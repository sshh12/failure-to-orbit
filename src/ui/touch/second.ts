/**
 * THE SECOND TAP OF A HURRY. Who taps or clicks twice at once means one thing: what the first tap has brought under the finger was not
 * meant by the second one. The same button twice is two presses, as ever.
 */

/** So long after the first one, ms, and so near to it, px. */
const HURRY = { ms: 600, px: 30 };

const thingAt = (target: EventTarget | null): unknown => (target as Element | null)?.closest?.('button, input') ?? target;

/** Keeps such a press from `root`, until it is told to end. */
export function noSecondTap(root: HTMLElement): () => void {
  const stop = new AbortController();
  const on = { capture: true, signal: stop.signal };
  let first: { thing: unknown; x: number; y: number; at: number } | null = null;
  let second = false;
  const drop = (e: Event): void => {
    e.preventDefault();
    e.stopPropagation();
  };
  window.addEventListener(
    'pointerdown',
    (e) => {
      const thing = thingAt(e.target);
      second = first !== null && first.thing !== thing && e.timeStamp - first.at < HURRY.ms && Math.hypot(e.clientX - first.x, e.clientY - first.y) < HURRY.px;
      if (!second) first = { thing, x: e.clientX, y: e.clientY, at: e.timeStamp };
      else if (root.contains(e.target as Node)) drop(e);
    },
    on,
  );
  // (A key's press comes without a pointer, and as no click of any count.)
  root.addEventListener('click', (e) => void (second && e.detail !== 0 && drop(e)), on);
  return () => stop.abort();
}
