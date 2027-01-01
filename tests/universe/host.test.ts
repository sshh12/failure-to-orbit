/**
 * E of the package on REAL ISLANDS: the directory's effects carried
 * out by `UniverseHost`, the scheduler's plan and its executor, every input acknowledged with its applied
 * tick, the journal with the landing tick of every rails advance, and a replay from a checkpoint that
 * reproduces the island hash, reservation results and timer-derived inputs included.
 */
import { describe, expect, it } from 'vitest';
import { MAX_PHYSICS_WARP_INDEX, WARP_LEVELS } from '@/core/contracts/defs';
import { v3 } from '@/core/math/vec3';
import { replayJournal } from '@/universe/host';
import { controls } from '../unit/sim-island/helpers';
import { aboutBody, EPOCH, pick, rulesWith, TPS, LENT } from './fixtures';
import { FERRY, hostRig } from './hostRig';

describe('UniverseHost: the island lifecycle behind the effects (6.1)', () => {
  it('a seat opens a real island about the vessel at the tick; the vessel moves into it by value and is attended', async () => {
    const rg = await hostRig();
    const { rec, vessel } = rg.ship('alpha', 'ann');
    expect(rec.status).toBe('passive');
    expect(rg.host.islands.size).toBe(0);
    expect(rg.host.farObject('alpha')?.object.vessel).toBe(vessel);
    const seat = rg.seat('ann', 'alpha');
    expect(seat.island.tick).toBe(EPOCH);
    const m = seat.island.member('alpha')!;
    expect(m.vessel).toBe(vessel);
    expect(m.attended).toBe(true);
    expect(m.pilot).toBe('ann');
    expect(rg.host.farObject('alpha')).toBeNull();
    expect(rg.u.vessel('alpha')!.status).toBe('attended');
    expect(rg.u.vessel('alpha')!.holder).toEqual({ kind: 'island', islandId: seat.islandId });
  });

  it('an attended vessel at 1x is in an island in its rails state: the executor advances it to its clock at no step cost, and the row follows the report', async () => {
    const rg = await hostRig();
    rg.ship('alpha', 'ann');
    const { island, islandId } = rg.seat('ann', 'alpha');
    rg.run(60);
    expect(island.tick).toBe(EPOCH + 60 * TPS);
    expect(island.tick).toBe(rg.u.liveTick());
    expect(island.counters.steps).toBeLessThan(TPS);
    expect(island.counters.railsAdvances).toBeGreaterThan(0);
    // IT RESTS BETWEEN THE LOOKS OF FORMATION (`UniverseHost.rests`): one landing per `claim.neighbourRefresh`, not one per pass of the executor.
    expect(island.counters.railsAdvances).toBe(Math.round(60 / rg.u.rules.claim.neighbourRefresh));
    // THE ROW HOLDS THE CONIC IT COASTS ON (a report that does not move a member on rails leaves its row as it is):
    // at the island's tick that conic puts the centre of mass where the island has the craft.
    const row = rg.u.vessel('alpha')!;
    expect(row.headTick).toBeLessThanOrEqual(island.tick);
    const s = island.stateOf('alpha')!;
    const on = aboutBody(rg, row, island.tick)!;
    // (The row holds the centre of mass; the origin is within the vessel of it.)
    expect(v3.dist(on.r, s.r)).toBeLessThan(20);
    // Every rails advance is in the journal with the tick it landed on.
    const advances = rg.journal(islandId).filter((r) => r.kind === 'advance');
    expect(advances.length).toBe(island.counters.railsAdvances);
    expect(advances[advances.length - 1]!.tick).toBe(island.tick);
  });

  it('every input is acknowledged with the tick it was applied at: at its stamp when it arrives before the island steps it, at the island tick when late, dropped beyond clock + round trip', async () => {
    const rg = await hostRig();
    rg.ship('ferry', 'ann', v3.zero(), v3.zero(), FERRY);
    const { island } = rg.seat('ann', 'ferry');
    rg.run(1);
    // (The pilot stamps with its clock. The ferry coasts alone: its island rests behind the clock and is brought to it by the first input.)
    const now = rg.u.liveTick();
    expect(island.tick).toBeLessThan(now);
    const ahead = rg.host.input('ann', { kind: 'controls', vesselId: 'ferry', controls: controls({ throttle: 1 }), sasHold: null }, now + 12);
    expect(ahead.acceptance).toEqual({ accepted: true, appliedTick: now + 12, retimed: false });
    const late = rg.host.input('ann', { kind: 'command', vesselId: 'ferry', command: { kind: 'lights' } }, now - 30);
    expect(late.acceptance).toEqual({ accepted: true, appliedTick: now, retimed: true });
    const beyond = rg.host.input('ann', { kind: 'controls', vesselId: 'ferry', controls: controls(), sasHold: null }, now + Math.round(rg.u.rules.time.roundTripAllowance * TPS) + 1);
    expect(beyond.acceptance).toEqual({ accepted: false, reason: 'beyondClock' });
    expect(rg.acks.map((a) => [a.seq, a.stampTick, a.appliedTick])).toEqual([
      [1, now + 12, now + 12],
      [2, now - 30, now],
    ]);
    // The queued input is applied AT its tick: the rails advance lands there, and the burn is integrated from there.
    rg.run(1);
    const rows = rg.journal(rg.u.vessel('ferry')!.islandId!);
    expect(rows.some((r) => r.kind === 'advance' && r.tick === now + 12)).toBe(true);
    expect(island.seatOf('ann')!.controls.throttle).toBe(1);
    expect(island.mustIntegrate()).toBe(true);
    expect(rg.u.vessel('ferry')!.integrated).toBe(true);
  });

  it('on a clock that runs faster a lever that had the same way to go is taken too: a round trip is more ticks there', async () => {
    const rg = await hostRig();
    rg.parked('ann-1', 'ann', 0, EPOCH + 3600 * TPS);
    rg.seat('ann', 'ann-1');
    const clock = rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!;
    const rate = WARP_LEVELS[MAX_PHYSICS_WARP_INDEX]!;
    expect(rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: MAX_PHYSICS_WARP_INDEX })).toMatchObject({ ok: true, rate });
    rg.run(1);
    const way = Math.round(rg.u.rules.time.roundTripAllowance * TPS * rate);
    const lever = (stamp: number) => rg.host.input('ann', { kind: 'controls', vesselId: 'ann-1', controls: controls({ throttle: 1 }), sasHold: null }, stamp).acceptance;
    const now = rg.u.tickOf(clock);
    expect(lever(now + way + 1)).toEqual({ accepted: false, reason: 'beyondClock' });
    expect(lever(now + way)).toEqual({ accepted: true, appliedTick: now + way, retimed: false });
  });

  it('a replay of the journal on a checkpoint reproduces the island hash: controls, a command, timer-derived inputs and rails landings', async () => {
    const rg = await hostRig();
    rg.ship('ferry', 'ann', v3.zero(), v3.zero(), FERRY);
    const { island, islandId } = rg.seat('ann', 'ferry');
    rg.run(2);
    const checkpoint = rg.host.checkpoint(islandId)!;
    rg.host.input('ann', { kind: 'command', vesselId: 'ferry', command: { kind: 'sas', on: true } });
    rg.host.input('ann', { kind: 'controls', vesselId: 'ferry', controls: controls({ throttle: 0.6, pitch: 0.2 }), sasHold: null }, island.tick + 8);
    rg.run(3);
    // The socket is lost: the stick is released at once and the engines are shut at the first look at them, both as stamped inputs (U16).
    rg.u.socketLost('ann');
    rg.host.settle();
    expect(island.seatOf('ann')!.controls).toMatchObject({ pitch: 0, throttle: expect.closeTo(0.6, 2) });
    rg.run(rg.u.rules.disconnect.engineCheck + 1);
    expect(island.seatOf('ann')!.controls.throttle).toBe(0);
    rg.u.socketBack('ann');
    rg.host.settle();
    rg.run(5);
    const rows = rg.host.journalOf(islandId, checkpoint.journalIndex);
    const timers = rows.filter((r) => r.kind === 'input' && (r.input as { kind: string }).kind === 'timer').map((r) => (r.input as { timer: string }).timer);
    expect(timers).toEqual(['handsOff', 'enginesOff']);
    expect(rows.some((r) => r.kind === 'advance')).toBe(true);
    expect(rows.some((r) => r.kind === 'step')).toBe(true);
    const replayed = replayJournal(rg.host.islandDeps, checkpoint.bytes, rows);
    expect(replayed.tick).toBe(island.tick);
    expect(replayed.hash()).toBe(island.hash());
  });
});

