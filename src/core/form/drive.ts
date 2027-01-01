/**
 * THE ONE LAW OF EVERY POWERED JOINT: a door, a lift, a ramp, a jack, the arm of a crane. It is sampled at an instant, never
 * stepped, so feet, wheels, picture and sound find the piece at the same place without telling each other. It starts and stops
 * over `soft` seconds with a velocity and an acceleration that have no jump: what stands on it is not thrown.
 */
import type { JointDef } from '../contracts/form';
import { TICKS_PER_SECOND } from '../contracts/net';
import type { JointDrive } from '../contracts/settlement';
import { DEG } from '../math/scalar';

/** Where a joint is, in the joint's own unit; its rate and acceleration a second; whether it has arrived. */
export interface DriveState {
  q: number;
  v: number;
  a: number;
  done: boolean;
}

/** What a drive asks: the units of its way and how it is driven. */
export type DriveWay = Pick<JointDrive, 'from' | 'to' | 'rate'>;

/** How fast a joint goes in the unit it stands at: a definition turns by radians a second, and a hinge stands at degrees; one with a curve is driven along that. */
export const driveRate = (def: { rate: number }, joint: Pick<JointDef, 'type' | 'curve'> | undefined): number =>
  joint === undefined || joint.type === 'slide' || joint.curve !== undefined ? def.rate : def.rate / DEG;

/** The instant on both clocks a drive may have been started on; one of them may be missing where no drive runs on it. */
export interface DriveClock {
  tick?: number;
  upMs?: number;
}

export const newDriveState = (): DriveState => ({ q: 0, v: 0, a: 0, done: true });

/** Seconds to come up to speed and to stop again, and the speed between. A way too short for full speed takes less of both. */
function shapeOf(way: DriveWay, soft: number): { d: number; ramp: number; rate: number } {
  const d = Math.abs(way.to - way.from);
  if (d === 0 || !(way.rate > 0)) return { d: 0, ramp: 0, rate: 0 };
  if (d >= way.rate * soft) return { d, ramp: soft, rate: way.rate };
  const ramp = Math.sqrt((d * soft) / way.rate);
  return { d, ramp, rate: d / ramp };
}

/** Seconds from start to standstill. */
export function driveTime(way: DriveWay, soft: number): number {
  const s = shapeOf(way, soft);
  return s.d === 0 ? 0 : s.d / s.rate + s.ramp;
}

/** Seconds since the drive was started. */
export function driveAge(drive: Pick<JointDrive, 'at'>, now: DriveClock): number {
  const at = drive.at;
  const [since, clock] = 'tick' in at ? [at.tick, now.tick] : [at.upMs, now.upMs];
  if (clock === undefined) throw new Error(`a joint was started on the clock of ${'tick' in at ? 'ticks' : 'up-time'}, and only the other one was given`);
  return (clock - since) / ('tick' in at ? TICKS_PER_SECOND : 1000);
}

/** The joint `age` seconds after its start. */
export function driveAfter(way: DriveWay, soft: number, age: number, out: DriveState = newDriveState()): DriveState {
  const { d, ramp, rate } = shapeOf(way, soft);
  const total = d === 0 ? 0 : d / rate + ramp;
  out.v = 0;
  out.a = 0;
  out.done = age >= total;
  if (out.done || !(age > 0)) {
    out.q = out.done ? way.to : way.from;
    return out;
  }
  const sign = way.to > way.from ? 1 : -1;
  // The way out and the way in are one curve seen from both ends.
  const falling = age > total - ramp;
  if (age < ramp || falling) {
    const x = (falling ? total - age : age) / ramp;
    const s = rate * ramp * x * x * x * (1 - x / 2);
    out.q = falling ? way.to - sign * s : way.from + sign * s;
    out.v = sign * rate * x * x * (3 - 2 * x);
    out.a = ((falling ? -sign : sign) * rate * 6 * x * (1 - x)) / ramp;
    return out;
  }
  out.q = way.from + sign * rate * (age - ramp / 2);
  out.v = sign * rate;
  return out;
}

/** Where a joint is now. `soft` is the drive's definition's. */
export function drivePose(drive: JointDrive, soft: number, now: DriveClock, out: DriveState = newDriveState()): DriveState {
  return driveAfter(drive, soft, driveAge(drive, now), out);
}

/**
 * The same drive, coming to rest as soon as it can: nothing of its motion up to now changes, only where it ends. A joint that is
 * sent back in motion is halted, and its way back is a new drive from there, started when this one is done.
 */
export function haltDrive<D extends DriveWay & Pick<JointDrive, 'at'>>(drive: D, soft: number, now: DriveClock): D {
  const { d, ramp, rate } = shapeOf(drive, soft);
  // Under full speed the joint first comes up to it: a curve that is cut there would have a kink.
  const s = rate * Math.max(ramp, driveAge(drive, now));
  return s < d ? { ...drive, to: drive.from + (drive.to > drive.from ? s : -s) } : drive;
}

/** The greatest acceleration a drive gives what rides on it, whatever its way. */
export const drivePeak = (rate: number, soft: number): number => (1.5 * rate) / soft;
