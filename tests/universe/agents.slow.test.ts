/**
 * Goals that fly themselves on the server: their owner closes the page, the server is started again, one of them breaks, somebody
 * takes the stick; and what waits for its time or for another goal goes on by itself.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Use } from '@/core/contracts/assembly';
import type { Goal, GoalRecord, Task } from '@/core/contracts/plan';
import type { SettlementDoc } from '@/core/contracts/settlement';
import type { TownPlan } from '@/core/contracts/townPlan';
import type { GoalMessage, GoalsMessage } from '@/core/contracts/wire';
import { editCraft } from '@/universe/access';
import type { Universe } from '@/universe/universe';
import { flatTerrain, loadLibrary } from '../unit/session/fixtures';
import { makeRig, type Rig, type RigOptions, type Seated } from '../unit/server/rig';
import { board, input, levers, scrap } from '../support/words';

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
const NOT_YOURS = 'That ship is not yours to send.';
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

  /** Something to do for a ship that is there, or that is still to come. */
  sends(craft: Task['craft'], goal: Goal, more: Partial<SetAsk> = {}): number {
    return this.ask({ kind: 'set', id: null, enter: null, tasks: [{ craft, goal }], after: [], coast: 'soon', ...more });
  }

  /** Has a ship in orbit that nobody flies: the first goal's, which is done. */
  async orbits(pad = 'lc-1'): Promise<GoalRecord> {
    this.launches(pad);
    await this.plays(1500, () => over(this.kept[0]));
    expect(this.kept[0]).toMatchObject({ state: 'done' });
    return this.kept[0]!;
  }

  private get u(): Universe {
    return (this.rig.core as unknown as { dir: { u: Universe } }).dir.u;
  }

  /** Up-time now, ms. */
  get up(): number {
    return this.u.up;
  }

  /** A new version is there: the server goes when nothing is under way, in ten minutes at the latest. */
  isUpdated(): void {
    this.rig.tell({ t: 'leave', untilUpMs: this.up + 600_000 });
  }

  /** The owner of a ship says who may take it. */
  lends(craft: string, take: 'anyone' | 'owner'): void {
    const { u } = this;
    const access: Record<Use, 'anyone' | 'owner'> = { use: take, take, edit: 'owner' };
    expect(editCraft(u, `acc-${this.who}`, craft, { access })).toEqual({ ok: true });
  }

  /** Whether the server falls asleep within this time, asked every ten seconds. */
  async sleeps(seconds: number): Promise<boolean> {
    for (let t = 0; t < seconds && !this.rig.last('slept'); t += 10) {
      this.rig.tell({ t: 'sleep', aheadMs: 120_000 });
      await this.rig.run(10);
    }
    return this.rig.last('slept') !== undefined;
  }

  /** The seat an `enter` was answered with. */
  seat(reqId: number): Seated['result'] | undefined {
    return this.rig.seat(this.session, reqId)?.result;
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

  /** The last answer to somebody who asked for a way, or the way that was last changed: it is told once. */
  get way(): GoalsMessage['plan'] {
    return this.rig.messages.get(this.session)?.findLast((m): m is GoalsMessage => m.type === 'goals' && m.plan !== null)?.plan ?? null;
  }

  /** The goals as they are written down: what is left of them when the server ends now. */
  get kept(): GoalRecord[] {
    return [...(this.rig.stored.rows.get('goal')?.values() ?? [])].flatMap((row) => (row === null ? [] : [JSON.parse(String(row)) as GoalRecord])).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id, 'en', { numeric: true }));
  }

  async plays(seconds: number, until: () => boolean): Promise<void> {
    for (let t = 0; t < seconds && !until(); t++) await this.rig.run(1);
  }

  async statusOf(craft: string): Promise<string> {
    return (await this.rig.state()).rows.find((r) => r.crafts.some((c) => c.craftId === craft))?.status ?? 'gone';
  }
}

const over = (g: GoalRecord | undefined): boolean => g?.state === 'done' || g?.state === 'failed';

/** Somebody whose station of two pieces is planned and has none yet. */
async function founder(): Promise<{ ann: Player; settlement: string }> {
  const defs = await loadLibrary();
  const slot = { accepts: ['node'], at: null, headingDeg: 0, after: [] };
  const plan: TownPlan = { id: 'pair', name: 'A pair', sites: [], orbit: { body: 'earth', altitude: 300e3, inclinationDeg: 20 }, slots: [{ ...slot, id: 'one', join: [] }, { ...slot, id: 'two', join: [{ slot: 'one', socket: 'b', own: 'b' }] }], spots: [] };
  const ann = await Player.in({ defs: { ...defs, plans: { ...defs.plans, pair: plan } } });
  ann.says({ type: 'manage', cmdId: 900, ask: { kind: 'settlement', settlement: null, op: { op: 'found', plan: 'pair', at: null, name: 'Pair', owner: 'acc-ann' } } });
  await ann.rig.run(1);
  const [settlement] = [...ann.rig.stored.rows.get('settlement')!.keys()];
  return { ann, settlement: settlement! };
}

