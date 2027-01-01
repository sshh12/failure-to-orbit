/** Auto in practice: the ship a player sits in is flown to a goal, taken over by hand, and given back. */
import { beforeAll, describe, expect, it } from 'vitest';
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Goal, PlanAnswer } from '@/core/contracts/plan';
import { fakePlanWorld } from '@/core/fakes/planWorld';
import { Flyer, type FlyerWish, seen, stateOf } from '@/plan/flyer';
import { LADDERS } from '@/plan/ladder';
import { UNDOCK } from '@/plan/ladder/stay';
import { LEGS } from '@/plan/legs';
import { plan, planner } from '@/plan/plan';
import { capabilitiesOf } from '@/plan/state';
import { controlProfiles } from '@/sim/control/stations';
import type { Vessel } from '@/sim/vessel';
import { arm, meet, middle } from '../docking/dockScenes';
import { craft, FERRY } from '../docking/scenes';
import { loadLibrary } from '../session/fixtures';
import { LOW, Player } from './player';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

describe('auto in practice', () => {
  it('says who turns when a hand takes the stick, lets go when the hand does, and plans again when it is asked again', async () => {
    const p = await Player.onPad(defs);
    expect(p.auto(LOW)).toEqual({ ok: true });
    await p.plays(30);
    expect(p.goal).toMatchObject({ state: 'flying', leg: { say: 'Climbing to orbit' } });
    expect(p.session.active!.surface).toBe('none');

    p.hands = { ...NEUTRAL_CONTROLS, yaw: 0.6 };
    await p.plays(1.5);
    expect(p.goal.leg!.say).toBe('You turn, I hold the thrust.');
    expect(p.session.active!.appliedControls.yaw).toBeCloseTo(0.6, 2);
    expect(p.session.active!.throttle).toBe(1);

    p.hands = NEUTRAL_CONTROLS;
    await p.plays(3);
    expect(p.goal.state).toBe('flying');
    expect(p.goal.leg!.say).toMatch(/^Press Auto, or I let go in [345] s\.$/);
    await p.plays(8);
    expect(p.goal).toMatchObject({ state: 'held', heldBy: 'hand', reason: 'You have the ship. Auto takes it back from here.' });
    // It is theirs as it flew: the engines burn on.
    expect(p.session.active!.throttle).toBe(1);

    expect(p.goals.ask({ kind: 'resume', id: p.goal.id })).toEqual({ ok: true });
    expect(p.goal.state).toBe('flying');
    expect(p.goal.reason).toMatch(/^New plan: .*(more|less)\.$/);
    await p.plays(5);
    expect(p.goal).toMatchObject({ state: 'flying', leg: { say: 'Climbing to orbit' } });
    p.session.dispose();
  });

  it.each([
    ['moves the throttle', (p: Player) => void (p.hands = { ...NEUTRAL_CONTROLS, throttle: 0.4 })],
    ['presses the stage button', (p: Player) => void p.session.commands.stage()],
  ])('gives the whole ship to whoever %s in a climb', async (_, does) => {
    const p = await Player.onPad(defs);
    p.auto(LOW);
    await p.plays(8);
    does(p);
    await p.plays(0.5);
    expect(p.goal).toMatchObject({ state: 'held', heldBy: 'hand' });
    p.hands = { ...NEUTRAL_CONTROLS, throttle: 0.2 };
    await p.plays(0.5);
    expect(p.session.active!.throttle).toBeCloseTo(0.2, 2);
    p.session.dispose();
  });

  it('gives the ship to whoever aborts, and lights nothing behind their back', async () => {
    // (Its abort shuts the engines down and leaves the rest as it is.)
    const p = await Player.onPad(defs, 'azimuth-pathfinder');
    p.auto(LOW);
    await p.plays(20);
    const { nextStage } = p.session.active!.crafts[0]!;
    expect(p.session.commands.abort()).toEqual({ ok: true });
    await p.plays(0.1);
    expect(p.goal).toMatchObject({ state: 'held', heldBy: 'hand', reason: 'You have the ship. Auto takes it back from here.' });
    await p.plays(8);
    expect(p.session.active!.thrust).toBe(0);
    expect(p.session.active!.crafts[0]!.nextStage).toBe(nextStage);
    p.session.dispose();
  });

  it('keeps the ship when its escape tower fires by itself, and gives it to whoever aborts after that', async () => {
    const p = await Player.onPad(defs, 'solstice-kestrel');
    p.auto(LOW);
    await p.plays(12);
    p.loses('lv-interstage');
    await p.plays(1);
    expect(p.session.active!.parts.some((part) => part.modules.some((m) => m.type === 'les' && m.fired))).toBe(true);
    expect(p.goal).toMatchObject({ state: 'flying', reason: null });
    expect(p.session.commands.abort()).toEqual({ ok: true });
    await p.plays(0.1);
    expect(p.goal).toMatchObject({ state: 'held', heldBy: 'hand' });
    p.session.dispose();
  });

  it('flies on when another goal is refused, and until there is a way to one that is not', async () => {
    let answer: (() => void) | null = null;
    const p = await Player.onPad(defs, FERRY, (...ask) => {
      const known = plan(...ask);
      const { goal } = ask[3] === LOW ? { goal: null } : { goal: ask[3] };
      return goal === null ? known : new Promise<PlanAnswer>((give) => void (answer = () => give(known)));
    });
    const climbs = { state: 'flying', leg: { say: 'Climbing to orbit' } };
    p.auto(LOW);
    await p.plays(20);
    const { id } = p.goal;

    p.auto({ kind: 'orbit', body: 'moon', pe: 10, ap: 10, plane: 'any' }, 'soon', 7);
    answer!();
    await p.plays(2);
    expect(p.goals.plan).toMatchObject({ goal: null, cmdId: 7, answer: { ok: false, reason: expect.stringMatching(/^[A-Z].*\.$/) } });
    expect(p.goal).toMatchObject({ id, ...climbs });

    p.auto({ kind: 'orbit', body: 'earth', pe: 280e3, ap: 300e3, plane: 'any' }, 'soon', 8);
    await p.plays(2);
    expect(p.goal).toMatchObject({ id, ...climbs });
    answer!();
    await p.plays(2);
    expect(p.goal).toMatchObject(climbs);
    expect(p.goal.id).not.toBe(id);
    expect(p.goals.goals).toHaveLength(1);
    expect(p.session.active!.throttle).toBe(1);
    p.session.dispose();
  });

  it('is not taken for a hand itself when the player has the ball hold to a burn they marked', async () => {
    const p = await Player.onPad(defs);
    p.auto(LOW);
    await p.plays(8);
    const { commands } = p.session;
    commands.setNode(commands.addNode(p.session.ut + 5), { dv: { prograde: 50 } });
    expect(commands.setSasMode('maneuver')).toEqual({ ok: true });
    await p.plays(1);
    expect(p.goal.state).toBe('flying');
    p.session.dispose();
  });

  it('spends a wait at warp though a lever stands open, and leaves the clock to a player who slows it', async () => {
    const p = await Player.inOrbit(defs);
    p.hands = { ...NEUTRAL_CONTROLS, throttle: 0.3 };
    await p.plays(0.1);
    p.auto({ kind: 'hold', seconds: 7200 });
    const from = p.session.ut;
    await p.plays(20, () => p.session.warpIndex > 4);
    expect(p.session.warpIndex).toBeGreaterThan(4);
    p.session.commands.setWarpLevel(1);
    await p.plays(10);
    expect(p.session.warpIndex).toBe(1);
    expect(p.goal.state).toBe('flying');
    p.session.commands.setWarpLevel(8);
    await p.plays(600, p.over);
    expect(p.goal.state).toBe('done');
    expect(p.session.ut - from).toBeGreaterThanOrEqual(7200);
    // (At that warp a frame is half a minute.)
    expect(p.session.ut - from).toBeLessThan(7260);
    p.session.dispose();
  });

  it('says who has the thrust when a hand opens the throttle while it stays, and lets go of a ship that nobody gives back', async () => {
    const p = await Player.inOrbit(defs);
    p.auto({ kind: 'hold', seconds: 3600 }, 'live');
    await p.plays(3);
    for (const throttle of [0.1, 0.2, 0.3, 0.4, 0.5]) {
      p.hands = { ...NEUTRAL_CONTROLS, throttle };
      await p.plays(0.1);
    }
    expect(p.goal).toMatchObject({ state: 'flying', leg: { say: 'You set the thrust, I do the rest.' } });
    await p.plays(1);
    expect(p.goal.leg!.say).toMatch(/^Press Auto, or I let go in \d s\.$/);
    await p.plays(6);
    expect(p.goal).toMatchObject({ state: 'held', heldBy: 'hand' });
    expect(p.session.active!.throttle).toBeCloseTo(0.5, 2);
    // What is left of the hour is still to come, no more.
    p.goals.ask({ kind: 'resume', id: p.goal.id });
    await p.plays(0.1);
    expect((p.goal.leg!.endsAt! - p.session.tick) / TICKS_PER_SECOND).toBeCloseTo(3600 - 10, -1);
    expect(p.session.active!.throttle).toBe(0);
    p.session.dispose();
  });

  it('leaves the thrusters on when the player switches them on while it stays', async () => {
    const p = await Player.inOrbit(defs);
    p.auto({ kind: 'hold', seconds: 3600 }, 'live');
    await p.plays(5);
    expect(p.session.active!.rcsEnabled).toBe(false);
    p.session.commands.setRcsEnabled(true);
    await p.plays(5);
    expect(p.session.active!.rcsEnabled).toBe(true);
    p.session.dispose();
  });

  it('lets a stick go that was held while Auto was pressed', async () => {
    const p = await Player.onPad(defs);
    p.hands = { ...NEUTRAL_CONTROLS, translate: { x: 0.5, y: 0, z: 0 } };
    await p.plays(0.5);
    p.auto(LOW);
    await p.plays(0.07);
    p.hands = NEUTRAL_CONTROLS;
    await p.plays(1);
    expect(p.session.active!.appliedControls.translate.x).toBe(0);
    p.session.dispose();
  });

  it('turns the ship its own way though it was told to keep to a direction', async () => {
    const p = await Player.inOrbit(defs);
    p.session.commands.setSasEnabled(true);
    expect(p.session.commands.setSasMode('retrograde')).toEqual({ ok: true });
    await p.plays(3);
    p.auto({ kind: 'orbit', body: 'earth', pe: 700e3, ap: 700e3, plane: 'any' });
    await p.plays(5);
    expect(p.goal).toMatchObject({ state: 'flying', leg: { say: 'Raising the orbit' } });
    expect(p.session.active!.sas).toMatchObject({ enabled: true, mode: 'stability' });
    p.session.dispose();
  });

  it('gives a goal up that takes far too long, but leaves the ship in orbit with its engines off', async () => {
    const p = await Player.inOrbit(defs);
    p.auto({ kind: 'hold', seconds: 3600 }, 'live');
    await p.plays(3);
    p.goal.endsUpMs = 0;
    await p.plays(5);
    expect(p.goal).toMatchObject({ state: 'failed', reason: 'It took far longer than planned.' });
    expect(p.session.active!.throttle).toBe(0);
    p.session.dispose();
  });

  it("waits at everybody's pace when that is asked, stands by while it is on hold, and is gone when it is cancelled", async () => {
    const p = await Player.inOrbit(defs);
    p.auto({ kind: 'hold', seconds: 600 }, 'live');
    const { id } = p.goal;
    await p.plays(10);
    expect(p.session.warpIndex).toBe(0);
    p.goals.ask({ kind: 'hold', id });
    expect(p.goal).toMatchObject({ state: 'held', heldBy: 'owner' });
    p.goals.ask({ kind: 'resume', id });
    expect(p.goal.state).toBe('flying');
    p.goals.ask({ kind: 'cancel', id });
    expect(p.goals.goals).toEqual([]);
    p.hands = { ...NEUTRAL_CONTROLS, pitch: 1 };
    await p.plays(0.2);
    expect(p.session.active!.appliedControls.pitch).toBe(1);
    p.session.dispose();
  });

  it('shows a plan without touching the ship, and says why there is none', async () => {
    const p = await Player.inOrbit(defs);
    expect(p.goals.ask({ kind: 'preview', enter: null, tasks: [{ craft: 'mine', goal: { kind: 'orbit', body: 'earth', pe: 900e3, ap: 900e3, plane: 'any' } }] }, 7)).toEqual({ ok: true });
    expect(p.goals.plan).toMatchObject({ goal: null, cmdId: 7, answer: { ok: true } });
    expect(p.goals.goals).toEqual([]);
    p.auto({ kind: 'orbit', body: 'moon', pe: 10, ap: 10, plane: 'any' });
    expect(p.goal.state).toBe('failed');
    expect(p.goal.reason).toMatch(/^[A-Z].*\.$/);
    expect(p.session.island.seatOf('local')!.station!.drivers).not.toContain('plan');
    expect(p.goals.ask({ kind: 'set', id: null, enter: null, tasks: [{ craft: 'another', goal: LOW }], after: [], coast: 'soon' })).toMatchObject({ ok: false });
    p.session.dispose();
  });

  it('goes on without a plan when the planner breaks, and says so', async () => {
    const p = await Player.inOrbit(defs, () => Promise.reject(new Error('no thread')));
    p.auto(LOW);
    await p.plays(0.5);
    expect(p.goal).toMatchObject({ state: 'failed', failures: 1, reason: 'The way there could not be worked out.' });
    p.session.dispose();
  });

  it('lets go of the ship it is docked to', async () => {
    // (What backs away afterwards is no matter of letting go.)
    const p = await Player.inOrbit(defs, planner(LEGS, { ...LADDERS, undock: (...at) => UNDOCK[1]!(...at) ?? 'done' }));
    await p.plays(0.1);
    const mine = p.session.active!;
    const other = craft(defs, FERRY, 'another', { r: mine.r, v: mine.v }, { x: 0, y: 30, z: 0 });
    const [a, b] = [arm(mine, 'sc-port'), arm(other, 'sc-port')];
    meet(mine, a, other, b, middle(a, b));
    p.session.island.add(other);
    await p.plays(5, () => p.session.active!.crafts.length === 2);
    expect(p.session.active!.crafts).toHaveLength(2);
    expect(p.auto({ kind: 'undock', own: { craft: 'mine', part: 'sc-port' } })).toEqual({ ok: true });
    await p.plays(10, p.over);
    expect(p.goal).toMatchObject({ state: 'done', reason: null });
    expect(p.session.active!.crafts).toHaveLength(1);
    expect(p.session.roster.some((v) => v !== p.session.active && v.crafts.some((c) => c.craftId === 'another'))).toBe(true);
    p.session.dispose();
  });
});

