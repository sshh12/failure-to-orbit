/**
 * Deterministic terrain loading of an island and of its host.
 *
 * Terrain is requested only at step boundaries and only from physical triggers:
 *  - slot 'body:<island>': the island's BODY (its resident pyramid, what the stable surface is made of) while a
 *    member is within reach of the ground of an away body (./island.ts, THE GROUND), and 'far:<set>:<body>' for
 *    the objects of the clock outside an island (./far.ts);
 *  - slot 'pad' / 'vessel:<vessel>': the scenario's start state (requested by the world at creation);
 *  - slot 'impact:<vessel>': a disc of IMPACT_DISC_RADIUS at the predicted impact point of the active vessel as
 *    soon as its current trajectory has an `impact` marker, refreshed when the point moves by more than
 *    IMPACT_REFRESH_DISTANCE;
 *  - slot 'vessel:<id>': the ground a vessel flies over (`follow`) while it is in the terrain regime - below the
 *    regime's radar altitude, or below SLOW_ALTITUDE with a ground speed under SLOW_GROUND_SPEED - or will be within
 *    GROUND_LEAD seconds. Never a disc swept along under an orbital pass.
 *
 * ASK EARLY, KEEP THE OLD, WAIT LATE. `follow` asks for a disc that reaches from the vessel to where it will be in
 * GROUND_LEAD seconds, and asks for the next one while it still flies over the last: by time to the edge, not by distance
 * flown. The disc that is in stays pinned under a second name of the slot until its successor is in, so a slow read
 * leaves the vessel on ground it has. A disc that does not fit the authority's memory is asked for again as small as a disc
 * may be. The coarser levels of the track a minute ahead are fetched as well, once the disc itself is in: a tile set is
 * read from the coarse to the fine, and what is left to read when the vessel comes near is the finest levels alone.
 * Nobody waits for that, and it is never final ground. Who has to wait is the owner's to decide, by `isFinalAt`.
 *
 * LANDING GROUND IS BOOKED BY BYTES (`book`): the authority promises the slot the memory of the largest disc `follow` asks
 * for, with the last one beside it, before the vessel comes down and until it has landed: a descent that was given its
 * booking is not refused its ground half-way.
 *
 * Every request is a `loadBody` or a `loadDisc` of the terrain authority; `pending()` is non-null while any of
 * them is in flight. A request is never in within the call that makes it (the authority answers through a
 * promise, for a body it has in memory too): whoever waits for a slot waits at the same points over an
 * authority that has the data resident as over one that reads it.
 *
 * A REQUEST THE AUTHORITY REFUSES FOR ITS BYTE BUDGET IS NO ERROR, AND NOBODY WAITS ON IT (review 2 of
 * solar-system-sim, N1). The slot is 'refused', `refusal()` and `refusals()` give the authority's own answer, and
 * `pending()` SETTLES AT THE REFUSAL as at every other answer: it is the promise of the requests in flight and of
 * nothing else, and null while a refusal stands. (It used to stay open until the refused request was in, which
 * only somebody else's release could bring about: whoever awaited it waited for ever.) Where the simulation
 * needs the slot (`blocking`: a body a member needs, the disc under a member) its owner holds and says why
 * (`Island.terrainHeld` and `terrainRefusal`, the far set's): a caller that awaits asks for the refusal after
 * every `pending()`, before it awaits and before it takes a null to mean that it can move.
 *
 * WHEN A REFUSED REQUEST IS ASKED AGAIN. The authority tells nobody that memory came free, so a refused request
 * is asked again by the calls of its own side and by nothing else (a count of calls, never a clock):
 *  1. when this policy lets go of a slot (`drop`): memory came free here, and every refused slot is asked at once;
 *  2. at a LOOK of the slot's owner at which a body the refusal named as held is no longer loaded: somebody else
 *     let go of it, and the owner's NEXT call asks. A look is `retry(slot)`: an island looks once in each of its
 *     `terrainPending()`, `terrainHeld()`, `step()` and `advanceTo()`, a far set once in each `terrainHeld()`; so
 *     every `terrainPending()`, `held`, `step()`, rails advance and frame of a session is a look at what holds it;
 *  3. at every `RETRY_EVERY`-th look otherwise (room that came free without a body being released: a disc, a
 *     collision memo, tiles nobody pins);
 *  4. at once when the owner says so (`retry(slot, true)`).
 * A request that is being asked again is in flight like any other: `pending()` is its promise, and it is not
 * listed as a refusal until it is answered.
 *
 * A READ THAT FAILS IS NOT IN YET. The slot is 'failed' and is asked again by the looks of its owner, each time after
 * twice as many as the last (to `RETRY_MOST`), for as long as somebody needs it: who needs the ground holds, a hint holds
 * nobody, and nothing throws. `pending()` rejects with the failure, for a caller that has no looks to make.
 *
 * What a slot held is given back to the authority when the slot is dropped (`drop`: a vessel gone, an impact
 * marker gone, an island that left its body): a lazily served body no slot holds any more is released there.
 *
 * THE SLOTS OF A POLICY ARE ITS OWN (review 2 of solar-system-sim, N3). The authority knows a slot by its name
 * alone, and releases a body with the last name that holds it. Every policy therefore takes its slots under a
 * NAME OF ITS OWN, put before the slot as its owner calls it: 'body:local' of the policy 'policy-7' is
 * 'policy-7/body:local' at the authority (`providerSlot`). The name is a number this module counts, one for every
 * policy made, so no two policies can hold, replace or release each other's slots whatever their islands, their
 * far sets and their vessels are called: two sessions of one scenario over one authority both have an island
 * 'local' and a vessel of the same id. Inside ONE policy the names are its owners' to keep apart (an island by
 * its id, a far set by its `id`, a vessel by its id); everything on this side of the policy (`hold`, `track`,
 * `stateOf`, `drop`, `refusals`) names a slot as its owner does.
 *
 * A disc counts as final only once its request is in. `isFinalAt` answers "does a contact probe or a
 * low-altitude radar query at this point use final data" without touching the provider for points inside a
 * resolved disc, and asks `residency()` otherwise.
 */
