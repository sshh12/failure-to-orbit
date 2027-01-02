/**
 * Fixtures of the island tests: the real definition library (the shipped one, and the staged Sun-rooted one
 * for flights in the star's sphere of influence), a flat terrain, vessels of `meridian-lunar` placed on
 * orbits, and small driving helpers. Nothing here knows the island's internals: the tests go through
 * `src/sim/island` as a host does.
 */
import { said, type Say } from '../../support/said';
import type { ControlInputs } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createBodySystem, type BodySystem } from '@/sim/bodies/bodySystem';
import { createIsland, type AdvanceReport, type AppliedOp, type Island, type IslandDeps, type IslandInput, type StepMode } from '@/sim/island';
import { assembleVessel, seededCraftIds, type Vessel, vesselClearance } from '@/sim/vessel';
import { loadLibrary, loadLibraryOver } from '../../../tools/sim/realWorld';
import { flatTerrain } from '../session/fixtures';

export { loadLibrary, loadLibraryOver };

export const VEHICLE = 'meridian-lunar';
/** A tick on the grid at a mission epoch (a whole number; 5 past a control tick and a sun sample). */
export const TICK0 = 112_588_900_005;
export const PILOT = 'pilot-a';

export interface Setup {
  defs: DefLibrary;
  system: BodySystem;
  deps: IslandDeps;
}

export function setup(defs: DefLibrary): Setup {
  const system = createBodySystem(defs);
  return { defs, system, deps: { defs, system, terrain: flatTerrain(defs), rules: DEFAULT_UNIVERSE_RULES } };
}

export const controls = (c: Partial<ControlInputs> = {}): ControlInputs => ({ pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 0, ...c });

/**
 * The vehicle with `stagesFired` stages gone, on a circular orbit of radius `radius` about a body of
 * gravitational parameter `mu`, at `offset` metres from the orbit's point (BCI axes), nose along the track.
 */
export function orbiter(defs: DefLibrary, craftId: string, stagesFired: number, mu: number, radius: number, offset: Vec3 = v3.zero(), dv: Vec3 = v3.zero()): Vessel {
  const vessel = assembleVessel(defs, VEHICLE, { stagesAlreadyFired: stagesFired, craft: { craftId, joinedTick: TICK0, ids: seededCraftIds() } });
  const speed = Math.sqrt(mu / radius);
  vessel.r = v3.add({ x: radius, y: 0, z: 0 }, offset);
  vessel.v = v3.add({ x: 0, y: speed, z: 0 }, dv);
  // VES +Y (the nose) along the velocity, which is BCI +Y here: the identity attitude.
  vessel.q = quat.identity();
  vessel.hold = null;
  vessel.surface = 'none';
  return vessel;
}

export function islandAt(s: Setup, bodyId: string, mode: StepMode = 'authoritative', id = 'i-1'): Island {
  return createIsland(s.deps, { id, tick: TICK0, bodyId, mode });
}

/** An input without its stamp: a pilot's words, or the island's own. */
export type Unstamped = Say;

let seq = 0;
/** An input of `PILOT` (or of `accountId`) stamped for `tick`. */
export function input(tick: number, i: Unstamped, accountId = PILOT): IslandInput {
  return said({ ...i, tick, accountId, seq: seq++ });
}

/** The account a test's host gives its own inputs under (a `protect`, a `remove`). */
export const HOST = 'host';

/**
 * Island bytes with the DEFINITIONS LABEL `from` written as `to` wherever it stands (the header and every member's vessel
 * bytes state the definitions hash they were written under, as a string of 16 hexadecimal digits): bytes of this build
 * held against a fixture's in the label it was written under. Throws when the labels are not of one length or `from` is
 * nowhere in the bytes.
 */
export function relabelDefs(bytes: Uint8Array, from: string, to: string): Uint8Array {
  const a = new TextEncoder().encode(from);
  const b = new TextEncoder().encode(to);
  if (a.length !== b.length) throw new Error(`relabelDefs: "${from}" and "${to}" are not of one length`);
  const out = bytes.slice();
  if (from === to) return out;
  let found = 0;
  for (let i = 0; i + a.length <= out.length; i++) {
    let k = 0;
    while (k < a.length && out[i + k] === a[k]) k++;
    if (k < a.length) continue;
    out.set(b, i);
    found++;
    i += a.length - 1;
  }
  if (found === 0) throw new Error(`relabelDefs: the label "${from}" is nowhere in the bytes`);
  return out;
}

/** The host protects a member from every weld (`on` false: takes it back) at the island's tick: the `protect` input. Throws when the island refuses it. */
export function protect(island: Island, vesselId: string, on = true): void {
  const receipt = island.applyInput(input(island.tick, { kind: 'protect', vesselId, on }, HOST));
  if (!receipt.accepted) throw new Error(`the island refused to protect "${vesselId}": ${receipt.reason ?? '?'}`);
}

