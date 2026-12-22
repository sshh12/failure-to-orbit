/**
 * Help for the pilot in the seat, between the frame loop and the HUD: SAS and fine control on at hand-over, the launch
 * guide's card, the autopilot to orbit, and a second thought before a tank that is still full is dropped. It reads
 * snapshots and acts through the player's own controls and commands, so it works on any `FlightSession`.
 */
import type { ButtonAction, ControlInputs } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { FlightSession } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
import type { VehicleCapabilities } from '@/core/contracts/vehicle';
import { keyLabel, type AxisBinding, type Binding, type FlightInputFrame, type UiAction } from '@/input';
import { enginesThrust } from '@/pilot/generic/common';
import { GUIDE_STAGES, LaunchGuide, type GuideAct, type GuideAdvice, type StickKey } from '@/pilot/launchGuide';
import { OrbitAutopilot } from '@/pilot/orbitAutopilot';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import type { GuideAutopilotView, GuideCardView } from '@/ui';
import { nextGoals } from './goals';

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
}

export interface FlightAssist {
  /** Before the controller maps the frame: the assist's keys, a take-over by a flight key, a stage press held back. */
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
/** A second press within this long, s, drops the tank all the same. */
const CONFIRM_TIME = 4;
/** Propellant share above which a burning tank is not to be dropped by accident. */
const FULL_TANK = 0.05;

/** Seconds between two readings of the card: text that changes faster cannot be read. */
const CARD_PERIOD = 0.1;
/** Seconds between two looks at whether a broken ship can still reach orbit. */
const REACH_PERIOD = 1;
/** The card tells of the break for this long before the guide goes on, s. */
const BREAK_NEWS = 4;
/** A piece that turns faster than this, rad/s, is not steered by anybody. */
const SPINS = 0.5;
/** Under this height above the ground, m, a piece of a ship may open its parachutes. */
const CHUTE_HEIGHT = 5000;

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
    case 'sasOn':
      return one('Press', keyOf(bindings, 'toggleSas'));
    case 'fineOn':
      return one('Press', keyOf(bindings, 'toggleFineControl'));
    case 'sas':
      return one('Press', keyOf(bindings, `sas:${act.mode}`));
    case 'steer':
      return one(act.hold ? 'Hold' : 'Tap', axis(STICK[act.key].action, STICK[act.key].sign));
  }
}

/** Air load (Pa rad) the weakest joint of a vehicle takes, from its parts; undefined when none states one. */
export function airLoadLimit(defs: DefLibrary, vehicleId: string): number | undefined {
  const limits = (defs.vehicles[vehicleId]?.parts ?? []).map((p) => defs.parts[p.def]!.joint.maxQAlpha ?? Infinity);
  const least = Math.min(...limits, Infinity);
  return Number.isFinite(least) ? least : undefined;
}