describe('UniverseHost: the scheduler and its executor (6.2)', () => {
  it('with lagCap 0 every island is in the real-time lane and due at its clock; a held island stays at its tick', async () => {
    const rg = await hostRig();
    rg.ship('alpha', 'ann');
    const { islandId, island } = rg.seat('ann', 'alpha');
    rg.time.advance(1000);
    const [plan] = rg.u.plan({ upMs: rg.time.upMs() }, (id) => rg.host.factsOf(id));
    expect(plan).toMatchObject({ islandId, lane: 'realTime', tick: EPOCH, targetTick: EPOCH + TPS, limitTick: EPOCH + TPS, dueTick: EPOCH + TPS, lagTicks: 0, heldFor: [] });
    // (Held for a pilot who is awaited, as after a restart, 15.4: one whose socket is back is awaited by nothing,
    // and the hold goes where the plan is made: `sessions.releasePilotHold`.)
    rg.u.pilot('ann')!.connected = false;
    // (The record is taken as a rule takes one it changes, `islandRec`: marked, as every change of a record is.)
    rg.u.islandRec(islandId)!.heldFor.add('pilots');
    const [held] = rg.u.plan({ upMs: rg.time.upMs() }, (id) => rg.host.factsOf(id));
    expect(held).toMatchObject({ limitTick: EPOCH, dueTick: EPOCH, heldFor: ['pilots'] });
    rg.host.run({ upMs: rg.time.upMs() });
    expect(island.tick).toBe(EPOCH);
    rg.u.pilot('ann')!.connected = true;
    expect(rg.u.plan({ upMs: rg.time.upMs() }, (id) => rg.host.factsOf(id))[0]).toMatchObject({ limitTick: EPOCH + TPS, heldFor: [] });
    rg.host.run({ upMs: rg.time.upMs() });
    // (It coasts alone: it RESTS until formation must look again, `UniverseHost.rests`, and is not behind; a pilot's
    // input brings it to its clock's tick.)
    expect(island.tick).toBe(EPOCH);
    expect(rg.host.islands.get(islandId)!.behind).toBe(false);
    rg.host.input('ann', { kind: 'command', vesselId: 'alpha', command: { kind: 'lights' } });
    expect(island.tick).toBe(EPOCH + TPS);
  });

  it('with lagCap 2 s a single-owner island trails by min(lagCap, tau / 20), by nothing once tau <= 4 s or under a threshold watch', async () => {
    const rg = await hostRig(rulesWith({ time: { lagCap: 2 } }));
    rg.ship('alpha', 'ann');
    const { islandId } = rg.seat('ann', 'alpha');
    rg.time.advance(10_000);
    const facts = rg.host.factsOf(islandId)!;
    const planWith = (over: Partial<typeof facts>): ReturnType<typeof rg.u.plan>[number] => rg.u.plan({ upMs: rg.time.upMs() }, () => ({ ...facts, ...over }))[0]!;
    const target = EPOCH + 10 * TPS;
    expect(planWith({ tau: null })).toMatchObject({ lane: 'trailing', lagTicks: 2 * TPS, dueTick: target - 2 * TPS, targetTick: target });
    expect(planWith({ tau: 30 })).toMatchObject({ lane: 'trailing', lagTicks: Math.floor((30 / 20) * TPS), dueTick: target - Math.floor((30 / 20) * TPS) });
    expect(planWith({ tau: 100 })).toMatchObject({ lagTicks: 2 * TPS });
    expect(planWith({ tau: 4 })).toMatchObject({ lagTicks: 0, dueTick: target });
    expect(planWith({ tau: 30, thresholdWatch: true })).toMatchObject({ lagTicks: 0, dueTick: target });
    expect(planWith({ tau: 30, inContact: true })).toMatchObject({ lane: 'realTime', lagTicks: 0 });
  });

  it('with lagCap 2 s an island that holds a second owner\'s vessel is in the real-time lane, and one that has one near measures tau itself', async () => {
    const rg = await hostRig(rulesWith({ time: { lagCap: 2 } }));
    rg.ship('alpha', 'ann');
    rg.ship('bravo', 'bob', { x: 0, y: 300, z: 0 });
    const { islandId, island } = rg.seat('ann', 'alpha');
    // Before the first control tick nothing is admitted; bravo stands 300 m off, inside the join distance: tau is 0, so is the lag.
    expect(rg.host.factsOf(islandId)!.tau).toBe(0);
    expect(rg.u.plan({ upMs: rg.time.upMs() + 1000 }, (id) => rg.host.factsOf(id))[0]).toMatchObject({ lane: 'trailing', lagTicks: 0 });
    // Another rig: a stranger closing at 20 m/s from 6 km is some minutes from the join distance, and the lag is a twentieth of that.
    const far = await hostRig(rulesWith({ time: { lagCap: 2 } }));
    far.ship('alpha', 'ann');
    far.ship('carol', 'cat', { x: 0, y: 6000, z: 0 }, { x: 0, y: -20, z: 0 });
    const seat = far.seat('ann', 'alpha');
    const tau = far.host.factsOf(seat.islandId)!.tau!;
    expect(tau).toBeGreaterThan(4);
    expect(tau).toBeLessThan(250);
    expect(far.u.plan({ upMs: far.time.upMs() + 60_000 }, (id) => far.host.factsOf(id))[0]).toMatchObject({ lane: 'trailing', lagTicks: Math.floor(Math.min(2, tau / 20) * TPS) });
    rg.run(1);
    expect(rg.u.islands.get(islandId)!.copies.has('bravo')).toBe(true);
    expect(island.member('bravo')?.admittedFromHead).toBe(EPOCH);
    expect(rg.u.plan({ upMs: rg.time.upMs() }, (id) => rg.host.factsOf(id))[0]).toMatchObject({ lane: 'realTime', lagTicks: 0 });
  });

  it('an island that cannot hold its clock is behind (U18): it dilates onto a clock of its own and nothing else is touched; it is never refused its steps', async () => {
    const rg = await hostRig();
    rg.ship('ferry', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.ship('other', 'bob', { x: 0, y: 500_000, z: 0 });
    const a = rg.seat('ann', 'ferry');
    const b = rg.seat('bob', 'other');
    rg.host.input('ann', { kind: 'controls', vesselId: 'ferry', controls: controls({ throttle: 1 }), sasHold: null });
    // The executor has six steps per tenth of a second for an island that needs twelve.
    rg.run(2, { maxSteps: 6 });
    const clock = rg.u.clocks.get(rg.u.islands.get(a.islandId)!.clockId)!;
    expect(clock.behind).toBe(true);
    expect(clock.id).not.toBe('live');
    // THE HOST RUNS IT ON THAT CLOCK (found by the second lane of the fuzzer, seed 75: "island i2 is on c12; the
    // host runs it on live"): the far set it steps with, the islands it may merge with and the copies it is given
    // by value are those of the clock the directory has it on, not of the clock it left.
    expect(rg.host.islands.get(a.islandId)!.clockId).toBe(clock.id);
    expect(pick(rg.seen, 'notice').some((n) => n.notice === 'behind' && n.accountIds.includes('ann'))).toBe(true);
    expect(a.island.tick).toBeLessThan(rg.u.liveTick());
    // The other island is on the live clock still, and at it.
    expect(rg.u.islands.get(b.islandId)!.clockId).toBe('live');
    // (It coasts alone: it rests behind the live clock by less than a look of formation, and is not behind.)
    expect(rg.host.islands.get(b.islandId)!.behind).toBe(false);
    expect(rg.u.liveTick() - b.island.tick).toBeLessThanOrEqual(rg.u.rules.claim.neighbourRefresh * TPS);
  });
});

describe('UniverseHost: a held island asks (U4)', () => {
  // FOUND BY THE SECOND LANE OF THE FUZZER (seed 162: an attended island on the live clock 36 s behind it, "held for
  // [reservation]", its copies never asked for). A ship parked a few seconds AHEAD of a pilot's clock, 150 m from
  // her: when her clock reaches its head it is admitted inside the armed margin, which holds the island (U4). When
  // that falls on the last control tick of an executor pass, the next plan does not move the held island, no step
  // reports, and nobody asks: THE ISLAND STOOD AT THAT TICK FOR GOOD, its pilot aboard.
  it('a ship whose head a pilot\'s clock reaches inside her armed margin holds her island for its reservation at that tick, and the island asks, is answered and goes on: it never stands still', async () => {
    for (const burning of [false, true]) {
      const rg = await hostRig();
      rg.parked('ann-1', 'ann', 0, undefined, FERRY);
      const { islandId, island } = rg.seat('ann', 'ann-1');
      rg.run(1);
      if (burning) rg.host.input('ann', { kind: 'controls', vesselId: 'ann-1', controls: controls({ throttle: 0.01 }), sasHold: null });
      rg.run(0.5);
      // Its head falls on the end of a pass of the executor (a tenth of a second is twelve ticks).
      const head = rg.u.liveTick() + 2 * TPS + 12;
      rg.parked('parked', 'own', 150, head);
      const rec = rg.u.islands.get(islandId)!;
      let heldAt: number | null = null;
      for (let k = 0; k < 60; k++) {
        rg.run(0.1);
        // The island is at its clock after every pass: held or not, it never falls behind.
        expect(island.tick).toBe(rg.u.liveTick());
        if (heldAt === null && rec.heldFor.has('reservation')) heldAt = island.tick;
      }
      // It WAS held, at the tick its clock reached the head, with the copy unreserved in the Armed tier...
      expect(heldAt).toBe(head);
      // ...and the pass after that it had asked: one grant, at that tick, and the head of the parked ship where it was.
      expect([...rec.copies.values()].map((c) => [c.vesselId, c.reservation])).toEqual([['parked', 'granted']]);
      expect(rec.heldFor.size).toBe(0);
      expect(rg.storage.writes('reservation').map((w) => [w.vesselId, w.result, w.tick])).toEqual([['parked', 'granted', head]]);
      expect(rg.u.vessel('parked')!.headTick).toBe(head);
      expect(rg.u.clocks.get(rec.clockId)!.behind).toBe(false);
    }
  });
});

describe('UniverseHost: a jump (U8) on real islands', () => {
  // FOUND BY BUILDER 3D with this sequence (a pilot between two parked ships jumps ten minutes): the directory
  // held the island at the tick of the jump while the real island still stood where it left, and the executor
  // brought it forward tick by tick, forming at every tick: it admitted and reserved the parked ships beside the
  // island where it WAS under the window of the tick it was GOING to (a grant and a release per control tick,
  // 146,000 journal rows in the first 140 s of the ten minutes; days ahead it did not end).
  it('the island lands at the tick of the jump on rails, in one advance, before it is reported or formed: nothing is admitted, reserved or stepped in between', async () => {
    const rg = await hostRig(LENT);
    rg.parked('mal-1', 'mal', 0);
    rg.parked('p1', 'own1', 150);
    rg.parked('p2', 'own2', -150);
    const first = rg.seat('mal', 'mal-1');
    rg.run(21);
    // Both parked ships are inside the armed margin: admitted and reserved at the first tick, stepped beside the pilot since.
    expect([...rg.u.islands.get(first.islandId)!.copies.values()].map((c) => [c.vesselId, c.reservation])).toEqual([['p1', 'granted'], ['p2', 'granted']]);
    const left = first.island.tick;
    expect(left).toBe(EPOCH + 21 * TPS);
    const to = left + 600 * TPS;
    expect(rg.u.timeRequest('mal', left, { kind: 'jumpToTick', tick: to })).toMatchObject({ ok: true });
    // The pilot's craft forked onto a clock of its own (it was on the live clock): the island it left dissolved and
    // its two grants ended there. The directory holds the new island at the tick of the jump already.
    rg.host.settle();
    const islandId = rg.u.vessel('mal-1')!.islandId!;
    expect(islandId).not.toBe(first.islandId);
    expect(rg.host.islands.has(first.islandId)).toBe(false);
    expect(rg.u.islands.get(islandId)!.tick).toBe(to);
    const hosted = rg.host.islands.get(islandId)!;
    expect(hosted.island.tick).toBe(left);
    expect(hosted.island.members.map((m) => m.vessel.id)).toEqual(['mal-1']);
    // The pilot came with its craft, by value (6.1): at the helm of an attended member, as in the island it left.
    // (Before the fix the craft went through the far set, because the new island was held at another tick: it
    // arrived with nobody aboard, and formation then parted from everything it had just admitted, every tick.)
    expect(hosted.island.member('mal-1')).toMatchObject({ attended: true, pilot: 'mal' });
    expect(hosted.island.seatOf('mal')?.vesselId).toBe('mal-1');
    // ONE call of the executor, a tenth of a second of up-time later.
    rg.run(0.1);
    const clock = rg.u.clocks.get(rg.u.islands.get(islandId)!.clockId)!;
    expect(hosted.island.tick).toBe(rg.u.tickOf(clock));
    expect(hosted.island.tick).toBe(to + 0.1 * TPS);
    // The journal of the island: opened with the craft at the tick it left, then ONE advance that lands on the tick
    // of the jump, and only there the parked ships (which are where their coasts put them ten minutes later).
    const rows = rg.journal(islandId);
    const landing = rows.findIndex((r) => r.kind === 'advance');
    expect(rows[landing]!.tick).toBe(to);
    expect(rows.slice(0, landing).filter((r) => r.kind === 'step' || r.kind === 'advance')).toEqual([]);
    const adds = rows.filter((r) => r.kind === 'add').map((r) => [(r.input as { vesselId: string }).vesselId, r.tick]);
    expect(adds).toEqual([['mal-1', left], ['p1', to], ['p2', to]]);
    expect(rows.length).toBeLessThan(60);
    expect(hosted.island.counters.steps).toBeLessThanOrEqual(0.1 * TPS);
    // The grants, in order: at the first tick, released where the island left, and again where it landed. Nothing between.
    // (The batch of what was decided so far: the host makes its own at its cadence, `CheckpointCadence.eventTicks`.)
    rg.u.flush();
    expect(rg.storage.writes('reservation').map((w) => [w.vesselId, w.result, w.tick])).toEqual([
      ['p1', 'granted', EPOCH],
      ['p2', 'granted', EPOCH],
      ['p1', 'released', left],
      ['p2', 'released', left],
      ['p1', 'granted', to],
      ['p2', 'granted', to],
    ]);
    // The heads of the parked ships never moved, and the three are as far apart as they were.
    expect(rg.u.vessel('p1')!.headTick).toBe(EPOCH);
    expect(rg.u.vessel('p2')!.headTick).toBe(EPOCH);
    const at = (id: string) => hosted.island.stateOf(id)!.r;
    expect(Math.abs(v3.dist(at('p1'), at('mal-1')) - 150)).toBeLessThan(0.01);
    expect(Math.abs(v3.dist(at('p2'), at('mal-1')) - 150)).toBeLessThan(0.01);
    // Days are one advance too.
    const far = hosted.island.tick + 29 * 86400 * TPS;
    expect(rg.u.timeRequest('mal', hosted.island.tick, { kind: 'jumpToTick', tick: far })).toMatchObject({ ok: true });
    rg.run(0.1);
    expect(hosted.island.tick).toBe(far + 0.1 * TPS);
    expect(rg.journal(islandId).length).toBeLessThan(120);
    expect(Math.abs(v3.dist(at('p1'), at('mal-1')) - 150)).toBeLessThan(0.5);
  });

  // FOUND BY BUILDER 3D (the second lane's check that a seated pilot is at the helm of an attended member): a craft
  // the directory held with its pilot aboard came back into an island with nobody at the helm. Above the physics
  // warp it cruises on rails outside every island; on its way onto another clock it enters an island that stands
  // at another tick. The pilot's commands were acknowledged and applied to nothing.
  it('a pilot is at the helm again when its craft comes back into an island: after a rails warp (U7) and after a jump onto another pilot\'s clock, with what it had latched', async () => {
    const rg = await hostRig();
    rg.parked('mal-1', 'mal', 0);
    // Another pilot an hour ahead on a clock of her own, 6 km behind on the orbit (outside the join distance).
    rg.parked('kim-1', 'kim', -6000, EPOCH + 3600 * TPS);
    rg.seat('mal', 'mal-1');
    const kim = rg.seat('kim', 'kim-1');
    expect(kim.clockId).not.toBe('live');
    rg.run(2);
    rg.host.input('mal', { kind: 'reference', vesselId: 'mal-1', reference: 'orbit' });
    const helm = () => {
      const h = rg.host.islandOfMember('mal-1');
      return h ? { clockId: h.clockId, tick: h.island.tick, attended: h.island.member('mal-1')!.attended, pilot: h.island.member('mal-1')!.pilot, seat: h.island.seatOf('mal') } : null;
    };
    expect(helm()).toMatchObject({ clockId: 'live', attended: true, pilot: 'mal', seat: { vesselId: 'mal-1', reference: 'orbit' } });
    // Rails warp: above the physics warp the craft is the directory's, on no island.
    const warp = rg.u.timeRequest('mal', rg.u.liveTick(), { kind: 'setRate', warpIndex: 7 });
    expect(warp.ok).toBe(true);
    expect(warp.rate!).toBeGreaterThan(rg.u.rules.time.physicsWarpMax);
    rg.run(1);
    expect(rg.u.vessel('mal-1')!.status).toBe('cruising');
    expect(helm()).toBeNull();
    const clock = rg.u.clocks.get(rg.u.pilots.get('mal')!.clockId!)!;
    // Back to 1x: in an island before a control input is accepted (U7), its pilot at the helm, the reference as it was.
    expect(rg.u.timeRequest('mal', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: 0 })).toMatchObject({ ok: true, rate: 1 });
    rg.run(1);
    expect(rg.u.vessel('mal-1')!.status).toBe('attended');
    // (The craft coasts alone: its island rests behind its clock by less than a look of formation.)
    expect(helm()).toMatchObject({ clockId: clock.id, attended: true, pilot: 'mal', seat: { vesselId: 'mal-1', reference: 'orbit' } });
    expect(helm()!.tick).toBeLessThanOrEqual(rg.u.tickOf(clock));
    const sas = rg.host.input('mal', { kind: 'command', vesselId: 'mal-1', command: { kind: 'sas', on: true } });
    expect(sas.receipt?.outcome).toMatchObject({ ok: true, vesselId: 'mal-1' });
    // Onto the other pilot's clock, most of an hour ahead: an island of its own there (6 km apart), the pilot at the helm.
    rg.run(11);
    const kimClock = rg.u.clocks.get(kim.clockId)!;
    expect(rg.u.tickOf(kimClock)).toBeGreaterThan(rg.u.tickOf(clock) + 600 * TPS);
    expect(rg.u.timeRequest('mal', rg.u.tickOf(clock), { kind: 'jumpToClock', clockId: kim.clockId })).toMatchObject({ ok: true });
    rg.run(1);
    expect(helm()).toMatchObject({ clockId: kim.clockId, attended: true, pilot: 'mal', seat: { vesselId: 'mal-1', reference: 'orbit' } });
    expect(helm()!.tick).toBeLessThanOrEqual(rg.u.tickOf(kimClock));
    expect(rg.host.input('mal', { kind: 'command', vesselId: 'mal-1', command: { kind: 'rcs', on: true } }).receipt?.outcome).toMatchObject({ ok: true });
    // One who leaves while the directory holds the craft is not seated when it is taken out again by its next pilot.
    expect(rg.u.timeRequest('mal', rg.u.tickOf(kimClock), { kind: 'setRate', warpIndex: 7 }).ok).toBe(true);
    rg.run(1);
    rg.u.leave('mal');
    rg.host.settle();
    expect(rg.u.vessel('mal-1')!.status).toBe('passive');
    const again = rg.seat('mal', 'mal-1');
    expect(again.island.member('mal-1')).toMatchObject({ attended: true, pilot: 'mal' });
    const seats = rg.journal(again.islandId).filter((r) => r.kind === 'input' && (r.input as { kind: string }).kind === 'station');
    expect(seats).toHaveLength(1);
  });

  // FOUND BY THE SECOND LANE OF THE FUZZER (seed 105: "island i5 holds a copy of s6 for the directory and not in
  // the island"): an owner took the seat of her parked ship while an island of ANOTHER clock held a copy of it.
  // The host gave her the COPY (made by value for that island, at that island's tick) as her vessel, and the
  // vessel itself stayed where the live clock keeps it: two of one ship.
  it('an owner who takes the seat of her parked ship flies THE ship, not the copy an island of another clock holds of it (U4: copies are by value)', async () => {
    const rg = await hostRig(LENT);
    const hers = rg.parked('ann-1', 'ann', 600);
    // A visitor a minute ahead on a clock of his own, 600 m from her ship: inside the join distance, outside the armed margin.
    rg.parked('bob-1', 'bob', 0, EPOCH + 60 * TPS);
    const bob = rg.seat('bob', 'bob-1');
    rg.run(1);
    expect(bob.clockId).not.toBe('live');
    const copy = bob.island.member('ann-1')!;
    expect(copy.vessel).not.toBe(hers.vessel);
    expect(rg.u.islands.get(bob.islandId)!.copies.get('ann-1')?.reservation).toBe('none');
    const ann = rg.seat('ann', 'ann-1');
    expect(ann.clockId).toBe('live');
    // Her island holds the vessel itself, at the live tick; nothing of it is left outside.
    expect(ann.island.member('ann-1')!.vessel).toBe(hers.vessel);
    expect(ann.island.tick).toBe(rg.u.liveTick());
    expect(rg.host.farObject('ann-1')).toBeNull();
    rg.run(1);
    // The visitor's island has let its copy go (the ship is attended on another clock: an echo for him), and each island holds what the directory says.
    expect(bob.island.member('ann-1')).toBeNull();
    expect(rg.u.islands.get(bob.islandId)!.copies.has('ann-1')).toBe(false);
    expect(ann.island.members.map((m) => m.vessel.id)).toEqual(['ann-1']);
    expect(bob.island.members.map((m) => m.vessel.id)).toEqual(['bob-1']);
    expect(ann.island.member('ann-1')).toMatchObject({ attended: true, pilot: 'ann' });
  });
});
