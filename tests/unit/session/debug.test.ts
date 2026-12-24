/**
 * THE DEBUG MUTATORS OF A LocalSession OVER THE UNIVERSE (`SessionDebug.setVesselState`, `.setUt`; hand-off
 * 1.G item 1): a teleport and a time jump of vessels the directory holds. The row, the island record, the
 * island and the far set move with the vessel, the live clock's mapping with the clock; the directory is
 * consistent after each (`inconsistencies`); and neither is possible on a universe that is shared.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { CONTROL_TICK_STEPS, type SimSnapshot, type VesselSnapshot } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { v3 } from '@/core/math/vec3';
import { createLocalSession, type LocalUniverseSession } from '@/session';
import { ManualTime } from '@/universe/memory';
import { debugRefusal, debugSetTick, debugSetVesselState } from '@/universe/sessionSupport';
import { orbiter } from '../sim-island/helpers';
import { comState, controls, flatTerrain, loadLibrary, orbitScenario, withScenario } from './fixtures';
import { inconsistencies } from './helpers';

const TPS = 120;
const CAPSULE = 7;
const PILOT = 'local';

let base: DefLibrary;
let defs: DefLibrary;
let terrain: TerrainProvider;
let muEarth: number;
let rEarth: number;

beforeAll(async () => {
  base = await loadLibrary();
  defs = withScenario(base, orbitScenario(base.scenarios['lunar-direct']!, 't-debug', 'earth', 300_000, 300_000, 5));
  terrain = flatTerrain(defs, { earth: 21.62, moon: -1900 });
  muEarth = defs.bodies['earth']!.mu;
  rEarth = defs.bodies['earth']!.radius;
});

async function session(scenarioId: string): Promise<LocalUniverseSession> {
  const sim = createLocalSession(defs, scenarioId, { terrain });
  await sim.ready;
  return sim;
}

const active = (s: SimSnapshot): VesselSnapshot => s.vessels.find((v) => v.id === s.activeVesselId)!;

/** Fire the next stage of the low-orbit scenario (a separation) and step until the vessel it sheds exists. */
function shed(sim: LocalUniverseSession): void {
  expect(sim.commands.stage().ok).toBe(true);
  for (let k = 0; k < 1200 && sim.peek().vessels.length < 2; k++) sim.step();
  expect(sim.peek().vessels.length).toBeGreaterThan(1);
}
const byId = (s: SimSnapshot, id: string): VesselSnapshot => s.vessels.find((v) => v.id === id)!;

