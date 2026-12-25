/**
 * Vite plugin: the menu's file of ships and places (menuFacts.ts), named to the page by `<meta
 * name="fto-menu-facts">`. A build has it as assets/menu-facts-<hash>.json; the dev server makes it when a page asks and
 * makes it anew after a definition has changed.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';
import { MENU_FACTS_META } from '../../src/app/start/menuFacts';
import { listDefFilesSync } from '../../src/core/defs/fsSource';
import { ISOLATION_HEADERS } from './dataPlugin';

const DEV_URL = '/assets/menu-facts.json';

/** (In a process of its own: it runs the simulation's analysis, whose modules the configuration does not resolve.) */
async function factsFile(repoRoot: string): Promise<{ name: string; text: string }> {
  const printed = await new Promise<string>((resolve, reject) =>
    execFile(process.execPath, ['--import', 'tsx', path.join('tools', 'server', 'printMenuFacts.ts')], { cwd: repoRoot, maxBuffer: 16e6 }, (e, out, err) => (e ? reject(new Error(`menu facts: ${err || e.message}`)) : resolve(out))),
  );
  // (Parsed: a line that something else printed beside it would leave every player without a menu.)
  const text = JSON.stringify(JSON.parse(printed));
  return { name: `menu-facts-${createHash('sha256').update(text).digest('hex').slice(0, 16)}.json`, text };
}

export function menuPlugin(repoRoot: string): Plugin {
  const defsRoot = path.join(repoRoot, 'data', 'defs');
  let building = false;
  let base = '/';
  let built: { name: string; text: string } | null = null;
  let served: { of: string; text: Promise<string> } | null = null;
  /** The file for the definitions as they are on the disk now. */
  const current = (): Promise<string> => {
    const of = listDefFilesSync(defsRoot)
      .map((f) => `${f}:${fs.statSync(path.join(defsRoot, f)).mtimeMs}`)
      .join('|');
    if (served?.of !== of) served = { of, text: factsFile(repoRoot).then((f) => f.text) };
    return served.text;
  };
  return {
    name: 'fto-menu-facts',
    configResolved(config) {
      building = config.command === 'build';
      base = config.base;
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.split('?')[0] !== DEV_URL) return next();
        current().then(
          (text) => {
            res.writeHead(200, { ...ISOLATION_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
            res.end(text);
          },
          (e: unknown) => {
            served = null;
            next(e);
          },
        );
      });
    },
    async buildStart() {
      built = building ? await factsFile(repoRoot) : null;
    },
    transformIndexHtml() {
      return [{ tag: 'meta', attrs: { name: MENU_FACTS_META, content: built ? `${base}assets/${built.name}` : DEV_URL }, injectTo: 'head' }];
    },
    generateBundle() {
      if (built) this.emitFile({ type: 'asset', fileName: `assets/${built.name}`, source: built.text });
    },
  };
}
