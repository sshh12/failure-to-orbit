/**
 * Structural failure (sim-design 10.2, 10.3): part destruction with explosion impulses, joints broken by
 * over-acceleration or q-alpha, crew g-dose.
 *
 * THE CREW'S RULE: a crew is lost
 *  1. WITH ITS COMMAND PART, when that part is destroyed (by the crash law, heat, a break-up, a collision);
 *  2. BY ITS G DOSE: the filtered g at its seats past 10 g accumulates, the crew lost past `G_DOSE_LIMIT` g s (a sustained
 *     load: a burn, an entry, the springs of a ground contact);
 *  3. BY A BLOW: when its vessel's velocity is changed AT ONCE - an explosion's push, a collision between vessels (its
 *     vessel's change of velocity by the crash law) - by more than its command part could meet anything at
 *     (`crewBlowLimit`). An impulse is no g (it does not pass the filter: one tick of 60 m/s is 6 g s of dose, under the
 *     limit), so without this a capsule braked from 60 m/s to rest by the blasts of its own stages kept its crew while every
 *     fall from 8 to 40 m/s took it. With it A CREW SURVIVES NO FALL THAT NO PART OF ITS CAPSULE WOULD SURVIVE: met by the
 *     capsule, the capsule is destroyed; taken from it by a blast or a collision, the crew is lost to the blow.
 */
import { quat } from '@/core/math/quat';
import { bendingAngle } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { computeMassProps } from '../vessel/massProps';
import { eventPartId } from '../vessel/ids';
import { applyImpulse, separateVessel } from '../vessel/split';
import { crewAliveOf } from '../vessel/split';
import { invalidateStructure, partPoint, settleStored, STRUCTURAL_CRASH_TOLERANCE, structureOf } from '../vessel/structure';
import { G_DOSE_LIMIT, type PartRuntime, type StepContext, type Vessel } from '../vessel/types';

/**
 * THE BLOW A CREW SURVIVES, m/s: the fastest its command part may meet anything at by its definition - its own
 * `crashTolerance`, else the highest of its contact points' (its strongest face; on water the water's own number is the
 * meeting's, a blow is not a water entry), else the structural tolerance the engine gives a part without points. A blow over
 * it is a meeting no face of the capsule survives.
 */
export function crewBlowLimit(p: PartRuntime): number {
  if (p.def.crashTolerance !== undefined) return p.def.crashTolerance;
  let high = -Infinity;
  for (const c of p.def.contactPoints ?? []) if (c.crashTolerance > high) high = c.crashTolerance;
  return Number.isFinite(high) ? high : STRUCTURAL_CRASH_TOLERANCE;
}

/**
 * THE CREW'S BLOW (rule 3 above): every live crew of `vessel` whose command part's `crewBlowLimit` the change of velocity
 * `dv` (m/s, at once) is over is lost, with one `crewLost` event. Returns whether a crew was lost.
 */
export function loseCrewToBlow(vessel: Vessel, dv: number, cause: string, ut: number, events: StepContext['events']): boolean {
  let lost = false;
  for (const p of vessel.parts) {
    if (!(dv > crewBlowLimit(p))) continue;
    for (const m of p.modules) {
      if (m.type === 'command' && m.crew > 0 && m.crewAlive) {
        m.crewAlive = false;
        lost = true;
      }
    }
  }
  if (lost) {
    vessel.crewAlive = crewAliveOf(vessel.parts);
    // (The structure names the seats the load is felt in: the living crews'.)
    vessel.struct = null;
    events.push({ type: 'crewLost', ut, vesselId: vessel.id, cause });
  }
  return lost;
}

/** 'collision': destroyed by a contact with another vessel (the island's pair pass). */
export type DestroyCause = 'impact' | 'overheat' | 'overstress' | 'explosion' | 'collision';

