/** TRIALS OF AN AIRCRAFT: flown with the law it is flown by in the game, everything a plan has to know of it before it sends one off. */
import { SLOWEST_FLOWN } from '@/sim/control/laws/wings';
import { structureOf } from '@/sim/vessel';
import type { Flight, Flown, Start } from './flying';
import type { Handling } from './trials';

const DEG = Math.PI / 180;
/** A slow flight, a glide and a level one have settled after so long, s. */
const SETTLED = 60;
/** Where it is tried in the air, m. */
const HEIGHT = 1000;
/** It climbs no more when it climbs slower than this, m/s; heights tried to so many metres, up to that one. */
const AT_ITS_CEILING = 0.5;
const HEIGHT_STEP = 250;
const HIGHEST = 25_000;
/** The speed of an approach over that of the stall, with half the fuel. */
const APPROACH = 1.3;
/** The way down to a runway, and over it. */
const GLIDE_PATH = -3 * DEG;
const FLARE = -0.6 * DEG;

/** `throttle`: the lever at which the engine gives what it can for long. */
export interface AirRig {
  /** Height of its middle over the ground it stands on, m. */
  readonly stands: number;
  readonly throttle: number;
  fly(start: Start): Flight;
}

const mean = (f: Flight, seconds: number, of: (s: Flown) => number): number => {
  let sum = 0;
  let n = 0;
  f.fly(seconds, (s) => {
    sum += of(s);
    n++;
    return false;
  });
  return sum / n;
};

/** The slowest its pilot is let fly level, by which the stall is known: 1 g with the flaps where they are. */
function stallOf(rig: AirRig, flaps: number, fuel: number, near: number): number {
  const f = rig.fly({ height: HEIGHT, speed: near, pitch: 0.08, fuel, levers: { engine: 1, flaps, gear: 0, power: 0.3 } });
  f.keep('holdSpeed', 1);
  f.keep('holdAltitude', HEIGHT);
  f.fly(SETTLED);
  return mean(f, 10, (s) => s.speed) / SLOWEST_FLOWN;
}

/** Level at a speed: the lever and kg/s it takes; null when it cannot. */
function level(rig: AirRig, height: number, speed: number, climb = 0): { lever: number; burn: number } | null {
  const f = rig.fly({ height, speed, pitch: 0.03, levers: { engine: 1, power: 0.7, gear: 1 } });
  f.keep('holdSpeed', speed);
  f.keep('holdClimb', climb);
  f.fly(SETTLED);
  const before = f.read();
  const lever = mean(f, 20, () => f.given('power'));
  const after = f.read();
  const up = (after.height - before.height) / 20;
  return after.speed > 0.98 * speed && up > climb - 0.25 ? { lever, burn: (before.fuel - after.fuel) / 20 } : null;
}

function flatOut(rig: AirRig, near: number): number {
  const f = rig.fly({ height: HEIGHT, speed: near, levers: { engine: 1, power: 1, gear: 1 } });
  f.hands({ power: 1 });
  f.keep('holdAltitude', HEIGHT);
  let last = near;
  while (f.fly(20)) {
    const { speed } = f.read();
    if (speed - last < 0.1) return speed;
    last = speed;
  }
  throw new Error('it did not stay in the air at full power');
}

/** The speed that goes furthest for its fuel in the shortest time. */
function cruiseOf(rig: AirRig, slowest: number, top: number): { speed: number; burn: number } {
  let best = { speed: 0, burn: 0 };
  let worth = 0;
  for (let k = 0; k <= 12; k++) {
    const speed = slowest + ((0.95 * top - slowest) * k) / 12;
    const flown = level(rig, HEIGHT, speed);
    if (flown === null || flown.lever > rig.throttle || !((speed * speed) / flown.burn > worth)) continue;
    worth = (speed * speed) / flown.burn;
    best = { speed, burn: flown.burn };
  }
  return best;
}

/** The steepest climb held at cruise speed with the lever where it may stay. */
function climbOf(rig: AirRig, cruise: number): number {
  let low = 0;
  let high = cruise / 2;
  for (let i = 0; i < 6; i++) {
    const mid = (low + high) / 2;
    const flown = level(rig, HEIGHT, cruise, mid);
    if (flown !== null && flown.lever <= rig.throttle) low = mid;
    else high = mid;
  }
  return low;
}

