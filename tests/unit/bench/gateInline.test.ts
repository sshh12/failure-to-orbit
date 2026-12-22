/**
 * The inlined gate's text is right for ANY code, and the policy's hashes are of the bytes the browser hashes
 * (review 2, finding 9a and 9b). Hostile sources are inlined with `inlineGate`, the page is PARSED by the
 * HTML tokenizer's rules for script content (the script data states of the HTML standard, 13.2.5.4 to
 * 13.2.5.31, written out below), and the text the parser hands the script engine is run: it must be the whole
 * script, and mean what the source means.
 */
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { gateCsp, inlineGate, scriptText } from '../../../tools/server/gatePlugin';

const PAGE = '<!doctype html><html><head><meta name="fto-main" content="/src/app/main.ts"></head><body><div id="boot-splash"></div>\n<script type="module" src="/src/gate/boot.ts" data-fto-gate></script>\n<p id="after">after</p></body></html>';

/**
 * The text of the first script element of a page and what follows its end tag, as the HTML tokenizer finds
 * them: script data, the escaped states after "<!--", the double-escaped states after "<script" inside them
 * (where "</script" does NOT end the element), and the end tag "</script" followed by white space, "/" or ">".
 */
function parseScript(html: string): { text: string; rest: string } | null {
  const open = /<script\b[^>]*>/i.exec(html);
  if (!open) return null;
  const start = open.index + open[0].length;
  const delimiter = (c: string | undefined): boolean => c === undefined || c === '>' || c === '/' || /[\t\n\f\r ]/.test(c);
  const word = (i: number): boolean => html.slice(i, i + 6).toLowerCase() === 'script' && delimiter(html[i + 6]);
  let state: 'data' | 'escaped' | 'double' = 'data';
  let i = start;
  while (i < html.length) {
    if (state === 'data') {
      if (html.startsWith('<!--', i)) {
        // "<!--" then dashes: "<!-->" and "<!--->" leave the escaped state at once.
        state = 'escaped';
        i += 4;
        if (html[i] === '>') state = 'data';
        else if (html.startsWith('->', i)) {
          state = 'data';
          i += 1;
        }
        continue;
      }
      if (html[i] === '<' && html[i + 1] === '/' && word(i + 2)) return end(html, start, i);
      i++;
    } else if (state === 'escaped') {
      if (html.startsWith('-->', i)) {
        state = 'data';
        i += 3;
        continue;
      }
      if (html[i] === '<' && html[i + 1] === '/' && word(i + 2)) return end(html, start, i);
      if (html[i] === '<' && word(i + 1)) {
        state = 'double';
        i += 7;
        continue;
      }
      i++;
    } else {
      if (html.startsWith('-->', i)) {
        state = 'data';
        i += 3;
        continue;
      }
      if (html[i] === '<' && html[i + 1] === '/' && word(i + 2)) {
        state = 'escaped';
        i += 8;
        continue;
      }
      i++;
    }
  }
  // The element never ended: the rest of the page is script.
  return { text: html.slice(start), rest: '' };
}
function end(html: string, start: number, at: number): { text: string; rest: string } {
  const close = html.indexOf('>', at);
  return { text: html.slice(start, at), rest: html.slice(close + 1) };
}

/** Run a script's text as the browser runs a classic script, and give what it left in `__ok`. */
const run = (text: string): unknown => {
  const sandbox: { __ok?: unknown } = {};
  vm.runInNewContext(text, sandbox);
  return sandbox.__ok;
};

/**
 * Hostile sources: the code, and what it leaves in `__ok` when it is run as a classic script as it is written
 * (the meaning the inlined text must keep; the values are stated here and checked against the engine below).
 */
const HOSTILE: [string, string, unknown][] = [
  // The reviewer's three, which came out as syntax errors:
  ['a unicode regular expression with <!--', "var r=/<!--/u;__ok=r.test('a<!--b')+':'+'x<!--y'.replace(r,'#')", 'true:x#y'],
  // In a classic script "<!--" begins a comment to the end of the line: this is "__ok=a", then a second line.
  ['an HTML-like comment after an expression', 'var a=5,b=3;__ok=a<!--b\n__ok=[__ok,b]', [5, 3]],
  ['a comparison with a regular expression', "var x=0,s='script';__ok=x</script/.test(s)", true],
  // His fourth: the value of a string changed.
  ['a string with an end tag in another case', "__ok='</SCRIPT >'", '</SCRIPT >'],
  ['a string with the end tag', "__ok='a</script>b'", 'a</script>b'],
  ['a string that opens a comment and a script', "__ok='<!--<script>'+\"<SCRIPT\"", '<!--<script><SCRIPT'],
  ['a template literal', '__ok=`<!--${1+1}</script><script ${"x"}-->`', '<!--2</script><script x-->'],
  ['a regular expression class and an alternative', "__ok='x</script'.replace(/[<!--]|<\\/script/g,'#')", 'x#/script'],
  ['a regular expression that matches the end tag', "__ok='a</script>b<SCRIPT>'.replace(/<\\/script>|<script>/gi,'#')", 'a#b#'],
  ['a line comment', "__ok=1 // </script> <!-- <script>\n__ok=__ok+1", 2],
  ['a block comment', '/* <!-- <script> */ __ok=7 /* </script> --> */', 7],
  ['an HTML-like comment that holds the other two', '__ok=1 <!-- </script> <script>\n__ok=__ok+2', 3],
  ['a comparison with an identifier called script', 'var script=9,n=4;__ok=n<script', true],
  ['a shift and a comparison with a regular expression', "var q=1,w='script';__ok=q<<+/script/.test(w)|q</script/.test(w)", 2],
  ['a replacement pattern', "__ok='a'.replace('a','$&$&')+\"$'$1\"", "aa$'$1"],
  ['a property named by a string, and a directive', "'use <script>';var o={'</script>':4};__ok=o['</script>']", 4],
  ['every sequence at once, across lines', "var a=1,b=1;\nvar s='<!--';\nif(a<b){__ok='no'}else{__ok=s+'<script></script>'+/<script/i.test('<SCRIPT')} <!-- the end", '<!--<script></script>true'],
];

