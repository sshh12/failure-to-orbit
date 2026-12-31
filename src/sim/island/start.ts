/**
 * The start state of a scenario: the scenario's vehicle assembled and placed (on a pad, on an orbit, at a
 * state, or set down on a surface). Spawn poses on pads take this over in `src/universe`;
 * the placing itself is v1's, unchanged. (It stood in src/sim/world until session-switch: it reads
 * the island's environment and terrain policy, and a session of src/session places its craft with it.)
 */
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import { PHYSICS_DT, type DefLibrary, type ScenarioDef } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, type UniverseRules } from '@/core/contracts/net';
import type { LaunchBuild } from '@/core/defs/loads';
import { padLocationOf, padOf } from '@/core/defs/sites';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { utOfTick } from '../clock';
import { dirFromLatLon } from '../frames/bodyFrames';
import { resolvePadElevation } from '../frames/padState';
import { finalHeight, IslandEnv, stableHeight } from './environment';
import { IMPACT_PREDICTION_LAMBDA, type BodyFrames } from './frames';
import { refusalText, VESSEL_DISC_RADIUS, type TerrainPolicy } from './terrainPolicy';
import { buildLaunch } from '../vessel/assemble';
import { assembleVessel, holdOnGround, rideBody, stepVessel, structureOf, type CraftIdSource, type Vessel } from '../vessel';
import { applyPose, applyStartResources, landedPose, orbitPose, padPose, statePose } from './scenarioStart';

/** Seconds a 'landed' scenario vessel is given to come to rest before startUt, and the height it is let down from, m. */
const LANDED_SETTLE_TIME = 40;
const LANDED_DROP_HEIGHT = 0.25;

/**
 * Build the scenario vessel and place it at `tick`. `final` = the terrain under the start point is resident
 * (the pad elevation and the surface under a landed vessel are the collision surface's; before that the
 * band-limited one, and of a body that is not in memory yet the top of its range: an unloaded body has no
 * heights, and the placing before `ready` is replaced by the final one). A vessel that stands on the ground is
 * held there; its sun sample is taken. `craft.launch`: the vehicle with what it carries.
 */
export function placeStart(defs: DefLibrary, frames: BodyFrames, sc: ScenarioDef, startPad: string, craft: { craftId: string; ids: CraftIdSource; launch?: LaunchBuild }, tick: number, final: boolean): { vessel: Vessel; bodyId: string; env: IslandEnv } {
  const system = frames.system;
  const terrain = frames.terrain;
  const identity = { craftId: craft.craftId, joinedTick: tick, ids: craft.ids };
  const vessel = craft.launch ? buildLaunch(defs, craft.launch, identity) : assembleVessel(defs, sc.vehicle, { stagesAlreadyFired: sc.stagesAlreadyFired, craft: identity });
  if (sc.resources) applyStartResources(vessel, sc.resources);
  const start = sc.start;
  const ut = sc.startUt;
  let bodyId: string;
  /** The surface under the start point: the final one once its disc is in; before that the stable one of a home body in memory, else the top of the range. */
  const surface = (id: string, dir: Vec3): number => {
    const base = frames.base(id);
    if (!base.hasTerrain) return 0;
    if (final) return finalHeight(terrain, id, dir);
    return base.home && terrain.bodyLoaded(id) ? stableHeight(terrain, id, dir, IMPACT_PREDICTION_LAMBDA) : base.top;
  };
  switch (start.kind) {
    case 'pad': {
      const site = defs.sites[sc.site]!;
      bodyId = site.bodyId;
      const where = padLocationOf(site, startPad);
      const dir = dirFromLatLon(where.latDeg * DEG, where.lonDeg * DEG);
      const elevation = resolvePadElevation(site, surface(bodyId, dir), startPad);
      applyPose(vessel, padPose(system, site, vessel, ut, elevation, startPad));
      break;
    }
    case 'orbit': {
      const pose = orbitPose(system, start);
      bodyId = pose.bodyId;
      applyPose(vessel, pose);
      break;
    }
    case 'state': {
      const pose = statePose(start);
      bodyId = pose.bodyId;
      applyPose(vessel, pose);
      break;
    }
    case 'landed': {
      bodyId = start.bodyId;
      const dir = dirFromLatLon(start.latDeg * DEG, start.lonDeg * DEG);
      applyPose(vessel, landedPose(system, bodyId, start.latDeg, start.lonDeg, vessel, ut, surface(bodyId, dir), 0));
      break;
    }
    case 'none':
      // (The contract's variant of 2026-12-03: such a scenario enters no craft, and a session never asks for one to be placed.)
      throw new Error(`scenarios/${sc.id}.json: a start of kind 'none' enters no craft: there is nothing to place`);
  }
  if (!defs.bodies[bodyId]) throw new Error(`scenarios/${sc.id}.json: unknown body "${bodyId}"`);
  if (!(vessel.mp.mass > 0)) structureOf(vessel);
  const env = new IslandEnv(terrain, (defs.rules?.['local'] ?? DEFAULT_UNIVERSE_RULES).terrain.requestRadarAltitude);
  if (vessel.hold !== null || start.kind === 'landed') holdOnGround(vessel, frames.aim(env, bodyId, vessel.r, ut));
  vessel.sun = frames.sunSample(bodyId, vessel.r, ut);
  env.sunDir = vessel.sun.dir;
  env.sunVisibility = vessel.sun.visibility;
  return { vessel, bodyId, env };
}

