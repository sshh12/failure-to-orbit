/**
 * The menu's screens, first half (frontend-ux 5): title, Play, the lobby, the Hangar and the
 * choice of a craft, the choice of a site and pad, the briefing with the launch queue, the transit and the
 * flight menu. `screensMore.ts` holds My Ships, the rules, Credits, Controls and Settings.
 *
 * A screen is built ONCE for a given structure and then patched in place: `key()` names the structure (which
 * rows exist, which phase the request is in), `live()` rewrites the text that changes (counts, waits, clocks) in
 * its own nodes. The shell rebuilds a screen only when its key changes, and never under a pressed pointer or a
 * text field in use. No screen holds a number that is a rule, a pad count or a rate: they are read here.
 */
import type { LaunchSiteDef } from '@/core/contracts/defs';
import { TICKS_PER_SECOND, type BoardAccess, type LobbySummary, type PadClass, type PadState, type RosterEntry, type UniverseRules } from '@/core/contracts/net';
import type { SpawnRequest, SpawnSlot } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { VehicleCapabilities } from '@/core/contracts/vehicle';
import { flyableShips, ownShips } from '@/core/crews';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { spanText } from '@/core/spans';
import { byHand, hasKeys } from './dom/hands';
import { clipText, el, focusable, keyCap, playerText, scrollBox, setText, svgEl, withUnit } from './dom/kit';
import { leaveOutcome, standingReady, standsOnItsPad } from './leaveOutcome';
import type { HubTab, ShellEvent, ShellState } from './machine';
import type { MenuLibrary, MenuVehicle } from './library';
import { delayWords } from './notices';
import { findFriend, friendPad, friendSlot, friendWhen, friendWords, sitesIn } from './friend';
import { classOutlook, cohortLeadSeconds, launchesPerHour, launchOverOwnCraft, ownCraftOnPad, padAgain, padRows, readyToBoard, recommendedPad, type PadRow, type VehicleFit } from './pads';
import { formatSpan, isNever, retentionSentence } from './rulesView';
import { graticuleOf, mapLook, mapWeight, miniMap, siteMapOf, type Graticule } from './siteMap';
import { formatSolarClock, solarViewAt } from './solar';
import { formatEstimate, ordinal, sameRequest, type SpawnFlow, type SpawnPhase } from './spawnFlow';
import type { HeroSubject, ShellDeps, ShellSession, WatchedFrom } from './types';

/** A prompt of the bottom bar: the menu action, the words, and what a click on it does. */
export interface PromptEntry {
  action: string;
  text: string;
  run?: () => void;
}

/** What the camera shows beside the screen. */
export interface Hero {
  subject: HeroSubject;
  vehicleId?: string | null;
  siteId?: string | null;
  padId?: string | null;
  exploded?: boolean;
}

export interface ScreenView {
  /** The rail's content. */
  main: HTMLElement;
  /** The rail's foot: the screen's primary action. */
  foot?: HTMLElement | null;
  /** What sits in the free area beside the hero: a strip, the reading panel, the pad markers. */
  stage?: HTMLElement | null;
  /** 'frame' = bars and rail; 'title' and 'transit' = free text over the picture. */
  chrome: 'frame' | 'title' | 'transit';
  /** The top bar: the hub's tabs, the deploy flow's steps, or nothing a key could leave by. */
  bar: 'tabs' | 'steps' | 'none';
  prompts(): PromptEntry[];
  /** True when `focus` is where the player must look now (the alternative of a refusal): it wins over the focus the screen remembers. */
  focusNow?: boolean;
  /** Screen-specific menu actions (menu:secondary, menu:edit, menu:remove, menu:stages, ...). True when handled. */
  actions?: Partial<Record<string, () => boolean>>;
  focus?: string;
  hero(): Hero;
  /** The structure of the screen as a string: the shell rebuilds when it changes. */
  key?(): string;
  /** Patch the text that changes, in place (at most at 10 Hz). */
  live?(): void;
  /** The focus moved to this control. `picked`: by a key or a click, so a list's choice follows it; the pointer passing over chooses nothing. */
  onFocus?(id: string, picked: boolean): void;
  /** Pads marked on the live globe: the shell moves each element to its pad every frame. */
  markers?: { siteId: string; padId: string; el: HTMLElement }[];
  /**
   * The wall map of a site (siteMap.ts): the shell draws its lines on the live globe through the host's
   * projection whenever the camera has moved. `fadeNear`: the map and the markers fade as the camera closes in
   * (the dive: the floodlit pad takes over from the drawing).
   */
  map?: {
    siteId: string;
    root: SVGSVGElement;
    /** The coast. */
    path: SVGPathElement;
    /** The graticule under it: its lines, and a label at every crossing. */
    grid: SVGPathElement;
    graticule: Graticule;
    labels: { latDeg: number; lonDeg: number; el: SVGTextElement }[];
    /** The scale bar: the shell sets its length and its words from the projection. */
    scale: { root: HTMLElement; bar: HTMLElement; words: HTMLElement };
    fadeNear: boolean;
  };
}

/** What the deploy flow has chosen so far. */
export interface Selection {
  vehicleId: string | null;
  siteId: string | null;
  padId: string | null;
  /** The player has taken this pad on the page of the pads. */
  padTaken?: boolean;
  slot: SpawnSlot;
  /** The friend this launch is to bring the player next to (their callsign): the pad and the time are theirs. */
  friend: string | null;
  craftName: string;
  startView: 'chase' | 'cockpit';
  /** The ship My Ships has selected. */
  shipId: string | null;
  /** The Hangar's stage view: the stages drawn apart. */
  exploded: boolean;
  /** The topic the rules screen shows, the group the credits show. */
  topic: string | null;
}

/** What a card's primary action answers: an error to show, nothing, or the step to take after the card has closed. */
export type ModalAnswer = string | null | void | (() => void);

/** A card that holds the menu until it is answered (confirmations, the ready pad, explanations). */
export interface ModalSpec {
  name: string;
  tone?: 'warn';
  title: string;
  /** Paragraphs: strings are plain text; a node is used as given (a player's string in `playerText`). */
  body: (Node | string)[];
  /** A text field (rename): its label, value and length limit. */
  field?: { label: string; value: string; maxLength: number };
  /**
   * Enter. May answer with an error to show (the card stays), with nothing (the card closes), or with what to
   * do once the card HAS closed (it holds the menu while it is open: a step that changes the screen comes after).
   */
  primary: { text: string; run(value: string): ModalAnswer | Promise<ModalAnswer> };
  /** Esc. Absent = the card can only be confirmed. */
  secondary?: { text: string; run?(): void };
  /** The primary action cannot be undone (a ship abandoned, a ready pad given up): the focus starts on the way out, so Enter alone never does it. */
  irreversible?: boolean;
  /** Text that changes while the card is open (the hold of a ready pad). */
  live?(): string | null;
}

export interface ScreenCtx {
  deps: ShellDeps;
  state: ShellState;
  session: ShellSession;
  practice: boolean;
  /** Whoever opened the page is on the way to a place and only passes here: no pictures are asked for. */
  passing: boolean;
  /** The one owner of the session's launch request. */
  spawn: SpawnFlow;
  sel: Selection;
  send(e: ShellEvent): void;
  rebuild(): void;
  /** Ask for a launch: at once when nothing waits, after a one-line confirmation that names the waiting request otherwise. */
  launch(request: SpawnRequest): void;
  /** Withdraw the waiting request; a failure is shown where the request is shown. */
  leaveRequest(): void;
  /** The last failure of `leaveRequest`, or null. */
  leaveError(): string | null;
  /** Into the live universe (the identity screen first, on the first Play). */
  startLive(): void;
  /** Into Practice (after the confirmation, when a live request waits). */
  startPractice(): void;
  /** Resume one of the account's ships: the flight to wherever it is (its name is the player's string, shown on the way). */
  resume(vesselId: string, name: string): void;
  /** Only look on, from a craft or a pad. */
  watch(from: WatchedFrom, name: string): void;
  /** True when the lobby's link carries the live flow (launch, resume, rename, abandon). */
  linkUp(): boolean;
  modal(spec: ModalSpec): void;
  /** A short result line in the bottom bar ("Meridian 3 abandoned"), shown for a few seconds. */
  note(text: string): void;
  /** Transit status words from the host (gates), null when none: read live. */
  transitStatus(): string | null;
  /** Seconds the transit has held at its gate (0 when it is not holding), read live. */
  holdingSeconds(): number;
  setScale(scale: number): void;
  setReduced(reduced: boolean): void;
  /** The view a flight starts in (the briefing's choice and the Display settings'): kept between visits. */
  setStartView(view: 'chase' | 'cockpit'): void;
  /** True when the hero `asked` is what the host draws now (heroArrival.ts `heroDrawn`; true when the host does not say): its keys and cards are offered only then. */
  heroDrawn(asked: Hero): boolean;
  scale: number;
  reduced: boolean;
}

/** Seconds of holding drift after which the transit offers the way back to the menu (frontend-ux 5.11). */
export const TRANSIT_BACK_AFTER_S = 20;
/** Longest craft or ship name the menu's fields take, in characters (a limit of the field, not a rule of the universe). */
export const NAME_MAX = 32;

const upper = (s: string): string => s.toUpperCase();
const cap = (s: string): string => (s.length > 0 ? s.charAt(0).toUpperCase() + s.slice(1) : s);

// ---------------------------------------------------------------------------------------------- helpers

export function titles(title: string, subtitle: Node | string | null = null): HTMLElement {
  return el('div', 'sh-titles', el('h1', 'sh-title', title), subtitle !== null ? el('p', 'sh-subtitle', subtitle) : null);
}

export interface RowParts {
  row: HTMLButtonElement;
  sub: HTMLElement;
  value: HTMLElement;
  caption: HTMLElement;
  mark: HTMLElement;
}

/** A list row: a mark, the name over one line of body text, and a value over its caption on the right. */
export function row(id: string, mark: string, main: Node | string, sub: Node | string | null, value: string | null, caption: string | null, onActivate: () => void, disabled = false): RowParts {
  const r = focusable(el('button', 'sh-row'), id, onActivate);
  if (disabled) r.setAttribute('aria-disabled', 'true');
  const markEl = el('span', `sh-mark ${mark}`);
  const subEl = el('span', 'sh-row-sub', sub ?? '');
  const valueEl = el('span', '', value ?? '');
  const captionEl = el('small', '', caption ?? '');
  r.append(markEl, el('span', 'sh-row-main', el('span', 'sh-clip', main), subEl), el('span', 'sh-row-right', valueEl, captionEl));
  if (sub === null) subEl.hidden = true;
  return { row: r, sub: subEl, value: valueEl, caption: captionEl, mark: markEl };
}

export function readout(label: string, value: string, caption: string | null = null, big = false): { root: HTMLElement; value: HTMLElement; caption: HTMLElement } {
  const v = el('span', 'sh-num', value);
  const c = el('span', 'sh-cap', caption ?? '');
  if (caption === null) c.hidden = true;
  return { root: el('div', `sh-readout${big ? ' sh-big' : ''}`, el('span', 'sh-label', label), v, c), value: v, caption: c };
}

export function button(id: string, text: string, run: () => void, key: string | null = null): HTMLButtonElement {
  const b = focusable(el('button', 'sh-btn'), id, run);
  if (key) b.append(keyCap(key));
  b.append(text);
  return b;
}

