/**
 * What a clock may do now and where it stops (U6, U7, U10, U11, U17): the plan of
 * a clock, recomputed whenever its situation or its request changes and whenever its schedule reaches the
 * tick it was planned to.
 *
 *   rate       min(what its host or its bound members ask, what the situation allows): physics warp while
 *              anything on it is integrated, 1x inside a launch range, the altitude ladder on rails.
 *   untilTick  the earliest of: a member's sphere-of-influence crossing, horizon and chain end; the tick the
 *              altitude ladder changes; 10 s before a screened encounter (U10); the selected target's
 *              approach steps; the lead cap (U17); the carry limit (5.2); a requested stop.
 * The plan is a closed-form segment. When the schedule reaches `untilTick` the plan is made again there
 * (`onClockStop`), so nobody is drawn past an event the server will stop at.
 *
 * Above the physics warp a clock's vessels are CRUISING: held by the directory, on rails. At or below it an
 * attended vessel is always held by an island (6.1), materialised here before any control input is accepted.
 */
import { WARP_LEVELS } from '@/core/contracts/defs';
import type { AccountId, PrincipalId } from '@/core/contracts/ids';
import type { TimeLimit } from '@/core/contracts/net';
import { clockTickAt, clockUpMsAt } from '@/core/contracts/universe';
import { quat } from '@/core/math/quat';
import { maxWarpIndexForAltitude, nextRadiusCrossing, warpAltitudeLimit, warpFactor } from '@/sim/orbit';
import { chainPatchAt, chainStateAt, orbitApproaches, type Approach } from '@/sim/orbit/conjunction';
import { linked, partyOf } from './access';
import { limit, newClock, reanchor, scheduleTick, upMsAtTick } from './clock';
import type { UniverseCore } from './core';
import { isLost, removeVessel } from './removal';
import { armFateTimer, repaceFrom } from './fates';
import { dissolveIsland, handOver, islandInput, islandPilots, joinDistance, openIsland, stamp } from './islands';
import { dropQueued } from './pads';
import { craftText } from './pilotList';
import { TPS, byId, ticksOf, type ClockRec, type MemberRec, type PilotRec, type ProposalRec, type VesselRec } from './records';
import { screenAgainstClock, screenClock, screenVessel } from './screening';
import { atLevers } from './sessions';
import { carryLimit, carryText } from './solid';
import { checkMeet } from './timeRules';
import { timerKind } from './timers';

/** The timer of the end of the resume window after a restart (`Universe.resume`). */
export const RESUME_WINDOW = 'resumeWindow';
/** The timer of a clock's stop tick. */
const CLOCK_STOP = timerKind('clockStop', (u, clockId: string) => onClockStop(u, clockId), true);
/** The timer of a clock's pending change of rate (`ClockRec.pending`): its up-time has come. */
const CLOCK_CHANGE = timerKind('clockChange', (u, clockId: string) => onClockChange(u, clockId), true);

const DEG = Math.PI / 180;

/**
 * THOSE A PILOT's ARRIVAL ON A CLOCK CONCERNS (review 3, finding 10; request -55, F10): the members of `clock` whose vessel is
 * within the join distance of hers at `tick` (the island she arrives beside), and those linked with a pilot aboard her. Their
 * accounts, by id; nobody is told of what they do themselves.
 */
export function arrivalConcerns(u: UniverseCore, rec: VesselRec, clock: ClockRec, tick: number): AccountId[] {
  const aboard = u.pilotsAboard(rec.id).map((p) => p.accountId);
  const out = new Set<AccountId>();
  for (const m of clock.members.values()) {
    if (m.vesselId === rec.id || aboard.includes(m.accountId) || out.has(m.accountId)) continue;
    if (aboard.some((a) => linked(u, a, m.accountId))) {
      out.add(m.accountId);
      continue;
    }
    const other = u.vessels.get(m.vesselId);
    const sep = other ? u.separation(rec, other, Math.max(tick, other.headTick)) : null;
    if (sep && sep.distance - rec.radius - other!.radius <= joinDistance(u, sep.closingSpeed)) out.add(m.accountId);
  }
  return [...out].sort();
}

/** State of a coasting row at `tick` in BCI of its body; null when it is not computed there. */
export function localState(u: Pick<UniverseCore, 'chainOf'>, rec: VesselRec, tick: number): { bodyId: string; r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number } } | null {
  if (rec.landed) return null;
  if (tick === rec.headTick) return { bodyId: rec.bodyId, r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } };
  const chain = u.chainOf(rec, tick);
  return chain ? chainStateAt(chain, tick) : null;
}

/** U6: inside a launch range: within `launchRangeRadius` over the ground of a site of its body and below `launchRangeAltitude`. */
export function inLaunchRange(u: UniverseCore, rec: VesselRec, tick: number): boolean {
  const body = u.system.body(rec.bodyId);
  let lat: number;
  let lon: number;
  let altitude: number;
  if (rec.landed) {
    lat = rec.x;
    lon = rec.y;
    altitude = rec.z;
  } else {
    const s = localState(u, rec, tick);
    if (!s || s.bodyId !== rec.bodyId) return false;
    const fixed = quat.rotateInv(u.system.orientation(s.bodyId, tick / TPS), s.r);
    const radius = Math.hypot(fixed.x, fixed.y, fixed.z);
    lat = Math.asin(fixed.z / radius);
    lon = Math.atan2(fixed.y, fixed.x);
    altitude = radius - body.radius;
  }
  if (altitude >= u.rules.time.launchRangeAltitude) return false;
  for (const site of Object.values(u.defs.sites)) {
    if (site.bodyId !== rec.bodyId) continue;
    const sl = site.location.latDeg * DEG;
    const so = site.location.lonDeg * DEG;
    const c = Math.sin(lat) * Math.sin(sl) + Math.cos(lat) * Math.cos(sl) * Math.cos(lon - so);
    if (Math.acos(Math.max(-1, Math.min(1, c))) * body.radius <= u.rules.time.launchRangeRadius) return true;
  }
  return false;
}

/** A vessel in a sentence for a player: "HERON's Kestrel". */
export function shipText(u: UniverseCore, vesselId: string): string {
  const rec = u.vessels.get(vesselId);
  const craft = rec?.crafts.find((c) => c.command) ?? rec?.crafts[0];
  return craft ? craftText(u, craft) : 'another ship';
}

/**
 * U11: may a vessel leave its clock alone at `tick`? Not while it is in contact, in soft capture, or a
 * ballistic screening predicts contact (a miss below `Ra + Rb + encounterMargin`) within
 * `departureContactLookahead` with another vessel of its island. Proximity alone never blocks: two ships that stand side by
 * side, or have just undocked and drift apart, are free at once.
 */
