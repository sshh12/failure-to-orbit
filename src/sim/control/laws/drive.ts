/**
 * WHEELS: the wheel turned no further than tyres and track bear at the speed, one pedal for ahead, brake and back, a speed kept, a road
 * followed. The lowest level hands on what is asked as it is, without the wheels' own care for their slip.
 */
import type { AssistLaw, AssistView, SetPoint, StationState } from '@/core/contracts/control';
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

/** Between these angles of the way of her hind axle to where it points, rad, motor and brakes are eased off: a wheel that only rolls holds her best, and she does not swing round. */
const SWINGS = [0.1, 0.3] as const;
/** At rest for the pedal, and slow enough to be held where she is, m/s. */
const AT_REST = 0.5;
const HELD = 0.3;
/** What her engine holds her back with on the Earth when nobody asks for anything, of the brakes' most. Where she weighs less it is less, or her wheels would slide. */
const COASTING = 0.06;
/** As fast as she goes backwards on the pedal, m/s; and of the brakes for each m/s that a hill makes more of it. */
const BACKWARDS = 8;
const HOLDS_BACK = 0.3;
/** What of the wheel she gets when the axle that steers comes last: there it throws her farther to the side than she goes in the end. */
const STEERS_LAST = 0.35;
/** Of the pedal for each m/s that is wanting, and the seconds in which the rest is found. */
const KEEN = 0.4;
const TRIM_TIME = 8;
/** How much of the angle by which she turns too far her wheels are turned back, and of that which is wanting they are turned on. */
const COUNTERS = 2;
const HELPS = 0.5;
/** Her tyres turn by more than the curve they roll, so more may be asked of the wheel than what bears. */
const SLIP_ANGLE = 1.2;
/** Seconds over which bumps are evened out. */
const EVEN = 0.4;
/** From this share on of what tips her sideways her wheels are let go where she slides, and her motor is eased off; at all of it nothing holds them. */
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
const TINY = 1e-3;
const ROLLING = 2;

type Road = Extract<SetPoint, { kind: 'path' }>;

const places = new WeakMap<AssistView['profile'], ReadonlyMap<string, { readonly at: number; readonly group: number }>>();
/** Of each channel its place, and that of its group among the drivers. */
function placesOf(profile: AssistView['profile']) {
  let known = places.get(profile);
  if (known === undefined) {
    const groups = [...new Set(profile.channels.map((c) => c.group))];
    places.set(profile, (known = new Map(profile.channels.map((c, at) => [c.id, { at, group: groups.indexOf(c.group) }]))));
  }
  return known;
}

