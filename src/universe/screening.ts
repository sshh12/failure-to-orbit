/**
 * U10 in the directory: what a coasting trajectory is screened against (the solid predicate as a function
 * of time), the clearance of a clock, the arrival check of a jump (U8), and the re-screen of clearances
 * already granted when somebody commits a new conic.
 *
 * Candidates. The per-body passive index (`shells`: closed orbits clear for ever, by body) is filtered by
 * radial band before any chain is built; `wanderers` (everything whose coast can leave its first conic)
 * are always looked at; a vessel at rest is no candidate (`resting`). A passive vessel is screened only inside its solid window for the viewer.
 */
import { conicFromState } from '@/core/math/conic';
import { propagate } from '@/sim/orbit';
import { TICK_FOR_EVER, conicsApart, patchBand, screenChain, type ChainPatch, type ForecastChain, type ScreenCounters, type ScreenHit, type ScreenObject } from '@/sim/orbit/conjunction';
import { committedTick, limit, scheduleTick } from './clock';
import { rearmClock } from './clockPlan';
import type { UniverseCore } from './core';
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import { TPS, byId, msOf, ticksOf, type ClockRec, type VesselRec } from './records';

/** One control tick, s: how far apart the rows of two vessels of one clock may stand. */
const CONTROL_SECONDS = CONTROL_TICK_STEPS / TPS;
import { solidWindow, type Viewer } from './solid';

/** Periapsis and apoapsis radius of a coasting row from its state alone (no chain); `ra` is Infinity when open. */
export function bandOf(u: Pick<UniverseCore, 'system'>, rec: Pick<VesselRec, 'bodyId' | 'x' | 'y' | 'z' | 'vx' | 'vy' | 'vz'>): { rp: number; ra: number } {
  const mu = u.system.body(rec.bodyId).mu;
  const r = Math.hypot(rec.x, rec.y, rec.z);
  const v2 = rec.vx * rec.vx + rec.vy * rec.vy + rec.vz * rec.vz;
  const hx = rec.y * rec.vz - rec.z * rec.vy;
  const hy = rec.z * rec.vx - rec.x * rec.vz;
  const hz = rec.x * rec.vy - rec.y * rec.vx;
  const h2 = hx * hx + hy * hy + hz * hz;
  const energy = v2 / 2 - mu / r;
  const p = h2 / mu;
  const e = Math.sqrt(Math.max(0, 1 + (2 * energy * h2) / (mu * mu)));
  return { rp: p / (1 + e), ra: e < 1 ? p / (1 - e) : Infinity };
}

/**
 * THE SHELL, SORTED OUT BEFORE ANY CHAIN IS MADE (review 1, finding 11; lead decision F11). The clear orbits
 * about a body are thousands; a screening made a chain and searched the minima of two conics for every one of
 * them that shared the mover's radial band, at every request. Three certain "no"s are asked of each row first,
 * from the row alone (no chain, no search), in the order of their cost:
 *
 *   THE PLANE   (a short interval: a departure, an arrival). A clear orbit stays in its plane. The mover is
 *               `|W . r|` from that plane at the interval's beginning and comes no nearer than its fastest
 *               speed (at its periapsis) times the interval lets it: further than the reach, it is not met.
 *   THE BAND    the two radial bands do not come within reach (as before).
 *   THE PATHS   `conicsApart`: the two conics are nowhere within reach of each other, whatever the phases.
 *
 * What is left (a few of ten thousand) is screened exactly, as before: the answer is the same answer.
 *
 * KEPT, AND RE-SCREENED INCREMENTALLY. The band and the paths do not depend on the interval, so for a mover
 * on ONE conic (a single patch: a closed orbit that is clear) the rows they leave are kept with the mover's
 * chain (`KeptShell`: the chain object is the trajectory; a changed trajectory is another object). The next
 * screening of that trajectory asks only those rows and THE ROWS THAT ENTERED THE SHELL SINCE (`shellLog`: every
 * row that becomes a clear passive orbit is written there, in order). A row that left the shell, was reserved
 * or changed is seen as it stands when it is asked.
 */
