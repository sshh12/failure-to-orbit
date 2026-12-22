/**
 * What a role says of itself, two answers:
 *
 *   healthy (`ok`, `/healthz`): fit to stand where it stands: it serves, or it will serve without a restart. A rollout's
 *     new process waits for the lease in `standby` and is healthy there: the old one is told to stop only then.
 *   ready (`ready`, `/readyz`): it serves players now: the gateway takes sockets and the clocks run.
 *
 *   preparing   unhealthy yet: the definitions and the ground of the launch bodies are being read. A rollout keeps the old
 *               process until the new one is healthy, so one that cannot read them never takes a universe over
 *   standby     healthy, not ready (prepared, waits for the lease)
 *   starting    healthy, not ready (the store is read, the universe restored)
 *   active      healthy, ready
 *   recovering  healthy, not ready: every clock stands for the database. Not unhealthy: a restart would lose the kept batches
 *   draining    healthy, not ready (going away by the platform's own word)
 *   stopped     unhealthy
 */

/** The game role's states (server/roles/game.ts). */
export type GameState = 'preparing' | 'standby' | 'starting' | 'active' | 'recovering' | 'draining' | 'stopped';

/** A role's answer: what the program entry's `/healthz` and `/readyz` read (deploy/roles/types.ts `RoleHealth`). */
export interface HealthAnswer {
  ok: boolean;
  ready: boolean;
  /** The role's state, and the seconds it has stood in it. */
  state: string;
  forS: number;
  detail?: Record<string, unknown>;
}

const HEALTHY: Record<GameState, boolean> = { preparing: false, standby: true, starting: true, active: true, recovering: true, draining: true, stopped: false };

/** The game role's answer in `state`, entered at `sinceMs` (both on one clock with `nowMs`). */
export function gameHealth(state: GameState, sinceMs: number, nowMs: number, detail: Record<string, unknown> = {}): HealthAnswer {
  return { ok: HEALTHY[state], ready: state === 'active', state, forS: Math.max(0, Math.round((nowMs - sinceMs) / 100) / 10), detail: { ...detail, degraded: state === 'recovering' } };
}