import { terrainRefusalText, type TerrainLoadResult, type TerrainProvider, type TerrainRefusal } from '@/core/contracts/terrain';
import { v3, type Vec3 } from '@/core/math/vec3';

export const IMPACT_DISC_RADIUS = 3000;
export const IMPACT_REFRESH_DISTANCE = 500;
/**
 * How long a predicted impact point must stay inside the disc that is asked for around it, s: a marker that
 * moves over the ground faster than IMPACT_DISC_RADIUS / IMPACT_HINT_DWELL (under thrust the point where the
 * craft would come down runs ahead of it at kilometres a second) is not followed (`PilotSeat.hintImpact`): a
 * disc asked for there is left behind before its tiles are in, and each request costs the authority about
 * half a millisecond inside the step (tools/sim/stepCost.ts --parts: 1,342 of them in a lunar ascent).
 */
export const IMPACT_HINT_DWELL = 10;
export const VESSEL_DISC_RADIUS = 1500;
/** The largest disc asked for under a fast vessel, m (its tiles grow with the square). */
const FOLLOW_MAX_RADIUS = 3000;
/** How far ahead of a vessel its ground is asked for, s: a read that takes less holds nobody. */
export const GROUND_LEAD = 8;
/** What a followed disc reaches beyond the vessel and its lead when it is asked for, m: it is asked again after that much flight. */
const FOLLOW_SLACK = 1000;
/** What is booked for a descent, m: the largest disc and, one slack behind it, the disc it follows lie in one of this radius. */
const BOOKED_RADIUS = FOLLOW_MAX_RADIUS + FOLLOW_SLACK / 2;
/** The coarse levels of the track are fetched this far ahead, s, up to this radius, m, in samples no finer than this, m. */
const TRACK_LEAD = 60;
const TRACK_MAX_RADIUS = 30000;
const TRACK_SPACING = 20;
export const LOW_RADAR_ALTITUDE = 2000;
export const SLOW_ALTITUDE = 50000;
export const SLOW_GROUND_SPEED = 200;
/** Radar altitude below which warp is clamped to 1x while final data is missing, m. */
export const WARP_CLAMP_RADAR_ALTITUDE = 300;
/** Margin by which a point must lie inside a resolved disc to be known final without asking, m. */
const DISC_MARGIN = 20;
/** The furthest around a vessel that its next step may ask to have ground, m: what the largest disc holds with its slack. (The time to list a disc grows with the square of its radius, and no report leaves the thread meanwhile.) */
export const FOLLOW_MAX_REACH = FOLLOW_MAX_RADIUS - FOLLOW_SLACK - DISC_MARGIN;
/**
 * A refused request is asked again at every this-many-th look of its owner when nothing else says that memory
 * came free (the module comment, rule 3; a count of the owner's calls, no clock).
 */
