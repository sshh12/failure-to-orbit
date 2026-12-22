/**
 * A PILOT GOES AWAY FROM THE CONTROLS (her link is lost, she loads the page anew, a second page of hers opens in its menu) while
 * others share her time: nobody is stopped, thrown ahead or left without a word by it.
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { scheduleTick } from '@/universe/clock';
import { padsOf } from '@/universe/pads';
import { circular, fly, LIGHT_FACTS, pick, rig, ship, TPS, type Rig } from './fixtures';

const clockOf = (rg: Rig, accountId: string) => rg.u.clocks.get(rg.u.pilots.get(accountId)!.clockId!)!;
const ask = (rg: Rig, accountId: string, request: Parameters<Rig['u']['timeRequest']>[2]) => rg.u.timeRequest(accountId, rg.u.tickOf(clockOf(rg, accountId)), request);
const warp = (rg: Rig, accountId: string, rate: number) => ask(rg, accountId, { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(rate as (typeof WARP_LEVELS)[number]) });
/** How far ahead of everybody a pilot is, s, by the schedule his picture follows. */
const lead = (rg: Rig, accountId: string): number => (scheduleTick(clockOf(rg, accountId), rg.u.up) - rg.u.liveTick()) / TPS;
const notices = (rg: Rig, accountId: string): string[] => pick(rg.effects(), 'notice').filter((n) => n.accountIds.includes(accountId)).map((n) => n.text);

/** How a pilot goes away from the controls; her page, when there is one, stands in its menu. */
const AWAY = {
  'opens a second page': (rg: Rig, who: string) => void rg.u.connect(who, who.toUpperCase(), `${who}-2`),
  'loads the page anew': (rg: Rig, who: string) => {
    rg.u.socketLost(who);
    rg.wait(3);
    rg.u.connect(who, who.toUpperCase(), `${who}-2`);
  },
  'loses the link': (rg: Rig, who: string) => rg.u.socketLost(who),
};
const ways = Object.keys(AWAY) as (keyof typeof AWAY)[];
const back = (rg: Rig, who: string): void => {
  rg.u.socketBack(who);
  rg.u.attach(who, rg.u.pilots.get(who)!.vesselId!);
};

/** Ann warps at `rate` in a high orbit, and Cat, in another one, has joined her. */
async function together(rate: number): Promise<Rig> {
  const rg = await rig(undefined, undefined, undefined, null, true);
  ship(rg, 'kestrel', 'ann', circular(rg.mu, 12_000_000));
  ship(rg, 'wren', 'cat', circular(rg.mu, 14_000_000, 0.9, 1, 1));
  fly(rg, 'ann', 'kestrel');
  fly(rg, 'cat', 'wren');
  expect(warp(rg, 'ann', rate)).toMatchObject({ ok: true });
  rg.wait(10);
  expect(ask(rg, 'cat', { kind: 'jumpToClock', clockId: clockOf(rg, 'ann').id })).toMatchObject({ ok: true });
  rg.wait(3);
  rg.effects();
  return rg;
}