interface KeptShell {
  chain: ForecastChain;
  bodyId: string;
  /** What the kept answer depends on beside the trajectory: the reach of the mover beyond a row's own radius. */
  reach: number;
  /** `shellSeq` when the rows were sorted out. */
  seq: number;
  /** The rows the band and the paths did not exclude, by id. */
  near: string[];
}

/** Kept shells held at once (a cache: one per vessel that warps; the oldest goes). */
const KEPT_SHELLS = 256;
const keptShells = new WeakMap<UniverseCore, Map<string, KeptShell>>();

/** The rows of the shells the mover's chain passes that are not certainly out of reach over [fromTick, toTick], by id. */
function shellCandidates(u: UniverseCore, mover: VesselRec, chain: ForecastChain, clock: ClockRec | null, viewer: Viewer, fromTick: number, toTick: number, margin: number): string[] {
  const patches = chain.patches.filter((p) => p.toTick >= fromTick && p.fromTick <= toTick);
  const out: string[] = [];
  const single = patches.length === 1 && chain.patches.length === 1 ? patches[0]! : null;
  let kept = keptShells.get(u);
  if (!kept) keptShells.set(u, (kept = new Map()));
  const reach = mover.radius + margin;
  if (single) {
    const known = kept.get(mover.id);
    const log = u.shellLog;
    // Kept for this very trajectory, and every row that entered the shell since is still in the log.
    if (known && known.chain === chain && known.bodyId === single.bodyId && known.reach === reach && (log.length === 0 ? known.seq === u.shellSeq : known.seq >= log[0]!.seq - 1)) {
      const again = new Set(known.near);
      for (let i = log.length - 1; i >= 0 && log[i]!.seq > known.seq; i--) {
        const rec = log[i]!.bodyId === single.bodyId ? u.vessels.get(log[i]!.id) : null;
        if (rec && rec !== mover && rec.status === 'passive' && !pathsApart(u, single, rec, reach)) again.add(rec.id);
      }
      known.near = [...again].filter((id) => u.shells.get(single.bodyId)?.has(id)).sort();
      known.seq = u.shellSeq;
      return shortInterval(u, mover, single, known.near, fromTick, toTick, margin);
    }
  }
  const seenBodies = new Set<string>();
  for (const patch of patches) {
    const shell = u.shells.get(patch.bodyId);
    if (!shell || seenBodies.has(patch.bodyId)) continue;
    seenBodies.add(patch.bodyId);
    const own = patches.filter((p) => p.bodyId === patch.bodyId);
    const plane = single ? planeTest(u, single, fromTick, toTick) : null;
    const near: string[] = [];
    for (const id of shell) {
      const rec = u.vessels.get(id);
      if (!rec || rec === mover) continue;
      if (plane && plane(rec, reach + rec.radius)) continue;
      if (own.every((p) => pathsApart(u, p, rec, reach))) continue;
      out.push(id);
      near.push(id);
    }
    // (The plane depends on the interval: what is kept is sorted out without it, at the next long screening.)
    if (single && !plane) {
      if (!kept.has(mover.id) && kept.size >= KEPT_SHELLS) kept.delete(kept.keys().next().value as string);
      kept.set(mover.id, { chain, bodyId: single.bodyId, reach, seq: u.shellSeq, near: near.sort() });
    }
  }
  return out;
}

/** The band and the paths: true when the row's conic never comes within `reach` plus its radius of the patch's. */
function pathsApart(u: UniverseCore, patch: ChainPatch, rec: VesselRec, reach: number): boolean {
  u.screenWork.rowsAsked++;
  if (rec.bodyId !== patch.bodyId || rec.landed) return false;
  const band = patchBand(patch);
  const b = bandOf(u, rec);
  const d = reach + rec.radius;
  if (band.rp > b.ra + d || b.rp > band.ra + d) return true;
  const conic = u.chains.get(rec.id)?.patches[0]?.orbit.conic ?? conicFromState(u.system.body(rec.bodyId).mu, { x: rec.x, y: rec.y, z: rec.z }, { x: rec.vx, y: rec.vy, z: rec.vz }, rec.headTick / TPS);
  return conicsApart(patch.orbit.conic, conic, d);
}

/**
 * The plane test of an interval that is short against the mover's way round its orbit; null when it would
 * exclude nothing (the mover crosses every plane in the interval). The answer: true when the row's plane is
 * out of the mover's reach for the whole interval.
 */
