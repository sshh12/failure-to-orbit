/**
 * The page's height authority: the ground the simulation stands on, the menu's scene is measured over and the cameras keep
 * clear of.
 *
 * THE DIRECT PATH reads its pinned pyramids (the largest read of the boot) while the render core is made. THE MENU PATH
 * READS NOTHING AT ITS CREATION, holds the sites' own body whole only in its coarsest levels and asks for its heights by
 * the table (arrivalTable.ts): the link's socket opens at once, for a session is made over a height authority, and a seat
 * waits for the ground round its craft alone. No first frame waits for a height: the terrain feature draws a body the
 * authority does not hold from its tiles.
 */
import type { TileSource } from '@/core/contracts/terrain';
import { createTerrainProvider, type TerrainAuthority } from '@/terrain';
import type { GameCore } from '../gamePart';

export function createGround(g: GameCore): Promise<TerrainAuthority> {
  const { defs, delivery, memory, loading, menu } = g.deps;
  loading.begin('sim', { detail: 'height authority, vehicle, scenario' });
  loading.watch('sim', () => {
    const h = delivery.heights;
    return { detail: `ground heights read (${(h.bytes / 1e6).toFixed(1)} MB)`, done: h.answered, total: h.asked };
  });
  // Nobody flies before the ground under their craft is in: what the authority reads goes out first. (Not the other home
  // bodies': no flight at hand waits for them.)
  const { source } = delivery;
  const later = new Set(g.homeBodies.slice(1).map((id) => defs.bodies[id]!.terrain!.tileset));
  const flownFrom: TileSource = { ...source, tile: (set, layer, key) => source.tile(set, layer, key, !later.has(set)) };
  // Given the page's turn, the authority takes up what its source answers in slices with a turn of the event loop between
  // two: a frame that is due is drawn between them.
  const made = createTerrainProvider(defs, flownFrom, { ...(menu ? { preload: [], regional: g.homeBodies.slice(0, 1) } : {}), yieldTurn: g.turn, cacheBytes: memory.limits.heights, memory: memory.owner }).catch((e: unknown) => {
    // A page that reads plain files because its endpoint document names no pack list says so in the same word.
    const why = delivery.kind === 'fetch' && delivery.endpoints ? ` (this page reads plain tile files: ${delivery.reason})` : '';
    throw new Error(`${e instanceof Error ? e.message : String(e)}${why}`);
  });
  // (Awaited later on the direct path: a renderer that fails before must not leave this one unhandled.)
  made.catch(() => undefined);
  return made;
}
