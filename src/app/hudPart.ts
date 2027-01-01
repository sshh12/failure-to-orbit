/**
 * THE HUD OF THE FLIGHT and everything that stands on it: the instruments, the guide's and the docking card, the pilots
 * online with their names over the ships, and the status line. It shows what the pilot's seat and helpers say
 * (embodiment.ts); without it a flight goes on, and nothing of it is written on the picture.
 *
 * It belongs to the flight: while the menu has the view it is hidden and not updated. On a screen that fingers work it is laid
 * out for thumbs, with the controls of the seat on the glass (thumbs.ts).
 */
import type { ButtonAction } from '@/core/contracts/controls';
import { keyHelpEntries, keyNames, type ControlNames, type UiAction } from '@/input';
import type { Scheme } from '@/input/schemes';
import { createDockingCard, createFriendsHud, createGuideCard, createHud, createNavballRenderer, HUD_OBSTACLE_SELECTOR, type HudImpl, type PlaceView } from '@/ui';
import { TIME_RULES } from './friends';
import type { GameFrame, GamePart, GameScene } from './gamePart';
import { answers } from './handPlace';
import { createFlightNotice, NO_LINK } from './linkNotice';
import { createNameplates, type Rect } from './nameplates';
import { createStatusLine } from './statusLine';
import { createThumbs } from './thumbs';

/** Frames between two looks at the boxes the names over the ships keep clear of: it is a layout. */
const OBSTACLE_INTERVAL = 10;

export interface HudPart extends GamePart {
  readonly hud: HudImpl;
  /** What the player presses for each action, for the texts that name it: keys, or words on the glass. */
  readonly names: ControlNames;
  /** A sentence as the hands that hold the page read it: every text that tells the player what to do goes through here. */
  words(text: string): string;
  /** The boxes of the HUD's panels on the picture, CSS px. */
  obstacles(): Rect[];
  /** A card of another part: over the guide's, or on a phone where its news stands. */
  card(root: HTMLElement): void;
  /** The frame's keys of the HUD's own: its help, and whether it is shown. */
  input(f: GameFrame): void;
  /** The flight begins: the HUD comes with it. */
  handOver(): void;
  /** The flight is left. */
  leaveFlight(): void;
  /** Fullscreen and keyboard lock on (needs a user gesture) or off. */
  toggleKeyboardCapture(): void;
}

