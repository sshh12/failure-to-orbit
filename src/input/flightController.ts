/**
 * The controls of a craft that is flown: what the hands push and where they have the lever become its `ControlInputs`, and
 * every press of the page's own words a command (one call each).
 *
 * - The lever stands where it was put last, by the hands or by whoever flew before them; presses of full and cut are above
 *   what the hands say of it in the same frame.
 * - Fine control only toggles the simulation's flag; the scaling is the simulation's job.
 * - Views, the HUD, the flight menu and the cockpit's displays are not here: the app routes them.
 * - Refused commands (warp limits, staging lockout, no node for a hold) are told through `notify`, also when the server
 *   refuses only later.
 */
import type { ButtonAction, CommandResult, ControlInputs, NavballMode, PlayerCommands, SasMode } from '@/core/contracts/controls';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { FlightInputFrame } from './inputCore';

export interface FlightControllerOptions {
  /** Sink for refusal messages (Hud.notify). */
  notify?: (message: string) => void;
}

export interface FlightController {
  /** Where the lever stands, 0..1. */
  readonly throttle: number;
  setThrottle(value: number): void;
  /** What became of something that was asked: told when it is refused, at once or when the server answers. */
  report(what: string, r: CommandResult): void;
  /** The server's answers in a snapshot; `update` hears them itself. */
  hear(snapshot: SimSnapshot): void;
  /** One frame, before the simulation moves. */
  update(input: Pick<FlightInputFrame, 'pressed' | 'axes' | 'lever'>, snapshot: SimSnapshot, commands: PlayerCommands): ControlInputs;
}

const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);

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

const PENDING_KEPT = 64;
const LEVER_PLAY = 0.75 / 65535;

export function createFlightController(opts: FlightControllerOptions = {}): FlightController {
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
    get throttle() {
      return throttle;
    },
    setThrottle(value) {
      throttle = clamp(value, 0, 1);
      synced = true;
    },
    report,
    hear: answered,
    update({ pressed, axes: a, lever }, snapshot, commands) {
      if (!synced) {
        throttle = clamp(snapshot.appliedControls.throttle, 0, 1);
        synced = true;
      }
      answered(snapshot);
      // (Steps of the wire: less than one is where it stood.)
      if (lever !== null && Math.abs(lever - throttle) > LEVER_PLAY) throttle = clamp(lever, 0, 1);
      for (const action of pressed) run(action, snapshot, commands);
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