/** The piece in the nose of a tug, brought to a slot of a plan. */
const toSlot = (settlement: string, slot: string): Goal => ({ kind: 'place', craft: { load: ['nose'] }, slot: { kind: 'slot', settlement, slot }, join: true });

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
    expect(await ann.sleeps(1200)).toBe(true);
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

describe('a goal whose ship is not there', () => {
  const CARRIER: Task['craft'] = { any: 'carry', of: 'town' };

  it('leaves the ship it had and lets the server sleep; it is given up at its end', async () => {
    const ann = await Player.in();
    ann.launches('lc-1', LOW, { tasks: [{ craft: 'mine', goal: LOW }, { craft: CARRIER, goal: { kind: 'hold', seconds: 5 } }] });
    await ann.rig.run(1);
    await ann.closes();
    await ann.plays(1500, () => ann.kept[0]?.task === 1);
    await ann.rig.run(5);
    expect(ann.kept[0]).toMatchObject({ state: 'waiting', dueUpMs: null, reason: 'No vehicle there is free to carry it.' });
    expect(await ann.statusOf(ann.kept[0]!.craft!)).toBe('passive');
    expect(await ann.sleeps(1200)).toBe(true);
    const { upMs, wakes } = ann.rig.last('slept')!;
    expect(wakes?.kind).not.toBe('goalDue');
    const days = 2 * 86_400;
    ann.rig = await ann.rig.restart(days, { upMs: upMs + days * 1000 });
    await ann.opens();
    await ann.rig.run(5);
    expect(ann.told!.goals).toMatchObject([{ state: 'failed', reason: 'It took far longer than planned.' }]);
  }, 300_000);

  it('takes no turn from anybody, however many there are', async () => {
    const ann = await Player.in();
    const bob = await ann.beside('bob', 10);
    for (let i = 0; i < 20; i++) ann.sends(CARRIER, { kind: 'hold', seconds: 5 });
    await ann.rig.run(60);
    expect(ann.told!.goals.filter((g) => g.state === 'waiting')).toHaveLength(20);
    const one = ann.sends(CARRIER, { kind: 'hold', seconds: 5 });
    bob.launches('lc-1');
    await bob.plays(30, () => bob.told?.goals[0]?.state === 'flying');
    expect(ann.answer(one)).toEqual({ ok: false, reason: 'You have 20 goals under way and waiting: call one off first.' });
    expect(bob.told!.goals[0]).toMatchObject({ state: 'flying' });
  }, 300_000);

  it('goes on with the ship another goal has launched, and with what rode in it', async () => {
    const { ann, settlement } = await founder();
    ann.ask({ kind: 'set', id: null, enter: { kind: 'craft', vehicle: 'tug-medium', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'Mule', load: [{ bay: 'nose', vehicle: 'module-node' }] }, tasks: [{ craft: 'mine', goal: { kind: 'hold', seconds: 60 } }, { craft: 'mine', goal: toSlot(settlement, 'one') }], after: [], coast: 'soon' });
    await ann.rig.run(0.2);
    const { id } = ann.told!.goals[0]!;
    const load = { load: ['nose'], of: id };
    const cmds = [ann.sends(`@${id}`, { kind: 'hold', seconds: 5 }, { after: [id] }), ann.sends(`@${id}`, { kind: 'undock', own: { craft: load, part: 'keel' } }, { after: [id] }), ann.sends(load, LOW, { after: [id] })];
    const none = [ann.sends('@goal-none', LOW), ann.sends({ load: ['nose'], of: 'goal-none' }, LOW)];
    await ann.plays(60, () => ann.kept[0]?.craft != null);
    await ann.rig.run(5);
    for (const cmd of cmds) expect(ann.answer(cmd)).toEqual({ ok: true, reason: null });
    for (const cmd of none) expect(ann.answer(cmd)).toEqual({ ok: false, reason: 'It names a goal that is not there.' });
    const [mule, second, third] = ann.kept;
    expect(second).toMatchObject({ state: 'waiting', reason: 'It waits for another goal to be done.' });
    const node = (await ann.rig.state()).rows.flatMap((r) => r.crafts).find((c) => c.craftId !== mule!.craft)!.craftId;
    expect(third!.tasks[0]!.goal).toEqual({ kind: 'undock', own: { craft: node, part: 'keel' } });
    ann.ask({ kind: 'cancel', id: third!.id });
    await ann.plays(4000, () => over(ann.kept[1]) && over(ann.kept[2]));
    // (A room has nobody's hands in it.)
    expect(ann.kept).toMatchObject([{ state: 'done' }, { state: 'done', craft: mule!.craft }, { state: 'failed', reason: 'Nobody can fly it: it has no controls.' }]);
  }, 300_000);
});

