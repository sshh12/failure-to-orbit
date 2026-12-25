/**
 * Who acts and for whom: a player flies by hand while two goals of theirs fly two other ships, each at its own time; what an
 * owner, somebody of their crew and a stranger may do with a craft; and where every craft is, whatever happens to it.
 */
import { describe, expect, it } from 'vitest';
import type { Crew } from '@/core/contracts/things';
import { WORLD_OWNER, type AccountId } from '@/core/contracts/ids';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, type UniverseRules } from '@/core/contracts/net';
import { DEEDS, crewsOf, editCraft, findCraft, may, type Deed } from '@/universe/access';
import { slotsUsed, sweep } from '@/universe/keep';
import { MemoryStorage } from '@/universe/memory';
import { HostMessages, assemblyViewOf, clockMessageOf, shipsOf } from '@/universe/messages';
import { rosterOf } from '@/universe/pilotList';
import { openGoal } from '@/universe/principal';
import { padsOf } from '@/universe/pads';
import { endSeat } from '@/universe/sessions';
import { UniverseHost } from '@/universe/host';
import { restoreUniverse } from '@/universe/universe';
import { flatTerrain } from '../unit/session/fixtures';
import { hostRig } from './hostRig';
import { wireExact } from './replica';
import { EPOCH, LENT, LIGHT_FACTS, TPS, beside, circular, coastIsland, craft, fly, pick, rig, ship, type Rig } from './fixtures';

const RATE = (rate: number) => ({ kind: 'setRate' as const, warpIndex: (WARP_LEVELS as readonly number[]).indexOf(rate) });
const now = (rg: Rig, who: string): number => rg.u.tickOf(rg.u.clocks.get(rg.u.pilots.get(who)!.clockId!)!);
const warp = (rg: Rig, who: string, rate: number) => rg.u.timeRequest(who, now(rg, who), RATE(rate));
const rateOf = (rg: Rig, who: string): number => rg.u.clocks.get(rg.u.pilots.get(who)!.clockId!)!.rate;

/** The page is closed, and stays closed. */
function offline(rg: Rig, accountId: string): void {
  rg.u.socketLost(accountId);
  rg.wait(rg.u.rules.disconnect.reconnectGrace + 1);
}

/** The server stops and starts again: the directory as its store has it. */
function restart(rg: Rig): void {
  rg.u.flush(true);
  const stored = rg.storage.read()!;
  const storage = new MemoryStorage(Infinity, stored);
  const { crews } = rg.u;
  rg.u = restoreUniverse({ defs: rg.defs, system: rg.system, rules: rg.u.rules, time: rg.time, storage, epochTick: EPOCH }, stored);
  rg.storage = storage;
  rg.u.crews = crews;
  rg.u.restarted(false);
}

/** Ann flies one ship by hand; two goals of hers fly two others. */
async function threeShips(rules: UniverseRules = DEFAULT_UNIVERSE_RULES): Promise<Rig> {
  const rg = await rig(rules);
  for (const [i, id] of ['hand', 'first', 'second'].entries()) ship(rg, id, 'ann', circular(rg.mu, 8_000_000 + i * 1_000_000, 0.3 + i * 0.4, i, i));
  fly(rg, 'ann', 'hand');
  for (const [goal, id] of [['goal-1', 'first'], ['goal-2', 'second']] as const) {
    openGoal(rg.u, goal, 'ann');
    expect(rg.u.attach(goal, id)).toMatchObject({ ok: true, vesselId: id });
  }
  return rg;
}