export function mayLeave(u: UniverseCore, rec: VesselRec, tick: number): { ok: true } | { ok: false; reason: string; vesselIds: string[] } {
  if (rec.inContact) return { ok: false, reason: 'Cannot leave while in contact', vesselIds: [] };
  if (rec.softCapture) return { ok: false, reason: 'The docking ports still hold, or have just let go: wait a few seconds', vesselIds: [] };
  // (A READ of the island: its vessels and its copies. Taken through `islandRec` it was marked for the next batch,
  // and `look/<island>` is a table that is written at every touch without a comparison: every clock message of a
  // pilot who is behind, and every time view that asked whether a vessel may leave, WROTE the island's record,
  // a batch a pass of a gateway. Request universe-directory-31, item 2.)
  const island = rec.islandId !== null ? u.islands.get(rec.islandId) : null;
  if (!island) return { ok: true };
  // (U11: proximity alone never blocks.)
  const seconds = u.rules.time.departureContactLookahead;
  // (Two that stand side by side, or come together as to dock, close by less in that time than the prediction is good to.)
  const comesCloser = (other: VesselRec): boolean => (u.separation(rec, other, Math.max(tick, rec.headTick, other.headTick))?.closingSpeed ?? 0) * seconds > u.rules.time.encounterMargin;
  const refused = (other: string): ReturnType<typeof mayLeave> => ({ ok: false, reason: `Too close to ${shipText(u, other)}: the two would touch within ${seconds} s`, vesselIds: [other] });
  const others = [...island.vessels, ...island.copies.keys()].sort();
  for (const id of others) {
    if (id === rec.id) continue;
    const other = u.vessels.get(id);
    if (!other || !comesCloser(other)) continue;
    const reach = rec.radius + other.radius + u.rules.time.encounterMargin;
    const at = Math.max(tick, rec.headTick, other.headTick);
    for (let s = 0; s <= seconds; s++) {
      const sep = u.separation(rec, other, at + s * TPS);
      if (!sep) break;
      // Between samples the pair closes by at most its closing speed times a second.
      if (sep.distance - Math.max(0, sep.closingSpeed) < reach) {
        let least = sep.distance;
        for (let k = 1; k <= 20; k++) {
          const fine = u.separation(rec, other, at + s * TPS + k * 6);
          if (fine && fine.distance < least) least = fine.distance;
        }
        if (least < reach) return refused(id);
      }
    }
  }
  // EVERY SOLID VESSEL OF THE CLOCK WITHIN REACH (review 1, finding 6), not only the members of its island: the
  // vessels of the clock's other islands (two islands merge two seconds of closing time before the join
  // distance: at 100 m/s that is 12 s before contact, and the departure was open for the 18 s before that), what
  // the clock paces outside its islands, and the passive vessels that are solid for it and not admitted yet.
  const clock = rec.clockId !== null ? u.clocks.get(rec.clockId) : null;
  if (clock && !rec.landed) {
    const exempt = new Set<string>();
    for (const p of u.pilotsAboard(rec.id)) for (const x of partyOf(u, p.accountId)) exempt.add(x);
    const from = Math.max(tick, rec.headTick);
    const hit = screenAgainstClock(u, rec, clock, exempt, from, from + ticksOf(seconds), u.rules.time.encounterMargin).hits.find((h) => comesCloser(u.vessels.get(h.id)!));
    if (hit) return refused(hit.id);
  }
  return { ok: true };
}

/** Move the stored head of a coasting row to `tick` along its coast (a committed conic segment). */
export function settle(u: UniverseCore, rec: VesselRec, tick: number): void {
  // The island that holds it has advanced on rails to that tick with it (its record follows the landing), WHEN
  // EVERYTHING IT HOLDS LANDS THERE: a jump of its clock (U8, U9) settles every vessel of the clock, and the
  // island's tick goes with the last of them. A vessel that goes on ALONE (a jump onto another clock) does not
  // take the island's tick, nor through it the vessels it leaves behind: they stay at theirs, on their clock.
  const island = rec.islandId !== null ? u.islandRec(rec.islandId) : null;
  const all = (): boolean => [...island!.vessels].every((id) => id === rec.id || (u.vessels.get(id)?.headTick ?? tick) >= tick);
  if (island && island.tick < tick && (island.mergeTick === null || tick <= island.mergeTick) && all()) island.tick = tick;
  if (tick <= rec.headTick || rec.landed) {
    if (rec.landed && tick > rec.headTick) {
      rec.headTick = tick;
      if (u.resting.has(rec.id)) u.resting.add(rec);
    }
    return;
  }
  const s = localState(u, rec, tick);
  if (!s) return;
  u.write({ kind: 'worldline', row: { vesselId: rec.id, kind: 'conic', bodyId: rec.bodyId, fromTick: rec.headTick, toTick: tick, r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz }, samples: null } });
  u.setState(rec, tick, s.bodyId, false, s.r, s.v);
}

export interface Situation {
  cap: number;
  limitedBy: TimeLimit | null;
}

/**
 * WHO HOLDS A CLOCK TO A RATE (5.2, 26; review 1, finding 7; lead decision F7). On a private clock: its HOST's
 * vessel and nobody else's (a guest is there by jump, attach or proximity, "never able to hold anyone at a
 * rate"). On a shared clock: the vessels of its bound members who do not FOLLOW another member of it (a
 * follower accepts what the pilot it follows asks for: it does not hold that pilot down). On the live and the
 * cohort clocks the rate is fixed and everybody is bound. A vessel with no pilot aboard is judged by the rules
 * for unattended craft in `situation`.
 */
export function holdsRate(u: UniverseCore, clock: ClockRec, vesselId: string): boolean {
  const aboard = u.pilotsAboard(vesselId);
  if (aboard.length === 0 || clock.kind === 'live' || clock.kind === 'cohort') return true;
  if (clock.kind === 'private') return aboard.some((p) => p.principal === clock.host);
  return aboard.some((p) => {
    const follow = u.accountRec(p.accountId)?.follow ?? null;
    return clock.members.get(p.principal)?.bound === true && (follow === null || follow === p.accountId || ![...clock.members.values()].some((m) => m.accountId === follow));
  });
}

/** What the situation of ONE vessel allows by itself (the cap a pilot's own craft sets, whoever's clock it is on), and what limits it. */
export function ownSituation(u: UniverseCore, clock: ClockRec, rec: VesselRec, tick: number): Situation {
  const aboard = u.pilotsAboard(rec.id);
  return situation(u, { ...clock, kind: 'private', host: aboard[0]?.principal ?? null, behindRate: null, vessels: new Set([rec.id]) }, tick);
}

function ownCap(u: UniverseCore, clock: ClockRec, rec: VesselRec, tick: number): number {
  return ownSituation(u, clock, rec, tick).cap;
}

/**
 * True when a vessel that does not hold its clock's rate cannot simply be taken along at `rate` from `now`: its
 * own situation does not allow the rate, or, on rails, an event of its own coast lies inside the window the
 * clock is cleared over (a horizon, a sphere change, the end of what is computed, the altitude under which this
 * warp is not allowed, an encounter of its own). The clock's plan stops for the events of those who hold it;
 * anybody else leaves it before an event of theirs.
 */
