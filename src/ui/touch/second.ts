/**
 * THE SECOND TAP OF A HURRY. Who taps or clicks twice at once means one thing: what the first tap has brought under the finger was not
 * meant by the second one. Where nothing has changed under it, two presses are two.
 */

/** So long after the last one, ms, and so near to the first one, px. Who taps on and on is heard after `most`, ms. */
const HURRY = { ms: 600, most: 1000, px: 30 };

interface Press {
  pointer: number;
  thing: Element | null;
  is: string;
  x: number;
  y: number;
  since: number;
  at: number;
}

const thingAt = (target: EventTarget | null): Element | null => (target as Element | null)?.closest?.('button, input') ?? (target as Element | null);
/** What a button is, for one that is drawn anew with every press. */
const named = (thing: Element | null): string => (thing?.matches?.('button') ? `${thing.getAttribute('data-focus') ?? ''}|${thing.getAttribute('data-act') ?? ''}|${thing.textContent}` : '');
const same = (p: Press, thing: Element | null): boolean => p.thing === thing || (p.is !== '' && p.is === named(thing));

/** Keeps such a press from all that lies in `roots`, until it is told to end; `but`: where one comes down to stay, it is let through. */
export function noSecondTap(roots: readonly HTMLElement[], but: (e: PointerEvent) => boolean = () => false): () => void {
  const stop = new AbortController();
  const on = { capture: true, signal: stop.signal };
  let presses: Press[] = [];
  let last = -1;
  const dropped = new Set<number>();
  const within = (e: Event): boolean => roots.some((r) => r.contains(e.target as Node));
  const drop = (e: Event): void => {
    e.preventDefault();
    e.stopPropagation();
  };
  window.addEventListener(
    'pointerdown',
    (e) => {
      const thing = thingAt(e.target);
      last = e.pointerId;
      dropped.delete(last);
      presses = presses.filter((p) => e.timeStamp - p.at < HURRY.ms && e.timeStamp - p.since < HURRY.most);
      const first = presses.find((p) => !same(p, thing) && Math.hypot(e.clientX - p.x, e.clientY - p.y) < HURRY.px && !same(p, thingAt(document.elementFromPoint(p.x, p.y))));
      if (!first || but(e)) {
        presses.push({ pointer: last, thing, is: named(thing), x: e.clientX, y: e.clientY, since: e.timeStamp, at: e.timeStamp });
        return;
      }
      first.at = e.timeStamp;
      if (!within(e)) return;
      dropped.add(last);
      drop(e);
    },
    on,
  );
  // (A finger that scrolls has pressed nothing.)
  window.addEventListener('pointercancel', (e) => (presses = presses.filter((p) => p.pointer !== e.pointerId)), on);
  // (A key's press comes without a pointer, and as no click of any count. Not every browser says whose click it is.)
  window.addEventListener('click', (e) => void (e.detail !== 0 && dropped.has((e as Partial<PointerEvent>).pointerId ?? last) && within(e) && drop(e)), on);
  return () => stop.abort();
}