/** The screen's primary action: one accent button at the foot of the rail, its key on the right. */
export function primary(id: string, text: string, sub: string | null, run: () => void, key: string | null, disabledReason: string | null = null): { root: HTMLButtonElement; text: HTMLElement; sub: HTMLElement } {
  const b = focusable(el('button', 'sh-btn sh-primary'), id, run);
  const t = el('span', '', text);
  const s = el('small', '', disabledReason ?? sub ?? '');
  b.append(el('span', '', t, s));
  if (key) b.append(keyCap(key));
  if (disabledReason !== null) b.setAttribute('aria-disabled', 'true');
  return { root: b, text: t, sub: s };
}

const cardUrl = (ctx: ScreenCtx, id: string): string | null => (ctx.passing ? null : (ctx.deps.cards?.[id] ?? null));

interface CardParts {
  root: HTMLButtonElement;
  kicker: HTMLElement;
  text: HTMLElement;
}

/** A card: a picture rendered from the game (when the page has it), a kicker, a title, one or two lines. */
function card(ctx: ScreenCtx, id: string, picture: string | null, kicker: string, title: string, text: string, run: () => void, cls = '', disabledReason: string | null = null): CardParts {
  const c = focusable(el('button', `sh-card ${cls}`), id, run);
  const url = picture ? cardUrl(ctx, picture) : null;
  if (url) {
    const img = el('span', 'sh-card-img');
    img.style.backgroundImage = `url("${encodeURI(url)}")`;
    c.append(img);
  }
  const k = el('span', 'sh-card-kicker', kicker);
  const t = el('span', 'sh-card-text', disabledReason ?? text);
  c.append(el('span', 'sh-card-body', k, el('span', 'sh-card-title', title), t));
  if (disabledReason !== null) c.setAttribute('aria-disabled', 'true');
  return { root: c, kicker: k, text: t };
}

const sitesOf = (ctx: ScreenCtx): LaunchSiteDef[] => sitesIn(ctx.deps.defs);
const vehiclesIn = (defs: MenuLibrary): MenuVehicle[] => Object.values(defs.vehicles).sort((a, b) => a.name.localeCompare(b.name));
const vehiclesOf = (ctx: ScreenCtx): MenuVehicle[] => vehiclesIn(ctx.deps.defs);

/**
 * THE CRAFT LIST AS "CHOOSE A CRAFT" OFFERS IT, in its order: the presentable first-offer vehicles (the light and
 * medium ones a new player is shown first, the easiest to fly at the top), then the other presentable ones by name.
 * The list opens on the first. (Exported for the host, which asks ahead
 * for the data of what the menu will open on.)
 */
export function offeredVehicles(defs: MenuLibrary): MenuVehicle[] {
  const offered = new Set(defs.shown);
  const all = vehiclesIn(defs);
  const rank = (v: MenuVehicle): number => ['beginner', 'intermediate', 'advanced'].indexOf(menuTextIn(defs, v.id)?.difficulty ?? 'advanced');
  const firstOffer = all.filter((v) => offered.has(v.id) && menuTextIn(defs, v.id)?.firstOffer === true).sort((a, b) => rank(a) - rank(b));
  return [...firstOffer, ...all.filter((v) => offered.has(v.id) && !firstOffer.includes(v))];
}

/**
 * The launch that flies a lost ship again: the same vehicle and name, from the pad it left when that is free, else from
 * another free one. Null when no pad takes it.
 */
export function launchAgain(defs: Pick<MenuLibrary, 'sites'>, lost: { vehicleId: string; name: string; site?: string; pad?: string }, session: ShellSession, cls: PadClass, fit: VehicleFit): SpawnRequest | null {
  const { pads, presence, link } = session.stores;
  const liveTick = presence.get().lobbies[0]?.liveTick ?? 0;
  const from = lost.site !== undefined ? defs.sites[lost.site] : undefined;
  const same = from && lost.pad !== undefined ? padAgain(from, lost.pad, pads.get(), cls, liveTick, fit, link.get().state === 'local') : null;
  const to = from && same !== null ? { site: from.id, pad: same } : recommendedPad(sitesIn(defs), pads.get(), cls, liveTick, fit);
  return to ? { vehicleId: lost.vehicleId, name: lost.name, site: to.site, pad: to.pad, slot: { kind: 'live' } } : null;
}
const rulesOf = (ctx: ScreenCtx): UniverseRules => ctx.session.stores.rules.get();
/** The live tick the pad states are stated against: the lobby's (its pads' clock), else the snapshot's (a session without a lobby list). */
export const liveTickOf = (ctx: ScreenCtx): number => ctx.session.stores.presence.get().lobbies[0]?.liveTick ?? ctx.deps.snapshot()?.time.liveTick ?? 0;
const num = (ctx: ScreenCtx, x: number): string => ctx.deps.format.number(x);
const spanOf = (ctx: ScreenCtx, s: number): string => formatSpan(s, (x, d = 0) => ctx.deps.format.number(x, d));

/** The analysis of a vehicle under the rules in force, its pad class (derived there) and what a pad must take. */
export function classOfVehicle(ctx: ScreenCtx, v: MenuVehicle): { cls: PadClass; caps: VehicleCapabilities; fit: VehicleFit } {
  const rules = rulesOf(ctx);
  const caps = ctx.deps.capabilities(v, rules);
  return { cls: caps.padClass, caps, fit: { massWet: caps.massWet, diameter: caps.diameter, rules, tolerance: ctx.deps.padLimitTolerance } };
}

/** The menu words of a vehicle (`visuals/vehicles/<id>`: presentation data, free to change), when the library has them. */
interface VehicleMenuText {
  title: string;
  tagline: string;
  description: string;
  role: string;
  difficulty: string;
  /** Shown first to a new player (fleet-data: the light and medium vehicles). */
  firstOffer?: boolean;
  /** What the craft is for a new player, said on its row of the list. */
  badge?: string;
}
const menuTextIn = (defs: MenuLibrary, vehicleId: string): VehicleMenuText | null => (defs.sections[`visuals/vehicles/${vehicleId}`] as VehicleMenuText | undefined) ?? null;
const menuTextOf = (ctx: ScreenCtx, vehicleId: string): VehicleMenuText | null => menuTextIn(ctx.deps.defs, vehicleId);
export const vehicleTitle = (ctx: ScreenCtx, v: MenuVehicle): string => menuTextOf(ctx, v.id)?.title ?? v.name;
/** What a craft is called while its pilot gives it no name. */
export const shortName = (v: MenuVehicle): string => v.name.split(/[\s/]+/)[0]!;
/** A craft in one line: what it is for, who flies in it and the pads it needs. */
export function vehicleLine(ctx: ScreenCtx, v: MenuVehicle): string {
  const badge = menuTextOf(ctx, v.id)?.badge;
  return `${badge ? `${badge} · ` : ''}${v.crew.length > 0 ? `${v.crew.length} crew` : 'No crew'} · ${cap(classOfVehicle(ctx, v).cls)} pads`;
}

/** What the stage's arrival line calls a hero (heroArrival.ts): the craft's title, the site's name, the site and the pad. */
export function heroName(ctx: ScreenCtx, h: Hero): string {
  const defs = ctx.deps.defs;
  const vehicle = h.vehicleId ? defs.vehicles[h.vehicleId] : undefined;
  const site = h.siteId ? defs.sites[h.siteId] : undefined;
  const pad = site?.pads.find((p) => p.id === h.padId);
  if (h.subject === 'turntable') return vehicle ? vehicleTitle(ctx, vehicle) : 'The craft';
  if (h.subject === 'site') return site ? site.name : 'The site';
  if (h.subject === 'pad') return site && pad ? `${site.name} · ${pad.name}` : 'The pad';
  return '';
}

/**
 * The view a launched craft's flight begins in (the transit intent's `startView`): the
 * player's choice for a craft with a cabin (`MenuVehicle.cockpit`), outside for every other.
 */
export function startViewFor(defs: Pick<MenuLibrary, 'vehicles'>, vehicleId: string, chosen: 'chase' | 'cockpit'): 'chase' | 'cockpit' {
  return defs.vehicles[vehicleId]?.cockpit ? chosen : 'chase';
}

/** A request in the player's words: the craft, the site and the pad (the craft's name is the player's own string). */
export function requestWords(ctx: ScreenCtx, r: SpawnRequest): HTMLElement {
  const site = ctx.deps.defs.sites[r.site];
  const pad = site?.pads.find((p) => p.id === r.pad);
  // A line breaks between the three, never inside a name ("Launch Complex" / "1").
  return el('span', '', playerText(r.name, NAME_MAX), ' · ', el('span', 'sh-nb', site?.name ?? r.site), ' · ', el('span', 'sh-nb', pad?.name ?? r.pad));
}

/** UT as a calendar date and time (seconds since J2000, the epoch of the simulation's clock). */
export function formatUt(ut: number): string {
  const d = new Date(Date.UTC(2000, 0, 1, 12, 0, 0) + ut * 1000);
  return Number.isNaN(d.getTime()) ? '' : `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 19)}`;
}

// ---------------------------------------------------------------------------------------------- title

export function titleScreen(ctx: ScreenCtx): ScreenView {
  const { deps } = ctx;
  const main = el('div', '');
  const stage = el('div', '');
  const loadLabel = el('span', 'sh-label', '');
  const loadFill = el('i', '');
  const bar = el('div', 'sh-bar', loadFill);
  const load = el('div', 'sh-title-load', loadLabel, bar);
  load.dataset['testid'] = 'boot-progress';
  stage.append(el('div', 'sh-title-mark', el('div', 'sh-wordmark', el('span', '', 'Failure'), el('span', 'sh-wm-2', 'to Orbit')), load));
  const online = el('span', 'sh-num', '');
  const flying = el('span', 'sh-num', '');
  const who = el('div', 'sh-title-who', el('div', '', el('i', 'sh-dot'), online, ' online'), el('div', '', flying, ' in flight'));
  const begin = el('div', 'sh-begin', el('span', '', 'Press any key'));
  begin.dataset['testid'] = 'begin';
  const tickerText = el('span', 'sh-clip', '');
  const ticker = el('div', 'sh-ticker', el('b', '', 'Live'), tickerText);
  const utNode = el('span', 'sh-num', '');
  const foot = el('div', 'sh-title-foot', ticker, el('span', '', utNode));
  foot.dataset['scrim'] = '';
  stage.append(who, begin, foot);
  const live = (): void => {
    const boot = deps.boot();
    const total = boot.steps.length;
    const done = boot.steps.reduce((a, s) => a + (s.finished ? 1 : s.total > 0 ? Math.min(0.99, s.done / s.total) : 0), 0);
    const current = boot.steps.find((s) => !s.finished);
    load.hidden = boot.pictureFinal && boot.trouble === null;
    bar.hidden = boot.trouble !== null;
    loadLabel.className = boot.trouble !== null ? 'sh-note' : 'sh-label';
    begin.hidden = !boot.mayClick;
    if (boot.trouble !== null) setText(loadLabel, boot.trouble);
    else if (current) setText(loadLabel, `${current.label} · ${Math.floor((100 * done) / Math.max(1, total))} %`);
    loadFill.style.transform = `scaleX(${total > 0 ? done / total : 0})`;
    const link = deps.lobby.stores.link.get().state;
    const up = link === 'online';
    who.hidden = !up;
    const sum = deps.lobby.stores.presence.get().summary;
    setText(online, num(ctx, sum.online));
    setText(flying, num(ctx, sum.flying));
    const feed = deps.lobby.stores.feed.get();
    const item = up && feed.length > 0 ? feed[Math.floor(deps.wallNow() / 6000) % feed.length]! : null;
    ticker.hidden = item === null;
    // A feed line carries players' callsigns and craft names: a text node in an isolated run.
    if (item && tickerText.dataset['id'] !== item.id) {
      tickerText.dataset['id'] = item.id;
      tickerText.replaceChildren(playerText(item.text, 96));
    }
    const s = deps.snapshot();
    setText(utNode, s ? `UT ${formatUt(s.ut)}` : '');
  };
  live();
  const capture = (): void => deps.intent({ kind: 'capture', on: !deps.captured() });
  return {
    main,
    stage,
    chrome: 'title',
    bar: 'none',
    prompts: () => [{ action: 'menu:secondary', text: deps.captured() ? 'Leave fullscreen' : 'Fullscreen', run: capture }],
    actions: { 'menu:secondary': () => (capture(), true) },
    hero: () => ({ subject: 'earth' }),
    live,
  };
}

