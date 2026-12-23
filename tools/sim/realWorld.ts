/**
 * Node-side construction of the real simulation for tools and tests: the definition library from
 * data/defs, the terrain authority on the baked tiles under data/tiles (fs tile source), and the session
 * (`createSession` of src/session) together with its diagnostics.
 *
 * The tiles are required: `loadRealWorld` throws (it never falls back to synthetic terrain) when a tile
 * set is missing, so that a mission test fails instead of passing on made-up ground.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DefLibrary } from '@/core/contracts/defs';
import type { TerrainProvider, TileSource } from '@/core/contracts/terrain';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs, overlayDefSource } from '@/core/defs/loader';
import { createSession, diagnosticsOf, type SessionDiagnostics, type SessionOptions } from '@/session';
import type { LocalSession } from '@/core/contracts/session';
import { createTerrainProvider, type TerrainAuthority } from '@/terrain';
import { createFsTileSource } from '@/terrain/fsTileSource';

/** A session and its diagnostics read through one object (tools and tests). */
export type DiagnosedSession = LocalSession & SessionDiagnostics;

/**
 * Open the session of a scenario (`createSession`) and hand it out together with its diagnostics. The two
 * are one object (the session over the universe, `LocalUniverseSession` of src/session, states its own
 * diagnostics); should they ever be two, this says so instead of handing out half of what was asked for.
 */
export function openSession(defs: DefLibrary, scenarioId: string, options: SessionOptions): DiagnosedSession {
  const session = createSession(defs, scenarioId, options);
  const d: unknown = diagnosticsOf(session);
  if (d !== session) throw new Error('openSession: the session and its diagnostics are two objects; read the diagnostics with diagnosticsOf(session)');
  return session as DiagnosedSession;
}

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const tilesRoot = path.join(repoRoot, 'data', 'tiles');

let defsPromise: Promise<DefLibrary> | null = null;

export function loadLibrary(): Promise<DefLibrary> {
  defsPromise ??= loadDefs(fsDefSource(path.join(repoRoot, 'data', 'defs')));
  return defsPromise;
}

/**
 * THE LIVE LIBRARY, data/defs BY ITSELF, loaded afresh (an object of the caller's own; `loadLibrary` shares one).
 * With `overlayRoot`, that root laid over data/defs (`overlayDefSource`): its files replace or add to the
 * repository's.
 *
 * Until 2026-12-03 the default overlay was data/staged, the Sun-rooted body library before its activation, and
 * the suites that ask for "the library the activation makes live" call this without a root. That library IS
 * data/defs since a08688f8 and data/staged holds no second copy of it any more (review 1 of bodies-activation,
 * finding 4: a change of a live definition was invisible to every caller): no root, no overlay.
 */
export function loadLibraryOver(overlayRoot?: string): Promise<DefLibrary> {
  const live = fsDefSource(path.join(repoRoot, 'data', 'defs'));
  return loadDefs(overlayRoot === undefined ? live : overlayDefSource(live, fsDefSource(overlayRoot)));
}

/** Tile sets every terrain body of the library needs; throws naming the first one that is not baked. */
export function requireTiles(defs: DefLibrary): void {
  for (const b of Object.values(defs.bodies)) {
    if (!b.terrain) continue;
    const manifest = path.join(tilesRoot, b.terrain.tileset, 'manifest.json');
    if (!fs.existsSync(manifest)) throw new Error(`baked tiles are missing: ${manifest} (run the ${b.terrain.tileset} bake; the mission is never flown on synthetic terrain)`);
  }
}

export interface RealTerrainOptions {
  /** Wrap the fs tile source (e.g. to delay tile I/O in the terrain-protocol test). */
  wrapSource?: (source: TileSource) => TileSource;
  cacheBytes?: number;
  /**
   * The bodies resident from the start (`TerrainProviderOptions.preload`). Default 'launchSystems': the bodies of the
   * launch sites' systems; every other body is loaded when a slot first holds it (the island does: THE GROUND).
   */
  preload?: 'launchSystems' | 'all' | readonly string[];
  /** The bodies to serve (`TerrainProviderOptions.bodies`). Default: every body of the library with terrain, each of which must be baked. */
  bodies?: readonly string[];
  /** The bodies held whole only in their coarsest levels, as a page holds the one its pads stand on (`TerrainProviderOptions.regional`). */
  regional?: readonly string[];
}

export async function createRealTerrain(defs: DefLibrary, opts: RealTerrainOptions = {}): Promise<TerrainAuthority> {
  if (opts.bodies) requireTiles({ ...defs, bodies: Object.fromEntries(opts.bodies.map((id) => [id, defs.bodies[id]!])) });
  else requireTiles(defs);
  const base = createFsTileSource(tilesRoot);
  const source = opts.wrapSource ? opts.wrapSource(base) : base;
  // 'launchSystems': the bodies of the launch sites' systems are resident from the start, every other body is loaded by its first
  // request (on the staged library 27 resident pyramids do not fit the cache budget); the same as 'all' on the shipped library.
  return createTerrainProvider(defs, source, { preload: opts.preload ?? 'launchSystems', ...(opts.bodies ? { bodies: opts.bodies } : {}), ...(opts.regional ? { regional: opts.regional } : {}), ...(opts.cacheBytes !== undefined ? { cacheBytes: opts.cacheBytes } : {}) });
}

/**
 * A tile source whose answers arrive late and out of step with the simulation: every read is held back by
 * a few turns of the event loop, every eighth by a timer. Deterministic pattern (a counter, no clock).
 */
export function delayedSource(source: TileSource): TileSource & { reads: number } {
  let count = 0;
  const hold = async (): Promise<void> => {
    const n = ++count;
    for (let i = 0; i < 1 + (n % 4); i++) await new Promise<void>((resolve) => setImmediate(resolve));
    if (n % 8 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 3));
  };
  const wrapped = {
    reads: 0,
    manifest: (tileset: string) => source.manifest(tileset),
    tile: async (tileset: string, layer: string, key: Parameters<TileSource['tile']>[2]) => {
      const data = await source.tile(tileset, layer, key);
      wrapped.reads++;
      await hold();
      return data;
    },
    file: async (tileset: string, relPath: string) => {
      const data = await source.file(tileset, relPath);
      await hold();
      return data;
    },
  };
  return wrapped;
}

export interface RealWorld {
  defs: DefLibrary;
  terrain: TerrainProvider;
  sim: DiagnosedSession;
}

/** The real Sim of a scenario on the real baked terrain; `sim.ready` is awaited. */
export async function loadRealWorld(scenarioId: string, opts: RealTerrainOptions & { terrain?: TerrainProvider } = {}): Promise<RealWorld> {
  const defs = await loadLibrary();
  const terrain = opts.terrain ?? (await createRealTerrain(defs, opts));
  const sim = openSession(defs, scenarioId, { terrain });
  await sim.ready;
  return { defs, terrain, sim };
}
