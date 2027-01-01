/**
 * The page as far as the pilot's help is in it, headless: the session, the keyboard's controller, the watch on the ship's
 * loss and the assist, frame by frame; and a player at it who does what the card says with the keys it shows.
 */
import { createFlightAssist, type AssistOptions, type FlightAssist } from '@/app/assist';
import { createHandPlaces } from '@/app/handPlace';
import type { ButtonAction } from '@/core/contracts/controls';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { ACTIONS, AXES, createFlightController, HOLDS, keyNames, NO_AXES, type ControlNames, type FlightInputFrame, type PushAxis, type UiAction } from '@/input';
import { FlightLossWatch } from '@/pilot/flightLoss';
import { createSession } from '@/session';
import type { GuideCardView } from '@/ui';
import { fleetTerrain } from '../fleet/flights';
import { Fingers, HANDS, type Hand } from '../pilot/novice';

export type Press = ButtonAction | UiAction;

export type Push = Partial<Record<PushAxis, number>>;
/** What the lever's keys move it by, 1/s. */
const LEVER_RATE = 0.5;

/** What the page's hands say in a frame of `dt` s: these presses, these keys held, the lever standing at `stands`. */
export function handsSay(press: readonly Press[], push: Push, stands: number, dt: number): FlightInputFrame {
  const { throttle: pull = 0, ...axes } = push;
  const lever = pull === 0 ? null : Math.max(0, Math.min(1, stands + pull * LEVER_RATE * dt));
  const ui = press.filter((a): a is UiAction => a.startsWith('ui:'));
  const pressed = press.filter((a): a is ButtonAction => !a.startsWith('ui:'));
  return { axes: { ...NO_AXES, ...axes }, lever, grabs: pull !== 0, pressed: new Set(pressed), ui: new Set(ui), pointer: { x: 0, y: 0, dx: 0, dy: 0, wheel: 0, buttons: 0, overUi: false } } as unknown as FlightInputFrame;
}

/** The keys of a ship, as its scheme has them. */
export const shipKeys = (defs: DefLibrary): ControlNames => keyNames(createHandPlaces(defs).craft);

/** What the key with this cap does. */
export function under(names: ControlNames, cap: string): { press: Press } | { axis: PushAxis; value: 1 | -1 } {
  const press = [...Object.values(ACTIONS), ...HOLDS.map((h): Press => `sas:${h}`)].find((a) => names.key(a) === cap);
  if (press) return { press };
  for (const axis of ['throttle', ...AXES.map(([, a]) => a)] as PushAxis[]) for (const value of [1, -1] as const) if (names.axis(axis, value) === cap) return { axis, value };
  throw new Error(`no key has the cap ${cap}`);
}

export const memory = (kept: Record<string, string> = {}): Pick<Storage, 'getItem' | 'setItem'> & { kept: Record<string, string> } => ({
  kept,
  getItem: (k) => kept[k] ?? null,
  setItem: (k, v) => void (kept[k] = v),
});

export interface PageOptions {
  storage?: AssistOptions['storage'];
  names?: ControlNames;
  /** Seconds of a frame (default 1/60). */
  frame?: number;
}

export interface Following {
  hand?: Hand;
  seed?: number;
  /** Every key is pressed a second time a moment later. */
  twice?: boolean;
  stop?: (p: Page) => boolean;
}

/** A key whose card is still there after this long is pressed again, s. */
const TRY_AGAIN = 6;

export class Page {
  readonly notes: string[] = [];
  readonly loss: FlightLossWatch;
  readonly assist: FlightAssist;
  readonly controller = createFlightController({ notify: (m) => this.notes.push(m) });
  /** Every card in the order it was shown (one that only counts on is left out), with the seconds since the page opened. */
  readonly story: { t: number; card: GuideCardView }[] = [];
  readonly damage: string[] = [];
  snapshot: SimSnapshot;
  maxG = 0;
  t = 0;
  private readonly dt: number;
  readonly names: ControlNames;

  private constructor(
    readonly session: ReturnType<typeof createSession>,
    readonly defs: DefLibrary,
    o: PageOptions,
  ) {
    this.loss = new FlightLossWatch(defs.bodies);
    this.dt = o.frame ?? 1 / 60;
    this.names = o.names ?? shipKeys(defs);
    this.assist = createFlightAssist({ defs, session, names: this.names, storage: o.storage ?? memory(), notify: (m) => this.notes.push(m), damage: () => this.loss.damage, setThrottle: (v) => this.controller.setThrottle(v), stores: () => session.stores });
    this.snapshot = session.snapshot();
  }