// ---------------------------------------------------------------------------------------------- hub: play

/** What the lobby says to whoever stands outside it. To a pilot who is in it is not full: it is full with them. */
export function lobbyWord({ link, presence }: ShellSession['stores'], identity: ShellDeps['identity']): LobbySummary['status'] | null {
  const status = presence.get().lobbies[0]?.status ?? null;
  return status === 'queued' && link.get().state === 'online' && identity?.callsign() != null ? null : status;
}

/** Why the live flow is closed, in the player's words; null when it is open. */
export function liveClosedReason(ctx: ScreenCtx): string | null {
  const { deps } = ctx;
  const link = deps.lobby.stores.link.get();
  const lobby = deps.lobby.stores.presence.get().lobbies[0] ?? null;
  switch (link.state) {
    case 'connecting':
      return 'Connecting to the universe. One moment.';
    case 'offline':
      return link.reason !== null && byHand() ? clipText(link.reason, 200) : 'The universe cannot be reached. Practice works offline.';
    case 'reconnecting':
      return 'Reconnecting to the universe. Practice works offline.';
    case 'takenOver':
      return 'This account is flown from another tab or device.';
    case 'maintenance':
      return link.reason !== null && byHand() ? clipText(link.reason, 200) : 'The universe is down for maintenance. Your ships are saved.';
    case 'incompatible':
      return link.reason !== null ? clipText(link.reason, 160) : 'A new version is ready. Reload the page to join.';
    case 'queued':
      // (Under fingers no banner beside it says how long.)
      if (byHand()) return `${link.reason !== null ? clipText(link.reason, 200) : 'You are in line for a place.'}${link.queueEtaSeconds !== null ? ` ${cap(formatEstimate(link.queueEtaSeconds))}.` : ''}`;
      // (The server says why: the lobby is full, it is busy, or too many play from one address.)
      if (link.reason !== null) return clipText(link.reason, 200);
      break;
    default:
      break;
  }
  if (!lobby) return null;
  switch (lobbyWord(deps.lobby.stores, deps.identity)) {
    case 'queued':
      // (Nobody without a callsign stands in line.)
      if (deps.identity?.callsign() === null && lobby.position === null) return 'The lobby is full at the moment.';
      return `The lobby is full. You are ${lobby.position !== null ? `${ordinal(lobby.position, (x) => num(ctx, x))} in line` : 'in line'}${lobby.etaSeconds !== null ? `, ${formatEstimate(lobby.etaSeconds)}` : ''}.`;
    case 'maintenance':
      return 'The universe is down for maintenance. Your ships are saved.';
    case 'incompatible':
      return 'A new version is ready. Reload the page to join.';
    default:
      return null;
  }
}

function lobbyLine(ctx: ScreenCtx, l: LobbySummary): string {
  const rules = ctx.deps.lobby.stores.rules.get();
  return `${num(ctx, l.flying)} flying · ships kept ${isNever(rules.expiry.craftRetention) ? 'for ever' : spanOf(ctx, rules.expiry.craftRetention)}`;
}

/** The link that brings a friend next to this pilot, on the clipboard; shown where the browser does not copy it. */
export function inviteFriends(ctx: ScreenCtx): void {
  const { friends, identity } = ctx.deps;
  const callsign = identity?.callsign() ?? null;
  if (!friends) return;
  if (callsign === null) {
    ctx.note('Choose a callsign first: press Launch');
    return;
  }
  const link = friends.link(callsign);
  friends.copy(link).then(
    () => ctx.note('Link copied. Whoever opens it launches next to you.'),
    () => ctx.modal({ name: 'inviteLink', title: 'Invite friends', body: ['Send this link to your friends. Whoever opens it launches next to you.'], field: { label: 'Your link', value: link, maxLength: 400 }, primary: { text: 'Done', run: () => null } }),
  );
}

/** To the first pad of the first site, as somebody who only looks. */
function lookAround(ctx: ScreenCtx): void {
  const site = sitesIn(ctx.deps.defs)[0];
  const pad = site?.pads[0];
  if (pad) ctx.watch({ site: site.id, pad: pad.id }, site.name);
}

export function playScreen(ctx: ScreenCtx): ScreenView {
  const { deps } = ctx;
  const offered = new Set(deps.defs.shown);
  const idleShips = () => ownShips(deps.lobby.stores).filter((s) => s.sessionState === 'idle' && offered.has(s.vehicleId));
  /** The ship this account still sits in: the page was reloaded in flight. It leads the screen: it flies on without its pilot. */
  const aboard = () => flyableShips(deps.lobby.stores).find((s) => s.sessionState === 'flownHere' && offered.has(s.vehicleId)) ?? null;
  const closed = liveClosedReason(ctx);
  const mine = closed === null ? aboard() : null;
  const back = mine ? card(ctx, 'return', 'hub-resume', 'You are still aboard', `Return to ${clipText(mine.name, NAME_MAX)}`, `${mine.situation}. ${/^(landed|splashed|prelaunch)/i.test(mine.situation) ? 'It waits for you.' : 'It flies on without you.'}`, () => ctx.resume(mine.vesselId, mine.name), 'sh-lead') : null;
  const idle = idleShips();
  const lobbies = deps.lobby.stores.presence.get().lobbies;
  const callsign = deps.friends?.join ?? null;
  const friend = callsign !== null ? card(ctx, 'join-friend', 'hub-launch', '', `Fly with ${callsign}`, '', () => ((ctx.sel.friend = callsign), ctx.startLive()), back ? 'sh-small' : 'sh-lead', closed) : null;
  const launch = card(ctx, 'launch', friend ? null : 'hub-launch', 'Live universe', 'Launch', 'Pick a craft and a pad. Fly.', () => ((ctx.sel.friend = null), ctx.startLive()), back || friend ? 'sh-small' : 'sh-lead', closed);
  const resumeText = idle[0] ? null : 'No ship yet. A ship you fly is kept here.';
  const resume = card(ctx, 'resume', 'hub-resume', '', 'Resume', '', () => ctx.send({ type: 'tab', tab: 'ships' }), 'sh-small', closed !== null && idle.length > 0 ? 'Your ships wait until the universe is back.' : resumeText);
  const practice = card(ctx, 'practice', 'hub-practice', 'Offline', 'Practice', 'Your own pads, no network. Nothing is kept.', () => ctx.startPractice(), 'sh-small', deps.practice ? null : 'This page offers no Practice.');
  const list = el('div', 'sh-list');
  const lobbyRows = lobbies.map((l) => {
    const r = row(`lobby-${l.id}`, 'sh-none', playerText(l.name, 40), '', '', 'online', () => ctx.send({ type: 'overlay', overlay: 'lobby' }));
    list.append(r.row);
    return { id: l.id, parts: r };
  });
  const body = scrollBox('play', back?.root ?? null, friend?.root ?? null, launch.root, el('div', 'sh-cards-2 sh-cards-play', resume.root, practice.root), lobbies.length > 0 ? el('div', 'sh-group', el('div', 'sh-label', 'Universe'), list, deps.friends && deps.identity ? el('div', 'sh-btns', button('invite-friends', 'Invite friends', () => inviteFriends(ctx)), deps.crews ? button('crews', 'Crews', () => deps.crews!.open()) : null, deps.spectate ? button('look-around', 'Look around', () => lookAround(ctx)) : null) : null) : el('p', 'sh-note', 'No universe is listed yet.'));
  const main = el('div', 'sh-rail-body', titles('Play'), body);
  const live = (): void => {
    const now = idleShips();
    setText(resume.kicker, now.length === 1 ? '1 ship waiting' : `${num(ctx, now.length)} ships waiting`);
    if (now[0] && resume.root.getAttribute('aria-disabled') !== 'true') resume.text.replaceChildren(playerText(now[0].name, NAME_MAX), ` · ${now[0].situation}`);
    const up = ctx.linkUp();
    // (Whoever stands in line reads how full it is.)
    const told = up || deps.lobby.stores.link.get().state === 'queued';
    const word = lobbyWord(deps.lobby.stores, deps.identity);
    const open = word === null || word === 'open';
    if (friend && callsign !== null) {
      // (Who is online is told to a pilot with a callsign only.)
      const known = deps.identity?.callsign() != null;
      const words = known ? friendWords(callsign, findFriend(deps.lobby.stores.roster.get(), callsign), deps.defs, up) : { where: `${callsign} invited you`, what: 'Choose a callsign and a craft. If they are online, you launch next to them.' };
      setText(friend.kicker, words.where);
      if (friend.root.getAttribute('aria-disabled') !== 'true') setText(friend.text, words.what);
    }
    for (const { id, parts } of lobbyRows) {
      const l = deps.lobby.stores.presence.get().lobbies.find((x) => x.id === id);
      if (!l) continue;
      parts.mark.className = `sh-mark ${up && open ? 'sh-free' : 'sh-busy'}`;
      setText(parts.sub, told ? lobbyLine(ctx, l) : 'Not reachable now');
      setText(parts.value, told ? `${num(ctx, l.online)} / ${num(ctx, l.softCap)}` : '—');
      setText(parts.caption, !told ? 'offline' : open ? 'online' : l.status);
    }
  };
  live();
  return {
    main,
    chrome: 'frame',
    bar: 'tabs',
    prompts: () => [{ action: 'menu:activate', text: 'Select' }, { action: 'menu:back', text: 'Back' }],
    // With the live flow closed the focus starts where the player can go: Practice.
    focus: closed !== null && deps.practice ? 'practice' : mine ? 'return' : friend ? 'join-friend' : 'launch',
    hero: () => ({ subject: 'earth' }),
    key: () => `${liveClosedReason(ctx) ?? ''}|${aboard()?.vesselId ?? ''}|${idleShips().length > 0}|${deps.lobby.stores.presence.get().lobbies.map((l) => l.id).join(',')}`,
    live,
  };
}

