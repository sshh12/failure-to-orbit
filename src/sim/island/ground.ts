/**
 * THE GROUND UNDER AN ISLAND: which body's surface it needs and holds, whether it may move without it, the terrain regime of
 * each member and what is loaded and warmed for it.
 */
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { CONTROL_TICKS } from '../clock';
import { dirFromLatLon } from '../frames/bodyFrames';
import { GROUND_GATE_MARGIN, groundGate, regimeAltitude, stableHeight } from './environment';
import type { IslandImpl } from './island';
import type { Rec } from './members';
import { posOf, velOf } from './reference';
import { seatFor } from './seats';
import { IMPACT_DISC_RADIUS, IMPACT_REFRESH_DISTANCE, type TerrainRefusal, VESSEL_DISC_RADIUS, VESSEL_REFRESH_DISTANCE } from './terrainPolicy';

/** Collision vertices warmed per control tick around the predicted touchdown point of a piloted member. */
export const PREWARM_BUDGET = 48;

/** Radar altitude below which the touchdown area is warmed, m. */
export const PREWARM_RADAR_ALTITUDE = 1500;

/** Vertical speed over the ground above which a member is climbing and no touchdown area is warmed for it, m/s. */
export const PREWARM_CLIMB_SPEED = 0.5;

/**
 * THE GROUND OF AN AWAY BODY (invariant 12; src/core/contracts/terrain.ts: an
 * unloaded body has no heights, only bounds). A home body (`BodyEnvBase.home`) is served for the life of the
 * terrain authority and its surface always answers. Of any other body the island has the ground only while it
 * HOLDS the body under its own slot, and it holds it while a member is WITHIN REACH OF THE GROUND:
 *  - held on the body, or under the body's GROUND GATE (the top of its range + the regime's altitude + 100 m),
 *  - or on a path whose periapsis is under that gate (its conic; the osculating one while it is integrated),
 *    unless it is on its way out of an open one,
 *  - or its conic's events wait for the ground (`RailsEvent` 'terrain').
 * All of it is a function of the members' states: no height is asked to decide it. A member that is not
 * within reach is answered from the TOP of the range whatever is loaded (`IslandEnv.ground`); one that is, is
 * answered from the surface, which is there because THE ISLAND DOES NOT MOVE while a body it needs is not in
 * (`groundReady`: a step or a rails advance asked of it then does nothing and says `held`). The body is asked
 * for where the need shows (a conic made, a member added, the gate) and awaited through `terrainPending`; it
 * is let go, at a control tick, when no member is within reach of a gate one regime altitude higher (a
 * grazing orbit keeps it: its periapsis is under the gate all the way round), and when the island leaves the
 * body or ends.
 */
export function bodySlot(island: IslandImpl): string {
  return `body:${island.id}`;
}

/** The altitude of the ground gate of the island's body, m above its reference radius. */
export function gateAltitude(island: IslandImpl): number {
  return groundGate(island.frames.base(island.bodyId), island.deps.rules.terrain.requestRadarAltitude);
}

/** The island's body is away and has ground: what the ground rule is about. */
export function awayGround(island: IslandImpl): boolean {
  return island.frames.awayGround(island.bodyId);
}

/** The member is within reach of the ground of the island's (away) body, under a gate `gate` metres above its reference radius. */
function memberNeedsGround(island: IslandImpl, rec: Rec, ut: number, gate: number): boolean {
  if (rec.vessel.hold !== null || (rec.railsEvent !== null && rec.railsEvent.kind === 'terrain')) return true;
  return island.frames.withinReach(island.bodyId, posOf(island, rec, ut), velOf(island, rec, ut), rec.orbit, gate);
}

/** The conic of an Armed member comes within reach of the ground (the tier counts them: `ArmedTier.needing`). */
export function pathNeedsGround(island: IslandImpl, rec: Rec): boolean {
  if (!awayGround(island)) return false;
  return (rec.railsEvent !== null && rec.railsEvent.kind === 'terrain') || island.frames.pathBelow(island.bodyId, rec.orbit!, gateAltitude(island));
}

/** Some member is within reach of the ground of the island's (away) body; `margin`: of a gate that much higher. */
function needsGround(island: IslandImpl, margin: number): boolean {
  if (island.armedTier.needing > 0) return true;
  const gate = gateAltitude(island) + margin;
  const ut = island.ut;
  for (const rec of island.active) if (memberNeedsGround(island, rec, ut, gate)) return true;
  return false;
}

