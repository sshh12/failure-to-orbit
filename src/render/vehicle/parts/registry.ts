/**
 * Generator registry: `PartVisualDef.generator` id -> function that builds the part's models.
 * Adding a new kind of part is one entry here plus a visuals file under data/defs/visuals/parts/; a part that
 * has a form and no such file is drawn from its look (./kit.ts).
 */
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import { kitPart } from './kit';
import type { PartGenerator, PartVisual } from './types';

const generators = new Map<string, PartGenerator>();

export function registerGenerator(id: string, generator: PartGenerator): void {
  generators.set(id, generator);
}

export function generatorIds(): string[] {
  return [...generators.keys()].sort();
}

export function hasGenerator(id: string): boolean {
  return generators.has(id);
}

/** Whether there is anything to draw a part from: its generator's parameters, or its form with the look over it. */
export const canBeDrawn = (def: PartDef | undefined): def is PartDef => !!def && (def.visual !== null || !!def.form);

/** Build the visual of a part definition. Throws when there is nothing to draw it from, or its generator is unknown. */
export function generatePart(defs: DefLibrary, def: PartDef): PartVisual {
  if (!def.visual) {
    if (!def.form) throw new Error(`part "${def.id}" has neither a visual definition (data/defs/visuals/parts/${def.id}.json) nor a form (data/defs/things/${def.id})`);
    return kitPart(def, def.form);
  }
  const g = generators.get(def.visual.generator);
  if (!g) throw new Error(`part "${def.id}": unknown generator "${def.visual.generator}"`);
  return g({ def, params: def.visual.params ?? {}, defs });
}
