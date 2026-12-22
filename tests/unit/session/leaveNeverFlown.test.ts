/**
 * A CRAFT THAT NEVER FLEW AND IS LEFT IS ROLLED BACK AND ITS PAD IS FREE AT ONCE (the
 * lead's word of 2026-12-08: "from the transit as from the pad, by the same path Leave takes"). The app's own case,
 * tests/unit/app/leaveUnflown.test.ts, leaves the seat from the transit and from the pad after 60 frames at rest;
 * these are the session's: what "flown" is (src/session/local.ts `onPad`: a lever off rest that reached the seat,
 * or a stage the island fired); the pad's board free in the turn of the leave, with nothing of the craft left in
 * view; leaving twice; leaving while the next launch is still on its way.
 *
 * RESTATED BY REQUEST session-switch-14 (the lead's decision of 2026-12-08: ONE RULE IN EVERY UNIVERSE - a craft that
 * stands on its pad when its pilot leaves it goes back to the hangar and the pad is released, flown or not): the
 * first two cases asserted that a craft flown by a lever or by a stage "stays on its pad (U16)" when it is left. It
 * is flown (the pad board says 'occupied', it is a ship of hers while she sits in it), and it is rolled back at the
 * leave all the same: it has not left its pad. The line ("flown" matters once the craft has CLEARED its pad: the
 * rules' pads.clearAltitude over it and pads.clearDistance from it, the lead's ruling (b)) and the other ways of
 * leaving are held in leaveOnPad.test.ts.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SeatResult } from '@/core/contracts/session';
import type { SimEvent } from '@/core/contracts/sim';
import { createLocalSession, type LocalUniverseSession } from '@/session';
import { controls, flatTerrain, loadLibrary } from './fixtures';
import { inconsistencies } from './helpers';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const SCENARIO = 'lunar-direct';
const heavyPads = (): string[] => {
  const sc = defs.scenarios[SCENARIO]!;
  return defs.sites[sc.site]!.pads.filter((p) => p.class === 'heavy').map((p) => p.id);
};
const siteId = (): string => defs.scenarios[SCENARIO]!.site;
const request = (pad: string, name: string) => {
  const sc = defs.scenarios[SCENARIO]!;
  return { vehicleId: sc.vehicle, site: sc.site, pad, slot: { kind: 'live' as const }, name };
};

async function universe(options: { launchSliceVertices?: number } = {}): Promise<LocalUniverseSession> {
  const sim = createLocalSession(defs, 'local-universe', { terrain: flatTerrain(defs, { earth: 21.62, moon: -1900 }), ...options });
  await sim.ready;
  return sim;
}
async function launch(sim: LocalUniverseSession, pad: string, name: string): Promise<string> {
  const r = await sim.universe.spawn(request(pad, name));
  if (!r.ok) throw new Error(r.reason);
  return r.vesselId;
}
/** Frames at rest: the levers given and nothing off rest (the transit's flight to the pad: the player has no controls yet). */
function rest(sim: LocalUniverseSession, frames: number): SimEvent[] {
  const events: SimEvent[] = [];
  for (let k = 0; k < frames; k++) {
    sim.setControls(controls());
    sim.advance(1 / 60);
    events.push(...sim.snapshot().events);
  }
  return events;
}
const padOf = (sim: LocalUniverseSession, pad: string) => sim.stores.pads.get().find((p) => p.siteId === siteId() && p.padId === pad);

