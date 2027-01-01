import type { ActionArg, ActionDef } from '@/core/contracts/control';
import type { PartKey } from '@/core/contracts/ids';
import type { SimEvent } from '@/core/contracts/sim';
import type { DeviceHit } from '@/core/contracts/support';
import type { Vec3 } from '@/core/math/vec3';
import { findPart } from '../../vessel/ids';
import type { PartRuntime, StationRuntime, Vessel } from '../../vessel/types';
import type { Profile } from '../stations';

/** Who presses, where, and what only the island around the vessel can do. */
export interface ActionContext {
  readonly vessel: Vessel;
  /** The craft they sit in, by its place in the vessel. */
  readonly craft: number;
  readonly station: StationRuntime;
  readonly profile: Profile;
  readonly ut: number;
  /** Pa of oxygen in the air about the vessel. */
  oxygen(): number;
  emit(event: SimEvent): void;
  /** Any part of any vessel here, by its key. */
  find(key: PartKey): PartRuntime | null;
  /** The devices of a kind whose line comes within `reach` of a point, in the axes the vessel is stepped in. */
  devices(type: string, at: Vec3, reach: number): DeviceHit[];
  /** The shield behind a catapult stands up, or lies down. */
  shield(on: DeviceHit, up: boolean): void;
  /** What the vessel would run into on its way from `a` to `b` along the deck of a part, `half` of its breadth to either side. */
  inTheWay(on: PartKey, a: Vec3, b: Vec3, up: Vec3, half: number): 'somebody' | 'something' | null;
  /** Where the vessel is: its weight, m/s^2, and how the air goes there, m/s, in the axes the vessel is stepped in. */
  gravity(): number;
  air(): Vec3;
  /** Acts that divide the vessel or turn it over. Each answers null when it was done, else why not. */
  stage(): string | null;
  abort(): string | null;
  undock(part: number): string | null;
  /** Why the law of the station cannot fly this craft at a level, here and now; null = it can. */
  cannot(level: string): string | null;
  /** Null: the part the craft is flown from by itself. */
  controlPoint(part: number | null): string | null;
}

/** Somebody's own hands: what is in their reach is known where they are. */
export interface OwnHands {
  /** Null when it was done, else why not. */
  use(key: PartKey, verb: string, item: string): string | null;
  /** They are fetched from where they drift or swim. */
  rescue(): string | null;
}

/** What a button does. One file each; `check` changes nothing and says in a sentence why it cannot be. */
export interface ActionHandler {
  readonly does: string;
  check(ctx: ActionContext, def: ActionDef, arg: ActionArg): string | null;
  /** Null when it was done; a stack or a joint may still say no. */
  run(ctx: ActionContext, def: ActionDef, arg: ActionArg): string | null;
  /**
   * What somebody does with their own hands wherever they are, on their feet or in a seat: judged by what is in their reach and not by
   * the craft. Null when it was done, else why not.
   */
  byHand?(hands: OwnHands, def: ActionDef, arg: ActionArg): string | null;
}

/** The answer to what the game has a name for and no hands yet. */
export const NOT_YET = 'Not yet';
export const notYet = (does: string): ActionHandler => ({ does, check: () => NOT_YET, run: () => NOT_YET });

const MISSING = 'No such part';
/** The part of this vessel an argument names. */
export function partOf(ctx: ActionContext, arg: ActionArg): number | string {
  if (arg.kind !== 'part' && arg.kind !== 'partNumber') return MISSING;
  const at = findPart(ctx.vessel, arg.key);
  return at < 0 ? MISSING : at;
}