describe('goals for a ship in orbit', () => {
  it('follow one another, and a new wish does not wait for what the old one waited for', async () => {
    const ann = await Player.in();
    const STAY: Goal = { kind: 'hold', seconds: 20 };
    ann.launches('lc-1');
    await ann.plays(120, () => ann.kept[0]?.leg?.kind === 'ascend');
    const { id, craft } = ann.kept[0]!;
    const next = ann.sends(craft!, STAY, { after: [id] });
    await ann.rig.run(1);
    expect(ann.answer(next)).toEqual({ ok: true, reason: null });
    await ann.plays(1500, () => over(ann.kept[1]));
    expect(ann.kept).toMatchObject([{ state: 'done' }, { state: 'done', craft }]);

    ann.launches('lc-3');
    await ann.plays(120, () => ann.kept[2]?.leg?.kind === 'ascend');
    ann.sends(craft!, STAY, { after: [ann.kept[2]!.id] });
    await ann.rig.run(5);
    expect(ann.kept[3]).toMatchObject({ state: 'waiting', reason: 'It waits for another goal to be done.' });
    ann.sends(craft!, STAY);
    await ann.plays(60, () => over(ann.kept[3]));
    expect(ann.kept.slice(2)).toMatchObject([{ state: 'flying' }, { state: 'done', craft, after: [] }]);
  }, 300_000);

  it('end when the ship is lent no more, and none begins on it', async () => {
    const ann = await Player.in();
    const bob = await ann.beside('bob', 10);
    const { craft } = await ann.orbits();
    const HIGH: Goal = { kind: 'orbit', body: 'earth', pe: 800e3, ap: 820e3, plane: 'any' };
    const his = (): GoalRecord | undefined => bob.told?.goals[0];
    ann.lends(craft!, 'anyone');
    bob.sends(craft!, HIGH);
    await bob.plays(30, () => his()?.state === 'flying');
    bob.ask({ kind: 'hold', id: his()!.id });
    await bob.rig.run(2);
    ann.lends(craft!, 'owner');
    bob.ask({ kind: 'resume', id: his()!.id });
    await bob.rig.run(10);
    expect(his()).toMatchObject({ state: 'held', reason: NOT_YOURS });

    ann.lends(craft!, 'anyone');
    bob.ask({ kind: 'resume', id: his()!.id });
    await bob.plays(30, () => his()!.state === 'flying');
    await bob.rig.run(5);
    expect(his()!.state).toBe('flying');
    ann.lends(craft!, 'owner');
    await bob.plays(620, () => over(his()));
    expect(his()).toMatchObject({ state: 'failed', reason: NOT_YOURS });
    ann.sends(craft!, HIGH);
    await ann.plays(30, () => ann.kept.at(-1)!.state === 'flying');
    expect(ann.kept.at(-1)).toMatchObject({ owner: 'acc-ann', state: 'flying', craft });
  }, 300_000);

  it('skip no time over the head of a guest who does not answer: they wait it out, and say so', async () => {
    const ann = await Player.in();
    const { craft } = await ann.orbits();
    const bob = await ann.beside('bob', 10);
    ann.lends(craft!, 'anyone');
    bob.says(board(7, craft!));
    await bob.rig.run(1);
    expect(bob.seat(7)).toMatchObject({ ok: true });
    ann.sends(craft!, { kind: 'orbit', body: 'earth', pe: 800e3, ap: 820e3, plane: 'any' });
    const his = (): GoalRecord => ann.told!.goals.at(-1)!;
    await ann.plays(4000, () => his().reason !== null);
    expect(his()).toMatchObject({ state: 'flying', reason: 'Nobody aboard agreed to skip ahead: time goes on at 1x.' });
    await ann.plays(8000, () => over(his()));
    expect(his()).toMatchObject({ state: 'done' });
  }, 300_000);

  it('that cannot be reached are answered and not kept, and of those that failed only the last stay', async () => {
    const ann = await Player.in();
    const { id, craft } = await ann.orbits();
    for (let i = 0; i < 5; i++) ann.sends(craft!, { ...LOW, pe: 50e3, ap: 60e3 } as Goal);
    await ann.rig.run(2);
    expect(ann.way).toMatchObject({ goal: null, answer: { ok: false } });
    expect(ann.told!.goals.map((g) => g.id)).toEqual([id]);
    expect(ann.kept.map((g) => g.id)).toEqual([id]);

    ann.says(scrap(900, craft!));
    await ann.rig.run(2);
    expect(await ann.statusOf(craft!)).toBe('gone');
    for (let i = 0; i < 30; i++) {
      ann.sends(`@${id}`, LOW);
      await ann.rig.run(1);
    }
    const last = ann.told!.goals.at(-1)!;
    expect(last).toMatchObject({ state: 'failed', reason: 'The ship is lost.' });
    expect(ann.told!.goals).toHaveLength(20);
    expect(ann.kept.map((g) => g.id)).toEqual(ann.told!.goals.map((g) => g.id));
  }, 300_000);
});

