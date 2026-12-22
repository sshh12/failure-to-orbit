/**
 * A 10,000,000x PASS THROUGH THE JOVIAN SYSTEM LOADS AND RELEASES BODIES WITHOUT GROWTH (package
 * bodies-activation, the height authority at 27 terrain bodies).
 *
 * One craft in a session on the Sun-rooted library (fixtures.ts `loadStaged`: data/staged over data/defs until
 * the activation, the same library live after it), its terrain the game's (`createRealTerrain`: the Earth and the
 * Moon resident, every other body lazy), advanced on rails in frames of 10,000,000 / 60 s (the top rails level
 * at 60 frames a second: 1.93 days a frame) by the runner's loop (await `terrainPending`, then advance or step).
 * Four passes a round, three rounds: Io, Europa, Ganymede, Callisto. Each pass starts ABOUT JUPITER, outside the
 * moon's sphere, on a conic that enters the sphere and passes over the moon's far side with its periapsis
 * 1,000 m above the TOP of the moon's elevation range: under the island's ground gate (the top + the rules'
 * request altitude + 100 m), so the island must hold the moon's ground, and above every height the moon has, so
 * nothing is hit. It leaves the sphere again on an escape from Jupiter.
 *
 * Held: at every pass the craft is handed over into the moon's sphere and back; the moon is in memory while the
 * craft is about it and its tiles were read; once the craft is about Jupiter again nothing but the launch
 * systems is loaded, no slot holds anything, and the cache holds the bytes it held before the first pass, to the
 * byte, after each of the twelve passes; the craft is whole at the end. Skipped without the baked tiles.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '../../../src/core/contracts/defs';
import type { TileSource } from '../../../src/core/contracts/terrain';
import { quat } from '../../../src/core/math/quat';
import { v3 } from '../../../src/core/math/vec3';
import { utOfTick } from '../../../src/sim/clock';
import { createFsTileSource } from '../../../src/terrain/fsTileSource';
import { createTerrainProvider } from '../../../src/terrain/provider';
import { makeSim, settleTerrain } from '../session/fixtures';
import { passOver } from '../sim-island/lazyGround';
import { loadStaged, repoRoot, type World } from './fixtures';

const TILES = path.join(repoRoot, 'data', 'tiles');
const MOONS = ['io', 'europa', 'ganymede', 'callisto'] as const;
const HAS_TILES = ['earth', 'moon', ...MOONS].every((id) => existsSync(path.join(TILES, id, 'manifest.json')));

/** One frame of the top rails level (10,000,000x) at 60 frames a second, s of universe time. */
const FRAME = 10_000_000 / 60;
/** The pass: the periapsis above the top of the elevation range, the speed there, where it starts. */
const CLEARANCE_OVER_TOP = 1000;
const PERIAPSIS_SPEED = 8000;
/**
 * Where a pass starts, in radii of the moon's sphere: just outside it, about Jupiter. (From farther out the
 * conic about the moon is not what the craft flies: at 1.5 radii Jupiter's tide moves the periapsis by
 * kilometres before the hand-over, out of the two kilometres between the top and the gate.)
 */
const START_SOI_SHARE = 1.001;
const ROUNDS = 3;
const TICK_RATE = 120;

