/**
 * The production client build made IN MEMORY (Vite's API with `write: false`): nothing is written to dist/ or
 * anywhere else, so a work package may run it. It is the project's own configuration
 * unchanged (vite.config.ts with the gate plugin registered); source maps are left out.
 * Used by tests/unit/bench/gatePlugin.test.ts (the shape of the built page) and tests/browser/gate/built.spec.ts
 * (the built page in Chrome).
 */
import path from 'node:path';
import type { BrowserContext, Route } from '@playwright/test';
import { build, type Plugin } from 'vite';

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

/** What the server puts on every file. */
const ISOLATION = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' };

export interface ServeOptions {
  headers?: Record<string, string>;
  body?: (file: string) => string | null;
  /** What is not of the build is asked for again when this machine has no socket for it: for a test that is not about the network. */
  patient?: boolean;
}

/** The page server's answer; a connection this machine could not open is tried again. */
async function askAgain(route: Route): Promise<void> {
  for (let i = 0; i < 8; i++) {
    try {
      return await route.fulfill({ response: await route.fetch() });
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  // (The page is gone, or there is no server.)
  await route.abort('failed').catch(() => undefined);
}

/** Serve the build to this context, from memory: its files take no socket; `fail` names files of the build that do not arrive; `o.headers` go on every file of the build, `o.body` replaces a file's content. Returns the paths asked for, in order. */
export async function serveBuild(context: BrowserContext, built: BuiltClient, origin: string, fail: (file: string) => boolean = () => false, o: ServeOptions = {}): Promise<string[]> {
  const asked: string[] = [];
  await context.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    asked.push(url.pathname);
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = built.files.get(name);
    if (!file) return o.patient ? askAgain(route) : route.continue();
    if (fail(name)) return route.abort('failed');
    const replaced = o.body ? o.body(name) : null;
    return route.fulfill({ status: 200, headers: { ...ISOLATION, ...o.headers, 'Content-Type': contentTypeOf(name), 'Cache-Control': 'no-store' }, body: replaced !== null ? replaced : typeof file.body === 'string' ? file.body : Buffer.from(file.body) });
  });
  return asked;
}