/** The share of propellant the next stage press would throw away with a burning tank; null when it wastes nothing. */
export function wastedTank(s: SimSnapshot): number | null {
  const { nextStage, stages } = s.staging;
  const next = stages[nextStage];
  const burning = stages.slice(0, nextStage).findLast((x) => x.thrustVac > 0);
  const ship = s.vessels.find((v) => v.id === s.activeVesselId);
  if (!next?.actionKinds.includes('shutdownEngines') || !next.actionKinds.includes('decouple') || !burning || !ship || enginesThrust(ship) <= 0) return null;
  const left = burning.propellantFraction ?? 0;
  return left > FULL_TANK ? left : null;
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
  let askedToDrop: { stage: number; until: number } | null = null;
  let clock = 0;
  let card: GuideCardView | null = null;
  let cardDue = 0;
  /** Whether what is left of a broken ship can still reach orbit; looked at again when `due`. */
  let reach = { can: false, due: 0 };
  let brokeAt: number | null = null;
  const analyses = new Map<string, VehicleCapabilities>();

  const pilot = new OrbitAutopilot(session, (end, lever) => {
    o.setThrottle(lever);
    o.notify(end.text, end.kind === 'gaveUp' ? 'caution' : 'info');
  });

  /** Another ship under the pilot: the guide goes with a launch, or with a ship still on its way up. */
  const board = (s: SimSnapshot): void => {
    const v = s.vessels.find((x) => x.id === s.activeVesselId);
    shipId = v ? v.id : null;
    const onPad = v?.situation === 'prelaunch';
    const climbing = v !== undefined && (v.situation === 'flying' || v.situation === 'suborbital') && s.readouts.verticalSpeed > 0 && Object.values(defs.sites).some((x) => x.bodyId === v.bodyId);
    // (What is left of a broken ship is guided too, also while it falls: it may still have an engine.)
    const piece = o.damage?.() != null;
    guide = v && (onPad || climbing || piece || v.situation === 'orbiting') ? new LaunchGuide({ airLoadLimit: airLoadLimit(defs, v.vehicleId) }) : null;
    advice = null;
    inOrbit = v?.situation === 'orbiting';
    ready = { settled: !onPad, tries: 0, wait: 0 };
    gentle = false;
    askedToDrop = null;
    reach = { can: false, due: 0 };
  };

  /** On the pad: what the guide would ask for first, so that nobody has to find those keys. A player without the guide keeps the full stick. */
  const makeReady = (s: SimSnapshot, realDt: number): void => {
    if (ready.settled) return;
    const v = s.vessels.find((x) => x.id === shipId);
    const { sasEnabled, fineControl } = s.readouts;
    if ((sasEnabled && (fineControl || !open)) || v?.situation !== 'prelaunch' || ready.tries >= READY_TRIES) {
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
    open = to;
    cardDue = 0;
    try {
      o.storage?.setItem(GUIDE_PREFS_KEY, open ? 'shown' : 'hidden');
    } catch {
      // (Not remembered, then.)
    }
  };

  const toggleAutopilot = (): void => {
    if (pilot.engaged) {
      pilot.release();
      return;
    }
    const s = session.peek();
    const vehicleId = s.vessels.find((x) => x.id === s.activeVesselId)?.vehicleId;
    const vehicle = vehicleId !== undefined ? defs.vehicles[vehicleId] : undefined;
    if (!vehicle) return;
    let caps = analyses.get(vehicle.id);
    if (!caps) analyses.set(vehicle.id, (caps = analyzeVehicle(defs, vehicle)));
    const refusal = pilot.engage(caps);
    if (refusal !== null) o.notify(refusal);
  };

  const canStillReach = (s: SimSnapshot): boolean => {
    if (clock >= reach.due) reach = { can: advice?.step === 'cut' || guide?.canReachOrbit(s) === true, due: clock + REACH_PERIOD };
    return reach.can;
  };

  /** The ship came apart: what the piece under the pilot can still do. */
  const brokenCard = (s: SimSnapshot, cause: string, goesOn: boolean, now: 'spins' | 'fires' | 'flies'): GuideCardView => {
    const own = s.vessels.find((x) => x.id === shipId);
    const canopies = own?.parts.some((p) => p.modules.some((m) => m.type === 'parachute')) ?? false;
    const stage = keyOf(bindings, 'stage');
    const hope = goesOn
      ? `The part you are in has its own engine and can still reach orbit${{ spins: ': wait until the SAS has stopped the spin', fires: ': fire the next stage', flies: '' }[now]}.`
      : canopies
        ? `The part you are in has parachutes. Below ${CHUTE_HEIGHT / 1000} km, fire stages until they open.`
        : 'What is left of it cannot reach orbit.';
    const press = goesOn ? now === 'fires' : canopies && s.readouts.altitudeRadar < CHUTE_HEIGHT;
    return { ...noKeys, tone: 'warn', stage: advice?.stage ?? 0, title: 'The ship has come apart', text: `${cause}. ${hope}`, key: press && stage ? { verb: 'Press', caps: [stage] } : null, progress: null, again: true };
  };

  const noKeys = { heading: 'Launch guide', stages: GUIDE_STAGES, goals: [] };
  const cardOf = (s: SimSnapshot): GuideCardView | null => {
    const { status } = pilot;
    if (status) return { ...noKeys, heading: 'Autopilot flies', tone: 'wait', stage: advice?.stage ?? 0, title: status.now, text: `Next: ${status.next}. Touch the stick to take over.`, key: null, progress: null };
    if (!open) return null;
    const broken = inOrbit ? null : (o.damage?.() ?? null);
    if (broken) {
      const can = advice !== null && canStillReach(s);
      const own = s.vessels.find((x) => x.id === shipId);
      const spins = own !== undefined && v3.len(own.w) > SPINS;
      brokeAt ??= clock;
      const fires = advice?.act?.kind === 'stage';
      if (!can || spins || fires || clock - brokeAt < BREAK_NEWS) return brokenCard(s, broken.cause, can, spins ? 'spins' : fires ? 'fires' : 'flies');
    }
    if (inOrbit) {
      const situation = s.vessels.find((x) => x.id === shipId)?.situation;
      if (situation === 'landed' || situation === 'splashed') return { ...noKeys, tone: 'done', stage: GUIDE_STAGES.length - 1, title: 'You are down', text: 'From orbit back to the ground, in one piece.', key: null, progress: null };
      const at = advice?.step === 'orbit' ? advice : null;
      return { ...noKeys, tone: 'done', stage: GUIDE_STAGES.length - 1, title: at?.title ?? 'Where next?', text: at?.text ?? 'Pick something to do.', key: null, progress: null, goals: nextGoals(defs, s, (a) => keyOf(bindings, a)) };
    }
    if (!advice) return null;
    return { ...noKeys, tone: advice.tone, stage: advice.stage, title: advice.title, text: advice.text, key: advice.act ? keysOfAct(bindings, advice.act) : null, progress: advice.progress, again: broken !== null || advice.step === 'spent' };
  };

  return {
    input(f, s) {
      if (f.ui.has('ui:guide')) toggleGuide();
      if (f.ui.has('ui:autopilot')) toggleAutopilot();
      if (pilot.engaged && (f.axes.throttleRate !== 0 || [...f.pressed].some(takesOver))) pilot.release();
      if (!f.pressed.has('stage') || !open || inOrbit || !guide) return f;
      const { nextStage } = s.staging;
      const left = wastedTank(s);
      if (left === null || (askedToDrop !== null && askedToDrop.stage === nextStage && clock < askedToDrop.until)) {
        askedToDrop = null;
        return f;
      }
      askedToDrop = { stage: nextStage, until: clock + CONFIRM_TIME };
      o.notify(`The tank that burns now is still ${Math.round(left * 100)} % full. Press ${keyOf(bindings, 'stage') ?? 'again'} once more to drop it anyway.`);
      return { ...f, pressed: new Set([...f.pressed].filter((a) => a !== 'stage')) };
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
        toggleAutopilot();
      }
      makeReady(s, realDt);
      advice = guide ? guide.update(s) : null;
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
      return card;
    },
    get autopilot() {
      if (pilot.engaged) return { on: true, label: 'Take the controls', title: 'The autopilot flies: take the ship back (any stick key does it too)' };
      if (!snapshot || inOrbit || !advice || o.damage?.() || OrbitAutopilot.refusal(snapshot) !== null) return null;
      return { on: false, label: 'Autopilot to orbit', title: 'Let the autopilot fly this ship into orbit; the stick takes it back at any time' };
    },
    toggleGuide,
    toggleAutopilot,
    autopilotOnBoard: () => void (autopilotAsked = true),
  };
}
