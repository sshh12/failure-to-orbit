/**
 * WHAT RESTS, AS DOCUMENTS. A document names all it holds and is read by the definitions of whichever build reads it, so what is
 * parked, moored or on its orbit outlives every change of the simulation. A vessel that goes to rest BECOMES the vessel its document
 * makes: a universe that was restarted and one that never was hold the same object, and a fault of a document shows the minute it
 * is written and not at the next deploy.
 */
import type { AssemblyLink } from '@/core/contracts/assembly';
import type { DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { PartKey } from '@/core/contracts/ids';
import type { LinkDoc } from '@/core/contracts/settlement';
import type { DocumentFormat, VesselDoc } from '@/core/contracts/versions';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { buildCraft, craftDocOf, type Holding } from '@/sim/settlement/craft';
import { computeMassProps, crewAliveOf, defaultControlPart, dockFace, gDoseOf, settleStored, structureOf, type HoldKind, type PartRuntime, type Vessel } from '@/sim/vessel';
import { emptyVessel } from '@/sim/vessel/assemble';
import { ruinIn } from '@/sim/vessel/ruin';

export type Read<T> = { ok: true; doc: T; upgraded: boolean } | { ok: false; error: string };

/** A document of any format this build knows a way from. */
export function readDocument<T>(f: DocumentFormat<T>, text: string): Read<T> {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, error: `the ${f.kind} document is no JSON` };
  }
  const written = (doc as { format?: unknown } | null)?.format;
  if (typeof written !== 'number') return { ok: false, error: `the ${f.kind} document names no format` };
  if (written > f.format) return { ok: false, error: `the ${f.kind} document has format ${written} and this build reads ${f.format}` };
  try {
    for (let n = written; n < f.format; n++) {
      const step = f.upgrade[n];
      if (step === undefined) return { ok: false, error: `no way leads from format ${n} of a ${f.kind} document to ${n + 1}` };
      doc = step(doc);
    }
    return f.check(doc) ? { ok: true, doc, upgraded: written !== f.format } : { ok: false, error: `the ${f.kind} document does not hold what its format says` };
  } catch (e) {
    return { ok: false, error: `the ${f.kind} document cannot be read: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** A document as text: every number the shortest that reads back to the same float64. One that JSON has no word for is refused. */
export function writeDocument<T>(f: DocumentFormat<T>, doc: T): string {
  return JSON.stringify(doc, (key, x: unknown) => {
    if (typeof x === 'number' && !Number.isFinite(x)) throw new Error(`a ${f.kind} document cannot hold ${x} ("${key}")`);
    return x;
  });
}

// ----------------------------------------------------------------------------------------------------- vessels

const isText = (x: unknown): x is string => typeof x === 'string';
const isNumber = (x: unknown): x is number => typeof x === 'number';
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const numbers = (x: unknown, n: number): boolean => Array.isArray(x) && x.length === n && x.every(isNumber);

const isCraft = (c: unknown): boolean => isRecord(c) && isText(c['craft']) && isText(c['vehicle']) && isText(c['root']) && isText(c['name']) && isNumber(c['nextStage']) && isRecord(c['parts']) && Object.values(c['parts']).every(isRecord);
const isPlace = (at: unknown): boolean => {
  if (!isRecord(at)) return false;
  if (!isRecord(at['hold'])) return isText(at['body']) && numbers(at['r'], 3) && numbers(at['v'], 3) && numbers(at['q'], 4) && numbers(at['w'], 3);
  const { frame, p, q } = at['hold'];
  return isRecord(frame) && isRecord(p) && isNumber(p['x']) && isRecord(q) && isNumber(q['w']);
};

export const VESSEL_DOCUMENT: DocumentFormat<VesselDoc> = {
  kind: 'vessel',
  format: 1,
  upgrade: {},
  check(doc): doc is VesselDoc {
    if (!isRecord(doc) || !isText(doc['vesselId']) || !isNumber(doc['tick']) || !isNumber(doc['born']) || !isNumber(doc['batch'])) return false;
    const { crafts, links, place, at, last } = doc;
    if (last !== undefined && last !== null && !(isRecord(last) && isPlace(last['at']) && isNumber(last['tick']))) return false;
    return Array.isArray(crafts) && crafts.length > 0 && crafts.every(isCraft) && Array.isArray(links) && links.every(isRecord) && Array.isArray(place) && place.length === crafts.length - 1 && isPlace(at);
  },
};

/** Where and when a vessel is written down. */
export interface Writing {
  defs: DefLibrary;
  body: string;
  tick: number;
  born: number;
  batch: number;
  /** What the simulation does not know of a craft. */
  held?: (vesselId: string, craftId: string) => Holding | undefined;
}

const HELD = { clamps: 'clamps', ground: 'fixed', asleep: 'asleep' } as const satisfies Record<HoldKind, string>;
const HOLDS: Record<string, HoldKind> = { clamps: 'clamps', fixed: 'ground', asleep: 'asleep', moored: 'asleep', berth: 'asleep' };

/** Nothing burns, nothing is about to happen by itself, and nothing but its hold touches it: it can be written down whole and put away. */
export function mayBeParked(v: Vessel): boolean {
  if (v.destroyed || v.parts.length === 0 || (v.hold === null && v.contact.anyContact) || (v.hold !== null && v.anchor === null)) return false;
  if (v.crafts.some((c) => c.pending.length > 0)) return false;
  for (const p of v.parts) for (const m of p.modules) if (m.type === 'engine' && (m.throttleActual > 0 || m.thrust > 0)) return false;
  return true;
}

/** What a vessel that rests or coasts is stored as; null when it may not be parked. */
export function parkedOf(v: Vessel, w: Writing): VesselDoc | null {
  if (!mayBeParked(v)) return null;
  const at: VesselDoc['at'] =
    v.hold !== null
      ? { hold: { kind: HELD[v.hold], frame: { kind: 'body', body: w.body }, p: plain(v.anchor!.rFixed), q: plainTurn(v.anchor!.qFixed), grip: null, berth: null } }
      : { body: w.body, r: v3.toTuple(plain(v.r)), v: v3.toTuple(plain(v.v)), q: quat.toTuple(plainTurn(v.q)), w: v3.toTuple(plain(v.w)) };
  return documentOf(v, w, at, w.tick);
}

/**
 * The document of a vessel something was done to in the air or under thrust: what it consists of now, where the document before it
 * says the vessel (or the one it came from) last could be put away.
 */
export function deedOf(v: Vessel, w: Writing, before: VesselDoc): VesselDoc {
  // (What was a further craft of the vessel it came from was beside that vessel's first by as much as this says.)
  const beside = before.place[before.crafts.findIndex((c) => c.craft === v.crafts[0]!.craftId) - 1];
  const doc = documentOf(v, w, beside ? moved(before.at, beside) : before.at, before.tick);
  if (!('hold' in doc.at) || !('hold' in before.at)) return doc;
  const { hold } = doc.at;
  // (It stands on what is its lowest point now; what the clamps held they hold no more when they are not part of it.)
  const down = v3.neg(v3.normalize(hold.p));
  const ground = v3.dot(before.at.hold.p, down) + lowest(before, before.at.hold.q, down);
  const drop = ground - lowest(doc, hold.q, down) - v3.dot(hold.p, down);
  const clamped = v.parts.some((p) => p.modules.some((m) => m.type === 'launchClamp'));
  return { ...doc, at: { hold: { ...hold, kind: hold.kind === 'clamps' && !clamped ? 'asleep' : hold.kind, p: plain(v3.addScaled(hold.p, down, drop)) } } };
}

/** The place of what stood `by` beside what was at `at`. */
function moved(at: VesselDoc['at'], by: VesselDoc['place'][number]): VesselDoc['at'] {
  const [p, q] = [v3.fromTuple(by.p), quat.fromTuple(by.q)];
  if (!('hold' in at)) {
    const turn = quat.fromTuple(at.q);
    const spin = v3.fromTuple(at.w);
    return {
      ...at,
      r: v3.toTuple(plain(v3.add(v3.fromTuple(at.r), quat.rotate(turn, p)))),
      v: v3.toTuple(plain(v3.add(v3.fromTuple(at.v), quat.rotate(turn, v3.cross(spin, p))))),
      q: quat.toTuple(plainTurn(quat.normalize(quat.mul(turn, q)))),
      w: v3.toTuple(plain(quat.rotate(quat.conj(q), spin))),
    };
  }
  return { hold: { ...at.hold, p: plain(v3.add(at.hold.p, quat.rotate(at.hold.q, p))), q: plainTurn(quat.normalize(quat.mul(at.hold.q, q))) } };
}

/** How far the lowest corner of the boxes of a vessel's craft is along `down`, with its first part at the origin, turned by `q`. */
function lowest(doc: VesselDoc, q: Quat, down: Vec3): number {
  let far = -Infinity;
  doc.crafts.forEach((c, i) => {
    if (c.last === undefined) return;
    const { min, max } = c.last;
    const place = i === 0 ? undefined : doc.place[i - 1];
    for (let k = 0; k < 8; k++) {
      let at: Vec3 = { x: k & 1 ? max[0] : min[0], y: k & 2 ? max[1] : min[1], z: k & 4 ? max[2] : min[2] };
      if (place) at = v3.add(v3.fromTuple(place.p), quat.rotate(quat.fromTuple(place.q), at));
      far = Math.max(far, v3.dot(quat.rotate(q, at), down));
    }
  });
  return Number.isFinite(far) ? far : 0;
}

const plain = (v: Vec3): Vec3 => ({ x: v.x + 0, y: v.y + 0, z: v.z + 0 });
const plainTurn = (q: Quat): Quat => ({ x: q.x + 0, y: q.y + 0, z: q.z + 0, w: q.w + 0 });

function documentOf(v: Vessel, w: Writing, at: VesselDoc['at'], tick: number): VesselDoc {
  const firsts = v.crafts.map((_, i) => v.parts.find((p) => p.craft === i)!);
  const crafts = v.crafts.map((c, i) => craftDocOf(w.defs, v, i, w.held?.(v.id, c.craftId)));
  const switches = switchesOf(v);
  return {
    format: 1,
    vesselId: v.id,
    crafts,
    links: v.links.map((l) => linkDocOf(v, l)),
    at,
    place: firsts.slice(1).map((p) => ({ p: v3.toTuple(plain(p.pos)), q: quat.toTuple(plainTurn(p.rot)) })),
    name: v.name,
    tick,
    born: w.born,
    ...(v.surface === 'splashed' ? { afloat: true as const } : {}),
    ...(!v.crewAlive && crewAliveOf(v.parts) ? { crewLost: true as const } : {}),
    ...(switches ? { switches } : {}),
    batch: w.batch,
    stations: [],
  };
}

const keyOf = (v: Vessel, part: number): PartKey => ({ craft: v.crafts[v.parts[part]!.craft]!.craftId, part: v.parts[part]!.instanceId });
const sameKey = (a: PartKey, b: PartKey): boolean => a.craft === b.craft && a.part === b.part;

function linkDocOf(v: Vessel, l: AssemblyLink): LinkDoc {
  const doc: LinkDoc = { a: keyOf(v, l.a), b: keyOf(v, l.b), roll: l.roll + 0, join: l.join, gap: l.gap };
  // (Of a ruin the port is not there to be named: the link is the one its document came with.)
  for (const [own, other] of [[doc.a, doc.b], [doc.b, doc.a]] as const) {
    const ruin = ruinIn(v.crafts.find((c) => c.craftId === own.craft)!.vehicle);
    const was = ruin?.links.find((x) => (x.a.craft === own.craft && (sameKey(x.b, other) || x.b.craft === other.craft)) || (x.b.craft === own.craft && (sameKey(x.a, other) || x.a.craft === other.craft)));
    if (was) return was;
  }
  return doc;
}

function switchesOf(v: Vessel): VesselDoc['switches'] {
  const s: NonNullable<VesselDoc['switches']> = {};
  if (v.helm.craft !== 0 || v.helm.controlPart !== defaultControlPart(v, 0)) s.from = keyOf(v, v.helm.controlPart);
  if (v.sas.enabled) s.sas = v.sas.mode;
  if (v.sas.enabled && v.sas.holdDir) s.toward = v3.toTuple(plain(v.sas.holdDir));
  if (v.rcsEnabled) s.rcs = true;
  if (v.fineControl) s.fine = true;
  if (v.lightsOn) s.lights = true;
  if (v.throttle !== 0) s.throttle = v.throttle;
  return Object.keys(s).length > 0 ? s : undefined;
}

/**
 * The vessel again, by the definitions of this build. `dropped`: what the document names and they do not have. One at rest is given
 * where it is held: whoever takes it puts it on its body.
 */
export function vesselOf(doc: VesselDoc, defs: DefLibrary): { vessel: Vessel; dropped: string[] } {
  const made = assembled(doc, defs);
  structureOf(made.vessel);
  return made;
}

/** The same before its structure is worked out of its parts: whoever only asks whether a document can be read needs no more. */
export function assembled(doc: VesselDoc, defs: DefLibrary): { vessel: Vessel; dropped: string[] } {
  const dropped: string[] = [];
  const built = doc.crafts.map((c) => {
    const b = buildCraft(defs, c, doc.links.filter((l) => l.a.craft === c.craft || l.b.craft === c.craft));
    dropped.push(...b.dropped);
    return b;
  });
  const v = emptyVessel(doc.vesselId, doc.name, built[0]!.craft);
  v.crafts = built.map((b) => b.craft);
  built.forEach(({ parts }, craft) => {
    const first = parts[0]!;
    const place = craft === 0 ? null : doc.place[craft - 1]!;
    const to = { pos: place ? v3.fromTuple(place.p) : v3.zero(), rot: place ? quat.fromTuple(place.q) : quat.identity() };
    const offset = v.parts.length;
    // (Everything goes with the craft's first part, which is put exactly where the document has it.)
    const turn = isStraight(first.rot) ? to.rot : quat.normalize(quat.mul(to.rot, quat.conj(first.rot)));
    parts.forEach((p, i) => {
      v.parts.push({ ...p, craft, parent: p.parent < 0 ? -1 : p.parent + offset, ...(i === 0 ? to : { pos: v3.add(to.pos, quat.rotate(turn, v3.sub(p.pos, first.pos))), rot: isStraight(turn) ? p.rot : quat.normalize(quat.mul(turn, p.rot)) }) });
    });
  });
  for (const l of doc.links) {
    const link = linkOf(v, l);
    if (link === null) dropped.push(`${l.a.craft}/${l.a.part} - ${l.b.craft}/${l.b.part}`);
    else v.links.push(link);
  }

  if ('hold' in doc.at) {
    const { hold } = doc.at;
    v.hold = HOLDS[hold.kind] ?? 'asleep';
    v.anchor = { rFixed: { ...hold.p }, qFixed: { ...hold.q } };
    v.surface = doc.afloat ? 'splashed' : v.hold === 'clamps' ? 'prelaunch' : 'landed';
  } else {
    v.r = v3.fromTuple(doc.at.r);
    v.v = v3.fromTuple(doc.at.v);
    v.q = quat.fromTuple(doc.at.q);
    v.w = v3.fromTuple(doc.at.w);
  }
  v.age = (doc.tick - doc.born) / TICKS_PER_SECOND;
  v.crewAlive = doc.crewLost ? false : crewAliveOf(v.parts);
  v.gDose = gDoseOf(v.parts);

  const s = doc.switches ?? {};
  const from = s.from ? partAt(v, s.from) : -1;
  v.helm = from >= 0 ? { craft: v.parts[from]!.craft, controlPart: from } : { craft: 0, controlPart: defaultControlPart(v, 0) };
  if (s.sas) {
    v.sas.enabled = true;
    v.sas.mode = s.sas;
    v.sas.holdDir = s.toward ? v3.fromTuple(s.toward) : null;
  }
  v.rcsEnabled = s.rcs ?? false;
  v.fineControl = s.fine ?? false;
  v.lightsOn = s.lights ?? false;
  v.throttle = s.throttle ?? 0;
  v.appliedControls.throttle = v.throttle;

  settleStored(v);
  computeMassProps(v);
  return { vessel: v, dropped };
}

const isStraight = (q: Quat): boolean => q.x === 0 && q.y === 0 && q.z === 0;

function partAt(v: Vessel, key: PartKey): number {
  const craft = v.crafts.findIndex((c) => c.craftId === key.craft);
  return craft < 0 ? -1 : v.parts.findIndex((p) => p.craft === craft && p.instanceId === key.part);
}

/** A joint by what is there to hold it: where a port is gone with its vehicle, the craft hangs by its first part. Null when a craft is not aboard. */
function linkOf(v: Vessel, l: LinkDoc): AssemblyLink | null {
  const end = (key: PartKey): number => {
    const part = partAt(v, key);
    return part >= 0 ? part : v.parts.findIndex((p) => v.crafts[p.craft]!.craftId === key.craft);
  };
  const [a, b] = [end(l.a), end(l.b)];
  if (a < 0 || b < 0) return null;
  const { roll, join, gap } = l;
  // (A latch says by its order who holds and who is held.)
  if (join === 'latch') return { a, b, roll, join, gap };
  // (A joint is opened along the axis of its first port.)
  const opens = (p: PartRuntime): boolean => dockFace(p) !== null;
  return !opens(v.parts[a]!) && opens(v.parts[b]!) ? { a: b, b: a, roll: -roll, join, gap } : { a, b, roll, join, gap };
}
