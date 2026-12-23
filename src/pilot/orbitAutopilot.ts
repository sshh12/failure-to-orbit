/**
 * "Autopilot to orbit": the generic ascent pilot at the controls of a player's own ship, from the pad or from whatever the
 * climb has come to; where orbit is out of reach it brings the crew down, or says why it ends. It flies through the public
 * controls only (the snapshot, the stick and lever, the commands), so it works on any session, a networked one with
 * its latency included, and it lets go as soon as the player touches the stick.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import type { FlightSession } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { VehicleCapabilities } from '@/core/contracts/vehicle';
import { propulsive, stagesLeft } from './ascentLaw';
import { createAscentPilot, type AscentOptions, type AscentPilot } from './generic/ascent';

export interface AutopilotStatus {
  /** What it does now, and what it does next. */
  now: string;
  next: string;
}

/** How a hand-back came about: the player took over, the orbit is reached, or the pilot cannot go on (`text` says why). */
export interface AutopilotEnd {
  kind: 'player' | 'orbit' | 'gaveUp';
  text: string;
}

/** A stick deflection that counts as the player's hand. */
const STICK = 0.05;

const STATUS: Record<string, AutopilotStatus> = {
  init: { now: 'Taking the controls', next: 'climb to orbit' },
  window: { now: 'Waiting for the launch window', next: 'lift off' },
  pad: { now: 'Lighting the engines', next: 'lift off' },
  vertical: { now: 'Climbing straight up', next: 'tilt east' },
  turn: { now: 'Bending the path toward the horizon', next: 'drop the first stage when it is empty' },
  upper: { now: 'Building up sideways speed', next: 'coast to the top, or straight into orbit' },
  rise: { now: 'Climbing out of the thick air', next: 'drop the empty stage where it falls clear' },
  coast: { now: 'Coasting to the top of the path', next: 'burn along the horizon there' },
  circularise: { now: 'Closing the orbit', next: 'engines off' },
  orbit: { now: 'Engines off', next: 'hand the ship back to you' },
  home: { now: 'Bringing the crew down', next: 'the capsule comes free, and the parachutes open when it is slow enough' },
};

export class OrbitAutopilot {
  private pilot: AscentPilot | null = null;
  private vesselId: string | null = null;
  private lastUt = 0;
  private lever = 0;
  /** The player's stick was a gentle one, and is again when the player has the ship back on the way. */
  private gentle = false;
  private told: string | null = null;

  constructor(
    private readonly session: Pick<FlightSession, 'peek' | 'setControls' | 'commands'>,
    /** Told once per flight of the autopilot, with the lever it leaves behind. */
    private readonly onEnd: (end: AutopilotEnd, lever: number) => void,
    /** Told what the player ought to know of a flight that goes on. */
    private readonly onWord: (text: string) => void = () => undefined,
  ) {}

  get engaged(): boolean {
    return this.pilot !== null;
  }

  /** It has given the climb up and brings the crew down. */
  get bringsHome(): boolean {
    return this.pilot?.bringsHome === true;
  }

  /** Seconds until it lifts off, while it waits on the pad for the plane of an orbit; null when it does not. */
  get launchIn(): number | null {
    return this.pilot?.launchIn ?? null;
  }

  get status(): AutopilotStatus | null {
    return this.pilot ? (STATUS[this.pilot.phase] ?? STATUS['init']!) : null;
  }

  /** Why the autopilot cannot take this ship now, or null when it can. */
  static refusal(s: SimSnapshot): string | null {
    const v = s.vessels.find((x) => x.id === s.activeVesselId);
    if (!v || !v.controllable) return 'No ship to fly';
    if (v.situation === 'landed' || v.situation === 'splashed') return 'The autopilot starts from the pad or in flight';
    if (s.readouts.periapsisAltitude > 140_000) return 'You are in orbit already';
    if (!stagesLeft(s).some(propulsive)) return 'No engine left to reach orbit with';
    return null;
  }

  /** Take the controls, or go on with other orders; returns why not, or null when it flies. */
  engage(caps: VehicleCapabilities, options: AscentOptions = {}): string | null {
    const s = this.session.peek();
    const refusal = OrbitAutopilot.refusal(s);
    if (refusal !== null) return refusal;
    const flew = this.engaged;
    this.pilot = createAscentPilot(caps, options);
    this.told = null;
    this.vesselId = s.activeVesselId;
    this.lastUt = s.simUt;
    this.lever = s.readouts.throttle;
    // The pilot needs all that the ship can steer with.
    this.gentle = s.readouts.fineControl || (flew && this.gentle);
    if (s.readouts.fineControl) this.session.commands.setFineControl(false);
    return null;
  }

  /** The player's stick this frame: any deflection takes the ship back. */
  playerInput(c: ControlInputs): void {
    if (this.pilot && Math.max(Math.abs(c.pitch), Math.abs(c.yaw), Math.abs(c.roll)) > STICK) this.release('You have the controls');
  }

  /** The player takes the ship back (a button, the lever, the stage key). */
  release(text = 'You have the controls'): void {
    if (this.pilot) this.end({ kind: 'player', text });
  }

  /** The flight is over for the player (the menu, another pilot): no word, and the lever stays where it is. */
  stop(): void {
    this.pilot = null;
  }

  /** One control tick. */
  tick(): void {
    const pilot = this.pilot;
    if (!pilot) return;
    const s = this.session.peek();
    if (s.activeVesselId !== this.vesselId) {
      this.end({ kind: 'gaveUp', text: 'The ship is gone' });
      return;
    }
    const out = pilot.update(s, this.session.commands, Math.max(0, s.simUt - this.lastUt));
    this.lastUt = s.simUt;
    if (pilot.word !== this.told) {
      this.told = pilot.word;
      if (pilot.word !== null) this.onWord(pilot.word);
    }
    if (pilot.failure !== null) {
      // (The pilot's answer to its own failure is a neutral lever; the ship keeps the one it had.)
      this.end({ kind: 'gaveUp', text: pilot.reason ?? 'The autopilot cannot reach orbit from here' });
      return;
    }
    this.lever = out.throttle;
    this.session.setControls(out);
    if (pilot.done) this.end({ kind: 'orbit', text: 'In orbit: the ship is yours' });
  }

  private end(end: AutopilotEnd): void {
    this.pilot = null;
    if (this.gentle && end.kind !== 'orbit') this.session.commands.setFineControl(true);
    this.onEnd(end, this.lever);
  }
}
