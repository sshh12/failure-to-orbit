/** Several people in one ship, and a plan at its levers, as another page's picture of it shows them: nothing but what the server says of the stations. */
import { beforeAll, describe, expect, it } from 'vitest';
import { PredictingReplica } from '@/client/net';
import type { OwnBody } from '@/client/net/personRing';
import type { PersonKeyMessage } from '@/core/contracts/wire';
import { controlProfiles } from '@/sim/control/stations';
import { encodeIslandInput, type Island } from '@/sim/island';
import { said, type Say } from '../../support/said';
import { ownWord, stationsOf } from '../../net/client/harness/stations';
import { controls, islandAt, loadLibrary, orbiter, PILOT, setup, type Setup } from '../sim-island/helpers';

const MATE = 'pilot-b';
const WATCHER = 'pilot-c';
const GOAL = 'goal-1';
const SHIP = 'alpha';
const AHEAD = 24;

let s: Setup;
let seq = 0;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

const give = (island: Island, i: Say, who: string): void => expect(island.applyInput(said({ ...i, tick: island.tick, accountId: who, seq: ++seq })).accepted).toBe(true);
const vessel = (island: Island): NonNullable<ReturnType<Island['member']>>['vessel'] => island.member(SHIP)!.vessel;

/** The ship on its orbit with the pilot and their mate in it, and the page of `who`. */
function aboard(who: string, ownBody: OwnBody | null = null): { server: Island; replica: PredictingReplica; run(ticks: number, each?: () => void): void; tell(): void } {
  const { mu, radius } = s.defs.bodies['earth']!;
  const server = islandAt(s, 'earth');
  server.add(orbiter(s.defs, SHIP, 4, mu, radius + 400e3), { pilot: PILOT, attended: true });
  server.settle(SHIP);
  give(server, { kind: 'seat', vesselId: SHIP, aboard: true }, MATE);
  const replica = new PredictingReplica(s.deps, who, { ringTicks: 120, tailTicks: 720, ownBody });
  replica.enter({ island: 1, islandId: 'i-1', epoch: 1, tick: server.tick }, server.encode());
  return {
    server,
    replica,
    run: (ticks, each) => {
      for (let k = 0; k < ticks; k++) {
        if (server.tick % 4 === 0) each?.();
        server.step();
        replica.advance(server.tick + AHEAD);
      }
    },
    tell: () => {
      const m = server.member(SHIP)!;
      replica.controlState(server.tick, m.slot, stationsOf(m.vessel, controlProfiles(s.defs)));
      replica.frame(server.tick);
    },
  };
}

describe('the ship as another page shows it', () => {
  it("has the lamps the passenger switched, and keeps them on under the pilot's next hundred samples", () => {
    const { server, replica, run, tell } = aboard(WATCHER);
    const before = vessel(server).lightsOn;
    run(60);
    give(server, { kind: 'command', vesselId: SHIP, command: { kind: 'lights' } }, MATE);
    run(4);
    tell();
    run(400, () => {
      give(server, { kind: 'controls', vesselId: SHIP, controls: controls({ pitch: 0.2 }), sasHold: null }, PILOT);
      tell();
    });
    expect(vessel(server).lightsOn).toBe(!before);
    expect(vessel(replica.island!).lightsOn).toBe(!before);
  });

  it('turns by the stick of who is at the helm and not by the one next to it', () => {
    const { server, replica, run, tell } = aboard(WATCHER);
    run(240, () => {
      give(server, { kind: 'controls', vesselId: SHIP, controls: controls({ pitch: 0.5 }), sasHold: null }, PILOT);
      give(server, { kind: 'controls', vesselId: SHIP, controls: controls({ pitch: -1, throttle: 1 }), sasHold: null }, MATE);
      tell();
    });
    expect(vessel(replica.island!).appliedControls.pitch).toBeCloseTo(0.5, 2);
    expect(vessel(replica.island!).appliedControls.throttle).toBe(0);
  });
});

describe("the pilot's own page", () => {
  it('shows the levers a plan moves, and gives them back to the hand that takes them', () => {
    const { server, replica, run, tell } = aboard(PILOT);
    const seat = server.seatOf(PILOT)!;
    // (A plan sits down and gets up by an operation of the island, as the server's stream carries it.)
    const engage = (goal: string | null, groups: number): void => {
      const input = said({ kind: 'engage', key: seat.part!, item: seat.item!, goal, groups, confirm: false, tick: server.tick, accountId: GOAL, seq: ++seq });
      expect(server.applyInput(input).accepted).toBe(true);
      replica.op({ type: 'islandOp', island: 1, epoch: 1, tick: server.tick, seq, vesselId: '', body: { op: 'input', input: encodeIslandInput(input), ahead: 0 }, checksum: null });
    };
    engage(GOAL, 0b1111);
    run(4);
    tell();
    const plan = said({ kind: 'controls', vesselId: SHIP, controls: controls({ throttle: 0.5 }), sasHold: null, tick: server.tick, accountId: GOAL, seq: ++seq });
    expect(server.applyInput({ ...plan, station: 0 } as Parameters<Island['applyInput']>[0]).accepted).toBe(true);
    tell();
    run(60, tell);
    const mine = (): { throttle: number; driver: string } => ({ throttle: replica.island!.seatOf(PILOT)!.controls.throttle, driver: replica.island!.seatOf(PILOT)!.station!.drivers[0]! });
    expect(mine().throttle).toBeCloseTo(0.5, 2);
    expect(mine().driver).toBe('plan');
    engage(null, 0);
    tell();
    run(60, tell);
    expect(replica.island!.seatOf(PILOT)!.station!.drivers).toEqual(server.seatOf(PILOT)!.station!.drivers);
    expect(mine().driver).not.toBe('plan');
  });
});

describe("a pilot's own body on foot", () => {
  const key = (tick: number): PersonKeyMessage => ({ tick }) as unknown as PersonKeyMessage;

  it('takes a step at every control tick the ship takes, the same ones again after a correction, and is judged when the server has heard what they did before', () => {
    const steps: number[] = [];
    const judged: number[] = [];
    const { server, replica, run } = aboard(PILOT, { step: (tick) => steps.push(tick), back: () => undefined, judge: (m) => judged.push(m.tick) });
    run(40);
    const upTo = replica.tick - (replica.tick % 4);
    expect(steps.at(-1)).toBe(upTo);
    expect(steps.every((t, i) => i === 0 || t === steps[i - 1]! + 4)).toBe(true);

    const stamp = replica.ownInput('stick', ownWord(replica.island!, PILOT, { kind: 'controls', controls: controls({ pitch: 1 }), sasHold: null }))!;
    replica.bodyKey(key(stamp - 1), new Set());
    expect(judged).toEqual([stamp - 1]);
    run(AHEAD + 8);
    replica.bodyKey(key(stamp), new Set());
    expect(judged, 'the stick is still on its way').toEqual([stamp - 1]);
    // It came three control ticks late: the ship, and the body in it, go through those ticks again.
    steps.length = 0;
    replica.confirm('stick', stamp + 12);
    run(1);
    expect(judged).toEqual([stamp - 1, stamp]);
    expect(steps[0]).toBeLessThanOrEqual(stamp + 12);
    expect(steps.every((t, i) => i === 0 || t === steps[i - 1]! + 4)).toBe(true);
    expect(server.tick).toBeGreaterThan(stamp);
  });
});