describe.skipIf(!HAS_TILES)('a 10,000,000x pass through the Jovian system', () => {
  let world: World;
  let defs: DefLibrary;
  beforeAll(async () => {
    // the Sun-rooted library: the live one since the activation (fixtures.ts)
    world = await loadStaged();
    defs = world.defs;
  });

  it('loads each Galilean moon as the craft comes under its ground gate and lets it go as it leaves: twelve passes, the cache back at its bytes after each', async () => {
    const system = world.system;
    expect(system.rootId).toBe('sun');
    // the game's provider (the default: launch systems resident, the rest lazy), its tile reads counted by tile set
    const fsSource = createFsTileSource(TILES);
    const reads = new Map<string, number>();
    const count = (tileset: string): void => void reads.set(tileset, (reads.get(tileset) ?? 0) + 1);
    const counting: TileSource = {
      manifest: (tileset) => (count(tileset), fsSource.manifest(tileset)),
      tile: (tileset, layer, key) => (count(tileset), fsSource.tile(tileset, layer, key)),
      file: (tileset, relPath) => (count(tileset), fsSource.file(tileset, relPath)),
    };
    const terrain = await createTerrainProvider(defs, counting);
    expect(terrain.loadedBodies()).toEqual(['earth', 'moon']);
    const readsAtCreation = new Map(reads);
    expect([...readsAtCreation.keys()].sort()).toEqual(['earth', 'moon']);

    /** The state about Jupiter, at `tick`, of a craft on its way into `moonId`'s sphere for the pass. */
    const approach = (moonId: string, tick: number): { r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number }; periapsisUt: number } => {
      const moon = system.body(moonId);
      const ut = utOfTick(tick);
      const startAltitude = START_SOI_SHARE * moon.soiRadius! - moon.radius;
      const clearance = terrain.elevationRange(moonId).max + CLEARANCE_OVER_TOP;
      // over the far side: the body-fixed direction that points away from Jupiter about when the craft is there
      const about = ut + (START_SOI_SHARE * moon.soiRadius!) / PERIAPSIS_SPEED;
      const away = v3.normalize(system.stateRelative(moonId, 'jupiter', about).r);
      const over = quat.rotateInv(system.orientation(moonId, about), away);
      const pass = passOver(system, moonId, over, clearance, PERIAPSIS_SPEED, startAltitude, tick);
      const moonNow = system.stateRelative(moonId, 'jupiter', ut);
      return { r: v3.add(moonNow.r, pass.r), v: v3.add(moonNow.v, pass.v), periapsisUt: pass.periapsisUt };
    };

    const startTick = Math.round(defs.scenarios['lunar-direct']!.startUt * TICK_RATE);
    const first = approach(MOONS[0], startTick);
    const base = defs.scenarios['lunar-direct']!;
    const scenario: ScenarioDef = {
      ...base,
      id: 't-jovian-pass',
      name: 'a pass through the Jovian system',
      startUt: utOfTick(startTick),
      start: { kind: 'state', bodyId: 'jupiter', r: [first.r.x, first.r.y, first.r.z], v: [first.v.x, first.v.y, first.v.z] },
      stagesAlreadyFired: 7,
      target: null,
      milestones: [],
    };
    const sim = await makeSim(defs, scenario, terrain);
    const craftId = sim.peek().activeVesselId!;
    const baseline = terrain.diagnostics().cache.bytes;
    expect(terrain.holdings()).toEqual([]);

    const passes: { moon: string; frames: number; steps: number; loadedAboutIt: boolean; lowest: number; bytesWhileHeld: number; bytesAfter: number; reads: number }[] = [];
    let periapsisUt = first.periapsisUt;
    for (let round = 0; round < ROUNDS; round++) {
      for (const moonId of MOONS) {
        if (passes.length > 0) {
          // the next pass: the craft put on its approach at the session's own instant (the clock only moves forward)
          const now = sim.peek();
          const next = approach(moonId, Math.round(now.simUt * TICK_RATE));
          sim.debug.setVesselState(craftId, 'jupiter', next.r, next.v);
          periapsisUt = next.periapsisUt;
        }
        const moon = system.body(moonId);
        const readsBefore = reads.get(moonId) ?? 0;
        let ut = sim.peek().simUt;
        let entered = false;
        let left = false;
        let loadedAboutIt = false;
        let lowest = Infinity;
        let bytesWhileHeld = 0;
        let frames = 0;
        let steps = 0;
        for (let guard = 0; guard < 5000 && !left; guard++) {
          await settleTerrain(sim);
          const before = sim.peek().vessels.find((v) => v.id === craftId);
          expect(before, `${moonId}, round ${round}: the craft exists`).toBeDefined();
          if (before!.bodyId === moonId) {
            entered = true;
            // after the awaited terrain the island has the ground it needs: the moon is in memory
            if (terrain.bodyLoaded(moonId)) {
              loadedAboutIt = true;
              bytesWhileHeld = Math.max(bytesWhileHeld, terrain.diagnostics().cache.bytes);
            }
            lowest = Math.min(lowest, v3.len(before!.r) - moon.radius);
          } else if (entered) {
            left = true;
            break;
          }
          if (sim.needsIntegration || !(sim.advanceRails(ut + FRAME) > ut)) {
            sim.step();
            steps++;
          } else frames++;
          const s = sim.snapshot();
          ut = s.simUt;
          expect(s.mission.failed, `${moonId}, round ${round}: ${s.mission.failureReason ?? ''}`).toBe(false);
        }
        expect(entered, `${moonId}, round ${round}: handed over into its sphere`).toBe(true);
        expect(left, `${moonId}, round ${round}: handed back to Jupiter`).toBe(true);
        expect(loadedAboutIt, `${moonId}, round ${round}: in memory while the craft was about it`).toBe(true);
        expect(ut, `${moonId}, round ${round}: past the periapsis`).toBeGreaterThan(periapsisUt);
        // let go: at the hand-over back to Jupiter the island released its slot; one more look settles it
        await settleTerrain(sim);
        expect(terrain.loadedBodies(), `${moonId}, round ${round}: loaded after the pass`).toEqual(['earth', 'moon']);
        expect(terrain.holdings(), `${moonId}, round ${round}: holdings after the pass`).toEqual([]);
        const bytesAfter = terrain.diagnostics().cache.bytes;
        expect(bytesAfter, `${moonId}, round ${round}: the cache's bytes after the pass`).toBe(baseline);
        passes.push({ moon: moonId, frames, steps, loadedAboutIt, lowest, bytesWhileHeld, bytesAfter, reads: (reads.get(moonId) ?? 0) - readsBefore });
      }
    }

    expect(passes.length).toBe(ROUNDS * MOONS.length);
    // every pass read the moon's tiles anew (it was dropped whole after the pass before), and the same number each round
    for (const moonId of MOONS) {
      const mine = passes.filter((p) => p.moon === moonId);
      expect(mine.every((p) => p.reads > 0), `${moonId}: tiles read at every pass`).toBe(true);
      expect(new Set(mine.map((p) => p.reads)).size, `${moonId}: the same reads each round (${mine.map((p) => p.reads).join(', ')})`).toBe(1);
      expect(new Set(mine.map((p) => p.bytesWhileHeld)).size, `${moonId}: the same bytes while held each round`).toBe(1);
    }
    // nothing else was ever read: the launch systems at creation, the four moons at their passes
    expect([...reads.keys()].sort()).toEqual(['callisto', 'earth', 'europa', 'ganymede', 'io', 'moon']);
    for (const id of ['earth', 'moon']) expect(reads.get(id), `${id}: no tile read after the provider was created`).toBe(readsAtCreation.get(id));
    const end = sim.snapshot();
    expect(end.vessels.some((v) => v.id === craftId)).toBe(true);
    expect(end.events.filter((e) => e.type === 'partDestroyed' || e.type === 'explosion' || e.type === 'touchdown')).toEqual([]);
    if (process.env['SOLAR_SYSTEM_VERBOSE']) {
      console.log(`JOVIAN PASS at ${FRAME.toFixed(0)} s a frame: baseline cache ${(baseline / 1048576).toFixed(2)} MiB; ${((end.simUt - scenario.startUt) / 86400).toFixed(1)} days of universe time`);
      for (const p of passes)
        console.log(`  ${p.moon.padEnd(9)} rails advances ${p.frames}, steps ${p.steps}, lowest look ${(p.lowest / 1000).toFixed(1)} km above the datum, held ${(p.bytesWhileHeld / 1048576).toFixed(2)} MiB (+${((p.bytesWhileHeld - baseline) / 1048576).toFixed(2)}), after ${(p.bytesAfter / 1048576).toFixed(2)} MiB, tile reads ${p.reads}`);
    }
  }, 600_000);
});