function cannotFollow(u: UniverseCore, clock: ClockRec, rec: VesselRec, now: number, rate: number): boolean {
  if (ownCap(u, clock, rec, now) < rate) return true;
  if (rate <= u.rules.time.physicsWarpMax || rec.landed) return false;
  const until = now + screenWindowTicks(u, rate);
  const chain = u.chainOf(rec, until);
  const patch = chain ? chainPatchAt(chain, now) : null;
  if (!chain || !patch || chain.endTick < until || patch.toTick < until) return true;
  if (chain.horizonTick !== null && chain.horizonTick <= until) return true;
  const body = u.system.body(patch.bodyId);
  const level = WARP_LEVELS.indexOf(rate as (typeof WARP_LEVELS)[number]);
  const floor = level >= 0 ? warpAltitudeLimit(body.def, level) : null;
  if (floor !== null && Number.isFinite(floor)) {
    const down = nextRadiusCrossing(patch.orbit, body.radius + floor, -1, now / TPS);
    if (down !== null && down * TPS < until) return true;
  }
  const exempt = new Set<string>();
  for (const p of u.pilotsAboard(rec.id)) for (const x of partyOf(u, p.accountId)) exempt.add(x);
  const s = screenVessel(u, rec, clock, exempt, now, until, u.rules.time.encounterMargin);
  return s.hits.length > 0 || s.computedTo < until;
}

/**
 * 5.2, lead decision F7: THE VESSELS THAT DO NOT HOLD A CLOCK'S RATE AND CANNOT COME ALONG AT IT FORK, each onto
 * a private clock at the clock's old rate, clamped to what its own situation allows. Returns the lowest rate a
 * vessel that could not leave either (U11: in contact, or contact predicted within 30 s) allows, with its
 * limit: for those seconds the clock goes no faster (26: the griefing that remains and is stated).
 */
function shedUnable(u: UniverseCore, clock: ClockRec, now: number, rate: number): { rate: number; limitedBy: TimeLimit } | null {
  let stuck: { rate: number; limitedBy: TimeLimit } | null = null;
  for (const id of [...clock.vessels].sort()) {
    const rec = u.vessels.get(id);
    if (!rec || (rec.status !== 'attended' && rec.status !== 'cruising')) continue;
    if (holdsRate(u, clock, id) || !cannotFollow(u, clock, rec, now, rate)) continue;
    const own = ownCap(u, clock, rec, now);
    const forked = forkVessel(u, rec, now, Math.max(0, Math.min(clock.rate, own)), u.pilotsAboard(id)[0]?.principal ?? null);
    if (forked.ok) planClock(u, forked.clock, now);
    else if (!stuck || own < stuck.rate) stuck = { rate: own, limitedBy: limit('encounter', `${shipText(u, id)} cannot be left behind yet: ${forked.reason}`, [id]) };
  }
  return stuck;
}

/** What the vessels of a clock allow at `tick` (U6). */
function situation(u: UniverseCore, clock: ClockRec, tick: number): Situation {
  let cap = Infinity;
  let limitedBy: TimeLimit | null = null;
  const lower = (value: number, l: TimeLimit): void => {
    if (value < cap) {
      cap = value;
      limitedBy = l;
    }
  };
  // U18: an island that is behind runs at what its executor achieves.
  // (The island's own situation: the limit names no vessel - as `fallBehind`'s; request universe-directory-42.)
  if (clock.behindRate !== null) lower(clock.behindRate, limit('held', 'Behind: this island does not hold real time'));
  // After a restart a clock stands while a flight on it waits for its pilots (`sessions.holdForPilots`).
  for (const id of clock.vessels) {
    const islandId = u.vessels.get(id)?.islandId ?? null;
    if (islandId === null || !u.islands.get(islandId)?.heldFor.has('pilots')) continue;
    const until = u.armedFor(RESUME_WINDOW);
    lower(0, limit('held', until === null ? 'Waiting for the pilot' : `Waiting for the other pilots: ${Math.max(1, Math.ceil((until - u.up) / 1000))} s at most`));
    break;
  }
  // (By vessel id: of two vessels that allow the same rate the limit names the same one, whatever order they came in.)
  for (const id of [...clock.vessels].sort()) {
    const rec = u.vessels.get(id);
    if (!rec || rec.status === 'tombstone' || rec.status === 'passive') continue;
    const unattended = rec.status === 'unattended' || rec.status === 'reduced';
    // 5.2: a guest is "never able to hold anyone at a rate". The situation of a clock is that of the vessels whose
    // pilots hold its rate (`holdsRate`); a vessel that is merely carried is not read here, and forks when its own
    // situation does not allow the rate (`shedUnable`).
    if (!unattended && !holdsRate(u, clock, id)) continue;
    // What a private clock merely paces (debris, a run of somebody else's or of nobody's craft) never holds
    // its host: it is re-paced (5.1). The host's OWN commandable craft do bound the host's warp (lead
    // decision of 2026-11-30): a ship of theirs that flies unattended at full fidelity is not left behind
    // by a warp, and the limit names the craft and the reason.
    const ownShip = unattended && rec.crafts.some((c) => c.command && [...clock.members.values()].some((m) => m.accountId === c.ownerId));
    if (clock.kind === 'private' && unattended && !ownShip) continue;
    if (rec.integrated || rec.inContact || rec.softCapture) {
      const name = rec.crafts[0]?.name ?? id;
      const body = u.system.body(rec.bodyId).def.name;
      const text = unattended
        ? `Physics warp only: your ship ${name} is flying unattended about ${body} (under acceleration, in an atmosphere or in contact)`
        : 'Physics warp only: a vessel on this clock is under acceleration, in an atmosphere or in contact';
      lower(u.rules.time.physicsWarpMax, limit('physics', text, [id], unattended ? u.ownersOf(rec) : []));
    }
    if (unattended) continue;
    if (inLaunchRange(u, rec, tick)) lower(1, limit('launchRange', 'Inside the launch range', [id]));
    else if (!rec.landed) {
      const s = localState(u, rec, tick);
      if (s) {
        const body = u.system.body(s.bodyId);
        const altitude = Math.hypot(s.r.x, s.r.y, s.r.z) - body.radius;
        lower(warpFactor(maxWarpIndexForAltitude(body.def, altitude)), limit('altitude', 'Too low for a faster warp', [id]));
      }
    }
  }
  return { cap, limitedBy };
}

/**
 * The highest rate a pilot may request now, as a factor (the time strip's `maxRate`): what the situation of
 * its clock allows (U6), and on the live or a cohort clock, where a rate request forks, what its own vessel's
 * does. The largest warp level that is not above that cap.
 */
export function maxRateOf(u: UniverseCore, who: PrincipalId): number {
  // (A read: the tables themselves, not the accessors that mark a record for the next batch. Request universe-directory-31, item 2.)
  const pilot = u.pilots.get(who);
  const clock = pilot?.clockId ? u.clocks.get(pilot.clockId) : null;
  if (!pilot || !clock) return WARP_LEVELS[0];
  // (A pilot who does not hold the clock's rate, a guest, forks when it asks: what its own vessel allows.)
  const own = (clock.kind === 'private' || clock.kind === 'shared') && (pilot.vesselId === null || holdsRate(u, clock, pilot.vesselId));
  const judged: ClockRec = own ? clock : { ...clock, kind: 'private', host: who, behindRate: null, vessels: new Set(pilot.vesselId !== null ? [pilot.vesselId] : []) };
  const cap = situation(u, judged, u.tickOf(clock)).cap;
  let best: number = WARP_LEVELS[0];
  for (const l of WARP_LEVELS) if (l <= cap) best = l;
  return best;
}

