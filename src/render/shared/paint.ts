/** WHAT A FACE THAT ITS OWNER PAINTS IS DRAWN WITH, under one name in every renderer and in the packs. */
import type { LookDef } from '@/core/contracts/form';

/** Stands before the name of a colour (data/defs/render/materials/paints.json): the material of a face that has it. */
export const PAINTED = 'paint/';

/** The material of a face that a look calls `id`: `@slot` in the colour the slot has while nobody has chosen another. */
export function paintedAs(id: string, paint: LookDef['paint'] | undefined): string {
  const slot = id.startsWith('@') ? paint?.[id.slice(1)] : undefined;
  return slot ? `${PAINTED}${slot.default}` : id;
}
