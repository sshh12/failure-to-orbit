/**
 * 5.2, THE CARRY LIMIT HOLDS THROUGH EVERY EVENT THAT CHANGES WHAT A CLOCK CARRIES (review 1, finding 20 (a); the
 * first lane's seed 549). The limit is a minimum over the craft aboard the vessels on a clock and the copies its
 * islands have reserved, less the craft of owners who accepted the request in force. A plan made before a claim,
 * a commit, a birth, a seat or an acceptance bounded the clock by the limit of the set of BEFORE: the clock ran
 * on at its rate with the craft of an owner who never agreed. `clockPlan.settleCarry` looks at every clock whose
 * carried set changed before the call that changed it returns, and plans it again where the limit no longer
 * bounds its plan.
 *
 * One test per event, each in the same shape: the limit before, the event, the limit and the plan after, and
 * then the clock is run: AT EVERY STEP (50 ms of up-time: 6 ticks at 1x, 24 at 4x; between two steps the
 * schedule is the closed form, which never passes the plan's `untilTick`) the clock stands at or before
 * `liveTick + advanceLimit(vessel)` of every vessel it carries, by the directory's own `advanceLimitTicks`, and
 * a clock that runs faster than real time has a plan that stops there.
 *
 * The scene: Ann flies her ship on a private clock at 4x (in an island: physics warp). Bob's ship is parked
 * 300 m from it; Bob's own policy for it is 40 s (`advanceLimit`), and Bob is not there to agree to anything.
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import type { ClockRec, VesselRec } from '@/universe/records';
import { advanceLimitTicks, carryLimit } from '@/universe/solid';
import { accountsOf } from '@/universe/principal';
import { TPS, beside, circular, craft, fly, pick, rig, ship, type Rig } from './fixtures';

const level = (factor: number): number => WARP_LEVELS.indexOf(factor as (typeof WARP_LEVELS)[number]);
/** Bob's policy for his ship, s. */
const LIMIT = 40;

interface Scene {
  rg: Rig;
  clock: ClockRec;
  islandId: string;
  epoch: number;
  /** What the clock carries: its vessels and the copies its islands have reserved. */
  carried(): VesselRec[];
  /** The clock is where the limit of everything it carries allows, and so is its plan. */
  check(): void;
  /** Run for `seconds` of up-time in steps of 50 ms, checking at every step. */
  run(seconds: number): void;
  claim(): void;
}

async function scene(): Promise<Scene> {
  const rg = await rig();
  const s = circular(rg.mu, 30_000_000, 0.4);
  ship(rg, 'a', 'ann', s);
  fly(rg, 'ann', 'a');
  ship(rg, 'b', 'bob', beside(s, { x: 300, y: 0, z: 0 }), rg.u.liveTick(), { advanceLimit: LIMIT });
  const asked = rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: level(4) });
  if (!asked.ok) throw new Error(`fixture: Ann's 4x was refused: ${asked.reason}`);
  const clock = rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!;
  const island = rg.u.islandOf('a')!;
  if (clock.kind !== 'private' || clock.rate !== 4) throw new Error(`fixture: Ann is on a ${clock.kind} clock at ${clock.rate}x`);
  const carried = (): VesselRec[] => {
    const out: VesselRec[] = [];
    for (const id of clock.vessels) {
      const rec = rg.u.vessels.get(id);
      if (rec && rec.status !== 'tombstone') out.push(rec);
    }
    for (const other of rg.u.islands.values()) {
      if (other.clockId !== clock.id) continue;
      for (const copy of other.copies.values()) {
        const rec = copy.reservation === 'granted' ? rg.u.vessels.get(copy.vesselId) : null;
        if (rec) out.push(rec);
      }
    }
    return out;
  };
  const check = (): void => {
    const live = rg.u.liveTick();
    const tick = rg.u.tickOf(clock);
    for (const rec of carried()) {
      // (What nobody owns has nobody to agree.)
      if (rec.crafts.every((c) => c.ownerId === null)) continue;
      const policy = advanceLimitTicks(rg.u, rec, accountsOf(rg.u, clock.acceptedBy));
      if (policy === null) continue;
      expect(tick, `the clock stands past the limit of ${rec.id}`).toBeLessThanOrEqual(live + policy);
      if (clock.rate > 1) {
        expect(clock.untilTick, `the clock runs at ${clock.rate}x with no stop, carrying ${rec.id}`).not.toBeNull();
        expect(clock.untilTick!, `the clock's plan passes the limit of ${rec.id}`).toBeLessThanOrEqual(live + policy);
      }
    }
  };
  return {
    rg,
    clock,
    islandId: island.id,
    epoch: island.epoch,
    carried,
    check,
    run(seconds: number): void {
      for (let i = 0; i < seconds * 20; i++) {
        rg.wait(0.05);
        check();
      }
    },
    claim(): void {
      const admitted = rg.u.admit(island.id, 'b');
      if (!admitted.ok) throw new Error(`fixture: b was not admitted: ${admitted.reason}`);
      const reserved = rg.u.reserve(island.id, island.epoch, 'b');
      if (!reserved.ok) throw new Error(`fixture: b was not reserved: ${reserved.reason}`);
    },
  };
}

