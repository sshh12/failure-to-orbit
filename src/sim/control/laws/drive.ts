/**
 * WHEELS: the wheel turned no further than tyres and track bear at the speed, one pedal for ahead, brake and back, a speed kept, a road
 * followed. The lowest level hands on what is asked as it is, without the wheels' own care for their slip.
 */
import type { AssistLaw, AssistView, ControlProfile, SetPoint, StationState } from '@/core/contracts/control';
import { stepsOf, valueOf } from '@/core/controls/bind';
import { clamp, G0 } from '@/core/math/scalar';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';

/**
 * `way`: which way she goes or has been told to go, 1 ahead, -1 back, 0 as the next press says. `trim`: what of the pedal a kept speed
 * has turned out to need. `felt`: how hard she presses on her wheels, m/s^2, over the bumps.
 */
const MEMORY = ['way', 'trim', 'felt'] as const;
type Memory = Record<(typeof MEMORY)[number], number>;

/** Between these angles of the way of her hind axle to where it points, rad, the motor is eased off: so she does not swing round. */
const SWINGS = [0.1, 0.3] as const;
/** At rest for the pedal, and slow enough to be held where she is, m/s. */
const AT_REST = 0.5;
const HELD = 0.3;
/** What her engine holds her back with on the Earth when nobody asks for anything, of the brakes' most. Where she weighs less it is less, or her wheels would slide. */
const COASTING = 0.06;
/** As fast as she goes backwards on the pedal, m/s; and of the brakes for each m/s that a hill makes more of it. */
const BACKWARDS = 8;
const HOLDS_BACK = 0.3;
/** Of the pedal for each m/s that is wanting, and the seconds in which the rest is found. */
const KEEN = 0.4;
const TRIM_TIME = 8;
/** Her tyres turn by more than the curve they roll, so more may be asked of the wheel than what bears. */
const SLIP_ANGLE = 1.2;
/** Seconds over which bumps are evened out. */
const EVEN = 0.4;
/** From this share of what tips her on the wheel is let out and the brake comes in; at all of it she is let go straight. */
const TIPPING = 0.8;
/** Looked ahead along a road: seconds of her way, and no less than her length. */
const LOOK_AHEAD = 1.2;
/** Of her weight: pushed sideways on a road, and slowed for a place on it. */
const IN_BENDS = 0.3;
const FOR_A_STOP = 0.15;
/** So near to the end of a road she is there, m. */
const THERE = 0.2;
/** Nobody weighs less than this for long, m/s^2; and slower than this she tips over by no wheel of hers, m/s. */
const LEAST_PULL = 0.05;
const ROLLING = 2;
const TIP_BRAKE = 0.5;

type Road = Extract<SetPoint, { kind: 'path' }>;

const places = new WeakMap<ControlProfile, ReadonlyMap<string, { readonly at: number; readonly group: number }>>();
/** Of each channel its place, and that of its group among the drivers. */
function placesOf(profile: ControlProfile) {
  let known = places.get(profile);
  if (known === undefined) {
    const groups = [...new Set(profile.channels.map((c) => c.group))];
    places.set(profile, (known = new Map(profile.channels.map((c, at) => [c.id, { at, group: groups.indexOf(c.group) }]))));
  }
  return known;
}

