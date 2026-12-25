/**
 * Goals that fly themselves on the server: their owner closes the page, the server is started again, one of them breaks, somebody
 * takes the stick; and what waits for its time or for another goal goes on by itself.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Goal, GoalRecord } from '@/core/contracts/plan';
import type { GoalMessage, GoalsMessage } from '@/core/contracts/wire';
import { flatTerrain, loadLibrary } from '../unit/session/fixtures';
import { makeRig, type Rig, type RigOptions } from '../unit/server/rig';
import { board, input, levers } from '../support/words';

/** The craft whose climb breaks at every look at it, while a test wants one. */
const planted = vi.hoisted(() => ({ craft: null as string | null }));
vi.mock('@/plan/legs/ascend', async (original) => {
  const real = await original<typeof import('@/plan/legs/ascend')>();
  const { ascend } = real;
  const fly: typeof ascend.fly = (leg) => {
    const law = ascend.fly(leg);
    return {
      step: (view, out) => {
        if (view.state.craft === planted.craft) throw new Error('the leg is broken');
        return law.step(view, out);
      },
    };
  };
  return { ...real, ascend: { ...ascend, fly } };
});
afterEach(() => void (planted.craft = null));

const VEHICLE = 'solstice-kestrel';
const LOW: Goal = { kind: 'orbit', body: 'earth', pe: 195e3, ap: 215e3, plane: 'any' };
type SetAsk = Extract<GoalMessage['ask'], { kind: 'set' }>;

/** One player, their page and the server behind it. */
class Player {
  private cmd = 0;
  private session = 0;

  private constructor(
    public rig: Rig,
    readonly who: string,
  ) {}

  static async in(o: RigOptions = {}, who = 'ann'): Promise<Player> {
    const defs = await loadLibrary();
    const p = new Player(await makeRig(null, { rules: 'default', terrain: flatTerrain(defs, { earth: -100, moon: 0 }), ...o }), who);
    await p.opens();
    return p;
  }

  /** Another page on the same server. */
  async beside(who: string, session: number): Promise<Player> {
    const p = new Player(this.rig, who);
    p.session = session;
    await p.opens();
    return p;
  }

  async opens(): Promise<void> {
    this.session++;
    this.rig.tell({ t: 'open', session: this.session, accountId: `acc-${this.who}`, callsign: this.who.toUpperCase(), token: `tok-${this.who}-${this.session}`, resume: false });
    await this.rig.run(0.5);
  }

  async closes(): Promise<void> {
    this.rig.tell({ t: 'lost', session: this.session, over: false });
    await this.rig.run(0.1);
  }

  /** The server ends as it is and is started again from what it had written. */
  async restarts(outageS = 5): Promise<void> {
    this.rig = await this.rig.restart(outageS);
  }

  ask(ask: GoalMessage['ask']): number {
    this.rig.client(this.session, { type: 'goal', cmdId: ++this.cmd, ask });
    return this.cmd;
  }

  says(...m: Parameters<Rig['client']> extends [number, ...infer M] ? M : never): void {
    this.rig.client(this.session, ...m);
  }

  /** A launch from a pad with something to do up there. */
  launches(pad: string, goal: Goal = LOW, more: Partial<SetAsk> = {}): number {
    return this.ask({ kind: 'set', id: null, enter: { kind: 'craft', vehicle: VEHICLE, site: 'ka-lae', pad, slot: { kind: 'live' }, name: `On ${pad}` }, tasks: [{ craft: 'mine', goal }], after: [], coast: 'soon', ...more });
  }

  /** What was answered to a request. */
  answer(cmdId: number): { ok: boolean; reason: string | null } | undefined {
    const said = this.rig.said.find((m) => m.t === 'cmd' && m.session === this.session && m.cmdId === cmdId) as { ok: boolean; reason: string | null } | undefined;
    return said && { ok: said.ok, reason: said.reason };
  }

  /** What the page shows. */
  get told(): GoalsMessage | undefined {
    return this.rig.messages.get(this.session)?.filter((m): m is GoalsMessage => m.type === 'goals').at(-1);
  }

