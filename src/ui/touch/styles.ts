/** Styles of the controls on the glass. Sizes come from the layer in points of the screen; nothing here is blurred or filtered. */
import { UI_COLORS, UI_FONT_FAMILY } from '@/core/ui/theme';
import { GUIDE_COLOR } from '../goal/style';

export const TOUCH_STYLE_ID = 'fto-touch-style';

export const TOUCH_CSS = /* css */ `
.glass { position: absolute; inset: 0; pointer-events: auto; touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; -webkit-tap-highlight-color: transparent; font-family: ${UI_FONT_FAMILY}; font-size: max(11px, calc(11px * var(--k, 1))); line-height: 1.1; color: ${UI_COLORS.text}; contain: strict; }
.glass[hidden], .glass [hidden] { display: none; }
.glass * { box-sizing: border-box; pointer-events: none; }
.g-c { position: absolute; left: 0; top: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 1px; background: rgba(12, 18, 27, 0.62); border: 1.5px solid rgba(200, 220, 245, 0.42); border-radius: calc(12px * var(--k, 1)); text-shadow: 0 1px 2px #000; }
.g-c.round { border-radius: 50%; }
.g-c svg { width: 44%; height: auto; max-height: 52%; flex: none; }
.g-c .g-w { font-weight: 600; white-space: nowrap; }
/* (It is called by what it does, which may take a few words.) */
.g-c.use .g-w { white-space: normal; text-align: center; line-height: 1.05; }
.g-c.square:not(.lever):not(.slider) svg { width: auto; height: 46%; }
.g-c.main { border-color: rgba(85, 212, 255, 0.85); background: rgba(10, 44, 62, 0.72); font-size: 1.2em; }
/* (The one thing to press while somebody else flies.) */
.g-c.alone.alone { flex-direction: row; gap: 9px; font-size: 1.45em; background: rgba(10, 44, 62, 0.92); border-color: ${UI_COLORS.accent}; color: ${UI_COLORS.text}; text-shadow: 0 1px 2px #000; }
.g-c.alone.alone.held { background: ${UI_COLORS.accent}; color: #04121a; text-shadow: none; }
.g-c.abort { border-color: ${UI_COLORS.warning}; color: #ffc9c9; }
.g-c.on { background: ${UI_COLORS.good}; border-color: ${UI_COLORS.good}; color: #04121a; text-shadow: none; }
.g-c.held { background: rgba(85, 212, 255, 0.5); border-color: #fff; color: #fff; }
.g-c.lead { border-color: ${UI_COLORS.accent}; box-shadow: 0 0 0 3px rgba(85, 212, 255, 0.55); }
.g-c .g-hold { position: absolute; inset: -5px; border-radius: 50%; border: 5px solid ${UI_COLORS.warning}; opacity: 0; }
/* The way of a held button closes about it. */
.g-c.holding .g-hold { opacity: 1; }
/* ------------------------------------------------------------ stick */
.g-c.stick { background: rgba(12, 18, 27, 0.3); }
.g-c.stick .g-w { position: absolute; bottom: 9%; opacity: 0.9; }
.g-c.stick.held { background: rgba(12, 18, 27, 0.45); border-color: rgba(85, 212, 255, 0.9); }
/* (Where it is to be pushed: an arrow in its rim that goes round with the thing it points at.) */
.g-aim { position: absolute; inset: 0; color: ${UI_COLORS.accent}; }
.g-aim[hidden] { display: none; }
.g-aim::before { content: ''; position: absolute; left: 50%; top: 3%; width: 26%; height: 17%; margin-left: -13%; background: currentColor; clip-path: polygon(50% 0, 100% 100%, 50% 74%, 0 100%); }
.g-knob { position: absolute; left: 50%; top: 50%; width: 42%; height: 42%; margin: -21% 0 0 -21%; border-radius: 50%; background: rgba(200, 220, 245, 0.34); border: 1.5px solid rgba(235, 245, 255, 0.75); will-change: transform; }
.g-c.held .g-knob { background: ${UI_COLORS.accent}; }
.g-c.rim .g-knob { background: ${UI_COLORS.good}; }
/* ------------------------------------------------------------ levers */
.g-c.lever, .g-c.spring, .g-c.slider { overflow: hidden; }
.g-c.lever .g-w { position: absolute; top: 5px; }
.g-c.lever .g-n { position: absolute; bottom: 5px; font-weight: 700; font-variant-numeric: tabular-nums; }
.g-bar { position: absolute; left: 0; right: 0; bottom: 0; height: 100%; transform-origin: 50% 100%; transform: scaleY(0); background: rgba(85, 212, 255, 0.55); }
.g-c.other .g-bar { background: rgba(95, 227, 154, 0.5); }
.g-ask { position: absolute; left: -2px; right: -2px; bottom: 0; height: 100%; }
.g-ask::before { content: ''; position: absolute; left: 0; right: 0; top: -3px; height: 6px; border-radius: 3px; background: #fff; box-shadow: 0 0 0 1px #000; }
/* (The guide's own colour, as the bracket on the ball; under the lever's mark, so that one sees when they meet.) */
.g-want { position: absolute; left: -2px; right: -2px; bottom: 0; height: 100%; }
.g-want::before { content: ''; position: absolute; left: 0; right: 0; top: -5px; height: 10px; border: solid ${GUIDE_COLOR}; border-width: 3px 0; box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.7); }
.g-c.other { border-style: dashed; border-color: ${UI_COLORS.good}; }
.g-c.other .g-ask::before { background: ${UI_COLORS.good}; }
/* (Its middle is where the knob rests; the ends say where it goes.) */
.g-c.spring { justify-content: space-between; padding: calc(6px * var(--k, 1)) 0; font-weight: 600; }
.g-c.spring .g-knob { left: 6%; top: 50%; width: 88%; height: calc(34px * var(--k, 1)); margin: calc(-17px * var(--k, 1)) 0 0; border-radius: calc(10px * var(--k, 1)); display: flex; align-items: center; justify-content: center; background: #33465c; font-style: normal; }
.g-c.spring.held { background: rgba(12, 18, 27, 0.45); border-color: rgba(85, 212, 255, 0.9); }
.g-c.spring.held .g-knob { background: ${UI_COLORS.accent}; color: #04121a; text-shadow: none; }
.g-end { display: flex; flex-direction: column; align-items: center; gap: calc(4px * var(--k, 1)); }
.g-end:last-child { flex-direction: column-reverse; }
.g-end::before { content: ''; width: calc(11px * var(--k, 1)); height: calc(11px * var(--k, 1)); margin: calc(5px * var(--k, 1)) 0 0; border: solid currentColor; border-width: 2.5px 0 0 2.5px; transform: rotate(45deg); }
.g-end:last-child::before { margin: 0 0 calc(5px * var(--k, 1)); transform: rotate(225deg); }
.g-c.ahead .g-end:first-child, .g-c.back .g-end:last-child { color: ${UI_COLORS.accent}; }
/* ------------------------------------------------------------ dial: the instrument itself is drawn by the HUD */
.g-c.dial { background: none; border-color: transparent; }
.g-c.dial.held { border-color: ${UI_COLORS.accent}; background: none; }
.g-c.dial svg, .g-c.dial .g-w { display: none; }
/* The strip is the HUD's; this is its place while there is no HUD. */
.g-c.strip { background: none; border-color: transparent; }
.g-c.strip svg, .g-c.strip .g-w { display: none; }
.glass.bare .g-c.strip { background: rgba(12, 18, 27, 0.62); border-color: rgba(200, 220, 245, 0.42); }
.glass.bare .g-c.strip svg, .glass.bare .g-c.strip .g-w { display: block; }
/* ------------------------------------------------------------ ring */
.g-ring { position: absolute; left: 0; top: 0; width: 0; height: 0; z-index: 3; }
.g-pick { position: absolute; width: calc(52px * var(--k, 1)); height: calc(44px * var(--k, 1)); margin: calc(-22px * var(--k, 1)) 0 0 calc(-26px * var(--k, 1)); display: flex; align-items: center; justify-content: center; border-radius: 10px; background: ${UI_COLORS.panelStrong}; border: 1.5px solid ${UI_COLORS.line}; font-weight: 600; }
.g-pick.none { opacity: 0.4; }
.g-pick.now { border-color: ${UI_COLORS.good}; color: ${UI_COLORS.good}; }
.g-pick.at { background: ${UI_COLORS.accent}; color: #04121a; }
`;
