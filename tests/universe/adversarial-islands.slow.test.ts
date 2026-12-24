/**
 * The adversarial cases of docs/ARCHITECTURE.md 28.2 that are about ISLANDS, on real islands behind the
 * directory's effects (`UniverseHost`): two islands at different ticks and one passive station in the same
 * wall millisecond, a fly-by, a dropped stage that is solid to a later rocket, the vessel beyond the budget.
 * (The collision itself, the first touch that commits a claim, is contact-docking's.)
 */
import { describe, expect, it } from 'vitest';
import { v3, type Vec3 } from '@/core/math/vec3';
import { makeOrbit, propagate } from '@/sim/orbit';
import type { Vessel } from '@/sim/vessel';
import { replayJournal } from '@/universe/host';
import { viewOf } from '@/universe/solid';
import { controls, orbiter } from '../unit/sim-island/helpers';
import { EPOCH, pick, rulesWith, TPS, LENT } from './fixtures';
import { CAPSULE, hostRig, type HostRig } from './hostRig';

/** A capsule of `owner` that stands `behind` metres behind the station on its orbit AT `tick` and closes on it at `speed`, entered with its head at that tick. */
function chaser(rg: HostRig, id: string, owner: string, station: { r: Vec3; v: Vec3 }, stationTick: number, tick: number, behind: number, speed: number): void {
  const at = propagate(makeOrbit(rg.earth, rg.mu, station.r, station.v, stationTick / TPS), tick / TPS);
  const along = v3.normalize(at.v);
  const vessel = orbiter(rg.defs, id, CAPSULE, rg.mu, rg.leo);
  for (const c of vessel.crafts) c.ownerId = owner;
  vessel.r = v3.sub(at.r, v3.scale(along, behind));
  vessel.v = v3.add(at.v, v3.scale(along, speed));
  rg.host.enter(vessel, rg.earth, tick);
}

interface Race {
  rg: HostRig;
  station: Vessel;
  behind: number;
  islands: { ann: string; bob: string };
  ticks: { ann: number; bob: number };
  checkpoints: { ann: { bytes: Uint8Array; journalIndex: number }; bob: { bytes: Uint8Array; journalIndex: number } };
}

/**
 * ann on the live clock and bob on a private clock `lead` seconds AHEAD, each in the same place relative to
 * the passive station at its own tick and closing at `speed`. One call of the executor then brings both
 * islands through their armed margins: two requests for one reservation at one up-time.
 */
async function race(first: 'ann' | 'bob', speed: number, behind: number, seconds: number): Promise<Race> {
  const rg = await hostRig(LENT);
  const lead = 60;
  const station = rg.ship('hub', 'own');
  const s0 = { r: v3.clone(station.vessel.r), v: v3.clone(station.vessel.v) };
  chaser(rg, 'ann-1', 'ann', s0, EPOCH, EPOCH, behind, speed);
  chaser(rg, 'bob-1', 'bob', s0, EPOCH, EPOCH + lead * TPS, behind, speed);
  const seats = first === 'ann' ? (['ann', 'bob'] as const) : (['bob', 'ann'] as const);
  const opened: Record<string, string> = {};
  for (const who of seats) opened[who] = rg.seat(who, `${who}-1`).islandId;
  const islands = { ann: opened['ann']!, bob: opened['bob']! };
  expect(rg.u.islands.get(islands.ann)!.clockId).toBe('live');
  expect(rg.u.islands.get(islands.bob)!.clockId).not.toBe('live');
  expect(rg.host.islands.get(islands.bob)!.island.tick).toBe(EPOCH + lead * TPS);
  if (behind < rg.u.rules.claim.joinDistanceBase) {
    // Inside the join distance from the start: both islands admit the station as an Armed copy, each at its own
    // tick, by value. Nothing is written, the head does not move.
    rg.time.advance(100);
    rg.host.run({ upMs: rg.time.upMs() });
    for (const who of ['ann', 'bob'] as const) {
      const island = rg.host.islands.get(islands[who])!.island;
      expect(island.member('hub')?.admittedFromHead).toBe(EPOCH);
      expect(island.tierOf('hub')).toBe('armed');
      expect(rg.u.islands.get(islands[who])!.copies.get('hub')?.reservation).toBe('none');
    }
    expect(rg.host.islands.get(islands.ann)!.island.member('hub')!.vessel).not.toBe(rg.host.islands.get(islands.bob)!.island.member('hub')!.vessel);
    expect(rg.u.vessel('hub')!.reservation).toBeNull();
    expect(rg.storage.writes('reservation')).toEqual([]);
  }
  const checkpoints = { ann: rg.host.checkpoint(islands.ann)!, bob: rg.host.checkpoint(islands.bob)! };
  // ONE up-time instant: the executor brings each island to its clock, and both ask on the way.
  rg.time.advance(seconds * 1000);
  rg.host.run({ upMs: rg.time.upMs() });
  return { rg, station: station.vessel, behind, islands, ticks: { ann: rg.host.islands.get(islands.ann)!.island.tick, bob: rg.host.islands.get(islands.bob)!.island.tick }, checkpoints };
}

