/**
 * REQUEST session-switch-14 WITH THE LEAD'S RULINGS OF 2026-12-08: ONE RULE IN EVERY UNIVERSE - A CRAFT THAT HAS NOT
 * CLEARED ITS PAD WHEN ITS PILOT LEAVES IT GOES BACK TO THE HANGAR AND THE PAD IS RELEASED, flown or not. "Flown" matters
 * once the craft has LEFT its pad, and THE LINE IS THE PAD'S CLEARANCE as the shared directory states it
 * (src/universe/pads.ts `clearOfPad`: above the rules' `pads.clearAltitude` over the pad's point and more than
 * `pads.clearDistance` from it; src/session/local.ts `onPad`, `notePads`). Leaving is leaving however it is done:
 * `detach`, `attach` to another vessel, `cycleActiveVessel`, and a launch from the seat (ruling (a)).
 * tests/unit/session/leaveNeverFlown.test.ts holds the throttle and the stage in the clamps.
 *
 * Here: the line itself (one physics step before the session finds the craft clear of its pad, some 1,500 m over it,
 * the craft left goes back to the hangar; at that step it is a ship of hers and is kept); a craft that lifted off and
 * came down on its pad again has not cleared it and goes back (until the ruling it was kept: it had left its clamps);
 * cycling to a ship of hers, attaching to one, and a launch from the seat roll the craft on its pad back in the same
 * turn; the scenario's own craft, flown from its start, likewise. And no launch of a LocalSession waits for its pad.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { createLocalSession, type LocalUniverseSession } from '@/session';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { orbiter } from '../sim-island/helpers';
import { controls, flatTerrain, loadLibrary } from './fixtures';
import { inconsistencies } from './helpers';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const SCENARIO = 'lunar-direct';
const TERRAIN = { earth: 21.62, moon: -1900 };
const heavyPads = (): string[] => {
  const sc = defs.scenarios[SCENARIO]!;
  return defs.sites[sc.site]!.pads.filter((p) => p.class === 'heavy').map((p) => p.id);
};
const siteId = (): string => defs.scenarios[SCENARIO]!.site;
const request = (pad: string, name: string) => {
  const sc = defs.scenarios[SCENARIO]!;
  return { vehicleId: sc.vehicle, site: sc.site, pad, slot: { kind: 'live' as const }, name };
};

async function universe(): Promise<LocalUniverseSession> {
  const sim = createLocalSession(defs, 'local-universe', { terrain: flatTerrain(defs, TERRAIN) });
  await sim.ready;
  return sim;
}
async function launch(sim: LocalUniverseSession, pad: string, name: string): Promise<string> {
  const r = await sim.universe.spawn(request(pad, name));
  if (!r.ok) throw new Error(r.reason);
  return r.vesselId;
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
/** A lever off rest for one frame and back: the craft is flown (`onPad`), and goes nowhere. */
function touch(sim: LocalUniverseSession): void {
  sim.setControls(controls({ throttle: 0.05 }));
  sim.advance(1 / 60);
  rest(sim, 2);
}
const padOf = (sim: LocalUniverseSession, pad: string) => sim.stores.pads.get().find((p) => p.siteId === siteId() && p.padId === pad);
const shipOf = (sim: LocalUniverseSession, vesselId: string) => sim.stores.ships.get().find((s) => s.vesselId === vesselId);
const rolledBack = (events: readonly SimEvent[], vesselId: string): number => events.filter((e) => e.type === 'padReleased' && e.vesselId === vesselId && e.reason === 'rolledBack').length;
/** The rule's own measure of the craft against its pad (src/universe/host.ts `range`): its height over the pad's point and its distance from it. */
function overPad(sim: LocalUniverseSession, vesselId: string, pad: string): { height: number; distance: number } {
  const s = sim.peek();
  const v = s.vessels.find((x) => x.id === vesselId)!;
  const point = sim.directory.padPoints().get(`${siteId()}/${pad}`)!;
  const radius = defs.bodies[point.bodyId]!.radius + point.altitude;
  const at = v3.scale(quat.rotate(sim.frames.orientAt(point.bodyId, s.simUt), dirFromLatLon(point.latitude, point.longitude)), radius);
  return { height: v3.len(v.r) - radius, distance: v3.dist(v.r, at) };
}