/** What `crewLost` says of a crew that went with its part. */
export const CREW_LOST_BY: Readonly<Record<DestroyCause, string>> = { impact: 'Impact', overheat: 'Burned up', overstress: 'Vehicle break-up', explosion: 'Vehicle break-up', collision: 'Collision' };

/**
 * Blast of an exploding tank: total radial impulse carried by the expanding gas over the whole sphere per
 * kg of propellant left, N s / kg (about a tenth of the propellant mass in TNT at close range). A piece
 * receives the share its mean presented area cuts out of the sphere at its distance, so the push falls
 * off with the square of the distance and light fragments are not handed the impulse meant for a stage.
 */
export const EXPLOSION_IMPULSE_PER_KG = 150;
/** No piece gains more than this from one blast, m/s. */
export const EXPLOSION_MAX_DELTA_V = 60;
/** Chemical energy reported with the explosion event per kg of propellant, J / kg. */
export const EXPLOSION_ENERGY_PER_KG = 4.0e6;
export const EXPLOSION_MIN_FILL = 0.05;
export const JOINT_OVERSTRESS_TIME = 0.2;
export const G_DOSE_THRESHOLD = 10;
export const G_DOSE_RECOVERY_BELOW = 6;
export const G_DOSE_RECOVERY_RATE = 0.5;
/** Resources that some engine or thruster of the vessel burns: only those explode with their tank. */
function propellantIds(vessel: Vessel): Set<string> {
  const ids = new Set<string>();
  for (const p of vessel.parts) {
    for (const md of p.def.modules) {
      if (md.type === 'engine') for (const pr of md.propellants) ids.add(pr.resource);
      else if (md.type === 'rcs') ids.add(md.resource);
    }
  }
  return ids;
}

/**
 * Mean presented area of a vessel seen from a random direction, m^2: a quarter of its outer surface - the
 * side walls of its exposed part envelopes plus one pair of end faces of the widest part (the faces
 * between stacked parts are mated, parts inside a fairing are hidden).
 */
export function presentedArea(vessel: Vessel): number {
  let area = 0;
  let widest = 0;
  for (const p of vessel.parts) {
    if (p.shielded) continue;
    const b = p.def.bounds;
    const side = (Math.PI * b.radius * (b.yMax - b.yMin)) / 2;
    area += p.panel ? side / p.panel.count : side;
    if (!p.panel && b.radius > widest) widest = b.radius;
  }
  return area + (Math.PI * widest * widest) / 2;
}

/**
 * The time a blast takes to push a vessel `distance` (m) from it, s: the gas, none of it faster than EXPLOSION_MAX_DELTA_V,
 * is drawn out on its way. One time for the whole vessel, because it strikes no part but pushes them all.
 */
export function blastTime(distance: number): number {
  return distance / EXPLOSION_MAX_DELTA_V;
}

/**
 * Destroy the given parts: events, explosions of tanks that still hold propellant, and separation of
 * whatever they held together. `vessel` keeps its identity as described in separateVessel.
 */
