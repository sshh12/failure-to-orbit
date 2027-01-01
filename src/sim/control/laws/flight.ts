/**
 * WINGS: bank and path held, speed kept over that of the stall. In the air the hands say what she shall do (./stick.ts) and the wings are
 * flown so (./wings.ts); on the wheels the stick across turns the nose wheel, the lever is power, and she is lifted off once she is
 * fast enough and asked to go up. The lowest level hands the stick on as it is.
 */
import type { AssistLaw, AssistView, SetPoint, StationState } from '@/core/contracts/control';
import { stepsOf, valueOf } from '@/core/controls/bind';
import { clamp, DEG } from '@/core/math/scalar';
import { final } from './final';
import { type Hands, handsMean, kept, leverOf, STICK_MEMORY, type StickMemory, takeUp } from './stick';
import { type AirView, flyWings, loadNow, onWheels, stallSpeed, WINGS_MEMORY, type WingsMemory } from './wings';

const OWN_MEMORY = ['flown', 'aloft', 'idle', 'lever'] as const;
type Memory = Record<(typeof OWN_MEMORY)[number], number> & StickMemory & WingsMemory;

/** Off the wheels for so long she flies: a wheel that hops does not, s. Too slow for her wings she has hopped for longer, over rough ground. */
const FLIES_AFTER = 0.25;
const HOPS = 1;
/** `flown`: which she does; nought, nobody knows yet. */
const ROLLS = 1;
const FLIES = 2;
/** Up to this speed the nose wheel turns as far as it is asked, m/s; faster, by what the same sideways pull leaves of it. */
const FREE_STEER = 3;
/** The nose wheel hands over to the rudder between these, m/s. */
const STEER_FADES = [25, 45] as const;
/** The sideways pull of the tightest turn on the wheels, m/s^2. */
const SIDEWAYS = 2.5;
/** Lifted off at this many times the speed of the stall, when asked to go up by as much as that; how far the nose is raised for it, rad. */
const LIFT_OFF = 1.1;
const UPWARD = 1.5 * DEG;
const NOSE_UP = 9 * DEG;
/** Rolling, her nose is pressed on its wheel by asking for a little less than level, rad. */
const NOSE_DOWN = 1.5 * DEG;
/** Come down with the lever left alone she has landed: engine at idle, brakes in the wind, no flaps. Aloft again she sinks back, unless it lasts longer than this, s. */
const BOUNCE = 2.5;
const SINKS_BACK = -1.5 * DEG;
/** What moves the lever, of its way: it has been left alone until then. */
const LEVER_MOVED = 0.03;
/** It is put where it means the speed that is kept when it stands off that by more than this, of its way. */
const LEVER_OFF = 0.01;
/** Flaps are in by the second of these many times the speed of an approach, and begin to come in at the first. */
const FLAPS_IN = [1.2, 1.7] as const;
/** The speed of an approach over that of the stall, of a craft nobody has measured. */
const APPROACH = 1.3;
/** Slats begin to come out at this angle of attack and are out at that one, rad. */
const SLATS_OUT = [0.06, 0.2] as const;
/** A hand off the middle by this much ends what was to be kept. */
const MOVED = 0.05;
/** Slower than this over what carries her she stands, m/s. */
const STANDS = 0.5;

/** What a hand on each stick takes from the assist. */
const TAKES: readonly (readonly [stick: string, ids: readonly string[]])[] = [
  ['roll', ['heading', 'bank']],
  ['pitch', ['path', 'altitude', 'climb']],
  ['power', ['speed']],
];

/** Of each channel its place, and that of its group among the drivers. */
type Places = ReadonlyMap<string, { readonly at: number; readonly group: number }>;
const ALOFT_ONLY = ['bank', 'path', 'altitude', 'climb', 'speed'];

const places = new WeakMap<AssistView['profile'], Places>();
function placesOf(profile: AssistView['profile']): Places {
  let known = places.get(profile);
  if (known === undefined) {
    const groups = [...new Set(profile.channels.map((c) => c.group))];
    places.set(profile, (known = new Map(profile.channels.map((c, at) => [c.id, { at, group: groups.indexOf(c.group) }]))));
  }
  return known;
}

/** What the station's channels are asked, and what the modules get of them, by name. */
function leversOf(state: StationState, view: AssistView, applied: number[]) {
  const known = placesOf(view.profile);
  const { channels } = view.profile;
  return {
    asked(name: string): number {
      const p = known.get(name);
      return p === undefined ? 0 : valueOf(channels[p.at]!, state.controls.values[p.at]!);
    },
    set(name: string, value: number): void {
      const p = known.get(name);
      if (p !== undefined) applied[p.at] = stepsOf(channels[p.at]!, value);
    },
    /** The lever itself goes there, for whoever takes it next. */
    put(name: string, value: number): void {
      const p = known.get(name);
      if (p !== undefined) state.controls.values[p.at] = stepsOf(channels[p.at]!, value);
    },
    driver: (name: string) => state.drivers[known.get(name)?.group ?? -1],
  };
}
type Levers = ReturnType<typeof leversOf>;