/** The member has the ground of the island's body at `ut` (`IslandEnv.ground`): the body is home, or the member is within reach of it and the island has the ground for those that are. */
export function memberHasGround(island: IslandImpl, rec: Rec, ut: number): boolean {
  if (!awayGround(island)) return island.frames.base(island.bodyId).home;
  return island.groundActive && memberNeedsGround(island, rec, ut, gateAltitude(island));
}

export function hasGround(island: IslandImpl, vesselId: string): boolean {
  const rec = island.rec(vesselId);
  return rec !== null && memberHasGround(island, rec, island.ut);
}

/** Ask for the island's body under its slot (nothing when it is asked for already). */
export function askGround(island: IslandImpl): void {
  if (island.groundBody === island.bodyId) return;
  island.groundBody = island.bodyId;
  island.policy.hold(bodySlot(island), island.bodyId);
}

export function dropGround(island: IslandImpl): void {
  island.groundActive = false;
  if (island.groundBody === null) return;
  island.groundBody = null;
  island.policy.drop(bodySlot(island));
}

/** The request of a slot is in; one that was refused or failed is asked again. */
function slotIn(island: IslandImpl, slot: string): boolean {
  island.policy.retry(slot);
  return island.policy.stateOf(slot) === 'in';
}

/**
 * The ground rule at the island's tick: what is needed is asked for, what is not is let go, and the answer is
 * whether the island MAY MOVE: false while a body it needs, or the disc under a member in the terrain regime
 * that was refused or could not be read, is not in (it is asked again here). It changes no state.
 */
export function groundReady(island: IslandImpl): boolean {
  const base = island.frames.base(island.bodyId);
  island.groundActive = false;
  if (!base.hasTerrain || base.noSurface) {
    dropGround(island);
    return true;
  }
  let free = true;
  if (base.home) {
    // A home body is there for the authority's life. An authority that serves one lazily all the same is asked
    // for it, and it is kept for as long as the island is about it.
    if (island.groundBody !== null && island.groundBody !== island.bodyId) dropGround(island);
    if (island.groundBody === island.bodyId || !island.deps.terrain.bodyLoaded(island.bodyId)) {
      askGround(island);
      free = slotIn(island, bodySlot(island));
    }
  } else if (island.recs.length > 0 && needsGround(island, 0)) {
    askGround(island);
    free = slotIn(island, bodySlot(island));
    island.groundActive = free;
  } else if (island.groundBody !== null && (island.groundBody !== island.bodyId || island.recs.length === 0 || (island.tick % CONTROL_TICKS === 0 && !needsGround(island, island.deps.rules.terrain.requestRadarAltitude)))) {
    dropGround(island);
  }
  // About an away body: a member that is not in the terrain regime is looked at at every look (`regimeLook`).
  if (free && !base.home) regimeLook(island);
  // (Nothing was ever refused or failed: no slot to look at.)
  if (island.policy.refused + island.policy.failures === 0) return free;
  for (const rec of island.active) {
    const slot = `vessel:${rec.vessel.id}`;
    const state = island.policy.stateOf(slot);
    if (rec.terrainRegime && (state === 'refused' || state === 'failed') && !slotIn(island, slot)) free = false;
  }
  return free;
}

export function terrainHeld(island: IslandImpl): boolean {
  return !groundReady(island);
}

export function terrainRefusal(island: IslandImpl): TerrainRefusal | null {
  if (island.policy.refused === 0) return null;
  for (const { slot, refusal, blocking } of island.policy.refusals()) {
    if (blocking && (slot === bodySlot(island) || (slot.startsWith('vessel:') && island.byVesselId.has(slot.slice(7))))) return refusal;
  }
  return null;
}

export function dispose(island: IslandImpl): void {
  for (const rec of island.recs) {
    island.policy.drop(`vessel:${rec.vessel.id}`);
    island.policy.drop(`impact:${rec.vessel.id}`);
  }
  island.impactHints.clear();
  dropGround(island);
}