  /** The goals as they are written down: what is left of them when the server ends now. */
  get kept(): GoalRecord[] {
    return [...(this.rig.stored.rows.get('goal')?.values() ?? [])].flatMap((row) => (row === null ? [] : [JSON.parse(String(row)) as GoalRecord])).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  }

  async plays(seconds: number, until: () => boolean): Promise<void> {
    for (let t = 0; t < seconds && !until(); t++) await this.rig.run(1);
  }

  async statusOf(craft: string): Promise<string> {
    return (await this.rig.state()).rows.find((r) => r.crafts.some((c) => c.craftId === craft))?.status ?? 'gone';
  }
}

const over = (g: GoalRecord | undefined): boolean => g?.state === 'done' || g?.state === 'failed';

describe('a goal whose owner has closed the page', () => {
  it('is launched and flown to its orbit, and its owner finds it done', async () => {
    const ann = await Player.in();
    const cmd = ann.launches('lc-1');
    await ann.rig.run(1);
    expect(ann.answer(cmd)).toEqual({ ok: true, reason: null });
    await ann.closes();
    await ann.plays(1500, () => over(ann.kept[0]));
    expect(ann.kept[0]).toMatchObject({ state: 'done', reason: null, failures: 0 });
    const { craft } = ann.kept[0]!;
    expect(await ann.statusOf(craft!)).toBe('passive');
    await ann.opens();
    expect(ann.told!.goals).toMatchObject([{ craft, state: 'done' }]);
  }, 300_000);

  it('is not lost by eight ends of the server, whatever it was at', async () => {
    const ann = await Player.in();
    ann.launches('lc-1');
    ann.launches('lc-3', { kind: 'orbit', body: 'earth', pe: 300e3, ap: 320e3, plane: 'any' });
    await ann.rig.run(1);
    await ann.closes();
    const ids = ann.kept.map((g) => g.id);
    expect(ids).toHaveLength(2);
    // (On the pad, in the climb, between two stages, in a coast, in a burn.)
    for (const seconds of [2, 30, 60, 60, 60, 120, 100, 200]) {
      await ann.rig.run(seconds);
      await ann.restarts();
      expect(ann.kept.map((g) => g.id)).toEqual(ids);
    }
    await ann.plays(3000, () => ann.kept.every(over));
    expect(ann.kept.map((g) => [g.id, g.state, g.reason])).toEqual(ids.map((id) => [id, 'done', null]));
    expect(new Set(ann.kept.map((g) => g.craft)).size).toBe(2);
  }, 600_000);

  it('waits for its time on rails while the server sleeps, and gets it up a minute before', async () => {
    const ann = await Player.in();
    ann.launches('lc-1', { kind: 'orbit', body: 'earth', pe: 800e3, ap: 820e3, plane: 'any' }, { coast: 'live' });
    await ann.rig.run(1);
    await ann.closes();
    await ann.plays(1500, () => ann.kept[0]?.dueUpMs != null);
    const { dueUpMs, craft } = ann.kept[0]!;
    expect(ann.kept[0]).toMatchObject({ state: 'waiting' });
    expect(await ann.statusOf(craft!)).toBe('passive');
    // (Not before the stages it dropped have come down.)
    for (let t = 0; t < 1200 && !ann.rig.last('slept'); t += 10) {
      ann.rig.tell({ t: 'sleep', aheadMs: 120_000 });
      await ann.rig.run(10);
    }
    const slept = ann.rig.last('slept')!;
    expect(slept.wakes).toEqual({ upMs: dueUpMs, kind: 'goalDue' });
    const s = (dueUpMs! - slept.upMs) / 1000 - 60;
    expect(s).toBeGreaterThan(300);
    ann.rig = await ann.rig.restart(s, { upMs: slept.upMs + s * 1000 });
    await ann.plays(3000, () => over(ann.kept[0]));
    expect(ann.kept[0]).toMatchObject({ state: 'done', reason: null, failures: 0 });
  }, 600_000);
});

