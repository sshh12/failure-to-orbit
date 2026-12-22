/**
 * Who owns the renderer while a calibration runs (review 2, finding 4).
 *
 * IN A PAGE: one run at a time per host (calibration.ts keeps the table): a second `runCalibration` JOINS
 * the run in flight (the same promise, the same result), and a probe or a CPU measurement asked for
 * meanwhile is REFUSED with `CalibrationBusy('running')`. Nothing is applied or stored by the refused call.
 *
 * ACROSS PAGES: two visible pages of the game on one GPU measure each other (the reviewer: the lift-off's
 * p95 6.90 ms in each of two pages against 4.52 ms alone). `exclusively` takes one lock per origin for the
 * length of a run:
 *  - the Web Locks API where the browser has it (`navigator.locks`: every browser that has WebGPU, in the
 *    secure context WebGPU needs): the lock `fto.calibration`, asked for with `ifAvailable`, held until the
 *    run's promise settles, and given up by the browser itself when the page goes away;
 *  - where it does not exist, a LEASE in the page's storage (`fto.calibration.lease`: a holder id and a time
 *    until which it stands): taken when none stands, read back to see that it is ours, renewed at every
 *    progress event of the run, given up at its end, and expiring by itself `CALIBRATION_LEASE_MS` after the
 *    last renewal (a page that died). Two pages that take it in the same millisecond can both believe they
 *    hold it: the lease narrows the window, it is not a lock, and it is stated as such.
 * The page that does not get the lock is refused with `CalibrationBusy('otherPage')`: it flies nothing,
 * stores nothing and keeps the profile it has. What it shows is `busyLine`; when the other page is done
 * (`whenCalibrationFree`) it reads the record that page stored (`startGraphics` again: the store is the
 * origin's, the adapter is the same) and applies it.
 *
 * A PAGE THAT ONLY DRAWS DISTURBS A RUN AS WELL (measured on the reference GPU, 2026-12-02: a second
 * visible page of the game, not calibrating, and the lift-off of the page that was read 7.09 ms over 120
 * frames where it reads about 4.5 ms over 240 alone). So a page that is drawing the game says so:
 * `announceDrawing(navigator.locks)` holds the SHARED lock `fto.drawing` until the function it returns is
 * called (a host holds it while its document is visible and gives it up while hidden: a hidden tab draws
 * nothing). A run that has the calibration lock then asks who else holds the drawing lock, and is refused
 * with `CalibrationBusy('otherPageDrawing')` when another page does: nothing is flown, the player is told to
 * close or hide the other tab (`busyLine`). Without the Web Locks API no page can say that it draws, and
 * only the lease stands. A page that comes up and draws in the middle of a run is not seen (the question is
 * asked once, at the start).
 */
export const CALIBRATION_LOCK = 'fto.calibration';
/** The shared lock a page holds while it draws the game. */
export const DRAWING_LOCK = 'fto.drawing';
export const CALIBRATION_LEASE_KEY = 'fto.calibration.lease';
/** How long a lease stands after its last renewal, ms: longer than the longest step of a run (a shot's wait, settle and measure). */
export const CALIBRATION_LEASE_MS = 60_000;

/** The slice of `navigator.locks` that is used. */
export interface LockManagerLike {
  request<T>(name: string, options: { ifAvailable?: boolean; mode?: 'shared' | 'exclusive' }, callback: (lock: unknown) => Promise<T> | T): Promise<T>;
  /** The locks held in the origin now, each with the client (page or worker) that holds it. */
  query?(): Promise<{ held?: { name?: string; clientId?: string }[] }>;
}

/** What a page gives a run to be alone on the GPU: `{ locks: navigator.locks, storage: localStorage }`. */
export interface CalibrationExclusive {
  /** `navigator.locks`, or null / absent where the browser has none (the lease is used then). */
  locks?: LockManagerLike | null;
  /** The storage of the lease (the origin's `localStorage`). */
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** Wall clock shared by the pages of the origin, ms (default `Date.now`), and this page's holder id (default: a random one). */
  wallNow?: () => number;
  id?: string;
}

/**
 * A run cannot be alone on the GPU: one is already in flight in this page ('running'), another page of the
 * game is calibrating ('otherPage'), or another page of the game is drawing ('otherPageDrawing'). Nothing
 * was flown, applied or stored.
 */
export class CalibrationBusy extends Error {
  constructor(readonly where: 'running' | 'otherPage' | 'otherPageDrawing') {
    super(where === 'running' ? 'calibration: a run is already in flight in this page' : where === 'otherPage' ? 'calibration: another page of the game is calibrating' : 'calibration: another page of the game is drawing');
    this.name = 'CalibrationBusy';
  }
}

