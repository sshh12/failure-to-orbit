/** Whether the stick can move a craft that sleeps on the ground. */
import type { ControlInputs } from '@/core/contracts/controls';
import { v3, type Vec3 } from '@/core/math/vec3';
import { FINE_CONTROL_SCALE } from '../control/sas';
import type { Structure } from '../vessel/structure';
import type { Vessel } from '../vessel/types';
import { LEG_LOCKED } from './legs';

/** A point of the hull that a lean this steep brings to the ground is one the craft leans on. */
const LEAN = 0.14;

/**
 * Whether `torque` (what the craft has about each axis of the VES, N m), given as the stick asks for it, tips the craft against
 * its weight. Only on the smallest moons is it enough for one that stands: elsewhere a sleeping craft may sleep on. It would
 * lean on the foot that lies farthest that way, whether or not it touches yet (which points touch is not known of a craft that
 * was just loaded, and leaning on a foot that hangs in the air moves nothing), or on the point of its hull that comes down
 * first, which on a round side is near the middle. Turning on the spot, which friction holds, is left out.
 */
export function stickTips(vessel: Vessel, st: Structure, controls: ControlInputs, torque: Readonly<Vec3>): boolean {
  if (controls.pitch === 0 && controls.roll === 0 && controls.yaw === 0) return false;
  // What holds a craft at rest carries its weight: straight up, m/s^2.
  const g = v3.len(vessel.properAccel);
  if (!(g > 0)) return false;
  const up = v3.scale(vessel.properAccel, 1 / g);
  const given = vessel.fineControl ? FINE_CONTROL_SCALE : 1;
  // The way the top goes, as long as the torque about a level axis is large.
  const lean = v3.cross({ x: given * controls.pitch * torque.x, y: given * controls.roll * torque.y, z: -given * controls.yaw * torque.z }, up);
  const most = v3.len(lean);
  if (!(most > 0)) return false;
  const way = v3.scale(lean, 1 / most);
  let reach = -Infinity;
  let lowest = Infinity;
  for (const p of st.probes) {
    const r = v3.sub(p, vessel.mp.com);
    const out = v3.dot(r, way);
    const height = v3.dot(r, up) - p.radius - LEAN * out;
    if (height < lowest) {
      lowest = height;
      reach = out;
    }
  }
  for (const { state, probes } of st.fitted.legs) {
    if (state.deploy >= LEG_LOCKED) for (const p of probes) reach = Math.max(reach, v3.dot(v3.sub(p, vessel.mp.com), way));
  }
  return reach > -Infinity && most > vessel.mp.mass * g * reach;
}
