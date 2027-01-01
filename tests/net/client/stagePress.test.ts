/**
 * THROTTLE UP AND SPACE, at whatever moment and on whatever line: the ship leaves her pad, and one press fires one stage. The keys go
 * the page's own way (its controller and its assist, before the session's frame) to a real shard and gateway.
 *
 *   NET=1 npx vitest run tests/net/client/stagePress.test.ts
 */
import { describe, expect, it } from 'vitest';
import { createFlightAssist } from '@/app/assist';
import type { ButtonAction } from '@/core/contracts/controls';
import type { SimEvent, SimSnapshot } from '@/core/contracts/sim';
import { createFlightController, DEFAULT_BINDINGS, type FlightInputFrame } from '@/input';
import { memory, NO_AXES } from '../../unit/app/page';
import { makeShardRig, type ShardRig } from './harness/shard';
import { library, profileOf, seeded, World, type Bot, type ProfileName } from './harness/world';

const LINES: ProfileName[] = ['rtt0', 'rtt50', 'rtt150', 'rtt300', 'rtt150-stalls', 'rtt300-stalls'];
/** Presses of each kind; a longer sweep takes more. */
const PRESSES = Number(process.env.STAGE_PRESSES ?? 12);

interface Pad {
  world: World<ShardRig>;
  bot: Bot;
  ship: string;
  notes: string[];
  events: SimEvent[];
  rnd: () => number;
  /** The keys go down in the page's next frames, `gap` frames apart. */
  press(gap: number, ...keys: ButtonAction[]): void;
  /** The ship is off her clamps, and the next stage her pilot can fire. */
  now(): { away: boolean; next: number | undefined };
}

async function onThePad(seed: number): Promise<Pad> {
  const rnd = seeded(1000 + seed);
  const defs = await library();
  const world = await World.on({ scenario: 'qa-leo', defs }, makeShardRig);
  await world.server.start();
  const bot = world.addBot('bob', profileOf(LINES[seed % LINES.length]!, seed), 5 + rnd() * 16);
  await world.run(1);
  const { session } = bot;
  let seat: { ok: boolean; vesselId?: string } | null = null;
  void session.universe.spawn({ vehicleId: 'azimuth-pathfinder', site: 'ka-lae', pad: 'lc-8', slot: { kind: 'live' }, name: 'bob' }).then((r) => (seat = r));
  await world.run(20, () => seat !== null);
  const ship = (seat as { vesselId?: string } | null)?.vesselId;
  if (ship === undefined) throw new Error(`no seat: ${JSON.stringify(seat)}`);

  const notes: string[] = [];
  const notify = (m: string): void => void notes.push(m);
  const controller = createFlightController({ notify });
  const assist = createFlightAssist({ defs, session, bindings: DEFAULT_BINDINGS, storage: memory(), notify, setThrottle: (v) => controller.setThrottle(v), stores: () => session.stores });
  const events: SimEvent[] = [];
  let due: { in: number; key: ButtonAction }[] = [];
  let shown: SimSnapshot | null = null;
  bot.onFrame = (s) => {
    shown = s;
    events.push(...s.events);
  };
  const advance = session.advance.bind(session);
  session.advance = (...a) => {
    if (shown !== null) {
      assist.update(shown, 1 / 60, true);
      const pressed = new Set(due.filter((d) => d.in === 0).map((d) => d.key));
      due = due.filter((d) => d.in > 0).map((d) => ({ ...d, in: d.in - 1 }));
      const f = { axes: { ...NO_AXES }, pressed, ui: new Set(), pointer: { x: 0, y: 0, dx: 0, dy: 0, wheel: 0, buttons: 0, overUi: false }, keyboardLocked: false } as unknown as FlightInputFrame;
      const c = controller.update(assist.input(f, shown), shown, session.commands, 1 / 60, { view: 'external', pointerCaptured: false });
      if (!assist.takes(c)) session.setControls(c);
    }
    advance(...a);
  };
  return {
    world,
    bot,
    ship,
    notes,
    events,
    rnd,
    press: (gap, ...keys) => void due.push(...keys.map((key, i) => ({ in: i * gap, key }))),
    now: () => {
      const v = world.server.host.vesselOf(ship)?.vessel;
      return { away: v !== undefined && v.hold?.kind !== 'clamps', next: v?.crafts[0]?.nextStage };
    },
  };
}

