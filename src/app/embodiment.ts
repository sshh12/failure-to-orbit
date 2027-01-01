/**
 * WHERE THE PLAYER IS in the flight and what they do there: the flight's cameras and the hand-over from the menu's, the map
 * that is worked with the pointer, the controls of the ship they have the seat of, and what helps them fly it - the guide
 * and autopilot (assist.ts), the pilots they meet (friends.ts), docking (docking.ts).
 *
 * The HUD draws what these say (hudPart.ts); without this part a flight has no view and nobody at its controls.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import type { CameraState } from '@/core/contracts/render';
import type { MapUpdateResult } from '@/core/contracts/ui';
import { followedVesselOf } from '@/core/access/snapshotAccess';
import { buildAudioListener, buildLodObservers, createCameraInputMapper, createChaseRig, createCockpitRig, createMapRig, createPortRig, createViewManager, smoothBlend, vesselComRoot, type AirOfBody, type ChaseRig, type CockpitRig, type ViewFrame, type ViewManager } from '@/camera';
import type { Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createFlightController, type FlightController } from '@/input';
import { FlightLossWatch } from '@/pilot/flightLoss';
import { pageStorage } from '@/shell';
import { atmosphereAt } from '@/sim/bodies/atmosphere';
import { axisKeyOf, createFlightAssist, keyOf, type FlightAssist } from './assist';
import { runToRest } from './cameraRest';
import { createDocking, type Docking } from './docking';
import { createFriends, type Friends } from './friends';
import type { GameFrame, GamePart, GameScene } from './gamePart';
import { goalAssist } from './goalDesk';
import { handOverPresented, type StartView } from './handOverView';
import { joinLink } from './joinLink';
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
  /** What the map made of the pointer in this frame. */
  readonly pointed: MapUpdateResult;
  /** The first view, before the first frame. */
  look(): ViewFrame;
  /** The frame's keys: friends take theirs, then the views' and the port's. */
  input(f: GameFrame): void;
  /** Before the simulation moves: the map under the pointer, then the ship's controls. */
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
  const { input, link, sim, home, terrain } = g;
  const bindings = g.hud?.bindings ?? input.bindings;
  const commands = (): GameScene['sim']['commands'] => sim.commands;
  const inShared = (): boolean => sim.active !== home;
  const pilotFlies = (): boolean => g.goalDesk?.pilot.engaged ?? false;

  const loss = new FlightLossWatch();
  const controller = createFlightController({ notify: (m) => g.notify(m) });
  const assist = createFlightAssist({ defs, session: sim, bindings, storage: pageStorage(), notify: g.notify, damage: () => loss.damage, setThrottle: (v) => controller.setThrottle(v), stores: () => sim.active.stores, goals: goalAssist(g) });
  const friends = createFriends({
    defs,
    net: link,
    crews: g.deps.menu?.entry.crews ?? null,
    shared: () => link !== null && inShared(),
    me: () => link?.identity?.callsign() ?? null,
    commands,
    bindings,
    storage: pageStorage(),
    notify: g.notify,
    inviteLink: (name) => joinLink(location, name),
    copy: (text) => navigator.clipboard.writeText(text),
  });
  const axisKeys = (...axes: [Parameters<typeof axisKeyOf>[1], 1 | -1][]): string => axes.map(([a, sign]) => axisKeyOf(bindings, a, sign) ?? '').join(' ');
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
        return keyOf(bindings, 'ui:dock');
      },
      get sas() {
        return keyOf(bindings, 'toggleSas');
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
  const views = createViewManager([chase, cockpit, createPortRig({ defs }), map], { defs, terrain, air, initialMode: settings.view });
  const mapper = createCameraInputMapper();
  /** What the pointer did in the map in this frame. */
  let pointed = NO_MAP;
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
    get pointed() {
      return pointed;
    },
    look: () => views.update(g.snapshot(), NEUTRAL_CAMERA_INPUT, 0),
    input(f) {
      const s = g.snapshot();
      if (!f.inMenu) f.input = friends.input(f.input, s, f.now / 1000);
      const { ui } = f.input;
      if (ui.has('ui:resetCamera')) {
        if (views.mode === 'chase') chase.resetView();
        else if (views.mode === 'map') map.resetView();
      }
      if (ui.has('ui:nextSeat') && views.mode === 'cockpit') {
        const seat = cockpit.cycleSeat();
        const vessel = s.vessels.find((v) => v.id === s.activeVesselId);
        if (seat !== null && vessel) g.notify(`Seat: ${seatName(defs, vessel, seat)}`, 'info');
      }
      if (ui.has('ui:dock') && !f.inMenu) docking.press();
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
      // The keyboard (and the test API's held axes) unless the scripted pilot flies; nothing while paused.
      if (camera && !g.paused && !f.held && !pilotFlies() && !f.inMenu) {
        const ctl = controller.update(assist.input(keys, s), s, sim.commands, f.realDt, { view: camera.kind, pointerCaptured: pointed.consumed });
        const controls = {
          ...ctl,
          pitch: testAxes.pitch ?? ctl.pitch,
          yaw: testAxes.yaw ?? ctl.yaw,
          roll: testAxes.roll ?? ctl.roll,
          translate: testAxes.translate ?? ctl.translate,
        };
        if (!assist.takes(controls)) sim.setControls(g.goalDesk?.hands(controls) ?? controls);
      }
      for (const a of keys.pressed) if (a.startsWith('mfdCycle:')) features?.cockpitControls.cyclePage(Number(a.slice('mfdCycle:'.length)));
    },
    view(f) {
      if (!f.menuCamera) {
        g.view = views.update(g.snapshot(), mapper.map(f.input, f.realDt, { pointerConsumed: pointed.consumed, ...(pointed.focus ? { focus: pointed.focus } : {}) }), f.realDt, f.input.pressed);
        if (hand) g.view = handedOver(hand, g.view, f.realDt);
      }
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
      // A planned burn that cut itself leaves the lever in the pilot's hand where it stood: it goes down with the engine, so that the next pull opens it.
      if (s.appliedControls.throttle === 0 && s.events.some((e) => e.type === 'nodeCompleted' && e.vesselId === s.activeVesselId)) controller.setThrottle(0);
      assist.update(s, f.realDt, !f.inMenu && !pilotFlies());
      friends.update(s, f.now / 1000, !f.inMenu);
      if (!f.menuCamera) docking.update(s, f.now / 1000);
    },
    handOver(from, seconds, arrived, startView) {
      const s = g.snapshot();
      // Where the view goes is the vessel it follows: the seat's craft from the frame the seat is taken.
      const v = followedVesselOf(s);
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