/** The interval a warp at `rate` is screened over (U10), ticks: it grows with the rate, and is never shorter than the least window. */
export function screenWindowTicks(u: UniverseCore, rate: number): number {
  return Math.max(ticksOf(u.rules.time.screenWindowMin), Math.round(rate * u.rules.time.screenWindowPerRate * TPS));
}

/** The rate a clock's host or bound members ask for. */
function requested(clock: ClockRec): number {
  if (clock.kind === 'live' || clock.kind === 'cohort') return 1;
  if (clock.kind === 'shared') {
    let least = Infinity;
    for (const m of clock.members.values()) if (m.bound && m.requestedRate < least) least = m.requestedRate;
    return Number.isFinite(least) ? least : clock.requestedRate;
  }
  return clock.requestedRate;
}

/**
 * The clock is asked for no more than `rate` from here, by anybody on it: a faster rate that one of them took back does not come
 * again when he leaves, undocks or loses his link. The caller plans it.
 */
export function slowTo(u: UniverseCore, clock: ClockRec, rate: number): void {
  clock.requestedRate = Math.min(clock.requestedRate, rate);
  for (const m of clock.members.values()) {
    if (m.requestedRate <= rate) continue;
    m.requestedRate = rate;
    u.touchMembers(clock, m.principal);
  }
}

/** Somebody needs the clock to run: a pilot at the levers of a ship on it, or one who waits for a pad at that time. */
export function isFlown(u: UniverseCore, clock: ClockRec): boolean {
  for (const id of clock.members.keys()) {
    if (atLevers(u, id) && !u.pilots.get(id)!.holding) return true;
  }
  return u.queue.some((q) => q.clockId === clock.id);
}

/**
 * A private clock stands while its pilot is away or holds. With the first other who flies on it, and with her own return, it
 * goes on at 1x: nobody's time is stopped by another's absence. (One who waits at a meeting stands by her own word.) True: the
 * caller plans it.
 */
export function wake(u: UniverseCore, clock: ClockRec): boolean {
  if (clock.kind !== 'private' || clock.requestedRate > 0 || !isFlown(u, clock)) return false;
  const tick = u.tickOf(clock);
  if ([...clock.members.keys()].some((id) => u.meets.get(id)?.tick === tick)) return false;
  clock.requestedRate = 1;
  for (const m of clock.members.values()) m.requestedRate = 1;
  u.touchMembers(clock);
  return true;
}

/** The first approach of a pilot's coasting vessel to its selected target that will bring them inside the join distance. */
function targetApproach(u: UniverseCore, clock: ClockRec, fromTick: number, toTick: number): Approach | null {
  let first: Approach | null = null;
  for (const m of clock.members.values()) {
    const pilot = u.pilot(m.principal);
    const mover = u.vessels.get(m.vesselId);
    const target = pilot?.target ? u.vessel(pilot.target) : null;
    if (!mover || !target || mover === target || mover.landed || target.landed) continue;
    const a = u.chainOf(mover, toTick);
    const b = u.chainOf(target, toTick);
    if (!a || !b) continue;
    const hi = Math.min(toTick, a.endTick, b.endTick);
    const lo = Math.max(fromTick, target.headTick);
    if (hi <= lo) continue;
    const pa = chainPatchAt(a, lo);
    const pb = chainPatchAt(b, lo);
    if (!pa || !pb || pa.bodyId !== pb.bodyId) continue;
    const end = Math.min(hi, pa.toTick, pb.toTick);
    const joins = (speed: number): number => joinDistance(u, speed) + mover.radius + target.radius;
    // Wide enough for the join distance at any closing speed two coasting vessels of one body have. Of a row of passes the search tells
    // the first that is as near as it was asked for, and the closest. The first that joins may lie between the two: what is before the
    // one that was found is searched again, as near as its speed needs. (Two or three rounds find it. Beside a craft at rest every round
    // would find another a little earlier, by the rounding of a distance that does not change.)
    let here: Approach | null = null;
    for (let near = joins(16_000), until = end, round = 0; round < 5; round++) {
      const found: Approach[] = [];
      orbitApproaches(pa.orbit, pb.orbit, lo / TPS, until / TPS, near, found);
      const earlier = found.filter((f) => f.distance <= joins(f.relSpeed) && (!here || f.tick < here.tick)).sort((p, q) => p.tick - q.tick)[0];
      if (!earlier) break;
      here = earlier;
      near = joins(here.relSpeed);
      until = here.tick;
    }
    if (here && (!first || here.tick < first.tick)) first = here;
  }
  return first;
}

/** Tell everybody the clock changed, write it ahead and re-arm its timers. */
export function touchClock(u: UniverseCore, clock: ClockRec): void {
  u.effect({ kind: 'clock', clockId: clock.id });
  u.write({ kind: 'clock', clockId: clock.id, clock: { id: clock.id, kind: clock.kind, tick0: clock.tick0, anchorUpMs: clock.anchorUpMs, rate: clock.rate, untilTick: clock.untilTick } });
  rearmClock(u, clock);
}

/** Arm the timer of the clock's stop tick, and of the fates it paces. */
export function rearmClock(u: UniverseCore, clock: ClockRec): void {
  const key = `clock:${clock.id}`;
  u.disarm(key);
  if (clock.untilTick !== null && clock.rate > 0) {
    const at = upMsAtTick(clock, clock.untilTick);
    if (at !== null) u.arm(key, at, CLOCK_STOP, clock.id);
  }
  const change = `clockChange:${clock.id}`;
  u.disarm(change);
  if (clock.pending !== undefined) u.arm(change, clock.pending.upMs, CLOCK_CHANGE, clock.id);
  armFateTimer(u, clock);
  if (clock.kind === 'live') for (const cohort of [...u.clocks.values()].sort(byId)) if (cohort.kind === 'cohort') armFateTimer(u, cohort);
}

/**
 * THE UP-TIME OF A PENDING CHANGE OF RATE HAS COME (request universe-directory-49 B): the schedule is anchored again at the
 * change - `tick0` its tick, `anchorUpMs` its up-time, `rate` its rate, nothing pending - which is the schedule it already
 * read from there (`clockTickAt` of the pending change), now stated as one segment; the clock's word is told again. The
 * islands of the clock take the change by the `rate` input queued at its tick when it was decided (`planClock`).
 */
export function onClockChange(u: UniverseCore, clockId: string): void {
  const clock = u.clockOf(clockId);
  const p = clock?.pending;
  if (!clock || p === undefined) return;
  if (u.up < p.upMs) {
    rearmClock(u, clock);
    return;
  }
  reanchor(clock, p.upMs, p.tick, p.rate, clock.untilTick, clock.limitedBy);
  touchClock(u, clock);
}

