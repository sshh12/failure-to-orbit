/** WHAT GOES ON WITHOUT THE PAGE: the goals the server flies for a player, and the towns and stations they plan. */
import type { CommandResult } from '@/core/contracts/controls';
import type { GoalRecord } from '@/core/contracts/plan';
import type { Store } from '@/core/contracts/session';
import type { SettlementAsk } from '@/core/contracts/settlement';
import type { GoalMessage } from '@/core/contracts/wire';

/** `founded`: the id of the town or station it has founded. */
export type SettledResult = CommandResult & { founded?: string };

export interface Orders {
  /** The player's goals as the server last told them, those that are over among them for some days. (It says nothing to whoever never had one.) */
  readonly goals: Store<readonly GoalRecord[]>;
  /** The server's up-time now, ms: what a goal's `dueUpMs` counts by; null before it has said it. */
  upNow(): number | null;
  goal(ask: GoalMessage['ask']): Promise<CommandResult>;
  /** `settlement`: the one that is meant; null: the ask itself says. */
  settle(settlement: string | null, op: SettlementAsk): Promise<SettledResult>;
}
