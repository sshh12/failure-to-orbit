/**
 * FlightController: the ActiveController for flying a vessel. Maps one InputFrame to ControlInputs (attitude
 * and translation axes, the integrated throttle lever) and PlayerCommands (one call per ButtonAction).
 *
 * - Throttle lever: integrated from the throttleRate axis at THROTTLE_RATE (0.5 per second); Z = full, X = cut.
 *   While `ctx.pointerCaptured` is true (the map view owns the pointer: hovering a node handle, dragging,
 *   typing in the node panel) the throttleRate axis is ignored, so the node editor's Shift/Ctrl drag
 *   modifiers can never move the throttle.
 * - Fine control only toggles the sim flag; the input scaling is the simulation's job.
 * - View, HUD, flight-menu and cockpit-display actions are not the controller's: the app routes them to the view
 *   manager, HUD and cockpit; the actions about other pilots go to src/app/friends.ts.
 * - Refused commands (warp limits, staging lockout, no node for maneuver hold...) are reported through
 *   `notify`, which the app connects to Hud.notify.
 */
import type { ActiveController, ButtonAction, CommandResult, ControlContext, ControlInputs, InputFrame, NavballMode, PlayerCommands, SasMode } from '@/core/contracts/controls';
import type { SimSnapshot } from '@/core/contracts/sim';

/** Throttle lever travel per second of real time with the throttle key held. */
export const THROTTLE_RATE = 0.5;

export interface FlightControllerOptions {
  /** Sink for refusal messages (Hud.notify). */
  notify?: (message: string) => void;
  /** Lever rate per second (default THROTTLE_RATE). */
  throttleRate?: number;
}

export interface FlightController extends ActiveController {
  readonly kind: 'flight';
  /** Current lever position, 0..1. */
  readonly throttle: number;
  /** Set the lever (the test API and the app's own throttle UI write here, like a held key would). */
  setThrottle(value: number): void;
}

const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);

const CONTROLLER_ACTIONS: ReadonlySet<string> = new Set<ButtonAction>([
  'stage',
  'abort',
  'throttleFull',
  'throttleCut',
  'toggleSas',
  'toggleRcs',
  'toggleLegs',
  'toggleLights',
  'toggleFineControl',
  'toggleNavballMode',
  'warpUp',
  'warpDown',
  'warpStop',
  'nextVessel',
  'prevVessel',
]);

/** The way round of the navball's key: surface, orbit and, with a ship targeted, the target. */
const nextNavballMode = (s: SimSnapshot): NavballMode => {
  const modes: NavballMode[] = s.readouts.sasModesAvailable.includes('target') ? ['surface', 'orbit', 'target'] : ['surface', 'orbit'];
  return modes[(modes.indexOf(s.navball.mode) + 1) % modes.length]!;
};

/** What a hold waits for that cannot be had now. (A world as the target is not enough for one.) */
const HOLD_NEEDS: Partial<Record<SasMode, string>> = { maneuver: 'a planned burn', target: 'a ship as the target', antiTarget: 'a ship as the target', portAlign: 'a docking port as the target' };

/** Why a hold cannot be had now, said of `hold`; null: it can, or the session knows why not. */
export function whyNoHold(mode: SasMode, snap: SimSnapshot, hold = 'This hold'): string | null {
  const needs = snap.readouts.sasModesAvailable.includes(mode) ? undefined : HOLD_NEEDS[mode];
  return needs === undefined ? null : `${hold} needs ${needs}.`;
}

/** True for actions the flight controller turns into PlayerCommands / lever changes. */
export const isControllerAction = (a: ButtonAction): boolean => CONTROLLER_ACTIONS.has(a) || a.startsWith('sas:');

const PENDING_KEPT = 64;

