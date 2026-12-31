/** The owner of a station that is built by goals looks in now and then: what became of a piece whose launch went wrong. */
import { beforeAll, describe, expect, it } from 'vitest';
import { createNetStores } from '@/client/link';
import type { DefLibrary } from '@/core/contracts/defs';
import type { ShipRecord } from '@/core/contracts/net';
import type { GoalRecord } from '@/core/contracts/plan';
import { station } from '../../../bots/missions/station';
import { Clock, Player, type Page } from '../../../bots/player';
import { loadLibrary } from '../session/fixtures';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const SLOTS = ['core', 'hab', 'ops', 'node-2', 'store'];
const slotOf = ({ tasks: [first] }: Pick<GoalRecord, 'tasks'>): string => (first!.goal.kind === 'place' && first!.goal.slot.kind === 'slot' ? first!.goal.slot.slot : '?');

/** What becomes of a goal: `task` 1 has its piece in place; `ship`: the tug is still there; `downAfter`: s until it is not. */
type Fate = { state: 'done'; downAfter?: number } | { state: 'failed'; task: number; ship: boolean };

/** A server that does with each goal what `fate` says: asked once for each that may begin, by its slot, how many launches there were for that, and whether it is the same ship again. */
function serverOf(fate: (slot: string, nth: number, again: boolean) => Fate) {
  const stores = createNetStores();
  const goals: GoalRecord[] = [];
  const scrapped: string[] = [];
  const falls = new Map<string, number>();
  let [now, open, ships] = [0, true, 0];
  const clock = new Clock(() => now);
  const tell = (): void => stores.goals.set(goals.map((g) => ({ ...g })));
  const page: Page = {
    orders: {
      goals: stores.goals,
      settle: () => Promise.resolve({ ok: true, founded: 'town' }),
      goal: (ask) => {
        if (ask.kind === 'cancel') goals.splice(goals.findIndex((g) => g.id === ask.id), 1);
        if (ask.kind === 'set') {
          const known = goals.filter((g) => slotOf(g) === slotOf(ask));
          goals.push({ format: 1, id: `g${goals.length + 1}-${now}`, owner: 'acc', enter: ask.enter, craft: ask.enter === null ? known.at(-1)!.craft : null, tasks: ask.tasks, task: 0, after: [...ask.after], at: 0, state: 'waiting', heldBy: null, dueUpMs: null, reason: null, leg: null, coast: ask.coast, learned: {}, failures: 0, endsUpMs: 0, version: 1 });
        }
        tell();
        return Promise.resolve({ ok: true });
      },
    },
    close: () => void (open = false),
    open: () => {
      open = true;
      tell();
      return Promise.resolve();
    },
  };
  const player = new Player(
    {
      accountId: 'acc', callsign: 'ANN', defs, stores, session: null, stuck: null, page,
      get online() {
        return open;
      },
      universe: {
        spawn: () => Promise.reject(new Error('not by hand')), attach: () => Promise.reject(new Error('not by hand')), detach: () => Promise.resolve({ ok: true }),
        abandon: (craft) => {
          scrapped.push(craft);
          stores.ships.set(stores.ships.get().filter((s) => s.craftId !== craft));
          return Promise.resolve({ ok: true });
        },
      },
      sits: () => undefined, drive: () => undefined, close: () => Promise.resolve(),
    },
    clock,
  );
  const pass = (): void => {
    now += 10;
    for (const g of goals) {
      g.after = g.after.filter((id) => goals.find((x) => x.id === id)?.state !== 'done');
      if (g.state !== 'waiting' || g.after.length > 0) continue;
      const again = g.craft !== null;
      if (!again) stores.ships.set([...stores.ships.get(), { craftId: (g.craft = `tug-${++ships}`), surface: null } as ShipRecord]);
      const end = fate(slotOf(g), new Set(goals.filter((x) => slotOf(x) === slotOf(g) && x.craft !== null).map((x) => x.craft)).size, again);
      Object.assign(g, { state: end.state, reason: end.state === 'failed' ? 'It broke.' : null, task: end.state === 'failed' ? end.task : 1 });
      const isPlaced = end.state === 'done' || end.task > 0;
      if (isPlaced) stores.ships.set([...stores.ships.get(), { craftId: `piece-${slotOf(g)}`, surface: null } as ShipRecord]);
      const down = end.state === 'done' ? now + (end.downAfter ?? 0) : end.ship ? Infinity : now;
      falls.set(g.craft!, down);
    }
    stores.ships.set(stores.ships.get().filter((s) => (falls.get(s.craftId) ?? Infinity) > now));
    if (open) tell();
  };
  return {
    goals,
    scrapped,
    get now() {
      return now;
    },
    async flies(): Promise<string | null> {
      let end: string | null | undefined;
      station({ plan: 'plain-station', site: 'here' })
        .fly({ players: [player], clock, journal: { step: (_n, work) => work(), note: () => undefined }, documents: { live: () => Promise.reject(new Error('unused')), census: () => Promise.reject(new Error('unused')) } })
        .then(() => (end = null), (e: Error) => (end = e.message));
      for (let i = 0; i < 20_000 && end === undefined; i++) {
        pass();
        clock.look();
        await new Promise((r) => setImmediate(r));
      }
      return end === undefined ? 'it never ends' : end;
    },
  };
}

