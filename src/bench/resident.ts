/**
 * What the calibration's shots need before it may start, recorded on the
 * reference machine by tests/browser/bench/calibration.perf.spec.ts (`NEEDS_RECORD=1`) into
 * src/bench/needs.json. The list is a module of its own, loaded only by `loadNeeds()` when the app starts to
 * stream the calibration's data behind the title: it is not in the quality table and not in the main bundle.
 *
 * Two lists, kept apart (review finding 9, lead decision 6):
 *  - `boot`: what the page itself loads to draw anything at all (the sky, the global maps, the coarse levels
 *    of every body, the terrain materials): the title has them before any calibration is thought of. They
 *    are the boot pack's and the deferred-load layout's subject, not a need of the calibration.
 *  - `shots`: what each shot DRAWS beyond that (the launch site's tiles at the shot's camera, the vehicle's
 *    and the cockpit's textures, the tiles under the orbit): the calibration starts only when `residentFor`
 *    says every one of them is in. A path counts for the first shot that draws it.
 */
export interface ShotNeeds {
  shotId: string;
  /** URL paths (no origin, no query) the shot draws from. */
  paths: string[];
  /** Their size, bytes. */
  bytes: number;
}

export interface BenchNeeds {
  /** When and where the lists were recorded (a display size and a date), for the reader. */
  recorded: string;
  boot: { paths: string[]; bytes: number };
  shots: ShotNeeds[];
}

/** The recorded lists (a chunk of its own in a build). */
export async function loadNeeds(): Promise<BenchNeeds> {
  const mod = (await import('./needs.json')) as { default: BenchNeeds };
  return mod.default;
}

/** True when every path every shot needs is resident (`has`: the page's own test, e.g. a completed prefetch). */
export function residentFor(needs: readonly ShotNeeds[], has: (path: string) => boolean): boolean {
  return needs.length > 0 && needs.every((n) => n.paths.every(has));
}

/** The paths still missing, for the status line ("calibration data: 312 of 1,040 files"). */
export function missingFor(needs: readonly ShotNeeds[], has: (path: string) => boolean): string[] {
  const out = new Set<string>();
  for (const n of needs) for (const p of n.paths) if (!has(p)) out.add(p);
  return [...out];
}

/**
 * Fetch every needed path once, `concurrency` at a time, through the page's `fetcher` (true = the file is
 * in: fetched and kept by the page's cache or store). `done` is filled as files arrive, so `residentFor(needs,
 * (p) => done.has(p))` can be asked at any moment; the promise resolves when every path has been tried.
 */
export async function prefetchNeeds(
  needs: readonly ShotNeeds[],
  fetcher: (path: string) => Promise<boolean>,
  done: Set<string>,
  opts: { concurrency?: number; onProgress?: (done: number, total: number) => void } = {},
): Promise<{ failed: string[] }> {
  const queue = [...new Set(needs.flatMap((n) => n.paths))].filter((p) => !done.has(p));
  const total = queue.length + done.size;
  const failed: string[] = [];
  const worker = async (): Promise<void> => {
    for (let p = queue.shift(); p !== undefined; p = queue.shift()) {
      let ok = false;
      try {
        ok = await fetcher(p);
      } catch {
        ok = false;
      }
      if (ok) done.add(p);
      else failed.push(p);
      opts.onProgress?.(done.size, total);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? 8) }, worker));
  return { failed };
}
