/**
 * A JET IS SHOT OFF A SHIP UNDER WAY, flown on a page behind a bad line, while somebody else has climbed out of theirs and stands on the
 * same deck, and a third looks on from the seat of theirs: what the pages show is what the server has, to the bit where it is settled
 * and without a jolt before, and nothing goes out of sight when the jet goes its own way.
 */
import { expect, it } from 'vitest';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { SimSnapshot } from '@/core/contracts/sim';
import { DEG } from '@/core/math/scalar';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { roundTripProfile } from '@/net/injector/model';
import { DeckPilot } from '../../unit/sim-modules/deckPilot';
import { deckOf } from '../../unit/sim-modules/twoShips';
import { Crossing, seatOf, shownOn } from './harness/crossing';
import { Feet } from './harness/feet';

const LINE = roundTripProfile(150, { stallChance: 0.02, stallMs: 220, seed: 3 });
/** Nobody sees a craft jump by less, m. */
const UNSEEN = 0.005;
/** A page stands ahead of the server, so what somebody else does is told up to half a second late: what they steer is set right by less, m. */
const LATE = 0.1;
/** A shot pulls at three g at once, and nobody knows of it before they are told: it is set right by less, m. What they see of that is held to `SMOOTH` too. */
const SHOT = 0.3;
/** And it goes there smoothly: between two frames their craft does not change its pace across the deck by more, m. */
const SMOOTH = 0.02;

it('who is shot off a deck sees the ships go on and is where the server has them, and who stands by stays where they stood', async () => {
  const g = await Crossing.begin();
  await g.ship('a', { x: 0, y: 0, heading: 30 * DEG, speed: 7 });
  await g.ship('b', { x: 6900, y: 4000, heading: 200 * DEG, speed: 5 });
  await g.world.run(20);
  g.jet('jet', 'a', 8.5, 25, 3 * DEG, 0.5);
  g.jet('other', 'a', 27.5, 20, 0, 1, 'eve');
  g.jet('third', 'a', 27.5, -65, 0, 1, 'ivo');
  const ann = await g.page('ann', 'jet', LINE);
  const eve = await g.page('eve', 'other', LINE);
  const ivo = await g.page('ivo', 'third', LINE);
  await g.world.run(5);
  const feet = new Feet(g.sea.defs, eve.session);
  feet.use(eve.last!, 'leave');
  // (At this moment of the samples' beat the jet's own island is there before any sample of the ship it left.)
  await g.world.run(5.15);
  expect(eve.session.seatState).toEqual({ kind: 'onFoot' });

  /** Where eve is on the deck, by the server and by her own page. */
  const stands = (): { server: Vec3; page: Vec3 } => {
    const at = [g.islandOf('a'), eve.session.replica.island!].map((island) => island.person('eve')!.person);
    for (const person of at) expect(person).toMatchObject({ mode: 'stand', frame: { kind: 'part', craft: 'a' } });
    return { server: { ...at[0]!.p }, page: { ...at[1]!.p } };
  };
  const began = stands();
  const { session } = ann;
  const decks = { a: deckOf(g.sea.defs), b: deckOf(g.sea.defs) };
  const seat = seatOf(g.sea, session, 'ann');
  const pilot = new DeckPilot(seat, { from: 'a', to: 'b', approach: 70 });
  const from = session.replica.tick;
  /** The tick at which the button of the catapult was pressed. */
  let fired = Infinity;
  // (The jet and the ship are in every picture of both, before they part and after.)
  const missing: string[] = [];
  const shows = (who: string, s: SimSnapshot): void => {
    for (const id of ['a', 'jet']) if (!s.vessels.some((v) => v.id === id)) missing.push(`${id} on the page of ${who}`);
  };
  ann.onFrame = (s) => {
    shows('ann', s);
    seat.frame();
    const seen = shownOn(g.sea, session, 'jet', decks, from);
    if (seen !== null) pilot.see(seen);
    if (pilot.stage === 'shot') fired = Math.min(fired, session.replica.tick);
  };
  /** Who looks on, and the most that the jet's pace across the deck changes between two of their frames, until she is off it. */
  const jolts = { eve: 0, ivo: 0 };
  const looksOn = (who: keyof typeof jolts): ((s: SimSnapshot) => void) => {
    const at: Vec3[] = [];
    return (s) => {
      shows(who, s);
      const [ship, jet] = ['a', 'jet'].map((id) => s.vessels.find((v) => v.id === id));
      if (ship === undefined || jet === undefined || ['climb', 'transit'].includes(pilot.stage)) return;
      at.push(quat.rotateInv(ship.q, v3.sub(jet.rRoot, ship.rRoot)));
      if (at.length > 3) at.shift();
      if (at.length === 3) jolts[who] = Math.max(jolts[who], v3.len(v3.sub(v3.sub(at[2]!, at[1]!), v3.sub(at[1]!, at[0]!))));
    };
  };
  eve.onFrame = looksOn('eve');
  ivo.onFrame = looksOn('ivo');
  await g.world.run(90, () => g.islandOf('jet') !== g.islandOf('a'));
  expect(g.islandOf('jet')).not.toBe(g.islandOf('a'));
  await g.world.run(3);
  const told = pilot.log.map(({ t, what }) => `${t.toFixed(0)} ${what}`).join('\n');
  expect(pilot.stage, told).toBe('transit');
  expect(missing).toEqual([]);
  for (const most of Object.values(jolts)) expect(most, JSON.stringify(jolts)).toBeLessThan(SMOOTH);
  for (const where of ['server', 'page'] as const) expect(v3.dist(stands()[where], began[where]), where).toBeLessThan(UNSEEN);

  // A hold that is taken off by its button is off where it counts.
  const kept = (): string[] => g.islandOf('jet').seatOf('ann')!.station!.setPoints.map((p) => p.id);
  expect(kept()).toContain('altitude');
  ann.onFrame = () => seat.frame();
  expect(seat.press('holdAltitude')).toBeNull();
  await g.world.run(2);
  expect(kept()).not.toContain('altitude');

  g.world.finish();
  // (Whoever has no craft any more is compared by where they stand alone, above.)
  for (const bot of [ann, ivo]) expect(bot.hashes.compared).toBeGreaterThan(1000);
  for (const [bot, limit] of [[ann, UNSEEN], [eve, LATE], [ivo, LATE]] as const) {
    const { correctionLog } = bot.session;
    const told = correctionLog.map((c) => JSON.stringify(c).slice(0, 200)).join('\n');
    const ofShot = (c: { tick: number }): boolean => bot !== ann && c.tick >= fired && c.tick < fired + TICKS_PER_SECOND / 2;
    expect(Math.max(0, ...correctionLog.filter((c) => !ofShot(c)).map((c) => c.size)), told).toBeLessThan(limit);
    expect(Math.max(0, ...correctionLog.filter(ofShot).map((c) => c.size)), told).toBeLessThan(SHOT);
    expect(bot.hashes.different, bot.hashes.first.join('\n')).toBe(0);
  }
}, 300_000);