export function destroyParts(vessel: Vessel, indices: readonly number[], cause: DestroyCause, ctx: StepContext): void {
  if (indices.length === 0) return;
  const vesselId = vessel.id;
  const blasts: { pos: { x: number; y: number; z: number }; impulse: number }[] = [];
  let crewLost = false;
  const burnable = propellantIds(vessel);
  for (const i of indices) {
    const p = vessel.parts[i];
    if (!p) continue;
    const b = p.def.bounds;
    const centreVes = partPoint(p, [0, (b.yMin + b.yMax) / 2, 0]);
    ctx.events.push({ type: 'partDestroyed', ut: ctx.ut, vesselId, partId: eventPartId(vessel, p), cause, posVes: centreVes });
    let propellant = 0;
    let capacity = 0;
    const res = p.def.resources ?? [];
    for (let k = 0; k < res.length; k++) {
      if (!burnable.has(res[k]!.resource)) continue;
      propellant += p.resources[k]!;
      capacity += res[k]!.capacity;
    }
    const centre = v3.add(vessel.r, quat.rotate(vessel.q, centreVes));
    if (capacity > 0 && propellant > EXPLOSION_MIN_FILL * capacity) {
      ctx.events.push({ type: 'explosion', ut: ctx.ut, vesselId, posRoot: centre, energy: propellant * EXPLOSION_ENERGY_PER_KG });
      blasts.push({ pos: centre, impulse: propellant * EXPLOSION_IMPULSE_PER_KG });
    }
    for (const m of p.modules) {
      if (m.type === 'command' && m.crew > 0 && m.crewAlive) {
        m.crewAlive = false;
        crewLost = true;
      }
    }
  }
  if (crewLost) {
    vessel.crewAlive = crewAliveOf(vessel.parts);
    ctx.events.push({ type: 'crewLost', ut: ctx.ut, vesselId, cause: CREW_LOST_BY[cause] });
  }
  const hadHold = vessel.hold;
  const created = separateVessel(vessel, [], indices, ctx);
  if (ctx.records) ctx.records.push({ op: 'destroy', vesselId, parts: indices.slice(), cause, newVesselIds: created.map((v) => v.id) });
  const pieces = vessel.destroyed ? created : [vessel, ...created];
  for (const v of pieces) {
    if (hadHold === 'clamps') {
      const clamped = v.parts.some((p) => p.modules.some((m) => m.type === 'launchClamp' && !m.released));
      v.hold = clamped ? 'clamps' : null;
      if (!clamped) v.surface = 'none';
      v.anchor = null;
      // (Off the clamps an antenna is out on its own: `settleStored`.)
      settleStored(v);
    } else if (hadHold === 'asleep') {
      v.hold = null;
      v.anchor = null;
    }
    if (v.parts.length > 0 && v.mp.mass <= 0) computeMassProps(v);
    // Radial blast on every surviving piece.
    if (blasts.length === 0 || v.hold !== null || !(v.mp.mass > 0)) continue;
    const area = presentedArea(v);
    const reach = Math.sqrt(area / Math.PI);
    const com = v3.add(v.r, quat.rotate(v.q, v.mp.com));
    const v0 = v3.clone(v.v);
    for (const bl of blasts) {
      const d = v3.sub(com, bl.pos);
      const l = v3.len(d);
      const dir = l > 1e-6 ? v3.scale(d, 1 / l) : quat.rotate(v.q, { x: 0, y: 1, z: 0 });
      // Share of the sphere the piece covers; a piece right at the blast still catches a quarter at most.
      const dist = Math.max(l, reach);
      const impulse = Math.min((bl.impulse * area) / (4 * Math.PI * dist * dist), EXPLOSION_MAX_DELTA_V * v.mp.mass);
      applyImpulse(v, dir.x * impulse, dir.y * impulse, dir.z * impulse);
    }
    // The blasts of one destruction are one blow to the crew of every piece they push (the crew's rule 3).
    loseCrewToBlow(v, v3.dist(v.v, v0), 'Vehicle break-up', ctx.ut, ctx.events);
  }
}

/**
 * Crew dose and joint over-stress from the filtered g-load, and the q-alpha limit of the exposed joints.
 * Breaking a joint splits the vessel.
 */
