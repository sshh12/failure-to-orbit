/**
 * THE CENSUS OF A CLIENT (tiers C1 and C2; `ClientStores.census`): the pilot's
 * relevant set from the socket (`relevantFull`, `relevantDelta`) and the public census of the subscribed
 * spheres of influence from the publisher's documents (a snapshot and sequence-numbered deltas: the poller
 * of src/client/poll), merged into one map by vessel id. An object of the relevant set is the socket's
 * (it carries its name and is fresher); everything else is the document's.
 *
 * SOLID OR ECHO IS DECIDED HERE (U2; 5.4), from the entry and the viewer's own clock, which is why the
 * census is one document for all viewers: `classify`. It is the rule of the directory (`isSolidFor` of
 * src/universe/solid.ts) read off what an entry carries:
 *   - a vessel on a clock (attended) is solid on that clock and an echo on every other;
 *   - a passive vessel is solid from its head to the end of its window, the earliest of its horizon (its
 *     fate), the limit a visitor may take it to and the end of its computed chain, unless an island of
 *     another clock holds the reservation;
 *   - an echo is RECORDED when the vessel's head is ahead of the viewer (its history is shown) and
 *     PROJECTED otherwise (its coast is shown, and nothing of it can be touched).
 * A SOLID VESSEL IS NEVER CHAINED ON THE CLIENT: its patches are the entry's, as the server computed them
 * (`patchAt`); the client evaluates a conic and never extends a chain.
 */
import { CENSUS_FOR_EVER_TICKS, type CensusEntry as ShownEntry, type CensusPatch, type CensusUnlisted, type NameInfoMessage, type OsculatingElements, type Presence } from '@/core/contracts/net';
import type { CensusDocument, CensusEntry, RelevantDeltaMessage, RelevantFullMessage } from '@/core/contracts/wire';

/** Who looks: the tick of the viewer's clock and its id (null: no clock yet, the menu's map on the live clock). */
export interface CensusViewer {
  tick: number;
  clockId: string | null;
}

/** Why an entry is no solid for a viewer (5.4): what the HUD and the map put into words. */
export type EchoReason =
  /** Its head is ahead of the viewer: "JUMP +3 d 4 h". */
  | 'ahead'
  /** Attended on another clock, behind the viewer: "ASK TO JOIN" or hold. */
  | 'otherClock'
  /** Reserved by an island of another clock: "IN USE". */
  | 'reserved'
  /** Past its horizon (an atmosphere entry or an impact): "fate pending". */
  | 'fatePending'
  /** Past the tick a visitor may take it to: "not available this far ahead". */
  | 'limit'
  /** Past the end of its computed chain: "not computed this far ahead". */
  | 'notComputed';

export interface Classified {
  presence: Presence;
  reason: EchoReason | null;
  /** The vessel's head less the viewer's tick, ticks (positive: it is ahead of the viewer). */
  timeOffset: number;
}

/** Solid or echo of an entry for a viewer (U2, 5.4): the directory's rule read off the entry. */
export function classify(e: ShownEntry, viewer: CensusViewer): Classified {
  const timeOffset = e.headTick - viewer.tick;
  if (e.clockId !== null) {
    if (viewer.clockId !== null && e.clockId === viewer.clockId) return { presence: 'solid', reason: null, timeOffset };
    return timeOffset > 0 ? { presence: 'recordedEcho', reason: 'ahead', timeOffset } : { presence: 'projectedEcho', reason: 'otherClock', timeOffset };
  }
  if (viewer.tick < e.headTick) return { presence: 'recordedEcho', reason: 'ahead', timeOffset };
  if (e.reservedBy !== null && e.reservedBy !== viewer.clockId) return { presence: 'projectedEcho', reason: 'reserved', timeOffset };
  // The window's end: the earliest of the horizon, the limit and the end of the chain (a landed vessel has no chain to end).
  let end = Infinity;
  let reason: EchoReason | null = null;
  if (e.horizonTick !== null) {
    end = e.horizonTick;
    reason = 'fatePending';
  } else if (e.landed === null && e.chainEndTick < end && !forEver(e, e.chainEndTick)) {
    end = e.chainEndTick;
    reason = 'notComputed';
  }
  if (e.limitTick !== null && e.limitTick < end) {
    end = e.limitTick;
    reason = 'limit';
  }
  return viewer.tick <= end ? { presence: 'solid', reason: null, timeOffset } : { presence: 'projectedEcho', reason, timeOffset };
}

