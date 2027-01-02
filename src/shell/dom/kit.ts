/**
 * The menu's DOM kit (frontend-ux 4.3-4.11, "Dawn Line"): tokens and styles, the frame (a top bar, a left rail
 * and a bottom bar on ONE constant dark plate, the rest of the picture left free for the screen's hero), cards,
 * list rows, buttons, key caps, the scroll cue; spatial focus navigation shared by keyboard and mouse; and the
 * plates' rectangles for the render core's scrim step.
 *
 * Rules kept here.
 *  - Palette and type are the brief's (frontend-ux 4.3, 4.5): warm white ink, ONE accent (terminator amber) for
 *    focus, selection and the primary action; the warning colour is for stale and lost only, never for waiting.
 *    The type scale is the table of 4.3 with its pixel floors: body 1.5u and never under 14 px, labels never
 *    under 12 px, key caps never under 11 px.
 *  - The unit `u` is the HUD's (`min(1vh, 0.5625vw)`) times the UI scale. The frame is anchored to the VIEWPORT'S
 *    edges, not to a centred 16:9 box: on an ultrawide display the rail keeps its width and the hero gets the room.
 *  - The plate has one value everywhere (`--plate`, 97 % opaque, as the HUD's plates are): the limb at full
 *    white or a cloud deck behind it moves it by a level or two, never to grey (the gallery spec measures it on
 *    every screen). The scrim step under it only softens what shows through (wide blur, strong dim).
 *  - "Disabled" is a treatment (a dashed edge, no hover, a reason in words), never unreadable text: every text
 *    that carries information keeps the ink's contrast.
 *  - Nothing is clipped: content that does not fit scrolls inside `scrollBox`, which shows a thin bar and a
 *    "more" cue while there is more below.
 *  - Only `transform` and `opacity` animate; no CSS backdrop-filter, filter blur or blend mode over the canvas.
 */
import { byHand, HANDS_CSS } from './hands';

/** Families of the shipped OFL type (public/assets/ui/fonts, credits.json): display, labels and body; codes in the system's mono face. */
export const SHELL_FONTS = {
  display: "'Barlow Condensed', Bahnschrift, 'Segoe UI', system-ui, sans-serif",
  label: "'Barlow Semi Condensed', Bahnschrift, 'Segoe UI', system-ui, sans-serif",
  body: "Barlow, Bahnschrift, 'Segoe UI', system-ui, sans-serif",
  mono: "ui-monospace, 'Cascadia Mono', Consolas, 'Lucida Console', monospace",
} as const;

/**
 * The Dawn Line palette (frontend-ux 4.5), with ONE token moved (lead decision after review 2): the document's
 * warning, #F2C14E, stood nine degrees of hue from the accent, #E8A14A, and a stale note, a section label and
 * the focus ring read as one colour. The WARNING is a safety yellow-green now (about thirty degrees from the
 * accent, on the far side of it from the alert's red; 14:1 on the plate), and it never stands alone: warning
 * text, a warning plate's label and a warning card's title carry a small triangle, and the link's dot is a
 * triangle while it is stale and a square while it is down (shape first, colour second).
 */
export const SHELL_COLORS = {
  ink: '#ECE6DA',
  ink2: 'rgba(236, 230, 218, 0.7)',
  accent: '#E8A14A',
  data: '#7FB2E5',
  warn: '#DDE84F',
  alert: '#E5484D',
  ok: '#4CC38A',
} as const;

/** The font files and their faces. */
export const SHELL_FONT_FILES: readonly { family: string; weight: number; file: string }[] = [
  { family: 'Barlow', weight: 400, file: 'barlow-400.woff2' },
  { family: 'Barlow', weight: 500, file: 'barlow-500.woff2' },
  { family: 'Barlow Condensed', weight: 500, file: 'barlowcondensed-500.woff2' },
  { family: 'Barlow Condensed', weight: 600, file: 'barlowcondensed-600.woff2' },
  { family: 'Barlow Condensed', weight: 700, file: 'barlowcondensed-700.woff2' },
  { family: 'Barlow Semi Condensed', weight: 500, file: 'barlowsemicondensed-500.woff2' },
  { family: 'Barlow Semi Condensed', weight: 600, file: 'barlowsemicondensed-600.woff2' },
];

