/**
 * A PAD IS OCCUPIED BY WHAT RESTS ON ITS MOUNT, NOT BY ITS HISTORY. In a LocalSession a craft of hers at rest on a pad's
 * mount, whichever pad it left, makes the pad read 'occupied', named; a launch to that pad recovers it to the hangar
 * first and says so, so that nothing of hers is under the new craft; a launch to another pad leaves it resting. What
 * stands beside the mount is in nobody's way: the pad stays free, and a launch from it leaves the craft where it is.
 *
 * How the craft comes to rest by a pad: it flies past its pad's clearance, and is then set down by the session's debug
 * placement, moving with the ground (the stack cannot fly itself down).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import { padTitle } from '@/core/defs/sites';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { createLocalSession, type LocalUniverseSession } from '@/session';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { controls, flatTerrain, loadLibrary } from './fixtures';
import { inconsistencies } from './helpers';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const SITE = 'ka-lae';
const TERRAIN = { earth: 21.62, moon: -1900 };

async function universe(): Promise<LocalUniverseSession> {
  const sim = createLocalSession(defs, 'local-universe', { terrain: flatTerrain(defs, TERRAIN) });
  await sim.ready;
  sim.universe.subscribe({ padSites: [SITE] });
  return sim;
}
function rest(sim: LocalUniverseSession, frames: number): SimEvent[] {
  const events: SimEvent[] = [];
  for (let k = 0; k < frames; k++) {
    sim.setControls(controls());
    sim.advance(1 / 60);
    events.push(...sim.snapshot().events);
  }
  return events;
}
async function launch(sim: LocalUniverseSession, pad: string, name: string): Promise<string> {
  const r = await sim.universe.spawn({ vehicleId: defs.scenarios['lunar-direct']!.vehicle, site: SITE, pad, slot: { kind: 'live' }, name });
  if (!r.ok) throw new Error(r.reason);
  return r.vesselId;
}
const padOf = (sim: LocalUniverseSession, pad: string) => sim.stores.pads.get().find((p) => p.siteId === SITE && p.padId === pad);
/** What the snapshot told of a vessel's pad and removal, in sorted order (the two are told in the turn of the launch). */
const told = (events: readonly SimEvent[], vesselId: string): string[] =>
  events.flatMap((e) => (e.vesselId !== vesselId ? [] : e.type === 'padReleased' ? [`padReleased ${e.padId} ${e.reason}`] : e.type === 'vesselRemoved' ? [`vesselRemoved ${e.reason}`] : [])).sort();

/** The stack 'Hopper' from pad `from`, up past its clearance, then set down at rest `metres` from the point of pad `beside`: its id. */
async function hopAndSetDown(sim: LocalUniverseSession, from: string, beside: string, metres = 25): Promise<string> {
  const id = await launch(sim, from, 'Hopper');
  rest(sim, 10);
  const s0 = sim.peek();
  const v0 = s0.vessels.find((v) => v.id === id)!;
  // The radius, fixed to the body, that puts its lowest probe 0.5 m over the ground (flat around both pads).
  const setRadius = v3.len(quat.rotateInv(sim.frames.orientAt(v0.bodyId, s0.simUt), v0.r)) - s0.readouts.altitudeRadar + 0.5;
  sim.commands.setSasEnabled(true);
  sim.setControls(controls({ throttle: 1 }));
  expect(sim.commands.stage()).toEqual({ ok: true });
  for (let k = 0; k < 120 * 90 && padOf(sim, from)?.state !== 'free'; k++) sim.step();
  expect(padOf(sim, from), 'past its clearance: the pad is free').toMatchObject({ state: 'free', vesselId: null });
  sim.setControls(controls());
  for (let k = 0; k < 8; k++) sim.step();
  // (Its parts after the clamps' release.)
  const parts = sim.peek().vessels.find((v) => v.id === id)!.parts.length;
  const point = sim.directory.padPoints().get(`${SITE}/${beside}`)!;
  const up = dirFromLatLon(point.latitude, point.longitude);
  const east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, up));
  const spot = v3.scale(v3.normalize(v3.add(v3.scale(up, setRadius), v3.scale(east, metres))), setRadius);
  const ut = sim.peek().simUt;
  const inertial = (t: number) => quat.rotate(sim.frames.orientAt(v0.bodyId, t), spot);
  sim.debug.setVesselState(id, v0.bodyId, inertial(ut), v3.scale(v3.sub(inertial(ut + 1), inertial(ut - 1)), 0.5));
  for (let k = 0; k < 120 * 30; k++) sim.step();
  const down = sim.peek().vessels.find((v) => v.id === id)!;
  expect([down.situation, down.parts.length], 'at rest, whole').toEqual(['landed', parts]);
  expect(sim.directory.vessels.get(id)).toMatchObject({ landed: true });
  return id;
}

/** The new craft on `pad` stands in its clamps, whole, five seconds on: nothing is under it. */
function standsWhole(sim: LocalUniverseSession, id: string): void {
  const parts = sim.peek().vessels.find((v) => v.id === id)!.parts.length;
  rest(sim, 300);
  const now = sim.peek().vessels.find((v) => v.id === id)!;
  expect([now.situation, now.parts.length]).toEqual(['prelaunch', parts]);
}

