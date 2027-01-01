/**
 * Pads, classes and waits for the spawn flow (user decision of 2026-11-13).
 *
 * Every count comes from the site files (`padsOf`) and every state from the lobby's pad states
 * (`ClientStores.pads`); every rate and threshold from the rules document in force. Nothing here states a pad
 * count, a rate or a horizon. A pad hosts its class and anything smaller, so a vehicle of a class may use the
 * pads of that class and of every larger one, and each class has its own figures.
 */
import { TICKS_PER_SECOND, type PadClass, type PadState, type ShipRecord, type UniverseRules } from '@/core/contracts/net';
import type { LaunchSiteDef } from '@/core/contracts/defs';
import type { SpawnRequest } from '@/core/contracts/session';
import { padLimitsOf, padsOf } from '@/core/defs/sites';
import type { MenuLibrary } from './library';

/** The launch sites in the order the menu lists them (by name). */
export const sitesIn = (defs: Pick<MenuLibrary, 'sites'>): LaunchSiteDef[] => Object.values(defs.sites).sort((a, b) => a.name.localeCompare(b.name));

/** Classes from the smallest to the largest: the order in which a pad hosts "its class and anything smaller". */
export const PAD_CLASSES: readonly PadClass[] = ['light', 'medium', 'heavy'];

/** True when a pad of class `pad` takes a vehicle of class `vehicle`. */
export const padHosts = (pad: PadClass, vehicle: PadClass): boolean => PAD_CLASSES.indexOf(pad) >= PAD_CLASSES.indexOf(vehicle);

/** Classes a vehicle of class `vehicle` may launch from, its own first. */
export const usableClasses = (vehicle: PadClass): PadClass[] => PAD_CLASSES.filter((c) => padHosts(c, vehicle));

/** One pad as the pad screen lists it: the definition's name and class, and the lobby's state when it has one. */
export interface PadRow {
  siteId: string;
  padId: string;
  name: string;
  class: PadClass;
  /** The lobby's state of the pad; null when the lobby has published none (the screen says so). */
  state: PadState | null;
  /** True when the chosen vehicle's class may use the pad. */
  usable: boolean;
  /** True when a launch now gets this pad. One that stands empty may be booked for the minutes to come, by a pilot who flies ahead of the live clock. */
  free: boolean;
  /** Seconds until its next live slot from the live tick (0 = free now), null when none inside the cohort horizon or unknown. */
  liveWaitSeconds: number | null;
}

/** What one class may expect across the whole launch complex. */
export interface ClassOutlook {
  vehicleClass: PadClass;
  /** Pads in the subscribed sites that take this class (from the site files). */
  padCount: number;
  /** Of them, free at the live tick. */
  freeNow: number;
  /** Shortest wait for a live slot on any pad the class may use, s; null when no live slot exists inside the horizon. */
  liveWaitSeconds: number | null;
  /** Earliest cohort slot on any pad the class may use, as a tick; null when none inside the cohort horizon. */
  cohortTick: number | null;
  /** True when the menu offers the cohort slot (the live wait exceeds `rules.time.cohortOfferWait`). */
  offerCohort: boolean;
  /** True when neither a live nor a cohort slot is free inside the horizon (say so plainly). */
  horizonFull: boolean;
}

/** The live tick may be this much older than the pads' report, s: an open slot within it is now. (One that is booked ahead opens minutes later.) */
const NOW_WITHIN = 30;

const waitSeconds = (tick: number | null, liveTick: number): number | null => (tick === null ? null : Math.max(0, (tick - liveTick) / TICKS_PER_SECOND));

/**
 * What a pad must take besides the class: the vehicle's lift-off mass (kg) and stack diameter (m) against the
 * pad's own limits (`padLimitsOf`: the class limits of the rules, or the pad's own values where it states them).
 */
export interface VehicleFit {
  massWet: number;
  diameter: number;
  rules: UniverseRules;
  /** The validation's tolerances (`ShellDeps.padLimitTolerance`): a share of the mass, and metres of diameter. */
  tolerance: { massShare: number; diameter: number };
}

