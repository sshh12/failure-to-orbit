/**
 * What a leg gives the assist to keep: a way to follow, a glide path, a heading. It arrives at the station of the craft, is the same there
 * on the page of whoever watches, and is gone when the leg does not name it any more. And a leg that watches what nobody can see does not fly.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { SetPoint } from '@/core/contracts/control';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import type { FlightPlan, GoalRecord, Guard, Leg, LegModel, PlanAnswer } from '@/core/contracts/plan';
import { Flyer, type FlyerView, type FlyerWish, handsFor, seen, stateOf } from '@/plan/flyer';
import { capabilitiesOf } from '@/plan/state';
import { controlProfiles, type Profile } from '@/sim/control/stations';
import { decodeIsland, decodeIslandInput, encodeIslandInput, type Island, type IslandInput } from '@/sim/island';
import type { StationRuntime } from '@/sim/vessel/types';
import { tellStations } from '../../support/stations';
import { islandAt, loadLibrary, orbiter, setup, type Setup } from '../sim-island/helpers';

const SHIP = 'alpha';
const GOAL = 'goal-1';
const PLANE = 'aircraft';

/** The library with every seat a pilot's of an aeroplane. */
const winged = (defs: DefLibrary): DefLibrary => ({
  ...defs,
  parts: Object.fromEntries(Object.entries(defs.parts).map(([id, p]) => [id, { ...p, modules: p.modules.map((m) => (m.type === 'command' && m.profile ? { ...m, profile: PLANE } : m)) } as PartDef])),
});

let s: Setup;
let profile: Profile;
beforeAll(async () => {
  s = setup(winged(await loadLibrary()));
  profile = controlProfiles(s.defs).get(PLANE)!;
});

const ROAD: SetPoint = { kind: 'path', id: 'path', frame: { kind: 'body', body: 'earth' }, points: [[6371000.123456789, 1, 2], [6371000.1, 200.7, 2], [6371000, 400.3, 50]], speeds: [10, 12.5, 0] };
const GLIDE: SetPoint = { kind: 'path', id: 'final', frame: { kind: 'part', craft: 'the-carrier', part: 'hull' }, points: [[0, -3000, 180], [0, 0, 20]], speeds: [70, 66] };
const heading = (value: number): SetPoint => ({ kind: 'value', id: 'heading', value });

/** A plan of one leg that never ends and keeps what it is told to. */
function pilot(keeps: () => SetPoint[], guards: Guard[] = []) {
  const model: LegModel = { kind: 'taxi', applies: () => null, predict: (state, leg) => ({ after: state, need: leg.need }), fly: () => ({ step: (_view, out) => (out.setPoints.push(...keeps()), 'going') }) };
  const leg = { kind: 'taxi', needs: [], at: null, primitive: 'path', params: {}, entry: { frame: { kind: 'body', body: 'earth' } }, exit: { frame: { kind: 'body', body: 'earth' } }, guards, abort: null, need: { dv: { mean: 0, sigma: 0 }, time: 60, ignitions: 0, kg: {} }, clock: { warp: false, until: null }, odds: 1, say: { now: 'Rolling', next: '' } } as unknown as Leg;
  const goal = { kind: 'hold', seconds: null } as const;
  const record = { format: 1, id: GOAL, tasks: [{ craft: SHIP, goal }], task: 0, coast: 'live', leg: null, reason: null } as unknown as GoalRecord;
  const flyer = new Flyer(new Map([['taxi', model]]), record);
  const planned = (tick: number, legs: Leg[]): PlanAnswer => ({ ok: true, plan: { goal, madeAt: tick, from: '', legs, total: { dv: 0, reserve: 0, time: 60 }, books: [], warnings: [] } as unknown as FlightPlan });
  return { flyer, record, planned, leg };
}

/** A ship nobody sits in whose station the goal has, on the server's island and on a page's. */
function flown(): { server: Island; page: Island; give(i: Record<string, unknown>): void; look(): FlyerView; station(of?: Island): StationRuntime; does(wishes: FlyerWish[]): void } {
  const { mu, radius } = s.defs.bodies['earth']!;
  const server = islandAt(s, 'earth');
  server.add(orbiter(s.defs, SHIP, 4, mu, radius + 400e3), { pilot: null, attended: true });
  server.settle(SHIP);
  let seq = 0;
  const vessel = (of: Island): NonNullable<ReturnType<Island['member']>>['vessel'] => of.member(SHIP)!.vessel;
  const seat = vessel(server).parts.find((p) => p.def.modules.some((m) => m.type === 'command'))!;
  const key = { craft: vessel(server).crafts[seat.craft]!.craftId, part: seat.instanceId };
  const command = seat.def.modules.find((m) => m.type === 'command')! as unknown as { seats: { id: string }[] };
  const item = command.seats[0]?.id ?? 'command';
  let page: Island | null = null;
  const give = (i: Record<string, unknown>): void => {
    const input = { ...i, tick: server.tick, accountId: GOAL, seq: ++seq } as unknown as IslandInput;
    const heard = decodeIslandInput(encodeIslandInput(input));
    expect(server.applyInput(input)).toMatchObject({ accepted: true });
    page?.applyInput(heard);
  };
  give({ kind: 'engage', key, item, goal: GOAL, groups: 2 ** profile.groups.length - 1, confirm: false });
  page = decodeIsland(s.deps, server.encode());
  const station = (of = server): StationRuntime => vessel(of).parts.flatMap((p) => p.stations ?? []).find((x) => x.station === item)!;
  return {
    server, page, give, station,
    look: () => {
      const v = vessel(server);
      const state = stateOf(v, server.environmentOf(SHIP)!, server.tick);
      return seen({ vessel: v, state, caps: capabilitiesOf(s.defs, v), body: s.system.body('earth'), station: station(), profile, ahead: 0, others: () => null });
    },
    does: (wishes) => {
      for (const w of wishes) if (w.kind === 'fly') for (const { action, arg } of handsFor(w.out, vessel(server), key.craft, station(), profile).presses) give({ kind: 'act', station: 0, action, arg });
      for (let i = 0; i < 4; i++) for (const island of [server, page!]) island.step();
    },
  };
}