/** Where on a road she steers for, from the middle of the axle that does not turn, and how fast its bends, its places and its end let her go there. */
function along(road: Road, view: AssistView, base: number, pivot: number, g: number): { bend: number; speed: number } | null {
  const f = view.frame(road.frame);
  const end = road.points.length - 1;
  if (f === null || end < 1) return null;
  const at = road.points.map((p): Vec3 => {
    const { x, y } = v3.add(f.p, quat.rotate(f.q, v3.fromTuple(p)));
    return { x, y: y - pivot, z: 0 };
  });
  // The place on it nearest to her.
  let leg = 0;
  let share = 0;
  let near = Infinity;
  for (let i = 0; i < end; i++) {
    const d = v3.sub(at[i + 1]!, at[i]!);
    const t = clamp(-v3.dot(at[i]!, d) / Math.max(v3.lenSq(d), 1e-9), 0, 1);
    const off = v3.len(v3.addScaled(at[i]!, d, t));
    if (off >= near) continue;
    near = off;
    leg = i;
    share = t;
  }
  const asked = road.speeds[leg]! + (road.speeds[leg + 1]! - road.speeds[leg]!) * share;
  const back = asked < 0 || (asked === 0 && road.speeds.some((s) => s < 0));

  // Slow enough for every place still to come; past its end there is no road.
  let speed = leg === end - 1 && share === 1 ? 0 : Math.abs(asked);
  let from = v3.lerp(at[leg]!, at[leg + 1]!, share);
  let aim: Vec3 | null = null;
  let way = 0;
  const ahead = Math.max(base, LOOK_AHEAD * Math.abs(view.velocity.y));
  for (let i = leg + 1; i <= end; i++) {
    const d = v3.dist(from, at[i]!);
    // (From the end it goes straight on, for the wheel.)
    if (aim === null && (way + d >= ahead || i === end)) aim = v3.addScaled(from, v3.normalize(v3.sub(at[i]!, at[i - 1]!)), ahead - way);
    way += d;
    const then = Math.abs(road.speeds[i]!);
    speed = Math.min(speed, Math.sqrt(then * then + 2 * FOR_A_STOP * g * Math.max(0, then === 0 ? way - THERE : way)));
    from = at[i]!;
  }
  const bend = (2 * aim!.x) / Math.max(v3.lenSq(aim!), 1e-6);
  speed = Math.min(speed, Math.sqrt((IN_BENDS * g) / Math.max(Math.abs(bend), 1e-6)));
  return { bend, speed: back ? -speed : speed };
}

/** The two pedals of the machine for one that is held to a speed. */
function keep(speed: number, ahead: number, m: Memory, dt: number): { throttle: number; brake: number } {
  const way = speed < 0 || (speed === 0 && ahead < 0) ? -1 : 1;
  m.way = way;
  if (speed === 0 && Math.abs(ahead) < HELD) {
    m.trim = 0;
    return { throttle: 0, brake: 1 };
  }
  const want = KEEN * (speed - ahead);
  const push = way * (want + m.trim);
  if (Math.abs(push) < 1) m.trim = clamp(m.trim + (want * dt) / TRIM_TIME, -1, 1);
  return push > 0 ? { throttle: way * Math.min(1, push), brake: 0 } : { throttle: 0, brake: Math.min(1, -push) };
}

/** The same for one that is driven by a pedal: against the way she goes it brakes, and only let go at rest does it start her the other way. */
function press(pedal: number, brake: number, ahead: number, m: Memory): { throttle: number; brake: number } {
  m.trim = 0;
  const rests = Math.abs(ahead) < AT_REST;
  if (pedal === 0) m.way = rests ? 0 : Math.sign(ahead);
  else if (m.way === 0) m.way = rests ? Math.sign(pedal) : Math.sign(ahead);
  if (pedal === 0) return { throttle: 0, brake: Math.max(brake, Math.abs(ahead) < HELD ? 1 : COASTING * Math.min(1, m.felt / G0)) };
  if (pedal * m.way < 0) return { throttle: 0, brake: Math.max(brake, Math.abs(pedal)) };
  if (m.way > 0) return { throttle: pedal, brake };
  const left = BACKWARDS + ahead;
  return { throttle: pedal * clamp(left, 0, 1), brake: Math.max(brake, clamp(-left * HOLDS_BACK, 0, 1)) };
}

