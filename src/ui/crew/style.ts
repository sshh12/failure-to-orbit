/** The crews' panel and the card of an invitation. Lengths are in --c, a point as a finger measures it (size.ts): nothing that is pressed is under 46 of them. */
import { UI_COLORS as C, UI_FONT_FAMILY } from '@/core/ui/theme';

export const CREW_STYLE_ID = 'fto-crew-style';

export const CREW_CSS = /* css */ `
.crew { --c: 1px; position: absolute; inset: 0; z-index: 25; pointer-events: none; font: calc(14 * var(--c)) / 1.3 ${UI_FONT_FAMILY}; color: ${C.text}; font-variant-numeric: tabular-nums; user-select: none; -webkit-user-select: none; }
.crew *, .crew *::before { box-sizing: border-box; }
.crew [hidden] { display: none !important; }
.crew p, .crew h2, .crew h3, .crew ul { margin: 0; padding: 0; list-style: none; }
.crew button { appearance: none; flex: none; pointer-events: auto; min-height: calc(46 * var(--c)); min-width: calc(46 * var(--c)); padding: 0 calc(14 * var(--c)); font: inherit; font-weight: 600; color: ${C.text}; background: rgba(150, 180, 220, 0.12); border: calc(1 * var(--c)) solid ${C.line}; border-radius: calc(8 * var(--c)); cursor: pointer; touch-action: manipulation; }
.crew button:hover { background: rgba(120, 200, 255, 0.2); border-color: ${C.accent}; }
.crew button:focus-visible, .crew input:focus-visible { outline: calc(2 * var(--c)) solid ${C.accent}; outline-offset: calc(-3 * var(--c)); }
.crew button.main:focus-visible { outline-color: #04121a; }
.crew button.main { background: ${C.accent}; border-color: ${C.accent}; color: #04121a; }
.crew button.plain { background: none; border-color: transparent; color: ${C.label}; }
.crew button.sure { border-color: ${C.warning}; color: ${C.warning}; }
.crew button[aria-disabled="true"] { opacity: 0.45; cursor: default; }
.crew input { flex: 1 1 calc(130 * var(--c)); min-width: 0; min-height: calc(46 * var(--c)); padding: 0 calc(12 * var(--c)); font: inherit; font-size: max(1em, calc(16 * var(--c))); color: inherit; background: rgba(0, 0, 0, 0.35); border: calc(1 * var(--c)) solid ${C.line}; border-radius: calc(8 * var(--c)); pointer-events: auto; user-select: text; -webkit-user-select: text; }
.crew input::placeholder { color: ${C.dim}; }

.crew-back { position: absolute; inset: 0; background: rgba(4, 6, 9, 0.7); pointer-events: auto; }
.crew[data-over="flight"] .crew-back { display: none; }
.crew-panel { position: absolute; display: flex; flex-direction: column; pointer-events: auto; background: ${C.panelStrong}; border: calc(1 * var(--c)) solid ${C.line}; box-shadow: 0 0 calc(24 * var(--c)) rgba(0, 0, 0, 0.5); }
.crew[data-form="desk"] .crew-panel { top: 50%; left: 50%; width: calc(460 * var(--c)); max-height: calc(100% - 60 * var(--c)); transform: translate(-50%, -50%); border-radius: calc(12 * var(--c)); }
.crew[data-form="desk"][data-over="flight"] .crew-panel { left: auto; right: calc(24 * var(--c)); transform: translateY(-50%); }
.crew[data-form="phone"] .crew-panel { inset: 0; border: 0; padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); }
.crew-head { flex: none; display: flex; align-items: center; justify-content: space-between; padding-left: calc(16 * var(--c)); border-bottom: calc(1 * var(--c)) solid ${C.line}; }
.crew-head h2 { font-size: 1.15em; }
.crew-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; touch-action: pan-y; padding: calc(10 * var(--c)) calc(16 * var(--c)) calc(16 * var(--c)); display: flex; flex-direction: column; gap: calc(14 * var(--c)); }
.crew-note { color: ${C.label}; }
.crew-closed { color: ${C.caution}; font-weight: 600; }
.crew-said { color: ${C.caution}; font-weight: 600; }
.crew-one { display: flex; flex-direction: column; gap: calc(8 * var(--c)); padding-bottom: calc(14 * var(--c)); border-bottom: calc(1 * var(--c)) solid ${C.line}; }
.crew-title { display: flex; align-items: center; justify-content: space-between; gap: calc(10 * var(--c)); }
.crew-title h3 { min-width: 0; font-size: 1.15em; overflow-wrap: anywhere; }
.crew-person { display: flex; flex-wrap: wrap; align-items: center; gap: calc(4 * var(--c)) calc(8 * var(--c)); min-height: calc(46 * var(--c)); padding: calc(2 * var(--c)) 0; border-top: calc(1 * var(--c)) solid rgba(170, 198, 235, 0.12); }
.crew-who { flex: 1 1 calc(130 * var(--c)); min-width: 0; }
.crew-who b { display: inline-block; margin-right: 0.6em; }
.crew-who small { font-size: 0.82em; color: ${C.accent}; }
.crew-who span { display: block; font-size: 0.86em; color: ${C.label}; }
.crew-person[data-here="true"] .crew-who span { color: ${C.good}; }
.crew-ask { display: flex; flex-wrap: wrap; gap: calc(8 * var(--c)); }
.crew-near { display: flex; flex-wrap: wrap; gap: calc(8 * var(--c)); }

.crew-card, .crew-invited { display: flex; flex-wrap: wrap; align-items: center; gap: calc(10 * var(--c)); padding: calc(10 * var(--c)) calc(12 * var(--c)); background: ${C.panelStrong}; border: calc(1 * var(--c)) solid ${C.line}; border-left: calc(4 * var(--c)) solid ${C.accent}; border-radius: calc(8 * var(--c)); }
.crew-card p, .crew-invited p { flex: 1 1 calc(180 * var(--c)); font-weight: 600; overflow-wrap: anywhere; }
/* Over the menu's picture; where a page is too narrow for one beside the menu, between its lists and the button at its foot. */
.crew-card { position: absolute; right: calc(10 * var(--c) + env(safe-area-inset-right)); bottom: calc(60 * var(--c)); width: min(calc(420 * var(--c)), calc(100% - 20 * var(--c))); pointer-events: auto; box-shadow: 0 0 calc(24 * var(--c)) rgba(0, 0, 0, 0.5); }
.crew-card .crew-said { flex-basis: 100%; }
/* A menu under fingers has its button at the foot and its picture at the head, or on the right of a glass held sideways. */
@media (pointer: coarse) and (max-width: 1023px), (pointer: coarse) and (max-height: 599px) {
.crew .crew-card { top: calc(56 * var(--c) + env(safe-area-inset-top)); bottom: auto; }
.crew .crew-card p { flex-basis: calc(120 * var(--c)); }
}
@media (pointer: coarse) and (max-height: 599px) and (orientation: landscape) { .crew .crew-card { max-width: 45vw; } }
`;