export function lobbyScreen(ctx: ScreenCtx): ScreenView {
  const { deps } = ctx;
  const l = deps.lobby.stores.presence.get().lobbies[0];
  if (!l) {
    return { main: el('div', 'sh-rail-body', titles('Universe', 'None is listed.')), chrome: 'frame', bar: 'tabs', prompts: () => [{ action: 'menu:back', text: 'Back' }], hero: () => ({ subject: 'earth' }) };
  }
  const rules = deps.lobby.stores.rules.get();
  const online = readout('Online', '');
  const flying = readout('Flying now', '');
  const ships = readout('Ships kept', '');
  const stations = readout('Stations', '');
  const grid = el('div', 'sh-readouts sh-two', online.root, flying.root, ships.root, stations.root);
  const closed = liveClosedReason(ctx);
  const join = primary('join', 'Launch here', 'Pick a craft and a pad', () => ctx.startLive(), deps.keys.label('Enter'), closed);
  const glance = el('div', 'sh-group', el('div', 'sh-label', 'Rules at a glance'), el('p', 'sh-body', retentionSentence(rules, deps.format)), el('p', 'sh-body', 'Collisions are real, and damage stays.'), el('p', 'sh-body', playerText(l.timeModelSummary, 120)));
  const rulesButton = button('lobby-rules', 'All the rules', () => ctx.send({ type: 'tab', tab: 'universe' }), deps.keys.label('KeyF'));
  const main = el('div', 'sh-rail-body', titles('Universe', el('span', '', playerText(l.name, 40), ` · ${l.region}`)), scrollBox('lobby', grid, glance, el('div', 'sh-btns', rulesButton)));
  const live = (): void => {
    const now = deps.lobby.stores.presence.get().lobbies[0];
    if (!now) return;
    setText(online.value, `${num(ctx, now.online)} / ${num(ctx, now.softCap)}`);
    setText(flying.value, num(ctx, now.flying));
    setText(ships.value, num(ctx, now.shipsSaved));
    setText(stations.value, num(ctx, now.stations));
  };
  live();
  return {
    main,
    foot: join.root,
    chrome: 'frame',
    bar: 'tabs',
    prompts: () => [{ action: 'menu:activate', text: 'Select' }, { action: 'menu:secondary', text: 'All the rules' }, { action: 'menu:back', text: 'Back' }],
    actions: { 'menu:secondary': () => (ctx.send({ type: 'tab', tab: 'universe' }), true) },
    focus: closed === null ? 'join' : 'lobby-rules',
    hero: () => ({ subject: 'earth' }),
    key: () => liveClosedReason(ctx) ?? '',
    live,
  };
}

// ---------------------------------------------------------------------------------------------- vehicles

function vehicleDetail(ctx: ScreenCtx, v: MenuVehicle): HTMLElement {
  const { deps } = ctx;
  const fmt = deps.format;
  const { cls, caps } = classOfVehicle(ctx, v);
  const text = menuTextOf(ctx, v.id);
  const box = el('div', 'sh-group');
  box.dataset['testid'] = 'vehicle-detail';
  if (text) box.append(el('div', 'sh-label sh-accent', `${text.role} · ${text.difficulty}`), el('p', 'sh-body', text.tagline));
  const grid = el('div', 'sh-readouts');
  grid.append(
    readout('Δv in vacuum', withUnit(fmt.deltaV(caps.deltaVTotal))).root,
    // At the pad: the first stage in the air it lifts off in (the strip states each burn's figure in vacuum; review 2, N17).
    readout('TWR at the pad', caps.stages[0] ? fmt.number(caps.stages[0].twrSeaLevel, 2) : '—').root,
    readout('Lift-off mass', withUnit(fmt.mass(caps.massWet))).root,
    readout('Crew', caps.crewCapacity > 0 ? fmt.number(caps.crewCapacity) : 'None').root,
    // (By the rule a launch's start view follows, `startViewFor`: a craft without a cabin is flown from outside; no host draws a "camera" view.)
    readout('Inside view', v.cockpit ? 'Cabin' : 'None').root,
    readout('Pad size', cap(cls)).root,
  );
  box.append(grid);
  if (caps.reach.length > 0) {
    const ladder = el('div', 'sh-ladder');
    for (const r of caps.reach) {
      const body = deps.defs.bodies[r.bodyId]?.name ?? r.bodyId;
      ladder.append(el('span', r.margin >= 0 ? 'sh-ok' : 'sh-dim', `${r.margin >= 0 ? '✓' : '✗'} ${body} ${r.kind}${r.needsRefuel ? ' (refuelled)' : ''}`));
    }
    // The ladder rates fly-bys and orbits from the Δv budget. Where it rates no landing it says so: a craft
    // described as a lander is not contradicted by a list that ends at "orbit" (review 2, N17).
    const rated = caps.reach.some((r) => r.kind === 'land');
    box.append(el('div', 'sh-group', el('div', 'sh-label', rated ? 'Δv is enough for, as built (an estimate)' : 'Δv is enough for, as built (an estimate; landings are not rated)'), ladder));
  }
  return box;
}

/**
 * The stage strip: the craft's propulsive stages, first to fire on the left, and the switch that draws them apart.
 * `offer(drawn)`: while the craft is not drawn (heroArrival.ts) the STAGES card is not there and the burn cells draw
 * nothing apart (inert: the definition's figures, read, not a control); the shell's arrival line takes the card's
 * place.
 */
function stageStrip(ctx: ScreenCtx, v: MenuVehicle, toggle: () => void): { root: HTMLElement; toggleText: HTMLElement; offer(drawn: boolean): void } {
  const fmt = ctx.deps.format;
  const { caps } = classOfVehicle(ctx, v);
  const strip = el('div', 'sh-strip');
  strip.dataset['occupy'] = 'bottom';
  strip.dataset['testid'] = 'stage-strip';
  const toggleText = el('span', 'sh-row-main', '');
  const apart = focusable(el('button', 'sh-stagecell'), 'stages-apart', toggle);
  apart.append(el('span', 'sh-label', 'Stages'), toggleText, keyCap(ctx.deps.keys.label('KeyX')));
  strip.append(apart);
  const cells: HTMLElement[] = [];
  const burning = caps.stages.filter((s) => s.deltaVVac > 0);
  burning.forEach((s, i) => {
    const cell = focusable(el('button', 'sh-stagecell'), `stage-${s.stageIndex}`, toggle);
    cell.append(el('span', 'sh-label', `Burn ${i + 1}`), el('span', 'sh-row-main sh-clip', s.label), el('span', 'sh-num', withUnit(fmt.deltaV(s.deltaVVac))), el('span', 'sh-label', `TWR ${fmt.number(s.twrVac, 2)} in vacuum · ${withUnit(fmt.duration(s.burnTime))}`));
    strip.append(cell);
    cells.push(cell);
  });
  const offer = (drawn: boolean): void => {
    if (apart.hidden !== !drawn) apart.hidden = !drawn;
    for (const c of cells) if (c.inert !== !drawn) c.inert = !drawn;
  };
  return { root: strip, toggleText, offer };
}

