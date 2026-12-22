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
 *  - slot 'vessel:<id>': a disc of VESSEL_DISC_RADIUS under each vessel while it is in the terrain regime -
 *    below the regime's radar altitude, or below SLOW_ALTITUDE with a ground speed under SLOW_GROUND_SPEED -
 *    refreshed when its sub-point moves by more than VESSEL_REFRESH_DISTANCE. Never a disc swept along under an
 *    orbital pass.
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
export const VESSEL_REFRESH_DISTANCE = 500;
export const LOW_RADAR_ALTITUDE = 2000;
export const SLOW_ALTITUDE = 50000;
export const SLOW_GROUND_SPEED = 200;
/** Radar altitude below which warp is clamped to 1x while final data is missing, m. */
export const WARP_CLAMP_RADAR_ALTITUDE = 300;
/** Margin by which a point must lie inside a resolved disc to be known final without asking, m. */
const DISC_MARGIN = 20;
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

interface Hold {
  bodyId: string;
  /** The disc the slot pins, or null: the body alone. */
  disc: { bodyRadius: number; dir: Vec3; radius: number } | null;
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

/** Policies made so far: each takes the next number for its name, so that no two have the same (the module comment, THE SLOTS OF A POLICY). Not simulation state: nothing a step or a hash reads names a slot. */
let policiesMade = 0;

export class TerrainPolicy {
  /** The policy's own name, unique among the policies of this module: what stands before each of its slots at the authority. */
  readonly name: string = `policy-${++policiesMade}`;
  private readonly slots = new Map<string, Hold>();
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
  providerSlot(slot: string): string {
    return `${this.name}/${slot}`;
  }

  /** The other way: a name of the authority's (one of its holders) as the slot its owner calls it, when it is one of this policy's; else null. */
  ownSlot(providerSlot: string): string | null {
    const prefix = `${this.name}/`;
    return providerSlot.startsWith(prefix) ? providerSlot.slice(prefix.length) : null;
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
    const named = this.providerSlot(slot);
    const p = h.disc ? this.terrain.loadDisc(h.bodyId, h.disc.dir, h.disc.radius, named) : this.terrain.loadBody(h.bodyId, named);
    p.then(
      (r) => {
        if (this.slots.get(slot) !== h || h.serial !== serial) return;
        h.every = RETRY_EVERY;
        if (r.ok) this.set(h, 'in', null);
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

  private put(slot: string, bodyId: string, disc: Hold['disc'], blocking: boolean): Promise<TerrainLoadResult> {
    const old = this.slots.get(slot);
    // (Entered as answered: `issue` counts it in flight. The request it replaces is counted out after that, so that
    // nobody who awaits is let go between the two.)
    const h: Hold = { bodyId, disc, state: 'failed', blocking, serial: 0, refusal: null, polls: 0, every: RETRY_EVERY };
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
   * body no slot holds any more is released there). Memory came free: the refused slots are asked again.
   */
  drop(slot: string): void {
    const h = this.slots.get(slot);
    if (!h) return;
    this.slots.delete(slot);
    this.terrain.release(this.providerSlot(slot));
    for (const [other, o] of this.slots) if (o.state === 'refused') void this.issue(other, o).catch(() => undefined);
    // (Counted out after what it brought into flight: nobody who awaits is let go between the two.)
    this.load(-loads(h));
  }

  /** True when the full-detail surface at the point is built from final data. */
  isFinalAt(bodyId: string, dir: Vec3): boolean {
    for (const h of this.slots.values()) {
      const d = h.disc;
      if (d === null || h.state !== 'in' || h.bodyId !== bodyId) continue;
      if (v3.angle(d.dir, dir) * d.bodyRadius <= d.radius - DISC_MARGIN) return true;
    }
    return this.terrain.residency(bodyId, dir).complete;
  }
}