/** A tick of an entry that states "for ever" (`CENSUS_FOR_EVER_TICKS` from the head). */
function forEver(e: ShownEntry, tick: number): boolean {
  return tick - e.headTick >= CENSUS_FOR_EVER_TICKS;
}

/**
 * The patch of an entry that holds `tick`: the server's own (a client never chains). Null before the first
 * patch, after the last, and for a landed vessel. `elements`: the 1 Hz osculating elements of a thrusting
 * craft of the relevant set take the place of the chain from their tick on.
 */
export function patchAt(e: ShownEntry, tick: number, elements: OsculatingElements | null = null): CensusPatch | null {
  if (elements && elements.vesselId === e.vesselId && tick >= elements.tick) return { bodyId: elements.bodyId, conic: elements.conic, fromTick: elements.tick, toTick: e.chainEndTick, forecast: true };
  for (const p of e.patches) if (tick >= p.fromTick && tick <= p.toTick) return p;
  return null;
}

/** What a census document did to the store (`ClientCensus.document`). */
export type DocumentOutcome =
  /** Taken. */
  | 'applied'
  /** Older than, or the same as, what is held: nothing changed. */
  | 'stale'
  /** A delta against a state the client does not hold: the snapshot must be fetched. */
  | 'needSnapshot';

export const isVessel = (e: CensusEntry): e is CensusEntry & ShownEntry => e.kind !== 'settlement';

export class ClientCensus {
  /** The relevant set as the socket last stated it, with its sequence number (null: none yet on this session). */
  private relevant = new Map<string, CensusEntry>();
  private relevantSeq: number | null = null;
  private readonly elements = new Map<string, OsculatingElements>();
  /** Per sphere of influence: the document state held. */
  private readonly spheres = new Map<string, { seq: number; tick: number; wallMs: number; entries: Map<string, CensusEntry>; unlisted: CensusUnlisted | null }>();
  private merged: ReadonlyMap<string, ShownEntry> = new Map();
  /** The callsigns the entries have stated, by account: they outlive the entry (a wreck keeps its owner's name). */
  private readonly callsigns = new Map<string, string>();
  /** The names of vessels that were asked for: of what is near somebody who has no relevant set of their own. */
  private readonly names = new Map<string, string>();
  private dirty = false;
  /** Relevant-set deltas that named a base the client did not hold (each is a full set asked for by the next resume). */
  gaps = 0;

  /** The merged census (the same map until something changed). */
  get(): ReadonlyMap<string, ShownEntry> {
    if (this.dirty) {
      const out = new Map<string, ShownEntry>();
      // (A settlement is no vessel: nothing here takes a target, a seat or an orbit of one.)
      const take = (entries: ReadonlyMap<string, CensusEntry>): void => {
        for (const [id, e] of entries) if (isVessel(e)) out.set(id, e);
      };
      for (const s of this.spheres.values()) take(s.entries);
      take(this.relevant);
      for (const e of out.values()) {
        e.ownerIds.forEach((id, i) => {
          const name = e.ownerCallsigns[i];
          if (id !== null && name) this.callsigns.set(id, name);
        });
      }
      this.merged = out;
      this.dirty = false;
    }
    return this.merged;
  }

  /** The callsign of an account, once an entry has stated it. */
  callsignOf(accountId: string): string | null {
    this.get();
    return this.callsigns.get(accountId) ?? null;
  }

  /** What the server calls a vessel, once it has said it. */
  nameOf(vesselId: string): string | null {
    return this.relevant.get(vesselId)?.name ?? this.names.get(vesselId) ?? null;
  }

