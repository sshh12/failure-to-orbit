/**
 * tools/server/gatePlugin.ts (review findings 1, 2 and 15): the gate compiled into one small classic script
 * that an old browser can read, put into the page through a function replacement, and the BUILT page (made in
 * memory, nothing written): the gate inline, the menu and the first type faces asked for by the page itself and nothing
 * else before the gate has decided, and the hashes a
 * Content-Security-Policy must allow.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import { GATE_CSS } from '@/gate/page';
import { earlyRequests } from '../../../tools/server/earlyRequests';
import { bundleGate, GATE_CSP_FILE, gateCsp, inlineGate, mainOf, setMain } from '../../../tools/server/gatePlugin';
import { buildClientInMemory, earlyOf, type BuiltClient } from '../../browser/gate/builtPage';

const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
const indexHtml = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
const sha256 = (text: string): string => `sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}`;

describe('the page as written', () => {
  it('holds no code: the gate is a module script with a src, the program a meta element', () => {
    expect(indexHtml).toMatch(/<script type="module" src="\/src\/gate\/boot\.ts" data-fto-gate><\/script>/);
    expect(mainOf(indexHtml)).toBe('/src/app/main.ts');
    // No other script element, and none that names the program.
    expect(indexHtml.match(/<script\b/g)).toHaveLength(1);
    expect(indexHtml).not.toMatch(/<script[^>]*src="\/src\/app/);
  });
  it('says what the game needs where no script runs: a line the boot screen reveals by CSS, and a noscript line', () => {
    expect(indexHtml).toMatch(/#boot-splash > p,[\s\S]*animation: boot-help [\d.]+s 12s forwards/);
    expect(indexHtml).toMatch(/<p>Still loading\. If nothing happens, <a href="">reload the page<\/a>/);
    expect(indexHtml).toMatch(/<noscript><p>The game needs JavaScript and WebGPU/);
  });
});

describe('the gate bundle', () => {
  let code = '';
  beforeAll(async () => {
    code = await bundleGate(repoRoot);
  });
  it('is one small classic script that names nothing of the program', () => {
    expect(code.length).toBeLessThan(24 * 1024);
    expect(zlib.gzipSync(code).length).toBeLessThan(9 * 1024);
    expect(code).not.toMatch(/src\/app|\bimport\s*\(|\bimport\s*\{|\bexport\s/);
    // It parses as a classic script (a module would fail on nothing here, a classic script fails on import/export).
    expect(() => new vm.Script(code)).not.toThrow();
  });
  it('is compiled for old browsers: no optional chaining, no nullish coalescing, no bare catch', () => {
    expect(code).not.toMatch(/\?\.[A-Za-z_$([]/);
    expect(code).not.toContain('??');
    expect(code).not.toMatch(/catch\s*\{/);
    expect(code).toMatch(/async /);
  });
  it('holds the style it injects, byte for byte (the hash of gate-csp.json is of this text)', () => {
    expect(code).toContain('#fto-gate{position:fixed');
    expect(GATE_CSS).toContain('#fto-gate{position:fixed');
  });
});

describe('inlineGate', () => {
  it('puts the code in place of the gate script element', () => {
    const out = inlineGate(indexHtml, '(function(){window.x=1})();');
    expect(out).toContain('<script data-fto-gate>(function(){window.x=1})();</script>');
    expect(out).not.toContain('/src/gate/boot.ts');
    expect(earlyRequests(out)).toEqual([]);
  });
  it("leaves `$'`, `$&` and `$1` in the code alone (the reviewer's probe: its bytes went from 44 to 876 through a replacement string)", () => {
    const probe = "var a='costs $'+1;var b=\"x$&y\";var c=/^\\d+$/;";
    const out = inlineGate(indexHtml, probe);
    const inlined = /<script data-fto-gate>([\s\S]*?)<\/script>/.exec(out)![1]!;
    expect(inlined).toBe(probe);
    expect(out.length).toBe(indexHtml.length - '<script type="module" src="/src/gate/boot.ts" data-fto-gate></script>'.length + '<script data-fto-gate></script>'.length + probe.length);
  });
  it('escapes what would end the script element, and leaves other pages alone', () => {
    const out = inlineGate(indexHtml, 'var s="</script><!--";');
    // In a string the "<" is written as its escape: the value is the same and the text holds no sequence the
    // HTML parser reacts to (gateInline.test.ts has every other place; the textual "<\/script" was right only here).
    expect(out).toContain('var s="\\x3c/script>\\x3c!--";');
    const lab = '<html><head></head><body><script type="module" src="./main.ts"></script></body></html>';
    expect(inlineGate(lab, 'x')).toBe(lab);
  });
  it('setMain rewrites the meta element only, and gateCsp hashes what is inline', () => {
    const out = setMain(inlineGate(indexHtml, 'var g=1;'), '/assets/main-$&.js');
    expect(mainOf(out)).toBe('/assets/main-$&amp;.js');
    const csp = gateCsp(out);
    expect(csp['script-src']).toEqual([sha256('var g=1;')]);
    expect(csp['style-src']).toHaveLength(2);
    expect(csp['style-src'][1]).toBe(sha256(GATE_CSS));
    expect(earlyRequests('<script type="module" crossorigin src="/assets/main-1.js"></script><link rel="modulepreload" href="/a.js">')).toHaveLength(2);
  });
});

describe('the built page (an in-memory production build; nothing is written)', () => {
  let built: BuiltClient;
  beforeAll(async () => {
    built = await buildClientInMemory(repoRoot);
  }, 240_000);
  it('carries the gate inline, and asks by itself for the menu and the first type faces only', () => {
    const scripts = [...built.html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0]![1]).toBe(' data-fto-gate');
    expect(scripts[0]![2]!.length).toBeGreaterThan(4000);
    const early = earlyOf(built.html);
    expect(earlyRequests(built.html, new Set(early))).toEqual([]);
    const sources = early.map((url) => built.files.get(url.slice(1))?.chunk?.facadeModuleId?.replace(/\\/g, '/') ?? url);
    for (const wanted of ['/src/app/start/menuEntry.ts', '/src/app/start/linkEntry.ts', '/assets/menu-facts-', '/assets/ui/fonts/']) expect(sources.some((s) => s.includes(wanted)), wanted).toBe(true);
    // Neither the game nor what it draws with: a visitor whom the gate turns away does not fetch them.
    for (const heavy of [/\/app\/boot\.ts/, /\/litePicture\.ts/, /\/fullPicture\.ts/, /\/defs-[^/]+\.json/]) expect(sources.filter((s) => heavy.test(s))).toEqual([]);
    expect(Buffer.byteLength(built.html)).toBeLessThan(32 * 1024);
    console.log(`[gate build] ${built.seconds.toFixed(1)} s; index.html ${Buffer.byteLength(built.html)} B (gzip ${zlib.gzipSync(built.html).length}), the inline gate ${scripts[0]![2]!.length} B (gzip ${zlib.gzipSync(scripts[0]![2]!).length})`);
  });
  it('names the program in the meta element: an entry chunk, and no script of the page', () => {
    const main = mainOf(built.html)!;
    expect(main).toMatch(/^\/assets\/main-[\w-]+\.js$/);
    const file = built.files.get(main.slice(1));
    expect(file?.chunk?.isEntry).toBe(true);
    expect(file!.chunk!.facadeModuleId!.replace(/\\/g, '/')).toMatch(/src\/app\/main\.ts$/);
    // The gate is no chunk of the build: its code is in the page and nowhere else.
    const chunks = [...built.files.entries()].filter(([, f]) => f.chunk !== null);
    expect(chunks.filter(([, f]) => (f.chunk!.facadeModuleId ?? '').replace(/\\/g, '/').includes('/src/gate/'))).toEqual([]);
    expect(String(file!.body)).not.toContain('fto-gate-style');
    console.log(`[gate build] the program ${main}: ${Buffer.byteLength(String(file!.body))} B; ${chunks.length} chunk(s) in the build`);
  });
  it('emits the hashes a Content-Security-Policy must allow, and they are the hashes of the page', () => {
    const csp = JSON.parse(String(built.files.get(GATE_CSP_FILE)!.body)) as { page: string; 'script-src': string[]; 'style-src': string[] };
    expect(csp.page).toBe('index.html');
    const script = /<script data-fto-gate>([\s\S]*?)<\/script>/.exec(built.html)![1]!;
    const style = /<style>([\s\S]*?)<\/style>/.exec(built.html)![1]!;
    expect(csp['script-src']).toEqual([sha256(script)]);
    expect(csp['style-src']).toEqual([sha256(style), sha256(GATE_CSS)]);
    // The style the gate injects is in the inline script exactly as hashed.
    for (const line of GATE_CSS.split('\n').filter((l) => l.length > 0)) expect(script).toContain(line);
  });
});