describe('a player and two goals of theirs', () => {
  it('fly three ships at three times: what one asks of time moves no other', async () => {
    const rg = await threeShips();
    expect(warp(rg, 'goal-1', 10)).toMatchObject({ ok: true });
    expect(warp(rg, 'goal-2', 50)).toMatchObject({ ok: true });
    rg.wait(20);
    expect(['ann', 'goal-1', 'goal-2'].map((who) => rateOf(rg, who))).toEqual([1, 10, 50]);
    expect(new Set(['ann', 'goal-1', 'goal-2'].map((who) => rg.u.pilots.get(who)!.clockId)).size).toBe(3);
    expect(now(rg, 'ann')).toBe(rg.u.liveTick());
    expect(now(rg, 'goal-2')).toBeGreaterThan(now(rg, 'goal-1'));
    expect(['ann', 'goal-1', 'goal-2'].map((who) => rg.u.pilots.get(who)!.vesselId)).toEqual(['hand', 'first', 'second']);
    // (And the player takes the hand off without a goal ending.)
    expect(rg.u.leave('ann').ok).toBe(true);
    rg.wait(20);
    expect(['goal-1', 'goal-2'].map((who) => rateOf(rg, who))).toEqual([10, 50]);
  });

  it('go on while the page is closed and over a restart of the server; the player comes back to all three ships', async () => {
    const rg = await threeShips();
    warp(rg, 'goal-1', 10);
    warp(rg, 'goal-2', 50);
    rg.wait(5);
    const at = now(rg, 'goal-2');
    offline(rg, 'ann');
    expect(rg.u.pilots.has('ann')).toBe(false);
    restart(rg);
    rg.wait(rg.u.rules.disconnect.reconnectGrace + 60);
    expect([...rg.u.pilots.keys()].sort()).toEqual(['goal-1', 'goal-2']);
    expect(['goal-1', 'goal-2'].map((who) => rg.u.pilots.get(who)!.vesselId)).toEqual(['first', 'second']);
    expect(['goal-1', 'goal-2'].map((who) => rateOf(rg, who))).toEqual([10, 50]);
    expect(now(rg, 'goal-2')).toBeGreaterThan(at + 50 * 60 * TPS);
    fly(rg, 'ann', 'hand');
    // (To take another seat is to leave the one she has.)
    expect(rg.u.attach('ann', 'first').ok).toBe(true);
    expect([rg.u.pilots.get('ann')!.vesselId, rg.u.vessel('hand')!.status]).toEqual(['first', 'passive']);
    expect(shipsOf(rg.u, 'ann', []).ships.map((s) => s.craftId).sort()).toEqual(['first', 'hand', 'second']);
  });

  it('have the allowance of a pilot each: a goal that asks too much of time is told so, its owner is not', async () => {
    const rg = await threeShips();
    let last = warp(rg, 'goal-1', 10);
    for (let i = 0; i < 200 && last.ok; i++) last = warp(rg, 'goal-1', i % 2 ? 10 : 50);
    expect(last.ok).toBe(false);
    expect(warp(rg, 'ann', 10)).toMatchObject({ ok: true });
    expect(warp(rg, 'goal-2', 10)).toMatchObject({ ok: true });
  });

  it('are one player to the others: the list of pilots has them once, and nobody is a goal\'s friend', async () => {
    const rg = await threeShips();
    rg.u.connect('bob', 'BOB');
    ship(rg, 'bobs', 'bob', circular(rg.mu, 12_000_000, 2, 1, 1));
    expect(rosterOf(rg.u, 'bob').entries.map((e) => [e.accountId, e.vesselId])).toEqual([['ann', 'hand']]);
    expect(rosterOf(rg.u, 'ann').entries.map((e) => e.accountId)).toEqual(['bob']);
    expect(rg.u.timeRequest('goal-1', now(rg, 'goal-1'), { kind: 'link', accountId: 'bob' }).ok).toBe(false);
    // A goal's name written into a message by hand is nobody's: nobody could ever answer.
    fly(rg, 'bob', 'bobs');
    for (const request of [{ kind: 'link' as const }, { kind: 'invite' as const }, { kind: 'meet' as const, atTick: now(rg, 'bob') + 60 * TPS }]) {
      const answer = rg.u.timeRequest('bob', now(rg, 'bob'), { ...request, accountId: 'goal-1' });
      expect(answer, request.kind).toMatchObject({ ok: false });
      expect(answer.reason, request.kind).not.toContain('goal-1');
    }
    expect(pick(rg.effects(), 'prompt')).toEqual([]);
    rg.u.leave('ann');
    expect(rosterOf(rg.u, 'bob').entries.map((e) => [e.accountId, e.vesselId])).toEqual([['ann', null]]);
  });

  it('on one clock each is told by the ship they fly: one that is flying is not idle because its owner is away', async () => {
    const rg = await threeShips();
    const members = () => clockMessageOf(rg.u, 'ann', 'live')!.clock.members.map((m) => [m.accountId, m.vesselId, m.idle]);
    expect(members()).toEqual([['ann', 'hand', false], ['ann', 'first', false], ['ann', 'second', false]]);
    offline(rg, 'ann');
    rg.u.noteInput('goal-1', now(rg, 'goal-1'));
    expect(members()).toContainEqual(['ann', 'first', false]);
  });

  it('wait for a pad each: a launch of one takes neither the seat nor the place of the other', async () => {
    const rg = await rig();
    const { siteId: site, padId: pad } = [...padsOf(rg.u).values()].find((p) => p.class === 'light')!;
    const launch = (who: string, reqId: number) => rg.u.spawn(who, reqId, { vehicleId: LIGHT_FACTS.vehicleId, name: who, site, pad, slot: { kind: 'live' } }, LIGHT_FACTS);
    rg.u.connect('ann', 'ANN');
    openGoal(rg.u, 'goal-1', 'ann');
    const [mine, theirs] = [launch('ann', 1), launch('goal-1', 1)];
    if (mine.state !== 'seated' || theirs.state !== 'seated') throw new Error('a pad each was free');
    expect([rg.u.pilots.get('ann')!.vesselId, rg.u.pilots.get('goal-1')!.vesselId]).toEqual([mine.vesselId, theirs.vesselId]);
    // Ann's page closes before she touched anything: her rocket goes to the hangar, the goal's stands.
    rg.u.flownTo('goal-1');
    rg.u.socketLost('ann');
    rg.wait(rg.u.rules.pads.disconnectGrace + 1);
    expect([rg.u.vessels.has(mine.vesselId), rg.u.vessels.has(theirs.vesselId)]).toEqual([false, true]);
  });

  it('a goal that is done leaves its ship parked and its owner online', async () => {
    const rg = await threeShips();
    expect(endSeat(rg.u, 'goal-1', false)).toMatchObject({ ok: true });
    rg.wait(1);
    expect(rg.u.pilots.has('goal-1')).toBe(false);
    expect(rg.u.vessel('first')).toMatchObject({ status: 'passive', crafts: [{ ownerId: 'ann' }] });
    expect(rg.u.pilots.get('ann')).toMatchObject({ connected: true, vesselId: 'hand' });
  });

  it('beside each other in one island: the stick of one is not in the hand of the other', async () => {
    const rg = await hostRig();
    rg.ship('hand', 'ann');
    rg.ship('first', 'ann', { x: 0, y: 200, z: 0 });
    rg.seat('ann', 'hand');
    openGoal(rg.u, 'goal-1', 'ann');
    expect(rg.u.attach('goal-1', 'first')).toMatchObject({ ok: true });
    rg.run(5);
    expect(rg.u.vessel('first')!.islandId).toBe(rg.u.vessel('hand')!.islandId);
    const throttle = (vesselId: string, to: number) => ({ kind: 'controls' as const, vesselId, controls: wireExact({ throttle: to }), sasHold: null });
    expect(rg.host.input('goal-1', throttle('first', 1)).acceptance.accepted).toBe(true);
    rg.host.input('ann', throttle('first', 0));
    rg.run(1);
    const island = rg.island('first')!;
    expect(island.seatOf('goal-1')).toMatchObject({ vesselId: 'first', controls: { throttle: 1 } });
    expect(island.seatOf('ann')).toMatchObject({ vesselId: 'hand', controls: { throttle: 0 } });
  });

  it.each([true, false])('what a goal does is not kept in the server\'s memory for somebody who reads it (somebody beside it: %s)', async (company) => {
    const rg = await hostRig();
    const feed = new HostMessages(rg.host);
    const stream = feed.stream as unknown as { feeds: Map<string, unknown>; logs: Map<string, { pending: unknown[]; written: unknown[]; controls: { items: unknown[] }; ops: { items: unknown[] } }> };
    rg.ship('first', 'ann');
    rg.u.account('ann');
    openGoal(rg.u, 'goal-1', 'ann');
    expect(rg.u.attach('goal-1', 'first')).toMatchObject({ ok: true });
    if (company) {
      rg.ship('hand', 'bob', { x: 0, y: 200, z: 0 });
      rg.seat('bob', 'hand');
    }
    rg.run(0.1);
    for (let i = 0; i < 300; i++) {
      expect(rg.host.input('goal-1', { kind: 'controls', vesselId: 'first', controls: wireExact({ pitch: i % 2 ? 0.5 : -0.5 }), sasHold: null }).acceptance).toMatchObject({ accepted: true });
      rg.run(1 / 30);
      if (!company) continue;
      feed.take('bob');
      feed.stream.durable('bob');
    }
    const held = (): number => Math.max(0, ...[...stream.logs.values()].flatMap((l) => [l.pending.length, l.written.length, l.controls.items.length, l.ops.items.length]));
    expect([...stream.feeds.keys()]).toEqual(company ? ['bob'] : []);
    expect(held()).toBeLessThan(20);
    endSeat(rg.u, 'goal-1', false);
    rg.run(1);
    expect([...stream.feeds.keys()]).toEqual(company ? ['bob'] : []);
  });
});

