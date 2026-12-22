/**
 * The cloud layer's loader tells "this body has no cloud map" from "the map could not be read"
 * (src/render/atmosphere/coverageSource.ts; cold-start, item 2): a manifest's 404 is an error word. The
 * production page of 2026-12-03 served no /tiles, the old loader took the manifest's 404 for "no clouds", and
 * the planet was drawn bare without a word.
 *
 * And it names the map's REDUCED COVER when the manifest has one: the layer
 * loads that first. Read from the dev server's plain files or from the page's pack reader.
 */
import { describe, expect, it } from 'vitest';
import type { TileManifest } from '@/core/contracts/terrain';
import { packCoverageFiles, resolveCoverageMap, urlCoverageFiles } from '@/render/atmosphere/coverageSource';

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const full = { path: 'globals/cloudCoverage.png', width: 8192, height: 4096, channels: ['coverage', 'cloudTop'], format: 'png' };
const reduced = { path: 'globals/cloudCoverage-2048.png', width: 2048, height: 1024, channels: ['coverage', 'cloudTop'], format: 'png' };
const manifest = { globals: { cloudCoverage: full } };
const manifestWithCover = { globals: { cloudCoverage: full, cloudCoverageCoarse: reduced } };

/** A server of the given answers by address; every address asked is recorded. */
const server = (answers: Record<string, () => Response>): { fetch: (input: string) => Promise<Response>; asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    fetch: async (input) => {
      asked.push(input);
      return (answers[input] ?? (() => new Response('not found', { status: 404 })))();
    },
  };
};

describe('the cloud coverage map: where it is read from', () => {
  it('names the image of a baked set whose manifest has the map; without a reduced cover there is none to load first', async () => {
    const s = server({ '/tiles/index.json': () => json({ tilesets: ['earth', 'moon'] }), '/tiles/earth/manifest.json': () => json(manifest) });
    const at = await resolveCoverageMap(urlCoverageFiles('/tiles', s.fetch), 'earth', 'cloudCoverage');
    expect(at).toEqual({ path: 'globals/cloudCoverage.png', global: full, coarse: null });
    expect(s.asked).toEqual(['/tiles/index.json', '/tiles/earth/manifest.json']);
  });

  it('A MANIFEST THAT NAMES <map>Coarse HAS A REDUCED COVER: both are named, the cover to be loaded first', async () => {
    const s = server({ '/tiles/index.json': () => json({ tilesets: ['earth'] }), '/tiles/earth/manifest.json': () => json(manifestWithCover) });
    const files = urlCoverageFiles('/tiles', s.fetch);
    const at = await resolveCoverageMap(files, 'earth', 'cloudCoverage');
    expect(at).toEqual({ path: 'globals/cloudCoverage.png', global: full, coarse: { path: 'globals/cloudCoverage-2048.png', global: reduced } });
    // A second body's question does not ask for the listing again.
    await resolveCoverageMap(files, 'earth', 'cloudCoverage');
    expect(s.asked.filter((a) => a === '/tiles/index.json')).toHaveLength(1);
  });

  it('a set the listing does not name has no clouds, and its manifest is not asked for', async () => {
    const s = server({ '/tiles/index.json': () => json({ tilesets: ['earth'] }) });
    expect(await resolveCoverageMap(urlCoverageFiles('/tiles', s.fetch), 'venus', 'cloudCoverage')).toBeNull();
    expect(s.asked).toEqual(['/tiles/index.json']);
  });

  it('a manifest without that map means no clouds', async () => {
    const s = server({ '/tiles/index.json': () => json({ tilesets: ['moon'] }), '/tiles/moon/manifest.json': () => json({ globals: {} }) });
    expect(await resolveCoverageMap(urlCoverageFiles('/tiles', s.fetch), 'moon', 'cloudCoverage')).toBeNull();
    const none = server({ '/tiles/moon/manifest.json': () => json({}) });
    expect(await resolveCoverageMap(urlCoverageFiles('/tiles', none.fetch), 'moon', 'cloudCoverage')).toBeNull();
  });

  it("A MANIFEST'S 404 IS AN ERROR WORD, not 'no clouds': on a server with no listing and no /tiles", async () => {
    const s = server({});
    const files = urlCoverageFiles('/tiles', s.fetch);
    expect(await files.sets()).toBeNull();
    await expect(resolveCoverageMap(files, 'earth', 'cloudCoverage')).rejects.toThrow('/tiles/earth/manifest.json: HTTP 404');
  });

  it('a manifest that does not answer for a set the listing names is an error, with the status', async () => {
    const s = server({ '/tiles/index.json': () => json({ tilesets: ['earth'] }), '/tiles/earth/manifest.json': () => new Response('busy', { status: 503 }) });
    await expect(resolveCoverageMap(urlCoverageFiles('/tiles', s.fetch), 'earth', 'cloudCoverage')).rejects.toThrow('/tiles/earth/manifest.json: HTTP 503 for a tile set the listing names');
  });

  it('a file of a set is read whole, and a file that does not answer is an error with its path', async () => {
    const s = server({ '/tiles/earth/globals/cloudCoverage-2048.png': () => new Response(new Uint8Array([1, 2, 3])) });
    const files = urlCoverageFiles('/tiles', s.fetch);
    expect([...(await files.file('earth', 'globals/cloudCoverage-2048.png'))]).toEqual([1, 2, 3]);
    await expect(files.file('earth', 'globals/cloudCoverage.png')).rejects.toThrow('globals/cloudCoverage.png: HTTP 404');
  });
});

