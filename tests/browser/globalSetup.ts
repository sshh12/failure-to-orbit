import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, type ViteDevServer } from 'vite';
import { cleanDeadSnapshots, commitInfo, isServedPath, makeSnapshot, removeLinks, removeSnapshot, serveHeader, serveMode, SERVE_SWITCH, SNAPSHOT_DIR, workingTreeDifferences, type ServeMode, type Snapshot } from './snapshot';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Starts a private Vite dev server on an OS-assigned port for this test run and publishes its URL in
 * E2E_BASE_URL. Several agents can run browser tests at the same time without colliding.
 *
 * THE PAGES OF A RUN ARE A SNAPSHOT OF THE LATEST COMMIT, NOT THE WORKING TREE (lead decision of
 * 2026-12-02; snapshot.ts has the why and the how). A dozen builders save files in one working tree, and a
 * server rooted in it serves whatever the others had saved and not committed when the run began. So:
 *  - at setup the commit HEAD names is exported into `out/scratch/harness/<run id>/tree` (git-ignored), and
 *    what the server reads at run time and git does not track is LINKED into it (node_modules, data/tiles,
 *    data/sky, out/screens: `LINKED_PATHS`); a path of that list that is missing fails the setup;
 *  - the server is rooted in that directory, with the snapshot's own vite.config.ts: every page, module,
 *    asset and definition file a browser gets is the commit's. Nothing uncommitted is in a page, whoever
 *    saved it and whenever. The working tree's `.env` files are not read either: a VITE_ setting reaches the
 *    pages through the environment of the run's own command;
 *  - THE SPECS STILL RUN FROM THE WORKING TREE (they are Playwright's files, not the server's), and so do
 *    their helpers and the reference images;
 *  - the run prints a header first (`serveHeader`): the commit served, "specs from the working tree", and
 *    every file that pages load and that differs between the working tree and the commit, as
 *    `NOT SERVED (uncommitted)`;
 *  - at teardown the snapshot is removed, its links first; the snapshot of a run that was killed is removed
 *    by the next run's setup.
 * THE ESCAPE, HARNESS_SERVE=worktree, roots the server in the working tree as it was before that decision,
 * for a builder who iterates on its own uncommitted lab code. The header then says so in capitals and lists
 * the uncommitted files that ARE in the pages, and the lead's gates refuse the run (`gateRefusal`).
 *
 * THE SERVER IS ALSO FROZEN AT THE START OF THE RUN, as before (it is what protects a run of the escape,
 * and it costs a second):
 *  - it watches no file and has no hot reload (`watch: null`, `hmr: false`): it never reloads a page and
 *    never drops a module it has transformed;
 *  - before the first test, every module the pages can load is transformed once: the entry scripts of
 *    index.html and of every labs/<name>/index.html, and from them every module they import, statically or
 *    by a literal dynamic import (`freezeModules`). The harness keeps that text and answers every request
 *    for such a module with it, in front of the server's own handling (the server's cache alone was seen
 *    to give a module in its saved form). A module is served for the whole run as it was then;
 *  - the definition files are read once, at the server's start, and served from that copy
 *    (FTO_FREEZE_DEFS, tools/server/dataPlugin.ts).
 * NOT frozen in either mode: the tile and sky data (read from disk at each request, through the links) and
 * the spec files, which Playwright loads as it goes. With the escape, the HTML files and a module that only
 * a non-literal dynamic import reaches are read from the working tree when they are asked for.
 * At the end of the run the files that changed under it are printed (`reportChanges`): the pages did not
 * see those changes, but the specs and the data may have, so a failure of such a run is looked at twice.
 * Set E2E_BASE_URL yourself to test an already running server (e.g. `vite preview` of a build).
 *
 * Inside a local stack (`npm run stack -- [options] -- <command>`, ARCHITECTURE 16.4) the launcher has
 * already started the page a browser loads and hands its address in STACK_URL: no server is started here and
 * every spec of the run (the `functional` and `acceptance` projects are the ones run there) loads that
 * page, which serves the stack's endpoint document at /endpoints.json. STACK_URL wins over E2E_BASE_URL.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  if (process.env.STACK_URL) {
    const url = process.env.STACK_URL;
    process.env.E2E_BASE_URL = url.endsWith('/') ? url.slice(0, -1) : url;
    console.log(`[harness] PAGES SERVED: by the local stack at ${process.env.E2E_BASE_URL} (STACK_URL): the harness starts no server and makes no snapshot`);
    return async () => undefined;
  }
  if (process.env.E2E_BASE_URL) {
    console.log(`[harness] PAGES SERVED: by the server that is already running at ${process.env.E2E_BASE_URL} (E2E_BASE_URL): the harness starts no server and makes no snapshot`);
    return async () => undefined;
  }
  return serveRun({ serve: serveMode(process.env[SERVE_SWITCH]) });
}