  static async open(defs: DefLibrary, scenario: string | ScenarioDef, o: PageOptions = {}): Promise<Page> {
    const own = typeof scenario === 'string' ? defs : { ...defs, scenarios: { ...defs.scenarios, [scenario.id]: scenario } };
    const session = createSession(own, typeof scenario === 'string' ? scenario : scenario.id, { terrain: fleetTerrain(defs) });
    await session.ready;
    return new Page(session, defs, o);
  }

  get ship(): VesselSnapshot | undefined {
    return this.snapshot.vessels.find((v) => v.id === this.snapshot.activeVesselId);
  }

  frame(press: readonly Press[] = [], axes: Push = {}, flying = true): void {
    const f = handsSay(press, axes, this.controller.throttle, this.dt);
    if (flying) {
      const controls = this.controller.update(this.assist.input(f, this.snapshot), this.snapshot, this.session.commands);
      if (!this.assist.takes(controls)) this.session.setControls(controls);
    }
    this.session.advance(this.dt, this.assist.onControlTick);
    this.t += this.dt;
    this.snapshot = this.session.snapshot();
    this.maxG = Math.max(this.maxG, this.snapshot.readouts.gLoad);
    for (const e of this.snapshot.events) if (e.type === 'jointBroken' || e.type === 'partDestroyed' || e.type === 'chuteFailed') this.damage.push(`${e.type} ${e.partId}`);
    this.loss.update(this.snapshot);
    this.assist.update(this.snapshot, this.dt, flying);
    const { card } = this.assist;
    if (card && this.story.at(-1)?.card.title !== card.title) this.story.push({ t: this.t, card });
  }

  run(seconds: number, axes: Push = {}): void {
    for (let i = 0; i < seconds / this.dt; i++) this.frame([], axes);
  }

  /** Until it is so, for `seconds` at the most; whether it came to be. */
  until(so: (p: Page) => boolean, seconds: number): boolean {
    for (const end = this.t + seconds; this.t < end; this.frame()) if (so(this)) return true;
    return so(this);
  }

  /** From the pad into the air at full power. */
  liftOff(seconds: number): void {
    this.run(0.5);
    this.frame(['throttleFull']);
    this.run(0.5);
    this.frame(['stage']);
    this.run(seconds);
  }

  /** Does what the card says with the keys it shows, and nothing else, for `seconds` or until `stop`. */
  follow(seconds: number, o: Following = {}): void {
    const fingers = new Fingers<NonNullable<GuideCardView['key']>>(o.hand ?? HANDS.slow, o.seed ?? 1);
    const queued: { at: number; press: Press }[] = [];
    let last = -Infinity;
    for (const end = this.t + seconds; this.t < end && !o.stop?.(this); ) {
      const key = this.assist.card?.key ?? null;
      const doing = fingers.at(key ? `${this.assist.card!.title.replace(/\d+/g, '')}|${key.verb}|${key.caps.join()}` : '', key, key?.verb !== 'Press', this.t);
      const axes: Push = {};
      for (const cap of doing?.act.caps ?? []) {
        const b = under(this.names, cap);
        if ('axis' in b) {
          if (doing!.act.verb === 'Hold' || fingers.tapping(this.t)) axes[b.axis] = b.value;
        } else if (doing!.first || this.t - last > TRY_AGAIN) {
          last = this.t;
          queued.push({ at: this.t, press: b.press }, ...(o.twice ? [{ at: this.t + 0.7, press: b.press }] : []));
        }
      }
      const due = queued.filter((x) => x.at <= this.t);
      queued.splice(0, queued.length, ...queued.filter((x) => x.at > this.t));
      this.frame(due.map((x) => x.press), axes);
    }
  }

  /** Does the steps of a goal of the card (`stepsOf`), one pass or until the card leads by itself again. */
  pursue(id: string, seconds: number, o: Following = {}): void {
    const end = this.t + seconds;
    for (const { press, axes } of stepsOf(this, id, o.hand, () => this.t >= end || (o.stop?.(this) ?? false))) this.frame(press, axes);
  }
}

/** What a player at the keys sees, and the keys there are. */
export interface Seat {
  readonly assist: Pick<FlightAssist, 'card'>;
  readonly snapshot: SimSnapshot;
  readonly names: ControlNames;
  /** Seconds since the page opened. */
  readonly t: number;
}

/** What the player does in a frame. `beside`: presses the button with this word on it, in the list of pilots. */
export interface Doing {
  press?: readonly Press[];
  axes?: Push;
  beside?: string;
}

