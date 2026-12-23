/** Styles of the HUD's parts about other pilots (friends.ts), in the units and colours of hudStyles.ts. */
export const FRIENDS_CSS = /* css */ `
/* ---------------------------------------------------------------- time chip, pilots button */
.hud .fr-time { position: relative; }
.hud .fr-chip { background: var(--bg-strong); color: var(--text); box-shadow: var(--edge); }
.hud .fr-dot { width: 0.6em; height: 0.6em; border-radius: 50%; background: var(--caution); }
.hud .fr-time[data-live="true"] .fr-dot { background: var(--good); }
.hud .fr-time[data-live="false"] .fr-chip { border-color: rgba(255, 187, 77, 0.7); }
.hud .fr-home { background: var(--bg-strong); color: var(--accent); box-shadow: var(--edge); white-space: nowrap; }
.hud .fr-online { background: var(--bg-strong); box-shadow: var(--edge); }
.hud .fr-online .kbd { margin-left: 0.2em; }
.hud .fr-why { position: absolute; right: 0; top: calc(100% + var(--u) * 0.8); width: calc(var(--u) * 33); padding: calc(var(--u) * 1) calc(var(--u) * 1.4); visibility: hidden; z-index: 3; }
.hud .fr-time:hover .fr-why, .hud .fr-time[data-open="true"] .fr-why { visibility: visible; }
.hud .fr-why ol { margin: calc(var(--u) * 0.5) 0 0; padding-left: 1.4em; font-size: 0.9em; line-height: 1.4; }
.hud .fr-why li + li { margin-top: calc(var(--u) * 0.4); }

/* ---------------------------------------------------------------- pilot list */
/* Under the line of the prompt, which is wider than the gap beside it. The notices go lower while the list or the phrases
   stand beside them: over the instruments, between the guide and the list. */
.hud .tc { z-index: 3; }
.hud:has(.fr-list:not([hidden])) .toasts, .hud:has(.fr-say:not([hidden])) .toasts { position: absolute; left: 50%; top: calc(100vh - var(--gap) - var(--u) * 31); width: max-content; max-width: calc(var(--u) * 58); transform: translate(calc(-50% - var(--u) * 17), -100%); }
.hud .fr-list { position: absolute; right: calc(var(--rcol) + var(--gap) * 2); top: calc(var(--u) * 19.8); width: calc(var(--u) * 46); max-height: calc(100% - var(--u) * 50); display: flex; flex-direction: column; padding: calc(var(--u) * 0.8) calc(var(--u) * 1.2) calc(var(--u) * 1); z-index: 2; }
.hud .fr-rows { overflow-y: auto; margin: calc(var(--u) * 0.6) 0; }
.hud .fr-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: calc(var(--u) * 1); align-items: center; padding: calc(var(--u) * 0.6) 0; border-top: 1px solid var(--line); }
.hud .fr-who { display: flex; align-items: baseline; gap: 0.7em; }
.hud .fr-who b { font-size: 1.08em; }
.hud .fr-when { font-size: 0.86em; color: var(--label); white-space: nowrap; }
.hud .fr-when.now { color: var(--good); }
.hud .fr-when.ahead { color: var(--accent); }
.hud .fr-when.behind { color: var(--caution); }
.hud .fr-what { grid-column: 1; font-size: 0.88em; color: var(--label); overflow-wrap: anywhere; }
.hud .fr-acts { grid-column: 2; grid-row: 1 / span 2; display: flex; gap: calc(var(--u) * 0.6); }
.hud .fr-acts button { font-weight: 600; padding: calc(var(--u) * 0.35) calc(var(--u) * 0.9); }
.hud .fr-target.on { border-color: rgba(255, 91, 214, 0.8); background: rgba(255, 91, 214, 0.22); }
.hud .fr-meet, .hud .fr-yes { border-color: var(--accent); background: rgba(85, 212, 255, 0.2); }
.hud .fr-note { margin: calc(var(--u) * 0.4) 0; font-size: 0.92em; line-height: 1.35; color: var(--label); }
.hud .fr-foot { display: flex; align-items: center; gap: calc(var(--u) * 1); border-top: 1px solid var(--line); padding-top: calc(var(--u) * 0.8); }
.hud .fr-invite { flex: none; padding: calc(var(--u) * 0.45) calc(var(--u) * 1.1); }
.hud .fr-link { flex: 1; min-width: 0; font: inherit; font-size: 0.86em; color: var(--text); background: rgba(255, 255, 255, 0.07); border: 1px solid var(--line); border-radius: calc(var(--u) * 0.4); padding: 0.25em 0.5em; pointer-events: auto; user-select: text; }

/* ---------------------------------------------------------------- prompt card */
.hud .fr-prompt { display: flex; align-items: center; gap: calc(var(--u) * 1.6); padding: calc(var(--u) * 0.9) calc(var(--u) * 1.4); border-left: calc(var(--u) * 0.45) solid var(--accent); max-width: calc(var(--u) * 64); }
.hud .fr-ask { font-size: 1.05em; font-weight: 600; line-height: 1.3; }
.hud .fr-prompt .fr-acts { flex: none; }
.hud .fr-yes .kbd { margin-left: 0.5em; }

/* ---------------------------------------------------------------- feed and phrases */
/* Beside the altimeter: the band the scene's subject never stands in. */
.hud .fr-feed { position: absolute; left: calc(var(--lcol) + var(--gap) * 2); top: var(--gap); width: calc(var(--u) * 42); display: flex; flex-direction: column; align-items: flex-start; gap: calc(var(--u) * 0.8); }
.hud .fr-lines { display: flex; flex-direction: column; align-items: flex-start; gap: calc(var(--u) * 0.35); max-width: 100%; }
/* (The prompt reaches over the end of a long line: with one, the newest lines stand above it, and the phrases under it.) */
.hud:has(.fr-prompt:not([hidden])) .fr-line:nth-last-child(n + 4) { display: none; }
.hud:has(.fr-prompt:not([hidden])) .fr-feed:has(.fr-say:not([hidden])) .fr-lines { min-height: calc(var(--u) * 17.6); }
.hud .fr-line { background: rgba(12, 17, 25, 0.78); border-radius: calc(var(--u) * 0.5); padding: calc(var(--u) * 0.25) calc(var(--u) * 0.9); font-size: 0.92em; line-height: 1.3; color: #d3deec; animation: hud-toast-in 160ms ease-out; }
.hud .fr-line.said { background: var(--bg-strong); box-shadow: var(--edge); color: var(--text); font-size: 1em; }
.hud .fr-line.said b { color: var(--accent); }
.hud .fr-say { width: 100%; padding: calc(var(--u) * 0.8) calc(var(--u) * 1.1) calc(var(--u) * 1); }
.hud .fr-say .ghead { justify-content: flex-start; gap: 0.7em; }
.hud .fr-to { text-transform: none; letter-spacing: 0; font-size: 1.15em; }
.hud .fr-to .kbd { margin-left: 0.6em; }
.hud .fr-phrases { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: calc(var(--u) * 0.4); margin-top: calc(var(--u) * 0.7); }
.hud .fr-phrase { text-align: left; font-size: 0.92em; padding: calc(var(--u) * 0.35) calc(var(--u) * 0.6); }
.hud .fr-phrase .kbd { margin-right: 0.6em; }

/* ---------------------------------------------------------------- target */
.hud .lcol .fr-aim { --st: rgba(255, 91, 214, 0.8); }
.hud .fr-aim .ptitle .gclose { font-size: 0.95em; letter-spacing: 0; text-transform: none; }
.hud .fr-tname { font-weight: 700; font-size: 1.05em; line-height: 1.25; overflow-wrap: anywhere; }
.hud .fr-ports { margin-top: calc(var(--u) * 0.4); font-size: 0.9em; }

/* ---------------------------------------------------------------- nameplates */
.hud .fr-plates { position: absolute; inset: 0; }
.hud .fr-plate { position: absolute; left: 0; top: 0; display: flex; flex-direction: column; align-items: center; padding: calc(var(--u) * 0.2) calc(var(--u) * 0.7); border-radius: calc(var(--u) * 0.5); background: rgba(8, 12, 19, 0.66); font-size: 0.84em; line-height: 1.22; white-space: nowrap; text-shadow: 0 0 0.25em #000, 0 0.05em 0.1em #000; }
.hud .fr-plate b { font-size: 1.08em; letter-spacing: 0.02em; }
.hud .fr-plate span { color: #d3deec; }
.hud .fr-plate[data-tone="parked"] { background: rgba(8, 12, 19, 0.5); }
.hud .fr-plate[data-tone="parked"] b { font-weight: 500; color: #c3d0df; }
.hud .fr-plate[data-tone="pilot"] { box-shadow: 0 0 0 1px rgba(85, 212, 255, 0.55); }
.hud .fr-plate[data-tone="target"] { box-shadow: 0 0 0 1px rgba(255, 91, 214, 0.9); }
.hud .fr-mark { position: absolute; left: calc(var(--u) * -0.45); top: calc(var(--u) * -0.45); width: calc(var(--u) * 0.9); height: calc(var(--u) * 0.9); border: 1px solid #eaf3ff; border-radius: 50%; box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.6), inset 0 0 0 1px rgba(0, 0, 0, 0.6); }
.hud .fr-arrow { position: absolute; left: 0; top: 0; }
.hud .fr-arrowhead { position: absolute; left: calc(var(--u) * -1.3); top: calc(var(--u) * -1.3); width: calc(var(--u) * 2.6); height: calc(var(--u) * 2.6); background: #ff5bd6; clip-path: polygon(100% 50%, 25% 8%, 42% 50%, 25% 92%); }
.hud .fr-arrow .fr-plate { transform: translate(-50%, calc(var(--u) * 1.6)); }

.hud.failed-state .fr-list, .hud.failed-state .fr-say, .hud.failed-state .fr-prompt { display: none; }
.hud.help-open .fr-feed, .hud.help-open .fr-list, .hud.help-open .fr-plates { visibility: hidden; }
`;
