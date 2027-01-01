/**
 * A STATION BUILT WITH THE PAGE CLOSED: the bots' own mission (bots/missions/station.ts) against the server's core, on clocks the test
 * moves. Its owner orders five launches and goes away; the first piece says where the station is, the others go up together, wait behind it
 * for their turn and dock one after the other. The server is stopped hard while one of them flies in to a port, and has nothing left to do
 * in the end.
 */
import { beforeAll, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { GoalRecord } from '@/core/contracts/plan';
import { station } from '../../../bots/missions/station';
import { look } from '../../../bots/observe';
import { loadLibrary } from '../../unit/session/fixtures';
import { crewOf, World } from './world';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const HOUR = 3600;

it('five launches make one station within five hours of the first lift-off with its owner away, and then the server has nothing to do for it', async () => {
  const world = await World.on(defs);
  const mission = station({ plan: 'plain-station', site: 'madrakah' });
  const said: string[] = [];
  const crew = crewOf(world, defs, said);
  let [lifted, whole]: [number | null, number | null] = [null, null];
  const nearest = { others: Infinity, station: Infinity };
  let most = 0;
  world.each = () => {
    const filled = world.settlements[0]?.filled ?? {};
    if (lifted === null && world.goals.some((g) => g.leg?.kind === 'ascend')) lifted = world.up;
    if (whole === null && Object.keys(filled).length === 5) whole = world.up;
    const core = filled['core'];
    const come = core === undefined ? [] : world.goals.filter((g) => g.task === 0 && g.craft !== null);
    // (Nearer than the first place in the queue only whoever is to dock now is.)
    most = Math.max(most, come.filter((g) => ['close-in', 'approach-axis', 'dock'].includes(g.leg?.kind ?? '') && world.apart(g.craft!, core!) < 800).length);
    const waiting = come.flatMap((g) => (g.leg?.kind === 'wait-for' ? [g.craft!] : []));
    waiting.forEach((craft, i) => {
      nearest.station = Math.min(nearest.station, world.apart(craft, core!));
      for (const other of waiting.slice(0, i)) nearest.others = Math.min(nearest.others, world.apart(craft, other));
    });
    // It is stopped once: with one that has only a few metres to go before a port.
    return world.stopped === 0 && world.goals.some((g) => g.leg?.kind === 'approach-axis');
  };
  await world.through(mission.fly(crew));
  const story = said.join('\n');

  expect(mission.missing(crew.players, await look(defs, crew.documents, ['earth'])), story).toEqual([]);
  expect(world.stopped).toBe(1);
  expect(whole! - lifted!, story).toBeLessThan(5 * HOUR);
  // Those that waited kept their places, clear of each other and of the station, and one at a time flew in.
  expect(nearest.station).toBeGreaterThan(500);
  expect(nearest.station).toBeLessThan(2000);
  expect(nearest.others).toBeGreaterThan(100);
  expect(nearest.others).toBeLessThan(1000);
  expect(most).toBe(1);
  // Each piece came up once, with a tug of its own, and is entered at its place.
  const goals = world.goals;
  expect(goals.map((g) => [g.state, g.reason]), story).toEqual(goals.map(() => ['done', null]));
  const filled = world.settlements[0]!.filled!;
  expect(new Set(goals.map((g) => g.craft)).size).toBe(5);
  expect(world.scrapped, story).toEqual([]);
  expect(Object.keys(filled).sort()).toEqual(['core', 'hab', 'node-2', 'ops', 'store']);
  // Its owner was there for some minutes of it.
  expect(world.open_s).toBeLessThan(600);

  // Nobody is there, and nothing of it is worked on: the server goes to sleep, and no goal wakes it.
  world.close();
  await world.through(world.clock.until('the server sleeps', () => world.sleeps !== undefined, 1800));
  expect(world.sleeps!.wakes?.kind).not.toBe('goalDue');
  await world.through(world.clock.pause(86_400));
  await world.through(world.open());
  const { rows, islands } = await world.state();
  expect(islands).toEqual([]);
  const pieces = Object.values(filled);
  const left = rows.filter((r) => r.crafts.some((c) => pieces.includes(c.craftId)));
  expect(left).toHaveLength(1);
  expect(left[0]).toMatchObject({ status: 'passive', clockId: null });
  expect(left[0]!.crafts.map((c) => c.craftId).sort()).toEqual([...pieces].sort());
}, 3_600_000);

it('a tug that has nothing left to burn is given up with its piece, another one brings a new one, and the rest comes after that', async () => {
  const world = await World.on(defs);
  const mission = station({ plan: 'plain-station', site: 'madrakah' });
  const said: string[] = [];
  const crew = crewOf(world, defs, said);
  let dry: string | null = null;
  world.each = () => {
    const [first] = world.goals;
    if (dry !== null || first?.state !== 'flying' || first.leg?.kind !== 'coast') return false;
    for (const p of world.flown(first.craft!)?.parts ?? []) p.resources.fill(0);
    dry = first.craft;
    return false;
  };
  const isFirst = ({ tasks: [task] }: GoalRecord): boolean => task?.goal.kind === 'place' && task.goal.slot.kind === 'slot' && task.goal.slot.slot === 'core';
  // (Its goal is done when it has braked: a while later it is down.)
  const isDown = ({ craft }: GoalRecord): boolean => ![...world.u.vessels.values()].some((v) => v.crafts.some((c) => c.craftId === craft));
  await world.through(Promise.race([mission.fly(crew), world.clock.until('the first piece is in its place, and its tug down', () => world.goals.some((g) => isFirst(g) && g.state === 'done' && isDown(g)), 12 * 3600)]));
  const story = said.join('\n');

  const [lost, brought, ...more] = world.goals.filter(isFirst);
  expect(more, story).toEqual([]);
  expect(lost, story).toMatchObject({ craft: dry, state: 'failed' });
  expect(brought!.craft).not.toBe(dry);
  expect(world.scrapped).toEqual([dry]);
  // Nothing waits any more for the goal that failed.
  const others = world.goals.filter((g) => !isFirst(g));
  expect(others).toHaveLength(4);
  for (const g of others) expect(['waiting', 'flying'], story).toContain(g.state);
  expect(others.flatMap((g) => g.after)).not.toContain(lost!.id);
  // The one that was given up is up there still, with the piece nobody can take from it: that keeps no station from being whole.
  const seen = await look(defs, crew.documents, ['earth']);
  const given = seen.find((s) => s.craftIds.includes(dry!));
  expect(given).toBeDefined();
  expect(mission.missing(crew.players, seen)).not.toContain(`the tug ${given!.vesselId} is still there`);
}, 3_600_000);
