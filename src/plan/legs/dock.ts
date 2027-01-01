import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { LegEnd, LegModel, LegOutput, PlanState, PlanView } from '@/core/contracts/plan';
import { clamp, DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { atRest, having, onLine, slide, thrustersOn, turnTo, watchPorts, weakest } from '../laws/approach';
import { armed, standing, type Approaching } from './approach-axis';

/** m/s toward the port, and in the last metres before it; there within what the ports catch at. */
const FAR = 0.25;
const NEAR = 0.04;
const LAST = 2.5;
/** So much of the least and of the most speed the ports catch at. */
const LEAST = 1.5;
const MOST = 0.6;
/** Sideways, m/s. */
const ACROSS_FAR = 0.25;
const ACROSS_NEAR = 0.04;
/** In the last metres it goes on under the first share of what the ports catch at, and stops over the second; nearer than this, m, it backs out, m/s. */
const GOES = 0.35;
const STOPS = 0.6;
const TOO_NEAR = 0.6;
const BACK = 0.05;
const BACK_OUT = 0.3;
/** s it waits before the port for that; tries; s the latches take at most; s for all of it. */
const WAITS = 60;
const TRIES = 3;
const DRAWS = 180;
const PATIENCE = 1500;
/** What is kept to come away from the other craft again, m/s. */
const KEPT = 3;

export const dock: LegModel = {
  kind: 'dock',
  applies: (s, caps) => (s.landed ? 'It stands on the ground.' : weakest(s, caps) > 0 ? null : 'It has no thrusters to dock with.'),
  predict: (s, l, w) => {
    const { pair, gap, by } = l.params as unknown as Approaching;
    const time = gap / FAR + LAST / NEAR + 60;
    const after: PlanState = { ...(standing(s, pair, 0, s.tick + Math.round(time * TICKS_PER_SECOND), w) ?? s), dockedTo: pair.port.craft };
    return having(after, by, 1 + KEPT, time);
  },
  fly: (l) => new Dock(l.params as unknown as Approaching),
};

class Dock {
  private readonly ports: ReturnType<typeof watchPorts>;
  private readonly on = thrustersOn();
  private readonly arm: ReturnType<typeof armed>;
  private begun: number | null = null;
  private tries = 1;
  /** It backs out to the beginning; after that it is over, or tried again. */
  private back = false;
  private open = false;
  /** s it has waited, and s the latches have had. */
  private waited = 0;
  private drawn = 0;
  private caught = false;
  private last: number | null = null;

  constructor(private readonly p: Approaching) {
    this.ports = watchPorts(p.pair);
    this.arm = armed(p.pair);
  }

  step(view: PlanView, out: LegOutput): LegEnd {
    const { state: s, caps, tick } = view;
    const dt = this.last === null ? 0 : (tick - this.last) / TICKS_PER_SECOND;
    this.last = tick;
    this.begun ??= tick;
    atRest(out);
    const look = this.ports(view);
    if (look === null || !look.own.free) return 'done';
    const { own, port, gap, tilt, spin, berth } = look;
    if (own.soft) {
      // The latches draw it in: nothing pushes against them.
      this.caught = true;
      this.drawn += dt;
      if (this.drawn < DRAWS) turnTo(s, caps, berth.q, spin, out);
      return 'going';
    }
    if (this.caught) this.miss();
    this.on(view, out);
    this.arm(view, own.armed, out);
    const [mine, theirs] = [own.capture, port.capture];
    const most = Math.min(mine.maxLateral, theirs.maxLateral);
    const straight = Math.min(mine.maxAngleDeg, theirs.maxAngleDeg, mine.maxRollDeg, theirs.maxRollDeg) * DEG;
    const beside = v3.len(look.aside);
    const over = tick - this.begun > PATIENCE * TICKS_PER_SECOND;
    const shut = !port.armed || !port.free || port.covered;
    if (over || shut) {
      this.back = true;
      this.tries = TRIES + 1;
    }
    const a = weakest(s, caps) / 2;
    const { gap: start } = this.p;
    if (this.back) {
      if (gap > start - 0.5) {
        if (this.tries > TRIES) return shut ? 'done' : { no: 'The two ports do not catch.' };
        this.back = false;
        this.waited = 0;
      }
      slide(s, caps, onLine(look, gap > start - 0.5 ? 0 : -Math.min(BACK_OUT, Math.max(BACK, start - gap)), ACROSS_FAR, a), out);
      turnTo(s, caps, berth.q, spin, out);
      return 'going';
    }
    const isNear = gap < LAST;
    const share = this.open ? STOPS : GOES;
    this.open = isNear ? beside < share * most && tilt < share * straight : tilt < 2 * straight;
    const catches = clamp(NEAR, LEAST * Math.max(mine.minClosing, theirs.minClosing), MOST * Math.min(mine.maxClosing, theirs.maxClosing));
    let closing = isNear ? catches : Math.min(FAR, catches + 0.1 * (gap - LAST));
    if (!this.open) {
      closing = isNear && gap < TOO_NEAR ? -BACK : 0;
      this.waited += dt;
      if (this.waited > WAITS) this.miss();
    }
    slide(s, caps, onLine(look, closing, isNear ? ACROSS_NEAR : ACROSS_FAR, a), out);
    turnTo(s, caps, berth.q, spin, out);
    return 'going';
  }

  private miss(): void {
    this.caught = false;
    this.drawn = 0;
    this.back = true;
    this.tries++;
  }
}