describe('debug.setVesselState on a LocalSession over the universe', () => {
  it("the pilot's craft to another body: the island is made anew about it, the row and the island record follow, the seat and its controls go with the craft", async () => {
    const sim = await session('t-debug');
    const u = sim.directory;
    const id = sim.active!.id;
    sim.commands.setSasEnabled(true);
    sim.setControls(controls({ throttle: 0.25 }));
    const islandId = u.vessels.get(id)!.islandId!;
    const epoch = u.islands.get(islandId)!.epoch;
    const tick = sim.tick;
    expect(sim.cheatCounter).toBe(0);
    sim.debug.setVesselState(id, 'moon', { x: 1_837_400, y: 0, z: 0 }, { x: 0, y: 1633, z: 0 });
    expect(sim.cheatCounter).toBe(1);
    expect(inconsistencies(sim)).toEqual([]);
    const s = sim.peek();
    expect(active(s).bodyId).toBe('moon');
    expect(s.readouts.altitudeAsl).toBeGreaterThan(90_000);
    expect(s.readouts.altitudeAsl).toBeLessThan(110_000);
    expect(s.simUt).toBe(tick / TPS);
    // The same island of the directory, a new epoch, about the Moon; the row is attended, about the Moon, at the tick.
    const row = u.vessels.get(id)!;
    expect(row).toMatchObject({ status: 'attended', islandId, bodyId: 'moon', headTick: tick, clockId: 'live', landed: false });
    expect(u.islands.get(islandId)).toMatchObject({ bodyId: 'moon', tick });
    expect(u.islands.get(islandId)!.epoch).toBeGreaterThan(epoch);
    expect(sim.island.bodyId).toBe('moon');
    expect(sim.universeHost.islands.size).toBe(1);
    // The row holds the centre of mass where the craft was put.
    const com = comState(active(s));
    expect(v3.dist({ x: row.x, y: row.y, z: row.z }, com.r)).toBeLessThan(1e-6);
    expect(v3.dist({ x: row.vx, y: row.vy, z: row.vz }, com.v)).toBeLessThan(1e-9);
    // The pilot is still seated, with the controls it had.
    expect(u.pilots.get(PILOT)).toMatchObject({ vesselId: id, clockId: 'live' });
    expect(sim.island.seatOf(PILOT)).toMatchObject({ vesselId: id });
    expect(sim.island.seatOf(PILOT)!.controls.throttle).toBeCloseTo(0.25, 4);
    expect(sim.island.member(id)!.attended).toBe(true);
    // And it flies on from there, about the Moon, the directory with it.
    sim.setControls(controls());
    for (let k = 0; k < 240; k++) sim.step();
    const later = sim.peek();
    expect(active(later).bodyId).toBe('moon');
    expect(later.simUt).toBe((tick + 240) / TPS);
    // (The row follows its island at the control ticks.)
    expect(u.vessels.get(id)!.headTick).toBe(tick + 240 - ((tick + 240) % CONTROL_TICK_STEPS));
    expect(inconsistencies(sim)).toEqual([]);
    expect(() => sim.debug.setVesselState('nobody', 'moon', v3.zero(), v3.zero())).toThrow(/unknown vessel/);
    expect(() => sim.debug.setVesselState(id, 'vulcan', { x: 7e6, y: 0, z: 0 }, v3.zero())).toThrow(/unknown vessel or body/);
    expect(() => sim.debug.setVesselState(id, 'moon', { x: NaN, y: 0, z: 0 }, v3.zero())).toThrow(/not finite/);
    expect(sim.cheatCounter).toBe(1);
  });

  it('a vessel the directory holds outside the islands is put down where it is told: its row, its far object and the snapshot agree, the rest stays', async () => {
    const sim = await session('t-debug');
    const u = sim.directory;
    const second = orbiter(defs, 'second', CAPSULE, muEarth, rEarth + 300_000, { x: 0, y: 0, z: 400_000 });
    second.name = 'Second';
    sim.addVessel(second, 'earth');
    for (let k = 0; k < 60; k++) sim.step();
    expect(u.vessels.get('second')).toMatchObject({ status: 'passive', islandId: null });
    const before = sim.peek();
    const own = comState(active(before));
    const to = { r: { x: 0, y: rEarth + 500_000, z: 0 }, v: { x: -Math.sqrt(muEarth / (rEarth + 500_000)), y: 0, z: 0 } };
    sim.debug.setVesselState('second', 'earth', to.r, to.v);
    expect(inconsistencies(sim)).toEqual([]);
    const s = sim.peek();
    // (It is on its conic from there: the state is the conic's at the tick, a rounding of its elements from what was given.)
    expect(v3.dist(byId(s, 'second').r, to.r)).toBeLessThan(1e-3);
    expect(v3.dist(byId(s, 'second').v, to.v)).toBeLessThan(1e-6);
    expect(v3.dist(comState(active(s)).r, own.r)).toBe(0);
    const row = u.vessels.get('second')!;
    expect(row).toMatchObject({ status: 'passive', islandId: null, bodyId: 'earth', headTick: sim.tick });
    expect(v3.dist({ x: row.x, y: row.y, z: row.z }, comState(byId(s, 'second')).r)).toBeLessThan(1e-3);
    expect(sim.universeHost.farObject('second')!.object.vessel).toBe(second);
    // It coasts from there: ten minutes on, the snapshot has it on the circle it was put on.
    sim.commands.setWarpLevel(6);
    const until = sim.ut + 600;
    for (let k = 0; k < 4000 && sim.ut < until; k++) if (sim.advanceRails(until) < until && sim.needsIntegration) sim.step();
    const later = byId(sim.peek(), 'second');
    // (The circle was given for the craft's origin; its centre of mass, a few metres from it, is what coasts.)
    expect(Math.abs(v3.len(comState(later).r) - (rEarth + 500_000))).toBeLessThan(50);
    expect(later.revision).toBeGreaterThan(byId(before, 'second').revision);
    expect(inconsistencies(sim)).toEqual([]);
    // Into the air: a ship that is put down inside the atmosphere flies at full fidelity in an island of its own.
    sim.debug.setVesselState('second', 'earth', { x: rEarth + 60_000, y: 0, z: 0 }, { x: 0, y: 7400, z: 0 });
    expect(u.vessels.get('second')).toMatchObject({ status: 'unattended', clockId: 'live' });
    const own2 = sim.universeHost.islandOfMember('second')!;
    expect(own2.island.member('second')!.vessel).toBe(second);
    expect(own2.id).not.toBe(u.vessels.get(sim.active!.id)!.islandId);
    expect(inconsistencies(sim)).toEqual([]);
    // And out of that island again, far from anything: passive, and its island is gone.
    sim.debug.setVesselState('second', 'earth', to.r, to.v);
    expect(u.vessels.get('second')).toMatchObject({ status: 'passive', islandId: null });
    expect(sim.universeHost.islands.size).toBe(1);
    expect(inconsistencies(sim)).toEqual([]);
    expect(sim.cheatCounter).toBe(3);
  });

  it("the pilot's craft to another body while its island holds other vessels: they stay where they are, as rows of the directory", async () => {
    const sim = await session('qa-leo');
    const u = sim.directory;
    const id = sim.active!.id;
    shed(sim);
    const before = sim.peek();
    const others = before.vessels.filter((v) => v.id !== id);
    expect(others.length).toBeGreaterThan(0);
    for (const o of others) expect(u.vessels.get(o.id)!.islandId).toBe(u.vessels.get(id)!.islandId);
    sim.debug.setVesselState(id, 'moon', { x: 1_837_400, y: 0, z: 0 }, { x: 0, y: 1633, z: 0 });
    expect(inconsistencies(sim)).toEqual([]);
    const s = sim.peek();
    expect(active(s).bodyId).toBe('moon');
    expect(sim.island.members.map((m) => m.vessel.id)).toEqual([id]);
    for (const o of others) {
      const now = byId(s, o.id);
      expect(now, o.name).toBeDefined();
      expect(now.bodyId).toBe('earth');
      expect(v3.dist(comState(now).r, comState(o).r)).toBeLessThan(1e-3);
      expect(u.vessels.get(o.id)).toMatchObject({ islandId: null, bodyId: 'earth' });
      expect(sim.universeHost.farObject(o.id)).not.toBeNull();
    }
    for (let k = 0; k < 120; k++) sim.step();
    expect(inconsistencies(sim)).toEqual([]);
  });

  it("a member of the pilot's island that is not the pilot's is put down outside it; put down beside the pilot again, formation takes it back", async () => {
    const sim = await session('qa-leo');
    const u = sim.directory;
    const id = sim.active!.id;
    shed(sim);
    const piece = sim.peek().vessels.find((v) => v.id !== id)!;
    expect(sim.island.member(piece.id)).not.toBeNull();
    const own = comState(active(sim.peek()));
    const away = { r: v3.scale(own.r, -1), v: v3.scale(own.v, -1) };
    sim.debug.setVesselState(piece.id, 'earth', away.r, away.v);
    expect(inconsistencies(sim)).toEqual([]);
    expect(sim.island.member(piece.id)).toBeNull();
    expect(u.vessels.get(piece.id)).toMatchObject({ status: 'passive', islandId: null });
    expect(v3.dist(byId(sim.peek(), piece.id).r, away.r)).toBeLessThan(1e-3);
    // Beside the pilot: at the next control tick it is in the pilot's island again (U4: admitted).
    sim.debug.setVesselState(piece.id, 'earth', v3.add(active(sim.peek()).r, { x: 0, y: 0, z: 60 }), active(sim.peek()).v);
    for (let k = 0; k < 8; k++) sim.step();
    expect(sim.island.member(piece.id)).not.toBeNull();
    expect(inconsistencies(sim)).toEqual([]);
  });
});