export function hintImpact(island: IslandImpl, vesselId: string, point: { bodyId: string; latitude: number; longitude: number } | null): void {
  // A body without terrain (the star, a giant) has no disc to load.
  if (point === null || !island.frames.base(point.bodyId).hasTerrain) {
    // The marker is gone: the disc that held an away body for it is given back (a home body's stays, as it did).
    const had = island.impactHints.get(vesselId);
    if (had && !island.frames.base(had.bodyId).home) island.policy.drop(`impact:${vesselId}`);
    island.impactHints.delete(vesselId);
    return;
  }
  // (A hint about a vessel that is no member is not kept: nothing would ever give its disc back.)
  if (!island.byVesselId.has(vesselId)) return;
  island.impactHints.set(vesselId, point);
  // (A hint: the simulation does not wait for it when the authority refuses it.)
  island.policy.track(`impact:${vesselId}`, point.bodyId, island.frames.info(point.bodyId).radius, dirFromLatLon(point.latitude, point.longitude), IMPACT_DISC_RADIUS, IMPACT_REFRESH_DISTANCE, false);
}

export function terrainPending(island: IslandImpl): Promise<void> | null {
  // What the members need now is asked for first (a member added, restored or moved since the last advance): a host that awaits this before every advance never makes one that is held.
  groundReady(island);
  return island.policy.pending();
}

export function terrainFinalUnder(island: IslandImpl, vesselId: string): boolean {
  const rec = island.rec(vesselId);
  if (!rec || !island.frames.base(island.bodyId).hasTerrain) return true;
  return island.policy.isFinalAt(island.bodyId, quat.rotateInv(island.frames.orientAt(island.bodyId, island.ut), v3.normalize(posOf(island, rec, island.ut))));
}

/** Work done at tick boundaries on the control-tick cadence: the terrain regime of every member, the discs under them, collision warming. */
export function terrainWork(island: IslandImpl): void {
  for (const rec of island.active) regimeOf(island, rec);
}

/**
 * THE REGIMES AT A LOOK, about an AWAY body, once the island has the ground its members need (`groundReady`:
 * before every step and rails advance, and when a host asks `terrainPending`). A member that is NOT in the
 * terrain regime is looked at at EVERY look: one that is created, put in, born or come down inside the regime
 * is in it AT ONCE, with the disc under it asked for, and not only from the next control tick (up to three
 * steps on data nobody asked for: on a lazy body that is the resident pyramid alone). A member that IS in the
 * regime stays in it until the work of a control tick finds it out of it (`terrainWork`); here its disc is
 * asked for again when the policy does not hold it (an island that was decoded has asked for nothing yet). A
 * host that awaits `terrainPending` before its next advance has the disc under every such member.
 * THE RULE READS THE MEMBER'S STATE AND NOTHING THE ISLAND REMEMBERS. An island decoded between a
 * vessel's coming and the next control tick must have it in the regime as the island that was never encoded has. (About a
 * home body the regimes are looked at on the control-tick cadence: nothing moves there.)
 */
function regimeLook(island: IslandImpl): void {
  const base = island.frames.base(island.bodyId);
  if (!base.hasTerrain) return;
  for (const rec of island.active) {
    if (!rec.terrainRegime) regimeOf(island, rec);
    else if (island.policy.stateOf(`vessel:${rec.vessel.id}`) === null && memberHasGround(island, rec, island.ut)) {
      const r = posOf(island, rec, island.ut);
      island.policy.track(`vessel:${rec.vessel.id}`, island.bodyId, base.info.radius, quat.rotateInv(island.frames.orientAt(island.bodyId, island.ut), v3.normalize(r)), VESSEL_DISC_RADIUS, VESSEL_REFRESH_DISTANCE);
    }
  }
}