describe('several goals', () => {
  it('one that breaks ends alone: the other flies on, and so does everybody else', async () => {
    const ann = await Player.in();
    const bob = await ann.beside('bob', 10);
    ann.launches('lc-1');
    ann.launches('lc-3');
    await ann.plays(120, () => ann.kept.length === 2 && ann.kept.every((g) => g.leg?.kind === 'ascend'));
    planted.craft = ann.kept[0]!.craft;
    await ann.plays(1500, () => ann.kept.every(over));
    expect(ann.kept.map((g) => g.state)).toEqual(['failed', 'done']);
    expect(ann.kept[0]!.reason).toMatch(/\.$/);
    expect(ann.told!.goals.map((g) => g.state)).toEqual(['failed', 'done']);
    expect(bob.told).toBeUndefined();
    bob.launches('lc-9');
    await bob.plays(30, () => bob.told?.goals[0]?.state === 'flying');
    expect(bob.told!.goals).toHaveLength(1);
  }, 300_000);

  it('one that is to come after another is launched when that is done', async () => {
    const ann = await Player.in();
    ann.launches('lc-1');
    await ann.rig.run(1);
    ann.launches('lc-3', LOW, { after: [ann.kept[0]!.id] });
    await ann.plays(60, () => ann.kept[0]!.leg?.kind === 'ascend');
    expect(ann.kept[1]).toMatchObject({ state: 'waiting', craft: null, reason: 'It waits for another goal to be done.' });
    await ann.plays(1500, () => ann.kept[1]!.craft !== null);
    expect(ann.kept[0]!.state).toBe('done');
    await ann.plays(60, () => ann.kept[1]!.state === 'flying');
    expect(ann.kept[1]!.after).toEqual([]);
  }, 300_000);
});

describe('a goal on its pad', () => {
  it('is looked at first, held and taken up again without losing its ship, sent elsewhere, and called off', async () => {
    const ann = await Player.in();
    const enter = { kind: 'craft', vehicle: VEHICLE, site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'Early Bird' } as const;
    const look = async (goal: Goal): Promise<GoalsMessage['plan']> => {
      // (The ground of a place nobody has been to is fetched at the first look.)
      for (let i = 0; i < 20; i++) {
        const cmd = ann.ask({ kind: 'preview', enter, tasks: [{ craft: 'mine', goal }] });
        await ann.rig.run(1);
        if (ann.answer(cmd)!.ok) return ann.told!.plan;
      }
      return null;
    };
    expect(await look(LOW)).toMatchObject({ goal: null, answer: { ok: true } });
    expect(await look({ ...LOW, pe: 50e3, ap: 60e3 } as Goal)).toMatchObject({ goal: null, answer: { ok: false } });
    expect(ann.told!.goals).toEqual([]);

    ann.ask({ kind: 'set', id: null, enter, tasks: [{ craft: 'mine', goal: { kind: 'hold', seconds: 600 } }, { craft: 'mine', goal: LOW }], after: [], coast: 'soon' });
    await ann.plays(60, () => ann.told!.goals[0]?.state === 'flying');
    const { id, craft } = ann.told!.goals[0]!;
    ann.ask({ kind: 'hold', id });
    await ann.rig.run(20);
    expect(ann.told!.goals[0]).toMatchObject({ state: 'held', heldBy: 'owner' });
    expect(await ann.statusOf(craft!)).not.toBe('gone');
    ann.ask({ kind: 'resume', id });
    await ann.rig.run(5);
    expect(ann.told!.goals[0]).toMatchObject({ state: 'flying', craft });

    // Another wish for the same ship is the same goal's.
    ann.ask({ kind: 'set', id, enter: null, tasks: [{ craft: craft!, goal: LOW }], after: [], coast: 'soon' });
    await ann.plays(60, () => ann.told!.goals[0]?.leg?.kind === 'ascend');
    expect(ann.told!.goals).toMatchObject([{ id, craft, tasks: [{ goal: LOW }] }]);
    ann.ask({ kind: 'cancel', id });
    await ann.rig.run(2);
    expect(ann.told!.goals).toEqual([]);
    expect(ann.kept).toEqual([]);
    const cmd = ann.ask({ kind: 'resume', id });
    await ann.rig.run(1);
    expect(ann.answer(cmd)).toEqual({ ok: false, reason: 'There is no such goal.' });
  }, 300_000);

  it('of somebody else can be neither held nor given a new one', async () => {
    const ann = await Player.in();
    const bob = await ann.beside('bob', 10);
    ann.launches('lc-1');
    await ann.plays(60, () => ann.told?.goals[0]?.state === 'flying');
    const { id, craft } = ann.told!.goals[0]!;
    const asked = [bob.ask({ kind: 'hold', id }), bob.ask({ kind: 'cancel', id }), bob.ask({ kind: 'set', id: null, enter: null, tasks: [{ craft: craft!, goal: LOW }], after: [], coast: 'soon' })];
    await bob.rig.run(1);
    for (const cmd of asked) expect(bob.answer(cmd)!.ok).toBe(false);
    expect(ann.told!.goals[0]).toMatchObject({ id, state: 'flying' });
  }, 300_000);
});

