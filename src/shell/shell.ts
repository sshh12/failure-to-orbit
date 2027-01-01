/**
 * The shell: the state machine, the screens, the menu's keys, spatial focus, the history trap
 * and the plates' scrim, over the live canvas.
 *
 *   const shell = createShell(deps);            // the title appears at once and reports the boot progress
 *   every frame:  shell.update(realDt);         // text at most at 10 Hz; markers and scrim while things move
 *   host -> shell: transitStatus(text), handOver(), left(), openFlightMenu(), flightEnded(end), gatePassed(), booted()
 *   shell -> host: deps.intent(...)             // the hero's framing, the input context, the transit, leave, capture
 *
 * A SCREEN IS NEVER REBUILT UNDER THE PLAYER'S HANDS. Stores change many times a second in a live universe; a
 * change marks the text as stale, and at the text clock (10 Hz) the screen patches its own nodes in place
 * (`ScreenView.live`). Only a change of STRUCTURE (`ScreenView.key`: other rows, another phase) rebuilds, and
 * that waits while a pointer is pressed or a text field is in use; a rebuild keeps the focus and every scroll
 * position.
 *
 * ONE OWNER OF A LAUNCH REQUEST. Each session has one `SpawnFlow` for the life of the shell. A pending request
 * follows the player through the menu as a visible chip (craft, site, place, estimated wait, Leave). Its seat
 * always leads to the pad: at once from the briefing that waited for it, and through the "Your pad is ready"
 * card anywhere else, for as long as the rules hold a seated craft nobody has flown to (`pads.reservationHold`,
 * counted from the seat; then the directory rolls it back and the card says so). Another launch, or
 * Practice, while one waits is cancel-then-spawn after a confirmation that names the waiting request.
 *
 * MODAL CARDS (the recovery code, confirmations, the ready pad, the explanation of a flight the host ended)
 * lock the machine: no tab, no Back and no banner action leaves them.
 *
 * Keys. In the menu and transit contexts the shell reads `keydown` through the context tables it was given
 * (src/input/contexts.ts): Control, Alt or Meta chords are never the game's, and a key of an input method's
 * composition is never an action. In flight the keys are the flight table's; the host calls `openFlightMenu()`
 * on its `flightMenu` action. The browser's Back and the mouse's back button are menu-back (a history entry is
 * kept from the first key or pointer press, so Back does not leave the page).
 *
 * A closed menu costs nothing and moves no pixel: in flight the root is hidden, no element is over the canvas,
 * the scrim rectangles are published empty once, and a store change only sets a flag.
 */
import type { SpawnRequest } from '@/core/contracts/session';
import { padLocationOf } from '@/core/defs/sites';
import { showWarmRoots, type WarmState } from '@/core/ui/warmRoots';
import { pageStorage, readPrefs, writePrefs, type MenuPrefs } from './prefs';
import { calibrateScreen, recoverCard, recoveryCodeCard, settingsScreen } from './settingsScreen';
import { progressWords, type SettingsSection } from './settingsView';
import { coastFor, mapPath, scaleBar, siteMapOf } from './siteMap';
import { byHand, followHands, hasKeys } from './dom/hands';
import { activate, byFocusId, clipText, el, focusable, installShellStyles, keyCap, nextInDirection, playerText, refreshScrollCues, revealInScroll, scrimRectsOf, setText, windowTooSmall as tooSmall, type Direction, type ScrimRect } from './dom/kit';
import { identityLocked, identityScreen, needsIdentity, newIdentityFlow, replacedCodeFlow, type IdentityFlow } from './identity';
import { LINK_DOT_CLASS, linkReachable, linkTone, linkWords } from './link';
import { createShellMachine, DEPLOY_STEPS, HUB_TABS, stateName, type DeployStep, type HubTab, type ShellEvent, type ShellMachine, type ShellState } from './machine';
import { ArrivalLine, heroDrawn } from './heroArrival';
import { delayWords } from './notices';
import { formatSpan, isNever } from './rulesView';
import * as S from './screens';
import * as M from './screensMore';
import { grantedRequest } from './pads';
import { newStart, startScreen, startTitle } from './startScreen';
import { createSpawnFlow, padIsBooked, sameRequest, type SpawnFlow, type SpawnPhase } from './spawnFlow';
import type { ComesIn, FlightEnd, ShellDeps, ShellSession, WatchedFrom } from './types';

/** The HUD's text refresh rate: live text on the menu changes at most this often (frontend-ux 4.11). */
const TEXT_HZ = 10;
/**
 * The dive's wall map: all of it while a kilometre spans less than the first share of the free area's height, none
 * once it spans the second (the camera is then within two kilometres and the floodlit pad is the picture: with a
 * map that left earlier, the dive crossed a black frame with one dot in it).
 */
const MAP_FULL_KM_SHARE = 0.2;
const MAP_GONE_KM_SHARE = 0.65;
/** The steps of latitude the map's scale is measured over, shortest first, deg (about 55 m, 550 m, 5.5 km on the Earth), and the pixels a step must span to be the measure. */
const MAP_SCALE_STEPS_DEG = [0.0005, 0.005, 0.05] as const;
const MAP_SCALE_MIN_PX = 12;
/** The scale bar is at most this share of the free area's width. */
const MAP_SCALE_MAX_SHARE = 0.18;
/** A crossing's label stands this far right of and above its crossing, px; one that would come this close to a pad's marker (x, y) is left out. */
const MAP_LABEL_OFFSET = 7;
const MAP_LABEL_CLEAR = { left: 150, right: 280, y: 60, scale: 16 };
/** The keys that act while a text field has the focus (they leave it or confirm it); every other key types. */
const TEXT_FIELD_KEYS: ReadonlySet<string> = new Set(['Enter', 'NumpadEnter', 'Escape', 'ArrowUp', 'ArrowDown']);
/** Seconds after a change during which the scrim follows the plates every frame (the enter animation, a scroll). */
const SCRIM_FOLLOW_S = 0.6;
/** Seconds a result line stays in the bottom bar. */
const NOTE_S = 6;
/** Seconds after the menu has said that a held pad lapsed during which the directory's roll-back notice for it is not shown again. */
const LAPSE_ECHO_S = 30;
/**
 * A card the menu opens BY ITSELF (the ready pad, a notice) takes no key and no click for this long, s: the key
 * the player was pressing for the screen under it is not the card's answer (review 2, N5).
 */
const UNBIDDEN_CARD_DEAF_S = 0.4;
/** A card whose command has not answered after this long says so and lets Esc stop waiting, s (review 2, N11). */
const CARD_PATIENCE_S = 8;
/** Keys that are never "any key" on the title: the browser's and the system's own. */
const NOT_ANY_KEY = /^(Tab|F\d{1,2}|Shift(Left|Right)|Control(Left|Right)|Alt(Left|Right)|Meta(Left|Right)|OS(Left|Right)|CapsLock|NumLock|ScrollLock|ContextMenu|PrintScreen|Pause|Audio.*|Media.*|Browser.*|Launch.*)$/;

export interface Shell {
  readonly machine: ShellMachine;
  /** The owner of the active session's launch request. */
  readonly spawn: SpawnFlow;
  /** Run a menu or transit action as its key would (tests, on-screen prompts). True when something handled it. */
  action(action: string): boolean;
  update(realDt: number): void;
  booted(): void;
  gatePassed(): void;
  /** Words of the transit's status line (gates and holding drift), null to clear; `holding` = the camera is in its holding drift. */
  transitStatus(text: string | null, holding: boolean): void;
  /** The transit has handed over to the flight rig: control is enabled. */
  handOver(): void;
  /** Straight into a ship of the player's, from the title too (the page was loaded anew under its flight). False while the menu cannot. */
  takeUp(vesselId: string, name: string): boolean;
  /** The same for a player who was on foot. */
  comeIn(to: ComesIn): boolean;
  /** The reverse transit is back at the menu. */
  left(): void;
  openFlightMenu(): void;
  /**
   * The HOST ended the flight (the player did not leave it): a pad roll-back after the longest stay, a takeover
   * by another tab, a destroyed vessel, a session lost in flight, a refused resume. The camera rises back (the
   * host calls `left()` when it has, as after a leave) and a card explains what happened, with the rules' numbers.
   */
  flightEnded(end: FlightEnd): void;
  /** A question of the host's: a card over the menu, once no other is open. Another one, or null, takes it back. */
  ask(card: S.ModalSpec | null): void;
  /** The code that replaced the recovery code a card of the host's took: shown until the player has saved it (null: it did not arrive). */
  showNewCode(code: string | null): void;
  /** The ship was lost and the player flies the same one again: a new launch, straight to the pad. */
  flyAgain(lost: { vehicleId: string; name: string }): void;
  /** The element id that has the focus (test hook). */
  focused(): string | null;
  /** State, focus, the scrim rectangles last published, the open card (test hook: window.__shell). */
  hooks(): { state: string; main: string; side: readonly string[]; focus: string | null; scrimRects: number; spawn: string; practice: boolean; textRefreshes: number; screenChanges: number; rebuilds: number; modal: string | null; /** False while the open card takes no key yet (a card the menu opened by itself, in its first moment) or waits for its command's answer. */ modalReady: boolean; /** A seat waits for the player to go to it (the ready pad: state, whether or not its card is open). */ padReady: boolean; lock: string | null; chip: boolean; /** The page of Settings in view ('list' = its list), or null when Settings is not. */ settings: string | null; /** The next screens rastered ahead while the title stands (shell-menu-12): 'off' (the host said no), 'waiting' (for the title's first text tick), 'loading' (their pictures), 'shown' (in the page, rastered and not drawn), 'done'; the screens, their pictures, and when (the page's clock, ms) they went in and came out. */ warm: { state: string; screens: string[]; pictures: number; shownAt: number | null; removedAt: number | null } };
  dispose(): void;
}

interface OpenModal {
  spec: S.ModalSpec;
  remove: { text: string; run(): void } | null;
  root: HTMLElement;
  field: HTMLInputElement | null;
  error: HTMLElement;
  live: HTMLElement;
  busy: boolean;
  /** When the card's command was sent (performance.now ms), and whether it has waited so long that Esc may stop waiting. */
  busySince: number;
  stoppable: boolean;
  /** A card the menu opened by itself: no key cap on its destructive action, and no key or click before `armedAt` (performance.now ms). */
  unbidden: boolean;
  armedAt: number;
  /** True when the machine was locked by this card (the identity lock is the identity screen's own). */
  locked: boolean;
  /** The control that had the focus when the card opened: it has it again when the card closes. */
  returnTo: string | null;
}