/** How far the nose wheel is turned for a turn asked by the stick: less the faster she rolls, and not at all once the rudder has her. */
function steered(asked: number, speed: number): number {
  const fade = 1 - clamp((speed - STEER_FADES[0]) / (STEER_FADES[1] - STEER_FADES[0]), 0, 1);
  return asked * fade * Math.min(1, (FREE_STEER / Math.max(FREE_STEER, speed)) ** 2);
}

const slats = (air: AirView | null, flaps: number): number => (air === null ? 0 : Math.max(flaps, clamp((air.alpha - SLATS_OUT[0]) / (SLATS_OUT[1] - SLATS_OUT[0]), 0, 1)));

/** A hand that has taken a stick ends what the assist kept with it. A plan's way down is not ended by a nudge: it takes one as an offset. */
function handTakes(state: StationState, levers: Levers): void {
  if (state.setPoints.length === 0) return;
  const gone = TAKES.flatMap(([stick, ids]) => (levers.driver(stick) === 'hand' && (stick === 'power' || Math.abs(levers.asked(stick)) > MOVED) ? ids : []));
  if (gone.length > 0 && state.setPoints.some((p) => gone.includes(p.id))) state.setPoints = state.setPoints.filter((p) => !gone.includes(p.id));
}

/** Nobody is at the stick, nor a plan, and she stands: her engine is stopped and nothing is kept any more, or it would idle for nobody until its tanks are dry. */
function leftStanding(state: StationState, view: AssistView): void {
  if (state.manned || state.goal !== null || !((view.support?.speed ?? Infinity) < STANDS)) return;
  const engine = placesOf(view.profile).get('engine');
  if (engine !== undefined) state.controls.values[engine.at] = 0;
  if (state.setPoints.length > 0) state.setPoints = [];
}

const wayDown = (state: StationState): SetPoint | undefined => state.setPoints.find((p) => p.id === 'final');

/** On the wheels: power and brakes as they are asked, the nose kept where it points while nobody turns it, or to the heading that is to be kept. */
function roll(state: StationState, view: AssistView, air: AirView | null, m: Memory, hands: Hands, levers: Levers, path: number, stall: number): void {
  const speed = Math.hypot(view.velocity.x, view.velocity.y, view.velocity.z);
  const across = clamp(hands.roll + hands.yaw, -1, 1);
  const most = SIDEWAYS / Math.max(speed, FREE_STEER);
  const heading = kept(state, 'heading');
  if (heading !== null) m.heading = heading;
  else if (Math.abs(across) > MOVED || speed < 1) m.heading = view.attitude.heading;
  const off = m.heading - view.attitude.heading;
  const turning = Math.abs(across) > MOVED ? across * most : clamp(0.8 * (off - 2 * Math.PI * Math.round(off / (2 * Math.PI))), -most, most);
  // (At rest nobody's wheel is turned for a heading.)
  levers.set('steer', steered(Math.abs(across) > MOVED ? across : speed < 1 ? 0 : clamp((turning + 0.5 * (turning + view.rate.z)) / most, -1, 1), speed));
  levers.set('power', m.idle === 1 ? 0 : hands.power);
  if (m.idle === 1) {
    levers.set('flaps', 0);
    levers.set('airbrake', 1);
  }
  if (air === null) return;
  const up = path > UPWARD && air.speed > LIFT_OFF * stall;
  const got = onWheels(view, air, up ? NOSE_UP : Math.min(0, view.attitude.pitch) - NOSE_DOWN, turning);
  levers.set('pitch', got.pitch);
  levers.set('roll', got.roll);
  levers.set('yaw', got.yaw);
}

/** Aloft: flown to what is asked. `flaps`: as far as they are let out. The quick ones are of use with them, and too much at speed. */
function fly(view: AssistView, air: AirView, m: Memory, hands: Hands, levers: Levers, state: StationState, stall: number, flaps: number): void {
  const wish = handsMean(state, view, air, m, hands, stall);
  if (m.idle === 1) {
    wish.speed = null;
    if (!(hands.pitch > 0)) wish.path = Math.min(wish.path, SINKS_BACK);
  }
  const speed = kept(state, 'speed');
  if (speed !== null && levers.driver('power') === 'assist') {
    // (Else it stands where it was for the climb: pushed there again for a landing that is given up, it would have moved nothing.)
    const lever = leverOf(speed, view, stall);
    if (Math.abs(lever - levers.asked('power')) > LEVER_OFF) levers.put('power', lever);
  }
  const got = flyWings(view, air, wish, m);
  // (A stick held on does not ask for ever more than she can fly: let go, she stays where she got to.)
  if (Math.abs(hands.pitch) > 0) m.path = clamp(m.path, got.path - 3 * DEG, got.path + 3 * DEG);
  levers.set('pitch', got.pitch);
  levers.set('roll', got.roll);
  levers.set('yaw', got.yaw);
  levers.set('lift', flaps * got.lift);
  levers.set('power', m.idle === 1 ? 0 : (got.lever ?? Math.max(0, hands.power)));
  levers.set('airbrake', Math.max(got.brake, levers.asked('airbrake')));
}