/**
 * THE RULE of hand-off 1.4 for a replica: the server's operations stamped k are applied when the replica
 * stands at k, in the order they were reported. `pending` holds the server's reported operations in that
 * order; the ones stamped with the replica's tick are taken off it and given to `applyReported`, which finds
 * the member by id and skips the replica's own copy of an operation. One stamped EARLIER was missed: it goes
 * to `applyReported` too, which throws (a test that lets an operation pass fails there). Returns the ones taken.
 */
export function applyStamped(replica: Island, pending: AppliedOp[]): AppliedOp[] {
  const taken: AppliedOp[] = [];
  while (pending.length > 0 && pending[0]!.tick <= replica.tick) {
    const op = pending.shift()!;
    replica.applyReported(op);
    taken.push(op);
  }
  return taken;
}

/**
 * One tick of a server and a replica that follows it tick for tick: the server steps; the replica takes what
 * the server's inputs of this tick did (stamped with the tick both stood at), steps, and takes the operations
 * of the step (stamped with the tick both stand at now). Returns the server's report, the replica's own and
 * the operations the replica took.
 */
export function stepBoth(server: Island, replica: Island, pending: AppliedOp[]): { server: AdvanceReport; own: AdvanceReport; taken: AppliedOp[] } {
  const report = server.step();
  for (const op of report.ops) pending.push(op);
  const before = applyStamped(replica, pending);
  const own = replica.step();
  return { server: report, own, taken: before.concat(applyStamped(replica, pending)) };
}

/** The reconciliation tolerances (`OUTCOME_*_TOLERANCE` of src/sim/contact/tuning.ts): m, m/s, rad. */
export const TOLERANCE = { position: 2e-4, velocity: 2e-4, angle: 2e-5 } as const;

/**
 * A REPLICA AGAINST ITS SERVER AT A CONTROL TICK, by the law of a contact's outcomes (contact-docking, builder 2;
 * `contactOutcomes` of src/sim/island/outcomes.ts): the two islands have ONE hash, or the only members that differ are members
 * the server is FOLLOWING through a contact (`Island.inContact`: a replica solves no contact, and is told
 * such a member whole when it has left the reconciliation tolerances), each within twice those tolerances (the
 * tolerance, and what the ticks since the last look add), with the same parts. Every other member is the
 * server's to the bit (position, velocity, attitude, rates, the operation checksum); and the island's own items are
 * the server's: the nascent pairs with their births (review 1's note). Returns what is wrong, or
 * null. A hash that differs while the server follows nobody is always wrong.
 * A MEMBER NO CONTACT FOLLOWS IS HELD WHOLE (builder 12, the lead's word on 17.3a): ITS BLOB IN THE REPLICATED FORM
 * (`Island.replicatedMember`: the vessel and every island item about it, but what of the record is the authoritative
 * island's alone, `AUTHORITATIVE_ONLY`) and its names (the vessel's and its craft's: labels, out of every hash). Builder
 * 11's four reds with the whole blob (breakupOutcomes seed 5, pile seed 22, islandBytes `beta~m3`, grindingPair) were that
 * flag, and the names a whole outcome took from the vehicle.
 */