/** The picture of a craft under fingers: one turns it, two bring it nearer. A finger's width and a half is one step of the keys. */
function turnedByHand(turn: (steps: number, zoom: number) => void): HTMLElement {
  const root = el('div', 'sh-turner', el('span', '', 'Drag to turn'));
  root.hidden = true;
  const on = new Map<number, { x: number; y: number }>();
  const apart = (): number => {
    const [a, b] = [...on.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  };
  root.addEventListener('pointerdown', (e) => {
    on.set(e.pointerId, { x: e.clientX, y: e.clientY });
    root.setPointerCapture(e.pointerId);
  });
  root.addEventListener('pointermove', (e) => {
    const was = on.get(e.pointerId);
    if (!was) return;
    const before = apart();
    on.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (on.size === 1) turn((e.clientX - was.x) / 60, 0);
    // (One step of the keys is a fourth nearer.)
    else if (before > 0 && apart() > 0) turn(0, Math.log(apart() / before) / Math.log(1.25));
  });
  for (const end of ['pointerup', 'pointercancel']) root.addEventListener(end, (e) => void on.delete((e as PointerEvent).pointerId));
  return root;
}

/**
 * The fleet, the Hangar's and the deploy flow's: the vehicles that can be SHOWN (every part has a visual:
 * `MenuLibrary.shown`) are listed and can be chosen; the others are ONE
 * line ("7 more craft are being built"). A click or a move by key chooses a craft; Enter or a click on the chosen one goes on with it.
 */
export function vehicleScreen(ctx: ScreenCtx, inDeploy: boolean): ScreenView {
  const { deps } = ctx;
  const offered = new Set(deps.defs.shown);
  const all = vehiclesOf(ctx);
  // Presentable first-offer vehicles, then the other presentable ones (`offeredVehicles`).
  const vehicles = offeredVehicles(deps.defs);
  const building = all.length - vehicles.length;
  if (!ctx.sel.vehicleId || !offered.has(ctx.sel.vehicleId)) ctx.sel.vehicleId = vehicles[0]?.id ?? null;
  /** Another craft: its read-outs, its stages in the strip and the craft itself (a rebuild the player asked for). */
  const choose = (id: string): void => {
    ctx.sel.vehicleId = id;
    ctx.sel.exploded = false;
    ctx.rebuild();
  };
  const friend = inDeploy && !ctx.practice ? ctx.sel.friend : null;
  /** A launch to a friend: the pad is chosen for the player, next to them; false when no pad takes the craft. */
  const withFriend = (v: MenuVehicle): boolean => {
    if (friend === null) return false;
    const { cls, fit } = classOfVehicle(ctx, v);
    const { stores } = ctx.session;
    const to = friendPad(deps.defs, findFriend(stores.roster.get(), friend), stores.pads.get(), cls, liveTickOf(ctx), fit);
    if (!to) return false;
    ctx.sel.siteId = to.site;
    ctx.sel.padId = to.pad;
    ctx.spawn.acknowledge();
    return true;
  };
  const goOn = (v: MenuVehicle): void => {
    ctx.sel.vehicleId = v.id;
    if (byHand()) {
      ctx.send(inDeploy ? { type: 'home' } : { type: 'tab', tab: 'play' });
      return;
    }
    if (!inDeploy) ctx.sel.friend = null;
    if (inDeploy) ctx.send({ type: 'step', step: withFriend(v) ? 'briefing' : 'pad' });
    else if (liveOpen) ctx.startLive();
    else ctx.startPractice();
  };
  // From the Hangar the craft in view is launched live, or in Practice while the universe is closed (the button says which).
  const liveOpen = liveClosedReason(ctx) === null;
  const canGo = inDeploy || liveOpen || ctx.deps.practice !== null;
  const list = el('div', 'sh-list');
  const rows = new Map<string, HTMLElement>();
  for (const v of vehicles) {
    const r = row(`vehicle-${v.id}`, 'sh-none', vehicleTitle(ctx, v), vehicleLine(ctx, v), null, null, () => (v.id === ctx.sel.vehicleId ? goOn(v) : choose(v.id)));
    rows.set(v.id, r.row);
    list.append(r.row);
  }
  const detail = el('div', '');
  const show = (id: string | null): void => {
    for (const [vid, r] of rows) r.classList.toggle('is-selected', vid === id);
    const v = vehicles.find((x) => x.id === id);
    detail.replaceChildren(...(v ? [vehicleDetail(ctx, v)] : []));
  };
  show(ctx.sel.vehicleId);
  const body = scrollBox(
    'fleet',
    vehicles.length > 0 ? list : el('p', 'sh-note', 'No craft can be shown yet.'),
    building > 0 ? el('p', 'sh-note', el('b', '', `${num(ctx, building)} more craft`), building === 1 ? ' is being built.' : ' are being built.') : null,
    detail,
  );
  const main = el('div', 'sh-rail-body', titles(inDeploy ? 'Choose a craft' : 'Hangar', inDeploy && ctx.practice ? 'Practice · offline' : friend !== null ? `To fly with ${friend}` : null), body);
  const chosen = (): MenuVehicle | undefined => vehicles.find((x) => x.id === ctx.sel.vehicleId);
  const toggle = (): void => {
    ctx.sel.exploded = !ctx.sel.exploded;
    paintToggle();
  };
  const v0 = chosen();
  const hero = (): Hero => ({ subject: 'turntable', vehicleId: ctx.sel.vehicleId, exploded: ctx.sel.exploded });
  // THE KEYS AND CARDS OF A CRAFT THAT IS NOT DRAWN ARE NOT OFFERED (heroArrival.ts): take apart, turn, zoom and the
  // STAGES card come with the craft; choosing it and going on to the pad never wait for it.
  const drawn = (): boolean => ctx.heroDrawn(hero());
  const strip = v0 ? stageStrip(ctx, v0, toggle) : null;
  const paintToggle = (): void => {
    if (strip) setText(strip.toggleText, ctx.sel.exploded ? 'Put together' : 'Take apart');
  };
  paintToggle();
  strip?.offer(drawn());
  const go = v0 ? primary('vehicle-go', byHand() ? 'Take this craft' : inDeploy ? (friend !== null ? 'To the briefing' : 'Choose a pad') : liveOpen ? 'Launch this craft' : 'Practise with this craft', vehicleTitle(ctx, v0), () => goOn(chosen() ?? v0), deps.keys.label('Enter'), canGo || byHand() ? null : (liveClosedReason(ctx) ?? '')) : null;
  const turn = (t: number, z: number): (() => boolean) => () => (chosen() && drawn() ? (deps.intent({ kind: 'turntable', turn: t, zoom: z }), true) : false);
  const turner = byHand() ? turnedByHand((t, z) => turn(t, z)()) : null;
  return {
    main,
    foot: go?.root ?? null,
    stage: turner && strip ? el('div', '', turner, strip.root) : (strip?.root ?? null),
    chrome: 'frame',
    bar: inDeploy ? 'steps' : 'tabs',
    prompts: () => [
      ...(chosen() ? [{ action: 'menu:activate', text: inDeploy ? 'Choose' : 'Launch' }, ...(drawn() ? [{ action: 'menu:stages', text: ctx.sel.exploded ? 'Put together' : 'Take apart' }, { action: 'menu:rotateLeft', text: 'Turn' }, { action: 'menu:zoomIn', text: 'Zoom' }] : [])] : []),
      { action: 'menu:back', text: 'Back' },
    ],
    actions: { 'menu:rotateLeft': turn(-1, 0), 'menu:rotateRight': turn(1, 0), 'menu:zoomIn': turn(0, 1), 'menu:zoomOut': turn(0, -1), 'menu:stages': () => (chosen() && drawn() ? (toggle(), true) : false) },
    focus: ctx.sel.vehicleId ? `vehicle-${ctx.sel.vehicleId}` : undefined,
    hero,
    key: () => `${vehicles.map((v) => v.id).join(',')}|${ctx.sel.vehicleId ?? ''}|${inDeploy || liveClosedReason(ctx) === null}`,
    // (The craft drawn or not, at the text clock: the STAGES card and the burn cells follow it; the prompts are read anew.)
    live: () => {
      strip?.offer(drawn());
      if (turner) turner.hidden = !drawn();
    },
    onFocus: (id, picked) => {
      if (!picked || !id.startsWith('vehicle-') || id === 'vehicle-go') return;
      const vid = id.slice('vehicle-'.length);
      if (vid !== ctx.sel.vehicleId && offered.has(vid)) choose(vid);
    },
  };
}

// ---------------------------------------------------------------------------------------------- the request, wherever it shows

/** The words of a waiting request: the place and the wait as an estimate, or that the answer is awaited. */
export function queueWords(ctx: ScreenCtx, phase: Extract<SpawnPhase, { kind: 'queued' | 'requesting' }>): { place: string; wait: string } {
  if (phase.kind === 'requesting') return { place: 'Asking for the pad', wait: 'Waiting for the answer.' };
  const e = phase.entry;
  return { place: `${ordinal(e.position, (x) => num(ctx, x))} in line`, wait: `${cap(formatEstimate(e.etaSeconds))} · an estimate: it can grow as well as shrink.` };
}

const staleWords = (phase: Extract<SpawnPhase, { kind: 'queued' }>): string =>
  phase.staleBy === 'reconnecting' ? 'Reconnecting: this is the last place we know. You keep it if the connection is back in time.' : 'No connection: this is the last place we know.';

/**
 * The launch queue as the screen's PRIMARY card (the briefing whose request waits): the place at title size, the
 * wait as an estimate, what waits, the way out. Calm: the warning colour marks only a stale place.
 */
export function queueCard(ctx: ScreenCtx): { root: HTMLElement; live(): void } {
  const place = el('div', 'sh-queue-place', '');
  const wait = el('p', 'sh-body', '');
  wait.dataset['testid'] = 'queue-wait';
  // Why the estimate grew, when the directory says so (a kind and the seconds it adds: the words are the menu's).
  // Plain ink: a longer wait is the queue's ordinary life, not a fault.
  const reason = el('p', 'sh-body', '');
  reason.dataset['testid'] = 'queue-reason';
  reason.hidden = true;
  const what = el('p', 'sh-body sh-dim', '');
  const stale = el('p', 'sh-body sh-warn', '');
  const error = el('p', 'sh-error', '');
  const label = el('div', 'sh-label', '');
  const leave = button('leave-queue', 'Leave the queue', () => ctx.leaveRequest(), ctx.deps.keys.label('KeyR'));
  const root = el('div', 'sh-queue', label, place, wait, reason, what, stale, error, el('div', 'sh-btns', leave));
  root.dataset['testid'] = 'launch-queue';
  let shown: SpawnRequest | null = null;
  const live = (): void => {
    const phase = ctx.spawn.phase();
    if (phase.kind !== 'queued' && phase.kind !== 'requesting') return;
    const w = queueWords(ctx, phase);
    setText(label, phase.kind === 'queued' ? `Launch queue · ${phase.entry.padClass} pads` : 'Launch request');
    setText(place, w.place);
    setText(wait, w.wait);
    const why = phase.kind === 'queued' ? delayWords(phase.entry.reason, ctx.deps.format) : null;
    reason.hidden = why === null;
    if (why !== null) setText(reason, why);
    if (shown !== phase.request) {
      shown = phase.request;
      what.replaceChildren(requestWords(ctx, phase.request));
    }
    const isStale = phase.kind === 'queued' && phase.stale;
    root.dataset['stale'] = String(isStale);
    stale.hidden = !isStale;
    if (phase.kind === 'queued' && phase.stale) setText(stale, staleWords(phase));
    setText(error, ctx.leaveError() ?? '');
  };
  live();
  return { root, live };
}

/** Why a request ended without a seat, as a card with the alternative when the directory offered one. */
function refusalCard(ctx: ScreenCtx, phase: Extract<SpawnPhase, { kind: 'refused' }>): HTMLElement {
  const heading = { left: 'You called off this launch', lost: 'Your place in the queue is gone', refused: 'This launch was refused', failed: 'The launch request did not go through', ended: 'That launch request has ended' }[phase.cause];
  const p = el('div', 'sh-plate');
  p.dataset['testid'] = 'spawn-refused';
  if (phase.cause !== 'left') p.dataset['tone'] = 'warn';
  p.append(el('div', 'sh-label', heading));
  // Leaving is the player's own act: the heading says it all. Anything else carries the directory's reason.
  if (phase.cause !== 'left') p.append(el('p', 'sh-body', playerText(phase.reason, 240)));
  if (phase.cause === 'lost') p.append(el('p', 'sh-body sh-dim', 'A place belongs to one session. This one lost it; ask again when you are connected here.'));
  if (phase.alternative && 'site' in phase.alternative) {
    const alt = phase.alternative;
    const site = ctx.deps.defs.sites[alt.site];
    const pad = site?.pads.find((x) => x.id === alt.pad);
    const go = button(
      'take-alternative',
      // The site is named only when the other pad is at another site than the one in view.
      `Take ${pad?.name ?? alt.pad}${alt.site !== ctx.sel.siteId ? ` at ${site?.name ?? alt.site}` : ''}`,
      () => {
        ctx.sel.siteId = alt.site;
        ctx.sel.padId = alt.pad;
        // (The time offered with the pad stands, a friend's or not.)
        ctx.sel.slot = alt.slot;
        ctx.sel.friend = null;
        ctx.spawn.acknowledge();
        ctx.send({ type: 'step', step: 'briefing' });
        ctx.rebuild();
      },
      ctx.deps.keys.label('KeyF'),
    );
    p.append(el('div', 'sh-btns', go));
  }
  return p;
}

// ---------------------------------------------------------------------------------------------- pads

/** A pad's state in words. A wait is an estimate from the pad's timetable, never a countdown to the second. */
export function padStateWords(ctx: ScreenCtx, r: PadRow): { mark: string; value: string; caption: string } {
  if (!r.state) return { mark: 'sh-none', value: '—', caption: 'no word yet' };
  const wait = r.liveWaitSeconds !== null && r.liveWaitSeconds > 0 ? formatEstimate(r.liveWaitSeconds) : null;
  switch (r.state.state) {
    case 'free':
      return r.free ? { mark: 'sh-free', value: 'Free', caption: 'now' } : { mark: 'sh-busy', value: 'Taken', caption: wait ?? 'by another launch' };
    case 'reserved':
      return { mark: 'sh-busy', value: 'Taken', caption: wait ?? 'by a briefing' };
    case 'occupied': {
      // On the page's own universe the craft on it is the player's, and a launch here sends it to the hangar first (`ownCraftOnPad`).
      const own = ownCraftOnPad(r.state, ctx.session.stores.link.get().state === 'local', ctx.session.stores.ships.get());
      if (own !== null) return { mark: 'sh-busy', value: 'In use', caption: `${clipText(own, 24)} is on it` };
      return { mark: 'sh-busy', value: 'In use', caption: wait ?? 'no free slot in sight' };
    }
    case 'prepared': {
      // (No vehicle's name here: it would leave no room for the pad's. The card that asks before boarding has it.)
      return readyToBoard(r.state, ctx.deps.identity?.callsign() ?? null) ? { mark: 'sh-free', value: 'Board', caption: 'stands ready' } : { mark: 'sh-busy', value: 'Taken', caption: 'stands ready' };
    }
    case 'safing':
      return { mark: 'sh-busy', value: 'Being made safe', caption: wait ?? 'soon' };
    case 'closed':
      return { mark: 'sh-shut', value: 'Closed', caption: 'something stands on its mount' };
  }
}

/**
 * The wall map of a site for the live globe (siteMap.ts): an empty drawing the shell fills through the host's
 * projection. Undefined when the library has no map of the site or the page cannot project.
 */
function wallMap(ctx: ScreenCtx, siteId: string, fadeNear: boolean): NonNullable<ScreenView['map']> | undefined {
  const data = ctx.deps.projectGeo ? siteMapOf(ctx.deps.defs.sections, siteId) : null;
  if (!data) return undefined;
  const root = svgEl('svg', 'sh-map', { 'aria-hidden': 'true' });
  // Under the coast: the graticule (whole degrees), each crossing named, as a wall map has them.
  const grid = svgEl('path', 'sh-map-grid');
  const path = svgEl('path', 'sh-map-coast');
  const graticule = graticuleOf(data);
  const labels = graticule.crossings.map((c) => {
    const text = svgEl('text', 'sh-map-label');
    text.textContent = c.label;
    return { latDeg: c.latDeg, lonDeg: c.lonDeg, el: text };
  });
  root.append(grid, path, ...labels.map((l) => l.el));
  root.dataset['weight'] = '0';
  root.dataset['testid'] = 'site-map';
  // The map's scale, at the foot of the free area: a bar of a round length and its words.
  const bar = el('i', '');
  const words = el('span', '', '');
  const scale = el('div', 'sh-map-scale', bar, words);
  scale.dataset['testid'] = 'map-scale';
  return { siteId, root, path, grid, graticule, labels, scale: { root: scale, bar, words }, fadeNear };
}

/**
 * How a site's map lies on the live globe at this sun, for a view of the SITE from above (the pad screen, the
 * briefing of a pad without a model): the whole wall map by night, the coast alone at low weight by day
 * (siteMap.ts `mapLook`). Null = the sun is not known: nothing is drawn.
 */
function setMapLook(map: NonNullable<ScreenView['map']>, sunElevationDeg: number | null): void {
  const look = sunElevationDeg === null ? { weight: 0, coastOnly: false } : mapLook(sunElevationDeg);
  map.root.dataset['weight'] = String(look.weight);
  map.root.dataset['coast'] = String(look.coastOnly);
}

/** The picture box of a site card: the site's wall map, north up, its pads marked. Null when the library has no map of the site. */
function cardMap(ctx: ScreenCtx, site: LaunchSiteDef): SVGSVGElement | null {
  const data = siteMapOf(ctx.deps.defs.sections, site.id);
  const radius = ctx.deps.defs.bodies[site.bodyId]?.radius;
  if (!data || radius === undefined) return null;
  const W = 320;
  const H = 180;
  const loc = padLocationOf(site);
  const mini = miniMap(data, loc, radius, W, H);
  const svg = svgEl('svg', '', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'xMidYMid slice', 'aria-hidden': 'true' });
  svg.append(svgEl('path', '', { d: mini.path }));
  for (const pad of padsOf(site)) {
    const l = padLocationOf(site, pad.id);
    const p = mini.place(l.latDeg, l.lonDeg);
    svg.append(svgEl('rect', '', { x: String(Math.round(p.x) - 2), y: String(Math.round(p.y) - 2), width: '4', height: '4', transform: `rotate(45 ${Math.round(p.x)} ${Math.round(p.y)})` }));
  }
  return svg;
}