/** How far the nose is from where the SAS turns it, rad. */
function offHold({ readouts: { sasMode }, navball: { markers } }: SimSnapshot): number {
  const at = sasMode in markers ? markers[sasMode as keyof typeof markers] : null;
  return at ? Math.acos(Math.max(-1, Math.min(1, at.y))) : 0;
}

/**
 * The steps of a goal of the card, done one after the other with the keys they show and each with the hand's delay, frame by
 * frame. It reads them as a player does: it waits for what a step says to wait for, holds a key until what the step names is
 * there, and leaves out a step that is gone when its turn comes.
 */
export function* stepsOf(p: Seat, id: string, hand: Hand = HANDS.slow, over: () => boolean): Generator<Doing, void> {
  const steps = (): readonly { text: string; keys: readonly string[] }[] => p.assist.card?.goals.find((g) => g.id === id)?.steps ?? [];
  const reach = (hand.notice[1] + hand.react[1] + hand.notice[0] + hand.react[0]) / 2;
  const late = (hand.react[0] + hand.react[1]) / 2;
  const drift = (): number => p.snapshot.readouts.target?.relSpeed ?? 0;
  /** So, frame after frame, until it is so or `seconds` are over. */
  function* until(so: () => boolean, seconds: number, doing: Doing = {}): Generator<Doing, void> {
    for (const end = p.t + seconds; p.t < end && !so(); ) yield doing;
  }
  const run = (seconds: number, doing?: Doing): Generator<Doing, void> => until(() => false, seconds, doing);
  // (Some steps count along in their text: a step is known by its first words.)
  const name = (text: string): string => text.replace(/[\d.,]+/g, '').slice(0, 24);
  const done = new Set<string>();
  while (!over()) {
    const step = steps().find((x) => !done.has(name(x.text)));
    if (!step) break;
    // (An order that comes back is an order.)
    if (/^Cut the engines/.test(steps()[0]!.text)) {
      yield* run(late);
      yield { press: ['throttleCut'] };
      break;
    }
    const { text } = step;
    const stands = (): boolean => steps().some((x) => name(x.text) === name(text));
    done.add(name(text));
    if (/until this line changes|^Wait:/.test(text) && step.keys.length === 0) {
      yield* until(() => over() || !steps().some((x) => x.text === text), 2000);
      // (What stands there now is new.)
      break;
    }
    if (/[Ss]peed time up/.test(text)) {
      while (stands() && !over()) {
        yield { press: ['warpUp'] };
        yield* run(1);
      }
      break;
    }
    // What the held key or the open throttle is for: the drift under a limit, or the closing speed up to one.
    const [, limit] = /reads (\d+) m\/s/.exec(text) ?? [];
    const rises = limit !== undefined && drift() < Number(limit);
    const reached = (): boolean => (rises ? drift() >= Number(limit) : drift() <= Number(limit ?? 0.4));
    let best = drift();
    const reading = (): boolean => {
      best = Math.min(best, drift());
      return reached() || (!rises && drift() > best + 0.3);
    };
    let ready = reach;
    for (const cap of step.keys) {
      // (A hand that waits for a number is ready when it comes.)
      yield* run(ready);
      if (over()) break;
      if (!stands()) {
        // (Gone before the hand was there: it may come back.)
        if (cap === step.keys[0]) done.delete(name(text));
        break;
      }
      const b = under(p.names, cap);
      if ('press' in b) {
        yield { press: [b.press] };
        const [, button] = /press (\w+) beside the name/.exec(text) ?? [];
        if (button) {
          yield* run(reach);
          yield { beside: button };
          yield* until(() => over() || !stands(), 60);
          break;
        }
        if (/once more if you are asked/.test(text)) {
          yield* run(late);
          if (stands()) yield { press: [b.press] };
        }
        if (/wait until the nose/.test(text) || (b.press.startsWith('sas:') && step.keys.length > 1)) yield* until(() => over() || offHold(p.snapshot) < 0.06, 300);
      } else if (b.axis === 'throttle') {
        yield* run(0.3, { axes: { throttle: b.value } });
        if (/at once/.test(text)) {
          yield* run(0.4);
          yield { press: ['throttleCut'] };
          break;
        }
        while (!over() && !(/reads/.test(text) ? reading() : steps()[0]?.text.startsWith('Cut the engines'))) yield {};
        if (!/reads/.test(text)) break;
        ready = late;
      } else {
        const axes = { [b.axis]: b.value };
        while (!over() && (/reads/.test(text) ? !reading() : stands())) yield { axes };
        yield* run(late, { axes });
      }
    }
  }
}
