/** A TOWN MADE READY FOR ITS STATE, FROM ITS DOCUMENT: the server keeps the state by it, and a page reads by the same what the server said. */
import type { PartKey } from '@/core/contracts/ids';
import type { SettlementDoc } from '@/core/contracts/settlement';
import { drivePose, driveTime } from '@/core/form/drive';
import { RAD } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import type { BodySystem } from '../bodies/bodySystem';
import type { BodyFrames } from '../island/frames';
import { ROOM_AIR } from '../person/zones';
import { assemblyOf, standing, type Makers, type Standing } from './build';
import { makeTown, siteDaylight, type Town } from './state';

export interface TownWorld {
  make: Makers;
  system: BodySystem;
  /** For the air outside; null: there is none. */
  frames: Pick<BodyFrames, 'base'> | null;
  /** The live clock's UT at an up-time, s. */
  utOf(upMs: number): number;
}

/** A part of a module as its document has it; null: there is none, or it is gone. */
export function partAt(doc: SettlementDoc, key: PartKey, make: Makers): Standing['parts'][number] | null {
  const m = doc.modules.find((x) => x.craft === key.craft);
  return (m && standing(m, make).parts.find((p) => p.instanceId === key.part)) ?? null;
}

/** Of a settlement on a body: one in orbit is a vessel and has no state of its own. */
export function townFrom(doc: SettlementDoc, { make, system, frames, utOf }: TownWorld): Town {
  const assembly = assemblyOf(doc, make);
  const { lat, lon } = doc.site!;
  const damage = new Map(doc.modules.map((m) => [m.craft, m.parts]));
  const soft = (key: PartKey, joint: string): number => {
    const def = partAt(doc, key, make)?.def.modules.find((m) => m.type === 'drive' && m.joint === joint);
    return def?.type === 'drive' ? def.soft : 0;
  };
  const height = doc.modules.length === 0 ? 0 : v3.len(v3.fromTuple(doc.modules[0]!.p)) - system.body(doc.body).radius;
  return makeTown({
    assembly,
    berths: [],
    // (One mixture and one pressure for every room.)
    air: { nominal: ROOM_AIR, outside: frames?.base(doc.body).atmosphereAt(height).pressure ?? 0 },
    daylight: siteDaylight(system, doc.body, lat * RAD, lon * RAD, utOf),
    joints: {
      at: (d, upMs) => drivePose(d, soft(d.key, d.joint), { upMs }).q,
      still: (d) => ('upMs' in d.at ? d.at.upMs : 0) + driveTime(d, soft(d.key, d.joint)) * 1000,
    },
    damage: (p) => damage.get(assembly.crafts[p.craft]!.craftId)?.[p.instanceId]?.damage ?? 0,
  });
}
