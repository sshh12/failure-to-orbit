import type { CraftId } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { LegModel, PlanState, SeenCraft } from '@/core/contracts/plan';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { atRest, slide, thrustersOn, turnTo, weakest } from '../laws/approach';

export interface ClearingOff {
  from: CraftId;
  /** m from middle to middle. */
  distance: number;
  /** Which way it goes, where the ladder has seen somebody in the way it would take by itself. */
  way?: Vec3;
}

/** So slow while hulls are beside each other, and m/s for every m that lies between them already; at most, m/s. */
const GENTLE = 0.3;
const OPENING = 0.03;
const FASTEST = 3;
/** Slowed down over this long, s, the last of it at this speed; it has stopped at that, m/s. */
const LAST = 20;
const SLOWEST = 0.1;
const STOPPED = 0.15;
/** Before a port it goes straight out of it: within this angle from its face, and this far beside it, m. */
const CONE = 30 * DEG;
const BESIDE = 2;
const PATIENCE = 1800;

/** The way out: along the port it stands before, else straight away from the middle of the other craft. */
export function wayOut(at: Vec3, from: SeenCraft): Vec3 {
  let [out, nearest]: [Vec3, number] = [v3.normalize(at), Infinity];
  for (const port of from.ports) {
    const n = quat.rotate(from.q, v3.fromTuple(port.out));
    const off = v3.sub(at, quat.rotate(from.q, v3.fromTuple(port.at)));
    const gap = v3.dot(off, n);
    const beside = v3.len(v3.addScaled(off, n, -gap));
    if (gap > 0 && beside < BESIDE + gap * Math.tan(CONE) && beside < nearest) [out, nearest] = [n, beside];
  }
  return out;
}

export const clearOff: LegModel = {
  kind: 'clear-off',
  applies: (s, caps) => (s.landed ? 'It stands on the ground.' : weakest(s, caps) > 0 ? null : 'It has no thrusters to back away with.'),
  predict: (s, l, w) => {
    const { from, distance } = l.params as unknown as ClearingOff;
    const other = w.craft(from, s.tick);
    const gone = { dv: { mean: 0, sigma: 0 }, time: 0, ignitions: 0, kg: {} };
    if (other === null) return { after: s, need: gone };
    const left = Math.max(0, distance - v3.dist(s.r, other.r));
    const time = left / Math.min(FASTEST, 1 + left / 200) + 2 * LAST;
    const tick = s.tick + Math.round(time * TICKS_PER_SECOND);
    const then = w.craft(from, tick) ?? other;
    const at = v3.sub(s.r, other.r);
    const after: PlanState = { ...s, tick, r: v3.addScaled(then.r, v3.len(at) > 0 ? v3.normalize(at) : v3.unitX(), Math.max(distance, v3.len(at))), v: v3.clone(then.v), w: v3.zero() };
    return { after, need: { ...gone, time } };
  },
  fly: (l) => {
    const { from, distance, way: given } = l.params as unknown as ClearingOff;
    const on = thrustersOn();
    let begun: number | null = null;
    /** From the other's middle: where it stood at first, and which way it goes from there. */
    let line: { at: Vec3; way: Vec3 } | null = null;
    return {
      step: (view, out) => {
        const { tick, state: s, caps } = view;
        begun ??= tick;
        atRest(out);
        const other = view.craft(from);
        if (other === null || other.body !== s.body || tick - begun > PATIENCE * TICKS_PER_SECOND) return 'done';
        on(view, out);
        const at = v3.sub(s.r, other.r);
        const v = v3.sub(s.v, other.v);
        const away = v3.len(at);
        if (away >= distance - 0.5 && v3.len(v) < STOPPED) return 'done';
        line ??= { at, way: given ?? wayOut(at, other) };
        const { way } = line;
        const a = weakest(s, caps) / 2;
        const left = distance - away;
        const gone = v3.len(v3.sub(at, line.at));
        const pace = left < 0 ? 0 : Math.min(GENTLE + OPENING * gone, FASTEST, Math.max(SLOWEST, left / LAST), Math.sqrt(a * left) + SLOWEST);
        slide(s, caps, v3.sub(v3.scale(way, pace), v), out);
        if (v3.len(s.w) > 0.1 * DEG) turnTo(s, caps, s.q, v3.zero(), out);
        return 'going';
      },
    };
  },
};