export function createShell(deps: ShellDeps): Shell {
  installShellStyles();
  const machine = createShellMachine();
  // What the menu remembers between visits (review finding 31): read once, written when it changes. What the
  // host states for this page (a size, less motion) wins over what is stored.
  const storage = deps.storage === undefined ? pageStorage() : deps.storage;
  const stored = readPrefs(storage);
  let uiScale = deps.uiScale ?? stored.uiScale ?? 1;
  /** "Less motion" as the player set it by hand (stored); null = the system's preference decides. */
  let reducedChosen: boolean | null = stored.reducedMotion ?? null;
  let codeOffered = stored.codeOffered ?? false;
  let reduced = deps.reducedMotion ?? reducedChosen ?? (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);
  const root = el('div', 'sh-root');
  root.dataset['shell'] = '';
  const applyLook = (): void => {
    root.style.setProperty('--sh-scale', String(uiScale));
    root.dataset['motion'] = reduced ? 'reduced' : 'full';
  };
  applyLook();
  const shade = el('div', 'sh-shade');
  const stage = el('div', 'sh-stage');
  const stageBody = el('div', '');
  const side = el('div', 'sh-side');
  stage.append(stageBody, side);
  // THE STAGE SAYS WHAT IS ARRIVING (heroArrival.ts): one quiet cell in the stage's own strip - the screen's strip
  // where it has one (it takes the STAGES card's place), else a strip of its own at the stage's foot. Its words are
  // hidden from assistive technology; the polite status below says once what is on its way.
  const arrival = new ArrivalLine();
  const arrivalWhat = el('span', 'sh-row-main sh-clip', '');
  const arrivalShare = el('span', 'sh-num', '');
  const arrivalCell = el('div', 'sh-stagecell sh-arrival', el('span', 'sh-label', 'Arriving'), arrivalWhat, arrivalShare);
  arrivalCell.dataset['testid'] = 'hero-arrival';
  arrivalCell.setAttribute('aria-hidden', 'true');
  const arrivalStrip = el('div', 'sh-strip');
  const arrivalSaid = el('div', 'sh-sr');
  arrivalSaid.setAttribute('role', 'status');
  arrivalSaid.setAttribute('aria-live', 'polite');
  arrivalSaid.dataset['testid'] = 'hero-arrival-status';
  stage.append(arrivalSaid);
  let arrivalKey: string | null = null;
  const topbar = el('div', 'sh-topbar');
  topbar.dataset['scrim'] = '';
  const barLeft = el('div', 'sh-tabs');
  const who = el('div', 'sh-who');
  topbar.append(barLeft, who);
  const rail = el('div', 'sh-rail');
  rail.dataset['scrim'] = '';
  const railBody = el('div', 'sh-rail-body');
  const railFoot = el('div', 'sh-rail-foot');
  rail.append(railBody, railFoot);
  const bottombar = el('div', 'sh-bottombar');
  bottombar.dataset['scrim'] = '';
  const status = el('div', 'sh-status');
  const prompts = el('div', 'sh-prompts');
  bottombar.append(status, prompts);
  const modalLayer = el('div', 'sh-modal');
  modalLayer.setAttribute('role', 'dialog');
  modalLayer.setAttribute('aria-modal', 'true');
  root.append(shade, stage, topbar, rail, bottombar, modalLayer, el('div', 'sh-small-window', 'Make the window larger to play'));
  deps.root.append(root);

  const practiceOn = (): boolean => machine.state().side.includes('practice');
  const session = (): ShellSession => (practiceOn() && deps.practice ? deps.practice : deps.lobby);
  // One flow per session for the life of the shell: the owner of that session's launch request.
  const lobbyFlow = createSpawnFlow(deps.lobby.universe, deps.lobby.stores);
  const practiceFlow = deps.practice ? createSpawnFlow(deps.practice.universe, deps.practice.stores) : null;
  const flow = (): SpawnFlow => (practiceOn() && practiceFlow ? practiceFlow : lobbyFlow);

  const sel: S.Selection = { vehicleId: null, siteId: null, padId: null, slot: { kind: 'live' }, friend: null, craftName: stored.craftName ?? '', startView: stored.startView ?? 'chase', shipId: null, exploded: false, topic: null };
  /** The page of Settings that is open (null = its list), and the one that was open last (the list's focus; kept between visits). */
  let settingsPage: SettingsSection | null = null;
  let lastSettingsPage: SettingsSection | null = stored.section ?? null;
  /** The calibration while it runs: its last progress in words. */
  let calibrating: { words: string } | null = null;
  let lastPrefs = '';
  /** The next screens rastered ahead (`warmAhead`): where that stands, for the test hook. */
  const warm: WarmState & { screens: string[]; pictures: number } = {
    state: deps.warmAhead === false || byHand() ? 'off' : 'waiting',
    roots: 0,
    screens: [],
    pictures: 0,
    shownAt: null,
    removedAt: null,
  };
  /** Takes the warm roots out at once (src/core/ui/warmRoots.ts `showWarmRoots`); null before they went in. */
  let endWarm: (() => void) | null = null;
  const savePrefs = (): void => {
    const st = machine.state();
    const prefs: Partial<MenuPrefs> = { tab: st.main === 'hub' ? st.tab : (stored.tab ?? 'play'), startView: sel.startView, craftName: sel.craftName.slice(0, S.NAME_MAX), uiScale };
    if (lastSettingsPage !== null) prefs.section = lastSettingsPage;
    if (reducedChosen !== null) prefs.reducedMotion = reducedChosen;
    if (codeOffered) prefs.codeOffered = true;
    const text = JSON.stringify(prefs);
    if (text === lastPrefs) return;
    lastPrefs = text;
    if (prefs.tab !== undefined) stored.tab = prefs.tab;
    writePrefs(storage, prefs);
  };
  let transitText: string | null = null;
  let transitRequest: SpawnRequest | null = null;
  let resumeName: string | null = null;
  let holding = 0;
  let isHolding = false;
  let view: S.ScreenView | null = null;
  let builtKey = '';
  let focusId: string | null = null;
  const focusMemory = new Map<string, string>();
  /** A rebuild is wanted: by a change of state or the screen itself (`byScreen`), or by a store (it then waits for hands off). */
  let dirty = true;
  let byScreen = true;
  /** A store changed: the live text is stale. */
  let stale = true;
  let textClock = 0;
  let textRefreshes = 0;
  let screenChanges = 0;
  let rebuilds = 0;
  let scrimFollow = 0;
  let lastScrim = '';
  let lastScrimCount = 0;
  let overlayPanel: 'controls' | 'rules' | 'settings' | null = null;
  let identityFlow: IdentityFlow = newIdentityFlow();
  const start = newStart(deps.lobby.stores);
  /** A recovery code the server has made and the player has not seen yet: it is shown in the hub, as soon as no card is open there. */
  let newCode: { code: string; why: 'recovered' | 'renewed' } | null = null;
  /** The first flight is over: a recovery code is offered when the hub is quiet. */
  let offerCode = false;
  /** Where the live flow goes once the identity screen is done. */
  let afterIdentity: DeployStep = 'vehicle';
  /** What is done once the player has a callsign and is in the menu: the place the page was opened for, or the view they asked for before they had one. Null: that was done, or they did something else. */
  let next: (() => void) | null = deps.opensAt ? () => comeIn(deps.opensAt!) : null;
  let namedFor = false;
  let modal: OpenModal | null = null;
  /**
   * The seat that waits for the player to go to it, the seconds the rules still hold the craft on the pad, and
   * whether the player put its card aside (the chip then shows it; `holdPadReady`).
   */
  let padReady: { request: SpawnRequest; vesselId: string; practice: boolean; left: number | null; aside: boolean } | null = null;
  /** Seconds for which the directory's own word about a pad that lapsed is not said a second time. */
  let lapsedFor = 0;
  let leaveErr: string | null = null;
  let note: { text: string; left: number } | null = null;
  let pointerDown = false;
  let pointerMoved = false;
  /** The focus is where the pointer passed, not where a key or a click put it. */
  let focusPointed = false;
  /** The control in focus was clicked: Enter is not its, but the way back leads to it. */
  let focusClicked = false;
  let shown = '';
  let lastName = '';
  let barKey = '';
  let promptKey = '';
  let chipKey = '';
  let bannerKey = '';
  let heroKey = '';

  const span = (seconds: number): string => formatSpan(seconds, (x, d = 0) => deps.format.number(x, d));
  // The lobby's link carries the live flow while the universe is reachable: a server that answers, or the page's own universe (link.ts).
  const linkUp = (): boolean => linkReachable(deps.lobby.stores.link.get().state);

  const send = (e: ShellEvent): void => {
    const practised = practiceOn();
    if (!machine.send(e)) return;
    // (A pad that was picked in the one universe is none of the other's.)
    if (byHand() && practiceOn() !== practised) {
      Object.assign(sel, { siteId: null, padId: null, padTaken: false });
      start.before = null;
      focusMemory.delete('deploy/pad');
      if (lastName === 'deploy/pad') focusId = null;
    }
    dirty = true;
    byScreen = true;
    // A change of screen is drawn AT ONCE: the next key acts on what the player sees.
    if (screenName(machine.state()) !== shown) render();
  };
  /**
   * Leave the title, by any key or a click: the hub opens on the tab the player left it on (kept in this browser).
   * Both steps are taken before the screen is drawn, so the hub is drawn once, on that tab, and what is stored is
   * still the tab that was left (drawing Play first would store Play).
   */
  const begin = (to?: HubTab): void => {
    const tab = to ?? (byHand() ? 'play' : stored.tab);
    if (!machine.send({ type: 'begin' })) return;
    if (tab !== undefined && tab !== 'play') machine.send({ type: 'tab', tab });
    dirty = true;
    byScreen = true;
    // (Who is on the way to a place is not shown the hub for a frame, and its pictures are not loaded.)
    leadOn();
    if (screenName(machine.state()) !== shown) render();
  };

  // ------------------------------------------------------------------------------------------ modal cards
  const closeModal = (): void => {
    if (!modal) return;
    const m = modal;
    modal = null;
    root.dataset['modal'] = 'false';
    modalLayer.dataset['open'] = 'false';
    modalLayer.replaceChildren();
    if (m.locked) machine.send({ type: 'unlock' });
    promptKey = '';
    setFocus(m.returnTo && byFocusId(root, m.returnTo) ? m.returnTo : (view?.focus && byFocusId(root, view.focus) ? view.focus : firstFocusable()), false);
    publishScrim(false);
  };
  /** True once a card takes keys and clicks (a card the menu opened by itself is deaf for its first moment). */
  const armed = (m: OpenModal): boolean => performance.now() >= m.armedAt;
  const openModal = (spec: S.ModalSpec, remove: { text: string; run(): void } | null = null, unbidden = false): void => {
    const returnTo = modal ? modal.returnTo : focusId;
    if (modal) closeModal();
    const dialog = el('div', 'sh-dialog');
    if (spec.tone) dialog.dataset['tone'] = spec.tone;
    dialog.dataset['testid'] = `modal-${spec.name}`;
    dialog.append(el('h2', '', spec.title), ...spec.body.map((b) => (typeof b === 'string' ? el('p', 'sh-body', b) : b)));
    const live = el('p', 'sh-body', '');
    live.hidden = true;
    dialog.append(live);
    let field: HTMLInputElement | null = null;
    if (spec.field) {
      field = el('input', 'sh-field');
      field.value = spec.field.value;
      field.maxLength = spec.field.maxLength;
      field.spellcheck = false;
      field.autocomplete = 'off';
      field.dataset['focus'] = 'modal-field';
      field.setAttribute('aria-label', spec.field.label);
      dialog.append(el('label', 'sh-fieldset', el('span', 'sh-label', spec.field.label), field));
    }
    const error = el('p', 'sh-error', '');
    error.setAttribute('aria-live', 'assertive');
    const enter = keyOf('menu', 'menu:activate');
    const esc = keyOf('menu', 'menu:back');
    const del = keyOf('menu', 'menu:remove');
    const ok = focusable(el('button', 'sh-btn sh-primary'), 'modal-primary', () => void runModal());
    ok.append(el('span', '', spec.primary.text), ...(enter ? [keyCap(deps.keys.label(enter))] : []));
    const buttons = el('div', 'sh-btns', ok);
    if (spec.secondary) {
      const no = focusable(el('button', 'sh-btn'), 'modal-secondary', () => cancelModal());
      no.append(...(esc ? [keyCap(deps.keys.label(esc))] : []), spec.secondary.text);
      buttons.append(no);
    }
    if (remove) {
      const b = focusable(el('button', 'sh-btn'), 'modal-remove', () => {
        if (!modal || modal.busy || !armed(modal)) return;
        closeModal();
        remove.run();
      });
      // On a card the player did not ask for, the action that gives something up has no bare key (N5): it is reached with the arrows or the pointer.
      b.append(...(del && !unbidden ? [keyCap(deps.keys.label(del))] : []), remove.text);
      buttons.append(b);
    }
    dialog.append(error, buttons);
    modalLayer.replaceChildren(dialog);
    root.dataset['modal'] = 'true';
    modalLayer.dataset['open'] = 'true';
    modalLayer.setAttribute('aria-label', spec.title);
    const locked = machine.state().lock === null && machine.send({ type: 'lock', name: spec.name });
    modal = { spec, remove, root: dialog, field, error, live, busy: false, busySince: 0, stoppable: false, unbidden, armedAt: unbidden ? performance.now() + UNBIDDEN_CARD_DEAF_S * 1000 : 0, locked, returnTo };
    promptKey = '';
    liveModal();
    // What cannot be undone starts on the way out, never on the act (N5).
    setFocus(field ? 'modal-field' : spec.irreversible && spec.secondary ? 'modal-secondary' : 'modal-primary', false);
    if (field) field.select();
    publishScrim(false);
  };
  const runModal = async (): Promise<void> => {
    const m = modal;
    if (!m || m.busy || !armed(m)) return;
    m.busy = true;
    m.busySince = performance.now();
    m.stoppable = false;
    setText(m.error, '');
    let answer: S.ModalAnswer = null;
    try {
      answer = await m.spec.primary.run(m.field?.value ?? '');
    } catch (e) {
      answer = e instanceof Error ? e.message : String(e);
    }
    if (modal !== m) return;
    m.busy = false;
    if (typeof answer === 'string') {
      m.error.replaceChildren(playerText(answer, 240));
      return;
    }
    // The card closes (and lets go of the menu) BEFORE the step it confirmed is taken.
    closeModal();
    if (typeof answer === 'function') answer();
  };
  const cancelModal = (): void => {
    const m = modal;
    if (!m || !armed(m)) return;
    if (m.busy) {
      // A command that never answers does not hold the menu for ever (N11): once the card has said so, Esc stops
      // waiting. The command is not taken back: its answer, if it still comes, changes what it changes.
      if (!m.stoppable) return;
      closeModal();
      setNote('Stopped waiting for an answer. If it still comes, it counts.');
      return;
    }
    if (!m.spec.secondary) return;
    closeModal();
    m.spec.secondary.run?.();
  };
  const liveModal = (): void => {
    const m = modal;
    if (!m) return;
    if (m.busy && !m.stoppable && performance.now() - m.busySince >= CARD_PATIENCE_S * 1000) {
      m.stoppable = true;
      const esc = keyOf('menu', 'menu:back');
      const stop = esc !== null && hasKeys() ? deps.keys.label(esc) : m.spec.secondary && `“${m.spec.secondary.text}”`;
      setText(m.error, `Still waiting for an answer${stop ? ` · ${stop} stops waiting` : ''}`);
    }
    if (!m.spec.live) return;
    const text = m.spec.live();
    m.live.hidden = text === null;
    if (text !== null) setText(m.live, text);
  };
  const notice = (name: string, title: string, body: (Node | string)[], tone?: 'warn'): S.ModalSpec => ({ name, title, body, primary: { text: 'OK', run: () => undefined }, ...(tone ? { tone } : {}) });
  /**
   * Cards the menu opens by itself (a notice of the host's, the end of a request, a calibration's result): one
   * at a time, in order, when no other card is open and the menu is in view. None displaces a card the player
   * is answering, and none is lost behind one.
   */
  const notices: { spec: S.ModalSpec; overFlight: boolean }[] = [];
  /** `overFlight` = the card belongs to the flight menu too (the result of a calibration run from it); every other notice waits for the menu proper. */
  let asked: S.ModalSpec | null = null;
  const queueNotice = (spec: S.ModalSpec, overFlight = false): void => {
    notices.push({ spec, overFlight });
    offerCards();
  };
  const showNewCode = (code: string | null, why: 'recovered' | 'renewed'): void => {
    if (code !== null) newCode = { code, why };
    else queueNotice(notice('noNewCode', 'Your callsign is back', ['Your new recovery code did not arrive, and the one you typed may have stopped working.', 'Settings, under Callsign, gives you a new one.'], 'warn'));
    codeOffered = true;
    savePrefs();
  };
  const offerCards = (): void => {
    if (modal || calibrating) return;
    const st = machine.state();
    if (st.lock !== null) return;
    if (newCode && st.main === 'hub') {
      // The menu is held until "I have saved it": the code is never shown again.
      identityFlow = replacedCodeFlow(newCode.code, newCode.why);
      newCode = null;
      machine.send({ type: 'overlay', overlay: 'identity' });
      machine.send({ type: 'lock', name: 'identity' });
      dirty = true;
      byScreen = true;
      render();
      return;
    }
    const inMenu = st.main === 'title' || st.main === 'hub' || st.main === 'deploy';
    // The ready pad first: its hold is running.
    if (padReady && !padReady.aside && inMenu) {
      showPadReady();
      return;
    }
    const i = notices.findIndex((n) => inMenu || (n.overFlight && st.main === 'flightMenu'));
    if (i >= 0) openModal(notices.splice(i, 1)[0]!.spec, null, true);
    else if (offerCode && st.main === 'hub' && st.overlay === null && linkUp() && flow().pending() === null) {
      offerCode = false;
      const renew = deps.identity?.renewRecoveryCode?.bind(deps.identity);
      if (!renew || codeOffered) return;
      const words = {
        name: 'offerCode',
        title: 'Save a way back to your ships?',
        body: ['This browser holds the only key to your callsign and your ships. If its data is cleared, they are gone for good.', 'A recovery code brings them back, in this browser or another.'],
        notNow: () => {
          codeOffered = true;
          savePrefs();
          setNote('Settings, under Callsign, gives you a code whenever you want one.');
        },
      };
      openModal(recoveryCodeCard(renew, showNewCode, words), null, true);
    }
  };

  // ------------------------------------------------------------------------------------------ the launch request
  const requestLine = (r: SpawnRequest): HTMLElement => S.requestWords(ctx(), r);
  /** The request with the pad its craft really stands on: a universe whose pad was taken gave another. */
  const seatedRequest = (r: SpawnRequest, vesselId = seatOf(r)): SpawnRequest => (vesselId === null ? r : grantedRequest(r, vesselId, session().stores.pads.get()));
  const seatOf = (r: SpawnRequest): string | null => {
    const p = flow().phase();
    return p.kind === 'seated' && sameRequest(p.request, r) ? p.vesselId : null;
  };

  const goToPad = (): void => {
    const p = padReady;
    if (!p) return;
    padReady = null;
    if (p.practice !== practiceOn()) send({ type: 'side', side: 'practice', on: p.practice });
    transitRequest = p.request;
    resumeName = null;
    deps.intent({ kind: 'transit', request: p.request, practice: p.practice, startView: S.startViewFor(deps.defs, p.request.vehicleId, sel.startView) });
    send({ type: 'depart' });
    deps.intent({ kind: 'spawnAcknowledged', vesselId: p.vesselId });
  };
  /** The player gives the ready pad up: the session leaves the seat (the directory then frees the pad at once). */
  const releasePad = (said: string): void => {
    const p = padReady;
    if (!p) return;
    padReady = null;
    lapsedFor = LAPSE_ECHO_S;
    const s = p.practice && deps.practice ? deps.practice : deps.lobby;
    (p.practice && practiceFlow ? practiceFlow : lobbyFlow).acknowledge();
    s.universe.detach().then(
      (r) => {
        if (!r.ok) setNote(`The pad could not be released: ${r.reason ?? 'no reason given'}`);
      },
      (e: unknown) => setNote(`The pad could not be released: ${e instanceof Error ? e.message : String(e)}`),
    );
    setNote(said);
  };
  /**
   * The seat was not flown to inside its hold (the shell's own count of it ran out, or the directory said so
   * first): the pad went to the next launch. Nothing is asked of the session here: the roll-back is the
   * directory's act (lead decision of 2026-11-30); the shell only stops offering the pad and says why.
   */
  const lapsePad = (): void => {
    const p = padReady;
    if (!p) return;
    padReady = null;
    lapsedFor = LAPSE_ECHO_S;
    (p.practice && practiceFlow ? practiceFlow : lobbyFlow).acknowledge();
    if (modal?.spec.name === 'padReady') closeModal();
    const hold = (p.practice && deps.practice ? deps.practice : deps.lobby).stores.rules.get().pads.reservationHold;
    queueNotice(notice('padLapsed', 'The pad went to the next launch', [el('p', 'sh-body', requestLine(p.request)), `A pad that is ready is held for ${span(hold)}. Nobody came, so it was given on and your craft is back in the hangar.`, 'Nothing is lost. Launch again when you are ready.']));
  };
  /** The seconds the ready pad is still held, coarse on purpose: the directory keeps the hold's clock, this is the menu's count of it. */
  const holdWords = (): string | null => (padReady && padReady.left !== null ? `about ${span(Math.max(10, Math.ceil(padReady.left / 10) * 10))}` : null);
  /**
   * A READY PAD IS STATE, NOT A CARD (review 2, N1). The seat is kept here from the moment it lands until the
   * player goes to it, gives it up, or its hold runs out. Its card is how the state is offered: it opens when no
   * other card is open and the menu is in view (`offerCards`, every frame), so a card that takes its place, a
   * notice, a calibration or a flight only delays it; whenever its card is not open the request chip shows the
   * pad and leads to it.
   */
  const holdPadReady = (request: SpawnRequest, vesselId: string, practice: boolean): void => {
    const rules = (practice && deps.practice ? deps.practice : deps.lobby).stores.rules.get();
    // A seated craft the session has not flown to is held for the rules' reservation hold, counted from the seat.
    const hold = rules.pads.reservationHold;
    padReady = { request, vesselId, practice, left: isNever(hold) ? null : hold, aside: false };
    stale = true;
    offerCards();
  };
  const showPadReady = (): void => {
    const p = padReady;
    if (!p) return;
    const inHub = machine.state().main !== 'title';
    openModal(
      {
        name: 'padReady',
        title: 'Your pad is ready',
        body: [el('p', 'sh-body', requestLine(seatedRequest(p.request, p.vesselId))), 'Your craft stands on the pad.'],
        live: () => {
          const held = holdWords();
          return held !== null ? `It is held for you for ${held} more. Then the pad goes to the next launch.` : null;
        },
        primary: { text: 'Go to the pad', run: () => goToPad },
        // Put aside, the pad stays ready: the chip shows it and leads to it (the title has no chip: there the card stays).
        ...(inHub
          ? {
              secondary: {
                text: 'Not yet',
                run: () => {
                  if (!padReady) return;
                  padReady.aside = true;
                  liveChip();
                  if (byFocusId(root, 'chip-go')) setFocus('chip-go', false);
                },
              },
            }
          : {}),
      },
      { text: 'Give up the pad', run: () => releasePad('You gave up the pad. Your craft is back in the hangar.') },
      true,
    );
  };
  /**
   * A ready pad stands in the way of another launch, a resume or Practice (the session has one seat): the player
   * is asked first, and the pad is given up before `then` runs. False when no pad is ready.
   */
  const padInTheWay = (consequence: string, primaryText: string, then: () => void): boolean => {
    const p = padReady;
    if (!p) return false;
    openModal({
      name: 'giveUpPad',
      title: 'Give up the pad?',
      body: [el('p', 'sh-body', requestLine(p.request), ' stands ready on its pad.'), consequence],
      primary: {
        text: primaryText,
        run: () => () => {
          releasePad('You gave up the pad. Your craft is back in the hangar.');
          then();
        },
      },
      secondary: { text: 'Keep my pad' },
    });
    return true;
  };

  const onPhase = (ofPractice: boolean, p: SpawnPhase): void => {
    stale = true;
    const st = machine.state();
    const active = ofPractice === practiceOn();
    // Only the flight to THIS request's pad is the request's own: a place, a seat or a refusal of any other
    // request (one that still waits under a resume's flight, review 2 N2) never turns that flight round.
    const itsFlight = st.main === 'transit' && active && st.entry === 'launch' && transitRequest !== null && (p.kind === 'idle' || sameRequest(transitRequest, p.request));
    if (p.kind === 'queued' || p.kind === 'requesting') {
      if (p.kind === 'queued' && itsFlight && !padIsBooked(p.entry)) {
        // The class is full: the camera rises back and the briefing shows the queue in the place of Launch.
        deps.intent({ kind: 'riseBack', reason: null });
        send({ type: 'waitForPad' });
      }
      return;
    }
    leaveErr = null;
    if (p.kind === 'seated') {
      if (!ofPractice) start.flown = p.vesselId;
      // Only the flight to THIS request's pad takes the seat as its acknowledgement. A seat that lands under any
      // other flight (a resume's, review 2 N2; a pad the player is not flying to) is a ready pad like any other:
      // kept, and offered when the player is back in the menu.
      if (itsFlight) {
        deps.intent({ kind: 'spawnAcknowledged', vesselId: p.vesselId });
        return;
      }
      const onItsBriefing = active && st.main === 'deploy' && st.step === 'briefing' && st.lock === null && sel.vehicleId === p.request.vehicleId && sel.siteId === p.request.site && sel.padId === p.request.pad;
      if (onItsBriefing) {
        transitRequest = p.request;
        resumeName = null;
        deps.intent({ kind: 'transit', request: p.request, practice: ofPractice, startView: S.startViewFor(deps.defs, p.request.vehicleId, sel.startView) });
        send({ type: 'depart' });
        deps.intent({ kind: 'spawnAcknowledged', vesselId: p.vesselId });
        return;
      }
      holdPadReady(p.request, p.vesselId, ofPractice);
      return;
    }
    if (p.kind === 'refused') {
      if (itsFlight) {
        deps.intent({ kind: 'riseBack', reason: p.reason });
        send({ type: 'spawnFailed' });
        return;
      }
      // On the pad screen and the briefing the refusal is a card of the screen; elsewhere it is said where the player is.
      if (active && st.main === 'deploy' && st.step !== 'vehicle') return;
      const f = ofPractice && practiceFlow ? practiceFlow : lobbyFlow;
      f.acknowledge();
      if (p.cause === 'left') setNote('You called off the launch.');
      else queueNotice(notice('requestEnded', p.cause === 'lost' ? 'Your place in the queue is gone' : 'Your launch request ended', [el('p', 'sh-body', requestLine(p.request)), el('p', 'sh-body', playerText(p.reason, 240))], 'warn'));
    }
  };
  const offLobbyFlow = lobbyFlow.subscribe((p) => onPhase(false, p));
  const offPracticeFlow = practiceFlow ? practiceFlow.subscribe((p) => onPhase(true, p)) : (): void => undefined;

  /**
   * The flight to a request's pad begins. `out` = the request was sent before this call (after a `replace`): its
   * answer may have been faster than the card that asked. A seat that is here already is flown to; a place in the
   * queue or a refusal is shown by the briefing, with no flight.
   */
  const beginTransit = (request: SpawnRequest, out = false): void => {
    if (padReady && sameRequest(padReady.request, request)) {
      goToPad();
      return;
    }
    if (out && flow().phase().kind !== 'requesting') {
      dirty = true;
      byScreen = true;
      return;
    }
    transitRequest = request;
    // (The pad that was picked was picked for this flight.)
    sel.padTaken = false;
    resumeName = null;
    send({ type: 'commit' });
    deps.intent({ kind: 'transit', request, practice: practiceOn(), startView: S.startViewFor(deps.defs, request.vehicleId, sel.startView) });
  };
  const doLaunch = (request: SpawnRequest): void => {
    const f = flow();
    f.acknowledge();
    leaveErr = null;
    beginTransit(request);
    void f.spawn(request);
  };
  const placeWords = (f: SpawnFlow): string => {
    const p = f.phase();
    return p.kind === 'queued' || p.kind === 'requesting' ? S.queueWords(ctx(), p).place.toLowerCase() : '';
  };
  const launch = (request: SpawnRequest): void => {
    // (The page that leads to a flight makes the callsign first.)
    if (byHand() && !practiceOn() && needsIdentity(deps.identity, identityFlow)) {
      send({ type: 'home' });
      return;
    }
    // The pad that stands ready IS this launch (its card was put aside): the flight goes to it.
    if (padReady && sameRequest(padReady.request, request)) {
      goToPad();
      return;
    }
    if (padInTheWay('Launching something else gives that pad up.', 'Give it up and launch', () => launch(request))) return;
    const f = flow();
    const waiting = f.pending();
    if (waiting && sameRequest(waiting, request)) return;
    if (!waiting) {
      doLaunch(request);
      return;
    }
    openModal({
      name: 'replaceRequest',
      title: 'Give up your place?',
      body: [el('p', 'sh-body', requestLine(waiting), ` is waiting: ${placeWords(f)}.`), 'Launching something else gives that place up.'],
      primary: {
        text: 'Give it up and launch',
        // The card holds the menu until the place IS given up and the new request is out (review 2, N3): the
        // flight begins then, and not at all when the old request stood or could not be withdrawn.
        run: () =>
          new Promise<S.ModalAnswer>((resolve) => {
            leaveErr = null;
            void f
              .replace(request, () => resolve(() => beginTransit(request, true)))
              .then((r) => {
                const still = f.pending();
                if (still !== null && !sameRequest(still, request)) resolve(`Your place could not be given up: ${r.ok ? 'the request still waits' : (r.reason ?? 'no reason given')}`);
                // The old request ended with a seat: it stands, and the ready pad says so.
                else resolve(null);
              });
          }),
      },
      secondary: { text: 'Keep my place' },
    });
  };
  /** A resume while a launch request waits, or a pad stands ready, is inside the one-owner rule as a launch and Practice are (review 2, N2). */
  const resume = (vesselId: string, name: string): void => {
    const go = (): void => {
      resumeName = name;
      transitRequest = null;
      start.flown = vesselId;
      deps.intent({ kind: 'resume', vesselId });
      send({ type: 'resume' });
    };
    // (The craft on the pad that stands ready is that pad's.)
    if (padReady?.vesselId === vesselId) return goToPad();
    if (padInTheWay('Resuming a ship gives that pad up.', 'Give it up and resume', () => resume(vesselId, name))) return;
    const waiting = lobbyFlow.pending();
    if (!waiting) {
      go();
      return;
    }
    openModal({
      name: 'resumeLeavesRequest',
      title: 'Give up your place?',
      body: [el('p', 'sh-body', requestLine(waiting), ` is waiting: ${placeWords(lobbyFlow)}.`), 'Resuming a ship gives that place up.'],
      primary: {
        text: 'Give it up and resume',
        run: async () => {
          const r = await lobbyFlow.cancel();
          if (!r.ok && lobbyFlow.pending() !== null) return `The request could not be withdrawn: ${r.reason ?? 'no reason given'}`;
          // A seat that landed meanwhile stands: the ready pad takes over (the phase said so).
          if (lobbyFlow.phase().kind === 'seated' || padReady !== null) return null;
          return go;
        },
      },
      secondary: { text: 'Keep my place' },
    });
  };
  const comeIn = (to: ComesIn): void => {
    next = null;
    resumeName = to.name;
    transitRequest = null;
    deps.intent({ kind: 'comeIn', place: to.place, name: to.name });
    send({ type: 'comeIn' });
  };
  const watch = (from: WatchedFrom, name: string): void => {
    if (!linkUp()) {
      setNote('The universe cannot be reached now');
      return;
    }
    // (Also who only looks on is let in by their callsign.)
    if (needsIdentity(deps.identity, identityFlow)) {
      next = () => watch(from, name);
      namedFor = false;
      leadOn();
      return;
    }
    next = null;
    // (The line that only looks on is another one: nothing waits on it.)
    if (padInTheWay('Looking on gives that pad up.', 'Give it up and look', () => watch(from, name))) return;
    if (lobbyFlow.pending()) {
      setNote('Your launch request waits. Leave it first.');
      return;
    }
    resumeName = name;
    transitRequest = null;
    deps.intent({ kind: 'watch', from, name });
    send({ type: 'comeIn' });
  };
  /** From the first press on to what is next, by way of the callsign where there is none. */
  const leadOn = (): void => {
    const st = machine.state();
    if (next === null || st.main === 'boot' || st.main === 'gate' || st.main === 'title') return;
    // (A launch, a pad that waits, a ship: what the player does goes first.)
    if (st.main !== 'hub' || practiceOn() || padReady !== null || lobbyFlow.pending() !== null) {
      next = null;
      return;
    }
    if (modal || st.lock !== null || S.liveClosedReason(ctx()) !== null) return;
    if (!needsIdentity(deps.identity, identityFlow)) next();
    else if (!namedFor) {
      namedFor = true;
      send({ type: 'overlay', overlay: 'identity' });
    } else if (st.overlay !== 'identity') next = null;
  };
  const leaveRequest = (): void => {
    void flow()
      .cancel()
      .then((r) => {
        leaveErr = r.ok ? null : `Could not leave: ${r.reason ?? 'no reason given'}`;
        stale = true;
      });
  };

  const enterLive = (): void => {
    send({ type: 'side', side: 'practice', on: false });
    const step = afterIdentity;
    afterIdentity = 'vehicle';
    send({ type: 'launch' });
    if (step !== 'vehicle' && machine.state().main === 'deploy') send({ type: 'step', step });
  };
  const startLive = (step: DeployStep = 'vehicle'): void => {
    if (byHand()) {
      send({ type: 'tab', tab: 'play' });
      return;
    }
    afterIdentity = step;
    if (needsIdentity(deps.identity, identityFlow)) send({ type: 'overlay', overlay: 'identity' });
    else enterLive();
  };
  const enterPractice = (step: DeployStep): void => {
    send({ type: 'side', side: 'practice', on: true });
    if (byHand()) {
      send({ type: 'home' });
      send({ type: 'tab', tab: 'play' });
      return;
    }
    if (machine.state().main === 'hub') send({ type: 'launch' });
    if (step !== 'vehicle' && machine.state().main === 'deploy') send({ type: 'step', step });
  };
  const startPractice = (step: DeployStep = 'vehicle'): void => {
    if (!deps.practice) return;
    if (padReady && !padReady.practice && padInTheWay('Practice is offline: starting it gives that pad up.', 'Give it up and practise', () => startPractice(step))) return;
    const waiting = lobbyFlow.pending();
    if (!waiting) {
      enterPractice(step);
      return;
    }
    openModal({
      name: 'practiceLeavesRequest',
      title: 'Leave your launch request?',
      body: [el('p', 'sh-body', requestLine(waiting), ` is waiting: ${placeWords(lobbyFlow)}.`), 'Practice is offline: starting it gives that place up.'],
      primary: {
        text: 'Give it up and practise',
        run: async () => {
          const r = await lobbyFlow.cancel();
          if (!r.ok && lobbyFlow.pending() !== null) return `The request could not be withdrawn: ${r.reason ?? 'no reason given'}`;
          // A seat that landed meanwhile stands: the ready-pad card takes over (the phase said so).
          if (lobbyFlow.phase().kind === 'seated' || padReady !== null) return null;
          return () => enterPractice(step);
        },
      },
      secondary: { text: 'Keep my place' },
    });
  };

  const setNote = (text: string): void => {
    note = { text, left: NOTE_S };
    stale = true;
  };

  // Store changes mark the text as stale; nothing is rebuilt by them (the text clock patches, the key decides).
  const storeOffs: (() => void)[] = [];
  const watchStores = (s: ShellSession): void => {
    for (const store of [s.stores.pads, s.stores.ships, s.stores.presence, s.stores.rules, s.stores.link, s.stores.launchQueue, s.stores.feed, s.stores.roster, s.stores.sharedShips, s.stores.shipSlots, s.stores.crews])
      if (store) storeOffs.push(
        store.subscribe(() => {
          stale = true;
        }),
      );
  };
  watchStores(deps.lobby);
  deps.intent({ kind: 'motion', reduced });
  if (deps.practice) watchStores(deps.practice);

  const ctx = (): S.ScreenCtx => ({
    deps,
    state: machine.state(),
    session: session(),
    practice: practiceOn(),
    spawn: flow(),
    sel,
    send,
    rebuild: () => {
      dirty = true;
      byScreen = true;
    },
    launch,
    leaveRequest,
    leaveError: () => leaveErr,
    startLive: () => startLive(machine.state().main === 'hub' && machine.state().tab === 'hangar' ? 'pad' : 'vehicle'),
    startPractice: () => startPractice(machine.state().main === 'hub' && machine.state().tab === 'hangar' ? 'pad' : 'vehicle'),
    linkUp,
    resume,
    watch,
    modal: (spec) => openModal(spec),
    note: setNote,
    transitStatus: () => transitText,
    holdingSeconds: () => holding,
    setScale: (s) => {
      uiScale = s;
      applyLook();
      savePrefs();
      dirty = true;
      byScreen = true;
      // Every plate has moved: the hero's free area and the scrim follow.
      heroKey = '';
      scrimFollow = SCRIM_FOLLOW_S;
    },
    setReduced: (r) => {
      reduced = r;
      reducedChosen = r;
      applyLook();
      deps.intent({ kind: 'motion', reduced });
      savePrefs();
      dirty = true;
      byScreen = true;
    },
    setStartView: (v) => {
      sel.startView = v;
      savePrefs();
    },
    heroDrawn: (asked) => heroDrawn(askedOf(asked), deps.heroShown?.() ?? null),
    scale: uiScale,
    reduced,
  });

  /** True when Settings is the screen in view (the hub's tab, or the flight menu's panel). */
  const settingsShown = (st: ShellState): boolean => (st.main === 'hub' && st.tab === 'settings' && st.overlay === null) || (st.main === 'flightMenu' && overlayPanel === 'settings');
  const openSettingsPage = (page: SettingsSection | null): void => {
    if (page !== null) lastSettingsPage = page;
    settingsPage = page;
    savePrefs();
    dirty = true;
    byScreen = true;
  };
  /** The calibration from Settings: the menu steps aside while the host flies it, and comes back with what it found. */
  const runCalibration = (): void => {
    const c = deps.settings?.graphics?.calibration;
    if (!c || !c.run || calibrating) return;
    calibrating = { words: 'Starting' };
    machine.send({ type: 'side', side: 'calibrate', on: true });
    dirty = true;
    byScreen = true;
    const done = (r: { outcome: 'calibrated' | 'belowMinimum' | 'failed' | 'interrupted'; preset: string; notes: readonly string[] }): void => {
      calibrating = null;
      machine.send({ type: 'side', side: 'calibrate', on: false });
      render();
      const notes = r.notes.map((n) => el('p', 'sh-body sh-dim', n));
      const kept = (deps.settings?.graphics?.overrides().length ?? 0) > 0 ? ' Your own choices are kept on top of it.' : '';
      const preset = r.preset.length > 0 ? r.preset.charAt(0).toUpperCase() + r.preset.slice(1) : r.preset;
      // After a pad that came up meanwhile (its hold is running), in its turn: the result displaces nothing.
      const said =
        r.outcome === 'calibrated'
          ? notice('calibrated', 'Calibrated', [`This machine runs ${preset}.${kept}`, ...notes])
          : r.outcome === 'belowMinimum'
            ? notice('calibrated', 'Below the minimum', ['Even the lowest settings are slow on this graphics card. You can play; expect a low frame rate.', ...notes], 'warn')
            : r.outcome === 'interrupted'
              ? notice('calibrated', 'The calibration was interrupted', ['Nothing was changed. Run it again with this window in front.', ...notes])
              : notice('calibrated', 'The calibration did not finish', ['The safe values are in force. Run it again when nothing else loads the graphics card.', ...notes], 'warn');
      queueNotice(said, true);
    };
    c.run((p) => {
      if (calibrating) calibrating.words = progressWords(p);
      stale = true;
    }).then(done, (err: unknown) => done({ outcome: 'failed', preset: '', notes: [err instanceof Error ? err.message : String(err)] }));
  };
/** A wall time in the menu's one date style, the UT's ("2026-12-01 19:37"), on the player's own clock (review 2, N16). */
  const wallDate = (wallMs: number): string => {
    const d = new Date(wallMs);
    if (Number.isNaN(d.getTime())) return '';
    const two = (n: number): string => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
  };
  const settings = (c: S.ScreenCtx): S.ScreenView =>
    settingsScreen(c, {
      section: settingsPage,
      last: lastSettingsPage,
      open: openSettingsPage,
      openControls: () => {
        if (machine.state().main === 'hub') send({ type: 'overlay', overlay: 'controls' });
        else {
          overlayPanel = 'controls';
          dirty = true;
          byScreen = true;
        }
      },
      calibrate: runCalibration,
      chooseCallsign: () => {
        if (machine.state().main === 'hub') send({ type: 'overlay', overlay: 'identity' });
      },
      showNewCode,
      formatWallDate: wallDate,
      inFlight: machine.state().main === 'flightMenu',
    });

  /** The callsign was made on the page that leads to a flight. */
  const named = (): void => {
    identityFlow = newIdentityFlow();
    machine.send({ type: 'unlock' });
    codeOffered = false;
    dirty = true;
    byScreen = true;
  };

  const { recover } = deps.identity ?? {};
  /** The page that leads to a flight asks for the recovery code itself. */
  const recoverHere = recover
    ? (): void =>
        openModal(
          recoverCard((code) => recover.call(deps.identity, code), (code) => showNewCode(code, 'recovered'), {
            name: 'recover',
            title: 'Use a recovery code',
            body: ['It brings your callsign and your ships here. The browser you have flown in shows it: Settings, under Callsign.'],
          }),
        )
    : null;

  const screenFor = (st: ShellState): S.ScreenView | null => {
    const c = ctx();
    // (A launch that was asked for before it could be made is not made from another page.)
    if (st.main !== 'hub' || st.tab !== 'play' || !byHand()) start.asked = false;
    // The calibration holds the picture: one plate says which flight is on, whatever the menu showed.
    if (calibrating && st.side.includes('calibrate')) return calibrateScreen(c, () => calibrating?.words ?? '', deps.settings?.graphics?.calibration.seconds ?? null);
    switch (st.main) {
      case 'boot':
      case 'gate':
      case 'title':
        return byHand() ? startTitle(c, begin) : S.titleScreen(c);
      case 'hub':
        if (st.overlay === 'controls') return M.controlsScreen(c);
        if (st.overlay === 'lobby') return S.lobbyScreen(c);
        if (st.overlay === 'identity' && deps.identity) {
          return identityScreen(c, deps.identity, identityFlow, () => {
            const created = identityFlow.recoveryCode === null && identityFlow.phase === 'done';
            identityFlow = newIdentityFlow();
            machine.send({ type: 'unlock' });
            // A new callsign goes straight on to the hangar; a code goes back to where it was asked for.
            if (created) {
              codeOffered = false;
              if (next !== null) send({ type: 'back' });
              else enterLive();
              setNote(`Welcome, ${deps.identity?.callsign() ?? ''}.`);
            } else send({ type: 'back' });
          });
        }
        switch (st.tab) {
          case 'play':
            return byHand() ? startScreen(c, { memory: start, flow: identityFlow, named, ready: () => padReady && { request: seatedRequest(padReady.request, padReady.vesselId), held: holdWords, go: goToPad, giveUp: () => releasePad('You gave up the pad. Your craft is back in the hangar.') }, inView: () => !modal && machine.state().main === 'hub' && machine.state().overlay === null && machine.state().lock === null, pilot: recoverHere, live: () => send({ type: 'side', side: 'practice', on: false }) }) : S.playScreen(c);
          case 'hangar':
            return S.vehicleScreen(c, false);
          case 'ships':
            return M.shipsScreen(c);
          case 'universe':
            return M.universeScreen(c);
          case 'settings':
            return settings(c);
          case 'credits':
            return M.creditsScreen(c);
        }
        break;
      case 'deploy':
        return st.step === 'vehicle' ? S.vehicleScreen(c, true) : st.step === 'pad' ? S.padScreen(c) : S.briefingScreen(c);
      case 'transit':
        return S.transitScreen(c, resumeName, () => transitRequest && seatedRequest(transitRequest));
      case 'flightMenu':
        if (overlayPanel === 'controls') return M.controlsScreen(c);
        if (overlayPanel === 'rules') return M.universeScreen(c);
        if (overlayPanel === 'settings') return settings(c);
        return S.flightMenuScreen(c, (what) => {
          overlayPanel = what;
          dirty = true;
          byScreen = true;
        });
      case 'flight':
      case 'leaving':
        return null;
    }
    return null;
  };

  const keyOf = (table: 'menu' | 'transit', action: string): string | null => deps.keys[table].find((k) => k.action === action)?.code ?? null;

  // ------------------------------------------------------------------------------------------ chrome, patched in place
  /** The top bar's left side of a screen into `target`: the hub's tabs, the deploy flow's steps, or nothing. */
  const fillBar = (target: HTMLElement, bar: S.ScreenView['bar'], st: ShellState): void => {
    target.replaceChildren();
    target.removeAttribute('role');
    if (bar === 'tabs') {
      target.setAttribute('role', 'tablist');
      const q = keyOf('menu', 'menu:prevTab');
      const e = keyOf('menu', 'menu:nextTab');
      if (q) target.append(keyCap(deps.keys.label(q)));
      for (const tab of HUB_TABS) {
        const b = focusable(el('button', 'sh-tab', S.TAB_WORDS[tab]), `tab-${tab}`, () => send({ type: 'tab', tab }));
        b.setAttribute('role', 'tab');
        b.setAttribute('aria-selected', String(st.tab === tab));
        target.append(b);
      }
      if (e) target.append(keyCap(deps.keys.label(e)));
    } else if (bar === 'steps') {
      // The deploy flow is three steps, not tabs: where the player is, and nothing a key could jump away by.
      DEPLOY_STEPS.forEach((step, i) => {
        if (i > 0) target.append(el('span', 'sh-step-sep', '›'));
        const s = el('span', 'sh-tab sh-step', el('i', '', String(i + 1)), S.STEP_WORDS[step]);
        if (st.step === step) {
          s.setAttribute('aria-current', 'step');
          s.setAttribute('aria-selected', 'true');
        }
        target.append(s);
      });
    }
  };
  const renderBar = (v: S.ScreenView, st: ShellState): void => {
    const key = `${v.bar}|${st.main}|${st.tab}|${st.step}`;
    if (key === barKey) return;
    barKey = key;
    fillBar(barLeft, v.bar, st);
  };

  const whoName = el('b', 'sh-clip', '');
  const whoDot = el('i', 'sh-dot');
  const whoLink = el('span', '', '');
  const whoCount = el('span', 'sh-num', '');
  const whoCountWord = document.createTextNode('');
  const whoOnline = el('span', '', whoCount, whoCountWord);
  who.append(whoName, el('span', '', whoDot, whoLink), whoOnline);
  const liveWho = (): void => {
    const callsign = deps.identity?.callsign() ?? null;
    whoName.hidden = callsign === null;
    if (callsign !== null && whoName.dataset['v'] !== callsign) {
      whoName.dataset['v'] = callsign;
      whoName.replaceChildren(playerText(callsign, 24));
    }
    const link = deps.lobby.stores.link.get();
    // A head count only beside a server that answers (a local universe has none to state).
    const up = link.state === 'online';
    // A number only while it is known: no stale round trip and no stale head count beside a lost link. The words
    // and the dot are link.ts's: a local universe is a neutral state, not a fault.
    setText(whoLink, linkWords(link, practiceOn(), (n) => deps.format.number(n)));
    whoDot.className = `sh-dot ${LINK_DOT_CLASS[linkTone(link.state, practiceOn())]}`;
    // Hidden AND emptied: a stale head count is not in the page at all while the link is down.
    const count = !practiceOn() && up;
    whoOnline.hidden = !count;
    setText(whoCount, count ? deps.format.number(deps.lobby.stores.presence.get().summary.online) : '');
    setText(whoCountWord, count ? ' online' : '');
  };

  const liveStatus = (): void => {
    if (note) {
      if (status.dataset['v'] !== `n:${note.text}`) {
        status.dataset['v'] = `n:${note.text}`;
        status.replaceChildren(playerText(note.text, 160));
        status.classList.add('sh-accent');
      }
      return;
    }
    const lobby = deps.lobby.stores.presence.get().lobbies[0];
    const text = practiceOn() ? 'Practice · offline · nothing is kept' : lobby ? clipText(lobby.name, 48) : '';
    if (status.dataset['v'] !== `s:${text}`) {
      status.dataset['v'] = `s:${text}`;
      status.classList.remove('sh-accent');
      // A lobby's name is the universe's string, not the menu's: isolated from the bar it stands in (found by hostile.spec.ts).
      status.replaceChildren(!practiceOn() && lobby ? playerText(lobby.name, 48) : text);
    }
  };

  /**
   * ONE CONTROL CLAIMS A KEY (review 2, N10). While a link banner offers its action on the secondary key, that key
   * is the banner's from every screen: the screen's own entry for it leaves the bottom bar and the caps of that
   * key on the screen's controls are not shown (the controls stay, for the arrows and the pointer).
   */
  let capsOff = false;
  const bannerOwnsKey = (): boolean => banner.action !== null && machine.state().lock === null;
  const claimKey = (): void => {
    const owns = bannerOwnsKey();
    if (!owns && !capsOff) return;
    capsOff = owns;
    const code = keyOf('menu', 'menu:secondary');
    const label = code ? deps.keys.label(code) : null;
    for (const k of Array.from(root.querySelectorAll<HTMLElement>('.sh-rail .sh-key, .sh-stage .sh-key'))) {
      const off = owns && k.textContent === label && !(banner.root?.contains(k) ?? false);
      if (k.classList.contains('sh-key-off') !== off) k.classList.toggle('sh-key-off', off);
    }
  };
  const renderPrompts = (v: S.ScreenView, st: ShellState): void => {
    const table = st.main === 'transit' ? 'transit' : 'menu';
    // While Enter is another control's than the screen's own button (one the keys went to, the request's chip, a
    // banner's), whatever the screen calls its Enter ("Launch", "Fly"): the bar says "Select".
    const main = primaryButton();
    const elsewhere = (main !== null && enterTarget() !== main) || (focusId !== null && byFocusId(side, focusId) !== null);
    const list = modal
      ? []
      : v
          .prompts()
          .filter((p) => !(p.action === 'menu:secondary' && bannerOwnsKey()))
          .map((p) => (elsewhere && p.action === 'menu:activate' ? { ...p, text: 'Select' } : p))
          .slice(0, 5);
    const key = `${table}|${list.map((p) => `${p.action}:${p.text}`).join('|')}`;
    if (key === promptKey) return;
    promptKey = key;
    prompts.replaceChildren(...promptButtons(list, table));
  };
  /** The bottom bar's key prompts of a screen (its first five whose key the table has). */
  const promptButtons = (list: ReturnType<S.ScreenView['prompts']>, table: 'menu' | 'transit'): HTMLElement[] => {
    const out: HTMLElement[] = [];
    for (const p of list) {
      const code = keyOf(table, p.action);
      if (!code) continue;
      const b = el('button', 'sh-prompt', keyCap(deps.keys.label(code)), p.text);
      b.type = 'button';
      b.tabIndex = -1;
      b.dataset['action'] = p.action;
      b.addEventListener('click', (ev) => {
        ev.preventDefault();
        if (p.run) p.run();
        else runAction(p.action);
      });
      out.push(b);
    }
    return out;
  };

  // The pending request as a chip that follows the player: craft, site, place, estimated wait, Leave.
  const chip = { root: null as HTMLElement | null, place: el('span', 'sh-num', ''), wait: el('span', 'sh-body', ''), reason: el('p', 'sh-body', ''), what: el('p', 'sh-body sh-dim', ''), staleNote: el('p', 'sh-body sh-warn', ''), error: el('p', 'sh-error', ''), request: null as SpawnRequest | null };
  chip.reason.dataset['testid'] = 'queue-reason';
  // The reason's line is always part of the chip (not seen while there is none): the chip keeps its height, and a
  // site framed under it does not move each time a reason comes or goes.
  chip.reason.style.visibility = 'hidden';
  chip.reason.textContent = ' ';
  // The ready pad's own chip: shown whenever the pad is ready and its card is not open (another card stands in
  // its place, or the player put it aside): the pad, the hold that is left, and the way to it.
  const readyChip = { hold: el('span', 'sh-body', ''), what: el('p', 'sh-body sh-dim', ''), request: null as SpawnRequest | null };
  const readyChipWanted = (): boolean => {
    const st = machine.state();
    return padReady !== null && modal?.spec.name !== 'padReady' && (st.main === 'hub' || st.main === 'deploy');
  };
  const chipWanted = (): Extract<SpawnPhase, { kind: 'queued' | 'requesting' }> | null => {
    const st = machine.state();
    if (st.main !== 'hub' && st.main !== 'deploy') return null;
    const p = flow().phase();
    if (p.kind !== 'queued' && p.kind !== 'requesting') return null;
    // The briefing of the waiting request shows the queue as its primary card: no second copy beside it.
    if (st.main === 'deploy' && st.step === 'briefing' && sel.vehicleId === p.request.vehicleId && sel.siteId === p.request.site && sel.padId === p.request.pad && (sel.friend !== null || sel.slot.kind === p.request.slot.kind)) return null;
    return p;
  };
  const liveChip = (): void => {
    const ready = readyChipWanted();
    const p = ready ? null : chipWanted();
    const key = ready ? 'ready' : p ? 'on' : 'off';
    if (key !== chipKey) {
      chipKey = key;
      chip.root?.remove();
      chip.root = null;
      chip.request = null;
      readyChip.request = null;
      if (ready) {
        const go = S.button('chip-go', 'Go to the pad', () => goToPad());
        const giveUp = S.button('chip-release', 'Give it up', () => releasePad('You gave up the pad. Your craft is back in the hangar.'));
        const r = el('div', 'sh-plate', el('div', 'sh-label', 'Your pad is ready'), el('div', 'sh-chipline', readyChip.hold), readyChip.what, el('div', 'sh-btns', go, giveUp));
        r.dataset['scrim'] = '';
        r.dataset['testid'] = 'ready-chip';
        r.dataset['tone'] = 'ready';
        chip.root = r;
        side.prepend(r);
      } else if (p) {
        const leave = S.button('chip-leave', 'Leave', () => leaveRequest());
        const r = el('div', 'sh-plate', el('div', 'sh-label', 'Your launch request'), el('div', 'sh-chipline', chip.place, chip.wait), chip.reason, chip.what, chip.staleNote, chip.error, el('div', 'sh-btns', leave));
        r.dataset['scrim'] = '';
        r.dataset['testid'] = 'request-chip';
        chip.root = r;
        side.prepend(r);
      }
      scrimFollow = SCRIM_FOLLOW_S;
    }
    if (ready && padReady && chip.root) {
      const held = holdWords();
      setText(readyChip.hold, held !== null ? `Held for ${held} more` : 'Held for you');
      if (readyChip.request !== padReady.request) {
        readyChip.request = padReady.request;
        readyChip.what.replaceChildren(requestLine(padReady.request));
      }
      return;
    }
    if (!p || !chip.root) return;
    const w = S.queueWords(ctx(), p);
    setText(chip.place, w.place);
    setText(chip.wait, p.kind === 'queued' ? w.wait.split(' · ')[0]!.toLowerCase() : '');
    // Why the estimate grew, while the directory states it (a reason that wraps to a second line grows the chip, and its backdrop with it).
    const why = p.kind === 'queued' ? delayWords(p.entry.reason, deps.format) : null;
    const seen = why !== null ? 'visible' : 'hidden';
    if (chip.reason.style.visibility !== seen) chip.reason.style.visibility = seen;
    if (setText(chip.reason, why ?? ' ')) scrimFollow = SCRIM_FOLLOW_S;
    if (chip.request !== p.request) {
      chip.request = p.request;
      chip.what.replaceChildren(requestLine(p.request));
    }
    const isStale = p.kind === 'queued' && p.stale;
    chip.root.dataset['tone'] = isStale ? 'warn' : '';
    chip.staleNote.hidden = !isStale;
    if (isStale) setText(chip.staleNote, 'Last known place: no word from the universe just now.');
    setText(chip.error, leaveErr ?? '');
  };

  // Link banners: what is wrong, in the player's words, and the one thing to do about it (its key is true).
  const banner = { root: null as HTMLElement | null, text: el('p', 'sh-body sh-name', ''), action: null as (() => void) | null };
  const bannerState = (): { key: string; label: string; text: () => string; practice: boolean; back?: boolean; tone: 'warn' | '' } | null => {
    const st = machine.state();
    if (practiceOn() || (st.main !== 'hub' && st.main !== 'deploy' && st.main !== 'flightMenu')) return null;
    const link = deps.lobby.stores.link.get();
    const lobby = deps.lobby.stores.presence.get().lobbies[0];
    const inMenu = st.main === 'hub' || st.main === 'deploy';
    const offer = inMenu && deps.practice !== null && st.lock === null;
    // The link's reason is the server's string: isolated from the sentence it stands in (the banner's line also breaks a word with no break in it: found by hostile.spec.ts).
    const reason = (fallback: string): string => (link.reason !== null ? `⁨${clipText(link.reason, 160)}⁩` : fallback);
    switch (link.state) {
      case 'reconnecting':
        // (The link's own reason is for the pilot in flight, and for whoever reads a log: a socket's closing code.)
        return {
          key: `reconnecting|${inMenu}|${offer}`,
          label: 'Connection lost · reconnecting',
          text: () => {
            if (inMenu) return 'The server does not answer. The game keeps trying.';
            const held = deps.lobby.stores.link.get().graceRemaining;
            return `Your craft flies on as you last set it. ${held !== null && held > 0 ? `Your seat is held for another ${span(Math.ceil(held))}.` : 'Your seat is not held any more: it flies without you.'}`;
          },
          practice: offer,
          tone: 'warn',
        };
      case 'connecting':
        return { key: `connecting|${offer}`, label: 'Connecting', text: () => reason('Joining the universe.'), practice: offer, tone: '' };
      case 'offline':
        return { key: `offline|${offer}`, label: 'The universe cannot be reached', text: () => reason('Nothing you do here reaches it until the connection is back.'), practice: offer, tone: 'warn' };
      case 'takenOver':
        return { key: 'takenOver', label: 'Flown from another session', text: () => 'This account is open in another tab or on another device. Only one session flies at a time.', practice: false, back: inMenu && deps.takeBack !== undefined, tone: 'warn' };
      case 'maintenance':
        return { key: `maintenance|${offer}`, label: 'Maintenance', text: () => reason('The universe is down for maintenance. Your ships are saved.'), practice: offer, tone: '' };
      case 'incompatible':
        return { key: 'incompatible', label: 'A new version is ready', text: () => reason('Reload the page to join the universe.'), practice: false, tone: '' };
      default:
        break;
    }
    if (link.state === 'queued' && link.reason !== null) {
      const { queueEtaSeconds: eta } = link;
      return { key: `noPlace|${offer}`, label: 'Waiting for a place', text: () => `${reason('')}${eta !== null ? ` The wait is ${S_estimate(eta)} (an estimate).` : ''}`, practice: offer, tone: '' };
    }
    if (link.state === 'queued' || S.lobbyWord(deps.lobby.stores, deps.identity) === 'queued') {
      return {
        key: `admission|${offer}`,
        label: 'The lobby is full',
        text: () => {
          const l = deps.lobby.stores.link.get();
          const lb = deps.lobby.stores.presence.get().lobbies[0];
          const pos = l.queuePosition ?? lb?.position ?? null;
          const eta = l.queueEtaSeconds ?? lb?.etaSeconds ?? null;
          // (Nobody without a callsign stands in line.)
          const mine = pos === null && deps.identity?.callsign() === null ? '' : `You are ${pos !== null ? `${S_ordinal(pos)} in line` : 'in line'}${eta !== null ? `, ${S_estimate(eta)}` : ''} (an estimate). `;
          return `${mine}The Hangar and Settings are open meanwhile.`;
        },
        practice: offer,
        tone: '',
      };
    }
    return null;
  };
  const S_ordinal = (n: number): string => ordinalWords(n, (x) => deps.format.number(x));
  const S_estimate = (s: number): string => estimateWords(s);
  const liveBanner = (): void => {
    const b = bannerState();
    const key = b?.key ?? '';
    if (key !== bannerKey) {
      bannerKey = key;
      banner.root?.remove();
      banner.root = null;
      banner.action = null;
      if (b) {
        const r = el('div', 'sh-plate', el('div', 'sh-label', b.label), banner.text);
        r.dataset['scrim'] = '';
        r.dataset['testid'] = 'link-banner';
        if (b.tone) r.dataset['tone'] = b.tone;
        if (b.practice || b.back) {
          banner.action = b.back ? () => deps.takeBack?.() : () => startPractice();
          const code = keyOf('menu', 'menu:secondary');
          r.append(el('div', 'sh-btns', S.button(b.back ? 'banner-takeback' : 'banner-practice', b.back ? 'Play here instead' : 'Practise offline', () => banner.action?.(), code ? deps.keys.label(code) : null)));
        }
        banner.root = r;
        side.append(r);
      }
      scrimFollow = SCRIM_FOLLOW_S;
    }
    if (b) setText(banner.text, b.text());
  };

  // ------------------------------------------------------------------------------------------ the hero's free area
  const freeArea = (): { x0: number; y0: number; x1: number; y1: number } => {
    const s = stage.getBoundingClientRect();
    let { left: x0, top: y0, right: x1, bottom: y1 } = s;
    for (const e of Array.from(stage.querySelectorAll<HTMLElement>('[data-occupy]'))) {
      const r = e.getBoundingClientRect();
      // (What stands beside the stage takes nothing of it.)
      if (r.width < 1 || r.height < 1 || r.right <= s.left || r.left >= s.right) continue;
      if (e.dataset['occupy'] === 'bottom') y1 = Math.min(y1, r.top);
      else if (e.dataset['occupy'] === 'top') y0 = Math.max(y0, r.bottom);
      else if (e.dataset['occupy'] === 'right') x1 = Math.min(x1, r.left);
    }
    return { x0, y0, x1, y1 };
  };
  const frameHero = (force: boolean): void => {
    if (!view) return;
    const h = view.hero();
    // A site is framed with its pads' names in the middle of the free area: the chip and the banners at the top
    // right then take their band off it (on a short window they reached down onto a pad's name). The other heroes
    // stand clear of that corner and keep the whole area.
    if (h.subject === 'site') side.dataset['occupy'] = 'top';
    else delete side.dataset['occupy'];
    const free = freeArea();
    // A reading panel over the free area: the planet goes lower behind it.
    const quiet = stage.querySelector('.sh-reading') !== null;
    const key = `${lastName}|${h.subject}|${h.vehicleId ?? ''}|${h.siteId ?? ''}|${h.padId ?? ''}|${h.exploded === true}|${quiet}|${Math.round(free.x0)},${Math.round(free.y0)},${Math.round(free.x1)},${Math.round(free.y1)}`;
    if (!force && key === heroKey) return;
    heroKey = key;
    deps.intent({ kind: 'frame', screen: lastName, subject: h.subject, vehicleId: h.vehicleId ?? sel.vehicleId, siteId: h.siteId ?? null, padId: h.padId ?? null, exploded: h.exploded === true, quiet, free });
  };

  // ------------------------------------------------------------------------------------------ render and tick
  /** The name of the screen in view: the state's, with the open page of Settings (its own focus memory, its own entrance). */
  const screenName = (st: ShellState): string => (calibrating ? 'calibrate' : settingsShown(st) && settingsPage !== null ? `${stateName(st)}/${settingsPage}` : stateName(st));
  const render = (): void => {
    const st = machine.state();
    const name = screenName(st);
    savePrefs();
    dirty = false;
    byScreen = false;
    textClock = 0;
    shown = name;
    const changed = name !== lastName;
    // (A control the pointer only rested on was not chosen: a screen that is come back to opens on what was.)
    if (lastName) {
      if (focusId && (!focusPointed || focusClicked)) focusMemory.set(lastName, focusId);
      else focusMemory.delete(lastName);
    }
    // A rebuild of the same screen keeps every scroll position.
    const scrolls = new Map<string, number>();
    if (!changed) for (const s of Array.from(root.querySelectorAll<HTMLElement>('[data-scroll]'))) scrolls.set(s.dataset['scroll']!, s.scrollTop);
    const v = screenFor(st);
    view = v;
    if (changed) screenChanges++;
    else rebuilds++;
    root.hidden = v === null;
    deps.intent({ kind: 'context', context: st.main === 'flight' || st.main === 'leaving' ? 'flight' : st.main === 'transit' ? 'transit' : 'menu' });
    if (!v) {
      railBody.replaceChildren();
      railFoot.replaceChildren();
      stageBody.replaceChildren();
      prompts.replaceChildren();
      promptKey = '';
      barKey = '';
      heroKey = '';
      lastName = name;
      focusId = null;
      // (The flight menu opens on "Back to the flight" each time: the row it was closed on may be the one that leaves.)
      focusMemory.delete('flightMenu');
      publishScrim(true);
      return;
    }
    root.dataset['chrome'] = v.chrome;
    root.dataset['screen'] = name;
    root.dataset['page'] = st.tab !== 'credits' && name === `hub/${st.tab}` ? 'tab' : 'sub';
    renderBar(v, st);
    railBody.replaceChildren(v.main);
    railFoot.replaceChildren(...(v.foot ? [v.foot] : []));
    stageBody.replaceChildren(...(v.stage ? [v.stage] : []));
    if (changed && !reduced) v.main.classList.add('sh-enter');
    builtKey = v.key?.() ?? '';
    for (const s of Array.from(root.querySelectorAll<HTMLElement>('[data-scroll]'))) {
      const top = scrolls.get(s.dataset['scroll']!);
      if (top !== undefined) s.scrollTop = top;
    }
    lastName = name;
    // The host is asked for the screen's hero BEFORE the screen reads what is drawn (its keys, its strip: heroArrival.ts),
    // so that a hero the host draws at once is offered at once, with no frame without its keys.
    frameHero(changed);
    tickChrome(st);
    v.live?.();
    if (!modal) {
      const remembered = v.focusNow ? null : changed ? focusMemory.get(name) : focusId;
      const to = remembered && byFocusId(root, remembered) ? remembered : v.focus && byFocusId(root, v.focus) ? v.focus : firstFocusable();
      // (Under fingers a page opens at its head, unless something of it is chosen already.)
      const seen = changed && (!byHand() || (to !== null && byFocusId(root, to)?.classList.contains('is-selected') === true));
      setFocus(to, seen, !(focusPointed && remembered === focusId));
    }
    refreshScrollCues(root);
    scrimFollow = SCRIM_FOLLOW_S;
    // (Again, for a free area the chrome, the focus or the scroll moved: sent only when it changed.)
    frameHero(false);
    moveMarkers();
    publishScrim(false);
  };

  const tickChrome = (st: ShellState): void => {
    if (!view) return;
    liveWho();
    liveStatus();
    liveChip();
    liveBanner();
    claimKey();
    claimEnter();
    renderPrompts(view, st);
    liveArrival(view);
  };

  /**
   * The hero a screen asks for, as the host is asked for it (`frameHero`): a turntable that names no craft shows the
   * selected one (Settings' scene; run g3: without this the arrival line stood on Settings > Graphics over a drawn craft).
   */
  const askedOf = (h: S.Hero): S.Hero => (h.subject === 'turntable' && (h.vehicleId ?? null) === null ? { ...h, vehicleId: sel.vehicleId } : h);
  /** The stage's arrival line (heroArrival.ts): what the screen's hero is while the host does not draw it yet, and how far it has come. */
  const liveArrival = (v: S.ScreenView): void => {
    const asked = askedOf(v.hero());
    const line = v.chrome === 'frame' && deps.boot().trouble === null ? arrival.next(asked, deps.heroShown?.() ?? null, S.heroName(ctx(), asked)) : null;
    if (line === null) {
      arrivalCell.remove();
      arrivalStrip.remove();
      if (arrivalKey !== null) {
        arrivalKey = null;
        setText(arrivalSaid, '');
      }
      return;
    }
    // Said once an arrival; the share is for the eye.
    if (line.key !== arrivalKey) {
      arrivalKey = line.key;
      setText(arrivalSaid, line.announce);
    }
    setText(arrivalWhat, line.what);
    setText(arrivalShare, line.percent === null ? '' : `${line.percent} %`);
    arrivalShare.hidden = line.percent === null;
    const strip = stageBody.querySelector<HTMLElement>('.sh-strip');
    if (strip) {
      if (arrivalCell.parentElement !== strip) strip.prepend(arrivalCell);
      arrivalStrip.remove();
    } else {
      if (arrivalCell.parentElement !== arrivalStrip) arrivalStrip.append(arrivalCell);
      if (arrivalStrip.parentElement !== stage) stage.append(arrivalStrip);
    }
  };

  const handsOn = (): boolean => pointerDown || (document.activeElement instanceof HTMLInputElement && root.contains(document.activeElement));

  /** The text clock: patch what changed; rebuild only when the structure did, and never under the player's hands. */
  const tick = (): void => {
    textRefreshes++;
    stale = false;
    // The link's side states follow the link: a lost connection that is being retried, a full
    // lobby's admission queue. They overlay the main state and rebuild nothing (the banner says what they mean).
    const link = deps.lobby.stores.link.get();
    machine.send({ type: 'side', side: 'reconnecting', on: link.state === 'reconnecting' });
    machine.send({ type: 'side', side: 'queued', on: link.state === 'queued' || S.lobbyWord(deps.lobby.stores, deps.identity) === 'queued' });
    if (!view) return;
    const st = machine.state();
    view.live?.();
    tickChrome(st);
    // (The plate on the way to the pad grows and shrinks with its words, and makes room for a button more.)
    if (view.chrome === 'transit') publishScrim(false);
    liveModal();
    refreshScrollCues(root);
    frameHero(false);
    if (view.key && view.key() !== builtKey) dirty = true;
    warmAhead();
  };

  // ------------------------------------------------------------------------------------------ the next screens, rastered ahead
  /**
   * CHROME'S RASTER PIPELINES FOR THE NEXT SCREENS EXIST BEFORE THE KEY. Chrome's GPU
   * process compiles a raster pipeline (Skia Graphite on D3D11) for each kind of paint the first time a frame
   * rasters it - a rounded box with a picture, a picture in a rounded clip, a gradient in a rounded box - and its
   * raster WAITS for the compile: at the title's key the hub and "Choose a craft" stood 50 to 100 ms three times
   * (app-integration-1, run l2t: 62 to 101 ms of the GPU process's main thread in `DoEndRasterCHROMIUM`).
   * So ONCE, AS SOON AS THE TITLE STANDS (its first text tick after the title is drawn: BEFORE THE SCENE'S FIRST
   * FRAME on a page whose shell ticks during the boot, as the app's does - menu-round, the lead's item 7: waiting for
   * the scene's first frame put the compiles, 183 to 200 ms of raster wait, into the moving title about 2.95 s after
   * it, where now they fall on the still title over the dark page while the renderer makes its pipelines), the two screens
   * the key leads to - hub/play and deploy/vehicle, built by their own functions on a COPY of the selection, in
   * the frame the menu shows them in (the bar's tabs or steps, the rail, its foot, the stage, the prompts, the
   * focus where the screen puts it, every list's scroll cue) - go into the page in roots of their own beside the
   * shell's (`.sh-warm`), their pictures decoded first, and come out again after WARM_FRAMES displayed frames. A
   * warm root is DRAWN AT AN OPACITY OF 0.001 (kit.ts): Chrome rasters what it draws and nothing at opacity 0 (the
   * trace: tests/browser/menu/warmAhead.spec.ts), and 0.001 of any colour moves a channel of the 8-bit frame by at
   * most 0.255 of a level, which rounds away (the same spec's picture test). It is inert and hidden from assistive technology, carries
   * no focus id, test id or scrim (none of the shell's queries, hooks or scrim rectangles can meet it: they look
   * inside the shell's root), and is contained (`contain: strict`: its layout is its own). `deps.warmAhead` false
   * leaves it out (the A/B of the lab, `&warm=0`).
   */
  const warmAhead = (): void => {
    if (warm.state !== 'waiting') return;
    const st = machine.state();
    if ((st.main !== 'boot' && st.main !== 'gate' && st.main !== 'title') || calibrating || modal) return;
    warm.state = 'loading';
    const copy: S.Selection = { ...sel };
    const base = ctx();
    const screens: { st: ShellState; build: (c: S.ScreenCtx) => S.ScreenView }[] = [
      { st: { ...st, main: 'hub', tab: 'play', overlay: null }, build: (c) => S.playScreen(c) },
      { st: { ...st, main: 'deploy', step: 'vehicle', overlay: null }, build: (c) => S.vehicleScreen(c, true) },
    ];
    warm.screens = screens.map((s) => stateName(s.st));
    const frames = screens.map((s) => warmFrame(s.build({ ...base, state: s.st, sel: copy }), s.st));
    const pictures = [...new Set(frames.flatMap(pictureUrls))];
    warm.pictures = pictures.length;
    // A picture that cannot be had is drawn by neither the screen nor its warm copy: the copy goes on without it.
    void Promise.all(pictures.map((url) => decodePicture(url).catch(() => undefined))).then(() => {
      if (warm.state !== 'loading') return;
      // In for WARM_FRAMES displayed frames and out (src/core/ui/warmRoots.ts, the HUD's mechanism too). A list's
      // scroll cue comes in as the live screen's does: a frame after the list, by its transition.
      endWarm = showWarmRoots(deps.root, frames, warm, (n) => {
        if (n === 1) for (const f of frames) for (const b of Array.from(f.querySelectorAll<HTMLElement>('.sh-scrollbox'))) b.dataset['more'] = 'true';
      });
    });
  };

  /** A screen in a warm root of its own: the frame the shell's root gives it, nothing of it findable. */
  const warmFrame = (v: S.ScreenView, st: ShellState): HTMLElement => {
    const f = el('div', 'sh-root sh-warm');
    f.dataset['chrome'] = v.chrome;
    f.dataset['motion'] = root.dataset['motion'] ?? 'full';
    f.style.setProperty('--sh-scale', String(uiScale));
    f.setAttribute('aria-hidden', 'true');
    f.inert = true;
    const tabs = el('div', 'sh-tabs');
    fillBar(tabs, v.bar, st);
    const bar = el('div', 'sh-topbar', tabs, who.cloneNode(true));
    const railOf = el('div', 'sh-rail', el('div', 'sh-rail-body', v.main), el('div', 'sh-rail-foot', ...(v.foot ? [v.foot] : [])));
    const stageOf = el('div', 'sh-stage', el('div', '', ...(v.stage ? [v.stage] : [])), el('div', 'sh-side'));
    const bottom = el('div', 'sh-bottombar', status.cloneNode(true), el('div', 'sh-prompts', ...promptButtons(v.prompts().slice(0, 5), 'menu')));
    f.append(el('div', 'sh-shade'), stageOf, bar, railOf, bottom);
    // The screen's entrance, as `render` gives a screen that changes (every list's scroll cue - a gradient over the
    // list's foot, shown whenever the list is longer than the window allows - comes on a frame after: `warmAhead`).
    if (!reduced) v.main.classList.add('sh-enter');
    // The focus where the screen would put it (its look is part of the screen's first frame).
    const focusOn = v.focus ?? railOf.querySelector<HTMLElement>('[data-focus]')?.dataset['focus'];
    for (const e of Array.from(f.querySelectorAll<HTMLElement>('[data-focus]'))) if (e.dataset['focus'] === focusOn) e.classList.add('is-focus');
    for (const e of [f, ...Array.from(f.querySelectorAll<HTMLElement>('*'))]) {
      delete e.dataset['focus'];
      delete e.dataset['testid'];
      delete e.dataset['scrim'];
      e.removeAttribute('id');
    }
    return f;
  };

  const moveMarkers = (): void => {
    if (!view?.markers || view.markers.length === 0 || !deps.project) return;
    const s = stage.getBoundingClientRect();
    const named: { y: number; x: number; label: HTMLElement; el: HTMLElement }[] = [];
    marks = [];
    for (const m of view.markers) {
      const p = deps.project(m.siteId, m.padId);
      const t = p ? `translate(${Math.round(p.x - s.left)}px, ${Math.round(p.y - s.top)}px) translateY(-50%)` : 'translate(-200vw, 0)';
      if (m.el.style.transform !== t) m.el.style.transform = t;
      const label = m.el.querySelector<HTMLElement>('span');
      if (p && label) named.push({ x: p.x, y: p.y, label, el: m.el });
      const mark = p ? m.el.querySelector<HTMLElement>('i') : null;
      if (mark) marks.push(mark.getBoundingClientRect());
    }
    // Pads that stand close together: their names are stacked, one below the other, never over each other - AND NEVER
    // OVER ANOTHER PAD'S MARK (menu-round, item 4: a name stacked down lay on the diamond of a pad below it, and its
    // letters were read against that white outline: "Launch Complex 6 (light)" at 1.7:1 in the legibility suite). A
    // name whose line passes a mark to its right starts right of the last such mark.
    named.sort((a, b) => a.y - b.y || a.x - b.x);
    const line = named[0] ? Math.max(18, named[0].label.offsetHeight + 3) : 0;
    const placed: { x: number; y: number }[] = [];
    for (const n of named) {
      let y = n.y;
      for (const p of placed) if (Math.abs(p.x - n.x) < 260 && y < p.y + line && y > p.y - line) y = p.y + line;
      placed.push({ x: n.x, y });
      let dx = 0;
      const reach = n.label.offsetWidth + line;
      for (const o of named) if (o !== n && o.x > n.x && o.x - n.x < reach && Math.abs(o.y - y) < line) dx = Math.max(dx, o.x - n.x);
      const t = y === n.y && dx === 0 ? '' : `translate(${Math.round(dx)}px, ${Math.round(y - n.y)}px)`;
      if (n.label.style.transform !== t) n.label.style.transform = t;
      // Where the name STANDS once its move is done (it glides there: its rectangle now may be mid-way): the map's
      // crossing names keep off it (`moveMap`).
      const at = n.el.getBoundingClientRect();
      const left = at.left + n.label.offsetLeft + Math.round(dx);
      const top = at.top + n.label.offsetTop + Math.round(y - n.y);
      marks.push({ left, top, right: left + n.label.offsetWidth, bottom: top + n.label.offsetHeight });
    }
  };
  /** The pads' marks and names as they stand on the page (viewport px), after the last `moveMarkers`. */
  let marks: { left: number; top: number; right: number; bottom: number }[] = [];

  /**
   * The wall map of the screen's site, drawn on the live globe: its lines are projected again whenever the camera
   * has moved (three points of the map say so), its weight is the screen's (the site's night) times, on the dive,
   * how far the camera still is (the floodlit pad takes over from the drawing as it closes in).
   */
  let mapKey = '';
  /** The drawn width of a crossing's name, px: measured once per element (its words and its type do not change; a new size of the menu builds new elements). */
  const labelWidths = new WeakMap<SVGTextElement, number>();
  const labelWidth = (t: SVGTextElement): number => {
    let w = labelWidths.get(t);
    if (w === undefined || w === 0) {
      w = t.getComputedTextLength();
      labelWidths.set(t, w);
    }
    return w;
  };
  /** The height of a crossing's name, px (its type's size; measured once per element, as its width is). */
  const labelHeights = new WeakMap<SVGTextElement, number>();
  const labelHeight = (t: SVGTextElement): number => {
    let h = labelHeights.get(t);
    if (h === undefined) {
      h = parseFloat(getComputedStyle(t).fontSize);
      labelHeights.set(t, h);
    }
    return h;
  };
  const moveMap = (): void => {
    const m = view?.map;
    const project = deps.projectGeo;
    if (!m || !project) return;
    const data = siteMapOf(deps.defs.sections, m.siteId);
    const site = deps.defs.sites[m.siteId];
    if (!data || !site) return;
    let weight = Number(m.root.dataset['weight'] ?? '0');
    const loc = padLocationOf(site);
    const s = stage.getBoundingClientRect();
    // Pixels a kilometre spans at the site, as the camera stands now.
    let pxPerKm = 0;
    if (weight > 0) {
      // Measured AT the site over the shortest step that spans enough pixels to measure: from orbit that is five
      // kilometres of latitude, close to the pad fifty metres (a long step seen from close by runs to the horizon,
      // foreshortened or out of view: measured over it the map came back in the last seconds of the dive).
      const a = project(m.siteId, loc.latDeg, loc.lonDeg);
      const kmPerDeg = ((deps.defs.bodies[site.bodyId]?.radius ?? 0) * (Math.PI / 180)) / 1000;
      if (a && kmPerDeg > 0) {
        for (const step of MAP_SCALE_STEPS_DEG) {
          const b = project(m.siteId, loc.latDeg + step, loc.lonDeg);
          if (!b) continue;
          const px = Math.hypot(a.x - b.x, a.y - b.y);
          pxPerKm = px / (step * kmPerDeg);
          if (px >= MAP_SCALE_MIN_PX) break;
        }
      }
      // On the dive none of the map is left once the camera is close; a site that cannot be measured (not in view) keeps what it has.
      if (m.fadeNear && s.height > 0 && pxPerKm > 0) weight *= Math.min(1, Math.max(0, (MAP_GONE_KM_SHARE - pxPerKm / s.height) / (MAP_GONE_KM_SHARE - MAP_FULL_KM_SHARE)));
    }
    const opacity = (Math.round(weight * 50) / 50).toString();
    if (m.root.style.opacity !== opacity) m.root.style.opacity = opacity;
    // By day the coast alone is drawn: the scale belongs to the wall map.
    const scaleOpacity = m.root.dataset['coast'] === 'true' ? '0' : opacity;
    if (m.scale.root.style.opacity !== scaleOpacity) m.scale.root.style.opacity = scaleOpacity;
    if (m.fadeNear) for (const k of view?.markers ?? []) if (k.el.style.opacity !== opacity) k.el.style.opacity = opacity;
    if (weight <= 0) return;
    // The scale: a bar of a round length, and its words (rewritten only when the length changes).
    const bar = scaleBar(pxPerKm, s.width * MAP_SCALE_MAX_SHARE, (x) => deps.format.number(x));
    const barWidth = bar ? `${Math.round(bar.px)}px` : '0px';
    if (m.scale.bar.style.width !== barWidth) m.scale.bar.style.width = barWidth;
    setText(m.scale.words, bar ? bar.label : '');
    const first = data.coast[0]?.[0];
    const lastLine = data.coast[data.coast.length - 1];
    const last = lastLine?.[lastLine.length - 1];
    const at = (p: readonly [number, number] | undefined): string => {
      const q = p ? project(m.siteId, p[0], p[1]) : null;
      return q ? `${Math.round(q.x * 4)},${Math.round(q.y * 4)}` : 'x';
    };
    const centre = project(m.siteId, loc.latDeg, loc.lonDeg);
    // From close the coast is drawn with its fine part near the pads (the map's own lines are straight segments there).
    const coast = coastFor(data, pxPerKm);
    const key = `${m.siteId}|${at(first)}|${at(last)}|${centre ? `${Math.round(centre.x * 4)},${Math.round(centre.y * 4)}` : 'x'}|${Math.round(s.left)},${Math.round(s.top)}|${coast === data.coast}`;
    if (key === mapKey && m.path.hasAttribute('d')) return;
    mapKey = key;
    const origin = { x: s.left, y: s.top };
    const at2 = (lat: number, lon: number): { x: number; y: number } | null => project(m.siteId, lat, lon);
    m.path.setAttribute('d', mapPath({ spanKm: data.spanKm, coast }, at2, origin));
    m.grid.setAttribute('d', mapPath({ spanKm: data.spanKm, coast: m.graticule.lines }, at2, origin));
    // Each crossing's name beside it; one that would stand on a pad's marker or its name is left out.
    const pads = (view?.markers ?? []).map((k) => deps.project?.(k.siteId, k.padId) ?? null);
    const scaleBox = m.scale.root.getBoundingClientRect();
    for (const l of m.labels) {
      const p = at2(l.latDeg, l.lonDeg);
      const right = p !== null ? p.x + MAP_LABEL_OFFSET + labelWidth(l.el) : 0;
      // A name is written whole or not at all: one the free area's right edge would cut is left out, and one that would stand on the scale bar.
      const whole = p !== null && right <= s.right - MAP_LABEL_OFFSET && !(right > scaleBox.left - MAP_LABEL_CLEAR.scale && p.x < scaleBox.right && p.y > scaleBox.top - MAP_LABEL_CLEAR.scale && p.y < scaleBox.bottom + MAP_LABEL_CLEAR.y);
      // ...nor on a pad's mark or name WHERE IT STANDS (menu-round, gallery at 3840 x 2160 by night: a name stacked below
      // its pad, out of the clearance about the pad's point, lay under "19° N 156° W").
      const x0 = p !== null ? p.x + MAP_LABEL_OFFSET : 0;
      const y1 = p !== null ? p.y - MAP_LABEL_OFFSET : 0;
      const y0 = y1 - labelHeight(l.el);
      const onMark = marks.some((b) => x0 < b.right + MAP_LABEL_OFFSET && right > b.left - MAP_LABEL_OFFSET && y0 < b.bottom + MAP_LABEL_OFFSET && y1 > b.top - MAP_LABEL_OFFSET);
      const clear = p !== null && whole && !onMark && pads.every((q) => q === null || p.x + MAP_LABEL_CLEAR.left < q.x || p.x > q.x + MAP_LABEL_CLEAR.right || Math.abs(p.y - q.y) > MAP_LABEL_CLEAR.y);
      const shown = clear ? '' : 'none';
      if (l.el.style.display !== shown) l.el.style.display = shown;
      if (!p || !clear) continue;
      l.el.setAttribute('x', (Math.round((p.x - origin.x + MAP_LABEL_OFFSET) * 10) / 10).toString());
      l.el.setAttribute('y', (Math.round((p.y - origin.y - MAP_LABEL_OFFSET) * 10) / 10).toString());
    }
  };

  const firstFocusable = (): string | null => (modal ? modal.root : rail).querySelector<HTMLElement>('[data-focus]')?.dataset['focus'] ?? root.querySelector<HTMLElement>('.sh-stage [data-focus]')?.dataset['focus'] ?? null;

  /** `picked` is false while the pointer only passes over a control: that lights it and chooses nothing. */
  const setFocus = (id: string | null, scroll: boolean, picked = true): void => {
    for (const e of Array.from(root.querySelectorAll('.is-focus'))) e.classList.remove('is-focus');
    if (id !== focusId) focusClicked = false;
    focusId = id;
    focusPointed = !picked;
    if (!id) return;
    const e = byFocusId(modal ? modal.root : root, id);
    if (!e) return;
    e.classList.add('is-focus');
    if (document.activeElement !== e) e.focus({ preventScroll: true });
    // A long list scrolls inside its box to keep a focus moved by KEY in view (never under a resting pointer).
    if (scroll) revealInScroll(e);
    view?.onFocus?.(id, picked);
    claimEnter();
  };

  /** The button at the foot of the screen (or the card's own answer) that carries the Enter cap; null on a screen without one. */
  const primaryButton = (): HTMLElement | null => (modal ? byFocusId(modal.root, 'modal-primary') : railFoot.querySelector<HTMLElement>('.sh-primary'));
  /**
   * WHAT ENTER ACTS ON is what the button with the Enter cap says, unless the player has gone to another control by key:
   * a pointer that rests on a control, or a click that is over, does not claim it. A row that is chosen already is what
   * the button is about. (An act that cannot be undone keeps Enter on its way out.)
   */
  const enterTarget = (): HTMLElement | null => {
    const main = primaryButton();
    const at = focusId ? byFocusId(modal ? modal.root : root, focusId) : null;
    if (!main) return at instanceof HTMLInputElement ? null : at;
    if (modal?.spec.irreversible && focusPointed) return byFocusId(modal.root, 'modal-secondary') ?? main;
    const goesOn = !at || focusPointed || at instanceof HTMLInputElement || at.classList.contains('is-selected') || at.getAttribute('aria-selected') === 'true';
    return goesOn ? main : at;
  };
  /** The Enter cap stands on the button only while Enter is its. */
  const claimEnter = (): void => {
    const main = primaryButton();
    main?.querySelector('.sh-key')?.classList.toggle('sh-key-off', enterTarget() !== main);
  };

  const focusables = (): { id: string; rect: DOMRect }[] =>
    // A disabled control is still a place the focus can rest on: its reason is read there.
    Array.from((modal ? modal.root : root).querySelectorAll<HTMLElement>('[data-focus]'))
      .filter((e) => e.offsetParent !== null)
      .map((e) => ({ id: e.dataset['focus']!, rect: e.getBoundingClientRect() }));

  const move = (dir: Direction): boolean => {
    pointerMoved = false;
    const all = focusables();
    const cur = all.find((c) => c.id === focusId);
    if (!cur) {
      if (all.length === 0 && (dir === 'up' || dir === 'down')) scrollPage(dir === 'down' ? 1 : -1);
      else setFocus(all[0]?.id ?? null, true);
      return true;
    }
    const next = nextInDirection(cur.rect, all.filter((c) => c.id !== cur.id), dir);
    if (next) setFocus(next, true);
    else if (dir === 'up' || dir === 'down') scrollPage(dir === 'down' ? 1 : -1);
    return true;
  };
  /** Up and down past the last control scroll a long read (the rules, the credits, the keys) by most of a page. */
  const scrollPage = (sign: number): void => {
    const boxes = Array.from(root.querySelectorAll<HTMLElement>('.sh-reading .sh-scroll, .sh-scroll')).filter((b) => b.scrollHeight > b.clientHeight + 1);
    const box = boxes[0];
    if (box) box.scrollBy({ top: sign * box.clientHeight * 0.8, behavior: reduced ? 'auto' : 'smooth' });
  };

  const runAction = (action: string): boolean => {
    const st = machine.state();
    // While the calibration flies no key reaches the menu under it.
    if (calibrating) return true;
    if (modal) {
      // A card the menu opened by itself takes no key in its first moment: the key was meant for the screen under it (N5).
      if (!armed(modal)) return true;
      switch (action) {
        case 'menu:activate': {
          const e = enterTarget();
          if (e && e.getAttribute('aria-disabled') !== 'true') activate(e);
          return true;
        }
        case 'menu:back':
          cancelModal();
          return true;
        case 'menu:remove':
          // Only on a card the player asked for: one that came by itself has no destructive key (N5).
          if (modal.remove && !modal.busy && !modal.unbidden) {
            const r = modal.remove;
            closeModal();
            r.run();
          }
          return true;
        case 'menu:up':
        case 'menu:left':
          return move(action === 'menu:up' ? 'up' : 'left');
        case 'menu:down':
        case 'menu:right':
          return move(action === 'menu:down' ? 'down' : 'right');
        default:
          // A card holds the menu: no other action reaches the screen under it.
          return true;
      }
    }
    if (st.main === 'transit') {
      if (action === 'transit:skip') {
        deps.intent({ kind: 'riseBack', reason: 'skip' });
        return true;
      }
      if (action === 'transit:autopilot' && st.entry === 'launch') {
        deps.intent({ kind: 'autopilot' });
        return true;
      }
      if (action === 'transit:back' && holding > S.TRANSIT_BACK_AFTER_S) {
        if (st.entry === 'launch' && flow().pending() !== null) {
          // Withdraw the request (queued or not yet answered); its refusal brings the camera back. A seat that
          // lands first stands, and the flight goes on.
          leaveRequest();
        } else {
          deps.intent({ kind: 'riseBack', reason: 'The player went back while the server had not answered.' });
          send({ type: 'spawnFailed' });
        }
        return true;
      }
      return false;
    }
    if (st.main === 'title' || st.main === 'gate' || st.main === 'boot') {
      if (action === 'menu:secondary') return view?.actions?.['menu:secondary']?.() ?? false;
      // Back is not "begin": Esc, Backspace and the browser's Back do nothing on the title.
      if (action === 'menu:back') return false;
      if (st.main === 'title' && deps.boot().mayClick) {
        begin();
        return true;
      }
      return false;
    }
    // A banner's action is the urgent one: its key does what the banner says.
    if (action === 'menu:secondary' && banner.action && st.lock === null) {
      banner.action();
      return true;
    }
    const custom = view?.actions?.[action];
    if (custom && custom()) return true;
    switch (action) {
      case 'menu:up':
        return move('up');
      case 'menu:down':
        return move('down');
      case 'menu:left':
        return move('left');
      case 'menu:right':
        return move('right');
      case 'menu:activate': {
        const e = enterTarget();
        if (!e || e.getAttribute('aria-disabled') === 'true') return false;
        activate(e);
        return true;
      }
      case 'menu:back':
        if (st.lock !== null) return true;
        // A page of Settings goes back to Settings' list.
        if (settingsShown(st) && settingsPage !== null) {
          openSettingsPage(null);
          return true;
        }
        if (st.main === 'flightMenu' && overlayPanel !== null) {
          overlayPanel = null;
          dirty = true;
          byScreen = true;
          return true;
        }
        if (st.main === 'hub' && st.tab === 'play' && st.overlay === null && practiceOn()) {
          send({ type: 'side', side: 'practice', on: false });
          return true;
        }
        if (st.main === 'deploy' && st.step === 'vehicle' && practiceOn()) send({ type: 'side', side: 'practice', on: false });
        // A refusal that has been read does not follow the player back down the flow.
        if (st.main === 'deploy' && st.step !== 'vehicle') flow().acknowledge();
        send({ type: st.main === 'deploy' && byHand() ? 'home' : 'back' });
        return true;
      case 'menu:prevTab':
      case 'menu:nextTab': {
        if (st.main !== 'hub' || view?.bar !== 'tabs') return false;
        const i = HUB_TABS.indexOf(st.tab);
        const n = HUB_TABS.length;
        send({ type: 'tab', tab: HUB_TABS[(i + (action === 'menu:nextTab' ? 1 : n - 1)) % n]! });
        return true;
      }
      default:
        return false;
    }
  };

  // ------------------------------------------------------------------------------------------ DOM events
  const onKeyDown = (e: KeyboardEvent): void => {
    const st = machine.state();
    if (st.main === 'flight' || st.main === 'leaving') return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    // A key of an input method's composition (the Enter that commits it) is the text field's, never an action.
    if (e.isComposing || e.keyCode === 229) return;
    // Under the "make the window larger" overlay the menu takes no key.
    if (tooSmall()) return;
    // The keys have the focus now: what comes to lie under a resting pointer does not take it (finding 21).
    pointerMoved = false;
    // A key acts on the screen as it stands: a rebuild the text clock has not drawn yet is drawn first.
    if (dirty && (byScreen || !handsOn())) render();
    const editing = e.target instanceof HTMLInputElement;
    const table = st.main === 'transit' ? deps.keys.transit : deps.keys.menu;
    const action = table.find((k) => k.code === e.code)?.action ?? null;
    if (st.main === 'title' && !modal) {
      if (e.repeat || NOT_ANY_KEY.test(e.code) || action === 'menu:back') return;
      if (action === 'menu:secondary') {
        if (runAction(action)) e.preventDefault();
        return;
      }
      if (deps.boot().mayClick) {
        e.preventDefault();
        const on = byHand() && action === 'menu:activate' ? byFocusId(root, focusId ?? '') : null;
        if (on) activate(on);
        else begin();
      }
      return;
    }
    if (e.code === 'Tab' && modal) {
      // A card holds the focus too.
      e.preventDefault();
      const all = focusables();
      const i = all.findIndex((c) => c.id === focusId);
      setFocus(all[(i + (e.shiftKey ? all.length - 1 : 1)) % Math.max(1, all.length)]?.id ?? null, true);
      return;
    }
    if (!action) return;
    // In a text field only the keys that leave it act: Enter (the screen's primary action), Esc and the arrows
    // up/down. A letter that is also a menu key (W, S, F, R ...) or Space is typed into the field.
    if (editing && !TEXT_FIELD_KEYS.has(e.code)) return;
    if (e.repeat && action !== 'menu:up' && action !== 'menu:down' && action !== 'menu:left' && action !== 'menu:right') {
      e.preventDefault();
      return;
    }
    if (runAction(action)) e.preventDefault();
  };
  const hover = (target: EventTarget | null): void => {
    const t = (target as HTMLElement | null)?.closest?.<HTMLElement>('[data-focus]');
    if (!t || !root.contains(t) || t.dataset['focus'] === focusId) return;
    if (modal && !modal.root.contains(t)) return;
    setFocus(t.dataset['focus']!, false, false);
  };
  let pointerAt = { x: NaN, y: NaN };
  const onPointerMove = (e: PointerEvent): void => {
    // Only a pointer that MOVED takes the focus: the browser sends over and move events of its own when the page
    // changes under a pointer at rest (a new screen, a list that scrolls), and those are not the player's hand.
    if (e.clientX === pointerAt.x && e.clientY === pointerAt.y) return;
    pointerAt = { x: e.clientX, y: e.clientY };
    // The first move after the keys were used takes the focus to what is under the pointer (its `pointerover` came before the move).
    if (!pointerMoved && e.pointerType !== 'touch') {
      pointerMoved = true;
      hover(e.target);
    }
  };
  const onPointerOver = (e: PointerEvent): void => {
    // (A finger is over nothing until it presses, and the focus it would take from a field shuts the keyboard before the press has landed.)
    if (e.pointerType === 'touch') return;
    // The pointer moves the focus only when the POINTER moved: a list scrolling under a resting pointer does not, nor a new screen under one.
    if (!pointerMoved || (e.clientX === pointerAt.x && e.clientY === pointerAt.y)) return;
    hover(e.target);
  };
  const onFocusIn = (e: FocusEvent): void => {
    const t = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-focus]');
    if (!t || t.dataset['focus'] === focusId) return;
    if (modal && !modal.root.contains(t)) {
      setFocus(focusId, false);
      return;
    }
    // (The focus a press gives comes before its click, and the click does the choosing.)
    setFocus(t.dataset['focus']!, false, !pointerDown);
  };
  const onPointerDown = (): void => {
    pointerDown = true;
  };
  // (After a tap the browser presses once more as a mouse, and that is the press that gives the focus.)
  const onMouseDown = (e: MouseEvent): void => {
    if (e.button === 0) pointerDown = true;
  };
  const onPointerUp = (): void => {
    pointerDown = false;
  };
  // What a click went through, as it was when it was dispatched (a control's click may rebuild the screen).
  const onControl = (e: Event): boolean => e.composedPath().some((n) => n instanceof HTMLElement && (n.dataset['focus'] !== undefined || n.classList.contains('sh-prompt') || n.classList.contains('sh-dialog')));
  const beginByClick = (e: MouseEvent, inRoot: boolean): void => {
    if (machine.state().main !== 'title' || modal || !deps.boot().mayClick || tooSmall()) return;
    if (inRoot ? !onControl(e) : !e.composedPath().includes(root)) begin();
  };
  /** (Before the control's own handler, which may leave the screen.) */
  const onControlClick = (e: MouseEvent): void => {
    focusClicked = focusId !== null && (e.target as HTMLElement | null)?.closest?.<HTMLElement>('[data-focus]')?.dataset['focus'] === focusId;
  };
  const onRootClick = (e: MouseEvent): void => beginByClick(e, true);
  const onDocClick = (e: MouseEvent): void => beginByClick(e, false);
  // History trap: one entry is kept above the page's; Back (and the mouse's back button, which is the browser's
  // Back) is menu-back, handled once, here. Chrome skips, on Back, a history entry pushed without a user gesture,
  // so the trap's entry is pushed (and pushed again after each Back) on the next key press or pointer press.
  let trapArmed = false;
  const armTrap = (): void => {
    if (trapArmed) return;
    trapArmed = true;
    history.pushState({ shell: true }, '');
  };
  const onPopState = (): void => {
    trapArmed = false;
    const st = machine.state();
    if (st.main === 'flight') {
      overlayPanel = null;
      send({ type: 'openFlightMenu' });
    } else if (st.main !== 'leaving') runAction(st.main === 'transit' ? 'transit:back' : 'menu:back');
  };
  // The page's edge (review 2, N7): a reload, a closed tab or a Back past the trap while a recovery code is shown
  // and not yet confirmed would lose it for good. The browser asks before it leaves, for exactly that long.
  const onBeforeUnload = (e: BeforeUnloadEvent): void => {
    if (identityFlow.recoveryCode === null && newCode === null) return;
    e.preventDefault();
    e.returnValue = '';
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  window.addEventListener('keydown', armTrap, { capture: true });
  window.addEventListener('pointerdown', armTrap, { capture: true });
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('popstate', onPopState);
  window.addEventListener('pointerup', onPointerUp, { capture: true });
  window.addEventListener('pointercancel', onPointerUp, { capture: true });
  window.addEventListener('mouseup', onPointerUp, { capture: true });
  document.addEventListener('click', onDocClick);
  root.addEventListener('pointerdown', onPointerDown, { capture: true });
  root.addEventListener('mousedown', onMouseDown, { capture: true });
  root.addEventListener('pointermove', onPointerMove, { passive: true });
  root.addEventListener('pointerover', onPointerOver);
  root.addEventListener('focusin', onFocusIn);
  root.addEventListener('click', onControlClick, { capture: true });
  root.addEventListener('click', onRootClick);

  const canvasRect = (): DOMRect => deps.canvas.getBoundingClientRect();
  const publishScrim = (closed: boolean): void => {
    const rects: ScrimRect[] = closed ? [] : scrimRectsOf(root, canvasRect(), window.devicePixelRatio || 1, 1);
    const key = rects.map((r) => `${Math.round(r.x0)},${Math.round(r.y0)},${Math.round(r.x1)},${Math.round(r.y1)}`).join(';');
    if (key === lastScrim) return;
    lastScrim = key;
    lastScrimCount = rects.length;
    deps.publishScrim(rects);
  };
  const onResize = (): void => {
    stale = true;
    scrimFollow = SCRIM_FOLLOW_S;
    heroKey = '';
  };
  window.addEventListener('resize', onResize);
  const onScroll = (): void => {
    scrimFollow = SCRIM_FOLLOW_S;
    refreshScrollCues(root);
  };
  root.addEventListener('scroll', onScroll, { capture: true, passive: true });
  // (Folded into a tablet, or out of it: the page is the other one.)
  const letKeyboard = followHands(root, () => (dirty = byScreen = true));

  const endWords = (end: FlightEnd): S.ModalSpec => {
    const rules = session().stores.rules.get();
    const name = end.craftName !== null ? `⁨${clipText(end.craftName, S.NAME_MAX)}⁩` : 'Your craft';
    const said: (Node | string)[] = end.reason !== null ? [el('p', 'sh-body sh-dim', playerText(end.reason, 240))] : [];
    switch (end.cause) {
      case 'rolledBack':
        // The host says THAT the craft was rolled back, not which clock ran out: the rule is stated, none is guessed (review 2, N9).
        return notice('flightEnded', 'Back in the hangar', [`${name} was rolled back from its pad, and the pad went to the next launch.`, `A pad is yours for ${span(rules.pads.maxStay)}, and ${span(rules.pads.stayExtension)} more while engines run; one that stands ready with nobody aboard goes when a launch waits for the pad.`, 'Nothing is lost. Launch again when you are ready.', ...said]);
      case 'takenOver':
        if (end.craftName === null) return notice('flightEnded', 'Opened somewhere else', ['This account opened the game in another tab or on another device. That session goes on from where you were: only one session plays at a time.', ...said], 'warn');
        return notice('flightEnded', 'Flown from somewhere else', [`This account opened the game in another tab or on another device. That session flies ${name} now: only one session flies at a time.`, ...said], 'warn');
      case 'destroyed':
        return notice('flightEnded', 'Your craft is gone', [`${name} was destroyed.`, ...said, `Collisions and damage are real here. Wreckage on the ground is removed after ${span(rules.expiry.wreckRetention)}.`], 'warn');
      case 'sessionLost':
        return notice('flightEnded', 'The connection was lost in flight', [`It was gone for longer than the ${span(rules.disconnect.reconnectGrace)} your flight is carried for. The throttle closed and ${name} flew on unattended: nobody staged or opened a parachute.`, 'Look for it in My Ships.', ...said], 'warn');
      case 'resumeRefused':
        return notice('flightEnded', 'This ship cannot be resumed now', said.length > 0 ? said : ['The universe gave no reason.'], 'warn');
      case 'notLetIn':
        return notice('flightEnded', end.craftName !== null ? `You cannot go to ${name} now` : 'You cannot go back there now', said.length > 0 ? said : ['The universe gave no reason.'], 'warn');
      case 'practiceLost':
        return notice('flightEnded', 'Your practice flight is over', ['The browser lost the graphics card for a moment, and the game had to load again. A practice flight is not kept.'], 'warn');
    }
  };

  return {
    machine,
    get spawn() {
      return flow();
    },
    action: runAction,
    update(realDt) {
      if (isHolding) holding += realDt;
      if (note) {
        note.left -= realDt;
        if (note.left <= 0) {
          note = null;
          stale = true;
        }
      }
      if (lapsedFor > 0) lapsedFor -= realDt;
      if (padReady && padReady.left !== null) {
        padReady.left -= realDt;
        if (padReady.left <= 0) lapsePad();
      }
      // The ready pad's card, then a notice that waits: whenever no card is open and the menu is in view.
      leadOn();
      if (!modal && (padReady !== null || notices.length > 0 || newCode !== null || offerCode)) offerCards();
      textClock += realDt;
      if (textClock >= 1 / TEXT_HZ) {
        textClock = 0;
        if (dirty && (byScreen || !handsOn())) {
          textRefreshes++;
          render();
        } else if (view) tick();
        else stale = false;
      }
      if (view) {
        moveMarkers();
        moveMap();
      }
      if (scrimFollow > 0 && view) {
        scrimFollow -= realDt;
        publishScrim(false);
      }
    },
    booted: () => send({ type: 'booted' }),
    gatePassed: () => send({ type: 'gatePassed' }),
    transitStatus(text, h) {
      transitText = text;
      isHolding = h;
      if (!h) holding = 0;
    },
    handOver() {
      transitText = null;
      isHolding = false;
      holding = 0;
      // (Where the next launch of this craft begins: at the pad it left, not at the one that was asked for.)
      transitRequest = transitRequest && seatedRequest(transitRequest);
      if (transitRequest) Object.assign(sel, { siteId: transitRequest.site, padId: transitRequest.pad });
      focusMemory.delete('deploy/pad');
      flow().acknowledge();
      send({ type: 'seated' });
      render();
    },
    takeUp(vesselId, name) {
      if (machine.state().main === 'title' && deps.boot().mayClick) begin();
      const st = machine.state();
      if (st.main !== 'hub' || st.lock !== null || modal) return false;
      resume(vesselId, name);
      return true;
    },
    comeIn(to) {
      if (machine.state().main === 'title' && deps.boot().mayClick) begin();
      const st = machine.state();
      if (st.main !== 'hub' || st.lock !== null || modal) return false;
      comeIn(to);
      return true;
    },
    left() {
      overlayPanel = null;
      if (!practiceOn() && !codeOffered) offerCode = true;
      send({ type: 'left' });
      render();
      // Back at the menu: a pad that came up meanwhile, then what the host had to say about the flight.
      offerCards();
    },
    openFlightMenu() {
      overlayPanel = null;
      send({ type: 'openFlightMenu' });
      render();
    },
    flightEnded(end) {
      const st = machine.state();
      if (end.cause === 'rolledBack' && (st.main === 'title' || st.main === 'hub' || st.main === 'deploy')) {
        // The directory's word about a pad nobody came to: the ready card's own end, said once.
        if (padReady) lapsePad();
        else if (lapsedFor <= 0) queueNotice(endWords(end));
        return;
      }
      const words = endWords(end);
      if (st.main === 'flight' || st.main === 'flightMenu') {
        // A card that holds the flight menu goes first (review 2, N4): what it asked about is a flight that is
        // over. The camera rises back as after a leave; the explanation opens when it is at the menu (`left()`).
        if (modal) closeModal();
        overlayPanel = null;
        notices.push({ spec: words, overFlight: false });
        deps.intent({ kind: 'leave' });
        send({ type: 'ended' });
        render();
      } else if (st.main === 'transit') {
        deps.intent({ kind: 'riseBack', reason: end.reason });
        send({ type: 'spawnFailed' });
        queueNotice(words);
      } else queueNotice(words);
    },
    ask(card) {
      const before = asked;
      asked = card;
      const waiting = notices.findIndex((n) => n.spec === before);
      if (waiting >= 0) notices.splice(waiting, 1);
      if (before !== null && modal?.spec === before) closeModal();
      if (card !== null) queueNotice(card);
    },
    showNewCode: (code) => showNewCode(code, 'recovered'),
    flyAgain(lost) {
      const st = machine.state();
      const vehicle = deps.defs.vehicles[lost.vehicleId];
      if (!vehicle || (st.main !== 'flight' && st.main !== 'flightMenu')) return;
      const caps = deps.capabilities(vehicle, session().stores.rules.get());
      const fit = { massWet: caps.massWet, diameter: caps.diameter, rules: session().stores.rules.get(), tolerance: deps.padLimitTolerance };
      const before = transitRequest?.vehicleId === lost.vehicleId ? transitRequest : null;
      const request = S.launchAgain(deps.defs, { ...lost, ...(before ? { name: before.name, site: before.site, pad: before.pad } : {}) }, session(), caps.padClass, fit);
      if (!request) return;
      if (modal) closeModal();
      overlayPanel = null;
      leaveErr = null;
      transitRequest = request;
      resumeName = null;
      // The briefing is where a full range or a refusal leads: it is this launch's.
      Object.assign(sel, { vehicleId: request.vehicleId, siteId: request.site, padId: request.pad });
      const f = flow();
      f.acknowledge();
      send({ type: 'again' });
      deps.intent({ kind: 'transit', request, practice: practiceOn(), startView: S.startViewFor(deps.defs, request.vehicleId, sel.startView), again: true });
      void f.spawn(request);
    },
    focused: () => focusId,
    hooks: () => {
      const st = machine.state();
      return { state: stateName(st), main: st.main, side: st.side, focus: focusId, scrimRects: lastScrimCount, spawn: flow().phase().kind, practice: practiceOn(), textRefreshes, screenChanges, rebuilds, modal: modal?.spec.name ?? null, modalReady: modal === null || (armed(modal) && !modal.busy), padReady: padReady !== null, lock: st.lock, chip: chip.root !== null, settings: settingsShown(st) ? (settingsPage ?? 'list') : null, warm: { state: warm.state, screens: warm.screens.slice(), pictures: warm.pictures, shownAt: warm.shownAt, removedAt: warm.removedAt } };
    },
    dispose() {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('keydown', armTrap, { capture: true });
      window.removeEventListener('pointerdown', armTrap, { capture: true });
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('pointerup', onPointerUp, { capture: true });
      window.removeEventListener('pointercancel', onPointerUp, { capture: true });
      window.removeEventListener('mouseup', onPointerUp, { capture: true });
      window.removeEventListener('resize', onResize);
      root.removeEventListener('scroll', onScroll, { capture: true });
      document.removeEventListener('click', onDocClick);
      offLobbyFlow();
      offPracticeFlow();
      lobbyFlow.dispose();
      practiceFlow?.dispose();
      for (const off of storeOffs) off();
      deps.publishScrim([]);
      letKeyboard();
      endWarm?.();
      if (warm.state === 'loading') warm.state = 'done';
      root.remove();
    },
  };
}

/** The pictures a built screen draws: the URLs of its elements' background images. */
function pictureUrls(f: HTMLElement): string[] {
  const out: string[] = [];
  for (const e of Array.from(f.querySelectorAll<HTMLElement>('*'))) {
    const m = /^url\("(.*)"\)$/.exec(e.style.backgroundImage);
    if (m) out.push(m[1]!);
  }
  return out;
}

/** A picture loaded and decoded (the browser's memory cache then answers the screen's background image). */
function decodePicture(url: string): Promise<void> {
  const img = new Image();
  img.src = url;
  return img.decode();
}

// Words shared with the screens (kept here so the banner reads like the queue card).
import { formatEstimate as estimateWords, ordinal as ordinalWords } from './spawnFlow';
void identityLocked;
