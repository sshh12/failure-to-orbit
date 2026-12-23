/**
 * U13 ON REAL ISLANDS, UNDER `UniverseHost` WITH SEVERAL CLOCKS (the lead's decision of 2026-11-30):
 * every commandable ship nobody attends that meets the air runs in ITS OWN island at full fidelity,
 * whatever body it is about, to its fate; its owner's warp is bounded by it and the limit names the craft.
 *
 * Found by builder F3 and mended by F4: the island the directory opens for such a fate stands at the ship's
 * HORIZON, the last whole tick before the air. Formation looked at it there, found a coasting member nobody
 * attends that was "not in the air", and let it go passive; passive, its fate began again at that very tick, in
 * the next island: one island per pass of the executor, the ship at its entry state for ever. `U13.stays`
 * (`fates.atHorizon`, asked by `UniverseHost.part`) is the rule that holds it where its run is flown.
 *
 * The same flight killed and restored in the middle of the entry is `host-restore.test.ts` (the air scenario,
 * with its ship).
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { v3 } from '@/core/math/vec3';
import { comStateOf } from '@/sim/island';
import { replayJournal, type HostListener } from '@/universe/host';
import { controls, orbiter } from '../unit/sim-island/helpers';
import { at, beside, circular, coast, fly, LENT, rig, ship, TPS } from './fixtures';
import { CAPSULE, FERRY, hostRig, type HostRig } from './hostRig';

/** The islands the host opened and dropped, as it said so. */
function islandsOf(rg: HostRig): { opened: { id: string; clockId: string; reason: string }[]; closed: string[] } {
  const seen = { opened: [] as { id: string; clockId: string; reason: string }[], closed: [] as string[] };
  const tap: HostListener = { islandOpened: (id, clockId, reason) => void seen.opened.push({ id, clockId, reason }), islandClosed: (id) => void seen.closed.push(id) };
  rg.host.taps.push(tap);
  return seen;
}

/** A capsule of `owner` about the Earth, 160 km up and sinking at 200 m/s: its coast meets the air (140 km) about 100 s on. */
function sinking(rg: HostRig, id: string, owner: string, clockId?: string): void {
  const vessel = orbiter(rg.defs, id, CAPSULE, rg.mu, rg.leo, { x: -240_000, y: 0, z: 0 }, { x: -200, y: 0, z: 0 });
  for (const c of vessel.crafts) {
    c.ownerId = owner;
    c.name = 'Second';
  }
  rg.u.account(owner);
  if (clockId === undefined) rg.host.enter(vessel, rg.earth, rg.u.liveTick());
  else rg.host.enter(vessel, rg.earth, rg.u.tickOf(rg.u.clocks.get(clockId)!), clockId);
}

describe('what the run of a fate found: the far set of a clock is stepped by whichever of its islands is ahead', () => {
  // (The restore suite's air scenario, once its ship was flown: the ship shed a piece in its island, the piece went
  // on in the Reduced tier of the live clock, the pilot's island of that clock stepped the far set four ticks past
  // the ship's island within one pass, and the ship's island took the piece back in at its own, earlier, tick:
  // "head would decrease", a throw in the executor.)
  it('a Reduced piece that another island of its clock has stepped past an island\'s tick is not absorbed there; the island takes it in when it stands at that tick, and its report of that tick is taken', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    const t0 = rg.u.liveTick();
    const where = (tick: number): ReturnType<typeof coast> => coast(rg, s, t0, tick);
    ship(rg, 'alpha', 'ann', s);
    fly(rg, 'ann', 'alpha');
    const island = rg.u.islandOf('alpha')!;
    rg.wait(1);
    const tick = rg.u.liveTick();
    expect(rg.u.report(island.id, island.epoch, tick, [at('alpha', rg.earth, where(tick))])).toBe(true);
    const piece = { r: beside(where(tick), { x: 30, y: 0, z: 0 }).r, v: where(tick).v };
    expect(rg.u.holder.born(island.id, { id: 'stage', kind: 'debris', crafts: [{ craftId: 'stage', parent: null, ownerId: 'ann', vehicleId: 'x', name: 'stage', command: false, station: false, advanceLimit: null, abandonedBy: null, joinedTick: tick }], bodyId: rg.earth, landed: false, ...piece, radius: 2, massKg: 400 }, island.epoch)).not.toBeNull();
    expect(rg.u.holder.toReduced('stage', true, island.epoch)).toBe(true);
    // The far set, stepped by another island of the clock, reports the piece four ticks on.
    rg.wait(0.1);
    const ahead = { r: beside(where(tick + 4), { x: 30, y: 0, z: 0 }).r, v: where(tick + 4).v };
    expect(rg.u.reportReduced('stage', tick + 4, { bodyId: rg.earth, landed: false, ...ahead }, false)).toBe(true);
    expect(rg.u.vessel('stage')).toMatchObject({ status: 'reduced', headTick: tick + 4 });
    // The island stands at `tick` still: the piece is not taken in there, and is as it was.
    expect(island.tick).toBe(tick);
    expect(rg.u.holder.absorb(island.id, 'stage', island.epoch)).toBe(false);
    expect(rg.u.vessel('stage')).toMatchObject({ status: 'reduced', islandId: null, headTick: tick + 4 });
    // At the piece's tick the island takes it in.
    expect(rg.u.report(island.id, island.epoch, tick + 4, [at('alpha', rg.earth, where(tick + 4))])).toBe(true);
    expect(rg.u.holder.absorb(island.id, 'stage', island.epoch)).toBe(true);
    expect(rg.u.vessel('stage')).toMatchObject({ status: 'unattended', islandId: island.id, headTick: tick + 4 });
    expect(rg.u.report(island.id, island.epoch, tick + 4, [at('alpha', rg.earth, where(tick + 4)), at('stage', rg.earth, ahead, { integrated: true })])).toBe(true);
  });
});