const densityAt = (rig: AirRig, height: number, speed: number): number => {
  const f = rig.fly({ height, speed });
  f.fly(0.1);
  return f.vessel.aero.density;
};

function ceilingOf(rig: AirRig, cruise: number): number {
  const dense = densityAt(rig, HEIGHT, cruise);
  let low = HEIGHT;
  let high = HIGHEST;
  while (high - low > HEIGHT_STEP) {
    const mid = (low + high) / 2;
    if (level(rig, mid, cruise * Math.sqrt(dense / densityAt(rig, mid, cruise)), AT_ITS_CEILING) !== null) low = mid;
    else high = mid;
  }
  return low;
}

/** Metres ahead for one down with the engine out, as the law brings it down by itself. */
function glideOf(rig: AirRig, near: number): number {
  const f = rig.fly({ height: 3 * HEIGHT, speed: near, levers: { gear: 1 } });
  f.keep('holdPath', 0);
  f.fly(2 * SETTLED);
  const a = f.read();
  f.fly(SETTLED);
  const b = f.read();
  return (b.gone - a.gone) / (a.height - b.height);
}

function takeOff(rig: AirRig): { takeoffRun: number; rotateSpeed: number } {
  const f = rig.fly({ height: rig.stands, speed: 0, levers: { engine: 1, flaps: 0.5 } });
  f.fly(5);
  const from = f.read().gone;
  f.hands({ power: 1 });
  f.keep('holdPath', 8 * DEG);
  let rotateSpeed = 0;
  const flew = f.fly(90, (s) => {
    if (rotateSpeed === 0 && s.pitch > 2 * DEG) rotateSpeed = s.speed;
    return !s.stands && s.speed > 5;
  });
  if (!flew) throw new Error('it does not leave the ground');
  return { takeoffRun: f.read().gone - from, rotateSpeed };
}

function landing(rig: AirRig, speed: number): number {
  const f = rig.fly({ height: 80, speed, pitch: 0.05, fuel: 0.5, levers: { engine: 1, flaps: 1, gear: 0, power: 0.3 } });
  f.keep('holdSpeed', speed);
  f.keep('holdPath', GLIDE_PATH);
  f.fly(120, (s) => s.height < rig.stands + 0.13 * speed);
  f.keep('holdPath', FLARE);
  if (!f.fly(60, (s) => s.stands)) throw new Error('it does not come down');
  const from = f.read().gone;
  f.hands({ brake: 1 });
  if (!f.fly(120, (s) => s.pace < 0.3)) throw new Error('it does not stop');
  return f.read().gone - from;
}

/** The bank with which it comes round to a heading. */
function bankOf(rig: AirRig, cruise: number): number {
  const f = rig.fly({ height: HEIGHT, speed: cruise, pitch: 0.03, levers: { engine: 1, power: 0.7, gear: 1 } });
  f.keep('holdSpeed', cruise);
  f.keep('holdAltitude', HEIGHT);
  f.fly(20);
  f.keep('holdHeading', Math.PI);
  f.fly(8);
  return mean(f, 5, (s) => Math.abs(s.bank));
}

/** A speed at which it flies for certain, m/s: that at which the pressure of the wind on its wing is so many times its weight. */
const SURELY = 2;
function flyingSpeed(rig: AirRig): number {
  const { vessel } = rig.fly({ height: HEIGHT, speed: 0 });
  return Math.sqrt((2 * SURELY * vessel.mp.mass * 9.81) / (1.1 * structureOf(vessel).airframe!.frame.refArea));
}

/** Every number a plan in the air needs (`HANDLING.air` of src/plan/state.ts). */
export function airTrials(rig: AirRig): Handling {
  const near = flyingSpeed(rig);
  const stall = stallOf(rig, 1, 1, near);
  const approachSpeed = APPROACH * stallOf(rig, 1, 0.5, near);
  const topSpeed = flatOut(rig, near);
  const cruise = cruiseOf(rig, 1.6 * stall, topSpeed);
  return {
    stall,
    approachSpeed,
    topSpeed,
    cruiseSpeed: cruise.speed,
    cruiseBurn: cruise.burn,
    climb: climbOf(rig, cruise.speed),
    ceiling: ceilingOf(rig, cruise.speed),
    glide: glideOf(rig, near),
    bank: bankOf(rig, cruise.speed),
    ...takeOff(rig),
    landingRun: landing(rig, approachSpeed),
  };
}
