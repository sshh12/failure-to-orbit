/**
 * The definitions as one file (bundle.ts): THE LIBRARY LOADED FROM THE BUNDLE IS THE LIBRARY
 * LOADED FROM THE FILES - built here from data/defs as the production build builds it, written as its file's
 * text, read back, and loaded.
 */
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDefBundle, bundleDefSource, bundledDefinitions, defBundleText, defBundleUrl, DEF_BUNDLE_META, parseDefBundle, type DefBundle } from './bundle';
import { fsDefSource } from './fsSource';
import { hashLibrary } from './hash';
import { loadDefs, type DefSource } from './loader';

const root = path.resolve(__dirname, '..', '..', '..', 'data', 'defs');

/** Every question a loader asks of a source, in order, with the answer's text. */
function recording(source: DefSource): { source: DefSource; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    source: {
      async list() {
        const files = await source.list();
        asked.push(`list -> ${files.length} files`);
        return files;
      },
      async read(p) {
        // (In the order they are asked: files asked for at once come in as the disk gives them.)
        const k = asked.push(`read ${p}`) - 1;
        const content = await source.read(p);
        asked[k] = `read ${p} -> ${content === undefined ? 'undefined' : JSON.stringify(content).length}`;
        return content;
      },
    },
  };
}

describe('the definitions bundle of data/defs', () => {
  it('loads to the library the files load to: the same value, the same order of every key, the same hash', async () => {
    const files = fsDefSource(root);
    const text = defBundleText(await buildDefBundle(files));
    // What the page gets is the file's text: the bundle is read back from it.
    const bundle = parseDefBundle(text);
    const fromFiles = recording(files);
    const fromBundle = recording(bundleDefSource(bundle));
    const a = await loadDefs(fromFiles.source);
    const b = await loadDefs(fromBundle.source);
    expect(b).toEqual(a);
    // (toEqual does not look at the order of keys; the library's lists are in key order - the first vehicle, the bodies.)
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    expect(hashLibrary(b)).toBe(hashLibrary(a));
    // The loader asked both sources the same questions and got answers of the same size.
    expect(fromBundle.asked).toEqual(fromFiles.asked);
    expect(Object.keys(a.bodies).length).toBeGreaterThan(2);
    expect(Object.keys(a.parts).length).toBeGreaterThan(10);
  });

  it('lists what the root lists, in its order, and reads every file to what the file parses to', async () => {
    const files = fsDefSource(root);
    const bundle = await buildDefBundle(files);
    const source = bundleDefSource(parseDefBundle(defBundleText(bundle)));
    const listed = await files.list();
    expect(await source.list()).toEqual(listed);
    expect(listed.length).toBeGreaterThan(100);
    for (const f of listed) expect(JSON.stringify(await source.read(f)), f).toBe(JSON.stringify(await files.read(f)));
    expect(await source.read('bodies/no-such-body.json')).toBeUndefined();
    expect(await source.read('constructor')).toBeUndefined();
  });

  it('is one line of JSON that states its version, and the text is the same for the same files', async () => {
    const one = defBundleText(await buildDefBundle(fsDefSource(root)));
    const two = defBundleText(await buildDefBundle(fsDefSource(root)));
    expect(two).toBe(one);
    expect(one.includes('\n')).toBe(false);
    expect(one.startsWith('{"v":1,"files":{')).toBe(true);
  });
});

describe('a bundle source', () => {
  const bundle: DefBundle = { v: 1, files: { 'resources.json': [{ id: 'lox', name: 'LOX' }], 'bodies/a.json': { id: 'a', list: [1, 2] } } };

  it('hands every read a copy of its own: what a loader keeps and changes is not what the next read gets', async () => {
    const source = bundleDefSource(bundle);
    const first = (await source.read('bodies/a.json')) as { id: string; list: number[] };
    first.list.push(3);
    first.id = 'changed';
    expect(await source.read('bodies/a.json')).toEqual({ id: 'a', list: [1, 2] });
    const listing = await source.list();
    listing.push('x.json');
    expect(await source.list()).toEqual(['resources.json', 'bodies/a.json']);
  });

  it('waits for a bundle that is on its way, and states its error to whoever asks', async () => {
    let arrive: (b: DefBundle) => void = () => {};
    const source = bundleDefSource(new Promise<DefBundle>((resolve) => (arrive = resolve)));
    const listing = source.list();
    arrive(bundle);
    expect(await listing).toEqual(['resources.json', 'bodies/a.json']);
    const failed = bundleDefSource(Promise.reject(new Error('definitions bundle /assets/defs-x.json: HTTP 404')));
    await expect(failed.list()).rejects.toThrow('HTTP 404');
    await expect(failed.read('resources.json')).rejects.toThrow('HTTP 404');
  });

  it('refuses a text that is not a bundle of version 1', () => {
    expect(() => parseDefBundle('{"files":{}}')).toThrow('version 1');
    expect(() => parseDefBundle('{"v":2,"files":{}}')).toThrow('version 1');
    expect(() => parseDefBundle('{"v":1,"files":[]}')).toThrow('version 1');
    expect(() => parseDefBundle('null')).toThrow('version 1');
    expect(parseDefBundle('{"v":1,"files":{}}')).toEqual({ v: 1, files: {} });
  });
});

describe("the URL's rule", () => {
  const page = (content: string | null) => ({
    querySelector: (selector: string) => (selector === `meta[name="${DEF_BUNDLE_META}"]` && content !== null ? { getAttribute: (name: string) => (name === 'content' ? content : null) } : null),
  });

  it('is the content of the page\'s <meta name="fto-defs">; a page without the element names no bundle', () => {
    expect(DEF_BUNDLE_META).toBe('fto-defs');
    expect(defBundleUrl(page('/assets/defs-0123456789abcdef.json'))).toBe('/assets/defs-0123456789abcdef.json');
    expect(defBundleUrl(page(null))).toBeNull();
    expect(defBundleUrl(page(''))).toBeNull();
    // No document at all (Node, a worker): no bundle.
    expect(defBundleUrl()).toBeNull();
    expect(bundledDefinitions(page(null))).toBeNull();
    expect(bundledDefinitions()).toBeNull();
  });

  it('the one call asks for the named bundle at once, in one request, and its source loads', async () => {
    const asked: string[] = [];
    const text = defBundleText({ v: 1, files: { 'resources.json': [] } });
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((url: string) => {
      asked.push(url);
      return Promise.resolve(new Response(text, { status: 200 }));
    }) as typeof fetch;
    try {
      const source = bundledDefinitions(page('/assets/defs-0123456789abcdef.json'))!;
      expect(asked, 'asked for by the call itself').toEqual(['/assets/defs-0123456789abcdef.json']);
      expect(await source.list()).toEqual(['resources.json']);
      expect(await source.read('resources.json')).toEqual([]);
      expect(asked).toHaveLength(1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
