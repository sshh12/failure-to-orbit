/**
 * The goals' panel and card. Lengths are in --g: a point as a finger measures it, and on a desk as large as the HUD beside it. Nothing
 * that is pressed is lower than 44 of them.
 */
import { UI_COLORS as C, UI_FONT_FAMILY } from '@/core/ui/theme';

export const GOAL_STYLE_ID = 'fto-goal-style';
/** Where the guide wants the nose and the lever, on every instrument that shows it. */
export const GUIDE_COLOR = '#ff9df0';

export const GOAL_CSS = /* css */ `
.goal, .gstep { --g: max(1px, min(0.139vh, 0.0781vw)); font-size: calc(14 * var(--g)); line-height: 1.3; color: ${C.text}; font-variant-numeric: tabular-nums; }
.goal { position: absolute; inset: 0; pointer-events: none; z-index: 8; font-family: ${UI_FONT_FAMILY}; user-select: none; -webkit-user-select: none; }
.goal *, .gstep * { box-sizing: border-box; }
/* (As large as the player's own size of text.) */
.goal:not([data-form="desk"]) { font-size: max(calc(14 * var(--g)), 0.875rem); }
.goal [hidden], .gstep [hidden], .gstep[hidden] { display: none !important; }
.goal-panel { position: absolute; display: flex; flex-direction: column; pointer-events: auto; background: ${C.panelStrong}; border: 1px solid ${C.line}; box-shadow: 0 0 calc(18 * var(--g)) rgba(0, 0, 0, 0.45); touch-action: pan-y; }
.goal[data-form="desk"] .goal-panel { left: calc(14 * var(--g)); top: calc(14 * var(--g)); width: calc(340 * var(--g)); max-height: calc(100% - 28 * var(--g)); border-radius: calc(10 * var(--g)); }
.goal[data-form="tall"] .goal-panel { left: 0; right: 0; bottom: 0; height: 45%; border-width: 1px 0 0; border-radius: calc(14 * var(--g)) calc(14 * var(--g)) 0 0; padding-bottom: env(safe-area-inset-bottom); }
.goal[data-form="tall"] .goal-panel[data-kind="plan"] { height: auto; min-height: 45%; max-height: 62%; }
.goal[data-form="wide"] .goal-panel { left: 0; top: 0; bottom: 0; width: 50%; border-width: 0 1px 0 0; padding-left: env(safe-area-inset-left); }
.goal-head { flex: none; display: flex; align-items: center; gap: calc(8 * var(--g)); padding-left: calc(14 * var(--g)); min-height: calc(46 * var(--g)); border-bottom: 1px solid ${C.line}; }
.goal-head h2 { flex: 1; margin: 0; font-size: 1.05em; font-weight: 700; line-height: 1.2; }
.goal-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: calc(4 * var(--g)) calc(10 * var(--g)) calc(10 * var(--g)); }
/* (Under a finger no bar shows that the list goes on: it fades out at the foot.) */
@media (pointer: coarse) { .goal:not([data-form="desk"]) .goal-body { padding-bottom: calc(30 * var(--g)); -webkit-mask-image: linear-gradient(#000 calc(100% - 28 * var(--g)), transparent); mask-image: linear-gradient(#000 calc(100% - 28 * var(--g)), transparent); } }
.goal button, .gstep button { appearance: none; pointer-events: auto; min-height: calc(46 * var(--g)); min-width: calc(46 * var(--g)); padding: 0 calc(14 * var(--g)); font: inherit; font-weight: 600; color: ${C.text}; background: rgba(150, 180, 220, 0.12); border: 1px solid ${C.line}; border-radius: calc(8 * var(--g)); cursor: pointer; touch-action: manipulation; }
.goal button:hover, .gstep button:hover { background: rgba(120, 200, 255, 0.2); border-color: ${C.accent}; }
.goal button.main, .gstep button.main { background: ${C.accent}; border-color: ${C.accent}; color: #04121a; }
.goal button.main:hover, .gstep button.main:hover { background: #8be1ff; }
.goal button:focus-visible { outline: calc(2 * var(--g)) solid ${C.text}; outline-offset: calc(-3 * var(--g)); }
.goal-panel:focus { outline: none; }
.goal button.plain { background: none; border-color: transparent; color: ${C.label}; }
.goal-group { margin-top: calc(8 * var(--g)); }
.goal-name { display: flex; justify-content: space-between; align-items: baseline; gap: calc(10 * var(--g)); padding: 0 calc(4 * var(--g)) calc(3 * var(--g)); }
.goal-name b { font-weight: 700; }
.goal-name span { font-size: 0.86em; color: ${C.label}; text-align: right; }
.goal-row { display: flex; align-items: stretch; gap: calc(6 * var(--g)); min-height: calc(48 * var(--g)); margin-bottom: calc(4 * var(--g)); }
.goal-row > button.pick { flex: 1; min-width: 0; min-height: calc(48 * var(--g)); text-align: left; }
.goal-no { display: flex; align-items: center; gap: calc(10 * var(--g)); flex: 1; padding: calc(4 * var(--g)) calc(14 * var(--g)); color: ${C.label}; }
.goal-no::before { content: ''; flex: none; width: calc(5 * var(--g)); height: calc(5 * var(--g)); border-radius: 50%; background: ${C.dim}; }
.goal-no i { font-style: normal; font-size: 0.9em; color: ${C.caution}; }
.goal-km { display: flex; align-items: center; border: 1px solid ${C.line}; border-radius: calc(8 * var(--g)); }
.goal-km button { border: 0; background: none; padding: 0; font-size: 1.3em; min-width: calc(44 * var(--g)); }
.goal-km input { width: calc(48 * var(--g)); min-height: calc(44 * var(--g)); padding: 0; font: inherit; font-size: max(1em, 16px); text-align: center; color: inherit; background: none; border: 0; user-select: text; -webkit-user-select: text; pointer-events: auto; }
.goal-km span { font-size: 0.86em; color: ${C.label}; padding-right: calc(4 * var(--g)); }
/* (A phone has no pointer that asks what a field is.) */
.goal[data-held] .goal-km[data-name] { position: relative; }
.goal[data-held] .goal-km[data-name]::before { content: attr(data-name); position: absolute; top: calc(3 * var(--g)); left: 0; right: 0; text-align: center; font-size: 0.8em; line-height: 1.1; color: ${C.label}; pointer-events: none; }
.goal[data-held] .goal-km[data-name] :is(input, span) { padding-top: calc(13 * var(--g)); }
.goal-heights { display: flex; flex-wrap: wrap; gap: calc(6 * var(--g)); }
.goal-row:has(.goal-heights) { flex-wrap: wrap; }
/* (What the row does is read before its numbers: they go to the next line where there is no room for both.) */
.goal-row:has(.goal-heights) > button.pick { flex-basis: calc(110 * var(--g)); min-width: calc(110 * var(--g)); }
.goal-given { align-items: center; padding-left: calc(4 * var(--g)); }
.goal-says { flex: 1; min-width: 0; display: flex; flex-direction: column; padding: calc(4 * var(--g)) 0; }
.goal-says b { font-weight: 600; }
.goal-says span { font-size: 0.9em; color: ${C.label}; }
.goal-given > button { flex: none; }
.goal-hint { margin: calc(10 * var(--g)) calc(4 * var(--g)) 0; font-size: 0.9em; color: ${C.label}; }
.goal-lead { margin: calc(8 * var(--g)) calc(4 * var(--g)) calc(6 * var(--g)); font-weight: 600; }
.goal-panel[data-state="refused"] .goal-lead { color: ${C.caution}; }
.goal-legs { list-style: none; margin: calc(6 * var(--g)) 0; padding: 0; counter-reset: leg; }
.goal-legs li { counter-increment: leg; display: flex; gap: calc(8 * var(--g)); align-items: baseline; padding: calc(5 * var(--g)) calc(4 * var(--g)); border-top: 1px solid rgba(170, 198, 235, 0.12); }
.goal-legs li::before { content: counter(leg); flex: none; width: 1.4em; color: ${C.label}; }
.goal-legs li b { flex: 1; font-weight: 500; }
.goal-legs li span { font-size: 0.88em; color: ${C.label}; text-align: right; }
.goal-legs li[data-state="past"] { color: ${C.dim}; }
.goal-legs li[data-state="past"]::before { content: '\\2713'; color: ${C.good}; }
.goal-legs li[data-state="now"] b { color: ${C.accent}; font-weight: 700; }
.goal-lines { margin: calc(4 * var(--g)); display: grid; gap: calc(4 * var(--g)); font-size: 0.94em; }
.goal-panel[data-state="refused"] .goal-lines p { font-weight: 600; }
.goal-lines p { margin: 0; }
.goal-foot { flex: none; display: flex; flex-wrap: wrap; gap: calc(8 * var(--g)); padding: calc(8 * var(--g)) calc(10 * var(--g)); border-top: 1px solid ${C.line}; }
.goal-foot button[aria-disabled="true"] { opacity: 0.4; cursor: default; }
.goal-foot .main { flex: 1 1 40%; min-height: calc(50 * var(--g)); }
.goal-foot button { flex: 1 1 auto; }
.goal-flag { position: absolute; left: 0; top: 0; width: 0; height: 0; }
.goal-flag::before { content: ''; position: absolute; left: calc(-1 * var(--g)); bottom: 0; width: calc(2 * var(--g)); height: calc(26 * var(--g)); background: ${C.text}; box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.5); }
.goal-flag::after { content: ''; position: absolute; left: calc(1 * var(--g)); bottom: calc(14 * var(--g)); border: solid transparent; border-width: calc(6 * var(--g)) 0 calc(6 * var(--g)) calc(15 * var(--g)); border-left-color: ${C.accent}; filter: drop-shadow(0 0 1px #000); }

/* The card of the step under way stands with the guide's, in the HUD. */
.hud .gstep { width: 100%; pointer-events: auto; background: rgba(12, 18, 27, 0.95); border: 1px solid ${C.line}; border-left: calc(4 * var(--g)) solid var(--tone); border-radius: calc(8 * var(--g)); padding: calc(6 * var(--g)) calc(10 * var(--g)) calc(8 * var(--g)); --tone: ${C.accent}; }
.hud .gstep[data-tone="yours"] { --tone: ${C.caution}; }
.hud .gstep[data-tone="done"] { --tone: ${C.good}; }
.hud .gstep[data-tone="failed"] { --tone: ${C.warning}; }
.gstep-line { display: flex; align-items: baseline; gap: calc(8 * var(--g)); }
.gstep-mode { flex: none; font-size: 0.78em; font-weight: 700; letter-spacing: 0.08em; color: var(--tone); }
.gstep-now { flex: 1; min-width: 0; font-weight: 700; }
.gstep-left { flex: none; font-weight: 600; }
.gstep-next, .gstep-note { font-size: 0.9em; color: ${C.label}; }
.gstep-note { color: ${C.text}; }
.gstep-acts { display: flex; flex-wrap: wrap; gap: calc(6 * var(--g)); margin-top: calc(6 * var(--g)); }
.gstep-acts button { flex: 1 1 auto; padding: 0 calc(10 * var(--g)); }
.gstep-all { max-height: 34vh; overflow-y: auto; }
.gstep:not([data-all]) .gstep-all { display: none; }
/* On a phone one line says it, and a tap opens the rest: what flies the ship and takes it back is the Auto on the glass. */
.hud[data-form] .gstep { --g: calc(1px * var(--k, 1) * min(var(--text, 1), 1.3)); flex: none; max-height: 100%; padding: 0 calc(10 * var(--g)); container-type: inline-size; }
.hud[data-form] .gstep-line { min-height: 44px; align-items: center; cursor: pointer; -webkit-tap-highlight-color: transparent; }
.hud[data-form] .gstep-line::after { content: ''; flex: none; width: calc(7 * var(--g)); height: calc(7 * var(--g)); margin: 0 calc(3 * var(--g)) calc(4 * var(--g)) 0; border: solid ${C.accent}; border-width: 0 calc(2 * var(--g)) calc(2 * var(--g)) 0; transform: rotate(45deg); }
.hud[data-form] .gstep-now { overflow-wrap: anywhere; }
.hud[data-form] .gstep-mode { font-size: max(11px, 0.78em); }
/* (In a narrow column the words have the whole width under the rest of the line.) */
@container (max-width: 250px) {
  .hud[data-form] .gstep-line { flex-wrap: wrap; row-gap: 0; padding: calc(4 * var(--g)) 0; }
  .hud[data-form] .gstep-mode { flex: 1; }
  .hud[data-form] .gstep-now { order: 1; flex: 1 0 100%; }
}
.hud[data-form] .gstep-note { padding-bottom: calc(6 * var(--g)); }
.hud[data-form] .gstep-acts { margin: 0; }
.hud[data-form] .gstep-acts button { margin-bottom: calc(6 * var(--g)); }
.hud[data-form] .gstep-more, .hud[data-form] .gstep:not([data-all]) :is(.gstep-next, [data-act="takeOver"], [data-act="alone"], [data-act="callOff"]), .hud[data-form] .gstep[data-tone="flies"]:not([data-all]) [data-act="other"], .hud[data-form] .gstep:not([data-all]):not([data-tone="failed"]) [data-act="auto"] { display: none; }
.hud[data-form] .gstep[data-all] { flex: 0 1 auto; overflow-y: auto; overscroll-behavior: contain; touch-action: pan-y; padding-bottom: calc(4 * var(--g)); }
.hud[data-form] .gstep[data-all] .gstep-line::after { transform: rotate(-135deg); margin-bottom: calc(-4 * var(--g)); }
.hud[data-form] .gstep[data-all] .gstep-all { max-height: none; }
.hud[data-form="tall"] .ph-cards:has(.gstep[data-all]:not([hidden])) .guide { display: none; }
/* (News keeps its height beside the card, and what can be scrolled gives way; it stands over a card that has the sheet's place.) */
.hud[data-form] :is(.ph-cards, .ph-notes):has(> .gstep:not([hidden])) :is(.toast, .notice) { flex: none; }
.hud[data-short] :is(.ph-cards, .ph-notes):has(> .gstep[data-all]:not([hidden])) :is(.toast, .notice) { position: relative; z-index: 8; }
/* (Where the cards have little room it opens in the place of the sheet, and closed it keeps its line and the way to skip a wait.) */
.hud[data-short] .gstep[data-all] { position: fixed; z-index: 7; left: var(--sx); top: var(--sy); width: var(--sw); max-height: var(--sh); }
.hud[data-short] .gstep:not([data-all]) .gstep-acts:not(:has([data-act="skip"]:not([hidden]))), .hud[data-short] .gstep:not([data-all]) .gstep-acts > :not([data-act="skip"]) { display: none; }
/* (With hardly any room news takes its place while it lasts, as it does the guide's.) */
.hud[data-tight] :is(.ph-cards, .ph-notes):has(.toast) > .gstep:not([data-all]) { display: none; }
/* (Upright there is then room for one card only: docking, or else what to do, or else the step.) */
.hud[data-form="tall"][data-short] .gstep:where(:not([data-all]):not([hidden]):has([data-act="skip"]:not([hidden]))) { display: flex; align-items: center; gap: calc(8 * var(--g)); }
.hud[data-form="tall"][data-short] .gstep:not([data-all]):has([data-act="skip"]:not([hidden])) :is(.gstep-mode, .gstep-next) { display: none; }
.hud[data-form="tall"][data-short] .gstep:not([data-all]) .gstep-line { flex: 1; min-width: 0; }
.hud[data-form="tall"][data-short] .ph-cards:has(.gcard:not([hidden]) .ggoal[aria-expanded="true"]) .gstep:not([data-all]) .gstep-note { display: none; }
.hud[data-form="tall"][data-short] .ph-cards:has(.gstep:not([hidden]):not([data-tone="led"]), .gstep:not([hidden]) [data-act="skip"]:not([hidden])):not(:has(.dock:not([hidden]), .gcard:not([hidden]) .ggoal[aria-expanded="true"])) .guide,
.hud[data-form="tall"][data-short] .gstep[data-tone="led"]:not([data-all]):not(:has([data-act="skip"]:not([hidden]))),
.hud[data-form="tall"][data-short] .ph-cards:has(.dock:not([hidden])) .gstep:not([data-all]) { display: none; }

/* Where the nose and the lever belong. */
.hud .gmark { position: absolute; z-index: 2; width: 17%; height: 17%; margin: -8.5% 0 0 -8.5%; pointer-events: none; border: max(2px, calc(var(--u) * 0.28)) solid ${GUIDE_COLOR}; border-color: ${GUIDE_COLOR} transparent; border-radius: 22%; filter: drop-shadow(0 0 2px #000); }
.hud .gmark.far { border-radius: 50%; border-style: dashed; border-color: ${GUIDE_COLOR}; }
.hud .gmark.there { border-color: ${C.good} transparent; }
.hud .gauge .glever { position: absolute; left: -1px; right: -1px; height: max(3px, calc(var(--u) * 0.35)); margin-bottom: calc(var(--u) * -0.17); background: ${GUIDE_COLOR}; box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.7); }
`;
