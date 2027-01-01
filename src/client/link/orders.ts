/** WHAT GOES ON WITHOUT THE PAGE: the goals the server flies for a player, and the towns and stations they plan. */
import type { CommandResult } from '@/core/contracts/controls';
import type { GoalId } from '@/core/contracts/ids';
import type { FlightPlan, GoalRecord, PlanAnswer } from '@/core/contracts/plan';
import type { Store } from '@/core/contracts/session';
import type { SettlementAsk } from '@/core/contracts/settlement';
import type { GoalMessage } from '@/core/contracts/wire';

/** `founded`: the id of the town or station it has founded. */
export type SettledResult = CommandResult & { founded?: string };

export type PlanFound = (answer: PlanAnswer | null) => void;

export interface Orders {
  /** The player's goals as the server last told them, those that are over among them for some days. (It says nothing to whoever never had one.) */
  readonly goals: Store<readonly GoalRecord[]>;
  /** The server's up-time now, ms: what a goal's `dueUpMs` counts by; null before it has said it. */
  upNow(): number | null;
  /** The way each goal is flown by, as far as the server has told it. */
  readonly plans: Store<ReadonlyMap<GoalId, FlightPlan>>;
  /**
   * `found`: what came of the way that was asked for; null: no answer will come, for the session it was asked in is over. Where the command
   * itself is refused it is never called.
   */
  goal(ask: GoalMessage['ask'], found?: PlanFound): Promise<CommandResult>;
  /** Of what was asked for with this `found` and is not answered yet nothing more is wanted: the ship goes on as if it had never been asked. */
  takeBack(found: PlanFound): Promise<CommandResult>;
  /** `settlement`: the one that is meant; null: the ask itself says. */
  settle(settlement: string | null, op: SettlementAsk): Promise<SettledResult>;
}
