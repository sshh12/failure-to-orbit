/**
 * THE DOCUMENTS OF A HOST'S VESSELS. Every vessel there is has one: what rests or coasts is stored as its document and nothing
 * else; what an island flies has the one it goes back to when a later build cannot read the island. So at every batch the craft of
 * all documents together are the craft there are, each once.
 */
import type { StoredValue } from '@/core/contracts/universe';
import type { CraftDoc } from '@/core/contracts/settlement';
import type { VesselDoc } from '@/core/contracts/versions';
import type { DefLibrary } from '@/core/contracts/defs';
import { v3, type Vec3 } from '@/core/math/vec3';
import { propagate, type Orbit } from '@/sim/orbit';
import { rideBody, type Vessel } from '@/sim/vessel';
import { comStateOf, IslandEnv, orbitOf, type BodyFrames } from '@/sim/island';
import { deedOf, mayBeParked, parkedOf, readDocument, VESSEL_DOCUMENT, vesselOf, writeDocument, type Writing } from '../documents';
import { footprintOf } from '../footprint';
import type { LastPlace } from '../grounded';
import { TPS } from '../records';

export type FarKind = 'rails' | 'reduced' | 'waiting' | 'arriving';

/** A row of the table `far`. `orbit`: null of a free vessel on rails, the one its document's place and speed make; `flight`: the vessel as it flies, when it is not one that rests or coasts. */
export type FarRow = [clockId: string, bodyId: string, kind: FarKind, tick: number, bornTick: number, revision: number, order: number, orbit: StoredValue, event: StoredValue, extra: StoredValue, flight: string | null];

/** What is remembered of the document the store holds of a vessel. */
interface Kept {
  text: string;
  tick: number;
  batch: number;
  /** The vessel it was written of, as far as a deed changes it. */
  crafts: string[];
  parts: number;
  links: number;
}

export interface Documented {
  readonly defs: DefLibrary;
  readonly frames: BodyFrames;
  /** Number of the batch that is being written. */
  batch(): number;
  /** What only the directory knows of a craft. */
  held?: Writing['held'];
  write(vesselId: string, doc: string | null): void;
}

export class VesselDocuments {
  private readonly kept = new Map<string, Kept>();
  /** Vessels that are no more: their documents go with the next batch, after whoever came from them has taken its place from them. */
  private readonly leaving = new Set<string>();

  constructor(private readonly of: Documented) {}

  private writing(body: string, tick: number, born: number): Writing {
    return { defs: this.of.defs, body, tick, born, batch: this.of.batch(), ...(this.of.held ? { held: this.of.held } : {}) };
  }

  // ------------------------------------------------------------------------------------------------- at rest

  /** The vessel its own document makes: what a vessel that goes to rest is from there on, so that a restart holds the same one. One that may not be put away stays as it is. */
  settle(v: Vessel, body: string, tick: number, born: number): Vessel {
    const doc = parkedOf(v, this.writing(body, tick, born));
    return doc === null ? v : this.read(writeDocument(VESSEL_DOCUMENT, doc), body).vessel;
  }

  /** A document and its vessel, where its body has it at the document's tick. Throws what is wrong with it. */
  read(text: string, body: string): { vessel: Vessel; doc: VesselDoc } {
    const read = readDocument(VESSEL_DOCUMENT, text);
    if (!read.ok) throw new Error(read.error);
    const { vessel } = vesselOf(read.doc, this.of.defs);
    const ut = read.doc.tick / TPS;
    if (vessel.hold !== null) rideBody(vessel, this.of.frames.aim(new IslandEnv(this.of.frames.terrain, null), body, vessel.r, ut), 0);
    vessel.sun = this.of.frames.sunSample(body, vessel.r, ut);
    return { vessel, doc: read.doc };
  }