export const RETRY_EVERY = 120;
/** The most looks between two askings of a request whose read failed. */
const RETRY_MOST = 8 * RETRY_EVERY;

/** The authority's answer to a load that does not fit its byte budget: the contract's type (src/core/contracts/terrain.ts), under the name this module's callers import. */
export type { TerrainRefusal };

/** 'loading': asked, not answered; 'in': held; 'refused': over the budget; 'failed': it could not be read (both asked again by the module comment's rules). */
export type TerrainHoldState = 'loading' | 'in' | 'refused' | 'failed';

interface Disc {
  bodyRadius: number;
  dir: Vec3;
  radius: number;
}

/** A disc that is in, under the provider name it is pinned by. */
interface KeptDisc extends Disc {
  bodyId: string;
  mark: Mark;
}

/** What stands before a slot at the authority: its request ('' or '+', by turns: the disc before it keeps the other), the coarse track ahead, the body a booking holds. */
type Mark = '' | '+' | '~' | '=';
const MARKS: readonly Mark[] = ['', '+', '~', '='];

/** The memory promised to a slot. */
interface Booking {
  bodyId: string;
  state: 'loading' | 'in' | 'refused';
  /** Asked for by name (an executor before its burn), not because the path comes down: it stands until it is taken back. */
  asked: boolean;
  /** The vessel has been seen in flight since: the next time it rests on the ground is the landing this was for. */
  flew: boolean;
  polls: number;
  refusal: TerrainRefusal | null;
}

interface Hold {
  bodyId: string;
  /** The disc the slot pins, or null: the body alone. */
  disc: Disc | null;
  /** A followed disc that was asked for as small as it may be, because a larger one was refused. */
  small: boolean;
  mark: Mark;
  state: TerrainHoldState;
  /** The simulation needs this slot: while it is refused its owner holds, and `refusal()` is its refusal (false: a hint's). */
  blocking: boolean;
  /** Request serial: an answer only counts for the request that is still current for the slot. */
  serial: number;
  /** The authority's last refusal of this request; null once it is in (and before any). */
  refusal: TerrainRefusal | null;
  /** Looks of the owner (`retry`) since the request was last asked, and how many make it ask again. */
  polls: number;
  every: number;
}

/** A refusal in a sentence a session can show: the contract's `terrainRefusalText`, one statement of it for a session and for a headless runner outside src/sim. */
export const refusalText = terrainRefusalText;

const loads = (h: Hold): number => (h.state === 'loading' ? 1 : 0);

/** Every point within `reach` metres of `dir` lies inside the disc. (The chord for the arc: a millimetre at these radii.) */
function covers(d: Disc, dir: Vec3, reach: number): boolean {
  const room = d.radius - DISC_MARGIN - reach;
  if (!(room >= 0)) return false;
  const x = d.dir.x - dir.x;
  const y = d.dir.y - dir.y;
  const z = d.dir.z - dir.z;
  return (x * x + y * y + z * z) * d.bodyRadius * d.bodyRadius <= room * room;
}