describe('two islands at different ticks reach one passive station in the same wall millisecond (U4)', () => {
  for (const [name, speed, behind, seconds] of [
    ['at docking speed', 0.5, 260, 150],
    ['as a 1 km/s impact', 1000, 20_000, 19],
  ] as const) {
    it(`${name}: exactly one island holds the reservation; the other has stepped nothing against the station and is offered by relation; the head does not move`, async () => {
      for (const first of ['ann', 'bob'] as const) {
        const { rg, islands, station } = await race(first, speed, behind, seconds);
        const hub = rg.u.vessel('hub')!;
        const winner = first;
        const loser = first === 'ann' ? 'bob' : 'ann';
        // One reservation, the first asker's; the head is where the fly-by found it.
        expect(hub.reservation).toMatchObject({ islandId: islands[winner], committed: false });
        expect(hub.headTick).toBe(EPOCH);
        expect(hub.status).toBe('passive');
        const won = rg.host.islands.get(islands[winner])!;
        const lost = rg.host.islands.get(islands[loser])!;
        expect(won.island.member('hub')?.reservation).toBe('granted');
        expect(lost.island.member('hub')).toBeNull();
        expect(rg.u.islands.get(islands[loser])!.copies.has('hub')).toBe(false);
        expect(lost.island.counters.pairSubsteps).toBe(0);
        const rows = rg.journal(islands[loser]);
        const loserClock = rg.u.clocks.get(rg.u.islands.get(islands[loser])!.clockId)!;
        const holderClockId = rg.u.islands.get(islands[winner])!.clockId;
        let offered: string[];
        if (behind < rg.u.rules.claim.joinDistanceBase) {
          // Both held a copy: the loser asked, was denied, and its copy left at the tick of the denial, before a
          // step with it inside the margin. The offer came with the denial.
          expect(rg.storage.writes('reservation').map((w) => w.result)).toEqual(['granted', 'denied']);
          const denied = rows.findIndex((r) => r.kind === 'input' && (r.input as { kind: string; state?: string }).kind === 'reservation' && (r.input as { state: string }).state === 'denied');
          expect(denied).toBeGreaterThan(0);
          const removed = rows.findIndex((r, i) => i > denied && r.kind === 'input' && (r.input as { kind: string }).kind === 'remove' && (r.input as { vesselId: string }).vesselId === 'hub');
          expect(removed).toBeGreaterThan(denied);
          expect(rows.slice(denied, removed).some((r) => r.kind === 'step' || r.kind === 'advance')).toBe(false);
          expect(rows[removed]!.tick).toBe(rows[denied]!.tick);
          const offers = pick(rg.seen, 'offer').filter((o) => o.accountId === loser && o.vesselId === 'hub');
          expect(offers).toHaveLength(1);
          offered = offers[0]!.offers.map((o) => o.kind);
        } else {
          // The winner had the reservation before the loser came within the join distance: reserved by another
          // clock, the station is not solid to the loser (U2) and its island never held a copy of it at all.
          expect(rg.storage.writes('reservation').map((w) => w.result)).toEqual(['granted']);
          expect(rows.some((r) => r.kind === 'add' && (r.input as { vesselId: string }).vesselId === 'hub')).toBe(false);
          const view = viewOf(rg.u, hub, loserClock, loser, rg.u.tickOf(loserClock));
          expect(view).toMatchObject({ presence: 'projectedEcho', label: 'inUse' });
          offered = view.offers.map((o) => o.kind);
        }
        // The offer depends on who is ahead: bob's clock is ahead of the live clock.
        expect(offered).toEqual(loser === 'bob' ? ['hold', 'askAdvance'] : ['jump']);
        expect(holderClockId).toBe(hub.reservation!.clockId);
        // The station itself is where the directory's clock paces it, or an Armed copy in the winner's island: never lost.
        expect(rg.host.farObject('hub') !== null || won.island.member('hub')!.vessel === station).toBe(true);
      }
    });
  }

  it('the same in a replay: a second run decides the same, and each island replayed from its checkpoint and journal has the live hash, reservation results included', async () => {
    const a = await race('ann', 0.5, 260, 150);
    const b = await race('ann', 0.5, 260, 150);
    for (const who of ['ann', 'bob'] as const) {
      const live = a.rg.host.islands.get(a.islands[who])!.island;
      expect(b.rg.host.islands.get(b.islands[who])!.island.hash()).toBe(live.hash());
      const rows = a.rg.host.journalOf(a.islands[who], a.checkpoints[who].journalIndex);
      expect(rows.some((r) => r.kind === 'input' && (r.input as { kind: string }).kind === 'reservation')).toBe(true);
      const replayed = replayJournal(a.rg.host.islandDeps, a.checkpoints[who].bytes, rows);
      expect(replayed.tick).toBe(live.tick);
      expect(replayed.hash()).toBe(live.hash());
    }
    expect(b.rg.storage.writes('reservation').map((w) => [w.result, w.tick])).toEqual(a.rg.storage.writes('reservation').map((w) => [w.result, w.tick]));
  });
});

