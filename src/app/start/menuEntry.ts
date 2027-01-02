/**
 * THE MENU BEFORE THE GAME: the shell on the page and the link to the shared universe, from their own small chunks and
 * the menu's file of ships and places. A player signs in, sees their ships, chooses and launches here while the program,
 * the definitions and the ground are still on their way, and on a device that will never draw a picture.
 *
 * WHAT THE SHELL ASKS OF ITS HOST BELONGS TO THIS FILE UNTIL THE SCENE'S FIRST FRAME. A launch holds its pad and a ship
 * taken up again its seat at once, over the link; the camera's part of either is handed to the scene then (`enter`). In
 * between the program has arrived (`join`): it is told which ship and pad to load, and has the keys.
 */
import type { UniverseRules } from '@/core/contracts/net';
import type { SpawnRequest, UniverseCommands } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { VehicleCapabilities } from '@/core/contracts/vehicle';
import { flyableShips } from '@/core/crews';
import type { ControlScheme } from '@/core/contracts/control';
import { keyCodesOf, keyHelpEntries } from '@/input/bindings';
import { MENU_BINDINGS, TRANSIT_BINDINGS, type InputContextName } from '@/input/contexts';
import { keyCap } from '@/input/labels';
import { joinScheme } from '@/input/schemes';
import { createShell, loadShellFonts, pageStorage, type BootStep, type ComesIn, type HeroShown, type ScrimRect, type SettingsHost, type Shell, type ShellDeps, type ShellIntent, type ShellSession, type WatchedFrom } from '@/shell';
import type { MenuFacts } from '@/shell/facts';
import { formatApsis, formatDeltaV, formatDuration, formatMass, formatNumber } from '@/ui/format';
import type { ComeBack, FlightBefore } from '../comeBack';
import { createCrewDesk, type CrewDesk } from '../crews';
import { joinLink } from '../joinLink';
import { createPendingSession, type PendingSession } from '../pendingSession';
import { joiningWords, leaveSeat } from '../seatLeaving';
import { createSoundSettings, type SoundSettings } from '../sound';
import type { UniverseLink, UniversePlatform } from '../universeLink';
import { createWakeLock } from '../wakeLock';
import { firstRunCard } from './firstRun';
// (The definitions are still on their way while the menu stands.)
import common from '../../../data/defs/schemes/common.json';
import rocket from '../../../data/defs/schemes/rocket.json';

/** What the keys of a flight are, for the texts of the menu. */
const FLIGHT_KEYS = joinScheme(rocket as unknown as ControlScheme, common as unknown as ControlScheme);

/** How long a flight the page was loaded anew under is looked for among the player's ships, s. */
const SHIP_SOUGHT_S = 20;
/** The longest step the shell is told of in one frame, s. */
const LONGEST_STEP = 0.1;
/** The menu waits this long for the type faces of the game's name, then so long for the others, and stands in the browser's own, ms. */
const NAME_TYPE_MS = 800;
const TYPE_MS = 150;

export type FrameIntent = Extract<ShellIntent, { kind: 'frame' }>;

/** A launch chosen before the scene is there: its pad is asked for, its flight down waits for the first frame. */
export interface AskedLaunch {
  request: SpawnRequest;
  practice: boolean;
  startView: 'chase' | 'cockpit';
  /** The craft, once the server has put it on its pad. */
  vesselId: string | null;
  autopilot: boolean;
}

/** A ship taken up again, or (`vesselId` null) somebody on their way in on foot: asked for already. */
export interface AskedWay {
  vesselId: string | null;
  /** Where they come in: a place by its id; null: in the ship, or where they were. */
  place: string | null;
  name: string | null;
  answer: Promise<{ ok: true } | { ok: false; reason: string }>;
  /** The server has let them in. */
  there: boolean;
  /** They only look on, from this. */
  watches?: WatchedFrom;
}

/** What the program does for the menu from the moment it is there. */
export interface MenuProgram {
  setContext(context: InputContextName): void;
  capture(on: boolean): void;
  captured(): boolean;
  /** The craft and the pad the player is looking at: their data is asked for now. */
  focusMoved(vehicleId: string | null, siteId: string | null, padId: string | null): void;
  /** The player has the seat of this craft of the shared universe, or (null) is there on foot. */
  takeSeat(vesselId: string | null, name: string): void;
  /** The player only looks on, from there. */
  watch(from: WatchedFrom, name: string): void;
  /** The ground of this place is asked for now. */
  goingTo(place: string): void;
  leaveSeat(): void;
  capabilities: ShellDeps['capabilities'];
}

