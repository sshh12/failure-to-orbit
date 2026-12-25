/**
 * Somebody with a phone in their hands who has never flown: reads the card, finds the control it names on the glass, and does
 * that one thing with a thumb, after a human moment. Knows nothing of the flight but the words.
 */
import { Fingers, HANDS, type Hand } from '../unit/pilot/novice';

interface Point {
  x: number;
  y: number;
}

/** The phone, as eyes and thumbs have it. */
export interface Phone {
  /** What the card asks for: "Tap Stage", "Push Turn ↓"; '' for nothing. */
  card(): Promise<string>;
  /** The middle of a control. */
  at(slot: string): Promise<Point>;
  /** Where a word of the open ring stands. */
  choice(word: string): Promise<Point>;
  /** A press on a word of the open sheet. */
  press(word: string): Promise<void>;
  down(finger: number, p: Point): Promise<void>;
  to(finger: number, p: Point): Promise<void>;
  up(finger: number): Promise<void>;
  /** So long goes by. */
  wait(ms: number): Promise<void>;
}

const LEFT = 1;
const RIGHT = 2;
/** Points a thumb pushes the stick, and pulls the lever in one stroke and for a little. */
const WAY = { stick: 45, stroke: 150, little: 6 };
const PUSH: Readonly<Record<string, readonly [number, number]>> = { '↑': [0, -1], '↓': [0, 1], '←': [-1, 0], '→': [1, 0] };

export class ThumbReader {
  private readonly hand: Fingers<string>;
  private steering = '';
  /** Every card in the order it came. */
  readonly story: string[] = [];

  constructor(
    private readonly phone: Phone,
    hand: Hand = HANDS.tidy,
    seed = 1,
  ) {
    this.hand = new Fingers(hand, seed);
  }

  /** What the hands do at `t`, seconds. */
  async step(t: number): Promise<void> {
    const card = await this.phone.card();
    if (this.story.at(-1) !== card) this.story.push(card);
    const doing = this.hand.at(card, card || null, card.includes('Turn'), t);
    const [, verb = '', what = ''] = /^(\w+) (.+)$/.exec(doing?.act ?? '') ?? [];
    const way = what.at(-1)!;
    const steers = what.startsWith('Turn') && (verb === 'Push' || this.hand.tapping(t)) ? way : '';
    if (steers !== this.steering) await this.steer(steers);
    if (!doing || what.startsWith('Turn')) return;
    if (what.startsWith('Thr')) {
      if (verb === 'Pull' ? doing.first : this.hand.tapping(t)) await this.pull((way === '↑' ? -1 : 1) * (verb === 'Pull' ? WAY.stroke : WAY.little), verb === 'Pull' ? 2 : 1);
    } else if (doing.first) await this.once(what);
  }

  private async steer(way: string): Promise<void> {
    if (this.steering) await this.phone.up(LEFT);
    this.steering = way;
    if (!way) return;
    const from = await this.phone.at('stick');
    const [x, y] = PUSH[way]!;
    await this.phone.down(LEFT, from);
    await this.phone.to(LEFT, { x: from.x + x * WAY.stick, y: from.y + y * WAY.stick });
  }

  private async pull(way: number, strokes: number): Promise<void> {
    const from = await this.phone.at('lever');
    for (let i = 0; i < strokes; i++) {
      await this.phone.down(RIGHT, from);
      await this.phone.wait(20);
      await this.phone.to(RIGHT, { x: from.x, y: from.y + way / 2 });
      await this.phone.to(RIGHT, { x: from.x, y: from.y + way });
      await this.phone.wait(20);
      await this.phone.up(RIGHT);
      await this.phone.wait(20);
    }
  }

  private async tap(p: Point): Promise<void> {
    await this.phone.down(RIGHT, p);
    await this.phone.wait(80);
    await this.phone.up(RIGHT);
    await this.phone.wait(120);
  }

  private async once(what: string): Promise<void> {
    const [head, item] = what.split(' › ');
    if (head === 'Hold') {
      const from = await this.phone.at('a');
      await this.phone.down(RIGHT, from);
      await this.phone.wait(60);
      await this.phone.to(RIGHT, await this.phone.choice(item!));
      await this.phone.wait(60);
      return this.phone.up(RIGHT);
    }
    if (head === 'More') {
      await this.tap(await this.phone.at('strip'));
      await this.phone.press(item!);
      return this.tap(await this.phone.at('strip'));
    }
    const slot = { Stage: 'main', Steady: 'steady', Auto: 'auto', Use: 'use', Slide: 'b' }[what];
    if (!slot) throw new Error(`the card names "${what}", and nothing on the glass is called that`);
    return this.tap(await this.phone.at(slot));
  }
}