export function createHudPart(g: GameScene): HudPart {
  const { canvas, uiRoot, defs, settings, menu: onMenuPath } = g.deps;
  const { input, link, sim, home } = g;
  const craftKeys = keyNames(g.places.craft);
  const keyFor = (action: ButtonAction | UiAction): string | null => craftKeys.key(action);
  const inShared = (): boolean => sim.active !== home;

  const thumbs = createThumbs(g, !onMenuPath);
  const friendsHud = createFriendsHud({
    keys: { list: keyFor('toggleRoster'), accept: keyFor('acceptPrompt'), address: keyFor('toggleNavballMode') },
    timeRules: TIME_RULES,
    onList: (open) => g.embodiment?.friends.openList(open),
    onTarget: (id) => g.embodiment?.friends.aimAt(id),
    onMeet: (id) => g.embodiment?.friends.meet(id),
    onHome: () => g.embodiment?.friends.goHome(),
    onInviteLink: () => g.embodiment?.friends.copyLink(),
    onCrews: () => g.embodiment?.friends.openCrews(),
    onAnswer: (id, accept) => g.embodiment?.friends.answer(id, accept),
    onPhrase: (index) => g.embodiment?.friends.say(index),
    onPhraseTo: () => g.embodiment?.friends.sayTo(),
    onClearTarget: () => g.embodiment?.friends.clearTarget(),
    onPorts: () => g.embodiment?.friends.aimAtPort(),
  });
  const lostCraft = (): string | null => {
    const s = g.snapshot();
    return s.vessels.find((v) => v.id === s.activeVesselId)?.name ?? null;
  };
  const ownBall = g.picture ? null : createNavballRenderer(g.gpu);
  const hud = createHud({
    defs,
    ball: () => ({ gpu: g.gpu, navball: g.picture?.navball ?? ownBall! }),
    friends: friendsHud,
    dispatch: (a) => input.trigger(a),
    requestKeyboardCapture: () => void input.requestKeyboardCapture(),
    releaseKeyboardCapture: () => input.releaseKeyboardCapture(),
    showCaptureControl: settings.capturePill,
    keyHelp: keyHelpEntries(g.places.craft, { menu: onMenuPath !== undefined }),
    keyFor,
    commands: () => sim.commands,
    // A lost ship. Direct path: the scenario from its beginning. Menu path: the same launch again, or the menu, which
    // says what happened.
    failureActions: onMenuPath
      ? [{ label: 'Fly again', title: 'The same ship, on the next free pad', run: () => g.menu?.flyAgain() }, { label: 'Back to the menu', title: 'Leave this flight and go back to the menu', run: () => g.menu?.endFlight({ cause: 'destroyed', craftName: lostCraft(), reason: g.embodiment?.loss.loss?.cause ?? null }) }]
      : [{ label: g.scenario.start.kind === 'pad' ? 'Revert to launch' : 'Restart scenario', title: 'Start this scenario again from its beginning', run: () => location.reload() }],
    loss: (s) => g.embodiment?.loss.update(s, link !== null && inShared() && link.stores.link.get().state !== 'online') ?? null,
    // (Its later looks are a desk's: on a phone they are never shown.)
    warmAhead: !thumbs.held,
    onAct: (act) => thumbs.press(act),
    words: (text) => thumbs.words(text),
    helpActions: [{ label: 'Launch guide', title: 'Show the launch guide', run: () => g.embodiment?.assist.toggleGuide(true) }],
  });
  hud.mount(uiRoot);
  // The menu has the page until a flight is handed over.
  hud.setVisible(onMenuPath ? false : settings.hud);
  hud.setKeyboardLocked(input.keyboardLocked, input.fullscreen);
  const unsubscribeLock = input.onKeyboardLockChange((locked, fullscreen) => hud.setKeyboardLocked(locked, fullscreen));
  /** The climb to orbit is given the ship and gives it back with one button: two clicks at once are one. (The goals see to that themselves.) */
  let turnedAt = -Infinity;
  const flyOrTake = (): void => {
    const now = performance.now();
    if (g.goalDesk?.goals == null && now - turnedAt < 600) return;
    turnedAt = now;
    g.embodiment?.assist.toggleAutopilot();
  };
  const guideCard = createGuideCard({ guideKey: keyFor('ui:guide'), autopilotKey: keyFor('ui:autopilot'), onDismiss: () => g.embodiment?.assist.toggleGuide(false), onAutopilot: () => flyOrTake(), ...(onMenuPath ? { onFlyAgain: () => g.menu?.flyAgain() } : {}) });
  hud.phone.card(guideCard.root);
  const nameplates = createNameplates({ defs });
  const dockingCard = createDockingCard({ key: keyFor('ui:use'), onAction: () => g.embodiment?.pressCard() });
  guideCard.root.prepend(dockingCard.root);
  hud.root.append(dockingCard.sight);
  const status = createStatusLine(uiRoot, { pilotLabel: settings.pilotLabel });
  const flightNotice = createFlightNotice();
  thumbs.attach(hud);

  const cards: HTMLElement[] = [];
  /** Whether the HUD was shown when the flight menu opened over the flight (it comes back as it was); null while none is open. */
  let underMenu: boolean | null = null;
  let platesClearOf: Rect[] = [];
  /** What was open over the picture a frame ago. */
  let lately = '';
  /** The place whose keys are on the help card. */
  let helped: Scheme = g.places.craft;
  let placed: PlaceView | null = null;

  /** The instruments, the line of Use and the help card are those of where the player is. */
  const showPlace = (): void => {
    const { seat = null, use = null } = g.embodiment ?? {};
    // (With nobody at any controls - the ship is lost, the map lies over whoever walks - what was read last stays.)
    if (seat === null || seat.kind === 'none') {
      if (placed?.use) hud.setPlace((placed = { ...placed, use: null }));
      return;
    }
    const { scheme } = seat.place;
    placed = {
      craft: seat.kind === 'craft',
      strip: scheme.strip,
      use: use?.line ? { key: thumbs.use, ...use.line, hold: use.hold > 0 } : null,
      ...(seat.kind === 'watcher' ? { camera: g.embodiment!.lookingOn.reading } : {}),
    };
    hud.setPlace(placed);
    if (scheme === helped) return;
    helped = scheme;
    hud.setKeyHelp(keyHelpEntries(scheme, { menu: onMenuPath !== undefined, does: (act) => answers(seat, act) }));
  };

  const obstacles = (): Rect[] => {
    const out: Rect[] = [];
    const origin = canvas.getBoundingClientRect();
    // (On a phone the status line stands in the HUD, among its news, and so does what others say.)
    for (const e of hud.root.querySelectorAll(`${HUD_OBSTACLE_SELECTOR}, [data-app-status], .hud[data-form] .fr-line`)) {
      if (e.getClientRects().length === 0 || getComputedStyle(e).visibility === 'hidden') continue;
      const r = e.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) out.push({ x: r.left - origin.left, y: r.top - origin.top, width: r.width, height: r.height });
    }
    return out;
  };

  return {
    hud,
    names: thumbs.names,
    words: thumbs.words,
    obstacles,
    card: (root) => void cards.push(root),
    input(frame) {
      thumbs.input(frame);
      const { input: f } = frame;
      if (f.ui.has('ui:keyHelp')) hud.toggleKeyHelp();
      if (f.pressed.has('toggleHud')) hud.setVisible(!hud.visible);
    },
    frame(f) {
      const { menu, view, embodiment } = g;
      if (f.menuCamera || !view) return;
      // While the flight menu stands over the flight its panels make room; the flight itself stays in view and runs on.
      const menuOpen = menu?.flightMenuOpen ?? false;
      if (menuOpen && underMenu === null) {
        underMenu = hud.visible;
        hud.setVisible(false);
      } else if (!menuOpen && underMenu !== null) {
        hud.setVisible(underMenu);
        underMenu = null;
      }
      const s = g.snapshot();
      // Between a cabin and the map the eye passes outside: the panels go straight to the map's, and no craft is named on the way.
      const camera = view.camera.mode === 'map' ? { ...view.camera, kind: 'map' as const } : view.camera;
      if (embodiment) friendsHud.show(embodiment.friends.view);
      // (On a phone what opens covers half the picture, and controls come back as it shuts: not a frame later.)
      const opened = `${hud.phone.open} ${embodiment?.friends.view?.list != null} ${embodiment?.friends.view?.phrases != null} ${thumbs.held ? thumbs.places.length : 0}`;
      const others = thumbs.held && opened !== lately;
      lately = opened;
      if (hud.visible && (others || g.frames % OBSTACLE_INTERVAL === 0)) platesClearOf = s.vessels.length > 1 ? [...obstacles(), ...thumbs.places] : [];
      friendsHud.showPlates(hud.visible ? nameplates.place({ snapshot: s, camera, width: canvas.clientWidth, height: canvas.clientHeight, phone: hud.phone.boxes ?? undefined, obstacles: platesClearOf, free: hud.phone.boxes?.arrow ?? hud.freeArea(), now: f.now / 1000 }) : null);
      if (embodiment) {
        const { assist, docking } = embodiment;
        dockingCard.show(thumbs.docking(docking.card));
        dockingCard.showSight(camera.mode === 'docking');
        guideCard.show(thumbs.guide(assist.card));
        guideCard.autopilot(assist.autopilot);
      }
      thumbs.frame();
      const over = hud.phone.news ?? guideCard.root;
      for (const card of cards) if (card.parentElement !== over) over.prepend(card);
      showPlace();
      hud.update(s, camera, f.realDt);
      const notice = link !== null && inShared() ? flightNotice(sim, link.stores.link.get(), s.time, f.realDt, s.activeVesselId !== null) : flightNotice(sim, NO_LINK, null, f.realDt);
      const pilot = g.goalDesk?.pilot;
      const stands = (hud.visible && hud.phone.news) || uiRoot;
      if (status.element.parentElement !== stands) stands.prepend(status.element);
      // (On an upright phone the way back to the HUD is where the line would be.)
      const { boxes } = hud.phone;
      status.at(stands === uiRoot && boxes?.form === 'tall' ? boxes.notes.y : null);
      // (PAUSED stays on the line for as long as it lasts: a note would fade while the game stands still.)
      status.update({ paused: g.paused, pilotPhase: pilot?.engaged ? (pilot.pilot?.phase ?? null) : null, hudVisible: hud.visible, link: notice });
    },
    handOver() {
      underMenu = null;
      thumbs.flight(true);
      hud.setVisible(settings.hud);
    },
    leaveFlight() {
      underMenu = null;
      thumbs.flight(false);
      hud.setVisible(false);
    },
    toggleKeyboardCapture() {
      if (input.fullscreen) input.releaseKeyboardCapture();
      else void input.requestKeyboardCapture();
    },
    stop() {
      unsubscribeLock();
      thumbs.stop();
      hud.dispose();
    },
  };
}