describe('two ships that hang together, one flown by a goal', () => {
  /** Ann's `kestrel` docked to `heron` of `owner`, a goal of Ann's at the one and `mate` at the other. */
  async function pair(owner: string, mate: string): Promise<Rig> {
    const rg = await rig(LENT);
    const s = circular(rg.mu, 12_000_000);
    ship(rg, 'kestrel', 'ann', s);
    ship(rg, 'heron', owner, beside(s, { x: 1000, y: 0, z: 0 }));
    rg.u.connect('ann', 'ANN');
    openGoal(rg.u, 'goal-1', 'ann');
    rg.u.attach('goal-1', 'kestrel');
    fly(rg, mate, 'heron');
    const [a, b] = [rg.u.islandOf('kestrel')!, rg.u.islandOf('heron')!];
    if (a.id !== b.id) {
      rg.u.decideMerge(a.id, b.id, a.tick);
      rg.u.completeMerge(a.id, b.id);
    }
    const both = rg.u.dock('kestrel', 'heron')!;
    both.integrated = both.inContact = false;
    // (Off the live clock, whose rate nobody changes.)
    rg.effects();
    return rg;
  }

  it('it never has to ask its own owner', async () => {
    const rg = await pair('ann', 'ann');
    expect(warp(rg, 'goal-1', 10)).toMatchObject({ ok: true });
    rg.wait(20);
    expect([rateOf(rg, 'goal-1'), rateOf(rg, 'ann')]).toEqual([10, 10]);
    expect(rg.u.pilots.get('ann')!.clockId).toBe(rg.u.pilots.get('goal-1')!.clockId);
  });

  it('the others see its owner at the helm', async () => {
    const rg = await pair('bob', 'bob');
    rg.u.leave('bob');
    const host = new UniverseHost({ universe: rg.u, terrain: flatTerrain(rg.defs) });
    const id = rg.u.pilots.get('goal-1')!.vesselId!;
    expect(assemblyViewOf(host, id)!.helm).toMatchObject({ accountId: 'ann', callsign: 'ANN' });
  });

  it('it asks a friend aboard, and one who says nothing has not agreed: the clock stays as it is', async () => {
    const rg = await pair('bob', 'bob');
    rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'link', accountId: 'bob' });
    const link = pick(rg.effects(), 'prompt').find((p) => p.accountId === 'bob')!;
    expect(rg.u.timeRequest('bob', now(rg, 'bob'), { kind: 'reply', proposalId: link.proposalId, accept: true })).toMatchObject({ ok: true });
    // (Bob has not touched a key for so long that a friend's own question would pass.)
    rg.wait(rg.u.rules.time.idleTime + 1);
    warp(rg, 'goal-1', 10);
    expect(pick(rg.effects(), 'prompt').map((p) => p.accountId)).toContain('bob');
    rg.wait(60);
    expect(rateOf(rg, 'bob')).toBe(1);
    // Asked again and answered, it goes.
    rg.effects();
    const asked = warp(rg, 'goal-1', 10);
    const again = pick(rg.effects(), 'prompt').find((p) => p.accountId === 'bob');
    expect(again, JSON.stringify(asked)).toBeDefined();
    expect(rg.u.timeRequest('bob', now(rg, 'bob'), { kind: 'reply', proposalId: again!.proposalId, accept: true })).toMatchObject({ ok: true });
    rg.wait(5);
    expect([rateOf(rg, 'goal-1'), rateOf(rg, 'bob')]).toEqual([10, 10]);
  });
});

