/**
 * A STATION BUILT WITH THE PAGE CLOSED: the bots' own mission (bots/missions/station.ts) against the server's core, on clocks the test
 * moves. Its owner orders five launches and goes away; the server launches, docks and brings its tugs down, sleeps between the burns, is
 * stopped hard while one of them is flying in to a port, and has nothing left to do in the end.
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

it('five launches make one station with its owner away, and then the server has nothing to do for it', async () => {
  const world = await World.on(defs);
  const mission = station({ plan: 'plain-station', site: 'madrakah' });
  const said: string[] = [];
  const crew = crewOf(world, defs, said);
  // It is stopped once: with one that has only a few metres to go before a port.
  world.each = () => world.stopped === 0 && world.goals.some((g) => g.leg?.kind === 'approach-axis');
  await world.through(mission.fly(crew));
  const story = said.join('\n');

  expect(mission.missing(crew.players, await look(defs, crew.documents, ['earth'])), story).toEqual([]);
  expect(world.stopped).toBe(1);
  expect(world.woken).toBeGreaterThan(3);
  // Each piece came up once, with a tug of its own, and is entered at its place.
  const goals = world.goals;
  expect(goals.map((g) => [g.state, g.reason]), story).toEqual(goals.map(() => ['done', null]));
  const filled = world.settlements[0]!.filled!;
  expect(new Set(goals.map((g) => g.craft)).size).toBe(5);
  expect(world.scrapped, story).toEqual([]);
  expect(Object.keys(filled).sort()).toEqual(['core', 'hab', 'node-2', 'ops', 'store']);
  // It took more than a day, of which its owner was there for some minutes.
  expect(world.up).toBeGreaterThan(86_400);
  expect(world.open_s).toBeLessThan(world.up / 100);
  // Whoever looks in keeps the server up for ten minutes: they hardly ever do while it sleeps.
  expect(world.roused * 600).toBeLessThan(world.up / 20);

  // Nobody is there, and nothing of it is worked on: the server goes to sleep, and no goal wakes it.
  world.close();
  await world.through(world.clock.until('the server sleeps', () => world.sleeps !== undefined, 1800));
  expect(world.sleeps!.wakes?.kind).not.toBe('goalDue');
  await world.through(world.clock.pause(86_400));
  await world.through(world.open());
  const { rows, islands } = await world.state();
  expect(islands).toEqual([]);
  const pieces = Object.values(filled);
  const whole = rows.filter((r) => r.crafts.some((c) => pieces.includes(c.craftId)));
  expect(whole).toHaveLength(1);
  expect(whole[0]).toMatchObject({ status: 'passive', clockId: null });
  expect(whole[0]!.crafts.map((c) => c.craftId).sort()).toEqual([...pieces].sort());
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
  const waiting = world.goals.filter((g) => !isFirst(g));
  expect(waiting).toHaveLength(4);
  for (const g of waiting) expect(g).toMatchObject({ state: 'waiting' });
  expect(waiting.flatMap((g) => g.after)).not.toContain(lost!.id);
  // The one that was given up is up there still, with the piece nobody can take from it: that keeps no station from being whole.
  const seen = await look(defs, crew.documents, ['earth']);
  expect(seen.some((s) => s.craftIds.includes(dry!))).toBe(true);
  expect(mission.missing(crew.players, seen)).toEqual(['no vessel of 5 crafts belongs to ANN']);
}, 3_600_000);
