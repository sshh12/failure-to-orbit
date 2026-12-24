import { expect, it } from 'vitest';
import { outOfStep, readPackList } from '../../../tools/pack/placePacks';

it('a page that has a pack finds every pack it leans on, and an operator is told when it would not', () => {
  const list = readPackList();
  const leaning = Object.values(list.packs).filter((p) => Object.keys(p.needs).length > 0);
  expect(leaning.length).toBeGreaterThan(10);
  expect(outOfStep(list)).toEqual([]);
  // Another kit takes the place of the one they were made with.
  const { kit } = list.packs;
  const next = outOfStep({ ...list, packs: { ...list.packs, kit: { ...kit!, hash: 'another' } } });
  expect(next).toContain('far');
  expect(next.length).toBe(leaning.filter((p) => 'kit' in p.needs).length);
  const { kit: _, ...without } = list.packs;
  expect(outOfStep({ ...list, packs: without })).toEqual(next);
});