function step(state: StationState, view: AssistView, applied: number[]): void {
  leftStanding(state, view);
  state.controls.values.forEach((asked, i) => void (applied[i] = asked));
  const m = state.memory as Memory;
  const levers = leversOf(state, view, applied);
  const { air } = view;
  const touches = view.support !== null;
  const speed = Math.hypot(view.velocity.x, view.velocity.y, view.velocity.z);
  const hands: Hands = { roll: levers.asked('roll'), pitch: levers.asked('pitch'), yaw: levers.asked('yaw'), power: levers.asked('power') };

  const stall = air === null ? 0 : stallSpeed(air);
  // (The end of a hop is no landing: she is still on her run, with the power that is asked.)
  const flew = m.aloft >= BOUNCE;
  m.aloft = touches ? 0 : m.flown === 0 ? BOUNCE : Math.min(BOUNCE, m.aloft + view.dt);
  const aloft = !touches && (m.flown === FLIES || m.aloft >= (air !== null && air.speed > stall ? FLIES_AFTER : HOPS));
  if (aloft !== (m.flown === FLIES) || m.flown === 0) {
    if (aloft) {
      const path = m.path;
      takeUp(view, m);
      // (Off the ground she goes on up the way she was asked to.)
      if (m.flown === ROLLS) m.path = path;
      m.load = air === null ? 0 : loadNow(view, air);
      m.rolling = m.busy = m.sag = 0;
    } else {
      m.heading = view.attitude.heading;
      if (m.flown === FLIES && flew && m.path <= UPWARD) {
        m.idle = 1;
        m.lever = hands.power;
        m.path = 0;
        // (What was kept in the air is done with.)
        state.setPoints = state.setPoints.filter((p) => !ALOFT_ONLY.includes(p.id));
      }
    }
    m.flown = aloft ? FLIES : ROLLS;
  }
  // Left where it was for a speed in the air, the lever is no order for power: she rolls out at idle until it is moved.
  if (m.idle === 1 && (m.aloft >= BOUNCE || Math.abs(hands.power - m.lever) > LEVER_MOVED || levers.driver('power') === 'plan')) m.idle = 0;

  handTakes(state, levers);
  // Of no use in the air, and worse than none on the way down to a runway.
  if (aloft) {
    levers.set('brake', 0);
    levers.set('steer', 0);
    levers.set('power', Math.max(0, hands.power));
  }
  const approach = view.handling['approachSpeed'];
  let flaps = levers.asked('flaps');
  levers.set('slats', slats(air, flaps));
  if (state.level === view.profile.assist?.levels[0]) {
    // (The stick has the quick flaps too, as if they were part of the elevator.)
    levers.set('lift', flaps * hands.pitch);
    if (!aloft) levers.set('steer', steered(clamp(hands.roll + hands.yaw, -1, 1), speed));
  } else {
    if (flaps > 0) {
      const design = approach ?? APPROACH * stall;
      if (design > 0) flaps *= 1 - clamp(((air?.speed ?? 0) / design - FLAPS_IN[0]) / (FLAPS_IN[1] - FLAPS_IN[0]), 0, 1);
      levers.set('flaps', flaps);
    }
    if (wayDown(state) !== undefined && (air !== null || touches)) final.step(state, view, applied);
    else if (aloft && air !== null) fly(view, air, m, hands, levers, state, stall, flaps);
    else {
      const wish = air === null || !(air.speed > 1) ? 0 : handsMean(state, view, air, m, hands, stall).path;
      roll(state, view, air, m, hands, levers, wish, stall);
    }
  }
  for (const name of flight.memory) state.memory[name] = Math.fround(state.memory[name] ?? 0);
}

export const flight: AssistLaw = {
  id: 'flight',
  setPoints: ['heading', 'path', 'altitude', 'climb', 'speed', 'bank', ...final.setPoints],
  // (A climb says how fast she goes to a height.)
  either: [
    ['path', 'altitude'],
    ['path', 'climb'],
    ['heading', 'bank'],
  ],
  memory: [...OWN_MEMORY, ...STICK_MEMORY, ...WINGS_MEMORY, ...final.memory],
  needs: [],
  step,
};