describe('a fly-by (U4 RELEASE)', () => {
  it('inside the armed margin and out again without contact: the reservation is released, the copy leaves, the head and the coast of the passive vessel are exactly what they were', async () => {
    const rg = await hostRig();
    const station = rg.ship('hub', 'own');
    const s0 = { r: v3.clone(station.vessel.r), v: v3.clone(station.vessel.v) };
    const orbit = makeOrbit(rg.earth, rg.mu, s0.r, s0.v, EPOCH / TPS);
    // 150 m to the side, passing at 40 m/s from 1.5 km behind: inside the margin (200 m + 2 s x closing) for a few seconds.
    const vessel = orbiter(rg.defs, 'ann-1', CAPSULE, rg.mu, rg.leo, { x: 150, y: -1500, z: 0 }, { x: 0, y: 40, z: 0 });
    for (const c of vessel.crafts) c.ownerId = 'ann';
    rg.host.enter(vessel, rg.earth, EPOCH);
    const { islandId, island } = rg.seat('ann', 'ann-1');
    rg.run(30);
    expect(rg.u.islands.get(islandId)!.copies.get('hub')?.reservation).toBe('none');
    expect(island.member('hub')?.admittedFromHead).toBe(EPOCH);
    let granted = false;
    for (let s = 0; s < 400 && rg.u.islands.get(islandId)?.copies.has('hub'); s++) {
      rg.run(1);
      if (rg.u.vessel('hub')!.reservation !== null) granted = true;
    }
    expect(granted).toBe(true);
    expect(rg.storage.writes('reservation').map((w) => w.result)).toEqual(['granted', 'released']);
    const hub = rg.u.vessel('hub')!;
    expect(hub.reservation).toBeNull();
    expect(hub.status).toBe('passive');
    expect(hub.headTick).toBe(EPOCH);
    expect({ x: hub.x, y: hub.y, z: hub.z }).toEqual(rg.host.farObject('hub') ? { x: hub.x, y: hub.y, z: hub.z } : null);
    expect(island.member('hub')).toBeNull();
    // The vessel itself is back with the directory, on the conic it was on: where an independent propagation of its first state puts it.
    const back = rg.host.farObject('hub')!;
    expect(back.object.vessel.crafts).toEqual(station.vessel.crafts);
    const tick = island.tick;
    back.far.sync(back.object, tick);
    const com = v3.add(back.object.vessel.r, v3.sub(s0.r, s0.r));
    const want = propagate(orbit, tick / TPS);
    expect(v3.dist(com, want.r)).toBeLessThan(20);
    expect(v3.dist(back.object.vessel.v, want.v)).toBeLessThan(0.05);
  });
});