/** Let a 'landed' scenario vessel come to rest on the real surface before startUt: it is let down and stepped until then. */
export function settleLanded(frames: BodyFrames, sc: ScenarioDef, placed: { vessel: Vessel; bodyId: string; env: IslandEnv }, tick: number): void {
  if (sc.start.kind !== 'landed') return;
  const v = placed.vessel;
  const bodyId = placed.bodyId;
  const terrain = frames.terrain;
  const steps = Math.round(LANDED_SETTLE_TIME / PHYSICS_DT);
  const tick0 = tick - steps;
  const t0 = utOfTick(tick0);
  const dir = dirFromLatLon(sc.start.latDeg * DEG, sc.start.lonDeg * DEG);
  const base = frames.base(bodyId);
  // Highest terrain under the footprint, so that no probe starts below the surface.
  let h = base.hasTerrain ? finalHeight(terrain, bodyId, dir) : 0;
  if (base.hasTerrain) {
    const foot = structureOf(v).boundingRadius;
    const east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, dir));
    const north = v3.cross(dir, east);
    for (let k = 0; k < 16; k++) {
      const a = (k * Math.PI) / 8;
      for (const f of [0.5, 1]) {
        const d = v3.normalize(v3.add(dir, v3.scale(v3.add(v3.scale(east, Math.cos(a)), v3.scale(north, Math.sin(a))), (foot * f) / base.info.radius)));
        h = Math.max(h, finalHeight(terrain, bodyId, d));
      }
    }
  }
  v.hold = null;
  v.surface = 'none';
  applyPose(v, landedPose(frames.system, bodyId, sc.start.latDeg, sc.start.lonDeg, v, t0, h, LANDED_DROP_HEIGHT));
  // (The disc under the start is in: the vessel has the ground of its body, an away one too.)
  const aim = (ut: number): IslandEnv => {
    const env = frames.aim(placed.env, bodyId, v.r, ut);
    env.ground = true;
    return env;
  };
  for (let i = 0; i < steps; i++) {
    stepVessel(v, aim(utOfTick(tick0 + i)), NEUTRAL_CONTROLS, PHYSICS_DT);
    if (v.destroyed) throw new Error(`scenarios/${sc.id}.json: the vessel broke up while being set down`);
  }
  if (v.hold === null) holdOnGround(v, aim(sc.startUt));
  else rideBody(v, aim(sc.startUt), 0);
}

/** The scenario of a session and the pad it stands on (absent = the site's first pad); an unknown vehicle, site or pad is refused here by name. */
export function scenarioOf(defs: DefLibrary, scenarioId: string): { scenario: ScenarioDef; startPad: string } {
  const scenario = defs.scenarios[scenarioId];
  if (!scenario) throw new Error(`createSession: unknown scenario "${scenarioId}"`);
  if (!defs.vehicles[scenario.vehicle]) throw new Error(`scenarios/${scenarioId}.json: unknown vehicle "${scenario.vehicle}"`);
  const startSite = defs.sites[scenario.site];
  if (!startSite) throw new Error(`scenarios/${scenarioId}.json: unknown site "${scenario.site}"`);
  return { scenario, startPad: padOf(startSite, scenario.pad).id };
}

/**
 * The terrain a start needs, requested and awaited (the await protocol): the pad's disc, or
 * the disc under a vessel that starts on the ground or low. Resolves when every request so far is in; rejects
 * when the terrain authority refuses one of them for its byte budget (the session cannot start: its `ready`
 * says why).
 */
export async function awaitStartTerrain(defs: DefLibrary, frames: BodyFrames, policy: TerrainPolicy, rules: UniverseRules, sc: ScenarioDef, startPad: string, bodyId: string, vessel: Vessel, ut: number): Promise<void> {
  const base = frames.base(bodyId);
  if (base.hasTerrain) {
    const dirFixed = quat.rotateInv(frames.orientAt(bodyId, ut), v3.normalize(vessel.r));
    const alt = v3.len(vessel.r) - base.info.radius;
    if (sc.start.kind === 'pad') {
      const site = defs.sites[sc.site]!;
      await policy.request('pad', bodyId, base.info.radius, dirFixed, padOf(site, startPad).blendRadius + 600);
    } else if (sc.start.kind === 'landed' || alt < rules.terrain.requestAltitude) {
      await policy.request(`vessel:${vessel.id}`, bodyId, base.info.radius, dirFixed, VESSEL_DISC_RADIUS);
    }
  }
  await settleRequests(policy, `scenarios/${sc.id}.json`);
}

/**
 * Wait until every terrain request so far is answered; a request the simulation needs that the authority refused
 * for its budget ends the wait with the authority's words. (The policy's promise settles at a refusal as at any
 * other answer: the refusal is asked for once nothing is in flight.)
 */
export async function settleRequests(policy: TerrainPolicy, what: string): Promise<void> {
  for (let waiting = policy.pending(); waiting !== null; waiting = policy.pending()) await waiting;
  const refused = policy.refusal();
  if (refused !== null) throw new Error(`${what}: ${refusalText(refused)}`);
}

/** Build the collision surface under a vessel that starts on the ground, so that its first step meets no cold cache. */
export function warmStartSurface(frames: BodyFrames, bodyId: string, vessel: Vessel, ut: number): void {
  if (!frames.base(bodyId).hasTerrain) return;
  const dirFixed = quat.rotateInv(frames.orientAt(bodyId, ut), v3.normalize(vessel.r));
  const radius = Math.max(8, structureOf(vessel).boundingRadius * 0.25 + 3);
  for (let guard = 0; guard < 4096; guard++) if (frames.terrain.prewarmCollision(bodyId, dirFixed, radius, 4096) === 0) break;
}