/**
 * Start the page server of a run and print the run's header; the function returned is the teardown.
 * `serve` is what HARNESS_SERVE asked for. `commit` (with `head` only) is for the lead's own control runs:
 * it serves the snapshot of that commit instead of HEAD's (the image gate on the commit a recording was
 * verified at, for one); no environment switch sets it, and the header says in capitals that the commit is
 * not HEAD.
 */
export async function serveRun(o: { serve: ServeMode; commit?: string }): Promise<() => Promise<void>> {
  if (o.commit !== undefined && o.serve !== 'head') throw new Error('serveRun: a commit can be named only when a snapshot is served');
  const startedMs = Date.now();
  const head = commitInfo(repoRoot);
  const commit = o.commit !== undefined ? commitInfo(repoRoot, o.commit) : head;
  // What dead runs left behind goes first, whatever this run serves: a run that was killed must not poison the next.
  const cleaning = cleanDeadSnapshots(path.join(repoRoot, SNAPSHOT_DIR));
  if (cleaning.removed.length > 0) console.log(`[harness] removed the snapshot(s) of ${cleaning.removed.length} dead run(s) under ${SNAPSHOT_DIR}, links first: ${cleaning.removed.join(', ')}`);
  for (const failure of cleaning.failed) console.log(`[harness] THE SNAPSHOT OF A DEAD RUN COULD NOT BE REMOVED from ${SNAPSHOT_DIR} (the next run tries again): ${failure}`);
  const cleanedMs = Date.now();
  const runId = process.env.E2E_RUN_ID ?? `${startedMs}-${process.pid}`;
  const snapshot: Snapshot | null = o.serve === 'head' ? makeSnapshot({ repoRoot, runId, sha: commit.sha }) : null;
  const root = snapshot ? snapshot.root : repoRoot;
  // A runner that exits without its teardown (not one that is killed: nothing runs then) takes at least the links away.
  const onExit = (): void => {
    try {
      if (snapshot) removeLinks(snapshot.runDir);
    } catch {
      // The next run's setup removes the snapshot, links first.
    }
  };
  process.once('exit', onExit);
  let server: ViteDevServer | null = null;
  try {
    const port = await freePort();
    process.env.FTO_FREEZE_DEFS = '1';
    const serverFrom = Date.now();
    server = await createServer({
      root,
      configFile: path.join(root, 'vite.config.ts'),
      logLevel: 'error',
      // A snapshot's server keeps its own cache directory inside the run's directory (the default would be
      // node_modules/.vite, which the link makes the working tree's), and may read what its links point at.
      ...(snapshot ? { cacheDir: path.join(snapshot.runDir, 'vite-cache') } : {}),
      server: { port, strictPort: true, host: '127.0.0.1', hmr: false, watch: null, ...(snapshot ? { fs: { allow: [root, ...snapshot.links.map((l) => l.target)] } } : {}) },
    });
    await server.listen();
    const freezeFrom = Date.now();
    const frozen = await freezeModules(server, root);
    const frozenMs = Date.now();
    const differences = workingTreeDifferences(repoRoot, commit.sha);
    const header = serveHeader({
      serve: o.serve,
      commit,
      head,
      snapshot: snapshot ? { dir: path.relative(repoRoot, snapshot.root).replaceAll('\\', '/'), files: snapshot.files, links: snapshot.links.map((l) => l.path), ms: snapshot.ms } : null,
      differences,
      modules: frozen.files,
    });
    for (const line of header) console.log(line);
    console.log(`[harness] page server frozen at the start of the run: ${frozen.modules} modules from ${frozen.pages} pages in ${frozenMs - freezeFrom} ms${frozen.failed.length > 0 ? `; NOT transformed (${frozen.failed.length}): ${frozen.failed.slice(0, 8).join(', ')}` : ''}`);
    const seconds = (ms: number): string => (ms / 1000).toFixed(1);
    console.log(`[harness] setup took ${seconds(Date.now() - startedMs)} s: dead runs ${seconds(cleanedMs - startedMs)}, ${snapshot ? `snapshot ${seconds(snapshot.ms)}, ` : ''}server ${seconds(freezeFrom - serverFrom)}, freeze ${seconds(frozenMs - freezeFrom)}, the list of differences ${seconds(Date.now() - frozenMs)}`);
    process.env.E2E_BASE_URL = `http://127.0.0.1:${port}`;
    // For the spec that proves the freeze (tests/browser/shell/harness-freeze.spec.ts): this server is the frozen one.
    process.env.FTO_HARNESS_FROZEN = '1';
    // What the pages of this run are, for harness.ts (a recording names the commit its pictures were drawn from).
    process.env.FTO_HARNESS_SERVED = o.serve;
    if (snapshot) process.env.FTO_HARNESS_COMMIT = commit.sha;
    else delete process.env.FTO_HARNESS_COMMIT;
    const running = server;
    return async () => {
      await running.close();
      if (snapshot) {
        const dir = path.relative(repoRoot, snapshot.runDir).replaceAll('\\', '/');
        try {
          const removal = removeSnapshot(snapshot.runDir);
          const lost = snapshot.links.filter((l) => !fs.existsSync(l.target)).map((l) => l.path);
          console.log(`[harness] snapshot ${dir} removed in ${seconds(removal.ms)} s: ${removal.links.length} links first, then ${removal.files} files${lost.length > 0 ? `; A LINK'S TARGET IS GONE FROM THE WORKING TREE: ${lost.join(', ')}` : ''}`);
        } catch (e) {
          console.log(`[harness] THE SNAPSHOT ${dir} COULD NOT BE REMOVED (${e instanceof Error ? e.message : String(e)}); the next run's setup removes it`);
        }
      }
      process.off('exit', onExit);
      reportChanges(startedMs, head.sha, snapshot ? commit.sha : null, frozen.files);
    };
  } catch (e) {
    await server?.close().catch(() => undefined);
    try {
      if (snapshot) removeSnapshot(snapshot.runDir);
    } catch (again) {
      console.log(`[harness] THE SNAPSHOT OF THIS FAILED SETUP COULD NOT BE REMOVED (${again instanceof Error ? again.message : String(again)}); the next run's setup removes it`);
    }
    process.off('exit', onExit);
    throw e;
  }
}

/** git for the report at the end of a run: read-only (no optional lock on the shared index), and '' when it fails. */
function git(args: string[]): string {
  try {
    return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trim();
  } catch {
    return '';
  }
}

/** The pages a browser test can open: index.html and every labs/<name>/index.html of the served root, as server paths. */
function htmlPages(root: string): string[] {
  const pages = ['/index.html'];
  const labs = path.join(root, 'labs');
  for (const name of fs.existsSync(labs) ? fs.readdirSync(labs).sort() : []) {
    if (fs.existsSync(path.join(labs, name, 'index.html'))) pages.push(`/labs/${name}/index.html`);
  }
  return pages;
}

/**
 * Transform every module the pages can load, once, now: the module scripts of each page (an inline one
 * through the proxy module Vite makes of it), then everything they import. With no watcher the server keeps
 * each result for as long as it lives, so this is the source the whole run is served. `files` are the files
 * of those modules, relative to the served root: what the header's list of differences is judged against.
 */
async function freezeModules(server: ViteDevServer, root: string): Promise<{ modules: number; pages: number; failed: string[]; files: Set<string> }> {
  const env = server.environments.client;
  const queue: string[] = [];
  const pages = htmlPages(root);
  for (const page of pages) {
    try {
      const html = await server.transformIndexHtml(page, fs.readFileSync(path.join(root, page), 'utf8'));
      for (const m of html.matchAll(/<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/g)) {
        // The address as the browser resolves it: against the page, with the HTML's `&amp;` read as `&`.
        const at = new URL(m[1]!.replaceAll('&amp;', '&'), `http://page${page}`);
        if (at.host === 'page') queue.push(at.pathname + at.search);
      }
    } catch {
      // A page that does not transform fails in the test that opens it, with its own message.
    }
  }
  const seen = new Set<string>();
  const failed: string[] = [];
  const files = new Set<string>();
  const taken = new Map<string, { body: Buffer; etag: string }>();
  while (queue.length > 0) {
    const url = queue.pop()!;
    if (seen.has(url) || /^(https?:)?\/\//.test(url)) continue;
    seen.add(url);
    try {
      const result = await env.transformRequest(url);
      if (!result) throw new Error('no result');
      // The text as the server sends it: the code, and its source map so that an error names the source line.
      const map = result.map && 'mappings' in result.map && result.map.mappings !== '' ? `\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(result.map)).toString('base64')}` : '';
      const body = Buffer.from(result.code + map, 'utf8');
      taken.set(url, { body, etag: `"frozen-${taken.size.toString(36)}-${body.length.toString(36)}"` });
    } catch {
      failed.push(url);
      continue;
    }
    const node = await env.moduleGraph.getModuleByUrl(url);
    if (node?.file) {
      const relative = path.relative(root, node.file);
      if (relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)) files.add(relative.replaceAll('\\', '/'));
    }
    for (const dep of node?.importedModules ?? []) if (!seen.has(dep.url)) queue.push(dep.url);
  }
  // Answer for the frozen modules in FRONT of the server's own handling, with the headers the server's own
  // configuration gives every answer (cross-origin isolation). A request for a style sheet, a page or an
  // image under the same address is not a module request and is passed on.
  const serverHeaders = server.config.server.headers;
  const stack = (server.middlewares as unknown as { stack: { route: string; handle: (req: IncomingMessage, res: ServerResponse, next: () => void) => void }[] }).stack;
  stack.unshift({
    route: '',
    handle: (req, res, next) => {
      const dest = req.headers['sec-fetch-dest'];
      if ((req.method !== 'GET' && req.method !== 'HEAD') || !req.url || dest === 'style' || dest === 'document' || dest === 'image' || dest === 'font') return next();
      const hit = taken.get(req.url) ?? taken.get(withoutServerQueries(req.url));
      if (!hit) return next();
      const headers = { ...serverHeaders, 'Content-Type': 'text/javascript', 'Cache-Control': 'no-cache', ETag: hit.etag };
      if (req.headers['if-none-match'] === hit.etag) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      res.writeHead(200, { ...headers, 'Content-Length': String(hit.body.length) });
      res.end(req.method === 'HEAD' ? undefined : hit.body);
    },
  });
  return { modules: taken.size, pages: pages.length, failed, files };
}

/** A module address without the queries the server adds for its own book-keeping (`t=<time>` after an update, `import`). */
function withoutServerQueries(url: string): string {
  const q = url.indexOf('?');
  if (q < 0) return url;
  const kept = url
    .slice(q + 1)
    .split('&')
    .filter((p) => p !== 'import' && !/^t=\d+$/.test(p));
  return kept.length > 0 ? `${url.slice(0, q)}?${kept.join('&')}` : url.slice(0, q);
}

/**
 * What changed in the working tree while the run was under way: every tracked or untracked (not ignored)
 * file saved since the run started, and the commits made meanwhile. Printed at the end of the run. The
 * pages saw none of it (they were the snapshot of `served`, or with the escape the modules and definitions
 * of the run's start); a spec file or a data file among these may have been read in its changed form.
 */
function reportChanges(startedMs: number, headAtStart: string, served: string | null, modules: ReadonlySet<string>): void {
  const changed: string[] = [];
  for (const f of git(['ls-files', '-co', '--exclude-standard']).split('\n')) {
    if (f === '') continue;
    try {
      if (fs.statSync(path.join(repoRoot, f)).mtimeMs > startedMs) changed.push(f);
    } catch {
      // Deleted meanwhile: named by the commit list or not at all.
    }
  }
  const headNow = git(['rev-parse', 'HEAD']);
  const commits = headNow !== '' && headNow !== headAtStart ? git(['log', '--oneline', `${headAtStart}..${headNow}`]).split('\n').filter((l) => l !== '') : [];
  if (changed.length === 0 && commits.length === 0) {
    console.log('[harness] the working tree did not change during this run');
    return;
  }
  const inPages = changed.filter((f) => isServedPath(f, modules));
  console.log(
    `[harness] THE WORKING TREE CHANGED DURING THIS RUN: ${changed.length} file(s) saved, ${commits.length} commit(s) made (HEAD ${headAtStart.slice(0, 8)} -> ${headNow.slice(0, 8)}). ` +
      (served !== null
        ? `The pages were the snapshot of ${served.slice(0, 8)} throughout and saw none of it; the spec files, the reference images and the tile and sky data are read as they are. `
        : "The pages were served the modules and the definitions of the run's start; spec, HTML and data files are read as they are. ") +
      'A failure of this run may be discounted only after a look at this list.',
  );
  if (inPages.length > 0) console.log(`[harness]   in what pages load (${inPages.length}): ${inPages.slice(0, 30).join(', ')}${inPages.length > 30 ? ', ...' : ''}`);
  const other = changed.filter((f) => !inPages.includes(f));
  if (other.length > 0) console.log(`[harness]   elsewhere (${other.length}): ${other.slice(0, 20).join(', ')}${other.length > 20 ? ', ...' : ''}`);
  for (const c of commits.slice(0, 12)) console.log(`[harness]   commit ${c.slice(0, 110)}`);
}