/** What the page that was refused shows instead of the pre-flight check. */
export const busyLine = (e: CalibrationBusy): string =>
  e.where === 'otherPage'
    ? 'Another tab of the game is checking the graphics · this tab keeps its settings and takes the result when that tab is done'
    : e.where === 'otherPageDrawing'
      ? 'The game is open in another tab · close or hide that tab to check the graphics here'
      : 'The graphics check is already running';

/**
 * This page draws the game: say so to the other pages of the origin until the returned function is called
 * (a host calls this when its document becomes visible and the returned function when it is hidden). Does
 * nothing where the browser has no Web Locks.
 */
export function announceDrawing(locks: LockManagerLike | null | undefined): () => void {
  if (!locks) return () => undefined;
  let release: (() => void) | null = null;
  let over = false;
  void Promise.resolve(
    locks.request(DRAWING_LOCK, { mode: 'shared' }, () => (over ? undefined : new Promise<void>((r) => (release = r)))),
  ).catch(() => undefined);
  return () => {
    over = true;
    if (release) release();
  };
}

/** How many OTHER pages of the origin hold the drawing lock now (this page is the holder of the calibration lock). */
async function othersDrawing(locks: LockManagerLike): Promise<number> {
  if (!locks.query) return 0;
  const held = (await locks.query()).held ?? [];
  const me = held.find((l) => l.name === CALIBRATION_LOCK)?.clientId;
  return new Set(held.filter((l) => l.name === DRAWING_LOCK && l.clientId !== me).map((l) => l.clientId)).size;
}

interface Lease {
  id: string;
  until: number;
}

function readLease(storage: Pick<Storage, 'getItem' | 'setItem'>): Lease | null {
  try {
    const raw = storage.getItem(CALIBRATION_LEASE_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<Lease>;
    return typeof v.id === 'string' && typeof v.until === 'number' && Number.isFinite(v.until) ? { id: v.id, until: v.until } : null;
  } catch {
    return null;
  }
}

function writeLease(storage: Pick<Storage, 'getItem' | 'setItem'>, lease: Lease): boolean {
  try {
    storage.setItem(CALIBRATION_LEASE_KEY, JSON.stringify(lease));
    return true;
  } catch {
    return false;
  }
}

/**
 * Run `run` as the only calibration of the origin, or reject with `CalibrationBusy('otherPage')` without
 * calling it. `run` is handed `renew`, to be called now and then (the calibration calls it at every progress
 * event): it keeps a lease alive and does nothing under a real lock. Without `x` (a unit test, a page that
 * knows it is alone) `run` is simply called.
 */
export async function exclusively<T>(x: CalibrationExclusive | undefined, run: (renew: () => void) => Promise<T>): Promise<T> {
  if (!x) return run(() => undefined);
  if (x.locks) {
    const locks = x.locks;
    return locks.request(CALIBRATION_LOCK, { ifAvailable: true }, async (lock) => {
      if (!lock) throw new CalibrationBusy('otherPage');
      if ((await othersDrawing(locks)) > 0) throw new CalibrationBusy('otherPageDrawing');
      return run(() => undefined);
    });
  }
  const storage = x.storage;
  // A storage that refuses (a private window) cannot hold a lease: the run goes on alone, as it would with no `x`.
  if (!storage) return run(() => undefined);
  const wallNow = x.wallNow ?? ((): number => Date.now());
  const id = x.id ?? `${wallNow().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const standing = readLease(storage);
  if (standing && standing.id !== id && standing.until > wallNow()) throw new CalibrationBusy('otherPage');
  if (!writeLease(storage, { id, until: wallNow() + CALIBRATION_LEASE_MS })) return run(() => undefined);
  const mine = readLease(storage);
  if (!mine || mine.id !== id) throw new CalibrationBusy('otherPage');
  const renew = (): void => {
    const now = readLease(storage);
    if (now && now.id === id) writeLease(storage, { id, until: wallNow() + CALIBRATION_LEASE_MS });
  };
  try {
    return await run(renew);
  } finally {
    const now = readLease(storage);
    if (now && now.id === id) writeLease(storage, { id, until: 0 });
  }
}

/**
 * Resolves when no page of the origin is calibrating (at once when none is): the page that was refused
 * waits on it and then reads the store. Under a lease it resolves when the lease is given up or has run out
 * (`wait`: the page's sleep, ms).
 */
export async function whenCalibrationFree(x: CalibrationExclusive, wait: (ms: number) => Promise<void>): Promise<void> {
  if (x.locks) return x.locks.request(CALIBRATION_LOCK, {}, () => undefined);
  const storage = x.storage;
  if (!storage) return;
  const wallNow = x.wallNow ?? ((): number => Date.now());
  for (;;) {
    const standing = readLease(storage);
    if (!standing || standing.until <= wallNow()) return;
    await wait(Math.min(1000, Math.max(50, standing.until - wallNow())));
  }
}
