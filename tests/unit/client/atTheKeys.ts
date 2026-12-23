/**
 * A PILOT OF THE SHARED UNIVERSE AT THE KEYS: the page's help and its list of pilots around a bot's session, frame by frame,
 * and a hand that does what they say with the keys they show (`stepsOf`: the same hand as in practice).
 */
import { createFlightAssist, type FlightAssist } from '@/app/assist';
import { createFriends, type Friends } from '@/app/friends';
import type { ButtonAction, ControlInputs } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { createFlightController, DEFAULT_BINDINGS, type FlightInputFrame } from '@/input';
import type { Bot } from '../../net/client/harness/world';
import { memory, NO_AXES, stepsOf, type Doing, type Seat } from '../app/page';
import { HANDS, type Hand } from '../pilot/novice';

const FRAME = 1 / 60;

export class AtTheKeys implements Seat {
  readonly notes: string[] = [];
  readonly assist: FlightAssist;
  readonly friends: Friends;
  readonly bindings = DEFAULT_BINDINGS;
  snapshot: SimSnapshot;
  t = 0;
  private hand: Iterator<Doing, void> | null = null;

  constructor(defs: DefLibrary, bot: Bot) {
    const { session, accountId } = bot;
    const notify = (m: string): void => void this.notes.push(m);
    const controller = createFlightController({ notify });
    this.assist = createFlightAssist({ defs, session, bindings: this.bindings, storage: memory(), notify, setThrottle: (v) => controller.setThrottle(v), padStay: () => session.stores.rules.get().pads.maxStay });
    this.friends = createFriends({ defs, net: session, shared: () => true, me: () => accountId, commands: () => session.commands, bindings: this.bindings, storage: memory(), notify, inviteLink: () => '', copy: () => Promise.resolve() });
    let held: ControlInputs | null = null;
    this.snapshot = session.peek();
    bot.pilot = () => held;
    bot.onFrame = (s) => {
      this.snapshot = s;
      this.t += FRAME;
      this.assist.update(s, FRAME, true);
      this.friends.update(s, this.t, true);
      const doing = this.hand?.next().value ?? {};
      if (doing.beside) this.press(doing.beside);
      const f = { axes: { ...NO_AXES, ...doing.axes }, pressed: new Set((doing.press ?? []) as ButtonAction[]), ui: new Set(), pointer: { x: 0, y: 0, dx: 0, dy: 0, wheel: 0, buttons: 0, overUi: false }, keyboardLocked: false } as unknown as FlightInputFrame;
      held = controller.update(this.assist.input(this.friends.input(f, s, this.t), s), s, session.commands, FRAME, { view: 'external', pointerCaptured: false });
    };
  }

  /** From now on it does the steps of this goal, over and over. */
  pursue(id: string, hand: Hand = HANDS.slow): void {
    const again = function* (p: Seat): Generator<Doing, void> {
      for (;;) {
        yield* stepsOf(p, id, hand, () => false);
        yield {};
      }
    };
    this.hand = again(this);
  }

  /** It answers whoever invites it, a few seconds after the invitation is there, and does nothing else. */
  answers(): void {
    const wait = function* (p: AtTheKeys): Generator<Doing, void> {
      for (;;) {
        for (const from = p.t; p.friends.view.prompt && p.t < from + 4; ) yield {};
        yield p.friends.view.prompt ? { press: ['acceptPrompt'] } : {};
      }
    };
    this.hand = wait(this);
  }

  /** The button with this word on it, in the open list of pilots. */
  private press(word: string): void {
    const row = this.friends.view.list?.rows.find((r) => r.meet === word.toLowerCase());
    if (!row) throw new Error(`no pilot of the list has a button "${word}"`);
    this.friends.meet(row.id);
  }
}