  /** The document of a vessel that rests, for the next batch; false when it may not be put away and has to be stored as it flies. */
  rests(v: Vessel, body: string, tick: number, born: number): boolean {
    const doc = parkedOf(v, this.writing(body, tick, born));
    if (doc === null) return false;
    // (The light on it is not in the document: it is that of the place and the tick, for whoever holds the vessel now too.)
    v.sun = this.of.frames.sunSample(body, v.r, tick / TPS);
    // (A craft that changed hands is its new owner's in both.)
    v.crafts.forEach((c, i) => void (c.ownerId = doc.crafts[i]!.owner));
    this.put(v, doc);
    return true;
  }

  // ---------------------------------------------------------------------------------------------- in an island

  /**
   * A vessel an island flies, looked at for the next batch. Nothing is written unless it is new or something was done to it: a dock,
   * an undock, a break. Then it is what it is now, where it is if it could be put away there, else where it last could.
   * `at` says where it is. `again`: say where it is although nothing was done to it, if that is a place to go back to.
   */
  flies(vessel: Vessel, at: { r: Vec3; v: Vec3 } | null, body: string, tick: number, born: number, again: boolean): void {
    const was = this.kept.get(vessel.id);
    let v = vessel;
    const same = was !== undefined && !this.leaving.has(v.id) && was.parts === v.parts.length && was.links === v.links.length && was.crafts.length === v.crafts.length && v.crafts.every((c, i) => c.craftId === was.crafts[i]);
    if (same && !again) return;
    if (at !== null) v = { ...v, r: at.r, v: at.v };
    const w = this.writing(body, tick, born);
    const doc = this.staysHere(v, body, tick) ? parkedOf(v, w) : null;
    if (doc !== null) {
      // (What stands still is not written again for the time that passed.)
      if (same && writeDocument(VESSEL_DOCUMENT, { ...doc, tick: was.tick, batch: was.batch }) === was.text) return;
      this.put(v, doc);
      return;
    }
    if (same) return;
    const before = was ?? this.giverOf(v);
    const place = before && readDocument(VESSEL_DOCUMENT, before.text);
    // (A vessel that nothing is known of came out of nowhere, in flight: where it is, is all there is to say.)
    this.put(v, place?.ok ? deedOf(v, w, place.doc) : deedOf(v, w, { ...here(v, w), crafts: [] }));
  }

  /** It is held, or it is on an orbit that meets nothing. */
  private staysHere(v: Vessel, body: string, tick: number): boolean {
    if (v.hold !== null) return true;
    if (!mayBeParked(v)) return false;
    return keeps(this.of.frames, orbitOf(this.of.frames, body, comStateOf(v), tick / TPS));
  }

  /** The vessel whose craft these were, or were parts of. */
  private giverOf(v: Vessel): Kept | undefined {
    const from = new Set<string>();
    for (const c of v.crafts) for (const id of [c.craftId, c.parent]) if (id !== null) from.add(id);
    let best: Kept | undefined;
    for (const [id, k] of this.kept) if (id !== v.id && (best === undefined || k.tick > best.tick) && k.crafts.some((c) => from.has(c))) best = k;
    return best;
  }

  private put(v: Vessel, doc: VesselDoc): void {
    const text = writeDocument(VESSEL_DOCUMENT, doc);
    this.leaving.delete(v.id);
    this.remember(v, text, doc);
    this.of.write(v.id, text);
  }

  /** The store holds `text` of `v`. */
  remember(v: Vessel, text: string, { tick, batch } = JSON.parse(text) as Pick<VesselDoc, 'tick' | 'batch'>): void {
    this.kept.set(v.id, { text, tick, batch, crafts: v.crafts.map((c) => c.craftId), parts: v.parts.length, links: v.links.length });
  }

  /** The vessel is no more, or goes by another id. */
  gone(vesselId: string): void {
    if (this.kept.has(vesselId)) this.leaving.add(vesselId);
  }

  /** The end of a batch: the documents of those who left go. */
  close(): void {
    for (const id of [...this.leaving].sort()) {
      this.kept.delete(id);
      this.of.write(id, null);
    }
    this.leaving.clear();
  }
}

