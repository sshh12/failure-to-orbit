/**
 * WHO FALLS ASLEEP AND WHO IS WOKEN among members that rest on each other. (A contact that wakes a sleeper is judged with
 * the pairs of the step: `wakeByContact` of ./pairs.ts.)
 */
import type { Hold } from '@/core/contracts/support';
import { v3 } from '@/core/math/vec3';
import { letGo } from '../support/hold';
import { beginTrack, type Floor, rideOn, tieDown } from './carriers';
import type { Near } from './fixtures';
import type { IslandImpl } from './island';
import type { Rec } from './members';
import { OUTCOME_ORDER } from './outcomes';
import type { PreStep } from './step';
import { SUPPORT_LEAN } from './supports';

/** Wake a member asleep; told at the end of the step (`toldAtTick`). */
export function wakeNow(island: IslandImpl, rec: Rec): void {
  letGo(rec.vessel);
  beginTrack(island, rec);
  changedHold(island, rec, 'awake');
}

/** What holds a member is told at the end of the step, whole. */
export function changedHold(island: IslandImpl, rec: Rec, what: 'asleep' | 'awake'): void {
  if (!island.recordOps || island.mode !== 'authoritative') return;
  const had = island.outcomes.get(rec);
  island.outcomes.set(rec, had ? OUTCOME_ORDER.filter((o) => had.includes(o) || o === what) : [what]);
  island.toldAtTick.add(rec);
}

/** A sleeper is held on something else than it was, where it lies. */
export function movesOver(island: IslandImpl, rec: Rec, hold: Hold): void {
  rec.vessel.hold = hold;
  if (hold.kind === 'asleep') changedHold(island, rec, 'asleep');
}

/**
 * Those who ride on something under way: what came to rest on the body takes them along, and who can no longer lie where they were tied
 * down is let go. `look`: their grip is looked at (once a control tick). The server's alone.
 */
export function ridersRest(island: IslandImpl, look: boolean): void {
  if (island.mode !== 'authoritative') return;
  for (const rec of island.active) {
    const next = rideOn(island, rec, look);
    if (next === 'loose') wakeNow(island, rec);
    else if (next !== null) movesOver(island, rec, next);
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
 * asleep with it. So a pile comes to rest from the ground up, or all at once, and nothing sleeps on what still moves against it.
 * `nears`: what each met; `floor`: what moves under each (`floorsUnder`).
 */
export function restGroup(island: IslandImpl, group: readonly Rec[], pres: readonly PreStep[], nears: readonly (Near | null)[], floor: (k: number) => Floor | null): void {
  const { restTime } = island.deps.rules.support;
  const tired = new Set<Rec>();
  for (const rec of group) {
    const v = rec.vessel;
    if (v.hold === null && v.restTimer >= restTime && !v.destroyed && v.parts.length > 0) tired.add(rec);
  }
  if (tired.size === 0) return;
  const loads = island.pass.solved(island.tick).filter((p) => p.load > 0);
  for (let fewer = true; fewer; ) {
    fewer = false;
    for (const p of loads) {
      const a = island.byVesselId.get(p.a);
      const b = island.byVesselId.get(p.b);
      if (!a || !b || a.vessel.hold !== null || b.vessel.hold !== null || tired.has(a) === tired.has(b)) continue;
      // (What sleeps on something under way asks nothing of that.)
      const [up, low] = tired.has(b) ? [b, a] : [a, b];
      if (floor(group.indexOf(up))?.rec === low) continue;
      // The share of the load that is weight, from a up to b.
      const press = { x: p.press[0], y: p.press[1], z: p.press[2] };
      const lift = v3.dot(press, v3.normalize(a.vessel.r)) / Math.max(v3.len(press), Number.MIN_VALUE);
      if (lift > -SUPPORT_LEAN && tired.has(b)) fewer = tired.delete(b) || fewer;
      if (lift < SUPPORT_LEAN && tired.has(a)) fewer = tired.delete(a) || fewer;
    }
  }
  for (let k = 0; k < group.length; k++) {
    if (!tired.has(group[k]!)) continue;
    const others = group.filter((_, i) => i !== k).map((r) => r.vessel.id);
    tieDown(island, group[k]!, floor(k), nears[k]!, others, pres[k]!.env);
  }
}
