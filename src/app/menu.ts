/**
 * The menu's host in the app: the shell's state machine and DOM
 * over the live scene, and everything the shell asks of its host outside the DOM: the camera of every screen
 * (the planet from the menu orbit, a craft on the turntable, a site from above, one pad from its hold), the
 * glides between them, the transit to a pad with its gates and its exposure, the rise back, a resume, the input
 * context and the keyboard capture.
 *
 * TWO UNIVERSES. The shell's `lobby` is the shared universe (universeLink.ts), its `practice` the page's own
 * session, which also is the menu's scene. The shell owns the launch request (its `SpawnFlow` calls
 * `universe.spawn`); this host attaches on a resume, detaches on a leave, and asks the game to show the session the
 * seat is in (`takeSeat`) and the scene again (`leaveSeat`).
 *
 * THE CAMERA. While the menu or the transit has the view, `frame()` returns the camera of the frame; in flight
 * it returns null and the flight's rigs (the view manager) have it. The hand-over gives the game the camera the
 * transit ended on, and the game blends from it into the chase rig about the craft (game.ts `hand`).
 *
 * THE OPENING MOVE (the boot's last step): the view first stands on the bearing a dive to the home pad begins
 * with, until the scene there is resident (`viewSettled`), then comes round to the menu's framing. Without it
 * the first dive showed an unloaded quarter of the globe in one frame of 460 to 625 ms (shell-menu, 0c (e)).
 */
