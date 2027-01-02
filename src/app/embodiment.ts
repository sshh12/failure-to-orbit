/**
 * WHERE THE PLAYER IS in the flight and what they do there: the flight's cameras and the hand-over from the menu's, the map
 * that is worked with the pointer, the controls of the place they are at (handPlace.ts: a ship, a wheel, their own feet, a
 * camera: lookingOn.ts), and what helps them fly - the guide and autopilot (assist.ts), the pilots they meet (friends.ts), docking (docking.ts).
 *
 * The HUD draws what these say (hudPart.ts); without this part a flight has no view and nobody at its controls.
 */
import type { ControlProfile } from '@/core/contracts/control';
import type { ButtonAction, ControlInputs } from '@/core/contracts/controls';
import type { CameraState } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { MapUpdateResult } from '@/core/contracts/ui';
import { followedVesselOf, partKey } from '@/core/access/snapshotAccess';
import { buildAudioListener, buildLodObservers, createChaseRig, createCockpitRig, createFollowRig, createMapRig, createPortRig, createStationRig, createViewManager, createWalkRig, looksOn, smoothBlend, vesselComRoot, type AirOfBody, type ChaseRig, type CockpitRig, type ViewFrame, type ViewManager } from '@/camera';
import type { Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createFlightController, NO_AXES, type FlightController, type HandSeat, type PushAxis } from '@/input';
import { FlightLossWatch } from '@/pilot/flightLoss';
import { pageStorage } from '@/shell';
import { atmosphereAt } from '@/sim/bodies/atmosphere';
import type { GuideAutopilotView } from '@/ui';
import { createFlightAssist, type FlightAssist } from './assist';
import { runToRest } from './cameraRest';
import { createDocking, type Docking } from './docking';
import { createFriends, type Friends } from './friends';
import type { GameFrame, GamePart, GameScene } from './gamePart';
import { goalAssist } from './goalDesk';
import type { Seat } from './handPlace';
import { handOverPresented, type StartView } from './handOverView';
import { joinLink } from './joinLink';
import { createLookingOn, FIRST_SPEED, type LookingOn } from './lookingOn';
import { mixAbout } from './poseMath';
import { seatName } from './seat';

/** Frames between two hand-overs of the HUD's panel boxes to the map view (its labels keep clear of them). */
const OBSTACLE_INTERVAL = 10;
/**
 * A frozen start (`?deterministic=1&paused=1`): the rig steps of CAMERA_REST_STEP seconds the camera is given
 * within one frame to come to rest (4000 steps are 67 s of the rigs' time; the chase rig's approach and the
 * couch's sway need a few hundred), and the input it gets meanwhile.
 */
const CAMERA_REST_STEPS = 4000;
const CAMERA_REST_STEP = 1 / 60;
const NEUTRAL_CAMERA_INPUT = { yaw: 0, pitch: 0, zoom: 1 };
const NO_MAP: MapUpdateResult = { consumed: false };
/** Presses that put the lever somewhere: one that is held back puts it back where it was. */
const LEVER_PRESSES: readonly ButtonAction[] = ['throttleFull', 'throttleCut'];
/** A second press of Use this soon after the place changed was still meant for the first one, ms. */
const SETTLED = 250;
/** A second tap on the button for the thing at hand, this soon after one that has changed what it says, does not mean that, ms. */
const HURRIED = 600;
/** What the button is called where a port is to be opened. */
const OPENS = 'Dock';

/** What a press of Use does now: the key, its line on the HUD and the control on the glass all go by this. */
export interface UseNow {
  /** For the HUD's line; null: a card says it, or there is nothing to tell. */
  line: { text: string; blocked: string | null } | null;
  /** Seconds it must be held; 0: a press. */
  hold: number;
  /** Something here is waiting for it. */
  wanted: boolean;
  /** What the button on the glass is called by, where no line says it; null: it is there to use something. */
  says: string | null;
  press(): void;
}

