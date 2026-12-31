/**
 * Help for the pilot in the seat, between the frame loop and the HUD: SAS and fine control on at hand-over, the launch
 * guide's card, the autopilot to orbit, and a second thought before a key press that would ruin the flight. It reads
 * snapshots and acts through the player's own controls and commands, so it works on any `FlightSession`.
 */
import type { ButtonAction, ControlInputs } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { ClientStores, FlightSession } from '@/core/contracts/session';
import type { PartSnapshot, SimSnapshot } from '@/core/contracts/sim';
import { bendingAngle } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { VehicleCapabilities } from '@/core/contracts/vehicle';
import { keyLabel, type AxisBinding, type Binding, type FlightInputFrame, type UiAction } from '@/input';
import { quat } from '@/core/math/quat';
import { crewOf, DOUBT, fallIsSurvivable, fallNow, SCALE_HEIGHT } from '@/pilot/ascentLaw';
import { LOW_ORBIT } from '@/pilot/generic/ascent';
import { GUIDE_STAGES, isReturn, LaunchGuide, type GuideAct, type GuideAdvice, type StickKey } from '@/pilot/launchGuide';
import { besidePlane, launchWindow } from '@/pilot/launchPlane';
import { OrbitAutopilot } from '@/pilot/orbitAutopilot';
import { utOfTick } from '@/sim/clock';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { formatDuration, type GuideAutopilotView, type GuideCardView } from '@/ui';
import { newTrip, nextGoals, transferDeltaV } from './goals';

export const GUIDE_PREFS_KEY = 'fto.guide.v1';

export interface AssistOptions {
  defs: DefLibrary;
  session: Pick<FlightSession, 'peek' | 'setControls' | 'commands'>;
  bindings: readonly Binding[];
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  notify(message: string, tone?: 'caution' | 'info'): void;
  /** What broke of the ship while it still flies (null: nothing). */
  damage?(): { cause: string } | null;
  /** The throttle lever of the keyboard's controller: it starts where the autopilot left it. */
  setThrottle(value: number): void;
  /** The goals' desk, where the game has goals for this flight: its button and its card stand before the assist's own. */
  goals?: GoalAssist;
  /** What the universe says of the pilot's ships, and its rules. */
  stores(): { ships: Pick<ClientStores['ships'], 'get'>; rules: Pick<ClientStores['rules'], 'get'> };
}

export interface GoalAssist {
  /** The button; undefined: there are no goals here. */
  readonly button: GuideAutopilotView | null | undefined;
  /** The card while a goal is flown (null: it needs none); undefined: none is. */
  readonly card: GuideCardView | null | undefined;
  /** `byKey`: the keys go into what it opens. */
  press(byKey?: boolean): void;
  /** The card is put away. */
  putAway(): void;
  /** The assist's own pilot has the ship now: no goal is flown or shown beside it. */
  giveWay(): void;
}

export interface FlightAssist {
  /** Before the controller maps the frame: the assist's keys, a take-over by a flight key, a press that ruins the flight held back. */
  input(f: FlightInputFrame, s: SimSnapshot): FlightInputFrame;
  /** The player's controls of this frame; true when the autopilot flies and they are not to be sent. */
  takes(controls: ControlInputs): boolean;
  /** The autopilot's control tick while it flies, else undefined. */
  readonly onControlTick: (() => void) | undefined;
  /** After the advance. `flying`: the player has the ship (not the menu, not the scripted pilot). */
  update(s: SimSnapshot, realDt: number, flying: boolean): void;
  readonly card: GuideCardView | null;
  readonly autopilot: GuideAutopilotView | null;
  toggleGuide(open?: boolean): void;
  toggleAutopilot(): void;
  /** The autopilot takes the next ship as soon as the player has it. */
  autopilotOnBoard(): void;
}

/** Seconds between two requests for the SAS and fine control on the pad, and how many are made: over a network the first may find no seat yet. */
const READY_RETRY = 0.5;
const READY_TRIES = 20;
/** An abort pressed again within this long, s, is the same press. */
const SAME_PRESS = 2;
/** A second press within this long, s, is meant: whoever reads the question first is slow. */
const CONFIRM_TIME = 8;
/** Propellant share above which the tank in use is not to be dropped by accident. */
const FULL_TANK = 0.05;

