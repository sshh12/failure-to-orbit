/**
 * What the universe states as a kind, in the player's words (src/shell/notices.ts): the launch queue's reason,
 * what was removed while the owner was away, and how a ship is kept while its owner is online. Every number in a
 * sentence comes from the rules document: the default and a changed document give different sentences.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES, type ExpiryView, type LaunchDelay, type RemovedShip, type UniverseRules } from '@/core/contracts/net';
import { agoWords, damageWords, delayWords, keptWords, newestFirst, removedWords } from '@/shell/notices';
import { formatNumber } from '@/ui/format';

const fmt = { number: formatNumber };
/** The no-break, thin and narrow no-break spaces of the number rule as plain spaces, for comparing sentences. */
const plain = (s: string): string => s.replace(/[   ]/g, ' ');
const rules = DEFAULT_UNIVERSE_RULES;
const NOW = 1_800_000_000_000;

describe('why the launch queue estimate grew', () => {
  it('words each kind of the wire with the seconds it adds, as an upper bound that is rounded up', () => {
    expect(plain(delayWords({ kind: 'padOccupied', seconds: 140 }, fmt)!)).toBe('The craft on the pad is still there: up to 3 min more.');
    expect(plain(delayWords({ kind: 'padOccupied', seconds: 44.2 }, fmt)!)).toBe('The craft on the pad is still there: up to 45 s more.');
    expect(plain(delayWords({ kind: 'stayExtended', seconds: 120 }, fmt)!)).toBe('The craft on the pad has extended its stay: up to 2 min more.');
    expect(plain(delayWords({ kind: 'padWithdrawn', seconds: 45 }, fmt)!)).toBe('A pad of this size was taken out of use: up to 45 s more.');
  });

  it('says nothing while the estimate is the planned one, and states the cause alone when it adds no time', () => {
    expect(delayWords(null, fmt)).toBeNull();
    expect(delayWords(undefined, fmt)).toBeNull();
    expect(delayWords({ kind: 'padOccupied', seconds: 0 }, fmt)).toBe('The craft on the pad is still there.');
  });

  it('every kind of the contract has words, and a kind of a newer wire is not passed off as one of them', () => {
    const kinds: LaunchDelay['kind'][] = ['padOccupied', 'stayExtended', 'padWithdrawn'];
    const said = kinds.map((kind) => plain(delayWords({ kind, seconds: 60 }, fmt)!));
    expect(new Set(said).size).toBe(kinds.length);
    for (const s of said) expect(s).toMatch(/: up to 60 s more\.$/);
    expect(delayWords({ kind: 'somethingNew', seconds: 60 } as unknown as LaunchDelay, fmt)).toBe('The wait has grown.');
  });
});

