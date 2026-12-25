/**
 * What a replica is told of a ship somebody else flies: its stations, which make the same ship of the replica's to the bit, and the
 * stage button its island's event tells of, pressed once.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { decodeIsland, inputOfCommandEvent, type Island } from '@/sim/island';
import { tellStations } from '../../support/stations';
import { controls, input, islandAt, loadLibrary, orbiter, PILOT, setup, type Setup } from './helpers';

describe('a ship somebody else flies, told to a replica', () => {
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

  it('whatever the pilot does with levers, holds and switches, the stations as told make the same ship of the replica\'s, to the hash', () => {
    const server = seated();
    const replica = decodeIsland(s.deps, server.encode());
    const next = lcg(7);
    const modes = ['stability', 'prograde', 'retrograde'] as const;
    for (let n = 0; n < 200; n++) {
      const stick = (): number => (Math.floor(next() * 255) - 127) / 127;
      const levers = controls({ throttle: Math.floor(next() * 256) / 255, pitch: stick(), yaw: stick(), roll: stick(), translate: { x: stick(), y: stick(), z: stick() } });
      const hold = next() < 0.3 ? { x: Math.fround(next() - 0.5), y: Math.fround(next() - 0.5), z: Math.fround(next() - 0.5) } : null;
      // The pilot's own island: the levers and a switch or two.
      expect(server.applyInput(input(server.tick, { kind: 'controls', vesselId: 'alpha', controls: levers, sasHold: hold })).accepted).toBe(true);
      if (n % 5 === 0) server.applyInput(input(server.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'sas', on: next() < 0.5 } }));
      if (n % 7 === 0) server.applyInput(input(server.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'sasMode', mode: modes[n % 3]! } }));
      if (n % 11 === 0) server.applyInput(input(server.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'rcs', on: next() < 0.5 } }));
      if (n % 13 === 0) server.applyInput(input(server.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'fineControl', on: next() < 0.5 } }));
      if (n % 17 === 0) server.applyInput(input(server.tick, { kind: 'reference', vesselId: 'alpha', reference: next() < 0.5 ? 'orbit' : 'surface' }));
      // (Told twice changes nothing.)
      tellStations(s.defs, server, replica, 'alpha');
      tellStations(s.defs, server, replica, 'alpha');
      expect(replica.seatOf(PILOT)).toEqual(server.seatOf(PILOT));
    }
    expect(replica.hash()).toBe(server.hash());
  });

  it('a stage event is the helm\'s stage command, once: a replica that has not fired the stage is given it, one that has is not', () => {
    const server = seated();
    const replica = decodeIsland(s.deps, server.encode());
    server.applyInput(input(server.tick, { kind: 'controls', vesselId: 'alpha', controls: controls({ throttle: 1 }), sasHold: null }));
    tellStations(s.defs, server, replica, 'alpha');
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