/** Policies made so far: each takes the next number for its name, so that no two have the same (the module comment, THE SLOTS OF A POLICY). Not simulation state: nothing a step or a hash reads names a slot. */
let policiesMade = 0;

export class TerrainPolicy {
  /** The policy's own name, unique among the policies of this module: what stands before each of its slots at the authority. */
  readonly name: string = `policy-${++policiesMade}`;
  private readonly slots = new Map<string, Hold>();
  /** By slot: the disc that is in while its successor is read, the coarse track ahead, and the booking. */
  private readonly kept = new Map<string, KeptDisc>();
  private readonly tracks = new Map<string, { bodyId: string; disc: Disc }>();
  private readonly bookings = new Map<string, Booking>();
  /** Requests in flight, and the promise that settles when none is. */
  private loading = 0;
  private waiter: Promise<void> | null = null;
  private release: (() => void) | null = null;
  private fail: ((e: unknown) => void) | null = null;
  private serial = 0;
  /** Two owners of this policy call a slot the same, which no asking again mends: thrown at the next step. */
  private misused: Error | null = null;
  /** The first failure among the requests the promise of `pending` waits for. */
  private failure: unknown = null;
  /** Number of disc requests issued (diagnostics, tests). */
  requests = 0;
  /** Number of answers in which the authority refused a request for its budget (diagnostics, tests). */
  refused = 0;
  /** Number of reads that failed. */
  failures = 0;

  constructor(private readonly terrain: TerrainProvider) {}

  /** The name under which the authority knows `slot` of this policy (its holders, its refusals and its diagnostics list it so): the policy's name, then the slot as its owner calls it. */
  providerSlot(slot: string, mark: Mark = ''): string {
    return `${this.name}${mark}/${slot}`;
  }

  /** The other way: a name of the authority's (one of its holders) as the slot its owner calls it, when it is one of this policy's; else null. */
  ownSlot(providerSlot: string): string | null {
    for (const mark of MARKS) {
      const prefix = `${this.name}${mark}/`;
      if (providerSlot.startsWith(prefix)) return providerSlot.slice(prefix.length);
    }
    return null;
  }

  /** A host and an island ask before they advance. */
  throwIfBroken(): void {
    if (this.misused !== null) throw this.misused;
  }

  /**
   * Null when no request is in flight; else a promise that settles when every request so far is ANSWERED: in,
   * refused or failed (it rejects with the first failure). A refusal settles it like any other answer and
   * leaves nothing pending: what the simulation then holds for is `refusal()`, which a caller asks after every
   * call of this.
   */
  pending(): Promise<void> | null {
    return this.loading > 0 ? this.waiter : null;
  }

  /** The count of requests in flight follows a change of one (`delta`: +1 asked, -1 answered or forgotten). */
  private load(delta: number): void {
    if (delta === 0) return;
    if (delta > 0 && this.loading === 0) {
      this.waiter = new Promise<void>((resolve, reject) => {
        this.release = resolve;
        this.fail = reject;
      });
      // (Nobody has to wait for it.)
      this.waiter.catch(() => undefined);
    }
    this.loading += delta;
    if (this.loading === 0) {
      const release = this.release;
      const fail = this.fail;
      const failure = this.failure;
      this.release = null;
      this.fail = null;
      this.failure = null;
      if (failure !== null) fail?.(failure);
      else release?.();
    }
  }

  private set(h: Hold, state: TerrainHoldState, refusal: TerrainRefusal | null): void {
    const l = loads(h);
    h.state = state;
    h.refusal = refusal;
    this.load(loads(h) - l);
  }

