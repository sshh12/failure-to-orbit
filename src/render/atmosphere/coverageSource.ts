/**
 * Where a body's cloud coverage map is read from: the ONE place that decides between "this body has no cloud
 * map" and "the map could not be read", and that names the two maps the layer loads.
 *
 * FROM WHERE (`CoverageFiles`): the dev server's plain files under `RenderContext.tilesUrl`
 * (`urlCoverageFiles`, the default), or the page's pack reader (`packCoverageFiles`: the manifest and the reduced
 * cover are then the boot pack's, no request at all).
 *
 * No clouds for the body (null) is said by DATA only:
 *   - the listing of the tile sets answers and does not name the body's set;
 *   - the set's manifest answers and names no global of that name.
 * Everything else is an ERROR WORD, thrown to the caller, who reports it: a manifest that does not answer OK (a
 * 404 included: the production page of 2026-12-03 served no `/tiles` at all, the old loader took the manifest's
 * 404 for "no clouds for this body", and the planet was drawn bare without a word), a manifest that is not JSON.
 *
 * COARSE FIRST: a manifest that names, beside the map `<name>`, a global
 * `<name>Coarse` has a REDUCED COVER, a smaller picture of the same map (tools/pack/derived.ts makes it when
 * the set is packed, from the baked map itself). The layer loads it first, draws on it, and replaces it in
 * place by the full map. A manifest without it (the dev server's plain files) is loaded as before, the full
 * map alone. When the cover becomes procedural both entries go, and with them this distinction.
 */
import type { GlobalMapManifest, TileManifest } from '@/core/contracts/terrain';

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** The manifests and global maps of the tile sets, wherever the page reads them. */
export interface CoverageFiles {
  /** The tile sets that exist, or null when nothing lists them (the manifest then decides alone). */
  sets(): Promise<readonly string[] | null>;
  /** A set's manifest; rejects with the address (or the reader's word) when it cannot be read. */
  manifest(tileset: string): Promise<TileManifest>;
  /** The bytes of a file of a set (`globals/cloudCoverage.png`). */
  file(tileset: string, path: string): Promise<Uint8Array>;
}

/** The suffix of the global that names a map's reduced cover. */
export const COARSE_GLOBAL_SUFFIX = 'Coarse';

export interface CoverageMapAddress {
  /** The map's path inside its set and the manifest's entry (its channels say how coverage and cloud top are stored). */
  path: string;
  global: GlobalMapManifest;
  /** The reduced cover the manifest names beside it, or null. */
  coarse: { path: string; global: GlobalMapManifest } | null;
}

/** The baked tile sets the server lists, or null when it has no listing (the manifest then decides alone). */
export async function listBakedTileSets(fetchFn: FetchFn, tilesUrl: string): Promise<string[] | null> {
  const r = await fetchFn(`${tilesUrl}/index.json`, { cache: 'no-cache' });
  return r.ok ? ((await r.json()) as { tilesets: string[] }).tilesets : null;
}

/** The dev server's plain files under `tilesUrl` (`/tiles`): `<tilesUrl>/index.json`, `<set>/manifest.json`, `<set>/<path>`. */
export function urlCoverageFiles(tilesUrl: string, fetchFn: FetchFn = (input, init) => fetch(input, init)): CoverageFiles {
  let listing: Promise<string[] | null> | null = null;
  return {
    sets: () => (listing ??= listBakedTileSets(fetchFn, tilesUrl)),
    async manifest(tileset) {
      const address = `${tilesUrl}/${tileset}/manifest.json`;
      const res = await fetchFn(address);
      if (!res.ok) throw new Error(`${address}: HTTP ${res.status}`);
      return (await res.json()) as TileManifest;
    },
    async file(tileset, path) {
      const res = await fetchFn(`${tilesUrl}/${tileset}/${path}`);
      if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}

/** The page's pack reader (a tile source on packs: `sharedPackReader(spec)`): the sets of its pack list, their manifests and files. */
export function packCoverageFiles(source: { sets(): Promise<string[]>; manifest(tileset: string): Promise<TileManifest>; file(tileset: string, relPath: string): Promise<Uint8Array> }): CoverageFiles {
  return { sets: () => source.sets(), manifest: (tileset) => source.manifest(tileset), file: (tileset, path) => source.file(tileset, path) };
}

/**
 * The coverage map `mapName` of `tileset` and its reduced cover when the manifest names one; null when the data
 * says the body has none (the module comment); throws when the manifest cannot be read.
 */
export async function resolveCoverageMap(files: CoverageFiles, tileset: string, mapName: string): Promise<CoverageMapAddress | null> {
  const baked = await files.sets();
  if (baked && !baked.includes(tileset)) return null;
  let manifest: TileManifest;
  try {
    manifest = await files.manifest(tileset);
  } catch (e) {
    throw new Error(`${e instanceof Error ? e.message : String(e)}${baked ? ' for a tile set the listing names' : ''}`);
  }
  const global = manifest.globals?.[mapName];
  if (!global) return null;
  const coarse = manifest.globals?.[`${mapName}${COARSE_GLOBAL_SUFFIX}`];
  return { path: global.path, global, coarse: coarse ? { path: coarse.path, global: coarse } : null };
}