function planeTest(u: UniverseCore, patch: ChainPatch, fromTick: number, toTick: number): ((rec: VesselRec, reach: number) => boolean) | null {
  const c = patch.orbit.conic;
  const at = chainStateOfPatch(patch, Math.max(fromTick, patch.fromTick));
  if (!at || c.period === null) return null;
  // The fastest the mover is anywhere on its conic (at its periapsis), for the whole interval.
  const travel = Math.sqrt(c.mu / c.p) * (1 + c.e) * ((toTick - fromTick) / TPS);
  const r = Math.sqrt(at.x * at.x + at.y * at.y + at.z * at.z);
  if (!(travel < r)) return null;
  return (rec, reach) => {
    if (rec.bodyId !== patch.bodyId) return false;
    const hx = rec.y * rec.vz - rec.z * rec.vy;
    const hy = rec.z * rec.vx - rec.x * rec.vz;
    const hz = rec.x * rec.vy - rec.y * rec.vx;
    const h = Math.sqrt(hx * hx + hy * hy + hz * hz);
    return h > 0 && Math.abs(hx * at.x + hy * at.y + hz * at.z) > (reach + travel) * h;
  };
}

/** Position on a patch at a tick about the patch's body. */
function chainStateOfPatch(patch: ChainPatch, tick: number): { x: number; y: number; z: number } | null {
  const s = propagate(patch.orbit, tick / TPS);
  return Number.isFinite(s.r.x) ? s.r : null;
}

/** The kept rows of a mover on one conic, for this interval: the plane test sorts out those the interval cannot reach. */
function shortInterval(u: UniverseCore, mover: VesselRec, patch: ChainPatch, near: readonly string[], fromTick: number, toTick: number, margin: number): string[] {
  const plane = planeTest(u, patch, fromTick, toTick);
  if (!plane) return [...near];
  const out: string[] = [];
  for (const id of near) {
    const rec = u.vessels.get(id);
    if (rec && !plane(rec, mover.radius + margin + rec.radius)) out.push(id);
  }
  return out;
}

/**
 * The objects a chain is screened against over [fromTick, toTick] for a viewer: every passive vessel that
 * is not reserved by another clock, with the ticks between which it is solid, and the other coasting
 * vessels of `clock`. `margin` widens the band filter by the largest threshold in play. `realTime`: the interval is
 * passed at the pace of the live clock, which an owner's limit is anchored to (U2): who may be met when it begins may be
 * met until it ends.
 */
export function screenObjects(u: UniverseCore, mover: VesselRec, chain: ForecastChain, clock: ClockRec | null, viewer: Viewer, fromTick: number, toTick: number, margin: number, realTime = false): ScreenObject[] {
  const out: ScreenObject[] = [];
  const push = (rec: VesselRec): void => {
    if (rec === mover || rec.status !== 'passive' || rec.landed) return;
    if (rec.reservation !== null && (!clock || rec.reservation.clockId !== clock.id)) return;
    if (rec.headTick > toTick) return;
    let w = solidWindow(u, rec, viewer, toTick);
    if (w.toTick < fromTick) return;
    if (realTime && (w.endsBy === 'limit' || w.endsBy === 'guard')) w = solidWindow(u, rec, viewer, toTick, toTick - fromTick);
    const c = u.chainOf(rec, Math.min(toTick, w.toTick));
    if (!c) return;
    out.push({ id: rec.id, radius: rec.radius, chain: c, fromTick: rec.headTick, toTick: w.toTick });
  };
  for (const id of shellCandidates(u, mover, chain, clock, viewer, fromTick, toTick, margin)) {
    const rec = u.vessels.get(id);
    if (rec) push(rec);
  }
  for (const id of u.wanderers) {
    const rec = u.vessels.get(id);
    if (rec) push(rec);
  }
  if (clock) {
    for (const id of clock.vessels) {
      const rec = u.vessels.get(id);
      if (!rec || rec === mover || rec.landed || rec.integrated || rec.status === 'tombstone') continue;
      const c = u.chainOf(rec, toTick);
      if (c) out.push({ id: rec.id, radius: rec.radius, chain: c, fromTick: Math.max(fromTick, rec.headTick), toTick: TICK_FOR_EVER });
    }
  }
  // (By id: the order of the indexes the targets were found in is not state, and the order of the hits is the order of the targets.)
  return out.sort(byId);
}

