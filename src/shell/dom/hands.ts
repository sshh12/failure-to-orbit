/**
 * THE MENU UNDER FINGERS. A page whose main pointer is a finger (a phone, a tablet) has the same menu at the glass's own
 * size: what is pressed is at least 44 points, text is as large as a phone's own, nothing lies under a notch or the home
 * bar, no key is named, and the way back is a button at the top left.
 *
 * Where the desk's frame has no room (`SMALL`: a phone, and a tablet held upright) the picture stands above the words, or
 * beside them when the glass is held sideways, and the hub's tabs stand at the foot, under the thumb. A tablet held sideways
 * keeps the desk's frame.
 */

const FINGERS = '(pointer: coarse)';
/** The frame of the desk (kit.ts) does not fit. */
const SMALL = '(max-width: 1023px), (max-height: 599px)';
const UPRIGHT = '(max-width: 1023px) and (orientation: portrait)';
const SIDEWAYS = '(max-width: 1023px) and (orientation: landscape), (max-height: 599px) and (orientation: landscape)';

/** The page is worked by fingers, by its screen and its pointer: whatever the device calls itself. */
export const byHand = (): boolean => typeof matchMedia === 'function' && matchMedia(FINGERS).matches;
let keyed = false;
/** There are keys to speak of: a desk's, or a keyboard beside the glass that has been used. */
export const hasKeys = (): boolean => keyed || !byHand();

/** The pages of the frame that are about what the picture shows. */
const PICTURED = ':is([data-screen="hub/play"], [data-screen="hub/hangar"], [data-screen^="deploy/"])';