describe('debug.setUt on a LocalSession over the universe', () => {
  it('the clock moves to the nearest tick, every vessel keeps its state about its body and its age, the rows and the live clock follow; it does not go back', async () => {
    const sim = await session('qa-leo');
    const u = sim.directory;
    const id = sim.active!.id;
    shed(sim);
    const second = orbiter(defs, 'second', CAPSULE, muEarth, rEarth + 300_000, { x: 0, y: 0, z: 400_000 });
    sim.addVessel(second, 'earth');
    for (let k = 0; k < 600; k++) sim.step();
    expect(sim.peek().vessels.length).toBeGreaterThanOrEqual(3);
    const node = sim.commands.addNode(sim.ut + 900);
    const before = sim.peek();
    const upBefore = sim.time.upMs();
    const t = before.simUt + 1234.5678;
    const tick = Math.round(t * TPS);
    sim.debug.setUt(t);
    expect(sim.cheatCounter).toBe(1);
    expect(inconsistencies(sim)).toEqual([]);
    const s = sim.peek();
    expect(s.simUt).toBe(tick / TPS);
    expect(sim.tick).toBe(tick);
    expect(u.liveTick()).toBe(tick);
    // Up-time moved with the clock: the live clock runs at 1x, so the jump is that many milliseconds of it.
    const passed = ((tick - Math.round(before.simUt * TPS)) / TPS) * 1000;
    expect(sim.time.upMs() - upBefore).toBeGreaterThanOrEqual(passed - 1);
    expect(sim.time.upMs() - upBefore).toBeLessThan(passed + 1);
    expect(s.vessels.map((v) => v.id)).toEqual(before.vessels.map((v) => v.id));
    for (const was of before.vessels) {
      const now = byId(s, was.id);
      expect(v3.dist(comState(now).r, comState(was).r), was.name).toBeLessThan(0.01);
      expect(v3.dist(comState(now).v, comState(was).v), was.name).toBeLessThan(1e-5);
      expect(now.age, was.name).toBeCloseTo(was.age, 9);
      expect(now.bodyId).toBe(was.bodyId);
      // Every row states its vessel at the new tick.
      const row = u.vessels.get(was.id)!;
      expect(row.headTick, was.name).toBe(tick);
      if (!row.landed) expect(v3.dist({ x: row.x, y: row.y, z: row.z }, comState(now).r), was.name).toBeLessThan(0.01);
    }
    // The plan moved with the clock, the pilot is in the seat, the island is the directory's same island at the new tick.
    expect(s.nodes.find((n) => n.id === node)!.ut).toBeCloseTo(before.nodes.find((n) => n.id === node)!.ut + (s.simUt - before.simUt), 6);
    expect(u.pilots.get(PILOT)).toMatchObject({ vesselId: id, clockId: 'live' });
    expect(sim.island.tick).toBe(tick);
    expect(u.islands.get(u.vessels.get(id)!.islandId!)!.tick).toBe(tick);
    // Stepping from here stays on the grid, and a coast goes on along the same conic.
    sim.step();
    expect(sim.peek().simUt).toBe((tick + 1) / TPS);
    for (let k = 0; k < 240; k++) sim.step();
    expect(inconsistencies(sim)).toEqual([]);
    // Time only moves forward in a universe (U1), and a refused jump changes nothing.
    const hash = sim.stateHash();
    expect(() => sim.debug.setUt(sim.ut - 10)).toThrow(/does not go back/);
    expect(() => sim.debug.setUt(NaN)).toThrow(/invalid time/);
    expect(sim.stateHash()).toBe(hash);
    expect(sim.cheatCounter).toBe(1);
  });

  it('a craft held on its pad rides its body through the jump: the same place on the ground, the clamps still on', async () => {
    const sim = await session('lunar-direct');
    const u = sim.directory;
    const id = sim.active!.id;
    for (let k = 0; k < 30; k++) sim.step();
    const before = sim.peek();
    const row0 = { ...u.vessels.get(id)! };
    sim.debug.setUt(before.simUt + 3600);
    expect(inconsistencies(sim)).toEqual([]);
    const s = sim.peek();
    expect(s.simUt).toBe(before.simUt + 3600);
    expect(s.readouts.latitude).toBeCloseTo(before.readouts.latitude, 9);
    expect(s.readouts.longitude).toBeCloseTo(before.readouts.longitude, 9);
    expect(s.readouts.altitudeAsl).toBeCloseTo(before.readouts.altitudeAsl, 3);
    expect(active(s).situation).toBe(active(before).situation);
    const row = u.vessels.get(id)!;
    expect(row).toMatchObject({ landed: true, status: 'attended', headTick: sim.tick });
    expect(row.x).toBeCloseTo(row0.x, 9);
    expect(row.y).toBeCloseTo(row0.y, 9);
    // It launches from there.
    sim.setControls(controls({ throttle: 1 }));
    expect(sim.commands.stage().ok).toBe(true);
    for (let k = 0; k < 1200; k++) sim.step();
    expect(sim.peek().readouts.altitudeRadar).toBeGreaterThan(before.readouts.altitudeRadar);
    expect(inconsistencies(sim)).toEqual([]);
  });
});

