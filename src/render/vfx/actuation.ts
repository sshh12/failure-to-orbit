/**
 * WHAT THE EFFECTS DRAW OF A CRAFT'S ENGINES AND THRUSTERS (the lead's law of 2026-12-15): A PLUME IS
 * DRAWN ONLY WHILE THE SIMULATION APPLIES ITS FORCE. What is drawn follows what the simulation does to the craft on the
 * tick, not a module state that happens to stand at a value. Pure (no GPU).
 *
 * 1. ON RAILS NOTHING FIRES AND NOTHING IS DRAWN FIRING. A vessel on rails is not integrated: no engine and no thruster
 *    acts on it, whatever `levels`, `throttleActual` or `tier` read - they stand as the last integrated step left them
 *    (in the mission's coast home an RCS level of 0.075 stood for fifteen hours, and was drawn). The snapshot says it
 *    PER VESSEL: `VesselSnapshot.translationMode === 'rails'` (src/sim/view/host.ts: an island member on its conic,
 *    'rails' or 'armed', and an object outside the island on its conic), so another pilot's craft on rails draws
 *    nothing while the viewer's is integrated, and the other way about. (The session's `warp.onRails` is not read: it
 *    is the viewer's clock, and a page on the fake session states it whenever the throttle is closed.)
 *
 * 2. WHAT FADES BY AGE FADES BY THE UNIVERSE'S SECONDS SINCE THE CUT. An engine's residual flame fades by the seconds
 *    since its shutdown; the simulation counts them in `shutdownAge` only on the ticks it integrates the vessel (on
 *    rails and in the Reduced tier the count stands still). `ShutdownClock` counts them on the universe's clock: the
 *    cut's instant is taken where the cut is first seen (`SimSnapshot.ut` less the age stated then) and the age is the
 *    universe's seconds since that instant, never less than the simulation's own count. Its clock is the snapshot's
 *    `ut` from frame to frame, the one the vehicle package's nozzle heat cools by (src/render/vehicle/vesselFeature.ts
 *    `elapsed`, nozzleHeat.ts): one craft, one clock - the flame's end and the wall's cooling are read off the same
 *    seconds. The clock is kept for every engine in view, on rails too, so that a craft that comes off rails a day
 *    after its cut is a day past it.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { PartSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { partKeyOf } from '@/core/access/snapshotAccess';
import { gatherPlumeClusters, type PlumeCluster } from './clusters';
import type { VfxData } from './data';

/** The simulation applies the forces of the vessel's engines and thrusters on this tick: false while it is on rails. */
export function appliesForce(vessel: VesselSnapshot): boolean {
  return vessel.translationMode !== 'rails';
}

/**
 * The vessel's module states would draw something - an engine with throttle or a residual age, an enabled RCS with a
 * thruster over the threshold - whether or not the simulation applies it (the read-out of `held` in the effects'
 * stats: what rule 1 holds back).
 */
export function statesWouldDraw(vessel: VesselSnapshot, rcsMinLevel: number): boolean {
  for (const part of vessel.parts) {
    for (const m of part.modules) {
      if (m.type === 'engine' && m.throttleActual > 0) return true;
      if (m.type === 'rcs' && m.enabled && m.levels.some((l) => l >= rcsMinLevel)) return true;
    }
  }
  return false;
}

/** Something of the vessel may be burning (engine throttle or a shutdown being counted, or an enabled RCS): the cheap test before its clusters are gathered. */
function mayBurn(vessel: VesselSnapshot): boolean {
  for (const part of vessel.parts) {
    for (const m of part.modules) {
      if (m.type === 'engine' ? m.throttleActual > 0 || m.shutdownAge >= 0 : m.type === 'rcs' && m.enabled) return true;
    }
  }
  return false;
}

interface CutRecord {
  /** The cut's instant on the universe's clock (the snapshot's `ut` less the age stated where it was first seen). */
  cutUt: number;
  /** The age the simulation stated last (it stands still while the vessel is not integrated). */
  stated: number;
  /** The frame it was last seen in. */
  frame: number;
}

/** The universe's seconds since each engine in view was cut (point 2 above). */
export class ShutdownClock {
  private readonly cuts = new Map<string, CutRecord>();
  private ut = 0;
  private frame = 0;

  /** Engines being counted (for tests and the stats). */
  get size(): number {
    return this.cuts.size;
  }

  /** A frame begins at the snapshot's time `ut` (seconds since J2000, `SimSnapshot.ut`). */
  begin(ut: number): void {
    this.ut = ut;
    this.frame++;
  }

  /** Take the engines of a vessel in view as the snapshot states them (on rails too). */
  observe(vessel: VesselSnapshot): void {
    for (const part of vessel.parts) {
      for (let mi = 0; mi < part.modules.length; mi++) {
        const m = part.modules[mi]!;
        if (m.type !== 'engine') continue;
        const key = engineKey(vessel, part, mi);
        if (!(m.shutdownAge >= 0)) {
          // Running, or never ran: nothing is counted.
          this.cuts.delete(key);
          continue;
        }
        const r = this.cuts.get(key);
        // A cut not seen before, or a new one: the stated age went back (relit and cut again between two frames).
        if (!r || m.shutdownAge < r.stated) this.cuts.set(key, { cutUt: this.ut - m.shutdownAge, stated: m.shutdownAge, frame: this.frame });
        else {
          r.stated = m.shutdownAge;
          r.frame = this.frame;
        }
      }
    }
  }

  /** Engines of vessels no longer in view are forgotten (call after every vessel of the frame was observed). */
  end(): void {
    for (const [key, r] of this.cuts) if (r.frame !== this.frame) this.cuts.delete(key);
  }

  /** The universe's seconds since the engine was cut; the stated age where the clock has not seen it (-1: running). */
  age(vessel: VesselSnapshot, part: PartSnapshot, moduleIndex: number, stated: number): number {
    if (!(stated >= 0)) return stated;
    const r = this.cuts.get(engineKey(vessel, part, moduleIndex));
    return r ? Math.max(stated, this.ut - r.cutUt) : stated;
  }

  clear(): void {
    this.cuts.clear();
  }
}

/** An engine module of a vessel (the part by its key: two craft of one vehicle in a vessel carry the same instance ids). */
function engineKey(vessel: VesselSnapshot, part: PartSnapshot, moduleIndex: number): string {
  return `${vessel.id}|${partKeyOf(vessel, part)}|${moduleIndex}`;
}

/**
 * The plume clusters the effects draw of a vessel in this frame: none while the simulation applies no force of it (on
 * rails), else its engines and firing thrusters with every residual flame aged by the universe's clock.
 */
export function drawnPlumeClusters(defs: DefLibrary, data: VfxData, vessel: VesselSnapshot, exposure: number, clock: ShutdownClock): PlumeCluster[] {
  if (!appliesForce(vessel) || !mayBurn(vessel)) return [];
  return gatherPlumeClusters(defs, data, vessel, exposure, (part, mi, stated) => clock.age(vessel, part, mi, stated));
}
