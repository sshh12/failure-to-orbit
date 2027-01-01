/**
 * A JET COMES DOWN TO A SHIP UNDER WAY, flown on a page behind a bad line that hangs just when her island is to be joined with the jet's:
 * the page flies on, takes the wire the server takes, and never shows the jet under the deck.
 */
import { expect, it } from 'vitest';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { roundTripProfile } from '@/net/injector/model';
import type { Island } from '@/sim/island';
import { DeckPilot } from '../../unit/sim-modules/deckPilot';
import { deckOf } from '../../unit/sim-modules/twoShips';
import { aboard, Crossing, hookOf, seatOf, shownOn } from './harness/crossing';

const LINE = roundTripProfile(150, { stallChance: 0.02, stallMs: 220, seed: 3 });
/** The line hangs for so long, ms, when the page is so near to the joining, ticks. */
const HANGS = 400;
const NEAR = 24;
/** What the pilot did is set right by less when the line brought it late, m. */
const LATE = 0.05;

it('a page whose line hangs while the ship comes into its island goes on, and lands where the server does', async () => {
  const g = await Crossing.begin();
  await g.ship('b', { x: 0, y: 0, heading: 200 * DEG, speed: 5 });
  await g.world.run(10);
  g.inbound('jet', 'b', 6500, 300, 90, 0.4);
  const ann = await g.page('ann', 'jet', LINE);
  const { session } = ann;
  const decks = { b: deckOf(g.sea.defs) };
  const seat = seatOf(g.sea, session, 'ann');
  const pilot = new DeckPilot(seat, { from: 'b', to: 'b', approach: 70 });
  pilot.stage = 'final';
  const from = session.replica.tick;
  const jetOf = (who: 'page' | 'server'): Island => (who === 'page' ? session.replica.island! : g.islandOf('jet'));
  const wires = { page: new Set<number>(), server: new Set<number>() };
  let hung = false;
  let past = 0;
  let lowest = Infinity;
  let began = false;
  let stood = 0;
  ann.onFrame = () => {
    const island = session.replica.island!;
    const { mergeTick } = island;
    if (mergeTick !== null && !hung && mergeTick - island.tick < NEAR) {
      hung = true;
      ann.socket.stall('down', HANGS);
    }
    if (mergeTick !== null) past = Math.max(past, island.tick - mergeTick);
    seat.frame();
    if (!began) {
      began = true;
      seat.press('engine');
    }
    const seen = shownOn(g.sea, session, 'jet', decks, from);
    if (seen === null) return;
    pilot.see(seen);
    for (const who of ['page', 'server'] as const) {
      const hook = hookOf(jetOf(who).member('jet')!.vessel);
      if (hook.engaged !== null) wires[who].add(hook.wire);
    }
    const at = aboard(island, 'b', 'jet');
    if (at !== null && Math.abs(at.x) < 35 && Math.abs(at.y) < 150) lowest = Math.min(lowest, at.z);
    if (pilot.stage === 'stands') stood++;
  };
  await g.world.run(180, () => stood > 5 * 60);
  const told = pilot.log.map(({ t, what }) => `${t.toFixed(0)} ${what}`).join('\n');
  expect(hung).toBe(true);
  // (It went on past the joining before it heard of it, which is where it has to look ahead alone.)
  expect(past).toBeGreaterThan(0);
  expect(pilot.stage, told).toBe('stands');
  expect(pilot.passes, told).toEqual([{ kind: 'wire', why: '' }]);
  expect(wires.page.size).toBe(1);
  expect([...wires.page]).toEqual([...wires.server]);
  const [page, server] = [jetOf('page'), jetOf('server')].map((island) => aboard(island, 'b', 'jet')!) as [Vec3, Vec3];
  expect(v3.dist(page, server)).toBeLessThan(0.01);
  expect(lowest).toBeGreaterThan(page.z - 0.3);
  g.world.finish();
  expect(Math.max(0, ...session.correctionLog.map((c) => c.size))).toBeLessThan(LATE);
  expect(ann.hashes.compared).toBeGreaterThan(1000);
  expect(ann.hashes.different, ann.hashes.first.join('\n')).toBe(0);
}, 300_000);
