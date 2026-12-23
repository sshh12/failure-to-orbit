/**
 * TWO PILOTS WHO DOCK: neither takes the other through time without asking, and once they have undocked neither has a say in
 * the other's time.
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { promptsOf } from '@/universe/messages';
import { isSolidFor } from '@/universe/solid';
import { circular, fly, pick, rig, ship, TPS, type Rig, LENT } from './fixtures';

const clockOf = (rg: Rig, accountId: string) => rg.u.clocks.get(rg.u.pilots.get(accountId)!.clockId!)!;
const ask = (rg: Rig, accountId: string, request: Parameters<Rig['u']['timeRequest']>[2]) => rg.u.timeRequest(accountId, rg.u.tickOf(clockOf(rg, accountId)), request);
const warp = (rg: Rig, accountId: string, rate: number) => ask(rg, accountId, { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(rate as (typeof WARP_LEVELS)[number]) });
const lead = (rg: Rig, accountId: string): number => (rg.u.tickOf(clockOf(rg, accountId)) - rg.u.liveTick()) / TPS;
const notices = (rg: Rig, accountId: string): string[] => pick(rg.effects(), 'notice').filter((n) => n.accountIds.includes(accountId)).map((n) => n.text);
const prompts = (rg: Rig, accountId: string) => promptsOf(rg.u, accountId).prompts;
const answer = (rg: Rig, accountId: string, accept: boolean) => ask(rg, accountId, { kind: 'reply', proposalId: prompts(rg, accountId)[0]!.id, accept });

/** Ann and Bob a kilometre apart in a high orbit; Cat in another one. `docked`: Ann's ship and Bob's are one. */
async function friends(docked = true): Promise<Rig> {
  const rg = await rig(LENT, undefined, undefined, null, true);
  const s = circular(rg.mu, 12_000_000);
  ship(rg, 'kestrel', 'ann', s);
  ship(rg, 'heron', 'bob', { r: { ...s.r, x: s.r.x + 1000 }, v: s.v });
  ship(rg, 'wren', 'cat', circular(rg.mu, 14_000_000, 0.9, 1, 1));
  fly(rg, 'ann', 'kestrel');
  fly(rg, 'bob', 'heron');
  fly(rg, 'cat', 'wren');
  if (docked) dock(rg);
  rg.effects();
  return rg;
}

function dock(rg: Rig): void {
  const [a, b] = [rg.u.islandOf('kestrel')!, rg.u.islandOf('heron')!];
  if (a.id !== b.id) {
    rg.u.decideMerge(a.id, b.id, a.tick);
    rg.u.completeMerge(a.id, b.id);
  }
  const pair = rg.u.dock('kestrel', 'heron')!;
  pair.integrated = pair.inContact = false;
}

/** The two part: `gap` metres between them, drifting apart at `drift` m/s. */
function undock(rg: Rig, gap = 1000, drift = 0): void {
  const rec = rg.u.vessel(rg.u.pilots.get('ann')!.vesselId!)!;
  const island = rg.u.islands.get(rec.islandId!)!;
  const at = rg.u.stateAt(rec, island.tick)!;
  const about = rg.system.stateRoot(rec.bodyId, island.tick / TPS);
  const r = { x: at.r.x - about.r.x, y: at.r.y - about.r.y, z: at.r.z - about.r.z };
  const v = { x: at.v.x - about.v.x, y: at.v.y - about.v.y, z: at.v.z - about.v.z };
  const piece = (craftId: string, away: number) => ({ craftIds: [craftId], bodyId: rec.bodyId, landed: false, r: { ...r, x: r.x + away }, v: { ...v, x: v.x + (away > 0 ? drift : 0) }, radius: 5, massKg: 10_000 });
  for (const out of rg.u.undock(rec.id, [piece('kestrel', 0), piece('heron', gap)], (accountId) => (accountId === 'ann' ? 'kestrel' : 'heron'))) out.integrated = false;
}

