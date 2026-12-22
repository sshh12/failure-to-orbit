/**
 * THE REHEARSAL AS SLICES OF THE SESSION (`rehearse` of src/session; src/session/rehearsal.ts has the rule): a
 * second session of the scenario whose stages are pressed with the levers open, flown in frames and thrown away,
 * offered in slices counted in work.
 *
 *  - THE SLICES ARE COUNTS OF WORK: the first makes the scratch session, each later one flies a stated number of
 *    frames; the same calls give the same slices, the same frames and the same events on every run.
 *  - WHAT IT WARMS is what it has seen happen: the clamps' release with one press, the later stagings with more.
 *  - IT NEVER TOUCHES THE FLIGHT: the flight flown after a rehearsal on the same terrain authority, and the flight
 *    whose frames are taken turn and turn about with a rehearsal's slices, are the flight without one to the hash.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { LocalSession } from '@/core/contracts/session';
import { awaitSessionTerrain } from '@/pilot';
import { createLocalSession, createSession, rehearse, type Rehearsal } from '@/session';
import { controls, createRealTerrain, flatTerrain, loadLibrary } from './fixtures';
import { hasAllTiles } from '../sim-island/lazyGround';

const SCENARIO = 'lunar-direct';
let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

/** Take slices until the rehearsal is over (a slice that answers "not yet" has the turn ended before the next: the session and its ground come in their own time). */
async function run(r: Rehearsal, frames?: number): Promise<void> {
  for (let i = 0; i < 100_000; i++) {
    const waits = r.waits;
    if (await r.slice(frames)) return;
    if (r.waits !== waits) await new Promise<void>((turn) => setImmediate(turn));
  }
  throw new Error('the rehearsal does not end');
}

/** The scenario's flight for `seconds` of frames from the pad: the levers open, the first stage pressed; `between` runs after every frame. Returns the state hash. */
async function flight(sim: LocalSession, seconds: number, between?: () => Promise<unknown>): Promise<string> {
  await sim.ready;
  sim.setControls(controls({ throttle: 1 }));
  expect(sim.commands.stage().ok).toBe(true);
  for (let f = 0; f < seconds * 60; f++) {
    expect(await awaitSessionTerrain(sim)).toBeNull();
    sim.advance(1 / 60);
    sim.snapshot();
    if (between) await between();
  }
  return sim.stateHash();
}

