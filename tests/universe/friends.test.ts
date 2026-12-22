/**
 * What brings two pilots together: the list of who is online, the invitation of a pilot who is behind, and the news
 * everybody is told.
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import type { PilotPlace } from '@/core/contracts/net';
import { spanText, whenText } from '@/core/spans';
import { promptsOf } from '@/universe/messages';
import { LobbyNews } from '@/universe/news';
import { pilotFactsOf, rosterOf, type PilotFacts } from '@/universe/pilotList';
import { circular, fly, LIGHT_FACTS, pick, rig, ship, TPS, type Rig } from './fixtures';

/** Ann and Bob in orbit, an eighth of a turn apart, on the live clock. */
async function pair(): Promise<Rig> {
  const rg = await rig();
  ship(rg, 'kestrel', 'ann', circular(rg.mu, 7_000_000));
  ship(rg, 'heron', 'bob', circular(rg.mu, 7_000_000, 0.5, 0, 0.8));
  fly(rg, 'ann', 'kestrel');
  fly(rg, 'bob', 'heron');
  rg.effects();
  return rg;
}

const clockOf = (rg: Rig, accountId: string) => rg.u.clocks.get(rg.u.pilots.get(accountId)!.clockId!)!;
const ask = (rg: Rig, accountId: string, request: Parameters<Rig['u']['timeRequest']>[2]) => rg.u.timeRequest(accountId, rg.u.tickOf(clockOf(rg, accountId)), request);
/** `accountId` goes `seconds` ahead of everybody. */
const goAhead = (rg: Rig, accountId: string, seconds: number): void => {
  expect(ask(rg, accountId, { kind: 'jumpToTick', tick: rg.u.tickOf(clockOf(rg, accountId)) + seconds * TPS })).toMatchObject({ ok: true });
  rg.effects();
};
const tickGap = (rg: Rig, a: string, b: string): number => rg.u.tickOf(clockOf(rg, a)) - rg.u.tickOf(clockOf(rg, b));

describe('the pilot list', () => {
  it('names who is online, what they fly, where they are and how far their clock is from the reader; who left is not in it', async () => {
    const rg = await pair();
    rg.u.connect('cat', 'CAT');
    const site = Object.values(rg.defs.sites).find((s) => s.bodyId === rg.earth && s.pads.some((p) => p.class === 'light'))!;
    rg.u.connect('dan', 'DAN');
    rg.u.spawn('dan', 1, { vehicleId: LIGHT_FACTS.vehicleId, name: 'Finch', site: site.id, pad: site.pads.find((p) => p.class === 'light')!.id, slot: { kind: 'live' } }, LIGHT_FACTS);
    goAhead(rg, 'bob', 720);
    const list = rosterOf(rg.u, 'ann').entries;
    expect(list.map((e) => [e.callsign, e.place, e.shipName, e.bodyId])).toEqual([
      ['BOB', 'orbit', 'heron', rg.earth],
      ['CAT', 'menu', null, null],
      ['DAN', 'pad', 'Finch', rg.earth],
    ]);
    expect(list[0]!.timeOffset / TPS).toBeCloseTo(720, 0);
    expect(list[0]!.clockId).toBe(clockOf(rg, 'bob').id);
    expect(list[2]).toMatchObject({ siteId: site.id, clockId: 'live', timeOffset: 0 });
    // The other way round.
    expect(rosterOf(rg.u, 'bob').entries.find((e) => e.callsign === 'ANN')!.timeOffset / TPS).toBeCloseTo(-720, 0);
    // A link that blinks is not somebody leaving; one that stays down is.
    rg.u.socketLost('bob');
    rg.wait(5);
    expect(rosterOf(rg.u, 'ann').entries.map((e) => e.callsign)).toContain('BOB');
    rg.wait(20);
    expect(rosterOf(rg.u, 'ann').entries.map((e) => e.callsign)).not.toContain('BOB');
  });

  it('says times in plain words', () => {
    expect([0.4, 40, 59.7, 725, 12_000, 40_000, 187_200, 40 * 86400].map(spanText)).toEqual(['less than 1 s', '40 s', '1 min', '12 min', '3 h 20 min', '11 h', '2 days 4 h', '40 days']);
    expect(spanText(3 * 365.25 * 86400)).toBe('3 years');
    expect([whenText(true, 0), whenText(false, 720 * TPS), whenText(false, -1980 * TPS)]).toEqual(['now', '12 min ahead', '33 min behind']);
  });
});