describe('a docked pair and a Join', () => {
  it('a pilot who is docked to somebody does not take them along: it is refused with what to do, by Join and by an invitation, and goes once they have undocked', async () => {
    const rg = await friends();
    expect(ask(rg, 'cat', { kind: 'jumpToTick', tick: rg.u.liveTick() + 20 * 86400 * TPS })).toMatchObject({ ok: true });
    rg.effects();
    const join = () => ask(rg, 'ann', { kind: 'jumpToClock', clockId: clockOf(rg, 'cat').id });
    expect(join()).toMatchObject({ ok: false, reason: 'BOB is docked to you: undock first' });
    const asked = ask(rg, 'cat', { kind: 'invite', accountId: 'ann' });
    expect(ask(rg, 'ann', { kind: 'reply', proposalId: asked.proposalId!, accept: true })).toMatchObject({ ok: false, reason: 'BOB is docked to you: undock first' });
    expect(notices(rg, 'cat')).toEqual(['ANN wants to join you and cannot yet. They were told: "BOB is docked to you: undock first"']);
    expect(ask(rg, 'ann', { kind: 'jumpToTick', tick: rg.u.liveTick() + 3600 * TPS })).toMatchObject({ ok: false, reason: 'BOB is docked to you: undock first' });
    expect([lead(rg, 'ann'), lead(rg, 'bob')]).toEqual([0, 0]);
    undock(rg);
    expect(join()).toMatchObject({ ok: true });
    expect(lead(rg, 'ann') / 86400).toBeCloseTo(20, 2);
    expect(lead(rg, 'bob')).toBe(0);
  });

  it('a pair that fell behind is not offered the way back while they are docked, for it would be refused; each has it once they have undocked', async () => {
    const rg = await friends();
    const island = rg.u.vessel(rg.u.pilots.get('ann')!.vesselId!)!.islandId!;
    rg.u.fallBehind(island, 0.5);
    rg.wait(20);
    rg.u.holdsAgain(island);
    rg.wait(1);
    expect(lead(rg, 'ann')).toBeLessThan(-5);
    expect([rg.u.rejoinOffer('ann'), rg.u.rejoinOffer('bob')]).toEqual([null, null]);
    undock(rg);
    for (const who of ['ann', 'bob']) expect(rg.u.rejoinOffer(who), who).toMatchObject({ kind: 'rejoin', toClockId: 'live' });
    expect(rg.u.rejoin('ann')).toMatchObject({ ok: true, clockId: 'live' });
  });
});

