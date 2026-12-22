/**
 * A first-time player who knows nothing but what the guide card says: reads it, presses the one key it names after a
 * human delay, taps the stick where it asks for taps, and otherwise keeps the hands off.
 */
import type { ControlInputs, Pilot, PlayerCommands } from '@/core/contracts/controls';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { GuideAdvice, GuideStep, LaunchGuide } from '@/pilot/launchGuide';

/** Seconds from a new instruction to the key, and the rhythm of a tapped key. */
const REACTION = 1.2;
const TAP = 0.25;
const TAP_PERIOD = 0.9;

export class Novice implements Pilot {
  phase = 'guide';
  done = false;
  failure: string | null = null;
  /** Every instruction in the order it was given (repeats left out), with the time and the height. */
  readonly story: { step: GuideStep; t: number; altitude: number; title: string }[] = [];
  private lever = 0;
  private asked = '';
  private since = 0;
  private acted = false;
  private start: number | null = null;

  constructor(
    private readonly guide: LaunchGuide,
    /** Overrides what the player does with the advice (a mistake), or undefined to follow it. */
    private readonly mistake?: (s: SimSnapshot, advice: GuideAdvice | null, c: PlayerCommands, t: number) => Partial<ControlInputs> | undefined,
  ) {}

  update(s: SimSnapshot, c: PlayerCommands): ControlInputs {
    this.start ??= s.simUt;
    const t = s.simUt - this.start;
    const out: ControlInputs = { pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: this.lever };
    const a = this.guide.update(s);
    const wrong = this.mistake?.(s, a, c, t);
    if (wrong) {
      if (wrong.throttle !== undefined) this.lever = wrong.throttle;
      return { ...out, throttle: this.lever, ...wrong };
    }
    if (!a) return out;
    if (this.story[this.story.length - 1]?.step !== a.step) this.story.push({ step: a.step, t, altitude: s.readouts.altitudeAsl, title: a.title });
    if (a.step === 'orbit') {
      this.done = true;
      return out;
    }
    const key = JSON.stringify([a.step, a.act?.kind === 'steer' ? a.act.key : a.act]);
    if (key !== this.asked) {
      // (Taps go on in their rhythm while the card keeps asking for the stick.)
      this.asked = key;
      this.since = t;
      this.acted = false;
    }
    if (!a.act || t - this.since < (a.act.kind === 'steer' ? 0.4 : REACTION)) return out;
    if (a.act.kind === 'steer') {
      if (a.act.hold || t % TAP_PERIOD < TAP) {
        if (a.act.key === 'pitchUp') out.pitch = 1;
        else if (a.act.key === 'pitchDown') out.pitch = -1;
        else if (a.act.key === 'yawRight') out.yaw = 1;
        else out.yaw = -1;
      }
      return out;
    }
    if (a.act.kind === 'throttleDown') this.lever = Math.max(0.3, this.lever - 0.5 / 30);
    if (this.acted) return { ...out, throttle: this.lever };
    this.acted = a.act.kind !== 'throttleDown';
    switch (a.act.kind) {
      case 'throttle':
        this.lever = a.act.lever;
        break;
      case 'stage':
        c.stage();
        break;
      case 'sasOn':
        c.setSasEnabled(true);
        break;
      case 'sas':
        c.setSasMode(a.act.mode);
        break;
      case 'rcsOn':
        c.setRcsEnabled(true);
        break;
    }
    return { ...out, throttle: this.lever };
  }
}