  /** The answer to a question for names. */
  named(m: NameInfoMessage): void {
    for (const v of m.vessels) this.names.set(v.id, v.name);
    for (const a of m.accounts) this.callsigns.set(a.id, a.callsign);
  }

  /** The entries of the relevant set alone (the near tier's structures come from them). */
  relevantEntry(vesselId: string): CensusEntry | null {
    return this.relevant.get(vesselId) ?? null;
  }

  get relevantIds(): readonly string[] {
    return [...this.relevant.keys()];
  }

  /** The newest 1 Hz elements of a thrusting craft of the relevant set; null when none is held. */
  elementsOf(vesselId: string): OsculatingElements | null {
    return this.elements.get(vesselId) ?? null;
  }

  full(m: RelevantFullMessage): void {
    this.relevant = new Map(m.entries.map((e) => [e.vesselId, e]));
    this.relevantSeq = m.seq;
    for (const id of [...this.elements.keys()]) if (!this.relevant.has(id)) this.elements.delete(id);
    this.dirty = true;
  }

  /** A delta of the relevant set. False: its base is not the set held (the delta is not applied; the set stays as it was until a full one comes). */
  delta(m: RelevantDeltaMessage): boolean {
    if (this.relevantSeq === null || m.baseSeq !== this.relevantSeq) {
      this.gaps++;
      return false;
    }
    for (const id of m.removed) {
      this.relevant.delete(id);
      this.elements.delete(id);
    }
    for (const e of m.changed) this.relevant.set(e.vesselId, e);
    for (const el of m.elements) {
      const held = this.elements.get(el.vesselId);
      if (!held || el.tick >= held.tick) this.elements.set(el.vesselId, el);
    }
    this.relevantSeq = m.seq;
    if (m.removed.length > 0 || m.changed.length > 0) this.dirty = true;
    return true;
  }

  /** A new session (no resume): the relevant set of the last one is nobody's. */
  forgetRelevant(): void {
    if (this.relevant.size > 0) this.dirty = true;
    this.relevant = new Map();
    this.relevantSeq = null;
    this.names.clear();
    this.elements.clear();
  }

  /** The sequence number held of a sphere's census (what the poller asks deltas from); null: none. */
  seqOf(soi: string): number | null {
    return this.spheres.get(soi)?.seq ?? null;
  }

  /** What the sphere's census counts and does not name; null: every object there is named, or no census of it is held. */
  unlistedOf(soi: string): CensusUnlisted | null {
    return this.spheres.get(soi)?.unlisted ?? null;
  }

  /** A document of the public census (the poller's). */
  document(d: CensusDocument): DocumentOutcome {
    const held = this.spheres.get(d.soi);
    if (d.type === 'censusSnapshot') {
      if (held && d.seq <= held.seq) return 'stale';
      this.spheres.set(d.soi, { seq: d.seq, tick: d.tick, wallMs: d.wallMs, entries: new Map(d.entries.map((e) => [e.vesselId, e])), unlisted: d.unlisted });
      this.dirty = true;
      return 'applied';
    }
    if (!held || d.baseSeq > held.seq) return 'needSnapshot';
    if (d.seq <= held.seq) return 'stale';
    // (A delta from an older base than the one held states every change since that base: what is held is among them.)
    for (const id of d.removed) held.entries.delete(id);
    for (const e of d.changed) held.entries.set(e.vesselId, e);
    held.seq = d.seq;
    held.tick = d.tick;
    held.wallMs = d.wallMs;
    held.unlisted = d.unlisted;
    if (d.removed.length > 0 || d.changed.length > 0) this.dirty = true;
    return 'applied';
  }

  /** The map is closed for a sphere (its subscription ended): its document entries go; the relevant set stays. */
  dropSphere(soi: string): void {
    if (this.spheres.delete(soi)) this.dirty = true;
  }

  get sphereIds(): readonly string[] {
    return [...this.spheres.keys()];
  }
}
