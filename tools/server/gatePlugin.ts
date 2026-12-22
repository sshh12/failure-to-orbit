/**
 * Puts the capability gate (src/gate, ARCHITECTURE 24) INTO the built page, so that no request stands
 * between the first byte and the checks, and a blocked visitor's browser is never told where the program is
 * until the gate has passed.
 *
 * The page as written (index.html) holds no code: `<script type="module" src="/src/gate/boot.ts"
 * data-fto-gate>` and `<meta name="fto-main" content="/src/app/main.ts">`. The development server serves it
 * as it is (the gate is then a handful of module requests before the program). In a BUILD this plugin
 *   1. bundles src/gate/boot.ts with rolldown (Vite's own bundler) into one minified classic script compiled
 *      for `GATE_TARGET`, a much older syntax level than the program's: a browser that cannot run the game
 *      must still be able to read the gate to be told so;
 *   2. replaces the page's gate script element by that code, inline (the page then has NO script that Vite
 *      bundles: the gate is not a chunk);
 *   3. adds the program named by the meta element as an entry chunk of the build and writes the chunk's
 *      address into the meta element (the gate loads it with a module script element after a pass);
 *   4. refuses a page that would make a request before the gate has decided (a script with a `src`, a
 *      module preload) and emits `gate-csp.json`: the hashes a Content-Security-Policy must allow for the
 *      page's inline script and styles.
 * A page without the marked gate script is left as it is. Registered in vite.config.ts.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { rolldown } from 'rolldown';
import { parseAst } from 'rolldown/parseAst';
import type { Plugin } from 'vite';
import { GATE_CSS } from '../../src/gate/page';

/** The gate script element of the page and the meta element that names the program. */
const GATE_SCRIPT = /<script\b[^>]*\bdata-fto-gate\b[^>]*>\s*<\/script>/;
const MAIN_META = /(<meta\s+name="fto-main"\s+content=")([^"]*)("\s*\/?>)/;
/** The syntax level the gate is compiled for: async functions, and nothing newer (no `?.`, `??`, `catch {`, object spread). */
export const GATE_TARGET = 'es2017';
/** The file of the build that lists what a Content-Security-Policy must allow for the page. */
export const GATE_CSP_FILE = 'gate-csp.json';

/** The gate as one minified classic script (an IIFE that starts the checks), compiled for `GATE_TARGET`. */
export async function bundleGate(repoRoot: string): Promise<string> {
  const bundle = await rolldown({ input: path.join(repoRoot, 'src', 'gate', 'boot.ts'), platform: 'browser', logLevel: 'silent', transform: { target: GATE_TARGET } });
  try {
    const { output } = await bundle.generate({ format: 'iife', minify: { compress: { target: GATE_TARGET }, mangle: true } });
    const chunk = output.find((o) => o.type === 'chunk');
    if (!chunk || chunk.type !== 'chunk') throw new Error('gatePlugin: the gate bundle has no chunk');
    if (output.filter((o) => o.type === 'chunk').length !== 1 || chunk.imports.length > 0 || chunk.dynamicImports.length > 0) throw new Error('gatePlugin: the gate must be one chunk that imports nothing');
    return chunk.code.trim();
  } finally {
    await bundle.close();
  }
}

/**
 * What the HTML parser reacts to inside a script element (HTML, "restrictions for contents of script
 * elements"): "<!--" (it enters the escaped state), "<script" (inside it, the double-escaped state, in which
 * "</script" no longer ends the element) and "</script" (the end), letters in any case.
 */
const SCRIPT_BREAKERS = /<(?=!--|\/script|script)/gi;

/** An ESTree node as the parser gives it: a type, its place in the text, and whatever else. */
interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

/**
 * JavaScript as the text of an inline CLASSIC script element, for ANY code (review 2, finding 9a). A textual
 * replacement is right in a string and wrong in an expression (`x</script/.test(s)` is a comparison with a
 * regular expression) or in a comment that the script goal itself defines (`a<!--b`: in a classic script
 * "<!--" begins a comment to the end of the line), so the code is PARSED (rolldown's parser, as a script)
 * and each of the three sequences is rewritten by where it stands, so that the text holds none of them and
 * means what it meant:
 *  - in a string, a template or a regular expression literal: the `<` is written `\x3c`, the same character
 *    to all three (a regular expression matches as before; its `source` text shows the escape);
 *  - "<!--" anywhere else is a comment's beginning or inside one: it is written `//`;
 *  - "</script" and "<script" anywhere else are an operator before a regular expression or a name, or
 *    inside a comment: a space is put after the `<`.
 * Two places allow none of this and fail the build with the place named: a TAGGED template (its raw text
 * would change) and a regular expression's named group or back-reference (`(?<script>`, `\k<script>`).
 */
export function scriptText(code: string): string {
  SCRIPT_BREAKERS.lastIndex = 0;
  if (!SCRIPT_BREAKERS.test(code)) return code;
  let program: AstNode;
  try {
    program = parseAst(code, { sourceType: 'script' }) as unknown as AstNode;
  } catch (e) {
    throw new Error(`gatePlugin: the script does not parse (${(e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 200)})`);
  }
  // The literals of the code: [start, end) of each string, template part and regular expression.
  const literals: { start: number; end: number; kind: 'text' | 'regex' | 'tagged' }[] = [];
  const visit = (node: unknown, tagged: boolean): void => {
    if (Array.isArray(node)) {
      for (const n of node) visit(n, tagged);
      return;
    }
    if (typeof node !== 'object' || node === null) return;
    const n = node as AstNode;
    if (typeof n.type !== 'string') return;
    if (n.type === 'Literal' && (typeof n['value'] === 'string' || n['regex'] !== undefined)) literals.push({ start: n.start, end: n.end, kind: n['regex'] !== undefined ? 'regex' : 'text' });
    else if (n.type === 'TemplateElement') literals.push({ start: n.start, end: n.end, kind: tagged ? 'tagged' : 'text' });
    if (n.type === 'TaggedTemplateExpression') {
      visit(n['tag'], false);
      // The parts of the tagged template itself are raw text; the expressions between them are code like any other.
      const quasi = n['quasi'] as AstNode;
      visit(quasi['quasis'], true);
      visit(quasi['expressions'], false);
      return;
    }
    for (const key of Object.keys(n)) if (key !== 'type') visit(n[key], false);
  };
  visit(program, false);
  const where = (at: number): string => {
    const before = code.slice(0, at).split('\n');
    return `line ${before.length}, column ${before[before.length - 1]!.length + 1}: ${JSON.stringify(code.slice(Math.max(0, at - 12), at + 16))}`;
  };
  const parts: string[] = [];
  let from = 0;
  SCRIPT_BREAKERS.lastIndex = 0;
  for (let m = SCRIPT_BREAKERS.exec(code); m; m = SCRIPT_BREAKERS.exec(code)) {
    const at = m.index;
    if (at < from) continue;
    const inside = literals.find((l) => at >= l.start && at < l.end);
    let written: string;
    let next = at + 1;
    if (inside) {
      if (inside.kind === 'tagged') throw new Error(`gatePlugin: a tagged template holds a sequence that ends or escapes an inline script and cannot be rewritten without changing its raw text (${where(at)})`);
      if (inside.kind === 'regex' && /(\(\?|\\k)$/.test(code.slice(inside.start, at))) throw new Error(`gatePlugin: a regular expression names a group "script...", which cannot stand in an inline script (${where(at)}): rename the group`);
      written = '\\x3c';
    } else if (code.startsWith('<!--', at)) {
      written = '//';
      next = at + 4;
    } else written = '< ';
    parts.push(code.slice(from, at), written);
    from = next;
  }
  parts.push(code.slice(from));
  const safe = parts.join('');
  SCRIPT_BREAKERS.lastIndex = 0;
  if (SCRIPT_BREAKERS.test(safe)) throw new Error('gatePlugin: the script still holds a sequence that ends or escapes an inline script element');
  return safe;
}

/**
 * The page with the gate inline in place of its script element. Unchanged when the page has no marked gate
 * script. The code is made the text of a script element by `scriptText` (right for any code), and is handed
 * to `replace` through a FUNCTION: in a replacement string `$&`, `$'` and `$1` would be expanded inside it.
 */
export function inlineGate(html: string, gateCode: string): string {
  if (!GATE_SCRIPT.test(html)) return html;
  const safeCode = scriptText(gateCode);
  return html.replace(GATE_SCRIPT, () => `<script data-fto-gate>${safeCode}</script>`);
}

/** The program the page names (`<meta name="fto-main">`), or null. */
export function mainOf(html: string): string | null {
  const m = MAIN_META.exec(html);
  return m ? m[2]! : null;
}

/** The page with another address in `<meta name="fto-main">`. */
export function setMain(html: string, url: string): string {
  if (!MAIN_META.test(html)) throw new Error('gatePlugin: the page has no <meta name="fto-main" content="...">');
  const escaped = url.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return html.replace(MAIN_META, (_m, a: string, _old: string, c: string) => a + escaped + c);
}

const sha256 = (text: string): string => `sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}`;

/**
 * An element's text as the browser hashes it (review 2, finding 9b): the HTML parser turns every CR LF and
 * every lone CR of the page into LF before it tokenises, so a page saved or served with CRLF line ends has
 * LF in the text a policy's hash is computed over.
 */
const asParsed = (text: string): string => text.replace(/\r\n?/g, '\n');

/**
 * What a Content-Security-Policy must allow for the built page: the hash of every inline script and of
 * every inline style element in it, and of the style element the gate adds when it shows a page or a banner
 * (`GATE_CSS`: set from script, so hashed as the string is). The hashes of the page's own elements are over
 * the bytes the browser hashes: the element's text with its line ends as the parser leaves them (LF),
 * whatever the file has.
 */
export function gateCsp(html: string): { 'script-src': string[]; 'style-src': string[] } {
  const scripts: string[] = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) if (!/\bsrc\s*=/.test(m[1]!) && m[2]!.length > 0) scripts.push(sha256(asParsed(m[2]!)));
  const styles: string[] = [];
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) styles.push(sha256(asParsed(m[1]!)));
  styles.push(sha256(GATE_CSS));
  return { 'script-src': scripts, 'style-src': styles };
}

