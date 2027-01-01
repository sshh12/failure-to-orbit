/**
 * DOWN A GLIDE PATH to a runway or to a deck that goes on and heaves, and what comes after: the roll-out, the wire, or away again with
 * full power when no wire holds.
 *
 * All of it is flown against where the strip will be once the craft is over it (`AssistView.frame` tells ahead), so a deck that is down
 * now and up by then is come to as if it stood up already. The law belongs to the craft: on a slow line only the word to begin comes late.
 *
 * Its way is a path of three places in the frame of the strip: one on the glide path, where it meets the strip, and the strip's far end.
 * The speed of the first is the speed of the approach. A nudge at the stick is an offset, and the lever is whoever's who takes it.
 */
import type { AssistLaw, AssistView, SetPoint, StationState } from '@/core/contracts/control';
import { stepsOf, valueOf } from '@/core/controls/bind';
import { clamp, DEG, smoothstep } from '@/core/math/scalar';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { type Hands, handsMean, type StickMemory } from './stick';
import { type AirView, flyWings, onWheels, stallSpeed, type WingsMemory } from './wings';

/** `down`: for how long it has been since the wheels first touched; `held`: how long it has been held by a wire, s. */
const OWN_MEMORY = ['down', 'held'] as const;
type Memory = Record<(typeof OWN_MEMORY)[number], number> & StickMemory & WingsMemory;

/** How far ahead a deck is looked for, s: no swell is known for longer. */
const AHEAD = 12;
/** A height over the glide path is made good so fast, 1/s, sinking no more than this many times as fast as along it, and no faster up than that. */
const HEIGHT_QUICK = 0.45;
const SINK_MOST = 1.9;
const RISE_MOST = 1;
/** The line is come to as if it were steered for a point so many seconds ahead on it, at no more than this share of the speed across. */
const LINE_AHEAD = 3;
const ACROSS_MOST = 0.5;
/** Most bank, rad, high up and over the strip; and between which heights it grows, m. */
const BANK_MOST = [6 * DEG, 30 * DEG] as const;
const BANK_GROWS = [10, 80] as const;
/** What a stick held over adds: to the path, and to the way across. */
const NUDGE_PATH = 1.5 * DEG;
const NUDGE_ACROSS = 3 * DEG;
/** Over a runway she sinks no faster than this and her height over so many seconds, m/s: the last metres take her to a soft touch. Engines idle at so many seconds of sinking. */
const TOUCH = 0.5;
const FLARES = 2.2;
const IDLE = 0.8;
/** On the wheels: her nose is pressed on its wheel, rad; brakes are on after so long, s, and at least so much of them. */
const NOSE_DOWN = 1.5 * DEG;
const BRAKES_AFTER = 0.5;
const LEAST_BRAKE = 0.4;
/** She is to stand so far before the end of the strip, m. */
const SPARE = 80;
/** The line is come back to over so many metres, or what she rolls in so many seconds, and with no more pull to the side than this, m/s^2. */
const ROLL_BACK = [30, 1.5] as const;
const SIDEWAYS = 2.5;
/** The nose wheel hands over to the rudder between these, m/s. */
const STEER_FADES = [25, 45] as const;
/** A wire pulls back by more than this, m/s^2; the engines go to idle once it has for so long, s. Slower than this she stands in it, m/s. */
const WIRE_PULLS = 5;
const SURE = 1;
const STANDS = 1;
/** Past the wires: up with this path, her nose no higher than that on the wheels, rad, until she is so high over the strip, m; then on at so much over her speed. */
const AWAY = 5 * DEG;
const NOSE_UP = 9 * DEG;
const CLEAR = 60;
const ON = 1.25;
/** A hand off the middle by this much steers. */
const MOVED = 0.05;

const pathOf = (state: StationState): Extract<SetPoint, { kind: 'path' }> | null => {
  const point = state.setPoints.find((p) => p.id === 'final');
  return point?.kind === 'path' && point.points.length >= 3 ? point : null;
};

/** How she lies to the strip: in her own axes of now, from her centre of mass, over the turning body. */
interface Lie {
  up: Vec3;
  /** m left to where the glide path meets the strip and to its end; m to starboard of its middle; how fast both change for the better, m/s. */
  left: number;
  end: number;
  off: number;
  closing: number;
  drifts: number;
  /** m her hook is, or else her middle, over where the glide path will meet the strip by the time she is there. */
  over: number;
  /** Tangent of the glide path. */
  slope: number;
  /** Where the strip goes, from the nose to starboard, rad. */
  along: number;
}

/** What is to come down on the strip: the point of a hook that is fitted, else her middle, for she is held off before her wheels touch. */
function lowest({ handling: { hookBehind = 0, hookBelow = 0 }, com }: AssistView, hooked: boolean): Vec3 {
  return hooked ? v3.sub({ x: 0, y: -hookBehind, z: -hookBelow }, com) : v3.zero();
}

