/**
 * A terrain load that is REFUSED must not hang a headless run (the terrain
 * protocol of src/core/contracts/session.ts; review 2 of solar-system-sim, finding N1).
 *
 * The terrain authority may refuse a load for its byte budget. The session then holds its clock, and what
 * its pending promise does is the session's business: it may STAY OPEN (the terrain policy as it stood on
 * 2026-12-01) or SETTLE AT THE REFUSAL with the clock still held (the change being made to it). A loop
 * that only awaits the promise hangs on the first, and one that only believes "nothing is pending" steps a
 * held clock for ever on the second. `awaitSessionTerrain` asks the session for a refusal after every call
 * of `terrainPending()`; the runner stops with the reason 'terrainRefused' and the authority's sentence.
 * Both behaviours are flown here, in front of the fake session (its own terrain is all in memory).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { NEUTRAL_CONTROLS, type Pilot } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { LocalSession } from '@/core/contracts/session';
import { terrainRefusalText, type TerrainRefusal } from '@/core/contracts/terrain';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { awaitSessionTerrain, replayHeadless, runHeadless } from '@/pilot';
import { refusalText } from '@/sim/island/terrainPolicy';

const MIB = 1024 * 1024;
const REFUSAL: TerrainRefusal = {
  ok: false,
  reason: 'overBudget',
  bodyId: 'mars',
  slot: 'body:island-1',
  neededBytes: 48 * MIB,
  budgetBytes: 256 * MIB,
  usedBytes: 230 * MIB,
  evictableBytes: 0,
  held: [{ bodyId: 'earth', bytes: 180 * MIB, slots: ['body:home'] }],
};
const SENTENCE = 'Terrain memory is full: mars needs 48.0 MiB more, 230 of 256 MiB are in use (held: earth)';

/** What the pending promise does once a request stands refused. */
type Behaviour = 'staysOpen' | 'settlesAtRefusal';

interface Fronted {
  sim: LocalSession;
  /** Steps and rails advances that moved the clock, and those asked of a clock that was held (they do nothing). */
  moves(): number;
  heldMoves(): number;
  /** The calls of the two questions, in order. */
  asked(): readonly string[];
}

/**
 * A session with a terrain authority in front of it. After `movesBefore` moves of the clock the session needs
 * ground: a load is in flight for one turn of the event loop and is then answered, in or refused. While the
 * load is in flight or refused the clock is held: a step or an advance does nothing.
 */