export function padScreen(ctx: ScreenCtx): ScreenView {
  const { deps } = ctx;
  const vehicle = deps.defs.vehicles[ctx.sel.vehicleId ?? ''];
  if (!vehicle) {
    return { main: el('div', 'sh-rail-body', titles('Choose a pad', 'Choose a craft first.')), chrome: 'frame', bar: 'steps', prompts: () => [{ action: 'menu:back', text: 'Back' }], hero: () => ({ subject: 'earth' }) };
  }
  const { cls, fit } = classOfVehicle(ctx, vehicle);
  const rules = rulesOf(ctx);
  const sites = sitesOf(ctx);
  const states = (): ReturnType<typeof ctx.session.stores.pads.get> => ctx.session.stores.pads.get();
  const rowsOf = (site: LaunchSiteDef): PadRow[] => padRows([site], states(), cls, liveTickOf(ctx), fit);
  // The recommended pad (`recommendedPad`). The screen opens on its site with it in focus.
  const best = recommendedPad(sites, states(), cls, liveTickOf(ctx), fit);
  if (!ctx.sel.siteId || !sites.some((s) => s.id === ctx.sel.siteId)) ctx.sel.siteId = best?.site ?? sites[0]?.id ?? null;
  const site = sites.find((s) => s.id === ctx.sel.siteId) ?? null;
  const outlookNow = () => classOutlook(sites, states(), cls, liveTickOf(ctx), rules, fit);
  const outlook = outlookNow();
  const perHour = launchesPerHour(outlook.padCount, rules.pads.meanCycle);
  const head = el('p', 'sh-body', '');
  head.dataset['testid'] = 'class-outlook';
  const headFixed = `${num(ctx, outlook.padCount)} ${outlook.padCount === 1 ? 'pad takes' : 'pads take'} a ${cls} craft${perHour !== null ? ` · ${num(ctx, Math.round(perHour))} launches an hour` : ''}. `;

  // Two site cards: the picture is the site as its own sun stands now. By day a render of it; by night its wall
  // map (the coast and the pads, drawn), never a black picture.
  const siteCards = sites.map((s) => {
    const c = card(ctx, `site-${s.id}`, null, '', s.name, '', () => {
      ctx.sel.siteId = s.id;
      ctx.rebuild();
    }, 'sh-small');
    const img = el('span', 'sh-card-img');
    c.root.prepend(img);
    if (s.id === ctx.sel.siteId) c.root.classList.add('is-selected');
    return { site: s, parts: c, img, lit: '', mini: cardMap(ctx, s) };
  });
  const usable = site ? rowsOf(site).filter((r) => r.usable) : [];
  const tooSmall = site ? rowsOf(site).length - usable.length : 0;
  const list = el('div', 'sh-list');
  const choose = (r: (typeof usable)[number]): void => {
    // (Asked for as the pad is now: the row says what it was when the text was last written.)
    const state = states().find((s) => s.siteId === r.siteId && s.padId === r.padId) ?? null;
    const ready = ctx.practice ? null : readyToBoard(state, ctx.deps.identity?.callsign() ?? null);
    if (ready) {
      const name = deps.defs.vehicles[ready.vehicleId]?.name ?? 'The craft';
      ctx.modal({
        name: 'board',
        title: `Board the craft on ${r.name}?`,
        body: [`${name} stands ready there. Once you are aboard it is yours to fly.`],
        primary: { text: 'Board it', run: () => () => ctx.resume(ready.vesselId, name) },
        secondary: { text: 'Stay here' },
      });
      return;
    }
    Object.assign(ctx.sel, { siteId: r.siteId, padId: r.padId, padTaken: true });
    ctx.sel.slot = { kind: 'live' };
    // A refusal that has been read stays on this screen: the next briefing starts clean.
    ctx.spawn.acknowledge();
    ctx.send(byHand() ? { type: 'home' } : { type: 'step', step: 'briefing' });
  };
  // The screen's one primary action, as every screen of the flow has it: on to the briefing of the pad in focus. That is
  // the pad chosen before while nobody stands on it, else the one that is recommended here.
  const chosen = usable.find((r) => r.padId === ctx.sel.padId) ?? null;
  const taken = chosen !== null && chosen.state !== null && !chosen.free;
  const here = site ? recommendedPad([site], states(), cls, liveTickOf(ctx), fit) : null;
  let padInFocus = chosen !== null && !(taken && here?.free) ? chosen : (usable.find((r) => r.padId === here?.pad) ?? null);
  const moved = chosen !== null && padInFocus !== chosen;
  if (padInFocus) ctx.sel.padId = padInFocus.padId;
  const go = padInFocus ? primary('to-briefing', byHand() ? 'Take this pad' : 'To the briefing', padInFocus.name, () => padInFocus && choose(padInFocus), deps.keys.label('Enter')) : null;
  const padParts = usable.map((r) => {
    const w = padStateWords(ctx, r);
    const parts = row(`pad-${r.siteId}-${r.padId}`, w.mark, r.name, r.class === cls ? `${cap(r.class)} pad` : `${cap(r.class)} pad · larger than this craft needs`, w.value, w.caption, () => choose(r));
    list.append(parts.row);
    return { padId: r.padId, parts };
  });
  const markChosen = (): void => {
    for (const p of padParts) p.parts.row.classList.toggle('is-selected', p.padId === padInFocus?.padId);
  };
  markChosen();
  let cohortTick: number | null = outlook.offerCohort ? outlook.cohortTick : null;
  const cohort =
    cohortTick !== null && usable[0]
      ? row('slot-cohort', 'sh-free', 'Start ahead, with your group', 'Skip the wait: you fly now, a little ahead of everyone else, with the others who chose this start.', '', 'ahead', () => {
          if (cohortTick === null || !site) return;
          ctx.sel.siteId = site.id;
          ctx.sel.padId = usable[0]!.padId;
          ctx.sel.slot = { kind: 'cohort', tick: cohortTick };
          ctx.sel.friend = null;
          ctx.spawn.acknowledge();
          ctx.send({ type: 'step', step: 'briefing' });
        })
      : null;
  if (cohort) list.append(cohort.row);
  const phase = ctx.spawn.phase();
  const body = scrollBox(
    'pads',
    phase.kind === 'refused' ? refusalCard(ctx, phase) : null,
    head,
    el('div', 'sh-cards-2', ...siteCards.map((c) => c.parts.root)),
    site ? el('div', 'sh-group', el('div', 'sh-label', `Pads at ${site.name}`), usable.length > 0 ? list : el('p', 'sh-note', 'No pad here takes this craft.'), tooSmall > 0 ? el('p', 'sh-note', el('b', '', `${num(ctx, tooSmall)} ${tooSmall === 1 ? 'pad' : 'pads'} here`), tooSmall === 1 ? ' is too small for this craft.' : ' are too small for this craft.') : null) : null,
  );
  const main = el('div', 'sh-rail-body', titles('Choose a pad', `${vehicleTitle(ctx, vehicle)}${ctx.practice ? ' · Practice' : ''}`), body);

  // The pads of the site on the live globe: the ones this craft can use by name, the others as small marks.
  const stage = el('div', '');
  const markers: NonNullable<ScreenView['markers']> = [];
  if (site && deps.project) {
    for (const r of rowsOf(site)) {
      const m = el('div', 'sh-marker', el('i', ''), r.usable ? el('span', '', r.name) : null);
      if (!r.usable) m.dataset['dim'] = 'true';
      m.dataset['pad'] = r.padId;
      stage.append(m);
      markers.push({ siteId: site.id, padId: r.padId, el: m });
    }
  }
  const markFocus = (padId: string | null): void => {
    for (const m of markers) m.el.dataset['on'] = String(m.padId === padId);
  };
  // The site's wall map under the markers: all of it while the site's sun is down, none of it by day.
  const map = site ? wallMap(ctx, site.id, false) : undefined;
  if (map) stage.prepend(map.root, map.scale.root);

  const live = (): void => {
    const o = outlookNow();
    const wait = o.horizonFull ? 'Every launch slot that is given out ahead is taken. Launching now puts you in the queue.' : o.liveWaitSeconds === null ? 'The pads have not reported yet.' : o.liveWaitSeconds === 0 ? 'A pad is free now.' : `The next pad frees in ${formatEstimate(o.liveWaitSeconds)}.`;
    setText(head, headFixed + wait);
    const snap = deps.snapshot();
    for (const c of siteCards) {
      const body_ = snap?.bodies.find((b) => b.id === c.site.bodyId);
      const loc = padLocationOf(c.site);
      const solar = body_ ? solarViewAt(body_, loc.latDeg, loc.lonDeg) : null;
      const lit = solar && solar.sunElevationDeg < -4 ? 'night' : 'day';
      if (c.lit !== lit) {
        c.lit = lit;
        // The card shows the SITE at any hour: its map (the coast, its pads), over sea blue by day and black by
        // night. A photograph from above showed sea and cloud (review 2); it is used only for a site with no map.
        const mini = c.mini;
        const url = mini ? null : cardUrl(ctx, `site-${c.site.id}-${lit}`);
        c.img.classList.toggle('sh-card-map', mini !== null);
        c.img.dataset['lit'] = lit;
        c.img.replaceChildren(...(mini ? [mini] : []));
        c.img.hidden = url === null && mini === null;
        c.img.style.backgroundImage = url ? `url("${encodeURI(url)}")` : '';
      }
      if (map && c.site.id === site?.id) setMapLook(map, solar ? solar.sunElevationDeg : null);
      const free = rowsOf(c.site).filter((r) => r.usable && r.free).length;
      const can = rowsOf(c.site).filter((r) => r.usable).length;
      const told = rowsOf(c.site).some((r) => r.state !== null);
      // Local solar time and the sun's elevation (whole degrees; negative under the horizon: the night; review 2, N16).
      // Short enough for one line of a card at 1280 x 720 ("02:14 local · sun −55°").
      const sun = solar ? Math.round(solar.sunElevationDeg) : 0;
      setText(c.parts.kicker, solar ? `${formatSolarClock(solar.localSolarHours)} local · sun ${sun < 0 ? '−' : ''}${num(ctx, Math.abs(sun))}°` : '');
      setText(c.parts.text, can === 0 ? 'No pad for this craft' : free === 0 ? `${num(ctx, can)} ${can === 1 ? 'pad' : 'pads'}${told ? ', none free now' : ''}` : `${num(ctx, free)} of ${num(ctx, can)} ${can === 1 ? 'pad' : 'pads'} free`);
    }
    if (site) {
      const now = rowsOf(site);
      for (const p of padParts) {
        const r = now.find((x) => x.padId === p.padId);
        if (!r) continue;
        const w = padStateWords(ctx, r);
        p.parts.mark.className = `sh-mark ${w.mark}`;
        setText(p.parts.value, w.value);
        setText(p.parts.caption, w.caption);
      }
    }
    if (cohort && o.cohortTick !== null) {
      cohortTick = o.cohortTick;
      setText(cohort.value, spanOf(ctx, Math.max(0, cohortLeadSeconds(o.cohortTick, liveTickOf(ctx)))));
    }
  };
  live();
  const focus = phase.kind === 'refused' && phase.alternative && 'site' in phase.alternative ? 'take-alternative' : padInFocus ? `pad-${padInFocus.siteId}-${padInFocus.padId}` : `site-${ctx.sel.siteId}`;
  return {
    main,
    foot: go?.root ?? null,
    stage,
    markers,
    map,
    chrome: 'frame',
    bar: 'steps',
    prompts: () => {
      const now = ctx.spawn.phase();
      return [{ action: 'menu:activate', text: 'Choose' }, ...(now.kind === 'refused' && now.alternative && 'site' in now.alternative ? [{ action: 'menu:secondary', text: 'Take the other pad' }] : []), { action: 'menu:back', text: 'Back' }];
    },
    actions: {
      'menu:secondary': () => {
        const b = main.querySelector<HTMLElement>('[data-focus="take-alternative"]');
        if (!b) return false;
        b.click();
        return true;
      },
    },
    focus,
    focusNow: focus === 'take-alternative' || moved,
    hero: () => ({ subject: 'site', siteId: ctx.sel.siteId }),
    key: () => {
      const o = outlookNow();
      const p = ctx.spawn.phase();
      return `${ctx.sel.siteId}|${site ? rowsOf(site).filter((r) => r.usable).map((r) => r.padId).join(',') : ''}|${o.offerCohort && o.cohortTick !== null}|${p.kind === 'refused' ? `${p.cause}:${p.reason}` : ''}`;
    },
    live,
    onFocus: (id, picked) => {
      if (id.startsWith('site-')) {
        const sid = id.slice('site-'.length);
        if (picked && sid !== ctx.sel.siteId && sites.some((s) => s.id === sid)) {
          ctx.sel.siteId = sid;
          ctx.rebuild();
        }
        markFocus(null);
      } else if (id.startsWith('pad-') && site) {
        const padId = id.slice(`pad-${site.id}-`.length);
        markFocus(padId);
        const r = usable.find((x) => x.padId === padId);
        if (picked && r && go) {
          padInFocus = r;
          ctx.sel.padId = r.padId;
          setText(go.sub, r.name);
          markChosen();
        }
      } else if (id !== 'to-briefing') markFocus(null);
    },
  };
}