  /** Ask the authority for what `h` describes; its answer settles the slot while `h` is still the slot's request. */
  private issue(slot: string, h: Hold): Promise<TerrainLoadResult> {
    const serial = ++this.serial;
    h.serial = serial;
    h.polls = 0;
    this.set(h, 'loading', h.refusal);
    const named = this.providerSlot(slot, h.mark);
    const p = h.disc ? this.terrain.loadDisc(h.bodyId, h.disc.dir, h.disc.radius, named) : this.terrain.loadBody(h.bodyId, named);
    p.then(
      (r) => {
        if (this.slots.get(slot) !== h || h.serial !== serial) return;
        h.every = RETRY_EVERY;
        if (r.ok) {
          this.letGoOfOld(slot);
          this.set(h, 'in', null);
        }
        else if (r.reason === 'overBudget') {
          this.refused++;
          this.set(h, 'refused', r);
        } else this.broke(h, (this.misused ??= new Error(`terrain: slot "${named}" was released under its own request for "${h.bodyId}" (two owners of this policy call a slot "${slot}", or somebody released it at the authority by its name)`)));
      },
      (e: unknown) => {
        if (this.slots.get(slot) === h && h.serial === serial) this.broke(h, e ?? new Error('terrain request failed'));
      },
    );
    return p;
  }

  private broke(h: Hold, e: unknown): void {
    this.failures++;
    this.failure ??= e;
    h.every = Math.min(RETRY_MOST, h.every * 2);
    this.set(h, 'failed', null);
  }

  /** The disc that was kept until its successor is in, given back. */
  private letGoOfOld(slot: string): void {
    const old = this.kept.get(slot);
    if (!old) return;
    this.kept.delete(slot);
    this.terrain.release(this.providerSlot(slot, old.mark));
  }

  private put(slot: string, bodyId: string, disc: Hold['disc'], blocking: boolean, keep = false, small = false): Promise<TerrainLoadResult> {
    const old = this.slots.get(slot);
    let mark: Mark = old?.mark ?? '';
    if (keep && old && old.disc !== null && old.state === 'in') {
      this.kept.set(slot, { ...old.disc, bodyId: old.bodyId, mark });
      mark = mark === '' ? '+' : '';
    } else if (!keep) this.letGoOfOld(slot);
    // (Entered as answered: `issue` counts it in flight. The request it replaces is counted out after that, so that
    // nobody who awaits is let go between the two.)
    const h: Hold = { bodyId, disc, small, mark, state: 'failed', blocking, serial: 0, refusal: null, polls: 0, every: RETRY_EVERY };
    this.slots.set(slot, h);
    const p = this.issue(slot, h);
    if (old) this.load(-loads(old));
    return p;
  }

  /**
   * Hold body `bodyId` under `slot` (its resident pyramid: the stable surface). Nothing is asked again while
   * the slot already holds that body, or waits for it.
   */
  hold(slot: string, bodyId: string, blocking = true): void {
    const cur = this.slots.get(slot);
    if (cur && cur.bodyId === bodyId && cur.disc === null) {
      if (blocking) cur.blocking = true;
      if (cur.state === 'failed') this.retry(slot);
      return;
    }
    void this.put(slot, bodyId, null, blocking).catch(() => undefined);
  }

  /** Request (and pin under `slot`) the disc; returns the authority's answer. */
  request(slot: string, bodyId: string, bodyRadius: number, dir: Vec3, radius: number, blocking = true): Promise<TerrainLoadResult> {
    this.requests++;
    return this.put(slot, bodyId, { bodyRadius, dir: v3.normalize(dir), radius }, blocking);
  }

  /**
   * Request the disc for `slot` unless the slot already holds a request on the same body whose centre is
   * within `refreshDistance` metres of `dir`.
   */
  track(slot: string, bodyId: string, bodyRadius: number, dir: Vec3, radius: number, refreshDistance: number, blocking = true): void {
    const cur = this.slots.get(slot);
    if (cur && cur.disc && cur.bodyId === bodyId && v3.angle(cur.disc.dir, dir) * bodyRadius <= refreshDistance) {
      if (cur.state === 'failed') this.retry(slot);
      return;
    }
    void this.request(slot, bodyId, bodyRadius, dir, radius, blocking).catch(() => undefined);
  }

