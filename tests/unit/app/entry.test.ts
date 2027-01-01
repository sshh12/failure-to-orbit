/**
 * The page's entry chunk stays small (src/app/main.ts): what the capability gate
 * requests first is main.ts and what it imports STATICALLY. This test walks that graph in the sources and
 * fails when it reaches the renderer, the simulation, the session, the shell or any other part of the program
 * that belongs to the large chunk (src/app/boot.ts, asked for with `import()` once the boot's progress is on
 * the page).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..', '..', '..');
const src = path.join(root, 'src');

/** Parts of the program the entry must not pull in. */
const HEAVY = ['render', 'sim', 'session', 'universe', 'shell', 'terrain', 'audio', 'ui', 'map', 'bench', 'camera', 'input', 'pilot', 'client', 'net'];
/** The bytes of source the entry's static graph may hold (it is a few small modules; the program is megabytes). */
const MAX_SOURCE_BYTES = 120_000;

function resolveModule(from: string, spec: string): string | null {
  const base = spec.startsWith('@/') ? path.join(src, spec.slice(2)) : spec.startsWith('.') ? path.resolve(path.dirname(from), spec) : null;
  if (base === null) return null;
  for (const candidate of [base, `${base}.ts`, path.join(base, 'index.ts')]) if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  throw new Error(`entry graph: cannot resolve "${spec}" from ${path.relative(root, from)}`);
}

/** The modules a file imports statically at run time (type-only imports and `import()` are not part of the chunk). */
function staticImports(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  const out: string[] = [];
  const re = /^\s*(?:import|export)\s+(?!type\s)(?:[^'"()]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    // `import { type A, type B } from` brings nothing at run time either.
    const names = /\{([^}]*)\}/.exec(m[0]);
    if (names && names[1]!.split(',').every((n) => n.trim() === '' || n.trim().startsWith('type '))) continue;
    const resolved = resolveModule(file, m[1]!);
    if (resolved) out.push(resolved);
  }
  return out;
}

/** Every module of the static graph that starts at a source file, by its path under src. */
function graphOf(entry: string): string[] {
  const seen = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const next of staticImports(file)) walk(next);
  };
  walk(path.join(src, entry));
  return [...seen].map((f) => path.relative(src, f).replaceAll('\\', '/'));
}

const partsOf = (files: readonly string[], parts: readonly string[]): string[] => files.filter((f) => parts.includes(f.split('/')[0]!));

describe('the entry chunk (src/app/main.ts)', () => {
  const files = graphOf('app/main.ts');

  it('asks for the program with import(), not statically', () => {
    const main = fs.readFileSync(path.join(src, 'app', 'main.ts'), 'utf8');
    expect(main).toMatch(/import\('\.\/boot'\)/);
    expect(files).not.toContain('app/boot.ts');
    expect(files).not.toContain('app/game.ts');
  });

  it('reaches no part of the program that belongs to the large chunk', () => {
    const heavy = partsOf(files, HEAVY);
    expect(heavy, `the entry's static graph: ${files.join(', ')}`).toEqual([]);
  });

  it('is small', () => {
    const bytes = files.reduce((a, f) => a + fs.statSync(path.join(src, f)).size, 0);
    expect(bytes, `${files.length} modules: ${files.join(', ')}`).toBeLessThan(MAX_SOURCE_BYTES);
  });
});

/** What a menu without a picture and a socket without a flight run without: it would come before the first screen of every player. */
describe('the chunks of the menu and of the link', () => {
  it.each([
    ['app/start/menuEntry.ts', ['render', 'sim', 'session', 'universe', 'terrain', 'audio', 'map', 'camera', 'pilot', 'net', 'client']],
    ['app/start/linkEntry.ts', ['render', 'sim', 'session', 'universe', 'terrain', 'audio', 'map', 'camera', 'pilot', 'shell', 'ui']],
  ])('%s reaches neither the picture, nor the simulation, nor the definitions', (entry, without) => {
    const files = graphOf(entry);
    expect(partsOf(files, without), `the static graph: ${files.join(', ')}`).toEqual([]);
    expect(files).not.toContain('core/defs/loader.ts');
  });
});