export function replicaAgrees(server: Island, replica: Island, excused: ReadonlySet<string> = new Set()): string | null {
  // (`excused`: members the replica was NOT SENT everything about up to this tick - an outcome of this very tick dropped on
  // the way, its whole one due by the next control tick (`Island.outcomeLost`): not held here. Every other member is.)
  const sm = server.members;
  const rm = replica.members;
  // The names first (labels: in no hash), of every member both islands have.
  const names = (v: (typeof sm)[number]['vessel']): string => [v.name, ...v.crafts.map((c) => c.name)].join(' | ');
  for (const a of sm) {
    const b = replica.member(a.vessel.id);
    if (b && names(a.vessel) !== names(b.vessel)) return `"${a.vessel.id}" is named "${names(b.vessel)}" on the replica, "${names(a.vessel)}" on the server`;
  }
  if (replica.replicatedHash() === server.replicatedHash()) return null;
  if (sm.length !== rm.length) return `the server has ${sm.length} members, the replica ${rm.length}`;
  let followed = 0;
  for (let i = 0; i < sm.length; i++) {
    const a = sm[i]!.vessel;
    const b = rm[i]!.vessel;
    if (a.id !== b.id) return `slot ${i}: "${a.id}" on the server, "${b.id}" on the replica`;
    if (excused.has(a.id)) {
      followed++;
      continue;
    }
    const dr = v3.dist(a.r, b.r);
    const dv = v3.dist(a.v, b.v);
    // (The vector part of the relative rotation: an arc cosine near 1 has a floor of 1e-7 rad.)
    const rel = quat.mul(quat.conj(a.q), b.q);
    const turned = 2 * Math.asin(Math.min(1, Math.hypot(rel.x, rel.y, rel.z)));
    // (What the server holds a replica's copy of this member to: the reconciliation tolerances, or, for a piece of
    // debris that grinds in a lasting contact, the rules' debris tolerances: `Island.contactTolerance`.)
    const held = server.contactTolerance(a.id);
    if (held !== null) {
      followed++;
      if (a.parts.length !== b.parts.length) return `"${a.id}" is in contact and has ${a.parts.length} parts on the server, ${b.parts.length} on the replica`;
      const debris = held.position > TOLERANCE.position;
      // A debris member is judged at every tick against its own tolerances: never further than they say. Any other, twice the tolerances as before.
      const k = debris ? 1 + 1e-9 : 2;
      const limit = debris ? held : TOLERANCE;
      if (dr > k * limit.position || dv > k * limit.velocity || turned > k * limit.angle) return `"${a.id}" is in contact and ${dr.toExponential(2)} m, ${dv.toExponential(2)} m/s, ${turned.toExponential(2)} rad from the server's: beyond the ${debris ? 'debris ' : ''}tolerances (${limit.position} m, ${limit.velocity} m/s, ${limit.angle.toExponential(2)} rad)`;
      continue;
    }
    const ca = server.checksumOf(a.id);
    const cb = replica.checksumOf(a.id);
    const sameAttitude = a.q.x === b.q.x && a.q.y === b.q.y && a.q.z === b.q.z && a.q.w === b.q.w;
    if (dr !== 0 || dv !== 0 || !sameAttitude || v3.dist(a.w, b.w) !== 0 || ca?.partCount !== cb?.partCount || ca?.massKg !== cb?.massKg || ca?.craftHash !== cb?.craftHash) return `"${a.id}" is not in contact and differs from the server's (${dr.toExponential(2)} m, ${dv.toExponential(2)} m/s, ${turned.toExponential(2)} rad)`;
    const ba = server.replicatedMember(a.id)!;
    const bb = replica.replicatedMember(a.id)!;
    if (ba.length !== bb.length || ba.some((x, k) => x !== bb[k])) return `"${a.id}" is not in contact and its blob in the replicated form differs from the server's (the pose and the checksum agree: a leaf of the vessel or an item of the island about it)`;
  }
  // (That a blow has reached a pair is the server's alone: the replicated form has it as born.)
  const nascent = (i: Island): string[] => i.nascentPairs.map((p) => `${p.a} ${p.b} ${p.origin === 'met' ? 'undock' : p.origin}`);
  const [mine, theirs] = [nascent(server), nascent(replica)];
  // A pair is let go of where the two stand clear by the rules' clearance, and each side judges that on what it has: with a member
  // in contact, which the replica has within that member's tolerance, one side may list a pair the other has let go of - where the
  // two stand no further from the clearance than that.
  const near = (pair: string): boolean => {
    const [a, b] = pair.split(' ');
    const off = [a!, b!].reduce((sum, id) => sum + 2 * (server.contactTolerance(id)?.position ?? 0), 0);
    return off > 0 && Math.abs(vesselClearance(server.member(a!)!.vessel, server.member(b!)!.vessel) - DEFAULT_UNIVERSE_RULES.contact.nascentClearance) <= off;
  };
  const shared = (list: string[], other: string[]): string => list.filter((p) => other.includes(p) || !near(p)).join(',');
  if (shared(mine, theirs) !== shared(theirs, mine)) return `the nascent pairs differ: [${mine.join(',')}] on the server, [${theirs.join(',')}] on the replica`;
  return followed > 0 ? null : 'the hashes differ and the server follows no member through a contact';
}

/** A vessel blob as an operation carries it. */
export const blob = (bytes: Uint8Array): { encoding: 'raw'; rawLength: number; bytes: Uint8Array } => ({ encoding: 'raw', rawLength: bytes.length, bytes });

/** Step `n` ticks; returns every event. */
export function steps(island: Island, n: number): SimEvent[] {
  const out: SimEvent[] = [];
  for (let i = 0; i < n; i++) for (const e of island.step().events) out.push(e);
  return out;
}

/** Relative state of two members (b minus a) in the island's frame axes. */
export function relative(island: Island, a: string, b: string): { r: Vec3; v: Vec3 } {
  const x = island.stateOf(a)!;
  const y = island.stateOf(b)!;
  const ma = island.member(a)!.vessel;
  const mb = island.member(b)!.vessel;
  // The members' own states: differences of offsets (or of BCI states about one body), never of states about different origins.
  void x;
  void y;
  return { r: v3.sub(mb.r, ma.r), v: v3.sub(mb.v, ma.v) };
}

/** Events a client must never show before the server's. */
export const THRESHOLD_EVENTS: readonly SimEvent['type'][] = ['partDestroyed', 'explosion', 'jointBroken', 'crewLost', 'chuteFailed', 'touchdown', 'splash'];
