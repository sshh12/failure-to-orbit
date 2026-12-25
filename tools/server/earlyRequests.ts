/**
 * What a built page asks for before any of its code has run: exactly what src/app/start/early.json lists, as preload
 * elements, and nothing else. The list names sources, because the names of a build are made with it:
 *
 *   chunks      modules asked for with `import()`: their chunk and all it imports statically
 *   documents   the `name` of a meta element whose `content` is the address of a JSON file
 *   files       files of public/ that keep their names (type faces)
 *
 * The menu is on it because every visitor gets the menu, whatever the gate finds. Whatever a pass of the gate leads to is
 * not: a visitor who cannot fly is not made to fetch the program.
 */
import fs from 'node:fs';
import path from 'node:path';

export type EarlyList = Record<string, { chunks?: string[]; documents?: string[]; files?: string[] }>;

/** What this needs of a chunk of the build. */
export interface BuiltChunk {
  fileName: string;
  facadeModuleId: string | null;
  imports: readonly string[];
}

export const EARLY_FILE = 'src/app/start/early.json';

export const readEarlyList = (repoRoot: string): EarlyList => JSON.parse(fs.readFileSync(path.join(repoRoot, EARLY_FILE), 'utf8')) as EarlyList;

const samePath = (a: string, b: string): boolean => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();

/** The chunk of a source file and every chunk it cannot run without, itself last. */
export function closureOf(source: string, chunks: readonly BuiltChunk[]): string[] {
  const byName = new Map(chunks.map((c) => [c.fileName, c]));
  const first = chunks.find((c) => c.facadeModuleId !== null && samePath(c.facadeModuleId, source));
  if (!first) throw new Error(`the build has no chunk for ${source}`);
  const out = new Set<string>();
  const seen = new Set<string>();
  const visit = (c: BuiltChunk): void => {
    if (seen.has(c.fileName)) return;
    seen.add(c.fileName);
    for (const name of c.imports) if (byName.has(name)) visit(byName.get(name)!);
    out.add(c.fileName);
  };
  visit(first);
  return [...out];
}

/** The `content` of a meta element of the page. */
export function metaOf(html: string, name: string): string | null {
  return new RegExp(`<meta\\s+name="${name}"\\s+content="([^"]*)"`).exec(html)?.[1] ?? null;
}

/** The addresses of the list, each with the element that asks for it. */
export function earlyElements(list: EarlyList, html: string, chunks: readonly BuiltChunk[], repoRoot: string, base = '/'): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, wanted] of Object.entries(list)) {
    for (const source of wanted.chunks ?? []) for (const file of closureOf(path.join(repoRoot, source), chunks)) out.set(base + file, `<link rel="modulepreload" href="${base + file}">`);
    for (const meta of wanted.documents ?? []) {
      const url = metaOf(html, meta);
      if (url === null) throw new Error(`${EARLY_FILE}, ${name}: the page has no <meta name="${meta}">`);
      out.set(url, `<link rel="preload" as="fetch" crossorigin href="${url}">`);
    }
    for (const file of wanted.files ?? []) {
      if (!file.endsWith('.woff2')) throw new Error(`${EARLY_FILE}, ${name}: ${file} is no type face, and how to ask for it is not known here`);
      if (!fs.existsSync(path.join(repoRoot, 'public', file))) throw new Error(`${EARLY_FILE}, ${name}: there is no ${file}`);
      out.set(file, `<link rel="preload" as="font" type="font/woff2" crossorigin href="${file}">`);
    }
  }
  return out;
}

/** The page with the list's elements at the end of its head. */
export function withEarly(html: string, elements: ReadonlyMap<string, string>): string {
  if (!html.includes('</head>')) throw new Error('the page has no head to put its early requests in');
  return html.replace('</head>', () => `${[...elements.values()].join('')}</head>`);
}

/** What the page makes a browser ask for before its code has run, that is not on the list. */
export function earlyRequests(html: string, allowed: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<script\b[^>]*\bsrc\s*=\s*"([^"]*)"[^>]*>/gi)) out.push(`script ${m[1]}`);
  for (const m of html.matchAll(/<link\b[^>]*\brel\s*=\s*"(modulepreload|preload|prefetch|stylesheet)"[^>]*>/gi)) {
    const href = /\bhref\s*=\s*"([^"]*)"/.exec(m[0])?.[1];
    if (m[1] === 'stylesheet' || m[1] === 'prefetch' || href === undefined || !allowed.has(href)) out.push(m[0]);
  }
  return out;
}