/** The orbit is closed and meets neither ground, air nor the edge of its body's reach. */
function keeps(frames: BodyFrames, orbit: Orbit): boolean {
  if (orbit.period === null) return false;
  const { info, def, top } = frames.base(orbit.bodyId);
  return !frames.pathBelow(orbit.bodyId, orbit, Math.max(top, def.atmosphere?.simTop ?? 0)) && (info.soiRadius === null || orbit.conic.p / (1 - orbit.conic.e) < info.soiRadius);
}

/**
 * Where a vessel whose flight cannot be read goes back to by its document; null when there is no such place. A piece that came into
 * being after its document's place was taken is where its ship was, not where it ever rested: `own` is false.
 */
export function placeOf(doc: VesselDoc, defs: DefLibrary, frames: BodyFrames): (LastPlace & { own: boolean }) | null {
  const { vessel } = vesselOf(doc, defs);
  const own = doc.born <= doc.tick;
  if (vessel.hold === null) {
    const { body } = doc.at as Extract<VesselDoc['at'], { body: string }>;
    const orbit = orbitOf(frames, body, comStateOf(vessel), doc.tick / TPS);
    return keeps(frames, orbit) ? { bodyId: body, landed: false, at: (tick) => propagate(orbit, tick / TPS), foot: null, own } : null;
  }
  const { frame } = (doc.at as Extract<VesselDoc['at'], { hold: unknown }>).hold;
  if (frame.kind !== 'body') return null;
  const { rFixed, qFixed } = vessel.anchor!;
  const radius = v3.len(rFixed);
  const r = { x: Math.asin(rFixed.z / radius), y: Math.atan2(rFixed.y, rFixed.x), z: radius - frames.info(frame.body).radius };
  return { bodyId: frame.body, landed: true, at: () => ({ r, v: v3.zero() }), foot: { reach: footprintOf(vessel, qFixed, r.x, r.y), on: [], by: [] }, own };
}

/** A document that says of a vessel only where it is. */
function here(v: Vessel, w: Writing): VesselDoc & { crafts: CraftDoc[] } {
  const at = { body: w.body, r: tuple(v.r), v: tuple(v.v), q: [v.q.x, v.q.y, v.q.z, v.q.w] as [number, number, number, number], w: tuple(v.w) };
  return { format: 1, vesselId: v.id, crafts: [], links: [], at, place: [], name: v.name, tick: w.tick, born: w.born, batch: w.batch, stations: [] };
}
const tuple = (a: { x: number; y: number; z: number }): [number, number, number] => [a.x, a.y, a.z];

// ------------------------------------------------------------------------------------------- the rows of `far`

const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const VALUES = new Map([...DIGITS].map((c, i) => [c, i]));

/** The bytes a vessel under way outside every island is stored as, in its row of `far`; null for one that rests or coasts. */
export function flightOfFar(row: StoredValue): Uint8Array | null {
  const text = (row as FarRow)[10];
  return text === null ? null : bytesOfText(text);
}

/** The row of `far` of a vessel that is where its document says, for a host that is restored next. */
export function farAtRest(clockId: string, bodyId: string, tick: number, bornTick: number, order: number): StoredValue {
  const row: FarRow = [clockId, bodyId, 'rails', tick, bornTick, 0, order, null, null, null, null];
  return row as StoredValue;
}

/** Bytes as text, four characters for three of them. */
export function textOfBytes(bytes: Uint8Array): string {
  const out: string[] = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const four = DIGITS[n >> 18]! + DIGITS[(n >> 12) & 63]! + DIGITS[(n >> 6) & 63]! + DIGITS[n & 63]!;
    out.push(four.slice(0, Math.min(3, bytes.length - i) + 1));
  }
  return out.join('');
}

export function bytesOfText(text: string): Uint8Array {
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let held = 0;
  let bits = 0;
  let n = 0;
  for (const c of text) {
    held = ((held << 6) | (VALUES.get(c) ?? 0)) & 0xffff;
    bits += 6;
    if (bits < 8) continue;
    bits -= 8;
    out[n++] = (held >> bits) & 0xff;
  }
  return out;
}
