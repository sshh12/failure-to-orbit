/**
 * The production client build made IN MEMORY (Vite's API with `write: false`): nothing is written to dist/ or
 * anywhere else, so a work package may run it. It is the project's own configuration
 * unchanged (vite.config.ts with the gate plugin registered); source maps are left out.
 * Used by tests/unit/bench/gatePlugin.test.ts (the shape of the built page) and tests/browser/gate/built.spec.ts
 * (the built page in Chrome).
 */
import path from 'node:path';
import { build, type Plugin } from 'vite';

/** Requests a blocked visitor must never make beside a built page's own early ones (`earlyOf`): the app's modules (dev) or chunks (build), tiles, sky, packs. */
export const FORBIDDEN = /\/src\/(app|render|sim|session|terrain|shell|ui|map|audio|camera|input|bench|client|net|universe)\/|\/assets\/|\/tiles\/|\/sky\/|\/packs\//;

export interface BuiltFile {
  body: string | Uint8Array;
  /** A chunk's flags; null for an asset. */
  chunk: { isEntry: boolean; isDynamicEntry: boolean; facadeModuleId: string | null; imports: string[] } | null;
}

export interface BuiltClient {
  /** Every file of the build by its path in the output ('index.html', 'assets/main-....js'). */
  files: Map<string, BuiltFile>;
  html: string;
  seconds: number;
}

/** `plugins`: beside the configuration's own, for a build that differs from the shipped one. */
export async function buildClientInMemory(repoRoot: string, plugins: Plugin[] = []): Promise<BuiltClient> {
  const t0 = Date.now();
  const out = await build({ root: repoRoot, configFile: path.join(repoRoot, 'vite.config.ts'), logLevel: 'error', plugins, build: { write: false, sourcemap: false, reportCompressedSize: false } });
  if (!('output' in out) && !Array.isArray(out)) throw new Error('the build returned a watcher, not an output');
  const outputs = (Array.isArray(out) ? out : [out]).flatMap((o) => o.output);
  const files = new Map<string, BuiltFile>();
  for (const o of outputs) {
    if (o.type === 'chunk') files.set(o.fileName, { body: o.code, chunk: { isEntry: o.isEntry, isDynamicEntry: o.isDynamicEntry, facadeModuleId: o.facadeModuleId, imports: [...o.imports] } });
    else files.set(o.fileName, { body: o.source, chunk: null });
  }
  const page = files.get('index.html');
  if (!page) throw new Error('the build has no index.html');
  return { files, html: typeof page.body === 'string' ? page.body : Buffer.from(page.body).toString('utf8'), seconds: (Date.now() - t0) / 1000 };
}

/** What the page asks for by itself, before its code has run. */
export const earlyOf = (html: string): string[] => [...html.matchAll(/<link rel="(?:modulepreload|preload)"[^>]*\bhref="([^"]+)"/g)].map((m) => m[1]!);

/** The media type a file of the build is served with. */
export function contentTypeOf(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.html') return 'text/html; charset=utf-8';
  if (ext === '.js' || ext === '.mjs') return 'text/javascript; charset=utf-8';
  if (ext === '.json') return 'application/json; charset=utf-8';
  if (ext === '.css') return 'text/css; charset=utf-8';
  if (ext === '.wasm') return 'application/wasm';
  return 'application/octet-stream';
}