describe('a pilot without a page', () => {
  /** Alone with an empty ship that floats in orbit, and the clock in the hands of the test. */
  async function alone(goal: Goal) {
    const p = await Player.inOrbit(defs);
    p.auto({ kind: 'hold', seconds: 60 });
    await p.plays(5);
    const flyer = new Flyer(LEGS, { ...p.goal, coast: 'live', leg: null, tasks: [{ craft: p.goal.craft!, goal }] });
    const { island, system } = p.session;
    const flown = p.session.active!;
    const vessel: Vessel = { ...flown, parts: flown.parts.map(({ stations: _, ...part }) => part) };
    const caps = capabilitiesOf(defs, vessel);
    const profile = controlProfiles(defs).get('rocket')!;
    const drivers = profile.groups.map(() => 'plan' as const);
    /** A look at the ship at a tick, so many seconds ahead of the others. */
    const look = (tick: number, ahead: number): FlyerWish[] => {
      const state = { ...stateOf(vessel, island.environmentOf(flown.id)!, island.tick), tick };
      const world = fakePlanWorld({ system, liveTick: tick - ahead * TICKS_PER_SECOND });
      const wishes = flyer.step(seen({ vessel, state, caps, body: system.body(state.body), station: { drivers, level: 'hold', warned: 0, setPoints: [] }, profile, ahead, others: () => null }));
      if (wishes.some((w) => w.kind === 'plan')) flyer.take(plan(state, caps, world, flyer.goal, tick));
      return wishes;
    };
    return { p, flyer, look, tick: p.session.tick };
  }
  const words = (wishes: FlyerWish[]): string[] => wishes.map((w) => (w.kind === 'time' ? w.ask.kind : w.kind));

  it("asks for everybody's time until it has it, and is done there", async () => {
    const { p, flyer, look, tick } = await alone({ kind: 'home' });
    look(tick, 600);
    expect(words(look(tick, 600))).toContain('home');
    expect(flyer.record.leg?.say).toBe("Going back to everybody's time");
    const later = tick + 10 * TICKS_PER_SECOND;
    expect(words(look(later, 610))).toContain('home');
    const live = later - 610 * TICKS_PER_SECOND;
    const last = [...words(look(live, 0)), ...words(look(live, 0))];
    expect(last).toContain('done');
    expect(last).not.toContain('home');
    p.session.dispose();
  });

  it('has a ship parked that nobody sits in while it stays for days, and is not looked at again before the end', async () => {
    const { p, flyer, look, tick } = await alone({ kind: 'hold', seconds: 5 * 86400 });
    const asked: string[] = [];
    let at = tick;
    for (let looks = 0; looks < 100 && at < tick + 60 * TICKS_PER_SECOND; looks++) {
      asked.push(...words(look(at, 0)));
      at = flyer.dueTick()!;
    }
    expect(asked).toContain('park');
    expect(at).toBe(tick + 5 * 86400 * TICKS_PER_SECOND);
    expect([...words(look(at, 0)), ...words(look(at, 0))]).toContain('done');
    p.session.dispose();
  });
});