describe('a pair that docks and parts', () => {
  /** Ann and Bob have warped at 50x together, slowed down again, and stand on a clock of their own. */
  async function warpedTogether(): Promise<Rig> {
    const rg = await friends();
    warp(rg, 'ann', 50);
    expect(answer(rg, 'bob', true)).toMatchObject({ ok: true });
    rg.wait(20);
    expect([clockOf(rg, 'ann').rate, clockOf(rg, 'bob')]).toEqual([50, clockOf(rg, 'ann')]);
    warp(rg, 'bob', 1);
    rg.wait(40);
    expect(clockOf(rg, 'ann').rate).toBe(1);
    return rg;
  }

  it.each([['ann', 'bob'], ['bob', 'ann']])('once they have undocked %s warps at once and alone: %s is asked nothing and stays', async (goes, stays) => {
    const rg = await warpedTogether();
    undock(rg);
    rg.wait(1);
    expect(clockOf(rg, 'ann').rate, 'the parting itself changes nobody\'s rate').toBe(1);
    expect(warp(rg, goes, 50)).toMatchObject({ ok: true, rate: 50 });
    expect(prompts(rg, stays)).toEqual([]);
    const at = lead(rg, stays);
    rg.wait(10);
    expect(lead(rg, stays) - at).toBeCloseTo(0, 1);
    expect(lead(rg, goes) - at).toBeGreaterThan(400);
  });

  it.each([['leaves the ship', 0], ['loses the link for good', 1], ['opens a second page and then leaves', 2]])('who slowed the two to 1x and then %s does not leave the other in the old warp', async (_what, how) => {
    const rg = await warpedTogether();
    const from = lead(rg, 'ann');
    if (how === 1) {
      rg.u.socketLost('bob');
      rg.wait(rg.u.rules.disconnect.reconnectGrace + 1);
    } else {
      if (how === 2) rg.u.connect('bob', 'BOB', 'bob-2');
      rg.wait(5);
      expect(rg.u.leave('bob')).toMatchObject({ ok: true });
    }
    rg.wait(60);
    expect(clockOf(rg, 'ann').rate).toBe(1);
    expect(lead(rg, 'ann') - from).toBeCloseTo(0, 1);
    expect(warp(rg, 'ann', 50)).toMatchObject({ ok: true, rate: 50 });
  });

  it('a pilot who goes away from the controls in their warp brings both to 1x, and the other is told what to do; a warp needs the word of both again', async () => {
    const rg = await friends();
    warp(rg, 'ann', 50);
    answer(rg, 'bob', true);
    rg.wait(20);
    rg.effects();
    rg.u.connect('bob', 'BOB', 'bob-2');
    expect(notices(rg, 'ann')).toEqual(['BOB is away from the controls: time goes on at 1x. To warp without them, undock first']);
    rg.wait(5);
    rg.u.attach('bob', rg.u.pilots.get('bob')!.vesselId!);
    rg.wait(5);
    expect([clockOf(rg, 'ann').rate, clockOf(rg, 'bob')]).toEqual([1, clockOf(rg, 'ann')]);
  });

  it('after they have undocked, a link that is gone for two seconds parts nobody: they stay at one time, solid to each other', async () => {
    const rg = await warpedTogether();
    undock(rg);
    rg.wait(3);
    rg.effects();
    rg.u.socketLost('bob');
    rg.wait(2);
    rg.u.socketBack('bob');
    rg.wait(2);
    expect(clockOf(rg, 'bob')).toBe(clockOf(rg, 'ann'));
    expect(notices(rg, 'ann')).toEqual([]);
  });

  it('ships that have just undocked and drift apart are free at once: nobody has to wait for ten metres between them', async () => {
    const rg = await warpedTogether();
    undock(rg, 9, 0.08);
    expect(warp(rg, 'ann', 50)).toMatchObject({ ok: true, rate: 50 });
    expect(warp(rg, 'bob', 50)).toMatchObject({ ok: true, rate: 50 });
  });

  it.each([['come together at a centimetre a second', -0.01], ['come together as to dock', -0.2]])('ships that %s five metres apart are free too', async (_what, drift) => {
    const rg = await friends();
    undock(rg, 15, drift);
    expect(warp(rg, 'ann', 50)).toMatchObject({ ok: true, rate: 50 });
  });

  it('a ship that another flies into at two metres a second is not', async () => {
    const rg = await friends();
    undock(rg, 40, -2);
    expect(warp(rg, 'ann', 50)).toMatchObject({ ok: false, reason: "Too close to BOB's heron: the two would touch within 30 s" });
  });

  it('a question that is open when they part goes with the dock: nobody warps, and there is no card to answer', async () => {
    const rg = await warpedTogether();
    warp(rg, 'ann', 50);
    expect(prompts(rg, 'bob')).toHaveLength(1);
    undock(rg);
    expect(prompts(rg, 'bob')).toEqual([]);
    rg.wait(rg.u.rules.time.readyCheckTime + 1);
    expect([clockOf(rg, 'ann').rate, clockOf(rg, 'bob').rate]).toEqual([1, 1]);
  });

  it('a guest who docks with the host of a clock has a say in it from the first key, and who flies on it beside them is not taken along', async () => {
    const rg = await friends(false);
    expect(ask(rg, 'ann', { kind: 'jumpToTick', tick: rg.u.liveTick() + 3600 * TPS })).toMatchObject({ ok: true });
    const own = clockOf(rg, 'ann');
    for (const guest of ['bob', 'cat']) {
      const asked = ask(rg, 'ann', { kind: 'invite', accountId: guest });
      expect(ask(rg, guest, { kind: 'reply', proposalId: asked.proposalId!, accept: true })).toMatchObject({ ok: true });
    }
    dock(rg);
    warp(rg, 'ann', 50);
    expect(prompts(rg, 'bob')).toHaveLength(1);
    expect([clockOf(rg, 'ann'), clockOf(rg, 'bob'), clockOf(rg, 'cat'), own.rate]).toEqual([own, own, own, 1]);
    answer(rg, 'bob', true);
    expect([clockOf(rg, 'ann').rate, clockOf(rg, 'bob').rate, clockOf(rg, 'cat').rate]).toEqual([50, 50, 1]);
  });

  it('a pair that docked ahead of the live clock goes home as one ship and parts there: each flies on in the present', async () => {
    const rg = await friends(false);
    expect(ask(rg, 'ann', { kind: 'jumpToTick', tick: rg.u.liveTick() + 24 * 3600 * TPS })).toMatchObject({ ok: true });
    expect(ask(rg, 'bob', { kind: 'jumpToClock', clockId: clockOf(rg, 'ann').id })).toMatchObject({ ok: true });
    dock(rg);
    expect(ask(rg, 'ann', { kind: 'home' })).toMatchObject({ ok: true });
    expect(answer(rg, 'bob', true)).toMatchObject({ ok: true });
    expect([lead(rg, 'ann'), lead(rg, 'bob')]).toEqual([0, 0]);
    undock(rg);
    for (const [who, id] of [['ann', 'kestrel'], ['bob', 'heron']] as const) {
      expect(rg.u.pilots.get(who)).toMatchObject({ vesselId: id, clockId: 'live' });
      expect(rg.u.vessel(id)).toMatchObject({ id, status: 'attended', headTick: rg.u.liveTick() });
    }
    rg.wait(5);
    expect([lead(rg, 'ann'), lead(rg, 'bob')]).toEqual([0, 0]);
  });

  it('a group that goes ahead for a visitor leaves its guests, who were not asked, at their time', async () => {
    const rg = await friends(false);
    expect(ask(rg, 'ann', { kind: 'jumpToTick', tick: rg.u.liveTick() + 3600 * TPS })).toMatchObject({ ok: true });
    expect(ask(rg, 'bob', { kind: 'jumpToClock', clockId: clockOf(rg, 'ann').id })).toMatchObject({ ok: true });
    expect(ask(rg, 'cat', { kind: 'jumpToTick', tick: rg.u.liveTick() + 5 * 3600 * TPS })).toMatchObject({ ok: true });
    expect(ask(rg, 'cat', { kind: 'askAdvance', vesselId: 'kestrel' })).toMatchObject({ ok: true });
    expect(answer(rg, 'ann', true)).toMatchObject({ ok: true });
    expect([lead(rg, 'ann') / 3600, lead(rg, 'bob') / 3600].map((h) => Math.round(h))).toEqual([5, 1]);
  });
});