export interface Screening {
  hits: ScreenHit[];
  /** The last tick the answer covers (a chain that could not be computed further ends it). */
  computedTo: number;
}

/** Screen one coasting vessel over [fromTick, toTick] with `margin` (U10: `encounterMargin`; U8 arrival: `jumpArrivalClearance`). */
export function screenVessel(u: UniverseCore, mover: VesselRec, clock: ClockRec | null, viewer: Viewer, fromTick: number, toTick: number, margin: number, counters?: ScreenCounters, realTime = false): Screening {
  const chain = u.chainOf(mover, toTick);
  if (!chain) return { hits: [], computedTo: toTick };
  const objects = screenObjects(u, mover, chain, clock, viewer, fromTick, toTick, margin, realTime);
  return screenChain(u.system, { chain, radius: mover.radius }, objects, fromTick, toTick, margin, counters);
}

/**
 * A BALLISTIC SCREENING OF ONE VESSEL AGAINST EVERYTHING THAT IS SOLID ON A CLOCK over [fromTick, toTick]
 * (review 1, findings 5 and 6): the passive vessels inside their solid windows (as `screenVessel`), the coasting
 * vessels of the clock, AND ITS VESSELS THAT ARE NOT COASTING, each on the conic of its last reported state
 * (U8 and U11 say "a ballistic screening"). `clock` is the clock the mover ARRIVES ON (the arrival of a jump
 * onto a clock, U8) or the clock it is ON (a departure, U11); the mover need not be one of its vessels.
 *
 * The vessels of a clock are first sorted out by where their rows stand (no chain is made for one that cannot
 * be reached): a vessel further away than the pair's present relative speed and the tidal difference of their
 * accelerations can close in the interval, with the margin and a control tick of slack, is not looked at.
 */
export function screenAgainstClock(u: UniverseCore, mover: VesselRec, clock: ClockRec, viewer: Viewer, fromTick: number, toTick: number, margin: number): Screening {
  const chain = u.chainOf(mover, toTick);
  if (!chain) return { hits: [], computedTo: toTick };
  const objects = screenObjects(u, mover, chain, null, viewer, fromTick, toTick, margin, true);
  const at = u.stateAt(mover, Math.max(fromTick, mover.headTick));
  const seconds = (toTick - fromTick) / TPS;
  for (const id of [...clock.vessels].sort()) {
    const rec = u.vessels.get(id);
    if (!rec || rec === mover || rec.landed || rec.status === 'tombstone' || rec.status === 'passive') continue;
    // (A row that stands within a control tick of the interval's beginning is read as it stands; one that is
    // further back, a vessel that cruises, is brought there on its coast.)
    const stale = fromTick - rec.headTick > CONTROL_TICK_STEPS;
    const there = u.stateAt(rec, stale ? fromTick : rec.headTick);
    if (at && there) {
      const dx = there.r.x - at.r.x;
      const dy = there.r.y - at.r.y;
      const dz = there.r.z - at.r.z;
      const distance = Math.hypot(dx, dy, dz);
      const speed = Math.hypot(there.v.x - at.v.x, there.v.y - at.v.y, there.v.z - at.v.z);
      // The rows of one clock stand within a control tick of each other; the two fall about the same body, so
      // their accelerations differ by the tide over their distance (three times mu / r^3 at most).
      const body = u.system.body(rec.bodyId);
      const radius = Math.hypot(rec.x, rec.y, rec.z);
      const tide = radius > 0 ? (3 * body.mu * distance) / (radius * radius * radius) : 0;
      // (Read as it stands, the row is up to a control tick behind the interval's beginning: it has moved that far on.)
      const behind = stale ? 0 : Math.max(0, fromTick - rec.headTick) / TPS;
      const slack = Math.hypot(there.v.x, there.v.y, there.v.z) * behind + speed * CONTROL_SECONDS;
      if (distance - speed * seconds - 0.5 * tide * seconds * seconds - slack > mover.radius + rec.radius + margin) continue;
    }
    const c = u.chainOf(rec, toTick);
    if (c) objects.push({ id: rec.id, radius: rec.radius, chain: c, fromTick: Math.max(fromTick, rec.headTick), toTick: TICK_FOR_EVER });
  }
  return screenChain(u.system, { chain, radius: mover.radius }, objects, fromTick, toTick, margin);
}