/** Seconds between two readings of the card: text that changes faster cannot be read. */
const CARD_PERIOD = 0.1;
/** Seconds between two looks at whether a broken ship can still reach orbit. */
const REACH_PERIOD = 1;
/** A ship is called lost to orbit after its shortfall has stood for this long, s. */
const SHORT_FOR = 5;
/** The card tells of the break for this long before the guide goes on, s. */
const BREAK_NEWS = 4;
/** A piece that turns faster than this, rad/s, is not steered by anybody. */
const SPINS = 0.5;

/** Keys that mean "I fly now" while the autopilot does. */
const TAKES_OVER: ReadonlySet<string> = new Set<ButtonAction>(['stage', 'abort', 'throttleFull', 'throttleCut', 'toggleSas', 'toggleRcs']);
const takesOver = (a: string): boolean => TAKES_OVER.has(a) || a.startsWith('sas:');

const STICK: Record<StickKey, { action: AxisBinding['action']; sign: 1 | -1 }> = {
  pitchUp: { action: 'pitch', sign: 1 },
  pitchDown: { action: 'pitch', sign: -1 },
  yawRight: { action: 'yaw', sign: 1 },
  yawLeft: { action: 'yaw', sign: -1 },
};

export function keyOf(bindings: readonly Binding[], action: ButtonAction | UiAction): string | null {
  const b = bindings.find((x) => x.kind === 'button' && x.action === action && !x.requiresKeyboardLock);
  return b ? keyLabel(b.code) : null;
}

/** The key that pushes a lever one way (null: unbound). */
export function axisKeyOf(bindings: readonly Binding[], action: AxisBinding['action'], sign: 1 | -1): string | null {
  const b = bindings.find((x) => x.kind === 'axis' && x.action === action && Math.sign(x.value) === sign && !x.requiresKeyboardLock);
  return b ? keyLabel(b.code) : null;
}

/** The player's own keys for an act of the guide. */
export function keysOfAct(bindings: readonly Binding[], act: GuideAct): GuideCardView['key'] {
  const axis = (action: AxisBinding['action'], sign: 1 | -1): string | null => axisKeyOf(bindings, action, sign);
  const one = (verb: 'Press' | 'Hold' | 'Tap', label: string | null): GuideCardView['key'] => (label === null ? null : { verb, caps: [label] });
  switch (act.kind) {
    case 'throttle':
      return one('Press', keyOf(bindings, act.lever === 1 ? 'throttleFull' : 'throttleCut'));
    case 'throttleUp':
      return one('Tap', axis('throttleRate', 1));
    case 'throttleDown':
      return one('Tap', axis('throttleRate', -1));
    case 'stage':
      return one('Press', keyOf(bindings, 'stage'));
    case 'abort':
      return one('Press', keyOf(bindings, 'abort'));
    case 'sasOn':
      return one('Press', keyOf(bindings, 'toggleSas'));
    case 'fineOn':
      return one('Press', keyOf(bindings, 'toggleFineControl'));
    case 'rcsOn':
      return one('Press', keyOf(bindings, 'toggleRcs'));
    case 'sas':
      return one('Press', keyOf(bindings, `sas:${act.mode}`));
    case 'roll':
      return one('Hold', axis('roll', act.way));
    case 'steer':
      return one(act.hold ? 'Hold' : 'Tap', axis(STICK[act.key].action, STICK[act.key].sign));
  }
}

/** The share of propellant the next stage press would throw away; null when it wastes nothing. */
export function wastedTank(s: SimSnapshot): number | null {
  const { nextStage, stages } = s.staging;
  const inUse = stages.slice(0, nextStage).findLast((x) => x.thrustVac > 0);
  const left = stages[nextStage]?.actionKinds.includes('decouple') ? (inUse?.propellantFraction ?? 0) : 0;
  return left > FULL_TANK ? left : null;
}

/** Where a ship stays without its engines: nothing there is in such a hurry that an abort could not be asked about. */
const STAYS: ReadonlySet<string> = new Set(['orbiting', 'escaping', 'landed', 'splashed']);

/** A ship that is back on the ground this long after its engines stop, s, leaves nobody the time to light them again. */
const FALL_TIME = 15;

/** The ship has just left the ground, and without its engines it is back there before a hand can do anything about it. */
function fallsBack(s: SimSnapshot, gravity: number): boolean {
  const { verticalSpeed: up, altitudeRadar, throttle } = s.readouts;
  const ship = s.vessels.find((v) => v.id === s.activeVesselId);
  return ship?.situation === 'flying' && throttle > 0 && up > 1 && (up + Math.sqrt(up * up + 2 * gravity * Math.max(0, altitudeRadar))) / gravity < FALL_TIME;
}

