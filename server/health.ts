/**
 * WHAT A ROLE SAYS OF ITSELF (review 2 of this package, finding 5 (b)): `/healthz` answered `ok` in every state of the game
 * role but `stopped`, so a lobby the decode sweep keeps closed, or one frozen for an hour waiting for its database, was
 * healthy to the platform, and nothing said whether the process could serve. Now TWO ANSWERS, each true of every state:
 *
 *   HEALTHY (`ok`, the platform's health check, `/healthz`): the process is fit to stand where it stands - it serves, or it
 *     will serve without a restart. A rollout's new process waits for the lease in `standby` and must pass this check
 *     (the old process is told to stop only then: ARCHITECTURE 16.2's overlap), so standby is healthy.
 *   READY (`ready`, `/readyz`): the process serves players now - the gateway takes sockets, the clocks run.
 *
 * And the state with how long it has stood in it, in both bodies. Per state of the game role:
 *
 *   preparing   UNHEALTHY YET: the definitions and the ground of the launch bodies are being read. A rollout keeps the old
 *               process until the new one is healthy, so one that cannot read them never takes a universe over
 *   standby     healthy, not ready (prepared, waits for the lease; the gateway refuses with `standby`)
 *   starting    healthy, not ready (the lease is held, the store read, the isolate restoring)
 *   active      healthy, READY
 *   recovering  healthy, not ready: every clock stands for the database. NOT unhealthy - the platform restarting the
 *               process would turn a wait into a loss (the kept batches die with it); how long it has stood is in the body
 *   draining    healthy, not ready (going away by the platform's own word)
 *   closed      UNHEALTHY: the decode sweep refused stored rows; no restart cures it, and no deploy may put such a
 *               process in the place of one that serves (the operator reads the rows on /ops)
 *   stopped     UNHEALTHY (it is ending)
 */

/** The game role's states (server/roles/game.ts). */
export type GameState = 'preparing' | 'standby' | 'starting' | 'active' | 'recovering' | 'draining' | 'stopped' | 'closed';

/** A role's answer: what the program entry's `/healthz` and `/readyz` read (deploy/roles/types.ts `RoleHealth`). */
export interface HealthAnswer {
  ok: boolean;
  ready: boolean;
  /** The role's state, and the seconds it has stood in it. */
  state: string;
  forS: number;
  detail?: Record<string, unknown>;
}

const HEALTHY: Record<GameState, boolean> = { preparing: false, standby: true, starting: true, active: true, recovering: true, draining: true, closed: false, stopped: false };

/** The game role's answer in `state`, entered at `sinceMs` (both on one clock with `nowMs`). */
export function gameHealth(state: GameState, sinceMs: number, nowMs: number, detail: Record<string, unknown> = {}): HealthAnswer {
  return { ok: HEALTHY[state], ready: state === 'active', state, forS: Math.max(0, Math.round((nowMs - sinceMs) / 100) / 10), detail: { ...detail, degraded: state === 'recovering' || state === 'closed' } };
}
