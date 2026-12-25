/** What a page is told of how a ship is built, and what it makes of it. */
import { describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import { builtOf, type StructureDoc } from '@/sim/settlement/structure';
import type { Vessel } from '@/sim/vessel';
import { parkedOf, VESSEL_DOCUMENT, writeDocument } from '@/universe/documents';
import { Structures } from '@/universe/documentsOut';
import { loadLibrary } from '../session/fixtures';
import { TICK0 } from '../sim-island/helpers';
import { again, fleet, free, stock } from './documentsKit';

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
      const made = builtOf(v.id, JSON.parse(of(v).text) as StructureDoc, defs);
      expect(seen(made), `${vehicle} ${fired}`).toEqual(seen(v));
      v.parts.forEach((p, i) => expect(v3.dist(p.pos, made.parts[i]!.pos), `${vehicle} ${fired} ${p.instanceId}`).toBeLessThan(1e-9));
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

  it('has another one when a canopy, a leg or somebody aboard is not as before, the same for whoever looks first then', () => {
    const having = (kind: string): Vessel => fleet(defs).map(([id, fired]) => stock(defs, id, fired)).find((v) => v.parts.some((p) => p.modules.some((m) => m.type === kind)))!;
    const [capsule, lander] = [having('parachute'), having('legs')];
    const moduleOf = <K extends 'legs' | 'parachute'>(v: Vessel, kind: K) => v.parts.flatMap((p) => p.modules).find((m) => m.type === kind) as Extract<Vessel['parts'][number]['modules'][number], { type: K }>;
    const canopy = moduleOf(capsule, 'parachute');
    const legs = moduleOf(lander, 'legs');
    const steps: [Vessel, () => void, boolean][] = [
      [capsule, () => Object.assign(canopy, { state: 'reefed', inflation: 0.01 }), true],
      [capsule, () => (canopy.inflation = 0.4), false],
      [capsule, () => Object.assign(canopy, { state: 'full', inflation: 1 }), true],
      [capsule, () => (capsule.parts.find((p) => p.command?.crew.length)!.command!.crew[0]!.name = 'Somebody else'), true],
      [lander, () => (legs.deploy = 0.02), true],
      [lander, () => (legs.deploy = 0.7), false],
      [lander, () => (legs.deploy = 1), true],
      [lander, () => (legs.contact[0] = true), false],
      [lander, () => (legs.broken[0] = true), true],
    ];
    const running = new Map([capsule, lander].map((v) => [v, new Structures(defs, () => v)]));
    for (const [v, happens, matters] of steps) {
      const { revision } = running.get(v)!.of(v.id)!;
      happens();
      const now = running.get(v)!.of(v.id)!;
      expect(now.revision !== revision, happens.toString()).toBe(matters);
      expect(now.revision, happens.toString()).toBe(of(v).revision);
    }
    const seenBy = (v: Vessel) => builtOf(v.id, JSON.parse(of(v).text) as StructureDoc, defs);
    expect(moduleOf(seenBy(capsule), 'parachute')).toMatchObject({ state: 'full', inflation: 1 });
    expect(moduleOf(seenBy(lander), 'legs')).toMatchObject({ deploy: 1, broken: legs.broken });
  });

  it('is the same after the server read her from its store again', () => {
    for (const [vehicle, fired] of fleet(defs)) {
      const v = stock(defs, vehicle, fired);
      expect(of(again(free(v, 2e6, 1600), 'moon', defs).vessel).revision, `${vehicle} ${fired}`).toBe(of(v).revision);
    }
  });
});