/**
 * Screen every coasting vessel of a clock over [fromTick, toTick] (U10): the first encounter of any member,
 * and the tick the screening covers.
 */
export function screenClock(u: UniverseCore, clock: ClockRec, fromTick: number, toTick: number): { first: (ScreenHit & { moverId: string }) | null; computedTo: number } {
  let first: (ScreenHit & { moverId: string }) | null = null;
  let computedTo = toTick;
  const exempt = new Set<string>();
  for (const m of clock.members.values()) {
    exempt.add(m.accountId);
    const a = u.accounts.get(m.accountId);
    if (a) for (const other of a.links) if (u.accounts.get(other)?.links.has(m.accountId)) exempt.add(other);
  }
  for (const id of [...clock.vessels].sort()) {
    const rec = u.vessels.get(id);
    if (!rec || rec.landed || rec.status === 'tombstone' || rec.status === 'passive') continue;
    const s = screenVessel(u, rec, clock, exempt, fromTick, toTick, u.rules.time.encounterMargin);
    computedTo = Math.min(computedTo, s.computedTo);
    const hit = s.hits[0];
    if (hit && (!first || hit.tick < first.tick)) first = { ...hit, moverId: id };
  }
  return { first, computedTo };
}

/**
 * A vessel has a new conic and is passive (it went passive, was released on a new orbit, or was born as
 * debris): every clearance already granted is screened against it (U10). A clock whose cleared interval it
 * crosses has its `untilTick` shortened to 10 s before the encounter, BUT NEVER TO A TICK THE CLIENT HAS
 * DISPLAYED: not earlier than the schedule's value at now plus the stop window plus one round trip. An
 * encounter before that tick is the accepted inconsistency (a) and is logged.
 */
export function rescreenAgainst(u: UniverseCore, rec: VesselRec): void {
  if (rec.status !== 'passive' || rec.landed) return;
  for (const clock of [...u.clocks.values()].sort(byId)) {
    if (clock.clearedTo === null || clock.rate <= u.rules.time.physicsWarpMax) continue;
    const now = committedTick(clock, u.up, u.rules);
    const until = Math.min(clock.clearedTo, clock.untilTick ?? clock.clearedTo);
    if (until <= now || rec.headTick > until) continue;
    const exempt = new Set<string>(clock.members.keys());
    const w = solidWindow(u, rec, exempt, until);
    const chain = u.chainOf(rec, Math.min(until, w.toTick));
    if (!chain) continue;
    const object: ScreenObject = { id: rec.id, radius: rec.radius, chain, fromTick: rec.headTick, toTick: w.toTick };
    let first: ScreenHit | null = null;
    for (const id of clock.vessels) {
      const mover = u.vessels.get(id);
      if (!mover || mover.landed || mover.status === 'passive' || mover.status === 'tombstone') continue;
      const moverChain = u.chainOf(mover, until);
      if (!moverChain) continue;
      const s = screenChain(u.system, { chain: moverChain, radius: mover.radius }, [object], now, until, u.rules.time.encounterMargin);
      if (s.hits[0] && (!first || s.hits[0].tick < first.tick)) first = s.hits[0];
    }
    if (!first) continue;
    const displayed = scheduleTick(clock, u.up + msOf(u.rules.time.stopWindow) + msOf(u.rules.time.roundTripAllowance));
    let stop = first.tick - ticksOf(u.rules.time.encounterLeadTime);
    if (stop < displayed) {
      if (first.tick < displayed) u.effect({ kind: 'log', what: 'inconsistency-a', detail: `clock ${clock.id}: an encounter with ${rec.id} at tick ${first.tick} lies before the displayed tick ${displayed}` });
      stop = displayed;
    }
    if (clock.untilTick === null || stop < clock.untilTick) {
      clock.untilTick = stop;
      clock.untilWhy = 'encounter';
      clock.limitedBy = limit('encounter', `Encounter ahead: ${rec.id}`, [rec.id]);
      clock.revision++;
      u.effect({ kind: 'clock', clockId: clock.id });
      rearmClock(u, clock);
    }
  }
}
