/**
 * Help for the pilot in the seat, between the frame loop and the HUD: the SAS on at hand-over, the launch guide's card,
 * the autopilot to orbit, and a second thought before a tank that is still full is dropped. It reads snapshots and acts
 * through the player's own controls and commands, so it works on any `FlightSession`.
 */
import type { ButtonAction, ControlInputs } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { FlightSession } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { VehicleCapabilities } from '@/core/contracts/vehicle';
import { keyLabel, type AxisBinding, type Binding, type FlightInputFrame, type UiAction } from '@/input';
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

/** Seconds between two requests for the SAS on the pad, and how many are made: over a network the first may find no seat yet. */
const SAS_RETRY = 0.5;
const SAS_TRIES = 20;
/** A second press within this long, s, drops the tank all the same. */
const CONFIRM_TIME = 4;
/** Propellant share above which a burning tank is not to be dropped by accident. */
const FULL_TANK = 0.05;

/** Seconds between two readings of the card: text that changes faster cannot be read. */
const CARD_PERIOD = 0.1;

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
    case 'throttleDown':
      return one('Hold', axis('throttleRate', -1));
    case 'stage':
      return one('Press', keyOf(bindings, 'stage'));
    case 'sasOn':
      return one('Press', keyOf(bindings, 'toggleSas'));
    case 'sas':
      return one('Press', keyOf(bindings, `sas:${act.mode}`));
    case 'rcsOn':
      return one('Press', keyOf(bindings, 'toggleRcs'));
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
  if (!next?.actionKinds.includes('shutdownEngines') || !next.actionKinds.includes('decouple') || !burning || s.readouts.thrust <= 0) return null;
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
  let sas = { settled: true, tries: 0, wait: 0 };
  let askedToDrop: { stage: number; until: number } | null = null;
  let clock = 0;
  let card: GuideCardView | null = null;
  let cardDue = 0;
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
    guide = v && (onPad || climbing || v.situation === 'orbiting') ? new LaunchGuide({ airLoadLimit: airLoadLimit(defs, v.vehicleId) }) : null;
    advice = null;
    inOrbit = v?.situation === 'orbiting';
    sas = { settled: !onPad, tries: 0, wait: 0 };
    askedToDrop = null;
  };

  const holdSteady = (s: SimSnapshot, realDt: number): void => {
    if (sas.settled) return;
    const v = s.vessels.find((x) => x.id === shipId);
    if (s.readouts.sasEnabled || v?.situation !== 'prelaunch' || sas.tries >= SAS_TRIES) {
      sas.settled = true;
      return;
    }
    sas.wait -= realDt;
    if (sas.wait > 0) return;
    sas.wait = SAS_RETRY;
    sas.tries++;
    session.commands.setSasEnabled(true);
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

  const noKeys = { heading: 'Launch guide', stages: GUIDE_STAGES, goals: [] };
  const cardOf = (s: SimSnapshot): GuideCardView | null => {
    const { status } = pilot;
    if (status) return { ...noKeys, heading: 'Autopilot flies', tone: 'wait', stage: advice?.stage ?? 0, title: status.now, text: `Next: ${status.next}. Touch the stick to take over.`, key: null, progress: null };
    if (!open) return null;
    const broken = inOrbit ? null : (o.damage?.() ?? null);
    if (broken) {
      const own = s.vessels.find((x) => x.id === shipId);
      const canopies = own?.parts.some((p) => p.modules.some((m) => m.type === 'parachute')) ?? false;
      const stage = keyOf(bindings, 'stage');
      const text = canopies ? `${broken.cause}. This piece has parachutes: open them below 5 km.` : `${broken.cause}. What is left of it does not reach orbit.`;
      return { ...noKeys, tone: 'warn', stage: advice?.stage ?? 0, title: 'The ship has come apart', text, key: canopies && stage ? { verb: 'Press', caps: [stage] } : null, progress: null, again: true };
    }
    if (inOrbit) {
      const situation = s.vessels.find((x) => x.id === shipId)?.situation;
      if (situation === 'landed' || situation === 'splashed') return { ...noKeys, tone: 'done', stage: GUIDE_STAGES.length - 1, title: 'You are down', text: 'From orbit back to the ground, in one piece.', key: null, progress: null };
      const at = advice?.step === 'orbit' ? advice : null;
      return { ...noKeys, tone: 'done', stage: GUIDE_STAGES.length - 1, title: at?.title ?? 'Where next?', text: at?.text ?? 'Pick something to do.', key: null, progress: null, goals: nextGoals(defs, s, (a) => keyOf(bindings, a)) };
    }
    if (!advice) return null;
    return { ...noKeys, tone: advice.tone, stage: advice.stage, title: advice.title, text: advice.text, key: advice.act ? keysOfAct(bindings, advice.act) : null, progress: advice.progress };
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
      if (shipId === null) {
        card = null;
        return;
      }
      if (autopilotAsked) {
        autopilotAsked = false;
        toggleAutopilot();
      }
      holdSteady(s, realDt);
      advice = guide ? guide.update(s) : null;
      if (advice?.step === 'orbit') inOrbit = true;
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