function lieOf(view: AssistView, { frame, points }: Extract<SetPoint, { kind: 'path' }>, hooked: boolean): Lie | null {
  const f = view.frame(frame);
  const b = view.frame(view.body);
  if (f === null || b === null) return null;
  const up = v3.normalize(v3.neg(b.p));
  const place = (k: number): Vec3 => v3.add(f.p, quat.rotate(f.q, v3.fromTuple(points[k]!)));
  const [high, aim, end] = [place(0), place(1), place(points.length - 1)];
  const along = v3.normalize(v3.reject(v3.sub(end, aim), up));
  const side = v3.cross(along, up);
  /** How fast a point of a frame goes over the turning body, as she does. */
  const over = (v: Vec3, w: Vec3, from: Vec3, p: Vec3): Vec3 => v3.sub(v3.add(v, v3.cross(w, v3.sub(p, from))), v3.add(b.v, v3.cross(b.w, v3.sub(p, b.p))));
  const strip = over(f.v, f.w, f.p, aim);
  const own = v3.neg(v3.add(b.v, v3.cross(b.w, v3.neg(b.p))));
  const turns = v3.dot(v3.sub(f.w, b.w), up);
  const u = v3.sub(own, strip);
  const left = v3.dot(aim, along);
  const closing = v3.dot(u, along);
  // Where the strip is when she gets to it: by how far each is from the middle of the body, whatever that turns meanwhile.
  const when = clamp(left / Math.max(1, closing), 0, AHEAD);
  const then = when === 0 ? f : view.frame(frame, when);
  const body = when === 0 ? b : view.frame(view.body, when);
  const met = then === null || body === null ? aim : v3.add(v3.sub(v3.add(then.p, quat.rotate(then.q, v3.fromTuple(points[1]!))), body.p), b.p);
  const low = lowest(view, hooked);
  const from = v3.sub(high, aim);
  return {
    up,
    left: left - v3.dot(low, along),
    end: v3.dot(end, along),
    off: -v3.dot(aim, side),
    closing,
    drifts: v3.dot(u, side) - turns * left,
    over: v3.len(v3.sub(low, b.p)) - v3.len(v3.sub(met, b.p)),
    slope: Math.abs(v3.dot(from, up)) / Math.max(1, v3.len(v3.reject(from, up))),
    along: Math.atan2(along.x, along.y),
  };
}

const at = (view: AssistView, name: string): number => view.profile.channels.findIndex((c) => c.id === name);

function driverOf(state: StationState, view: AssistView, name: string): StationState['drivers'][number] | undefined {
  const { channels } = view.profile;
  const group = channels[at(view, name)]?.group;
  return state.drivers[[...new Set(channels.map((c) => c.group))].indexOf(group ?? '')];
}

/** Nothing of it is left to do, or somebody else does it. */
function ends(state: StationState, m: Memory, others: readonly SetPoint[] = []): void {
  m.down = m.held = 0;
  state.setPoints = [...state.setPoints.filter((p) => p.id !== 'final' && !others.some((o) => o.id === p.id)), ...others].sort((a, b) => (a.id < b.id ? -1 : 1));
}