/** The schedule has reached the tick the plan stopped at: act on what it was and plan again from there. */
export function onClockStop(u: UniverseCore, clockId: string): void {
  const clock = u.clockOf(clockId);
  if (!clock || clock.untilTick === null) return;
  if (scheduleTick(clock, u.up) < clock.untilTick) {
    rearmClock(u, clock);
    return;
  }
  const max = u.rules.time.physicsWarpMax;
  const drop = (rate: number): void => slowTo(u, clock, rate);
  switch (clock.untilWhy) {
    case 'encounter':
    case 'leadCap':
    case 'carryLimit':
      drop(1);
      break;
    case 'stopAt': {
      // A pilot who warped to a meeting waits there for the other (U8): the clock stands at the tick.
      const until = clock.untilTick;
      const waits = [...clock.members.keys()].some((m) => u.meets.get(m)?.tick === until);
      clock.stopAtTick = null;
      drop(waits ? 0 : 1);
      break;
    }
    case 'horizon':
    case 'chainEnd':
      drop(max);
      break;
    default:
      break;
  }
  const members = [...clock.members.keys()].sort();
  planClock(u, clock, clock.untilTick);
  // A pilot who warped to a meeting has arrived (U8): the two link when both are there.
  for (const who of members) if (u.meets.has(who)) checkMeet(u, who);
}

/**
 * Make the plan of a clock from `atTick` (default: where it stands). The live clock and the cohort clocks
 * have nothing to plan (rate 1, fixed).
 */