/** True when a pad's own limits take the vehicle, compared as the spawn's validation compares them. */
export function padTakes(limits: { maxLiftoffMass: number; maxDiameter: number }, fit: VehicleFit): boolean {
  return fit.massWet <= limits.maxLiftoffMass * (1 + fit.tolerance.massShare) && fit.diameter <= limits.maxDiameter + fit.tolerance.diameter;
}

/** The pads of `sites` with the lobby's states, the site order of the definitions and each site's pad order. */
export function padRows(sites: readonly LaunchSiteDef[], states: readonly PadState[], vehicleClass: PadClass, liveTick: number, fit?: VehicleFit): PadRow[] {
  const rows: PadRow[] = [];
  // (Where no live tick is told, the first open slot of them all is now.)
  const now = liveTick > 0 ? liveTick : Math.min(...states.flatMap((s) => (s.state === 'free' && s.nextLiveTick !== null ? [s.nextLiveTick] : [])));
  for (const site of sites) {
    for (const pad of padsOf(site)) {
      const state = states.find((s) => s.siteId === site.id && s.padId === pad.id) ?? null;
      const limits = fit ? padLimitsOf(pad, fit.rules) : null;
      const free = state !== null && state.state === 'free' && (state.nextLiveTick === null || state.nextLiveTick <= now + NOW_WITHIN * TICKS_PER_SECOND);
      rows.push({
        siteId: site.id,
        padId: pad.id,
        name: pad.name,
        class: pad.class,
        state,
        usable: padHosts(pad.class, vehicleClass) && (!fit || !limits || padTakes(limits, fit)),
        free,
        liveWaitSeconds: state === null ? null : free ? 0 : waitSeconds(state.nextLiveTick, liveTick),
      });
    }
  }
  return rows;
}

/**
 * The pad a craft of class `cls` (and `fit`) is offered among `sites`, in their order: a free pad of the craft's own
 * size (a larger pad's slot is another size's too), else any free pad that takes it, else (none is free, or no word of
 * the pads has come yet) the first of its own size, or that takes it; null when none does. "Choose a pad" opens on it, and the host asks ahead for its data.
 */
export function recommendedPad(sites: readonly LaunchSiteDef[], states: readonly PadState[], cls: PadClass, liveTick: number, fit?: VehicleFit): { site: string; pad: string; free: boolean } | null {
  let best: { site: string; pad: string; free: boolean; rank: number } | null = null;
  for (const r of padRows(sites, states, cls, liveTick, fit)) {
    if (!r.usable) continue;
    const rank = (r.free ? 0 : 2) + (r.class === cls ? 0 : 1);
    if (!best || rank < best.rank) best = { site: r.siteId, pad: r.padId, free: r.free, rank };
  }
  return best && { site: best.site, pad: best.pad, free: best.free };
}

/** A launch as it was granted: the pads' states say which pad the craft stands on, and it need not be the one that was asked for. */
export function grantedRequest(request: SpawnRequest, vesselId: string, states: readonly PadState[]): SpawnRequest {
  const on = states.find((s) => s.vesselId === vesselId);
  return on && (on.siteId !== request.site || on.padId !== request.pad) ? { ...request, site: on.siteId, pad: on.padId } : request;
}

/** The outlook of one vehicle class over the pads of `sites`. */
export function classOutlook(sites: readonly LaunchSiteDef[], states: readonly PadState[], vehicleClass: PadClass, liveTick: number, rules: UniverseRules, fit?: VehicleFit): ClassOutlook {
  const rows = padRows(sites, states, vehicleClass, liveTick, fit).filter((r) => r.usable);
  const waits = rows.map((r) => r.liveWaitSeconds).filter((w): w is number => w !== null);
  const cohorts = rows.map((r) => r.state?.nextCohortTick ?? null).filter((t): t is number => t !== null);
  const liveWaitSeconds = waits.length > 0 ? Math.min(...waits) : null;
  const cohortTick = cohorts.length > 0 ? Math.min(...cohorts) : null;
  return {
    vehicleClass,
    padCount: rows.length,
    freeNow: rows.filter((r) => r.free).length,
    liveWaitSeconds,
    cohortTick,
    offerCohort: cohortTick !== null && (liveWaitSeconds === null || liveWaitSeconds > rules.time.cohortOfferWait),
    horizonFull: rows.length > 0 && rows.every((r) => r.state !== null) && liveWaitSeconds === null && cohortTick === null,
  };
}