  /**
   * THE GROUND OF A VESSEL (the module comment, ASK EARLY): it is at `dir` and at `ahead` in GROUND_LEAD seconds, and reads
   * the ground `reach` metres around it. Nothing is asked while the slot's disc reaches both; a disc that is still being read
   * is waited for as long as it is under the vessel. One that was refused is asked for again at once at the smallest radius,
   * and the next after that at its full size again.
   */
  follow(slot: string, bodyId: string, bodyRadius: number, dir: Vec3, ahead: Vec3, reach = 0): void {
    const cur = this.slots.get(slot);
    const same = cur && cur.disc && cur.bodyId === bodyId ? cur : null;
    const lead = v3.len(v3.sub(ahead, dir)) * bodyRadius;
    const beyond = FOLLOW_SLACK + DISC_MARGIN + reach;
    // (Very fast: as far ahead as the largest disc reaches.)
    const within = (most: number): { to: Vec3; radius: number } => {
      const share = Math.max(0, Math.min(1, (2 * (most - beyond)) / Math.max(lead, 1)));
      return { to: share < 1 ? v3.normalize(v3.lerp(dir, ahead, share)) : ahead, radius: Math.max(VESSEL_DISC_RADIUS, (lead * share) / 2 + beyond) };
    };
    let aim = within(same?.small ? VESSEL_DISC_RADIUS : FOLLOW_MAX_RADIUS);
    let small = false;
    if (same) {
      // Its next ground did not fit beside the last, and it has left the last: that one makes room.
      const old = same.state === 'refused' ? this.kept.get(slot) : undefined;
      const room = old !== undefined && !covers(old, dir, reach);
      if (room) this.letGoOfOld(slot);
      small = same.state === 'refused' && !same.small && same.disc!.radius > VESSEL_DISC_RADIUS;
      if (!small && covers(same.disc!, dir, reach) && (same.state === 'loading' || covers(same.disc!, aim.to, reach))) {
        this.retry(slot, room);
        // (After the disc: what the vessel can come to stand for is read first.)
        if (same.state === 'in') this.fetchTrack(slot, bodyId, bodyRadius, dir, ahead, lead);
        return;
      }
      if (small || same.small) aim = within(small ? VESSEL_DISC_RADIUS : FOLLOW_MAX_RADIUS);
    }
    this.requests++;
    void this.put(slot, bodyId, { bodyRadius, dir: v3.normalize(v3.lerp(dir, aim.to, 0.5)), radius: aim.radius }, true, true, small).catch(() => undefined);
  }

  /** The coarse levels along the track of a vessel that is fast enough to leave its disc within TRACK_LEAD, given back when it is so no more. Refused or failed, nobody misses them. */
  private fetchTrack(slot: string, bodyId: string, bodyRadius: number, dir: Vec3, ahead: Vec3, lead: number): void {
    const half = (lead * TRACK_LEAD) / GROUND_LEAD / 2;
    const cur = this.tracks.get(slot);
    if (half < FOLLOW_MAX_RADIUS) {
      // (Not at the very speed they are asked for at: a vessel that keeps it would ask and give back by turns.)
      if (cur && (cur.bodyId !== bodyId || half < FOLLOW_MAX_RADIUS / 2)) this.dropTrack(slot);
      return;
    }
    const radius = Math.min(TRACK_MAX_RADIUS, half);
    const centre = v3.normalize(v3.lerp(dir, ahead, (radius / half) * (TRACK_LEAD / GROUND_LEAD / 2)));
    if (cur && cur.bodyId === bodyId && v3.len(v3.sub(cur.disc.dir, centre)) * bodyRadius < radius / 2) return;
    this.tracks.set(slot, { bodyId, disc: { bodyRadius, dir: centre, radius } });
    void this.terrain.loadDisc(bodyId, centre, radius, this.providerSlot(slot, '~'), TRACK_SPACING).catch(() => undefined);
  }

  private dropTrack(slot: string): void {
    if (this.tracks.delete(slot)) this.terrain.release(this.providerSlot(slot, '~'));
  }