export const HANDS_CSS = `
.sh-pic { display: none; }
@media ${FINGERS} {
.sh-root { --bar-top: calc(max(calc(7 * var(--u)), 52px) + var(--safe-top, 0px)); --bar-bottom: 0px; --bar-left: 56px; --foot: var(--safe-bottom, 0px); --tabs: 0px;
  touch-action: manipulation; -webkit-tap-highlight-color: transparent; -webkit-touch-callout: none; }
.sh-root[data-page="tab"] { --bar-left: 16px; }
.sh-root .sh-small-window, .sh-root .sh-key, .sh-root .sh-step, .sh-root .sh-step-sep, .sh-root [data-focus="tab-credits"], .sh-root button.sh-btn[data-focus="set-back"], .sh-root[data-screen="hub/play"] .sh-side { display: none; }
/* (The list of the keys, for whoever has them.) */
.sh-root .sh-keys .sh-key { display: inline-flex; }
/* (The page that leads to a flight says itself what the banners say over the picture, and "Settings" is the way back at the top.) */
/* A finger rests on nothing: what is lit is what it presses. (With a keyboard beside it, the focus is seen.) */
.sh-root:not([data-keys="true"]) .sh-is-control.sh-is-control.is-focus { box-shadow: none; }
.sh-root:not([data-keys="true"]) :is(.sh-row, .sh-card, .sh-btn:not(.sh-primary)).is-focus { background: var(--raise); }
.sh-root:not([data-keys="true"]) button.sh-tab.is-focus { color: var(--ink-2); }
.sh-root:not([data-keys="true"]) button.sh-tab.is-focus[aria-selected="true"] { color: var(--ink); }
.sh-root .sh-is-control.sh-is-control:not([aria-disabled="true"]):active { background: var(--raise-2); }
.sh-root button.sh-btn.sh-primary.is-focus:not([aria-disabled="true"]):active { background: #F7C27C; }

.sh-root button.sh-btn { min-height: 44px; padding-left: 16px; padding-right: 16px; }
.sh-root button.sh-seg-b { min-height: 44px; padding: 0 16px; }
.sh-root .sh-btns { gap: 12px; }
.sh-root .sh-tabs[role="tablist"] { gap: 0; }
.sh-root .sh-tabs[role="tablist"] .sh-tab { min-width: 44px; padding: 0 14px; justify-content: center; }
.sh-root .sh-row, .sh-root button.sh-row { min-height: 52px; }
.sh-root .sh-arrow { width: 48px; height: 44px; font-size: 24px; line-height: 1; border: 1px solid var(--line-2); border-radius: 2px; color: var(--accent); }
.sh-root .sh-arrow:active { background: var(--raise-2); }
.sh-root .sh-stepper { gap: 6px; }
.sh-root .sh-seg { display: flex; }
.sh-root button.sh-seg-b { flex: 1 1 auto; justify-content: center; text-align: center; }
/* (Under 16 px a phone enlarges the page when the field is pressed.) */
.sh-root .sh-field { min-height: 48px; padding: 0 14px; font-size: max(18px, var(--f-num)); }

/* The bottom bar is gone: the way back stands at the top left, and what the menu has to say lies over the list for a moment. */
.sh-root[data-chrome="frame"] .sh-bottombar { display: contents; }
.sh-root .sh-status { display: none; }
.sh-root .sh-status.sh-accent { display: block; position: absolute; z-index: 4; left: calc(16px + var(--safe-left, 0px)); right: calc(16px + var(--safe-right, 0px)); bottom: calc(92px + var(--foot) + var(--tabs)); max-width: 520px; padding: 12px 14px; background: rgb(24, 24, 26); border: 1px solid var(--line-2); border-left: 3px solid var(--accent); color: var(--ink); font-size: var(--f-body); letter-spacing: 0; text-transform: none; white-space: normal; pointer-events: none; }
.sh-root[data-chrome="frame"] .sh-prompts { position: absolute; left: var(--safe-left, 0px); top: var(--safe-top, 0px); height: calc(var(--bar-top) - var(--safe-top, 0px)); margin: 0; }
.sh-root[data-chrome="frame"] .sh-prompt:not([data-action="menu:back"]), .sh-root[data-page="tab"] .sh-prompts { display: none; }
.sh-root[data-chrome="frame"] button.sh-prompt { width: 56px; height: 100%; justify-content: center; font-size: 0; }
.sh-root[data-chrome="frame"] button.sh-prompt::before { content: ''; width: 13px; height: 13px; margin-left: 6px; border: solid var(--ink); border-width: 0 0 3px 3px; transform: rotate(45deg); }
.sh-root[data-chrome="frame"] button.sh-prompt:active { background: var(--raise-2); }
.sh-topbar { padding: var(--safe-top, 0px) calc(16px + var(--safe-right, 0px)) 0 calc(var(--bar-left) + var(--safe-left, 0px)); }
.sh-root[data-page="sub"] .sh-tabs { display: none; }
.sh-rail-foot { padding-bottom: calc(12px + var(--foot)); }
.sh-rail { padding-left: var(--safe-left, 0px); width: calc(var(--rail) + var(--safe-left, 0px)); }
.sh-stage { left: calc(var(--rail) + var(--safe-left, 0px)); }

/* (What a frame costs heads the list of what it can be spent on.) */
.sh-root .sh-scroll > .sh-estimate-cell { position: static; display: flex; max-width: none; min-height: 0; padding: 12px 14px; }
.sh-root .sh-scroll > .sh-estimate-cell > .sh-label { display: block; }
.sh-root .sh-turner { position: absolute; inset: 0; pointer-events: auto; touch-action: none; }
.sh-root .sh-turner > span { position: absolute; left: 12px; bottom: 12px; padding: 5px 9px; background: rgba(8, 10, 14, 0.8); color: var(--ink-2); font-size: 13px; pointer-events: none; }

/* On the way to the pad: what can be done is two buttons, apart. */
.sh-root[data-chrome="transit"] { --bar-bottom: calc(84px + var(--safe-bottom, 0px)); }
.sh-root[data-chrome="transit"] .sh-bottombar { display: contents; }
.sh-root[data-chrome="transit"] .sh-prompts { position: absolute; left: calc(16px + var(--safe-left, 0px)); right: calc(16px + var(--safe-right, 0px)); bottom: calc(16px + var(--safe-bottom, 0px)); flex-wrap: wrap-reverse; margin: 0; gap: 12px; }
.sh-root[data-chrome="transit"] button.sh-prompt { flex: 1 1 128px; max-width: 420px; min-height: 52px; padding: 4px 10px; justify-content: center; text-align: center; white-space: normal; line-height: 1.15; background: rgba(8, 10, 14, 0.94); border: 1px solid var(--line-2); border-radius: 2px; font-size: 15px; letter-spacing: 0.04em; }
.sh-root[data-chrome="transit"] button.sh-prompt:active { background: rgb(44, 42, 40); }
@media (max-width: 439px) { .sh-root[data-chrome="transit"]:has(button.sh-prompt:nth-of-type(3)) { --bar-bottom: calc(148px + var(--safe-bottom, 0px)); } }
/* (The words of where it goes stand above the buttons: what the menu has to say is at the top.) */
.sh-root[data-chrome="transit"] .sh-status.sh-accent { top: calc(12px + var(--safe-top, 0px)); bottom: auto; }
.sh-root .sh-transit { left: calc(16px + var(--safe-left, 0px)); right: calc(16px + var(--safe-right, 0px)); bottom: 16px; max-width: 460px; width: fit-content; }

.sh-root .sh-modal { padding: calc(12px + var(--safe-top, 0px)) calc(16px + var(--safe-right, 0px)) calc(12px + var(--safe-bottom, 0px)) calc(16px + var(--safe-left, 0px)); }
.sh-root .sh-dialog { width: min(560px, 100%); min-width: 0; max-height: 100%; overscroll-behavior: contain; }

/* A text that a row opened, below it. */
.sh-root .sh-below { display: flex; flex-direction: column; gap: 10px; padding: 12px 16px 18px; border-left: 3px solid var(--accent); background: var(--raise); }
.sh-below p { margin: 0; font-size: var(--f-body); line-height: 1.45; max-width: 68ch; }
.sh-below h3 { margin: 4px 0 0; font-size: var(--f-label); font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase; color: var(--accent); }

@media ${SMALL} {
.sh-root { --u: calc(8px * var(--sh-scale, 1)); --pad-x: 16px; --bar-top: calc(48px + var(--safe-top, 0px));
  --f-body: calc(16px * var(--sh-scale, 1)); --f-label: calc(13px * var(--sh-scale, 1)); --f-card: calc(22px * var(--sh-scale, 1)); --f-row: calc(19px * var(--sh-scale, 1)); --f-num: calc(19px * var(--sh-scale, 1)); }
/* The page's name stands in the bar, beside the way back. */
.sh-root .sh-titles { display: contents; }
.sh-root .sh-titles::after { display: none; }
.sh-root .sh-title { position: absolute; z-index: 1; top: var(--safe-top, 0px); left: calc(var(--bar-left) + var(--safe-left, 0px)); right: calc(16px + var(--safe-right, 0px)); height: 48px; line-height: 48px; font-size: calc(24px * min(var(--sh-scale, 1), 1.2)); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; pointer-events: none; }
.sh-root .sh-subtitle { flex: 0 0 auto; margin: 0; padding: 10px var(--pad-x) 9px; border-bottom: 1px solid var(--line); }
/* (An entrance that moved the page would take its name out of the bar with it.) */
.sh-root .sh-enter { animation-name: sh-fade; }
.sh-root .sh-who { font-size: var(--f-label); letter-spacing: 0.04em; gap: 14px; min-width: 0; }
.sh-root .sh-who b { max-width: 9em; }
.sh-root .sh-label, .sh-root .sh-card-kicker { letter-spacing: 0.08em; }
.sh-root .sh-scroll { gap: 14px; padding: 12px var(--pad-x) 20px; }
/* The foot of a list that goes on fades; the words of the desk's cue would lie over a line somebody reads. */
.sh-root .sh-more { height: 40px; font-size: 0; }
.sh-root .sh-row, .sh-root button.sh-row { padding: 8px 14px; column-gap: 12px; }
.sh-root .sh-row > .sh-mark.sh-none { display: none; }
.sh-root .sh-row > .sh-mark.sh-none + .sh-row-main { grid-column: 1 / 3; }
.sh-root .sh-row-main > .sh-clip { white-space: normal; }
.sh-root button.sh-btn { font-size: calc(15px * var(--sh-scale, 1)); letter-spacing: 0.04em; }
.sh-root button.sh-seg-b { font-size: calc(15px * var(--sh-scale, 1)); letter-spacing: 0.04em; }
.sh-root button.sh-btn.sh-primary { min-height: 58px; padding: 6px 16px; justify-content: center; text-align: center; font-size: calc(26px * var(--sh-scale, 1)); }
.sh-root button.sh-btn.sh-primary > span:first-child > * { white-space: normal; }
.sh-root button.sh-btn.sh-primary small { letter-spacing: 0.04em; font-size: var(--f-label); }
.sh-root .sh-rail-foot { padding: 12px 16px calc(12px + var(--foot)); gap: 10px; }
.sh-root .sh-rail-foot .sh-group { gap: 10px; }
/* (The card of the queue may be higher than the glass: its button stands, its words move.) */
.sh-root .sh-rail-foot:has(.sh-queue) { max-height: calc(100vh - var(--bar-top)); max-height: calc(100dvh - var(--bar-top)); overflow-y: auto; overscroll-behavior: contain; }
.sh-root .sh-queue > .sh-btns { position: sticky; bottom: calc(-12px - var(--foot)); padding: 8px 0; background: rgb(12, 14, 18); }
/* (An empty line keeps the height of the desk's chip.) */
.sh-root .sh-side [data-testid="queue-reason"][style*="hidden"] { display: none; }
/* What a value is for has the whole width, and its steps stand under it. */
.sh-root .sh-valuerow > :is(.sh-row-main, .sh-row-right) { grid-column: 1 / -1; }
.sh-root .sh-valuerow > .sh-row-right { margin-top: 8px; }
.sh-root .sh-valuerow .sh-stepper { display: flex; justify-content: space-between; }
.sh-root .sh-row:not(.sh-valuerow) .sh-row-right { max-width: min(44vw, 200px); white-space: normal; overflow-wrap: anywhere; }
.sh-root .sh-row-right small { white-space: normal; letter-spacing: 0.04em; text-transform: none; }
.sh-root .sh-stepper .sh-value { min-width: 3.6em; }
.sh-root .sh-readouts { gap: 12px 14px; }
.sh-root .sh-cards-2 { gap: 10px; }
.sh-root .sh-card-body { padding: 10px 12px 12px; }
.sh-root .sh-dialog { padding: 18px 18px 20px; gap: 14px; }
.sh-root .sh-dialog h2 { font-size: calc(26px * var(--sh-scale, 1)); }
.sh-root .sh-dialog .sh-btn { min-height: 48px; }
.sh-root .sh-reading { inset: 10px calc(10px + var(--safe-right, 0px)) calc(10px + var(--foot)) 10px; max-width: none; padding-top: 14px; }
.sh-root .sh-stage:has(.sh-side > *) .sh-reading { right: calc(10px + var(--safe-right, 0px)); }
/* The corner of the picture has the one thing to do with a craft; its burns are the desk's. */
.sh-root .sh-strip { display: contents; }
.sh-root .sh-strip > :not([data-focus="stages-apart"]):not(.sh-arrival) { display: none; }
.sh-root .sh-stagecell { position: absolute; right: calc(10px + var(--safe-right, 0px)); bottom: 10px; max-width: none; min-height: 44px; padding: 4px 14px; justify-content: center; }
.sh-root .sh-stagecell > .sh-label { display: none; }
.sh-root .sh-stagecell.sh-arrival { left: 10px; right: auto; padding: 0 12px; flex-direction: row; align-items: center; gap: 10px; min-height: 34px; background: rgba(8, 10, 14, 0.8); }
.sh-root .sh-map-scale { right: calc(12px + var(--safe-right, 0px)); bottom: 10px; }
}

/* The picture is a strip or a half of the glass: the map ends with it, and of the pads only the chosen one has room for its name. */
@media ${SMALL} {
.sh-root[data-chrome="frame"] .sh-stage { overflow: hidden; }
.sh-root[data-chrome="frame"] .sh-marker:not([data-on="true"]) span { display: none; }
}

@media ${UPRIGHT} {
.sh-root { --pad-x: max(16px, calc(50vw - 320px)); }
.sh-root[data-page="tab"] { --tabs: calc(54px + var(--safe-bottom, 0px)); --foot: 0px; }
.sh-root[data-chrome="frame"]:not([hidden]) { display: grid; grid-template: "bar" var(--bar-top) "stage" minmax(var(--hero, 0px), auto) "rail" minmax(0, 1fr) "tabs" var(--tabs) / minmax(0, 1fr); }
.sh-root[data-chrome="frame"]${PICTURED} { --hero: 27vh; }
.sh-root[data-chrome="frame"][data-screen="hub/play"] { --hero: clamp(104px, calc(100vh - 470px), 46vh); }
.sh-root[data-chrome="frame"] .sh-topbar { grid-area: bar; position: static; height: auto; }
.sh-root[data-chrome="frame"] .sh-stage { grid-area: stage; position: relative; inset: auto; }
.sh-root[data-chrome="frame"] .sh-rail { grid-area: rail; position: static; width: auto; min-height: 0; padding: 0; border: 0; border-top: 1px solid var(--line-2); }
.sh-root[data-chrome="frame"]:not(${PICTURED}) .sh-stage > :not(.sh-side):not(.sh-sr) { display: none; }
.sh-root[data-chrome="frame"]:not(${PICTURED}) .sh-rail { border-top: 0; }
.sh-root .sh-rail-foot:has(.sh-queue) { max-height: 100%; }
.sh-root[data-chrome="frame"] .sh-side { position: static; width: auto; min-width: 0; max-height: 34vh; overflow-y: auto; gap: 10px; }
.sh-root[data-chrome="frame"] .sh-side > * { margin: 0 12px; }
.sh-root[data-chrome="frame"] .sh-side > :first-child { margin-top: 10px; }
.sh-root[data-chrome="frame"] .sh-side > :last-child { margin-bottom: 10px; }
.sh-root[data-page="sub"] .sh-who, .sh-root[data-screen="hub/universe"] .sh-who, .sh-root:not([data-screen="hub/play"]) .sh-who b { display: none; }
.sh-root .sh-tabs[role="tablist"] { position: absolute; left: 0; right: 0; bottom: 0; z-index: 2; height: var(--tabs); padding: 0 calc(var(--pad-x) - 16px) var(--safe-bottom, 0px); gap: 0; background: rgb(12, 14, 18); border-top: 1px solid var(--line); }
.sh-root .sh-tabs[role="tablist"] .sh-tab { flex: 1 1 0; min-width: 0; padding: 0; font-size: calc(15px * min(var(--sh-scale, 1), 1.1)); letter-spacing: 0; }
.sh-root .sh-tabs[role="tablist"] .sh-tab[aria-selected="true"]::after { top: 0; bottom: auto; left: 12%; right: 12%; height: 3px; }
.sh-root .sh-dialog > .sh-btns { flex-direction: column; align-items: stretch; }
.sh-root .sh-dialog > .sh-btns > button.sh-btn { justify-content: center; text-align: center; flex: 0 0 auto; }
}

@media ${SIDEWAYS} {
.sh-root[data-page="tab"] { --bar-left: 4px; }
.sh-root[data-chrome="frame"]:not([hidden]) { display: grid; grid-template: "bar bar" var(--bar-top) "list stage" minmax(0, 1fr) "list foot" auto / minmax(calc(330px + var(--safe-left, 0px)), 53vw) minmax(0, 1fr); }
.sh-root[data-chrome="frame"] .sh-topbar { grid-area: bar; position: static; height: auto; gap: 16px; }
.sh-root[data-chrome="frame"] .sh-stage { grid-area: stage; position: relative; inset: auto; }
.sh-root[data-chrome="frame"] .sh-rail { display: contents; }
.sh-root[data-chrome="frame"] .sh-rail-body { grid-area: list; background: var(--plate); padding-left: var(--safe-left, 0px); border-right: 1px solid var(--line); pointer-events: auto; }
.sh-root[data-chrome="frame"] .sh-rail-body .sh-rail-body { grid-area: auto; background: none; padding: 0; border: 0; }
.sh-root[data-chrome="frame"] .sh-rail-foot { grid-area: foot; background: var(--plate); padding-right: calc(16px + var(--safe-right, 0px)); pointer-events: auto; }
.sh-root[data-chrome="frame"] .sh-side { left: 10px; right: calc(10px + var(--safe-right, 0px)); top: 10px; max-height: calc(100% - 20px); overflow-y: auto; width: auto; min-width: 0; }
.sh-root .sh-scroll { padding-bottom: calc(16px + var(--safe-bottom, 0px)); }
.sh-root .sh-tabs[role="tablist"] .sh-tab { padding: 0 12px; font-size: 17px; letter-spacing: 0.02em; }
.sh-root .sh-tabs[role="tablist"] .sh-tab[aria-selected="true"]::after { left: 12px; right: 12px; }
.sh-root[data-page="tab"] .sh-title, .sh-root[data-page="tab"] .sh-who b, .sh-root[data-page="sub"] .sh-who { display: none; }
.sh-root .sh-dialog { max-width: 620px; padding: 14px 18px 16px; gap: 10px; }
.sh-root .sh-dialog > .sh-btns { position: sticky; bottom: -16px; margin-bottom: -16px; padding: 6px 0 16px; background: rgb(12, 14, 18); }
.sh-root .sh-dialog > .sh-btns > .sh-primary { flex: 1 1 200px; min-height: 48px; }
}

/* ---- the first page and the page that leads to a flight (startScreen.ts) ---- */
.sh-pic { display: block; position: absolute; inset: 0; background-size: cover; background-position: center; transition: opacity 500ms linear; pointer-events: none; }
.sh-pic[data-drawn="true"] { opacity: 0; }
.sh-root[data-chrome="title"] { --veil: linear-gradient(180deg, rgba(4, 6, 9, 0.72) 0%, rgba(4, 6, 9, 0) 30%), linear-gradient(0deg, rgba(4, 6, 9, 0.94) 0%, rgba(4, 6, 9, 0.8) 22%, rgba(4, 6, 9, 0) 40%); }
.sh-root[data-chrome="title"] .sh-shade { background: var(--veil); }
.sh-root[data-chrome="title"] .sh-pic::after { content: ''; position: absolute; inset: 0; background: var(--veil); }
.sh-root .sh-title-mark { left: calc(20px + var(--safe-left, 0px)); top: calc(20px + var(--safe-top, 0px)); }
.sh-root .sh-title-load { min-width: 0; width: 190px; margin-top: 14px; }
.sh-root .sh-title-who { right: calc(20px + var(--safe-right, 0px)); top: calc(20px + var(--safe-top, 0px)); letter-spacing: 0.04em; line-height: 1.5; }
.sh-root .sh-begin { left: calc(20px + var(--safe-left, 0px)); right: calc(20px + var(--safe-right, 0px)); bottom: calc(56px + var(--safe-bottom, 0px)); transform: none; padding: 0; background: none; border: 0; display: flex; flex-direction: column; gap: 12px; letter-spacing: 0; white-space: normal; font-size: inherit; font-weight: inherit; }
.sh-root .sh-begin .sh-btn:not(.sh-primary) { min-height: 50px; background: rgba(8, 10, 14, 0.86); }
.sh-root .sh-title-foot { height: calc(44px + var(--safe-bottom, 0px)); padding: 0 calc(20px + var(--safe-right, 0px)) var(--safe-bottom, 0px) calc(20px + var(--safe-left, 0px)); background: none; border: 0; }
.sh-root .sh-title-foot > :last-child { display: none; }
.sh-root .sh-title-mark { text-shadow: 0 1px 10px rgba(4, 6, 9, 0.8); }
.sh-root .sh-title-load > .sh-label { color: var(--ink); }

.sh-start-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 12px; }
.sh-start-head h1 { flex: 1 1 100%; margin: 0; font-family: 'Barlow Condensed', Bahnschrift, system-ui, sans-serif; font-weight: 700; font-size: calc(28px * var(--sh-scale, 1)); line-height: 1; text-transform: uppercase; overflow-wrap: anywhere; }
.sh-start-head p { flex: 1 1 100%; margin: 0; color: var(--ink-2); }
.sh-start-new { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 4px; }
.sh-start-new .sh-label { flex: 1 1 auto; min-width: 0; }
.sh-start .sh-row-right { font-size: var(--f-body); color: var(--accent); letter-spacing: 0.02em; }
.sh-start .sh-plate { padding: 12px 14px; gap: 8px; }
.sh-start .sh-plate .sh-btns { margin-top: 2px; }
.sh-start .sh-links { gap: 10px; }
@media ${UPRIGHT} {
.sh-root[data-chrome="title"] .sh-stage { overflow: hidden; }
.sh-root[data-chrome="title"] .sh-pic { bottom: 104px; background-position: 35% 50%; }
.sh-root .sh-begin { max-width: 480px; }
.sh-root .sh-title-who { display: none; }
}
@media (orientation: landscape) {
/* The words have the left, the rocket the right. */
.sh-root[data-chrome="title"] { --words: calc(20px + var(--safe-left, 0px) + min(38vw, 420px)); --veil: linear-gradient(90deg, rgba(4, 6, 9, 0.94) 0%, rgba(4, 6, 9, 0.7) 38%, rgba(4, 6, 9, 0) 62%); }
.sh-root[data-chrome="title"] .sh-stage { left: calc(var(--words) + 12px); }
.sh-root[data-chrome="title"] .sh-pic::after { background: linear-gradient(90deg, rgb(4, 6, 9) 0%, rgba(4, 6, 9, 0) 34%); }
.sh-root .sh-title-mark, .sh-root .sh-begin, .sh-root .sh-title-foot { position: fixed; }
.sh-root .sh-begin, .sh-root .sh-title-load { right: auto; width: min(38vw, 420px); }
.sh-root .sh-title-foot { right: auto; width: 60vw; }
.sh-start .sh-row, .sh-start button.sh-row { min-height: 50px; padding-top: 6px; padding-bottom: 6px; }
}

@media ${SIDEWAYS} {
.sh-root .sh-title-who { display: none; }
.sh-root .sh-begin { flex-direction: row; }
.sh-root .sh-begin .sh-btn { flex: 1 1 0; width: auto; min-width: 0; min-height: 58px; }
/* (Between the name and the button there is room for the words at one size only.) */
.sh-root .sh-title-load { --f-body: 16px; font-size: 16px; }
}

/* A keyboard lies over the lower half: the field that is typed in, and what goes with it, has the rest. */
.sh-root[data-typing="true"] { --tabs: 0px; --foot: 0px; }
.sh-root[data-typing="true"][data-chrome="frame"] { --hero: 0px; }
.sh-root[data-typing="true"] .sh-tabs, .sh-root[data-typing="true"] .sh-stage > * { visibility: hidden; }
.sh-root[data-typing="true"][data-chrome="frame"] .sh-side { display: none; }
.sh-root[data-typing="true"] .sh-dialog > .sh-btns { position: static; margin-bottom: 0; }
}
`;