describe('U13 on real islands: a ship nobody attends that meets the air', () => {
  it('a parked ship whose coast meets the air while its owner is offline is flown to its fate at full fidelity in ONE island of its own, tick for tick with the clock that paces it; a replay of its journal gives the same island',
    async () => {
      const rg = await hostRig();
      const seen = islandsOf(rg);
      const radius = rg.system.body(rg.earth).radius;
      const simTop = rg.system.body(rg.earth).def.atmosphere!.simTop;
      // ann's ship, and ann has no session. Two pilots of other accounts fly far from it, on two clocks.
      sinking(rg, 's', 'ann');
      rg.parked('b', 'bob', 3_000_000);
      rg.parked('c', 'carl', 6_000_000);
      rg.seat('bob', 'b');
      rg.seat('carl', 'c');
      expect(rg.u.timeRequest('carl', rg.u.liveTick(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(2) })).toMatchObject({ ok: true, rate: 2 });
      rg.host.settle();
      expect(new Set([...rg.host.islands.values()].map((h) => h.clockId)).size).toBe(2);
      expect(rg.u.pilots.has('ann')).toBe(false);
      const rec = rg.u.vessels.get('s')!;
      expect(rec).toMatchObject({ status: 'passive', clockId: 'live' });

      // TO ITS HORIZON: passive, on its conic at no cost. Then the directory opens an island for its fate.
      for (let k = 0; k < 150 && rec.status === 'passive'; k++) await rg.fly(1);
      expect(rec.status).toBe('unattended');
      const fate = (): typeof seen.opened => seen.opened.filter((o) => o.reason === 'fate');
      expect(fate()).toHaveLength(1);
      // (Two seconds on: the island that was opened for it still holds it. Without the rule it was let go at once.)
      await rg.fly(2);
      const own = rg.host.islandOfMember('s');
      expect(own, 'the island of its fate holds the ship').not.toBeNull();
      expect(fate(), 'ONE island is opened for the fate').toHaveLength(1);
      expect(own!.id).toBe(fate()[0]!.id);
      expect(own!.clockId).toBe('live');
      expect(own!.island.bodyId).toBe(rg.earth);
      expect(rec).toMatchObject({ status: 'unattended', islandId: own!.id, clockId: 'live', integrated: true });
      const m = own!.island.member('s')!;
      expect(m.attended).toBe(false);
      expect(m.tier).toBe('full');
      expect(m.mode).toBe('integrated');
      const altitude = (): number => v3.len(own!.island.stateOf('s')!.r) - radius;
      expect(altitude()).toBeLessThan(simTop);
      expect(altitude()).toBeGreaterThan(simTop - 1000);

      // AT FULL FIDELITY, TICK FOR TICK WITH THE LIVE CLOCK: every tick of two minutes is a step of its island.
      const checkpoint = rg.host.checkpoint(own!.id)!;
      const steps0 = own!.island.counters.steps;
      const h0 = altitude();
      for (let k = 0; k < 120; k++) {
        await rg.fly(1);
        expect(own!.island.tick).toBe(rg.u.liveTick());
      }
      expect(own!.island.counters.steps - steps0).toBe(120 * TPS);
      expect(altitude()).toBeLessThan(h0 - 20_000);
      expect(fate()).toHaveLength(1);
      // A REPLAY of the island's journal from the checkpoint is the island (28.2).
      const replayed = replayJournal(rg.host.islandDeps, checkpoint.bytes, rg.host.journalOf(own!.id, checkpoint.journalIndex));
      expect(replayed.tick).toBe(own!.island.tick);
      expect(replayed.hash()).toBe(own!.island.hash());
      replayed.dispose();

      // TO ITS FATE: the simulation's own outcome, told once; the island is dropped; the row is gone.
      for (let k = 0; k < 900 && !rg.fates.some((f) => f.vesselId === 's'); k++) await rg.fly(1);
      const fates = rg.fates.filter((f) => f.vesselId === 's');
      expect(fates).toHaveLength(1);
      expect(fates[0]).toMatchObject({ reason: 'impact', from: 'island', bodyId: rg.earth });
      expect(rg.events.some((e) => e.vesselId === 's' && e.type === 'crewLost')).toBe(true);
      await rg.fly(1);
      expect(fate()).toHaveLength(1);
      expect(seen.closed).toContain(own!.id);
      expect(rg.host.islands.has(own!.id)).toBe(false);
      expect(rg.u.vessels.get('s')?.status ?? 'tombstone').toBe('tombstone');
      // Its owner, when she comes back, is told what became of it: the heat burst a tank and killed its crew. The empty
      // capsule's fall to the ground, and what it shed on the way, is no news of the ship.
      rg.u.connect('ann', 'ANN');
      expect(rg.u.removedWhileAway('ann').map((r) => [r.vesselId, r.reason])).toEqual([['s', 'burnedUp']]);
      rg.host.dispose();
    },
    300_000,
  );

  it('a ship left on an orbit that dips into the air flies on when it has climbed out of it, whichever way up it is: no island is opened for it over and over, and it does not stand still', async () => {
    for (const noseUp of [true, false]) {
      const rg = await hostRig();
      const seen = islandsOf(rg);
      const top = rg.system.body(rg.earth).def.atmosphere!.simTop;
      // Its centre of mass is a metre clear of the air and climbing; its origin, metres from it, is above or below.
      const vessel = orbiter(rg.defs, 's', CAPSULE, rg.mu, rg.system.body(rg.earth).radius + top + 1, v3.zero(), { x: 30, y: 0, z: 0 });
      const half = Math.SQRT1_2;
      vessel.q = { x: 0, y: 0, z: noseUp ? -half : half, w: half };
      const offset = v3.sub(comStateOf(vessel).r, vessel.r);
      expect(Math.abs(offset.x)).toBeGreaterThan(1.5);
      vessel.r = v3.sub(vessel.r, offset);
      for (const c of vessel.crafts) c.ownerId = 'ann';
      rg.u.account('ann');
      rg.host.enter(vessel, rg.earth, rg.u.liveTick());
      await rg.fly(3);
      expect(rg.u.vessel('s')!.status, `nose up: ${noseUp}`).toBe('passive');
      expect(seen.opened).toEqual([]);
      rg.host.dispose();
    }
  });

  // REVIEW 2, N6. `UniverseHost.rests` had a clause: an island does not rest while a ship of its clock's far set
  // meets the air by the clock's tick (it lands at that entry instead). Replaced by `return true`, every test
  // stayed green; builder F7 showed it redundant and removed it (the comment of `rests`: the directory's timer
  // starts the run at the HORIZON, before any island is moved; the far set makes an entering ship wait at its entry
  // tick whatever tick it is brought to; whichever island moves, or the executor, brings the far set on). What that
  // argument says, on real islands:
  it('a lone island that RESTS on the clock that paces the ship does not land at the ship\'s horizon or at its entry, and the run is the run of a universe in which that island is stepped at every tick (its pilot burns): the same horizon, and ten seconds on the same island to the bit (review 2, N6)', async () => {
    const flight = async (burns: boolean) => {
      const rg = await hostRig();
      const seen = islandsOf(rg);
      sinking(rg, 's', 'ann');
      // bob's island: one vessel of the live clock, 3,000 km from the ship. Coasting, it rests between formation's
      // looks; under thrust it is stepped at every tick and steps the far set of its clock with it.
      rg.parked('b', 'bob', 3_000_000, undefined, FERRY);
      const bobs = rg.seat('bob', 'b').islandId;
      if (burns) expect(rg.host.input('bob', { kind: 'controls', vesselId: 'b', controls: controls({ throttle: 0.05 }), sasHold: null }).receipt?.accepted).toBe(true);
      const rec = rg.u.vessels.get('s')!;
      expect(rec).toMatchObject({ status: 'passive', clockId: 'live' });
      // Where bob's island stood after each tenth of a second, up to the horizon and ten seconds on.
      const stood: number[] = [];
      const look = (): void => void stood.push(rg.host.islands.get(bobs)!.island.tick);
      for (let k = 0; k < 150 && rec.status === 'passive'; k++) await rg.fly(1, look);
      expect(rec.status).toBe('unattended');
      await rg.fly(10, look);
      const opened = seen.opened.filter((o) => o.reason === 'fate');
      expect(opened).toHaveLength(1);
      const own = rg.host.islandOfMember('s')!;
      expect(own.id).toBe(opened[0]!.id);
      // (The first row of the run's journal is of the tick its island was opened at: the ship's horizon.)
      const horizon = rg.journal(own.id)[0]!.tick;
      const out = { horizon, tick: own.island.tick, hash: own.island.hash(), stood, rows: rg.journal(bobs).map((r) => r.tick), live: rg.u.liveTick() };
      rg.host.dispose();
      return out;
    };
    const stepped = await flight(true);
    const rested = await flight(false);
    const still = (stood: number[]): number => stood.filter((tick, k) => k > 0 && tick === stood[k - 1]).length;
    // The control: bob's island was stepped in every slice, to the clock.
    expect(still(stepped.stood)).toBe(0);
    // The run began at the same horizon, tick for tick with its clock, and is the same island ten seconds on.
    expect(rested.horizon).toBe(stepped.horizon);
    expect(rested.tick).toBe(stepped.tick);
    expect(rested.tick).toBe(rested.live);
    expect(rested.hash).toBe(stepped.hash);
    // bob's island RESTED through it: it stood still in most slices (it is moved only when formation must look
    // again), it stood before the horizon when the run began and past it ten seconds later, and no row of its
    // journal is of the horizon or of the tick after it (the ship's entry).
    expect(still(rested.stood)).toBeGreaterThan(rested.stood.length / 2);
    expect(rested.rows.filter((tick) => tick === rested.horizon || tick === rested.horizon + 1)).toEqual([]);
    expect(rested.stood.some((tick) => tick < rested.horizon)).toBe(true);
    expect(rested.stood[rested.stood.length - 1]).toBeGreaterThan(rested.horizon);
  }, 300_000);

  it('the same while its owner flies another ship about the Moon on a clock of her own:the ship runs in its own island about the Earth on that clock, the owner\'s rails warp is bounded by it and the limit names the craft, and she has it back when the run is over', async () => {
    const rg = await hostRig();
    const seen = islandsOf(rg);
    const moon = rg.system.body(rg.moon);
    // ann flies a capsule about the Moon, on a clock of her own at twice real time (physics warp: it paces what she leaves).
    const lunar = orbiter(rg.defs, 'm', CAPSULE, moon.mu, moon.radius + 100_000);
    for (const c of lunar.crafts) c.ownerId = 'ann';
    rg.u.account('ann');
    rg.host.enter(lunar, rg.moon, rg.u.liveTick());
    const seat = rg.seat('ann', 'm');
    expect(seat.island.bodyId).toBe(rg.moon);
    expect(rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(2) })).toMatchObject({ ok: true, rate: 2 });
    rg.host.settle();
    const clockId = rg.u.pilots.get('ann')!.clockId!;
    expect(clockId).not.toBe('live');
    const clock = rg.u.clocks.get(clockId)!;
    // Another pilot on the live clock; and ann's second ship about the Earth, paced by her clock, sinking toward the air.
    rg.parked('b', 'bob', 3_000_000);
    rg.seat('bob', 'b');
    sinking(rg, 's', 'ann', clockId);
    const rec = rg.u.vessels.get('s')!;
    expect(rec).toMatchObject({ status: 'passive', clockId });

    for (let k = 0; k < 150 && rec.status === 'passive'; k++) await rg.fly(1);
    await rg.fly(2);
    const fate = (): typeof seen.opened => seen.opened.filter((o) => o.reason === 'fate');
    expect(fate()).toHaveLength(1);
    const own = rg.host.islandOfMember('s');
    expect(own, 'the island of its fate holds the ship').not.toBeNull();
    expect(own!.clockId).toBe(clockId);
    expect(own!.island.bodyId).toBe(rg.earth);
    expect(rg.host.islandOfMember('m')!.island.bodyId).toBe(rg.moon);
    expect(rec).toMatchObject({ status: 'unattended', islandId: own!.id, clockId, integrated: true });
    expect(own!.island.member('s')).toMatchObject({ attended: false, tier: 'full', mode: 'integrated' });

    // THE OWNER'S WARP IS BOUNDED BY IT, AND THE LIMIT NAMES THE CRAFT: rails warp is not hers while it flies.
    const asked = rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(1000) });
    rg.host.settle();
    expect(asked.ok).toBe(true);
    expect(asked.rate).toBe(rg.u.rules.time.physicsWarpMax);
    expect(clock.rate).toBe(rg.u.rules.time.physicsWarpMax);
    expect(clock.limitedBy).toMatchObject({ kind: 'physics', vesselIds: ['s'] });
    expect(clock.limitedBy!.text).toBe('Physics warp only: your ship Second is flying unattended about Earth (under acceleration, in an atmosphere or in contact)');
    // Physics warp is hers: both islands go on with her clock, tick for tick, the ship's at full fidelity.
    const steps0 = own!.island.counters.steps;
    const from = own!.island.tick;
    for (let k = 0; k < 30; k++) {
      await rg.fly(1);
      expect(own!.island.tick).toBe(rg.u.tickOf(clock));
      // (Her own craft coasts alone about the Moon: its island rests, behind her clock by less than a look of formation, and is not behind.)
      expect(rg.host.islandOfMember('m')!.behind).toBe(false);
    }
    expect(own!.island.tick - from).toBe(30 * TPS * rg.u.rules.time.physicsWarpMax);
    expect(own!.island.counters.steps - steps0).toBe(own!.island.tick - from);

    // To its fate; then nothing bounds her, and the same request is granted on rails.
    for (let k = 0; k < 400 && !rg.fates.some((f) => f.vesselId === 's'); k++) await rg.fly(1);
    expect(rg.fates.filter((f) => f.vesselId === 's')).toMatchObject([{ reason: 'impact', from: 'island' }]);
    await rg.fly(1);
    expect(fate()).toHaveLength(1);
    expect(rg.host.islands.has(own!.id)).toBe(false);
    const again = rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(1000) });
    rg.host.settle();
    expect(again).toMatchObject({ ok: true });
    expect(again.rate!).toBeGreaterThan(rg.u.rules.time.physicsWarpMax);
    expect(rg.u.pilots.get('ann')!.vesselId).toBe('m');
    rg.host.dispose();
  }, 300_000);

  // A SEAT ENDS A FATE'S UNATTENDED RUN (the lead's decision of 2026-12-03; found by builder F9 over Iapetus: a
  // pilot who took the seat of a craft whose fate had begun sat on the fate's un-paced clock, and the deferred lane
  // flew 35 s of her flight in one 0.1 s slice, into the ground). A craft with a pilot at its levers is attended,
  // and an attended craft has no fate (U13 is the rule of unattended runs; 15.5).
  it('a pilot takes the seat of a craft whose fate has begun on an un-paced clock: the run stops at the island\'s tick as it stands, the clock is hers and paced at 1x from there, no plan carries her island in the deferred lane, a second of up-time is 120 ticks of her island, and no fate is watched while she is aboard; she leaves, and the fate begins again by the ordinary rule', async () => {
    const rg = await hostRig(undefined, { padDuties: false });
    // Ann's capsule, 160 km up and sinking: its coast meets the air some 100 s on. She flies it for a second and leaves the seat.
    // (At 2x she is on a clock of her own, which ends when she leaves: nothing paces the craft then.)
    sinking(rg, 's', 'ann');
    rg.seat('ann', 's');
    expect(rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(2) })).toMatchObject({ ok: true, rate: 2 });
    rg.host.settle();
    await rg.fly(1);
    expect(rg.u.leave('ann').ok).toBe(true);
    rg.host.settle();
    // ITS FATE BEGINS AT ONCE, UN-PACED (5.1: nothing of another owner is within reach of its arc): an island of
    // its own at its horizon, far ahead of the live clock, flown by the deferred lane as fast as the budget allows.
    const rec = rg.u.vessels.get('s')!;
    expect(rec.status, `its row after the leave: clock ${rec.clockId}, head ${rec.headTick}, live ${rg.u.liveTick()}, horizon ${rg.u.chainOf(rec, rec.headTick + 1)?.horizonTick ?? null}`).toBe('unattended');
    const fateClock = rg.u.clocks.get(rec.clockId!)!;
    expect(fateClock).toMatchObject({ kind: 'private', unpaced: true });
    const islandId = rec.islandId!;
    const plan = (): string | undefined => rg.u.plan({ upMs: rg.time.upMs() }, (id) => rg.host.factsOf(id)).find((p) => p.islandId === islandId)?.lane;
    expect(plan()).toBe('deferred');
    await rg.fly(0.3);
    const hosted = rg.host.islands.get(islandId)!;
    expect(hosted.island.member('s')).not.toBeNull();
    const stood = hosted.island.tick;
    expect(stood).toBeGreaterThan(rg.u.liveTick() + 60 * TPS);
    // SHE TAKES THE SEAT AGAIN.
    expect(rg.u.attach('ann', 's')).toMatchObject({ ok: true });
    rg.host.settle();
    const pilot = rg.u.pilots.get('ann')!;
    const clock = rg.u.clocks.get(pilot.clockId!)!;
    // THE CLOCK IS HERS, PACED AT 1x FROM THE ISLAND'S TICK AS IT STANDS: not un-paced, not in the deferred lane.
    expect(clock.unpaced, 'her clock is not un-paced').toBe(false);
    expect(clock).toMatchObject({ kind: 'private', rate: 1, hostAccountId: 'ann' });
    expect(rec).toMatchObject({ status: 'attended', islandId, clockId: clock.id });
    expect(hosted.island.tick, 'the run stopped at the island\'s tick as it stands').toBe(stood);
    expect(Math.floor(rg.u.tickOf(clock))).toBeLessThanOrEqual(stood);
    expect(Math.floor(rg.u.tickOf(clock)), `her clock against the island's tick ${stood} (the directory's record of the island: ${rg.u.islands.get(islandId)?.tick}, the row's head ${rec.headTick})`).toBeGreaterThanOrEqual(stood - 4);
    expect(plan()).not.toBe('deferred');
    expect(hosted.island.member('s')!.pilot).toBe('ann');
    // A SECOND OF UP-TIME IS 120 TICKS OF HER ISLAND (the deferred lane gave it a slice of sim time per pass).
    const from = hosted.island.tick;
    await rg.fly(1);
    expect(hosted.island.tick - from).toBeGreaterThanOrEqual(116);
    expect(hosted.island.tick - from).toBeLessThanOrEqual(120);
    // NO FATE IS WATCHED WHILE SHE IS ABOARD, and her levers are taken.
    expect([...rg.u.fateWatch.values()].some((set) => set.has('s'))).toBe(false);
    expect(rg.host.input('ann', { kind: 'controls', vesselId: 's', controls: controls({ pitch: 0.5 }), sasHold: null }).receipt?.accepted).toBe(true);
    expect(rg.fates).toEqual([]);
    // SHE LEAVES: the craft is in the air by now and is flown on unattended, by the ordinary rule of a leave (U16);
    // nobody is on the clock that paces it, and the executor flies it on (its assertion holds).
    expect(rg.u.leave('ann').ok).toBe(true);
    rg.host.settle();
    expect(['unattended', 'reduced']).toContain(rec.status);
    expect(rg.u.pilots.get('ann')?.vesselId ?? null).toBeNull();
    const again = rg.u.clocks.get(rec.clockId!)!;
    expect(again.members.size).toBe(0);
    const left = rg.host.islandOfMember('s')?.island.tick ?? 0;
    await rg.fly(1);
    const after = rg.host.islandOfMember('s');
    if (after) expect(after.island.tick).toBeGreaterThan(left);
    else expect(rg.fates.map((f) => f.vesselId)).toContain('s');
    rg.host.dispose();
  }, 300_000);

  // THE DIRECTORY'S RECORD OF AN UN-PACED RUN FOLLOWS ITS ISLAND (builder F11; what F10 found and worked round: a
  // report ahead of a clock's schedule was refused, the deferred lane flies a run ahead of its un-paced clock's 1x
  // schedule, so the record stood 21,587 ticks behind the island after three slices and the seat was anchored
  // through a report of the host that a kill between the two lost). An un-paced clock has no schedule to be ahead
  // of: the report is taken, the record is the island's, and the seat is made of records alone.
  it('the record of an un-paced run follows its island (the island\'s tick and the row\'s head, within a control tick, while the island flies minutes ahead of its clock\'s 1x schedule), and A SEAT TAKEN ON THE FATE\'S CRAFT IS THE SAME SEAT AFTER A RESTORE: killed after the seat was carried out, or between the seat and the host\'s carrying it out, the restored universe has her on her own clock at the island\'s tick, at her helm, and a second of up-time is 120 ticks of her island', async () => {
    for (const carried of [true, false]) {
      const rg = await hostRig(undefined, { padDuties: false });
      sinking(rg, 's', 'ann');
      rg.seat('ann', 's');
      expect(rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(2) })).toMatchObject({ ok: true, rate: 2 });
      rg.host.settle();
      await rg.fly(1);
      expect(rg.u.leave('ann').ok).toBe(true);
      rg.host.settle();
      const islandId = rg.u.vessels.get('s')!.islandId!;
      const fateClockId = rg.u.vessels.get('s')!.clockId!;
      expect(rg.u.clocks.get(fateClockId)).toMatchObject({ kind: 'private', unpaced: true });
      await rg.fly(0.3);
      // FLOWN AHEAD OF ITS CLOCK'S SCHEDULE, AND THE RECORD WITH IT.
      const stood = rg.host.islands.get(islandId)!.island.tick;
      expect(stood - rg.u.tickOf(rg.u.clocks.get(fateClockId)!), 'the island against its un-paced clock\'s 1x schedule, ticks').toBeGreaterThan(10 * TPS);
      expect(stood - rg.u.islands.get(islandId)!.tick, 'the island against the directory\'s record of it, ticks').toBeGreaterThanOrEqual(0);
      expect(stood - rg.u.islands.get(islandId)!.tick).toBeLessThan(4);
      expect(stood - rg.u.vessels.get('s')!.headTick, 'the island against its row\'s head, ticks').toBeLessThan(4);
      // SHE TAKES THE SEAT, AND THE PROCESS DIES: after the host carried the seat out, or before it did.
      expect(rg.u.attach('ann', 's')).toMatchObject({ ok: true, clockId: fateClockId });
      if (carried) rg.host.settle();
      const anchored = rg.u.tickOf(rg.u.clocks.get(fateClockId)!);
      expect(stood - anchored, 'her clock against the island at the seat, ticks').toBeGreaterThanOrEqual(0);
      expect(stood - anchored).toBeLessThan(4);
      await rg.restore();
      const label = carried ? 'killed after the seat was carried out' : 'killed between the seat and its carrying out';
      const pilot = rg.u.pilots.get('ann')!;
      expect(pilot, label).toMatchObject({ vesselId: 's', clockId: fateClockId });
      const clock = rg.u.clocks.get(fateClockId)!;
      expect(clock, label).toMatchObject({ kind: 'private', unpaced: false, rate: 1, hostAccountId: 'ann' });
      expect(rg.u.vessels.get('s'), label).toMatchObject({ status: 'attended', islandId, clockId: fateClockId });
      rg.host.settle();
      const hosted = rg.host.islands.get(islandId)!;
      expect(hosted.island.tick, `${label}: the restored island stands where it stood`).toBe(stood);
      expect(stood - rg.u.tickOf(clock), `${label}: her clock against the island, ticks`).toBeGreaterThanOrEqual(0);
      expect(stood - rg.u.tickOf(clock), label).toBeLessThan(4);
      expect(rg.u.plan({ upMs: rg.time.upMs() }, (id) => rg.host.factsOf(id)).find((p) => p.islandId === islandId)?.lane, label).not.toBe('deferred');
      await rg.fly(1);
      expect(hosted.island.member('s')!.pilot, `${label}: she is at her helm`).toBe('ann');
      expect(hosted.island.tick - stood, `${label}: a second of up-time, in ticks of her island`).toBeGreaterThanOrEqual(112);
      expect(hosted.island.tick - stood, label).toBeLessThanOrEqual(120);
      expect(rg.host.input('ann', { kind: 'controls', vesselId: 's', controls: controls({ pitch: 0.5 }), sasHold: null }).receipt?.accepted, label).toBe(true);
      rg.host.dispose();
    }
  }, 300_000);

  it('the scheduler asserts it: a plan that would carry an island with a pilot aboard in the deferred lane throws, in the directory\'s plan and in the executor', async () => {
    const rg = await hostRig(undefined, { padDuties: false });
    sinking(rg, 's', 'ann');
    rg.seat('ann', 's');
    await rg.fly(1);
    // (The state the rule makes impossible, made by hand: her clock marked un-paced under her.)
    const clock = rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!;
    clock.unpaced = true;
    expect(() => rg.u.plan({ upMs: rg.time.upMs() }, (id) => rg.host.factsOf(id))).toThrow(/deferred lane/);
    rg.time.advance(100);
    expect(() => rg.host.run({ upMs: rg.time.upMs() })).toThrow(/deferred lane/);
    clock.unpaced = false;
    rg.host.dispose();
  }, 120_000);
});