/** The load of the air on a ship across it at the speed of sound, Pa rad for each Pa of its pressure: engines seldom push one through that. */
const SONIC_LOAD = (1.4 / 2) * (Math.PI / 2);

/** A nose has come round across the airflow after about this long, s. */
const COMES_ROUND = 8;

/**
 * The nose turns out of the airflow, or through it to its other end, where the air breaks the ship (`limit`: what its weakest
 * joint takes, Pa rad): surely, in a climb, or maybe, where the ship falls or drifts and has no thinner air to wait for.
 */
function tearsApart(mode: string, s: SimSnapshot, limit: number): 'surely' | 'maybe' | null {
  const { dynamicPressure, angleOfAttack: now, verticalSpeed, throttle } = s.readouts;
  const { markers } = s.navball;
  const to = mode in markers ? markers[mode as keyof typeof markers] : null;
  const ship = s.vessels.find((v) => v.id === s.activeVesselId);
  if (!to || !ship || limit === Infinity) return null;
  const off = v3.angle(markers.prograde, to);
  // (A turn from one end of the airflow to the other meets it from the side on its way, and a ship that falls meets thicker air every second.)
  const most = now < Math.PI / 2 !== off < Math.PI / 2 ? Math.PI / 2 : Math.max(bendingAngle(now), bendingAngle(off));
  if (most <= bendingAngle(now)) return null;
  const thicker = Math.exp((COMES_ROUND * Math.max(0, -verticalSpeed)) / SCALE_HEIGHT);
  // (A ship that has just lifted off is slow, but not for long.)
  const gathers = (ship.situation === 'prelaunch' || ship.situation === 'flying') && off > Math.PI / 4 && ship.aero.pressure * thicker * SONIC_LOAD > limit;
  const across = dynamicPressure * thicker * most > limit;
  if (!gathers && !across) return null;
  return ship.situation === 'prelaunch' || (verticalSpeed >= 0 && (across || throttle > 0)) ? 'surely' : 'maybe';
}

/** A nose that turns further than this, rad, pushes a climbing ship somewhere else than on to orbit. */
const TURNS_AWAY = Math.PI / 3;

/** The nose turns away from where the running engines are to push a ship that is on its way to orbit. */
function turnsAway(mode: string, s: SimSnapshot): boolean {
  const { markers } = s.navball;
  const to = mode in markers ? markers[mode as keyof typeof markers] : null;
  return to !== null && s.readouts.throttle > 0 && v3.angle(NOSE, to) > TURNS_AWAY;
}
const NOSE = v3.new(0, 1, 0);

/** What an abort takes from the ship as it is now: all but the capsule, the engines of the stage in use, or nothing (null). */
export function abortTakes(defs: DefLibrary, s: SimSnapshot): 'ship' | 'engines' | null {
  const ship = s.vessels.find((v) => v.id === s.activeVesselId);
  const actions = (ship && defs.vehicles[ship.vehicleId]?.abort) ?? [];
  const has = (id: string, is: (m: PartSnapshot['modules'][number]) => boolean): boolean => ship!.parts.some((p) => p.instanceId === id && p.modules.some(is));
  if (actions.some((a) => a.kind === 'decouple' && has(a.part, (m) => m.type === 'decoupler' && !m.fired))) return 'ship';
  return actions.some((a) => a.kind === 'shutdownEngines' && a.parts.some((id) => has(id, (m) => m.type === 'engine' && m.active))) ? 'engines' : null;
}

/** What the ship at hand makes of a press. */
export interface AtHand {
  /** It is on its way up to orbit. */
  climbs: boolean;
  abortTakes: 'ship' | 'engines' | null;
  /** A tank with something left in it is not to go now. */
  keepsTanks: boolean;
  /** Of the world the ship is at, m/s^2. */
  gravity: number;
  /** What the ship takes of the air before it breaks, Pa rad. */
  airLoad: number;
}

/** A hold that breaks the ship as it flies now, whoever means it: null when it bears it, or may. */
export function breaks(action: ButtonAction, s: SimSnapshot, airLoad: number): string | null {
  return action.startsWith('sas:') && tearsApart(action.slice(4), s, airLoad) === 'surely' ? 'The air is too thick to turn that way: the ship would break. Wait until it has climbed higher.' : null;
}

