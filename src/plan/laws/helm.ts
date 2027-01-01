/** WHAT A LEG AT SEA SAYS TO A SHIP'S HELM: her levers at rest, and a heading and a speed for the assist to keep. */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { LegOutput, PlanView } from '@/core/contracts/plan';
import { DEG, wrapPi } from '@/core/math/scalar';

export const NO_SEA = 'There is no water under it.';

/** s after the levers are put to rest until something is given to keep: an assist that sees one moved forgets what it kept. */
const RESTS = 0.5;
/** A change of less than this is not worth a word: rad, m/s. */
const SAME_WAY = 0.5 * DEG;
const SAME_SPEED = 0.1;

export class Helm {
  private begun: number | null = null;
  private heading: number | null = null;
  private speed: number | null = null;

  /** Rudder amidships and the bells on stop: what she keeps says what they do. Seconds since that was said first. */
  stop(tick: number, out: LegOutput): number {
    this.begun ??= tick;
    Object.assign(out.channels, { rudder: 0, bells: 0 });
    return (tick - this.begun) / TICKS_PER_SECOND;
  }

  /** Whether what she is given to keep will be kept. */
  ready(tick: number): boolean {
    return this.begun !== null && tick - this.begun >= RESTS * TICKS_PER_SECOND;
  }

  /** What she is to keep; null: nothing. What a hand does itself the assist is not told. */
  keeps(view: PlanView, out: LegOutput, heading: number | null, speed: number | null): void {
    if (!this.ready(view.tick)) return;
    if (heading !== null && view.value('hands:course') === 0) {
      if (this.heading === null || Math.abs(wrapPi(heading - this.heading)) >= SAME_WAY) this.heading = heading;
      out.setPoints.push({ kind: 'value', id: 'heading', value: this.heading });
    }
    if (speed !== null && view.value('hands:way') === 0) {
      if (this.speed === null || speed === 0 || Math.abs(speed - this.speed) >= SAME_SPEED) this.speed = speed;
      out.setPoints.push({ kind: 'value', id: 'speed', value: this.speed });
    }
  }
}