const CREW: Crew = { format: 1, id: 'crew-1', name: 'Moon Crew', members: { ann: 'lead', bob: 'member' }, invited: {} };
const OTHERS: Crew = { format: 1, id: 'crew-2', name: 'Others', members: { cat: 'lead' }, invited: {} };

/** Ann and Bob are a crew, Cat is a stranger, Dan is Ann's friend and in no crew with her. */
async function people(): Promise<Rig> {
  const rg = await rig();
  rg.u.crews = crewsOf([CREW, OTHERS]);
  for (const id of ['ann', 'bob', 'cat', 'dan']) rg.u.connect(id, id.toUpperCase());
  rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'link', accountId: 'dan' });
  const link = pick(rg.effects(), 'prompt')[0]!;
  rg.u.timeRequest('dan', rg.u.liveTick(), { kind: 'reply', proposalId: link.proposalId, accept: true });
  return rg;
}

const USE: Deed[] = ['board', 'dock'];
const TAKE: Deed[] = ['drive', 'tow', 'latch', 'lift', 'bringHome', 'engageGoal', 'pumpOut', 'part'];
const EDIT: Deed[] = ['rename', 'changeAccess', 'changeOwner', 'scrap', 'build'];

describe('what may be done with a craft', () => {
  it('by its owner, somebody of the crew, a friend and a stranger: each deed on each kind of owner', async () => {
    const rg = await people();
    const structure = Object.values(rg.defs.vehicles).find((v) => v.kind === 'structure')?.id;
    const at = (i: number) => circular(rg.mu, 8_000_000 + i * 500_000, 0.2 + i * 0.2, i, i);
    ship(rg, 'own', 'ann', at(0));
    ship(rg, 'open', 'ann', at(1), undefined, { access: { use: 'anyone', take: 'anyone', edit: 'owner' } });
    ship(rg, 'shut', 'ann', at(2), undefined, { access: { use: 'owner', take: 'owner', edit: 'owner' } });
    ship(rg, 'crews', 'crew-1', at(3));
    ship(rg, 'worlds', WORLD_OWNER, at(4));
    ship(rg, 'nobodys', null, at(5));
    ship(rg, 'house', 'ann', at(6), undefined, structure ? { vehicleId: structure } : { access: { use: 'anyone', take: 'crew', edit: 'crew' } });
    const allowed = (who: AccountId, id: string): Deed[] => {
      const { rec, craft: c } = findCraft(rg.u, id)!;
      return DEEDS.filter((deed) => may(rg.u, who, deed, rec, c)).sort();
    };
    const all = [...USE, ...TAKE, ...EDIT].sort();
    expect(all).toEqual([...DEEDS].sort());
    const flown = [...USE, ...TAKE].sort();
    const table = (id: string) => Object.fromEntries(['ann', 'bob', 'cat', 'dan'].map((who) => [who, allowed(who, id)]));
    expect(table('own')).toEqual({ ann: all, bob: flown, cat: [], dan: [] });
    expect(table('open')).toEqual({ ann: all, bob: flown, cat: flown, dan: flown });
    expect(table('shut')).toEqual({ ann: all, bob: [], cat: [], dan: [] });
    expect(table('crews')).toEqual({ ann: all, bob: flown, cat: [], dan: [] });
    expect(table('worlds')).toEqual({ ann: flown, bob: flown, cat: flown, dan: flown });
    expect(table('nobodys')).toEqual({ ann: flown, bob: flown, cat: flown, dan: flown });
    expect(table('house')).toEqual({ ann: all, bob: all, cat: [...USE].sort(), dan: [...USE].sort() });
  });

  it('a seat: the crew flies it and it stays the owner\'s, a stranger is refused, the world\'s stays the world\'s, what nobody owns is the taker\'s', async () => {
    const rg = await people();
    const at = (i: number) => circular(rg.mu, 8_000_000 + i * 500_000, 0.2 + i * 0.2, i, i);
    ship(rg, 'own', 'ann', at(0));
    ship(rg, 'worlds', WORLD_OWNER, at(1));
    ship(rg, 'nobodys', null, at(2));
    const owner = (id: string) => findCraft(rg.u, id)!.craft.ownerId;
    for (const who of ['cat', 'dan']) expect(rg.u.attach(who, 'own')).toMatchObject({ ok: false });
    expect(rg.u.attach('bob', 'own')).toMatchObject({ ok: true });
    expect(owner('own')).toBe('ann');
    expect(slotsUsed(rg.u, 'bob')).toBe(0);
    rg.wait(5);
    rg.u.leave('bob');
    rg.wait(5);
    expect(rg.u.attach('ann', 'own')).toMatchObject({ ok: true });
    expect(rg.u.attach('cat', 'worlds')).toMatchObject({ ok: true });
    expect([owner('worlds'), slotsUsed(rg.u, 'cat')]).toEqual([WORLD_OWNER, 0]);
    rg.u.leave('cat');
    rg.wait(5);
    expect(owner('worlds')).toBe(WORLD_OWNER);
    expect(rg.u.attach('cat', 'nobodys')).toMatchObject({ ok: true });
    expect([owner('nobodys'), slotsUsed(rg.u, 'cat')]).toEqual(['cat', 1]);
  });

  it('past its date it is whoever\'s comes, and its owner is told so; until then it is not', async () => {
    const rg = await people();
    ship(rg, 'left', 'ann', circular(rg.mu, 9_000_000));
    offline(rg, 'ann');
    // (Nobody looks at the dates while nobody comes: the craft is judged by its date, not by the last sweep.)
    rg.time.advance((rg.u.rules.expiry.craftRetention - 3600) * 1000);
    rg.u.lastSweepWallMs = rg.u.wall;
    rg.u.connect('eve', 'EVE');
    expect(rg.u.attach('eve', 'left').ok).toBe(false);
    rg.time.advance(7200 * 1000);
    rg.u.lastSweepWallMs = rg.u.wall;
    expect(rg.u.attach('eve', 'left')).toMatchObject({ ok: true });
    expect(findCraft(rg.u, 'left')!.craft.ownerId).toBe('eve');
    expect(rg.u.removedWhileAway('ann')).toMatchObject([{ craftId: 'left', reason: 'expired' }]);
  });

  it('the world\'s things and a crew\'s are not lost to a date, and an account that never comes back does not keep them', async () => {
    const rg = await people();
    ship(rg, 'worlds', WORLD_OWNER, circular(rg.mu, 9_000_000));
    ship(rg, 'crews', 'crew-1', circular(rg.mu, 9_500_000, 0.9, 1, 1));
    for (const id of ['ann', 'cat', 'dan']) offline(rg, id);
    rg.wait((rg.u.rules.expiry.craftRetention * 3) / 2);
    sweep(rg.u);
    // (Bob is online: the crew's ship is kept by him.)
    expect(['worlds', 'crews'].map((id) => findCraft(rg.u, id)?.craft.ownerId)).toEqual([WORLD_OWNER, 'crew-1']);
    offline(rg, 'bob');
    rg.wait(rg.u.rules.expiry.craftRetention + 2 * 86400);
    rg.u.connect('eve', 'EVE');
    expect(rg.u.attach('eve', 'crews').ok).toBe(true);
    expect(['worlds', 'crews'].map((id) => findCraft(rg.u, id)?.craft.ownerId)).toEqual([WORLD_OWNER, 'eve']);
    expect(rg.u.accounts.has(WORLD_OWNER)).toBe(false);
  });
});

