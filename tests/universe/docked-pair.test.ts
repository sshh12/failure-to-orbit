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

/** Ann and Bob a few metres apart in a high orbit; Cat in another one. `docked`: Ann's ship and Bob's are one. */
async function friends(docked = true): Promise<Rig> {
  const rg = await rig(undefined, undefined, undefined, null, true);
  const s = circular(rg.mu, 12_000_000);
  ship(rg, 'kestrel', 'ann', s);
  ship(rg, 'heron', 'bob', { r: { ...s.r, x: s.r.x + 12 }, v: s.v });
  ship(rg, 'wren', 'cat', circular(rg.mu, 14_000_000, 0.9, 1, 1));
  fly(rg, 'ann', 'kestrel');
  fly(rg, 'bob', 'heron');
  fly(rg, 'cat', 'wren');
  const [a, b] = [rg.u.islandOf('kestrel')!, rg.u.islandOf('heron')!];
  if (a.id !== b.id) {
    rg.u.decideMerge(a.id, b.id, a.tick);
    rg.u.completeMerge(a.id, b.id);
  }
  if (docked) dock(rg);
  rg.effects();
  return rg;
}

function dock(rg: Rig): void {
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