function step(state: StationState, view: AssistView, applied: number[]): void {
  const { channels, assist } = view.profile;
  const known = placesOf(view.profile);
  const asked = (name: string): number => {
    const at = known.get(name)?.at;
    return at === undefined ? 0 : valueOf(channels[at]!, state.controls.values[at]!);
  };
  const set = (name: string, value: number): void => {
    const at = known.get(name)?.at;
    if (at !== undefined) applied[at] = stepsOf(channels[at]!, value);
  };
  const byHand = (name: string): boolean => state.drivers[known.get(name)?.group ?? -1] === 'hand';
  state.controls.values.forEach((x, i) => void (applied[i] = x));
  const m = state.memory as Memory;
  const pull = v3.len(view.gravity);
  m.felt = Math.fround(m.felt === 0 ? pull : m.felt + (pull - m.felt) * Math.min(1, view.dt / EVEN));
  if (assist === null || state.level === assist.levels[0]) {
    set('aid', 0);
    set('wheel', asked('steer'));
    m.way = m.trim = 0;
    return;
  }
  set('aid', 1);
  const { steerBase: base = 0, steerMax = 0, steerPivot: pivot = 0, lateral = 0 } = view.handling;
  const { x: aside, y: ahead } = view.velocity;
  const [pedal, foot] = [asked('drive'), asked('brake')];

  if ((pedal !== 0 || foot > 0) && state.drivers[known.get('drive')?.group ?? -1] !== 'plan' && state.setPoints.some((p) => p.id === 'speed')) state.setPoints = state.setPoints.filter((p) => p.id !== 'speed');
  const road = state.setPoints.find((p): p is Road => p.kind === 'path' && p.id === 'path');
  const cruise = state.setPoints.find((p) => p.kind === 'value' && p.id === 'speed');
  const to = road === undefined || !(base > 0) ? null : along(road, view, base, pivot, Math.max(m.felt, LEAST_PULL));

  const speed = to?.speed ?? (cruise?.kind === 'value' ? cruise.value : null);
  const pedals = speed !== null && pedal === 0 && foot === 0 && !byHand('drive') ? keep(speed, ahead, m, view.dt) : press(pedal, foot, ahead, m);
  const swing = Math.abs(ahead) > ROLLING ? Math.atan2(Math.abs(aside - view.rate.z * pivot), Math.abs(ahead)) : 0;
  pedals.throttle *= clamp((SWINGS[1] - swing) / (SWINGS[1] - SWINGS[0]), 0, 1);

  let turn = asked('steer');
  if (base > 0) {
    if (to !== null && !byHand('steer')) turn = clamp(Math.atan(to.bend * base) / steerMax, -1, 1);
    // What tips her is known of her build as the share of it that a law may use.
    const tips = lateral / (assist.params?.['sideShare'] ?? 1);
    const bears = Math.min(lateral, (assist.params?.['gripShare'] ?? 1) * (view.support?.mu ?? 1)) * Math.max(m.felt, LEAST_PULL);
    turn *= Math.min(1, Math.atan2(SLIP_ANGLE * bears * base, ahead * ahead + aside * aside) / steerMax);
    const leans = view.gravity.x / Math.max(view.gravity.z, LEAST_PULL);
    const over = clamp((Math.abs(leans) / tips - TIPPING) / (1 - TIPPING), 0, 1);
    if (over > 0 && Math.abs(ahead) > ROLLING) {
      // (Backwards too the wheel turns her about the side it is turned to.)
      if (turn * leans > 0) turn *= 1 - over;
      pedals.throttle *= 1 - over;
      pedals.brake = Math.max(pedals.brake, over * TIP_BRAKE);
    }
  }
  // (Finer than a hand is told: at speed a whole turn of it is a degree of the wheels.)
  set('wheel', turn);
  set('drive', pedals.throttle);
  set('brake', pedals.brake);
  m.way = Math.fround(m.way);
  m.trim = Math.fround(m.trim);
}

export const drive: AssistLaw = { id: 'drive', setPoints: ['path', 'speed'], memory: MEMORY, needs: [], step };
