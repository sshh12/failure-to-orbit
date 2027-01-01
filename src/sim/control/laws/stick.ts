/**
 * WHAT THE HANDS AT A STICK MEAN in the air. Across: a bank; let go, she comes level and keeps her heading, or keeps a bank worth the
 * name. Fore and aft: the way flown bends up or down; let go, it stays, and one that was near level is held to its height. The lever is
 * a speed. So a thumb that lets go leaves an aircraft that flies on.
 */
import type { AssistView, SetPoint, StationState } from '@/core/contracts/control';
import { clamp, DEG } from '@/core/math/scalar';
import { type AirView, SLOWEST_FLOWN, type Wish } from './wings';

export const STICK_MEMORY = ['path', 'height', 'level', 'bank', 'heading', 'hold'] as const;
export type StickMemory = Record<(typeof STICK_MEMORY)[number], number>;

/** `hold`: what the wings do when nobody moves the stick. */
const LEVELLING = 0;
const BANKED = 1;
const HEADING = 2;

/** A stick nearer to its middle than this is let go. */
const STILL = 0.02;
/** Let go under this bank she comes level, and is level under that. */
const LET_GO_LEVEL = 5 * DEG;
const IS_LEVEL = 1.5 * DEG;
/** Let go with the way this near to level, the height is kept. */
const NEAR_LEVEL = 1 * DEG;
/** The steepest a stick asks for. */
const STEEPEST = 40 * DEG;
/** A heading and a height are taken up as quickly as this, 1/s, with no more bank than this. */
const TURN_QUICK = 0.3;
const TURN_BANK = 30 * DEG;
const HEIGHT_QUICK = 0.2;
/** Climbing to a height without a climb asked for: this share of the speed, between these, m/s. */
const CLIMB_SHARE = 0.15;
const CLIMB_LEAST = 3;
const CLIMB_MOST = 25;
/** The lever's last hundredth is all there is. */
const FULL_LEVER = 0.985;
/** Top speed over that of the stall, of a craft nobody has measured. */
const PLAIN_TOP = 4;

export interface Hands {
  roll: number;
  pitch: number;
  yaw: number;
  power: number;
}

const turned = (a: number): number => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));

/** The number a set-point keeps; null = there is none. */
export function kept(state: StationState, id: string): number | null {
  const point = state.setPoints.find((p): p is Extract<SetPoint, { kind: 'value' }> => p.id === id && p.kind === 'value');
  return point === undefined ? null : point.value;
}

/** The wings and the way are taken up as she flies now. */
export function takeUp(view: AssistView, m: StickMemory): void {
  const speed = Math.max(1, Math.hypot(view.velocity.x, view.velocity.y, view.velocity.z));
  m.path = Math.asin(clamp(view.climb / speed, -1, 1));
  m.level = 0;
  letGo(view, m);
}

function letGo(view: AssistView, m: StickMemory): void {
  m.bank = view.attitude.bank;
  m.hold = Math.abs(m.bank) < LET_GO_LEVEL ? LEVELLING : BANKED;
}

/** The bank that turns her to `heading`. */
function towards(heading: number, view: AssistView, speed: number, g: number): number {
  return clamp(Math.atan((speed * TURN_QUICK * turned(heading - view.attitude.heading)) / g), -TURN_BANK, TURN_BANK);
}

function bankOf(state: StationState, view: AssistView, m: StickMemory, hands: Hands, speed: number, g: number): number {
  const heading = kept(state, 'heading');
  const bank = kept(state, 'bank');
  if (heading !== null || bank !== null) {
    letGo(view, m);
    return heading !== null ? towards(heading, view, speed, g) : bank!;
  }
  if (Math.abs(hands.roll) > STILL) {
    letGo(view, m);
    return hands.roll * Number(view.profile.assist?.params?.['bank'] ?? 1);
  }
  if (m.hold === LEVELLING && Math.abs(view.attitude.bank) < IS_LEVEL) {
    m.hold = HEADING;
    m.heading = view.attitude.heading;
  }
  if (m.hold === BANKED) return m.bank;
  return m.hold === HEADING ? towards(m.heading, view, speed, g) : 0;
}

/** The way that brings her to `height` and leaves her there. */
function pathTo(height: number, view: AssistView, speed: number, climb: number | null): number {
  const most = climb === null ? clamp(CLIMB_SHARE * speed, CLIMB_LEAST, CLIMB_MOST) : Math.abs(climb);
  return Math.asin(clamp(clamp(HEIGHT_QUICK * (height - view.altitude), -most, most) / speed, -1, 1));
}

function pathOf(state: StationState, view: AssistView, m: StickMemory, hands: Hands, speed: number): number {
  const height = kept(state, 'altitude');
  const climb = kept(state, 'climb');
  const path = kept(state, 'path');
  if (height !== null || climb !== null || path !== null) {
    takeUpPath(view, m, speed);
    if (height !== null) return pathTo(height, view, speed, climb);
    return path ?? Math.asin(clamp(climb! / speed, -1, 1));
  }
  if (Math.abs(hands.pitch) > STILL) {
    m.level = 0;
    m.path = clamp(m.path + hands.pitch * Number(view.profile.assist?.params?.['pathRate'] ?? 0.1) * view.dt, -STEEPEST, STEEPEST);
    return m.path;
  }
  if (Math.abs(m.path) < NEAR_LEVEL && m.level === 0) {
    // (Once she flies level, not on the way there: she would come back to the height at which the stick was let go.)
    if (Math.abs(view.climb) < NEAR_LEVEL * speed) {
      m.level = 1;
      m.height = view.altitude;
    } else return 0;
  }
  return m.level === 1 ? pathTo(m.height, view, speed, null) : m.path;
}

function takeUpPath(view: AssistView, m: StickMemory, speed: number): void {
  m.path = Math.asin(clamp(view.climb / speed, -1, 1));
  m.level = 0;
}

/** The speeds that the lever means from one end to the other, m/s. */
function speedsOf(view: AssistView, stall: number): { slowest: number; fastest: number } {
  const slowest = SLOWEST_FLOWN * stall;
  const { topSpeed, stall: known } = view.handling;
  // (Measured near the ground: higher up a craft flies and stalls faster by the same share.)
  return { slowest, fastest: Math.max(1.5 * slowest, topSpeed !== undefined && known !== undefined ? topSpeed * Math.max(1, stall / known) : PLAIN_TOP * stall) };
}

/** Where the lever means `speed`. */
export function leverOf(speed: number, view: AssistView, stall: number): number {
  const { slowest, fastest } = speedsOf(view, stall);
  return fastest > slowest ? clamp((speed - slowest) / (fastest - slowest), 0, FULL_LEVER) : 0;
}

/** What hands and set-points ask of the wings. `stall`: the speed of it as she stands, m/s. */
export function handsMean(state: StationState, view: AssistView, air: AirView, m: StickMemory, hands: Hands, stall: number): Wish {
  const speed = Math.max(1, air.speed);
  const g = air.weight / view.mass;
  const asked = kept(state, 'speed');
  const lever = clamp(hands.power, 0, 1);
  const { slowest, fastest } = speedsOf(view, stall);
  return {
    bank: bankOf(state, view, m, hands, speed, g),
    path: pathOf(state, view, m, hands, speed),
    speed: asked ?? (lever > FULL_LEVER ? null : slowest + lever * (fastest - slowest)),
    slip: hands.yaw,
  };
}