export interface Embodiment extends GamePart {
  readonly controller: FlightController;
  readonly assist: FlightAssist;
  readonly friends: Friends;
  readonly docking: Docking;
  readonly loss: FlightLossWatch;
  readonly views: ViewManager;
  readonly chase: ChaseRig;
  readonly cockpit: CockpitRig;
  readonly map: ReturnType<typeof createMapRig>;
  /** The camera of whoever only looks on. */
  readonly lookingOn: LookingOn;
  /** What the map made of the pointer in this frame. */
  readonly pointed: MapUpdateResult;
  /** Where the hands are; null before the first frame. */
  readonly seat: Seat | null;
  /** What Use does there; null before the first frame. */
  readonly use: UseNow | null;
  /** The docking card's own button. */
  pressCard(): void;
  /** Auto as the place has it; null: there is none. */
  readonly auto: GuideAutopilotView | null;
  /** A pilot of the page has the ship: the autopilot, a goal's, the test's. */
  readonly planned: boolean;
  /** Before the frame's keys are read: the place they are for. */
  take(now: number): HandSeat;
  /** The first view, before the first frame. */
  look(): ViewFrame;
  /** The frame's keys: friends take theirs, then the views' and Use. */
  input(f: GameFrame): void;
  /** Before the simulation moves: the map under the pointer, then what the hands do at their place. */
  steer(f: GameFrame): void;
  /** After it has moved: the flight's camera, unless the menu has the view. */
  view(f: GameFrame): void;
  /** Then what helps the pilot. */
  frame(f: GameFrame): void;
  /**
   * The flight's rigs take the view from the menu's camera over `seconds`, in the cabin or outside; `arrived` when they
   * have it whole.
   */
  handOver(from: CameraState, seconds: number, arrived: () => void, startView: StartView): void;
  /** The flight is left: the menu has the view again. */
  leaveFlight(): void;
  /** The test API's controls: throttle moves the lever, the axes are held like keys. */
  setTestControls(partial: Partial<ControlInputs>): void;
  /** The camera at a frozen start: whether the page is frozen, whether the camera stood still at the end of the last frame, and the rig steps that took. */
  rest(): { frozen: boolean; atRest: boolean; steps: number };
}

