/**
 * A first-time player who knows nothing but what the guide card says: takes it in after a moment, presses the one key it
 * names after a human delay, taps the stick where it asks for taps, and otherwise keeps the hands off. The hands differ:
 * how long they take, and how long and how evenly they press.
 */
import type { ControlInputs, Pilot, PlayerCommands } from '@/core/contracts/controls';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { GuideAct, GuideAdvice, GuideStep, LaunchGuide } from '@/pilot/launchGuide';

type Range = readonly [least: number, most: number];

export interface Hand {
  /** Seconds until a change on the card is noticed, and from there to the key. */
  notice: Range;
  react: Range;
  /** Seconds a tapped key stays down, and between two taps. */
  tap: Range;
  pause: Range;
}

export const HANDS = {
  tidy: { notice: [0.1, 0.1], react: [1.2, 1.2], tap: [0.25, 0.25], pause: [0.65, 0.65] },
  slow: { notice: [0.5, 1.2], react: [1.5, 3.5], tap: [0.15, 0.4], pause: [0.4, 1.0] },
  /** Lets go of a key late, and takes long to find the next one. */
  late: { notice: [0.8, 2.0], react: [2.5, 5.0], tap: [0.15, 0.4], pause: [0.4, 1.2] },
  /** Short taps are up to a second long. */
  rough: { notice: [0.3, 1.0], react: [0.8, 3.0], tap: [0.2, 1.0], pause: [0.2, 0.8] },
} satisfies Record<string, Hand>;

export interface NoviceOptions {
  hand?: Hand;
  seed?: number;
  /** Overrides what the player does (a mistake), or undefined to follow the card. */
  mistake?: (advice: GuideAdvice | null, c: PlayerCommands, t: number) => Partial<ControlInputs> | undefined;
}

/** The lever's keys move it by half its way in a second; a control tick is a thirtieth. */
const LEVER_PER_TICK = 0.5 / 30;
/** Seconds to move from one stick key to another. */
const NEXT_KEY = 0.2;

/** When the hand is at a key: it takes a change in after a moment, and gets to the key after another. */
export class Fingers<A> {
  private random: number;
  private seen: { key: string; act: A | null; stick: boolean } = { key: '', act: null, stick: false };
  private noticing: { at: number; key: string; act: A | null; stick: boolean } | null = null;
  private doing = { key: '', stick: false };
  private from = 0;
  private acted = false;
  private tapEnd = 0;
  private nextTap = 0;

  constructor(
    private readonly hand: Hand,
    seed: number,
  ) {
    this.random = seed * 7919 + 13;
  }

  /** What the hand does at `t`: the act of what it is shown (`key` tells one from the next) as it was last taken in; `first`: it has just got there. */
  at(key: string, act: A | null, stick: boolean, t: number): { act: A; first: boolean } | null {
    if (key !== (this.noticing ?? this.seen).key) this.noticing = { at: t + this.pick(this.hand.notice), key, act, stick };
    if (this.noticing && t >= this.noticing.at) {
      this.seen = this.noticing;
      this.noticing = null;
    }
    if (this.seen.key !== this.doing.key) {
      const steering = this.doing.stick && this.seen.stick;
      this.doing = { key: this.seen.key, stick: this.seen.stick };
      this.acted = false;
      this.from = t + (steering ? NEXT_KEY : this.pick(this.hand.react));
    }
    if (t < this.from || this.seen.act === null) return null;
    const first = !this.acted;
    this.acted = true;
    return { act: this.seen.act, first };
  }

  /** The key is down: taps follow each other in the hand's own rhythm. */
  tapping(t: number): boolean {
    if (t >= this.nextTap) {
      this.tapEnd = t + this.pick(this.hand.tap);
      this.nextTap = this.tapEnd + this.pick(this.hand.pause);
    }
    return t < this.tapEnd;
  }

  private pick([least, most]: Range): number {
    this.random = (Math.imul(this.random, 1103515245) + 12345) & 0x7fffffff;
    return least + (((this.random >> 8) % 10000) / 10000) * (most - least);
  }
}

export class Novice implements Pilot {
  phase = 'guide';
  done = false;
  failure: string | null = null;
  /** Every instruction in the order it was given (repeats left out), with the time. */
  readonly story: { step: GuideStep; tone: GuideAdvice['tone']; t: number; title: string }[] = [];
  /** The greatest load on the way, g. */
  maxG = 0;
  private readonly fingers: Fingers<GuideAct>;
  private lever = 0;
  private start: number | null = null;

  constructor(
    private readonly guide: Pick<LaunchGuide, 'update'>,
    private readonly options: NoviceOptions = {},
  ) {
    this.fingers = new Fingers(options.hand ?? HANDS.tidy, options.seed ?? 1);
  }

  update(s: SimSnapshot, c: PlayerCommands): ControlInputs {
    this.start ??= s.simUt;
    const t = s.simUt - this.start;
    this.maxG = Math.max(this.maxG, s.readouts.gLoad);
    const advice = this.guide.update(s);
    if (advice && this.story.at(-1)?.title !== advice.title) this.story.push({ step: advice.step, tone: advice.tone, t, title: advice.title });
    const wrong = this.options.mistake?.(advice, c, t);
    if (wrong) {
      if (wrong.throttle !== undefined) this.lever = wrong.throttle;
      return { ...this.stick(null), ...wrong, throttle: this.lever };
    }
    if (advice?.step === 'orbit') this.done = true;
    const doing = this.done ? null : this.fingers.at(advice ? JSON.stringify([advice.step, advice.act]) : '', advice?.act ?? null, advice?.act?.kind === 'steer', t);
    if (!doing) return this.stick(null);
    const { act } = doing;
    if (act.kind === 'steer') return this.stick(act.hold || this.fingers.tapping(t) ? act.key : null);
    if (act.kind === 'throttleUp' || act.kind === 'throttleDown') {
      if (this.fingers.tapping(t)) this.lever = Math.max(0, Math.min(1, this.lever + (act.kind === 'throttleUp' ? LEVER_PER_TICK : -LEVER_PER_TICK)));
    } else if (doing.first) this.press(act, c);
    return this.stick(null);
  }

  private press(act: GuideAct, c: PlayerCommands): void {
    if (act.kind === 'throttle') this.lever = act.lever;
    else if (act.kind === 'stage') c.stage();
    else if (act.kind === 'abort') c.abort();
    else if (act.kind === 'sasOn') c.setSasEnabled(true);
    else if (act.kind === 'fineOn') c.setFineControl(true);
    else if (act.kind === 'sas') c.setSasMode(act.mode);
  }

  private stick(key: string | null): ControlInputs {
    return {
      pitch: key === 'pitchUp' ? 1 : key === 'pitchDown' ? -1 : 0,
      yaw: key === 'yawRight' ? 1 : key === 'yawLeft' ? -1 : 0,
      roll: 0,
      translate: { x: 0, y: 0, z: 0 },
      throttle: this.lever,
    };
  }
}