describe('a friend who flies at the time of a pilot who warps', () => {
  it.each(ways)('when she %s he flies on at 1x from where he is, is told why, warps on when he likes, and is still at her time when she is back', async (way) => {
    const rg = await together(50);
    const from = lead(rg, 'cat');
    AWAY[way](rg, 'ann');
    expect(notices(rg, 'cat')).toEqual(['ANN is away from the controls: time goes on at 1x. You can warp on without them']);
    // (The key that says 1x, pressed at 1x, does not take him away from her.)
    expect(warp(rg, 'cat', 1)).toMatchObject({ ok: true, rate: 1 });
    rg.wait(60);
    expect(clockOf(rg, 'cat').rate).toBe(1);
    expect(lead(rg, 'cat') - from).toBeCloseTo(0, 1);
    back(rg, 'ann');
    rg.wait(5);
    expect(clockOf(rg, 'ann')).toBe(clockOf(rg, 'cat'));
    expect(clockOf(rg, 'ann').rate).toBe(1);
    AWAY[way](rg, 'ann');
    expect(warp(rg, 'cat', 100)).toMatchObject({ ok: true, rate: 100 });
  });

  it.each(ways)('when he %s her warp goes on: a guest holds nobody', async (way) => {
    const rg = await together(50);
    const from = lead(rg, 'ann');
    AWAY[way](rg, 'cat');
    rg.wait(20);
    expect(clockOf(rg, 'ann').rate).toBe(50);
    expect(lead(rg, 'ann') - from).toBeGreaterThan(900);
    expect(clockOf(rg, 'cat').rate).toBe(1);
  });

  it('who comes when nobody is there: the time of the ship stood while she was away, and runs for him', async () => {
    const rg = await rig(undefined, undefined, undefined, null, true);
    ship(rg, 'kestrel', 'ann', circular(rg.mu, 12_000_000));
    ship(rg, 'wren', 'cat', circular(rg.mu, 14_000_000, 0.9, 1, 1));
    fly(rg, 'ann', 'kestrel');
    fly(rg, 'cat', 'wren');
    warp(rg, 'ann', 1000);
    rg.wait(10);
    AWAY['opens a second page'](rg, 'ann');
    const stood = rg.u.tickOf(clockOf(rg, 'ann'));
    rg.wait(60);
    expect(rg.u.tickOf(clockOf(rg, 'ann'))).toBe(stood);
    expect(ask(rg, 'cat', { kind: 'jumpToClock', clockId: clockOf(rg, 'ann').id })).toMatchObject({ ok: true });
    rg.wait(60);
    expect((rg.u.tickOf(clockOf(rg, 'cat')) - stood) / TPS).toBeCloseTo(60, 0);
  });
});

describe('a launch at the time of a friend who is away in her menu', () => {
  /** Ann's time stands; Dan launches there. `safing`: every pad of the site is made safe there for the next minute. */
  async function launch(warmsPads: boolean, safing: boolean): Promise<{ rg: Rig; at: { site: string; pad: string } }> {
    const rg = await rig(undefined, undefined, undefined, null, true, warmsPads);
    ship(rg, 'kestrel', 'ann', circular(rg.mu, 12_000_000));
    fly(rg, 'ann', 'kestrel');
    warp(rg, 'ann', 1000);
    rg.wait(60);
    AWAY['opens a second page'](rg, 'ann');
    rg.wait(5);
    expect(clockOf(rg, 'ann').rate).toBe(0);
    const pad = [...padsOf(rg.u).values()].find((p) => p.class === 'light')!;
    const slot = { kind: 'clock', clockId: clockOf(rg, 'ann').id } as const;
    if (safing) for (const p of padsOf(rg.u).values()) if (p.siteId === pad.siteId) p.timetable.book(rg.u.tickOf(clockOf(rg, 'ann')), 60 * TPS, { vesselId: null, accountId: null, clockId: slot.clockId }).phase = 'safing';
    rg.u.connect('dan', 'DAN');
    expect(rg.u.spawn('dan', 1, { vehicleId: LIGHT_FACTS.vehicleId, name: 'Finch', site: pad.siteId, pad: pad.padId, slot }, LIGHT_FACTS).state).not.toBe('refused');
    return { rg, at: { site: pad.siteId, pad: pad.padId } };
  }

  it.each([false, true])('his rocket flies: time runs while he sits in it (the ground of the pad made ready first: %s)', async (warmsPads) => {
    const { rg, at } = await launch(warmsPads, false);
    rg.wait(2);
    rg.u.padWarm(`${at.site}/${at.pad}`);
    const from = rg.u.tickOf(clockOf(rg, 'dan'));
    rg.u.noteInput('dan', from);
    rg.wait(60);
    expect(rg.u.pilots.get('dan')!.vesselId).not.toBeNull();
    expect((rg.u.tickOf(clockOf(rg, 'dan')) - from) / TPS).toBeCloseTo(60, 0);
  });

  it('and one who waits for a pad there gets it: a queue in a time that stands would never move', async () => {
    const { rg } = await launch(false, true);
    expect(rg.u.pilots.get('dan')!.vesselId).toBeNull();
    rg.wait(65);
    expect(rg.u.pilots.get('dan')!.vesselId).not.toBeNull();
  });
});