describe('goals that build a station', () => {
  it('bring the first piece to its orbit, and launch the next one when the ground is under it', async () => {
    const { ann, settlement } = await founder();
    const brings = (pad: string, slot: string): number =>
      ann.ask({ kind: 'set', id: null, enter: { kind: 'craft', vehicle: 'tug-medium', site: 'ka-lae', pad, slot: { kind: 'live' }, name: `Brings ${slot}`, load: [{ bay: 'nose', vehicle: 'module-node' }] }, tasks: [{ craft: 'mine', goal: toSlot(settlement, slot) }], after: [], coast: 'soon' });
    const filled = (): Record<string, string> => (JSON.parse(String(ann.rig.stored.rows.get('settlement')!.get(settlement))) as SettlementDoc).filled ?? {};
    brings('lc-1', 'one');
    await ann.closes();
    await ann.plays(4000, () => over(ann.kept[0]));
    expect(ann.kept[0]).toMatchObject({ state: 'done', reason: null, failures: 0 });
    expect(Object.keys(filled())).toEqual(['one']);
    await ann.opens();
    // (A port takes a ship once its owner has opened it: from the tug, for the piece itself has no controls.)
    ann.says(board(7, ann.kept[0]!.craft!));
    await ann.rig.run(1);
    const seat = ann.seat(7);
    if (!seat?.ok) throw new Error(seat?.reason);
    const action = (await loadLibrary()).controls!['rocket']!.actions.findIndex((x) => x.id === 'armPort');
    ann.says({ type: 'act', cmdId: 901, tick: (await ann.rig.liveTick()) + 12, station: seat.station, action, arg: { kind: 'partNumber', key: { craft: filled()['one']!, part: 'b' }, value: 1 } });
    await ann.rig.run(1);
    expect(ann.answer(901)).toMatchObject({ ok: true });
    // (The pad is under the orbit still, so soon after the first launch: 40 minutes later it is not.)
    await ann.rig.run(2400);
    brings('lc-1', 'two');
    await ann.closes();
    await ann.plays(5, () => ann.kept[1]?.dueUpMs != null);
    // (No rocket stands on a pad until the ground has turned under the station, whatever becomes of the server meanwhile.)
    expect(ann.kept[1]).toMatchObject({ state: 'waiting', craft: null, reason: 'Waits for its time.' });
    await ann.restarts();
    await ann.plays(20_000, () => over(ann.kept[1]) || ann.kept[1]?.leg?.say === 'Matching speeds');
    expect(ann.kept[1]).toMatchObject({ state: 'flying', failures: 0 });
    expect(Object.keys(filled())).toEqual(['one']);
  }, 900_000);
});