describe('what flown is - and that a flown craft still on its pad is rolled back when it is left (request session-switch-14)', () => {
  it('one lever off rest (a throttle) is flying: the pad occupied, a ship of the player; left on its pad, it goes back to the hangar and the pad is free in the turn of the leave (request session-switch-14)', async () => {
    const sim = await universe();
    const pad = heavyPads()[0]!;
    const id = await launch(sim, pad, 'Throttled');
    rest(sim, 30);
    sim.setControls(controls({ throttle: 0.05 }));
    sim.advance(1 / 60);
    sim.setControls(controls());
    rest(sim, 10);
    expect(padOf(sim, pad)).toMatchObject({ state: 'occupied', vesselId: id });
    expect(sim.stores.ships.get().map((s) => s.vesselId)).toEqual([id]);
    // Throttled up and shut down again, it has gone nowhere: it is in its clamps.
    expect(sim.peek().vessels.find((v) => v.id === id)!.situation).toBe('prelaunch');
    const answer = sim.universe.detach();
    expect(padOf(sim, pad), 'the board, read in the turn of the leave').toMatchObject({ state: 'free', vesselId: null });
    expect(await answer).toEqual({ ok: true });
    expect(sim.directory.vessels.has(id)).toBe(false);
    expect(sim.stores.ships.get()).toEqual([]);
    const s = sim.snapshot();
    expect(s.events.filter((e) => e.type === 'padReleased').map((e) => [e.vesselId, e.padId, e.reason])).toEqual([[id, pad, 'rolledBack']]);
    expect([s.activeVesselId, s.followedVesselId]).toEqual([null, null]);
    expect(inconsistencies(sim)).toEqual([]);
    sim.dispose();
  });

  it('one stage the island fired, with no lever ever off rest, is flying; staged and still in its clamps, left, it goes back to the hangar (request session-switch-14)', async () => {
    const sim = await universe();
    const pad = heavyPads()[0]!;
    const id = await launch(sim, pad, 'Staged');
    rest(sim, 30);
    expect(sim.commands.stage()).toEqual({ ok: true });
    rest(sim, 10);
    expect(padOf(sim, pad)).toMatchObject({ state: 'occupied', vesselId: id });
    expect(sim.peek().vessels.find((v) => v.id === id)!.situation).toBe('prelaunch');
    expect(await sim.universe.detach()).toEqual({ ok: true });
    expect(sim.directory.vessels.has(id)).toBe(false);
    expect(padOf(sim, pad)).toMatchObject({ state: 'free', vesselId: null });
    expect(sim.stores.ships.get()).toEqual([]);
    const events = [...sim.snapshot().events, ...rest(sim, 5)];
    expect(events.filter((e) => e.type === 'padReleased' && e.vesselId === id).map((e) => e.type === 'padReleased' && e.reason)).toEqual(['rolledBack']);
    expect(inconsistencies(sim)).toEqual([]);
    sim.dispose();
  });

  it('what is not flying: frames at rest, the SAS, a rate of the clock (the craft is rolled back when it is left)', async () => {
    const sim = await universe();
    const pad = heavyPads()[0]!;
    const id = await launch(sim, pad, 'Only looked at');
    rest(sim, 30);
    sim.commands.setSasEnabled(true);
    sim.commands.setSasEnabled(false);
    sim.commands.setWarpLevel(1);
    sim.commands.setWarpLevel(0);
    rest(sim, 10);
    expect(padOf(sim, pad)).toMatchObject({ state: 'reserved', vesselId: id });
    expect(await sim.universe.detach()).toEqual({ ok: true });
    expect(sim.directory.vessels.has(id)).toBe(false);
    expect(padOf(sim, pad)).toMatchObject({ state: 'free', vesselId: null });
    sim.dispose();
  });
});

