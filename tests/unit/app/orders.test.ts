/**
 * Goals in the shared universe, as a player gives them. The server keeps them and flies them; the page asks, and shows what it was told.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlanAnswer, Task } from '@/core/contracts/plan';
import { aboard, act, begins, type Browser, callOff, CARD, farAway, heights, kept, LIST, loadsAnew, noTurns, on, opens, ORBIT, PANEL, picks, shuts, takesLong, takesSeconds, world } from './ordersPage';

beforeEach(begins);
afterEach(shuts);

/** Given to Auto, and under way. */
async function flies(b: Browser, km: number): Promise<void> {
  await picks(b, km);
  await b.reads(PANEL, 'Uses');
  await b.taps(on('auto'));
  await b.reads(CARD, /^AUTO .*Coasting/);
}
const goalAt = (km: number): object => ({ goal: { kind: 'orbit', pe: km * 1000, ap: km * 1000 } });

describe('a goal in the shared universe', { timeout: 120_000 }, () => {
  it('is looked at first, with its odds and its steps, and nothing is flown by that', async () => {
    const { b } = await aboard();
    await b.auto();
    expect(b.sees(PANEL)).toContain('Moon');
    expect(b.sees(LIST)).toBe('');
    await b.auto();
    await picks(b, 800);
    await b.reads(PANEL, /About \d+ in \d+ to get there, by estimate\. Riskiest part: .*Raise the orbit \d+ m\/s.*Uses \d+ m\/s of [\d,]+ m\/s, there in/);
    // (Whoever wants to be shown the way flies in practice.)
    expect(b.sees(on('guide'))).toBe('');
    expect(kept()).toEqual([]);
    expect(b.sees(CARD)).toBe('');
  });

  it('is given to the server and watched on the page, is still listed on a page that is loaded anew, and is called off there', async () => {
    const { b, vesselId } = await aboard();
    await picks(b, 800);
    await b.reads(PANEL, 'Raise the orbit');
    await b.taps(on('auto'));
    await b.reads(CARD, /^AUTO Coasting/);
    expect(b.sees(PANEL)).toBe('');
    expect(kept()).toMatchObject([{ state: 'flying', tasks: [{ goal: { kind: 'orbit', pe: 800_000, ap: 800_000 } }] }]);
    const before = b.sees(CARD);
    await b.runs(3);
    // (The time that is left runs down.)
    expect(b.sees(CARD)).not.toBe(before);
    expect(b.desk.goals!.button).toMatchObject({ on: true, label: 'Take over' });

    const again = await loadsAnew(vesselId);
    await again.reads(CARD, /^AUTO Coasting/);
    // (The way it is flown by came with it.)
    expect(again.sees(CARD)).toMatch(/Raise the orbit \d+ m\/s/);
    await again.taps(act('other'));
    expect(again.sees(LIST)).toMatch(/Orbit Earth, 800 km\. Coasting, \d+ min\. Call off/);
    await again.taps(callOff(again));
    expect(again.sees(LIST)).toContain('Sure?');
    expect(kept()).toMatchObject([{ state: 'flying' }]);
    await again.taps(callOff(again));
    expect(await again.runs(5, () => again.sees(LIST) === '')).toBe(true);
    expect(kept()).toEqual([]);
    expect(again.desk.goals!.button).toMatchObject({ on: false, label: 'Auto' });
    expect(again.sees(CARD)).toBe('');
    expect(again.notes).toEqual([]);
  });

  it('may be another ship to dock with: where its port is closed the page says so, and what can be done instead is flown', async () => {
    const { b, other } = await aboard({ ahead: 2000 });
    await b.auto();
    await b.taps(on(`row craft ${other} dock`));
    await b.reads(PANEL, 'Not possible. That port is closed: whoever has that ship must arm it first.');
    await b.taps(on('instead'));
    await b.reads(PANEL, /^Stay beside Heron.*About \d+ in \d+ to get there/);
    await b.taps(on('auto'));
    await b.reads(CARD, /^AUTO .*Take over/);
    expect(kept()).toMatchObject([{ state: 'flying', tasks: [{ goal: { kind: 'meet' } }] }]);
  });

  it('that cannot be reached is refused with what is in the way, and not kept', async () => {
    const { b } = await aboard({ fuel: 0.01 });
    await picks(b, 30_000);
    await b.runs(1);
    expect(b.sees(PANEL)).toMatch(/Not possible\. Needs [\d,]+ kg more propellant\./);
    expect(b.sees(on('auto'))).toBe('');
    expect(b.sees(CARD)).toBe('');
    expect(kept()).toEqual([]);
  });

  it('is not flown when it is called off while its way is still worked out', async () => {
    const { b } = await aboard();
    const goOn = takesLong();
    await picks(b, 300);
    await goOn();
    await b.taps(on('auto'));
    await b.auto();
    // (Another press changes nothing: it is being worked out.)
    expect(b.desk.goals!.button).toMatchObject({ on: false, label: 'Working out the way' });
    await b.taps(on('back'));
    await goOn();
    await b.runs(2);
    expect(kept().filter((r) => r.state === 'flying')).toEqual([]);
    expect(b.desk.goals!.button).toMatchObject({ on: false, label: 'Auto' });
    await b.taps(on('close'));
    expect(b.sees(CARD)).toBe('');

    // A ship that is under way goes on to where it was going.
    await picks(b, 800);
    await goOn();
    await b.taps(on('auto'));
    await goOn();
    await b.reads(CARD, /^AUTO .*Coasting/);
    await b.taps(act('other'));
    await heights(b, 2000);
    await b.taps(ORBIT);
    await goOn();
    await b.taps(on('auto'));
    await b.taps(on('close'));
    await goOn();
    await b.runs(2);
    expect(kept()).toMatchObject([{ state: 'flying', tasks: [{ goal: { ap: 800_000 } }] }]);
    expect(b.sees(CARD)).toMatch(/^AUTO .*Coasting/);
  });

  it('leaves the ship to what it was at when its player thinks better of it, at whatever moment: also when the server had found the way and the page not heard of it', async () => {
    farAway(150);
    const { b } = await aboard();
    takesSeconds(0.4);
    /** Auto is pressed for another orbit, and the plan shut so much later, s. Whether the server had taken it up by then. */
    const thinksBetter = async (after: number, first: () => Promise<void>): Promise<boolean> => {
      await b.runs(1);
      await first();
      await heights(b, 2000);
      await b.taps(ORBIT);
      await b.reads(PANEL, 'Uses');
      await b.taps(on('auto'));
      await b.runs(after);
      expect(b.sees(PANEL)).toContain('Working out the way');
      const taken = kept().some(({ state, tasks: [task] }) => state !== 'waiting' && task!.goal.kind === 'orbit' && task!.goal.ap === 2_000_000);
      await b.taps(on('close'));
      await b.runs(3);
      expect(b.sees(PANEL)).toBe('');
      return taken;
    };
    /** At moments from the press until the answer is nearly there. */
    const everyMoment = async (first: () => Promise<void>, then: () => void): Promise<boolean[]> => {
      const taken: boolean[] = [];
      for (const after of [0, 0.2, 0.42, 0.48]) {
        taken.push(await thinksBetter(after, first));
        then();
      }
      return taken;
    };
    // It had nothing to do.
    expect(await everyMoment(() => b.auto(), () => expect(kept()).toEqual([]))).toContain(true);
    // It is on its way.
    await flies(b, 800);
    const elsewhere = (): Promise<void> => b.taps(act('other'));
    const before = await everyMoment(elsewhere, () => {
      expect(kept()).toMatchObject([{ state: 'flying', tasks: [goalAt(800)] }]);
      expect(b.sees(CARD)).toMatch(/^AUTO .*Coasting/);
    });
    expect([before[0], before.at(-1)]).toEqual([false, true]);
    // Its player has it in hand.
    await b.taps(act('takeOver'));
    await b.reads(CARD, /^YOU /);
    expect(
      await everyMoment(elsewhere, () => {
        expect(kept()).toMatchObject([{ state: 'held', heldBy: 'owner', tasks: [goalAt(800)] }]);
        expect(b.sees(CARD)).toMatch(/^YOU /);
      }),
    ).toContain(true);
    expect(b.notes).toEqual([]);
  });

  it('that waits for its turn waits on when its player has looked elsewhere and thought better of it', async () => {
    const { b } = await aboard();
    const turns = noTurns();
    await picks(b, 800);
    await b.reads(PANEL, 'Uses');
    await b.taps(on('auto'));
    await b.reads(CARD, /^AUTO Waits for its turn\./);
    const goOn = takesLong();
    await b.taps(act('other'));
    await heights(b, 2000);
    await b.taps(ORBIT);
    await goOn();
    await b.taps(on('auto'));
    await b.taps(on('close'));
    await goOn();
    await b.runs(4);
    expect(kept()).toMatchObject([{ state: 'waiting', heldBy: null, tasks: [goalAt(800)] }]);
    turns();
    await b.runs(4);
    await goOn();
    await b.reads(CARD, /^AUTO .*Coasting/);
    expect(kept()).toMatchObject([{ state: 'flying', tasks: [goalAt(800)] }]);
  });

  it('is looked at and given though the line breaks while the way is worked out, and though it breaks before the answer is heard', async () => {
    const { b } = await aboard();
    const goOn = takesLong();
    await picks(b, 800);
    await b.isCutOff(1);
    expect(b.sees(PANEL)).toContain('Working out the way');
    await goOn();
    await b.reads(PANEL, 'Uses');
    await b.taps(on('auto'));
    await b.isCutOff(1);
    expect(b.sees(PANEL)).toContain('Working out the way');
    expect(b.desk.goals!.button).toMatchObject({ label: 'Working out the way' });
    await goOn();
    await b.reads(CARD, /^AUTO .*Coasting/);
    expect(b.sees(PANEL)).toBe('');

    // (The answer goes to a line that is no more.)
    await b.taps(act('other'));
    await heights(b, 2000);
    await b.taps(ORBIT);
    await goOn();
    await b.taps(on('auto'));
    await b.isCutOff(1, goOn);
    await b.reads(CARD, /^AUTO .*Coasting/);
    expect(b.sees(PANEL)).toBe('');
    expect(kept()).toMatchObject([{ state: 'flying', tasks: [goalAt(2000)] }]);
    expect(b.notes).toEqual([]);
  });

  it('is given once though the line breaks before the page has heard that it was taken on', async () => {
    farAway(150);
    const { b } = await aboard();
    takesSeconds(5);
    await picks(b, 800);
    await b.reads(PANEL, 'Uses');
    await b.taps(on('auto'));
    await b.runs(1 / 30);
    // (The server has it, and the word of that is on the line.)
    expect(kept()).toHaveLength(1);
    await b.isCutOff(0.1);
    await b.runs(0.5);
    expect(b.sees(PANEL)).toContain('Working out the way');
    await b.reads(CARD, /^AUTO .*Coasting/);
    expect(b.sees(PANEL)).toBe('');
    expect(b.notes).toEqual([]);
  });

  it('is asked for again after a line that was gone for long, where nobody flies it: what was given is flown, and its card is there', async () => {
    const { b } = await aboard();
    const goOn = takesLong();
    await picks(b, 800);
    await b.isCutOff(125, goOn);
    await b.reads(PANEL, 'The link to the server was lost. Ask again.');
    expect(b.sees(PANEL)).not.toContain('Not possible');
    await b.taps(on('back'));
    await b.taps(ORBIT);
    await goOn();
    await b.taps(on('auto'));
    await b.isCutOff(125, goOn);
    await b.reads(CARD, /^AUTO .*Coasting/);
    expect(b.sees(PANEL)).toBe('');
    expect(kept()).toMatchObject([{ state: 'flying', tasks: [goalAt(800)] }]);
  });

  it('is looked at and given though the server is started again while the way is worked out', async () => {
    const { b } = await aboard();
    takesLong();
    await picks(b, 800);
    await b.runs(1);
    expect(b.sees(PANEL)).toContain('Working out the way');
    await world.server.restart(3);
    await b.reads(PANEL, 'Uses', 30);
    const goOn = takesLong();
    await b.taps(on('auto'));
    await b.runs(1);
    await world.server.restart(3);
    await goOn();
    await b.reads(CARD, /^AUTO .*Coasting/, 30);
    expect(b.sees(PANEL)).toBe('');
    expect(kept()).toMatchObject([{ state: 'flying', tasks: [goalAt(800)] }]);
  });

  it('shows its steps on a page that is loaded anew, however much its player has looked at since', async () => {
    const { b, vesselId } = await aboard();
    await flies(b, 800);
    await b.taps(act('other'));
    for (let km = 900; km < 1900; km += 100) {
      await heights(b, km);
      await b.taps(ORBIT);
      await b.reads(PANEL, 'Uses');
      await b.taps(on('back'));
    }
    const again = await loadsAnew(vesselId);
    await again.reads(CARD, /^AUTO .*Coasting/);
    expect(again.sees(CARD)).toMatch(/Raise the orbit \d+ m\/s/);
  });

  it('that its player has in hand is kept when its card is put away, and while they look for somewhere else', async () => {
    const { b, vesselId } = await aboard();
    await flies(b, 800);
    await b.taps(act('takeOver'));
    await b.reads(CARD, /^YOU /);
    await b.taps(act('other'));
    await b.taps(on('close'));
    expect(b.sees(CARD)).toMatch(/^YOU /);
    await b.taps(act('drop'));
    await b.runs(1);
    expect(b.sees(CARD)).toBe('');
    expect(kept()).toMatchObject([{ state: 'held', tasks: [goalAt(800)] }]);
    await b.auto();
    expect(b.sees(LIST)).toMatch(/Orbit Earth, 800 km\..*Call off/);
    const again = await loadsAnew(vesselId);
    await again.reads(CARD, /^YOU /);
    await again.auto();
    await again.reads(CARD, /^AUTO .*Coasting/);
  });

  it('asked about on a page that is loaded anew gets its own answer, and not that of the page before, which counted the same', async () => {
    const { b, vesselId } = await aboard();
    const craft = b.link.stores.ships.get().find((s) => s.vesselId === vesselId)!.craftId;
    const ask = (page: Browser, kind: 'set' | 'preview', km: number): { answer: PlanAnswer | null } => {
      const got: { answer: PlanAnswer | null } = { answer: null };
      const tasks: Task[] = [{ craft, goal: { kind: 'orbit', body: 'earth', pe: km * 1000, ap: km * 1000, plane: 'any' } }];
      void page.link.orders.goal(kind === 'set' ? { kind, id: null, enter: null, tasks, after: [], coast: 'soon' } : { kind, enter: null, tasks }, (answer) => (got.answer = answer));
      return got;
    };
    const given = ask(b, 'set', 800);
    expect(await b.runs(5, () => given.answer !== null)).toBe(true);
    const before = await loadsAnew(vesselId);
    const first = ask(before, 'preview', 300);
    expect(await before.runs(5, () => first.answer !== null)).toBe(true);
    const again = await loadsAnew(vesselId);
    const goOn = takesLong();
    const second = ask(again, 'preview', 900);
    await again.runs(0.5);
    // (Word of something else comes first.)
    void again.link.orders.goal({ kind: 'hold', id: kept()[0]!.id });
    expect(await again.runs(5, () => again.link.orders.goals.get()[0]!.state === 'held')).toBe(true);
    await again.runs(2);
    expect(second.answer).toBeNull();
    await goOn();
    expect(second.answer).toMatchObject({ ok: true, plan: { goal: { ap: 900_000 } } });
  });

  it('asked about in the first moment of a page is answered', async () => {
    const { b, vesselId } = await aboard();
    const craft = b.link.stores.ships.get().find((s) => s.vesselId === vesselId)!.craftId;
    shuts();
    const again = opens();
    let answer: PlanAnswer | null = null;
    await again.runs(5, () => again.link.session !== null);
    void again.link.orders.goal({ kind: 'preview', enter: null, tasks: [{ craft, goal: { kind: 'hold', seconds: 60 } }] }, (a) => (answer = a));
    expect(await again.runs(5, () => answer !== null)).toBe(true);
  });
});
