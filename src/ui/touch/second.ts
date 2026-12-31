/**
 * THE SECOND TAP OF A HURRY. Who taps or clicks twice at once means one thing: what the first tap has brought under the finger was not
 * meant by the second one. Where nothing has changed under it, two presses are two.
 */

/** So long after the last one, ms, and so near to the first one, px. */
const HURRY = { ms: 600, px: 30 };

const thingAt = (target: EventTarget | null): unknown => (target as Element | null)?.closest?.('button, input') ?? target;

/** Keeps such a press from `root`, until it is told to end; `but`: where a finger comes down to stay, it is let through. */
export function noSecondTap(root: HTMLElement, but: (x: number, y: number) => boolean = () => false): () => void {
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
      const near = first !== null && first.thing !== thing && e.timeStamp - first.at < HURRY.ms && Math.hypot(e.clientX - first.x, e.clientY - first.y) < HURRY.px;
      second = near && thingAt(document.elementFromPoint(first!.x, first!.y)) !== first!.thing && !but(e.clientX, e.clientY);
      // (Of many taps in a row each is the first one's still.)
      if (second) first!.at = e.timeStamp;
      else first = { thing, x: e.clientX, y: e.clientY, at: e.timeStamp };
      if (second && root.contains(e.target as Node)) drop(e);
    },
    on,
  );
  // (A finger that scrolls has pressed nothing.)
  window.addEventListener('pointercancel', () => (first = null), on);
  // (A key's press comes without a pointer, and as no click of any count.)
  root.addEventListener('click', (e) => void (second && e.detail !== 0 && drop(e)), on);
  return () => stop.abort();
}
