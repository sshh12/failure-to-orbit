/**
 * A SEAT WHOSE VESSEL IS GONE (the lead's rule of 2026-12-03; requests universe-directory-28 and netcode-client-5):
 * `PilotSeat` at its own level, on a real island with a real plan and view and the smallest host that holds
 * them. The two ways a pilot's vessel ceases to be a member while the host still names it:
 *   - DESTROYED by an operation of the island (what a predicting client's replica applies of its own craft);
 *   - MERGED INTO ANOTHER by a hard dock (a ferry at a heavier station: the station is the dock's base).
 * From that step on the seat reads nothing of the vessel and throws nothing, whatever a host calls around its
 * steps; it says so (`vacant`, `afterAdvance()` false); what it held for the vessel is let go ONCE (the impact
 * hint, the latched hold, the 'maneuver' mode, the nodes); and it seats nobody anywhere: when the host names the
 * pilot's vessel again (the assembly that absorbed the craft) the seat is the pilot's seat in it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { SimEvent } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
import { BodyFrames, FarSet, type Island, type IslandOp } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';
import { Planning } from '@/sim/view/planning';
import { Presenter, type PresentedHost } from '@/sim/view/presenter';
import { PilotSeat, type SeatHost } from '@/sim/view/seat';
import { arm, meet, middle } from '../docking/dockScenes';
import { craft, FERRY, lowOrbit, STATION } from '../docking/scenes';
import { controls, input, islandAt, loadLibrary, PILOT, setup, type Setup } from '../sim-island/helpers';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

/** The smallest host of a seat: one island, its plan and view, the vessel it names as the pilot's, and what it was told. */
interface Rig {
  island: Island;
  plan: Planning;
  view: Presenter;
  seat: PilotSeat;
  host: { active: Vessel | null; touches: number; relimits: number };
  hints: (string | null)[];
}

function rigOf(island: Island, active: Vessel): Rig {
  const frames = new BodyFrames(s.system, s.deps.terrain);
  const plan = new Planning(frames);
  const far = new FarSet(frames, { removed: () => undefined } as unknown as ConstructorParameters<typeof FarSet>[1]);
  const told = { active: active as Vessel | null, touches: 0, relimits: 0 };
  const hints: (string | null)[] = [];
  // What the island is told of the impact marker, as the seat tells it.
  const hint = island.hintImpact.bind(island);
  island.hintImpact = (vesselId, point) => {
    hints.push(point === null ? null : vesselId);
    hint(vesselId, point);
  };
  const host: PresentedHost & SeatHost = {
    frames,
    plan,
    island,
    far,
    get roster() {
      return island.members.map((m) => m.vessel);
    },
    gone: new Set<Vessel>(),
    get active() {
      return told.active;
    },
    get tick() {
      return island.tick;
    },
    stepCount: 0,
    revision: 0,
    get stateSerial() {
      return told.touches;
    },
    refresh: () => undefined,
    blocks: () => {
      throw new Error('no snapshot is built in this rig');
    },
    get view(): Presenter {
      return view;
    },
    touch: () => {
      told.touches++;
    },
    relimit: () => {
      told.relimits++;
    },
    liveInput: () => undefined,
    callsignOf: () => null,
  };
  const view = new Presenter(host, 'soiBody');
  return { island, plan, view, seat: new PilotSeat(host, PILOT), host: told, hints };
}

/** One step as a host makes it around its island: the seat before, the step, the seat after. Returns the step's events and what `afterAdvance` said. */
function step(r: Rig): { events: readonly SimEvent[]; seated: boolean } {
  const q = r.seat.beforeStep(r.island.tick % 4 === 0);
  const report = r.island.step();
  r.seat.afterStep(q);
  return { events: report.events, seated: r.seat.afterAdvance() };
}

/** Everything a host may call on its seat: none of it throws on a seat whose vessel is gone. */
function callEverything(r: Rig): void {
  r.seat.setControls(controls({ throttle: 0.5, pitch: 0.2 }));
  r.seat.sendReference();
  r.seat.hintImpact();
  r.seat.setTarget(null);
  r.seat.setTarget({ kind: 'body', id: 'moon' });
  r.seat.dropNode('no-such-node', false);
  expect(r.seat.frameChanged('earth', 'moon')).toBeNull();
  expect(r.seat.beforeStep(true)).toBeNull();
  r.seat.afterStep(null);
  expect(r.seat.afterAdvance()).toBe(false);
}

/** What the seat holds for its vessel before it goes: a node, a hold direction latched with the levers, an impact marker given to the island. */
function give(r: Rig, vessel: Vessel): void {
  r.plan.addNode(r.island.ut + 600, r.island.ut);
  r.island.applyInput(input(r.island.tick, { kind: 'controls', vesselId: vessel.id, controls: controls(), sasHold: { x: 0, y: 1, z: 0 } }));
  expect(r.island.seatOf(PILOT)?.sasHold).toEqual({ x: 0, y: 1, z: 0 });
  // (The marker stands from here on: the seat gives it to the island at every control tick while it has its vessel.)
  r.plan.impactMarker = () => ({ bodyId: 'earth', latitude: 0.1, longitude: 0.2 });
  r.hints.length = 0;
  r.seat.hintImpact();
  expect(r.hints).toEqual([vessel.id]);
}

/** The hints the island was given since `give`: every one of the vessel, then ONE that takes it back. */
function takenBackOnce(r: Rig, vesselId: string): void {
  const nulls = r.hints.filter((x) => x === null).length;
  expect(nulls, 'the hint is taken back once').toBe(1);
  expect(r.hints[r.hints.length - 1]).toBeNull();
  expect(r.hints.slice(0, -1).every((x) => x === vesselId)).toBe(true);
}

