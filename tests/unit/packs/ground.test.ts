import { expect, it } from 'vitest';
import { colourOf } from '../../../tools/pack/ground';
import { loadLibrary } from '../../../tools/sim/realWorld';

it('the first picture of a place shows fields, towns and rock as they were photographed, and a runway and an apron as what was laid there', async () => {
  const { classes } = (await loadLibrary()).surfaces;
  for (const id of ['grass', 'soil', 'packed-soil', 'rock', 'sand']) expect(colourOf(classes[id]!), id).toBeNull();
  const mean = (id: string): number => colourOf(classes[id]!)!.reduce((sum, c) => sum + c / 3, 0);
  expect(mean('concrete')).toBeGreaterThan(mean('asphalt') + 20);
});
