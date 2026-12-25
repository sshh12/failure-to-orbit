import type { JointDrive } from '@/core/contracts/settlement';
import type { CraftId, SettlementId } from '@/core/contracts/ids';
import type { Quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import type { BoxTree, SupportSet } from '@/sim/support/types';
import type { PartRuntime } from '@/sim/vessel/types';

/** One module. `of` is the part a set was made from: where its joints stand, and what a blow does to it. */
export interface SettlementSolid {
  craft: CraftId;
  p: Vec3;
  q: Quat;
  sets: { part: string; of: PartRuntime; set: SupportSet; p: Vec3; q: Quat }[];
  mass: number;
  key: number;
}

/** Made by build.ts once per (settlement, revision) from modules made once per (definition, joints, damage); shared by every island and by the client. */
export interface SettlementBody {
  modules: SettlementSolid[];
  /** Over the boxes of the modules, in the axes of the body. */
  tree: BoxTree;
  /** The ball round all of it, in the axes of the body. */
  centre: Vec3;
  radius: number;
}
/** What an island holds of a settlement near it: 40 bytes and 30 for each drive that moves. */
export interface Fixture {
  id: SettlementId;
  revision: number;
  seq: number;
  drives: JointDrive[];
  /** Null on a replica until the document is there: its first step waits for it. */
  body: SettlementBody | null;
  /** The revision `body` is of: behind the other while the new document is on its way. */
  made: number;
}
