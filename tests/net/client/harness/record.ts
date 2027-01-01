/**
 * THE SERVER'S RECORD OF ITS ISLANDS, KEPT FROM A HOST'S TAPS (builder 16, for the rig: ./shard.ts): what every comparison of a
 * bot is made against (`WorldServer`'s `hashes`, `tickRecord`, `outcomes`, `poses`, `islandParts`, `contactTicks`, `welded`,
 * `ended`, `merges`). THE SAME RULES AS `InProcessServer`'s own record (./server.ts `notePoses` and its taps), but for
 * the grid of the hashes: the harness's server hashes an island at its control ticks and where a pump of its own ends; the
 * rig cannot see where the shard's pass ends an island, so this record hashes AT EVERY TICK AN ISLAND STANDS AT (a superset:
 * a bot compares the ticks its ring holds that the record has). (`InProcessServer` keeps its own copy of these rules: moving it
 * onto this class is a change of the harness's server whose proof is the 18 solo flights' tick set - not made this round.)
 */
import { called } from '../../../support/said';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import type { Island } from '@/sim/island';
import type { UniverseHost } from '@/universe/host';
import { carriedByInput } from '@/universe/messages';
import { OutcomeLog, ServerTicks } from './compare';
import type { ServerPose } from './server';

export class IslandRecord {
  readonly hashes = new Map<string, string>();
  readonly poses = new Map<string, ServerPose>();
  poseSeconds = 30;
  /** The islands at the ticks hashed, bytes and all (`WorldServer.tickRecord`): as many ticks as `hashes` keeps at most. */
  readonly ticks = new ServerTicks(this.poseSeconds * TICKS_PER_SECOND * 2);
  /** Every outcome the host's islands reported (`WorldServer.outcomes`). */
  readonly outcomes = new OutcomeLog();
  readonly islandParts = new Map<string, number>();
  readonly contactTicks = new Set<string>();
  readonly welded: { vesselId: string; tick: number; parts: number }[] = [];
  readonly ended: { vesselId: string; tick: number }[] = [];
  readonly left = new Map<string, number>();
  readonly merges: { islandId: string; vesselId: string; tick: number; afterContact: boolean }[] = [];
  readonly events: { tick: number; event: SimEvent }[] = [];
  /** The inputs the islands took of a kind the operation carries, in the call and queued. */
  readonly inputsTaken = { atOnce: 0, queued: 0, byKind: {} as Record<string, number> };
  /** The tick each island stood at when it took an input, by `<islandId>|<account>|<sequence>|<stamp>` (the rig's check of the wire's rule). */
  readonly takenAt = new Map<string, number>();
  private readonly membersOf = new Map<string, Map<string, number>>();
  private joined = '';

