/** Who may use, take and change what somebody owns. */
import { describe, expect, it } from 'vitest';
import { DEFAULT_ACCESS, WORLD_ACCESS, type Crew } from '@/core/contracts/things';
import { crewView, mayUse, ownerAsked } from '@/core/rights';

const crew = (id: string, members: Crew['members']): Crew => ({ format: 1, id, name: id, members, invited: {} });
const crews = crewView([crew('crew-1', { ann: 'lead', ben: 'member' }), crew('crew-2', { cat: 'lead' })]);

describe('rights over what somebody owns', () => {
  it('lets the owner and the crew mates use a craft and fly it, and nobody else, whatever kind it is', () => {
    for (const kind of ['launcher', 'spacecraft', 'aircraft', 'ground', 'sea'] as const) {
      const mine = { owner: 'ann', access: DEFAULT_ACCESS[kind] };
      expect(mayUse('ann', mine, 'use', crews)).toBe(true);
      expect(mayUse('ben', mine, 'use', crews)).toBe(true);
      expect(mayUse('ben', mine, 'take', crews)).toBe(true);
      expect(mayUse('ben', { ...mine, owner: 'crew-1' }, 'take', crews)).toBe(true);
      expect(mayUse('cat', mine, 'use', crews)).toBe(false);
      expect(mayUse('dan', mine, 'take', crews)).toBe(false);
      expect(mayUse('ben', mine, 'edit', crews)).toBe(false);
    }
  });

  it('leaves the doors of a building open to a stranger, but not its things and its plan', () => {
    const house = { owner: 'crew-1', access: DEFAULT_ACCESS.structure };
    expect(mayUse('dan', house, 'use', crews)).toBe(true);
    expect(mayUse('dan', house, 'take', crews)).toBe(false);
    expect(mayUse('ben', house, 'edit', crews)).toBe(true);
  });

  it('keeps for the leads of a crew what the crew keeps for its owner', () => {
    const ship = { owner: 'crew-1', access: { ...DEFAULT_ACCESS.launcher, take: 'owner' as const } };
    expect(mayUse('ann', ship, 'take', crews)).toBe(true);
    expect(mayUse('ben', ship, 'take', crews)).toBe(false);
    expect(mayUse('ben', ship, 'use', crews)).toBe(true);
  });

  it('lets anyone drive off with a thing nobody owns, and change nothing of it', () => {
    const cart = { owner: null, access: WORLD_ACCESS };
    expect(mayUse('dan', cart, 'use', crews)).toBe(true);
    expect(mayUse('dan', cart, 'take', crews)).toBe(true);
    expect(mayUse('dan', cart, 'edit', crews)).toBe(false);
  });

  it('refuses to put a craft under a name that is not one\'s own', () => {
    expect(ownerAsked('ann', undefined, crews)).toBe('ann');
    expect(ownerAsked('ben', 'crew-1', crews)).toBe('crew-1');
    expect(ownerAsked('ben', 'crew-2', crews)).toBeNull();
    expect(ownerAsked('ben', 'ann', crews)).toBeNull();
    expect(ownerAsked('ben', 'constructor', crews)).toBeNull();
  });
});
