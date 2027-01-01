/**
 * Inputs and seats of an island (ARCHITECTURE 6.1 "same-tick ordering is canonical", 6.2, 7.2, 7.5; fix
 * round, findings 2, 3, 5, 11):
 *  - an input queued for a later tick is applied AT that tick, whether the host steps or coasts on rails;
 *  - inputs QUEUED for a tick are applied in the order (tick, account, sequence), not in the order they
 *    arrived, and the hash does not depend on the order they were queued in; one that arrives when the island
 *    already stands at its tick is applied at once, after whatever is still queued for that tick, so two that
 *    both arrive then are applied in the order of arrival (second review, N4: stated, and a journal's order);
 *  - several accounts may sit in one vessel; the helm's seat alone steers it and sets the SAS hold, and an
 *    island restored at any tick goes on as the one it was taken from.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { comStateOf, decodeIsland, type Island } from '@/sim/island';
import { holdHere } from '@/sim/support/hold';
import { controls, input, islandAt, loadLibrary, orbiter, PILOT, setup, TICK0, type Setup } from './helpers';

describe('inputs and seats', () => {
  let s: Setup;
  let mu: number;
  let leo: number;
  beforeAll(async () => {
    s = setup(await loadLibrary());
    mu = s.system.body('earth').mu;
    leo = s.system.body('earth').radius + 300_000;
  });

  function coasting(): Island {
    const island = islandAt(s, 'earth');
    island.add(orbiter(s.defs, 'alpha', 7, mu, leo), { pilot: PILOT, attended: true });
    island.settle('alpha');
    return island;
  }

  it('an input queued for a later tick is applied at that tick: a rails advance lands there, and the flight is the stepped one', () => {
    const fly = (rails: boolean): { island: Island; applied: number[]; landings: number[] } => {
      const island = coasting();
      // A thruster burn planned ahead: thrusters on at +50, a push from +100 to +200.
      const receipts = [
        island.applyInput(input(TICK0 + 50, { kind: 'command', vesselId: 'alpha', command: { kind: 'rcs', on: true } })),
        island.applyInput(input(TICK0 + 100, { kind: 'controls', vesselId: 'alpha', controls: controls({ translate: { x: 0, y: 1, z: 0 } }), sasHold: null })),
        island.applyInput(input(TICK0 + 200, { kind: 'controls', vesselId: 'alpha', controls: controls(), sasHold: null })),
      ];
      expect(receipts.map((r) => r.appliedTick)).toEqual([TICK0 + 50, TICK0 + 100, TICK0 + 200]);
      const applied: number[] = [];
      const landings: number[] = [];
      while (island.tick < TICK0 + 6000) {
        const before = island.tick;
        let report = rails && !island.mustIntegrate() ? island.advanceTo(TICK0 + 6000) : null;
        if (island.tick === before) report = island.step();
        else landings.push(island.tick - TICK0);
        for (const c of report!.commands) applied.push(c.tick - TICK0);
      }
      return { island, applied, landings };
    };
    const stepped = fly(false);
    const coasted = fly(true);
    // The command's outcome carries the tick it was stamped for, either way.
    expect(stepped.applied).toEqual([50]);
    expect(coasted.applied).toEqual([50]);
    // The coast stops at each queued input (and goes on after the burn).
    expect(coasted.landings.slice(0, 2)).toEqual([50, 100]);
    expect(coasted.island.counters.railsAdvances).toBeGreaterThan(2);
    // Centres of mass: a rails advance stops a slow residual turn (the thrusters left 0.03 deg/s), which moves the
    // vessel's origin about its centre of mass by centimetres and changes nothing of the flight.
    const a = comStateOf(stepped.island.member('alpha')!.vessel);
    const b = comStateOf(coasted.island.member('alpha')!.vessel);
    // The burn changed the orbit (centimetres per second, metres of position by the end); both flights have the same one.
    const unburned = coasting();
    for (let k = 0; k < 6000; k++) unburned.step();
    const c = comStateOf(unburned.member('alpha')!.vessel);
    expect(v3.dist(a.v, c.v)).toBeGreaterThan(0.01);
    expect(v3.dist(a.r, c.r)).toBeGreaterThan(1);
    expect(v3.dist(a.r, b.r)).toBeLessThan(1e-3);
    expect(v3.dist(a.v, b.v)).toBeLessThan(1e-5);
  });

  it('a coasting ship turns by the stick and to a direction the SAS is told in real time, on an unchanged orbit; settled, or warped, it coasts again', () => {
    const island = coasting();
    // As a shared universe holds it: advanced on rails wherever nothing has to be integrated.
    island.canonicalCut = true;
    const v = island.member('alpha')!.vessel;
    const nose = (): { x: number; y: number; z: number } => quat.rotate(v.q, { x: 0, y: 1, z: 0 });
    const run = (ticks: number): void => {
      for (const end = island.tick + ticks; island.tick < end; ) {
        const before = island.tick;
        if (!island.mustIntegrate()) island.advanceTo(end);
        if (island.tick === before) island.step();
      }
    };
    const give = (c: Parameters<typeof controls>[0]): void => void island.applyInput(input(island.tick, { kind: 'controls', vesselId: 'alpha', controls: controls(c), sasHold: null }));
    const command = (c: object): void => void island.applyInput(input(island.tick, { kind: 'command', vesselId: 'alpha', command: c as never }));
    command({ kind: 'rcs', on: true });
    command({ kind: 'sas', on: true });
    run(240);
    expect(island.mustIntegrate()).toBe(false);
    const orbit = island.member('alpha')!.orbit;
    const from = nose();
    give({ pitch: 1 });
    run(240);
    give({});
    expect(v3.angle(from, nose()) / DEG).toBeGreaterThan(1);
    command({ kind: 'sasMode', mode: 'retrograde' });
    expect(island.mustIntegrate()).toBe(true);
    // A warp does not wait for the turn.
    island.applyInput(input(island.tick, { kind: 'rate', rate: 100 }));
    expect(island.mustIntegrate()).toBe(false);
    island.applyInput(input(island.tick, { kind: 'rate', rate: 1 }));
    run(120 * 120);
    expect(v3.angle(nose(), v3.neg(v3.normalize(island.stateOf('alpha')!.v))) / DEG).toBeLessThan(1);
    expect(island.mustIntegrate()).toBe(false);
    expect(island.member('alpha')!.orbit).toEqual(orbit);
  });

  it.each(['held by its clamps', 'coasting'])('a throttle moved on a ship %s stands where the hand left it, though the last sample comes late, and the ship rests again', (where) => {
    const island = islandAt(s, 'earth');
    // (No stage is fired: none of its engines burns.)
    const ship = orbiter(s.defs, 'alpha', 0, mu, leo);
    if (where !== 'coasting') ship.hold = holdHere('clamps');
    island.add(ship, { pilot: PILOT, attended: true });
    island.settle('alpha');
    const lever = (tick: number, throttle: number): boolean => island.applyInput(input(tick, { kind: 'controls', vesselId: 'alpha', controls: controls({ throttle }), sasHold: null })).accepted;
    const shown = (): number => island.member('alpha')!.vessel.throttle;
    const atRest = (): void => {
      for (let guard = 0; guard < 20 && island.mustIntegrate(); guard++) island.step();
      expect(island.mustIntegrate()).toBe(false);
    };
    atRest();
    // Two samples of one tick, the second behind the step that took the first; then one that is long past.
    const at = island.tick + 2;
    expect(lever(at, 0.5)).toBe(true);
    while (island.tick <= at) island.step();
    expect(shown()).toBeCloseTo(0.5, 3);
    for (const [late, throttle] of [[1, 1], [40, 0.25], [40, 0]] as const) {
      expect(lever(island.tick - late, throttle)).toBe(true);
      atRest();
      expect(shown()).toBeCloseTo(throttle, 3);
    }
  });

  it('inputs of one tick are applied by (account, sequence), whichever arrived first, and the queue is hashed in that order', () => {
    const at = TICK0 + 10;
    const leave = { ...input(at, { kind: 'seat', vesselId: 'alpha', aboard: false }), seq: 0 };
    const lights = { ...input(at, { kind: 'command', vesselId: 'alpha', command: { kind: 'lights' } }), seq: 1 };
    // Both queued ahead, in either order: the same state, hashed the same before they are applied.
    const rcs = { ...input(at, { kind: 'command', vesselId: 'alpha', command: { kind: 'rcs', on: true } }), seq: 0 };
    const p = coasting();
    const q = coasting();
    for (const i of [rcs, lights]) p.applyInput(i);
    for (const i of [lights, rcs]) q.applyInput(i);
    expect(q.hash()).toBe(p.hash());
    // A button pressed for after its pilot has left: refused at once where that is known, else when it is due.
    const x = coasting();
    const y = coasting();
    x.applyInput(leave);
    expect(x.applyInput(lights).accepted).toBe(false);
    y.applyInput(lights);
    y.applyInput(leave);
    // The second one arrives at its tick, when the first is still queued for it: applied after it all the same.
    const z = coasting();
    z.applyInput(leave);
    for (let k = 0; k < 10; k++) z.step();
    expect(z.tick).toBe(at);
    const receipt = z.applyInput(lights);
    // The pilot had left by then (sequence 0): the command of sequence 1 finds nobody at the helm.
    expect(receipt.accepted).toBe(false);
    expect(z.member('alpha')!.vessel.lightsOn).toBe(false);
    expect(z.seatOf(PILOT)).toBeNull();
    for (const i of [x, y]) for (let k = 0; k < 10; k++) i.step();
    for (const i of [x, y, z]) for (let k = 0; k < 20; k++) i.step();
    expect(x.member('alpha')!.vessel.lightsOn).toBe(false);
    expect(y.hash()).toBe(x.hash());
    expect(z.hash()).toBe(x.hash());
    // BOTH arrive when the island already stands at their tick: each is applied AT ONCE, in the order of arrival
    // (its receipt is the answer to the call). That order is a call sequence, which a journal holds (hand-off 1.3, 1.6).
    const late = (first: typeof leave | typeof lights, second: typeof leave | typeof lights): Island => {
      const island = coasting();
      for (let k = 0; k < 10; k++) island.step();
      expect(island.applyInput(first).appliedTick).toBe(at);
      island.applyInput(second);
      for (let k = 0; k < 20; k++) island.step();
      return island;
    };
    const canonical = late(leave, lights);
    const reversed = late(lights, leave);
    expect(canonical.hash()).toBe(x.hash());
    expect(reversed.member('alpha')!.vessel.lightsOn).toBe(true);
    expect(reversed.hash()).not.toBe(x.hash());
  });

  it('a craft that coasts with its thrusters holding prograde keeps its nose on the velocity as that goes round, on any orbit, and for next to nothing', () => {
    for (const [stage, faster] of [[2, 1], [2, 1.2], [4, 1], [7, 1.2], [9, 1]] as const) {
      const where = `after stage ${stage}, at ${faster} x the circular speed`;
      const island = islandAt(s, 'earth');
      const craft = orbiter(s.defs, 'alpha', stage, mu, leo);
      craft.v = v3.scale(craft.v, faster);
      island.add(craft, { pilot: PILOT, attended: true });
      island.applyInput(input(TICK0, { kind: 'reference', vesselId: 'alpha', reference: 'orbit' }));
      island.applyInput(input(TICK0, { kind: 'command', vesselId: 'alpha', command: { kind: 'rcs', on: true } }));
      island.applyInput(input(TICK0, { kind: 'command', vesselId: 'alpha', command: { kind: 'sas', on: true } }));
      island.applyInput(input(TICK0, { kind: 'command', vesselId: 'alpha', command: { kind: 'sasMode', mode: 'prograde' } }));
      const aboard = (): number => island.member('alpha')!.vessel.parts.reduce((sum, p) => sum + p.resources.reduce((a, b) => a + b, 0), 0);
      const fly = (seconds: number): number => {
        let worst = 0;
        for (let k = 0; k < seconds * 120; k++) {
          island.step();
          const q = island.member('alpha')!.vessel.q;
          worst = Math.max(worst, v3.angle(quat.rotate(q, { x: 0, y: 1, z: 0 }), island.stateOf('alpha')!.v) / DEG);
        }
        return worst;
      };
      fly(180);
      const before = aboard();
      // (Each of two axes may be left at the edge of its band, 0.025 degrees.)
      expect(fly(60), where).toBeLessThan(0.04);
      expect(before - aboard(), where).toBeLessThan(0.1);
    }
  });

  it('a craft told to hold prograde of its drift to another holds the direction it was sent, not the one of its orbit', () => {
    const island = islandAt(s, 'earth');
    island.add(orbiter(s.defs, 'alpha', 7, mu, leo), { pilot: PILOT, attended: true });
    const drift = v3.normalize({ x: 0.1, y: 1, z: 0.05 });
    island.applyInput(input(TICK0, { kind: 'command', vesselId: 'alpha', command: { kind: 'rcs', on: true } }));
    island.applyInput(input(TICK0, { kind: 'command', vesselId: 'alpha', command: { kind: 'sas', on: true } }));
    island.applyInput(input(TICK0, { kind: 'command', vesselId: 'alpha', command: { kind: 'sasMode', mode: 'prograde' } }));
    island.applyInput(input(TICK0, { kind: 'controls', vesselId: 'alpha', controls: controls(), sasHold: drift }));
    for (let k = 0; k < 40 * 120; k++) island.step();
    expect(v3.angle(quat.rotate(island.member('alpha')!.vessel.q, { x: 0, y: 1, z: 0 }), drift) / DEG).toBeLessThan(0.055);
  });

  for (const accounts of [
    ['bravo', 'charlie', 'alfa'],
    ['mike', 'kilo'],
  ]) {
    it(`${accounts.length} accounts seated in one vessel: the first is the helm and alone steers; an island restored at any tick goes on the same`, () => {
      const island = islandAt(s, 'earth');
      island.add(orbiter(s.defs, 'alpha', 7, mu, leo));
      const helm = accounts[0]!;
      // Seated in an order that is not the order of their ids.
      for (const account of accounts) expect(island.applyInput(input(TICK0, { kind: 'seat', vesselId: 'alpha', aboard: true }, account)).accepted).toBe(true);
      expect(island.member('alpha')!.pilot).toBe(helm);
      for (const account of accounts) expect(island.seatOf(account)?.vesselId).toBe('alpha');
      // The helm holds orbital prograde; a passenger's levers are RECORDED for her seat and steer nothing
      // (a seat's levers are hers, at the helm or not; until it they were refused), her reference and
      // her commands of the vessel are refused.
      expect(island.applyInput(input(TICK0, { kind: 'reference', vesselId: 'alpha', reference: 'orbit' }, helm)).accepted).toBe(true);
      expect(island.applyInput(input(TICK0, { kind: 'command', vesselId: 'alpha', command: { kind: 'sas', on: true } }, helm)).outcome?.ok).toBe(true);
      expect(island.applyInput(input(TICK0, { kind: 'command', vesselId: 'alpha', command: { kind: 'sasMode', mode: 'prograde' } }, helm)).outcome?.ok).toBe(true);
      for (const passenger of accounts.slice(1)) {
        expect(island.applyInput(input(TICK0, { kind: 'controls', vesselId: 'alpha', controls: controls({ pitch: 1 }), sasHold: null }, passenger))).toMatchObject({ accepted: true });
        expect(island.seatOf(passenger)!.controls.pitch).toBe(1);
        expect(island.applyInput(input(TICK0, { kind: 'reference', vesselId: 'alpha', reference: 'surface' }, passenger)).accepted).toBe(false);
        expect(island.applyInput(input(TICK0, { kind: 'command', vesselId: 'alpha', command: { kind: 'sasMode', mode: 'retrograde' } }, passenger)).accepted).toBe(false);
      }
      let restored = decodeIsland(s.deps, island.encode());
      for (let k = 0; k < 240; k++) {
        island.step();
        restored.step();
        expect(restored.hash(), `tick ${island.tick}`).toBe(island.hash());
        // The hold is the helm's: prograde of the velocity about the body, not of the velocity over the ground.
        const m = island.member('alpha')!.vessel;
        expect(v3.angle(m.sas.holdDir!, island.stateOf('alpha')!.v)).toBeLessThan(1e-3);
        restored = decodeIsland(s.deps, island.encode());
      }
      // The helm leaves: THE HELM PASSES BY RULE AT ONCE (the lead's decision on review 2's finding 2; until then it stayed
      // vacant until the host granted it) to the pilot aboard whose craft holds the root - every passenger's here: the
      // first of them in the order of accounts. The passengers are still aboard and the vessel is attended.
      island.applyInput(input(island.tick, { kind: 'seat', vesselId: 'alpha', aboard: false }, helm));
      const next = accounts.slice(1).sort()[0]!;
      expect(island.member('alpha')!.pilot).toBe(next);
      expect(island.member('alpha')!.attended).toBe(true);
      expect(island.seatOf(accounts[1]!)?.vesselId).toBe('alpha');
      expect(island.applyInput(input(island.tick, { kind: 'controls', vesselId: 'alpha', controls: controls({ pitch: 1 }), sasHold: null }, next)).accepted).toBe(true);
    });
  }
});
