/**
 * REVIEW 1, FINDING 3's list of DECISIONS BY INSERTION ORDER (for the restore, builder F2): wherever the
 * directory chose "the first of equals" by the order its maps were filled in, a directory restored from its
 * store (filled in the store's order) would decide otherwise than the one that never stopped. Each such
 * choice is a total order on ids; the test of each: TWO DIRECTORIES FILLED IN DIFFERENT ORDERS DECIDE ALIKE.
 *
 * Here: `solid.carryLimit` (the vessels and owners it names) and the expiry sweep (what goes, and in
 * which order its report and its effects say so). `clockPlan.situation` is in `review1-time.test.ts` (F1).
 * `timeRules.jumpToClock` (which attended vessel a refusal names) and `sessions.forkLostMembers` (the order of
 * the forks) walk by id since builder F1b; their two-directories tests are builder F3's, below.
 */
import { describe, expect, it } from 'vitest';
import { carryLimit } from '@/universe/solid';
import { beside, circular, debris, fly, pick, rig, ship, type Rig } from './fixtures';

const DAY_S = 86400;

describe('review 1, decisions by insertion order: two directories filled in different orders decide alike', () => {
  it('solid.carryLimit: the vessels and the owners that hold a clock\'s limit are named by id, whatever order they came onto the clock', async () => {
    const build = async (order: readonly string[]): Promise<Rig> => {
      const rg = await rig();
      for (const who of order) {
        ship(rg, `${who}-ship`, who, circular(rg.mu, 7_000_000 + who.charCodeAt(0) * 1000));
        fly(rg, who, `${who}-ship`);
      }
      return rg;
    };
    const one = await build(['bob', 'cat', 'dan']);
    const two = await build(['dan', 'cat', 'bob']);
    // Nobody has accepted anything: every owner's policy counts, all three are equal (30 days from the live tick).
    const a = carryLimit(one.u, one.u.live, new Set())!;
    const b = carryLimit(two.u, two.u.live, new Set())!;
    expect(a.vesselIds).toEqual(['bob-ship', 'cat-ship', 'dan-ship']);
    expect(a.accountIds).toEqual(['bob', 'cat', 'dan']);
    expect(b.vesselIds).toEqual(a.vesselIds);
    expect(b.accountIds).toEqual(a.accountIds);
    expect(b.tick - two.u.liveTick()).toBe(a.tick - one.u.liveTick());
  });

  it('the expiry sweep: the same pieces go, the same ships become anybody\'s, and its report and its effects name them in the same order, whatever order the rows and the accounts were made in', async () => {
    const owners = ['ann', 'bob', 'cat', 'dan', 'eve'];
    const build = async (order: readonly number[]): Promise<{ anybodys: string[]; removed: string[]; effects: string[]; deleted: string[] }> => {
      const rg = await rig();
      // Five owners with two ships and two spent stages each, made in the given order; all last seen now.
      for (const i of order) {
        const who = owners[i]!;
        rg.u.account(who);
        ship(rg, `${who}-1`, who, circular(rg.mu, 7_000_000 + i * 5000));
        ship(rg, `${who}-2`, who, circular(rg.mu, 7_100_000 + i * 5000));
        for (const k of [1, 2]) debris(rg, `${who}~${k}`, circular(rg.mu, 7_200_000 + i * 5000 + k * 1000), rg.u.liveTick(), who);
      }
      rg.effects();
      const anybodys: string[] = [];
      const removed: string[] = [];
      const deleted: string[] = [];
      const effects: string[] = [];
      // A sweep every ten days until long after the date of every ship.
      for (let k = 0; k < 41; k++) {
        rg.wait(10 * DAY_S);
        const report = rg.u.sweep();
        removed.push(...report.removed.map((r) => `${r.vesselId}:${r.reason}`));
        deleted.push(...report.accountsDeleted);
        const fx = rg.effects();
        effects.push(...pick(fx, 'removed').map((e) => e.vesselId));
        anybodys.push(...pick(fx, 'census').map((e) => e.vesselId));
      }
      return { anybodys, removed, effects, deleted };
    };
    const one = await build([0, 1, 2, 3, 4]);
    const two = await build([3, 0, 4, 2, 1]);
    expect(one.anybodys).toHaveLength(10);
    expect(one.removed).toHaveLength(10);
    // (Who has a ship somewhere is remembered with it.)
    expect(one.deleted).toEqual([]);
    // By id within a sweep: all ten ships become anybody's in one sweep, and the ten stages go in one.
    expect(one.anybodys).toEqual([...one.anybodys].sort());
    expect(one.effects).toEqual([...one.effects].sort());
    expect(two).toEqual(one);
  });

  it('timeRules.jumpToClock: of two attended vessels inside the join distance of the arrival, the refusal names the same one whatever order they came onto the clock', async () => {
    const build = async (order: readonly string[]): Promise<{ reason: string; clockId: string }> => {
      const rg = await rig();
      const s = circular(rg.mu, 7_200_000);
      // Two pilots on a cohort clock ahead of the live one, each a few hundred metres from where the jumper arrives; nobody is linked with her.
      const cohort = rg.u.cohortClock(1);
      const offsets: Record<string, number> = { bob: 300, cat: -300 };
      for (const who of order) {
        ship(rg, `${who}-ship`, who, beside(s, { x: 0, y: offsets[who]!, z: 0 }));
        fly(rg, who, `${who}-ship`, cohort.id);
      }
      ship(rg, 'ann-ship', 'ann', s);
      fly(rg, 'ann', 'ann-ship');
      rg.effects();
      const answer = rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'jumpToClock', clockId: cohort.id });
      return { reason: answer.ok ? 'ok' : answer.reason ?? '', clockId: rg.u.pilots.get('ann')!.clockId ?? '' };
    };
    const one = await build(['bob', 'cat']);
    const two = await build(['cat', 'bob']);
    expect(one.reason).toBe("You would arrive right beside BOB's bob-ship: its pilot has to invite you");
    expect(two).toEqual(one);
  });

  it('sessions.forkLostMembers: the lost members of a clock that runs on are forked in the order of their accounts, and their clocks take the same numbers, whatever order they joined in', async () => {
    const build = async (order: readonly string[]): Promise<{ clocks: Record<string, string>; rates: Record<string, number> }> => {
      const rg = await rig();
      ship(rg, 'h', 'host', circular(rg.mu, 30_000_000));
      fly(rg, 'host', 'h');
      for (const [i, who] of ['amy', 'zed'].entries()) {
        ship(rg, `${who}-ship`, who, circular(rg.mu, 33_000_000 + i * 2_000_000, 1.2, 2));
        fly(rg, who, `${who}-ship`);
      }
      // The host's clock at 2x; both guests are linked with the host and jump onto it, in the given order.
      for (const who of order) {
        const link = rg.u.timeRequest('host', rg.u.liveTick(), { kind: 'link', accountId: who });
        rg.u.timeRequest(who, rg.u.liveTick(), { kind: 'reply', proposalId: link.proposalId!, accept: true });
      }
      rg.u.timeRequest('host', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
      rg.wait(1);
      const hostClock = (): string => rg.u.pilots.get('host')!.clockId!;
      for (const who of order) expect(rg.u.timeRequest(who, rg.u.liveTick(), { kind: 'jumpToClock', clockId: hostClock() }).ok, `${who} joins`).toBe(true);
      const clock = rg.u.clocks.get(hostClock())!;
      expect([...clock.members.keys()].sort()).toEqual(['amy', 'host', 'zed']);
      // At 1x both lose their sockets (in the order they joined), and stay; the host asks for more: the lost members are forked.
      rg.u.timeRequest('host', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: 0 });
      rg.wait(1);
      for (const who of order) rg.u.socketLost(who);
      rg.wait(rg.u.rules.disconnect.engineCheck + 1);
      expect([...clock.members.keys()].sort()).toEqual(['amy', 'host', 'zed']);
      rg.effects();
      const asked = rg.u.timeRequest('host', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: 3 });
      expect(asked.ok).toBe(true);
      const clocks: Record<string, string> = {};
      const rates: Record<string, number> = {};
      for (const who of ['amy', 'host', 'zed']) {
        clocks[who] = rg.u.pilots.get(who)!.clockId!;
        rates[who] = rg.u.clocks.get(clocks[who]!)!.rate;
      }
      return { clocks, rates };
    };
    const one = await build(['amy', 'zed']);
    const two = await build(['zed', 'amy']);
    // Each lost member is on a clock of its own at 1x; the host's runs on.
    expect(new Set(Object.values(one.clocks)).size).toBe(3);
    expect(one.rates.amy).toBe(1);
    expect(one.rates.zed).toBe(1);
    expect(one.rates.host).toBeGreaterThan(1);
    // By account id: amy's fork was made first, in both directories.
    expect(Number(one.clocks.amy!.slice(1))).toBeLessThan(Number(one.clocks.zed!.slice(1)));
    expect(two).toEqual(one);
  });
});
