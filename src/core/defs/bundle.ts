/**
 * THE DEFINITIONS AS ONE FILE (request lead-18; the lead's decision on the cold start's run c12: 235 files are
 * a round trip each on the page's six connections, 0.95 s behind the program even when asked for ahead).
 *
 * A BUNDLE is every JSON file of a defs root by its path, parsed: `{ v: 1, files: { "bodies/earth.json": {...},
 * ... } }`. `bundleDefSource` is a `DefSource` over it that answers `list()` and `read(path)` exactly as the
 * source the bundle was built from did - the same paths in the same order, the same parsed content of every
 * file, `undefined` for a path that is not listed - so THE LOADER, WHICH IS A FUNCTION OF ITS SOURCE'S ANSWERS,
 * BUILDS THE SAME LIBRARY FROM THE BUNDLE AS FROM THE FILES: the same `DefLibrary` to the value and to the
 * order of its keys, and therefore the same definitions' hash (`hashLibrary` is taken of the loaded library,
 * hash.ts; the server takes it of the files it loads from disk, the client of what it loaded - a bundle cannot
 * move it without moving a definition). src/core/defs/bundle.test.ts builds the bundle from data/defs and
 * compares.
 *
 * WHO WRITES IT: the production build only (tools/server/dataPlugin.ts, `npm run stack:client` and CI's
 * build): `assets/defs-<16 hex digits of the SHA-256 of its text>.json`, beside the program's chunks and
 * cached like them (a hashed asset is immutable), and named to the page by `<meta name="fto-defs"
 * content="/assets/defs-<hash>.json">` in the built index.html. The files and their index are still in the
 * build (`defs/**`: the gate's block page reads the credits there). THE DEV SERVER AND EVERY HEADLESS SUITE
 * READ THE INDEX AND THE FILES AS BEFORE: their page names no bundle.
 *
 * WHO READS IT: the page's entry. `bundledDefinitions()` is the one call: the source of the bundle this page
 * names, its ONE request begun by the call - or null on a page that names none (then the files, as before).
 *
 * This module is part of a page's entry chunk: it imports nothing at run time.
 */
import type { DefSource } from './loader';

/** Every JSON file of a defs root, parsed, by its path relative to the root (forward slashes). */
export interface DefBundle {
  v: 1;
  files: Record<string, unknown>;
}

/** The `name` of the meta element by which a built page names its definitions bundle. */
export const DEF_BUNDLE_META = 'fto-defs';

/** Read every listed file of `source` into a bundle (the paths in the listing's order). */
export async function buildDefBundle(source: DefSource): Promise<DefBundle> {
  const files: Record<string, unknown> = {};
  for (const path of await source.list()) {
    const content = await source.read(path);
    if (content === undefined) throw new Error(`definitions bundle: ${path} is listed and cannot be read`);
    files[path] = content;
  }
  return { v: 1, files };
}

/**
 * The bundle's file: one line of JSON. (A file's content is written as `JSON.stringify` writes what
 * `JSON.parse` read: every number, string and key comes back as it was read, in the order it was read.)
 */
export function defBundleText(bundle: DefBundle): string {
  return JSON.stringify({ v: bundle.v, files: bundle.files });
}

/** A bundle from its file's text; throws when it is not one. */
export function parseDefBundle(text: string): DefBundle {
  const parsed = JSON.parse(text) as Partial<DefBundle> | null;
  if (typeof parsed !== 'object' || parsed === null || parsed.v !== 1 || typeof parsed.files !== 'object' || parsed.files === null || Array.isArray(parsed.files)) {
    throw new Error('definitions bundle: not a bundle of version 1 ({ v: 1, files: { path: content } })');
  }
  return { v: 1, files: parsed.files };
}

/**
 * A `DefSource` over a bundle (or over one that is on its way: `list` and `read` wait for it, and reject
 * with its error). Every read returns a copy of its own: the loader keeps what it reads, and what one read
 * returned is never the object another read returned (as two parses of one file are not).
 */
export function bundleDefSource(bundle: DefBundle | Promise<DefBundle>): DefSource {
  const ready = Promise.resolve(bundle);
  // (A bundle that cannot be read is the loader's error to state, when it asks.)
  ready.catch(() => undefined);
  let listing: Promise<string[]> | null = null;
  return {
    list() {
      listing ??= ready.then((b) => Object.keys(b.files));
      return listing.then((files) => [...files]);
    },
    async read(path) {
      const files = (await ready).files;
      if (!Object.prototype.hasOwnProperty.call(files, path)) return undefined;
      return structuredClone(files[path]);
    },
  };
}

/** Ask for a bundle: ONE request. Rejects with the status or with what is wrong with the file. */
export async function fetchDefBundle(url: string): Promise<DefBundle> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`definitions bundle ${url}: HTTP ${response.status}`);
  return parseDefBundle(await response.text());
}

/**
 * THE URL'S RULE: the bundle a page names in `<meta name="fto-defs" content="<url>">`, or null. Only a page of
 * the production build has the element (the build writes it with the bundle); the dev server's pages, the
 * labs and every headless reader have none and read the index and the files.
 */
export function defBundleUrl(doc: PageDocument | undefined = (globalThis as { document?: PageDocument }).document): string | null {
  const url = doc?.querySelector(`meta[name="${DEF_BUNDLE_META}"]`)?.getAttribute('content');
  return url ? url : null;
}

/** What `defBundleUrl` asks of a document (a browser's `document` is one; stated here so that this file needs no DOM types). */
export interface PageDocument {
  querySelector(selector: string): { getAttribute(name: string): string | null } | null;
}

/**
 * THE ONE CALL FOR A PAGE'S ENTRY: the definitions of the bundle this page names, the request begun NOW (beside
 * the program's download) - or null when the page names none. The result is handed to `loadDefs` as any source.
 */
export function bundledDefinitions(doc?: PageDocument): DefSource | null {
  const url = defBundleUrl(doc);
  return url === null ? null : bundleDefSource(fetchDefBundle(url));
}