export function planClock(u: UniverseCore, clock: ClockRec, atTick?: number, lead = true): void {
  if (clock.kind === 'live' || clock.kind === 'cohort' || clock.planning) return;
  const t = u.rules.time;
  const now = atTick ?? u.tickOf(clock);
  // (Where the schedule stands at the decision: a plan made there may change the rate a lead ahead, `leads` below.)
  const stands = scheduleTick(clock, u.up);
  // A vessel on rails that has passed the lost distance ends its flight here (15.5).
  for (const id of [...clock.vessels].sort()) {
    const rec = u.vessels.get(id);
    if (!rec || rec.status !== 'cruising' || rec.landed) continue;
    const s = localState(u, rec, now);
    if (s && isLost(u, s.bodyId, s.r, s.v)) removeVessel(u, rec, 'lost', true);
  }
  if (!u.clocks.has(clock.id)) return;
  const asked = requested(clock);
  let rate = asked;
  let limitedBy: TimeLimit | null = null;
  const s = situation(u, clock, now);
  if (s.cap < rate) {
    rate = s.cap;
    limitedBy = s.limitedBy;
  }
  // Who does not hold the rate and cannot come along at it leaves first (5.2, F7). A fork plans this clock
  // again from inside (`moveVesselToClock`): that plan is this one, so it is not made twice.
  clock.planning = true;
  let stuck: { rate: number; limitedBy: TimeLimit } | null = null;
  try {
    stuck = shedUnable(u, clock, now, rate);
  } finally {
    clock.planning = false;
  }
  if (stuck && stuck.rate < rate) {
    rate = stuck.rate;
    limitedBy = stuck.limitedBy;
  }
  interface Stop {
    tick: number | null;
    why: ClockRec['untilWhy'];
    limit: TimeLimit | null;
  }
  let stop: Stop = { tick: null, why: null, limit: null };
  const stopAt = (tick: number, w: ClockRec['untilWhy'], l: TimeLimit | null): void => {
    if (stop.tick === null || tick < stop.tick) stop = { tick, why: w, limit: l };
  };
  clock.clearedTo = null;
  if (rate > 0) {
    if (clock.stopAtTick !== null) {
      if (clock.stopAtTick <= now) clock.stopAtTick = null;
      else stopAt(clock.stopAtTick, 'stopAt', null);
    }
    // U17: the lead cap, and the carry limit of 5.2, both anchored to the live clock. At 1x or below the
    // lead does not grow, so neither stops the clock; a clock that stands within a minute of one says so.
    const near = ticksOf(u.rules.time.limitNoticeLead);
    const cap = u.liveTick() + ticksOf(t.leadCap);
    if (rate > 1) {
      if (cap <= now) {
        rate = 1;
        limitedBy = limit('leadCap', 'The lead cap is reached');
      } else stopAt(cap, 'leadCap', limit('leadCap', 'The lead cap'));
    } else if (cap - now <= near && limitedBy === null) limitedBy = limit('leadCap', 'The lead cap is reached');
    const carry = carryLimit(u, clock);
    if (carry) {
      const l = limit('carryLimit', carryText(u, carry), carry.vesselIds, carry.accountIds);
      if (rate > 1) {
        if (carry.tick <= now) {
          rate = 1;
          limitedBy = l;
        } else stopAt(carry.tick, 'carryLimit', l);
      } else if (carry.tick - now <= near && limitedBy === null) limitedBy = l;
    }
    if (rate > t.physicsWarpMax) {
      // On rails: the events of every member's coast, the ladder, the encounters (U10), the target's approach.
      const general: Stop = { ...stop };
      // What forbids rails warp at this very tick, and the rate it leaves.
      let blocked: { limit: TimeLimit; rate: number } | null = null;
      for (const id of [...clock.vessels].sort()) {
        const rec = u.vessels.get(id);
        if (!rec || rec.landed || rec.status === 'passive' || rec.status === 'tombstone') continue;
        if (clock.kind === 'private' && (rec.status === 'unattended' || rec.status === 'reduced')) continue;
        const chain = u.chainOf(rec, now + 1);
        if (!chain) continue;
        const patch = chainPatchAt(chain, now) ?? chain.patches[0];
        if (!patch) continue;
        const lastPatch = patch === chain.patches[chain.patches.length - 1];
        if (chain.horizonTick !== null && lastPatch) {
          const l = limit('event', 'Atmosphere or ground ahead', [id]);
          if (chain.horizonTick <= now) blocked = { limit: l, rate: t.physicsWarpMax };
          else stopAt(chain.horizonTick, 'horizon', l);
        } else if (patch.endReason === 'soiEnter' || patch.endReason === 'soiExit') {
          // The clock clamps to the crossing; the first tick after it is in the next sphere.
          if (patch.toTick + 1 > now) stopAt(patch.toTick + 1, 'soi', limit('event', 'Sphere of influence change ahead', [id]));
        } else if (chain.terminal === null && lastPatch && chain.capped) {
          const l = limit('event', 'Not computed this far ahead', [id]);
          if (chain.endTick <= now) blocked = { limit: l, rate: t.physicsWarpMax };
          else stopAt(chain.endTick, 'chainEnd', l);
        }
        // The ladder: where the altitude falls under this level's limit, and where a higher asked level opens.
        const body = u.system.body(patch.bodyId);
        const level = WARP_LEVELS.indexOf(rate as (typeof WARP_LEVELS)[number]);
        const floor = level >= 0 ? warpAltitudeLimit(body.def, level) : null;
        if (floor !== null && Number.isFinite(floor)) {
          const down = nextRadiusCrossing(patch.orbit, body.radius + floor, -1, now / TPS);
          if (down !== null && down * TPS < patch.toTick) stopAt(Math.max(now + 1, Math.floor(down * TPS)), 'ladder', limit('altitude', 'Too low for this warp ahead', [id]));
        }
        if (rate < asked && s.limitedBy?.kind === 'altitude' && level >= 0 && level + 1 < WARP_LEVELS.length) {
          const next = warpAltitudeLimit(body.def, level + 1);
          if (next !== null && Number.isFinite(next)) {
            const upAt = nextRadiusCrossing(patch.orbit, body.radius + next, 1, now / TPS);
            if (upAt !== null && upAt * TPS < patch.toTick) stopAt(Math.max(now + 1, Math.ceil(upAt * TPS)), 'ladder', null);
          }
        }
      }
      if (!blocked) {
        // U10: screened in a window that grows with the rate; the clock is cleared to its end and no further.
        const windowTicks = screenWindowTicks(u, rate);
        const far = Math.min(stop.tick ?? now + windowTicks, now + windowTicks);
        const screened = screenClock(u, clock, now, far);
        const lead = ticksOf(t.encounterLeadTime);
        if (screened.first) {
          const l = limit('encounter', `Encounter with ${screened.first.id} ahead`, [screened.first.moverId, screened.first.id]);
          if (screened.first.tick - lead <= now) blocked = { limit: l, rate: 1 };
          else stopAt(screened.first.tick - lead, 'encounter', l);
        } else if (screened.computedTo < far) {
          const l = limit('event', 'Not computed this far ahead');
          if (screened.computedTo <= now) blocked = { limit: l, rate: t.physicsWarpMax };
          else stopAt(screened.computedTo, 'chainEnd', l);
        } else if (stop.tick === null || far < stop.tick) stopAt(far, 'cleared', null);
      }
      if (!blocked) {
        // U6: step down before the selected target's closest approach.
        const approach = targetApproach(u, clock, now, stop.tick ?? now);
        if (approach) {
          const l = limit('encounter', 'Closest approach to the target ahead');
          let least = Infinity;
          for (const step of t.targetApproachSteps) {
            if (step.maxRate >= rate) continue;
            const at = approach.tick - ticksOf(step.timeBefore);
            if (at > now) stopAt(at, 'approach', l);
            else if (step.maxRate <= t.physicsWarpMax) least = Math.min(least, step.maxRate);
            else {
              rate = step.maxRate;
              limitedBy = l;
            }
          }
          if (Number.isFinite(least)) blocked = { limit: l, rate: least };
        }
      }
      if (blocked) {
        // No rails warp from here: the stops of the rails plan do not apply, the general ones do.
        rate = Math.min(rate, blocked.rate);
        limitedBy = blocked.limit;
        stop = general;
        if (rate <= 1 && (stop.why === 'leadCap' || stop.why === 'carryLimit')) stop = { tick: clock.stopAtTick, why: clock.stopAtTick !== null ? 'stopAt' : null, limit: null };
      } else clock.clearedTo = stop.tick;
    }
  }
  cruise(u, clock, now, rate);
  // THE RATE CHANGE's LEAD (request universe-directory-49 B; the lead's answer to request lead-20): ON A DIRECTORY OF A
  // SHARED UNIVERSE A CHANGE OF RATE AT OR BELOW THE PHYSICS WARP TAKES EFFECT `time.rateChangeLead` AFTER IT IS DECIDED,
  // so that a client is told it - the clock's word and the `rate` input, queued and carried - before her session's clock
  // gets there. The schedule runs on at the rate in force, and the change is PENDING: its tick the old schedule's tick at
  // the decision's up-time + the lead, its up-time the instant the old schedule first reads that tick (one instant:
  // `clockTickAt(clock, pending.upMs) === pending.tick`; the new segment begins at the start of the tick), its rate the
  // plan's. AT ONCE, AS BEFORE: a universe that is not shared (a `LocalSession`'s); a change from or to a rate above the
  // physics warp (a stop up there already lands at `max(T, committed)`; above it no island runs); a clock that stands
  // (rate 0, or held at its `untilTick`); a plan made at another tick than where the schedule stands (a jump: the clock is
  // anchored elsewhere); U18's own pace (`lead` false: behind.ts). A plan that keeps the pending change's rate keeps the
  // pending change.
  const max = t.physicsWarpMax;
  const was = clock.pending;
  const inForce = clock.rate;
  const leads = lead && u.shared && rate !== inForce && now === stands && inForce > 0 && inForce <= max && rate <= max && (clock.untilTick === null || stands < clock.untilTick);
  // (The rate the schedule runs at from the decision: the one in force while a change is pending, else the plan's.)
  const runs = leads ? inForce : rate;
  reanchor(clock, u.up, now, runs, stop.tick, limitedBy ?? (rate < asked || stop.why === 'carryLimit' || stop.why === 'leadCap' || stop.why === 'encounter' ? stop.limit : null));
  if (leads) {
    if (was !== undefined && was.rate === rate) clock.pending = was;
    else {
      const old = { tick0: now, anchorUpMs: u.up, rate: inForce, untilTick: null };
      const tick = clockTickAt(old, u.up + t.rateChangeLead * 1000);
      clock.pending = { tick, upMs: clockUpMsAt(old, tick)!, rate };
    }
  }
  clock.untilWhy = stop.why;
  const pending = clock.pending;
  // (A DECISION WITH A LEAD CHANGES NOTHING WHERE IT IS DECIDED - its islands run at the rate in force already - so it gives
  // them no input there, and a plan that keeps the pending change does not give its input a second time: each would be one
  // more landing off the grid of the canonical cut, a journal row and a carried input for nothing (universe F23: with the
  // directory shared, canonical-cut.test.ts's 'RATE 1,000, THEN 50' landed twice off the grid for one change, its log
  // naming the decision's tick as well as the change's).)
  /** The rate the schedule this plan made has at `tick`, at or after the plan's: the pending change's from its tick, else the rate it runs at. */
  const rateThere = (tick: number): number => (pending !== undefined && pending.tick <= tick ? pending.rate : runs);
  for (const island of [...u.islands.values()].sort(byId)) {
    if (island.clockId !== clock.id) continue;
    const from = Math.max(island.tick, now);
    if (!leads) islandInput(u, island, { ...stamp(island, from), kind: 'rate', rate: runs });
    // Every `rate` input the planner queued in the island that is still ahead is made to state THIS plan's schedule at its
    // stamp (`IslandRec.rateAt`). A withdrawn change's input is superseded, not removed: an island has no input that takes
    // a queued one back, and a replica holds the first already. Every later plan that changes the rate there restates it
    // again, and so does an island that comes onto another clock (`reclockIsland`). Above the physics warp nothing needs
    // it: `cruise` has dissolved the clock's attended islands with their queues.
    const kept = (island.rateAt ?? []).filter(([t]) => t > from);
    for (const entry of kept) {
      const want = rateThere(entry[0]);
      if (entry[1] === want) continue;
      islandInput(u, island, { ...stamp(island, entry[0]), kind: 'rate', rate: want });
      entry[1] = want;
    }
    if (pending !== undefined && pending.tick > from && !kept.some(([t]) => t === pending.tick)) {
      islandInput(u, island, { ...stamp(island, pending.tick), kind: 'rate', rate: pending.rate });
      kept.push([pending.tick, pending.rate]);
    }
    // (None left: the key is deleted, not set to undefined, so that a restored record keeps its members in the same order.)
    if (kept.length > 0) island.rateAt = kept.sort((a, b) => a[0] - b[0]);
    else delete island.rateAt;
  }
  touchClock(u, clock);
  if (rate > t.physicsWarpMax) repaceFrom(u, clock);
  // (This plan was made with what the clock carries now: nothing of it is left to look at, 5.2.)
  u.carryLooks.delete(clock.id);
}