function step(state: StationState, view: AssistView, applied: number[]): void {
  const way = pathOf(state);
  const { air } = view;
  const m = state.memory as Memory;
  const hooked = view.handling['hookBelow'] !== undefined && way?.frame.kind === 'part';
  const lie = way === null ? null : lieOf(view, way, hooked);
  // (Her strip is not here any more.)
  if (way === null || lie === null) return ends(state, m);
  if (air === null) return;

  const { channels } = view.profile;
  const asked = (name: string): number => {
    const i = at(view, name);
    return i < 0 ? 0 : valueOf(channels[i]!, state.controls.values[i]!);
  };
  const set = (name: string, value: number): void => {
    const i = at(view, name);
    if (i >= 0) applied[i] = stepsOf(channels[i]!, value);
  };
  const flaps = at(view, 'flaps');
  const out = flaps < 0 ? 0 : valueOf(channels[flaps]!, applied[flaps]!);
  const hands: Hands = { roll: asked('roll'), pitch: asked('pitch'), yaw: asked('yaw'), power: asked('power') };
  const byHand = driverOf(state, view, 'power') === 'hand';
  const touches = view.support !== null;
  const stall = stallSpeed(air);

  // (She was down before, went away and comes in again.)
  if (!touches && lie.over > CLEAR && lie.left > 0) m.down = m.held = 0;
  m.down = touches || m.down > 0 ? m.down + view.dt : 0;
  const away = hooked && m.down > 0;
  if (away) {
    if (view.felt.y < -WIRE_PULLS) m.held += view.dt;
    // (It parted, or let her go: what there is of the deck is for flying off it.)
    else if (lie.closing > STEER_FADES[0]) m.held = 0;
  }
  const fly = (path: number, bank: number, speed: number | null): ReturnType<typeof flyWings> => {
    const got = flyWings(view, air, { path, bank, speed, slip: hands.yaw }, m);
    m.path = path;
    for (const name of ['pitch', 'roll', 'yaw'] as const) set(name, got[name]);
    set('lift', out * got.lift);
    set('airbrake', Math.max(got.brake, asked('airbrake')));
    return got;
  };

  if (touches && byHand) return ends(state, m);
  if (touches) {
    const on = rolling(view, air, lie, hands, away && m.held === 0);
    for (const name of ['pitch', 'roll', 'yaw', 'steer'] as const) set(name, on[name]);
    if (away && m.held < SURE) {
      set('power', 1);
      set('brake', 0);
      set('airbrake', 0);
      return;
    }
    const goes = Math.abs(lie.closing);
    const needed = (view.mass * goes * goes) / (2 * Math.max(1, lie.end - SPARE)) / Math.max(1, view.handling['brakes'] ?? 1);
    set('power', 0);
    set('flaps', 0);
    set('airbrake', 1);
    set('brake', hooked ? (goes < STANDS ? 1 : 0) : m.down < BRAKES_AFTER ? 0 : Math.max(asked('brake'), goes < STANDS ? 1 : clamp(1.3 * needed, LEAST_BRAKE, 1)));
    return;
  }

  if (away) {
    fly(AWAY, 0, null);
    set('power', 1);
    set('airbrake', 0);
    if (lie.over > CLEAR) ends(state, m, [{ kind: 'value', id: 'speed', value: ON * way.speeds[0]! }]);
    return;
  }

  const g = air.weight / view.mass;
  // ACROSS: a turn that brings her on to the line, and along it however the line itself goes; no faster than half that bank can stop.
  const most = BANK_MOST[0] + (BANK_MOST[1] - BANK_MOST[0]) * smoothstep(BANK_GROWS[0], BANK_GROWS[1], lie.over);
  const fastest = Math.min(ACROSS_MOST * lie.closing, Math.sqrt(g * Math.tan(most) * Math.abs(lie.off)));
  const wanted = clamp(-lie.off / LINE_AHEAD, -fastest, fastest) + Math.tan(NUDGE_ACROSS) * hands.roll * lie.closing;
  const bank = clamp(Math.atan(((2 / LINE_AHEAD) * (wanted - lie.drifts)) / g), -most, most);
  // DOWN: along the path and back to it. A deck is flown into; over a runway she is held off.
  const along = lie.closing * lie.slope;
  let sinks = clamp(along + HEIGHT_QUICK * (lie.over - lie.left * lie.slope), -RISE_MOST * along, SINK_MOST * along);
  const height = Math.max(0, view.height);
  const lands = !hooked && height < FLARES * along;
  if (lands) sinks = Math.min(sinks, TOUCH + height / FLARES);
  const idle = lands && height < IDLE * sinks;
  const path = Math.asin(clamp(-sinks / Math.max(1, air.speed), -1, 1)) + NUDGE_PATH * hands.pitch;
  const speed = byHand ? handsMean(state, view, air, { ...m }, hands, stall).speed : way.speeds[0]!;
  const got = fly(path, bank, idle ? null : speed);
  set('power', idle ? 0 : (got.lever ?? Math.max(0, hands.power)));
}

/** On the wheels: along the middle of the strip, the nose down on its wheel or, to fly off again, up. */
function rolling(view: AssistView, air: AirView, lie: Lie, hands: Hands, off: boolean): Record<'pitch' | 'roll' | 'yaw' | 'steer', number> {
  const speed = Math.max(Math.abs(lie.closing), 1);
  const most = SIDEWAYS / Math.max(speed, 3);
  const across = clamp(hands.roll + hands.yaw, -1, 1);
  const wrong = lie.along - Math.atan2(lie.off, Math.max(ROLL_BACK[0], ROLL_BACK[1] * speed));
  const turning = Math.abs(across) > MOVED ? across * most : speed <= 1 ? 0 : clamp(0.8 * wrong, -most, most);
  const { steerBase = 0, steerMax = 0 } = view.handling;
  const fade = 1 - clamp((speed - STEER_FADES[0]) / (STEER_FADES[1] - STEER_FADES[0]), 0, 1);
  const steer = steerMax > 0 ? (fade * Math.atan((steerBase * (turning + 0.5 * (turning + view.rate.z))) / speed)) / steerMax : 0;
  return { ...onWheels(view, air, off ? NOSE_UP : Math.min(0, view.attitude.pitch) - NOSE_DOWN, turning), steer: clamp(steer, -1, 1) };
}

export const final: AssistLaw = { id: 'final', setPoints: ['final'], memory: OWN_MEMORY, needs: [], step };