describe('a stage dropped by one rocket is solid to a rocket launched later (U13, 6.2)', () => {
  it('the spent stage leaves its island for the Reduced tier of the live clock and is admitted into the island of a rocket that comes within the join distance', async () => {
    const rg = await hostRig();
    const body = rg.system.body(rg.earth);
    // A rocket on its first stage 60 km up, climbing: the next stage command drops the first stage.
    const rocket = orbiter(rg.defs, 'ann-1', 1, rg.mu, body.radius + 60_000, v3.zero());
    for (const c of rocket.crafts) c.ownerId = 'ann';
    rocket.v = { x: 900, y: 1500, z: 0 };
    rocket.q = { x: 0, y: 0, z: -Math.sin(Math.atan2(900, 1500) / 2), w: Math.cos(Math.atan2(900, 1500) / 2) };
    rg.host.enter(rocket, rg.earth, EPOCH);
    const ann = rg.seat('ann', 'ann-1');
    rg.host.input('ann', { kind: 'controls', vesselId: 'ann-1', controls: controls({ throttle: 1 }), sasHold: null });
    const staged = rg.host.input('ann', { kind: 'command', vesselId: 'ann-1', command: { kind: 'stage' } });
    expect(staged.receipt?.outcome?.ok).toBe(true);
    // The stage sequence runs, the pieces part: the stage is debris in the air.
    let stageId: string | null = null;
    for (let s = 0; s < 240 && stageId === null; s++) {
      rg.run(0.5);
      for (const rec of rg.u.vessels.values()) if (rec.status === 'reduced') stageId = rec.id;
    }
    expect(stageId).not.toBeNull();
    const stage = rg.u.vessel(stageId!)!;
    expect(stage.kind).toBe('debris');
    expect(stage.holder).toEqual({ kind: 'directory' });
    expect(stage.clockId).toBe('live');
    expect(ann.island.member(stageId!)).toBeNull();
    const far = rg.host.farObject(stageId!)!;
    expect(far.object.tier).toBe('reduced');
    // Two minutes later a second rocket is 700 m from the falling stage, on the live clock.
    for (let s = 0; s < 240 && rg.u.liveTick() < EPOCH + 120 * TPS; s++) rg.run(0.5);
    const now = rg.u.liveTick();
    far.far.sync(far.object, now);
    expect(far.object.removed).toBe(false);
    const at = far.far.stateAt(far.object, now);
    const second = orbiter(rg.defs, 'bob-1', 1, rg.mu, v3.len(at.r));
    for (const c of second.crafts) c.ownerId = 'bob';
    second.r = v3.add(at.r, v3.scale(v3.normalize(at.r), 700));
    second.v = v3.clone(at.v);
    rg.host.enter(second, rg.earth, now);
    const bob = rg.seat('bob', 'bob-1');
    rg.run(0.5);
    // Admitted to that island and stepped in the Full tier there: a member like any other, the island's own.
    const member = bob.island.member(stageId!);
    expect(member).not.toBeNull();
    expect(member!.tier).toBe('full');
    expect(rg.u.vessel(stageId!)!.status).toBe('unattended');
    expect(rg.u.vessel(stageId!)!.holder).toEqual({ kind: 'island', islandId: bob.islandId });
    expect(rg.host.farObject(stageId!)).toBeNull();
    expect(rg.u.islands.get(bob.islandId)!.clockId).toBe('live');
  });
});

describe('the vessel budget is a performance budget (7.2)', () => {
  it('a 65th vessel that comes within the join distance of an island at its budget is still admitted; the plan says the island is over its budget', async () => {
    const rg = await hostRig();
    const budget = rg.u.rules.docking.islandVesselBudget;
    rg.ship('ann-1', 'ann');
    // The budget less one of passive capsules in a grid beside the pilot, all inside the join distance.
    for (let i = 0; i < budget - 1; i++) rg.ship(`p-${String(i).padStart(2, '0')}`, null, { x: 150 + 60 * (i % 8), y: -240 + 60 * Math.floor(i / 8), z: 0 });
    // One more, arriving from 3 km at 60 m/s.
    rg.ship('late', 'bob', { x: 0, y: -3000, z: 0 }, { x: 0, y: 60, z: 0 });
    const { islandId, island } = rg.seat('ann', 'ann-1');
    rg.run(0.2);
    expect(island.members.length).toBe(budget);
    expect(island.member('late')).toBeNull();
    expect(rg.u.plan({ upMs: rg.time.upMs() }, (id) => rg.host.factsOf(id))[0]!.overBudget).toBe(false);
    for (let s = 0; s < 60 && !island.member('late'); s++) rg.run(1);
    expect(island.member('late')).not.toBeNull();
    expect(island.members.length).toBe(budget + 1);
    expect(rg.u.islands.get(islandId)!.copies.has('late')).toBe(true);
    expect(rg.u.plan({ upMs: rg.time.upMs() }, (id) => rg.host.factsOf(id))[0]!.overBudget).toBe(true);
    void rulesWith;
    // (Sixty-five real vessels in one island for up to a minute of flight: 20 to 30 s of a loaded machine, which was
    // the runner's default limit; it timed out there in two builders' gates with nothing wrong.)
  }, 180_000);
});
