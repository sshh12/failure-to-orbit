/**
 * REVIEW 3 OF THE PACKAGE (docs/qa/v2/universe-directory.review-3.md), FINDING 11, BY THE LEAD's LAW F11 OF REQUEST
 * universe-directory-55: NOTHING A CLIENT CAN ASK MAKES A RECORD THAT NEVER GOES. The review's probe A3
 * (out/scratch/universe-directory-review-3/a-directory.test.ts) made a case; with it the cooldown keys and the `heard` table.
 * (Tombstones and the ids of removed vessels: NOT CURED this round - request -55's dated section of F26 says why.)
 */
import { describe, expect, it } from 'vitest';
import { beside, circular, fly, rig, ship } from './fixtures';

describe('review 3, finding 11: what grows without bound (request -55, F11)', () => {
  it('`unlink` NAMING ACCOUNTS THAT DO NOT EXIST: refused, and no account record is made - not in the directory, not in its store, not after a sweep', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 7_000_000));
    fly(rg, 'ann', 'a');
    const before = rg.u.accounts.size;
    const answers = new Set<string>();
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 6; i++) answers.add(JSON.stringify(rg.u.timeRequest('ann', 0, { kind: 'unlink', accountId: `ghost-${round}-${i}` })));
      rg.wait(11);
    }
    rg.u.flush();
    expect([...answers]).toEqual([JSON.stringify({ ok: false, reason: 'No such pilot' })]);
    expect(rg.u.accounts.size, 'account records made of names in a request').toBe(before);
    expect([...(rg.storage.read()?.rows.get('account')?.keys() ?? [])].filter((k) => k.startsWith('ghost')), 'in the store').toEqual([]);
  });

  it('A COOLDOWN IS DROPPED WHEN IT IS READ PAST ITS TIME: the link retry Ann earned with twelve pilots who did not answer is gone from her record once its time has passed and she asks anything', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    ship(rg, 'a', 'ann', s);
    fly(rg, 'ann', 'a');
    for (let i = 0; i < 12; i++) {
      ship(rg, `b${i}`, `b${i}`, beside(s, { x: 0, y: 0, z: 5_000 * (i + 1) }));
      fly(rg, `b${i}`, `b${i}`);
    }
    for (let i = 0; i < 12; i++) {
      rg.u.timeRequest('ann', 0, { kind: 'link', accountId: `b${i}` });
      rg.wait(2);
    }
    rg.wait(rg.u.rules.time.readyCheckTime + 1);
    expect([...rg.u.accounts.get('ann')!.cooldowns.keys()].filter((k) => k.startsWith('link:')).length, 'retries kept while they run').toBe(12);
    rg.wait(rg.u.rules.time.linkRetryInterval + 1);
    rg.u.timeRequest('ann', 0, { kind: 'follow', accountId: null });
    expect([...rg.u.accounts.get('ann')!.cooldowns.keys()], 'cooldown keys after their time').toEqual([]);
  });

  it('WHAT A HOLDER TOLD OF AN ISLAND GOES WITH THE ISLAND: an island told of and then closed leaves nothing in `heard`', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 7_000_000));
    const islandId = fly(rg, 'ann', 'a').islandId!;
    rg.u.hear(islandId, rg.u.liveTick());
    expect(rg.u.heard.has(islandId)).toBe(true);
    expect(rg.u.leave('ann')).toMatchObject({ ok: true });
    expect(rg.u.islands.get(islandId)?.dissolved ?? true, 'the island closed with its only vessel parked').toBe(true);
    expect(rg.u.heard.has(islandId), 'an entry for the closed island').toBe(false);
  });
});