const launched = (goals: readonly GoalRecord[], slot: string): number => goals.filter((g) => slotOf(g) === slot && g.enter !== null).length;

describe('a station by goals', () => {
  it('is five launches when all goes well, each waiting for what it is docked to', async () => {
    const s = serverOf(() => ({ state: 'done' }));
    expect(await s.flies()).toBeNull();
    expect(s.goals.map(slotOf)).toEqual(SLOTS);
    expect(s.scrapped).toEqual([]);
  });

  it('a ship that is lost is launched again, and what waited for it comes after the new one', async () => {
    const s = serverOf((slot, nth) => (slot === 'core' && nth === 1 ? { state: 'failed', task: 0, ship: false } : { state: 'done' }));
    expect(await s.flies()).toBeNull();
    expect(launched(s.goals, 'core')).toBe(2);
    for (const slot of SLOTS) expect(s.goals.filter((g) => slotOf(g) === slot && g.state === 'done')).toHaveLength(1);
    expect(s.goals.every((g) => g.state !== 'waiting')).toBe(true);
  });

  it('a ship that is still up there tries once more with what it carries, and only then another one is sent and it is scrapped', async () => {
    const s = serverOf((slot, nth) => (slot === 'ops' && nth === 1 ? { state: 'failed', task: 0, ship: true } : { state: 'done' }));
    expect(await s.flies()).toBeNull();
    const ops = s.goals.filter((g) => slotOf(g) === 'ops');
    expect(ops.map((g) => [g.enter !== null, g.state])).toEqual([[true, 'failed'], [false, 'failed'], [true, 'done']]);
    expect(s.scrapped).toEqual([ops[0]!.craft]);
  });

  it('a tug that brought its piece and does not come down is scrapped, and the piece stays', async () => {
    const s = serverOf((slot) => (slot === 'hab' ? { state: 'failed', task: 1, ship: true } : { state: 'done' }));
    expect(await s.flies()).toBeNull();
    expect(launched(s.goals, 'hab')).toBe(1);
    expect(s.scrapped).toEqual([s.goals.find((g) => slotOf(g) === 'hab')!.craft]);
  });

  it('is not through while a tug is still on its way down, and one that never gets there is scrapped', async () => {
    const slow = serverOf((slot) => ({ state: 'done', downAfter: slot === 'store' ? 4000 : 0 }));
    expect(await slow.flies()).toBeNull();
    expect(slow.now).toBeGreaterThan(4000);
    expect(slow.scrapped).toEqual([]);
    const never = serverOf((slot) => ({ state: 'done', downAfter: slot === 'ops' ? Infinity : 0 }));
    expect(await never.flies()).toBeNull();
    expect(never.scrapped).toEqual([never.goals.find((g) => slotOf(g) === 'ops')!.craft]);
  });

  it('a piece that cannot be brought is given up after three launches, with the reason', async () => {
    const s = serverOf((slot) => (slot === 'store' ? { state: 'failed', task: 0, ship: false } : { state: 'done' }));
    expect(await s.flies()).toBe('store: 3 launches in vain, the last one because: It broke.');
  });
});