describe('the carry limit holds through every event that changes what a clock carries (5.2; review 1, finding 20 (a))', () => {
  it('a claim: the reservation of a parked ship whose owner has not agreed brings the limit down to that ship\'s, and the clock is planned again in the same call: it stops at the limit, says whose, and the plan is in the effects and the batch of the grant', async () => {
    const s = await scene();
    const { rg, clock } = s;
    // Before: Ann carries her own ship. No limit; the plan stops at the lead cap.
    expect(carryLimit(rg.u, clock)).toBeNull();
    expect(clock.untilWhy).toBe('leadCap');
    expect(clock.limitedBy?.kind).toBe('leadCap');
    rg.u.flush();
    rg.effects();
    // An admitted copy is not carried: nothing is reserved.
    expect(rg.u.admit(s.islandId, 'b').ok).toBe(true);
    expect(carryLimit(rg.u, clock)).toBeNull();
    expect(clock.untilWhy).toBe('leadCap');
    // THE EVENT.
    expect(rg.u.reserve(s.islandId, s.epoch, 'b').ok).toBe(true);
    const limit = carryLimit(rg.u, clock)!;
    expect(limit.tick).toBe(rg.u.liveTick() + LIMIT * TPS);
    expect(limit.vesselIds).toEqual(['b']);
    expect(limit.accountIds).toEqual(['bob']);
    // The plan after, made in the call that granted the reservation.
    expect(clock.rate).toBe(4);
    expect(clock.untilTick).toBe(limit.tick);
    expect(clock.untilWhy).toBe('carryLimit');
    expect(clock.limitedBy?.kind).toBe('carryLimit');
    expect(clock.limitedBy?.vesselIds).toEqual(['b']);
    expect(clock.limitedBy?.accountIds).toEqual(['bob']);
    // Told with the grant (the `clock` effect is what Ann's session is sent: the strip names the limit), and
    // written in the batch that holds the grant.
    const effects = rg.effects();
    expect(pick(effects, 'clock').some((e) => e.clockId === clock.id)).toBe(true);
    const before = rg.storage.batches.length;
    rg.u.flush();
    expect(rg.storage.batches.length).toBe(before + 1);
    const batch = rg.storage.batches.at(-1)!;
    expect(batch.writes.some((w) => w.kind === 'reservation' && w.vesselId === 'b' && w.result === 'granted')).toBe(true);
    expect(batch.writes.some((w) => w.kind === 'clock' && w.clockId === clock.id && w.clock?.untilTick === limit.tick)).toBe(true);
    // It runs to the limit and no further: at 1x there, the limit named.
    s.check();
    s.run(20);
    expect(clock.rate).toBe(1);
    expect(clock.limitedBy?.kind).toBe('carryLimit');
    // (It reached the tick the limit stood at when the plan was made, 10 s later at 4x; the limit is anchored to
    // the live clock and stood 10 s further by then: the clock's lead is 30 s from there on.)
    expect(rg.u.tickOf(clock)).toBeGreaterThanOrEqual(limit.tick);
    expect(rg.u.tickOf(clock) - rg.u.liveTick()).toBeGreaterThan(29 * TPS);
    expect(rg.u.tickOf(clock) - rg.u.liveTick()).toBeLessThanOrEqual(LIMIT * TPS);
  });

  it('a commit: the claimed ship is a vessel of the clock from its first touch; the limit is its owner\'s as before and the plan stops there', async () => {
    const s = await scene();
    const { rg, clock } = s;
    s.claim();
    const before = carryLimit(rg.u, clock)!;
    // THE EVENT.
    expect(rg.u.commit(s.islandId, s.epoch, 'b').ok).toBe(true);
    expect(clock.vessels.has('b')).toBe(true);
    expect(rg.u.vessels.get('b')!.status).toBe('unattended');
    const after = carryLimit(rg.u, clock)!;
    expect(after.tick).toBe(before.tick);
    expect(after.vesselIds).toEqual(['b']);
    expect(clock.untilTick).toBe(after.tick);
    expect(clock.untilWhy).toBe('carryLimit');
    s.check();
    s.run(20);
    expect(clock.rate).toBe(1);
  });

  it('a birth: a piece that comes into being in the clock\'s island with a craft of an owner who has not agreed limits the clock from the tick it is born at', async () => {
    const s = await scene();
    const { rg, clock } = s;
    expect(carryLimit(rg.u, clock)).toBeNull();
    const a = rg.u.vessels.get('a')!;
    // THE EVENT: a module of Bob's parts from Ann's ship (his policy for it: 25 s).
    const piece = rg.u.born(s.islandId, { id: 'module', kind: 'ship', crafts: [craft('module', 'bob', { advanceLimit: 25 })], bodyId: a.bodyId, landed: false, r: { x: a.x + 40, y: a.y, z: a.z }, v: { x: a.vx, y: a.vy, z: a.vz }, radius: 2, massKg: 800 });
    expect(piece).not.toBeNull();
    const limit = carryLimit(rg.u, clock)!;
    expect(limit.tick).toBe(rg.u.liveTick() + 25 * TPS);
    expect(limit.vesselIds).toEqual(['module']);
    expect(clock.untilTick).toBe(limit.tick);
    expect(clock.limitedBy?.accountIds).toEqual(['bob']);
    s.check();
    s.run(12);
    expect(clock.rate).toBe(1);
  });

  it('a dock and an undock: the limit is the minimum over the same craft before and after (docking never raises a limit), and the clock names the vessel that holds it now', async () => {
    const s = await scene();
    const { rg, clock } = s;
    s.claim();
    expect(rg.u.commit(s.islandId, s.epoch, 'b').ok).toBe(true);
    const before = carryLimit(rg.u, clock)!;
    // THE EVENT: Ann docks to Bob's ship.
    const assembly = rg.u.dock('a', 'b')!;
    expect(assembly).not.toBeNull();
    expect(assembly.crafts.map((c) => c.ownerId).sort()).toEqual(['ann', 'bob']);
    const docked = carryLimit(rg.u, clock)!;
    expect(docked.tick).toBe(before.tick);
    expect(docked.vesselIds).toEqual([assembly.id]);
    expect(clock.untilTick).toBe(docked.tick);
    expect(clock.limitedBy?.vesselIds).toEqual([assembly.id]);
    s.check();
    s.run(2);
    // THE EVENT: they part again.
    const whole = { r: { x: assembly.x, y: assembly.y, z: assembly.z }, v: { x: assembly.vx, y: assembly.vy, z: assembly.vz } };
    const pieces = rg.u.undock(assembly.id, [
      { craftIds: ['a'], bodyId: assembly.bodyId, landed: false, r: whole.r, v: whole.v, radius: 5, massKg: 10_000 },
      { craftIds: ['b'], bodyId: assembly.bodyId, landed: false, r: { x: whole.r.x + 30, y: whole.r.y, z: whole.r.z }, v: whole.v, radius: 5, massKg: 10_000 },
    ]);
    expect(pieces.map((p) => p.id)).toEqual(['a', 'b']);
    const parted = carryLimit(rg.u, clock)!;
    expect(parted.vesselIds).toEqual(['b']);
    expect(parted.tick).toBe(rg.u.liveTick() + LIMIT * TPS);
    expect(clock.limitedBy?.vesselIds).toEqual(['b']);
    s.check();
    s.run(20);
    expect(clock.rate).toBe(1);
  });

  it('a member that goes: when the ship of the owner who has not agreed leaves the clock (it goes passive; it is removed), the limit is gone and the clock is planned again: it runs on past where that ship held it', async () => {
    for (const how of ['passive', 'removed'] as const) {
      const s = await scene();
      const { rg, clock } = s;
      s.claim();
      expect(rg.u.commit(s.islandId, s.epoch, 'b').ok).toBe(true);
      const held = carryLimit(rg.u, clock)!;
      expect(clock.untilWhy).toBe('carryLimit');
      s.run(2);
      // THE EVENT.
      if (how === 'passive') expect(rg.u.toPassive('b')).toBe(true);
      else expect(rg.u.remove('b', 'destroyed', true)).toBe('removed');
      expect(clock.vessels.has('b')).toBe(false);
      expect(carryLimit(rg.u, clock)).toBeNull();
      expect(clock.rate).toBe(4);
      expect(clock.untilWhy).toBe('leadCap');
      expect(clock.limitedBy?.kind).toBe('leadCap');
      s.run(20);
      expect(rg.u.tickOf(clock)).toBeGreaterThan(held.tick + 20 * TPS);
    }
  });

  it('a release: a reservation that ends uncommitted (a fly-by) takes the ship out of what the clock carries: the limit is gone with it and the plan says so', async () => {
    const s = await scene();
    const { rg, clock } = s;
    s.claim();
    expect(clock.untilWhy).toBe('carryLimit');
    // THE EVENT.
    expect(rg.u.release(s.islandId, 'b')).toBe(true);
    expect(rg.u.vessels.get('b')!.reservation).toBeNull();
    expect(carryLimit(rg.u, clock)).toBeNull();
    expect(clock.untilWhy).toBe('leadCap');
    expect(clock.limitedBy?.kind).toBe('leadCap');
    s.run(20);
    expect(rg.u.tickOf(clock) - rg.u.liveTick()).toBeGreaterThan(LIMIT * TPS);
  });

  it('an owner who gives the craft up (abandoned: unowned craft impose no limit): the clock that carries it is planned again without that limit', async () => {
    const s = await scene();
    const { rg, clock } = s;
    s.claim();
    expect(rg.u.commit(s.islandId, s.epoch, 'b').ok).toBe(true);
    expect(clock.untilWhy).toBe('carryLimit');
    // THE EVENT.
    expect(rg.u.abandon('bob', 'b')).toBe(true);
    expect(carryLimit(rg.u, clock)).toBeNull();
    expect(clock.untilWhy).toBe('leadCap');
    expect(clock.limitedBy?.kind).toBe('leadCap');
    s.run(20);
    expect(rg.u.tickOf(clock) - rg.u.liveTick()).toBeGreaterThan(LIMIT * TPS);
  });

  // THE SECOND REVIEW'S FINDING N1 (the lead's decision: D77 REVERSED): AN ACCEPTANCE DOES NOT OUTLIVE THE SEAT. The
  // reviewer's run: one assembly of two craft, Ann's and Bob's, both aboard, Bob accepting what Ann's clock does;
  // Bob leaves the seat. The clock kept `acceptedBy [ann, bob]` and ran on: 468.7 days ahead of the live clock
  // after 400 s at 100,000x, against Bob's limit of 30 days. The control (Bob never aboard) stopped at his limit.
  /** Ann's clock at 4x carrying ONE ASSEMBLY of her craft and Bob's (his limit: `LIMIT` s), Bob not aboard: the control. */
  async function assemblyOfTwo(): Promise<Scene & { assemblyId: string }> {
    const s = await scene();
    s.claim();
    expect(s.rg.u.commit(s.islandId, s.epoch, 'b').ok).toBe(true);
    const assembly = s.rg.u.dock('a', 'b')!;
    expect(assembly.crafts.map((c) => c.ownerId).sort()).toEqual(['ann', 'bob']);
    // THE CONTROL: Bob has agreed to nothing, and the clock stops at his limit.
    expect(s.clock.untilWhy).toBe('carryLimit');
    expect(carryLimit(s.rg.u, s.clock)).toMatchObject({ vesselIds: [assembly.id], accountIds: ['bob'] });
    return { ...s, assemblyId: assembly.id };
  }
  /** Bob comes aboard: taking a seat on a clock is accepting what it does, and nothing limits it. */
  const aboard = (s: Scene & { assemblyId: string }): void => {
    s.rg.u.connect('bob');
    const seat = s.rg.u.attach('bob', s.assemblyId);
    expect(seat.ok && seat.clockId).toBe(s.clock.id);
    expect([...s.clock.acceptedBy].sort()).toEqual(['ann', 'bob']);
    expect(carryLimit(s.rg.u, s.clock)).toBeNull();
    expect(s.clock.untilWhy).not.toBe('carryLimit');
  };
  /** The clock is held to Bob's limit again, says so, and never stands past it while it runs. */
  const limitedAgain = (s: Scene & { assemblyId: string }, seconds: number): void => {
    expect(s.clock.acceptedBy.has('bob')).toBe(false);
    expect(carryLimit(s.rg.u, s.clock)).toMatchObject({ vesselIds: [s.assemblyId], accountIds: ['bob'] });
    // (A clock at 1x or below keeps its lead and needs no stop: U16 runs a shared clock at 1x while a bound member's socket is lost.)
    if (s.clock.rate > 1) {
      expect(s.clock.untilWhy).toBe('carryLimit');
      expect(s.clock.limitedBy).toMatchObject({ kind: 'carryLimit', vesselIds: [s.assemblyId] });
    }
    s.check();
    s.run(seconds);
    expect(s.rg.u.tickOf(s.clock) - s.rg.u.liveTick()).toBeLessThanOrEqual(LIMIT * TPS);
  };

  it('N1, the reviewer\'s run: Bob, aboard the assembly and accepting, LEAVES THE SEAT: his acceptance ends with it, the clock is planned again in the call of the leave and stops at his limit, as in the control; a minute later it has not passed it', async () => {
    const s = await assemblyOfTwo();
    aboard(s);
    s.run(2);
    // THE EVENT.
    expect(s.rg.u.leave('bob').ok).toBe(true);
    expect(s.rg.u.vessel(s.assemblyId)).toMatchObject({ status: 'attended' });
    limitedAgain(s, 60);
  });

  it('N1, by the socket: a DECLARED SOCKET LOSS strikes the acceptance at once (the clock stops at his limit while he is gone); the socket BACK on the same seat, it stands again; a loss that outlasts the grace ends the seat, and the acceptance stays struck', async () => {
    const s = await assemblyOfTwo();
    aboard(s);
    // THE EVENT: his socket is declared lost.
    s.rg.u.socketLost('bob');
    limitedAgain(s, 3);
    // Back inside the grace: seated and connected again, he accepts what the clock does as before.
    s.rg.u.socketBack('bob');
    expect([...s.clock.acceptedBy].sort()).toEqual(['ann', 'bob']);
    expect(carryLimit(s.rg.u, s.clock)).toBeNull();
    expect(s.clock.untilWhy).not.toBe('carryLimit');
    // Lost again, for good: the grace ends the seat.
    s.rg.u.socketLost('bob');
    s.run(s.rg.u.rules.disconnect.reconnectGrace + 2);
    expect(s.rg.u.pilots.has('bob')).toBe(false);
    limitedAgain(s, 30);
  });

  it('N1, by following: Bob, linked with Ann and following her, is accepted without being asked when she makes a request; he STOPS FOLLOWING: an acceptance that was given only by following ends with it, and the link still says that she may take his craft along; he ENDS THE LINK, and the clock stops at his limit; an acceptance that is his own (he took his seat) is not struck by it', async () => {
    const s = await assemblyOfTwo();
    aboard(s);
    const { rg, clock } = s;
    const now = (): number => rg.u.tickOf(clock);
    // His own acceptance (the seat) is not one by following: following and un-following changes nothing.
    const asked = rg.u.timeRequest('ann', now(), { kind: 'link', accountId: 'bob' });
    expect(rg.u.timeRequest('bob', now(), { kind: 'reply', proposalId: asked.proposalId!, accept: true }).ok).toBe(true);
    expect(rg.u.timeRequest('bob', now(), { kind: 'follow', accountId: 'ann' }).ok).toBe(true);
    expect(rg.u.timeRequest('bob', now(), { kind: 'follow', accountId: null }).ok).toBe(true);
    expect(clock.acceptedBy.has('bob')).toBe(true);
    // He follows her again, and SHE asks the clock they share for a HIGHER rate (a slower one binds nobody and asks
    // nobody): he is accepted by following, without a prompt.
    expect(rg.u.timeRequest('bob', now(), { kind: 'follow', accountId: 'ann' }).ok).toBe(true);
    expect(clock.kind).toBe('shared');
    expect(rg.u.timeRequest('ann', now(), { kind: 'setRate', warpIndex: level(2) }).ok).toBe(true);
    expect(clock.rate).toBe(2);
    rg.wait(rg.u.rules.time.proposalInterval);
    expect(rg.u.timeRequest('ann', now(), { kind: 'setRate', warpIndex: level(4) }).ok).toBe(true);
    expect(clock.rate).toBe(4);
    expect([...clock.acceptedBy].sort()).toEqual(['ann', 'bob']);
    expect(clock.members.get('bob')).toMatchObject({ accepted: true, byFollow: true });
    expect(carryLimit(rg.u, clock)).toBeNull();
    // He stops following: the link alone lets her take his craft along.
    expect(rg.u.timeRequest('bob', now(), { kind: 'follow', accountId: null }).ok).toBe(true);
    expect(clock.members.get('bob')).toMatchObject({ accepted: false });
    expect(carryLimit(rg.u, clock)).toBeNull();
    // THE EVENT: he ends the link.
    expect(rg.u.timeRequest('bob', now(), { kind: 'unlink', accountId: 'ann' }).ok).toBe(true);
    limitedAgain(s, 30);
  });

  it('a seat taken and a request made: the owner who takes the seat of her claimed ship has accepted the request in force (no limit); the next request of somebody else is not hers, and her craft limits the clock again', async () => {
    const s = await scene();
    const { rg, clock } = s;
    s.claim();
    expect(rg.u.commit(s.islandId, s.epoch, 'b').ok).toBe(true);
    expect(clock.untilWhy).toBe('carryLimit');
    // THE EVENT: Bob comes and takes the seat of his ship, on the clock of the island that holds it (U8b).
    rg.u.connect('bob');
    const seat = rg.u.attach('bob', 'b');
    expect(seat.ok && seat.clockId).toBe(clock.id);
    expect(clock.acceptedBy.has('bob')).toBe(true);
    expect(carryLimit(rg.u, clock)).toBeNull();
    expect(clock.untilWhy).not.toBe('carryLimit');
    s.check();
    // THE EVENT: Ann, the host, asks for another rate: that request is hers alone.
    expect(rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(3) }).ok).toBe(true);
    // (Bob, a guest who does not follow, forks at the old rate or stays; either way no clock carries his craft past his limit unasked.)
    for (const c of rg.u.clocks.values()) {
      if (c.kind !== 'private' && c.kind !== 'shared') continue;
      const limit = carryLimit(rg.u, c);
      if (limit !== null && c.rate > 1) expect(c.untilTick!).toBeLessThanOrEqual(limit.tick);
    }
    s.check();
    s.run(5);
  });
});
