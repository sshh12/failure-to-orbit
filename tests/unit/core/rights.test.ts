/** Who may use, take and change what somebody owns. */
import { describe, expect, it } from 'vitest';
import type { Access } from '@/core/contracts/assembly';
import { DEFAULT_ACCESS, WORLD_ACCESS } from '@/core/contracts/things';
import { accessBits, accessOf, mayUse } from '@/core/rights';

describe('rights over what somebody owns', () => {
  const mine = { owner: 'ann', access: DEFAULT_ACCESS };

  it('lets anybody dock with a craft and come aboard, and only its owner fly and change it', () => {
    expect(['use', 'take', 'edit'].map((act) => mayUse('ann', mine, act as keyof Access))).toEqual([true, true, true]);
    expect(['use', 'take', 'edit'].map((act) => mayUse('dan', mine, act as keyof Access))).toEqual([true, false, false]);
  });

  it('lets anybody fly a craft whose owner says so, and change nothing of it', () => {
    const lent = { ...mine, access: { ...DEFAULT_ACCESS, take: 'anyone' as const } };
    expect(mayUse('dan', lent, 'take')).toBe(true);
    expect(mayUse('dan', lent, 'edit')).toBe(false);
    expect(mayUse('ann', lent, 'edit')).toBe(true);
  });

  it('keeps everybody out of a craft whose owner says so', () => {
    const shut = { ...mine, access: { ...DEFAULT_ACCESS, use: 'owner' as const } };
    expect(mayUse('dan', shut, 'use')).toBe(false);
    expect(mayUse('ann', shut, 'use')).toBe(true);
  });

  it('lets anyone drive off with a thing nobody owns, and change nothing of it', () => {
    const cart = { owner: null, access: WORLD_ACCESS };
    expect(mayUse('dan', cart, 'use')).toBe(true);
    expect(mayUse('dan', cart, 'take')).toBe(true);
    expect(mayUse('dan', cart, 'edit')).toBe(false);
  });

  it('comes over the wire as it was set, and bits that say nothing are refused', () => {
    const levels = ['owner', 'anyone'] as const;
    for (const use of levels) for (const take of levels) for (const edit of levels) expect(accessOf(accessBits({ use, take, edit }))).toEqual({ use, take, edit });
    for (const bits of [2, 3, 8, 32, 63]) expect(accessOf(bits)).toBeNull();
  });
});
