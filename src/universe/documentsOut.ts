/**
 * WHAT A PAGE BUILDS THINGS FROM: how a vessel, a settlement or a thing is built, as documents. A page is told an id and a revision
 * and asks for what it does not have; a thing that is as its definition has it is revision 0, and there is nothing to send of it.
 */
import type { DefLibrary, VehicleId } from '@/core/contracts/defs';
import type { VesselDoc } from '@/core/contracts/versions';
import { MAX_DOCUMENT_PART_BYTES, type DocumentMessage, type WantMessage } from '@/core/contracts/wire';
import { shownValues } from '@/sim/modules/document';
import { piecesAt } from '@/sim/modules/told';
import { joined, revisionOf, seenIn, seenOf, type StructureDoc } from '@/sim/settlement/structure';
import { assembleVessel, type Vessel } from '@/sim/vessel';
import { loadUnderWay } from '@/sim/vessel/branch';

export type WantedKind = WantMessage['docs'][number]['kind'];

/** A document as it stands now. */
export interface Document {
  revision: number;
  text: string;
}
/** Who has the documents of a kind; null: there is none of that id, or it is as its definition says. */
export type DocumentSource = (id: string) => Document | null;

// ---------------------------------------------------------------------------------------------- what a vessel is

/** How a vessel is built, as somebody else is told it. `vehicle`: it is this one as new, and `revision` is 0. */
export interface Built extends Document {
  vehicle: VehicleId | null;
}

/** What is left of a vessel that rests: its document. */
export interface Resting {
  readonly text: string;
}

/** By what of a vessel in flight is seen that something was done to it, without writing it down again. */
interface Looked {
  parts: readonly { id: string; parent: number }[];
  set: string;
  loads: string;
  built: Built;
}

/**
 * How the vessels of a host are built. What changes all the time (fuel, heat, how far a leg is out) makes no new revision: a part
 * more or less does, a joint, a stage, an engine armed or shut, a canopy or a leg that is out.
 */
export class Structures {
  private readonly flying = new WeakMap<Vessel, Looked>();
  private readonly resting = new WeakMap<Resting, { built: Built; pieces: Uint8Array | null }>();
  private readonly asNew = new Map<VehicleId, string>();

  constructor(
    private readonly defs: DefLibrary,
    private readonly heldAs: (vesselId: string) => Vessel | Resting | null,
  ) {}

  of(vesselId: string): Built | null {
    const held = this.heldAs(vesselId);
    if (held === null) return null;
    return 'text' in held ? this.ofResting(vesselId, held).built : this.ofFlying(held);
  }

  /** Where the moving pieces of a vessel stand, as others are told it (`piecesAt`); of one in flight at its tick. */
  pieces(vesselId: string, tick: number): Uint8Array | null {
    const held = this.heldAs(vesselId);
    if (held === null) return null;
    if ('text' in held) return this.ofResting(vesselId, held).pieces;
    return held.parts.length === 0 ? null : piecesAt(held, tick);
  }

  /** The documents of the vessels that are not as new. */
  readonly source: DocumentSource = (id) => {
    const b = this.of(id);
    return b === null || b.revision === 0 ? null : b;
  };

  /** All there is to tell of a document is read off it at once: it is put together for that, which is most of the work. */
  private ofResting(vesselId: string, held: Resting): { built: Built; pieces: Uint8Array | null } {
    let b = this.resting.get(held);
    if (b === undefined) {
      const { crafts, links, place } = JSON.parse(held.text) as VesselDoc;
      const { vessel } = joined(vesselId, '', { crafts, links, place }, this.defs);
      this.resting.set(held, (b = { built: this.built(vesselId, seenIn({ crafts, links, place }, vessel)), pieces: piecesAt(vessel, Infinity) }));
    }
    return b;
  }

  private ofFlying(v: Vessel): Built | null {
    if (v.parts.length === 0) return null;
    const was = this.flying.get(v);
    const set = settingOf(v);
    // (One that a joint has on its way is told where it was until it has arrived: not anew at every step of it.)
    const loads = was !== undefined && loadUnderWay(v) ? was.loads : loadsOf(v);
    if (was !== undefined && was.set === set && was.loads === loads && was.parts.length === v.parts.length && v.parts.every((p, i) => p.instanceId === was.parts[i]!.id && p.parent === was.parts[i]!.parent)) return was.built;
    const built = this.built(v.id, seenOf(v, this.defs));
    this.flying.set(v, { parts: v.parts.map((p) => ({ id: p.instanceId, parent: p.parent })), set, loads, built });
    return built;
  }