describe('finding 9a: the inlined gate is right for any code', () => {
  it.each(HOSTILE)('%s', (_name, code, expected) => {
    // What the source means, run as it is (outside a page nothing has to be escaped).
    expect(run(code)).toEqual(expected);
    const page = inlineGate(PAGE, code);
    const parsed = parseScript(page)!;
    // The parser ends the element where the gate's code ends: the rest of the page is still a page.
    expect(parsed.rest).toBe('\n<p id="after">after</p></body></html>');
    expect(parsed.text).toBe(scriptText(code));
    // None of the three sequences is left in the text, in any case.
    expect(parsed.text).not.toMatch(/<!--|<\/script|<script/i);
    // And the text the script engine is handed means what the source means.
    expect(run(parsed.text)).toEqual(expected);
  });

  it('was: the textual escapes broke the first three and changed the fourth, and the page with them', () => {
    const textual = (code: string): string => code.replace(/<\/script/gi, () => '<\\/script').replace(/<!--/g, () => '<\\!--');
    expect(() => run(textual(HOSTILE[0]![1]))).toThrow(/Invalid regular expression/);
    expect(() => run(textual(HOSTILE[1]![1]))).toThrow(/Invalid or unexpected token/);
    expect(() => run(textual(HOSTILE[2]![1]))).toThrow(/Invalid or unexpected token|Unexpected/);
    // The value was not kept: the replacement wrote "</script" for "</SCRIPT".
    expect(run(textual(HOSTILE[3]![1]))).toBe('</script >');
    // And "<script" was not escaped at all: after a "<!--" in a string it took the rest of the page into the script.
    const page = PAGE.replace(/<script\b[^>]*data-fto-gate[^>]*><\/script>/, () => `<script data-fto-gate>${"__ok='<!--'+'<script>'"}</script>`);
    expect(parseScript(page)!.rest).toBe('');
    expect(parseScript(inlineGate(PAGE, "__ok='<!--'+'<script>'"))!.rest).toContain('<p id="after">');
  });

  it('code without any of the sequences is not touched, and is not parsed', () => {
    const code = "var a=1<2,b='<p>',c=/<b>/;__ok=a";
    expect(scriptText(code)).toBe(code);
    expect(inlineGate(PAGE, code)).toContain(`<script data-fto-gate>${code}</script>`);
    expect(scriptText('this is not javascript at all')).toBe('this is not javascript at all');
    // A page without the marked script is left as it is.
    expect(inlineGate('<html></html>', 'x<!--y')).toBe('<html></html>');
  });

  it('what cannot be rewritten fails the build with the place: a tagged template, a named group called script, code that does not parse', () => {
    expect(() => scriptText('var t=String.raw`<!--`;')).toThrow(/tagged template .*line 1, column 18/);
    expect(() => scriptText("var m=/(?<script>a)/.exec('a');")).toThrow(/names a group "script\.\.\."/);
    expect(() => scriptText('var m=/(?<s>a)\\k<script>/;')).toThrow(/names a group/);
    expect(() => scriptText("var a='</script>'; var = ;")).toThrow(/does not parse/);
    // The expressions inside a tagged template are code like any other, and an untagged template's own text is rewritten.
    expect(run(scriptText('function tag(s,v){return s.raw.join("|")+v}\n__ok=tag`a${"<!--"}b`+`</script>`'))).toBe('a|b<!--</script>');
    // A regular expression matches as before; its source text shows the escape (the one thing that is not the same).
    expect(run(scriptText('__ok=/<script/.source'))).toBe('\\x3cscript');
  });
});

describe('finding 9b: the hashes are of the bytes the browser hashes', () => {
  const sha256 = (text: string): string => `sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}`;
  const lf = '<html><head><style>\n  body { margin: 0 }\n  p { color: red }\n</style></head><body><script data-fto-gate>var a=1;\nvar b=2;\n</script></body></html>';
  it('a page with CRLF line ends, and one with lone CRs, give the hashes of the page with LF: what the HTML parser leaves in the element', () => {
    const want = gateCsp(lf);
    expect(want['script-src']).toEqual([sha256('var a=1;\nvar b=2;\n')]);
    expect(want['style-src'][0]).toBe(sha256('\n  body { margin: 0 }\n  p { color: red }\n'));
    // WAS: the hash of the text with its CRs, which no browser computes (it normalises the input stream first).
    expect(gateCsp(lf.replace(/\n/g, '\r\n'))).toEqual(want);
    expect(gateCsp(lf.replace(/\n/g, '\r'))).toEqual(want);
    expect(sha256('var a=1;\r\nvar b=2;\r\n')).not.toBe(want['script-src'][0]);
    // The text the parser finds is what is hashed, also for an escaped script.
    const page = inlineGate(PAGE, HOSTILE[13]![1]).replace(/\n/g, '\r\n');
    expect(gateCsp(page)['script-src']).toEqual([sha256(parseScript(page.replace(/\r\n/g, '\n'))!.text)]);
  });
});
