/**
 * WHO FALLS ASLEEP AND WHO IS WOKEN among members that rest on each other. (A contact that wakes a sleeper is judged with
 * the pairs of the step: `wakeByContact` of ./pairs.ts.)
 */
import { v3 } from '@/core/math/vec3';
import { fallAsleep, SLEEP_TIME } from '../dynamics/integrator';
import type { IslandImpl } from './island';
import type { Rec } from './members';
import { OUTCOME_ORDER } from './outcomes';
import type { PreStep } from './step';
import { SUPPORT_LEAN } from './supports';

/** Wake a member asleep; told at the end of the step (`toldAtTick`). */
export function wakeNow(island: IslandImpl, rec: Rec): void {
  const v = rec.vessel;
  v.hold = null;
  v.anchor = null;
  v.restTimer = 0;
  if (island.recordOps && island.mode === 'authoritative') {
    const had = island.outcomes.get(rec);
    island.outcomes.set(rec, had ? OUTCOME_ORDER.filter((o) => had.includes(o) || o === 'awake') : ['awake']);
    island.toldAtTick.add(rec);
  }
}

/**
 * WHAT RESTS ON A SUPPORT WAKES WITH IT (`Supports`). Asked wherever the island is between two steps and a member may have
 * been changed: at the end of a step, after an input, after a removal. The server's alone, as every wake by a contact.
 */
export function wakeUnsupported(island: IslandImpl): void {
  if (island.midStep || island.mode !== 'authoritative' || island.hook !== island.pass) return;
  island.supports.changes(island.active, island.unsupported);
  if (island.unsupported.size === 0) return;
  for (const rec of island.active) if (island.unsupported.has(rec)) wakeNow(island, rec);
  island.unsupported.clear();
}

/**
 * WHO OF A GROUP FALLS ASLEEP: each member that has been at rest for the sleep time, if what it rests on is held or falls
 * asleep with it. So a pile comes to rest from the ground up, or all at once, and nothing sleeps on what still moves.
 */
export function restGroup(island: IslandImpl, group: Rec[], pres: readonly PreStep[], dt: number): void {
  const tired = new Set<Rec>();
  for (const rec of group) {
    const v = rec.vessel;
    if (v.hold === null && v.restTimer >= SLEEP_TIME && !v.destroyed && v.parts.length > 0) tired.add(rec);
  }
  if (tired.size === 0) return;
  const loads = island.pass.solved(island.tick).filter((p) => p.load > 0);
  for (let fewer = true; fewer; ) {
    fewer = false;
    for (const p of loads) {
      const a = island.byVesselId.get(p.a);
      const b = island.byVesselId.get(p.b);
      if (!a || !b || a.vessel.hold !== null || b.vessel.hold !== null || tired.has(a) === tired.has(b)) continue;
      // The share of the load that is weight, from a up to b.
      const press = { x: p.press[0], y: p.press[1], z: p.press[2] };
      const lift = v3.dot(press, v3.normalize(a.vessel.r)) / Math.max(v3.len(press), Number.MIN_VALUE);
      if (lift > -SUPPORT_LEAN && tired.has(b)) fewer = tired.delete(b) || fewer;
      if (lift < SUPPORT_LEAN && tired.has(a)) fewer = tired.delete(a) || fewer;
    }
  }
  for (let k = 0; k < group.length; k++) if (tired.has(group[k]!)) fallAsleep(group[k]!.vessel, pres[k]!.env, dt);
}