describe('an invitation', () => {
  it('asks a pilot who is behind; accepting it puts both on one clock at one tick, and the inviter is told', async () => {
    const rg = await pair();
    goAhead(rg, 'bob', 1200);
    const asked = ask(rg, 'bob', { kind: 'invite', accountId: 'ann' });
    expect(asked).toMatchObject({ ok: true });
    expect(promptsOf(rg.u, 'ann').prompts).toEqual([expect.objectContaining({ id: asked.proposalId, kind: 'invite', fromCallsign: 'BOB', text: 'BOB invites you to their time, 20 min ahead' })]);
    rg.wait(20);
    rg.effects();
    expect(ask(rg, 'ann', { kind: 'reply', proposalId: asked.proposalId!, accept: true })).toMatchObject({ ok: true });
    expect(clockOf(rg, 'ann')).toBe(clockOf(rg, 'bob'));
    expect(tickGap(rg, 'ann', 'bob')).toBe(0);
    expect(promptsOf(rg.u, 'ann').prompts).toEqual([]);
    const effects = rg.effects();
    expect(pick(effects, 'prompt').map((e) => e.accountId)).toEqual(['ann']);
    expect(pick(effects, 'notice').find((n) => n.accountIds.includes('bob'))?.text).toBe('ANN has joined your time');
  });

  it('takes the invited pilot right beside the inviter, and past the wait after an earlier join', async () => {
    const rg = await rig();
    const there = circular(rg.mu, 7_000_000);
    ship(rg, 'kestrel', 'ann', there);
    ship(rg, 'heron', 'bob', { r: { ...there.r, x: there.r.x + 400 }, v: there.v });
    fly(rg, 'ann', 'kestrel');
    fly(rg, 'bob', 'heron');
    goAhead(rg, 'bob', 60);
    rg.u.account('ann').cooldowns.set('join', rg.u.up + 60_000);
    expect(ask(rg, 'ann', { kind: 'jumpToClock', clockId: clockOf(rg, 'bob').id }).reason).toMatch(/if they invite you$/);
    rg.u.account('ann').cooldowns.clear();
    expect(ask(rg, 'ann', { kind: 'jumpToClock', clockId: clockOf(rg, 'bob').id }).reason).toBe("You would arrive right beside BOB's heron: its pilot has to invite you");
    const asked = ask(rg, 'bob', { kind: 'invite', accountId: 'ann' });
    expect(ask(rg, 'ann', { kind: 'reply', proposalId: asked.proposalId!, accept: true })).toMatchObject({ ok: true });
    expect(tickGap(rg, 'ann', 'bob')).toBe(0);
  });

  it('that cannot be taken yet stays open with its reason, and the inviter is told once', async () => {
    const rg = await pair();
    goAhead(rg, 'bob', 1200);
    const asked = ask(rg, 'bob', { kind: 'invite', accountId: 'ann' });
    rg.u.vessel('kestrel')!.integrated = true;
    rg.effects();
    for (let i = 0; i < 2; i++) expect(ask(rg, 'ann', { kind: 'reply', proposalId: asked.proposalId!, accept: true })).toMatchObject({ ok: false, reason: 'Only a coasting vessel can jump' });
    expect(pick(rg.effects(), 'notice').map((n) => n.text)).toEqual(['ANN wants to join you and cannot yet: Only a coasting vessel can jump']);
    rg.u.vessel('kestrel')!.integrated = false;
    expect(ask(rg, 'ann', { kind: 'reply', proposalId: asked.proposalId!, accept: true })).toMatchObject({ ok: true });
  });

  it('is refused with a sentence where it makes no sense, and is not a way to pester: it lapses, and the next one waits', async () => {
    const rg = await pair();
    rg.u.connect('cat', 'CAT');
    expect(ask(rg, 'bob', { kind: 'invite', accountId: 'ann' }).reason).toBe('ANN is at your time already');
    expect(ask(rg, 'bob', { kind: 'invite', accountId: 'cat' }).reason).toBe('CAT is not flying');
    expect(ask(rg, 'bob', { kind: 'invite', accountId: 'nobody' }).reason).toBe('That pilot is not online');
    goAhead(rg, 'bob', 1200);
    expect(ask(rg, 'ann', { kind: 'invite', accountId: 'bob' }).reason).toBe('BOB is ahead of you: join them instead');
    rg.wait(11);
    expect(ask(rg, 'bob', { kind: 'invite', accountId: 'ann' }).ok).toBe(true);
    expect(ask(rg, 'bob', { kind: 'invite', accountId: 'ann' }).reason).toMatch(/is open/);
    rg.effects();
    rg.wait(rg.u.rules.time.inviteTime);
    const lapsed = rg.effects();
    expect(pick(lapsed, 'prompt').map((e) => e.accountId)).toEqual(['ann']);
    expect(pick(lapsed, 'notice').map((n) => n.text)).toEqual(['ANN did not take your invitation']);
    expect(ask(rg, 'bob', { kind: 'invite', accountId: 'ann' }).reason).toMatch(/ask again in \d+ s$/);
    rg.wait(rg.u.rules.time.inviteRetryInterval);
    expect(ask(rg, 'bob', { kind: 'invite', accountId: 'ann' }).ok).toBe(true);
  });

  it('to a pilot whose clock runs is a jump to where that clock is when it is accepted', async () => {
    const rg = await pair();
    goAhead(rg, 'bob', 1200);
    const asked = ask(rg, 'bob', { kind: 'invite', accountId: 'ann' });
    expect(ask(rg, 'bob', { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(10) }).ok).toBe(true);
    rg.wait(30);
    expect(ask(rg, 'ann', { kind: 'reply', proposalId: asked.proposalId!, accept: true })).toMatchObject({ ok: true });
    expect(clockOf(rg, 'ann')).toBe(clockOf(rg, 'bob'));
  });
});

