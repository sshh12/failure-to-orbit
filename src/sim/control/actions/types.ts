import type { ActionArg, ActionDef } from '@/core/contracts/control';
import type { PartKey } from '@/core/contracts/ids';
import type { SimEvent } from '@/core/contracts/sim';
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