describe('the debug mutators are impossible on a shared universe', () => {
  it('refused, with nothing changed, when the caller does not own the time the universe runs on, and when another account is in it', async () => {
    const sim = await session('t-debug');
    const host = sim.universeHost;
    const id = sim.active!.id;
    expect(debugRefusal(host, sim.time)).toBeNull();
    const hash = sim.stateHash();
    const island = sim.island.hash();
    // Somebody who is not the universe's own process: another clock, or none.
    expect(() => debugSetTick(host, new ManualTime(), sim.tick, sim.tick + 120)).toThrow(/only in an in-process universe.*does not own the time/);
    expect(() => debugSetTick(host, null, sim.tick, sim.tick + 120)).toThrow(/does not own the time/);
    expect(() => debugSetVesselState(host, { upMs: () => 0, wallMs: () => 0 }, sim.tick, id, 'moon', { x: 2e6, y: 0, z: 0 }, v3.zero())).toThrow(/does not own the time/);
    // A second account in the universe: it is shared, and the session's own mutators refuse.
    sim.directory.connect('other', 'OTHER');
    expect(debugRefusal(host, sim.time)).toMatch(/2 accounts/);
    expect(() => sim.debug.setUt(sim.ut + 100)).toThrow(/only in an in-process universe of one account/);
    expect(() => sim.debug.setVesselState(id, 'moon', { x: 2e6, y: 0, z: 0 }, v3.zero())).toThrow(/only in an in-process universe of one account/);
    expect(sim.cheatCounter).toBe(0);
    expect(sim.stateHash()).toBe(hash);
    expect(sim.island.hash()).toBe(island);
    expect(inconsistencies(sim)).toEqual([]);
  });
});