function fronted(inner: LocalSession, o: { movesBefore: number; answer: 'in' | 'refused'; behaviour: Behaviour }): Fronted {
  let moves = 0;
  let heldMoves = 0;
  let state: 'idle' | 'loading' | 'refused' | 'in' = 'idle';
  let inFlight: Promise<void> | null = null;
  const open = new Promise<void>(() => undefined);
  const asked: string[] = [];
  const held = (): boolean => state === 'loading' || state === 'refused';
  const need = (): void => {
    if (state !== 'idle' || moves < o.movesBefore) return;
    state = 'loading';
    inFlight = new Promise<void>((resolve) =>
      setTimeout(() => {
        state = o.answer === 'in' ? 'in' : 'refused';
        resolve();
      }, 0),
    );
  };
  const own: Record<string, unknown> = {
    terrainPending: (): Promise<void> | null => {
      need();
      asked.push('pending');
      if (state === 'loading') return inFlight;
      if (state === 'refused') return o.behaviour === 'staysOpen' ? open : null;
      return null;
    },
    terrainRefusal: (): TerrainRefusal | null => {
      asked.push('refusal');
      return state === 'refused' ? REFUSAL : null;
    },
    step: (): void => {
      if (held()) heldMoves++;
      else {
        moves++;
        inner.step();
      }
    },
    advanceRails: (targetUt: number): number => {
      if (held()) {
        heldMoves++;
        return inner.peek().simUt;
      }
      moves++;
      return inner.advanceRails(targetUt);
    },
  };
  const sim = new Proxy(inner, {
    get(target, key) {
      if (key === 'held') return held();
      if (typeof key === 'string' && key in own) return own[key];
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { sim, moves: () => moves, heldMoves: () => heldMoves, asked: () => asked };
}

const idlePilot = (): Pilot => ({ update: () => ({ ...NEUTRAL_CONTROLS, translate: { ...NEUTRAL_CONTROLS.translate } }), phase: 'idle', done: false, failure: null });

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});
const session = (): LocalSession => createFakeSim(defs, { scene: 'lowOrbit' });

describe('the sentence of a refusal', () => {
  it('is one sentence for a session and for a runner', () => {
    expect(terrainRefusalText(REFUSAL)).toBe(SENTENCE);
    expect(terrainRefusalText({ ...REFUSAL, held: [] })).toBe('Terrain memory is full: mars needs 48.0 MiB more, 230 of 256 MiB are in use');
    // The terrain policy of the simulation states the sentence too (its `refusalText`, what `time.limitedBy` shows a
    // player); src/pilot may not import it, so the contract has the sentence, and the two are held equal here.
    expect(refusalText(REFUSAL)).toBe(terrainRefusalText(REFUSAL));
    expect(refusalText({ ...REFUSAL, held: [] })).toBe(terrainRefusalText({ ...REFUSAL, held: [] }));
  });
});

describe('awaitSessionTerrain', () => {
  it('a session whose terrain is all in memory: nothing to wait for, and it is never held', async () => {
    const sim = session();
    await sim.ready;
    expect(sim.held).toBe(false);
    expect(sim.terrainRefusal()).toBeNull();
    expect(await awaitSessionTerrain(sim)).toBeNull();
  });

  it('a load that comes in is awaited, and the answer is null', async () => {
    const f = fronted(session(), { movesBefore: 0, answer: 'in', behaviour: 'staysOpen' });
    expect(await awaitSessionTerrain(f.sim)).toBeNull();
    // Asked, found in flight and not refused, awaited; asked again, in.
    expect(f.asked()).toEqual(['pending', 'refusal', 'pending', 'refusal']);
    expect(f.sim.held).toBe(false);
  });

  for (const behaviour of ['staysOpen', 'settlesAtRefusal'] as const) {
    it(`a refused load (the pending promise ${behaviour === 'staysOpen' ? 'stays open' : 'settles at the refusal, and nothing is pending after it'}): the refusal is returned, and nothing hangs`, async () => {
      const f = fronted(session(), { movesBefore: 0, answer: 'refused', behaviour });
      const got = await awaitSessionTerrain(f.sim);
      expect(got).toBe(REFUSAL);
      // The refusal is asked after EVERY call of terrainPending: before the await and before a null is believed.
      expect(f.asked()).toEqual(['pending', 'refusal', 'pending', 'refusal']);
      expect(f.sim.held).toBe(true);
      // Asked again, it says the same at once (it does not wait for memory that will not come free).
      expect(await awaitSessionTerrain(f.sim)).toBe(REFUSAL);
    });
  }
});

describe('the headless runner and a refused terrain load', () => {
  for (const behaviour of ['staysOpen', 'settlesAtRefusal'] as const) {
    it(`stops with the reason and the authority's sentence, without stepping the held clock (${behaviour})`, async () => {
      const f = fronted(session(), { movesBefore: 7, answer: 'refused', behaviour });
      const run = await runHeadless(f.sim, idlePilot(), { maxTicks: 400 });
      expect(run.reason).toBe('terrainRefused');
      expect(run.failure).toBe(SENTENCE);
      // The flight went as far as the clock could move, and not one step was asked of the held clock.
      expect(f.moves()).toBe(7);
      expect(run.stats.steps + run.stats.railsAdvances).toBe(7);
      expect(f.heldMoves()).toBe(0);
      expect(run.last.simUt).toBe(run.finalUt);
      expect(run.simTime).toBeGreaterThan(0);

    });

    it(`a replay stops the same way: the log of a whole flight, replayed on a session that is refused its ground on the way (${behaviour})`, async () => {
      const whole = await runHeadless(session(), idlePilot(), { maxTicks: 20 });
      expect(whole.reason).toBe('tickLimit');
      const f = fronted(session(), { movesBefore: 7, answer: 'refused', behaviour });
      // (An idle pilot's log ends at its first tick: the replay is told how many ticks the flight had.)
      const replay = await replayHeadless(f.sim, whole.inputLog, { ticks: whole.stats.ticks });
      expect(replay.reason).toBe('terrainRefused');
      expect(replay.failure).toBe(SENTENCE);
      expect(f.moves()).toBe(7);
      expect(f.heldMoves()).toBe(0);
      expect(replay.finalUt).toBeLessThan(whole.finalUt);
    });
  }

  it('a load that comes in holds the run for its wait only: it flies on to its own end', async () => {
    const f = fronted(session(), { movesBefore: 7, answer: 'in', behaviour: 'staysOpen' });
    const run = await runHeadless(f.sim, idlePilot(), { maxTicks: 20 });
    expect(run.reason).toBe('tickLimit');
    expect(run.failure).toBeNull();
    expect(f.moves()).toBeGreaterThan(7);
    expect(f.heldMoves()).toBe(0);
  });

  it('a run that does not await terrain (the protocol tests) never asks', async () => {
    const f = fronted(session(), { movesBefore: 3, answer: 'refused', behaviour: 'staysOpen' });
    const run = await runHeadless(f.sim, idlePilot(), { maxTicks: 5, awaitTerrain: false });
    expect(run.reason).toBe('tickLimit');
    expect(f.asked()).toEqual([]);
  });
});