/** Register the shipped faces with the document, each when it is loaded (a failure is reported, the fallback stack reads on). */
export function loadShellFonts(baseUrl: string, onError: (message: string) => void): { /** Those of the game's name, which a built page asks for with itself (src/app/start/early.json). */ name: Promise<void>; all: Promise<void> } {
  const load = async (f: (typeof SHELL_FONT_FILES)[number]): Promise<void> => {
    const face = new FontFace(f.family, `url(${baseUrl}${f.file}) format('woff2')`, { weight: String(f.weight), style: 'normal', display: 'block' });
    try {
      document.fonts.add(await face.load());
    } catch (err) {
      onError(`font ${f.file} did not load: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const faces = SHELL_FONT_FILES.map((f) => ({ ofName: f.family === 'Barlow Condensed' && f.weight !== 600, loaded: load(f) }));
  const settled = (of: typeof faces): Promise<void> => Promise.all(of.map((f) => f.loaded)).then(() => undefined);
  return { name: settled(faces.filter((f) => f.ofName)), all: settled(faces) };
}

const STYLE_ID = 'shell-styles';

/** The menu's styles, installed once per document. */
export function installShellStyles(doc: Document = document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = SHELL_CSS + HANDS_CSS;
  doc.head.appendChild(style);
}

const C = SHELL_COLORS;
const F = SHELL_FONTS;

const SHELL_CSS = `
.sh-root {
  --u: calc(min(1vh, 0.5625vw) * var(--sh-scale, 1));
  --ink: ${C.ink}; --ink-2: ${C.ink2};
  --accent: ${C.accent}; --data: ${C.data}; --ok: ${C.ok}; --warn: ${C.warn}; --alert: ${C.alert}; --alert-ink: #F4979A;
  --plate: rgba(8, 10, 14, 0.97); --raise: rgba(236, 230, 218, 0.055); --raise-2: rgba(236, 230, 218, 0.11);
  --line: rgba(236, 230, 218, 0.16); --line-2: rgba(236, 230, 218, 0.34);
  --rail: max(calc(64 * var(--u)), 470px); --bar-top: max(calc(7 * var(--u)), 52px); --bar-bottom: max(calc(5.4 * var(--u)), 44px);
  --pad-x: max(calc(4.2 * var(--u)), 28px);
  --t-fast: 120ms; --t-base: 220ms; --t-exit: 160ms; --t-screen: 420ms;
  --ease: cubic-bezier(0.2, 0, 0, 1); --ease-exit: cubic-bezier(0.4, 0, 1, 1);
  --f-body: max(14px, calc(1.5 * var(--u))); --f-label: max(12px, calc(1.25 * var(--u))); --f-card: max(20px, calc(2.6 * var(--u)));
  --f-row: max(17px, calc(2.05 * var(--u))); --f-num: max(18px, calc(2.2 * var(--u))); --f-key: max(11px, calc(1.15 * var(--u)));
  position: fixed; inset: 0; pointer-events: none; color: var(--ink); overflow: hidden;
  font-family: ${F.body}; font-size: var(--f-body); line-height: 1.38;
  -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility; user-select: none; z-index: 20;
}
.sh-root[data-motion="reduced"] { --t-fast: 0ms; --t-base: 160ms; --t-exit: 120ms; --t-screen: 200ms; }
/* The next screens rastered ahead while the title stands (shell-menu-12, shell.ts warmAhead). Drawn at an opacity of
   0.001: a layer Chrome draws is a layer it rasters (at 0, will-change or not, it rasters none of it: the trace of
   tests/browser/menu/warmAhead.spec.ts), and 0.001 of any colour over any colour moves a channel by at most 0.255
   of a level, which the 8-bit frame rounds away. */
.sh-root.sh-warm { opacity: 0.001; will-change: opacity; contain: strict; z-index: 19; }
.sh-root.sh-warm, .sh-root.sh-warm * { pointer-events: none !important; }
.sh-root[hidden] { display: none; }
/* The hidden attribute hides, whatever display a class gives the element. */
.sh-root [hidden] { display: none !important; }
.sh-root *, .sh-root *::before, .sh-root *::after { box-sizing: border-box; }
:where(.sh-root button) { font: inherit; color: inherit; background: none; border: 0; padding: 0; margin: 0; text-align: left; cursor: pointer; pointer-events: auto; outline: none; }
.sh-root :focus { outline: none; }
/* A player's string is isolated from the line it sits in, and a word of it with no break in it (a name of 32 letters) breaks where the box ends instead of pushing out of it (review 2, N13). */
.sh-root bdi, .sh-name { unicode-bidi: isolate; overflow-wrap: anywhere; }
.sh-key.sh-key-off { display: none; }
.sh-clip { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sh-nb { white-space: nowrap; }

/* ---- the frame: one plate ---- */
.sh-topbar, .sh-rail, .sh-bottombar { position: absolute; background: var(--plate); pointer-events: auto; }
.sh-topbar { left: 0; right: 0; top: 0; height: var(--bar-top); display: flex; align-items: center; gap: calc(2.4 * var(--u)); padding: 0 var(--pad-x); border-bottom: 1px solid var(--line); }
.sh-bottombar { left: 0; right: 0; bottom: 0; height: var(--bar-bottom); display: flex; align-items: center; gap: calc(2 * var(--u)); padding: 0 var(--pad-x); border-top: 1px solid var(--line); }
.sh-rail { left: 0; top: var(--bar-top); bottom: var(--bar-bottom); width: var(--rail); display: flex; flex-direction: column; border-right: 1px solid var(--line); padding: calc(3 * var(--u)) 0 0; }
.sh-rail-body { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.sh-rail-foot { flex: 0 0 auto; padding: calc(1.4 * var(--u)) var(--pad-x) calc(1.8 * var(--u)); display: flex; flex-direction: column; gap: calc(1 * var(--u)); }
.sh-rail-foot:empty { display: none; }
.sh-stage { position: absolute; left: var(--rail); right: 0; top: var(--bar-top); bottom: var(--bar-bottom); pointer-events: none; }
.sh-root[data-chrome="title"] .sh-topbar, .sh-root[data-chrome="title"] .sh-rail, .sh-root[data-chrome="title"] .sh-bottombar,
.sh-root[data-chrome="transit"] .sh-topbar, .sh-root[data-chrome="transit"] .sh-rail { display: none; }
.sh-root[data-chrome="title"] .sh-stage, .sh-root[data-chrome="transit"] .sh-stage { left: 0; top: 0; bottom: 0; }
.sh-root[data-chrome="transit"] .sh-stage { bottom: var(--bar-bottom); }
/* Title and transit have no plate behind their free text: a plain gradient keeps it legible (no blur, no blend). */
.sh-shade { position: absolute; inset: 0; display: none; pointer-events: none; }
.sh-root[data-chrome="title"] .sh-shade { display: block; background:
  linear-gradient(90deg, rgba(4, 6, 9, 0.82) 0%, rgba(4, 6, 9, 0.55) 26%, rgba(4, 6, 9, 0) 52%),
  linear-gradient(180deg, rgba(4, 6, 9, 0.7) 0%, rgba(4, 6, 9, 0) 20%),
  linear-gradient(0deg, rgba(4, 6, 9, 0.6) 0%, rgba(4, 6, 9, 0.3) 10%, rgba(4, 6, 9, 0) 22%); }

/* ---- type ---- */
.sh-wordmark { font-family: ${F.display}; font-weight: 700; text-transform: uppercase; line-height: 0.86; letter-spacing: -0.01em; font-size: max(56px, calc(9 * var(--u))); }
.sh-wordmark span { display: block; }
.sh-wordmark .sh-wm-2 { font-weight: 500; font-size: 0.4em; letter-spacing: 0.34em; margin-top: calc(1.3 * var(--u)); }
.sh-title { font-family: ${F.display}; font-weight: 700; text-transform: uppercase; font-size: max(34px, calc(5.2 * var(--u))); line-height: 0.95; letter-spacing: 0.005em; margin: 0; }
.sh-titles { padding: 0 var(--pad-x) calc(1.8 * var(--u)); flex: 0 0 auto; }
.sh-titles::after { content: ''; display: block; width: calc(6 * var(--u)); height: max(2px, calc(0.25 * var(--u))); background: var(--accent); margin-top: calc(1.4 * var(--u)); }
.sh-subtitle { font-family: ${F.label}; font-weight: 500; font-size: var(--f-body); color: var(--ink-2); margin: calc(0.9 * var(--u)) 0 0; }
.sh-label { font-family: ${F.label}; font-weight: 500; font-size: var(--f-label); letter-spacing: 0.14em; text-transform: uppercase; color: var(--ink-2); }
.sh-body { font-size: var(--f-body); color: var(--ink); margin: 0; }
.sh-dim { color: var(--ink-2); }
.sh-num { font-family: ${F.display}; font-weight: 600; font-feature-settings: 'tnum' 1; }
.sh-warn { color: var(--warn); } .sh-alert { color: var(--alert-ink); } .sh-ok { color: var(--ok); } .sh-accent { color: var(--accent); } .sh-data { color: var(--data); }
.sh-key { display: inline-flex; align-items: center; justify-content: center; min-width: max(22px, calc(2.4 * var(--u))); height: max(22px, calc(2.4 * var(--u))); padding: 0 0.5em; border: 1px solid var(--line-2); border-radius: 3px; font-family: ${F.label}; font-weight: 600; font-size: var(--f-key); letter-spacing: 0.06em; text-transform: uppercase; color: var(--ink); flex: 0 0 auto; }

/* ---- top bar: tabs or steps, and who and how linked ---- */
.sh-tabs { display: flex; align-items: center; gap: calc(2.6 * var(--u)); height: 100%; }
.sh-tab { font-family: ${F.display}; font-weight: 600; font-size: max(16px, calc(1.9 * var(--u))); letter-spacing: 0.05em; text-transform: uppercase; color: var(--ink-2); position: relative; height: 100%; display: inline-flex; align-items: center; white-space: nowrap; }
.sh-root button.sh-tab { color: var(--ink-2); }
.sh-tab[aria-selected="true"], .sh-root button.sh-tab[aria-selected="true"] { color: var(--ink); }
.sh-tab[aria-selected="true"]::after { content: ''; position: absolute; left: 0; right: 0; bottom: 0; height: max(2px, calc(0.3 * var(--u))); background: var(--accent); }
.sh-root button.sh-tab.is-focus { color: var(--accent); }
.sh-step { display: inline-flex; align-items: center; gap: 0.6em; }
.sh-step i { font-style: normal; display: inline-flex; align-items: center; justify-content: center; width: 1.6em; height: 1.6em; border: 1px solid var(--line-2); border-radius: 50%; font-size: max(14px, 0.8em); letter-spacing: 0; }
.sh-step[aria-current="step"] i { border-color: var(--accent); background: var(--accent); color: #14100A; }
.sh-step-sep { color: var(--ink-2); font-family: ${F.display}; }
.sh-who { margin-left: auto; display: flex; gap: calc(2.2 * var(--u)); align-items: center; font-family: ${F.label}; font-weight: 500; font-size: var(--f-label); letter-spacing: 0.1em; text-transform: uppercase; color: var(--ink); white-space: nowrap; }
.sh-who b { font-weight: 600; max-width: 16em; }
.sh-dot { display: inline-block; width: 0.6em; height: 0.6em; border-radius: 50%; background: var(--ok); margin-right: 0.5em; vertical-align: 0.02em; }
.sh-dot.sh-stale { background: var(--warn); border-radius: 0; width: 0.72em; height: 0.64em; clip-path: polygon(50% 0, 100% 100%, 0 100%); } .sh-dot.sh-down { background: var(--alert); border-radius: 0; } .sh-dot.sh-off { background: none; border: 1px solid var(--ink-2); }

/* ---- bottom bar: where you are, and the keys ---- */
.sh-status { font-family: ${F.label}; font-weight: 500; font-size: var(--f-label); letter-spacing: 0.1em; text-transform: uppercase; color: var(--ink-2); min-width: 0; flex: 0 1 auto; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sh-prompts { margin-left: auto; display: flex; gap: calc(2.4 * var(--u)); align-items: center; flex: 0 0 auto; }
.sh-root button.sh-prompt, .sh-prompt { display: inline-flex; align-items: center; gap: 0.6em; font-family: ${F.label}; font-weight: 600; font-size: var(--f-label); letter-spacing: 0.12em; text-transform: uppercase; color: var(--ink); white-space: nowrap; }

/* ---- scrolling: a thin bar and a cue, never a silent clip ---- */
.sh-scrollbox { position: relative; flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.sh-scroll { flex: 1 1 auto; min-height: 0; overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; padding: 2px var(--pad-x) calc(1.6 * var(--u)); display: flex; flex-direction: column; gap: calc(1.5 * var(--u)); pointer-events: auto;
  scrollbar-width: thin; scrollbar-color: var(--line-2) transparent; }
.sh-scroll > * { flex: 0 0 auto; }
.sh-more { position: absolute; left: 0; right: 0; bottom: 0; height: calc(6 * var(--u)); display: flex; align-items: flex-end; justify-content: center; padding-bottom: calc(0.5 * var(--u)); pointer-events: none; opacity: 0; transition: opacity var(--t-fast) var(--ease);
  background: linear-gradient(0deg, rgba(8, 10, 14, 0.98) 0%, rgba(8, 10, 14, 0.9) 45%, rgba(8, 10, 14, 0) 100%);
  font-family: ${F.label}; font-weight: 600; font-size: var(--f-label); letter-spacing: 0.16em; text-transform: uppercase; color: var(--accent); }
.sh-scrollbox[data-more="true"] > .sh-more { opacity: 1; }

/* ---- controls ---- */
.sh-is-control { position: relative; }
.sh-is-control.is-focus { box-shadow: inset 0 0 0 2px var(--accent); }
.sh-card { display: flex; flex-direction: column; background: var(--raise); border: 1px solid var(--line); border-radius: 2px; overflow: hidden; min-width: 0; transition: background-color var(--t-fast) var(--ease); }
.sh-root button.sh-card { display: flex; }
.sh-card.is-focus { background: var(--raise-2); }
.sh-card-img { display: block; width: 100%; aspect-ratio: 16 / 7; background-size: cover; background-position: center; border-bottom: 1px solid var(--line); }
.sh-card.sh-small .sh-card-img { aspect-ratio: 16 / 9; }
.sh-card-body { display: flex; flex-direction: column; gap: calc(0.5 * var(--u)); padding: calc(1.3 * var(--u)) calc(1.6 * var(--u)) calc(1.5 * var(--u)); min-width: 0; }
.sh-card-kicker { font-family: ${F.label}; font-weight: 600; font-size: var(--f-label); letter-spacing: 0.16em; text-transform: uppercase; color: var(--accent); }
.sh-card-title { font-family: ${F.display}; font-weight: 600; font-size: var(--f-card); letter-spacing: 0.01em; text-transform: uppercase; line-height: 1; }
.sh-card.sh-lead .sh-card-title { font-size: max(26px, calc(3.6 * var(--u))); font-weight: 700; }
.sh-card-text { font-size: var(--f-body); color: var(--ink-2); }
.sh-card[aria-disabled="true"] { border-style: dashed; cursor: default; background: none; }
.sh-card[aria-disabled="true"] .sh-card-img { opacity: 0.35; }
.sh-card[aria-disabled="true"] .sh-card-kicker { color: var(--ink-2); }
.sh-cards-2 { display: grid; grid-template-columns: 1fr 1fr; gap: calc(1.2 * var(--u)); align-items: stretch; }
/* Play on a short window: the type's floors make the rail relatively taller than the frame, so the two small cards
   give up height first (a shallower picture, then none) and the universe row under them stays in view. */
@media (max-height: 1000px) { .sh-cards-play .sh-card.sh-small .sh-card-img { aspect-ratio: 16 / 6; } }
@media (max-height: 800px) { .sh-root .sh-cards-play .sh-card.sh-small .sh-card-img { display: none; } }

.sh-list { display: flex; flex-direction: column; border: 1px solid var(--line); border-radius: 2px; }
.sh-row, .sh-root button.sh-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; column-gap: calc(1.3 * var(--u)); min-height: max(46px, calc(5.4 * var(--u))); padding: calc(0.8 * var(--u)) calc(1.5 * var(--u)); background: var(--raise); transition: background-color var(--t-fast) var(--ease); }
.sh-row + .sh-row { border-top: 1px solid var(--line); }
.sh-row.is-focus { background: var(--raise-2); }
.sh-row.is-selected::before, .sh-card.is-selected::before { content: ''; position: absolute; left: 0; top: 0; bottom: 0; width: max(3px, calc(0.35 * var(--u))); background: var(--accent); }
.sh-row-main { font-family: ${F.display}; font-weight: 600; font-size: var(--f-row); text-transform: uppercase; letter-spacing: 0.02em; line-height: 1.1; min-width: 0; }
.sh-row-sub { display: block; font-family: ${F.body}; font-weight: 400; font-size: var(--f-body); color: var(--ink-2); text-transform: none; letter-spacing: 0; margin-top: 0.12em; line-height: 1.25; }
.sh-row-right { font-family: ${F.display}; font-weight: 600; font-feature-settings: 'tnum' 1; font-size: var(--f-row); text-align: right; white-space: nowrap; line-height: 1.1; }
.sh-row-right small { display: block; font-family: ${F.label}; font-weight: 500; font-size: var(--f-label); letter-spacing: 0.1em; text-transform: uppercase; color: var(--ink-2); margin-top: 0.2em; }
.sh-row[aria-disabled="true"] { background: none; cursor: default; }
.sh-row.sh-static { cursor: default; }
.sh-mark { width: max(9px, calc(1 * var(--u))); height: max(9px, calc(1 * var(--u))); flex: 0 0 auto; background: var(--line-2); }
.sh-mark.sh-free { background: var(--ok); }
.sh-mark.sh-busy { background: none; border: 2px solid var(--ink-2); }
.sh-mark.sh-shut { background: none; border: 2px solid var(--alert); transform: rotate(45deg); }
.sh-mark.sh-none { background: none; }
.sh-note { font-size: var(--f-body); color: var(--ink-2); padding: calc(0.2 * var(--u)) calc(0.2 * var(--u)); }
.sh-note b { color: var(--ink); font-weight: 500; }

.sh-root button.sh-btn, .sh-btn { display: inline-flex; align-items: center; justify-content: center; gap: 0.7em; min-height: max(36px, calc(4.2 * var(--u))); padding: 0 calc(1.6 * var(--u)); border: 1px solid var(--line-2); border-radius: 2px; background: var(--raise);
  font-family: ${F.label}; font-weight: 600; font-size: var(--f-label); letter-spacing: 0.12em; text-transform: uppercase; color: var(--ink); white-space: nowrap; }
.sh-btn.is-focus { background: var(--raise-2); }
.sh-root button.sh-btn.sh-primary, .sh-btn.sh-primary { min-height: max(60px, calc(7.4 * var(--u))); width: 100%; justify-content: space-between; padding: max(9px, calc(1.1 * var(--u))) calc(2 * var(--u)); line-height: 1.1; background: var(--accent); border-color: var(--accent); color: #14100A;
  font-family: ${F.display}; font-weight: 700; font-size: max(24px, calc(3 * var(--u))); letter-spacing: 0.03em; }
.sh-btn.sh-primary .sh-key { border-color: rgba(20, 16, 10, 0.55); color: #14100A; }
.sh-btn.sh-primary.is-focus { box-shadow: inset 0 0 0 2px #14100A, 0 0 0 2px var(--accent); }
.sh-btn.sh-primary > span:first-child { flex: 1 1 auto; min-width: 0; }
.sh-btn.sh-primary > span:first-child > * { display: block; overflow: hidden; text-overflow: ellipsis; }
.sh-btn.sh-primary small { display: block; font-family: ${F.label}; font-weight: 600; font-size: var(--f-label); letter-spacing: 0.1em; opacity: 0.9; }
.sh-btn[aria-disabled="true"], .sh-root button.sh-btn.sh-primary[aria-disabled="true"] { background: none; border-style: dashed; border-color: var(--line-2); color: var(--ink); cursor: default; }
.sh-btn.sh-primary[aria-disabled="true"] .sh-key { display: none; }
.sh-btns { display: flex; flex-wrap: wrap; gap: calc(1 * var(--u)); align-items: center; min-width: 0; }
/* A button with long words (a pad's and a site's name) takes two lines inside its box; it never pushes the box wider. */
.sh-root .sh-btns > button.sh-btn { max-width: 100%; white-space: normal; text-align: left; justify-content: flex-start; padding-top: 0.45em; padding-bottom: 0.45em; line-height: 1.25; }
.sh-seg { display: inline-flex; flex-wrap: wrap; max-width: 100%; border: 1px solid var(--line-2); border-radius: 2px; }
.sh-root button.sh-seg-b { padding: calc(0.7 * var(--u)) calc(1.6 * var(--u)); min-height: max(34px, calc(4 * var(--u))); font-family: ${F.label}; font-weight: 600; font-size: var(--f-label); letter-spacing: 0.12em; text-transform: uppercase; color: var(--ink-2); }
.sh-root button.sh-seg-b[aria-pressed="true"] { background: var(--raise-2); color: var(--ink); box-shadow: inset 0 -2px 0 var(--accent); }
.sh-root button.sh-seg-b.is-focus { box-shadow: inset 0 0 0 2px var(--accent); }

.sh-field { width: 100%; font-family: ${F.display}; font-weight: 600; font-size: var(--f-num); letter-spacing: 0.03em; color: var(--ink); background: rgba(0, 0, 0, 0.45); border: 1px solid var(--line-2); border-radius: 2px; padding: calc(0.8 * var(--u)) calc(1.1 * var(--u)); outline: none; pointer-events: auto; user-select: text; }
.sh-field.sh-upper { text-transform: uppercase; }
.sh-field.is-focus, .sh-field:focus { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
.sh-fieldset { display: flex; flex-direction: column; gap: calc(0.6 * var(--u)); min-width: 0; }
.sh-fieldrow { display: flex; gap: calc(1 * var(--u)); align-items: stretch; }
.sh-fieldrow .sh-field { flex: 1; min-width: 0; }
.sh-verdict { min-height: 1.6em; font-family: ${F.label}; font-weight: 600; font-size: var(--f-body); display: flex; flex-wrap: wrap; align-items: center; gap: calc(0.8 * var(--u)); }
.sh-code { font-family: ${F.mono}; font-weight: 600; font-size: max(20px, calc(2.5 * var(--u))); letter-spacing: 0.04em; color: var(--ink); user-select: text; padding: calc(1.2 * var(--u)) calc(1.4 * var(--u)); border: 1px solid var(--line-2); background: rgba(0, 0, 0, 0.45); word-break: break-all; }

.sh-readouts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: calc(1.4 * var(--u)) calc(1.6 * var(--u)); }
.sh-readouts.sh-two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.sh-readout { min-width: 0; }
.sh-readout .sh-label { display: block; }
.sh-readout .sh-num { display: block; font-size: var(--f-num); line-height: 1.15; }
.sh-readout.sh-big .sh-num { font-size: max(26px, calc(3.6 * var(--u))); font-weight: 700; line-height: 1.05; }
.sh-readout .sh-cap { display: block; font-size: var(--f-body); color: var(--ink-2); line-height: 1.3; margin-top: 0.2em; }
.sh-ladder { display: flex; flex-wrap: wrap; gap: calc(0.5 * var(--u)) calc(1.6 * var(--u)); font-family: ${F.label}; font-weight: 600; font-size: var(--f-body); }
.sh-group { display: flex; flex-direction: column; gap: calc(0.7 * var(--u)); min-width: 0; }

/* ---- the queue card, the request chip, banners ---- */
.sh-queue { border: 1px solid var(--line-2); background: var(--raise); padding: calc(1.6 * var(--u)) calc(1.8 * var(--u)); display: flex; flex-direction: column; gap: calc(0.7 * var(--u)); }
.sh-queue-place { font-family: ${F.display}; font-weight: 700; font-size: max(34px, calc(5.2 * var(--u))); line-height: 0.95; text-transform: uppercase; font-feature-settings: 'tnum' 1; }
.sh-queue[data-stale="true"] { border-color: var(--warn); }
.sh-queue[data-stale="true"] .sh-queue-place { color: var(--ink-2); }
.sh-side { position: absolute; right: var(--pad-x); top: calc(2 * var(--u)); width: min(calc(56 * var(--u)), 44%); min-width: 300px; display: flex; flex-direction: column; gap: calc(1.2 * var(--u)); pointer-events: none; }
.sh-plate { background: var(--plate); border: 1px solid var(--line); border-radius: 2px; padding: calc(1.5 * var(--u)) calc(1.8 * var(--u)); display: flex; flex-direction: column; gap: calc(0.7 * var(--u)); pointer-events: auto; }
.sh-plate[data-tone="warn"] { border-color: var(--warn); }
.sh-plate[data-tone="warn"] > .sh-label:first-child { color: var(--warn); }
/* The warning's shape: a small triangle before warning text, a warning plate's label and a warning card's title (drawn, not a glyph: no face is asked for one). */
.sh-warn::before, .sh-plate[data-tone="warn"] > .sh-label:first-child::before, .sh-dialog[data-tone="warn"] > h2::before { content: ''; display: inline-block; width: 0.72em; height: 0.64em; margin-right: 0.45em; background: var(--warn); clip-path: polygon(50% 0, 100% 100%, 0 100%); }
.sh-dialog[data-tone="warn"] > h2::before { width: 0.5em; height: 0.45em; vertical-align: 0.14em; }
.sh-chipline { display: flex; align-items: baseline; gap: calc(1.2 * var(--u)); }
.sh-chipline .sh-num { font-size: var(--f-card); text-transform: uppercase; white-space: nowrap; }

/* ---- the stage: what sits in the free area beside the hero ---- */
.sh-strip { position: absolute; left: calc(3 * var(--u)); right: var(--pad-x); bottom: calc(2.4 * var(--u)); display: flex; align-items: stretch; gap: calc(0.8 * var(--u)); pointer-events: none; }
.sh-strip > * { pointer-events: auto; }
.sh-stagecell, .sh-root button.sh-stagecell { flex: 1 1 0; min-width: 0; max-width: calc(26 * var(--u)); background: var(--plate); border: 1px solid var(--line); border-radius: 2px; padding: calc(1 * var(--u)) calc(1.2 * var(--u)); display: flex; flex-direction: column; gap: 0.15em; }
.sh-stagecell.is-focus { background: rgba(30, 28, 26, 0.95); }
.sh-stagecell .sh-row-main { font-size: max(15px, calc(1.7 * var(--u))); }
.sh-stagecell .sh-label { letter-spacing: 0.1em; }
.sh-stagecell .sh-key { align-self: flex-start; margin-top: 0.3em; }
.sh-stagecell.sh-arrival { pointer-events: none; justify-content: center; }
.sh-stagecell.sh-arrival .sh-row-main, .sh-stagecell.sh-arrival .sh-num { color: var(--ink-2); font-variant-numeric: tabular-nums; }
.sh-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.sh-marker span { transition: transform var(--t-fast) var(--ease); }
.sh-reading { position: absolute; left: calc(3 * var(--u)); right: var(--pad-x); top: calc(2.4 * var(--u)); bottom: calc(2.4 * var(--u)); max-width: calc(96 * var(--u)); background: var(--plate); border: 1px solid var(--line); border-radius: 2px; display: flex; flex-direction: column; pointer-events: auto; padding-top: calc(2 * var(--u)); }
/* A chip or a banner stands at the top right of the stage: the reading panel makes room for it, never under it. */
.sh-stage:has(.sh-side > *) .sh-reading { right: calc(var(--pad-x) + max(300px, min(calc(56 * var(--u)), 44%)) + calc(1.6 * var(--u))); }
.sh-reading h2 { font-family: ${F.display}; font-weight: 700; font-size: var(--f-card); text-transform: uppercase; letter-spacing: 0.02em; margin: 0; padding: 0 var(--pad-x) calc(1.2 * var(--u)); }
.sh-reading h3 { font-family: ${F.label}; font-weight: 600; font-size: var(--f-label); letter-spacing: 0.14em; text-transform: uppercase; color: var(--accent); margin: calc(0.6 * var(--u)) 0 0; }
.sh-reading p { margin: 0; font-size: var(--f-body); line-height: 1.45; max-width: 68ch; }
.sh-credit { display: flex; flex-direction: column; gap: 0.1em; max-width: 78ch; }
.sh-credit b { font-family: ${F.display}; font-weight: 600; font-size: var(--f-row); text-transform: uppercase; letter-spacing: 0.02em; }
.sh-credit i { font-style: normal; color: var(--ink-2); }
/* One key column for every group of the reference: the words line up down the whole panel. */
.sh-keys { display: grid; grid-template-columns: max(190px, calc(23 * var(--u))) minmax(0, 1fr); gap: calc(0.7 * var(--u)) calc(1.6 * var(--u)); align-items: center; }
.sh-keys > span:nth-child(odd) { display: flex; gap: 0.35em; flex-wrap: wrap; }
.sh-marker { position: absolute; left: 0; top: 0; display: flex; align-items: center; gap: 0.5em; transform: translate(-200vw, 0); will-change: transform; pointer-events: none;
  font-family: ${F.label}; font-weight: 600; font-size: var(--f-label); letter-spacing: 0.1em; text-transform: uppercase; color: var(--ink); white-space: nowrap; }
.sh-marker i { display: block; width: max(12px, calc(1.5 * var(--u))); height: max(12px, calc(1.5 * var(--u))); margin-left: calc(max(12px, calc(1.5 * var(--u))) / -2); border: 2px solid var(--ink); transform: rotate(45deg); background: rgba(8, 10, 14, 0.5); }
.sh-marker span { background: var(--plate); border: 1px solid var(--line); padding: 0.15em 0.6em; }
.sh-marker[data-on="true"] i { border-color: var(--accent); background: var(--accent); }
.sh-marker[data-on="true"] span { border-color: var(--accent); }
.sh-marker[data-dim="true"] i { width: 7px; height: 7px; margin-left: -3.5px; border-width: 1px; border-color: var(--ink-2); }

/* ---- title and transit: free text over the picture ---- */
.sh-title-mark { position: absolute; left: var(--pad-x); top: calc(5 * var(--u)); }
.sh-title-load { margin-top: calc(3 * var(--u)); width: calc(44 * var(--u)); min-width: 300px; display: flex; flex-direction: column; gap: calc(0.8 * var(--u)); }
.sh-title-load[hidden] { display: none; }
.sh-bar { height: max(3px, calc(0.35 * var(--u))); background: rgba(236, 230, 218, 0.2); position: relative; overflow: hidden; }
.sh-bar > i { position: absolute; left: 0; top: 0; bottom: 0; width: 100%; background: var(--accent); transform-origin: left center; transform: scaleX(0); }
.sh-title-who { position: absolute; right: var(--pad-x); top: calc(5 * var(--u)); text-align: right; font-family: ${F.label}; font-weight: 500; font-size: var(--f-body); letter-spacing: 0.12em; text-transform: uppercase; line-height: 1.7; }
.sh-title-who .sh-num { font-size: var(--f-num); letter-spacing: 0.02em; }
.sh-begin { position: absolute; left: 50%; bottom: calc(11 * var(--u)); transform: translateX(-50%); padding: calc(1.3 * var(--u)) calc(3.4 * var(--u)); background: var(--plate); border: 1px solid var(--line-2); border-radius: 2px;
  font-family: ${F.display}; font-weight: 600; font-size: max(22px, calc(2.8 * var(--u))); letter-spacing: 0.3em; text-transform: uppercase; white-space: nowrap; }
.sh-begin[hidden] { display: none; }
.sh-begin > span { display: block; animation: sh-pulse 2.8s ease-in-out infinite; }
.sh-root[data-motion="reduced"] .sh-begin > span { animation: none; }
@keyframes sh-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.55; } }
/* The title's foot is the menu's bottom bar (the same plate, the same height): the lit planet stands behind it. */
.sh-title-foot { position: absolute; left: 0; right: 0; bottom: 0; height: var(--bar-bottom); padding: 0 var(--pad-x); background: var(--plate); border-top: 1px solid var(--line); display: flex; align-items: center; justify-content: space-between; gap: calc(3 * var(--u)); font-family: ${F.label}; font-weight: 500; font-size: var(--f-body); letter-spacing: 0.06em; }
.sh-ticker { display: flex; align-items: baseline; gap: 0.9em; min-width: 0; }
.sh-ticker b { font-weight: 600; font-size: var(--f-label); letter-spacing: 0.18em; text-transform: uppercase; color: var(--accent); }
.sh-transit { position: absolute; left: var(--pad-x); bottom: calc(3 * var(--u)); max-width: calc(70 * var(--u)); background: var(--plate); border: 1px solid var(--line); border-left: max(3px, calc(0.35 * var(--u))) solid var(--accent); padding: calc(1.4 * var(--u)) calc(2 * var(--u)); display: flex; flex-direction: column; gap: calc(0.4 * var(--u)); }

/* ---- modal: a card that holds the menu ---- */
/* The shade under a card is a plain dark layer over the sharp scene (no blurred copy of a bright limb or cloud deck under it). */
.sh-modal { position: absolute; inset: 0; display: none; align-items: center; justify-content: center; background: rgba(4, 6, 9, 0.82); pointer-events: auto; z-index: 5; }
.sh-modal[data-open="true"] { display: flex; }
.sh-dialog { width: min(calc(78 * var(--u)), 92vw); min-width: min(440px, 92vw); max-height: 88vh; overflow-y: auto; background: rgb(12, 14, 18); border: 1px solid var(--line-2); border-top: max(3px, calc(0.35 * var(--u))) solid var(--accent); border-radius: 2px; padding: calc(2.6 * var(--u)) calc(3 * var(--u)); display: flex; flex-direction: column; gap: calc(1.4 * var(--u)); scrollbar-width: thin; }
.sh-dialog[data-tone="warn"] { border-top-color: var(--warn); }
.sh-dialog h2 { font-family: ${F.display}; font-weight: 700; font-size: max(28px, calc(4 * var(--u))); text-transform: uppercase; line-height: 1; margin: 0; }
.sh-dialog .sh-btn.sh-primary { width: auto; flex: 1 1 auto; }
/* While a card holds the menu there is ONE primary action, the card's: the screen's own stands down (and stays readable under the card's shade). */
.sh-root[data-modal="true"] .sh-rail .sh-btn.sh-primary, .sh-root[data-modal="true"] .sh-stage .sh-btn.sh-primary { background: none; border-color: var(--line-2); color: var(--ink); box-shadow: none; }
.sh-root[data-modal="true"] .sh-rail .sh-btn.sh-primary .sh-key, .sh-root[data-modal="true"] .sh-stage .sh-btn.sh-primary .sh-key { border-color: var(--line-2); color: var(--ink); }
.sh-error { color: var(--alert-ink); font-weight: 500; min-height: 1.4em; }
.sh-error:empty { display: none; }

/* ---- settings: values changed with left and right, the strip of a row's choices, the estimate ---- */
.sh-valuerow, .sh-root button.sh-valuerow { min-height: max(42px, calc(4.9 * var(--u))); padding-top: calc(0.6 * var(--u)); padding-bottom: calc(0.6 * var(--u)); }
.sh-stepper { display: inline-flex; align-items: center; gap: 0.35em; }
.sh-stepper .sh-value { min-width: 4.6em; text-align: center; text-transform: uppercase; letter-spacing: 0.02em; }
.sh-arrow { display: inline-flex; align-items: center; justify-content: center; width: 1.5em; height: 1.5em; font-size: 0.85em; color: var(--ink-2); cursor: pointer; pointer-events: auto; }
.sh-row.is-focus .sh-arrow { color: var(--accent); }
/* A value at its end shows no arrow on that side (it keeps its place): nothing on the screen is a mark too faint to read. */
.sh-arrow[data-off="true"], .sh-row.is-focus .sh-arrow[data-off="true"] { visibility: hidden; cursor: default; }
.sh-mark.sh-own { background: var(--accent); border-radius: 50%; }
.sh-profile { font-size: max(34px, calc(5.2 * var(--u))); font-weight: 700; line-height: 0.95; text-transform: uppercase; }
.sh-cells { display: flex; flex: 1 1 auto; min-width: 0; align-items: stretch; gap: calc(0.8 * var(--u)); }
.sh-stagecell[data-on="true"] { border-color: var(--accent); box-shadow: inset 0 calc(-1 * max(3px, calc(0.35 * var(--u)))) 0 var(--accent); }
.sh-stagecell.sh-estimate-cell { flex: 0 0 auto; width: max(210px, calc(27 * var(--u))); max-width: none; justify-content: center; gap: 0.3em; }
.sh-estimate-cell .sh-num { font-size: var(--f-num); line-height: 1.1; }
.sh-estimate > i { transition: transform var(--t-base) var(--ease); }
.sh-estimate[data-over="true"] > i { background: var(--warn); }

/* ---- the wall map of a site by night: thin lines in the palette, under the markers ---- */
.sh-map { position: absolute; left: 0; top: 0; width: 100%; height: 100%; overflow: visible; pointer-events: none; opacity: 0; }
.sh-map path { fill: none; stroke: var(--ink); stroke-linejoin: round; }
.sh-map-coast { stroke-opacity: 0.62; stroke-width: max(1px, calc(0.14 * var(--u))); }
/* The graticule: hairlines well under the coast's weight, each crossing named in the label face. */
.sh-map-grid { stroke-opacity: 0.17; stroke-width: 1px; }
/* A crossing's name cuts the lines behind it (a dark halo under the letters), as a map's lettering does. */
.sh-map-label { font-family: ${F.label}; font-weight: 500; font-size: var(--f-label); letter-spacing: 0.1em; text-transform: uppercase; color: var(--ink-2); fill: currentColor;
  paint-order: stroke fill; stroke: rgb(3, 4, 6); stroke-width: 0.5em; stroke-linejoin: round; }
.sh-map-scale { position: absolute; right: var(--pad-x); bottom: calc(2.4 * var(--u)); display: flex; flex-direction: column; align-items: flex-end; gap: 0.4em; opacity: 0; pointer-events: none;
  font-family: ${F.label}; font-weight: 500; font-size: var(--f-label); letter-spacing: 0.1em; text-transform: uppercase; color: var(--ink-2); white-space: nowrap; }
.sh-map-scale i { display: block; height: max(5px, calc(0.6 * var(--u))); border: 1px solid var(--ink-2); border-top: 0; }
.sh-card-img.sh-card-map { position: relative; background: rgb(5, 7, 10); }
.sh-card-img.sh-card-map[data-lit="day"] { background: linear-gradient(180deg, rgb(23, 40, 68), rgb(15, 27, 48)); }
/* By day the coast alone lies on the globe: no graticule, no names (the scale is the shell's to hide). */
.sh-map[data-coast="true"] .sh-map-grid, .sh-map[data-coast="true"] .sh-map-label { display: none; }
.sh-map[data-coast="true"] .sh-map-coast { stroke-opacity: 0.9; }
.sh-card-map svg { position: absolute; inset: 0; width: 100%; height: 100%; }
.sh-card-map path { fill: none; stroke: var(--ink); stroke-opacity: 0.62; stroke-width: 1; vector-effect: non-scaling-stroke; }
.sh-card-map rect { fill: var(--accent); }

.sh-enter { animation: sh-in var(--t-screen) var(--ease) both; }
.sh-root[data-motion="reduced"] .sh-enter { animation-name: sh-fade; }
@keyframes sh-in { from { opacity: 0; transform: translateX(calc(2 * var(--u))); } to { opacity: 1; transform: none; } }
@keyframes sh-fade { from { opacity: 0; } to { opacity: 1; } }
.sh-small-window { position: fixed; inset: 0; display: none; align-items: center; justify-content: center; background: rgb(6, 9, 13); color: var(--ink); font-family: ${F.label}; font-size: 16px; letter-spacing: 0.1em; text-transform: uppercase; pointer-events: auto; z-index: 9; }
@media (max-width: 1023px), (max-height: 599px) { .sh-small-window { display: flex; } }
`;

/** Below this viewport the "make the window larger" overlay covers a desk's menu, and the menu takes no key (frontend-ux 4.4). */
const MIN_WINDOW = { width: 1024, height: 600 } as const;
export const windowTooSmall = (): boolean => !byHand() && (window.innerWidth < MIN_WINDOW.width || window.innerHeight < MIN_WINDOW.height);

/** Make an element: tag, class names, text or children. Strings become TEXT NODES, never markup. */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, ...children: (Node | string | null | false | undefined)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  for (const c of children) if (c !== null && c !== false && c !== undefined) e.append(c);
  return e;
}

/** Make an SVG element: tag, class names, attributes. */
export function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, cls: string, attrs: Record<string, string> = {}): SVGElementTagNameMap[K] {
  const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
  if (cls) e.setAttribute('class', cls);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

/** Set a node's text when it differs (live text is patched in place, never rebuilt). True when it changed. */
export function setText(node: Node, text: string): boolean {
  if (node.textContent === text) return false;
  node.textContent = text;
  return true;
}

/** Longest player-supplied string a screen shows in one piece, in code points; longer ones end in an ellipsis. */
export const PLAYER_TEXT_MAX = 48;

/** A string cut to `max` code points with an ellipsis (never in the middle of a surrogate pair). */
export function clipText(s: string, max: number = PLAYER_TEXT_MAX): string {
  const points = Array.from(s);
  return points.length <= max ? s : `${points.slice(0, Math.max(1, max - 1)).join('')}…`;
}

/**
 * A PLAYER-SUPPLIED string (a callsign, a craft's or a ship's name, a feed line, a server's reason): a text node
 * inside a `bdi` (its direction is isolated from the line it sits in), cut to `max` code points.
 */
export function playerText(s: string, max: number = PLAYER_TEXT_MAX, cls = ''): HTMLElement {
  const e = document.createElement('bdi');
  if (cls) e.className = cls;
  e.textContent = clipText(s, max);
  return e;
}

/**
 * A number with its unit as the menu shows it: the HUD's formatters put a narrow space between number and unit,
 * which the condensed face closes up ("20 210m/s"); here the space before a unit is a full no-break space.
 */
export function withUnit(s: string): string {
  return s.replace(/[   ](?=[^\d\s])/g, ' ');
}

/** A key cap. */
export const keyCap = (label: string): HTMLElement => el('span', 'sh-key', label);

/** A focusable control: `data-focus` puts it in the spatial navigation; `onActivate` runs on Enter, Space or a click. */
export function focusable<T extends HTMLElement>(e: T, id: string, onActivate: () => void): T {
  e.dataset['focus'] = id;
  e.classList.add('sh-is-control');
  // In the tab order too (assistive technology and the Tab key keep the DOM order).
  e.tabIndex = 0;
  if (e instanceof HTMLButtonElement) e.type = 'button';
  e.addEventListener('click', (ev) => {
    ev.preventDefault();
    // A disabled control takes the focus (its reason is read there) but does nothing, as by key.
    if (e.getAttribute('aria-disabled') !== 'true') onActivate();
  });
  (e as HTMLElement & { shActivate?: () => void }).shActivate = onActivate;
  return e;
}

/** Run the activation of a focusable element (keyboard Enter / Space). */
export function activate(e: HTMLElement): void {
  (e as HTMLElement & { shActivate?: () => void }).shActivate?.();
}

/** The focusable element with this id under `root` (ids are compared as data, never built into a selector). */
export function byFocusId(root: ParentNode, id: string): HTMLElement | null {
  for (const e of Array.from(root.querySelectorAll<HTMLElement>('[data-focus]'))) if (e.dataset['focus'] === id) return e;
  return null;
}

/**
 * A box whose content scrolls when it does not fit, with a thin bar and a "more" cue while there is more below.
 * `id` names it so a rebuilt screen keeps its scroll position.
 */
export function scrollBox(id: string, ...children: (Node | null | false | undefined)[]): HTMLElement {
  const inner = el('div', 'sh-scroll', ...children);
  inner.dataset['scroll'] = id;
  const more = el('div', 'sh-more', 'More ▾');
  more.setAttribute('aria-hidden', 'true');
  return el('div', 'sh-scrollbox', inner, more);
}

/**
 * Bring a control into view inside the box that scrolls it, UP OR DOWN only: a box never moves sideways (the
 * browser's own `scrollIntoView` scrolls a box with hidden overflow to the side when a control is wider than it,
 * and the whole rail then stands a few pixels off its margin).
 */
export function revealInScroll(e: HTMLElement): void {
  const box = e.closest<HTMLElement>('.sh-scroll, .sh-dialog');
  if (!box) return;
  const b = box.getBoundingClientRect();
  const r = e.getBoundingClientRect();
  const margin = 4;
  // (The cue lies over the foot of the list: a control under it is not in view.)
  const bottom = b.bottom - Math.max(margin, box.parentElement?.querySelector<HTMLElement>(':scope > .sh-more')?.offsetHeight ?? 0);
  if (r.top < b.top + margin) box.scrollTop -= b.top + margin - r.top;
  else if (r.bottom > bottom) box.scrollTop += r.bottom - bottom;
  if (box.scrollLeft !== 0) box.scrollLeft = 0;
}

/** Show or hide the "more" cue of every scroll box under `root` (after a render, a resize and on scroll). */
export function refreshScrollCues(root: ParentNode): void {
  for (const box of Array.from(root.querySelectorAll<HTMLElement>('.sh-scrollbox'))) {
    const s = box.querySelector<HTMLElement>(':scope > .sh-scroll');
    if (!s) continue;
    const more = s.scrollHeight - s.clientHeight - s.scrollTop > 4;
    if (box.dataset['more'] !== String(more)) box.dataset['more'] = String(more);
  }
}

export type Direction = 'up' | 'down' | 'left' | 'right';

/**
 * Spatial focus navigation (frontend-ux 4.9): the nearest focusable element in the pressed direction, inside a
 * cone of +-45 deg, by the distance between the facing edges with the cross offset weighted double. Null when
 * nothing lies that way.
 */
export function nextInDirection(from: DOMRect, candidates: readonly { id: string; rect: DOMRect }[], dir: Direction): string | null {
  const fx = from.left + from.width / 2;
  const fy = from.top + from.height / 2;
  let best: { id: string; score: number } | null = null;
  for (const c of candidates) {
    const cx = c.rect.left + c.rect.width / 2;
    const cy = c.rect.top + c.rect.height / 2;
    let along: number;
    let across: number;
    switch (dir) {
      case 'up':
        along = from.top - c.rect.bottom;
        across = Math.abs(cx - fx);
        if (cy >= fy - 1) continue;
        break;
      case 'down':
        along = c.rect.top - from.bottom;
        across = Math.abs(cx - fx);
        if (cy <= fy + 1) continue;
        break;
      case 'left':
        along = from.left - c.rect.right;
        across = Math.abs(cy - fy);
        if (cx >= fx - 1) continue;
        break;
      case 'right':
        along = c.rect.left - from.right;
        across = Math.abs(cy - fy);
        if (cx <= fx + 1) continue;
        break;
    }
    const centreAlong = dir === 'up' || dir === 'down' ? Math.abs(cy - fy) : Math.abs(cx - fx);
    // Inside the cone of +-45 deg between the centres (rows of different widths still find each other).
    if (across > centreAlong + Math.min(from.width, from.height)) continue;
    const score = Math.max(0, along) + 2 * across;
    if (!best || score < best.score) best = { id: c.id, score };
  }
  return best?.id ?? null;
}

/** A device-pixel rectangle of a plate for the scrim step (the contract's UiScrimRect, structurally). */
export interface ScrimRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  cornerRadius: number;
  blur: number;
  dim: number;
  opacity: number;
}

/** At most this many rectangles reach the scrim step (UI_SCRIM_SLOTS of the render contract). */
export const SCRIM_SLOTS = 8;
/** The scrim under every plate: the widest blur (shapes and colours only) and a strong dim, so the 97 % plate over it has one value. */
export const PLATE_SCRIM = { blur: 1, dim: 0.14 } as const;

/**
 * The scrim rectangles of the visible plates under `root`, in the canvas's device pixels: every element with
 * `data-scrim`, largest first, at most SCRIM_SLOTS; plates that do not fit merge into the union of the last
 * slot so none is left without its backdrop.
 */
export function scrimRectsOf(root: HTMLElement, canvasRect: DOMRect, dpr: number, opacity: number): ScrimRect[] {
  const out: ScrimRect[] = [];
  for (const e of Array.from(root.querySelectorAll<HTMLElement>('[data-scrim]'))) {
    const r = e.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    const x0 = Math.max(0, (r.left - canvasRect.left) * dpr);
    const y0 = Math.max(0, (r.top - canvasRect.top) * dpr);
    const x1 = Math.min(canvasRect.width * dpr, (r.right - canvasRect.left) * dpr);
    const y1 = Math.min(canvasRect.height * dpr, (r.bottom - canvasRect.top) * dpr);
    if (x1 - x0 < 1 || y1 - y0 < 1) continue;
    out.push({ x0, y0, x1, y1, cornerRadius: 0, blur: PLATE_SCRIM.blur, dim: PLATE_SCRIM.dim, opacity });
  }
  out.sort((a, b) => (b.x1 - b.x0) * (b.y1 - b.y0) - (a.x1 - a.x0) * (a.y1 - a.y0));
  if (out.length <= SCRIM_SLOTS) return out;
  const keep = out.slice(0, SCRIM_SLOTS - 1);
  const rest = out.slice(SCRIM_SLOTS - 1);
  keep.push({ ...rest[0]!, x0: Math.min(...rest.map((r) => r.x0)), y0: Math.min(...rest.map((r) => r.y0)), x1: Math.max(...rest.map((r) => r.x1)), y1: Math.max(...rest.map((r) => r.y1)) });
  return keep;
}
