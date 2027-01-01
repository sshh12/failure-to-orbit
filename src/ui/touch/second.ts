/**
 * THE SECOND TAP OF A HURRY. Who taps or clicks twice at once means one thing: what the first tap has brought under the finger was not
 * meant by the second one. Where nothing has changed under it, two presses are two.
 */
import { INTERACTIVE_ATTR } from '../hud/dom';

/** So long after the last one, ms, and so near to the first one, px. Who taps on and on is heard after `most`, ms. */
export const HURRY = { ms: 600, most: 1000, px: 30 };

interface Press {
  pointer: number;
  thing: Element | null;
  is: string;
  x: number;
  y: number;
  since: number;
  at: number;
}

/** (Who misses a button hits the panel that it is on, not a line of it that is written anew the next moment.) */
const thingAt = (target: EventTarget | null): Element | null => {
  const at = target as Element | null;
  return at?.closest?.('button, input') ?? at?.closest?.(`[${INTERACTIVE_ATTR}]`) ?? at;
};
/** What a thing is, for one that is drawn anew with every press. (A line of the menu shows its value and stays that line; in flight a button that says something else is another one.) */
const named = (thing: Element | null): string => {
  if (!thing?.matches) return '';
  const hud = thing.matches(`[${INTERACTIVE_ATTR}]`);
  if (!thing.matches('button')) return hud ? thing.className.split(' ')[0]! : '';
  const is = [...['data-focus', 'data-act', 'data-action'].map((a) => thing.getAttribute(a)), hud || thing.hasAttribute('data-action') ? thing.textContent : null];
  return is.some((x) => x !== null) ? is.join('|') : '';
};
const same = (p: Press, thing: Element | null): boolean => p.thing === thing || (p.is !== '' && p.is === named(thing));

/** For questions that come one after the other in one place: whether an answer to this one is meant, and no second tap at the last one. */
export function noSecondAnswer(): (question: string) => boolean {
  let last = { question: '', at: -Infinity };
  return (question) => {
    const at = performance.now();
    if (question !== last.question && at - last.at < HURRY.ms) return false;
    last = { question, at };
    return true;
  };
}

/** Keeps such a press from all that lies in `roots`, until it is told to end; `but`: where one comes down to stay, it is let through. */
export function noSecondTap(roots: readonly HTMLElement[], but: (e: PointerEvent) => boolean = () => false): () => void {
  const stop = new AbortController();
  const on = { capture: true, signal: stop.signal };
  let presses: Press[] = [];
  let last = -1;
  const dropped = new Set<number>();
  /** Those of them that are still down. */
  const down = new Set<number>();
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
      down.delete(last);
      presses = presses.filter((p) => e.timeStamp - p.at < HURRY.ms && e.timeStamp - p.since < HURRY.most);
      const first = presses.find((p) => !same(p, thing) && Math.hypot(e.clientX - p.x, e.clientY - p.y) < HURRY.px && !same(p, thingAt(document.elementFromPoint(p.x, p.y))));
      if (!first || but(e)) {
        presses.push({ pointer: last, thing, is: named(thing), x: e.clientX, y: e.clientY, since: e.timeStamp, at: e.timeStamp });
        return;
      }
      first.at = e.timeStamp;
      if (!within(e)) return;
      dropped.add(last);
      down.add(last);
      drop(e);
    },
    on,
  );
  // (A pointer that trembles tells its buttons with every move.)
  window.addEventListener('pointermove', (e) => void (down.has(e.pointerId) && drop(e)), on);
  window.addEventListener('pointerup', (e) => void down.delete(e.pointerId), on);
  // (A finger that scrolls has pressed nothing.)
  window.addEventListener(
    'pointercancel',
    (e) => {
      down.delete(e.pointerId);
      presses = presses.filter((p) => p.pointer !== e.pointerId);
    },
    on,
  );
  // (A key's press comes without a pointer, and as no click of any count. Not every browser says whose click it is.)
  window.addEventListener('click', (e) => void (e.detail !== 0 && dropped.has((e as Partial<PointerEvent>).pointerId ?? last) && within(e) && drop(e)), on);
  window.addEventListener('dblclick', (e) => void (dropped.has(last) && within(e) && drop(e)), on);
  return () => stop.abort();
}