export function createEmbodiment(g: GameScene): Embodiment {
  const { canvas, defs, settings } = g.deps;
  const { input, link, sim, home, footing: terrain } = g;
  const names = g.hud?.names ?? input.names;
  const commands = (): GameScene['sim']['commands'] => sim.commands;
  const inShared = (): boolean => sim.active !== home;
  const pilotFlies = (): boolean => g.goalDesk?.pilot.engaged ?? false;

  const loss = new FlightLossWatch(defs);
  const controller = createFlightController({ notify: (m) => g.notify(m) });
  const assist = createFlightAssist({ defs, session: sim, names, storage: pageStorage(), notify: g.notify, damage: () => loss.damage, setThrottle: (v) => controller.setThrottle(v), stores: () => sim.active.stores, goals: goalAssist(g) });
  const friends = createFriends({
    defs,
    net: link,
    crews: g.deps.menu?.entry.crews ?? null,
    shared: () => link !== null && inShared(),
    me: () => link?.identity?.callsign() ?? null,
    commands,
    names,
    storage: pageStorage(),
    notify: g.notify,
    inviteLink: (name) => joinLink(location, name),
    copy: (text) => navigator.clipboard.writeText(text),
  });
  const axisKeys = (...axes: [PushAxis, 1 | -1][]): string => axes.map(([a, sign]) => names.axis(a, sign) ?? '').join(' ');
  /** The view the player looked from before the docking port's. */
  let lookedFrom = settings.view;
  const docking = createDocking({
    defs,
    me: () => (inShared() ? (link?.identity.callsign() ?? null) : null),
    commands,
    notify: g.notify,
    look(alongPort) {
      if (alongPort && views.mode !== 'docking') lookedFrom = views.mode;
      if (alongPort || views.mode === 'docking') views.setMode(alongPort ? 'docking' : lookedFrom, g.snapshot());
    },
    // (Asked each time: the words change with what is in the pilot's hands.)
    keys: {
      get dock() {
        return names.key('ui:use');
      },
      get sas() {
        return names.key('toggleSas');
      },
      get slide() {
        return axisKeys(['translateX', -1], ['translateX', 1], ['translateZ', 1], ['translateZ', -1]);
      },
      get along() {
        return axisKeys(['translateY', 1], ['translateY', -1]);
      },
      get roll() {
        return axisKeys(['roll', -1], ['roll', 1]);
      },
    },
  });

  // The chase rig frames its subject in the rectangle the HUD's panels leave clear: the whole picture while it is hidden.
  const chase = createChaseRig({ defs, terrain, freeArea: () => g.hud?.hud.freeArea() ?? null });
  const cockpit = createCockpitRig({ defs });
  const map = createMapRig({ defs, aspect: () => canvas.clientWidth / Math.max(1, canvas.clientHeight) });
  const air: AirOfBody = (body, height) => atmosphereAt(body, height).pressure;
  const lookingOn = createLookingOn({ defs, ...(terrain ? { terrain } : {}), look: (view) => link?.session?.look(view), notify: g.notify });
  const views = createViewManager([chase, cockpit, createPortRig({ defs }), createStationRig({ defs }), createWalkRig({ defs }), createFollowRig({ defs }), ...lookingOn.rigs, map], { defs, terrain, air, initialMode: settings.view });
  /** What the pointer did in the map in this frame. */
  let pointed = NO_MAP;
  let wasTaken = false;

  let seat: Seat | null = null;
  /** When the hands came to it, ms. */
  let seatedAt = -Infinity;
  /** The place the hands' values are of: behind the menu they stay those of the one it was opened at. */
  let handsOf = 0;
  /** The lever as the last frame left it: one that stands elsewhere was moved by somebody else, and the hands go on from there. */
  let left = NaN;
  /** (The climb to orbit is for ships alone: a wheel, a helm or a yoke has the goals, and nothing else that would fly.) */
  const auto = (): GuideAutopilotView | null => (seat?.kind === 'station' ? (g.goalDesk?.goals?.button ?? null) : assist.autopilot);
  const planned = (): boolean => (auto()?.on ?? false) || pilotFlies();

  /** When the frame began, ms. */
  let clock = 0;
  /** What a tap on the button for the thing at hand, wherever that button is, was for last. */
  let tapped = { what: '', at: -Infinity };
  const isMeant = (what: string): boolean => {
    if (what !== tapped.what && clock - tapped.at < HURRIED) return false;
    tapped = { what, at: clock };
    return true;
  };

  /** Use: what a card asks for, else what the place offers (sit, get up, open, take), else the next couch of a cabin one looks out of. */
  const useAt = ({ kind }: Seat, s: SimSnapshot): UseNow => {
    const flies = kind === 'craft';
    const silent = (press: () => void, wanted = true, says: string | null = null): UseNow => ({ line: null, hold: 0, wanted, says, press });
    const port = flies ? g.goalDesk?.goals?.port : null;
    if (port) return silent(() => controller.report('Opening the port', sim.commands.armPort?.(partKey(port.craft, port.part), true) ?? { ok: false }), true, OPENS);
    const action = flies ? docking.card?.action : null;
    if (action) return silent(() => docking.press(), true, action.label);
    const offer = s.viewer?.offers[0];
    if (offer) {
      const { say, label, blocked, hold, key, verb, item } = offer;
      return { line: { text: `${say} ${label}`.trim(), blocked }, hold, wanted: true, says: verb === 'work' ? label : say, press: () => (blocked ? g.notify(blocked, 'caution') : controller.report(say, sim.act('use', { kind: 'use', key, verb, item }))) };
    }
    if (flies && views.mode === 'cockpit')
      return silent(() => {
        const couch = cockpit.cycleSeat();
        const vessel = s.vessels.find((v) => v.id === s.activeVesselId);
        if (couch !== null && vessel) g.notify(`Seat: ${seatName(defs, vessel, couch)}`, 'info');
      }, false);
    return silent(() => (flies ? docking.press() : kind !== 'none' && g.notify('There is nothing to use here.', 'info')), false);
  };

  /** What the hands said last anywhere but at a ship's controls, and the place they were at then. */
  let said: { of: number; profile: ControlProfile; values: number[] } | null = null;
  /** They were at a ship's controls last. */
  let flew = false;
  /** What the hands do anywhere but at a ship's controls. */
  const work = ({ place }: Seat, { hands: h }: GameFrame['input']): void => {
    const { profile, number } = place;
    if (profile && handsOf === number) {
      // (A look is a running total from wherever the hands began to count: at each place they begin anew.)
      if (said?.of !== number) sim.setHands(null);
      said = { of: number, profile, values: [...h.values] };
      sim.setHands({ profile: g.places.numberOf(profile), values: said.values });
    } else if (said && seat?.kind === 'none') {
      // (What was said last holds until something else is: whoever opens the map with a key down would walk on by themselves.)
      said = { ...said, of: number, values: said.values.map((x, i) => (said!.profile.channels[i]!.rest === 'spring' ? 0 : x)) };
      sim.setHands({ profile: g.places.numberOf(said.profile), values: said.values });
    } else sim.setHands(null);
    for (const { action, arg } of h.acts) {
      if (action === 'use') continue;
      const name = place.scheme.modes.flatMap((m) => m.acts).find((a) => a.act === action)?.label ?? action;
      if (arg === null) g.notify(`${name} is not there yet.`, 'info');
      else controller.report(name, sim.act(action, arg));
    }
  };

  /** Axes held through the test API; undefined = the keyboard's value. */
  const testAxes: Partial<Pick<ControlInputs, 'pitch' | 'yaw' | 'roll' | 'translate'>> = {};

  /**
   * The hand-over from the menu's camera to the flight's rigs: the pose the menu ended on, held about the craft
   * (ROOT moves with the body's spin, the craft with the body), blended into the rigs' camera in log distance.
   * `from`: the menu's camera, whose kind and exposure are presented into a cabin until the eye is at its seat.
   */
  let hand: { offset: Vec3; q: Quat; from: CameraState; t: number; seconds: number; arrived: () => void } | null = null;

  /** One frame of the hand-over. */
  const handedOver = (h: NonNullable<typeof hand>, v: ViewFrame, realDt: number): ViewFrame => {
    const s = g.snapshot();
    const vessel = followedVesselOf(s);
    h.t = Math.min(1, h.t + Math.max(0, realDt) / h.seconds);
    if (!vessel || h.t >= 1) {
      hand = null;
      h.arrived();
      return v;
    }
    const pivot = vesselComRoot(vessel);
    const k = smoothBlend(h.t);
    const pose = mixAbout(pivot, { positionRoot: v3.add(pivot, h.offset), qViewToRoot: h.q }, v.camera, k);
    // The lens shift is blended with the pose: the chase rig puts its view axis at the centre of the HUD's free area, the
    // transit's at the menu's.
    const a = h.from.lensShift ?? [0, 0];
    const b = v.camera.lensShift ?? [0, 0];
    const shift: [number, number] = [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
    const { lensShift: _rigShift, ...presented } = handOverPresented(h.from, v.camera, k);
    const camera: CameraState = { ...presented, positionRoot: pose.positionRoot, qViewToRoot: pose.qViewToRoot, ...(shift[0] !== 0 || shift[1] !== 0 ? { lensShift: shift } : {}) };
    return { camera, target: v.target, observers: buildLodObservers(defs, s, camera, terrain), listener: buildAudioListener(defs, s, camera, air) };
  };

  /**
   * The frozen start for reference captures (both switches, and nobody has unfrozen the page since): the camera is run to
   * its rest within every frame, so it stands in its final pose from the first one on. `atRest` false: CAMERA_REST_STEPS
   * did not get it there, and the page is busy.
   */
  const frozen = (): boolean => settings.deterministic && settings.paused && g.deterministic && g.paused;
  let atRest = true;
  let restSteps = 0;
  const cameraKey = (v: ViewFrame): string => {
    const c = v.camera;
    const p = c.positionRoot;
    const q = c.qViewToRoot;
    return [c.mode, c.kind, p.x, p.y, p.z, q.x, q.y, q.z, q.w, c.fovY, c.exposureCompensation, c.minEv100, c.fillLight, views.blending].join('|');
  };

  return {
    controller,
    assist,
    friends,
    docking,
    loss,
    views,
    chase,
    cockpit,
    map,
    lookingOn,
    get pointed() {
      return pointed;
    },
    get seat() {
      return seat;
    },
    get use() {
      return seat && useAt(seat, g.snapshot());
    },
    pressCard() {
      const action = docking.card?.action;
      if (action && isMeant(action.label)) docking.press();
    },
    get auto() {
      return auto();
    },
    get planned() {
      return planned();
    },
    look() {
      const s = g.snapshot();
      controller.setThrottle(s.appliedControls.throttle);
      return views.update(s, NEUTRAL_CAMERA_INPUT, 0);
    },
    take(now) {
      clock = now;
      const s = g.snapshot();
      const afoot = s.viewer?.person != null && s.viewer.station === null;
      // (On foot the mouse turns the body: who has the map before them stands still and works that.)
      const idle = g.paused || (afoot ? g.view?.camera.kind === 'map' : loss.loss !== null);
      const plan = planned();
      const next = g.places.at(s, { lever: controller.throttle, planned: plan, idle });
      if (next.place.number !== seat?.place.number) seatedAt = now;
      const { hold } = useAt(next, s);
      seat = hold > 0 ? { ...next, place: { ...next.place, holds: { use: hold } } } : next;
      if (seat.kind === 'craft' && !plan && controller.throttle !== left) input.hands.set('throttle', controller.throttle);
      left = controller.throttle;
      return { place: seat.place, person: seat.person, pointerTaken: pointed.consumed };
    },
    input(f) {
      const s = g.snapshot();
      if (seat?.kind === 'watcher') {
        const { hands: h } = f.input;
        if (h.mode !== '' && handsOf !== seat.place.number) input.hands.set('view.speed', FIRST_SPEED);
        lookingOn.hands(f.inMenu ? { view: {}, page: [] } : h, g.view?.camera ?? null, s, views);
        // (Next is the camera's own.)
        f.input = { ...f.input, pressed: new Set([...f.input.pressed].filter((a) => a !== 'cycleTarget')) };
      }
      if (!f.inMenu) f.input = friends.input(f.input, s, f.now / 1000);
      const { ui, hands: h } = f.input;
      if (h.mode !== '') handsOf = seat?.place.number ?? 0;
      if (f.inMenu) return;
      if (ui.has('ui:resetCamera')) {
        if (views.mode === 'chase') chase.resetView();
        else if (views.mode === 'map') map.resetView();
      }
      // (A second press that comes as the place changes was still meant for the last one.)
      if (ui.has('ui:use') && seat && f.now - seatedAt >= SETTLED) {
        const use = useAt(seat, s);
        if (h.device !== 'touch' || isMeant(use.says ?? use.line?.text ?? '')) use.press();
      }
      if (seat?.kind !== 'station' && seat?.kind !== 'body' && h.device !== 'keys' && h.page.includes('mode.next') && h.mode === seat?.place.scheme.modes[0]?.id && !s.readouts.rcsEnabled) {
        // (Sliding is the thrusters' work.)
        f.input = { ...f.input, pressed: new Set<ButtonAction>([...f.input.pressed, 'toggleRcs']) };
      }
    },
    steer(f) {
      const s = g.snapshot();
      const keys = f.input;
      const features = g.picture?.features;
      // The map sees the pointer against the frame that is on screen.
      const camera = g.view?.camera;
      const onMap = !f.inMenu && camera?.kind === 'map';
      features?.map.setActive(onMap);
      pointed = onMap && features ? features.map.update(s, camera, sim.commands, keys.pointer, [canvas.clientWidth, canvas.clientHeight]) : NO_MAP;
      if (onMap && g.frames % OBSTACLE_INTERVAL === 0) {
        features?.map.setObstacles(g.hud?.obstacles() ?? []);
        features?.map.setCompany(new Set((sim.active.stores?.crews?.get()?.mine ?? []).flatMap((c) => [c.id, ...Object.keys(c.members)])));
      }
      g.timings.mark('map');
      // The hands (and the test API's held axes) unless the scripted pilot flies; nothing while paused.
      if (camera && !g.paused && !f.held && !pilotFlies() && !f.inMenu) {
        if (seat && seat.kind !== 'craft') {
          // (The clock is everybody's.)
          const letGo = controller.update({ pressed: keys.pressed, axes: NO_AXES, lever: null }, s, sim.commands);
          flew &&= seat.kind === 'none';
          if (flew && !planned()) sim.setControls(letGo);
          work(seat, keys);
          if (keys.ui.has('ui:autopilot') && (seat.kind === 'station' || seat.kind === 'body')) {
            if (auto() === null) g.notify(seat.kind === 'station' && g.goalDesk?.coming ? 'Auto is still loading. Try again in a moment.' : 'There is no autopilot for this yet.', 'info');
            else g.goalDesk?.goals?.press(true);
          }
        } else {
          const plan = planned();
          const asked = assist.input(keys, s);
          const heldBack = LEVER_PRESSES.some((a) => keys.pressed.has(a) && !asked.pressed.has(a));
          // (A lever that a pilot of the page moves is the hands' only once they have taken it.)
          const ctl = controller.update(heldBack || (plan && !keys.grabs) ? { ...asked, lever: null } : asked, s, sim.commands);
          if (heldBack) input.hands.set('throttle', controller.throttle);
          const controls = {
            ...ctl,
            pitch: testAxes.pitch ?? ctl.pitch,
            yaw: testAxes.yaw ?? ctl.yaw,
            roll: testAxes.roll ?? ctl.roll,
            translate: testAxes.translate ?? ctl.translate,
          };
          sim.setHands(null);
          said = null;
          flew = true;
          left = controller.throttle;
          if (!assist.takes(controls)) sim.setControls(g.goalDesk?.hands(controls) ?? controls);
        }
      }
      for (const a of keys.pressed) if (a.startsWith('mfdCycle:')) features?.cockpitControls.cyclePage(Number(a.slice('mfdCycle:'.length)));
    },
    view(f) {
      if (!f.menuCamera) {
        const s = g.snapshot();
        if (seat && seat.kind !== 'none') views.offer(seat.place.scheme.views.map((v) => v.rig), s);
        // (The hands hear with the next frame that the map has the pointer: what began on a handle of it turns no view.)
        const { yaw, pitch, zoom } = pointed.consumed && !wasTaken ? NEUTRAL_CAMERA_INPUT : f.input.hands.look;
        const { bodyId, vesselId } = pointed.focus ?? {};
        if (seat?.kind === 'watcher' && (vesselId || bodyId)) {
          const vessel = vesselId ? s.vessels.find((v) => v.id === vesselId) : undefined;
          // (Of one that is far off only its name on the map is known, which is that of the craft it began as.)
          lookingOn.choose(vesselId ? { kind: 'craft', craft: vessel?.crafts[0]?.id ?? vesselId } : { kind: 'body', body: bodyId! }, vessel?.name ?? 'That ship', s, views);
        }
        g.view = views.update(s, { yaw, pitch, zoom, ...(bodyId ? { focusBodyId: bodyId } : {}), ...(vesselId ? { focusVesselId: vesselId } : {}) }, f.realDt, f.input.pressed);
        if (seat?.kind === 'watcher') lookingOn.tell(s, views, f.realDt);
        if (hand) g.view = handedOver(hand, g.view, f.realDt);
      }
      wasTaken = pointed.consumed;
      atRest = true;
      restSteps = 0;
      if (g.view && frozen()) {
        // The simulation stands; what still moves the camera is the rigs' own motion. It is run to its end here.
        const rest = runToRest(g.view, () => views.update(g.snapshot(), NEUTRAL_CAMERA_INPUT, CAMERA_REST_STEP), cameraKey, CAMERA_REST_STEPS);
        g.view = rest.value;
        atRest = rest.atRest;
        restSteps = rest.steps;
      }
    },
    frame(f) {
      const s = g.snapshot();
      if (s.readouts.leverClosed) controller.setThrottle(0);
      // (The guide and the climb to orbit are for ships: there is none for a wheel, or for two feet.)
      assist.update(s, f.realDt, !f.inMenu && !pilotFlies() && (seat === null || seat.kind === 'craft' || seat.kind === 'none'));
      friends.update(s, f.now / 1000, !f.inMenu);
      if (!f.menuCamera) docking.update(s, f.now / 1000);
    },
    handOver(from, seconds, arrived, startView) {
      const s = g.snapshot();
      if (looksOn(s)) {
        const { watches, name } = g.seat ?? {};
        views.offer(defs.schemes!['observer']!.views.map((x) => x.rig), s);
        lookingOn.begin(from, watches ?? null, name ?? '', s, views);
        arrived();
        return;
      }
      // Where the view goes is the vessel it follows: the seat's craft from the frame the seat is taken.
      const v = followedVesselOf(s);
      views.offer(g.places.craft.views.map((x) => x.rig), s);
      // In the cabin when the craft has one (the view manager refuses the switch for a craft without), else from outside.
      if (!(startView === 'cockpit' && views.setMode('cockpit', s))) views.setMode('chase', s);
      chase.resetView();
      // The lever is where the ship has it: closed on a pad, open in a climb taken up again.
      controller.setThrottle(s.appliedControls.throttle);
      hand = v && seconds > 0 ? { offset: v3.sub(from.positionRoot, vesselComRoot(v)), q: from.qViewToRoot, from, t: 0, seconds, arrived } : null;
      if (!hand) arrived();
    },
    leaveFlight() {
      hand = null;
    },
    setTestControls(partial) {
      if (partial.throttle !== undefined) controller.setThrottle(Math.min(1, Math.max(0, partial.throttle)));
      if (partial.pitch !== undefined) testAxes.pitch = partial.pitch;
      if (partial.yaw !== undefined) testAxes.yaw = partial.yaw;
      if (partial.roll !== undefined) testAxes.roll = partial.roll;
      if (partial.translate !== undefined) testAxes.translate = { ...partial.translate };
    },
    rest: () => ({ frozen: frozen(), atRest, steps: restSteps }),
  };
}
