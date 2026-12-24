/**
 * What a part shows of what it went through and no snapshot says: a nozzle still hot after a burn, the soot of engines and of an
 * entry, frost that sheds after lift-off, arms and lamps on their way. It is known by the craft that was launched, so it stays
 * with a part through staging and docking (render/vehicle/partHistory.ts).
 */
import type { PartSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { nozzleEquilibrium, stepNozzleTemp } from '../../vehicle/nozzleHeat';
import type { PartAnim, PartVisual } from '../../vehicle/parts/types';

/** Seconds a state takes from one end to the other. */
const CLAMP_SECONDS = 1.4;
const ANTENNA_SECONDS = 5;
const LAMP_SECONDS = 0.2;
const FROST_SECONDS = 30;
/** Seconds in which the frost of a craft off its pad falls to a third. */
const FROST_SHEDS = 9;
/** Share of the ablator that is gone when a shield is black. */
const CHARRED = 0.3;

const toward = (now: number, target: number, step: number): number => (target > now ? Math.min(target, now + step) : Math.max(target, now - step));

/**
 * One part a frame on. `elapsed`: the universe's seconds since the last one, all of them; `engines`: the states of the engines
 * mounted on the part, whose soot is on it as well. A frost under zero: a part seen for the first time, taken as it is.
 */
export function wearOn(a: PartAnim, visual: PartVisual, part: PartSnapshot, vessel: VesselSnapshot, engines: readonly PartAnim[], elapsed: number): void {
  const first = a.frost < 0;
  const dt = Math.min(elapsed, 3600);
  const prelaunch = vessel.situation === 'prelaunch';
  if (first) a.frost = prelaunch ? 1 : 0;
  else a.frost = prelaunch ? toward(a.frost, 1, dt / FROST_SECONDS) : a.frost * Math.exp(-dt / FROST_SHEDS);
  const shift = (now: number, on: boolean, seconds: number): number => (first ? Number(on) : toward(now, Number(on), dt / seconds));
  let engine = false;
  let firing = false;
  let throttle = 0;
  // The heat of the air scorches the skin for good, as the shield's own char does.
  let scorch = part.maxTemp > 0 ? Math.min(1, Math.max(0, (part.tempSkin / part.maxTemp - 0.5) / 0.4)) : 0;
  for (const m of part.modules) {
    if (m.type === 'engine') {
      engine = true;
      if (m.thrust > 0 || m.throttleActual > 0.02) {
        firing = true;
        throttle = Math.max(throttle, m.throttleActual);
      }
    } else if (m.type === 'launchClamp') a.clamp = shift(a.clamp, m.released, CLAMP_SECONDS);
    else if (m.type === 'antenna') a.antenna = shift(a.antenna, m.deployed, ANTENNA_SECONDS);
    else if (m.type === 'light') a.lamp = shift(a.lamp, m.on, LAMP_SECONDS);
    else if (m.type === 'heatShield') scorch = Math.max(scorch, Math.min(1, (1 - m.ablatorFraction) / CHARRED));
  }
  if (engine) {
    const wall = visual.nozzle;
    if (wall) a.nozzleTemp = first ? (firing ? nozzleEquilibrium(wall, throttle) : wall.coldTemp) : stepNozzleTemp(wall, a.nozzleTemp, firing, throttle, elapsed);
    if (firing && visual.sootSeconds) a.soot = Math.min(1, a.soot + (dt * (0.4 + 0.6 * throttle)) / visual.sootSeconds);
  }
  for (const e of engines) a.soot = Math.max(a.soot, e.soot);
  a.soot = Math.max(a.soot, scorch);
}
