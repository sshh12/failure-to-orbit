/**
 * The HUD on glass that is held in the hands. The desk's parts keep their look and lose their places: --u is set in points of
 * the screen, so a line of text is 13 points at the player's own size of text, and nothing a finger must hit is under 44.
 */
export const PHONE_CSS = /* css */ `
.hud[data-form] { --u: calc(7px * var(--k, 1) * var(--text, 1)); --pt: calc(1px * var(--k, 1)); --hit: 44px; }
.hud[data-form] :is(.lcol, .rcol, .bottom, .tr, .tc .alt, .helpbtn, .kbcap, .gpilot, .gkeys .hint) { display: none; }
.hud[data-form] button { min-height: var(--hit); min-width: var(--hit); touch-action: manipulation; }
/* (No key is named to somebody who has none. What is left names a control on the glass.) */
.hud[data-form] .kbd { display: none; font-size: max(11px, 0.95em); }
.hud[data-form] :is(.gkeys, .ggoals li) .kbd { display: inline-block; }
.hud .ph { display: none; }
.hud[data-form] .ph { display: contents; }
.hud[data-form] :is(.ph-strip, .ph-dial, .ph-cards, .ph-notes, .ph-sheet) { position: absolute; }

/* ---------------------------------------------------------------- strip */
.hud .ph-strip { display: flex; align-items: center; background: rgba(9, 14, 21, 0.86); border: 1px solid rgba(120, 150, 190, 0.42); border-radius: calc(10 * var(--pt)); padding: 0 calc(4 * var(--pt)); }
.hud .ph-read { flex: 1 1 0; display: flex; flex-direction: column; align-items: center; justify-content: center; line-height: 1.08; min-width: 0; height: 100%; contain: size layout style; white-space: nowrap; overflow: hidden; }
/* (The three are of one width, but for a number that is longer.) */
.hud .ph-strip > .ph-read { contain: layout style; min-width: max-content; }
.hud .ph-read + .ph-read { border-left: 1px solid rgba(170, 198, 235, 0.2); }
.hud .ph-read b { font-size: calc(16 * var(--pt) * min(var(--text, 1), 1.35)); font-weight: 600; }
.hud .ph-read span { font-size: max(11px, calc(10.5 * var(--pt) * min(var(--text, 1), 1.2))); color: var(--label); }
/* (The name that the cards call it by.) */
.hud .ph-more { order: 1; flex: 0 0 calc(32 * var(--pt)); height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; gap: calc(5 * var(--pt)); padding-bottom: calc(6 * var(--pt)); border-left: 1px solid rgba(170, 198, 235, 0.2); color: var(--accent); font-size: max(11px, calc(10.5 * var(--pt))); font-style: normal; font-weight: 600; line-height: 1.08; }
.hud .ph-more::before { content: ''; width: calc(8 * var(--pt)); height: calc(8 * var(--pt)); border: solid var(--accent); border-width: 0 calc(2 * var(--pt)) calc(2 * var(--pt)) 0; transform: rotate(45deg); }
.hud .ph-more::after { content: 'More'; }
.hud:is(.ph-open, :has(:is(.fr-list, .fr-say):not([hidden]))) .ph-more::before { transform: translateY(calc(4 * var(--pt))) rotate(225deg); }
.hud[data-kind] .ph-strip.lead { box-shadow: 0 0 0 3px rgba(85, 212, 255, 0.7); }

/* ---------------------------------------------------------------- dial */
.hud .ph-dial .ball { width: 100%; height: 100%; }
/* Which way to twist it, and a place to take hold of that goes there again and again. */
.hud .ph-round { position: absolute; z-index: 3; inset: 0; color: var(--accent); pointer-events: none; }
.hud .ph-round[hidden] { display: none; }
.hud .ph-round::before { content: ''; position: absolute; inset: 0; border-radius: 50%; border: calc(10 * var(--pt)) solid rgba(4, 10, 16, 0.8); }
.hud .ph-round.left { transform: scaleX(-1); }
/* (Held across, the ball is far from the left thumb: the way round begins and ends on the side it comes from.) */
.hud[data-form="wide"] .ph-round { transform: rotate(-45deg); }
.hud[data-form="wide"] .ph-round.left { transform: rotate(-45deg) scaleX(-1); }
/* Over the thumb, which hides the ball. */
.hud .ph-enough { position: absolute; z-index: 4; left: 50%; bottom: calc(100% + 6 * var(--pt)); transform: translateX(-50%); padding: calc(5 * var(--pt)) calc(12 * var(--pt)); border-radius: calc(14 * var(--pt)); background: var(--accent); color: #04121a; font-size: calc(15 * var(--pt)); font-weight: 700; white-space: nowrap; pointer-events: none; }
.hud .ph-enough[hidden] { display: none; }
.hud .ph-round svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
.hud .ph-here { color: #fff; animation: ph-here 2.2s ease-in-out infinite; }
.hud .ph-round.held .ph-here { display: none; }
@keyframes ph-here { 0%, 15% { transform: none; opacity: 1; } 70% { transform: rotate(84deg); opacity: 1; } 85%, 100% { transform: rotate(84deg); opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .hud .ph-here { animation: none; } }
.hud[data-form="tall"]:is(.ph-open, :has(:is(.fr-list, .fr-say):not([hidden]))) :is(.ph-dial, .ph-cards) { visibility: hidden; }

/* ---------------------------------------------------------------- card of the guide, notes */
/* (Their text has a size of its own: phone.ts.) */
.hud .ph-cards { --u: calc(7px * var(--k, 1) * var(--text, 1)); font-size: calc(var(--u) * 1.85); display: flex; flex-direction: column; gap: calc(6 * var(--pt)); overflow: hidden; }
.hud .ph-cards > * { flex: 0 1 auto; min-height: 0; }
.hud[data-form] .guide { position: static; width: 100%; display: flex; flex-direction: column; min-height: 0; }
.hud[data-form] .gcard { position: relative; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: calc(6 * var(--pt)) calc(50 * var(--pt)) calc(8 * var(--pt)) calc(10 * var(--pt)); background: rgba(12, 18, 27, 0.9); }
.hud[data-form] .gcard:has(.ggoal, .dk-scope, .gagain:not([hidden])) { pointer-events: auto; touch-action: pan-y; }
/* (What to do stands before the instrument: it is read first, and is there when the rest is not.) */
.hud[data-form] .gcard.dock { display: flex; flex-direction: column; align-items: flex-start; padding-right: calc(10 * var(--pt)); }
.hud[data-form] .gcard.dock > * { flex: none; }
.hud[data-form] .gcard.dock .dk-scope { order: 1; width: 100%; }
.hud[data-form] .gcard.dock .dk-do { order: 2; }
.hud[data-form] .ghead { font-size: max(11px, 0.78em); }
.hud[data-form] .gcard .ghead .gname { display: none; }
.hud[data-form] .gcard .gclose { position: absolute; right: 0; top: 0; padding: 0; border: 0; background: none; font-size: 1.25em; color: var(--accent); }
.hud[data-form] .gcard .gdots { margin: 0 0 calc(4 * var(--pt)); }
.hud[data-form] .gtitle { font-size: 1.12em; }
.hud[data-form] .gkeys { margin-top: calc(4 * var(--pt)); }
.hud[data-form] .gkeys .kbd { font-size: 1em; }
.hud[data-form] .ggoals { margin-right: calc(-40 * var(--pt)); }
/* (An opened choice has its own way back where the card has Hide.) */
.hud[data-form] .gcard:has(.ggoal[aria-expanded="true"]) > .ghead { display: none; }
.hud[data-form] .ggoals .ggoal[aria-expanded="true"] { align-items: center; }
.hud[data-form] .gbar { margin-top: calc(5 * var(--pt)); }
/* (Where the card is low the control's name stands beside the title and the words have the whole width under both; the sheet hides the guide. News takes the card's place while it lasts.) */
.hud[data-short] .gcard { pointer-events: auto; touch-action: pan-y; padding: calc(4 * var(--pt)) calc(10 * var(--pt)); }
.hud[data-short] .gcard:not(.dock) { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: calc(8 * var(--pt)); align-content: start; }
.hud[data-short] .gcard:not(.dock) > * { grid-column: 1 / -1; }
.hud[data-short] .gcard :is(.ghead, .gdots) { display: none; }
.hud[data-short] .gcard:not(.dock) > .gtitle { grid-area: 1 / 1; }
.hud[data-short] .gcard > .gkeys { grid-area: 1 / 2; align-self: start; margin: 0; }
.hud[data-short] .gcard > .gtext { margin-top: calc(1 * var(--pt)); line-height: 1.25; }
.hud[data-short] .ggoals { margin-right: 0; }
/* (Its choices stand side by side, all in sight.) */
.hud[data-short] .gcard:has(.ggoals:not([hidden]) .ggoal):not(:has(.ggoal[aria-expanded="true"])) > .gtext { display: none; }
.hud[data-tight] .ggoals:not(:has([aria-expanded="true"])) { flex-direction: row; gap: calc(6 * var(--pt)); margin-top: calc(4 * var(--pt)); }
.hud[data-tight] .ggoals:not(:has([aria-expanded="true"])) > * { flex: 1 1 0; min-width: 0; display: flex; }
.hud[data-tight] .ggoals .ggoal[aria-expanded="false"] { min-width: 0; padding: 2px calc(5 * var(--pt)); font-size: max(11px, 0.86em); line-height: 1.12; text-align: center; overflow: hidden; }
/* (On a small glass held upright the word on the line or the pause takes their room, and nothing is chosen meanwhile.) */
.hud[data-form="tall"][data-short]:has([data-app-status]:not([hidden])) .ggoals:not(:has([aria-expanded="true"])) { display: none; }
/* (How one of them is done: held across, as far as the sheet reaches while no news stands there; upright, down to the controls, under the news. Whoever reads it works them at the same time.) */
.hud[data-tight] .gcard:has(.ggoal[aria-expanded="true"]) { padding-right: calc(10 * var(--pt)); }
.hud[data-tight] .ggoals:has([aria-expanded="true"]) { margin: 0; }
.hud[data-tight] .ggoals:has([aria-expanded="true"]) ol { margin-top: 2px; line-height: 1.3; }
.hud[data-form="wide"][data-tight] .ph-cards:has(.gcard:not([hidden]) .ggoal[aria-expanded="true"]):not(:has(.dock:not([hidden]))):not(:has(~ .ph-notes :is(.gstep, .toast, .notice, .fr-line, .fr-prompt, [data-app-status]):not([hidden]))) { width: calc(var(--sx) - 18 * var(--pt) - env(safe-area-inset-left, 0px)) !important; }
.hud[data-tight]:is([data-form="wide"], [data-short]) .ggoals:has([aria-expanded="true"]) > div { display: grid; grid-template-columns: calc(92 * var(--pt)) minmax(0, 1fr); gap: calc(8 * var(--pt)); }
.hud[data-tight]:is([data-form="wide"], [data-short]) .ggoals .ggoal[aria-expanded="true"] { position: sticky; top: 0; align-self: start; flex-direction: column; align-items: flex-start; gap: 2px; padding: calc(5 * var(--pt)) calc(7 * var(--pt)); line-height: 1.15; }
.hud[data-form="tall"][data-short] .ph-cards:has(.gcard:not([hidden]) .ggoal[aria-expanded="true"]):not(:has(.dock:not([hidden]))) { z-index: 7; height: calc(var(--sh) - 78 * var(--pt)) !important; }
/* (While one says where to go nobody is shown what to do next.) */
.hud[data-form]:has(~ .goal .goal-panel:not([hidden])) .guide { display: none; }
/* (Nor while a burn is planned on the map: its panel stands where the card is, and only a strip of the card would look out.) */
:has(> .fto-map-panel:not([hidden])) > .hud[data-form] .guide { display: none; }
/* (And that panel makes way where the goals have the same place: two of them on one another can neither be read nor pressed.) */
:has(> .goal:not([data-form="desk"]) > .goal-panel:not([hidden])) > .fto-map-panel { display: none; }
/* (Without the room for it all: what to do, the dot, and the numbers one line has. Use on the glass is the button, and stands here only while there is no dot.) */
.hud[data-tight] .gcard.dock { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: calc(8 * var(--pt)); align-content: start; align-items: start; }
.hud[data-tight] .gcard.dock .gtitle { grid-area: 1 / 1; }
.hud[data-tight] .gcard.dock .gtext { grid-area: 2 / 1; }
.hud[data-tight] .gcard.dock .dk-scope { display: contents; }
.hud[data-tight] .gcard.dock .dk-scope svg { grid-area: 1 / 2 / 3; align-self: center; width: calc(54 * var(--pt) * min(var(--text, 1), 1.4)); height: auto; }
.hud[data-tight] .gcard.dock .dk-rows { grid-area: 3 / 1 / auto / -1; display: flex; gap: calc(9 * var(--pt)); white-space: nowrap; font-size: 0.92em; }
.hud[data-tight] .gcard.dock .dk-row { gap: 0.35em; }
.hud[data-tight] .gcard.dock :is(.dk-row:nth-child(3), .dk-row:nth-child(4), .dk-row:first-child > span) { display: none; }
.hud[data-tight] .gcard.dock .dk-do { grid-area: 1 / 2 / 3; align-self: center; margin: 0; }
.hud[data-tight] .gcard.dock .dk-scope:not([hidden]) + .gtext + .dk-do { display: none; }
.hud[data-form="tall"][data-short] .ph-cards:has(.toast, .fr-prompt:not([hidden])):not(:has(.gcard:not([hidden]) .ggoal[aria-expanded="true"])) .guide, .hud[data-short] .notice { display: none; }
.hud .ph-notes { display: flex; flex-direction: column; align-items: center; gap: calc(6 * var(--pt)); }
/* (The app's own line has its places for a desk in its style.) */
/* (With the HUD away it stands on the bare picture, in as many lines as it needs.) */
@media (pointer: coarse) { [data-app-status] { width: max-content; max-width: 94vw; white-space: normal !important; } }
.hud .ph [data-app-status] { width: auto; position: static !important; transform: none !important; flex: none !important; white-space: normal !important; max-width: 100%; }
/* (What holds the news has no box of its own: empty, it would take the gaps beside it from the card.) */
.hud[data-form] :is(.tc, .tc > :has(> .alt), .toasts, .fr-lines) { display: contents; }
.hud[data-form] :is(.toast, .notice, .fr-line) { align-self: center; }
.hud[data-form] .fr-plate { font-size: max(11px, 0.84em); }
.hud[data-form] .toast { max-width: 100%; padding: calc(5 * var(--pt)) calc(10 * var(--pt)); }
/* (Of several notes the newest two: there is no room for more over what one flies through.) */
.hud[data-form] .toast:nth-last-child(n + 3), .hud[data-form] .fr-line:nth-last-child(n + 3) { display: none; }
.hud[data-form] .fr-prompt { max-width: 100%; padding: calc(6 * var(--pt)) calc(10 * var(--pt)); gap: calc(8 * var(--pt)); }
.hud[data-form] .fr-feed { display: contents; }
/* (Upright what others say lies under what to do, over the picture, and takes no room from it. On a low card there is place for the newest line alone.) */
.hud[data-form="tall"] .ph-cards .fr-lines { order: 1; flex: none; display: flex; flex-direction: column; align-items: center; gap: calc(4 * var(--pt)); height: 0; margin-top: calc(-6 * var(--pt)); position: relative; top: calc(6 * var(--pt)); }
.hud[data-form="tall"] .fr-line { flex: none; }
.hud[data-form="tall"] .ph-cards:has(.fr-line) { overflow: visible; }
.hud[data-form="tall"] :is(.ph-cards .fr-lines:empty, .ph-cards.fitting .fr-lines) { display: none; }
.hud[data-form="tall"][data-short] .fr-line { max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.hud[data-form="tall"][data-short] .fr-line:nth-last-child(n + 2) { display: none; }

/* ---------------------------------------------------------------- the sheet, and lists of the same place */
.hud[data-form] :is(.ph-sheet, .fr-list, .fr-say) { left: var(--sx); top: var(--sy); right: auto; width: var(--sw); height: var(--sh); max-height: none; pointer-events: auto; overflow-y: auto; overscroll-behavior: contain; touch-action: pan-y; background: rgb(9, 13, 20); border: 1px solid rgba(120, 150, 190, 0.5); border-radius: calc(12 * var(--pt)); padding: calc(8 * var(--pt)); z-index: 6; }
/* (Out of the column it is written in: the HUD's root holds what is fixed.) */
/* (And seen while the card they may be written in is not.) */
.hud[data-form] :is(.fr-list, .fr-say) { position: fixed; z-index: 7; visibility: visible; }
/* (All of the list goes under the thumb, but for the way out of it.) */
.hud[data-form] .fr-list { gap: calc(6 * var(--pt)); }
.hud[data-form] .fr-list > * { flex: none; }
.hud[data-form] .fr-rows { overflow: visible; margin: 0; }
.hud[data-form] .fr-list > .ghead { position: sticky; top: calc(-8 * var(--pt)); z-index: 1; background: rgb(9, 13, 20); }
.hud .ph-sheet { display: none; }
.hud[data-form].ph-open .ph-sheet { display: block; }
/* (Above the page that asks where to.) */
.hud[data-form="tall"]:has(~ .goal[data-form="tall"] .goal-panel:not([hidden])) .ph-sheet { max-height: calc(55dvh - var(--sy) - 6px); }
.hud[data-form="tall"]:has(~ .goal[data-form="tall"] .goal-panel[data-kind="plan"]:not([hidden])) .ph-sheet { max-height: calc(38dvh - var(--sy) - 6px); }
/* (With a large text a word needs a wider key, and a row has fewer.) */
.hud .ph-acts { display: grid; grid-template-columns: repeat(auto-fill, minmax(calc(58 * var(--pt) * max(1, 0.66 * var(--text, 1))), 1fr)); gap: calc(6 * var(--pt)); }
.hud .ph-act { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; min-height: max(var(--hit), calc(48 * var(--pt))); padding: 3px 1px; font-weight: 600; font-size: max(11px, 0.86em); }
.hud .ph-act svg { width: calc(20 * var(--pt)); height: calc(20 * var(--pt)); }
.hud .ph-act.on { background: var(--good); border-color: var(--good); color: #04121a; text-shadow: none; }
.hud .ph-act.lead { border-color: var(--accent); box-shadow: 0 0 0 2px rgba(85, 212, 255, 0.6); }
.hud .ph-reads { display: grid; grid-template-columns: repeat(auto-fill, minmax(calc(96 * var(--pt) * var(--text, 1)), 1fr)); gap: calc(5 * var(--pt)); margin: calc(8 * var(--pt)) 0; }
.hud .ph-reads .ph-read { height: calc(38 * var(--pt) * var(--text, 1)); border: 1px solid rgba(120, 150, 190, 0.28); border-radius: calc(7 * var(--pt)); }
.hud .ph-reads .ph-read b { font-size: 1.08em; }
.hud .ph-reads .ph-read span { font-size: max(11px, 0.78em); }
.hud .ph-panels { display: flex; flex-direction: column; gap: calc(7 * var(--pt)); }
.hud[data-form] .ph-panels :is(.lcol, .rcol, .tr) { display: flex; position: static; width: 100%; max-height: none; }
.hud[data-form] .ph-panels .tr { flex-wrap: wrap; }
.hud[data-form] .ph-panels .ptitle { font-size: max(11px, 0.78em); }
.hud[data-form] .ph-panels :is(.ut, .sn, .meta, .dv, .full, .more, .sub, .pill, .lockline, .lbl, .warp-limit, .clock .rails) { font-size: max(11px, 0.82em); }
.hud[data-form] .ph-panels :is(.orbit, .warp button) { display: none; }
.hud[data-form] .ph-panels .stages { overflow: visible; }
.hud[data-form] .ph-panels .tile.next { min-height: var(--hit); }
.hud[data-form] .fr-row { grid-template-columns: minmax(0, 1fr); }
.hud[data-form] .fr-acts { grid-column: 1; grid-row: auto; flex-wrap: wrap; }
.hud[data-form] .fr-why { display: none; }

/* ---------------------------------------------------------------- the ship is lost; names over the ships */
.hud[data-form] .failed { width: min(92%, calc(430 * var(--pt))); max-height: 94%; overflow-y: auto; padding: calc(12 * var(--pt)) calc(14 * var(--pt)); top: 50%; pointer-events: auto; z-index: 8; }
.hud[data-form] .failed h2 { font-size: 1.7em; }
.hud[data-form] .failed .actions { flex-wrap: wrap; gap: calc(8 * var(--pt)); margin-top: calc(10 * var(--pt)); }
.hud[data-form].failed-state :is(.ph-strip, .ph-dial, .ph-cards, .ph-sheet) { visibility: hidden; }
.hud[data-form] .help { display: none; }
.hud:is([data-kind="interior"], .no-craft, .ph-noball) .ph-dial { display: none; }
`;
