/**
 * THE SERVER'S NONCES FOR THE PROOFS OF THE API (review 1 of this package, finding 3; server/gate/identity.ts):
 * a proof of ticket, rename or delete is over a sentence that ends with a nonce the server handed out, and the
 * nonce is good ONCE, for two minutes. (The replay itself, over HTTP against the accounts of a database, is the
 * stack suite's: tests/net/server/pub.test.ts.)
 */
import { describe, expect, it } from 'vitest';
import { Challenges } from '../../../server/gate/identity';

describe('the nonces of the API\'s proofs', () => {
  it('a nonce is spent by its first use, whatever came of it; a replay, a lapsed one, one this server never handed out and a thing that is no string are refused', () => {
    const c = new Challenges(120);
    const a = c.issue(1_000);
    const b = c.issue(1_000);
    expect(a.expiresInS).toBe(120);
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.nonce).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(c.outstanding).toBe(2);
    // Once.
    expect(c.spend(a.nonce, 2_000)).toBe(true);
    expect(c.spend(a.nonce, 2_001)).toBe(false);
    // Lapsed: two minutes after it was handed out, and gone for good.
    expect(c.spend(b.nonce, 1_000 + 120_000)).toBe(false);
    expect(c.spend(b.nonce, 1_500)).toBe(false);
    // Never handed out; no string.
    expect(c.spend('bm90LW9mLXRoaXMtc2VydmVy', 2_000)).toBe(false);
    expect(c.spend(undefined, 2_000)).toBe(false);
    expect(c.spend({ nonce: a.nonce }, 2_000)).toBe(false);
    expect(c.outstanding).toBe(0);
    expect(c.counts).toEqual({ issued: 2, spent: 1, refused: 6 });
  });

  it('the nonces kept are bounded: what has lapsed goes first, then the oldest; a nonce that was let go is refused', () => {
    const c = new Challenges(120, 4);
    const first = [c.issue(0), c.issue(1), c.issue(2), c.issue(3)];
    expect(c.outstanding).toBe(4);
    // A fifth: one must go, and none has lapsed: the oldest.
    const fifth = c.issue(10);
    expect(c.outstanding).toBeLessThanOrEqual(4);
    expect(c.spend(first[0]!.nonce, 11)).toBe(false);
    expect(c.spend(fifth.nonce, 11)).toBe(true);
    // Long after: everything has lapsed and is let go when the next is made.
    for (let i = 0; i < 8; i++) c.issue(1_000_000 + i);
    expect(c.outstanding).toBeLessThanOrEqual(4);
    expect(c.spend(first[3]!.nonce, 1_000_010)).toBe(false);
  });
});