/** The scene, from its first frame. */
export interface MenuStage {
  snapshot(): SimSnapshot | null;
  heroShown(): HeroShown;
  project: NonNullable<ShellDeps['project']>;
  projectGeo: NonNullable<ShellDeps['projectGeo']>;
  publishScrim(rects: readonly ScrimRect[]): void;
  intent(i: ShellIntent): void;
}

/** What the player did before the scene was there. */
export interface Meanwhile {
  reduced: boolean;
  frame: FrameIntent | null;
  scrim: readonly ScrimRect[];
  launch: AskedLaunch | null;
  way: AskedWay | null;
}

export interface MenuEntry {
  readonly shell: Shell;
  readonly facts: MenuFacts;
  /** The link to the shared universe; null on a page without a game server. */
  readonly link: UniverseLink | null;
  readonly lobby: ShellSession;
  readonly practice: PendingSession;
  readonly settings: SettingsHost;
  readonly sound: SoundSettings;
  /** Null on a page without a game server. */
  readonly crews: CrewDesk | null;
  /** The menu's type faces are in, or given up. */
  readonly type: Promise<void>;
  /** The page is on its way to a newer version of itself: the browser's question before leaving is not asked. */
  readonly leaving: boolean;
  /** A launch, or the way to a ship or a place, waits for the scene. */
  readonly waiting: 'launch' | 'way' | null;
  join(program: MenuProgram): void;
  enter(stage: MenuStage): Meanwhile;
  /** The shell's own step of a frame. From `join` on the program calls it. */
  update(realDt: number): void;
  /** The device turns out to draw no picture: the menu says why, and lives on. False once the program has it (`join`). */
  cannotDraw(why: string): boolean;
  dispose(): void;
}

export interface MenuOptions {
  canvas: HTMLElement;
  uiRoot: HTMLElement;
  facts: MenuFacts;
  /** The link's chunk. */
  link: Pick<typeof import('./linkEntry'), 'createUniverseLink' | 'noUniverse'>;
  /** Null on a page without a game server: the menu offers Practice. */
  platform: ((reload: () => void) => UniversePlatform) | null;
  /** The callsign of the friend whose link opened the page. */
  invitedBy: string | null;
  /** The place the link that opened the page names, by its id. */
  opensAt: string | null;
  /** How far the program and the picture have come, for the title's status line. */
  progress(): { steps: readonly BootStep[]; pictureFinal: boolean };
  /** Why this device draws no picture; null: it does. */
  trouble: string | null;
  /** What the game waits for before it loads at all, in the player's words; null: it is on its way. */
  waiting(): string | null;
  /** Leave for the newer version of the page. */
  loadAnew(): void;
  comeBack: ComeBack;
  silent: boolean;
  /** The first paint's boot screen goes. */
  mounting(): void;
  reportError(message: string): void;
  reducedMotion: boolean | null;
  uiScale: number | null;
}

/** The cards' pictures, as the page's list names them: `id -> URL`. */
async function loadCards(into: Record<string, string>): Promise<void> {
  const res = await fetch('/assets/ui/cards/cards.json');
  if (!res.ok) return;
  for (const c of ((await res.json()) as { cards: { id: string; file: string }[] }).cards) into[c.id] = `/assets/ui/cards/${c.file}`;
}