/**
 * 5.2, THE CARRY LIMIT HOLDS WHATEVER CHANGES WHAT A CLOCK CARRIES. The limit is a minimum over the craft aboard
 * the vessels on the clock and the copies its islands have reserved, less the craft of owners who accepted the
 * request in force: a plan made before a claim, a commit, a seat, a birth, a fate that the clock comes to pace,
 * or made while an owner had accepted who no longer has, bounds the clock by the limit of the set of BEFORE. A
 * clock that ran faster than real time ran on, at its rate, with the craft of an owner who never agreed, until
 * something else planned it again (review 1, finding 20 (a): the first lane's seed 549, a clock at 4x 11.8 days
 * past the limit of a ship its island had claimed).
 *
 * EVERY CLOCK WHOSE CARRIED SET CHANGED (`UniverseCore.carryLooks`: the records say so themselves) IS LOOKED AT
 * BEFORE THE CALL OR THE TIMER THAT CHANGED IT RETURNS, in id order: its limit is derived anew, and it is PLANNED
 * AGAIN, from where it stands, when
 *   - it runs faster than real time and the limit is earlier than the tick its plan stops at (the limit shrank
 *     under the plan: the new plan stops at the limit, or is at 1x when the clock stands past it, and says so:
 *     `limitedBy` of kind `carryLimit`, told to its sessions with the clock);
 *   - the limit is what stops or holds its plan (`untilWhy`, `limitedBy`): the limit moved or is gone (an owner
 *     accepted, lapsed or left, a craft undocked, a copy was released), and the plan says what holds it now;
 *   - it runs at real time or below, within `time.limitNoticeLead` of a limit its plan does not name yet.
 * A plan that the limit, as it is now, still bounds is left as it is: nothing is written or told. The live clock
 * and the cohorts have no plan (rate 1, fixed: their lead does not grow).
 */
export function settleCarry(u: UniverseCore): void {
  // (A plan that is made again may shed a vessel onto a clock of its own, which is then looked at too. Each
  // clock is looked at once per round and a plan clears its own mark: the rounds end when no plan moved a vessel.)
  while (u.carryLooks.size > 0) {
    const ids = [...u.carryLooks].sort();
    u.carryLooks.clear();
    for (const id of ids) {
      const clock = u.clocks.get(id);
      if (!clock || clock.kind === 'live' || clock.kind === 'cohort' || clock.planning) continue;
      const carry = carryLimit(u, clock);
      const names = clock.untilWhy === 'carryLimit' || clock.limitedBy?.kind === 'carryLimit';
      const under = carry !== null && (clock.rate > 1 ? clock.untilTick === null || carry.tick < clock.untilTick : clock.rate > 0 && !names && clock.limitedBy === null && carry.tick - u.tickOf(clock) <= ticksOf(u.rules.time.limitNoticeLead));
      if (under || names) planClock(u, clock);
    }
  }
}

/**
 * Above the physics warp the clock's attended vessels are held by the directory (cruising); at or below it
 * each is in an island before a control input is accepted (6.1, U7).
 */
function cruise(u: UniverseCore, clock: ClockRec, tick: number, rate: number): void {
  const above = rate > u.rules.time.physicsWarpMax;
  for (const id of [...clock.vessels].sort()) {
    const rec = u.vessels.get(id);
    if (!rec || rec.status === 'tombstone' || rec.status === 'passive') continue;
    if (above && rec.status === 'attended' && rec.islandId !== null) {
      const island = u.islandRec(rec.islandId);
      settle(u, rec, tick);
      rec.status = 'cruising';
      if (island) {
        island.vessels.delete(rec.id);
        handOver(u, rec, null, tick);
        if (island.vessels.size === 0) dissolveIsland(u, island);
      } else handOver(u, rec, null, tick);
      u.writeRow(rec);
    } else if (!above && rec.status === 'cruising') {
      settle(u, rec, tick);
      rec.status = 'attended';
      // It arrives beside whatever is there: its presence at this tick is committed now (U5).
      rec.committedUpMs = u.up;
      openIsland(u, clock, [rec.id], tick, 'materialise');
      u.writeRow(rec);
    }
  }
}

/** The cohort clock `k` buckets ahead of the live clock (5.2: rate 1, fixed, at a lead of `k x cohortBucket`). Bucket 0 is the live clock. */
export function cohortClock(u: UniverseCore, k: number): ClockRec {
  if (k <= 0) return u.live;
  const id = `cohort:${k}`;
  let c = u.clockOf(id);
  if (!c) {
    const lead = k * ticksOf(u.rules.time.cohortBucket);
    c = newClock(id, 'cohort', u.live.tick0 + lead, u.live.anchorUpMs, u.live.rate, null);
    c.leadTicks = lead;
    u.clocks.set(id, c);
    rearmClock(u, c);
  }
  return c;
}

/** A new private clock for `host` at `tick`. */
export function newPrivateClock(u: UniverseCore, host: PrincipalId | null, tick: number, rate: number): ClockRec {
  const clock = newClock(`c${u.nextNumber()}`, 'private', tick, u.up, rate, host);
  u.clocks.set(clock.id, clock);
  return clock;
}

/** A clock nobody is a member of and nothing is on or paced by is dropped. The live clock and cohort clocks stay. */
export function dropClockIfEmpty(u: UniverseCore, clock: ClockRec): boolean {
  if (clock.kind === 'live' || clock.members.size > 0 || clock.vessels.size > 0) return false;
  if ((u.fateWatch.get(clock.id)?.size ?? 0) > 0) repaceFrom(u, clock, true);
  if (clock.kind === 'cohort') return false;
  u.clocks.delete(clock.id);
  u.disarm(`clock:${clock.id}`);
  u.disarm(`fate:${clock.id}`);
  u.fateWatch.delete(clock.id);
  u.write({ kind: 'clock', clockId: clock.id, clock: null });
  // A launch that waited for a pad at that time has nobody to join.
  for (const entry of u.queue.filter((q) => q.clockId === clock.id)) dropQueued(u, entry, 'Nobody is at that time any more');
  return true;
}

/**
 * Bound or guest (5.1): a member is bound when linked with another member, aboard one vessel with another
 * pilot, or on the live or a cohort clock. A private clock with two bound members is a shared clock; a
 * shared clock with fewer is private again, hosted by the member who is left.
 */
export function rebind(u: UniverseCore, clock: ClockRec): void {
  if (clock.kind === 'live' || clock.kind === 'cohort') {
    // (Only a member that changes is written ahead: this clock holds a crowd.)
    for (const m of clock.members.values()) {
      if (m.bound) continue;
      m.bound = true;
      u.touchMembers(clock, m.principal);
    }
    return;
  }
  // (Who is a guest imposes no carry limit: the binding decides it.)
  u.carryLooks.add(clock.id);
  const members = [...clock.members.values()];
  const ran = requested(clock);
  let bound = 0;
  for (const m of members) {
    m.bound = members.some((o) => o !== m && (o.vesselId === m.vesselId || linked(u, m.accountId, o.accountId)));
    if (m.bound) bound++;
  }
  if (bound >= 2) {
    if (clock.kind !== 'shared') {
      clock.kind = 'shared';
      slowTo(u, clock, Math.min(clock.requestedRate, ...members.filter((m) => m.bound).map((m) => m.requestedRate)));
    }
  } else {
    // (It goes on as it ran: the rate last agreed on may be one that a member took back.)
    if (clock.kind === 'shared') clock.requestedRate = ran;
    clock.kind = 'private';
    for (const m of members) m.bound = false;
    if (clock.host === null || !clock.members.has(clock.host)) clock.host = members.map((m) => m.principal).sort()[0] ?? null;
  }
}

