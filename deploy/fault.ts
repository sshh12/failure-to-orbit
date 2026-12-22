/**
 * THE PROCESS's TWO LAST ANSWERS (review 2 of server-persistence, finding 5): what `/healthz` and `/readyz` say of the roles
 * of the process, and what happens to a throw nothing caught.
 *
 * HEALTH AND READINESS (`healthDocument`): `/healthz` is 200 when every role is healthy - the platform's health check, which a
 * rollout's new process must pass while it waits for the lease in standby - and `/readyz` is 200 when every role serves now.
 * Both bodies name the release (build and commit), each role's state and how long it has stood in it (server/health.ts says what
 * each state answers); nothing of a role's detail is public (it stays on the operator's door).
 *
 * AN UNCAUGHT EXCEPTION OR AN UNHANDLED REJECTION (`installFaultHandlers`): until this the entry had no handler, and a throw on
 * the main thread (for one, the store's "batches are numbered without gaps" inside the link's message handler) ended the
 * process with a raw stack on stderr and no event in the structured log. Now ONE LINE in the log with what an operator needs
 * (which of the two, the message, the first frames of the stack, the roles), then the process ends THROUGH THE SAME DOOR THE
 * ISOLATE's `fatal` USES: each role's own `fault` (the game role's `die`: `fault-exit`, no drain, exit 1 - the platform restarts
 * it and it recovers from the store's whole batches). A role with no such door, or one already ending, is ended by the exit
 * that follows (`graceMs`).
 */
import type { BuildIdentity, RoleHealth } from './roles/types';

export interface HealthPart {
  name: string;
  ok: boolean;
  ready: boolean;
  state: string | null;
  forS: number | null;
}

/** The public body and status of `/healthz` (`which` = 'health') or `/readyz` ('ready') for the roles of the process; a page of another origin (the shell's) may read both. */
export function healthDocument(roles: readonly { name: string; health: () => RoleHealth }[], { buildId, commit }: Pick<BuildIdentity, 'buildId' | 'commit'>, which: 'health' | 'ready'): { status: number; headers: Record<string, string>; body: { ok: boolean; ready: boolean; buildId: string; commit: string | null; roles: HealthPart[] } } {
  const parts = roles.map(({ name, health }) => {
    const h = health();
    return { name, ok: h.ok, ready: h.ready ?? h.ok, state: h.state ?? null, forS: h.forS ?? null };
  });
  const ok = parts.every((p) => p.ok);
  const ready = parts.every((p) => p.ready);
  return { status: (which === 'health' ? ok : ready) ? 200 : 503, headers: { 'Access-Control-Allow-Origin': '*' }, body: { ok, ready, buildId, commit, roles: parts } };
}

export type FaultDoor = (why: string, fields: Record<string, unknown>) => void;

export interface FaultHandlersOptions {
  /** The process (or a stand-in): where the two events are listened for. */
  proc: { on(event: 'uncaughtException' | 'unhandledRejection', listener: (e: unknown) => void): unknown };
  log: { error(event: string, fields?: Record<string, unknown>): void };
  /** The roles' own doors, asked at the fault (roles started later are included). */
  doors: () => readonly FaultDoor[];
  exit: (code: number) => void;
  /** How long the roles' doors have before the process is ended regardless (ms; the game role's own exit comes at 50). */
  graceMs?: number;
}

/** The first lines of a stack: enough to find the place, not a page of the log. */
const FRAMES = 12;

export function installFaultHandlers(o: FaultHandlersOptions): void {
  let ending = false;
  const fault = (kind: 'uncaughtException' | 'unhandledRejection', e: unknown): void => {
    const error = e instanceof Error ? e : new Error(typeof e === 'string' ? e : JSON.stringify(e) ?? String(e));
    const fields = { kind, error: error.message, name: error.name, stack: (error.stack ?? '').split('\n').slice(0, FRAMES).join('\n') };
    if (ending) {
      // (A second one while the first ends the process: said, nothing more.)
      o.log.error('fault-again', fields);
      return;
    }
    ending = true;
    o.log.error('fault-uncaught', fields);
    const why = kind === 'uncaughtException' ? 'an uncaught exception on the main thread' : 'an unhandled rejection on the main thread';
    for (const door of o.doors()) {
      try {
        door(why, fields);
      } catch (d) {
        o.log.error('fault-door-failed', { error: (d as Error).message });
      }
    }
    setTimeout(() => o.exit(1), o.graceMs ?? 100);
  };
  o.proc.on('uncaughtException', (e) => fault('uncaughtException', e));
  o.proc.on('unhandledRejection', (e) => fault('unhandledRejection', e));
}
