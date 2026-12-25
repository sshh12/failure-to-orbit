/**
 * THE LEVEL OF SAFETY. A page that grew too large dies without a word: the browser ends it and may load it anew. So a page writes
 * down that it is alive while it is on the screen and wipes that when it is left; a start that finds the note of a page that is no
 * more knows how that one ended, and starts one level lower (./limits.ts). A level is given back after some days without a death.
 *
 * A tab's copy begins with the names the tab goes by, so it takes the living page's note for its own dead one's. A living page
 * writes its note again: the level the copy took is then given back to the pages after it.
 *
 * A page out of sight has no note: a phone ends those for reasons that are not the page's.
 */
export const ALIVE_KEY = 'fto-alive';
const LEVEL_KEY = 'fto-safety';
const TAB_KEY = 'fto-tab';
export const LEVEL_MOST = 4;
/** A level comes back after so long without a death, ms. */
export const LEVEL_BACK_MS = 3 * 86_400_000;
/** A living page renews its note this often, ms (`renew`); one this old is a dead page's. */
export const RENEW_MS = 10_000;
const STALE_MS = 3 * RENEW_MS;

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

interface Note {
  /** The tab the page is in. */
  tab: string;
  /** What the page was about to do when it wrote this. */
  stage: string;
  class: string;
  level: number;
  /** Wall clock, ms. */
  t: number;
}

export interface Alive {
  readonly level: number;
  /** How the last page ended, where it died: its last note. */
  readonly died: Readonly<Note> | null;
  /** About to grow: `stage` is what a later page would find. */
  growing(stage: string): void;
  /** Every `RENEW_MS` while the page is on the screen. */
  renew(): void;
  /** The graphics card was lost and lost again, without a word of its own: the page after this one starts a level lower. */
  lower(): void;
  /** The page is left or out of sight, or is seen again. */
  seen(on: boolean): void;
}

function read<T>(store: Store | null, key: string): T | null {
  try {
    const text = store?.getItem(key);
    return text ? (JSON.parse(text) as T) : null;
  } catch {
    return null;
  }
}
function write(store: Store | null, key: string, value: unknown): void {
  try {
    if (value === null) store?.removeItem(key);
    else store?.setItem(key, JSON.stringify(value));
  } catch {
    // A browser that keeps nothing: the next page starts as this one did.
  }
}

export interface AliveOptions {
  /** Kept by the browser for the site, and for this tab (it outlives the page in it). Null: this browser keeps nothing. */
  site: Store | null;
  tab: Store | null;
  /** The wall clock, ms. */
  now(): number;
  class: string;
  /** Names this page, and a tab that has no name yet. */
  random(): number;
}

export function createAlive(o: AliveOptions): Alive {
  const name = (): string => o.random().toString(36).slice(2);
  const page = name();
  let tab = read<string>(o.tab, TAB_KEY) ?? name();
  write(o.tab, TAB_KEY, tab);
  const notes = (): Record<string, Note> => read<Record<string, Note>>(o.site, ALIVE_KEY) ?? {};
  const t = o.now();
  // The note of this very tab is of the page before this one; another tab's is of a dead page when nobody renews it.
  const left = notes();
  const dead = Object.entries(left).filter(([, n]) => n.tab === tab || !(Math.abs(t - n.t) < STALE_MS));
  const died = dead.reduce<Note | null>((last, [, n]) => (!last || n.t > last.t ? n : last), null);
  for (const [id] of dead) delete left[id];
  write(o.site, ALIVE_KEY, Object.keys(left).length > 0 ? left : null);

  const before = read<{ level: number; since: number }>(o.site, LEVEL_KEY);
  let level = Math.min(LEVEL_MOST, Math.max(0, Math.trunc(before?.level ?? 0) || 0));
  let since = before?.since ?? t;
  if (died) [level, since] = [Math.min(LEVEL_MOST, level + 1), t];
  else if (level > 0 && t - since >= LEVEL_BACK_MS) [level, since] = [level - 1, t];
  if (level !== before?.level || since !== before.since) write(o.site, LEVEL_KEY, level > 0 ? { level, since } : null);
  /** The pages taken for dead: one that writes again was not. */
  const taken = new Set(dead.map(([id]) => id));
  const lookAgain = (all: Record<string, Note>): void => {
    if (taken.size === 0) return;
    for (const id of taken) if (all[id]) taken.delete(id);
    if (taken.size > 0) return;
    // (Unless another page has died since.)
    const now = read<{ level: number; since: number }>(o.site, LEVEL_KEY);
    if (now?.level === level && now.since === since) write(o.site, LEVEL_KEY, before);
    tab = name();
    write(o.tab, TAB_KEY, tab);
  };

  let stage = 'start';
  let shown = true;
  const note = (on: boolean): void => {
    const all = notes();
    lookAgain(all);
    if (on) all[page] = { tab, stage, class: o.class, level, t: o.now() };
    else delete all[page];
    write(o.site, ALIVE_KEY, Object.keys(all).length > 0 ? all : null);
  };
  note(true);
  return {
    level,
    died,
    growing(next) {
      stage = next;
      if (shown) note(true);
    },
    renew() {
      if (shown) note(true);
    },
    lower() {
      const now = read<{ level: number }>(o.site, LEVEL_KEY)?.level ?? 0;
      write(o.site, LEVEL_KEY, { level: Math.min(LEVEL_MOST, Math.max(now, level + 1)), since: o.now() });
    },
    seen(on) {
      shown = on;
      note(on);
    },
  };
}
