/** What the menu's own small file says of the pads: the briefing shows a pad that is built up, and only the place of one that is not. */
import { expect, it } from 'vitest';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { menuLibraryOf } from '@/shell/library';

it('a pad with its tower is no bare slab to the menu; one with nothing on it is', async () => {
  const defs = await loadDefs(fsDefSource('data/defs'));
  const [site] = Object.values(defs.sites).filter((s) => s.pads.length > 1);
  const [first, second] = site!.pads;
  const cleared = { ...site!, pads: site!.pads.map((p) => (p === first ? p : { ...p, structures: p === second ? [] : p.structures })) };
  expect(first!.structures.length).toBeGreaterThan(0);
  const { bare } = menuLibraryOf({ ...defs, sites: { ...defs.sites, [site!.id]: cleared } });
  expect(bare).toContain(`${site!.id}/${second!.id}`);
  expect(bare).not.toContain(`${site!.id}/${first!.id}`);
});