describe('the rehearsal of a launch, in slices counted in work', () => {
  it('one press: the first slice makes the scratch session, the rest fly it a frame each to the clamps\' release and two seconds more; the same slices, frames and events on every run', async () => {
    const first = rehearse(defs, SCENARIO, { terrain: flatTerrain(defs) });
    expect([first.done, first.phase]).toEqual([false, 'making']);
    // The first slice makes the session; the next that finds it ready (the scenario's own craft on its pad) goes on: neither
    // flies a frame, and a slice that finds it not ready yet does nothing and is no slice of work.
    expect(await first.slice()).toBe(false);
    expect([first.slices, first.frames, first.phase]).toEqual([1, 0, 'opening']);
    for (let i = 0; first.phase === 'opening' && i < 1000; i++) {
      expect(await first.slice()).toBe(false);
      await new Promise<void>((turn) => setImmediate(turn));
    }
    expect([first.slices, first.frames, first.phase]).toEqual([2, 0, 'flying']);
    await run(first);
    expect([first.done, first.phase]).toEqual([true, 'done']);
    expect(first.presses).toEqual([{ frame: 0, ok: true, reason: null }]);
    expect(first.warmed).toContain('clampsReleased');
    // A frame a slice from the third on; the script ends two seconds of frames after the clamps let go.
    expect(first.slices).toBe(first.frames + 2);
    expect(first.launchSlices).toBe(0);
    expect(first.frames).toBeGreaterThan(120);
    expect(await first.slice()).toBe(true);
    expect(first.slices).toBe(first.frames + 2);
    const again = rehearse(defs, SCENARIO, { terrain: flatTerrain(defs) });
    await run(again);
    expect([again.slices, again.frames, again.warmed]).toEqual([first.slices, first.frames, first.warmed]);
    console.log(`the rehearsal of ${SCENARIO}, one press: ${first.slices} slices, ${first.frames} frames; it has seen: ${first.warmed.join(', ')}`);
  });

  it('slices of eight frames fly the same script in an eighth of the slices; three presses see the later stagings too', async () => {
    const one = rehearse(defs, SCENARIO, { terrain: flatTerrain(defs) });
    await run(one);
    const eight = rehearse(defs, SCENARIO, { terrain: flatTerrain(defs) });
    await run(eight, 8);
    expect([eight.frames, eight.warmed]).toEqual([one.frames, one.warmed]);
    // (A slice of several frames ends early where the ground its next frame needs is being read: one or two more slices than an eighth.)
    expect(eight.slices).toBeGreaterThanOrEqual(2 + Math.ceil(one.frames / 8));
    expect(eight.slices).toBeLessThanOrEqual(2 + Math.ceil(one.frames / 8) + 3);
    const three = rehearse(defs, SCENARIO, { terrain: flatTerrain(defs), presses: 3 });
    await run(three, 8);
    expect(three.presses).toHaveLength(3);
    expect(three.presses.every((p) => p.ok)).toBe(true);
    expect(three.frames).toBe(one.frames + 2 * 120);
    expect(three.warmed.length).toBeGreaterThan(one.warmed.length);
    for (const kind of one.warmed) expect(three.warmed).toContain(kind);
    console.log(`the rehearsal of ${SCENARIO}, three presses: ${three.frames} frames; it has seen: ${three.warmed.join(', ')}`);
  });

  it('given up half way it is over, and its session is gone', async () => {
    const r = rehearse(defs, SCENARIO, { terrain: flatTerrain(defs) });
    for (let i = 0; r.slices < 20 && i < 1000; i++) {
      await r.slice();
      await new Promise<void>((turn) => setImmediate(turn));
    }
    expect(r.done).toBe(false);
    r.dispose();
    expect(r.done).toBe(true);
    expect(await r.slice()).toBe(true);
    expect([r.slices, r.frames]).toEqual([20, 18]);
  });

  it('IT NEVER TOUCHES THE FLIGHT: the flight after a rehearsal on the same terrain authority, and the flight whose frames alternate with a rehearsal\'s slices, are the flight without one to the hash', async () => {
    const SECONDS = 20;
    const plain = await flight(createSession(defs, SCENARIO, { terrain: flatTerrain(defs) }), SECONDS);
    // After a rehearsal of three presses, on the authority the rehearsal used.
    const shared = flatTerrain(defs);
    const before = rehearse(defs, SCENARIO, { terrain: shared, presses: 3 });
    await run(before, 4);
    expect(await flight(createSession(defs, SCENARIO, { terrain: shared }), SECONDS)).toBe(plain);
    // Turn and turn about: a slice of a rehearsal after every frame of the flight, on one authority.
    const both = flatTerrain(defs);
    const beside = rehearse(defs, SCENARIO, { terrain: both, presses: 2 });
    expect(await flight(createSession(defs, SCENARIO, { terrain: both }), SECONDS, () => beside.slice())).toBe(plain);
    expect(beside.done).toBe(true);
  });
});