  /**
   * Promise the slot the memory of a descent on `bodyId` (the body is loaded for it, and held while the booking stands). Asked
   * again it is a look: a refusal is asked again at every RETRY_EVERY-th, and at once by who asks for it by name (`asked`),
   * whose booking no path of the vessel towards another body replaces.
   */
  book(slot: string, bodyId: string, asked = false): { state: Booking['state']; refusal: TerrainRefusal | null } {
    const cur = this.bookings.get(slot);
    if (cur && cur.bodyId === bodyId) {
      cur.asked ||= asked;
      if (cur.state !== 'refused' || (!asked && ++cur.polls < RETRY_EVERY)) return cur;
    }
    if (cur && cur.bodyId !== bodyId) {
      if (cur.asked && !asked) return cur;
      this.unbook(slot);
    }
    const b: Booking = { bodyId, state: 'loading', asked: asked || cur?.asked === true, flew: cur?.bodyId === bodyId && cur.flew, polls: 0, refusal: null };
    this.bookings.set(slot, b);
    const take = (r: TerrainLoadResult): void => {
      if (this.bookings.get(slot) !== b) return;
      b.state = r.ok ? 'in' : 'refused';
      b.refusal = !r.ok && r.reason === 'overBudget' ? r : null;
      // (What was refused holds nothing: two that wait would else keep each other out.)
      if (!r.ok) this.terrain.release(this.providerSlot(slot, '='));
    };
    const promise = (): TerrainLoadResult => this.terrain.book?.(this.providerSlot(slot), bodyId, BOOKED_RADIUS, [this.providerSlot(slot), this.providerSlot(slot, '+')]) ?? { ok: true };
    const here = this.terrain.bodyLoaded(bodyId);
    const held = this.terrain.loadBody(bodyId, this.providerSlot(slot, '='));
    if (here) {
      held.catch(() => undefined);
      take(promise());
    } else
      held.then(
        (r) => {
          if (this.bookings.get(slot) === b) take(r.ok ? promise() : r);
        },
        () => take({ ok: false, reason: 'released', bodyId, slot }),
      );
    return b;
  }

  /** The promise is taken back. `unasked`: only one nobody asked for by name. */
  unbook(slot: string, unasked = false): void {
    const b = this.bookings.get(slot);
    if (!b || (unasked && b.asked)) return;
    this.bookings.delete(slot);
    this.terrain.unbook?.(this.providerSlot(slot));
    this.terrain.release(this.providerSlot(slot, '='));
  }

  /**
   * The vessel of the slot was seen about `bodyId`, at rest on the ground or in flight. The landing a booking was for ends
   * it; one that is asked for on the ground, before a hop, waits for the next.
   */
  seen(slot: string, bodyId: string, resting: boolean): void {
    const b = this.bookings.get(slot);
    if (!b || b.bodyId !== bodyId) return;
    if (!resting) b.flew = true;
    else if (b.flew || !b.asked) this.unbook(slot);
  }

  /** Where the slot's booking stands; null = none. */
  bookingOf(slot: string): Booking['state'] | null {
    return this.bookings.get(slot)?.state ?? null;
  }

  /** Where the slot's request stands; null = the slot holds nothing. */
  stateOf(slot: string): TerrainHoldState | null {
    return this.slots.get(slot)?.state ?? null;
  }

  /** The body the slot's request names; null = the slot holds nothing. */
  bodyOf(slot: string): string | null {
    return this.slots.get(slot)?.bodyId ?? null;
  }

  /** True when the slot's request for `bodyId` is in: the body's synchronous queries answer, and stay so while the slot is kept. */
  holds(slot: string, bodyId: string): boolean {
    const h = this.slots.get(slot);
    return h !== undefined && h.bodyId === bodyId && h.state === 'in';
  }

  /**
   * A LOOK of the owner of a slot that is refused or failed (it looks whenever it asks where its own state stands): the
   * request is asked again when a body its refusal named as held is no longer loaded (memory came free elsewhere: the look
   * after the release asks), at every `RETRY_EVERY`-th look otherwise, and at once with `now` (the module
   * comment, rules 2 to 4). Nothing for any other slot.
   */
  retry(slot: string, now = false): void {
    const h = this.slots.get(slot);
    if (!h || (h.state !== 'refused' && h.state !== 'failed')) return;
    if (!now && ++h.polls < h.every && !this.cameFree(h)) return;
    void this.issue(slot, h).catch(() => undefined);
  }

