/**
 * The HUD on glass that is held in the hands. The desk's parts keep their look and lose their places: --u is set in points of
 * the screen, so a line of text is 13 points at the player's own size of text, and nothing a finger must hit is under 44.
 */
export const PHONE_CSS = /* css */ `
.hud[data-form] { --u: calc(7px * var(--k, 1) * var(--text, 1)); --pt: calc(1px * var(--k, 1)); --hit: 44px; }
.hud[data-form] :is(.lcol, .rcol, .bottom, .tr, .tc .alt, .helpbtn, .kbcap, .gpilot, .gkeys .hint) { display: none; }
.hud[data-form] button { min-height: var(--hit); min-width: var(--hit); touch-action: manipulation; }
/* (No key is named to somebody who has none. What is left names a control on the glass.) */
.hud[data-form] .kbd { display: none; font-size: 0.95em; }
.hud[data-form] :is(.gkeys, .ggoals li) .kbd { display: inline-block; }
.hud .ph { display: none; }
.hud[data-form] .ph { display: contents; }
.hud[data-form] :is(.ph-strip, .ph-dial, .ph-cards, .ph-notes, .ph-sheet) { position: absolute; }

/* ---------------------------------------------------------------- strip */
.hud .ph-strip { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); align-items: center; background: rgba(9, 14, 21, 0.86); border: 1px solid rgba(120, 150, 190, 0.42); border-radius: calc(10 * var(--pt)); padding: 0 calc(4 * var(--pt)); }
.hud .ph-read { display: flex; flex-direction: column; align-items: center; justify-content: center; line-height: 1.08; min-width: 0; height: 100%; contain: size layout style; white-space: nowrap; overflow: hidden; }
.hud .ph-read + .ph-read { border-left: 1px solid rgba(170, 198, 235, 0.2); }
.hud .ph-read b { font-size: calc(17 * var(--pt) * min(var(--text, 1), 1.35)); font-weight: 600; }
.hud .ph-read span { font-size: calc(10.5 * var(--pt) * min(var(--text, 1), 1.2)); color: var(--label); }
.hud .ph-more { position: absolute; left: 50%; bottom: calc(-5 * var(--pt)); width: calc(34 * var(--pt)); height: calc(4 * var(--pt)); margin-left: calc(-17 * var(--pt)); border-radius: 4px; background: var(--accent); }
.hud[data-kind] .ph-strip.lead { box-shadow: 0 0 0 3px rgba(85, 212, 255, 0.7); }

/* ---------------------------------------------------------------- dial */
.hud .ph-dial .ball { width: 100%; height: 100%; }
.hud[data-form="tall"].ph-open :is(.ph-dial, .ph-cards) { visibility: hidden; }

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
.hud[data-form] .ghead { font-size: 0.78em; }
.hud[data-form] .gcard .ghead .gname { display: none; }
.hud[data-form] .gcard .gclose { position: absolute; right: 0; top: 0; padding: 0; border: 0; background: none; font-size: 1.25em; color: var(--accent); }
.hud[data-form] .gcard .gdots { margin: 0 0 calc(4 * var(--pt)); }
.hud[data-form] .gtitle { font-size: 1.12em; }
.hud[data-form] .gkeys { margin-top: calc(4 * var(--pt)); }
.hud[data-form] .gkeys .kbd { font-size: 1em; }
.hud[data-form] .ggoals { margin-right: calc(-40 * var(--pt)); }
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
.hud[data-form="tall"][data-short] .ph-cards:has(.toast, .fr-prompt:not([hidden])) .guide, .hud[data-short] .notice { display: none; }
.hud .ph-notes { display: flex; flex-direction: column; align-items: center; gap: calc(6 * var(--pt)); }
/* (The app's own line has its places for a desk in its style.) */
.hud .ph [data-app-status] { position: static !important; transform: none !important; flex: none !important; white-space: normal !important; max-width: 100%; }
.hud[data-form] .tc { position: static; transform: none; width: 100%; min-height: 0; gap: calc(5 * var(--pt)); }
.hud[data-form] .toasts { position: static; transform: none; width: auto; max-width: 100%; }
.hud[data-form] .toast { max-width: 100%; padding: calc(5 * var(--pt)) calc(10 * var(--pt)); }
/* (Of several notes the newest two: there is no room for more over what one flies through.) */
.hud[data-form] .toast:nth-last-child(n + 3), .hud[data-form] .fr-line:nth-last-child(n + 3) { display: none; }
.hud[data-form] .fr-prompt { max-width: 100%; padding: calc(6 * var(--pt)) calc(10 * var(--pt)); gap: calc(8 * var(--pt)); }
.hud[data-form] .fr-feed { display: contents; }
.hud[data-form] .fr-lines { align-items: center; min-height: 0; }

/* ---------------------------------------------------------------- the sheet, and lists of the same place */
.hud[data-form] :is(.ph-sheet, .fr-list, .fr-say) { left: var(--sx); top: var(--sy); right: auto; width: var(--sw); height: var(--sh); max-height: none; pointer-events: auto; overflow-y: auto; overscroll-behavior: contain; touch-action: pan-y; background: rgba(9, 13, 20, 0.985); border: 1px solid rgba(120, 150, 190, 0.5); border-radius: calc(12 * var(--pt)); padding: calc(8 * var(--pt)); z-index: 6; }
/* (Out of the column it is written in: the HUD's root holds what is fixed.) */
.hud[data-form] :is(.fr-list, .fr-say) { position: fixed; z-index: 7; }
.hud .ph-sheet { display: none; }
.hud[data-form].ph-open .ph-sheet { display: block; }
/* (With a large text a word needs a wider key, and a row has fewer.) */
.hud .ph-acts { display: grid; grid-template-columns: repeat(auto-fill, minmax(calc(58 * var(--pt) * max(1, 0.66 * var(--text, 1))), 1fr)); gap: calc(6 * var(--pt)); }
.hud .ph-act { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; min-height: max(var(--hit), calc(48 * var(--pt))); padding: 3px 1px; font-weight: 600; font-size: 0.86em; }
.hud .ph-act svg { width: calc(20 * var(--pt)); height: calc(20 * var(--pt)); }
.hud .ph-act.on { background: var(--good); border-color: var(--good); color: #04121a; text-shadow: none; }
.hud .ph-act.lead { border-color: var(--accent); box-shadow: 0 0 0 2px rgba(85, 212, 255, 0.6); }
.hud .ph-reads { display: grid; grid-template-columns: repeat(auto-fill, minmax(calc(96 * var(--pt) * var(--text, 1)), 1fr)); gap: calc(5 * var(--pt)); margin: calc(8 * var(--pt)) 0; }
.hud .ph-reads .ph-read { height: calc(38 * var(--pt) * var(--text, 1)); border: 1px solid rgba(120, 150, 190, 0.28); border-radius: calc(7 * var(--pt)); }
.hud .ph-reads .ph-read b { font-size: 1.08em; }
.hud .ph-reads .ph-read span { font-size: 0.78em; }
.hud .ph-panels { display: flex; flex-direction: column; gap: calc(7 * var(--pt)); }
.hud[data-form] .ph-panels :is(.lcol, .rcol, .tr) { display: flex; position: static; width: 100%; max-height: none; }
.hud[data-form] .ph-panels .tr { flex-wrap: wrap; }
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
.hud[data-kind="interior"] .ph-dial, .hud.ph-noball .ph-dial { display: none; }
`;
