/** What a page is told of how a ship is built, and what it makes of it. */
import { describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import { builtOf, type StructureDoc } from '@/sim/settlement/structure';
import type { Vessel } from '@/sim/vessel';
import { parkedOf, VESSEL_DOCUMENT, writeDocument } from '@/universe/documents';
import { Structures } from '@/universe/documentsOut';
import { loadLibrary } from '../session/fixtures';
import { TICK0 } from '../sim-island/helpers';
import { fleet, stock } from './documentsKit';

const defs = await loadLibrary();
const of = (v: Vessel) => new Structures(defs, () => v).of(v.id)!;
/** What can be seen of how it is put together. */
const seen = (v: Vessel) => ({
  parts: v.parts.map((p) => `${v.crafts[p.craft]!.craftId} ${p.instanceId} ${p.parent < 0 ? '-' : v.parts[p.parent]!.instanceId}`),
  crafts: v.crafts.map((c) => ({ id: c.craftId, name: c.name, stage: c.nextStage })),
  armed: v.parts.map((p) => p.modules.map((m) => m.type === 'engine' && m.active)),
});
const [staged] = fleet(defs).find(([, fired]) => fired > 1)!;

describe('how a ship is built, told to somebody who sees her', () => {
  it('makes the same ship again, whatever of her is gone', () => {
    for (const [vehicle, fired] of fleet(defs)) {
      const v = stock(defs, vehicle, fired);
      const again = builtOf(v.id, JSON.parse(of(v).text) as StructureDoc, defs);
      expect(seen(again), `${vehicle} ${fired}`).toEqual(seen(v));
      v.parts.forEach((p, i) => expect(v3.dist(p.pos, again.parts[i]!.pos), `${vehicle} ${fired} ${p.instanceId}`).toBeLessThan(1e-9));
    }
  });

  it('needs no document for a ship as new, and another one after each stage', () => {
    expect(of(stock(defs, staged, 0))).toMatchObject({ vehicle: staged, revision: 0 });
    expect(new Set([0, 1, 2].map((fired) => of(stock(defs, staged, fired)).revision)).size).toBe(3);
  });

  it('stays the same while her tanks run dry, and when she is put away', () => {
    const v = stock(defs, staged, 1);
    const { revision } = of(v);
    for (const p of v.parts) p.resources = p.resources.map((kg) => kg / 2);
    expect(of(v).revision).toBe(revision);
    const text = writeDocument(VESSEL_DOCUMENT, parkedOf(v, { defs, body: 'moon', tick: TICK0, born: TICK0, batch: 1 })!);
    expect(new Structures(defs, () => ({ text })).of(v.id)!.revision).toBe(revision);
  });
});