describe('an owner somebody writes into a message', () => {
  const row = (rg: Rig, id: string): string => JSON.stringify(findCraft(rg.u, id)!.rec.crafts);

  it('is theirs or a crew they are in, and nothing else; a refusal changes nothing of what came with it', async () => {
    const rg = await people();
    ship(rg, 'own', 'ann', circular(rg.mu, 9_000_000));
    const before = row(rg, 'own');
    for (const owner of [WORLD_OWNER, 'bob', 'crew-2', 'nobody-knows', 'goal-1', '']) {
      expect(editCraft(rg.u, 'ann', 'own', { owner, name: 'Renamed', access: { use: 'anyone', take: 'anyone', edit: 'anyone' as never } }), owner).toMatchObject({ ok: false });
      expect(row(rg, 'own'), owner).toBe(before);
    }
    for (const who of ['bob', 'cat', 'dan']) for (const owner of [who, 'crew-1', undefined]) expect(editCraft(rg.u, who, 'own', { name: 'Mine now', ...(owner === undefined ? {} : { owner }) })).toMatchObject({ ok: false });
    expect(row(rg, 'own')).toBe(before);
    expect(editCraft(rg.u, 'ann', 'own', { name: ' Kestrel ' })).toEqual({ ok: true });
    expect(findCraft(rg.u, 'own')!.craft).toMatchObject({ name: 'Kestrel', ownerId: 'ann' });
  });

  it('makes nobody the owner of the world\'s things, nor of what has to be taken first', async () => {
    const rg = await people();
    ship(rg, 'worlds', WORLD_OWNER, circular(rg.mu, 9_000_000));
    ship(rg, 'nobodys', null, circular(rg.mu, 9_500_000, 0.9, 1, 1));
    for (const change of [{ owner: 'ann' }, { name: 'Ann was here' }]) {
      expect(editCraft(rg.u, 'ann', 'worlds', change)).toEqual({ ok: false, reason: 'It is not yours to change' });
      expect(editCraft(rg.u, 'ann', 'nobodys', change)).toEqual({ ok: false, reason: 'It is nobody\'s: take it first' });
    }
    expect(rg.u.abandon('ann', 'worlds', true)).toBe(false);
    expect(findCraft(rg.u, 'worlds')!.craft).toMatchObject({ ownerId: WORLD_OWNER, name: 'worlds' });
  });

  it('a ship given to the crew is flown by the crew, still counts for the giver, and can be taken back; so after a restart', async () => {
    const rg = await people();
    ship(rg, 'own', 'ann', circular(rg.mu, 9_000_000));
    expect(editCraft(rg.u, 'ann', 'own', { owner: 'crew-1' })).toEqual({ ok: true });
    restart(rg);
    expect([slotsUsed(rg.u, 'ann'), slotsUsed(rg.u, 'bob')]).toEqual([1, 0]);
    rg.u.connect('bob', 'BOB');
    expect(rg.u.attach('bob', 'own')).toMatchObject({ ok: true });
    rg.u.leave('bob');
    expect(editCraft(rg.u, 'bob', 'own', { owner: 'bob' })).toMatchObject({ ok: false });
    expect(editCraft(rg.u, 'ann', 'own', { owner: 'ann' })).toEqual({ ok: true });
    expect(findCraft(rg.u, 'own')!.craft).toMatchObject({ ownerId: 'ann' });
    expect(slotsUsed(rg.u, 'ann')).toBe(1);
  });

  it('another lead who takes a ship of the crew has it on their own quota, the giver\'s is free again, and a full quota takes none', async () => {
    const rg = await people();
    rg.u.crews = crewsOf([{ ...CREW, members: { ann: 'lead', bob: 'lead' } }, OTHERS]);
    const at = (i: number) => circular(rg.mu, 8_000_000 + i * 200_000, 0.1 * i, i, i);
    ship(rg, 'own', 'ann', at(0));
    editCraft(rg.u, 'ann', 'own', { owner: 'crew-1' });
    const used = () => [slotsUsed(rg.u, 'ann'), slotsUsed(rg.u, 'bob')];
    expect(used()).toEqual([1, 0]);
    expect(editCraft(rg.u, 'bob', 'own', { owner: 'bob' })).toEqual({ ok: true });
    expect(used()).toEqual([0, 1]);
    // (Ships of the crew of which nobody knows who placed them count for the first who gives or takes them.)
    const most = rg.u.rules.expiry.shipSlots;
    for (let i = 1; i <= most; i++) ship(rg, `crews-${i}`, 'crew-1', at(i));
    expect(used()).toEqual([0, 1]);
    const answers = Array.from({ length: most }, (_, i) => editCraft(rg.u, 'bob', `crews-${i + 1}`, { owner: 'bob' }).ok);
    expect(answers.filter((ok) => ok).length).toBe(most - 1);
    expect(used()).toEqual([0, most]);
    expect(findCraft(rg.u, `crews-${most}`)!.craft.ownerId).toBe('crew-1');
    restart(rg);
    expect(used()).toEqual([0, most]);
  });

  it('the end of a crew\'s ship is told to the crew and to no stranger', async () => {
    const rg = await hostRig();
    rg.u.crews = crewsOf([CREW, OTHERS]);
    const feed = new HostMessages(rg.host);
    for (const who of ['bob', 'cat']) rg.u.connect(who, who.toUpperCase());
    rg.ship('crews', 'crew-1');
    rg.seat('ann', 'crews');
    rg.run(1);
    rg.u.remove('crews', 'lost', true);
    rg.run(1);
    const told = (who: string) => feed.take(who).filter((m) => m.type === 'event' && m.event.type === 'vesselRemoved').length;
    expect(['ann', 'bob', 'cat'].map(told)).toEqual([1, 1, 0]);
  });

  it('a ship of the crew is scrapped by a lead and by nobody else, and whoever placed it has the slot back', async () => {
    const rg = await people();
    ship(rg, 'own', 'ann', circular(rg.mu, 9_000_000));
    editCraft(rg.u, 'ann', 'own', { owner: 'crew-1' });
    for (const who of ['bob', 'cat', 'dan']) expect(rg.u.abandon(who, 'own', true), who).toBe(false);
    expect(rg.u.abandon('ann', 'own', true)).toBe(true);
    expect(rg.u.vessels.has('own')).toBe(false);
    expect(slotsUsed(rg.u, 'ann')).toBe(0);
  });
});