/** Every press of a kind, and what became of those that did not do what they should: none. */
async function each(from: number, flight: (p: Pad, gap: number) => Promise<void>): Promise<void> {
  const wrong: string[] = [];
  for (let seed = from; seed < from + PRESSES; seed++) {
    const p = await onThePad(seed);
    const gap = Math.floor(p.rnd() * 13);
    await flight(p, gap);
    const { away, next } = p.now();
    if (!away || next !== 1 || p.notes.length > 0) wrong.push(`${seed} (${LINES[seed % LINES.length]!}, ${gap} frames apart): away ${away}, next stage ${next}, told [${p.notes.join('; ')}]`);
    for (const b of p.world.bots) b.session.dispose();
  }
  expect(wrong).toEqual([]);
}
const THROTTLE_AND_STAGE: ButtonAction[] = ['throttleFull', 'stage'];

describe('throttle up and Space', () => {
  it('lift the ship at any moment of the first ten seconds on the pad', async () => {
    await each(0, async (p, gap) => {
      await p.world.run(p.rnd() * 10);
      p.press(gap, ...THROTTLE_AND_STAGE);
      await p.world.run(8);
    });
  }, 600_000);

  it('lift her when the page was hidden and has just come back to the front', async () => {
    await each(100, async (p, gap) => {
      p.bot.hidden = true;
      await p.world.run(1 + p.rnd() * 12);
      p.bot.hidden = false;
      p.press(gap, ...THROTTLE_AND_STAGE);
      await p.world.run(8);
    });
  }, 600_000);

  it('lift her when the page drew nothing for a while as they were pressed', async () => {
    await each(200, async (p, gap) => {
      p.press(gap, ...THROTTLE_AND_STAGE);
      if (p.rnd() < 0.5) await p.world.run((gap * p.rnd()) / 60);
      p.bot.hidden = true;
      await p.world.run(0.2 + p.rnd() * 3.7);
      p.bot.hidden = false;
      await p.world.run(8);
    });
  }, 600_000);

  it('lift her while the ground under the picture is still being read', async () => {
    await each(300, async (p, gap) => {
      const { replica } = p.bot.session;
      const real = replica.terrainHeld.bind(replica);
      const until = p.world.scheduler.now() + (0.2 + p.rnd() * 6) * 1000;
      replica.terrainHeld = () => p.world.scheduler.now() < until || real();
      p.press(gap, ...THROTTLE_AND_STAGE);
      await p.world.run(12);
    });
  }, 600_000);

  it('lift her, and fire one stage only, over a line that breaks again and again', async () => {
    await each(400, async (p, gap) => {
      p.press(gap, ...THROTTLE_AND_STAGE);
      await p.world.run(p.rnd() * 0.3);
      const over = p.world.scheduler.now() + (0.3 + p.rnd() * 9) * 1000;
      while (p.world.scheduler.now() < over) {
        p.bot.socket.disconnect();
        await p.world.run(0.1 + p.rnd() * 0.4);
      }
      await p.world.run(16);
    });
  }, 600_000);
});

it('the throttle alone begins the count of her pad, and closed again ends it, though the line breaks as it is moved', async () => {
  const wrong: string[] = [];
  for (let seed = 500; seed < 500 + PRESSES; seed++) {
    const p = await onThePad(seed);
    const range = () => p.world.server.u.padStates('ka-lae').find((x) => x.padId === 'lc-8')!.range;
    await p.world.run(p.rnd() * 10);
    for (const [key, then] of [['throttleFull', 'count'], ['throttleCut', 'open']] as const) {
      p.press(0, key);
      await p.world.run(0.05);
      p.bot.socket.disconnect();
      // (It is back after about a second, and says again what it had said.)
      await p.world.run(3);
      if (range() !== then) wrong.push(`${seed} (${LINES[seed % LINES.length]!}) after ${key}: ${range()}`);
    }
    for (const b of p.world.bots) b.session.dispose();
  }
  expect(wrong).toEqual([]);
}, 600_000);

it('Space with the throttle closed says that the clamps held, and the stage can be fired again', async () => {
  const p = await onThePad(1);
  p.press(0, 'stage');
  await p.world.run(6);
  expect(p.events.filter((e) => e.type === 'clampsHeld').length).toBe(1);
  expect(p.now()).toEqual({ away: false, next: 0 });
  p.press(0, ...THROTTLE_AND_STAGE);
  await p.world.run(6);
  expect(p.now()).toEqual({ away: true, next: 1 });
  for (const b of p.world.bots) b.session.dispose();
}, 60_000);

it('a stage that is locked out when the moment of its press comes is refused in words, though it had been taken', async () => {
  const p = await onThePad(1);
  p.press(4, ...THROTTLE_AND_STAGE);
  await p.world.run(0.5);
  const again = p.bot.session.commands.stage();
  await p.world.run(8);
  expect(p.now()).toEqual({ away: true, next: 1 });
  const answers = p.events.filter((e) => e.type === 'commandResult' && e.cmdId === again.cmdId);
  expect(answers.at(-1)).toMatchObject({ ok: false, reason: 'Staging locked out' });
  for (const b of p.world.bots) b.session.dispose();
}, 60_000);
