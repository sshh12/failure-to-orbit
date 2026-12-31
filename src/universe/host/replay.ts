/** An island made again from its checkpoint: the rows of its journal applied in order, the landings the rule implies between them. */
import type { Person } from '@/core/contracts/person';
import type { JournalRow, StoredValue } from '@/core/contracts/universe';
import type { Quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import { decodeIsland, type Island, type IslandDeps, type IslandInput } from '@/sim/island';
import { decodeVessel, type DefResolver, libraryResolver } from '@/sim/vessel';
import { addOptionsOf } from './journal';

/**
 * Replay a journal on the island of a checkpoint: the calls of the rows, in order. Throws when a rails advance does not land on its
 * recorded tick. Returns the island; compare `hash()` with the live island's. `people`: their records, which say where they walked.
 */
export function replayJournal(deps: IslandDeps, checkpoint: Uint8Array, rows: readonly JournalRow[], options: { canonicalCut?: boolean; people?: Iterable<Omit<Person, 'values'>> } = {}): Island {
  const island = decodeIsland(deps, checkpoint);
  // (The cut is the host's setting, not state: the journal of a shared host's island is replayed on it, `UniverseHost.cut`.)
  island.canonicalCut = options.canonicalCut ?? false;
  island.replays = true;
  const resolver = deps.resolver ?? libraryResolver(deps.defs);
  for (const row of rows) if (!replayRow(island, row, resolver, null)) throw new Error(`replay: the island is held for the ground of its body at tick ${island.tick} (a replay that may meet one awaits it: \`restoreHost\`)`);
  island.putPeople(options.people ?? []);
  return island;
}

/** A replayed rails advance landed on another tick than the one its row records (the island answered the call otherwise than the island that wrote the row). */
export class ReplayLanding extends Error {}

/**
 * THE LANDINGS THE RULE IMPLIES, REPLAYED (`railsAdvance`): an island on the canonical cut brought from where it stands to `target`
 * as its host brought it between two rows of its journal: ON RAILS WHILE ITS STATE LETS IT, each advance landing where the rule
 * says, and BY STEPS where its state forces them (a run an input row implies) or no landing of the rule lies before `target`. A
 * step its host made that its state did not force is written (`unforced`), so it is never found here. False: the island waits for
 * the ground of its body, with the call not finished.
 */
export function fillByRule(island: Island, target: number, waits: ((island: Island) => boolean) | null = null): boolean {
  while (island.tick < target) {
    if (waits?.(island)) return false;
    if (!island.mustIntegrate()) {
      const before = island.tick;
      if (island.advanceTo(target).held) return false;
      if (island.tick > before) continue;
    }
    if (island.step().held) return false;
  }
  return true;
}

/**
 * Where the call of `row` began, to which the island is brought by the rule first: its tick, or the `from` of a run of steps or of
 * an advance (null: no canonical cut).
 */
export function rowStart(island: Island, row: JournalRow): number | null {
  if (!island.canonicalCut) return null;
  return (row.input as { from?: number } | null)?.from ?? (row.kind === 'step' || row.kind === 'advance' ? null : row.tick);
}

/**
 * One row of a journal applied to its island. `waits`: asked before every step and rails advance (the host's own rule: an island
 * does not move while ground it needs is on its way); false is answered, with the row not applied or applied in part, when it says
 * so or when the island holds. Applying the same row again goes on where it stopped. `tolerant`: a rails advance is made TO THE
 * TICK IT LANDED ON, however this island would have landed it (the second way of a restore, for an island whose exact replay threw
 * `ReplayLanding`).
 */
export function replayRow(island: Island, row: JournalRow, resolver: DefResolver, waits: ((island: Island) => boolean) | null, tolerant = false): boolean {
  const from = rowStart(island, row);
  if (from !== null && !fillByRule(island, from, waits)) return false;
  switch (row.kind) {
    case 'input':
      // (The row implies the steps up to the tick the island stood at when the input was given.)
      while (island.tick < row.tick) {
        if (waits?.(island)) return false;
        if (island.step().held) return false;
      }
      island.applyInput((row.bytes ? { ...(row.input as object), person: row.bytes } : row.input) as IslandInput);
      return true;
    case 'step':
      while (island.tick < row.tick) {
        if (waits?.(island)) return false;
        if (island.step().held) return false;
      }
      return true;
    case 'advance': {
      if (tolerant) {
        // THE LANDING AS IT WAS RECORDED, whatever this island would choose: on rails toward that tick and no
        // further (an advance that did not move is passed over), and by single steps over what is left when the
        // island stops before it. Every later row then finds the island at the tick it was written for.
        if (island.tick >= row.tick) return true;
        if (waits?.(island)) return false;
        if (island.advanceTo(row.tick).held) return false;
        while (island.tick < row.tick) {
          if (waits?.(island)) return false;
          if (island.step().held) return false;
        }
        return true;
      }
      // (The call as it was made: toward the tick the host asked for; it lands where it landed then, which may be where it stood.)
      const to = (row.input as { to?: number } | null)?.to ?? row.tick;
      if (waits?.(island)) return false;
      if (island.advanceTo(to).held) return false;
      if (island.tick !== row.tick) throw new ReplayLanding(`replay: a rails advance toward tick ${to} recorded as landing on tick ${row.tick} landed on ${island.tick}`);
      return true;
    }
    case 'add': {
      if (!row.bytes) throw new Error(`replay: the add row ${row.seq ?? '?'} of "${row.islandId}" holds no vessel`);
      island.add(decodeVessel(row.bytes, { resolver }).vessel, addOptionsOf(row.input as StoredValue));
      return true;
    }
    case 'remove': {
      const remove = row.input as { vesselId: string; reason: 'left' | 'removed' };
      island.remove(remove.vesselId, remove.reason);
      return true;
    }
    case 'margins':
      island.refreshMargins();
      return true;
    case 'pose': {
      const p = row.input as { vesselId: string; r: Vec3; v: Vec3; q: Quat; w: Vec3 };
      const m = island.member(p.vesselId);
      if (!m) throw new Error(`replay: a pose correction of "${p.vesselId}" at tick ${row.tick}, which the island does not hold`);
      island.applyOp({ op: 'pose', slot: m.slot, r: p.r, v: p.v, q: p.q, w: p.w });
      return true;
    }
    case 'refused':
      return true;
  }
}