// ---------------------------------------------------------------------------------------------- briefing

export function briefingScreen(ctx: ScreenCtx): ScreenView {
  const { deps, sel } = ctx;
  const vehicle = deps.defs.vehicles[sel.vehicleId ?? ''];
  const site = deps.defs.sites[sel.siteId ?? ''];
  const pad = site?.pads.find((p) => p.id === sel.padId);
  if (!vehicle || !site || !pad) {
    return { main: el('div', 'sh-rail-body', titles('Briefing', 'Choose a craft and a pad first.')), chrome: 'frame', bar: 'steps', prompts: () => [{ action: 'menu:back', text: 'Back' }], hero: () => ({ subject: 'earth' }) };
  }
  const rules = rulesOf(ctx);
  const itsName = shortName(vehicle);
  const friend = (): RosterEntry | null => (sel.friend === null ? null : findFriend(ctx.session.stores.roster.get(), sel.friend));
  const slotNow = (): SpawnSlot => (sel.friend === null || ctx.practice ? sel.slot : friendSlot(friend()));
  const request = (): SpawnRequest => ({ vehicleId: vehicle.id, site: site.id, pad: pad.id, slot: slotNow(), name: sel.craftName.trim().slice(0, NAME_MAX).trim() || itsName });
  const name = el('input', 'sh-field');
  name.value = sel.craftName || itsName;
  name.maxLength = NAME_MAX;
  name.spellcheck = false;
  name.autocomplete = 'off';
  name.dataset['focus'] = 'craft-name';
  name.setAttribute('aria-label', 'Name of your craft');
  name.addEventListener('input', () => (sel.craftName = name.value));
  // Where the flight begins: OUTSIDE or the CABIN, offered only for a craft with a cabin
  // (`MenuVehicle.cockpit`); a craft without one begins outside and is offered no choice (`startViewFor`).
  const views = el('div', 'sh-seg');
  const viewButtons = (vehicle.cockpit ? (['chase', 'cockpit'] as const) : []).map((view) => {
    const b = focusable(el('button', 'sh-seg-b'), `view-${view}`, () => {
      ctx.setStartView(view);
      paintViews();
    });
    b.textContent = view === 'chase' ? 'Outside' : 'Cabin';
    views.append(b);
    return { view, b };
  });
  const paintViews = (): void => {
    for (const { view, b } of viewButtons) b.setAttribute('aria-pressed', String(sel.startView === view));
  };
  paintViews();
  const when = el('p', 'sh-body', '');
  // WHAT THE LAUNCH WILL DO TO A CRAFT OF HERS ON THIS PAD (the page's own universe: `ownCraftOnPad`): it goes to the
  // hangar first. Stated while the pad holds one, from the pads store, at the text clock.
  const onPadLine = el('p', 'sh-body', '');
  onPadLine.dataset['testid'] = 'briefing-on-pad';
  const onPadGroup = el('div', 'sh-group', el('div', 'sh-label', 'On the pad'), onPadLine);
  const ownOnPad = (): string | null =>
    ownCraftOnPad(ctx.session.stores.pads.get().find((p) => p.siteId === site.id && p.padId === pad.id) ?? null, ctx.session.stores.link.get().state === 'local', ctx.session.stores.ships.get());
  const ruleLines = ctx.practice
    ? [el('p', 'sh-body', 'Practice: your own pads and your own clock. Nothing is kept when you leave.')]
    : [
        el('p', 'sh-body', `The pad is held for you for ${spanOf(ctx, rules.pads.reservationHold)}. On it you have ${spanOf(ctx, rules.pads.maxStay)} before the craft goes back to the hangar.`),
        el('p', 'sh-body', `Once it has left the pad it is saved in My Ships. ${retentionSentence(rules, deps.format)}`),
        el('p', 'sh-body', 'Collisions are real.'),
      ];
  const phase = ctx.spawn.phase();
  const body = scrollBox(
    'briefing',
    phase.kind === 'refused' ? refusalCard(ctx, phase) : null,
    el('label', 'sh-fieldset', el('span', 'sh-label', ctx.practice ? 'Name your craft' : 'Name your craft · everyone sees it'), name),
    vehicle.crew.length > 0 ? el('div', 'sh-group', el('div', 'sh-label', 'Crew'), el('p', 'sh-body', vehicle.crew.map((c) => c.name).join(' · '))) : null,
    vehicle.cockpit ? el('div', 'sh-group', el('div', 'sh-label', 'You start'), views) : el('div', 'sh-group', el('div', 'sh-label', 'You start'), el('p', 'sh-body', 'Outside: this craft has no cabin.')),
    el('div', 'sh-group', el('div', 'sh-label', 'When'), when),
    onPadGroup,
    el('div', 'sh-group', el('div', 'sh-label', 'Good to know'), ...ruleLines),
  );
  const main = el('div', 'sh-rail-body', titles('Briefing', `${vehicleTitle(ctx, vehicle)} · ${site.name} · ${pad.name}${ctx.practice ? ' · Practice' : ''}`), body);

  // The primary action: Launch; or, while THIS request waits, the queue card in its place.
  const waitingHere = (): boolean => {
    const p = ctx.spawn.pending();
    return p !== null && sameRequest(p, request());
  };
  const foot = el('div', 'sh-group');
  // A pad with nothing built on it is a bare slab from the transit's
  // hold: its briefing shows the SITE instead (the coast, the neighbouring pads, this pad's marker), as the pad
  // screen does, and by night the site's wall map.
  const bare = ctx.deps.defs.bare.includes(`${site.id}/${pad.id}`);
  const stage = el('div', '');
  const markers: NonNullable<ScreenView['markers']> = [];
  const map = bare ? wallMap(ctx, site.id, false) : undefined;
  if (bare && deps.project) {
    for (const p of padsOf(site)) {
      const m = el('div', 'sh-marker', el('i', ''), p.id === pad.id ? el('span', '', p.name) : null);
      if (p.id === pad.id) m.dataset['on'] = 'true';
      else m.dataset['dim'] = 'true';
      m.dataset['pad'] = p.id;
      stage.append(m);
      markers.push({ siteId: site.id, padId: p.id, el: m });
    }
  }
  if (map) stage.prepend(map.root, map.scale.root);
  const queue = waitingHere() ? queueCard(ctx) : null;
  const closed = !ctx.practice ? liveClosedReason(ctx) : null;
  const launch = primary('launch-commit', 'Launch', pad.name, () => ctx.launch(request()), deps.keys.label('Enter'), closed);
  // The other way to have this craft on this pad: stood ready with nobody aboard, for whoever is named.
  const standReady = (): void => {
    let access: BoardAccess = 'owner';
    const who = el('div', 'sh-seg');
    const choices = (['owner', 'crew', 'anyone'] as const).map((a) => {
      const b = focusable(el('button', 'sh-seg-b'), `access-${a}`, () => {
        access = a;
        paint();
      });
      b.textContent = a === 'owner' ? 'Only me' : a === 'crew' ? 'My linked pilots' : 'Anyone';
      who.append(b);
      return { a, b };
    });
    const paint = (): void => {
      for (const { a, b } of choices) b.setAttribute('aria-pressed', String(a === access));
    };
    paint();
    const r = request();
    ctx.modal({
      name: 'standReady',
      title: `Stand it ready on ${pad.name}?`,
      body: [`It stands on the pad with nobody aboard for ${spanOf(ctx, rules.pads.preparedStay)} at a time. When launches wait for the pad you are told, and have ${spanOf(ctx, rules.pads.preparedNotice)} to board it.`, el('div', 'sh-group', el('div', 'sh-label', 'Who may board it'), who)],
      primary: {
        text: 'Stand it ready',
        run: async () => {
          const answer = await ctx.session.universe.prepare({ vehicleId: r.vehicleId, site: site.id, pad: pad.id, name: r.name, access }).catch((e: unknown) => ({ ok: false as const, reason: e instanceof Error ? e.message : String(e) }));
          if (!answer.ok) return answer.reason ?? 'The pad was not given.';
          return () => {
            ctx.note(`⁨${clipText(r.name, NAME_MAX)}⁩ stands ready on ${pad.name}.`);
            ctx.send({ type: byHand() ? 'home' : 'back' });
          };
        },
      },
      secondary: { text: 'Not now' },
    });
  };
  if (queue) foot.append(queue.root);
  else {
    foot.append(launch.root);
    if (!ctx.practice && closed === null) foot.append(el('div', 'sh-btns', button('stand-ready', 'Stand it ready for later', standReady)));
  }
  const live = (): void => {
    const slot = slotNow();
    setText(when, sel.friend !== null && !ctx.practice ? friendWhen(sel.friend, friend(), ctx.linkUp()) : slot.kind === 'live' ? (ctx.practice ? 'Now.' : 'Now, with everyone.') : slot.kind === 'cohort' ? `Now, ${spanOf(ctx, Math.max(0, cohortLeadSeconds(slot.tick, liveTickOf(ctx))))} ahead of everyone else, with your group. The others see you as an echo until your clocks meet.` : 'On your friend’s clock.');
    const own = ownOnPad();
    onPadGroup.hidden = own === null;
    setText(onPadLine, own !== null ? launchOverOwnCraft(clipText(own, 24)) : '');
    queue?.live();
    if (map) {
      // The map is here only where the briefing shows the SITE (a pad without a model): the pad screen's look.
      const body = deps.snapshot()?.bodies.find((b) => b.id === site.bodyId);
      const loc = padLocationOf(site, pad.id);
      setMapLook(map, body ? solarViewAt(body, loc.latDeg, loc.lonDeg).sunElevationDeg : null);
    }
  };
  live();
  return {
    main,
    foot,
    stage: bare ? stage : null,
    markers,
    map,
    chrome: 'frame',
    bar: 'steps',
    prompts: () => (waitingHere() ? [{ action: 'menu:edit', text: 'Leave the queue' }, { action: 'menu:back', text: 'Back' }] : [{ action: 'menu:activate', text: 'Launch' }, { action: 'menu:back', text: 'Back' }]),
    actions: { 'menu:edit': () => (waitingHere() ? (ctx.leaveRequest(), true) : false) },
    focus: queue ? 'leave-queue' : phase.kind === 'refused' && phase.alternative && 'site' in phase.alternative ? 'take-alternative' : 'launch-commit',
    hero: () => (bare ? { subject: 'site', siteId: site.id, padId: pad.id } : { subject: 'pad', siteId: site.id, padId: pad.id }),
    key: () => {
      const p = ctx.spawn.phase();
      return `${waitingHere()}|${p.kind === 'refused' ? `${p.cause}:${p.reason}` : ''}|${!ctx.practice ? (liveClosedReason(ctx) ?? '') : ''}`;
    },
    live,
  };
}

