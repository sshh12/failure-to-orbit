/**
 * Vite plugin: the service worker of a built page, `/sw.js`: src/sw/sw.ts as one classic script, with the build it belongs to
 * in front of it (`KeptBuild`: the files the menu needs without a network). Its text differs whenever the page or one of those
 * files does, which is what makes a browser take it for a new version. The page names the same build, so that the worker
 * knows its own page from every other. The dev server's page has none.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { rolldown } from 'rolldown';
import type { Plugin } from 'vite';
import { MENU_FACTS_META } from '../../src/app/start/menuFacts';
import { BUILD_META, type KeptBuild } from '../../src/sw/keeper';
import { closureOf, metaOf } from './earlyRequests';

export const WORKER_FILE = 'sw.js';
/** The page's entry and the menu's two parts: what stands on the page before the game. */
const MENU_CHUNKS = ['src/app/main.ts', 'src/app/start/menuEntry.ts', 'src/app/start/linkEntry.ts'];
/** What the menu reads by name out of public/. */
const MENU_DIRECTORIES = ['assets/ui/fonts', 'assets/ui/cards'];
/** Of every browser that has the game's own needs (WebGPU). */
const TARGET = 'es2022';

export async function bundleWorker(repoRoot: string, build: KeptBuild): Promise<string> {
  const bundle = await rolldown({ input: path.join(repoRoot, 'src', 'sw', 'sw.ts'), platform: 'browser', logLevel: 'silent', transform: { target: TARGET } });
  try {
    const { output } = await bundle.generate({ format: 'iife', minify: true });
    if (output.length !== 1 || output[0].imports.length > 0) throw new Error('swPlugin: the service worker must be one chunk that imports nothing');
    return `self.FTO_BUILD=${JSON.stringify(build)};\n${output[0].code.trim()}\n`;
  } finally {
    await bundle.close();
  }
}

export function swPlugin(repoRoot: string): Plugin {
  let building = false;
  let base = '/';
  return {
    name: 'fto-sw',
    enforce: 'post',
    configResolved(config) {
      building = config.command === 'build';
      base = config.base;
    },
    generateBundle: {
      // (The page must be the one that is sent: the gate's plugin has written the program's address into it by then.)
      order: 'post',
      async handler(_options, bundle) {
        const page = bundle['index.html'];
        if (!building || page?.type !== 'asset') return;
        const html = Buffer.from(page.source).toString('utf8');
        const chunks = Object.values(bundle).filter((o) => o.type === 'chunk');
        const facts = metaOf(html, MENU_FACTS_META);
        if (!facts) this.error('swPlugin: the page names no list of ships and places');
        const start = [...new Set(MENU_CHUNKS.flatMap((source) => closureOf(path.join(repoRoot, source), chunks)))].map((file) => base + file);
        const files = MENU_DIRECTORIES.flatMap((dir) => fs.readdirSync(path.join(repoRoot, 'public', dir)).filter((f) => !f.endsWith('.txt')).sort().map((f) => `${dir}/${f}`));
        const all = createHash('sha256').update(html);
        for (const f of files) all.update(fs.readFileSync(path.join(repoRoot, 'public', f)));
        const hash = all.digest('hex').slice(0, 16);
        page.source = html.replace('</head>', `<meta name="${BUILD_META}" content="${hash}"></head>`);
        const source = await bundleWorker(repoRoot, { hash, start: [...start, facts], beside: files.map((f) => base + f) });
        this.emitFile({ type: 'asset', fileName: WORKER_FILE, source });
      },
    },
  };
}