describe.skipIf(!hasAllTiles())('FOR A PAGE: the scratch craft launched by the session\'s own sliced launch, on real ground (no slice of a rehearsal larger than a slice of a launch)', () => {
  const UNIVERSE = 'local-universe';
  const SLICE = 1024;
  const request = (name: string) => {
    const sc = defs.scenarios[SCENARIO]!;
    return { vehicleId: sc.vehicle, site: sc.site, pad: sc.pad!, slot: { kind: 'live' as const }, name, mission: SCENARIO };
  };
  /** The flight as a page makes it: a universe without a craft, the craft launched in slices by frames that pass no time (so that it is seated at one tick whatever the slices), then `seconds` of frames. Returns the state hash and how many slices its launch took. */
  async function pageFlight(terrain: Awaited<ReturnType<typeof createRealTerrain>>, seconds: number): Promise<{ hash: string; launchSlices: number }> {
    const sim = createLocalSession(defs, UNIVERSE, { terrain, launchSliceVertices: SLICE });
    await sim.ready;
    let seat: { ok: boolean } | null = null;
    void sim.universe.spawn(request('The flight')).then((a) => (seat = a));
    for (let k = 0; seat === null && k < 100_000; k++) {
      expect(await awaitSessionTerrain(sim)).toBeNull();
      sim.advance(0);
      sim.snapshot();
      await new Promise<void>((turn) => setImmediate(turn));
    }
    expect(seat).toMatchObject({ ok: true });
    const launchSlices = sim.launchSlices;
    sim.setControls(controls({ throttle: 1 }));
    expect(sim.commands.stage().ok).toBe(true);
    for (let f = 0; f < seconds * 60; f++) {
      expect(await awaitSessionTerrain(sim)).toBeNull();
      sim.advance(1 / 60);
      sim.snapshot();
    }
    const hash = sim.stateHash();
    sim.dispose();
    return { hash, launchSlices };
  }

  it('the launch is made in the session\'s slices, one a slice of the rehearsal; the same slices on every run; and the flight launched after it from the same pad is the flight without one to the hash, with its pad\'s surface already made', async () => {
    const plain = await pageFlight(await createRealTerrain(defs), 10);
    expect(plain.launchSlices).toBeGreaterThan(100);
    const counts: string[] = [];
    let after: { hash: string; launchSlices: number } | null = null;
    for (let pass = 0; pass < 2; pass++) {
      const terrain = await createRealTerrain(defs);
      const r = rehearse(defs, UNIVERSE, { terrain, launchSliceVertices: SLICE, launch: request('The rehearsal') });
      let waited = 0;
      for (let k = 0; k < 100_000; k++) {
        if (await r.slice()) break;
        // (A launch's slice runs when its caller's turn ends: here, before the next slice is asked for.)
        await new Promise<void>((turn) => setImmediate(turn));
      }
      waited = r.waits;
      expect(r.done).toBe(true);
      expect(r.presses).toEqual([{ frame: 0, ok: true, reason: null }]);
      expect(r.warmed).toContain('clampsReleased');
      // ONE SLICE TO MAKE THE SESSION, ONE WHEN IT IS READY, THE LAUNCH'S OWN SLICES, THEN A FRAME A SLICE. (A slice that
      // found the session or its ground not in yet did nothing and is counted apart: how many is the ground's own time.)
      expect(r.launchSlices).toBeGreaterThan(100);
      expect(r.slices).toBe(2 + r.launchSlices + r.frames);
      expect(waited).toBeGreaterThanOrEqual(0);
      counts.push(`${r.slices}/${r.launchSlices}/${r.frames}/${r.warmed.join()}`);
      if (pass === 0) after = await pageFlight(terrain, 10);
    }
    // The slices are counts of work: the same on every run.
    expect(counts[1]).toBe(counts[0]);
    // THE FLIGHT AFTER THE REHEARSAL, FROM THE SAME PAD OF THE SAME AUTHORITY: the same craft to the hash, and its launch has less to make.
    expect(after!.hash).toBe(plain.hash);
    expect(after!.launchSlices).toBeLessThan(plain.launchSlices / 2);
    console.log(`a rehearsal with its craft launched in slices of ${SLICE} vertices: slices/launch slices/frames/seen ${counts[0]}; the flight's own launch ${plain.launchSlices} slices without a rehearsal, ${after!.launchSlices} after one`);
  }, 300_000);
});