/** What a press would ruin, in words that end before the key is named again; null when it is as good as any. */
export function ruins(action: ButtonAction, s: SimSnapshot, { climbs, abortTakes: takes, keepsTanks, gravity, airLoad }: AtHand): string | null {
  if (action.startsWith('sas:')) {
    const mode = action.slice(4);
    if (tearsApart(mode, s, airLoad) !== null) return 'The air is so thick here that the ship can break when it turns that way.';
    return climbs && turnsAway(mode, s) ? 'The nose would turn away from your way to orbit, and the engines push where it points.' : null;
  }
  if (action === 'abort') {
    if (takes === null || !STAYS.has(s.vessels.find((v) => v.id === s.activeVesselId)?.situation ?? '')) return null;
    return `The ship is safe where it is, and an abort ${takes === 'ship' ? 'leaves you only the capsule' : 'switches the engines of this stage off for good'}.`;
  }
  if (action === 'throttleCut') return fallsBack(s, gravity) ? 'The ship is still so low that it would fall back to the ground.' : null;
  if (action !== 'stage') return null;
  if (s.staging.stages[s.staging.nextStage]?.actionKinds.includes('deployParachute')) {
    const light = s.readouts.chuteEnvelope;
    return light === null ? 'There is no air here: the parachutes would be lost.' : light === 'unsafe' ? 'The parachutes would tear off: too high or too fast.' : null;
  }
  const left = keepsTanks ? wastedTank(s) : null;
  return left === null ? null : `The tank in use is still ${Math.round(left * 100)} % full, and this press drops it.`;
}

/** A climb this close to the plane of what is targeted, rad, is steered into it. */
const IN_PLANE = Math.PI / 90;
/** A pad this close to it, rad, or going away from it, is not kept waiting: the climb makes up for the rest. */
const AS_GOOD_AS_IN_PLANE = Math.PI / 360;
/** A launch leaves this long before its time on the pad is over, s. */
const PAD_MARGIN = 20;
/** What a ship is to have left in orbit to meet another one there, m/s. */
const MEETING = 500;

/** The way to the plane of the target's orbit. */
interface Aim {
  /** What the player is told of it. */
  says: string;
  /** The plane, where the climb is to end in it, with what is to be left for what comes next, m/s. */
  normal: Vec3 | null;
  keeps: number;
  /** Seconds until the pad comes under it, where that is worth the wait. */
  wait: number | null;
}

/** How a climb from here ends in the plane of the target's orbit, or why it does not; null without such a target. `stay`: for how long the ship may stand on its pad yet, s. */
function aimOf(defs: DefLibrary, s: SimSnapshot, v: SimSnapshot['vessels'][number], stay: number): Aim | null {
  const target = s.readouts.target;
  const body = s.bodies.find((b) => b.id === v.bodyId);
  const mu = defs.bodies[v.bodyId]?.mu;
  if (!target || !body || mu === undefined) return null;
  const { ref } = target;
  const vesselId = ref.kind === 'vessel' ? ref.id : ref.kind === 'port' ? ref.vesselId : null;
  const other = s.vessels.find((x) => x.id === vesselId && x.bodyId === v.bodyId && (x.situation === 'orbiting' || x.situation === 'suborbital'));
  const orbit = ref.kind === 'body' && defs.bodies[ref.id]?.parent === v.bodyId ? s.bodies.find((b) => b.id === ref.id)?.orbit : null;
  const normal = orbit ? orbit.W : other ? v3.normalize(v3.cross(other.r, other.v)) : null;
  if (!normal) return null;
  const keeps = orbit ? transferDeltaV(mu, v3.len(v.r), orbit.a) : MEETING;
  const off = (why: string): Aim => ({ says: `This climb does not end in the plane of the orbit of ${target.name}${why}.`, normal: null, keeps, wait: null });
  const into = (wait: number | null): Aim => ({ says: `This climb is to end in the plane of the orbit of ${target.name}.`, normal, keeps, wait });
  const near = Math.abs(besidePlane(v.r, normal));
  const onPad = v.situation === 'prelaunch';
  if (v3.dot(v3.cross(v.r, v.v), normal) <= 0) return off(onPad ? ': it goes round the other way' : '');
  if (!onPad) return near < IN_PLANE ? into(null) : off('');
  const pole = quat.rotate(body.qFixedToRoot, { x: 0, y: 0, z: 1 });
  const { wait, offset } = launchWindow({ r: v.r, pole, rate: v3.dot(body.spinRoot, pole), normal, speed: 1 });
  if (near > AS_GOOD_AS_IN_PLANE && offset < AS_GOOD_AS_IN_PLANE && wait < stay) return into(wait);
  if (near < IN_PLANE) return into(null);
  return off(offset < IN_PLANE ? `: this pad passes under it in ${formatDuration(wait)}` : ': no launch from this pad does');
}

