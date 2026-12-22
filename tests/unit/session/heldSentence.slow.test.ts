/**
 * WHAT A HELD CLOCK SAYS UNDER A REFUSAL, FRAME BY FRAME (review 2 of session-switch, finding 2; the reviewer's
 * case `out/scratch/review-session-switch-2/cases/refused.test.ts`, with its counts as assertions).
 *
 * A terrain budget of 1.9 away bodies; the pilot low over Mercury; a second craft of hers low over Callisto,
 * whose body the terrain authority REFUSES. A frame loop as a browser's (a macrotask between frames, never an
 * await of the terrain). ONE SOURCE STATES THE SENTENCE (`LocalUniverseSession.heldFor`): the time strip
 * (`time.limitedBy`, kind 'held'), `warp.limitedBy` and a refused `jump` say the same words in every frame, and
 * IN EVERY FRAME IN WHICH THE REFUSAL STANDS THEY ARE THE REFUSAL'S: before the seat of the refused craft is
 * taken, with that seat taken (the review: 580 of 580 frames said "it can be flown when the ground is in"), and
 * back in her own craft (290 of 290 said "Terrain data loading"). A refused request that is being asked again
 * (the policy asks at every 120th look and after every slot that is let go) keeps the refusal's sentence.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { utOfTick } from '@/sim/clock';
import { createLocalSession, type LocalUniverseSession } from '@/session';
import { createFsTileSource } from '@/terrain/fsTileSource';
import { createTerrainProvider } from '@/terrain/provider';
import { tilesRoot } from '../../../tools/sim/realWorld';
import { orbiter, TICK0 } from '../sim-island/helpers';
import { hasTiles } from '../sim-island/lazyGround';
import { controls, loadLibrary } from './fixtures';

const CAPSULE = 7;
const FIRST = 'mercury';
const SECOND = 'callisto';
const REFUSAL = /^Terrain memory is full: callisto needs /;
const WAITING = 'held: Second is waiting for the ground of Callisto: its seat is taken, and it can be flown when the ground is in';
const LOADING = 'held: Terrain data loading';

describe.skipIf(!hasTiles(FIRST, SECOND))('under a refusal the held clock says the refusal, whatever seat the pilot takes', () => {
  let defs: DefLibrary;
  let pyramid = 0;
  beforeAll(async () => {
    defs = await loadLibrary();
    const scout = await createTerrainProvider(defs, createFsTileSource(tilesRoot), { bodies: [FIRST], preload: [] });
    expect(await scout.loadBody(FIRST, 'body:scout')).toEqual({ ok: true });
    pyramid = scout.diagnostics().residency[FIRST]!.bytes;
  });

  function low(bodyId: string): { r: [number, number, number]; v: [number, number, number] } {
    const body = defs.bodies[bodyId]!;
    const radius = body.radius + 30_000;
    return { r: [radius, 0, 0], v: [0, 0.6 * Math.sqrt(body.mu / radius), 0] };
  }

  async function settle(sim: LocalUniverseSession): Promise<void> {
    for (let p = sim.terrainPending(), n = 0; p !== null && sim.terrainRefusal() === null && n < 64; p = sim.terrainPending(), n++) await p;
  }

  it('in every frame in which the refusal stands, the strip, warp.limitedBy and a jump say it: before the seat, in the seat of the refused craft, and back', async () => {
    const terrain = await createTerrainProvider(defs, createFsTileSource(tilesRoot), { bodies: [FIRST, SECOND], preload: [], cacheBytes: Math.round(1.9 * pyramid) });
    const sc: ScenarioDef = { ...defs.scenarios['lunar-direct']!, id: 't-low', name: 't-low', startUt: utOfTick(TICK0), start: { kind: 'state', bodyId: FIRST, ...low(FIRST) }, stagesAlreadyFired: CAPSULE, target: null, milestones: [] };
    const sim = createLocalSession({ ...defs, scenarios: { ...defs.scenarios, [sc.id]: sc } }, sc.id, { terrain });
    await sim.ready;
    for (let k = 0; k < 16; k++) {
      await settle(sim);
      sim.step();
    }
    const own = sim.active!.id;
    const body = defs.bodies[SECOND]!;
    const at = low(SECOND);
    const second = orbiter(defs, 'second', CAPSULE, body.mu, body.radius + 30_000);
    second.name = 'Second';
    second.r = { x: at.r[0], y: at.r[1], z: at.r[2] };
    second.v = { x: at.v[0], y: at.v[1], z: at.v[2] };
    sim.addVessel(second, SECOND);

    /** `n` frames of a loop that never awaits the terrain: what the strip said, and how often it was not the refusal while the refusal stood. */
    const run = async (n: number): Promise<{ said: string[]; refusedFrames: number; stale: number; apart: number; last: string }> => {
      const said = new Set<string>();
      let refusedFrames = 0;
      let stale = 0;
      let apart = 0;
      let last = '';
      for (let k = 0; k < n; k++) {
        sim.setControls(controls());
        sim.advance(1 / 60);
        sim.snapshot();
        const s = sim.peek();
        last = s.time.limitedBy?.text ?? '';
        said.add(s.time.limitedBy ? `${s.time.limitedBy.kind}: ${REFUSAL.test(last) ? 'THE REFUSAL' : last}` : 'none');
        // One source: the two blocks of one snapshot never say two things.
        if (s.warp.limitedBy !== (s.time.limitedBy?.text ?? null)) apart++;
        if (sim.terrainRefusal() !== null) {
          refusedFrames++;
          if (!REFUSAL.test(last)) stale++;
        }
        await new Promise((r) => setImmediate(r));
      }
      return { said: [...said], refusedFrames, stale, apart, last };
    };
    const jumpSays = (): string => {
      const answer = sim.commands.jump!({ tick: sim.tick + 1200 });
      return answer.ok ? 'ok' : (answer.reason ?? 'refused without a reason');
    };

    // THE PARKED CRAFT HAS JUST COME WITHIN REACH OF ITS BODY, in a loop that never awaits: the first frames say that
    // the ground is loading (the request is in flight), and from the frame in which the authority has refused it the
    // strip says so, though nothing of the session's state changed with that answer.
    const arriving = await run(150);
    expect(sim.terrainRefusal()?.bodyId).toBe(SECOND);
    expect(arriving.refusedFrames).toBeGreaterThan(100);
    expect(arriving.stale, `the strip said ${JSON.stringify(arriving.said)}`).toBe(0);
    expect(arriving.apart).toBe(0);
    expect(arriving.said).toEqual([LOADING, 'held: THE REFUSAL']);
    expect(jumpSays()).toBe(arriving.last);

    // BEFORE THE SEAT: the pilot in her own craft, the clock held for the parked one; the refusal is asked again now and then.
    await settle(sim);
    const before = await run(150);
    expect(before.refusedFrames).toBeGreaterThan(100);
    expect(before.stale).toBe(0);
    expect(before.apart).toBe(0);
    expect(before.said).toEqual(['held: THE REFUSAL']);
    expect(jumpSays()).toBe(before.last);

    // THE SEAT OF THE REFUSED CRAFT IS TAKEN: its island asks for the body anew, and is refused.
    expect((await sim.universe.attach('second')).ok).toBe(true);
    const seated = await run(150);
    expect(seated.refusedFrames).toBeGreaterThan(100);
    expect(seated.stale, `the strip said ${JSON.stringify(seated.said)}`).toBe(0);
    expect(seated.apart).toBe(0);
    expect(seated.last).toMatch(REFUSAL);
    expect(jumpSays()).toBe(seated.last);
    expect(sim.peek().warp.limitedBy).toBe(seated.last);
    // (The seat's own sentence is said only while its request is in flight for the first time: no refusal stood then.)
    expect(seated.said.filter((t) => t !== 'held: THE REFUSAL' && t !== WAITING)).toEqual([]);

    // BACK IN HER OWN CRAFT: the parked craft is asked for outside the islands again, and is refused.
    expect((await sim.universe.attach(own)).ok).toBe(true);
    const back = await run(150);
    expect(back.refusedFrames).toBeGreaterThan(100);
    expect(back.stale, `the strip said ${JSON.stringify(back.said)}`).toBe(0);
    expect(back.apart).toBe(0);
    expect(back.last).toMatch(REFUSAL);
    expect(jumpSays()).toBe(back.last);
    expect(back.said.filter((t) => t !== 'held: THE REFUSAL' && t !== LOADING)).toEqual([]);

    // A refused request that is being asked again keeps the refusal's sentence: looked at until the policy asks, the strip does not change.
    let looks = 0;
    for (; looks < 100_000 && !(sim.held && sim.terrainRefusal() === null); looks++) void sim.held;
    expect(sim.terrainRefusal()).toBeNull();
    expect(sim.heldFor()).toMatch(REFUSAL);
    expect(sim.peek().time.limitedBy).toMatchObject({ kind: 'held', text: expect.stringMatching(REFUSAL) as unknown });
    sim.dispose();
    expect(terrain.holdings()).toEqual([]);
  }, 300_000);
});