describe("THE LINE IS THE PAD'S CLEARANCE (the rules' pads.clearAltitude and pads.clearDistance, as the shared directory measures them)", () => {
  /** Full throttle and the first stage on a heavy pad, straight up, one physics step at a time for `steps` steps, or until the rule's measure finds it clear of its pad. */
  async function climb(steps: number | null): Promise<{ sim: LocalUniverseSession; id: string; pad: string; steps: number }> {
    const rules = defs.rules!['local']!.pads;
    const sim = await universe();
    const pad = heavyPads()[0]!;
    const id = await launch(sim, pad, 'Climber');
    rest(sim, 10);
    sim.commands.setSasEnabled(true);
    sim.setControls(controls({ throttle: 1 }));
    expect(sim.commands.stage()).toEqual({ ok: true });
    const clear = (): boolean => {
      const m = overPad(sim, id, pad);
      return m.height > rules.clearAltitude && m.distance > rules.clearDistance;
    };
    let k = 0;
    for (; steps === null ? k < 120 * 90 && !clear() : k < steps; k++) sim.step();
    return { sim, id, pad, steps: k };
  }

  it('one physics step before the craft is clear of its pad by the rule - some 1,500 m over it, out of its clamps long since - the craft left goes back to the hangar; at that step it has left its pad and is kept', async () => {
    const rules = defs.rules!['local']!.pads;
    const at = await climb(null);
    const clear = overPad(at.sim, at.id, at.pad);
    expect(clear.height).toBeGreaterThan(rules.clearAltitude);
    expect(clear.distance).toBeGreaterThan(rules.clearDistance);
    expect(shipOf(at.sim, at.id)!.liftoffTick, 'its clamps were released half a minute before').not.toBeNull();

    // The same flight to the step before (the session is deterministic): not clear yet.
    const before = await climb(at.steps - 1);
    expect(before.id).toBe(at.id);
    const below = overPad(before.sim, before.id, before.pad);
    console.log(`the clearance: at step ${at.steps} ${clear.height.toFixed(2)} m over the pad, ${clear.distance.toFixed(2)} m from it; one step before ${below.height.toFixed(2)} m (the rule: ${rules.clearAltitude} m and ${rules.clearDistance} m)`);
    expect(below.height).toBeLessThanOrEqual(rules.clearAltitude);
    expect(padOf(before.sim, before.pad), 'not clear: the pad is still its').toMatchObject({ state: 'occupied', vesselId: before.id });
    expect(before.sim.peek().vessels.find((v) => v.id === before.id)!.situation).toBe('flying');
    const answer = before.sim.universe.detach();
    expect(padOf(before.sim, before.pad), 'the board, in the turn of the leave').toMatchObject({ state: 'free', vesselId: null });
    expect(await answer).toEqual({ ok: true });
    expect(before.sim.directory.vessels.has(before.id), 'before the line: rolled back, in flight').toBe(false);
    expect(rolledBack(before.sim.snapshot().events, before.id)).toBe(1);
    expect(inconsistencies(before.sim)).toEqual([]);
    before.sim.dispose();

    // At the step it is clear: a ship of hers, kept by the rules (U16: the throttle closed, it flies on unattended); the
    // pad is free (the session measures at the leave as well as at its control ticks).
    expect(await at.sim.universe.detach()).toEqual({ ok: true });
    expect(padOf(at.sim, at.pad)).toMatchObject({ state: 'free', vesselId: null });
    expect(at.sim.directory.vessels.has(at.id), 'at the line: kept').toBe(true);
    expect(shipOf(at.sim, at.id)).toBeDefined();
    expect(rolledBack([...at.sim.snapshot().events, ...rest(at.sim, 30)], at.id)).toBe(0);
    expect(inconsistencies(at.sim)).toEqual([]);
    at.sim.dispose();
  });

  it('a craft that lifted off and came down on its pad again has NOT cleared it: left there, it goes back to the hangar (it was kept until the ruling: it had left its clamps)', async () => {
    const sim = await universe();
    const pad = heavyPads()[0]!;
    const id = await launch(sim, pad, 'Hopper');
    rest(sim, 10);
    sim.commands.setSasEnabled(true);
    sim.setControls(controls({ throttle: 1 }));
    expect(sim.commands.stage()).toEqual({ ok: true });
    // Up some metres, then down at walking pace onto the pad it left: the thrust follows the vertical speed (an engine's
    // thrust is a share of its full thrust from its least share up, src/sim/vessel/modules/engine.ts; the craft's
    // thrust-to-weight at full thrust is read on the way up). Heights are the radar's over the craft's place on its pad.
    const start = sim.peek().readouts;
    const h0 = start.altitudeRadar;
    let top = 0;
    let full = 0;
    let descending = false;
    let lever = 1;
    let steps = 0;
    let standing = 0;
    for (; steps < 120 * 120; steps++) {
      const s = sim.peek();
      const r = s.readouts;
      const h = r.altitudeRadar - h0;
      top = Math.max(top, h);
      if (!descending) full = Math.max(full, r.twr);
      if (!descending && h > 6) descending = true;
      // Down: it has stood for half a second (it slides along its clamps on its way down between them: contact is not enough).
      standing = descending && s.vessels.find((v) => v.id === id)?.situation === 'landed' && Math.abs(r.verticalSpeed) < 0.02 ? standing + 1 : 0;
      if (standing > 60) break;
      if (descending) {
        const wanted = h > 3 ? -1.2 : -0.8;
        // The share of full thrust that gives the wanted acceleration, and the lever that asks for it (least share 0.5).
        const share = (1 + (wanted - r.verticalSpeed) / 9.81) / full;
        lever = share >= 0.5 ? Math.min(1, 2 * share - 1 + 1e-3) : share > 0.3 ? 1e-3 : 0;
      }
      sim.setControls(controls({ throttle: lever }));
      sim.step();
    }
    expect(descending, 'it climbed').toBe(true);
    expect(top).toBeGreaterThan(6);
    // Down on its pad again where it stood, between its clamps: the engines shut down, ten seconds on the ground.
    sim.setControls(controls());
    for (let k = 0; k < 120 * 10; k++) sim.step();
    const now = sim.peek();
    const back = now.vessels.find((v) => v.id === id)!;
    expect(back, 'it came down whole').toBeDefined();
    const radius = defs.bodies[back.bodyId]!.radius;
    const away = radius * Math.hypot(now.readouts.latitude - start.latitude, Math.cos(start.latitude) * (now.readouts.longitude - start.longitude));
    expect(away, 'metres from where it stood').toBeLessThan(5);
    expect(Math.abs(now.readouts.altitudeRadar - h0), 'metres from the height it stood at').toBeLessThan(1);
    expect(Math.abs(now.readouts.verticalSpeed)).toBeLessThan(0.5);
    expect(shipOf(sim, id)!.liftoffTick, 'it lifted off').not.toBeNull();
    expect(padOf(sim, pad), 'it never cleared its pad: the pad is its').toMatchObject({ state: 'occupied', vesselId: id });
    console.log(`hopper: ${steps} steps up and down, ${top.toFixed(1)} m up; down ${away.toFixed(2)} m from where it stood, ${(now.readouts.altitudeRadar - h0).toFixed(2)} m over it, ${back.situation}`);
    const answer = sim.universe.detach();
    expect(padOf(sim, pad), 'the board, in the turn of the leave').toMatchObject({ state: 'free', vesselId: null });
    expect(await answer).toEqual({ ok: true });
    expect(sim.directory.vessels.has(id), 'not cleared: rolled back').toBe(false);
    expect(sim.stores.ships.get()).toEqual([]);
    expect(rolledBack(sim.snapshot().events, id)).toBe(1);
    expect(inconsistencies(sim)).toEqual([]);
    sim.dispose();
  });
});