describe("a craft of hers at rest on a pad's mount occupies the pad; a launch to it recovers the craft first", () => {
  it('a craft that flew past its pad\'s clearance and came to rest again 25 m from where it stood: the pad reads occupied by it; left there it is kept (it cleared its pad); a launch to another pad leaves it resting; a launch to its pad recovers it, and nothing of hers is under the new craft', async () => {
    const sim = await universe();
    const id = await hopAndSetDown(sim, 'lc-1', 'lc-1');
    expect(padOf(sim, 'lc-1'), 'occupied by what rests on it').toMatchObject({ state: 'occupied', vesselId: id });

    // LEFT THERE IT IS KEPT (it cleared its pad), and it still occupies the pad.
    expect(await sim.universe.detach()).toEqual({ ok: true });
    expect(sim.directory.vessels.has(id)).toBe(true);
    expect(padOf(sim, 'lc-1')).toMatchObject({ state: 'occupied', vesselId: id });
    // A LAUNCH TO ANOTHER PAD (4 km off) leaves it resting.
    const elsewhere = await launch(sim, 'lc-2', 'Elsewhere');
    let events = sim.snapshot().events;
    expect(told(events, id)).toEqual([]);
    expect([padOf(sim, 'lc-1'), padOf(sim, 'lc-2')]).toMatchObject([
      { state: 'occupied', vesselId: id },
      { state: 'reserved', vesselId: elsewhere },
    ]);
    expect(sim.stores.ships.get().map((s) => s.vesselId)).toContain(id);
    rest(sim, 30);
    // A LAUNCH TO ITS PAD recovers it first, in the turn of the launch (and 'Elsewhere', never flown, goes back to the
    // hangar: the launch is asked from its seat).
    const over = await launch(sim, 'lc-1', 'Over it');
    events = sim.snapshot().events;
    expect(sim.directory.vessels.has(id)).toBe(false);
    expect(told(events, id)).toEqual(['padReleased lc-1 safed', 'vesselRemoved recovered']);
    expect(told(events, elsewhere)).toEqual(['padReleased lc-2 rolledBack', 'vesselRemoved rolledBack']);
    expect(sim.stores.feed.get().map((f) => f.text)).toContain(`Hopper rested on ${padTitle(defs.sites[SITE]!, 'lc-1')}: it was recovered to the hangar for the next launch`);
    expect([padOf(sim, 'lc-1'), padOf(sim, 'lc-2')]).toMatchObject([
      { state: 'reserved', vesselId: over },
      { state: 'free', vesselId: null },
    ]);
    expect(sim.stores.ships.get().map((s) => s.vesselId)).not.toContain(id);
    standsWhole(sim, over);
    expect(inconsistencies(sim)).toEqual([]);
    sim.dispose();
  });

  it('a craft of hers at rest on a pad it never launched from: that pad reads occupied by it, the pad it left free; a launch to another pad leaves it resting; a launch to that pad recovers it first', async () => {
    const sim = await universe();
    const id = await hopAndSetDown(sim, 'lc-1', 'lc-2');
    expect([padOf(sim, 'lc-1'), padOf(sim, 'lc-2')]).toMatchObject([
      { state: 'free', vesselId: null },
      { state: 'occupied', vesselId: id },
    ]);
    // A LAUNCH TO ANOTHER PAD, from its seat: it is left (it has cleared the pad it left: kept), and rests where it is.
    const elsewhere = await launch(sim, 'lc-1', 'Elsewhere');
    let events = sim.snapshot().events;
    expect(told(events, id)).toEqual([]);
    expect(sim.directory.vessels.get(id)).toMatchObject({ status: 'passive', landed: true });
    expect([padOf(sim, 'lc-1'), padOf(sim, 'lc-2')]).toMatchObject([
      { state: 'reserved', vesselId: elsewhere },
      { state: 'occupied', vesselId: id },
    ]);
    rest(sim, 30);
    // A LAUNCH TO THAT PAD recovers it first.
    const over = await launch(sim, 'lc-2', 'Over it');
    events = sim.snapshot().events;
    expect(sim.directory.vessels.has(id)).toBe(false);
    expect(told(events, id)).toEqual(['padReleased lc-2 safed', 'vesselRemoved recovered']);
    expect(padOf(sim, 'lc-2')).toMatchObject({ state: 'reserved', vesselId: over });
    standsWhole(sim, over);
    expect(inconsistencies(sim)).toEqual([]);
    sim.dispose();
  });

  it('a craft of hers at rest beside a pad is in nobody\'s way: the pad is free, and a launch from it leaves the craft where it stands', async () => {
    const sim = await universe();
    const id = await hopAndSetDown(sim, 'lc-1', 'lc-1', 120);
    expect(padOf(sim, 'lc-1')).toMatchObject({ state: 'free', vesselId: null });
    const next = await launch(sim, 'lc-1', 'Next');
    expect(told(sim.snapshot().events, id)).toEqual([]);
    expect(sim.directory.vessels.get(id)).toMatchObject({ landed: true });
    expect(padOf(sim, 'lc-1')).toMatchObject({ state: 'reserved', vesselId: next });
    standsWhole(sim, next);
    expect(inconsistencies(sim)).toEqual([]);
    sim.dispose();
  });
});