/** The terrain regime of one member at the island's tick, the disc under it, and the warming of where a piloted one comes down. */
function regimeOf(island: IslandImpl, rec: Rec): void {
  const base = island.frames.base(island.bodyId);
  const terrain = island.deps.rules.terrain;
  const ut = island.ut;
  if (!base.hasTerrain) {
    rec.terrainRegime = false;
    return;
  }
  const v = rec.vessel;
  const r = posOf(island, rec, ut);
  const rl = v3.len(r);
  const alt = rl - base.info.radius;
  let regime = false;
  let radar = Infinity;
  let climbing = false;
  let dirFixed: Vec3 | null = null;
  // On an away body only a member that has its ground is ever in the regime: one that is not within reach of the
  // ground meets none (it is answered from the top of the range), and asks no surface.
  const grounded = base.home || memberHasGround(island, rec, ut);
  // The radar altitude at which the regime begins: the rules', or more where the real ground stands higher above
  // the stable surface this is measured on, at its band (`regimeAltitude`). Under which altitude the member is
  // looked at AT ALL is the body's own (the greatest anywhere on it: no place asks for more); whether it is in
  // the regime is decided below with the altitude under its own sub-point.
  const band = Math.max(0.3, 0.02 * Math.max(alt, 0));
  const regimeFrom = grounded ? regimeAltitude(base, terrain.requestRadarAltitude, band) : terrain.requestRadarAltitude;
  if (grounded && alt < Math.max(terrain.requestAltitude, base.top + regimeFrom + GROUND_GATE_MARGIN)) {
    dirFixed = quat.rotateInv(island.frames.orientAt(island.bodyId, ut), v3.scale(r, 1 / rl));
    if (v.hold !== null) {
      regime = true;
      radar = 0;
    } else {
      const vel = velOf(island, rec, ut);
      const sp = base.info.spin;
      const gx = vel.x - (sp.y * r.z - sp.z * r.y);
      const gy = vel.y - (sp.z * r.x - sp.x * r.z);
      const gz = vel.z - (sp.x * r.y - sp.y * r.x);
      const ground = Math.hypot(gx, gy, gz);
      climbing = (gx * r.x + gy * r.y + gz * r.z) / rl > PREWARM_CLIMB_SPEED;
      // The regime is a function of the member's state: the altitude is taken above the stable surface (it does not
      // depend on the terrain cache), and it is the altitude at which the read-outs go over to the step's surface.
      let surface = stableHeight(island.deps.terrain, island.bodyId, dirFixed, band);
      if (base.def.ocean) surface = Math.max(surface, base.seaLevel);
      radar = alt - surface;
      // THE TRIGGER BY PLACE: the bound of the ground above the stable surface at the member's own sub-point (the
      // authority's `stableSurfaceBoundAt`, continuous in the direction), on every body, the home bodies included.
      regime = radar < regimeAltitude(base, terrain.requestRadarAltitude, band, dirFixed) || (alt < terrain.requestAltitude && ground < terrain.requestSpeed);
    }
  }
  rec.terrainRegime = regime;
  // Every member in the regime has its disc, commanded or not: what its step meets there is complete data.
  if (regime && dirFixed) {
    island.policy.track(`vessel:${v.id}`, island.bodyId, base.info.radius, dirFixed, VESSEL_DISC_RADIUS, VESSEL_REFRESH_DISTANCE);
  } else if (!base.home) {
    // Out of the regime on an away body: the disc is given back (it holds the body; a home body's stays until the vessel is gone, as it did).
    island.policy.drop(`vessel:${v.id}`);
  }
  // (A member that climbs is not coming down: nothing is warmed under a launch. The warming is a cache of heights
  // the step makes itself where it meets the ground cold: what a contact answers does not depend on it.)
  if (seatFor(island, rec) && regime && dirFixed && v.hold === null && !climbing && radar < PREWARM_RADAR_ALTITUDE) {
    island.deps.terrain.prewarmCollision(island.bodyId, touchdownPoint(island, rec, dirFixed, radar), Math.min(40, 12 + 0.02 * radar), PREWARM_BUDGET);
  }
}

/** Body-fixed direction of where a member is heading for the ground (short ballistic look-ahead). */
function touchdownPoint(island: IslandImpl, rec: Rec, dirFixed: Vec3, radar: number): Vec3 {
  const base = island.frames.base(island.bodyId);
  const r = posOf(island, rec, island.ut);
  const sp = base.info.spin;
  const g = v3.sub(velOf(island, rec, island.ut), v3.cross(sp, r));
  const up = v3.normalize(r);
  const vz = v3.dot(g, up);
  const horiz = v3.reject(g, up);
  const t = vz < -0.5 ? Math.min(20, radar / -vz) : 0;
  if (t <= 0 || v3.len(horiz) < 0.05) return dirFixed;
  const ahead = quat.rotateInv(island.frames.orientAt(island.bodyId, island.ut), v3.scale(horiz, t / base.info.radius));
  return v3.normalize(v3.add(dirFixed, ahead));
}