export function checkLoads(vessel: Vessel, dt: number, ctx: StepContext): void {
  const st = structureOf(vessel);
  const g = vessel.gLoad;
  // Crew.
  if (st.crew > 0 && vessel.crewAlive) {
    // The dose is the crew's own: every crewed command part accumulates and recovers by itself, and a
    // crew is lost when ITS dose passes the limit. The vessel shows the largest.
    let worst = 0;
    let lost = false;
    for (const p of vessel.parts) {
      const c = p.command;
      if (!c) continue;
      const m = p.modules[c.module];
      if (!m || m.type !== 'command' || m.crew <= 0 || !m.crewAlive) continue;
      if (g > G_DOSE_THRESHOLD) c.gDose += (g - G_DOSE_THRESHOLD) * dt;
      else if (g < G_DOSE_RECOVERY_BELOW && c.gDose > 0) c.gDose = Math.max(0, c.gDose - G_DOSE_RECOVERY_RATE * dt);
      // Predict mode: the dose stops at its limit and the outcome is the server's.
      if (ctx.predict && c.gDose > G_DOSE_LIMIT) c.gDose = G_DOSE_LIMIT;
      if (c.gDose > worst) worst = c.gDose;
      if (c.gDose > G_DOSE_LIMIT) {
        m.crewAlive = false;
        lost = true;
      }
    }
    vessel.gDose = worst;
    if (lost) {
      vessel.crewAlive = crewAliveOf(vessel.parts);
      invalidateStructure(vessel);
      ctx.events.push({ type: 'crewLost', ut: ctx.ut, vesselId: vessel.id, cause: 'G-LOC / fatal deceleration' });
    }
  }
  const qAlpha = vessel.aero.q * bendingAngle(vessel.aero.aoa);
  const overG = g > st.minJointG;
  const overQ = st.anyQAlpha && qAlpha > 0;
  if (!overG && !overQ) {
    return;
  }
  let broken: number[] | null = null;
  const parts = vessel.parts;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p.parent < 0) continue;
    const j = p.def.joint;
    const over = g > j.maxAccelG || (j.maxQAlpha !== undefined && !p.shielded && qAlpha > j.maxQAlpha);
    if (over) {
      p.stress += dt;
      // Predict mode: a joint is held at its limit; whether it breaks is the server's event.
      if (ctx.predict) {
        if (p.stress > JOINT_OVERSTRESS_TIME) p.stress = JOINT_OVERSTRESS_TIME;
      } else if (p.stress > JOINT_OVERSTRESS_TIME) (broken ??= []).push(i);
    } else if (p.stress > 0) {
      p.stress = Math.max(0, p.stress - dt);
    }
  }
  if (broken) {
    // Break the weakest over-stressed joint first (lowest limit); the pieces are re-evaluated next step.
    let worst = broken[0]!;
    for (const i of broken) {
      const a = parts[i]!.def.joint;
      const w = parts[worst]!.def.joint;
      if ((a.maxQAlpha ?? Infinity) < (w.maxQAlpha ?? Infinity) || a.maxAccelG < w.maxAccelG) worst = i;
    }
    const id = eventPartId(vessel, parts[worst]!);
    parts[worst]!.stress = 0;
    const hadHold = vessel.hold;
    const created = separateVessel(vessel, [worst], [], ctx);
    for (const v of [vessel, ...created]) {
      if (hadHold === 'asleep') {
        v.hold = null;
        v.anchor = null;
      }
    }
    ctx.events.push({ type: 'jointBroken', ut: ctx.ut, vesselId: vessel.id, partId: id });
  }
}

/**
 * Mark collapsed legs (probe list from the contact model) and emit one jointBroken per leg part. A collapsed leg keeps
 * the length its strut had when it collapsed (`crushed`, in its `compression`): what is left of it is a rigid contact at
 * that length from then on (dynamics/contact.ts), and its contact flag is the contact's.
 */
export function collapseLegs(vessel: Vessel, legs: readonly { probe: { legs: { part: number; state: { broken: boolean[]; compression: number[] } } | null; leg: number }; crushed: number }[], ctx: StepContext): void {
  for (const c of legs) {
    const lg = c.probe.legs;
    if (!lg || lg.state.broken[c.probe.leg]) continue;
    lg.state.broken[c.probe.leg] = true;
    lg.state.compression[c.probe.leg] = c.crushed;
    ctx.events.push({ type: 'jointBroken', ut: ctx.ut, vesselId: vessel.id, partId: eventPartId(vessel, vessel.parts[lg.part]!) });
  }
}