describe('leaving is leaving however it is done: a craft on its pad that the pilot switches away from, or launches from, goes back to the hangar in the same turn', () => {
  it('cycleActiveVessel away from a flown craft on its pad, to a ship of hers 5 km over it: rolled back, its pad free when the command answers', async () => {
    const sim = await universe();
    const pad = heavyPads()[0]!;
    const a = await launch(sim, pad, 'Alpha');
    rest(sim, 10);
    touch(sim);
    expect(padOf(sim, pad)).toMatchObject({ state: 'occupied', vesselId: a });
    // A ship of hers within the seat reach: a capsule 5 km over the pad, moving with the ground (it falls; it is cycled to at once).
    const own = sim.peek().vessels.find((v) => v.id === a)!;
    const earth = defs.bodies[own.bodyId]!;
    const second = orbiter(defs, 'second', 7, earth.mu, earth.radius);
    second.name = 'Second';
    second.r = v3.add(own.r, v3.scale(v3.normalize(own.r), 5000));
    second.v = v3.clone(own.v);
    second.q = quat.clone(own.q);
    sim.addVessel(second, own.bodyId);
    rest(sim, 2);
    let told = 0;
    const stop = sim.stores.pads.subscribe(() => told++);
    expect(sim.commands.cycleActiveVessel(1)).toEqual({ ok: true });
    expect(padOf(sim, pad), 'the board, read in the turn of the cycle').toMatchObject({ state: 'free', vesselId: null });
    expect(told).toBeGreaterThan(0);
    stop();
    expect(sim.directory.vessels.has(a)).toBe(false);
    const s = sim.snapshot();
    expect(s.activeVesselId).toBe('second');
    expect(rolledBack(s.events, a)).toBe(1);
    expect(s.events.filter((e) => e.type === 'activeVesselChanged').map((e) => e.type === 'activeVesselChanged' && [e.vesselId, e.previousVesselId])).toEqual([['second', a]]);
    expect(s.vessels.map((v) => v.id)).not.toContain(a);
    expect(inconsistencies(sim)).toEqual([]);
    sim.dispose();
  });

  it('attach away from a craft on its pad, to a ship of hers in orbit: rolled back, its pad free when the command answers', async () => {
    const sim = await universe();
    const pad = heavyPads()[0]!;
    const a = await launch(sim, pad, 'Alpha');
    rest(sim, 10);
    const earth = defs.bodies[defs.sites[siteId()]!.bodyId]!;
    const parked = orbiter(defs, 'parked', 7, earth.mu, earth.radius + 300_000);
    parked.name = 'Parked';
    sim.addVessel(parked, earth.id);
    rest(sim, 2);
    expect(padOf(sim, pad)).toMatchObject({ state: 'reserved', vesselId: a });
    expect(await sim.universe.attach('parked')).toMatchObject({ ok: true, vesselId: 'parked' });
    expect(padOf(sim, pad), 'the board when attach has answered').toMatchObject({ state: 'free', vesselId: null });
    expect(sim.directory.vessels.has(a)).toBe(false);
    const s = sim.snapshot();
    expect(s.activeVesselId).toBe('parked');
    expect(rolledBack(s.events, a)).toBe(1);
    expect(inconsistencies(sim)).toEqual([]);
    sim.dispose();
  });

  it('A LAUNCH FROM THE SEAT IS LEAVING IT (ruling (a)): the flown craft on its pad goes back when the next is seated, on another pad or on its own; no launch waits for its pad', async () => {
    const sim = await universe();
    const [padA, padB] = heavyPads() as [string, string];
    const a = await launch(sim, padA, 'Alpha');
    rest(sim, 10);
    touch(sim);
    expect(padOf(sim, padA)).toMatchObject({ state: 'occupied', vesselId: a });
    // To another pad: Alpha goes back, Bravo stands on pad B.
    const b = await launch(sim, padB, 'Bravo');
    expect(sim.stores.launchQueue.get()).toBeNull();
    expect(sim.directory.vessels.has(a)).toBe(false);
    expect([padOf(sim, padA), padOf(sim, padB)]).toMatchObject([
      { state: 'free', vesselId: null },
      { state: 'reserved', vesselId: b },
    ]);
    let s = sim.snapshot();
    expect(rolledBack(s.events, a)).toBe(1);
    expect(s.activeVesselId).toBe(b);
    rest(sim, 10);
    touch(sim);
    // To the pad it stands on, flown: no wait (the store says none); Bravo goes back and Charlie stands where it stood.
    let told = 0;
    const stop = sim.stores.launchQueue.subscribe(() => told++);
    const c = await launch(sim, padB, 'Charlie');
    stop();
    expect(told, 'the launch queue was never stated').toBe(0);
    expect(sim.directory.vessels.has(b)).toBe(false);
    expect(padOf(sim, padB)).toMatchObject({ state: 'reserved', vesselId: c });
    s = sim.snapshot();
    expect(rolledBack(s.events, b)).toBe(1);
    expect(s.activeVesselId).toBe(c);
    expect(sim.stores.ships.get()).toEqual([]);
    expect(inconsistencies(sim)).toEqual([]);
    sim.dispose();
  });

  it("the scenario's own craft, flown from its start, left on its pad: rolled back, the pad free, nothing in view and nothing failed", async () => {
    const sim = createLocalSession(defs, SCENARIO, { terrain: flatTerrain(defs, TERRAIN) });
    await sim.ready;
    const id = sim.peek().activeVesselId!;
    const pad = sim.stores.pads.get().find((p) => p.vesselId === id)!;
    expect(pad).toMatchObject({ siteId: siteId(), state: 'occupied' });
    rest(sim, 10);
    expect(await sim.universe.detach()).toEqual({ ok: true });
    expect(padOf(sim, pad.padId)).toMatchObject({ state: 'free', vesselId: null });
    expect(sim.directory.vessels.has(id)).toBe(false);
    const s = sim.snapshot();
    expect([s.activeVesselId, s.followedVesselId]).toEqual([null, null]);
    expect(rolledBack(s.events, id)).toBe(1);
    expect(rest(sim, 120).filter((e) => e.type === 'missionFailed')).toEqual([]);
    expect(inconsistencies(sim)).toEqual([]);
    sim.dispose();
  });
});