describe('the cloud coverage map from the pack reader', () => {
  /** A pack reader as the page's is: its sets, their manifests and files; every question is recorded. */
  const reader = (manifests: Record<string, unknown>, filesOf: Record<string, Uint8Array> = {}) => {
    const asked: string[] = [];
    return {
      asked,
      sets: async () => (asked.push('sets'), Object.keys(manifests)),
      manifest: async (set: string): Promise<TileManifest> => {
        asked.push(`manifest ${set}`);
        const m = manifests[set];
        if (!m) throw new Error(`pack set "${set}": not in the pack list`);
        return m as TileManifest;
      },
      file: async (set: string, rel: string): Promise<Uint8Array> => {
        asked.push(`file ${set}/${rel}`);
        const b = filesOf[`${set}/${rel}`];
        if (!b) throw new Error(`pack set "${set}": no file ${rel}`);
        return b;
      },
    };
  };

  it('names the reduced cover of the packed manifest and reads both files of the set', async () => {
    const r = reader({ earth: manifestWithCover, moon: { globals: {} }, sky: {} }, { 'earth/globals/cloudCoverage-2048.png': new Uint8Array([7]), 'earth/globals/cloudCoverage.png': new Uint8Array([8, 9]) });
    const files = packCoverageFiles(r);
    const at = (await resolveCoverageMap(files, 'earth', 'cloudCoverage'))!;
    expect(at.coarse?.path).toBe('globals/cloudCoverage-2048.png');
    expect([...(await files.file('earth', at.coarse!.path))]).toEqual([7]);
    expect([...(await files.file('earth', at.path))]).toEqual([8, 9]);
    expect(r.asked).toEqual(['sets', 'manifest earth', 'file earth/globals/cloudCoverage-2048.png', 'file earth/globals/cloudCoverage.png']);
  });

  it('a body whose set the pack list does not have has no clouds; a manifest the reader cannot give is its word', async () => {
    const r = reader({ earth: manifest });
    expect(await resolveCoverageMap(packCoverageFiles(r), 'venus', 'cloudCoverage')).toBeNull();
    const broken = { ...reader({ earth: manifest }), manifest: async (): Promise<TileManifest> => Promise.reject(new Error('pack index of earth: HTTP 503')) };
    await expect(resolveCoverageMap(packCoverageFiles(broken), 'earth', 'cloudCoverage')).rejects.toThrow('pack index of earth: HTTP 503 for a tile set the listing names');
  });
});
