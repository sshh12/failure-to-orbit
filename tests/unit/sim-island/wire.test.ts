/**
 * The control state of a helm on the wire and back (src/sim/island/wire.ts): the
 * rule a server and a client make alike, in the one module both may import.
 *  - `wireControlsOf` states what the helm's seat holds, on the wire's grids;
 *  - `inputsOfControlState` gives another island's helm that state as inputs, and the two islands then hold the
 *    same seat and the same hash (the levers and the hold always; a switch only where it differs);
 *  - `controlsOfWire` is the inverse of the levers' grid: a state taken off an island and given back changes nothing;
 *  - `inputOfCommandEvent` turns a stage or legs event into the helm's command, once.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { WireControlState } from '@/core/contracts/net';
import { v3 } from '@/core/math/vec3';
import { controlsOfWire, decodeIsland, inputOfCommandEvent, inputsOfControlState, wireControlsOf, type Island } from '@/sim/island';
import { controls, input, islandAt, loadLibrary, orbiter, PILOT, setup, type Setup } from './helpers';

describe('the control state of a helm on the wire and back', () => {
  let s: Setup;
  let mu: number;
  let leo: number;
  beforeAll(async () => {
    s = setup(await loadLibrary());
    mu = s.system.body('earth').mu;
    leo = s.system.body('earth').radius + 300_000;
  });

  function seated(): Island {
    const island = islandAt(s, 'earth');
    island.add(orbiter(s.defs, 'alpha', 4, mu, leo), { pilot: PILOT, attended: true });
    island.settle('alpha');
    return island;
  }

  /** A deterministic run of numbers in [0, 1). */
  function lcg(seed: number): () => number {
    let x = seed >>> 0;
    return () => (x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 4294967296;
  }

  it('controlsOfWire is the levers\' grid, and a state taken off an island is the state its inputs make on a copy: the same seat, the same hash', () => {
    const server = seated();
    const replica = decodeIsland(s.deps, server.encode());
    const next = lcg(7);
    const modes = ['stability', 'prograde', 'retrograde'] as const;
    for (let n = 0; n < 200; n++) {
      const wire = { throttle: Math.floor(next() * 256), pitch: Math.floor(next() * 255) - 127, yaw: Math.floor(next() * 255) - 127, roll: Math.floor(next() * 255) - 127, tx: Math.floor(next() * 255) - 127, ty: Math.floor(next() * 255) - 127, tz: Math.floor(next() * 255) - 127 };
      const hold = next() < 0.3 ? { x: Math.fround(next() - 0.5), y: Math.fround(next() - 0.5), z: Math.fround(next() - 0.5) } : null;
      // The pilot's own island: the levers and a switch or two.
      expect(server.applyInput(input(server.tick, { kind: 'controls', vesselId: 'alpha', controls: controlsOfWire(wire), sasHold: hold })).accepted).toBe(true);
      if (n % 5 === 0) server.applyInput(input(server.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'sas', on: next() < 0.5 } }));
      if (n % 7 === 0) server.applyInput(input(server.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'sasMode', mode: modes[n % 3]! } }));
      if (n % 11 === 0) server.applyInput(input(server.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'rcs', on: next() < 0.5 } }));
      if (n % 13 === 0) server.applyInput(input(server.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'fineControl', on: next() < 0.5 } }));
      if (n % 17 === 0) server.applyInput(input(server.tick, { kind: 'reference', vesselId: 'alpha', reference: next() < 0.5 ? 'orbit' : 'surface' }));
      const state: WireControlState = wireControlsOf(server, server.member('alpha')!);
      // On the wire's grid, exactly: what was given is what is stated.
      expect({ throttle: state.throttle, pitch: state.pitch, yaw: state.yaw, roll: state.roll, tx: state.tx, ty: state.ty, tz: state.tz }).toEqual(wire);
      expect(state.sasHold === null).toBe(hold === null);
      if (hold !== null) expect(v3.angle(state.sasHold!, hold)).toBeLessThan(1e-4);
      // THE REPLICA IS GIVEN THE STATE AS INPUTS: it holds the same state, and a second telling changes nothing.
      for (const i of inputsOfControlState(replica, 'alpha', state, replica.tick)) expect(replica.applyInput(i).accepted).toBe(true);
      expect(wireControlsOf(replica, replica.member('alpha')!)).toEqual(state);
      expect(inputsOfControlState(replica, 'alpha', state, replica.tick).map((i) => i.kind)).toEqual(['controls']);
      expect(replica.seatOf(PILOT)).toEqual(server.seatOf(PILOT));
    }
    expect(replica.hash()).toBe(server.hash());
    // A member without a helm takes no inputs.
    const empty = islandAt(s, 'earth');
    empty.add(orbiter(s.defs, 'beta', 4, mu, leo), { pilot: null, attended: false });
    expect(inputsOfControlState(empty, 'beta', wireControlsOf(server, server.member('alpha')!), empty.tick)).toEqual([]);
    expect(inputsOfControlState(empty, 'nobody', wireControlsOf(server, server.member('alpha')!), empty.tick)).toEqual([]);
  });

  it('a stage event is the helm\'s stage command, once: a replica that has not fired the stage is given it, one that has is not', () => {
    const server = seated();
    const replica = decodeIsland(s.deps, server.encode());
    server.applyInput(input(server.tick, { kind: 'controls', vesselId: 'alpha', controls: controls({ throttle: 1 }), sasHold: null }));
    for (const i of inputsOfControlState(replica, 'alpha', wireControlsOf(server, server.member('alpha')!), replica.tick)) replica.applyInput(i);
    const fired = server.applyInput(input(server.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } }));
    expect(fired.accepted).toBe(true);
    const event = (fired.report?.events ?? []).find((e) => e.type === 'stageFired');
    expect(event).toBeDefined();
    const command = inputOfCommandEvent(replica, event!);
    expect(command).toMatchObject({ kind: 'act', accountId: PILOT });
    expect(replica.applyInput({ ...command!, tick: replica.tick }).accepted).toBe(true);
    // Told again (the island it was sent already held the command): nothing.
    expect(inputOfCommandEvent(replica, event!)).toBeNull();
    expect(inputOfCommandEvent(server, event!)).toBeNull();
    // Another event is no command of a helm.
    expect(inputOfCommandEvent(replica, { type: 'vesselRemoved', ut: event!.ut, vesselId: 'alpha', reason: 'impact' })).toBeNull();
  });
});