// A SHIP THAT WAITS FOR ITS RUN WHEN THE UNIVERSE IS KILLED (builder F5; F4's item 5 (ii), not tested there: "no
// restore point of any suite carries the flag `waiting`"). A far ship waits (`FarObject.waiting`: it stands at its
// entry state, held, until a host has an island fly it) only when its fate is DEFERRED: the directory's timer
// starts every other fate at the horizon, one tick before the far set would make the ship wait. A fate is
// deferred by a reservation (U4, "order against everything else"), and the far set of the ship's pacing clock
// goes on past its entry while an island of ANOTHER clock has the reservation (an island of the pacing clock
// takes the vessel itself out of the far set; an island of another clock holds a copy by value). Here: Zoe's
// ship sinks toward the air on the live clock with nobody aboard; Ann sinks beside it on a clock of her own, two
// seconds ahead, and her island has the ship's reservation. The live clock reaches the ship's entry: its fate is
// deferred, and the far set makes it wait. THE UNIVERSE IS KILLED THERE and made again from its store. Then Ann's
// island is fenced, the reservation ends, and the fate that waited for it begins: the ship is run.
describe('a far ship that waits for its run when the universe is killed is run after the restart: the same fate at the same tick as in the universe that never stopped (15.4, U13, U4)', () => {
  async function flight(kill: boolean): Promise<{ fate: { reason: string; ut: number; latitude: number | null; longitude: number | null; from: string }; openedAt: number; steps: number }> {
    const rg = await hostRig(LENT);
    const seen = islandsOf(rg);
    // Ann sinks toward the air in her capsule, ON A CLOCK OF HER OWN two seconds ahead of the live clock (she
    // warped at 2x for two seconds, and is back at 1x).
    const chaser = orbiter(rg.defs, 'chaser', CAPSULE, rg.mu, rg.leo, { x: -240_000, y: 0, z: 0 }, { x: -200, y: 0, z: 0 });
    for (const c of chaser.crafts) c.ownerId = 'ann';
    rg.u.account('ann');
    rg.host.enter(chaser, rg.earth, rg.u.liveTick());
    rg.seat('ann', 'chaser');
    expect(rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(2) })).toMatchObject({ ok: true, rate: 2 });
    rg.host.settle();
    rg.run(2);
    const clock = rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!;
    expect(clock.id).not.toBe('live');
    expect(rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: 0 })).toMatchObject({ ok: true, rate: 1 });
    rg.host.settle();
    rg.run(0.2);
    expect(rg.u.tickOf(clock) - rg.u.liveTick()).toBe(2 * TPS);
    // Zoe's ship, nobody aboard, paced by the live clock, with its head at the live tick: on Ann's own coast, a
    // hundred metres beside where she was two seconds ago. At Ann's tick it is a hundred metres beside her.
    const hers = rg.host.islandOfMember('chaser')!;
    rg.host.input('ann', { kind: 'command', vesselId: 'chaser', command: { kind: 'lights' } });
    const now = hers.island.stateOf('chaser')!;
    const was = coast(rg, now, hers.island.tick, rg.u.liveTick());
    const vessel = orbiter(rg.defs, 'second', CAPSULE, rg.mu, rg.leo);
    vessel.r = { x: was.r.x, y: was.r.y + 100, z: was.r.z };
    vessel.v = was.v;
    for (const c of vessel.crafts) {
      c.ownerId = 'zoe';
      c.name = 'Second';
    }
    rg.u.account('zoe');
    rg.host.enter(vessel, rg.earth, rg.u.liveTick());
    // Her island, of her clock, holds a COPY of it and has its reservation (it is inside her armed margin); the
    // ship itself stays in the far set of the live clock, which paces it.
    for (let k = 0; k < 100 && rg.u.vessel('second')!.reservation === null; k++) await rg.fly(0.1);
    const islandId = hers.id;
    expect(rg.u.vessel('second')!.reservation).toMatchObject({ islandId, clockId: clock.id, committed: false });
    expect(rg.host.farObject('second')).toMatchObject({ clockId: 'live' });
    // The live clock reaches the ship's entry two seconds after Ann's island has passed it: the directory's timer
    // finds the ship reserved and its fate waits (U4); the far set of the live clock brings the ship to its entry.
    for (let k = 0; k < 2500 && !rg.host.farObject('second')?.object.waiting; k++) await rg.fly(0.1);
    const second = rg.u.vessel('second')!;
    expect(rg.host.farObject('second')?.object.waiting, 'the ship waits for its run').toBe(true);
    expect(second.status).toBe('passive');
    expect(second.reservation).toMatchObject({ islandId, committed: false });
    expect(second.reservation!.clockId).not.toBe('live');
    expect(rg.u.deferred.get('second')).toEqual([{ kind: 'fate' }]);
    expect(seen.opened.filter((o) => o.reason === 'fate')).toHaveLength(0);
    const waitedAt = rg.u.liveTick();
    if (kill) {
      // THE PROCESS DIES AND STARTS AGAIN (a restore that is not exact throws in the rig).
      await rg.restore();
      const again = islandsOf(rg);
      seen.opened = again.opened;
      seen.closed = again.closed;
      expect(rg.u.liveTick()).toBe(waitedAt);
      expect(rg.host.farObject('second')?.object.waiting, 'the restored ship waits for its run').toBe(true);
      expect(rg.u.vessel('second')).toMatchObject({ status: 'passive' });
      expect(rg.u.deferred.get('second')).toEqual([{ kind: 'fate' }]);
    }
    // Ann's island is fenced (its shard is lost; 6.1): the uncommitted reservation ends, the ship is exactly as it
    // was, and the fate that waited for the release begins (U4).
    expect(rg.u.fence(rg.u.vessel('second')!.reservation!.islandId)).not.toBeNull();
    rg.host.settle();
    expect(rg.u.vessel('second')!.reservation).toBeNull();
    for (let k = 0; k < 900 && !rg.fates.some((f) => f.vesselId === 'second'); k++) await rg.fly(1);
    const fates = rg.fates.filter((f) => f.vesselId === 'second');
    expect(fates).toHaveLength(1);
    const run = seen.opened.filter((o) => o.reason === 'fate');
    expect(run.length).toBeGreaterThanOrEqual(1);
    const fate = fates[0]!;
    const out = { fate: { reason: fate.reason, ut: fate.ut, latitude: fate.latitude ?? null, longitude: fate.longitude ?? null, from: fate.from }, openedAt: waitedAt, steps: Math.round(fate.ut * TPS) };
    rg.host.dispose();
    return out;
  }

  it('killed while it waited, restored, run: its fate is the simulation\'s own, at the tick and the place of the flight that was never stopped', async () => {
    const never = await flight(false);
    const restored = await flight(true);
    expect(never.fate.from).toBe('island');
    expect(['impact', 'burnedUp']).toContain(never.fate.reason);
    expect(restored.openedAt).toBe(never.openedAt);
    expect(restored.fate).toEqual(never.fate);
    expect(restored.steps).toBe(never.steps);
  }, 600_000);
});
