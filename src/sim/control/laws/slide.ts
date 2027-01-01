/**
 * THRUSTERS BY SPEED: a push asks for a speed against what is near, and a hand let go stands still beside it. The nearer the slower, and
 * towards it never faster than half of what the thrusters have can stop.
 */
import type { AssistLaw, AssistView, StationState } from '@/core/contracts/control';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { against, answer, asked, clamp, param, plain } from './levers';

/** Seconds in which a speed is brought to what is asked, and what counts as there, m/s. */
const SOON = 1;
const THERE = 0.01;
/** What of the thrusters stopping is planned with. */
const HALF = 0.5;
/** Across the way it goes no faster than it can stop in so many seconds: a thumb that is late swings about the middle else. */
const STOPS = 5;
/** With fine control, the share of every speed. */
const FINE = 0.1;
const AXES = [['slideX', 'x'], ['slideY', 'y'], ['slideZ', 'z']] as const;

/** False: there is nothing near that was named, or nothing to push with. */
export function slides(state: StationState, view: AssistView, applied: number[]): boolean {
  const near = state.setPoints.find((p) => p.id === 'near' && p.kind === 'path');
  if (near?.kind !== 'path') return false;
  const [face] = near.points;
  const to = against(view, near.frame, (f) => v3.add(f.p, quat.rotate(f.q, v3.fromTuple(face!))));
  const push = AXES.map(([id, k]) => (view.effect(id)?.force[k] ?? 0) / view.mass);
  if (to === null || push.every((a) => a === 0)) return false;
  if (view.caught) {
    plain(state, applied);
    for (const [id] of AXES) answer(view, applied, id, 0);
    return true;
  }
  // The way from the nearest of its own ports, else from the middle of the craft.
  const way = view.ports.reduce<Vec3 | null>((best, port) => {
    const w = v3.sub(to.p, port);
    return best === null || v3.len(w) < v3.len(best) ? w : best;
  }, null) ?? to.p;
  const d = v3.len(way);
  const [far, close] = [param(view, 'slideFar'), param(view, 'slideNear')];
  const top = clamp(close + ((far - close) * d) / param(view, 'farAt'), close, far) * (asked(state, view, 'fine') > 0 ? FINE : 1);
  let want = v3.scale(v3.new(asked(state, view, 'slideX'), asked(state, view, 'slideY'), asked(state, view, 'slideZ')), top);
  if (d > 0) {
    const line = v3.scale(way, 1 / d);
    const a = 1 / push.reduce((sum, x, i) => sum + Math.abs(line[AXES[i]![1]]) / Math.max(1e-9, x), 0);
    const most = Math.sqrt(2 * HALF * a * d) + close;
    const inward = v3.dot(want, line);
    const across = v3.addScaled(want, line, -inward);
    const share = Math.max(1, ...AXES.map(([, k], i) => (push[i] === 0 ? 1 : Math.abs(across[k]) / (STOPS * push[i]!))));
    want = v3.addScaled(v3.scale(across, 1 / share), line, Math.min(inward, most));
  }
  plain(state, applied);
  AXES.forEach(([id, k], i) => {
    const off = want[k] - to.v[k];
    answer(view, applied, id, push[i] === 0 || Math.abs(off) < THERE ? 0 : clamp(off / (SOON * push[i]!), -1, 1));
  });
  return true;
}

export const slide: AssistLaw = {
  id: 'slide',
  setPoints: ['near'],
  memory: [],
  needs: [],
  step: (state, view, applied) => {
    if (!slides(state, view, applied)) plain(state, applied);
  },
};
