/**
 * WHAT THE LAB PAGE LOADS RUNS WHERE THERE IS NO `process` (review 1 of netcode-client, finding 1). The lab's
 * server worker hosts the harness's `InProcessServer` in Chrome; a line of the harness read `process.env` with
 * no guard, the worker threw at its boot, and no flight page came up on the commit declared ready: the Node
 * suites cannot see it (Node has a `process`), and the browser batch had not been flown. Two guards that run in
 * the unit suite, beside the batch that is the proof:
 *   1. `contactSettings()` with no `process` at all answers the default stream;
 *   2. no module that the lab's two entry points load (followed through their value imports, the type-only ones
 *      left out) names `process.<member>` on a line that does not guard it with `typeof process`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONTACT_DEFAULT, contactSettings } from '../../net/client/harness/server';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

afterEach(() => vi.unstubAllGlobals());

/** The file a specifier of `from` names, or null for a package of node_modules or a file that is not source. */
function resolve(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith('@/')) base = path.join(ROOT, 'src', spec.slice(2));
  else if (spec.startsWith('.')) base = path.resolve(path.dirname(from), spec);
  else return null;
  const bare = base.replace(/\?.*$/, '');
  for (const candidate of [bare, `${bare}.ts`, `${bare}.tsx`, path.join(bare, 'index.ts')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return /\.(ts|tsx|mjs|js)$/.test(candidate) ? candidate : null;
  }
  return null;
}

/** Every module a browser loads for `entries`: static value imports, re-exports, dynamic imports and `new URL(..., import.meta.url)` workers. */
function loaded(entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = fs.readFileSync(file, 'utf8');
    const specs: string[] = [];
    for (const m of text.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^;]*?\sfrom\s+['"]([^'"]+)['"]/gm)) specs.push(m[1]!);
    for (const m of text.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) specs.push(m[1]!);
    for (const m of text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(m[1]!);
    for (const m of text.matchAll(/new URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g)) specs.push(m[1]!);
    for (const spec of specs) {
      const next = resolve(file, spec);
      if (next) queue.push(next);
    }
  }
  return [...seen];
}

describe('the lab page in a browser', () => {
  it('the harness reads its contact stream where there is no `process`: the default stream, nothing thrown', () => {
    vi.stubGlobal('process', undefined);
    let settings: ReturnType<typeof contactSettings> | null = null;
    let thrown: unknown = null;
    try {
      settings = contactSettings();
    } catch (e) {
      thrown = e;
    }
    vi.unstubAllGlobals();
    expect(thrown).toBeNull();
    const list = CONTACT_DEFAULT.split(',');
    expect(settings).toEqual({ compact: list.includes('compact') });
  });

  it('no module the lab page or its server worker loads reads `process` unguarded', () => {
    const files = loaded([path.join(ROOT, 'labs', 'net', 'main.ts'), path.join(ROOT, 'labs', 'net', 'server.worker.ts')]);
    // (The walk found the modules that matter: the harness's server, the session, the island.)
    const rel = files.map((f) => path.relative(ROOT, f).replace(/\\/g, '/'));
    expect(rel).toContain('tests/net/client/harness/server.ts');
    expect(rel).toContain('src/client/net/netSession.ts');
    expect(rel).toContain('src/universe/host.ts');
    const unguarded: string[] = [];
    for (const file of files) {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        const code = line.replace(/\/\/.*$/, '');
        if (/^\s*(\*|\/\*)/.test(code)) return;
        if (/(^|[^.\w])process(\.\w|\[)/.test(code) && !/typeof process\b/.test(code)) unguarded.push(`${path.relative(ROOT, file).replace(/\\/g, '/')}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(unguarded, 'a line that throws in a page (a browser has no `process`)').toEqual([]);
  });
});
