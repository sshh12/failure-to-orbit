/**
 * A SEAT TAKEN WHILE THE CRAFT WAITS OUTSIDE ITS ISLAND FOR ITS GROUND (review 1 of session-switch, finding 1;
 * the reviewer's cases 11 and 12, `out/scratch/review-session-switch/cases/seat-on-held-island.test.ts` and
 * `seat-while-held.test.ts`).
 *
 * A craft of the pilot's is parked within reach of the ground of an AWAY body that is not in memory (its load
 * is on its way from the tiles): it is an object of the far set, which gives a vessel up only once its body is
 * in (src/sim/island/far.ts, `FarSet.take`). The pilot takes its seat. The directory gives the seat and opens
 * an island for it; the craft cannot enter that island yet.
 *
 * THE SESSION'S HALF (this package): no call of a frame throws; the clock is HELD and says why (`held`,
 * `time.limitedBy` of kind 'held' with a sentence that names the craft and the body); the levers given
 * meanwhile are dropped; `attach` answers what is true (the seat is the pilot's); and once the craft is in its
 * island the pilot has it, with the levers of the next frame.
 * THE HOST'S HALF (src/universe, request universe-directory-18, built by its builder F9 as rider (f)): the
 * craft enters the island when its ground is in, at any look of the host; the session gives the host its turn
 * (`UniverseHost.settle`) at every look at `held` while it waits and makes no step meanwhile
 * (`LocalUniverseSession.awaitCraft`).
 *
 * THREE SCENES. (1) A parked craft whose body was never in memory: the seat waits, whatever the host does at a
 * hand-over. (2) The reviewer's own scene, one craft whose seat is left and taken again near its away body,
 * with the host's hand-over of the body switched off (`host.handOverHold`: the body is given back and read
 * again, as it was when the review found the fault): the seat waits. (3) The same scene as the host is: the
 * body is handed over and never leaves memory (finding 11), so nothing waits. Skipped without the baked tiles
 * of the two away bodies.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { TileSource } from '@/core/contracts/terrain';
import { utOfTick } from '@/sim/clock';
import { createLocalSession, type LocalUniverseSession } from '@/session';
import { switchRulesOff } from '@/universe/ruleSwitch';
import { createFsTileSource } from '@/terrain/fsTileSource';
import { createTerrainProvider, type TerrainAuthority } from '@/terrain/provider';
import { loadLibraryOver, tilesRoot } from '../../../tools/sim/realWorld';
import { orbiter, TICK0 } from '../sim-island/helpers';
import { hasTiles } from '../sim-island/lazyGround';
import { controls } from './fixtures';
import { inconsistencies } from './helpers';

const CAPSULE = 7;
const FIRST = 'mercury';
const SECOND = 'callisto';
const PILOT = 'local';
const PARKED = 'second';

describe.skipIf(!hasTiles(FIRST, SECOND))('the seat of a craft that waits outside its island for the ground of an away body', () => {
  let defs: DefLibrary;
  beforeAll(async () => {
    defs = await loadLibraryOver();
  });

  /** 30 km above `bodyId` at 0.6 of the circular speed: the conic meets the ground, so whoever holds the craft needs the body. */
  function low(bodyId: string): { r: [number, number, number]; v: [number, number, number] } {
    const body = defs.bodies[bodyId]!;
    const radius = body.radius + 30_000;
    return { r: [radius, 0, 0], v: [0, 0.6 * Math.sqrt(body.mu / radius), 0] };
  }

  /** Tiles that wait for `open()` from the moment `close()` was called. */
  function gatedSource(): { source: TileSource; close(): void; open(): void } {
    const fsSource = createFsTileSource(tilesRoot);
    let gate: Promise<void> = Promise.resolve();
    let release: () => void = () => undefined;
    return {
      source: {
        manifest: (tileset: string) => fsSource.manifest(tileset),
        tile: async (tileset: string, layer: string, key: Parameters<TileSource['tile']>[2]) => {
          await gate;
          return fsSource.tile(tileset, layer, key);
        },
        file: async (tileset: string, rel: string) => {
          await gate;
          return fsSource.file(tileset, rel);
        },
      },
      close: () => {
        gate = new Promise<void>((r) => (release = r));
      },
      open: () => release(),
    };
  }

  const settle = async (sim: LocalUniverseSession): Promise<void> => {
    for (let p = sim.terrainPending(), n = 0; p !== null && sim.terrainRefusal() === null && n < 64; p = sim.terrainPending(), n++) await p;
  };

  /**
   * The pilot flies a capsule low over the first away body (sixteen steps in). From then on the tiles are slow;
   * a second capsule of the pilot's is parked low over the SECOND away body, whose load is therefore on its way.
   */
  async function scene(): Promise<{ sim: LocalUniverseSession; terrain: TerrainAuthority; open(): void; own: string }> {
    const tiles = gatedSource();
    const terrain = await createTerrainProvider(defs, tiles.source, { bodies: [FIRST, SECOND], preload: [] });
    const sc: ScenarioDef = { ...defs.scenarios['lunar-direct']!, id: 't-low', name: 't-low', startUt: utOfTick(TICK0), start: { kind: 'state', bodyId: FIRST, ...low(FIRST) }, stagesAlreadyFired: CAPSULE, target: null, milestones: [] };
    const sim = createLocalSession({ ...defs, scenarios: { ...defs.scenarios, [sc.id]: sc } }, sc.id, { terrain });
    await sim.ready;
    for (let k = 0; k < 16; k++) {
      await settle(sim);
      sim.step();
    }
    tiles.close();
    const body = defs.bodies[SECOND]!;
    const at = low(SECOND);
    const second = orbiter(defs, PARKED, CAPSULE, body.mu, body.radius + 30_000);
    second.name = 'Second';
    second.r = { x: at.r[0], y: at.r[1], z: at.r[2] };
    second.v = { x: at.v[0], y: at.v[1], z: at.v[2] };
    sim.addVessel(second, SECOND);
    expect(sim.held).toBe(true);
    expect(terrain.loadedBodies()).not.toContain(SECOND);
    return { sim, terrain, open: tiles.open, own: sim.active!.id };
  }

  /** One frame of the app's loop with the given levers; what it threw, as sentences (empty = nothing). */
  function frame(sim: LocalUniverseSession, throttle = 0): string[] {
    const out: string[] = [];
    for (const [name, fn] of [
      ['setControls', () => sim.setControls(controls({ throttle }))],
      ['advance', () => sim.advance(1 / 60)],
      ['snapshot', () => sim.snapshot()],
    ] as const) {
      try {
        fn();
      } catch (e) {
        out.push(`${name} THROWS ${(e as Error).constructor.name}: ${(e as Error).message}`);
      }
    }
    return out;
  }

  const waiting = `Second is waiting for the ground of ${'Callisto'}: its seat is taken, and it can be flown when the ground is in`;

  describe('a parked craft whose body was never in memory', () => {
  it('while the body is out: no frame throws, the clock is held and names the craft, the levers are dropped, attach says the seat is taken; a seat taken once the ground is in is a seat at once', async () => {
    const { sim, terrain, open, own } = await scene();
    expect(defs.bodies[SECOND]!.name).toBe('Callisto');
    const attached = await sim.universe.attach(PARKED);
    expect(attached).toEqual({ ok: true, vesselId: PARKED, clockId: sim.directory.live.id });
    expect(sim.directory.pilots.get(PILOT)?.vesselId).toBe(PARKED);
    const tick = sim.tick;
    const hash = sim.stateHash();
    const thrown: string[] = [];
    for (let k = 0; k < 30; k++) thrown.push(...frame(sim, 1));
    expect(thrown).toEqual([]);
    // The clock stands, and says why, in the snapshot's time strip and to a headless caller.
    expect(sim.held).toBe(true);
    expect(sim.tick).toBe(tick);
    expect(sim.stateHash()).toBe(hash);
    const s = sim.peek();
    expect(s.activeVesselId).toBe(PARKED);
    expect(s.time.limitedBy).toEqual(expect.objectContaining({ kind: 'held', text: waiting }));
    expect(s.warp.maxIndex).toBe(0);
    expect(s.vessels.find((v) => v.id === PARKED)).toBeDefined();
    // The commands of the seat are refused, a jump with the clock's own sentence; nothing is latched anywhere.
    expect(sim.commands.stage().ok).toBe(false);
    expect(sim.commands.setSasEnabled(true).ok).toBe(false);
    expect(sim.commands.jump!({ tick: sim.tick + 1200 })).toEqual({ ok: false, reason: waiting });
    expect(sim.island.seatOf(PILOT)).toBeNull();
    expect(sim.stateHash()).toBe(hash);
    // The pilot may leave the seat that waits, and is then where a pilot without a seat is: the clock waits for the terrain alone.
    expect(await sim.universe.detach()).toEqual({ ok: true });
    expect(frame(sim, 1)).toEqual([]);
    expect(sim.peek().activeVesselId).toBeNull();
    expect(sim.held).toBe(true);
    expect(sim.peek().time.limitedBy?.text).toBe('Terrain data loading');
    open();
    await settle(sim);
    expect(sim.held).toBe(false);
    expect(terrain.loadedBodies()).toContain(SECOND);
    // With the ground in memory the seat is a seat at once (the reviewer's case ii): the levers reach the craft.
    expect((await sim.universe.attach(PARKED)).ok).toBe(true);
    const after: string[] = [];
    for (let k = 0; k < 60; k++) {
      after.push(...frame(sim, 1));
      await settle(sim);
    }
    expect(after).toEqual([]);
    expect(sim.island.member(PARKED)).toBeTruthy();
    expect(sim.island.seatOf(PILOT)?.controls.throttle).toBe(1);
    expect(sim.tick).toBeGreaterThan(tick);
    expect(sim.peek().vessels.map((v) => v.id).sort()).toEqual([own, PARKED].sort());
    expect(inconsistencies(sim)).toEqual([]);
    sim.dispose();
  }, 240_000);

  it('after the body is in, whatever the host does with the craft: no frame throws and the session does not pretend to fly it', async () => {
    const { sim, open } = await scene();
    expect((await sim.universe.attach(PARKED)).ok).toBe(true);
    const thrown: string[] = [];
    for (let k = 0; k < 3; k++) thrown.push(...frame(sim, 1));
    open();
    await settle(sim);
    for (let k = 0; k < 120; k++) {
      thrown.push(...frame(sim, 1));
      if (k % 30 === 0) await settle(sim);
    }
    expect(thrown).toEqual([]);
    // Either the craft is in its island and flown with the levers given, or the clock is held and says that it waits:
    // never a seat nobody sits in on a clock that runs.
    const seat = sim.island.seatOf(PILOT);
    if (seat === null) {
      expect(sim.held).toBe(true);
      expect(sim.peek().time.limitedBy).toEqual(expect.objectContaining({ kind: 'held', text: waiting }));
      expect(sim.island.member(PARKED)).toBeFalsy();
    } else {
      expect(sim.held).toBe(false);
      expect(sim.island.member(PARKED)).toBeTruthy();
      expect(seat.controls.throttle).toBe(1);
    }
    sim.dispose();
  }, 240_000);

  // THE TWO HALVES TOGETHER (request universe-directory-18, built by universe-directory's F9, rider (f)): the host
  // moves the craft into the island of its seat once its ground is in, at any look (`UniverseHost.settle` among
  // them, which the session calls while it waits), and the session takes it from there.
  it('when the ground is in, the craft enters its island and the pilot has it (the levers of the next frame, the directory and the host consistent)', async () => {
    const { sim, open } = await scene();
    expect((await sim.universe.attach(PARKED)).ok).toBe(true);
    for (let k = 0; k < 30; k++) expect(frame(sim, 1)).toEqual([]);
    expect(sim.held).toBe(true);
    const tick = sim.tick;
    open();
    await settle(sim);
    for (let k = 0; k < 120; k++) {
      expect(frame(sim, 1)).toEqual([]);
      if (k % 30 === 0) await settle(sim);
    }
    try {
      expect(sim.held).toBe(false);
      expect(sim.island.member(PARKED)).toBeTruthy();
      expect(sim.island.seatOf(PILOT)?.controls.throttle).toBe(1);
      expect(sim.tick).toBeGreaterThan(tick);
      expect(sim.peek().vessels.find((v) => v.id === PARKED)?.tier).toBe('full');
      expect(inconsistencies(sim)).toEqual([]);
    } finally {
      sim.dispose();
    }
  }, 240_000);
  });

  /** The reviewer's own scene: ONE craft low over the first away body (its island holds the body), sixteen steps in; the tiles slow from then on. */
  async function one(): Promise<{ sim: LocalUniverseSession; terrain: TerrainAuthority; open(): void; id: string; name: string }> {
    const tiles = gatedSource();
    const terrain = await createTerrainProvider(defs, tiles.source, { bodies: [FIRST], preload: [] });
    const sc: ScenarioDef = { ...defs.scenarios['lunar-direct']!, id: 't-low', name: 't-low', startUt: utOfTick(TICK0), start: { kind: 'state', bodyId: FIRST, ...low(FIRST) }, stagesAlreadyFired: CAPSULE, target: null, milestones: [] };
    const sim = createLocalSession({ ...defs, scenarios: { ...defs.scenarios, [sc.id]: sc } }, sc.id, { terrain });
    await sim.ready;
    for (let k = 0; k < 16; k++) {
      await settle(sim);
      sim.step();
    }
    tiles.close();
    return { sim, terrain, open: tiles.open, id: sim.active!.id, name: sim.active!.name };
  }

  describe('the seat left and taken again near the away body, the hand-over of the body switched off (the reviewer\'s case 12: the body is given back and read again)', () => {
    let restore: () => void = () => undefined;
    beforeAll(() => {
      restore = switchRulesOff(['host.handOverHold']);
    });
    afterAll(() => restore());

    it('the body is out after the seat was left: the seat taken again waits, held and stated, no frame throws; when the body is in, the craft is in its island under the pilot\'s levers', async () => {
      const { sim, terrain, open, id, name } = await one();
      expect(await sim.universe.detach()).toEqual({ ok: true });
      expect(terrain.loadedBodies()).toEqual([]);
      expect(frame(sim, 1)).toEqual([]);
      expect(await sim.universe.attach(id)).toEqual({ ok: true, vesselId: id, clockId: sim.directory.live.id });
      const tick = sim.tick;
      const thrown: string[] = [];
      for (let k = 0; k < 30; k++) thrown.push(...frame(sim, 1));
      expect(thrown).toEqual([]);
      expect(sim.held).toBe(true);
      expect(sim.tick).toBe(tick);
      expect(sim.island.seatOf(PILOT)).toBeNull();
      expect(sim.peek().time.limitedBy).toEqual(expect.objectContaining({ kind: 'held', text: `${name} is waiting for the ground of ${defs.bodies[FIRST]!.name}: its seat is taken, and it can be flown when the ground is in` }));
      open();
      await settle(sim);
      for (let k = 0; k < 120; k++) {
        thrown.push(...frame(sim, 1));
        if (k % 30 === 0) await settle(sim);
      }
      expect(thrown).toEqual([]);
      expect(sim.held).toBe(false);
      expect(sim.island.member(id)).toBeTruthy();
      expect(sim.island.seatOf(PILOT)?.controls.throttle).toBe(1);
      expect(sim.tick).toBeGreaterThan(tick);
      expect(inconsistencies(sim)).toEqual([]);
      sim.dispose();
    }, 240_000);
  });

  describe('the seat left and taken again near the away body, as the host hands the body over (finding 11 cured: the normal case)', () => {
    it('the body never leaves memory: no hold after the seat is taken again, and the craft is in its island under the pilot\'s levers at once', async () => {
      const { sim, terrain, id } = await one();
      expect(terrain.loadedBodies()).toEqual([FIRST]);
      expect(await sim.universe.detach()).toEqual({ ok: true });
      // (The tiles are slow from here on: a body that had to be read again would not come.)
      expect(terrain.loadedBodies()).toEqual([FIRST]);
      expect(frame(sim, 1)).toEqual([]);
      expect(await sim.universe.attach(id)).toEqual({ ok: true, vesselId: id, clockId: sim.directory.live.id });
      await settle(sim);
      const tick = sim.tick;
      const thrown: string[] = [];
      for (let k = 0; k < 60; k++) {
        thrown.push(...frame(sim, 1));
        await settle(sim);
      }
      expect(thrown).toEqual([]);
      expect(terrain.loadedBodies()).toEqual([FIRST]);
      expect(sim.held).toBe(false);
      expect(sim.peek().time.limitedBy?.kind).not.toBe('held');
      expect(sim.island.member(id)).toBeTruthy();
      expect(sim.island.seatOf(PILOT)?.controls.throttle).toBe(1);
      expect(sim.tick).toBeGreaterThan(tick);
      expect(sim.peek().activeVesselId).toBe(id);
      expect(inconsistencies(sim)).toEqual([]);
      sim.dispose();
    }, 240_000);
  });
});
