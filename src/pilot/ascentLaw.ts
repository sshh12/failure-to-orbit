/**
 * What a climb to orbit is judged by, whoever flies it: the autopilot and the launch guide's card read the same answers from
 * the snapshot. Nothing here remembers anything: every answer follows from what the ship is and does now, so it holds on the
 * pad, in the middle of a climb, falling back, and with a stage or an engine less.
 */
import type { SimSnapshot, StageInfo, VesselSnapshot } from '@/core/contracts/sim';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { G0 } from './generic/common';
import type { Burn, Climb } from './guidance';

/** Air load (dynamic pressure times angle of attack, Pa rad) of a vehicle whose weakest joint is not known. */
export const DEFAULT_AIR_LOAD = 3000;
/** Under this dynamic pressure, Pa, and above this altitude, m, shells may be dropped. */
export const THIN_AIR_Q = 400;
export const THIN_AIR_ALTITUDE = 55_000;
/** The air's height in which it thins by e is taken as no more than this, m. */
export const SCALE_HEIGHT = 7500;
/** From this altitude, m, and under this dynamic pressure, Pa, the climb is steered to its orbit; under it, by the airflow. */
export const STEER_ALTITUDE = 30_000;
export const STEER_Q = 4000;
/** Two stages part cleanly under this dynamic pressure, Pa. */
export const PARTING_Q = 1500;
/** Climbing slower than this, m/s, the air gets no thinner by waiting. */
const TOP_CLIMB = 15;

/** A shortfall under this, m/s, is within what a look ahead can be wrong by. */
export const DOUBT = 150;

export const thinAir = (s: SimSnapshot): boolean => s.readouts.dynamicPressure < THIN_AIR_Q && s.readouts.altitudeAsl > THIN_AIR_ALTITUDE;
export const steersToOrbit = (s: SimSnapshot): boolean => s.readouts.altitudeAsl > STEER_ALTITUDE && s.readouts.dynamicPressure < STEER_Q;

/**
 * Whether a stage may be dropped now: a ship without engines or fins for a moment is turned out of thick air and breaks, and
 * a stage that is not empty runs up on it. One that still climbs reaches thinner air by itself; one that does not has no
 * better moment left.
 */
export const mayPart = (s: SimSnapshot): boolean => s.readouts.dynamicPressure < PARTING_Q || s.readouts.verticalSpeed < TOP_CLIMB;

/** How far the nose may leave the airflow, rad, when it spends `share` of the air load the joints take. */
export const airRoom = (dynamicPressure: number, limit: number, share: number): number => (share * limit) / Math.max(1, dynamicPressure);

/** `dir`, brought to within `room` rad of the airflow the ship meets. */
export function withinAirflow(dir: Vec3, air: Vec3, room: number): Vec3 {
  if (v3.len(air) < 1) return dir;
  const flow = v3.normalize(air);
  if (v3.angle(dir, flow) <= room) return dir;
  const aside = v3.reject(dir, flow);
  const axis = v3.len(aside) > 1e-6 ? v3.normalize(aside) : v3.anyOrthogonal(flow);
  return v3.add(v3.scale(flow, Math.cos(room)), v3.scale(axis, Math.sin(room)));
}

/** A stage that lights an engine with something to burn. */
export const propulsive = (x: StageInfo): boolean => x.thrustVac > 0 && x.deltaVVac > 0;

export function laterPropulsive(stages: readonly StageInfo[], after: number): boolean {
  for (let i = after + 1; i < stages.length; i++) if (propulsive(stages[i]!)) return true;
  return false;
}

/** The stage in use, the last one fired that has engines, and what is left above it. */
export function stagesLeft(s: SimSnapshot, fired = s.staging.nextStage): StageInfo[] {
  const { stages } = s.staging;
  const now = stages.findLastIndex((x, i) => i < fired && x.thrustVac > 0);
  return now < 0 ? stages.slice(fired) : stages.slice(now);
}

/** The burns that are left, by the figures the stages state. */
export function burnsLeft(stages: readonly StageInfo[]): Burn[] {
  return stages
    .filter((x) => propulsive(x) && x.burnTime > 0 && x.weightFlowVac > 0)
    .map((x) => {
      const exhaust = (G0 * x.thrustVac) / x.weightFlowVac;
      return { accel: (exhaust * (1 - Math.exp(-x.deltaVVac / exhaust))) / x.burnTime, exhaust, time: x.burnTime };
    });
}

/** The climb under way, aimed at `target`, m. */
export function climbOf(s: SimSnapshot, v: VesselSnapshot, target: number, burns: readonly Burn[]): Climb {
  const r = s.readouts;
  const horizontalSpeed = Math.sqrt(Math.max(0, r.speedOrbital ** 2 - r.verticalSpeed ** 2));
  return { mu: s.patches.current[0]?.conic.mu ?? 0, r: v3.len(v.r), altitude: r.altitudeAsl, verticalSpeed: r.verticalSpeed, horizontalSpeed, target, burns };
}

/** What a crew takes: past `CREW_G` every second adds the g above it to a dose, and the seats take `CREW_DOSE` of it, g s. */
const CREW_G = 10;
/** The dose an entry may be planned with: the fall is known only roughly before it happens. */
const PLANNED_DOSE = 4;
/** The air's height is this many times the height in which it thins by e. */
const SCALE_HEIGHTS = 20;
/** Density at the ground, kg/m^3, and mass over drag area of a capsule, kg/m^2: they set where the air bites, hardly how hard. */
const GROUND_DENSITY = 1.2;
const CAPSULE_LOAD = 330;
/** Lift of a capsule that is rolled to glide up, as a share of its drag. */
const CAPSULE_LIFT = 0.2;
const FALL_STEP = 1;

