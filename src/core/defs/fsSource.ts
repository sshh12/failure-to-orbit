/** Node-only DefSource (vitest, tools). Never import this from browser code. */
import fsSync, { promises as fs } from 'node:fs';
import path from 'node:path';
import type { DefSource } from './loader';

const REF = /"\$ref"\s*:\s*"([^"]+)"/g;

/** `rel` as named from the file `base` (both relative to the root, forward slashes). */
function refTarget(base: string, rel: string): string {
  const parts = base.split('/').slice(0, -1);
  for (const seg of rel.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg !== '.' && seg !== '') parts.push(seg);
  }
  return parts.join('/');
}

/** A file directly in sites/; a section of a site has an extra dot in its name ("ka-lae.location.json"). */
const siteFile = (f: string): boolean => f.startsWith('sites/') && !f.slice(6).includes('/');
const dotted = (f: string): boolean => f.slice(f.lastIndexOf('/') + 1, -5).includes('.');

/**
 * The listing without a SECTION OF A SITE THAT NO SITE REFERS TO. A file of sites/ with an extra dot in its name
 * (a site's location, a pad's structures) is read only through a `$ref` of a site file (the loader's definitions
 * are the undotted files); one that no `$ref` chain from a site file reaches is in no library, and a build that
 * bundled every listed file carried it (the layout tool's first form left 24 such files in a working tree:
 * fleet-pads, builder 2, the lead's item 6). Every other file is listed as it was.
 */
export function withoutUnreachedSiteFiles(files: readonly string[], textOf: (rel: string) => string): string[] {
  const listed = new Set(files);
  const reached = new Set(files.filter((f) => siteFile(f) && !dotted(f)));
  const queue = [...reached];
  while (queue.length > 0) {
    const f = queue.pop()!;
    for (const m of textOf(f).matchAll(REF)) {
      const target = refTarget(f, m[1]!);
      if (siteFile(target) && listed.has(target) && !reached.has(target)) {
        reached.add(target);
        queue.push(target);
      }
    }
  }
  return files.filter((f) => !siteFile(f) || reached.has(f));
}

/** Every JSON file under `root` (sorted), less the sections of sites that no site refers to (`withoutUnreachedSiteFiles`). */
export function listDefFilesSync(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = fsSync.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), relPath);
      else if (e.name.endsWith('.json')) out.push(relPath);
    }
  };
  walk(root, '');
  return withoutUnreachedSiteFiles(out.sort(), (rel) => fsSync.readFileSync(path.join(root, rel), 'utf8'));
}

export async function listJsonFiles(root: string): Promise<string[]> {
  return listDefFilesSync(root);
}

/** `root` defaults to <repo>/data/defs resolved from the current working directory. */
export function fsDefSource(root = path.resolve(process.cwd(), 'data/defs')): DefSource {
  return {
    list: () => listJsonFiles(root),
    async read(rel) {
      try {
        return JSON.parse(await fs.readFile(path.join(root, rel), 'utf8')) as unknown;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw new Error(`${rel}: ${(e as Error).message}`);
      }
    },
    warn: (what) => console.warn(`data/defs: ${what}`),
  };
}