describe('a seat whose vessel is gone reads nothing of it, throws nothing and says so', () => {
  it('DESTROYED: an operation of the island ends the pilot\'s vessel; the seat is vacant from that step, lets go once of what it held, and no call of a host throws', () => {
    const orbit = lowOrbit(s.defs, 'earth', 400e3);
    const island = islandAt(s, 'earth');
    const ferry = craft(s.defs, FERRY, 'ferry', orbit, v3.zero());
    const other = craft(s.defs, STATION, 'station', orbit, { x: 0, y: 0, z: 200 });
    island.add(ferry, { pilot: PILOT, attended: true });
    island.add(other);
    const r = rigOf(island, ferry);
    for (let i = 0; i < 8; i++) expect(step(r).seated, `step ${i}`).toBe(true);
    expect(r.seat.vacant).toBe(false);
    give(r, ferry);
    const touches = r.host.touches;
    const relimits = r.host.relimits;
    // The operation a server reports of a craft that is destroyed whole (every part), applied as a replica applies it.
    const op: IslandOp = { op: 'destroy', slot: island.member('ferry')!.slot, parts: ferry.parts.map((_, i) => i), cause: 'collision' };
    island.applyOp(op);
    expect(island.member('ferry')).toBeNull();
    // The host has not been told yet (it still names the vessel, the view has not lost it): the seat finds it gone.
    expect(r.view.present).toBe(true);
    expect(r.seat.vacant).toBe(true);
    expect(r.seat.afterAdvance()).toBe(false);
    // Let go, once: the hint is taken back, the plan has no node and no burn, the host is told the view changed.
    takenBackOnce(r, 'ferry');
    expect(r.plan.nodes).toEqual([]);
    expect(r.plan.burn).toBeNull();
    expect(r.host.touches).toBe(touches + 1);
    expect(r.host.relimits).toBe(relimits + 1);
    // Whatever a host calls, for as many steps as it takes to say what the pilot has now: nothing throws, nothing is let go twice.
    callEverything(r);
    for (let i = 0; i < 12; i++) expect(step(r).seated, `step ${i} after`).toBe(false);
    callEverything(r);
    takenBackOnce(r, 'ferry');
    expect(r.host.relimits).toBe(relimits + 1);
    expect(island.seatOf(PILOT)).toBeNull();
  });

  it('MERGED INTO ANOTHER: a hard dock absorbs the pilot\'s ferry into the station; the seat is vacant from the step of the dock, the hold the island moved with the pilot is let go, and the seat is the pilot\'s again when the host names the assembly', () => {
    const orbit = lowOrbit(s.defs, 'earth', 400e3);
    const island = islandAt(s, 'earth');
    const station = craft(s.defs, STATION, 'station', orbit, v3.zero());
    const ferry = craft(s.defs, FERRY, 'visitor', orbit, { x: 0, y: 0, z: 40 });
    const pa = arm(station, 'sc-c-port-1');
    const pb = arm(ferry, 'sc-port');
    meet(station, pa, ferry, pb, middle(pa, pb));
    island.add(station);
    island.add(ferry, { pilot: PILOT, attended: true });
    const r = rigOf(island, ferry);
    give(r, ferry);
    const relimits = r.host.relimits;
    // Flown as a host flies it, the seat around every step, through the capture to the hard dock.
    let docked: Extract<SimEvent, { type: 'docked' }> | null = null;
    let steps = 0;
    for (; steps < 40 * 120 && docked === null; steps++) {
      const out = step(r);
      for (const e of out.events) if (e.type === 'docked') docked = e;
      // The seat is the pilot's in every step before the dock, and vacant in the step of it.
      expect(out.seated, `step ${steps}`).toBe(docked === null);
    }
    expect(docked, 'the two ports reach the hard dock').not.toBeNull();
    // The station is the base (the heavier): the ferry's vessel is absorbed, and the island holds no member of its id.
    expect(docked!.absorbedVesselId).toBe('visitor');
    const assembly = island.member(docked!.vesselId);
    expect(assembly?.vessel.crafts.map((c) => c.craftId).sort()).toEqual(['station', 'visitor']);
    expect(island.member('visitor')).toBeNull();
    expect(r.seat.vacant).toBe(true);
    // The island moved the pilot's seat to the assembly: the hold it had latched for the ferry is let go there.
    const seat = island.seatOf(PILOT);
    expect(seat?.vesselId).toBe(docked!.vesselId);
    expect(seat?.sasHold).toBeNull();
    takenBackOnce(r, 'visitor');
    expect(r.plan.nodes).toEqual([]);
    expect(r.host.relimits).toBe(relimits + 1);
    // The seat does not die before the host has re-seated the pilot: any call, any number of steps.
    callEverything(r);
    for (let i = 0; i < 12; i++) expect(step(r).seated, `step ${i} after the dock`).toBe(false);
    takenBackOnce(r, 'visitor');
    // THE HOST NAMES THE ASSEMBLY (the universe's share of request universe-directory-28): the seat is the pilot's seat in it.
    r.host.active = assembly!.vessel;
    expect(r.seat.vacant).toBe(false);
    for (let i = 0; i < 8; i++) expect(step(r).seated, `step ${i} in the assembly`).toBe(true);
    r.seat.setControls(controls({ pitch: 0.25 }));
    expect(island.seatOf(PILOT)?.controls.pitch).toBe(0.25);
  });
});
