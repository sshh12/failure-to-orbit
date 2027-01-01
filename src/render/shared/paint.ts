/** WHAT A FACE THAT ITS OWNER PAINTS IS DRAWN WITH, under one name in every renderer and in the packs. */
import type { LookDef } from '@/core/contracts/form';

/** Stands before the name of a colour (data/defs/render/materials/paints.json): the material of a face that has it. */
export const PAINTED = 'paint/';

/** Ends the name of a paint that is laid over a face as a mark, `<material>.laid`. */
const LAID = '.laid';
export const laid = (id: string): string => `${id}${LAID}`;
export const isLaid = (id: string): boolean => id.endsWith(LAID);
/** The material that a mark is painted with, and any other as it is. */
export const unlaid = (id: string): string => (isLaid(id) ? id.slice(0, -LAID.length) : id);

/** The material of a face that a look calls `id`: `@slot` in the colour the slot has while nobody has chosen another. */
export function paintedAs(id: string, paint: LookDef['paint'] | undefined): string {
  if (isLaid(id)) return laid(paintedAs(unlaid(id), paint));
  const slot = id.startsWith('@') ? paint?.[id.slice(1)] : undefined;
  return slot ? `${PAINTED}${slot.default}` : id;
}
