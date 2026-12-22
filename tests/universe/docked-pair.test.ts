/**
 * TWO PILOTS WHO DOCK: neither takes the other through time without asking, and once they have undocked neither has a say in
 * the other's time.
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { promptsOf } from '@/universe/messages';
import { isSolidFor } from '@/universe/solid';
import { circular, fly, pick, rig, ship, TPS, type Rig } from './fixtures';

const clockOf = (rg: Rig, accountId: string) => rg.u.clocks.get(rg.u.pilots.get(accountId)!.clockId!)!;
const ask = (rg: Rig, accountId: string, request: Parameters<Rig['u']['timeRequest']>[2]) => rg.u.timeRequest(accountId, rg.u.tickOf(clockOf(rg, accountId)), request);
const warp = (rg: Rig, accountId: string, rate: number) => ask(rg, accountId, { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(rate as (typeof WARP_LEVELS)[number]) });
const lead = (rg: Rig, accountId: string): number => (rg.u.tickOf(clockOf(rg, accountId)) - rg.u.liveTick()) / TPS;
const notices = (rg: Rig, accountId: string): string[] => pick(rg.effects(), 'notice').filter((n) => n.accountIds.includes(accountId)).map((n) => n.text);
const prompts = (rg: Rig, accountId: string) => promptsOf(rg.u, accountId).prompts;
const answer = (rg: Rig, accountId: string, accept: boolean) => ask(rg, accountId, { kind: 'reply', proposalId: prompts(rg, accountId)[0]!.id, accept });

/** Ann and Bob a kilometre apart in a high orbit; Cat in another one. `docked`: Ann's ship and Bob's are one. */
async function friends(docked = true): Promise<Rig> {
  const rg = await rig(undefined, undefined, undefined, null, true);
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

/** The two part, a kilometre between them. */
function undock(rg: Rig): void {
  const rec = rg.u.vessel(rg.u.pilots.get('ann')!.vesselId!)!;
  const island = rg.u.islands.get(rec.islandId!)!;
  const at = rg.u.stateAt(rec, island.tick)!;
  const about = rg.system.stateRoot(rec.bodyId, island.tick / TPS);
  const r = { x: at.r.x - about.r.x, y: at.r.y - about.r.y, z: at.r.z - about.r.z };
  const v = { x: at.v.x - about.v.x, y: at.v.y - about.v.y, z: at.v.z - about.v.z };
  const piece = (craftId: string, away: number) => ({ craftIds: [craftId], bodyId: rec.bodyId, landed: false, r: { ...r, x: r.x + away }, v, radius: 5, massKg: 10_000 });
  for (const out of rg.u.undock(rec.id, [piece('kestrel', 0), piece('heron', 1000)], (accountId) => (accountId === 'ann' ? 'kestrel' : 'heron'))) out.integrated = false;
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