describe('where a craft is', () => {
  /** Every craft of every row is at one place, and the place the directory names is the row that lists it. */
  function check(rg: Rig, after: string): void {
    const listed = new Map<string, string>();
    for (const rec of rg.u.vessels.values()) {
      if (rec.status === 'tombstone') continue;
      for (const c of rec.crafts) {
        expect(listed.has(c.craftId), `${after}: ${c.craftId} is in two vessels`).toBe(false);
        listed.set(c.craftId, rec.id);
      }
      expect(rg.u.carriers.crafts({ kind: 'vessel', vesselId: rec.id }), after).toEqual(rec.crafts.map((c) => c.craftId).sort());
    }
    expect([...rg.u.carriers.all()].sort(), after).toEqual([...listed.keys()].sort());
    for (const [id, vesselId] of listed) expect(rg.u.carriers.of(id), after).toEqual({ kind: 'vessel', vesselId });
    expect(pick(rg.effects(), 'log').filter((e) => e.what === 'carrier'), after).toEqual([]);
  }

  it.each([1, 2, 3])('through 200 docks, undocks, takings, scraps and restarts, seed %i: always in one place', async (seed) => {
    const rg = await rig(LENT);
    let s = seed * 7919;
    const next = (n: number): number => (s = (s * 48271) % 2147483647) % n;
    const some = <T>(list: readonly T[]): T | undefined => (list.length > 0 ? list[next(list.length)] : undefined);
    const start = circular(rg.mu, 12_000_000);
    const pilots = ['ann', 'bob', 'cat'];
    for (const who of pilots) rg.u.connect(who, who.toUpperCase());
    for (const [i, who] of pilots.entries()) for (let k = 0; k < 3; k++) ship(rg, `${who}-${k}`, k === 2 ? null : who, beside(start, { x: 1000 * (i * 3 + k), y: 0, z: 0 }));
    const done = { docked: 0, parted: 0, taken: 0, scrapped: 0, restarts: 0 };
    check(rg, 'start');
    for (let i = 0; i < 200; i++) {
      const rows = [...rg.u.vessels.values()].filter((r) => r.status !== 'tombstone');
      const act = next(12);
      if (act < 5) {
        const inIslands = rows.filter((r) => r.islandId !== null);
        const a = some(inIslands);
        const b = some(inIslands);
        if (!a || !b || a === b) continue;
        const [x, y] = [rg.u.islandOf(a.id), rg.u.islandOf(b.id)];
        if (!x || !y || x.clockId !== y.clockId) continue;
        for (const island of new Set([x, y])) coastIsland(rg, island.id, 0);
        if (x !== y && rg.u.decideMerge(x.id, y.id, x.tick)) rg.u.completeMerge(x.id, y.id);
        const pair = rg.u.dock(a.id, b.id);
        if (pair) {
          pair.integrated = pair.inContact = false;
          done.docked++;
        }
      } else if (act < 7) {
        const rec = some(rows.filter((r) => r.crafts.length > 1 && r.islandId !== null));
        if (!rec) continue;
        const cut = 1 + next(rec.crafts.length - 1);
        const at = { r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } };
        const pieces = [rec.crafts.slice(0, cut), rec.crafts.slice(cut)].map((crafts, k) => ({ craftIds: crafts.map((c) => c.craftId), bodyId: rec.bodyId, landed: false, ...beside(at, { x: k * 1000, y: 0, z: 0 }), radius: 5, massKg: 10_000 }));
        const parts = rg.u.undock(rec.id, pieces);
        for (const p of parts) p.integrated = false;
        if (parts.length > 0) done.parted++;
      } else if (act < 10) {
        const who = some(pilots)!;
        const pilot = rg.u.pilots.get(who);
        if (pilot && pilot.vesselId !== null) rg.u.leave(who);
        if (!rg.u.pilots.has(who)) rg.u.connect(who, who.toUpperCase());
        const rec = some(rows);
        if (rec && rg.u.attach(who, rec.id).ok) done.taken++;
      } else if (act === 10) {
        const who = some(pilots)!;
        const mine = some(rows.flatMap((r) => r.crafts).filter((c) => c.ownerId === who));
        if (mine && next(3) === 0 && rg.u.abandon(who, mine.craftId, true)) {
          done.scrapped++;
          ship(rg, `new-${i}`, null, beside(start, { x: 20_000 + i * 1000, y: 0, z: 0 }));
        }
      } else {
        rg.effects();
        restart(rg);
        for (const who of pilots) if (rg.u.pilots.has(who)) rg.u.connect(who, who.toUpperCase());
        done.restarts++;
      }
      rg.wait(0.5);
      check(rg, `step ${i}`);
    }
    // (The walk went where it was meant to go.)
    for (const [what, n] of Object.entries(done)) expect(n, what).toBeGreaterThan(0);
  });

  it('a craft two vessels name is where it was said last, and the operator is told', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 9_000_000));
    rg.effects();
    rg.u.addPassive({ id: 'b', kind: 'assembly', crafts: [craft('b', 'ann'), craft('a', 'ann')], tick: rg.u.liveTick(), bodyId: rg.earth, landed: false, ...circular(rg.mu, 9_500_000, 0.9, 1, 1), radius: 5, massKg: 10_000 });
    expect(rg.u.carriers.of('a')).toEqual({ kind: 'vessel', vesselId: 'b' });
    expect(pick(rg.effects(), 'log').filter((e) => e.what === 'carrier').length).toBe(1);
  });
});
