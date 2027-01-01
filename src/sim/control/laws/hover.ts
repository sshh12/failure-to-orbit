/**
 * A LANDER BY THUMB. The stick asks for speed over the ground, the way the nose would lean, and the lever, about its middle, for speed
 * up and down; let go, it stands over the place it is at. The nose leans and the engine burns for that: nothing else pushes.
 */
import type { AssistLaw, AssistView, StationState } from '@/core/contracts/control';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { against, answer, asked, clamp, param, plain, point } from './levers';

/** Seconds in which a speed across is brought to what is asked: longer than the nose needs to lean, or it would swing. */
const ACROSS = 3;
const SWING = 2;
/** The same up and down. */
const SOON = 1;
/** How far off its middle the lever means anything. */
const MIDDLE = 0.06;
/** Under this speed a place is taken for the one to stand over, m/s. */
const STANDS = 0.5;
/** How it goes back there: share of the way a second, and the most, m/s. */
const BACK = 0.25;
const MOST_BACK = 1;
/** It comes down no faster than this at the ground, m/s, and so much more for each metre over it. */
const TOUCH = 0.5;
const EASES = 0.25;
/** On the ground: the engine stops, m. */
const DOWN = 0.1;
/** The nose is taken to be at least so upright when the thrust is divided by what of it lifts. */
const UPRIGHT = 0.5;

const off = (x: number, within: number): number => (Math.abs(x) <= within ? 0 : (x - Math.sign(x) * within) / (1 - within));

/** What the engine can and what is asked of it, or null: nothing to hover with, or too high for it to matter. */
function lift(view: AssistView): { most: number; least: number; g: number; up: Vec3 } | null {
  if (view.height > param(view, 'hoverUnder')) return null;
  const engine = view.effect('throttle');
  const g = v3.len(view.gravity);
  if (engine === null || engine.force.y <= 0 || g === 0) return null;
  return { most: engine.force.y / view.mass, least: engine.min, g, up: v3.scale(view.gravity, -1 / g) };
}

/** Why it cannot be done, for whoever asks for it: an engine that lifts the craft at its least never lets it down. */
export function tooLight(view: AssistView): string | null {
  const l = lift(view);
  if (l === null || l.least * l.most <= l.g) return null;
  return `Too light for its engine: ${((l.least * l.most) / l.g).toFixed(1)} of its weight at least`;
}

/** False: it does not hover here, and what is asked goes to the modules as it is. */
export function hovers(state: StationState, view: AssistView, applied: number[]): boolean {
  const l = lift(view);
  const f = view.frame(view.body);
  const ground = against(view, view.body, () => v3.zero());
  const m = state.memory;
  if (l === null || f === null || ground === null || l.least * l.most > l.g || l.most <= l.g) {
    m['over'] = m['high'] = m['down'] = 0;
    return false;
  }
  const { up, g } = l;
  const lever = off(2 * asked(state, view, 'throttle') - 1, MIDDLE);
  const vz = v3.dot(ground.v, up);
  if (lever > 0) m['down'] = 0;
  else if (view.height < DOWN) m['down'] = 1;

  // Across.
  const ahead = v3.normalize(v3.reject(v3.unitZ(), up));
  const right = v3.cross(up, ahead);
  const [x, y] = [asked(state, view, 'yaw'), asked(state, view, 'pitch')];
  const v = v3.reject(ground.v, up);
  const slow = Math.max(ACROSS, SWING * Math.sqrt(view.inertia.x / Math.max(1e-9, view.authority.x)));
  let want: Vec3;
  const here = quat.rotateInv(f.q, v3.neg(f.p));
  if (x !== 0 || y !== 0) {
    m['over'] = 0;
    want = v3.scale(v3.add(v3.scale(right, x), v3.scale(ahead, y)), param(view, 'across') / Math.max(1, Math.hypot(x, y)));
  } else {
    if (m['over'] !== 1 && v3.len(v) < STANDS) {
      m['over'] = 1;
      // (As it is told to a page: so that both sides stand over the same place.)
      for (const k of ['x', 'y', 'z'] as const) m[k] = Math.fround(here[k]);
    }
    want = v3.zero();
    if (m['over'] === 1) {
      const back = v3.reject(quat.rotate(f.q, v3.sub(v3.new(m['x']!, m['y']!, m['z']!), here)), up);
      const k = Math.min(BACK / slow, MOST_BACK / Math.max(1e-9, v3.len(back)));
      want = v3.scale(back, k);
    }
  }

  // Up and down.
  let sink = lever * param(view, 'sink');
  if (lever !== 0) m['high'] = 0;
  else {
    if ((m['high'] ?? 0) === 0 && Math.abs(vz) < STANDS) m['high'] = Math.fround(view.altitude) || 1e-3;
    if ((m['high'] ?? 0) !== 0) sink = clamp(BACK * (m['high']! - view.altitude), -MOST_BACK, MOST_BACK);
  }
  sink = Math.max(sink, -TOUCH - EASES * view.height);

  const az = clamp((sink - vz) / SOON, -g / 2, Math.min(g, l.most - g));
  const lean = Math.tan(view.height < param(view, 'lowAt') ? param(view, 'tiltLow') : param(view, 'tilt')) * Math.min(g, g + az);
  let a = v3.scale(v3.sub(want, v), 1 / slow);
  const share = v3.len(a) / lean;
  if (share > 1) a = v3.scale(a, 1 / share);

  plain(state, applied);
  answer(view, applied, 'pitch', 0);
  answer(view, applied, 'yaw', 0);
  if (m['down'] === 1) {
    answer(view, applied, 'throttle', 0);
    point(view, applied, up, (w) => quat.rotate(view.axes, w));
    return true;
  }
  const burn = (g + az) / (Math.max(UPRIGHT, up.y) * l.most);
  // (Never quite shut: an engine has only so many starts.)
  answer(view, applied, 'throttle', clamp((burn - l.least) / (1 - l.least), 1e-3, 1));
  point(view, applied, v3.addScaled(a, up, g + az), (w) => quat.rotate(view.axes, w));
  return true;
}

export const HOVER_MEMORY = ['x', 'y', 'z', 'over', 'high', 'down'] as const;

export const hover: AssistLaw = {
  id: 'hover',
  setPoints: ['near'],
  memory: HOVER_MEMORY,
  needs: [],
  step: (state, view, applied) => {
    if (!hovers(state, view, applied)) plain(state, applied);
  },
};