import { presentableVehicles } from '@/core/access/presentable';
import type { DefLibrary, LaunchSiteDef, VehicleDef } from '@/core/contracts/defs';
import type { PadClass, UniverseRules } from '@/core/contracts/net';
import type { CameraState } from '@/core/contracts/render';
import type { SpawnRequest } from '@/core/contracts/session';
import type { BodySnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { VehicleCapabilities } from '@/core/contracts/vehicle';
import { homeBodyId } from '@/core/defs/home';
import { padLocationOf, padOf, padsOf } from '@/core/defs/sites';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import {
  belowHoldExposure,
  fixedToRoot,
  holdPointFixed,
  holdProgress,
  lookAt,
  MENU_EXPOSURE,
  MENU_ORBIT,
  menuExposureHint,
  menuEye,
  menuFraming,
  padFrameFixed,
  padSunlitEv,
  rootToFixed,
  TRANSIT_S,
  TRANSIT_TURN_IN_S,
  transitExposure,
  transitMayWait,
  transitPace,
  transitPathLength,
  transitPose,
  transitSample,
  transitTurnIn,
  turntableDrifts,
  type ExposureAsk,
  type EyePose,
  type TransitPlan,
} from '@/camera';
import { DEFAULT_BINDINGS, DEFERRED_ACTIONS, keyHelpEntries, keyLabel, MENU_BINDINGS, TRANSIT_BINDINGS, type InputSystem } from '@/input';
import { UI_SCRIM_BYTES } from '@/core/contracts/render';
import { writeScrimRects, type CoreRenderer } from '@/render/core';
import { presentationVessel } from '@/session';
import { createShell, grantedRequest, offeredVehicles, recommendedPad, sitesIn, type BootProgress, type FlightEnd, type HeroShown, type HeroSubject, type IdentityHost, type ScrimRect, type SettingsHost, type ShellDeps, type Shell, type ShellSession } from '@/shell';
import { deltaVToOrbit } from '@/sim/nav/reach';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { DIAMETER_TOLERANCE, LIMIT_TOLERANCE } from '@/sim/vessel/validate';
import { formatApsis, formatDeltaV, formatDuration, formatMass, formatNumber } from '@/ui/format';
import type { ComeBack, FlightBefore } from './comeBack';
import { startViewOf, type StartView } from './handOverView';
import { mixAbout, smoother } from './poseMath';
import { leaveSeat, seatToLeave } from './seatLeaving';
import { isMissionScenario } from './settings';

const DEG = Math.PI / 180;
/** Seconds the stage pieces of the turntable's craft take to draw apart or to close (the Hangar's stage view). */
const EXPLODE_S = 0.8;
/** The vertical field of view of the menu's camera: the chase rig's, so the hand-over has no zoom. */
export const MENU_FOV_Y = 55 * DEG;
/** Seconds a glide between two screens' heroes takes, and the rise back from a flight. */
const GLIDE_S = 1.8;
/** The hold of the transit and the briefing's view of the pad: this high, this far out (below a fair-weather cloud base, the pad in view). */
const HOLD_ALTITUDE = 600;
const HOLD_RADIUS = 1900;
/** The same by night: closer, so the floodlit apron and stack fill the free area as the pad's ground does by day. */
const NIGHT_HOLD_ALTITUDE = 135;
const NIGHT_HOLD_RADIUS = 340;
/** Bearing of the last approach, east and north (from the south-south-west). */
const APPROACH = { e: -0.36, n: -0.93 };
/** Seconds the opening move takes to come round from the home pad's bearing to the menu's framing. */
const OPENING_S = 1.6;
/** The exposure counts as arrived at what a screen wants within this much, EV. */
const ARRIVED_EV = 0.15;
/** A site from above: its pads span this share of the free area's smaller side. */
const SITE_SPAN = 0.2;
/** The stack height the briefing's view of a pad and the opening move are planned for, m (no craft is chosen yet there). */
const BRIEFING_STACK_HEIGHT = 40;
/** Seconds the view takes from the menu to a ship that is resumed (a log-distance arc to wherever it is). */
export const RESUME_BLEND_S = 3;
/** How long a flight the page was loaded anew under is looked for among the player's ships, s. */
const SHIP_SOUGHT_S = 20;
/** How far around a pad its ground must be in before the camera comes down to it, m. */
const GROUND_AROUND = 1000;
/** Seconds the view takes from the transit's last pose into the chase rig's. */
export const HAND_OVER_BLEND_S = 1.2;

interface Hero {
  subject: HeroSubject;
  siteId: string | null;
  padId: string | null;
  vehicleId: string | null;
  quiet: boolean;
  free: { x0: number; y0: number; x1: number; y1: number };
}

/** The transit under way, and what a test reads of it: per frame the camera's step (m, body-fixed), its bound from the path, the frame time. */
interface TransitRun {
  plan: TransitPlan;
  site: LaunchSiteDef;
  request: SpawnRequest;
  u: number;
  speed: number;
  holdAngle: number;
  acknowledged: boolean;
  vesselId: string | null;
  steps: number[];
  bounds: number[];
  frameMs: number[];
  last: { u: number; angle: number; fixed: Vec3 } | null;
  holding: boolean;
  /** True once the path is at or below the hold: the pad's exposure is the meter's reading from then on. */
  metering: boolean;
  lens0: [number, number];
  night: boolean;
  startAltitude: number;
  belowEv: number;
  pace: number;
  /** Where the camera looked when the flight began (view to ROOT), and the seconds since: the view turns onto the path from it. */
  q0: Quat;
  elapsed: number;
  /** Where the player sits when the flight begins: the choice the shell's intent carried (handOverView.ts). */
  startView: StartView;
  /** The player has asked for the autopilot on the way. */
  autopilot: boolean;
  /** The ground of the pad and around it: waited for at the hold, seen drawn as fine as the view wants it, or given up (its last tiles come in under the flight). */
  ground: 'awaited' | 'in' | 'late';
}

export interface MenuDeps {
  canvas: HTMLCanvasElement;
  uiRoot: HTMLElement;
  defs: DefLibrary;
  /** The shared universe: its stores and its commands, whether or not a server answers. */
  lobby: ShellSession;
  /** The page's own universe, or what stands for it until its session is made (pendingSession.ts: the title is on the page before the height authority). */
  practice: ShellSession;
  /** Who the player is in the shared universe; null on a page without one. */
  identity: IdentityHost | null;
  /** The friend's link the page was opened with, and the player's own to send. Absent on a page without a shared universe. */
  friends?: ShellDeps['friends'];
  /** Take the account back from the tab or device that flies it. */
  takeBack(): void;
  /** The flight this page was loaded anew under: taken up again as soon as the server lists the ship. */
  comeBack: ComeBack;
  /** The player has the seat of this craft of the shared universe: the game shows its session as soon as the craft is there. */
  takeSeat(vesselId: string, name: string): void;
  /** True once the picture is that session's, with the pilot in this craft. */
  seated(vesselId: string): boolean;
  /** The camera is back at the menu: the page's own scene is shown again. */
  leaveSeat(): void;
  /** The height authority, once it exists (null before: a pad's height is then the site file's, or 0). */
  terrain(): TerrainProvider | null;
  /**
   * The renderer, once it exists: the shell is made BEFORE it, so that the title's wordmark and status line stand
   * while the scene is built and the player may already choose. UNTIL THE FIRST `frame` this host asks nothing of the
   * scene: only the stores, `takeSeat`, `leaveSeat` and `focusMoved` are used before it, and a launch chosen by then
   * begins its flight down with that frame.
   */
  renderer(): CoreRenderer | null;
  input: InputSystem;
  /** The boot's progress as the title's status line reports it. */
  boot(): BootProgress;
  settings: SettingsHost;
  /** The cards' pictures, `id -> URL` (public/assets/ui/cards). */
  cards: Readonly<Record<string, string>>;
  reportError(message: string): void;
  /** The gates of the transit that are the scene's: the simulation has the ground under the craft; the craft's models can be drawn; the near sea can (else the far one stands in). */
  gates(): { ground: boolean; models: boolean; sea: boolean };
  /**
   * A transit's camera flight begins, to a pad of a site on `bodyId`: what its arrival will show is asked for now,
   * ahead of the camera (the destination's material set, the pad's structures and maps, the craft's).
   */
  transitBegins?(request: SpawnRequest, bodyId: string): void;
  /**
   * THE SHELL'S FOCUS MOVED (every `frame` intent: the craft, the site and the pad its screen is about - the craft
   * "Choose a craft" opens on or the player moves to, the pad "Choose a pad" recommends or the player picks): their
   * data is asked for now, so that a launch of them finds it on its way (the lead's word of 2026-12-08: the ask at
   * the key aimed at the home pad lc-1 while the list opens on the beginner's craft, whose pad is another).
   */
  focusMoved?(vehicleId: string | null, siteId: string | null, padId: string | null): void;
  /**
   * HOW FAR THE STAGE'S DATA HAS COME, as the scene says after its last frame (what
   * `heroShown` reports): the vessels of the frame not drawn yet and their parts on the way (the vessel feature:
   * a craft is drawn whole or not at all), the pads' structures being built (the site feature), and the height
   * authority's reads asked and answered (the ground under a craft, a site, a pad).
   */
  stageArrival(): { vesselsWaiting: number; partsBuilding: number; siteBuilding: number; heightsAsked: number; heightsAnswered: number; mapsUnseen: number; seaIn: boolean };
  /**
   * THE GROUND OF THE CAMERA'S VIEW of `bodyId`, as the terrain's selection for the last frame's camera has it (the
   * turntable's arrival under cover: builder 7): the tiles it wants and those of them that are resident; for each of
   * the body-fixed directions `at`, whether the ground there is drawn as fine as the view wants it there; and the
   * detail scales of the body's material set the camera can show and those shown.
   */
  viewGround(bodyId: string, at: readonly Vec3[]): { wanted: number; resident: number; settled: boolean[]; scalesShown: number; scalesNeeded: number };
  /** The stage's cross-fade's counts (stageFade.ts), for the test hooks; null where the page has none. */
  fadeStats?(): { kept: number; fades: number; fading: boolean } | null;
  /** The camera the flight's rigs presented last (a leave rises from it); null before the first flight. */
  flightCamera(): CameraState | null;
  /**
   * The flight's rigs take the view from `from` over `seconds`; `arrived` when they have it whole. `missionId`:
   * the scenario whose objectives the launch carried (`SpawnRequest.mission`), null for a craft without one and
   * for a resume. `startView`: the view the flight begins in (B29: the briefing's choice, carried by the shell's
   * `transit` intent; a resume and an intent without it begin in the chase view); the cabin only where the seated
   * craft has one.
   */
  handOver(from: CameraState, seconds: number, arrived: () => void, missionId: string | null, startView: StartView): void;
  /** The autopilot takes the ship as soon as the player has it. */
  autopilotFromPad(): void;
  /** The flight is left: the menu has the view again. */
  leaveFlight(): void;
  /** What the page states wins over what the menu has stored (`&reduced=1`, `&uiscale=`). */
  reducedMotion?: boolean;
  uiScale?: number;
}

export interface MenuHost {
  readonly shell: Shell;
  /** True while the menu or the transit has the camera (false in flight). */
  readonly owns: boolean;
  /** True once the opening move is over: the view has looked along the home pad's bearing and come round to the menu's framing. */
  readonly opened: boolean;
  /** True once the player has gone on from the title: nobody looks at its picture any more. */
  readonly leftTitle: boolean;
  /** True while the flight menu stands over the live flight (the flight's own panels make room for it). */
  readonly flightMenuOpen: boolean;
  /** The view at the present bearing is final (game.ts, under the boot): the opening move goes on. */
  viewSettled(): void;
  /**
   * The snapshot the frame is drawn from: the session's, with the turntable's display craft added while the menu
   * shows one (a presentation vessel: the universe does not hold it). Called before `frame`, which is given the result.
   */
  present(snapshot: SimSnapshot, realDt: number): SimSnapshot;
  /**
   * What the menu's own analysis says of a vehicle under the rules in force (the cards made it: fleet-data's
   * `analyzeVehicle`), for the session's launch (`SessionOptions.vehicleFacts`: a launch then makes no analysis
   * of its own, 20 to 30 ms of one task); null when the menu has not analysed that vehicle.
   */
  vehicleFacts(vehicle: VehicleDef): { massWet: number; diameter: number; height: number } | null;
  /** True while a player waits for a ship: a transit, or a seat being taken again. */
  readonly joining: boolean;
  /** True from the launch key to the hand-over (a transit's camera flight, or the wait for the scene before it). */
  readonly inTransit: boolean;
  /** Where the craft of a running transit will stand (ROOT), until it is in the picture itself: its ground is due before it is. Else null. */
  readonly awaitedAt: Vec3 | null;
  /** True while a transit HOLDS above its pad (a gate is open: the launch's answer, the ground, the craft): the camera drifts, the picture waits. */
  readonly holding: boolean;
  /**
   * THE LAUNCH A REHEARSAL FLIES before the page's first flight (launchRehearsal.ts):
   * the first mission of the definitions in id order that a presentable craft flies from the home site, as the
   * menu would launch it - that craft from the mission's own pad, the mission riding on the spawn. It is the
   * launch the hub's first choices lead to; a player who chooses another craft or pad still finds the launch's
   * and the ignition's code run once. Null when the definitions have no such mission.
   */
  rehearsalLaunch(): SpawnRequest | null;
  /**
   * WHAT THE MENU WILL OPEN ON, by the shell's own functions (src/shell `offeredVehicles`, `recommendedPad`): the
   * craft "Choose a craft" opens on and the pad "Choose a pad" recommends for it now. The page asks ahead for
   * their data at the title's key (the lead's word of 2026-12-08: the ask was aimed at the home pad lc-1 while the
   * list opens on the beginner's craft, whose pad is another). Null when no craft is offered or no pad takes it.
   */
  openingChoice(): { vehicleId: string; site: string; pad: string } | null;
  /**
   * The pads of the home site the turntable stands the offered crafts on now, one of each class at most (a craft
   * stands on a pad of its own class), in the list's order - the craft it opens on first.
   */
  turntablePads(): { site: string; pad: string }[];
  /** One frame while the menu or the transit has the view: the camera to render with; null in flight. */
  frame(snapshot: SimSnapshot, realDt: number, frameMs: number): CameraState | null;
  /**
   * A CHANGE OF THE STAGE IS PENDING: the hero the shell asked for is not what the stage
   * draws (its craft, its ground or its structures are on their way) and no glide carries the camera - each frame is
   * to be kept once it is drawn, for the fade from it (stageFade.ts).
   */
  stageMayChange(): boolean;
  /**
   * THE STAGE IS UNDER COVER (builder 7, item 1): the camera has gone to a turntable whose stage is still arriving (the
   * ground of its view, the craft, their maps, the exposure), and the frame kept before it went is to be held over
   * what is drawn until `afterRender` says the stage changed (stageFade.ts `hold`).
   */
  stageHeld(): boolean;
  /**
   * True once the turntable's craft has been drawn whole on its ground on this page (game.ts: what the page asks
   * behind the hero - the home bodies' heights, the full maps - waits for it, or for a flight).
   */
  readonly heroArrived: boolean;
  /** After the frame is drawn: true when it changed what the stage draws in one step (no glide carried it) - the kept frame is to be blended away over it. */
  afterRender(): boolean;
  /** After the frame: the shell's own update, and the flight menu's key. */
  update(realDt: number, flightMenuPressed: boolean): void;
  /** The host ends the flight (the craft was lost): the camera rises back and the shell explains. */
  endFlight(end: FlightEnd): void;
  /** The craft was lost: the same one is launched again and the view goes straight to its pad. */
  flyAgain(): void;
  /** Test hooks (window.__menu): the shell's state, what is framed, the transit and the last finished transit. */
  hooks(): Record<string, unknown>;
  dispose(): void;
}

export function createMenuHost(deps: MenuDeps): MenuHost {
  const { defs, canvas, input } = deps;
  const sites = Object.values(defs.sites).sort((a, b) => a.name.localeCompare(b.name));
  if (sites.length === 0) throw new Error('The menu needs a launch site: none is defined under data/defs/sites.');
  // The home site: the first site of the home body by name; its first pad is the pad a first dive goes to.
  const home = homeBodyId(defs);
  const site = sites.find((s) => s.bodyId === home) ?? sites[0]!;
  const homePad = padOf(site);
  const radius = defs.bodies[site.bodyId]!.radius;
  const siteOf = (id: string | null): LaunchSiteDef => sites.find((s) => s.id === id) ?? site;
  /** The shell, once it is made (it asks for a hero while it is being made). */
  let shellMade: Shell | null = null;
  /** The universe the player is choosing in: its rules, its pads. */
  const chosen = (): ShellSession => (shellMade?.machine.state().side.includes('practice') ? deps.practice : deps.lobby);
  /** The universe of the seat the transit goes to or the flight is in. */
  let seatIn: ShellSession = deps.lobby;
  /** A ship whose seat is taken and whose session is not in the picture yet. */
  let resuming: string | null = null;

  /** The snapshot of the frame on screen (`frame()` is given it); null until the first frame. */
  let snap: SimSnapshot | null = null;
  const shot = (): SimSnapshot => {
    if (!snap) throw new Error('menu: no frame has been drawn yet');
    return snap;
  };
  const core = (): CoreRenderer => {
    const r = deps.renderer();
    if (!r) throw new Error('menu: the renderer does not exist yet');
    return r;
  };
  const bodyOf = (s: LaunchSiteDef): BodySnapshot => {
    const b = shot().bodies.find((x) => x.id === s.bodyId);
    if (!b) throw new Error(`The menu's snapshot has no body ${s.bodyId} (the body of ${s.name})`);
    return b;
  };
  const viewport = (): { width: number; height: number } => ({ width: window.innerWidth, height: window.innerHeight });
  const whole = (): Hero['free'] => ({ x0: 0, y0: 0, x1: window.innerWidth, y1: window.innerHeight });

  let reduced = deps.reducedMotion ?? false;
  let orbitT = 0;
  let hero: Hero = { subject: 'earth', siteId: null, padId: null, vehicleId: null, quiet: false, free: whole() };
  let lens: [number, number] = [0, 0];
  let lastPose: EyePose | null = null;
  let lastHint: ExposureAsk | null = null;
  let lastEpoch = -1;
  let glide: { from: EyePose; fromLens: [number, number]; t: number } | null = null;
  /** What waits until the camera has left what it looked at (the seat that is let go): run once, at the end of the glide or of whatever ends it. */
  let afterGlide: (() => void) | null = null;
  const settleGlide = (): void => {
    const due = afterGlide;
    afterGlide = null;
    due?.();
  };
  /** The camera is on its way to a screen's hero, or has reached it and the exposure has not caught up yet. */
  let arriving = true;
  let owns = true;
  /** The vessel that is flown (from the hand-over until the camera is back at the menu); null in the menu. */
  let flown: string | null = null;
  /** The ship the pilot sat in last, for "Fly again": a destroyed one is in no snapshot any more. */
  let lastFlown: { vehicleId: string; name: string } | null = null;
  const acknowledged: string[] = [];
  const opening: { phase: 'warm' | 'settle' | 'done'; k: number } = { phase: 'warm', k: 1 };
  const turntable = { yaw: 2.2, zoom: 1, drift: 0 };
  let transit: TransitRun | null = null;
  /** A launch asked for before the scene's first frame: its flight down begins with that frame. */
  let asked: { request: SpawnRequest; startView: StartView; vesselId: string | null; autopilot: boolean } | null = null;
  let lastTransit: (TransitRun & { handOverEv: number; handOverTarget: number; handOverAt: number }) | null = null;

  const ev = (): number => core().exposureInfo().ev100;
  const meter = (): number => core().exposureInfo().targetEv100;

  /** True when the site file states the pad's elevation (else it stands at the natural height of its centre: 'terrain'). */
  const padStatesElevation = (s: LaunchSiteDef, padId?: string): boolean => typeof padLocationOf(s, padId).padElevation === 'number';
  /** True when the site's stage needs its body's heights: a pad of it that states no elevation. */
  const siteNeedsHeights = (s: LaunchSiteDef): boolean => padsOf(s).some((p) => !padStatesElevation(s, p.id));
  /** A pad's surface point and frame, body-fixed, at the height the site file states or the terrain has there now. */
  const padHeightOf = (s: LaunchSiteDef, padId?: string): number => {
    const l = padLocationOf(s, padId);
    if (typeof l.padElevation === 'number') return l.padElevation;
    const f = padFrameFixed(1, l.latDeg, l.lonDeg, 0);
    const terrain = deps.terrain();
    return terrain && terrain.bodyLoaded(s.bodyId) ? terrain.heightAt(s.bodyId, f.u) : 0;
  };
  const padFrame = (s: LaunchSiteDef, padId?: string): ReturnType<typeof padFrameFixed> => {
    const l = padLocationOf(s, padId);
    return padFrameFixed(defs.bodies[s.bodyId]!.radius, l.latDeg, l.lonDeg, padHeightOf(s, padId));
  };
  /** The sun's elevation at a pad now, deg. */
  const sunElevation = (s: LaunchSiteDef, padId?: string): number => {
    const body = bodyOf(s);
    const up = quat.rotate(body.qFixedToRoot, padFrame(s, padId).u);
    return Math.asin(Math.min(1, Math.max(-1, v3.dot(up, v3.normalize(body.sunDir))))) / DEG;
  };
  const isNight = (s: LaunchSiteDef, padId?: string): boolean => sunElevation(s, padId) < MENU_EXPOSURE.nightBelowDeg;
  /** A first estimate of a pad's exposure: sunny 16 of the light on its level ground (menuRigs.ts `padSunlitEv`), a flood-lit prior below the horizon. */
  const sunEvAt = (s: LaunchSiteDef, padId: string): number => padSunlitEv(sunElevation(s, padId));

  // fleet-data's analysis of a vehicle under the rules in force, once per vehicle and rules document; the reach
  // ladder's costs are solar-system-sim's deltaVToOrbit from the launch body's parking orbit.
  const analyses = new WeakMap<UniverseRules, Map<string, VehicleCapabilities>>();
  const reachCosts = new Map<string, { flyby: number; orbit: number } | null>();
  const reachCost = (bodyId: string, refuelled: boolean): { flyby: number; orbit: number } | null => {
    if (refuelled) return null;
    if (!reachCosts.has(bodyId)) {
      const r = deltaVToOrbit(defs, bodyId);
      const capture = r.legs[r.legs.length - 1]?.deltaV ?? 0;
      reachCosts.set(bodyId, Number.isFinite(r.total) ? { flyby: Math.max(0, r.total - capture), orbit: r.total } : null);
    }
    return reachCosts.get(bodyId)!;
  };
  /** The height of every vehicle the menu has analysed, by id (the transit ends at the chase pose of a stack of this height). */
  const stackHeights = new Map<string, number>();
  const capabilities = (vehicle: VehicleDef, rules: UniverseRules): VehicleCapabilities => {
    let byVehicle = analyses.get(rules);
    if (!byVehicle) analyses.set(rules, (byVehicle = new Map()));
    let caps = byVehicle.get(vehicle.id);
    if (!caps) byVehicle.set(vehicle.id, (caps = analyzeVehicle(defs, vehicle, { rules, reachCost })));
    stackHeights.set(vehicle.id, caps.height);
    return caps;
  };
  /** The vehicles the menu can show (src/core/access/presentable.ts), by id. */
  const shown = new Map(presentableVehicles(defs).map((v) => [v.id, v]));
  const presentable = new Set(shown.keys());
  /**
   * THE ANALYSES MADE AHEAD, A PIECE A FRAME: the hub's first screen asks for the
   * craft's capabilities in the title's own key handler, and the first analysis is the reach ladder over every
   * body (222 ms in Node for the lunar stack, 187 of them `deltaVToOrbit` for 31 bodies; 238 to 269 ms of one
   * task in Chrome at the title's key). So the reach cost of each body, then the analysis of each vehicle the menu
   * shows under the rules in force, are made here one a frame while the boot's status line is on the title: the
   * key then finds them. (A key that comes before the last piece makes what is left itself, as before.)
   */
  const warmUnder = (session: ShellSession): (() => void)[] => presentableVehicles(defs).map((vehicle) => (): void => void capabilities(vehicle, session.stores.rules.get()));
  const warmAnalyses: (() => void)[] = [
    ...Object.keys(defs.bodies)
      .sort()
      .map((bodyId) => (): void => {
        try {
          reachCost(bodyId, false);
        } catch {
          // A body the ladder has no route to (the analysis does not ask for it, or says so itself when it does).
        }
      }),
    ...warmUnder(deps.lobby),
  ];
  /**
   * The mission a launch carries: the first mission scenario of the definitions in id order (a pad start with
   * milestone rules: settings.ts `isMissionScenario`) that flies the request's vehicle from the request's site;
   * null when the definitions have none for it (the craft then flies without objectives).
   */
  const missionOf = (request: Pick<SpawnRequest, 'vehicleId' | 'site'>): string | null =>
    Object.keys(defs.scenarios)
      .sort()
      .find((id) => {
        const s = defs.scenarios[id]!;
        return isMissionScenario(s) && s.vehicle === request.vehicleId && s.site === request.site;
      }) ?? null;

  /** The plan of the flight to a pad from `startFixed`: the hold a few kilometres out, the end at the chase pose of a stack of this height. */
  const planTo = (s: LaunchSiteDef, padId: string, stackHeight: number, startFixed: Vec3, startEv: number, padEv: number): TransitPlan => {
    const l = padLocationOf(s, padId);
    const padHeight = padHeightOf(s, padId);
    const r = defs.bodies[s.bodyId]!.radius;
    const mount = padOf(s, padId).mountHeight;
    const h0 = Math.max(1, v3.len(startFixed) - (r + padHeight));
    const endZ = mount + stackHeight * 0.42;
    const night = isNight(s, padId);
    return {
      radius: r,
      padLatDeg: l.latDeg,
      padLonDeg: l.lonDeg,
      padHeight,
      startFixed,
      endOffsetEnu: v3.new(APPROACH.e * stackHeight * 1.35, APPROACH.n * stackHeight * 1.35, endZ),
      holdAltitude: night ? NIGHT_HOLD_ALTITUDE : HOLD_ALTITUDE,
      holdRadius: night ? NIGHT_HOLD_RADIUS : HOLD_RADIUS,
      endLookHeight: mount + stackHeight * 0.5,
      startEv,
      padEv,
      // (From orbit the longest; from the briefing's view of the pad a short glide.)
      duration: Math.min(TRANSIT_S, Math.max(4.5, 1.2 + 0.93 * Math.log(h0 / endZ))),
    };
  };
  /**
   * The height of the stack a request launches, m: the menu analysed the vehicle when it listed it (the Hangar,
   * "Choose a craft"), so the height is known by then; a request for a vehicle the menu never showed takes the
   * briefing's own stand-in (the blend into the chase rig covers the difference).
   */
  const stackHeightOf = (vehicleId: string): number => Math.max(1, stackHeights.get(vehicleId) ?? BRIEFING_STACK_HEIGHT);

  const freeShare = (f: Hero['free']): { cx: number; cy: number; w: number; h: number } => ({ cx: (f.x0 + f.x1) / 2 / window.innerWidth, cy: (f.y0 + f.y1) / 2 / window.innerHeight, w: (f.x1 - f.x0) / window.innerWidth, h: (f.y1 - f.y0) / window.innerHeight });
  /** The lens shift that puts the view axis at the centre of the free area (x right, y up, fractions of the half viewport). */
  const lensFor = (h: Hero): [number, number] => {
    if (h.subject === 'earth' || h.subject === 'flight') return [0, 0];
    const s = freeShare(h.free);
    return [s.cx * 2 - 1, 1 - s.cy * 2];
  };

  /** The craft the turntable can show: a vessel of the wanted vehicle that stands in the snapshot (the craft on its pad). */
  const turntableVessel = (vehicleId: string | null): VesselSnapshot | null => {
    const s = snap;
    // The display craft of the vehicle (`present` adds it to the snapshot the menu is drawn from), else the craft
    // the view follows when it is of that vehicle.
    return vehicleId === null || !s ? null : (s.vessels.find((v) => v.vehicleId === vehicleId && (v.presentation === true || v.id === s.followedVesselId)) ?? null);
  };
  /**
   * THE DISPLAY CRAFT (`presentationVessel` of the session's package): the vehicle the
   * turntable shows, standing on a pad of the home site as a snapshot and nothing else. The universe does not
   * know it: no session holds it, nobody sits in it, and `window.__test.state()` never lists it. `explode` goes
   * to `want` over EXPLODE_S (the Hangar's stage view draws the stage pieces apart).
   */
  let display: { vehicleId: string; padId: string; explode: number; want: number } | null = null;
  /** The last launch's answer: ms of main thread the shell's continuation of it took (null before a launch was answered). */
  let spawnAnswerMs: number | null = null;
  /** How far each part of a vehicle is lifted in the stage view drawn fully apart, by part instance: made once per vehicle. */
  const apart = new Map<string, Map<string, number>>();
  /**
   * THE PAD OF THE HOME SITE THE DISPLAY CRAFT STANDS ON, OF THE CRAFT'S OWN CLASS (the
   * lead's rule of 2026-12-15): a pad's mount - its deck, its opening, its clamp seats - is built to its class, so the
   * craft stands on the first pad of ITS CLASS - the class the menu's own analysis states of it (`capabilities`:
   * fleet-data's `padClass`, the cards' "Light pads"; made ahead behind the title, `warmAnalyses`) - that no craft of
   * the universe stands on or is bound for (the pads store's word); when every pad of its class is taken, on the first
   * pad of its class all the same (the craft that stands there is not drawn while the display craft does: `present`);
   * never on a pad of another class. Null for a craft the menu does not show, or when the site has no pad of its class
   * (the vehicle is then listed over the planet).
   */
  const classOf = (vehicleId: string): PadClass | null => {
    const vehicle = shown.get(vehicleId);
    return vehicle ? capabilities(vehicle, chosen().stores.rules.get()).padClass : null;
  };
  const displayPad = (vehicleId: string): string | null => {
    const cls = classOf(vehicleId);
    if (cls === null) return null;
    const taken = new Set(chosen().stores.pads.get().filter((p) => p.siteId === site.id && p.state !== 'free').map((p) => p.padId));
    const ofClass = padsOf(site).filter((p) => p.class === cls);
    return (ofClass.find((p) => !taken.has(p.id)) ?? ofClass[0])?.id ?? null;
  };
  /** The pads the turntable stands the offered crafts on now, one of each class at most, in the list's order (the craft it opens on first). */
  const turntablePads = (): { site: string; pad: string }[] => {
    const out: { site: string; pad: string }[] = [];
    for (const v of offeredVehicles(defs)) {
      const pad = presentable.has(v.id) ? displayPad(v.id) : null;
      if (pad !== null && !out.some((x) => x.pad === pad)) out.push({ site: site.id, pad });
    }
    return out;
  };
  /** The vessel of the universe that stands on the display craft's pad now (its pads store row 'occupied'), if any. */
  const occupantOf = (padId: string): string | null => chosen().stores.pads.get().find((p) => p.siteId === site.id && p.padId === padId && p.state === 'occupied')?.vesselId ?? null;
  const displayCraft = (snapshot: SimSnapshot, d: NonNullable<typeof display>): VesselSnapshot | null => {
    const body = snapshot.bodies.find((b) => b.id === site.bodyId);
    if (!body) return null;
    // THE CRAFT STANDS ON ITS PAD'S STATED ELEVATION (builder 7, item 1: what the turntable waited for and why). Until
    // now it waited for the WHOLE home body's heights (1,020 reads through the pack reader, 12.9 s of a cold page at
    // 50 Mbit/s, run q5): the camera code asked a body's heights of every craft in the frame. It asks none of a body
    // the authority does not hold since trailer-upstream's c3585759 (the chase rig, as camera/listener.ts: above the
    // top of the body's range), and a pad that states its elevation (every pad of the sites' location files) needs
    // no height for the craft's pose: the craft stands at once. Only a pad that stands at the natural height of its
    // centre ('terrain') waits for its body's heights. The ground of the view is the terrain feature's: see `cover`.
    if (!padStatesElevation(site, d.padId)) {
      const heights = deps.terrain();
      if (!heights || !heights.bodyLoaded(site.bodyId)) return null;
    }
    const place = { body, site: site.id, pad: d.padId };
    const elevation = { padElevation: padHeightOf(site, d.padId) };
    // The pad turns with its body and the frame's origin moves: the craft is stated anew for every frame's body
    // (0.4 ms for the lunar stack; the stage view's offsets, 1.9 ms to derive, are kept per vehicle).
    const vessel = presentationVessel(defs, d.vehicleId, place, elevation);
    if (d.explode > 0) {
      let dy = apart.get(d.vehicleId);
      if (!dy) {
        const whole = new Map(vessel.parts.map((p) => [p.instanceId, p.localPos.y]));
        dy = new Map(presentationVessel(defs, d.vehicleId, place, { ...elevation, explode: 1 }).parts.map((p) => [p.instanceId, p.localPos.y - (whole.get(p.instanceId) ?? p.localPos.y)]));
        apart.set(d.vehicleId, dy);
      }
      const k = smoother(d.explode);
      for (const p of vessel.parts) p.localPos = { ...p.localPos, y: p.localPos.y + (dy.get(p.instanceId) ?? 0) * k };
    }
    return vessel;
  };
  /**
   * WHAT THE STAGE DRAWS NOW (`ShellDeps.heroShown`), as this frame's snapshot and the
   * scene's last frame say: the turntable's craft once it stands on its pad AND the vessel feature draws it (a craft
   * is drawn whole or not at all); while its stage arrives under cover the planet held over it is what is seen
   * ('earth', `cover`); a site at once, and a pad once the pads' structures are built (a site with a pad standing at
   * the natural height of its centre: once its body's heights are in, as the turntable on such a pad). `arriving`
   * says how far what is fetched for the hero asked has come, in pieces: under cover the craft's parts built and the
   * view's tiles resident, of both; the craft's parts built of its parts after; the height reads where they are waited for.
   */
  /**
   * THE TURNTABLE'S ARRIVAL UNDER COVER (builder 7, item 1: the turntable stands when the ground under its pad is in).
   * The terrain loads the ground of the CAMERA's view: its selection is culled against the camera's frustum and its
   * horizon, and it has no view ahead for an eye that is not the camera's. So the ground
   * of the turntable's view comes in only once the camera is there - and a turntable whose stage has not been seen
   * whole on this page is approached UNDER COVER: one frame where the camera is is kept ('arming'), the camera goes
   * to the turntable's pose under that frame held at full opacity ('held': stageFade.ts `hold`), and when the stage
   * there is whole - the craft drawn, every map on screen at least in its reduced copy, every tile of the view and
   * every material scale it shows in, the exposure on its target - the held frame is blended away. The shell is told
   * meanwhile that the planet is drawn, with how far the arrival has come. A cover the player leaves (another screen)
   * ends where it began: the camera goes on from the pose of the held frame.
   */
  let cover: { phase: 'arming' | 'held'; key: string; from: EyePose | null } | null = null;
  /** Turntables (a display pad, or the flown craft) whose stage was seen whole on this page: glided to as before. */
  const stageSeen = new Set<string>();
  /** The cover was shown over the last frame (its end is a change of the stage: `afterRender`). */
  let coverShown = false;
  /** The turntable's craft was drawn whole on its ground (`MenuHost.heroArrived`). */
  let heroArrived = false;
  /** Covers ended with the stage whole, and left (the hero changed first), for the hooks. */
  const coverCounts = { whole: 0, left: 0 };
  /** Which turntable a vessel is: its display pad, or the vessel itself. */
  const turntableKey = (vessel: VesselSnapshot): string => (vessel.presentation === true && display ? `pad:${display.padId}` : `vessel:${vessel.id}`);
  /**
   * THE GROUND UNDER THE PAD, not the view's every tile: at the craft's foot, under the camera and as far beyond the
   * craft. The rest of the view (the horizon's tiles) refines in place behind the arrival, as a glide's does.
   * Body-fixed directions.
   */
  const groundPoints = (vessel: VesselSnapshot): Vec3[] => {
    const body = snap?.bodies.find((b) => b.id === vessel.bodyId);
    if (!body) return [];
    const foot = v3.normalize(rootToFixed(body, vessel.rRoot));
    if (!lastPose) return [foot];
    const under = v3.normalize(rootToFixed(body, lastPose.positionRoot));
    return [foot, under, v3.normalize(v3.sub(v3.scale(foot, 2), under))];
  };
  const groundIn = (g: ReturnType<MenuDeps['viewGround']>): boolean => g.settled.length > 0 && g.settled.every(Boolean);
  /** The pad's centre and four points around it, as directions from the body's centre. */
  const padSurroundings = (s: LaunchSiteDef, pad: string): Vec3[] => {
    const { e, n, u } = padFrame(s, pad);
    const far = GROUND_AROUND / defs.bodies[s.bodyId]!.radius;
    return [u, ...[v3.scale(e, far), v3.scale(e, -far), v3.scale(n, far), v3.scale(n, -far)].map((d) => v3.normalize(v3.add(u, d)))];
  };
  /** The turntable's stage at the camera's pose, whole: what the cover waits for. Pieces in of pieces needed meanwhile. */
  const turntableStage = (vessel: VesselSnapshot): { whole: boolean; done: number; total: number } => {
    const a = deps.stageArrival();
    const g = deps.viewGround(vessel.bodyId, groundPoints(vessel));
    const parts = vessel.parts.length;
    const built = a.vesselsWaiting > 0 ? Math.max(0, parts - a.partsBuilding) : parts;
    const whole = cover?.phase === 'held' && a.vesselsWaiting === 0 && a.mapsUnseen === 0 && a.seaIn && groundIn(g) && g.scalesShown >= g.scalesNeeded && !arriving;
    // (The pieces: the craft's parts, and the points of the ground under the pad.)
    return { whole, done: built + g.settled.filter(Boolean).length, total: parts + Math.max(1, g.settled.length) };
  };

  const drawnStage = (): HeroShown => {
    const none = { vehicleId: null, siteId: null, padId: null };
    if (!owns || transit || asked) return { subject: 'flight', ...none, arriving: null };
    if (!snap) return { subject: 'earth', ...none, arriving: { unit: 'pieces', done: 0, total: null } };
    const a = deps.stageArrival();
    const ground: HeroShown['arriving'] = { unit: 'pieces', done: a.heightsAnswered, total: a.heightsAsked > 0 ? a.heightsAsked : null };
    // (A site whose pads all state their elevation needs no height of its body: its ground is the terrain's tiles.)
    const loaded = (s: LaunchSiteDef): boolean => {
      if (!siteNeedsHeights(s)) return true;
      const t = deps.terrain();
      return t !== null && t.bodyLoaded(s.bodyId);
    };
    switch (hero.subject) {
      case 'turntable': {
        const vessel = turntableVessel(hero.vehicleId);
        if (!vessel) return { subject: 'earth', ...none, arriving: ground };
        if (cover) {
          const st = turntableStage(vessel);
          return { subject: 'earth', ...none, arriving: { unit: 'pieces', done: st.done, total: st.total } };
        }
        if (a.vesselsWaiting > 0) return { subject: 'turntable', ...none, arriving: { unit: 'pieces', done: Math.max(0, vessel.parts.length - a.partsBuilding), total: vessel.parts.length } };
        return { subject: 'turntable', vehicleId: vessel.vehicleId, siteId: null, padId: null, arriving: null };
      }
      case 'site': {
        const s = siteOf(hero.siteId);
        return loaded(s) ? { subject: 'site', vehicleId: null, siteId: s.id, padId: null, arriving: null } : { subject: 'site', ...none, arriving: ground };
      }
      case 'pad': {
        const s = siteOf(hero.siteId);
        if (!loaded(s)) return { subject: 'pad', ...none, arriving: ground };
        if (a.siteBuilding > 0) return { subject: 'pad', ...none, arriving: { unit: 'pieces', done: 0, total: null } };
        return { subject: 'pad', vehicleId: null, siteId: s.id, padId: hero.padId, arriving: null };
      }
      default:
        return { subject: hero.subject, ...none, arriving: null };
    }
  };
  const stageKey = (s: Pick<HeroShown, 'subject' | 'vehicleId' | 'siteId' | 'padId'>): string => `${s.subject}|${s.vehicleId ?? ''}|${s.siteId ?? ''}|${s.padId ?? ''}`;
  /** The hero the shell asked for, as `drawnStage` would state it drawn. */
  const askedKey = (): string =>
    stageKey({ subject: hero.subject, vehicleId: hero.subject === 'turntable' ? hero.vehicleId : null, siteId: hero.subject === 'site' || hero.subject === 'pad' ? siteOf(hero.siteId).id : null, padId: hero.subject === 'pad' ? hero.padId : null });
  /** What the stage drew after the last frame (`afterRender`); '' before the first. */
  let lastStage = '';
  /** What the last frame's target was (its subject, site, pad, craft, and whether a turntable had its pose); null before the first. */
  let targetPosed: string | null = null;
  /** The turntable: the craft seen from a slow orbit about it, at the distance from which the whole stack fills most of the free area's height. */
  const turntablePose = (h: Hero): EyePose | null => {
    const vessel = turntableVessel(h.vehicleId);
    const earth = vessel ? shot().bodies.find((b) => b.id === vessel.bodyId) : null;
    if (!vessel || !earth) return null;
    let low = 0;
    let high = 0;
    for (const p of vessel.parts) {
      const bounds = defs.parts[p.def]?.bounds;
      if (!bounds) continue;
      low = Math.min(low, p.localPos.y + bounds.yMin);
      high = Math.max(high, p.localPos.y + bounds.yMax);
    }
    const tall = Math.max(1, high - low);
    const up = v3.normalize(v3.sub(vessel.rRoot, earth.rRoot));
    const north = v3.normalize(v3.reject(quat.rotate(earth.qFixedToRoot, v3.new(0, 0, 1)), up));
    const east = v3.cross(north, up);
    const yaw = turntable.yaw + turntable.drift;
    const fill = 0.88 * Math.max(0.2, freeShare(h.free).h);
    const dist = (tall / (2 * Math.tan(MENU_FOV_Y / 2) * fill)) * turntable.zoom;
    const pitch = 0.07;
    const target = v3.add(vessel.rRoot, v3.scale(up, low + tall / 2));
    const around = v3.add(v3.scale(east, Math.cos(yaw)), v3.scale(north, Math.sin(yaw)));
    const eye = v3.add(target, v3.add(v3.scale(around, dist * Math.cos(pitch)), v3.scale(up, dist * Math.sin(pitch))));
    return { positionRoot: eye, qViewToRoot: lookAt(eye, target, up) };
  };
  /** A site from above: all of its pads in view, north up, the view tilted a little toward the horizon. */
  const sitePose = (s: LaunchSiteDef): EyePose => {
    const body = bodyOf(s);
    const frames = padsOf(s).map((p) => padFrame(s, p.id));
    const centre = v3.scale(frames.reduce((a, f) => v3.add(a, f.position), v3.zero()), 1 / frames.length);
    const u = v3.normalize(centre);
    const spread = Math.max(...frames.map((f) => v3.len(v3.sub(f.position, centre))));
    const share = freeShare(hero.free);
    const altitude = Math.min(400_000, Math.max(60_000, spread / (Math.tan(MENU_FOV_Y / 2) * SITE_SPAN * Math.max(0.2, Math.min(share.h, share.w * (window.innerWidth / window.innerHeight))))));
    const n = v3.normalize(v3.reject(v3.new(0, 0, 1), u));
    const eyeFixed = v3.add(centre, v3.add(v3.scale(u, altitude), v3.scale(n, -altitude * 0.35)));
    const eye = fixedToRoot(body, eyeFixed);
    return { positionRoot: eye, qViewToRoot: lookAt(eye, fixedToRoot(body, centre), quat.rotate(body.qFixedToRoot, n)) };
  };
  /** One pad from the transit's own hold: the briefing's view, and where the flight down begins. */
  const padPose = (s: LaunchSiteDef, padId: string): EyePose => {
    const body = bodyOf(s);
    const plan = planTo(s, padId, BRIEFING_STACK_HEIGHT, v3.zero(), 0, 0);
    const f = padFrame(s, padId);
    const eye = fixedToRoot(body, holdPointFixed(plan));
    return { positionRoot: eye, qViewToRoot: lookAt(eye, fixedToRoot(body, v3.add(f.position, v3.scale(f.u, plan.holdAltitude * 0.15))), quat.rotate(body.qFixedToRoot, f.u)) };
  };
  /** What a screen's hero asks of the exposure; null = the meter's own reading. */
  const heroHint = (h: Hero): ExposureAsk | null => {
    const night = h.subject === 'site' ? isNight(siteOf(h.siteId)) : h.subject === 'pad' ? isNight(siteOf(h.siteId), h.padId ?? undefined) : h.subject === 'turntable' ? isNight(site) : false;
    const hint = menuExposureHint({ subject: h.subject, exploded: false }, night, meter(), MENU_EXPOSURE, arriving);
    // Arrived: the glide is over and the exposure stands on what the screen wants (the meter's reading for a sunlit hero).
    if (arriving && glide === null && Math.abs(ev() - (hint ? hint.targetEv100 : meter())) < ARRIVED_EV) arriving = false;
    return hint;
  };
  const eyeFor = (h: Hero): EyePose => {
    if (h.subject === 'site') return sitePose(siteOf(h.siteId));
    if (h.subject === 'pad' && h.padId !== null) return padPose(siteOf(h.siteId), h.padId);
    if (h.subject === 'turntable') {
      const pose = turntablePose(h);
      if (pose) return pose;
    }
    // The hub's backdrop: the lit planet at the dawn line, the limb and the line where the free area wants them.
    const framing = menuFraming(h.free, viewport(), MENU_FOV_Y, h.quiet, MENU_ORBIT);
    return menuEye(bodyOf(site), radius, { altitude: MENU_ORBIT.altitude, dayDeg: MENU_ORBIT.dayDeg, alongDeg: MENU_ORBIT.alongDeg, rateDegPerS: MENU_ORBIT.rateDegPerS, ...framing, t: orbitT, drift: !reduced });
  };
  const current = (): EyePose => lastPose ?? eyeFor(hero);
  const place = (pose: EyePose, shift: [number, number], hint: ExposureAsk | null): void => {
    lastPose = pose;
    lens = shift;
    lastHint = hint;
  };
  const cameraState = (): CameraState => {
    const pose = current();
    return {
      mode: 'menu',
      kind: 'external',
      positionRoot: pose.positionRoot,
      qViewToRoot: pose.qViewToRoot,
      fovY: MENU_FOV_Y,
      insideVesselId: null,
      focusVesselId: null,
      focusBodyId: site.bodyId,
      exposureCompensation: 0,
      minEv100: null,
      fillLight: 0,
      exposureHint: lastHint,
      ...(lens[0] !== 0 || lens[1] !== 0 ? { lensShift: lens } : {}),
    };
  };
  /** Where a ROOT point is on the screen, CSS px; null when it is behind the camera or off the frame. */
  const toScreen = (p: Vec3, margin = 1): { x: number; y: number } | null => {
    if (!lastPose) return null;
    const v = quat.rotateInv(lastPose.qViewToRoot, v3.sub(p, lastPose.positionRoot));
    if (v.z >= -1) return null;
    const t = Math.tan(MENU_FOV_Y / 2);
    const ndcX = v.x / -v.z / (t * (window.innerWidth / window.innerHeight)) + lens[0];
    const ndcY = v.y / -v.z / t + lens[1];
    if (Math.abs(ndcX) > margin || Math.abs(ndcY) > margin) return null;
    return { x: ((ndcX + 1) / 2) * window.innerWidth, y: ((1 - ndcY) / 2) * window.innerHeight };
  };
  /** Where a point of a site's body is on the screen; null when it is on the far side of the globe or off the frame. */
  const projectFixed = (s: LaunchSiteDef, f: { position: Vec3; u: Vec3 }, margin: number): { x: number; y: number } | null => {
    if (!lastPose || !owns) return null;
    const body = bodyOf(s);
    const p = fixedToRoot(body, f.position);
    if (v3.dot(quat.rotate(body.qFixedToRoot, f.u), v3.sub(lastPose.positionRoot, p)) <= 0) return null;
    return toScreen(p, margin);
  };

  let soughtFor = 0;
  /** (Once: what the player does herself comes first, and a ship the server does not list any more is not waited for.) */
  const takeUpAgain = (flight: NonNullable<FlightBefore>, realDt: number): void => {
    const main = shell.machine.state().main;
    if (flight === 'practice') {
      deps.comeBack.taken();
      shell.flightEnded({ cause: 'practiceLost', craftName: null, reason: null });
    } else if (main === 'deploy' || main === 'transit' || main === 'flight' || soughtFor > SHIP_SOUGHT_S) deps.comeBack.taken();
    else if (deps.lobby.stores.link.get().state === 'online') {
      soughtFor += realDt;
      if (deps.lobby.stores.ships.get().some((s) => s.vesselId === flight.vesselId) && shell.takeUp(flight.vesselId, flight.name)) deps.comeBack.taken();
    }
  };

  const startGlide = (then: (() => void) | null = null): void => {
    arriving = true;
    if (then) afterGlide = then;
    // (Before the first frame there is no pose to glide from: the first frame stands where the screen wants it.)
    if (snap) glide = { from: current(), fromLens: lens, t: 0 };
    else settleGlide();
  };
  const startTransit = (request: SpawnRequest, startView: StartView): void => {
    const s = siteOf(request.site);
    const body = bodyOf(s);
    const startFixed = rootToFixed(body, current().positionRoot);
    transit = {
      plan: planTo(s, request.pad, stackHeightOf(request.vehicleId), startFixed, ev(), sunEvAt(s, request.pad)),
      site: s,
      request,
      u: 0,
      speed: 1,
      holdAngle: 0,
      acknowledged: false,
      vesselId: null,
      steps: [],
      bounds: [],
      frameMs: [],
      last: null,
      holding: false,
      metering: false,
      lens0: lens,
      night: isNight(s, request.pad),
      startAltitude: Math.max(1, v3.len(startFixed) - v3.len(padFrame(s, request.pad).position)),
      belowEv: 0,
      pace: 1,
      q0: current().qViewToRoot,
      elapsed: 0,
      startView,
      autopilot: false,
      ground: 'awaited',
    };
    lastTransit = null;
    glide = null;
    settleGlide();
    deps.transitBegins?.(request, s.bodyId);
  };
  /** The view leaves the lost craft for the menu's orbit, where a transit is planned from. */
  const leaveWreck = (): void => {
    owns = true;
    flown = null;
    deps.leaveFlight();
    hero = { ...hero, subject: 'earth', quiet: false, free: whole() };
    place(eyeFor(hero), [0, 0], null);
  };
  /** Back at the menu: the reverse of the way in, then the shell is told. */
  const riseToMenu = (): void => {
    const from = deps.flightCamera();
    if (!owns && from) lastPose = { positionRoot: from.positionRoot, qViewToRoot: from.qViewToRoot };
    owns = true;
    flown = null;
    deps.leaveFlight();
    hero = { ...hero, subject: 'earth', quiet: false, free: whole() };
    startGlide(() => {
      deps.leaveSeat();
      shell.left();
    });
    // The seat is left (U16: what then happens to the craft is what the flight menu stated; seatLeaving.ts, the one
    // rule a transit turned round follows too).
    if (seatToLeave({ kind: 'leave' }, snap?.activeVesselId ?? null, null) !== null) void leaveSeat(seatIn.universe, (m) => deps.reportError(`menu: ${m}`));
  };
  /** A resume: the seat is taken, then - once its session is in the picture - the view flies to wherever the ship is and the flight's rigs have it. */
  const resume = (vesselId: string): void => {
    // (A seat still to be let go is let go now: at the end of the glide it would be this one.)
    settleGlide();
    seatIn = deps.lobby;
    const name = seatIn.stores.ships.get().find((s) => s.vesselId === vesselId)?.name ?? null;
    const refused = (reason: string): void => {
      resuming = null;
      shell.flightEnded({ cause: 'resumeRefused', craftName: name, reason });
    };
    resuming = vesselId;
    seatIn.universe.attach(vesselId).then(
      (r) => {
        if (resuming !== vesselId) return;
        if (!r.ok) refused(r.reason);
        else {
          acknowledged.push(vesselId);
          deps.takeSeat(vesselId, name ?? 'Your ship');
        }
      },
      (e: unknown) => refused(e instanceof Error ? e.message : String(e)),
    );
  };
  const resumed = (vesselId: string): void => {
    resuming = null;
    flown = vesselId;
    owns = false;
    deps.handOver(cameraState(), reduced ? 0 : RESUME_BLEND_S, () => shell.handOver(), null, 'chase');
  };

  // The scrim rectangles of the menu's panels: one buffer, published once, written through the core's writer.
  let scrimBuffer: GPUBuffer | null = null;
  /** The rectangles the shell published while no renderer existed: handed over with the first frame. */
  let scrimWaiting: readonly ScrimRect[] | null = null;
  const publishScrim = (rects: readonly ScrimRect[]): void => {
    const renderer = snap ? deps.renderer() : null;
    if (!renderer) {
      scrimWaiting = rects;
      return;
    }
    scrimWaiting = null;
    if (rects.length === 0) {
      renderer.resources.reset('ui.scrimRects');
      return;
    }
    const { device } = renderer.context;
    scrimBuffer ??= device.createBuffer({ label: 'menu.scrimRects', size: UI_SCRIM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    writeScrimRects(device, scrimBuffer, rects);
    renderer.resources.publish('ui.scrimRects', scrimBuffer);
  };

  // THE MISSION RIDES ON THE SPAWN (`SpawnRequest.mission`, the session's round 3): a launch through the menu
  // carries the objectives of the definitions' mission for that vehicle from that site, when there is one, so
  // that every launch of it is a mission with its milestones. The shell builds the request; the mission is
  // added where the request leaves for the universe.
  const practice: ShellSession = {
    stores: deps.practice.stores,
    universe: {
      ...deps.practice.universe,
      spawn: (request) => {
        const mission = missionOf(request);
        return deps.practice.universe.spawn(mission !== null ? { ...request, mission } : request).then((seat) => {
          // What the shell does with the answer in the answer's own task (hooks: `spawnAnswerMs`): from here to the
          // microtask after the one its continuation runs in. (The session's own part is before this line.)
          const t = performance.now();
          queueMicrotask(() => queueMicrotask(() => (spawnAnswerMs = performance.now() - t)));
          return seat;
        });
      },
    },
  };
  const shell: Shell = createShell({
    root: deps.uiRoot,
    canvas,
    defs,
    format: { number: formatNumber, apsis: formatApsis, duration: formatDuration, deltaV: formatDeltaV, mass: formatMass },
    keys: {
      menu: MENU_BINDINGS,
      transit: TRANSIT_BINDINGS,
      flightMenu: DEFAULT_BINDINGS.filter((b) => b.action === 'flightMenu').map((b) => b.code),
      pilotList: DEFAULT_BINDINGS.find((b) => b.action === 'toggleRoster')?.code ?? null,
      label: keyLabel,
      flightHelp: keyHelpEntries(DEFAULT_BINDINGS, { flightMenu: true, actions: DEFERRED_ACTIONS }).map((e) => ({ group: e.group, keys: e.keys, text: e.text })),
    },
    lobby: deps.lobby,
    ...(deps.friends ? { friends: deps.friends } : {}),
    practice,
    publishScrim: (rects) => publishScrim(rects),
    boot: deps.boot,
    snapshot: () => snap,
    padLimitTolerance: { massShare: LIMIT_TOLERANCE, diameter: DIAMETER_TOLERANCE },
    capabilities,
    settings: deps.settings,
    identity: deps.identity,
    takeBack: () => deps.takeBack(),
    capacityReport: () => null,
    wallNow: () => Date.now(),
    captured: () => input.fullscreen,
    // What the stage draws now: the shell offers a hero's keys and cards only while it
    // is drawn, and says what is arriving meanwhile.
    heroShown: () => drawnStage(),
    reportError: deps.reportError,
    ...(deps.reducedMotion !== undefined ? { reducedMotion: deps.reducedMotion } : {}),
    ...(deps.uiScale !== undefined ? { uiScale: deps.uiScale } : {}),
    cards: deps.cards,
    project: (siteId, padId) => {
      const s = sites.find((x) => x.id === siteId);
      return s ? projectFixed(s, padFrame(s, padId), 1) : null;
    },
    projectGeo: (siteId, latDeg, lonDeg) => {
      const s = sites.find((x) => x.id === siteId);
      return s ? projectFixed(s, padFrameFixed(defs.bodies[s.bodyId]!.radius, latDeg, lonDeg, 0), 1.6) : null;
    },
    intent(i) {
      switch (i.kind) {
        case 'frame': {
          if (transit || asked || !owns) return;
          deps.focusMoved?.(i.vehicleId !== null && presentable.has(i.vehicleId) ? i.vehicleId : null, i.siteId, i.padId);
          // The turntable shows the display craft of the vehicle on a pad of the home site that nobody has, or the
          // craft the view follows when it is of that vehicle; a vehicle with neither is listed over the planet.
          const wanted = i.subject === 'turntable' && i.vehicleId !== null && presentable.has(i.vehicleId) ? i.vehicleId : null;
          const followed = wanted !== null && snap !== null && snap.vessels.some((v) => v.vehicleId === wanted && v.id === snap!.followedVesselId);
          const padId = wanted !== null && !followed ? (display?.vehicleId === wanted ? display.padId : displayPad(wanted)) : null;
          if (wanted !== null && padId !== null) display = { vehicleId: wanted, padId, explode: display?.vehicleId === wanted ? display.explode : 0, want: i.exploded ? 1 : 0 };
          const subject: HeroSubject = i.subject === 'flight' || (i.subject === 'turntable' && !followed && padId === null) ? 'earth' : i.subject;
          const next: Hero = { subject, siteId: i.siteId, padId: i.padId, vehicleId: i.vehicleId, quiet: i.quiet, free: i.free };
          // A new subject is glided to; the same subject in another free area only moves its target. The planet is
          // one subject with a framing per screen (the title, the hub, behind a reading panel): it is glided between them too.
          const reframed = subject === 'earth' && (next.quiet !== hero.quiet || Math.abs(next.free.x0 - hero.free.x0) + Math.abs(next.free.y0 - hero.free.y0) + Math.abs(next.free.x1 - hero.free.x1) + Math.abs(next.free.y1 - hero.free.y1) > 8);
          // (Another craft on the turntable is glided to as well: its distance is its own height's.)
          const recrafted = subject === 'turntable' && next.vehicleId !== hero.vehicleId;
          if (next.subject !== hero.subject || next.siteId !== hero.siteId || next.padId !== hero.padId || reframed || recrafted) startGlide();
          hero = next;
          return;
        }
        case 'transit':
          // (A transit begun under the turntable's cover sets off from the pose of the frame the cover holds.)
          leaveCover();
          seatIn = i.practice ? deps.practice : deps.lobby;
          if (!snap) {
            asked = { request: i.request, startView: startViewOf(i), vesselId: null, autopilot: false };
            deps.focusMoved?.(i.request.vehicleId, i.request.site, i.request.pad);
            return;
          }
          if (i.again) {
            leaveWreck();
            deps.leaveSeat();
          }
          // (The briefing's "YOU START" choice, once the intent carries it: request shell-menu-11.)
          startTransit(i.request, startViewOf(i));
          if (i.again && transit) {
            // From the hold over the pad: the dive from orbit was seen before the first launch.
            transit.u = holdProgress(transit.plan);
            transit.elapsed = TRANSIT_TURN_IN_S;
            transit.speed = 2.5;
          }
          return;
        case 'spawnAcknowledged':
          acknowledged.push(i.vesselId);
          if (asked) {
            asked.vesselId = i.vesselId;
            if (seatIn === deps.lobby) deps.takeSeat(i.vesselId, asked.request.name);
          }
          if (transit) {
            transit.acknowledged = true;
            transit.vesselId = i.vesselId;
            if (seatIn === deps.lobby) deps.takeSeat(i.vesselId, transit.request.name);
          }
          return;
        case 'riseBack':
          if (transit && i.reason === 'skip') transit.speed = 4;
          else if (asked) {
            if (i.reason === 'skip') return;
            const seat = asked.vesselId;
            asked = null;
            deps.leaveSeat();
            if (seat !== null) void leaveSeat(seatIn.universe, (m) => deps.reportError(`menu: ${m}`));
          } else if (transit) {
            // A transit turned round: the seat it was flying to, landed and never flown, is left by the Leave's own
            // command (seatLeaving.ts; B33: the pad then stood "Taken · by a briefing" for a craft nobody flew to).
            const seat = seatToLeave(i, snap?.activeVesselId ?? null, transit.vesselId);
            const held = seat ?? (seatIn === deps.lobby ? transit.vesselId : null);
            transit = null;
            startGlide(() => deps.leaveSeat());
            if (held !== null) void leaveSeat(seatIn.universe, (m) => deps.reportError(`menu: ${m}`));
          } else if (resuming !== null) {
            resuming = null;
            deps.leaveSeat();
          }
          return;
        case 'autopilot':
          if (transit) transit.autopilot = !transit.autopilot;
          else if (asked) asked.autopilot = !asked.autopilot;
          return;
        case 'leave':
          riseToMenu();
          return;
        case 'resume':
          resume(i.vesselId);
          return;
        case 'turntable':
          turntable.yaw += i.turn * (Math.PI / 6);
          turntable.zoom = Math.min(2.5, Math.max(0.45, turntable.zoom * 0.8 ** i.zoom));
          return;
        case 'motion':
          reduced = i.reduced;
          return;
        case 'context':
          input.setContext(i.context);
          return;
        case 'capture':
          if (i.on) void input.requestKeyboardCapture();
          else input.releaseKeyboardCapture();
          return;
        default:
          // 'watchPad' and 'trackShip': this page has no spectate view (`ShellDeps.spectate` is absent, so the menu offers neither).
          return;
      }
    },
  });

  shellMade = shell;
  const leftTitle = (): boolean => !['boot', 'gate', 'title'].includes(shell.machine.state().main);

  // (The server's rules arrive with the session: the crafts are judged under them a piece a frame, not in a key's handler.)
  const offRules = deps.lobby.stores.rules.subscribe(() => void warmAnalyses.push(...warmUnder(deps.lobby)));

  const transitFrame = (tr: TransitRun, dt: number, frameMs: number): void => {
    if (tr.vesselId !== null) {
      // The asked pad may have been taken meanwhile, and the craft stands on another: the flight turns to that one.
      const granted = grantedRequest(tr.request, tr.vesselId, seatIn.stores.pads.get());
      if (granted !== tr.request) {
        startTransit(granted, tr.startView);
        Object.assign(transit!, { acknowledged: tr.acknowledged, vesselId: tr.vesselId, speed: tr.speed });
        return transitFrame(transit!, dt, frameMs);
      }
    }
    const body = bodyOf(tr.site);
    const hold = holdProgress(tr.plan);
    const gates = deps.gates();
    const arrived = tr.vesselId === null || seatIn !== deps.lobby || deps.seated(tr.vesselId);
    const craftWaits = !tr.acknowledged || !arrived || !gates.ground || !gates.models;
    // (Looked at from just above the hold: a flight that finds its ground in does not stop there.)
    if (tr.ground === 'awaited' && tr.u > 0.9 * hold) {
      if (gates.sea && groundIn(deps.viewGround(tr.site.bodyId, padSurroundings(tr.site, tr.request.pad)))) tr.ground = 'in';
      else if (!transitMayWait(tr.plan, tr.elapsed)) tr.ground = 'late';
    }
    const gatesOpen = craftWaits || tr.ground === 'awaited';
    tr.holding = gatesOpen && tr.u >= hold;
    if (tr.holding) tr.holdAngle += 0.5 * DEG * dt;
    else {
      // The dive's first part crosses the night side under the menu orbit: nothing of its goal is in the picture
      // there, and it is flown faster (src/camera `transitPace`), eased over a fifth of a second.
      const inFrame = projectFixed(tr.site, padFrame(tr.site, tr.request.pad), 1) !== null;
      const pace = tr.u < hold ? transitPace(tr.plan, tr.night, inFrame, meter(), MENU_EXPOSURE) : 1;
      tr.pace += (pace - tr.pace) * Math.min(1, dt * 5);
      tr.u = Math.min(1, tr.u + (dt * tr.speed * tr.pace) / tr.plan.duration);
    }
    if (gatesOpen && tr.u > hold) tr.u = hold;
    const waiting = !tr.acknowledged ? 'Securing the range · waiting for the launch to be confirmed' : !arrived ? 'Joining your craft on the pad' : !gates.ground ? 'Loading the ground under the pad' : !gates.models ? 'Rolling the craft out' : !gates.sea ? 'Filling the sea by the pad' : 'Loading the ground around the pad';
    const words = tr.holding ? waiting : tr.u < hold ? null : 'Pad clear';
    shell.transitStatus(tr.autopilot ? [...(words !== null ? [words] : []), 'The autopilot flies from the pad'].join(' · ') : words, tr.holding);
    // At and below the hold the pad is in view: the exposure heads for what the meter reads there, so the
    // hand-over lands on the pad's settled exposure, by day or by night.
    if (tr.u >= hold) {
      const lead = belowHoldExposure(meter(), tr.night, MENU_EXPOSURE);
      if (!tr.metering) {
        tr.metering = true;
        tr.belowEv = lead;
      } else tr.belowEv += (lead - tr.belowEv) * Math.min(1, dt * 4);
    }
    const sample = transitSample(tr.plan, tr.u, tr.holdAngle);
    // The dive turns in: over its first seconds the view goes from where the menu looked onto the path's own direction.
    tr.elapsed += dt;
    const onPath = transitPose(body, sample);
    const turned = transitTurnIn(tr.elapsed);
    const pose: EyePose = turned < 1 ? { positionRoot: onPath.positionRoot, qViewToRoot: quat.normalize(quat.slerp(tr.q0, onPath.qViewToRoot, turned)) } : onPath;
    const fixed = rootToFixed(body, pose.positionRoot);
    if (tr.last) {
      tr.steps.push(v3.len(v3.sub(fixed, tr.last.fixed)));
      tr.bounds.push(transitPathLength(tr.plan, tr.last.u, tr.last.angle, tr.u, tr.holdAngle));
      tr.frameMs.push(frameMs);
    }
    tr.last = { u: tr.u, angle: tr.holdAngle, fixed };
    // The lens shift of the screen the flight left eases to none over its first second.
    const ease = smoother(Math.max(0, 1 - tr.steps.length / 60));
    place(pose, [tr.lens0[0] * ease, tr.lens0[1] * ease], tr.metering && tr.u > hold ? { targetEv100: tr.belowEv, rateEvPerS: 8 } : transitExposure({ startEv: tr.plan.startEv, padEv: tr.plan.padEv, startAltitude: tr.startAltitude }, sample.altitude, tr.night, meter(), MENU_EXPOSURE));
    if (tr.u >= 1) {
      transit = null;
      lastTransit = { ...tr, handOverEv: ev(), handOverTarget: meter(), handOverAt: performance.now() };
      flown = tr.vesselId;
      owns = false;
      // The flight's rigs take the view from the transit's last pose; the meter has the exposure from here.
      deps.handOver({ ...cameraState(), exposureHint: null }, reduced ? 0 : HAND_OVER_BLEND_S, () => undefined, missionOf(tr.request), tr.startView);
      if (tr.autopilot) deps.autopilotFromPad();
      shell.handOver();
    }
  };

  /**
   * The cover's step, at the head of a menu frame (see `cover`): begun for a turntable whose stage was never seen whole
   * on this page; 'arming' for the one frame that is kept, then 'held' with the camera at the turntable until the
   * stage there is whole (it is then seen, and the craft has arrived) or the hero is another (the camera goes on from
   * the held frame's pose).
   */
  /** What the cover still waits for, in words (the hooks). */
  const coverWaiting = (): string[] => {
    const vessel = hero.subject === 'turntable' ? turntableVessel(hero.vehicleId) : null;
    if (!vessel) return ['the craft'];
    const a = deps.stageArrival();
    const g = deps.viewGround(vessel.bodyId, groundPoints(vessel));
    const out: string[] = [];
    if (cover?.phase !== 'held') out.push('the cover');
    if (a.vesselsWaiting > 0) out.push(`the craft's parts (${a.partsBuilding} building)`);
    if (a.mapsUnseen > 0) out.push(`maps not on screen (${a.mapsUnseen})`);
    if (!a.seaIn) out.push('the near sea');
    if (!groundIn(g)) out.push(`the ground under the pad (${g.settled.filter(Boolean).length} of ${g.settled.length} places)`);
    if (g.scalesShown < g.scalesNeeded) out.push(`the ground's material scales (${g.scalesShown} of ${g.scalesNeeded})`);
    // (Not waited for: the view's other tiles, which refine in place.)
    if (g.resident < g.wanted) out.push(`refining: the view's tiles (${g.resident} of ${g.wanted})`);
    if (arriving) out.push('the exposure');
    return out;
  };
  /** The cover is left before its stage was whole (another hero, a transit): the view goes on from the pose of the frame it held. */
  const leaveCover = (): void => {
    if (!cover) return;
    if (cover.phase === 'held' && cover.from) lastPose = cover.from;
    cover = null;
    coverCounts.left++;
  };
  const stepCover = (): void => {
    const vessel = hero.subject === 'turntable' ? turntableVessel(hero.vehicleId) : null;
    const key = vessel ? turntableKey(vessel) : null;
    if (cover && cover.key !== key) {
      leaveCover();
      startGlide();
    }
    if (!cover && vessel && key !== null && !stageSeen.has(key)) {
      cover = { phase: 'arming', key, from: lastPose };
      return;
    }
    if (cover?.phase === 'arming') {
      cover.phase = 'held';
      arriving = true;
      return;
    }
    if (cover?.phase === 'held' && vessel && turntableStage(vessel).whole) {
      stageSeen.add(cover.key);
      cover = null;
      heroArrived = true;
      coverCounts.whole++;
    }
  };

  const menuFrame = (dt: number): void => {
    const earth = bodyOf(site);
    stepCover();
    if (cover) {
      // Under cover: 'arming' keeps the camera where it is for the frame that is kept; 'held' puts it at the turntable.
      const turntable = cover.phase === 'held' ? turntablePose(hero) : null;
      glide = null;
      settleGlide();
      if (turntable) place(turntable, lensFor(hero), heroHint(hero));
      else place(current(), lens, heroHint(hero));
      return;
    }
    let target = eyeFor(hero);
    const shift = lensFor(hero);
    // The turntable's pose comes with its craft (the planet is framed until the craft's ground is in): A GLIDE WHOSE
    // TARGET CHANGES SO ON ITS WAY IS FLOWN ON FROM WHERE THE CAMERA IS to the new target, never jumped (the quiet
    // warm visit of run q5: the craft came 0.24 to 0.46 s into the glide to "Choose a craft"). Without a glide the
    // change is the stage's cross-fade (stageFade.ts).
    // (Builder 7, item 2: ANY change of the glide's target on its way - the craft on the turntable changed, the pad
    // or the site changed, the turntable's pose come or gone - is flown on from where the camera is. A target that
    // changed under the glide was a jump of k times the change in one frame: tens of metres beside the pad.)
    const posed = hero.subject !== 'turntable' || turntablePose(hero) !== null;
    const targetId = `${hero.subject}|${hero.siteId ?? ''}|${hero.padId ?? ''}|${hero.subject === 'turntable' ? (hero.vehicleId ?? '') : ''}|${posed ? 1 : 0}`;
    if (glide && targetPosed !== null && targetId !== targetPosed && lastPose) glide = { from: lastPose, fromLens: lens, t: 0 };
    targetPosed = targetId;
    if (opening.phase !== 'done' && hero.subject === 'earth') {
      // The opening move: from the bearing of a dive to the home pad round to the menu's own framing.
      const first = transitPose(earth, transitSample(planTo(site, homePad.id, BRIEFING_STACK_HEIGHT, rootToFixed(earth, target.positionRoot), 0, 0), 0));
      target = { positionRoot: target.positionRoot, qViewToRoot: quat.normalize(quat.slerp(target.qViewToRoot, first.qViewToRoot, smoother(opening.k))) };
    }
    if (glide) {
      glide.t += reduced ? 1 : dt / GLIDE_S;
      const k = smoother(Math.min(1, glide.t));
      const from = glide.from;
      // Across the globe the camera rises on the way (two sites half a world apart are not flown between through the ground).
      const ra = v3.sub(from.positionRoot, earth.rRoot);
      const rb = v3.sub(target.positionRoot, earth.rRoot);
      const arc = Math.acos(Math.min(1, Math.max(-1, v3.dot(v3.normalize(ra), v3.normalize(rb)))));
      const lift = Math.max(0, Math.log(radius * (1 + 0.35 * arc)) - Math.max(Math.log(v3.len(ra)), Math.log(v3.len(rb))));
      const pose = mixAbout(earth.rRoot, from, target, k, lift);
      place(pose, [glide.fromLens[0] + (shift[0] - glide.fromLens[0]) * k, glide.fromLens[1] + (shift[1] - glide.fromLens[1]) * k], heroHint(hero));
      if (glide.t >= 1) {
        glide = null;
        settleGlide();
      }
    } else place(target, shift, heroHint(hero));
  };

  return {
    shell,
    get owns() {
      return owns;
    },
    get opened() {
      return opening.phase === 'done';
    },
    get flightMenuOpen() {
      return shell.machine.state().main === 'flightMenu';
    },
    get leftTitle() {
      return leftTitle();
    },
    viewSettled() {
      if (opening.phase === 'warm') opening.phase = 'settle';
    },
    vehicleFacts(vehicle) {
      const caps = [deps.practice, deps.lobby].map((x) => analyses.get(x.stores.rules.get())?.get(vehicle.id)).find((x) => x !== undefined);
      return caps ? { massWet: caps.massWet, diameter: caps.diameter, height: caps.height } : null;
    },
    get awaitedAt() {
      if (!transit || (transit.vesselId !== null && deps.seated(transit.vesselId))) return null;
      return fixedToRoot(bodyOf(transit.site), padFrame(transit.site, transit.request.pad).position);
    },
    get inTransit() {
      return transit !== null || asked !== null;
    },
    get joining() {
      return transit !== null || asked !== null || resuming !== null;
    },
    stageMayChange() {
      return owns && transit === null && glide === null && lastStage !== '' && lastStage !== askedKey();
    },
    stageHeld() {
      return owns && transit === null && cover !== null && cover.phase === 'held';
    },
    get heroArrived() {
      return heroArrived;
    },
    afterRender() {
      const now = stageKey(drawnStage());
      // (The end of a cover is a change of the stage, whole or left: the frame it held is blended away.)
      const held = owns && transit === null && cover !== null && cover.phase === 'held';
      const uncovered = coverShown && !held;
      coverShown = held;
      // (A cover's beginning is no change of what is seen: its first frame is the one kept for it - item 2's second
      // flight found a craft changed for one of another class, its pad another, cut: the turntable drawn before it
      // read as a change into the cover, and nothing was kept to hold.)
      const changed = uncovered || (cover === null && lastStage !== '' && now !== lastStage && owns && transit === null && glide === null);
      lastStage = now;
      return changed;
    },
    get holding() {
      return transit !== null && transit.holding;
    },
    openingChoice() {
      const vehicle = offeredVehicles(defs)[0];
      if (!vehicle) return null;
      const { stores } = chosen();
      const rules = stores.rules.get();
      const caps = capabilities(vehicle, rules);
      // (The pads' states are stated against the lobby's live tick, else the snapshot's: as the shell reads them.)
      const liveTick = stores.presence.get().lobbies[0]?.liveTick ?? snap?.time.liveTick ?? 0;
      const fit = { massWet: caps.massWet, diameter: caps.diameter, rules, tolerance: { massShare: LIMIT_TOLERANCE, diameter: DIAMETER_TOLERANCE } };
      const pad = recommendedPad(sitesIn(defs), stores.pads.get(), caps.padClass, liveTick, fit);
      return pad ? { vehicleId: vehicle.id, site: pad.site, pad: pad.pad } : null;
    },
    turntablePads: () => turntablePads(),
    rehearsalLaunch() {
      const id = Object.keys(defs.scenarios)
        .sort()
        .find((x) => {
          const s = defs.scenarios[x]!;
          return isMissionScenario(s) && s.site === site.id && presentable.has(s.vehicle);
        });
      const mission = id !== undefined ? defs.scenarios[id]! : null;
      // (The mission's craft is one the menu shows: its name from the menu's own list, not from the definitions' table.)
      const vehicle = mission ? shown.get(mission.vehicle) : undefined;
      if (!mission || !vehicle) return null;
      return { vehicleId: vehicle.id, site: site.id, pad: mission.pad ?? homePad.id, slot: { kind: 'live' }, name: vehicle.name, mission: mission.id };
    },
    present(snapshot, realDt) {
      // (No display craft in the boot's frames: run a3 named what is made at the first turntable, and it is not
      // the craft's - the ocean's four shader modules and pipelines, made when the sea is first seen from low
      // down. A craft in the scene during the boot reached none of them.)
      if (!display) return snapshot;
      // The display craft stands while the turntable is the hero and until the camera has left it (a glide away
      // from the pad still sees it); a transit and a flight have none.
      if (!owns || transit || (hero.subject !== 'turntable' && glide === null)) {
        display = null;
        return snapshot;
      }
      const step = Math.max(0, realDt) / EXPLODE_S;
      display.explode = display.explode < display.want ? Math.min(display.want, display.explode + step) : Math.max(display.want, display.explode - step);
      const craft = displayCraft(snapshot, display);
      if (!craft) return snapshot;
      // (Every pad of the craft's class taken: the display craft stands on the first of them all the same, and the
      // craft of the universe that stands there is not drawn meanwhile - never two crafts through each other.)
      const occupant = occupantOf(display.padId);
      return { ...snapshot, vessels: [...(occupant !== null ? snapshot.vessels.filter((v) => v.id !== occupant) : snapshot.vessels), craft] };
    },
    frame(snapshot, realDt, frameMs) {
      // A new ROOT origin (another sphere of influence, or another session): what is held from the old frame is held
      // over the ground it was over, so that a flight's end and a ship's return are flown and not cut.
      if (snapshot.frame.epoch !== lastEpoch) {
        lastEpoch = snapshot.frame.epoch;
        const before = snap?.bodies.find((x) => x.id === site.bodyId);
        const now = snapshot.bodies.find((x) => x.id === site.bodyId);
        if (before && now) {
          const turn = quat.mul(now.qFixedToRoot, quat.conj(before.qFixedToRoot));
          const over = (p: EyePose): EyePose => ({ positionRoot: fixedToRoot(now, rootToFixed(before, p.positionRoot)), qViewToRoot: quat.normalize(quat.mul(turn, p.qViewToRoot)) });
          if (lastPose) lastPose = over(lastPose);
          if (glide) glide.from = over(glide.from);
          if (cover?.from) cover.from = over(cover.from);
          if (transit) transit.q0 = quat.normalize(quat.mul(turn, transit.q0));
        }
      }
      snap = snapshot;
      if (scrimWaiting) publishScrim(scrimWaiting);
      if (!owns) return null;
      if (asked) {
        const { request, startView, vesselId, autopilot } = asked;
        asked = null;
        startTransit(request, startView);
        Object.assign(transit!, { acknowledged: vesselId !== null, vesselId, autopilot });
      }
      orbitT += realDt;
      if (opening.phase === 'settle') {
        // Less motion: the view is on the menu's framing at once (the warm look has done its work).
        opening.k = reduced ? 0 : Math.max(0, opening.k - realDt / OPENING_S);
        if (opening.k === 0) opening.phase = 'done';
      }
      // The turntable turns by itself by day only (by night the lamps bloom while the camera moves).
      if (hero.subject === 'turntable' && turntableDrifts(isNight(site), reduced)) turntable.drift += realDt * 3 * DEG;
      if (resuming !== null && deps.seated(resuming)) resumed(resuming);
      else if (transit) transitFrame(transit, realDt, frameMs);
      else {
        if (resuming !== null) shell.transitStatus('Joining your ship', true);
        menuFrame(realDt);
      }
      return owns ? cameraState() : null;
    },
    update(realDt, flightMenuPressed) {
      // The flight table's `flightMenu` (Esc, P) opens the menu over the flight; in the menu and the transit the keys are the shell's.
      if (flightMenuPressed && shell.hooks().main === 'flight') shell.openFlightMenu();
      // One piece of the analyses a frame, from the shell's first frame on (the boot's frames, behind the title).
      warmAnalyses.shift()?.();
      if (!snap && (asked || resuming !== null)) {
        const words = resuming !== null ? 'Joining your ship' : asked!.vesselId === null ? 'Securing the range · waiting for the launch to be confirmed' : 'The craft is on its pad · preparing the view';
        shell.transitStatus(asked?.autopilot ? `${words} · The autopilot flies from the pad` : words, true);
      }
      // (The look along the first dive's bearing is the title's: a player who has left it is shown the menu's own framing.)
      if (opening.phase === 'warm' && snap && leftTitle()) opening.phase = 'settle';
      shell.update(realDt);
      if (deps.comeBack.flight !== null) takeUpAgain(deps.comeBack.flight, realDt);
      const seat = !owns && snap ? snap.vessels.find((v) => v.id === snap!.activeVesselId) : undefined;
      if (seat) lastFlown = { vehicleId: seat.vehicleId, name: seat.name };
    },
    endFlight(end) {
      shell.flightEnded(end);
    },
    flyAgain() {
      if (lastFlown) shell.flyAgain(lastFlown);
    },
    hooks: () => ({
      ...shell.hooks(),
      owns,
      opening: opening.phase,
      flown,
      acknowledged: acknowledged.slice(),
      // (A stage under cover is still arriving: what is seen is the frame the cover holds.)
      hero: { ...hero, lens, gliding: glide !== null, arriving: (arriving || cover !== null) && !transit && owns },
      // (With the classes of the craft and of its pad: a craft stands on a pad of its own class, request app-integration-42.)
      display: display ? { ...display, craftClass: classOf(display.vehicleId), padClass: padsOf(site).find((p) => p.id === display!.padId)?.class ?? null, occupantHidden: occupantOf(display.padId) } : null,
      // What the stage draws (the shell's `heroShown`) and the stage's cross-fades.
      heroShown: drawnStage(),
      stageFade: deps.fadeStats?.() ?? null,
      // The turntable's arrival under cover (builder 7): its phase, what it waits for, the turntables seen whole.
      cover: cover ? { phase: cover.phase, key: cover.key, waiting: coverWaiting() } : null,
      covers: { ...coverCounts, seen: [...stageSeen] },
      heroArrived,
      spawnAnswerMs,
      sites: sites.map((s) => ({ id: s.id, name: s.name, pads: padsOf(s).map((p) => ({ id: p.id, name: p.name, class: p.class })) })),
      homeSite: site.id,
      homePad: homePad.id,
      transit: transit ? { u: transit.u, holding: transit.holding, acknowledged: transit.acknowledged, site: transit.request.site, pad: transit.request.pad } : null,
      lastTransit: lastTransit ? { steps: lastTransit.steps.slice(), bounds: lastTransit.bounds.slice(), frameMs: lastTransit.frameMs.slice(), handOverEv: lastTransit.handOverEv, handOverTarget: lastTransit.handOverTarget, secondsSince: (performance.now() - lastTransit.handOverAt) / 1000, evNow: ev(), site: lastTransit.request.site, pad: lastTransit.request.pad, startView: lastTransit.startView, ground: lastTransit.ground } : null,
      sun: snap ? { elevationDeg: sunElevation(site), night: isNight(site) } : null,
      context: input.context,
    }),
    dispose() {
      offRules();
      shell.dispose();
      scrimBuffer?.destroy();
    },
  };
}
