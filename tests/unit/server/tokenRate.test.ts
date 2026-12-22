/**
 * THE BUDGET OF ONE LIVE SESSION'S TOKEN (review 1 of this package, finding 9; server/pub/budget.ts `RequestRate`,
 * used by the publisher and the API): outside the anonymous budgets, not outside every budget. The reviewer's
 * six seconds of 400 requests a second with one token, here on a clock of the test's.
 */
import { describe, expect, it } from 'vitest';
import { RequestRate } from '../../../server/pub/budget';
import { PUBLISHER_DEFAULTS } from '../../../server/pub/publisher';

describe('the rate of one live session\'s token', () => {
  it('six seconds of 400 requests a second with one token: the burst and the rate are served, the rest refused; another token is not touched; a second of quiet gives the rate back', () => {
    let now = 0;
    const rate = new RequestRate(PUBLISHER_DEFAULTS.tokenRequestsPerS, PUBLISHER_DEFAULTS.tokenBurst, () => now);
    let served = 0;
    for (let i = 0; i < 2400; i++) {
      now = i * 2.5;
      if (rate.take('one')) served++;
    }
    // (It was 2,425 of 2,425.) Twenty at once, five a second for six seconds.
    expect(served).toBe(20 + 5 * 6 - 1);
    expect(rate.refused).toBe(2400 - served);
    // Another session's token has its own.
    expect(rate.take('two')).toBe(true);
    // After a second of quiet the first token is served again, five times.
    now += 1000;
    let again = 0;
    for (let i = 0; i < 10; i++) if (rate.take('one')) again++;
    expect(again).toBe(5);
    // What a client that obeys `pollAfterS` asks (a document or three every four seconds) is never refused.
    const polite = new RequestRate(PUBLISHER_DEFAULTS.tokenRequestsPerS, PUBLISHER_DEFAULTS.tokenBurst, () => now);
    for (let k = 0; k < 500; k++) {
      now += 4000;
      for (let d = 0; d < 3; d++) expect(polite.take('pilot')).toBe(true);
    }
    expect(polite.refused).toBe(0);
  });

  it('the tokens kept are bounded', () => {
    let now = 0;
    const rate = new RequestRate(5, 20, () => now, 100);
    for (let i = 0; i < 1000; i++) {
      now += 10;
      expect(rate.take(`t${i}`)).toBe(true);
    }
    expect((rate as unknown as { buckets: Map<string, unknown> }).buckets.size).toBeLessThanOrEqual(100);
  });
});