/** The least a keyboard takes of the page's height, px: less is a bar of the browser's that came or went. */
const KEYBOARD_PX = 120;

/**
 * Keeps the menu on what is free of the glass while a field is typed in: phones lay their keyboard over the page and tell
 * only the visual viewport. `changed`: the page is worked by something else now (a keyboard was folded away). Returns what ends it.
 */
export function followHands(root: HTMLElement, changed: () => void, win: Window = window): () => void {
  const stop = new AbortController();
  const on = { signal: stop.signal };
  win.matchMedia?.(FINGERS).addEventListener?.('change', changed, on);
  const view = win.visualViewport;
  const field = (): HTMLElement | null => (win.document.activeElement instanceof HTMLInputElement && root.contains(win.document.activeElement) ? win.document.activeElement : null);
  const fit = (): void => {
    if (!view) return;
    const at = field();
    const typing = root.dataset['typing'] === 'true';
    // (A press on a button takes the focus from the field: the page stands still under it until the keyboard has gone. What is enlarged is no keyboard.)
    const over = (at !== null || typing) && byHand() && win.innerHeight - view.height * view.scale > KEYBOARD_PX;
    if (!over && !typing) return;
    root.dataset['typing'] = String(over);
    root.style.top = over ? `${view.offsetTop}px` : '';
    root.style.bottom = over ? 'auto' : '';
    root.style.height = over ? `${view.height}px` : '';
    if (over) at?.scrollIntoView({ block: 'center' });
  };
  view?.addEventListener('resize', fit, on);
  view?.addEventListener('scroll', fit, on);
  root.addEventListener('focusin', fit, on);
  // (With a keyboard beside the glass the focus is seen; a finger rests on nothing.)
  win.addEventListener('keydown', () => {
    if (!byHand() || field() !== null) return;
    keyed = true;
    root.dataset['keys'] = 'true';
  }, { ...on, capture: true });
  win.addEventListener('pointerdown', () => void delete root.dataset['keys'], { ...on, capture: true });
  // (Safari lights what is pressed only on a page that listens for a touch.)
  root.addEventListener('touchstart', () => undefined, { ...on, passive: true });
  return () => stop.abort();
}