  /** Kept from `host`'s taps from now on (`carries`: the host's stream carries the island's inputs, as the shard's does). */
  constructor(private readonly host: UniverseHost, carries: boolean) {
    host.taps.push({
      inputTaken: (islandId, input, receipt) => {
        if (!receipt.accepted) return;
        this.noteJoined(islandId);
        const h = host.islands.get(islandId);
        if (!h) return;
        // (Where the island stood when it took the input: the rig's check of the route a carried input states.)
        const queued = input.tick > h.island.tick;
        this.takenAt.set(`${islandId}|${input.accountId}|${input.seq}|${input.tick}`, h.island.tick);
        if (this.takenAt.size > 8192) for (const k of [...this.takenAt.keys()].slice(0, 4096)) this.takenAt.delete(k);
        if (!carries || !carriedByInput(h.island, input)) return;
        const name = called(input);
        this.inputsTaken.byKind[name] = (this.inputsTaken.byKind[name] ?? 0) + 1;
        if (queued) this.inputsTaken.queued++;
        else this.inputsTaken.atOnce++;
      },
      advanced: (islandId) => {
        const h = host.islands.get(islandId);
        if (!h) return;
        this.hashes.set(`${islandId}@${h.island.tick}`, this.ticks.note(h.island));
        this.notePoses(h.island);
      },
      // (Another island was taken in at the tick it stands at, and after it those aboard: whoever is sent the island of that tick is sent it with them.)
      journal: (islandId, row) => {
        if (row.kind === 'remove') {
          const { vesselId, reason } = row.input as { vesselId: string; reason?: string };
          if (reason === 'left') this.left.set(vesselId, host.islands.get(islandId)!.island.tick);
        }
        if (row.kind !== 'margins') return;
        this.joined = `${islandId}@${host.islands.get(islandId)?.island.tick}`;
        this.noteJoined(islandId);
      },
      ops: (islandId, ops) => this.outcomes.note(islandId, ops),
      events: (source, events) => {
        for (const event of events) {
          this.events.push({ tick: source.tick, event });
          if (this.events.length > 8192) this.events.splice(0, 4096);
          if (event.type === 'docked' && source.islandId !== null) {
            let afterContact = false;
            for (let t = source.tick - 4; t < source.tick; t++) if (this.contactTicks.has(`${source.islandId}@${t}`)) afterContact = true;
            this.merges.push({ islandId: source.islandId, vesselId: event.vesselId, tick: source.tick, afterContact });
          }
        }
      },
    });
  }

  /** An island that has taken in another is noted again at that tick, with all that came. */
  private noteJoined(islandId: string): void {
    const island = this.host.islands.get(islandId)?.island;
    const key = `${islandId}@${island?.tick}`;
    if (island !== undefined && key === this.joined && this.hashes.has(key)) this.hashes.set(key, this.ticks.note(island));
  }

  /** `InProcessServer.notePoses`, rule for rule. */
  private notePoses(island: Island): void {
    let parts = 0;
    const before = this.membersOf.get(island.id);
    const now = new Map<string, number>();
    for (const m of island.members) now.set(m.vessel.id, m.vessel.parts.length);
    if (before) {
      for (const [id, n] of now) if ((before.get(id) ?? n) < n) this.welded.push({ vesselId: id, tick: island.tick, parts: n });
      for (const id of before.keys()) if (!now.has(id)) this.ended.push({ vesselId: id, tick: island.tick });
      if (this.welded.length > 4096) this.welded.splice(0, 2048);
      if (this.ended.length > 4096) this.ended.splice(0, 2048);
    }
    this.membersOf.set(island.id, now);
    let contact = false;
    for (const m of island.members) {
      const s = island.stateOf(m.vessel.id);
      if (!s) continue;
      const v = m.vessel;
      parts += v.parts.length;
      const tol = island.contactTolerance(v.id)?.position ?? null;
      if (tol !== null) contact = true;
      this.poses.set(`${v.id}@${island.tick}`, { r: { ...s.r }, v: { ...s.v }, bodyId: island.bodyId, thrusting: v.thrust > 0, parts: v.parts.length, tol });
    }
    this.islandParts.set(`${island.id}@${island.tick}`, parts);
    if (contact) this.contactTicks.add(`${island.id}@${island.tick}`);
    const keep = this.poseSeconds * TICKS_PER_SECOND;
    if (this.contactTicks.size > keep * 2) {
      let n = this.contactTicks.size - keep;
      for (const k of this.contactTicks) {
        if (n-- <= 0) break;
        this.contactTicks.delete(k);
      }
    }
    for (const map of [this.islandParts, this.hashes] as Map<string, unknown>[]) {
      if (map.size <= keep * 2) continue;
      let n = map.size - keep;
      for (const k of map.keys()) {
        if (n-- <= 0) break;
        map.delete(k);
      }
    }
    if (this.poses.size > keep * 8) {
      let n = this.poses.size - keep * 4;
      for (const k of this.poses.keys()) {
        if (n-- <= 0) break;
        this.poses.delete(k);
      }
    }
  }
}
