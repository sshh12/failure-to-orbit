/**
 * UNDER WAY: along a line over the water, by a heading and a speed the assist keeps. She comes to rest where it ends or passes there,
 * goes slowly where a pier is near, and is turned on the spot where there are tugs to do it.
 */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { LegModel } from '@/core/contracts/plan';
import { DEG, wrapPi } from '@/core/math/scalar';
import { v3, type Vec3Tuple } from '@/core/math/vec3';
import { Helm, NO_SEA } from '../laws/helm';
import { afloatAt, broughtTo, byQuay, courseOn, harbourOf, hasTugs, headingOf, IN_HARBOUR, isBefore, lieAt, type Quay, type Ship, stopsIn, type Turning, turnedIn, TURNS } from '../laws/sea';

export interface Steaming extends Turning {
  /** On the still water, from where she is. */
  line: Vec3Tuple[];
  /** The fastest she is to go, m/s. */
  most: number;
  /** At its end she has come to rest, or is as fast as before; 'here': she comes to rest as soon as she can. */
  ends: 'rest' | 'passing' | 'here';
  /** As near to the end as this, m, and as slow as that, m/s, she is there. */
  within: number;
  slow: number;
  /** m along the line after which the way is asked for again; null: all of its water is known. */
  again: number | null;
  /** Of the berth she is bound for: before it she is turned only once, along it. */
  quay: Quay | null;
  ship: Ship;
}

/** She is to go or to turn and does neither: m/s and rad, and s until she is backed out of what holds her, for so long; so often that helps. */
const MOVES = 0.15;
const TURNED = 2 * DEG;
const STUCK = 60;
const BACKS = 40;
const ASTERN = -1.5;
const TRIES = 3;
/** Of her top speed, what she needs to come round where no tug helps her. */
const STEERAGE = 0.25;
/** What gathering speed and losing it costs beside the way at that speed, as a share of the time she stops in from full speed. */
const SLOWS = 1;

const steaming = (params: Record<string, unknown>): Steaming => params as unknown as Steaming;

export const steam: LegModel = {
  kind: 'steam',
  applies: (s, caps) => (caps.sea === null ? 'It is no ship.' : s.afloat === undefined ? NO_SEA : s.afloat.held !== null ? 'It is still held by its lines or its anchor.' : null),
  predict: (s, leg) => {
    const { line, most, ends, ship, quay, ...sea } = steaming(leg.params);
    const points = line.map(v3.fromTuple);
    const whole = points.reduce((sum, p, i) => (i === 0 ? 0 : sum + v3.dist(p, points[i - 1]!)), 0);
    const [before, last] = [points[points.length - 2]!, points[points.length - 1]!];
    const pier = Math.min(...s.afloat!.quay);
    const slowly = Math.min(whole, Math.max(0, harbourOf(ship) - pier) + (quay === null ? 0 : harbourOf(ship)));
    const turn = Math.abs(wrapPi(courseOn(points, 0, points[0]!, ship).heading - afloatAt(s, sea).heading));
    const turns = turn < TURNS[0] ? 0 : hasTugs(pier) ? turnedIn(turn, ship, s.kg) : (turn * ship.turnRadius) / (STEERAGE * ship.max);
    const time = (ends === 'here' ? 0 : turns + slowly / Math.min(most, IN_HARBOUR) + (whole - slowly) / most) + (SLOWS * ship.stop) / ship.max;
    const heading = headingOf(last, v3.sub(last, before));
    const after = broughtTo(s, sea, last, heading, ends === 'passing' ? most : 0, time);
    return { after: { ...after, landed: s.landed || ends !== 'passing', afloat: { held: null, quay: [Infinity, Infinity] } }, need: { dv: { mean: 0, sigma: 0 }, time, ignitions: 0, kg: {} } };
  },
  fly: (leg) => {
    const { line, most, ends, within, slow, again, quay: berth, ship, ...sea } = steaming(leg.params);
    const points = line.map(v3.fromTuple);
    const helm = new Helm();
    let at = 0;
    let turning = false;
    let last: { tick: number; heading: number } | null = null;
    let back = -Infinity;
    let tries = 0;
    return {
      step: (view, out) => {
        const { state, tick } = view;
        if (!state.afloat) return { no: NO_SEA };
        helm.stop(tick, out);
        const now = afloatAt(state, sea);
        const quay = Math.min(...state.afloat.quay);
        const course = courseOn(points, at, now.p, ship, quay < harbourOf(ship));
        at = course.at;
        const goes = v3.len(now.v);
        if ((ends === 'here' || course.left <= within) && (ends === 'passing' || goes <= slow)) return 'done';
        if (again !== null && at >= again) return 'done';

        const off = Math.abs(wrapPi(course.heading - now.heading));
        turning = off > TURNS[turning ? 1 : 0];
        if (turning && berth !== null && goes <= IN_HARBOUR && isBefore(lieAt(now, berth, ship), ship)) return 'done';
        let speed = ends === 'here' ? 0 : Math.min(most, byQuay(quay, ship), ends === 'rest' ? stopsIn(course.left, ship) : Infinity);
        if (turning) speed = hasTugs(quay) ? 0 : Math.max(speed, Math.min(most, STEERAGE * ship.max));
        if (tick < back) {
          helm.keeps(view, out, now.heading, ASTERN);
          return 'going';
        }
        helm.keeps(view, out, course.heading, speed);

        // (What a hand does with her is no sign of anything.)
        const mine = view.value('hands:course') === 0 && view.value('hands:way') === 0;
        if (!mine || ends === 'here' || goes > MOVES || last === null || Math.abs(wrapPi(now.heading - last.heading)) > TURNED) last = { tick, heading: now.heading };
        else if (tick - last.tick > STUCK * TICKS_PER_SECOND) {
          if (++tries > TRIES) return { no: 'It gets no further: something holds it.' };
          back = tick + BACKS * TICKS_PER_SECOND;
          last = null;
        }
        return 'going';
      },
    };
  },
};