describe('the warp key of a docked pair on the live clock', () => {
  const questions = { 'a warp level': { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(50) }, 'a warp to a time': { kind: 'warpTo', tick: 0 } } as const;
  const each = Object.keys(questions) as (keyof typeof questions)[];
  /** How many cards a pilot is told to have by what has just happened (null: told nothing about cards). */
  const cards = (rg: Rig, accountId: string): number | null => (pick(rg.effects(), 'prompt').some((p) => p.accountId === accountId) ? prompts(rg, accountId).length : null);
  const isLive = (rg: Rig): boolean[] => ['ann', 'bob'].map((who) => clockOf(rg, who) === rg.u.live);
  const press = (rg: Rig, what: keyof typeof questions) => {
    const q = questions[what];
    return ask(rg, 'ann', q.kind === 'warpTo' ? { ...q, tick: rg.u.liveTick() + 3600 * TPS } : q);
  };

  it.each(each)('%s: the other is asked first and nothing moves; a "no" and no answer leave both on the live clock, and the asker is told', async (what) => {
    const rg = await friends();
    expect(press(rg, what)).toMatchObject({ ok: true });
    expect(isLive(rg)).toEqual([true, true]);
    expect(prompts(rg, 'bob').map((p) => p.text)).toEqual([what === 'a warp level' ? 'ANN asks you to warp together, at 50x' : 'ANN asks you to warp together, 1 h ahead']);
    expect(prompts(rg, 'cat')).toEqual([]);
    expect(notices(rg, 'ann')).toEqual(['BOB is asked: the warp begins when they agree']);
    answer(rg, 'bob', false);
    expect(isLive(rg)).toEqual([true, true]);
    expect(notices(rg, 'ann')).toEqual(['BOB said no to the warp']);
    expect(prompts(rg, 'bob')).toEqual([]);
    rg.wait(rg.u.rules.time.proposalInterval + 1);
    press(rg, what);
    rg.effects();
    rg.wait(rg.u.rules.time.readyCheckTime + 1);
    expect(isLive(rg)).toEqual([true, true]);
    expect(notices(rg, 'ann')).toEqual(['BOB did not answer. To warp without them, undock first']);
  });

  it.each(each)('%s: when the other agrees both go, and nobody else does; the card is gone, and the next level can be asked for at once', async (what) => {
    const rg = await friends();
    press(rg, what);
    expect(cards(rg, 'bob')).toBe(1);
    expect(answer(rg, 'bob', true)).toMatchObject({ ok: true });
    expect(cards(rg, 'bob')).toBe(0);
    if (what === 'a warp level') expect(warp(rg, 'ann', 100)).toMatchObject({ ok: true, proposalId: expect.any(String) });
    rg.wait(20);
    expect(clockOf(rg, 'ann')).toBe(clockOf(rg, 'bob'));
    expect(lead(rg, 'ann')).toBeGreaterThan(900);
    expect(lead(rg, 'cat')).toBe(0);
  });

  it('who asked and then presses the warp down asks no more: the card is gone, both stay on the live clock', async () => {
    const rg = await friends();
    warp(rg, 'ann', 1000);
    expect(cards(rg, 'bob')).toBe(1);
    expect(warp(rg, 'ann', 1)).toMatchObject({ ok: true });
    const told = rg.effects();
    expect(pick(told, 'prompt').map((p) => p.accountId)).toContain('bob');
    expect(pick(told, 'notice').filter((n) => n.accountIds.includes('ann')).map((n) => n.text)).toEqual(['BOB is no longer asked to warp']);
    expect(prompts(rg, 'bob')).toEqual([]);
    rg.wait(rg.u.rules.time.readyCheckTime + 1);
    expect(isLive(rg)).toEqual([true, true]);
  });

  it('a "yes" that comes when the time asked for has passed warps nobody, and both are told', async () => {
    const rg = await friends();
    expect(ask(rg, 'ann', { kind: 'warpTo', tick: rg.u.liveTick() + 8 * TPS })).toMatchObject({ ok: true });
    rg.wait(10);
    rg.effects();
    answer(rg, 'bob', true);
    expect(pick(rg.effects(), 'notice').map((n) => [n.accountIds, n.text])).toEqual([[['ann', 'bob'], 'No warp: the time it was to end at has passed']]);
    rg.wait(20);
    expect(isLive(rg)).toEqual([true, true]);
  });

  it('who asked and went away from the controls is not warped in the menu by the "yes": it counts when they are back', async () => {
    const rg = await friends();
    warp(rg, 'ann', 50);
    rg.u.connect('ann', 'ANN', 'ann-2');
    answer(rg, 'bob', true);
    expect(isLive(rg)).toEqual([true, true]);
    rg.wait(3);
    rg.u.attach('ann', rg.u.pilots.get('ann')!.vesselId!);
    expect([clockOf(rg, 'ann').rate, clockOf(rg, 'bob').rate]).toEqual([50, 50]);
  });

  it.each(['they part', 'the asker leaves the ship'])('a question that is open when %s is over: the other has no card and is not warped', async (what) => {
    const rg = await friends();
    warp(rg, 'ann', 50);
    rg.effects();
    if (what === 'they part') undock(rg);
    else rg.u.leave('ann');
    expect(cards(rg, 'bob')).toBe(0);
    rg.wait(rg.u.rules.time.readyCheckTime + 1);
    expect(clockOf(rg, 'bob')).toBe(rg.u.live);
  });

  it('whose pilot has left the ship: neither a warp nor a jump takes it ahead, and what she reads says whose ship it is and what helps', async () => {
    const rg = await rig(undefined, undefined, undefined, null, true);
    const s = circular(rg.mu, 12_000_000);
    ship(rg, 'kestrel', 'ann', s);
    ship(rg, 'heron', 'bob', { r: { ...s.r, x: s.r.x + 1000 }, v: s.v });
    fly(rg, 'ann', 'kestrel');
    fly(rg, 'bob', 'heron');
    dock(rg);
    rg.u.leave('bob');
    rg.wait(1);
    const words = /^BOB's .+ is docked to you and stays in the present unless the owner agrees: undock first$/;
    expect(ask(rg, 'ann', { kind: 'jumpToTick', tick: rg.u.liveTick() + 3600 * TPS })).toMatchObject({ ok: false, reason: expect.stringMatching(words) });
    warp(rg, 'ann', 50);
    rg.wait(20);
    expect(clockOf(rg, 'ann').limitedBy?.text).toMatch(words);
  });
});