describe('a goal that is to be launched', () => {
  it('waits for its turn while five of its owner are under way', async () => {
    const ann = await Player.in();
    for (let i = 0; i < 6; i++) ann.ask({ kind: 'set', id: null, enter: { kind: 'craft', vehicle: VEHICLE, site: 'ka-lae', pad: null, slot: { kind: 'live' }, name: `Ship ${i}` }, tasks: [{ craft: 'mine', goal: { kind: 'hold', seconds: 200 } }], after: [], coast: 'soon' });
    await ann.rig.run(20);
    const waits = (): GoalRecord[] => ann.told!.goals.filter((g) => g.reason === 'Waits for its turn.');
    expect(waits()).toHaveLength(1);
    expect(ann.told!.goals.at(-1)).toMatchObject({ id: waits()[0]!.id, craft: null });
    ann.ask({ kind: 'cancel', id: ann.told!.goals[0]!.id });
    await ann.rig.run(5);
    expect(waits()).toEqual([]);
  }, 300_000);

  it('and lets the server sleep when those five only wait for their time', async () => {
    const ann = await Player.in();
    for (let i = 0; i < 6; i++) ann.ask({ kind: 'set', id: null, enter: { kind: 'craft', vehicle: VEHICLE, site: 'ka-lae', pad: null, slot: { kind: 'live' }, name: `Ship ${i}` }, tasks: [{ craft: 'mine', goal: { kind: 'orbit', body: 'earth', pe: 800e3, ap: 820e3, plane: 'any' } }], after: [], coast: 'live' });
    await ann.rig.run(1);
    await ann.closes();
    await ann.plays(1800, () => ann.kept.filter((g) => g.dueUpMs !== null).length === 5);
    expect(ann.kept.map((g) => g.reason).sort()).toEqual([...Array.from({ length: 5 }, () => 'Waits for its time.'), 'Waits for its turn.']);
    expect(await ann.sleeps(1200)).toBe(true);
    expect(ann.rig.last('slept')!.wakes?.kind).toBe('goalDue');
  }, 600_000);

  it('fails with a sentence when the ground there does not come', async () => {
    const defs = await loadLibrary();
    const never = new Promise<never>(() => undefined);
    const ann = await Player.in({ terrain: { ...flatTerrain(defs, { earth: -100, moon: 0 }), loadDisc: () => never, ensureLoaded: () => never } });
    ann.launches('lc-1');
    await ann.rig.run(60);
    expect(ann.told!.goals).toMatchObject([{ state: 'waiting' }]);
    await ann.rig.run(40);
    expect(ann.told!.goals).toMatchObject([{ state: 'failed', craft: null, reason: 'The ground there could not be loaded in time.' }]);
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
        if (ann.answer(cmd)!.ok) return ann.way;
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

describe('goals of a server that is about to be updated', () => {
  const UPDATE = 'The server is about to be updated: it goes on after that.';

  it('a burn that falls due on a coast is flown, though the server stays for it', async () => {
    const ann = await Player.in();
    ann.launches('lc-1', { kind: 'orbit', body: 'earth', pe: 800e3, ap: 820e3, plane: 'any' }, { coast: 'live' });
    await ann.rig.run(1);
    await ann.closes();
    await ann.plays(1500, () => ann.kept[0]?.dueUpMs != null);
    await ann.rig.run((ann.kept[0]!.dueUpMs! - ann.up) / 1000 - 30);
    expect(ann.kept[0]).toMatchObject({ state: 'waiting', reason: 'Waits for its time.' });
    ann.isUpdated();
    await ann.plays(550, () => over(ann.kept[0]));
    expect(ann.kept[0]).toMatchObject({ state: 'done', reason: null });
    await ann.rig.run(5);
    expect(ann.rig.last('underWay')!.vessels).toEqual([]);
  }, 600_000);

  it('what stands on its pad and what is not launched yet is left to the next server, which goes on with both', async () => {
    const ann = await Player.in();
    ann.launches('lc-1', LOW, { tasks: [{ craft: 'mine', goal: { kind: 'hold', seconds: 20 } }, { craft: 'mine', goal: LOW }] });
    await ann.plays(60, () => ann.told?.goals[0]?.state === 'flying');
    ann.isUpdated();
    ann.launches('lc-3');
    await ann.rig.run(60);
    expect(ann.told!.goals).toMatchObject([{ state: 'flying', reason: UPDATE }, { state: 'waiting', craft: null, reason: UPDATE }]);
    expect(ann.rig.last('underWay')!.vessels).toEqual([]);
    const { craft } = ann.told!.goals[0]!;
    await ann.closes();
    await ann.restarts();
    await ann.opens();
    expect(ann.told!.goals.map((g) => g.reason)).not.toContain(UPDATE);
    await ann.plays(120, () => ann.told!.goals.every((g) => g.leg?.kind === 'ascend'));
    expect(ann.told!.goals).toMatchObject([{ state: 'flying', craft }, { state: 'flying' }]);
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
    const seat = ann.seat(7);
    if (!seat?.ok) throw new Error(seat?.reason);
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

  it('gives the stick back while the server waits for the ship to be done: the goal flies it on at once', async () => {
    const { ann, hold, goal } = await aboard();
    await hold(1, 0);
    await hold(1, 255);
    expect(goal().state).toBe('held');
    ann.isUpdated();
    await ann.rig.run(0.5);
    ann.ask({ kind: 'resume', id: goal().id });
    await ann.rig.run(1);
    expect(goal()).toMatchObject({ state: 'flying', heldBy: null, reason: null });
    await ann.plays(590, () => over(goal()));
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