/** Where on a road she steers for, from the middle of the axle that does not turn and along her wheels, and how fast its bends, its places and its end let her go there. */
function along(road: Road, view: AssistView, way: Way, v: number, base: number, pivot: number, g: number): { bend: number; speed: number } | null {
  const f = view.frame(road.frame);
  const end = road.points.length - 1;
  if (f === null || end < 1) return null;
  const begins = v3.add(f.p, view.com);
  const at = road.points.map((p): Vec3 => {
    const { x, y } = v3.add(begins, quat.rotate(f.q, v3.fromTuple(p)));
    return way.of(x, y - pivot);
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
  let gone = 0;
  const ahead = Math.max(base, LOOK_AHEAD * Math.abs(v));
  for (let i = leg + 1; i <= end; i++) {
    const d = v3.dist(from, at[i]!);
    // (From the end it goes straight on, for the wheel.)
    if (aim === null && (gone + d >= ahead || i === end)) aim = v3.addScaled(from, v3.normalize(v3.sub(at[i]!, at[i - 1]!)), ahead - gone);
    gone += d;
    const then = Math.abs(road.speeds[i]!);
    speed = Math.min(speed, Math.sqrt(then * then + 2 * FOR_A_STOP * g * Math.max(0, then === 0 ? gone - THERE : gone)));
    from = at[i]!;
  }
  const bend = (2 * aim!.x) / Math.max(v3.lenSq(aim!), 1e-6);
  speed = Math.min(speed, Math.sqrt((IN_BENDS * g) / Math.max(Math.abs(bend), 1e-6)));
  return { bend, speed: back ? -speed : speed };
}

/** The two pedals of the machine. */
interface Pedals {
  throttle: number;
  brake: number;
}

/** For one that is held to a speed. */
function keep(speed: number, ahead: number, m: Memory, dt: number): Pedals {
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

/** The same for one that is driven by a pedal: against the way she goes it brakes, and only let go at rest does it start her the other way, no faster than `back`. */
function press(pedal: number, brake: number, ahead: number, back: number, m: Memory): Pedals {
  m.trim = 0;
  const rests = Math.abs(ahead) < AT_REST;
  if (pedal === 0) m.way = rests ? 0 : Math.sign(ahead);
  else if (m.way === 0) m.way = rests ? Math.sign(pedal) : Math.sign(ahead);
  if (pedal === 0) return { throttle: 0, brake: Math.max(brake, Math.abs(ahead) < HELD ? 1 : COASTING * Math.min(1, m.felt / G0)) };
  if (pedal * m.way < 0) return { throttle: 0, brake: Math.max(brake, Math.abs(pedal)) };
  if (m.way > 0) return { throttle: pedal, brake };
  const left = back + ahead;
  return { throttle: pedal * clamp(left, 0, 1), brake: Math.max(brake, clamp(-left * HOLDS_BACK, 0, 1)) };
}

/** The way her wheels point when nobody steers: one that crabs goes ahead there. `along`: how much of her length then lies along it. */
interface Way {
  readonly along: number;
  of(x: number, y: number): Vec3;
}
function wheelsWay({ support }: AssistView): Way {
  const [c, s] = [Math.cos(support?.way ?? 0), Math.sin(support?.way ?? 0)];
  return { along: c, of: (x, y) => ({ x: x * c - y * s, y: x * s + y * c, z: 0 }) };
}

/** What of its best a law of this profile uses. */
const shareOf = ({ profile: { assist } }: AssistView, name: 'sideShare' | 'gripShare'): number => assist?.params?.[name] ?? 1;

/** How hard she may be pushed aside, of her weight: neither her tyres nor what she stands on gives way, nor does she tip. */
const sideways = (view: AssistView): number =>
  Math.min(view.handling['lateral'] ?? Infinity, shareOf(view, 'sideShare') * (view.support?.tips?.side ?? Infinity), shareOf(view, 'gripShare') * (view.support?.mu ?? 1));

/** Motor, brakes and wheel are eased where they would swing her round or throw her over; what is left of `turn` comes back. */
function upright(turn: number, pedals: Pedals, view: AssistView, way: Way, ahead: number, weight: number): number {
  const { steerBase = 0, steerMax = 0, steerPivot: pivot = 0, brakes = 0 } = view.handling;
  const tips = view.support?.tips ?? null;
  const share = shareOf(view, 'sideShare');
  const felt = way.of(view.felt.x, view.felt.y);
  const down = Math.max(view.felt.z, LEAST_PULL);
  /** What is left of a push ahead or back that leans her on the axle behind it: less from where a law may let her lean, nothing where she goes over. */
  const stands = (push: number): number =>
    tips === null ? 1 : clamp((1 - (push * felt.y) / down / Math.max(push > 0 ? tips.astern : tips.ahead, TINY)) / Math.max(1 - share, TINY), 0, 1);
  pedals.throttle *= stands(Math.sign(pedals.throttle));
  if (Math.abs(ahead) <= ROLLING) return turn;

  /** How the middle of an axle goes against its wheels, rad. */
  const wayAt = (y: number): number => {
    const v = way.of(view.velocity.x - view.rate.z * y, view.velocity.y);
    return Math.atan(v.x / v.y);
  };
  const holds = clamp((SWINGS[1] - Math.abs(wayAt(pivot))) / (SWINGS[1] - SWINGS[0]), 0, 1);
  pedals.throttle *= holds;
  pedals.brake *= holds;
  if (tips === null) return turn;
  // (Brakes made for the Earth would lock her wheels at a touch where she weighs little, and loose ground holds locked wheels hard enough to throw her over them.)
  if (brakes > 0) pedals.brake = Math.min(pedals.brake, (share * (ahead > 0 ? tips.ahead : tips.astern) * weight * view.mass) / brakes);
  pedals.brake *= stands(-Math.sign(ahead));

  const over = clamp((Math.abs(felt.x / down) / Math.max(tips.side, TINY) - TIPPING) / (1 - TIPPING), 0, 1);
  pedals.throttle *= 1 - over;
  if (ahead * way.along < 0) pedals.brake = Math.max(pedals.brake, over);
  // Turned the way they go by themselves the wheels that steer push her nowhere. (Put straight they would push her on.)
  return steerBase > 0 ? turn + over * (clamp(wayAt(pivot + steerBase) / steerMax, -1, 1) - turn) : turn;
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
  const pull = v3.len(view.felt);
  m.felt = Math.fround(m.felt === 0 ? pull : m.felt + (pull - m.felt) * Math.min(1, view.dt / EVEN));
  if (assist === null || state.level === assist.levels[0]) {
    set('aid', 0);
    set('wheel', asked('steer'));
    m.way = m.trim = 0;
    return;
  }
  set('aid', 1);
  const { steerBase = 0, steerMax = 0, steerPivot: pivot = 0 } = view.handling;
  const way = wheelsWay(view);
  const { x: aside, y: ahead } = way.of(view.velocity.x, view.velocity.y);
  const base = steerBase * way.along;
  const [pedal, foot] = [asked('drive'), asked('brake')];

  if ((pedal !== 0 || foot > 0) && state.drivers[known.get('drive')?.group ?? -1] !== 'plan' && state.setPoints.some((p) => p.id === 'speed')) state.setPoints = state.setPoints.filter((p) => p.id !== 'speed');
  const road = state.setPoints.find((p): p is Road => p.kind === 'path' && p.id === 'path');
  const cruise = state.setPoints.find((p) => p.kind === 'value' && p.id === 'speed');
  const weight = Math.max(m.felt, LEAST_PULL);
  const to = road === undefined || !(steerBase > 0) ? null : along(road, view, way, ahead, steerBase, pivot, weight);

  const follows = to !== null && !byHand('steer');
  let turn = follows ? clamp(Math.atan(to.bend * base) / steerMax, -1, 1) : asked('steer');
  let back = BACKWARDS;
  if (steerBase > 0) {
    // What pushes her aside goes with the square of the speed: this is her speed squared times the tangent of the wheel's angle.
    const bears = SLIP_ANGLE * sideways(view) * weight * Math.abs(base);
    if (base > 0) back = Math.min(back, Math.sqrt((STEERS_LAST * bears) / Math.max(Math.tan(Math.abs(turn) * steerMax), TINY)));
    const most = Math.min(1, Math.atan2(ahead * base < 0 ? STEERS_LAST * bears : bears, ahead * ahead + aside * aside) / steerMax);
    // (A hand has the whole of its stick for what bears; a road is steered for as it lies, or she would drift off it at speed.)
    turn = follows ? clamp(turn, -most, most) : turn * most;
  }
  const speed = to?.speed ?? (cruise?.kind === 'value' ? cruise.value : null);
  const pedals = speed !== null && pedal === 0 && foot === 0 && !byHand('drive') ? keep(speed, ahead, m, view.dt) : press(pedal, foot, ahead, back, m);
  if (steerBase > 0 && Math.abs(ahead) > ROLLING) {
    // She turns as she is told: braked she would turn more by herself, for then her front wheels bite and her hind ones do not; on loose ground, less.
    const turns = (-view.rate.z * base) / ahead;
    const wanting = Math.tan(turn * steerMax) - turns;
    turn = clamp(turn + ((wanting * turns < 0 ? COUNTERS : HELPS) * wanting) / steerMax, -1, 1);
  }
  turn = upright(turn, pedals, view, way, ahead, weight);
  // (Finer than a hand is told: at speed a whole turn of it is a degree of the wheels.)
  set('wheel', turn);
  set('drive', pedals.throttle);
  set('brake', pedals.brake);
  m.way = Math.fround(m.way);
  m.trim = Math.fround(m.trim);
}

export const drive: AssistLaw = { id: 'drive', setPoints: ['path', 'speed'], memory: MEMORY, needs: [], step };