describe('an owner aboard the ship of a goal', () => {
  /** In the seat of a ship that climbs, with the levers where the page finds them. */
  async function aboard(): Promise<{ ann: Player; hold: (seconds: number, throttle: number) => Promise<void>; goal: () => GoalRecord }> {
    const ann = await Player.in();
    ann.launches('lc-1');
    await ann.plays(120, () => ann.kept[0]?.leg?.kind === 'ascend');
    await ann.rig.run(40);
    const goal = (): GoalRecord => ann.told!.goals[0]!;
    ann.says(board(7, goal().craft!));
    await ann.rig.run(1);
    const seat = ann.rig.seat(1, 7)!.result;
    if (!seat.ok) throw new Error(seat.reason);
    let seq = 0;
    const hold = async (seconds: number, throttle: number): Promise<void> => {
      for (let t = 0; t < seconds; t += 0.1) {
        ann.says(input(levers(++seq, (await ann.rig.liveTick()) + 8, throttle, 0, 0, seat.station)));
        await ann.rig.run(0.1);
      }
    };
    return { ann, hold, goal };
  }

  it('rides along, takes the stick, and gives it back: the goal goes on from where the ship is then', async () => {
    const { ann, hold, goal } = await aboard();
    await hold(5, 0);
    expect(goal().state).toBe('flying');
    await hold(1, 255);
    expect(goal()).toMatchObject({ state: 'held', heldBy: 'hand', reason: 'You have the ship. Auto takes it back from here.' });
    await hold(5, 255);
    expect(goal().state).toBe('held');
    const cmd = ann.ask({ kind: 'resume', id: goal().id });
    await ann.rig.run(1);
    expect(ann.answer(cmd)).toEqual({ ok: true, reason: null });
    expect(goal()).toMatchObject({ state: 'flying', heldBy: null });
    await ann.plays(1500, () => over(goal()));
    expect(goal()).toMatchObject({ state: 'done', reason: null });
  }, 300_000);

  it('who took the stick and then closes the page leaves the ship to its goal; one put on hold stays so', async () => {
    const { ann, hold, goal } = await aboard();
    await hold(1, 0);
    await hold(1, 255);
    expect(goal().state).toBe('held');
    await ann.closes();
    await ann.plays(120, () => ann.kept[0]!.state !== 'held');
    expect(ann.kept[0]!.state).not.toBe('held');
    await ann.plays(1500, () => over(ann.kept[0]));
    expect(ann.kept[0]!.state).toBe('done');
    await ann.opens();
    ann.launches('lc-3');
    await ann.plays(120, () => ann.kept[1]?.leg?.kind === 'ascend');
    ann.ask({ kind: 'hold', id: ann.kept[1]!.id });
    await ann.closes();
    await ann.rig.run(90);
    expect(ann.kept[1]).toMatchObject({ heldBy: 'owner', state: 'held' });
  }, 300_000);
});
