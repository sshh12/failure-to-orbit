/**
 * THE GATEWAY ON A CLOCK THE TEST MOVES (server/gate/gateway.ts `GatewayOptions.scheduler`
 * and `wallMs`, each defaulting to the machine's as before): every session's driver arms its timers on the scheduler the
 * gateway is given, and nothing of a socket's life waits on the machine's clock - a socket that never says hello is
 * closed when THE TEST'S clock has passed its timeout, and not before. (No product setting states either option: the
 * deployment's gateway is the one it was; the rig's flight log and every suite of tests/unit/server are its proof.)
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { ManualScheduler } from '@/net';
import { Gateway } from '../../../server/gate/gateway';
import type { Accounts } from '../../../server/gate/identity';

describe('the gateway on a clock the test moves (request server-persistence-21)', () => {
  it('A SOCKET\'S TIMERS ARE THE GIVEN SCHEDULER\'S: armed there at its accept, and a socket that says nothing is closed when the test\'s clock passes its timeout, not before', () => {
    const scheduler = new ManualScheduler(1_000);
    let wall = 1_900_000_000_000;
    const g = new Gateway({ rules: DEFAULT_UNIVERSE_RULES, build: 'b', defsHash: 'd', serverId: 'lobby', accounts: {} as Accounts, toShard: () => undefined, kick: () => undefined, standby: () => false, upMs: () => 0, sent: () => undefined, log: () => undefined, scheduler, wallMs: () => wall });
    const closed: number[] = [];
    const socket = { readyState: 1, bufferedAmount: 0, binaryType: 'nodebuffer', send: () => undefined, close: () => void closed.push(scheduler.now()), terminate: () => void closed.push(scheduler.now()), on: () => undefined };
    g.accept(socket, '10.0.0.1');
    // ARMED ON THE TEST'S CLOCK.
    expect(scheduler.pending).toBeGreaterThan(0);
    const due = scheduler.nextAt();
    expect(due).not.toBeNull();
    // Nothing happens while the test's clock stands, however long the machine waits.
    expect(closed).toEqual([]);
    // THE TEST'S CLOCK MOVES: the socket that said nothing is closed by its session's timers, at the clock's time.
    for (let t = 1_000; closed.length === 0 && t <= 1_000 + 120_000; t += 100) {
      wall += 100;
      scheduler.advanceTo(t);
    }
    console.log(`the first timer due at ${due} ms of the test's clock; the silent socket closed at ${closed[0]} ms`);
    expect(closed.length).toBeGreaterThan(0);
    expect(closed[0]!).toBeGreaterThanOrEqual(due!);
  });
});