/** A question is taken off the clock unanswered: those who had it on a card have it no more. */
export function withdraw(u: UniverseCore, clock: ClockRec, p: ProposalRec, asked: readonly PrincipalId[]): void {
  clock.proposals = clock.proposals.filter((x) => x !== p);
  u.disarm(`proposal:${p.id}`);
  u.touch('clock', clock.id);
  for (const who of [...asked].sort()) u.effect({ kind: 'prompt', accountId: who, proposalId: p.id, clockId: clock.id });
}

/**
 * WHO SITS WITH WHOM CHANGED (a dock, an undock, a piece that broke off with its pilot, one of two who left): the members of their
 * clocks are bound and free as they sit now, at once, and a question that was put to the company of before is withdrawn.
 */
export function companyChanged(u: UniverseCore, pilots: readonly PilotRec[]): void {
  for (const id of new Set(pilots.map((p) => p.clockId))) {
    const clock = id !== null ? u.clockOf(id) : null;
    if (!clock) continue;
    const everybodys = clock.kind === 'live' || clock.kind === 'cohort';
    rebind(u, clock);
    const theirs = pilots.map((p) => p.principal);
    for (const p of clock.proposals.filter((x) => (x.ofVesselId === null ? x.forVesselId === null : theirs.includes(x.from) || pilots.some((q) => q.vesselId === x.ofVesselId)))) withdraw(u, clock, p, everybodys ? theirs : [...clock.members.keys()]);
    if (everybodys) continue;
    planClock(u, clock);
    u.effect({ kind: 'clock', clockId: clock.id });
  }
}

/**
 * Take a vessel, with every pilot aboard it, off its clock and its island and put it on `toClock` at `tick`
 * in an island of its own. Members keep what they asked for; `bound` is settled by `rebind`.
 */
export function moveVesselToClock(u: UniverseCore, rec: VesselRec, toClock: ClockRec, tick: number, accepted: boolean): void {
  const from = rec.clockId !== null ? u.clockOf(rec.clockId) : null;
  const aboard = u.pilotsAboard(rec.id);
  if (rec.status !== 'cruising') settle(u, rec, Math.max(tick, rec.headTick));
  if (rec.islandId !== null) {
    const island = u.islandRec(rec.islandId);
    if (island) {
      island.vessels.delete(rec.id);
      for (const key of [...island.clearing.keys()]) {
        const pair = island.clearing.get(key)!;
        if (pair.a === rec.id || pair.b === rec.id) island.clearing.delete(key);
      }
      islandInput(u, island, { ...stamp(island), kind: 'remove', vesselId: rec.id, reason: 'left' });
      if (island.vessels.size === 0) dissolveIsland(u, island);
    }
    rec.islandId = null;
  }
  if (from) {
    from.vessels.delete(rec.id);
    for (const p of aboard) from.members.delete(p.principal);
  }
  rec.clockId = toClock.id;
  toClock.vessels.add(rec.id);
  for (const p of aboard) {
    const member: MemberRec = { principal: p.principal, accountId: p.accountId, vesselId: rec.id, bound: false, requestedRate: toClock.rate > 0 ? toClock.requestedRate : 1, accepted };
    toClock.members.set(p.principal, member);
    p.clockId = toClock.id;
    u.effect({ kind: 'seat', accountId: p.principal, vesselId: rec.id, clockId: toClock.id });
  }
  rebind(u, toClock);
  wake(u, toClock);
  if (toClock.rate <= u.rules.time.physicsWarpMax) {
    rec.status = aboard.length > 0 ? 'attended' : rec.status === 'cruising' ? 'unattended' : rec.status;
    openIsland(u, toClock, [rec.id], Math.max(tick, rec.headTick), 'seat');
  } else {
    rec.status = 'cruising';
    handOver(u, rec, null, tick);
  }
  u.writeRow(rec);
  if (from) {
    rebind(u, from);
    if (!dropClockIfEmpty(u, from)) {
      if (from.kind !== 'live' && from.kind !== 'cohort') planClock(u, from);
      else u.effect({ kind: 'clock', clockId: from.id });
    }
  }
}

/**
 * U11, leaving a clock: the vessel forks onto a private clock at the same tick, at `rate`, and is from
 * then on an echo to those who stayed. The departure is not delayed; the others see a notice for
 * `departureNoticeTime`. Refused only by `mayLeave`.
 */
export function forkVessel(u: UniverseCore, rec: VesselRec, tick: number, rate: number, host: PrincipalId | null): { ok: true; clock: ClockRec } | { ok: false; reason: string } {
  const leave = mayLeave(u, rec, tick);
  if (!leave.ok) return leave;
  const from = rec.clockId !== null ? u.clockOf(rec.clockId) : null;
  const stayed = new Set<AccountId>();
  if (from) {
    // A NOTICE GOES TO THOSE IT CONCERNS (review 3, finding 10; request -55, F10; U11: "the other pilots in the island"): the
    // pilots of the island she leaves, and those linked with her - never every member of the clock (one key of 300 pilots
    // on the live clock, thousands of km apart, told 299).
    const island = rec.islandId !== null ? u.islands.get(rec.islandId) : undefined;
    const near = new Set(island ? islandPilots(u, island).map((p) => p.principal) : []);
    const aboard = new Set(u.pilotsAboard(rec.id).map((p) => p.accountId));
    for (const m of from.members.values()) {
      if (m.vesselId === rec.id || aboard.has(m.accountId)) continue;
      if (near.has(m.principal) || [...aboard].some((a) => linked(u, a, m.accountId))) stayed.add(m.accountId);
    }
  }
  // (BEHIND IS KEPT BY A FORK OFF A CLOCK THAT IS BEHIND - review 3, finding 6 (a); request -55, F6 (a): THE REJOIN KEY FOLLOWS
  // EVERY PILOT. A guest who asked a rate on the clock her island fell onto forked onto a clock that was not `behind` and had
  // no `behindOf`: her REJOIN key was gone.)
  const behindOf = from && from.behind && from.behindOf !== null ? from.behindOf : null;
  const clock = newPrivateClock(u, host, tick, rate);
  if (behindOf !== null) {
    clock.behind = true;
    clock.behindOf = behindOf;
  }
  clock.requestedRate = rate;
  if (host !== null) clock.acceptedBy.add(host);
  moveVesselToClock(u, rec, clock, tick, true);
  if (stayed.size > 0) u.effect({ kind: 'notice', accountIds: [...stayed].sort(), notice: 'departure', text: `${shipText(u, rec.id)} is at another time now`, vesselIds: [rec.id], untilUpMs: u.up + u.rules.time.departureNoticeTime * 1000 });
  return { ok: true, clock };
}
