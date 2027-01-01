/**
 * Reduced fidelity tier for distant debris (sim-design section 14): a 3-DoF point mass with a
 * tumbling-average drag area and one lumped thermal node. Attitude is left untouched. The step may be
 * long (the orchestrator calls it at about 2 Hz of simulation time): where the air is thick for the piece it is
 * integrated in shorter ones.
 */
import type { AtmosphereSample, VesselEnvironment } from '@/core/contracts/simInternal';
import { quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import { vesselMass } from '../vessel/massProps';
import { structureOf } from '../vessel/structure';
import type { Vessel } from '../vessel/types';
import { environmentTemperature, stagnationFlux, STEFAN_BOLTZMANN } from './thermal';

/** The least altitude under which a piece of the Reduced tier asks for the ground, m (`VesselEnvironment.groundCeiling` where that is higher). */
const REDUCED_GROUND_CEILING = 30000;

/**
 * How much drag one step of the integration may carry: air density x air speed x CdA/m x its length, at its start. At 1 the
 * air takes a third of the speed. From about 5 an explicit step makes a piece faster instead of slower, without limit: a light
 * piece that falls at 1.5 km/s through 11 km asks for 12 in half a second.
 */
const DRAG_PER_STEP = 1;
/** The same anywhere within the step: one that runs into thicker air than this is made again at half its length. */
const DRAG_WITHIN_STEP = 2;
/** No step is shorter than this share of the time asked for: the work is bounded whatever the piece's state says (at half a second this is short enough for anything under 400 km/s). */
const LEAST_STEP = 1 / 4096;

export interface ReducedStepResult {
  /** Set when the vessel is gone: burned up in the atmosphere or hit the ground / sea. */
  removed: 'burnedUp' | 'impact' | null;
  /** Body-fixed unit direction of the impact point (when removed === 'impact'). */
  impactDirFixed: { x: number; y: number; z: number } | null;
}

const acc = [0, 0, 0];

/** The acceleration (into `acc`), and the rate at which the air takes the speed: density x air speed x CdA/m, 1/s. */
function accel(env: VesselEnvironment, bc: number, px: number, py: number, pz: number, vx: number, vy: number, vz: number): number {
  const r2 = px * px + py * py + pz * pz;
  const r1 = Math.sqrt(r2);
  const k = -env.mu / (r2 * r1);
  let ax = k * px;
  let ay = k * py;
  let az = k * pz;
  const rho = env.atmosphereAt(r1 - env.radius).density;
  let rate = 0;
  if (rho > 0) {
    const sp = env.spin;
    const ux = vx - (sp.y * pz - sp.z * py);
    const uy = vy - (sp.z * px - sp.x * pz);
    const uz = vz - (sp.x * py - sp.y * px);
    const s = Math.sqrt(ux * ux + uy * uy + uz * uz);
    const d = -0.5 * rho * s * bc;
    rate = rho * s * bc;
    ax += d * ux;
    ay += d * uy;
    az += d * uz;
  }
  acc[0] = ax;
  acc[1] = ay;
  acc[2] = az;
  return rate;
}

/** Move a point mass by `dt` under gravity and drag, in as many steps as the air asks for (one where it is thin). */
function advance(env: VesselEnvironment, bc: number, r: Vec3, v: Vec3, dt: number): void {
  const least = dt * LEAST_STEP;
  for (let rest = dt; rest > 0; ) {
    const drag = accel(env, bc, r.x, r.y, r.z, v.x, v.y, v.z);
    const k1x = acc[0]!;
    const k1y = acc[1]!;
    const k1z = acc[2]!;
    let h = Math.min(rest, Math.max(least, DRAG_PER_STEP / drag));
    for (;;) {
      const h2 = h / 2;
      const v2x = v.x + k1x * h2;
      const v2y = v.y + k1y * h2;
      const v2z = v.z + k1z * h2;
      const drag2 = accel(env, bc, r.x + v.x * h2, r.y + v.y * h2, r.z + v.z * h2, v2x, v2y, v2z);
      const k2x = acc[0]!;
      const k2y = acc[1]!;
      const k2z = acc[2]!;
      const v3x = v.x + k2x * h2;
      const v3y = v.y + k2y * h2;
      const v3z = v.z + k2z * h2;
      const drag3 = accel(env, bc, r.x + v2x * h2, r.y + v2y * h2, r.z + v2z * h2, v3x, v3y, v3z);
      const k3x = acc[0]!;
      const k3y = acc[1]!;
      const k3z = acc[2]!;
      const v4x = v.x + k3x * h;
      const v4y = v.y + k3y * h;
      const v4z = v.z + k3z * h;
      const drag4 = accel(env, bc, r.x + v3x * h, r.y + v3y * h, r.z + v3z * h, v4x, v4y, v4z);
      if (h > least && Math.max(drag2, drag3, drag4) * h > DRAG_WITHIN_STEP) {
        h = h2;
        continue;
      }
      const s6 = h / 6;
      r.x += s6 * (v.x + 2 * v2x + 2 * v3x + v4x);
      r.y += s6 * (v.y + 2 * v2y + 2 * v3y + v4y);
      r.z += s6 * (v.z + 2 * v2z + 2 * v3z + v4z);
      v.x += s6 * (k1x + 2 * k2x + 2 * k3x + acc[0]!);
      v.y += s6 * (k1y + 2 * k2y + 2 * k3y + acc[1]!);
      v.z += s6 * (k1z + 2 * k2z + 2 * k3z + acc[2]!);
      break;
    }
    rest -= h;
  }
}

/** The air a vessel is in, by the place of its origin, and how it goes through it (into `Vessel.aero`): for one that is moved as a point, or drawn by what is told of it. */
export function throughAir({ r, v, aero }: Vessel, env: VesselEnvironment): { atm: AtmosphereSample; speed: number } {
  const atm = env.atmosphereAt(Math.sqrt(r.x * r.x + r.y * r.y + r.z * r.z) - env.radius);
  const sp = env.spin;
  const ux = v.x - (sp.y * r.z - sp.z * r.y);
  const uy = v.y - (sp.z * r.x - sp.x * r.z);
  const uz = v.z - (sp.x * r.y - sp.y * r.x);
  const speed = Math.sqrt(ux * ux + uy * uy + uz * uz);
  aero.q = 0.5 * atm.density * speed * speed;
  aero.mach = atm.speedOfSound > 0 ? speed / atm.speedOfSound : 0;
  aero.density = atm.density;
  aero.pressure = atm.pressure;
  aero.temperature = atm.temperature;
  aero.airVelocity.x = ux;
  aero.airVelocity.y = uy;
  aero.airVelocity.z = uz;
  return { atm, speed };
}

/** Advance a debris vessel by dt as a point mass. The vessel's `r`/`v` are those of its origin (attitude frozen). */
export function stepVesselReduced(vessel: Vessel, env: VesselEnvironment, dt: number): ReducedStepResult {
  const st = structureOf(vessel);
  const mass = vesselMass(vessel);
  vessel.age += dt;
  if (!(mass > 0) || vessel.hold !== null) return { removed: null, impactDirFixed: null };
  // Inverse ballistic coefficient CdA / m.
  const bc = st.cdAAverage / mass;
  const r = vessel.r;
  const v = vessel.v;
  advance(env, bc, r, v, dt);

  const rl = Math.sqrt(r.x * r.x + r.y * r.y + r.z * r.z);
  const alt = rl - env.radius;
  const { atm, speed } = throughAir(vessel, env);

  // Lumped thermal node: half the stagnation flux of a body of the vessel's size, in sub-steps short
  // enough for the explicit update to stay stable.
  const flux = env.heating ? 0.5 * stagnationFlux(env.heating, atm.density, speed, Math.max(0.5, st.boundingRadius / 2)) : 0;
  vessel.aero.heatFlux = flux;
  vessel.aero.plasmaIntensity = Math.min(1, Math.max(0, (flux - 0.05e6) / 0.95e6));
  const tEnv = environmentTemperature(env, atm.density, atm.temperature);
  let T = vessel.parts[0]?.temps[0] ?? 290;
  const steps = Math.max(1, Math.ceil(dt / 0.05));
  const hs = dt / steps;
  for (let i = 0; i < steps; i++) {
    T += ((flux - st.lumpEmissivity * STEFAN_BOLTZMANN * (T ** 4 - tEnv ** 4)) * hs) / st.lumpHeatCap;
  }
  for (const p of vessel.parts) for (let k = 0; k < p.temps.length; k++) p.temps[k] = T;
  if (T > st.lumpMaxTemp) return { removed: 'burnedUp', impactDirFixed: null };

  // Ground or sea (asked for under 30 km, and under the body's ground ceiling where its ground stands higher).
  if (alt < Math.max(REDUCED_GROUND_CEILING, env.groundCeiling)) {
    const d = quat.rotateInv(env.qFixedToInertial, { x: r.x / rl, y: r.y / rl, z: r.z / rl });
    let surface = env.terrainHeight(d, Math.max(0.3, 0.02 * Math.max(alt, 0)));
    if (env.ocean !== null && env.surfaceKind(d) === 'water') surface = Math.max(surface, env.ocean.waterHeight(d));
    if (alt <= surface) return { removed: 'impact', impactDirFixed: d };
  }
  return { removed: null, impactDirFixed: null };
}
