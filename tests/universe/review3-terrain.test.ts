/**
 * REVIEW 3 OF THE PACKAGE (docs/qa/v2/universe-directory.review-3.md), FINDING 3, BY THE LEAD's LAW F3 OF REQUEST
 * universe-directory-55 (decided against ARCHITECTURE 5.6 rule 6 as built). The review's probe C-terrain
 * (out/scratch/universe-directory-review-3/c-terrain.test.ts) made a case, in the lab of ./lazy-terrain.test.ts: the staged
 * library, the baked tiles of Mimas, `runAwaited` as the shard's lanes, a store with no room for Mimas.
 *
 * F3. AN ISLAND's FAULT IS ITS OWN. An island that cannot have its ground leaves the live clock ALONE, with its own pilots
 *     told; no pilot outside that island is moved or told. A pilotless object that cannot be stepped is held as the expiry
 *     rules and rails allow; it takes nobody with it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createBodySystem, type BodySystem } from '@/sim/bodies/bodySystem';
import { assembleVessel, createCraft, seededCraftIds, structureOf, type Vessel } from '@/sim/vessel';
import { createPart, emptyVessel } from '@/sim/vessel/assemble';
import { UniverseHost } from '@/universe/host';
import { ManualTime, MemoryStorage } from '@/universe/memory';
import type { Effect } from '@/universe/records';
import { Universe } from '@/universe/universe';
import { createRealTerrain, loadLibraryOver } from '../../tools/sim/realWorld';
import { TICK0, VEHICLE } from '../unit/sim-island/helpers';
import { hasTiles, passOver } from '../unit/sim-island/lazyGround';

const MIB = 1024 * 1024;
const SITE: Vec3 = v3.normalize({ x: 0.48, y: -0.6, z: 0.64 });

function capsule(defs: DefLibrary, craftId: string, owner: string, r: Vec3, v: Vec3): Vessel {
  const vessel = assembleVessel(defs, VEHICLE, { stagesAlreadyFired: 7, craft: { craftId, joinedTick: TICK0, ids: seededCraftIds() } });
  vessel.r = v3.clone(r);
  vessel.v = v3.clone(v);
  vessel.hold = null;
  vessel.surface = 'none';
  vessel.anchor = null;
  for (const c of vessel.crafts) c.ownerId = owner;
  return vessel;
}

/** One part as a vessel of its own (debris: nobody can command it). */
function fragment(defs: DefLibrary, id: string, r: Vec3, v: Vec3): Vessel {
  const def = defs.parts['meridian-interstage-2']!;
  const piece = emptyVessel(id, def.name, createCraft(defs.vehicles[VEHICLE]!, { craftId: id }));
  piece.parts.push(createPart(def.id, def, 'debris'));
  piece.r = v3.clone(r);
  piece.v = v3.clone(v);
  structureOf(piece);
  return piece;
}

describe.skipIf(!hasTiles('mimas'))('review 3, finding 3: a pilotless object whose ground is refused (request -55, F3)', () => {
  let defs: DefLibrary;
  let system: BodySystem;
  beforeAll(async () => {
    defs = await loadLibraryOver();
    system = createBodySystem(defs);
  });

  it('A SPENT PART ON ITS WAY INTO MIMAS, ITS GROUND REFUSED (no room in the store): Bob and Cat, coasting about Saturn 400,000 and 600,000 km from it on the live clock, fly on on the live clock, their islands at the live tick, told nothing; the part waits by itself', async () => {
    const terrain = await createRealTerrain(defs, { bodies: ['mimas'], preload: 'launchSystems', cacheBytes: 1 * MIB });
    const time = new ManualTime(1_000_000, 1_900_000_000_000);
    const u = new Universe({ defs, system, rules: { ...DEFAULT_UNIVERSE_RULES, contact: { ...DEFAULT_UNIVERSE_RULES.contact, fragmentMassLimit: 0 } }, time, storage: new MemoryStorage(), epochTick: TICK0 });
    const host = new UniverseHost({ universe: u, terrain });
    const effects: Effect[] = [];
    host.listener = { events: () => undefined, gone: () => undefined, effect: (e) => void effects.push(e) };
    try {
      const saturn = system.body('mimas').parentId!;
      const mu = system.body(saturn).mu;
      const fly = (id: string, owner: string, r0: number, sign: number): void => {
        u.account(owner);
        host.enter(capsule(defs, id, owner, { x: sign * r0, y: 0, z: 0 }, { x: 0, y: sign * Math.sqrt(mu / r0), z: 0 }), saturn, u.liveTick());
        u.connect(owner, owner.toUpperCase());
        expect(u.attach(owner, id)).toMatchObject({ ok: true });
        host.settle();
      };
      const run = async (seconds: number): Promise<void> => {
        for (let done = 0; done < seconds; done += 0.1) {
          time.advance(100);
          await host.runAwaited({ upMs: time.upMs() });
        }
      };
      fly('beta', 'bob', 400_000_000, 1);
      fly('gamma', 'cat', 600_000_000, -1);
      await run(5);
      expect(['bob', 'cat'].map((id) => u.pilots.get(id)!.clockId), 'before the part').toEqual(['live', 'live']);
      effects.length = 0;
      // The spent part: a pass into the ground of Mimas, entered as a passive row the live clock paces.
      const a = passOver(system, 'mimas', SITE, -50_000, 500, 60_000, u.liveTick());
      host.enter(fragment(defs, 'junk', a.r, a.v), 'mimas', u.liveTick());
      host.settle();
      await run(20);
      expect(host.terrainRefusals().map((r) => r.bodyId), 'the store refused the ground of Mimas').toContain('mimas');
      expect(['bob', 'cat'].map((id) => u.pilots.get(id)!.clockId), 'the clocks of two pilots nowhere near the part').toEqual(['live', 'live']);
      for (const id of ['beta', 'gamma']) {
        const h = host.islands.get(u.vessel(id)!.islandId!)!;
        expect({ behind: h.behind, held: h.terrainHold, clock: h.clockId }, `${id}'s island on the host`).toEqual({ behind: false, held: false, clock: 'live' });
      }
      const told = effects.filter((e): e is Extract<Effect, { kind: 'notice' }> => e.kind === 'notice' && (e.accountIds.includes('bob') || e.accountIds.includes('cat')));
      expect(told.map((n) => n.text), 'what Bob and Cat were told').toEqual([]);
      expect(u.row('junk')?.status ?? 'gone', 'the part').not.toBe('attended');
    } finally {
      host.dispose();
    }
  });
});
