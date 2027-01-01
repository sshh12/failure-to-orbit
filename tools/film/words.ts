/**
 * The words on the picture, drawn as images by the browser with the game's own type: captions, chapter names, the signs for what
 * was cut or sped up, and the cards. Each image knows how tall its smallest letters are, so that the check can say whether
 * they can be read on a phone.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';
import type { Words } from './script';

export interface Drawn {
  file: string;
  /** Its corner and size on the picture, pixels. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** The height of its smallest letter that has to be read, pixels: of an x, or of a capital where all are capitals. */
  letter: number;
}

export const WIDTH = 1920;
export const HEIGHT = 1080;
/** What a television or a player's bar may cover. */
const EDGE = 64;
/** The most lines a caption may take: more would hide the picture. */
const LINES = 2;

const FONTS = path.resolve(import.meta.dirname, '..', '..', 'public', 'assets', 'ui', 'fonts');
const face = (family: string, weight: number, file: string): string => `@font-face{font-family:${family};font-weight:${weight};src:url(data:font/woff2;base64,${fs.readFileSync(path.join(FONTS, file)).toString('base64')})}`;

const STYLE = `
body{margin:0;background:transparent;color:#fff;font:500 56px/1.22 Barlow}
.box{position:absolute;left:0;top:0;box-sizing:border-box;background:rgba(7,10,15,.8);border-radius:6px}
.caption{max-width:1640px;width:max-content;padding:20px 38px 24px;text-align:center;text-wrap:balance}
/* (Between the panels that a page with instruments has at its left and right.) */
.caption.top{max-width:1330px}
.chapter{width:max-content;padding:14px 34px 16px 0;display:flex;align-items:center;gap:26px;font:600 58px/1.1 Condensed;border-left:8px solid #ffb547}
.chapter b{color:#ffb547;padding-left:26px;font-weight:600}
.sign{width:max-content;padding:14px 28px 16px;display:flex;align-items:center;gap:22px;font:600 46px/1.1 Condensed;color:#10141a;background:rgba(255,181,71,.96)}
.sign div div+div{font:500 44px/1.15 Condensed}
.sign i{width:0;height:0;border:20px solid transparent;border-left:28px solid #10141a;border-right:0;margin-right:-14px}
.sign i+i{margin-right:4px}
.card{width:${WIDTH}px;height:${HEIGHT}px;background:#070a0f;border-radius:0;display:flex;flex-direction:column;justify-content:center;align-items:center;gap:30px;text-align:center;padding:0 160px;text-wrap:balance}
.card div{font:500 56px/1.25 Barlow;color:#c9d2dc}
.card div:first-child{font:600 128px/1.05 Condensed;color:#fff;letter-spacing:.01em}
`;

const escaped = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

function markup(w: Words): string {
  const lines = w.text.split('\n').map(escaped);
  if (w.kind === 'caption') return `<div class="box caption ${w.place}"><span>${lines.join('<br>')}</span></div>`;
  if (w.kind === 'chapter') return `<div class="box chapter"><b>${lines[0]}</b><span>${lines.slice(1).join(' ')}</span></div>`;
  const body = lines.map((l) => `<div>${l}</div>`).join('');
  return w.kind === 'sign' ? `<div class="box sign">${w.fast ? '<i></i><i></i>' : ''}<div>${body}</div></div>` : `<div class="box card">${body}</div>`;
}

/** Where nothing of the game's own panels stands, on a page that plays as on one that only watches; the captions have to choose, by `place`. */
function placeOf(w: Words, width: number, height: number): { x: number; y: number } {
  const middle = Math.round((WIDTH - width) / 2);
  switch (w.place) {
    case 'bottom': return { x: middle, y: HEIGHT - EDGE - height };
    case 'top': return { x: middle, y: 176 };
    case 'left': return { x: EDGE, y: 300 };
    case 'right': return { x: WIDTH - EDGE - width, y: 430 };
    case 'right2': return { x: WIDTH - EDGE - width, y: 430 + 136 };
    case 'all': return { x: 0, y: 0 };
  }
}

/** Draws what is not in `dir` yet; the same words are drawn once. */
export async function drawWords(all: readonly Words[], dir: string): Promise<Map<Words, Drawn>> {
  fs.mkdirSync(dir, { recursive: true });
  const style = `${face('Barlow', 500, 'barlow-500.woff2')}${face('Condensed', 500, 'barlowcondensed-500.woff2')}${face('Condensed', 600, 'barlowcondensed-600.woff2')}${STYLE}`;
  const key = (w: Words): string => createHash('sha256').update(JSON.stringify([w.kind, w.text, w.fast ?? false, style])).digest('hex').slice(0, 16);
  const missing = new Map(all.map((w) => [key(w), w]));
  for (const k of missing.keys()) if (fs.existsSync(path.join(dir, `${k}.json`))) missing.delete(k);
  if (missing.size > 0) {
    const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-gpu'] });
    try {
      const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1 });
      for (const [k, w] of missing) {
        await page.setContent(`<meta charset="utf-8"><style>${style}</style>${markup(w)}`);
        await page.evaluate('document.fonts.ready');
        // (As text: what a bundler adds to a function is not there in the page.)
        const box = (await page.evaluate(`(() => {
          const box = document.querySelector('.box'), r = box.getBoundingClientRect(), pen = document.createElement('canvas').getContext('2d');
          let letter = Infinity;
          const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
          for (let n = walk.nextNode(); n; n = walk.nextNode()) {
            const text = n.nodeValue.trim();
            if (text === '') continue;
            const s = getComputedStyle(n.parentElement);
            pen.font = s.fontWeight + ' ' + s.fontSize + ' ' + s.fontFamily;
            letter = Math.min(letter, pen.measureText(/[a-z]/.test(text) ? 'x' : 'H').actualBoundingBoxAscent);
          }
          const span = document.querySelector('.caption span');
          const lines = span ? Math.round(span.getBoundingClientRect().height / parseFloat(getComputedStyle(span).lineHeight)) : 1;
          return { width: Math.ceil(r.width), height: Math.ceil(r.height), letter, lines, over: box.scrollWidth > box.clientWidth + 1 || r.width > ${WIDTH} || r.height > ${HEIGHT} };
        })()`)) as { width: number; height: number; letter: number; lines: number; over: boolean };
        if (box.lines > LINES || box.over || (w.kind !== 'card' && box.width > WIDTH - 2 * EDGE)) throw new Error(`"${w.text}" is too long for the picture: ${LINES} lines at most`);
        // (Even: the colours of the film have half the picture's resolution.)
        const size = { width: box.width + (box.width % 2), height: box.height + (box.height % 2) };
        await page.screenshot({ path: path.join(dir, `${k}.png`), omitBackground: true, clip: { x: 0, y: 0, ...size } });
        fs.writeFileSync(path.join(dir, `${k}.json`), JSON.stringify({ ...size, letter: box.letter }));
      }
    } finally {
      await browser.close();
    }
  }
  return new Map(all.map((w) => {
    const k = key(w);
    const box = JSON.parse(fs.readFileSync(path.join(dir, `${k}.json`), 'utf8')) as { width: number; height: number; letter: number };
    const { x, y } = placeOf(w, box.width, box.height);
    return [w, { file: `${k}.png`, x: x - (x % 2), y: y - (y % 2), ...box }];
  }));
}
