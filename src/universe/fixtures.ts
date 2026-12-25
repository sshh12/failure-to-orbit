/**
 * WHICH ISLAND HAS WHICH TOWN. A town stands on every clock; an island is told of one, by its inputs, when somebody or something of
 * it comes near, of every change while it is, and that it is near no more. An island that asks for nothing is told nothing twice.
 */
import type { SettlementId } from '@/core/contracts/ids';
import type { JointDrive, SettlementDoc, SettlementState } from '@/core/contracts/settlement';
import { quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import type { IslandInput } from '@/sim/island';
import type { UniverseCore } from './core';
import type { UniverseHost } from './host';
import type { HostedIsland } from './host/api';
import { islandInput, joinDistance, stamp } from './islands';
import { TPS } from './records';

/** An island knows a town before it takes in what is parked on it: this far beyond where it may join something, m. */
const REACH = 1000;
/** Let go this much farther out, or who flies along the edge is told ten times a second. */
const LET_GO = 1000;

/** The towns as they stand now. */
export interface TownsNow {
  readonly count: number;
  now(id: SettlementId): { doc: SettlementDoc; state: SettlementState | null } | null;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export class FixtureWatch {
  /**
   * Who has been told of a town and may still be asked about it as it was then: a restart begins at an island's last checkpoint.
   * By island and town, with the tick the island let go of it at; null while it has it.
   */
  private readonly told = new Map<string, Map<SettlementId, number | null>>();

  constructor(
    private readonly u: UniverseCore,
    private readonly host: UniverseHost,
    private readonly towns: TownsNow,
  ) {}

  /** After a restart nobody knows what the checkpoints and journals of the islands name: whatever there is. */
  begin(towns: readonly SettlementId[]): void {
    for (const h of this.host.islands.values()) {
      const has = new Set(h.island.fixtures.map((f) => f.id));
      this.told.set(h.id, new Map([...towns, ...has].map((id) => [id, has.has(id) ? null : h.checkpointTick])));
    }
  }

  closed(islandId: string): void {
    this.told.delete(islandId);
  }

  /** The islands a restart might ask about this town as it stands before a change, each with the last tick it can have it so. */
  holders(id: SettlementId): Map<string, number> {
    const out = new Map<string, number>();
    for (const [islandId, towns] of this.told) {
      const left = towns.get(id);
      const h = this.host.islands.get(islandId);
      if (left !== undefined && h) out.set(islandId, left ?? h.island.tick);
    }
    return out;
  }

  /** Every island is told what it has not been told yet. Whoever calls this lets the host hand it over (`settle`) before the next call: what an island has is read off the island. */
  pass(): void {
    if (this.towns.count === 0 && this.told.size === 0) return;
    for (const h of this.host.islands.values()) this.look(h);
  }

  /** True when there was something to tell it. */
  look(h: HostedIsland): boolean {
    const { u } = this;
    if (this.towns.count === 0 && h.island.fixtures.length === 0 && !this.told.has(h.id)) return false;
    const rec = u.islands.get(h.id);
    // (One that is still replaying its journal is not where it seems to be.)
    if (!rec || h.tail) return false;
    let said = false;
    const tell = (what: Pick<Extract<IslandInput, { kind: 'fixture' }>, 'kind' | 'id' | 'revision'> | Pick<Extract<IslandInput, { kind: 'fixtureState' }>, 'kind' | 'id' | 'stateSeq' | 'patch'>): void => {
      islandInput(u, rec, { ...stamp(rec, h.island.tick), ...what });
      said = true;
    };
    const near = this.nearOf(h);
    let told = this.told.get(h.id);
    if (told) for (const [id, left] of told) if (left !== null && h.checkpointTick > left) told.delete(id);
    for (const f of h.island.fixtures) {
      if (near.has(f.id)) continue;
      tell({ kind: 'fixture', id: f.id, revision: null });
      told?.set(f.id, h.island.tick);
    }
    for (const id of [...near].sort(byText)) {
      const { doc, state } = this.towns.now(id)!;
      const had = h.island.fixtures.find((f) => f.id === id);
      if (had?.revision !== doc.revision) tell({ kind: 'fixture', id, revision: doc.revision });
      if (state !== null && state.seq > (had?.seq ?? 0) && (state.drives.length > 0 || (had?.drives.length ?? 0) > 0)) {
        tell({ kind: 'fixtureState', id, stateSeq: state.seq, patch: { drives: state.drives.map((d) => this.inTicks(d, h.island.tick)) } });
      }
      if (told === undefined) this.told.set(h.id, (told = new Map()));
      told.set(id, null);
    }
    return said;
  }

  /** A joint is where it is now on every clock: the island counts its age in its own ticks. */
  private inTicks(d: JointDrive, tick: number): JointDrive {
    return 'tick' in d.at ? d : { ...d, at: { tick: tick - Math.round(((this.u.up - d.at.upMs) * TPS) / 1000) } };
  }

  private nearOf(h: HostedIsland): Set<SettlementId> {
    const { u } = this;
    const near = new Set<SettlementId>();
    if (this.towns.count === 0) return near;
    const { island } = h;
    const { fixtures } = u.resting;
    const reach = REACH + joinDistance(u, 0);
    const look = (p: Vec3): void => {
      const far = fixtures.touching(island.bodyId, p, reach + LET_GO);
      if (far.length === 0) return;
      for (const id of fixtures.touching(island.bodyId, p, reach)) near.add(id);
      for (const id of far) if (island.fixtures.some((f) => f.id === id)) near.add(id);
    };
    const back = quat.conj(this.host.frames.orientAt(island.bodyId, island.ut));
    for (const m of island.members) {
      const s = island.stateOf(m.vessel.id);
      if (s) look(quat.rotate(back, s.r));
    }
    for (const [id, p] of u.persons) {
      if (p.island !== h.id) continue;
      const at = u.present?.whereIs(id);
      if (at?.bodyId === island.bodyId) look(at.p);
    }
    return near;
  }
}
