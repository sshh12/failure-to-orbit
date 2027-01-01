/**
 * ALONGSIDE: what is left of her way is taken off, she is turned to the line of the pier, comes abreast of her place and is laid against
 * the fenders, where her lines go fast. The assist does all that with the harbour's tugs; here it is told where, and watched.
 */
import type { SetPoint } from '@/core/contracts/control';
import type { PartKey } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { LegModel, LegOutput, PlanView } from '@/core/contracts/plan';
import { DEG, wrapPi } from '@/core/math/scalar';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { ABREAST } from '@/sim/control/laws/sail';
import { Helm, NO_SEA } from '../laws/helm';
import { afloatAt, broughtTo, exactly, isBefore, laidIn, type Lie, lieAt, type Quay, type Ship, type Turning, wayOf } from '../laws/sea';

export interface Berthing extends Turning {
  quay: Quay;
  /** The fenders, in the axes of the part they are on. */
  part: PartKey;
  ends: [Vec3Tuple, Vec3Tuple];
  ship: Ship;
}

/** A ship that has moved no farther than this, m and rad, in so many s comes no nearer: she is told again, and so often. */
const MOVED = 1;
const TURNED = 1 * DEG;
const LOOKS = 90;
const TRIES = 3;
/** Of what she may lie off the middle of the berth: from here on she lies well. */
const WELL = 0.4;
/** Half of the piece of the fenders she is laid along, m. She is brought on until she is that near to it: a good deal nearer than she has to be, for the swell takes the last of it from her again. */
const PIECE = 0.25;
/** With less water than this, m, between her and the fenders she is not moved along them any more, unless her lines find nothing there. */
const CLOSE = 3;
/** s for which her berth is not named before it is named again. */
const PAUSE = 1;

const berthing = (params: Record<string, unknown>): Berthing => params as unknown as Berthing;

export const berth: LegModel = {
  kind: 'berth',
  applies: (s, caps) => (caps.sea === null ? 'It is no ship.' : s.afloat === undefined ? NO_SEA : s.afloat.held !== null ? 'It is still held by its lines or its anchor.' : null),
  predict: (s, leg) => {
    const { quay, ship, part: _part, ends: _ends, ...sea } = berthing(leg.params);
    const now = afloatAt(s, sea);
    const lie = lieAt(now, quay, ship);
    const time = laidIn(lie, ship, s.kg);
    const p = v3.addScaled(v3.fromTuple(quay.p), v3.fromTuple(quay.out), ship.beam / 2);
    const heading = now.heading + lie.turn;
    const after = broughtTo(s, sea, p, heading, 0, time);
    const starboard = v3.dot(wayOf(p, heading + Math.PI / 2), v3.fromTuple(quay.out)) < 0;
    return { after: { ...after, landed: true, afloat: { held: 'berth', quay: starboard ? [ship.beam, 0] : [0, ship.beam] } }, need: { dv: { mean: 0, sigma: 0 }, time, ignitions: 0, kg: {} } };
  },
  fly: (leg) => new Berths(berthing(leg.params)),
};

class Berths {
  private readonly helm = new Helm();
  private begun = false;
  /** On which side of the middle of the berth she is too far off, along it; 0: on neither. */
  private side = 0;
  private last: { tick: number; p: Vec3; heading: number } | null = null;
  private tries = 0;
  private pause = -Infinity;

  constructor(private readonly b: Berthing) {}

  /**
   * The line she is laid along, a short piece of that of the fenders. The assist stops as soon as she is abreast of it: it is so far past the
   * middle of the berth that she is at the middle then. (At the head of a pier her lines would find nothing else.)
   */
  private point({ along, clear }: Lie): SetPoint {
    const { part, ends, quay, ship } = this.b;
    const most = exactly(quay, ship);
    if (this.side * along < WELL * most) this.side = 0;
    if (Math.abs(along) > most && (clear > CLOSE || this.tries > 0)) this.side = Math.sign(along);
    const [a, b] = ends.map(v3.fromTuple) as [Vec3, Vec3];
    const at = quay.half - this.side * ABREAST * ship.length;
    const points = [at - PIECE, at + PIECE].map((m) => v3.toTuple(v3.lerp(a, b, m / (2 * quay.half))));
    return { kind: 'path', id: 'berth', frame: { kind: 'part', craft: part.craft, part: part.part }, points, speeds: [0, 0] };
  }

  step(view: PlanView, out: LegOutput): ReturnType<ReturnType<LegModel['fly']>['step']> {
    const { state, tick } = view;
    if (!state.afloat) return { no: NO_SEA };
    this.helm.stop(tick, out);
    if (state.afloat.held === 'berth') return 'done';
    const now = afloatAt(state, this.b);
    const lie = lieAt(now, this.b.quay, this.b.ship);
    // (The way here was to be asked for again before its end: from where she is another plan leads on.)
    if (!this.begun && !isBefore(lie, this.b.ship)) return 'done';
    this.begun = true;
    // (Who pushes her with a stick of their own brings her there themselves: she is only kept along the pier.)
    const mine = view.value('hands:side') === 0 && view.value('hands:course') === 0;
    if (!mine) this.last = null;
    else if (this.last === null || v3.dist(now.p, this.last.p) > MOVED || Math.abs(wrapPi(now.heading - this.last.heading)) > TURNED) this.last = { tick, ...now };
    else if (tick - this.last.tick > LOOKS * TICKS_PER_SECOND) {
      if (++this.tries >= TRIES) return { no: 'It does not come to its berth: something is in the way, or no tug is there.' };
      this.last = null;
      this.pause = tick + PAUSE * TICKS_PER_SECOND;
    }
    this.helm.keeps(view, out, mine ? null : now.heading + lie.turn, 0);
    if (mine && this.helm.ready(tick) && tick >= this.pause) out.setPoints.push(this.point(lie));
    return 'going';
  }
}