describe('a craft that never flew, left', () => {
  it('in the turn the launch answered (no frame between: the transit still waits for the craft): the pad board reads free before the command has resolved, and the listeners of the pads store were told', async () => {
    const sim = await universe();
    const pad = heavyPads()[0]!;
    const id = await launch(sim, pad, 'Left at once');
    expect(padOf(sim, pad)).toMatchObject({ state: 'reserved', vesselId: id });
    let told = 0;
    sim.stores.pads.subscribe(() => told++);
    const answer = sim.universe.detach();
    // The same turn: nothing advanced, nothing awaited.
    expect(padOf(sim, pad), 'the board, read in the frame of the leave').toMatchObject({ state: 'free', vesselId: null });
    expect(told, 'the pads store told its listeners').toBeGreaterThan(0);
    expect(sim.directory.vessels.has(id)).toBe(false);
    expect(await answer).toEqual({ ok: true });
    // The next snapshot says what happened, and shows nothing of the craft: no seat, nothing followed, no wreck on the pad.
    const s = sim.snapshot();
    expect(s.events.filter((e) => e.type === 'padReleased').map((e) => [e.vesselId, e.siteId, e.padId, e.reason])).toEqual([[id, siteId(), pad, 'rolledBack']]);
    expect(s.events.filter((e) => e.type === 'vesselRemoved').map((e) => [e.vesselId, e.reason])).toEqual([[id, 'rolledBack']]);
    expect([s.activeVesselId, s.followedVesselId]).toEqual([null, null]);
    expect(s.vessels.map((v) => v.id)).not.toContain(id);
    expect(sim.stores.ships.get()).toEqual([]);
    // Frames go on: no objectives of a craft that is gone fail, nothing comes back, the session is consistent.
    const later = rest(sim, 120);
    expect(later.filter((e) => e.type === 'missionFailed')).toEqual([]);
    expect(padOf(sim, pad)).toMatchObject({ state: 'free', vesselId: null });
    expect(sim.snapshot().vessels.map((v) => v.id)).not.toContain(id);
    expect(inconsistencies(sim)).toEqual([]);
    sim.dispose();
  });

  it('left twice: the second leave is refused (no seat) and changes nothing; the next launch is seated on the same pad and flies', async () => {
    const sim = await universe();
    const pad = heavyPads()[0]!;
    const first = await launch(sim, pad, 'Left twice');
    rest(sim, 20);
    expect(await sim.universe.detach()).toEqual({ ok: true });
    const pads = JSON.stringify(sim.stores.pads.get());
    const rows = [...sim.directory.vessels.keys()];
    expect(await sim.universe.detach()).toEqual({ ok: false, reason: 'The session has no seat' });
    expect(JSON.stringify(sim.stores.pads.get())).toBe(pads);
    expect([...sim.directory.vessels.keys()]).toEqual(rows);
    expect(sim.directory.vessels.has(first)).toBe(false);
    rest(sim, 20);
    const second = await launch(sim, pad, 'Then flown');
    expect(padOf(sim, pad)).toMatchObject({ state: 'reserved', vesselId: second });
    expect(sim.snapshot().activeVesselId).toBe(second);
    sim.setControls(controls({ throttle: 0.05 }));
    sim.advance(1 / 60);
    expect(padOf(sim, pad)).toMatchObject({ state: 'occupied', vesselId: second });
    expect(inconsistencies(sim)).toEqual([]);
    sim.dispose();
  });

  it('left while the next launch is still on its way (its analysis and ground in slices): the craft left is rolled back at once; the launch on its way is seated when its slices are done, and is itself a craft never flown', async () => {
    const sim = await universe({ launchSliceVertices: 1024 });
    const [padA, padB] = heavyPads() as [string, string];
    // The first craft, in slices too: the frames give the launch its turns.
    const run = async (pending: Promise<SeatResult>): Promise<SeatResult> => {
      let answer: SeatResult | null = null;
      void pending.then((r) => (answer = r));
      for (let k = 0; answer === null && k < 10_000; k++) {
        rest(sim, 1);
        await new Promise<void>((turn) => setImmediate(turn));
      }
      if (answer === null) throw new Error('the launch was never answered');
      return answer;
    };
    const a = await run(sim.universe.spawn(request(padA, 'Left first')));
    if (!a.ok) throw new Error(a.reason);
    rest(sim, 10);
    // The next launch is asked, and is still on its way: no frame has given it a turn.
    let answeredB: SeatResult | null = null;
    const pendingB = sim.universe.spawn(request(padB, 'On its way'));
    void pendingB.then((r) => (answeredB = r));
    await new Promise<void>((turn) => setImmediate(turn));
    expect(answeredB).toBeNull();
    expect(await sim.universe.detach()).toEqual({ ok: true });
    expect(padOf(sim, padA), 'the pad of the craft left is free at once').toMatchObject({ state: 'free', vesselId: null });
    expect(sim.directory.vessels.has(a.vesselId)).toBe(false);
    const b = await run(pendingB);
    if (!b.ok) throw new Error(b.reason);
    expect(padOf(sim, padB)).toMatchObject({ state: 'reserved', vesselId: b.vesselId });
    expect(sim.snapshot().activeVesselId).toBe(b.vesselId);
    // Left in its turn, it goes back to the hangar too.
    expect(await sim.universe.detach()).toEqual({ ok: true });
    expect(sim.stores.pads.get().filter((p) => p.siteId === siteId() && (p.padId === padA || p.padId === padB)).map((p) => p.state)).toEqual(['free', 'free']);
    expect(sim.stores.ships.get()).toEqual([]);
    expect(inconsistencies(sim)).toEqual([]);
    sim.dispose();
  });

  it('left with no seat while the first launch is still on its way: refused (nothing to leave); the launch withdrawn places nothing', async () => {
    const sim = await universe({ launchSliceVertices: 1024 });
    const pad = heavyPads()[0]!;
    let answer: SeatResult | null = null;
    const pending = sim.universe.spawn(request(pad, 'Never placed')).then((r) => (answer = r));
    await new Promise<void>((turn) => setImmediate(turn));
    expect(answer).toBeNull();
    expect(await sim.universe.detach()).toEqual({ ok: false, reason: 'The session has no seat' });
    expect(await sim.universe.cancelSpawn()).toEqual({ ok: true });
    await pending;
    expect(answer).toMatchObject({ ok: false });
    rest(sim, 10);
    expect(padOf(sim, pad)).toMatchObject({ state: 'free', vesselId: null });
    expect([...sim.directory.vessels.values()].filter((r) => r.status !== 'tombstone')).toEqual([]);
    sim.dispose();
  });
});