describe('what a leg gives the assist to keep', () => {
  it('arrives as it was said, is the same on the page at every tick, and goes when it is not named any more', () => {
    const ship = flown();
    let keeps: SetPoint[] = [ROAD, heading(1.25)];
    const { flyer, planned, leg } = pilot(() => keeps);
    flyer.take(planned(ship.server.tick, [leg]));
    const kept = (then: SetPoint[], looks = 3): void => {
      keeps = then;
      for (let i = 0; i < looks; i++) {
        ship.does(flyer.step(ship.look()));
        expect(ship.station(ship.page).setPoints).toEqual(ship.station().setPoints);
      }
      expect(ship.station().setPoints).toEqual([...then].sort((a, b) => (a.id < b.id ? -1 : 1)));
      expect(ship.page.replicatedHash()).toBe(ship.server.replicatedHash());
    };
    kept([ROAD, heading(1.25)]);
    kept([ROAD]);
    kept([GLIDE, heading(0.5)]);
    kept([]);
    kept([GLIDE]);
    // A page that comes in now is told of it by the state alone.
    const late = decodeIsland(s.deps, ship.server.encode());
    late.member(SHIP)!.vessel.parts.flatMap((p) => p.stations ?? []).forEach((x) => void (x.setPoints = []));
    tellStations(s.defs, ship.server, late, SHIP);
    expect(ship.station(late).setPoints).toEqual([GLIDE]);
  });

  it('is not left behind: neither by whoever flew before, nor by a goal that lets go', () => {
    const ship = flown();
    const holdHeading = profile.def.actions.findIndex((a) => a.id === 'holdHeading');
    ship.give({ kind: 'act', station: 0, action: holdHeading, arg: { kind: 'number', value: 2 } });
    expect(ship.station().setPoints).toEqual([heading(2)]);
    const { flyer, planned, leg } = pilot(() => [ROAD]);
    flyer.take(planned(ship.server.tick, [leg]));
    ship.does(flyer.step(ship.look()));
    expect(ship.station().setPoints).toEqual([ROAD]);
    const { key, station: item } = ship.station();
    ship.give({ kind: 'engage', key, item, goal: 'goal-2', groups: 1, confirm: false });
    expect(ship.station().setPoints).toEqual([]);
  });

  it('is refused when it is no way: too long, without a speed for each point, or with a point that is nowhere', () => {
    const ship = flown();
    const action = profile.def.actions.findIndex((a) => a.does === 'setPath');
    const press = (points: [number, number, number][], speeds: number[]): boolean =>
      ship.server.applyInput({ kind: 'act', station: 0, action, arg: { kind: 'path', frame: { kind: 'body', body: 'earth' }, points, speeds }, tick: ship.server.tick, accountId: GOAL, seq: 99 }).outcome?.ok === true;
    const p = (n: number): [number, number, number][] => Array.from({ length: n }, (_, i) => [i, 0, 0]);
    expect(press(p(8), new Array<number>(8).fill(1))).toBe(true);
    expect(press(p(9), new Array<number>(9).fill(1))).toBe(false);
    expect(press(p(3), [1, 1])).toBe(false);
    expect(press([[0, 0, 0], [NaN, 0, 0]], [1, 1])).toBe(false);
    expect(ship.station().setPoints[0]).toMatchObject({ points: p(8) });
  });
});

describe('a guard', () => {
  it('that names what nobody can see ends the goal and says so, in place of passing for ever', () => {
    const ship = flown();
    const guard: Guard = { id: 'tilt', of: 'sideways lean', over: 0.3, for: 2, then: 'plan', say: 'It leans.' };
    const { flyer, record, planned, leg } = pilot(() => [], [guard]);
    flyer.take(planned(ship.server.tick, [leg]));
    const wishes: FlyerWish[] = [];
    for (let i = 0; i < 10 && !wishes.some((w) => w.kind === 'failed'); i++) {
      const now = flyer.step(ship.look());
      wishes.push(...now);
      if (i === 0) expect(record.leg?.say).toMatch(/sideways lean/);
      if (now.some((w) => w.kind === 'plan')) flyer.take(planned(ship.server.tick, []));
      ship.does(now);
    }
    expect(wishes.at(-1)).toEqual({ kind: 'failed', why: 'Nobody here can watch "sideways lean".' });
  });

  it('that is watched lets the leg fly on as long as it holds', () => {
    const ship = flown();
    const { flyer, planned, leg } = pilot(() => [], [{ id: 'low', of: 'height', under: 1000, for: 0, then: 'safe', say: 'Too low.' }]);
    flyer.take(planned(ship.server.tick, [leg]));
    for (let i = 0; i < 20; i++) {
      const wishes = flyer.step(ship.look());
      expect(wishes.some((w) => w.kind === 'failed' || w.kind === 'plan')).toBe(false);
      ship.does(wishes);
    }
  });
});