export async function openMenu(o: MenuOptions): Promise<MenuEntry> {
  const { facts } = o;
  let { trouble } = o;
  let leaving = false;
  let made: Shell | null = null;
  // The link first: a server that is asked for now has answered by the time the player has read the title.
  const link = o.platform
    ? o.link.createUniverseLink({
        defs: { hash: facts.defsHash, rules: facts.library.rules },
        platform: o.platform(() => {
          leaving = true;
          o.loadAnew();
        }),
        reportError: o.reportError,
        onFlightEnd: (end) => made?.flightEnded(end),
      })
    : null;
  const hidden = (): void => link?.setHidden(document.hidden);
  document.addEventListener('visibilitychange', hidden);
  // (One that is opened behind another page, as by a browser that starts again, never hears that it is hidden.)
  if (document.hidden) hidden();

  const practice = createPendingSession(facts.library);
  /** On a device that draws nothing no seat is taken: a ship nobody can see is not flown. */
  const seatsOf = (s: ShellSession): ShellSession => {
    const { universe } = s;
    return {
      stores: s.stores,
      universe: {
        ...universe,
        spawn: (...asked) => (trouble === null ? universe.spawn(...asked) : Promise.resolve({ ok: false, reason: trouble, alternative: null })),
        attach: (...asked) => (trouble === null ? universe.attach(...asked) : Promise.resolve({ ok: false, reason: trouble, alternative: null })),
        enter: (...asked) => (trouble === null ? universe.enter(...asked) : Promise.resolve({ ok: false, reason: trouble, instead: null })),
        prepare: (...asked) => (trouble === null ? universe.prepare(...asked) : Promise.resolve({ ok: false, reason: trouble })),
      },
    };
  };
  const shared = link ?? o.link.noUniverse();
  const lobby = seatsOf(shared);

  const cards: Record<string, string> = {};
  loadCards(cards).catch((e: unknown) => console.info(`[app] no card pictures on this page: ${e instanceof Error ? e.message : String(e)}`));
  const faces = loadShellFonts('/assets/ui/fonts/', o.reportError);
  const atMost = (ms: number, work: Promise<void>): Promise<unknown> => Promise.race([work, new Promise((resolve) => setTimeout(resolve, ms))]);
  await atMost(NAME_TYPE_MS, faces.name);
  await atMost(TYPE_MS, faces.all);

  const sound = createSoundSettings(pageStorage(), o.silent);
  const settings: SettingsHost = { graphics: null, sound };

  let disposed = false;
  let program: MenuProgram | null = null;
  let stage: MenuStage | null = null;
  let context: InputContextName = 'menu';
  const keepLit = createWakeLock();
  const meanwhile: Meanwhile = { reduced: o.reducedMotion ?? false, frame: null, scrim: [], launch: null, way: null };
  const { capabilities } = facts;
  const report = (m: string): void => o.reportError(`menu: ${m}`);
  const universeOf = (l: AskedLaunch): UniverseCommands => (l.practice ? practice.universe : lobby.universe);

  const focusMoved = (vehicleId: string | null, siteId: string | null, padId: string | null): void => program?.focusMoved(vehicleId !== null && facts.library.shown.includes(vehicleId) ? vehicleId : null, siteId, padId);
  /** (The link asks for the seat again by itself when the server comes back as another: it is told whose it is at once.) */
  const takeSeat = (vesselId: string | null, name: string): void => (program ? program.takeSeat(vesselId, name) : link?.fly({ vesselId, name }));
  const isLetIn = (way: AskedWay): void => {
    if (!way.watches) takeSeat(way.vesselId, way.name ?? 'Your ship');
    else if (program) program.watch(way.watches, way.name ?? '');
    else link?.watch();
  };
  const letGo = (way: AskedWay | null): void => {
    if (program) program.leaveSeat();
    else if (way?.watches) link?.takeBack();
    else link?.fly(null);
  };

  const setOut = (way: AskedWay): void => {
    meanwhile.way = way;
    const refused = (reason: string): void => {
      if (disposed || stage || meanwhile.way !== way) return;
      meanwhile.way = null;
      shell.flightEnded({ cause: way.vesselId === null ? 'notLetIn' : 'resumeRefused', craftName: way.name, reason });
    };
    way.answer.then(
      (r) => {
        if (stage || meanwhile.way !== way) return;
        if (r.ok) {
          way.there = true;
          isLetIn(way);
        } else refused(r.reason);
      },
      (e: unknown) => refused(e instanceof Error ? e.message : String(e)),
    );
  };
  const takeUp = (vesselId: string): void => {
    const name = [...flyableShips(lobby.stores), ...(lobby.stores.removedShips?.get() ?? [])].find((s) => s.vesselId === vesselId)?.name ?? null;
    setOut({ vesselId, place: null, name, answer: lobby.universe.attach(vesselId), there: false });
  };
  /** The ground they will stand on, beside the program that will ask for it: the browser has it then. */
  const groundAhead = (place: string): void => {
    const hash = facts.grounds[place];
    if (hash !== undefined) void fetch(`/pack/${hash}.pack`).then((r) => r.arrayBuffer()).catch(() => undefined);
  };
  const comeIn = ({ place, name }: ComesIn): void => {
    if (place !== null) (program ? program.goingTo : groundAhead)(place);
    setOut({ vesselId: null, place, name, answer: lobby.universe.enter(place === null ? { kind: 'last' } : { kind: 'place', place }), there: false });
  };
  const watch = ({ from, name }: Extract<ShellIntent, { kind: 'watch' }>): void => setOut({ vesselId: null, place: null, name, answer: Promise.resolve(trouble === null ? { ok: true } : { ok: false, reason: trouble }), there: false, watches: from });
  const turnBack = (): void => {
    const { launch, way } = meanwhile;
    if (!launch && !way) return;
    meanwhile.launch = null;
    meanwhile.way = null;
    letGo(way);
    if (way?.vesselId === null && !way.watches) void leaveSeat(lobby.universe, report);
    if (launch && launch.vesselId !== null) void leaveSeat(universeOf(launch), report);
  };

  const intent = (i: ShellIntent): void => {
    if (i.kind === 'context') {
      context = i.context;
      keepLit(context === 'flight');
      program?.setContext(i.context);
      return;
    }
    if (i.kind === 'capture') {
      if (program) program.capture(i.on);
      else if (i.on) document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => undefined);
      else void document.exitFullscreen().catch(() => undefined);
      return;
    }
    if (stage) {
      stage.intent(i);
      return;
    }
    const { launch } = meanwhile;
    switch (i.kind) {
      case 'frame':
        if (launch) return;
        meanwhile.frame = i;
        focusMoved(i.vehicleId, i.siteId, i.padId);
        return;
      case 'transit':
        meanwhile.launch = { request: i.request, practice: i.practice, startView: i.startView, vesselId: null, autopilot: false };
        focusMoved(i.request.vehicleId, i.request.site, i.request.pad);
        return;
      case 'spawnAcknowledged':
        if (!launch) return;
        launch.vesselId = i.vesselId;
        if (!launch.practice) takeSeat(i.vesselId, launch.request.name);
        return;
      case 'riseBack':
        if (i.reason !== 'skip') turnBack();
        return;
      case 'autopilot':
        if (launch) launch.autopilot = !launch.autopilot;
        return;
      case 'resume':
        takeUp(i.vesselId);
        return;
      case 'comeIn':
        comeIn(i);
        return;
      case 'watch':
        watch(i);
        return;
      case 'motion':
        meanwhile.reduced = i.reduced;
        return;
      default:
        // (The turntable and the way back from a flight are the scene's: there is neither yet.)
        return;
    }
  };

  const crews = link ? createCrewDesk({ host: o.uiRoot, stores: link.stores, universe: link.universe, defs: facts.library, callsign: () => link.identity.callsign() }) : null;
  // (A page that was loaded anew under a flight stands at the same address still: the flight goes first.)
  const opensAt = link && o.opensAt !== null && o.comeBack.flight === null && facts.library.places[o.opensAt] !== undefined ? { place: o.opensAt, name: facts.library.places[o.opensAt]! } : null;
  const nothing = { vehicleId: null, siteId: null, padId: null };
  const shell: Shell = createShell({
    root: o.uiRoot,
    canvas: o.canvas,
    defs: facts.library,
    format: { number: formatNumber, apsis: formatApsis, duration: formatDuration, deltaV: formatDeltaV, mass: formatMass },
    keys: {
      menu: MENU_BINDINGS,
      transit: TRANSIT_BINDINGS,
      flightMenu: keyCodesOf(FLIGHT_KEYS, 'view.menu'),
      pilotList: keyCodesOf(FLIGHT_KEYS, 'view.people')[0] ?? null,
      label: keyCap,
      flightHelp: keyHelpEntries(FLIGHT_KEYS, { menu: true }).map((e) => ({ group: e.group, keys: e.keys, text: e.text })),
    },
    lobby,
    practice: seatsOf(practice),
    ...(link ? { friends: { join: o.invitedBy, link: (name: string) => joinLink(location, name), copy: (text: string) => navigator.clipboard.writeText(text) } } : {}),
    ...(crews ? { crews } : {}),
    // (Who is on the way to a place sees no screen of the menu: nothing is read for one.)
    ...(opensAt ? { opensAt, warmAhead: false } : {}),
    publishScrim(rects) {
      if (stage) stage.publishScrim(rects);
      else meanwhile.scrim = rects;
    },
    boot: () => ({ ...o.progress(), ...(trouble !== null ? { steps: [], pictureFinal: true } : {}), mayClick: true, trouble: trouble ?? o.waiting() }),
    snapshot: () => stage?.snapshot() ?? null,
    padLimitTolerance: facts.padLimitTolerance,
    capabilities: (vehicle, rules: UniverseRules): VehicleCapabilities => program?.capabilities(vehicle, rules) ?? capabilities[vehicle.id]!,
    settings,
    identity: link?.identity ?? null,
    takeBack: () => link?.takeBack(),
    ...(link ? { spectate: true } : {}),
    capacityReport: () => null,
    wallNow: () => Date.now(),
    captured: () => program?.captured() ?? document.fullscreenElement !== null,
    // What is drawn now: the shell offers a hero's keys and cards only while it is, and says what is arriving meanwhile.
    heroShown: () => stage?.heroShown() ?? (meanwhile.launch ? { subject: 'flight', ...nothing, arriving: null } : { subject: 'earth', ...nothing, arriving: trouble === null ? { unit: 'pieces', done: 0, total: null } : null }),
    project: (siteId, padId) => stage?.project(siteId, padId) ?? null,
    projectGeo: (siteId, latDeg, lonDeg) => stage?.projectGeo(siteId, latDeg, lonDeg) ?? null,
    reportError: o.reportError,
    cards,
    intent,
    ...(o.reducedMotion !== null ? { reducedMotion: o.reducedMotion } : {}),
    ...(o.uiScale !== null ? { uiScale: o.uiScale } : {}),
  });
  made = shell;
  if (link) {
    const greet = (): void => shell.ask(firstRunCard(link, shell.showNewCode));
    link.arrival.subscribe(greet);
    greet();
  }
  o.mounting();
  // Every screen behind the title is the page's own: its key is there at once.
  shell.booted();
  shell.gatePassed();

  let soughtFor = 0;
  /** (Once: what the player begins comes first, and a ship the server does not list any more is not waited for.) */
  const takeUpAgain = (flight: NonNullable<FlightBefore>, realDt: number): void => {
    const main = shell.machine.state().main;
    if (flight === 'practice') {
      o.comeBack.taken();
      shell.flightEnded({ cause: 'practiceLost', craftName: null, reason: null });
    } else if (main === 'deploy' || main === 'transit' || main === 'flight' || soughtFor > SHIP_SOUGHT_S) o.comeBack.taken();
    else if (lobby.stores.link.get().state === 'online') {
      soughtFor += realDt;
      if (flight.vesselId === null) {
        if (shell.comeIn({ place: null, name: flight.name })) o.comeBack.taken();
      } else if (flyableShips(lobby.stores).some((s) => s.vesselId === flight.vesselId) && shell.takeUp(flight.vesselId, flight.name)) o.comeBack.taken();
    }
  };
  const update = (realDt: number): void => {
    const { launch, way } = meanwhile;
    if (!stage && (launch || way)) {
      const words = way ? joiningWords(way.vesselId, way.watches !== undefined) : launch!.vesselId === null ? 'Securing the range · waiting for the launch to be confirmed' : 'The craft is on its pad · preparing the view';
      shell.transitStatus(launch?.autopilot ? `${words} · The autopilot flies from the pad` : words, true);
    }
    shell.update(realDt);
    const { main } = shell.machine.state();
    crews?.update(main === 'hub' || main === 'deploy' ? 'menu' : main === 'flight' || main === 'flightMenu' ? 'flight' : 'elsewhere');
    if (o.comeBack.flight !== null && trouble === null) takeUpAgain(o.comeBack.flight, realDt);
  };

  let last = performance.now();
  const tick = (now: number): void => {
    if (disposed || program) return;
    update(Math.min(LONGEST_STEP, Math.max(0, (now - last) / 1000)));
    last = now;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  return {
    shell,
    facts,
    link,
    lobby,
    practice,
    settings,
    sound,
    crews,
    type: faces.all,
    get leaving() {
      return leaving;
    },
    get waiting() {
      return stage ? null : meanwhile.launch ? 'launch' : meanwhile.way ? 'way' : null;
    },
    join(p) {
      program = p;
      p.setContext(context);
      const { launch, way, frame } = meanwhile;
      if (launch) {
        focusMoved(launch.request.vehicleId, launch.request.site, launch.request.pad);
        if (launch.vesselId !== null && !launch.practice) p.takeSeat(launch.vesselId, launch.request.name);
      } else if (frame) focusMoved(frame.vehicleId, frame.siteId, frame.padId);
      const place = way ? way.place : (opensAt?.place ?? null);
      if (place !== null) p.goingTo(place);
      if (way?.there) isLetIn(way);
    },
    enter(s) {
      stage = s;
      return meanwhile;
    },
    update,
    cannotDraw(why) {
      if (program) return false;
      trouble = why;
      const { launch, way } = meanwhile;
      if (launch || way) {
        const craftName = way?.name ?? launch?.request.name ?? null;
        // (No session will come to answer it.)
        if (launch?.practice) void practice.universe.cancelSpawn();
        turnBack();
        shell.flightEnded({ cause: way?.vesselId === null ? 'notLetIn' : 'resumeRefused', craftName, reason: why });
      }
      return true;
    },
    dispose() {
      disposed = true;
      document.removeEventListener('visibilitychange', hidden);
      crews?.dispose();
      shell.dispose();
    },
  };
}
