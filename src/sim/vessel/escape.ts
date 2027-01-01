/**
 * A TOWER THAT IS ARMED FIRES BY ITSELF WHEN THE STACK BREAKS UNDER IT: the crew has half a second, and no hand is that fast.
 * It is judged where a vessel divides and from the division alone, so that the server, which breaks it, and a replica, which is told
 * the joint, come to the same abort in the same step.
 */
import type { CraftRuntime, PartRuntime, StepContext, Vessel } from './types';
import { STAGE_LOCKOUT } from './types';

type Tower = Extract<PartRuntime['modules'][number], { type: 'les' }>;

/** The tower that can still take craft `craft` of a vessel away, or null. */
export function towerOf(vessel: Vessel, craft: number): Tower | null {
  for (const p of vessel.parts) if (p.craft === craft) for (const m of p.modules) if (m.type === 'les' && !m.fired && !m.jettisoned) return m;
  return null;
}

/** Whoever aborts by hand has decided: their tower is armed no more, and one that fired armed did it by itself. */
export function disarm(vessel: Vessel, craft: number): void {
  for (const p of vessel.parts) if (p.craft === craft) for (const m of p.modules) if (m.type === 'les') m.armed = false;
}

/** An abort that runs on craft `craft` is its tower's own doing and no hand's. */
export const firesByItself = (vessel: Vessel, craft: number): boolean => vessel.parts.some((p) => p.craft === craft && p.modules.some((m) => m.type === 'les' && m.armed));

/** A division nobody asked for: a part is gone, or a joint gave way with no decoupler fired in it and no clamp let go. */
export const gaveWay = (parts: readonly PartRuntime[], cut: readonly number[], removed: readonly number[]): boolean =>
  removed.length > 0 || cut.some((i) => !parts[i]!.modules.some((m) => (m.type === 'decoupler' && m.fired) || (m.type === 'launchClamp' && m.released)));

/**
 * Craft `craft` of `vessel` has lost the parts named. With one that carries an engine of its abort the stack is broken, also when the
 * engine went before it, and the abort begins with the next step. (An engine alone is no reason to leave a sound stage.)
 */
export function leaveBrokenStack(vessel: Vessel, craft: CraftRuntime, lost: readonly string[], ctx: StepContext): void {
  const { abort, parts } = craft.vehicle;
  const carried = (engine: string): boolean => lost.includes(parts.find((p) => p.id === engine)?.parent ?? '');
  if (!abort.some((a) => a.kind === 'shutdownEngines' && a.parts.some(carried))) return;
  if (craft.pending.some((p) => p.stageIndex < 0) || towerOf(vessel, vessel.crafts.indexOf(craft))?.armed !== true) return;
  craft.pending = abort.map((action) => ({ action, timeLeft: action.delay ?? 0, stageIndex: -1 }));
  craft.stageLockout = STAGE_LOCKOUT;
  ctx.events.push({ type: 'escape', ut: ctx.ut, vesselId: vessel.id });
}