  private built(vesselId: string, doc: StructureDoc): Built {
    const text = JSON.stringify(doc);
    const [craft] = doc.crafts;
    // (A piece of a ship is no new ship, whatever is left of it: its id is not its craft's.)
    if (doc.crafts.length === 1 && craft!.craft === vesselId && this.newOne(craft!.vehicle) === nameless(doc)) return { vehicle: craft!.vehicle, revision: 0, text };
    return { vehicle: null, revision: revisionOf(doc), text };
  }

  private newOne(vehicle: VehicleId): string {
    let text = this.asNew.get(vehicle);
    if (text === undefined) {
      text = Object.hasOwn(this.defs.vehicles, vehicle) ? nameless(seenOf(assembleVessel(this.defs, vehicle), this.defs)) : '';
      this.asNew.set(vehicle, text);
    }
    return text;
  }
}

const nameless = ({ crafts, links, place }: StructureDoc): string => JSON.stringify({ crafts: crafts.map((c) => ({ ...c, craft: '', name: '' })), links, place });

/** What of a vessel whose parts stay is told to others and can change. */
function settingOf(v: Vessel): string {
  let set = `${v.crafts.map((c) => `${c.craftId}:${c.nextStage}:${c.name}`).join()} ${v.links.map((l) => `${l.a}-${l.b}`).join()} `;
  for (const p of v.parts) set += `${shownValues(p)}${p.command === null ? '' : p.command.crew.map((s) => `${s.seat}:${s.name}`).join()}|`;
  return set;
}

/** Where what its latches hold stands in a vessel. */
const loadsOf = (v: Vessel): string => v.links.flatMap(({ b, join }) => (join === 'latch' ? [JSON.stringify([v.parts[b]!.pos, v.parts[b]!.rot])] : [])).join();

// ------------------------------------------------------------------------------------------------ on their way

const encoder = new TextEncoder();
/** Shorter than this nothing is gained by packing, bytes. */
const PACKED_FROM = 200;

/** A document as the messages that carry it, each small enough that a frame of the island never waits for one. */
export function documentParts(kind: DocumentMessage['kind'], id: string, { revision, text }: Document, deflate: (bytes: Uint8Array) => Uint8Array): DocumentMessage[] {
  const raw = encoder.encode(text);
  const packed = raw.length < PACKED_FROM ? raw : deflate(raw);
  const smaller = packed.length < raw.length;
  const bytes = smaller ? packed : raw;
  const parts = Math.max(1, Math.ceil(bytes.length / MAX_DOCUMENT_PART_BYTES));
  return Array.from({ length: parts }, (_, part) => ({
    type: 'document',
    kind,
    id,
    revision,
    part,
    parts,
    blob: { encoding: smaller ? 'deflate-raw' : 'raw', rawLength: raw.length, bytes: bytes.subarray(part * MAX_DOCUMENT_PART_BYTES, (part + 1) * MAX_DOCUMENT_PART_BYTES) },
  }));
}

/** How many documents stay packed, for the next who asks. */
const PACKED = 128;

/** The documents there are, packed once however many ask. */
export class DocumentDesk {
  private readonly packed = new Map<string, { doc: Document; parts: DocumentMessage[] }>();

  constructor(
    private readonly sources: Partial<Record<WantedKind, DocumentSource>>,
    private readonly deflate: (bytes: Uint8Array) => Uint8Array,
  ) {}

  /** The document as it is now, whichever revision was asked for; null: there is nothing to send. */
  parts(kind: WantedKind, id: string): DocumentMessage[] | null {
    const doc = this.sources[kind]?.(id) ?? null;
    if (doc === null) return null;
    const key = `${kind}/${id}`;
    let p = this.packed.get(key);
    if (p === undefined || p.doc.revision !== doc.revision || p.doc.text !== doc.text) p = { doc, parts: documentParts(kind, id, doc, this.deflate) };
    this.packed.delete(key);
    this.packed.set(key, p);
    if (this.packed.size > PACKED) this.packed.delete(this.packed.keys().next().value as string);
    return p.parts;
  }

  change(kind: 'settlementOp', id: string, doc: Document): DocumentMessage[] {
    return documentParts(kind, id, doc, this.deflate);
  }
}