export interface Fall {
  mu: number;
  /** Distance from the middle of the body and the body's radius, m; the height of its air, m. */
  r: number;
  radius: number;
  air: number;
  /** Speed up and along the horizon against the turning air, m/s, and the speed of the ground under the ship. */
  up: number;
  along: number;
  ground: number;
}

/** The hardest pull of a capsule that falls from here, in g, and the dose its crew takes beyond what they bear, g s. */
export function fallOf(f: Fall): { peak: number; dose: number } {
  let { r, up, along } = f;
  let [peak, dose] = [0, 0];
  const scale = f.air / SCALE_HEIGHTS;
  for (let t = 0; t < 4000; t += FALL_STEP) {
    const height = r - f.radius;
    if (height < 0) break;
    const speed = Math.hypot(up, along);
    if (height < f.air / 2 && speed < 300) break;
    const drag = height > f.air ? 0 : (0.5 * GROUND_DENSITY * Math.exp(-height / scale) * speed * speed) / CAPSULE_LOAD;
    const g = (drag * Math.hypot(1, CAPSULE_LIFT)) / G0;
    peak = Math.max(peak, g);
    dose += Math.max(0, g - CREW_G) * FALL_STEP;
    const lift = CAPSULE_LIFT * drag;
    const turn = (along + f.ground) ** 2 / r - f.mu / (r * r);
    const [ux, ax] = speed > 0 ? [up / speed, along / speed] : [0, 0];
    up += (turn - drag * ux + lift * ax) * FALL_STEP;
    along += (-drag * ax - lift * ux - (up * along) / r) * FALL_STEP;
    r += up * FALL_STEP;
  }
  return { peak, dose };
}

/** An escape tower that has not been fired. */
export const hasTower = (v: VesselSnapshot): boolean => v.parts.some((p) => p.modules.some((m) => m.type === 'les' && !m.fired && !m.jettisoned));
/** What an escape tower adds to the speed of its capsule, m/s: more to fall with. */
const TOWER_KICK = 130;

/** The fall of the capsule if it left the ship as it flies now; null where there is no air to fall into. */
export function fallNow(s: SimSnapshot, v: VesselSnapshot, air: number | undefined): Fall | null {
  const mu = s.patches.current[0]?.conic.mu;
  if (air === undefined || mu === undefined) return null;
  const { speedSurface, speedOrbital, verticalSpeed: up, altitudeAsl } = s.readouts;
  const along = Math.sqrt(Math.max(0, speedSurface ** 2 - up ** 2));
  const r = v3.len(v.r);
  const kick = 1 + (hasTower(v) ? TOWER_KICK : 0) / Math.max(1, speedSurface);
  return { mu, r, radius: r - altitudeAsl, air, up: up * kick, along: along * kick, ground: Math.sqrt(Math.max(0, speedOrbital ** 2 - up ** 2)) - along };
}

export const crewOf = (v: VesselSnapshot): number => v.parts.reduce((n, p) => n + p.modules.reduce((m, x) => m + (x.type === 'command' ? x.crew : 0), 0), 0);

/** Whether the crew of a capsule let go now lives through its fall. */
export const fallIsSurvivable = (f: Fall): boolean => fallOf(f).dose <= PLANNED_DOSE;

/** Elevations of the thrust, rad (0: the way the ship flies, 180: against it), that are tried to soften a fall. */
const WAYS = [0, 30, 60, 90, 120, 150, 180, 210].map((x) => x * DEG);
const SOFTEN_STEP = 4;
/** Another way than the one the nose is on is worth the turn when it takes less than this share of its time, or of its dose. */
const WORTH_A_TURN = 0.75;

/** How a burn at one elevation ends: after `time` s the crew lives through the fall, or it is the softest one of it. */
interface Softened {
  elevation: number;
  time: number;
  survivable: boolean;
  dose: number;
}

function softened(f: Fall, burn: Burn, floor: number, elevation: number): Softened | null {
  let best: Softened | null = null;
  let { r, up, along } = f;
  for (let time = SOFTEN_STEP; time <= burn.time; time += SOFTEN_STEP) {
    const accel = burn.accel / (1 - Math.min(0.95, (burn.accel * (time - SOFTEN_STEP)) / burn.exhaust));
    up += (accel * Math.sin(elevation) + (along + f.ground) ** 2 / r - f.mu / (r * r)) * SOFTEN_STEP;
    along += accel * Math.cos(elevation) * SOFTEN_STEP;
    r += up * SOFTEN_STEP;
    if (r - f.radius < floor) break;
    if (time % (4 * SOFTEN_STEP) !== 0) continue;
    const { dose } = fallOf({ ...f, r, up, along });
    if (dose <= PLANNED_DOSE) return { elevation, time, survivable: true, dose };
    if (best === null || dose < best.dose) best = { elevation, time, survivable: false, dose };
  }
  return best;
}

/**
 * The elevation of the thrust, over the horizon ahead, that soonest makes the fall one the crew lives through, with what the
 * burn still gives; the least hard fall when none does. `now` is the one the nose is on. Null when there is nothing to burn
 * or no time.
 */
export function softeningBurn(f: Fall, burn: Burn, floor: number, now: number | null): number | null {
  const kept = now === null ? null : softened(f, burn, floor, now);
  let best = kept;
  for (const way of WAYS) {
    const x = softened(f, burn, floor, way);
    if (x === null) continue;
    const gain = best === kept ? WORTH_A_TURN : 1;
    if (best === null || (x.survivable && (!best.survivable || x.time < gain * best.time)) || (!x.survivable && !best.survivable && x.dose < gain * best.dose)) best = x;
  }
  return best?.elevation ?? null;
}