describe('a launch at a friend\'s time', () => {
  it('seats a stranger on the pad on the clock of a pilot who is ahead, once a minute, and says so when nobody is there any more', async () => {
    const rg = await pair();
    goAhead(rg, 'bob', 1200);
    const site = Object.values(rg.defs.sites).find((s) => s.bodyId === rg.earth && s.pads.filter((p) => p.class === 'light').length >= 2)!;
    const pads = site.pads.filter((p) => p.class === 'light');
    const clockId = clockOf(rg, 'bob').id;
    const launch = (account: string, pad: number) => {
      if (!rg.u.pilots.has(account)) rg.u.connect(account, account.toUpperCase());
      return rg.u.spawn(account, 1, { vehicleId: LIGHT_FACTS.vehicleId, name: 'Finch', site: site.id, pad: pads[pad]!.id, slot: { kind: 'clock', clockId } }, LIGHT_FACTS);
    };
    expect(launch('cat', 0)).toMatchObject({ state: 'seated', clockId });
    expect(tickGap(rg, 'cat', 'bob')).toBe(0);
    expect(rg.u.leave('cat')).toMatchObject({ ok: true });
    expect(launch('cat', 1)).toMatchObject({ state: 'refused', reason: expect.stringMatching(/^You joined somebody a moment ago/) });
    // Everybody has left that time: it is a time like any other again.
    expect(rg.u.leave('bob')).toMatchObject({ ok: true });
    rg.wait(120);
    expect(rg.u.clocks.has(clockId)).toBe(false);
    expect(launch('dan', 1)).toMatchObject({ state: 'refused', reason: 'Nobody is at that time any more' });
  });
});

describe("the lobby's news", () => {
  it('tell who came online, launched, reached orbit and was lost: once each, and not at the start of a server or for a link that blinks', async () => {
    const rg = await pair();
    const news = new LobbyNews(() => 'Earth');
    const look = (): string[] => news.look(pilotFactsOf(rg.u), rg.u.up).map((l) => l.text);
    expect(look()).toEqual([]);
    rg.wait(1);
    rg.u.connect('cat', 'CAT');
    expect(look()).toEqual(['CAT came online']);
    rg.u.socketLost('cat');
    rg.wait(40);
    expect(look()).toEqual([]);
    rg.u.connect('cat', 'CAT');
    rg.wait(1);
    expect(look()).toEqual([]);

    // Ann's ship as the list shows it on its way up: said once, though it dips below orbit and comes back.
    const [ann, ...others] = pilotFactsOf(rg.u) as [PilotFacts, ...PilotFacts[]];
    let up = rg.u.up;
    const seen = (place: PilotPlace): string[] => news.look([{ ...ann, vesselId: 'finch', shipName: 'Finch', place }, ...others], (up += 30_000)).map((l) => l.text);
    expect((['pad', 'atmosphere', 'suborbital', 'orbit', 'suborbital', 'orbit'] as const).flatMap(seen)).toEqual(['ANN launched Finch', 'ANN reached Earth orbit']);
    news.removed('finch', 'destroyed');
    expect(seen('orbit')).toEqual(['ANN lost Finch']);
  });
});