/** What in a page would make the browser request something of the program before the gate has decided. */
export function earlyRequests(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<script\b[^>]*\bsrc\s*=\s*"([^"]*)"[^>]*>/gi)) out.push(`script ${m[1]}`);
  for (const m of html.matchAll(/<link\b[^>]*\brel\s*=\s*"(modulepreload|preload|stylesheet)"[^>]*>/gi)) out.push(m[0]);
  return out;
}

const samePath = (a: string | null | undefined, b: string): boolean => !!a && path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();

export function gatePlugin(repoRoot: string): Plugin[] {
  let building = false;
  let base = '/';
  let gate: Promise<string> | null = null;
  let mainId: string | null = null;
  const page = (): string => fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
  return [
    {
      name: 'fto-gate',
      configResolved(config) {
        building = config.command === 'build';
        base = config.base;
      },
      buildStart() {
        if (!building) return;
        const html = page();
        if (!GATE_SCRIPT.test(html)) return;
        const main = mainOf(html);
        if (!main) this.error('gatePlugin: index.html has the gate script but no <meta name="fto-main" content="...">');
        mainId = path.join(repoRoot, main);
        if (!fs.existsSync(mainId)) this.error(`gatePlugin: the program ${main} named by index.html does not exist`);
        // The program is an entry of its own: nothing in the page names it until the gate has passed.
        this.emitFile({ type: 'chunk', id: mainId, name: 'main' });
        gate = bundleGate(repoRoot);
      },
      transformIndexHtml: {
        order: 'pre',
        async handler(html) {
          if (!building || !gate || !GATE_SCRIPT.test(html)) return html;
          return inlineGate(html, await gate);
        },
      },
    },
    {
      name: 'fto-gate:page',
      enforce: 'post',
      generateBundle(_options, bundle) {
        if (!building || !mainId) return;
        const main = Object.values(bundle).find((o) => o.type === 'chunk' && o.isEntry && samePath(o.facadeModuleId, mainId!));
        if (!main || main.type !== 'chunk') this.error('gatePlugin: the build has no entry chunk for the program');
        for (const file of Object.values(bundle)) {
          if (file.type !== 'asset' || !file.fileName.endsWith('.html')) continue;
          const html = typeof file.source === 'string' ? file.source : Buffer.from(file.source).toString('utf8');
          if (!/<script data-fto-gate>/.test(html)) continue;
          const css = (main as { viteMetadata?: { importedCss?: Set<string> } }).viteMetadata?.importedCss;
          if (css && css.size > 0) this.error(`gatePlugin: the program imports CSS (${[...css].join(', ')}): the gate loads a script only; inline the styles or teach src/gate to add the sheet after a pass`);
          const out = setMain(html, base + main.fileName);
          const early = earlyRequests(out);
          if (early.length > 0) this.error(`gatePlugin: the built page would request the program before the gate has decided: ${early.join('; ')}`);
          file.source = out;
          this.emitFile({ type: 'asset', fileName: GATE_CSP_FILE, source: JSON.stringify({ page: file.fileName, ...gateCsp(out) }, null, 2) });
        }
      },
    },
  ];
}
