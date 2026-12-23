/**
 * THE HOME BODIES' HEIGHTS ON THE MENU PATH, whose height authority reads nothing at its creation. Each is asked for when
 * the page's table says so (arrivals.ts) and held for the page's life:
 *
 *   - the launch sites' own body in its coarsest levels: with them its synchronous queries answer and a flight can be
 *     joined. The finer levels of its stable surface are held round the craft that is flown (src/client/net/groundRegions.ts)
 *     and round the pad it stands on;
 *   - the rest of that body, which practice needs whole before its first launch: there the page is the one that decides;
 *   - the other bodies of the launch systems (its moons with terrain).
 *
 * A slot holds ONE body, so each has a slot of its own. A refusal (the authority's budget) is reported; that body is then
 * loaded by the flight that first names it, as any away body is.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { TerrainLoadResult } from '@/core/contracts/terrain';
import type { Vec3 } from '@/core/math/vec3';

/** The slot the menu holds a home body in. */
export const homeSlot = (bodyId: string): string => `app.home:${bodyId}`;

/**
 * The terrain bodies of the launch sites' planet systems, the sites' own bodies first (in the library's site
 * order), then the rest by id: the bodies a height authority of the whole library preloads by default.
 */
export function homeTerrainBodies(defs: DefLibrary): string[] {
  const siteBodies = [...new Set(Object.values(defs.sites).map((s) => s.bodyId))];
  const isStar = (id: string): boolean => (defs.bodies[id]?.emission ?? null) !== null;
  const systemOf = (id: string): string => {
    let cur = id;
    for (;;) {
      const p = defs.bodies[cur]?.parent ?? null;
      if (p === null || isStar(p)) return cur;
      cur = p;
    }
  };
  const systems = new Set(siteBodies.map(systemOf));
  const withTerrain = (id: string): boolean => (defs.bodies[id]?.terrain ?? null) !== null;
  const rest = Object.keys(defs.bodies)
    .filter((id) => !isStar(id) && withTerrain(id) && systems.has(systemOf(id)) && !siteBodies.includes(id))
    .sort();
  return [...siteBodies.filter(withTerrain), ...rest];
}

export interface HomeHeights {
  /** Hold a body of the list (the sites' own in its coarsest levels). Resolves when it is resident or was refused. */
  hold(bodyId: string): Promise<void>;
  /** Hold everything the sites' own body's stable surface is made of. */
  whole(): Promise<void>;
  /** The sites' own body answers, or was refused: a craft on it can be joined. */
  readonly ready: boolean;
  /** Loads that were asked for, and those of them that were answered. */
  progress(): { done: number; total: number };
  /** Give the holds back (the page's end). */
  release(): void;
}

export function createHomeHeights(
  terrain: { loadBody(bodyId: string, slot: string): Promise<TerrainLoadResult>; loadDisc(bodyId: string, dir: Vec3, radius: number, slot: string, what: 'stable'): Promise<TerrainLoadResult>; release(slot: string): void },
  bodies: readonly string[],
  reportError: (message: string) => void,
): HomeHeights {
  const sitesBody = bodies[0];
  const slots = new Set<string>();
  const loads = new Map<string, Promise<void>>();
  let done = 0;
  let ready = sitesBody === undefined;
  let released = false;
  const load = (bodyId: string, slot: string, ask: () => Promise<TerrainLoadResult>): Promise<void> => {
    const known = loads.get(slot);
    if (known) return known;
    slots.add(slot);
    const answered = ask()
      .then(
        (r) => (r.ok || released ? undefined : reportError(`terrain: the heights of ${bodyId} were not taken: ${r.reason}`)),
        (e: unknown) => reportError(`terrain: the heights of ${bodyId}: ${e instanceof Error ? e.message : String(e)}`),
      )
      .then(() => void done++);
    loads.set(slot, answered);
    return answered;
  };
  return {
    async hold(bodyId) {
      await load(bodyId, homeSlot(bodyId), () => terrain.loadBody(bodyId, homeSlot(bodyId)));
      if (bodyId === sitesBody) ready = true;
    },
    async whole() {
      if (sitesBody === undefined) return;
      const slot = `${homeSlot(sitesBody)}:whole`;
      await load(sitesBody, slot, () => terrain.loadDisc(sitesBody, { x: 1, y: 0, z: 0 }, Infinity, slot, 'stable'));
    },
    get ready() {
      return ready;
    },
    progress: () => ({ done, total: loads.size }),
    release() {
      released = true;
      for (const slot of slots) terrain.release(slot);
    },
  };
}