  /** A body the authority named as held when it refused `h` is no longer loaded: its holder let go of it. */
  private cameFree(h: Hold): boolean {
    if (h.refusal === null) return false;
    for (const held of h.refusal.held) if (!this.terrain.bodyLoaded(held.bodyId)) return true;
    return false;
  }

  /**
   * The refusal that holds the simulation (the first blocking slot that stands refused, in the order the slots
   * were first asked for); null = none. A request that is being asked again is in flight, not refused.
   */
  refusal(): TerrainRefusal | null {
    if (this.refused === 0) return null;
    for (const h of this.slots.values()) if (h.blocking && h.state === 'refused') return h.refusal;
    return null;
  }

  /**
   * Every slot that stands refused with the authority's answer; `blocking`: the simulation waits for it (false:
   * a hint's). A request that is being asked again is not listed until it is answered.
   */
  refusals(): { slot: string; refusal: TerrainRefusal; blocking: boolean }[] {
    const out: { slot: string; refusal: TerrainRefusal; blocking: boolean }[] = [];
    for (const [slot, h] of this.slots) if (h.state === 'refused' && h.refusal !== null) out.push({ slot, refusal: h.refusal, blocking: h.blocking });
    return out;
  }

  /**
   * Let go of a slot: its request is forgotten and what it held is given back to the authority (a lazily served
   * body no slot holds any more is released there). Memory came free: the refused slots are asked again. A booking somebody
   * asked for by name stands: who asked takes it back, or the landing, or the end of the vessel (`unbook`).
   */
  drop(slot: string): void {
    this.unbook(slot, true);
    this.dropTrack(slot);
    const h = this.slots.get(slot);
    if (!h) return;
    this.slots.delete(slot);
    this.letGoOfOld(slot);
    this.terrain.release(this.providerSlot(slot, h.mark));
    for (const [other, o] of this.slots) if (o.state === 'refused') void this.issue(other, o).catch(() => undefined);
    // (Counted out after what it brought into flight: nobody who awaits is let go between the two.)
    this.load(-loads(h));
  }

  /** Let go of everything: the owner ends, and the authority's budget is free for the next over it. */
  dropAll(): void {
    for (const slot of new Set([...this.slots.keys(), ...this.bookings.keys()])) {
      this.unbook(slot);
      this.drop(slot);
    }
  }

  /** True when the full-detail surface at the point is built from final data. */
  isFinalAt(bodyId: string, dir: Vec3): boolean {
    return this.discAround(bodyId, dir, 0) || this.terrain.residency(bodyId, dir).complete;
  }

  /** The same of every point within `reach` metres of it. */
  isFinalAround(bodyId: string, bodyRadius: number, dir: Vec3, reach: number): boolean {
    if (this.discAround(bodyId, dir, reach)) return true;
    // (No disc says so for the whole of it: the point, and four around it.)
    if (!this.terrain.residency(bodyId, dir).complete) return false;
    const a = v3.normalize(v3.cross(dir, Math.abs(dir.z) < 0.9 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 }));
    const b = v3.cross(dir, a);
    const s = reach / bodyRadius;
    for (const off of [v3.scale(a, s), v3.scale(a, -s), v3.scale(b, s), v3.scale(b, -s)]) if (!this.terrain.residency(bodyId, v3.normalize(v3.add(dir, off))).complete) return false;
    return true;
  }

  private discAround(bodyId: string, dir: Vec3, reach: number): boolean {
    for (const h of this.slots.values()) if (h.disc !== null && h.state === 'in' && h.bodyId === bodyId && covers(h.disc, dir, reach)) return true;
    for (const d of this.kept.values()) if (d.bodyId === bodyId && covers(d, dir, reach)) return true;
    return false;
  }
}