export function createFlightController(opts: FlightControllerOptions = {}): FlightController {
  const rate = opts.throttleRate ?? THROTTLE_RATE;
  let throttle = 0;
  let synced = false;

  /** Commands given to a server, the newest: its refusal arrives later, as an event, and can follow a yes (it was queued, and nothing came of it). */
  const pending = new Map<number, string>();
  const report = (what: string, r: CommandResult): void => {
    if (!r.ok) opts.notify?.(r.reason ?? `${what} refused`);
    else if (r.pending && r.cmdId !== undefined) {
      pending.set(r.cmdId, what);
      if (pending.size > PENDING_KEPT) pending.delete(pending.keys().next().value!);
    }
  };
  const answered = (snapshot: SimSnapshot): void => {
    if (pending.size === 0) return;
    for (const e of snapshot.events) {
      if (e.type !== 'commandResult' || !pending.has(e.cmdId)) continue;
      if (e.ok) continue;
      opts.notify?.(e.reason ?? `${pending.get(e.cmdId)} refused`);
      pending.delete(e.cmdId);
    }
  };

  const run = (action: ButtonAction, snap: SimSnapshot, cmd: PlayerCommands): void => {
    const ro = snap.readouts;
    switch (action) {
      case 'stage':
        return report('Staging', cmd.stage());
      case 'abort':
        return report('Abort', cmd.abort());
      case 'throttleFull':
        throttle = 1;
        return;
      case 'throttleCut':
        throttle = 0;
        return;
      case 'toggleSas':
        return report('SAS', cmd.setSasEnabled(!ro.sasEnabled));
      case 'toggleRcs':
        return report('RCS', cmd.setRcsEnabled(!ro.rcsEnabled));
      case 'toggleLegs':
        return report('Landing gear', cmd.toggleLegs());
      case 'toggleLights':
        return report('Lights', cmd.toggleLights());
      case 'toggleFineControl':
        return report('Fine control', cmd.setFineControl(!ro.fineControl));
      case 'toggleNavballMode':
        return report('Navball mode', cmd.setNavballMode(nextNavballMode(snap)));
      case 'warpUp':
        return report('Time warp', cmd.setWarpLevel(snap.warp.index + 1));
      case 'warpDown':
        // (At 1x too: it takes back a warp the pilot of a docked ship was asked for.)
        return report('Time warp', cmd.setWarpLevel(Math.max(0, snap.warp.index - 1)));
      case 'warpStop':
        return report('Time warp', cmd.setWarpLevel(0));
      case 'nextVessel':
        return report('Vessel switch', cmd.cycleActiveVessel(1));
      case 'prevVessel':
        return report('Vessel switch', cmd.cycleActiveVessel(-1));
      default:
        if (action.startsWith('sas:')) {
          const mode = action.slice(4) as SasMode;
          const why = whyNoHold(mode, snap);
          if (why !== null) return opts.notify?.(why);
          if (!ro.sasEnabled) {
            const on = cmd.setSasEnabled(true);
            if (!on.ok) return report('SAS', on);
          }
          return report('SAS mode', cmd.setSasMode(mode));
        }
    }
  };

  return {
    kind: 'flight',
    get throttle() {
      return throttle;
    },
    setThrottle(value) {
      throttle = clamp(value, 0, 1);
      synced = true;
    },
    update(input: InputFrame, snapshot: SimSnapshot, commands: PlayerCommands, realDt: number, ctx: ControlContext): ControlInputs {
      if (!synced) {
        throttle = clamp(snapshot.appliedControls.throttle, 0, 1);
        synced = true;
      }
      answered(snapshot);
      for (const action of input.pressed) if (isControllerAction(action)) run(action, snapshot, commands);
      if (!ctx.pointerCaptured) {
        const dt = clamp(realDt, 0, 0.25);
        throttle = clamp(throttle + input.axes.throttleRate * rate * dt, 0, 1);
      }
      const a = input.axes;
      return {
        pitch: clamp(a.pitch, -1, 1),
        yaw: clamp(a.yaw, -1, 1),
        roll: clamp(a.roll, -1, 1),
        translate: { x: clamp(a.translateX, -1, 1), y: clamp(a.translateY, -1, 1), z: clamp(a.translateZ, -1, 1) },
        throttle,
      };
    },
  };
}