export function createFlightAssist(o: AssistOptions): FlightAssist {
  const { defs, session, bindings } = o;
  let open = true;
  try {
    open = o.storage?.getItem(GUIDE_PREFS_KEY) !== 'hidden';
  } catch {
    // (A browser that refuses its storage shows the guide.)
  }

  let shipId: string | null = null;
  let autopilotAsked = false;
  let guide: LaunchGuide | null = null;
  let advice: GuideAdvice | null = null;
  let inOrbit = false;
  let snapshot: SimSnapshot | null = null;
  let ready = { settled: true, tries: 0, wait: 0 };
  /** The assist, not the player, switched fine control on: it hands the full stick back in orbit. */
  let gentle = false;
  let asked: { about: string; until: number } | null = null;
  let clock = 0;
  let card: GuideCardView | null = null;
  let cardDue = 0;
  /** Whether what is left of a broken ship can still reach orbit; looked at again when `due`. */
  let reach = { can: false, due: 0 };
  /** Since when even the best climb with what is left falls short of orbit by more than a look ahead can be wrong; looked at when `due`. */
  let short = { since: Infinity, due: 0 };
  let brokeAt: number | null = null;
  /** The guide has led the ship on its way down. */
  let comingDown = false;
  /** The planned burn is flown, and the engines still run. */
  let burnDone = false;
  /** What the ship takes of the air before it breaks, Pa rad. */
  let airLoad = Infinity;
  /** Since when this ship is under the pilot. */
  let boardedAt = 0;
  /** What the autopilot waits for on the pad. */
  let aim: Aim | null = null;
  /** When the player was told that the crew would not live through an abort at once. */
  let warnedAt: number | null = null;
  let trip = newTrip();
  const air = Object.fromEntries(Object.values(defs.bodies).flatMap((b) => (b.atmosphere ? [[b.id, b.atmosphere.simTop]] : [])));
  const analyses = new Map<string, VehicleCapabilities>();

  const pilot = new OrbitAutopilot(session, (end, lever) => {
    o.setThrottle(lever);
    o.notify(end.text, end.kind === 'gaveUp' ? 'caution' : 'info');
  }, (text) => o.notify(text));

  const engage: OrbitAutopilot['engage'] = (caps, options) => {
    const refusal = pilot.engage(caps, options);
    if (refusal === null) o.goals?.giveWay();
    return refusal;
  };

  /** What is known of a vehicle from its parts; null for one that no definition states. */
  const analysis = (vehicleId: string | undefined): VehicleCapabilities | null => {
    const vehicle = vehicleId !== undefined ? defs.vehicles[vehicleId] : undefined;
    if (!vehicle) return null;
    let caps = analyses.get(vehicle.id);
    if (!caps) analyses.set(vehicle.id, (caps = analyzeVehicle(defs, vehicle)));
    return caps;
  };

  /** Another ship under the pilot: the guide goes with every ship that flies where ships are launched. */
  const board = (s: SimSnapshot): void => {
    const v = s.vessels.find((x) => x.id === s.activeVesselId);
    shipId = v ? v.id : null;
    const onPad = v?.situation === 'prelaunch';
    const flies = v !== undefined && (v.situation === 'flying' || v.situation === 'suborbital') && Object.values(defs.sites).some((x) => x.bodyId === v.bodyId);
    // (What is left of a broken ship is guided too, also while it falls: it may still have an engine.)
    const piece = o.damage?.() != null;
    const limit = analysis(v?.vehicleId)?.airLoadLimit ?? null;
    guide = v && (onPad || flies || piece || v.situation === 'orbiting') ? new LaunchGuide({ ...(limit !== null ? { airLoadLimit: limit } : {}), air }) : null;
    airLoad = limit ?? Infinity;
    advice = null;
    inOrbit = v?.situation === 'orbiting';
    ready = { settled: !onPad, tries: 0, wait: 0 };
    gentle = comingDown = burnDone = false;
    asked = warnedAt = null;
    boardedAt = clock;
    trip = newTrip();
    reach = { can: false, due: 0 };
    short = { since: Infinity, due: 0 };
  };

  /** On the pad: what the guide would ask for first, so that nobody has to find those keys. A player without the guide keeps the full stick. */
  const makeReady = (s: SimSnapshot, realDt: number): void => {
    if (ready.settled) return;
    const v = s.vessels.find((x) => x.id === shipId);
    const { sasEnabled, fineControl } = s.readouts;
    if ((sasEnabled && (fineControl || !open)) || v?.situation !== 'prelaunch' || ready.tries >= READY_TRIES || pilot.engaged) {
      ready.settled = true;
      return;
    }
    ready.wait -= realDt;
    if (ready.wait > 0) return;
    ready.wait = READY_RETRY;
    ready.tries++;
    if (!sasEnabled) session.commands.setSasEnabled(true);
    if (!fineControl && open) {
      session.commands.setFineControl(true);
      gentle = true;
    }
  };

  const toggleGuide = (to = !open): void => {
    if (o.goals?.card && !pilot.engaged) {
      o.goals.putAway();
      if (!to) return;
    }
    open = to;
    cardDue = 0;
    try {
      o.storage?.setItem(GUIDE_PREFS_KEY, open ? 'shown' : 'hidden');
    } catch {
      // (Not remembered, then.)
    }
  };

  /** For how long the ship may stand on its pad yet, s: to the end the universe states, or, before it has, as the rules give it from the boarding on. */
  const padStay = (s: SimSnapshot): number => {
    const { ships, rules } = o.stores();
    const until = ships.get().find((x) => x.vesselId === s.activeVesselId)?.padUntilTick ?? null;
    return until !== null ? utOfTick(until) - s.simUt : rules.get().pads.maxStay - (clock - boardedAt);
  };

  /** The autopilot takes the ship to orbit; `now`: it does not wait on the pad for the plane of the target. */
  const flyToOrbit = (now: boolean): void => {
    const s = session.peek();
    const v = s.vessels.find((x) => x.id === s.activeVesselId);
    const caps = analysis(v?.vehicleId);
    if (!v || !caps) return;
    aim = aimOf(defs, s, v, now ? 0 : padStay(s) - PAD_MARGIN);
    const refusal = engage(caps, { air, ...(aim?.normal ? { orbit: { ...LOW_ORBIT, normal: aim.normal }, keeps: aim.keeps, ...(aim.wait !== null ? { awaitPlane: aim.wait + 1 } : {}) } : {}) });
    if (refusal !== null) o.notify(refusal);
    else if (aim && !now) o.notify(aim.says);
  };

  const toggleAutopilot = (byKey = false): void => {
    if (pilot.engaged) pilot.release();
    else if (o.goals?.button) o.goals.press(byKey);
    else flyToOrbit(false);
  };

  /**
   * An abort where the capsule alone would fall too hard for its crew: the autopilot spends the engines on the fall first,
   * and lets the capsule go when they live through it. False where the abort is as good at once, or where the player means it.
   */
  const abortsSoftly = (s: SimSnapshot): boolean => {
    const v = s.vessels.find((x) => x.id === shipId);
    const caps = analysis(v?.vehicleId);
    const fall = v && (v.situation === 'flying' || v.situation === 'suborbital') && crewOf(v) > 0 ? fallNow(s, v, air[v.bodyId]) : null;
    if (!v || !caps || !fall || fallIsSurvivable(fall) || abortTakes(defs, s) !== 'ship') return false;
    if (pilot.bringsHome) {
      // (A key hit twice in a fright is one press.)
      if (warnedAt !== null) return clock - warnedAt < SAME_PRESS;
    } else if (engage(caps, { air, comeHome: 'The climb was broken off' }) !== null) return false;
    warnedAt = clock;
    o.notify(`The fall from here is too hard for the crew. The autopilot slows the ship with its engines first, then lets the capsule go. Press ${keyOf(bindings, 'abort') ?? 'it'} once more to let it go at once.`);
    return true;
  };

  const gravityAt = (s: SimSnapshot): number => {
    const b = defs.bodies[s.vessels.find((v) => v.id === shipId)?.bodyId ?? ''];
    return b ? b.mu / b.radius ** 2 : Infinity;
  };

  const canStillReach = (s: SimSnapshot): boolean => {
    if (clock >= reach.due) reach = { can: advice?.step === 'cut' || guide?.canReachOrbit(s) === true, due: clock + REACH_PERIOD };
    return reach.can;
  };

  /** A ship that is whole and still has no way to orbit: too little is left in it, or an engine is dead. */
  const fallsShort = (s: SimSnapshot): boolean => {
    if (clock >= short.due) {
      const ahead = inOrbit || comingDown ? null : (guide?.lookAhead(s) ?? null);
      const bad = ahead !== null && !ahead.reaches && ahead.short > DOUBT;
      short = { since: bad ? Math.min(short.since, clock) : Infinity, due: clock + REACH_PERIOD };
    }
    return clock - short.since >= SHORT_FOR;
  };

  /** The ship came apart: what the piece under the pilot can still do. */
  const brokenCard = (s: SimSnapshot, cause: string, goesOn: boolean, now: 'spins' | 'fires' | 'flies'): GuideCardView => {
    const own = s.vessels.find((x) => x.id === shipId);
    const canopies = own?.parts.some((p) => p.modules.some((m) => m.type === 'parachute')) ?? false;
    const stage = keyOf(bindings, 'stage');
    const hope = goesOn
      ? `The part you are in has its own engine and can still reach orbit${{ spins: ': wait until the SAS has stopped the spin', fires: ': fire the next stage', flies: '' }[now]}.`
      : canopies
        ? 'The part you are in has parachutes: this card brings you down.'
        : 'What is left of it cannot reach orbit.';
    const press = goesOn && now === 'fires';
    return { ...noKeys, tone: 'warn', stage: advice?.stage ?? 0, title: 'The ship has come apart', text: `${cause}. ${hope}`, key: press && stage ? { verb: 'Press', caps: [stage] } : null, progress: null, again: true };
  };

  const noKeys = { heading: 'Launch guide', stages: GUIDE_STAGES, goals: [] };
  const leads = (a: GuideAdvice, again: boolean): GuideCardView => {
    const back = isReturn(a.step);
    return { ...noKeys, heading: back ? 'Way down' : noKeys.heading, stages: back ? [] : noKeys.stages, tone: a.tone, stage: a.stage, title: a.title, text: a.text, key: a.act ? keysOfAct(bindings, a.act) : null, progress: a.progress, again };
  };
  const cardOf = (s: SimSnapshot): GuideCardView | null => {
    const { status, launchIn } = pilot;
    if (status && launchIn !== null && aim) {
      const stage = keyOf(bindings, 'stage');
      return { ...noKeys, heading: 'Autopilot flies', tone: 'wait', stage: 0, title: status.now, text: `Lift-off in ${formatDuration(launchIn)}, when the pad passes under the orbit of ${s.readouts.target?.name ?? 'your target'}. To lift off now:`, key: stage ? { verb: 'Press', caps: [stage] } : null, progress: null };
    }
    if (status) return { ...noKeys, heading: 'Autopilot flies', tone: 'wait', stage: advice?.stage ?? 0, title: status.now, text: `Next: ${status.next}. Touch the stick to take over.`, key: null, progress: null };
    if (!open) return null;
    const situation = s.vessels.find((x) => x.id === shipId)?.situation;
    if ((inOrbit || comingDown) && (situation === 'landed' || situation === 'splashed')) return { ...noKeys, stages: [], tone: 'done', stage: 0, title: 'You are down', text: inOrbit ? 'From orbit back to the ground, in one piece.' : 'The ship is lost, and everyone on board is safe.', key: null, progress: null, again: !inOrbit };
    if (burnDone) return { ...noKeys, stages: [], tone: 'do', stage: 0, title: 'Cut the engines', text: 'The burn you planned is done.', key: keysOfAct(bindings, { kind: 'throttle', lever: 0 }), progress: null };
    const broken = inOrbit ? null : (o.damage?.() ?? null);
    if (broken) {
      const can = advice !== null && canStillReach(s);
      const own = s.vessels.find((x) => x.id === shipId);
      const spins = own !== undefined && v3.len(own.w) > SPINS;
      brokeAt ??= clock;
      if (advice && isReturn(advice.step) && (advice.act?.kind === 'stage' || advice.act?.kind === 'abort' || clock - brokeAt >= BREAK_NEWS)) return leads(advice, true);
      const fires = advice?.act?.kind === 'stage';
      if (!can || spins || fires || clock - brokeAt < BREAK_NEWS) return brokenCard(s, broken.cause, can, spins ? 'spins' : fires ? 'fires' : 'flies');
    }
    if (inOrbit && !guide?.urgent) {
      const at = advice?.step === 'orbit' ? advice : null;
      return { ...noKeys, tone: 'done', stage: GUIDE_STAGES.length - 1, title: at?.title ?? 'Where next?', text: at?.text ?? 'Pick something to do.', key: null, progress: null, goals: nextGoals(defs, s, (a) => (a === 'throttleUp' ? axisKeyOf(bindings, 'throttleRate', 1) : a === 'push' ? axisKeyOf(bindings, 'translateY', 1) : keyOf(bindings, a)), trip) };
    }
    if (!advice) return null;
    return leads(advice, broken !== null || advice.step === 'spent');
  };

  return {
    input(f, s) {
      if (f.ui.has('ui:guide')) toggleGuide();
      if (f.ui.has('ui:autopilot')) toggleAutopilot(true);
      if (f.axes.throttleRate !== 0) pilot.release();
      const back = new Set<ButtonAction>();
      // (A player who has put the card away knows; and on the way down, or where the card asks for it, the tank is to go.)
      const keepsTanks = open && guide !== null && !comingDown && advice?.act?.kind !== 'stage';
      for (const action of f.pressed) {
        if (action === 'stage' && pilot.launchIn !== null) {
          flyToOrbit(true);
          back.add(action);
          continue;
        }
        const ordered = advice?.act?.kind === 'sas' && action === `sas:${advice.act.mode}`;
        const never = ordered || comingDown ? null : breaks(action, s, airLoad);
        if (never !== null) {
          o.notify(never);
          back.add(action);
          continue;
        }
        // (The capsule is free already, and the autopilot brings it down.)
        const freed = pilot.bringsHome && abortTakes(defs, s) === null;
        if (action === 'abort' && (freed || abortsSoftly(s))) {
          back.add(action);
          continue;
        }
        const why = ordered ? null : ruins(action, s, { climbs: advice !== null && !inOrbit && !comingDown, abortTakes: abortTakes(defs, s), keepsTanks, gravity: gravityAt(s), airLoad: comingDown ? Infinity : airLoad });
        const about = `${action} ${s.staging.nextStage}`;
        if (why === null || (asked?.about === about && clock < asked.until)) {
          // (Only a key that does something takes the ship: it is not to be left alone for one that was held back.)
          if (takesOver(action)) pilot.release();
          continue;
        }
        asked = { about, until: clock + CONFIRM_TIME };
        o.notify(`${why} Press ${keyOf(bindings, action) ?? 'it'} once more to do it anyway.`);
        back.add(action);
      }
      return back.size === 0 ? f : { ...f, pressed: new Set([...f.pressed].filter((a) => !back.has(a))) };
    },
    takes(controls) {
      pilot.playerInput(controls);
      return pilot.engaged;
    },
    get onControlTick() {
      return pilot.engaged ? () => pilot.tick() : undefined;
    },
    update(s, realDt, flying) {
      clock += realDt;
      snapshot = flying ? s : null;
      if (!flying) {
        pilot.stop();
        shipId = null;
        card = null;
        return;
      }
      if (s.activeVesselId !== shipId) board(s);
      if (!o.damage?.()) brokeAt = null;
      if (shipId === null) {
        card = null;
        return;
      }
      if (autopilotAsked) {
        autopilotAsked = false;
        if (!pilot.engaged) flyToOrbit(false);
      }
      makeReady(s, realDt);
      if (s.events.some((e) => e.type === 'nodeCompleted' && e.vesselId === shipId)) {
        burnDone = true;
        if (!open && s.readouts.throttle > 0) o.notify(`The burn you planned is done: cut the engines (${keyOf(bindings, 'throttleCut') ?? 'throttle down'}).`);
      }
      if (s.readouts.throttle === 0) burnDone = false;
      advice = guide ? guide.update(s, comingDown || (o.damage?.() != null ? !canStillReach(s) : fallsShort(s))) : null;
      comingDown = advice !== null && isReturn(advice.step) ? true : comingDown && advice?.step !== 'orbit';
      if (advice?.step === 'orbit' && !inOrbit) {
        inOrbit = true;
        if (gentle && s.readouts.fineControl) session.commands.setFineControl(false);
      }
      if (clock >= cardDue) {
        cardDue = clock + CARD_PERIOD;
        card = cardOf(s);
      }
    },
    get card() {
      const flown = pilot.engaged ? undefined : o.goals?.card;
      return flown === undefined ? card : flown;
    },
    get autopilot() {
      if (pilot.engaged) return { on: true, label: 'Take the controls', title: 'The autopilot flies: take the ship back (any stick key does it too)' };
      const button = snapshot ? o.goals?.button : undefined;
      if (button !== undefined) return button;
      if (!snapshot || inOrbit || !advice || isReturn(advice.step) || o.damage?.() || OrbitAutopilot.refusal(snapshot) !== null) return null;
      return { on: false, label: 'Autopilot to orbit', title: 'Let the autopilot fly this ship into orbit; the stick takes it back at any time' };
    },
    toggleGuide,
    toggleAutopilot: () => toggleAutopilot(),
    autopilotOnBoard: () => void (autopilotAsked = true),
  };
}