describe('what was removed while the owner was away', () => {
  const reasons: RemovedShip['reason'][] = ['expired', 'limit', 'pressure', 'rolledBack', 'recovered', 'lost', 'burnedUp', 'impact', 'collision', 'crewLost', 'destroyed', 'unreadable'];

  it('has a label and a sentence for every reason of the wire, each different', () => {
    const words = reasons.map((reason) => removedWords({ reason, removedWallMs: NOW - 3 * 86400_000 }, NOW, rules, fmt));
    expect(new Set(words.map((w) => w.label)).size).toBe(reasons.length);
    expect(new Set(words.map((w) => w.why)).size).toBe(reasons.length);
    for (const w of words) {
      expect(plain(w.ago)).toBe('3 days ago');
      expect(w.why).toMatch(/\.$/);
    }
  });

  it('a reason of a newer wire has a label and a sentence too: a default, never a throw (review 2, N8)', () => {
    const w = removedWords({ reason: 'towedAway' as RemovedShip['reason'], removedWallMs: NOW - 3 * 86400_000 }, NOW, rules, fmt);
    expect(w.label).toBe('Removed');
    expect(w.why).toMatch(/\.$/);
    expect(plain(w.ago)).toBe('3 days ago');
  });

  it('states the rule values of the document in force, never a number of its own', () => {
    const fast: UniverseRules = { ...rules, expiry: { ...rules.expiry, craftRetention: 3 * 86400, lostDistance: 2 * 149_597_870_700, pressureStart: 0.5, lobbyObjectCap: 1200 }, pads: { ...rules.pads, maxStay: 90, restRecoveryTime: 30 } };
    const at = { removedWallMs: NOW - 3600_000 };
    expect(plain(removedWords({ reason: 'expired', ...at }, NOW, rules, fmt).why)).toContain('for 14 days');
    expect(plain(removedWords({ reason: 'expired', ...at }, NOW, fast, fmt).why)).toContain('for 3 days');
    expect(plain(removedWords({ reason: 'lost', ...at }, NOW, rules, fmt).why)).toContain('100 AU');
    expect(plain(removedWords({ reason: 'lost', ...at }, NOW, fast, fmt).why)).toContain('2 AU');
    expect(plain(removedWords({ reason: 'pressure', ...at }, NOW, rules, fmt).why)).toContain('70 % of its 50 000');
    expect(plain(removedWords({ reason: 'pressure', ...at }, NOW, fast, fmt).why)).toContain('50 % of its 1 200');
    expect(plain(removedWords({ reason: 'rolledBack', ...at }, NOW, rules, fmt).why)).toContain("a pilot's for 5 min at most");
    expect(plain(removedWords({ reason: 'rolledBack', ...at }, NOW, fast, fmt).why)).toContain("a pilot's for 90 s at most");
    // The wire says THAT a craft was rolled back, not which clock ran out: no sentence names one (review 2, N9).
    expect(removedWords({ reason: 'rolledBack', ...at }, NOW, rules, fmt).why).not.toMatch(/past the longest stay|stood on its pad past/);
    expect(plain(removedWords({ reason: 'recovered', ...at }, NOW, rules, fmt).why)).toContain('for 60 s');
    expect(plain(removedWords({ reason: 'recovered', ...at }, NOW, fast, fmt).why)).toContain('for 30 s');
    expect(plain(removedWords({ reason: 'limit', ...at }, NOW, rules, fmt).why)).toContain('24 pieces of debris a pilot, 5 000 unowned objects');
  });

  it('a ship whose time ran out is nobody\'s before it is gone: the sentence says which of the two is true now', () => {
    const lapsed = (hoursAgo: number): string => plain(removedWords({ reason: 'expired', removedWallMs: NOW - hoursAgo * 3600_000 }, NOW, rules, fmt).why);
    expect(lapsed(1)).toContain('no longer yours. It is removed in 47 h, or later if it is docked to a ship somebody owns.');
    expect(lapsed(47.5)).toContain('It is removed in 30 min, or later');
    expect(lapsed(24 * 30)).toContain('no longer yours. It was removed 2 days after that, unless it is docked to a ship somebody owns.');
  });

  it('says what broke a ship that can still be flown, and when', () => {
    const said = (['burnedUp', 'collision', 'impact', 'destroyed'] as const).map((cause) => plain(damageWords({ cause, wallMs: NOW - 5 * 3600_000 }, NOW, fmt)));
    expect(new Set(said).size).toBe(4);
    for (const s of said) expect(s).toMatch(/5 h ago.*\.$/);
    expect(said[1]).toContain('collided with another craft');
  });

  it('says when, coarsely, and never a time in the future', () => {
    expect(agoWords(NOW - 20_000, NOW, fmt)).toBe('just now');
    expect(plain(agoWords(NOW - 40 * 60_000, NOW, fmt))).toBe('40 min ago');
    expect(plain(agoWords(NOW - 5 * 3600_000, NOW, fmt))).toBe('5 h ago');
    expect(agoWords(NOW + 60_000, NOW, fmt)).toBe('just now');
    // Whole units, rounded down: never "3.2 days ago".
    expect(agoWords(NOW - 90_000, NOW, fmt)).toBe('a minute ago');
    expect(plain(agoWords(NOW - (3 * 86400 + 5 * 3600) * 1000, NOW, fmt))).toBe('3 days ago');
    expect(plain(agoWords(NOW - 26.6 * 3600_000, NOW, fmt))).toBe('26 h ago');
    expect(plain(agoWords(NOW - 2.5 * 365.25 * 86400_000, NOW, fmt))).toBe('2 years ago');
  });

  it('lists the newest first whatever order the list arrives in, and keeps the order handed for one instant', () => {
    const list = [
      { id: 'a', removedWallMs: 10 },
      { id: 'b', removedWallMs: 30 },
      { id: 'c', removedWallMs: 30 },
      { id: 'd', removedWallMs: 20 },
    ];
    expect(newestFirst(list).map((x) => x.id)).toEqual(['b', 'c', 'd', 'a']);
    expect(list.map((x) => x.id)).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('how a ship is kept, as its row says it', () => {
  const view = (patch: Partial<ExpiryView>): ExpiryView => ({ atWallMs: null, rule: 'craftRetention', reasonText: 'Kept while its owner is online', protectedBy: null, ...patch });

  it('an online owner: no date counts, and the row says whose presence keeps the ship', () => {
    expect(keptWords(view({}), NOW, rules, fmt)).toEqual({ value: 'Kept', caption: 'while you are online', soon: false });
    expect(keptWords(view({ protectedBy: 'VEGA' }), NOW, rules, fmt)).toEqual({ value: 'Kept', caption: 'while an owner is online', soon: false });
  });

  it('in flight and on a pad the store names its rule; rules that never remove a ship have no end date', () => {
    expect(keptWords(view({ rule: 'attended', reasonText: 'In flight: nothing in flight expires' }), NOW, rules, fmt).caption).toBe('while it is flown');
    expect(keptWords(view({ rule: 'pads', reasonText: 'On a pad: rolled back, not expired' }), NOW, rules, fmt).caption).toBe('while on its pad');
    const never: UniverseRules = { ...rules, expiry: { ...rules.expiry, craftRetention: Number.MAX_SAFE_INTEGER } };
    expect(keptWords(view({ reasonText: 'Kept after its owner was last seen' }), NOW, never, fmt).caption).toBe('no end date');
  });

  it('a date the store states is a time left, and its last day is marked', () => {
    const far = keptWords(view({ atWallMs: NOW + 13 * 86400_000, reasonText: 'Kept after its owner was last seen' }), NOW, rules, fmt);
    expect({ ...far, value: plain(far.value) }).toEqual({ value: '13 days', caption: 'kept for', soon: false });
    const near = keptWords(view({ atWallMs: NOW + 22 * 3600_000, rule: 'pressureFloor' }), NOW, rules, fmt);
    expect({ ...near, value: plain(near.value) }).toEqual({ value: '22 h', caption: 'left · expires soon', soon: true });
    expect(plain(keptWords(view({ atWallMs: NOW - 5000 }), NOW, rules, fmt).value)).toBe('0 s');
  });
});