/** The outlook of every class: what the pad screen shows per class. */
export const classOutlooks = (sites: readonly LaunchSiteDef[], states: readonly PadState[], liveTick: number, rules: UniverseRules): ClassOutlook[] =>
  PAD_CLASSES.map((c) => classOutlook(sites, states, c, liveTick, rules));

/**
 * Launch slots per wall hour that `padCount` pads give with a mean pad cycle of `cycleSeconds`
 * (pads x 3600 / cycle). The cycle is a rules figure; with none the rate is unknown
 * and the screen does not state one.
 */
export function launchesPerHour(padCount: number, cycleSeconds: number | null): number | null {
  if (cycleSeconds === null || !(cycleSeconds > 0)) return null;
  return (padCount * 3600) / cycleSeconds;
}

/**
 * The pad a ship flies from again: the one it left if that is free (or holds nothing but the player's own wreck, which
 * a launch clears away), else a free one of the same site, else null (the caller asks `recommendedPad`).
 */
export function padAgain(site: LaunchSiteDef, padId: string, states: readonly PadState[], vehicleClass: PadClass, liveTick: number, fit: VehicleFit, local: boolean): string | null {
  const open = padRows([site], states, vehicleClass, liveTick, fit).filter((r) => r.usable && (r.free || ownCraftOnPad(r.state, local, []) !== null));
  return (open.find((r) => r.padId === padId) ?? open.find((r) => r.class === vehicleClass) ?? open[0])?.padId ?? null;
}

/**
 * The vehicle that stands ready on a pad with nobody aboard, when this pilot may board it as far as the page can tell: an
 * owner's own, one for anybody, one for its owner's linked pilots (the server knows who those are, and answers).
 */
export function readyToBoard(state: PadState | null, callsign: string | null): { vesselId: string; vehicleId: string } | null {
  if (state === null || state.state !== 'prepared' || state.vesselId === null || state.vehicleId === null) return null;
  return state.access !== 'owner' || (callsign !== null && state.callsign === callsign) ? { vesselId: state.vesselId, vehicleId: state.vehicleId } : null;
}

/** How far ahead of the live clock a cohort slot is, s. */
export const cohortLeadSeconds = (cohortTick: number, liveTick: number): number => (cohortTick - liveTick) / TICKS_PER_SECOND;

/**
 * ON THE PAGE'S OWN UNIVERSE (its link is 'local': the menu path and Practice) A PAD THAT READS 'OCCUPIED' IS
 * OCCUPIED BY A CRAFT OF THE PLAYER'S (src/session/local.ts): the craft she sits in, short of its pad's
 * clearance, or one of hers at rest on the pad's mount. A LAUNCH TO THAT PAD SENDS IT TO THE HANGAR FIRST,
 * and it leaves My Ships. Its name, as My Ships has it ("Your craft" when the list does not name it); null for any
 * other pad, and on a shared universe, where 'occupied' is a pilot's craft whose stay runs.
 */
export function ownCraftOnPad(state: Pick<PadState, 'state' | 'vesselId'> | null, local: boolean, ships: readonly Pick<ShipRecord, 'vesselId' | 'name'>[]): string | null {
  if (!local || state === null || state.state !== 'occupied' || state.vesselId === null) return null;
  return ships.find((s) => s.vesselId === state.vesselId)?.name ?? 'Your craft';
}

/** The briefing's line for a pad that `ownCraftOnPad` names: what the launch will do to the craft on it. */
export const launchOverOwnCraft = (name: string): string => `${name} is on this pad. Launching here sends it back to the hangar first, and it leaves My Ships.`;