// ---------------------------------------------------------------------------------------------- transit and flight menu

export function transitScreen(ctx: ScreenCtx, resumeName: string | null, requestNow: () => SpawnRequest | null): ScreenView {
  const { deps } = ctx;
  // Where this flight goes: the REQUEST's site and pad (a resume: the ship's name), never the last pad looked at; once
  // the craft stands, the pad it stands on.
  const request = requestNow();
  const site = request ? deps.defs.sites[request.site] : undefined;
  const pad = site?.pads.find((p) => p.id === request?.pad);
  const status = el('p', 'sh-body', '');
  const heading = ctx.state.entry !== 'launch' ? (resumeName !== null ? playerText(resumeName, NAME_MAX) : 'Your ship') : site && pad ? `${site.name} · ${pad.name}` : 'Your pad';
  const box = el('div', 'sh-transit', el('div', 'sh-label', { resume: 'Resuming', place: 'On the way to', launch: 'To the pad' }[ctx.state.entry]), el('div', 'sh-card-title', heading), status);
  box.dataset['scrim'] = '';
  const stage = el('div', '', box);
  // By night the dive's first seconds cross a dark sea: the site's wall map and the pad's marker lead the eye until
  // the floodlit pad takes over (the shell fades both as the camera closes in).
  const map = site && pad ? wallMap(ctx, site.id, true) : undefined;
  const markers: NonNullable<ScreenView['markers']> = [];
  if (map && site && pad && deps.project) {
    const m = el('div', 'sh-marker', el('i', ''), el('span', '', pad.name));
    m.dataset['on'] = 'true';
    stage.prepend(map.root, map.scale.root, m);
    markers.push({ siteId: site.id, padId: pad.id, el: m });
  }
  const live = (): void => {
    const words = ctx.transitStatus() ?? (ctx.spawn.phase().kind === 'requesting' ? 'Waiting for the launch to be confirmed' : '');
    setText(status, ctx.holdingSeconds() > TRANSIT_BACK_AFTER_S ? `${words}${words ? ' · ' : ''}Still waiting.` : words);
    status.hidden = status.textContent === '';
    if (map && site && pad) {
      const body = deps.snapshot()?.bodies.find((b) => b.id === site.bodyId);
      const loc = padLocationOf(site, pad.id);
      map.root.dataset['weight'] = String(body ? mapWeight(solarViewAt(body, loc.latDeg, loc.lonDeg).sunElevationDeg) : 0);
    }
  };
  live();
  return {
    main: el('div', ''),
    stage,
    map,
    markers,
    chrome: 'transit',
    bar: 'none',
    prompts: () => [{ action: 'transit:skip', text: byHand() ? `Skip to the ${{ resume: 'ship', place: 'place', launch: 'pad' }[ctx.state.entry]}` : 'Skip' }, ...(ctx.state.entry === 'launch' ? [{ action: 'transit:autopilot' as const, text: 'Autopilot to orbit' }] : []), ...(ctx.holdingSeconds() > TRANSIT_BACK_AFTER_S ? [{ action: 'transit:back', text: 'Back to the menu' }] : [])],
    hero: () => ({ subject: 'flight' }),
    key: () => {
      const r = requestNow();
      return r ? `${r.site}|${r.pad}` : '';
    },
    live,
  };
}

export function flightMenuScreen(ctx: ScreenCtx, open: (what: 'controls' | 'rules' | 'settings') => void): ScreenView {
  const { deps } = ctx;
  const rules = rulesOf(ctx);
  const status = el('div', 'sh-label', '');
  const lines = el('div', 'sh-group');
  lines.dataset['testid'] = 'leave-outcome';
  const subtitle = el('span', '', '');
  const list = el('div', 'sh-list');
  const item = (id: string, text: string, run: () => void): void => {
    list.append(row(id, 'sh-none', text, null, null, null, run).row);
  };
  /** They are nobody there, and only look on. */
  const looksOn = (s: SimSnapshot | null): boolean => s?.activeVesselId === null && s.viewer != null && s.viewer.person === null && s.viewer.station === null;
  const back = looksOn(deps.snapshot()) ? 'Back to the view' : 'Back to the flight';
  item('fm-resume', back, () => ctx.send({ type: 'closeFlightMenu' }));
  item('fm-settings', 'Settings', () => open('settings'));
  if (hasKeys()) item('fm-controls', 'Controls', () => open('controls'));
  item('fm-rules', 'How this universe works', () => open('rules'));
  item('fm-leave', looksOn(deps.snapshot()) ? 'Back to the menu' : 'Leave the flight', () => {
    deps.intent({ kind: 'leave' });
    ctx.send({ type: 'leave' });
  });
  // Away from the live clock most others are out of reach, however near they fly: said here with the way to meet again.
  const apartLabel = el('div', 'sh-label sh-warn', '');
  const apartWay = el('p', 'sh-body', '');
  const apart = el('div', 'sh-group', apartLabel, apartWay);
  apart.dataset['testid'] = 'time-apart';
  const main = el('div', 'sh-rail-body', titles('Flight menu', subtitle), scrollBox('flightmenu', apart, status, list, el('div', 'sh-group', el('div', 'sh-label', 'If you leave now'), lines)));
  let shown: string | null = null;
  const live = (): void => {
    const snap = deps.snapshot();
    // (Off its clamps it is the pads store that says it still stands on its pad.)
    const outcome = snap ? leaveOutcome(snap, rules, deps.format, ctx.practice, standsOnItsPad(ctx.session.stores.pads.get(), snap.activeVesselId), ctx.session.stores.link.get().state === 'local', standingReady(ctx.session.stores.ships.get(), snap.activeVesselId)) : null;
    const vessel = snap && snap.activeVesselId !== null ? snap.vessels.find((v) => v.id === snap.activeVesselId) : undefined;
    // No pause exists: say what the craft does meanwhile, as it is (it does not "keep flying" on the pad).
    const doing = looksOn(snap) ? 'You are only looking on' : vessel === undefined ? 'Nothing is paused' : vessel.situation === 'prelaunch' ? 'Your craft stands on the pad' : vessel.situation === 'landed' || vessel.situation === 'splashed' ? 'Your craft is at rest' : 'Nothing is paused: your craft keeps flying';
    const ahead = snap && !ctx.practice && snap.time.relation !== 'live' ? snap.time.offset / TICKS_PER_SECOND : 0;
    const away = Math.abs(ahead) >= 1;
    setText(subtitle, `${ctx.practice ? 'Practice' : away ? `${spanText(ahead)} ${ahead < 0 ? 'behind' : 'ahead of'} live` : 'Live'} · ${doing}`);
    apart.hidden = !away;
    const pilots = deps.keys.pilotList !== null && hasKeys() ? `Press ${deps.keys.label(deps.keys.pilotList)} in flight for the pilot list` : 'Open the pilot list in flight';
    setText(apartLabel, `You are ${spanText(ahead)} ${ahead < 0 ? 'behind' : 'ahead of'} the live clock`);
    setText(apartWay, ahead < 0 ? `Whoever flies at the live clock does not see you. ${pilots} and choose Join: you jump ahead to that pilot's time.` : `Whoever flies at the live clock does not see you. Landed or in a stable orbit, choose Back to live in flight: your ship goes home to the live clock. ${pilots} and choose Invite: that pilot jumps ahead to your time.`);
    setText(status, outcome?.status ?? '');
    status.className = `sh-label${outcome?.tone === 'caution' ? ' sh-warn' : ''}`;
    status.hidden = !outcome || outcome.status === '';
    const text = outcome ? outcome.lines.join('\n') : '';
    if (text !== shown) {
      shown = text;
      lines.replaceChildren(...(outcome ? outcome.lines.map((t) => el('p', 'sh-body', t)) : [el('p', 'sh-body sh-dim', looksOn(snap) ? 'Nothing changes: you are not there yourself.' : 'No craft is in flight.')]));
    }
  };
  live();
  return { main, chrome: 'frame', bar: 'none', prompts: () => [{ action: 'menu:activate', text: 'Select' }, { action: 'menu:back', text: back }], focus: 'fm-resume', hero: () => ({ subject: 'flight' }), live };
}

/** Tab words of the hub's top bar. */
export const TAB_WORDS: Record<HubTab, string> = { play: 'Play', hangar: 'Hangar', ships: 'My ships', universe: 'Universe', settings: 'Settings', credits: 'Credits' };
/** The deploy flow's steps as the top bar names them. */
export const STEP_WORDS = { vehicle: 'Craft', pad: 'Pad', briefing: 'Briefing' } as const;
