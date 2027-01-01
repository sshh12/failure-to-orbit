/**
 * THE COMPARISON's LAW (builder 19; the lead's ruling 4 of request netcode-client-17 on review 2's finding 4, and request
 * netcode-client-16): how a bot holds its replica against the server's island at a settled tick (`Bot.compare`, ./world.ts).
 *
 * EVERY SETTLED TICK THE SERVER HASHED IS COMPARED, the ticks at which an input waits in either queue included. Equal
 * hashes are equal. Otherwise BOTH ISLANDS ARE DECODED (the server's bytes of that tick, `ServerTicks`; the ring's state of
 * the tick, of before what the replica applies there) AND WHAT DIFFERS IS NAMED: each member by its replicated blob
 * (`Island.replicatedMember`), the island's queue by its inputs, the island's own items by their fields. A KIND EXPLAINS A
 * NAMED DIFFERENCE, NEVER A TICK; a tick is UNEXPLAINED when anything differs that no kind names:
 *   `queued`          THE ISLAND's INPUT QUEUE alone (the server's island holds an input from the tick it took it, the
 *                     replica's from the tick it heard or gave it: their bytes differ there by the queue). Every member
 *                     and every other item to the bit.
 *   `atOperation`     WHAT IS APPLIED AT THE TICK ITSELF - the server's operations stamped with it, the carried inputs its
 *                     server took in the call there, the pilot's own inputs applied at once there (`PredictingReplica.
 *                     appliedAt`): the ring's state of a tick is of before all of it (`bytesAt`); the server's record is of
 *                     after what its step made and before an input it took there - or after, where its host applied one at
 *                     once and recorded the island again. Explained only where ONE SIDE WITH THE FIRST k OF THEM APPLIED
 *                     (`applyReported`, `applyInput`) is the other: the difference is those, applied and held, not the tick.
 *   `atEnter`         at the tick of an island the server sent: the replica's state there is the server's island ENCODED
 *                     LATER IN THE SAME TICK (after what it took standing there): its QUEUE AND ITS SEATS may differ from
 *                     the server's hash of the tick; every member to the bit.
 *   `inContact`       A MEMBER THE SERVER's ISLAND FOLLOWED THROUGH A CONTACT AT THAT TICK (`Island.contactTolerance`, read at
 *                     the server there): the island's own word - "a replica holds what it stepped alone, the server's state
 *                     within the reconciliation tolerances and not to the bit" - so its POSE within THE TOLERANCE THE ISLAND
 *                     NAMED FOR IT (position, velocity, attitude: `POSE`) and what the step derives from the pose
 *                     (`POSE_DERIVED`: the angular rate, the air data, the g load, the sun's direction, the rest count);
 *                     ANY OTHER FIELD OF IT (its propellant, a module's switch, its RCS, its parts' placement, what the
 *                     island keeps of it: `RECORD_FIELDS`) that differs is unexplained. And THE CAPTURE of such a pair (the
 *                     soft dock's latches, when every capture of the island joins two members held in contact).
 *   `afterMerge`      (the stated-pose stream only) AN ASSEMBLY A HARD DOCK MERGED FROM MEMBERS HELD TO THE TOLERANCES,
 *                     no whole state of the island sent since: read from the island's bytes as `inContact` is, against the
 *                     reconciliation tolerances (`TOLERANCE` of src/client/net/replica.ts); every other member and item to
 *                     the bit.
 *   `outcomeReplaced` A MEMBER WHOSE OUTCOME, stamped at or before the tick, THE SESSION's
 *                     BUDGET REPLACED BY A LATER ONE OF THE SAME MEMBER (it never left the server): the replica holds the
 *                     member from the later stamp on and the ticks between are never corrected - that member, any field,
 *                     until the later stamp. Every other member to the bit.
 *   `outcomeDue`      A MEMBER OF WHICH THE SERVER's ISLAND HAD AN OUTCOME DUE AT THE TICK (`Island.outcomePending`: the island's
 *                     own word that a replica's copy of it is off - a threshold, a blast, a contact it does not know a replica's
 *                     state of, or beyond half a pose correction's bounds - told by an outcome written at the next control
 *                     tick, which corrects that tick on, never this one): that member, any field, at that tick only.
 * NOT SETTLED (never compared until it is): a tick an outcome stamped at or before it will still change - one the island
 * reported that has not reached the session and that no later outcome of its member has overtaken (it waits in the budget,
 * or is on the way). A tick the flight ends on before that is counted `unsettled`.
 * EVERY KIND HAS A CEILING PER FLIGHT, held by the case that flies it (`holdComparison`, ./world.ts).
 */
import { TOLERANCE } from '@/client/net/replica';
import { v3 } from '@/core/math/vec3';
import { quatAngle } from '@/net';
import { decodeIsland, encodeIslandInput, islandHash, type AppliedOp, type Island, type IslandDeps, type IslandInput } from '@/sim/island';

export const KINDS = ['queued', 'atOperation', 'atEnter', 'inContact', 'afterMerge', 'outcomeReplaced', 'outcomeDue'] as const;
export type Kind = (typeof KINDS)[number];
export type KindCounts = Record<Kind, number>;

export interface Tolerance {
  position: number;
  velocity: number;
  angle: number;
}

/** The server's island at a tick it hashed: its hash, its bytes, and the members it held to a contact tolerance there. */
export interface ServerTick {
  readonly hash: string;
  readonly bytes: Uint8Array;
  readonly tol: ReadonlyMap<string, Tolerance>;
  /** The members of which the island had an outcome DUE there, not yet reported (`Island.outcomePending`). */
  readonly due: ReadonlySet<string>;
}

const NO_TOL: ReadonlyMap<string, Tolerance> = new Map();
const NO_DUE: ReadonlySet<string> = new Set();

/**
 * THE SERVER's ISLANDS AT THE TICKS IT HASHED, BYTES AND ALL (what a comparison decodes where the hashes differ), by
 * `<islandId>@<tick>`; the newest `keep` ticks are kept. The hash is the island's own (`Island.hash()` is the hash of these
 * bytes).
 */
export class ServerTicks {
  private readonly byKey = new Map<string, ServerTick>();

  constructor(private readonly keep: number) {}

  /** The island as it stands, kept under its tick; returns its hash. */
  note(island: Island): string {
    const bytes = island.encode({ names: false });
    const hash = islandHash(bytes);
    let tol: Map<string, Tolerance> | null = null;
    let due: Set<string> | null = null;
    for (const m of island.members) {
      const t = island.contactTolerance(m.vessel.id);
      if (t) (tol ??= new Map()).set(m.vessel.id, { position: t.position, velocity: t.velocity, angle: t.angle });
      if (island.outcomePending(m.vessel.id)) (due ??= new Set()).add(m.vessel.id);
    }
    const key = `${island.id}@${island.tick}`;
    this.byKey.delete(key);
    this.byKey.set(key, { hash, bytes, tol: tol ?? NO_TOL, due: due ?? NO_DUE });
    if (this.byKey.size > this.keep) {
      let n = this.byKey.size - this.keep;
      for (const k of this.byKey.keys()) {
        if (n-- <= 0) break;
        this.byKey.delete(k);
      }
    }
    return hash;
  }

  get(key: string): ServerTick | undefined {
    return this.byKey.get(key);
  }
}

/** An outcome an island reported (`HostListener.ops`): its island, member and stamp, numbered in the order reported. */
export interface ReportedOutcome {
  readonly seq: number;
  readonly islandId: string;
  readonly vesselId: string;
  readonly tick: number;
}

/**
 * EVERY `outcome` OPERATION THE SERVER's ISLANDS REPORTED (what a session's stream was offered), in
 * the order reported; the newest `keep` are kept. A bot reads those after the last it read (`since`).
 */
export class OutcomeLog {
  private readonly list: ReportedOutcome[] = [];
  private seq = 0;

  constructor(private readonly keep = 1 << 16) {}

  note(islandId: string, ops: readonly AppliedOp[]): void {
    for (const op of ops) if (op.body.op === 'outcome') this.list.push({ seq: ++this.seq, islandId, vesselId: op.vesselId, tick: op.tick });
    if (this.list.length > this.keep) this.list.splice(0, this.list.length - this.keep);
  }

  /** The outcomes reported after the one numbered `seq` (0: all that are kept). */
  since(seq: number): readonly ReportedOutcome[] {
    let lo = 0;
    let hi = this.list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.list[mid]!.seq <= seq) lo = mid + 1;
      else hi = mid;
    }
    return this.list.slice(lo);
  }
}

/** The pose of a member and what the step derives from it (`inContact`, `afterMerge`): the vessel's fields by path (./compare.ts `paths`). */
const POSE = /^(r|v|q)\./;
const POSE_DERIVED = /^(w\.|aero\.|gLoad$|properAccel\.|sun\.|restTimer$|groundClearance$)/;

/** What a tick's judgement is given beside the two islands. */
export interface TickContext {
  /** The replica's deps: both islands are decoded with them, in `predict` mode (the replica's own: what it compares in). */
  deps: IslandDeps;
  tick: number;
  server: ServerTick;
  mine: Uint8Array;
  /** What the replica applies at this tick itself, in its order: the server's operations and inputs (`PredictingReplica.appliedAt`). */
  ops: readonly ({ op: AppliedOp } | { input: IslandInput })[];
  /** The ring's state of this tick is an island the server sent (`PredictingReplica.enteredAt`). */
  entered: boolean;
  /** Members an outcome of which, stamped at or before this tick, the session's budget replaced by one stamped after it. */
  replaced: ReadonlySet<string>;
  /** On the stated-pose stream: the assembly a hard dock merged from members held to the tolerances, no island sent since; else null. */
  merged: string | null;
}

export interface Judgement {
  /** 'equal': the replicated forms are one (the authoritative island's own items differ, `AUTHORITATIVE_ONLY`). */
  equal: boolean;
  /** The kinds that explained a named difference at this tick. */
  kinds: Kind[];
  /** What differs that no kind names, in words (empty: explained). */
  unexplained: string[];
  /** The largest offsets of an `afterMerge` assembly, m and m/s. */
  merge: { position: number; velocity: number } | null;
}

/** A decoded island with the two items a comparison reads off its own fields (the `Island` interface offers no reader of either). */
type Decoded = Island & { queue: IslandInput[]; seats: Map<string, unknown> };

/** Judge one settled tick whose hashes differ. Both islands are decoded and disposed here. */
export function judgeTick(c: TickContext, detail: boolean): Judgement {
  const deps = { defs: c.deps.defs, system: c.deps.system, terrain: c.deps.terrain, rules: c.deps.rules, ...(c.deps.resolver ? { resolver: c.deps.resolver } : {}), ...(c.deps.ground ? { ground: c.deps.ground } : {}) };
  const decode = (bytes: Uint8Array): Decoded => decodeIsland(deps, bytes, { mode: 'predict' }) as Decoded;
  const made: Decoded[] = [];
  const keep = (x: Decoded): Decoded => (made.push(x), x);
  try {
    let theirs = keep(decode(c.server.bytes));
    let mine = keep(decode(c.mine));
    if (theirs.replicatedHash() === mine.replicatedHash()) return { equal: true, kinds: [], unexplained: [], merge: null };
    // WHAT IS APPLIED AT THE TICK ITSELF, the first k of it (k from 0), applied to THE SIDE THAT HOLDS THE TICK BEFORE IT: the
    // replica's ring state is of before it; the server's hash is of after what its step made there and of before an input it
    // took standing there - or of after, where its host applied one at once and its record was taken after that. The first k
    // that leaves nothing unexplained (the loop stops there, that copy standing at it); else the k that left least, for the words.
    const apply = (island: Decoded, s: (typeof c.ops)[number]): void => {
      if ('op' in s) island.applyReported(s.op);
      else island.applyInput(s.input);
    };
    let best = residual(c, theirs, mine, detail);
    let applied = 0;
    for (let k = 1; k <= c.ops.length && best.unexplained.length > 0; k++) {
      try {
        apply(mine, c.ops[k - 1]!);
      } catch {
        break;
      }
      const r = residual(c, theirs, mine, detail);
      if (r.unexplained.length < best.unexplained.length) {
        best = r;
        applied = k;
      }
    }
    // (The other side: the server's copy before them, the replica's - as the ring holds it - after them: an input the server
    // took late and applied at once at the tick, which the replica's island held queued and applied in its step to the tick.
    // In the log's order, the inputs alone, the operations alone: an input the server applied at once made the operations its
    // report holds of it.)
    const sequences = [c.ops, c.ops.filter((s) => 'input' in s), c.ops.filter((s) => 'op' in s)];
    for (const seq of sequences) {
      if (best.unexplained.length === 0 || seq.length === 0) continue;
      const server = keep(decode(c.server.bytes));
      const replica = keep(decode(c.mine));
      for (let k = 1; k <= seq.length; k++) {
        try {
          apply(server, seq[k - 1]!);
        } catch {
          break;
        }
        const r = residual(c, server, replica, detail);
        if (r.unexplained.length === 0) {
          best = r;
          applied = k;
          theirs = server;
          mine = replica;
          break;
        }
      }
    }
    return finish(theirs, mine, best, applied);
  } finally {
    for (const x of made) x.dispose();
  }
}

/** The kinds of a tick's best judgement, and the last gate (it changes the two copies). */
function finish(theirs: Decoded, mine: Decoded, best: Residual, applied: number): Judgement {
  const kinds = new Set(best.kinds);
  if (applied > 0) kinds.add('atOperation');
  // THE LAST GATE: what no field read above names (an item of the island outside them). The members a kind explained are taken
  // out of both copies, the queues emptied, the captures a contact kind named emptied: the rest must be one, byte for byte, in
  // the replicated form.
  const unexplained = [...best.unexplained];
  if (unexplained.length === 0) {
    try {
      for (const id of best.excused) {
        if (theirs.member(id)) theirs.remove(id, 'removed');
        if (mine.member(id)) mine.remove(id, 'removed');
      }
      theirs.queue.length = 0;
      mine.queue.length = 0;
      // (At an island's entry its seats were named as `atEnter`'s: emptied on both copies too.)
      if (best.seatsExcused) {
        theirs.seats.clear();
        mine.seats.clear();
      }
      if (best.capturesExcused) {
        (theirs.captures as unknown as unknown[]).length = 0;
        (mine.captures as unknown as unknown[]).length = 0;
      }
      if (theirs.replicatedHash() !== mine.replicatedHash()) unexplained.push('an item of the island that no field read here names differs');
    } catch (e) {
      unexplained.push(`the last gate could not be run (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return { equal: false, kinds: [...kinds], unexplained, merge: best.merge };
}

interface Residual {
  kinds: Kind[];
  unexplained: string[];
  /** Members a kind explained (their bytes differ): left out of the last gate. */
  excused: string[];
  /** The seats differed and `atEnter` named them: left out of the last gate. */
  seatsExcused: boolean;
  /** The captures differed and every one is of a pair the server held in contact (`inContact` named them): left out of the last gate. */
  capturesExcused: boolean;
  merge: { position: number; velocity: number } | null;
}

/** What differs between the two islands as they stand, and which kind names each difference. */
function residual(c: TickContext, theirs: Decoded, mine: Decoded, detail: boolean): Residual {
  const kinds = new Set<Kind>();
  const unexplained: string[] = [];
  const excused: string[] = [];
  let merge: Residual['merge'] = null;
  const ids = new Set<string>([...theirs.members.map((m) => m.vessel.id), ...mine.members.map((m) => m.vessel.id)]);
  for (const id of ids) {
    const a = theirs.member(id);
    const b = mine.member(id);
    if (!a || !b) {
      unexplained.push(`"${id}" is a member of the ${a ? "server's island" : "replica's island"} only`);
      continue;
    }
    const ra = theirs.replicatedMember(id);
    const rb = mine.replicatedMember(id);
    if (ra !== null && rb !== null && sameBytes(ra, rb)) continue;
    // (THE ISLAND's OWN WORD THAT A REPLICA's COPY IS OFF: an outcome of the member due, written at the next control tick.)
    if (c.server.due.has(id)) {
      kinds.add('outcomeDue');
      excused.push(id);
      continue;
    }
    if (c.replaced.has(id)) {
      kinds.add('outcomeReplaced');
      excused.push(id);
      continue;
    }
    const tol = c.server.tol.get(id) ?? (c.merged === id ? TOLERANCE : null);
    if (tol) {
      const sa = theirs.stateOf(id);
      const sb = mine.stateOf(id);
      const dr = sa && sb ? v3.dist(sa.r, sb.r) : Infinity;
      const dv = sa && sb ? v3.dist(sa.v, sb.v) : Infinity;
      const da = quatAngle(a.vessel.q, b.vessel.q);
      const kind: Kind = c.server.tol.has(id) ? 'inContact' : 'afterMerge';
      const beyond: string[] = [];
      if (!(dr <= tol.position)) beyond.push(`position ${dr.toExponential(3)} m (tolerance ${tol.position})`);
      if (!(dv <= tol.velocity)) beyond.push(`velocity ${dv.toExponential(3)} m/s (tolerance ${tol.velocity})`);
      if (!(da <= tol.angle)) beyond.push(`attitude ${da.toExponential(3)} rad (tolerance ${tol.angle})`);
      const other = new Map<string, string>();
      paths(a.vessel, b.vessel, '', other, { n: 60_000 });
      for (const p of [...other.keys()]) if (POSE.test(p) || POSE_DERIVED.test(p)) other.delete(p);
      // (AN ASSEMBLY's PLACEMENT OF ITS PARTS is made at the dock from its two members' relative pose, which the tolerance holds:
      // each part's position and attitude within the same tolerance is that pose's, named; beyond it, not.)
      if (other.has('parts[].pos.x') || other.has('parts[].pos.y') || other.has('parts[].pos.z') || [...other.keys()].some((p) => p.startsWith('parts[].rot.'))) {
        const pa = a.vessel.parts;
        const pb = b.vessel.parts;
        let dp = pa.length === pb.length ? 0 : Infinity;
        let dq = dp;
        for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
          dp = Math.max(dp, v3.dist(pa[i]!.pos, pb[i]!.pos));
          dq = Math.max(dq, quatAngle(pa[i]!.rot, pb[i]!.rot));
        }
        if (dp <= tol.position && dq <= tol.angle) for (const p of [...other.keys()]) if (p.startsWith('parts[].pos.') || p.startsWith('parts[].rot.')) other.delete(p);
      }
      // (And what the island keeps of the member that is no pose: its mode, tier, helm, attendance, ... - every one the server's.)
      for (const f of RECORD_FIELDS) paths((a as unknown as Record<string, unknown>)[f], (b as unknown as Record<string, unknown>)[f], `member.${f}`, other, { n: 1000 });
      if (beyond.length === 0 && other.size === 0) {
        kinds.add(kind);
        excused.push(id);
        if (kind === 'afterMerge') merge = { position: dr, velocity: dv };
        continue;
      }
      unexplained.push(`"${id}" (${kind === 'inContact' ? 'in contact' : 'merged after a contact'})${beyond.length > 0 ? ` beyond its tolerance in ${beyond.join(', ')}` : ''}${other.size > 0 ? `; differs beyond its pose in ${describe(other)}` : ''}`);
      continue;
    }
    if (detail) {
      const acc = new Map<string, string>();
      paths(a.vessel, b.vessel, '', acc, { n: 60_000 });
      unexplained.push(`"${id}" differs in ${acc.size > 0 ? describe(acc) : 'its record (no field of its vessel: an item the island keeps of it)'}`);
    } else unexplained.push(`"${id}"`);
  }
  // THE QUEUE: its inputs in the island's order, as bytes.
  if (queueOf(theirs) !== queueOf(mine)) kinds.add('queued');
  // THE ISLAND's OWN ITEMS (the members and the queue apart): at an island's entry its seats may differ (what the server took there).
  const items = new Map<string, string>();
  for (const f of ITEM_FIELDS) paths((theirs as unknown as Record<string, unknown>)[f], (mine as unknown as Record<string, unknown>)[f], f, items, { n: 20_000 });
  // (Who is there: whoever goes with a craft is taken out at the tick of its `remove` by an input behind it.)
  const who = (island: Decoded): string[] => island.persons.map(({ person }) => person.id);
  paths(who(theirs), who(mine), 'people', items, { n: 1000 });
  // THE CAPTURE OF A PAIR THE ISLAND FOLLOWS THROUGH A CONTACT (the soft dock's latches: its state and its counts are the pair's
  // as each side stepped it, held by the island's word as its two members are): named by `inContact` when every capture of the
  // server's island joins two members it held to a contact tolerance at the tick.
  let capturesExcused = false;
  if ([...items.keys()].some((p) => p.startsWith('captures')) && theirs.captures.length > 0 && theirs.captures.every((x) => c.server.tol.has(x.a) && c.server.tol.has(x.b))) {
    for (const p of [...items.keys()]) if (p.startsWith('captures')) items.delete(p);
    capturesExcused = true;
    kinds.add('inContact');
  }
  let seatsExcused = false;
  if (c.entered) {
    for (const p of [...items.keys()]) {
      if (!p.startsWith('seats')) continue;
      items.delete(p);
      seatsExcused = true;
    }
    if (seatsExcused || kinds.has('queued')) {
      kinds.delete('queued');
      kinds.add('atEnter');
    }
  }
  if (items.size > 0) unexplained.push(`the island's ${describe(items)}`);
  return { kinds: [...kinds], unexplained, excused, seatsExcused, capturesExcused, merge };
}

/** What the island keeps of a member beside its vessel that is no pose and no presentation (`IslandMember`; `thresholdWatch` is the authoritative island's alone). */
const RECORD_FIELDS = ['slot', 'mode', 'tier', 'pilot', 'attended', 'bornTick', 'revision', 'controllable', 'terrainRegime', 'trackHold', 'admittedFromHead', 'reservation'] as const;

/** The island's own items a comparison reads by field (beside its members and its queue; the last gate holds the rest). */
const ITEM_FIELDS = ['tick', 'bodyId', 'rate', 'mergeTick', 'jumpTo', 'railsWarp', 'reference', 'anchorId', 'nascentPairs', 'clearingPairs', 'captures', 'seats'] as const;

function queueOf(island: Decoded): string {
  return island.queue
    .map((i) => Array.from(encodeIslandInput(i), (x) => x.toString(16).padStart(2, '0')).join(''))
    .sort()
    .join('|');
}

function describe(acc: Map<string, string>): string {
  return [...acc]
    .slice(0, 8)
    .map(([p, v]) => `${p} ${v}`)
    .join('; ');
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The paths at which two plain values differ (indices of arrays left out of the path's name), with the first values: server | replica. */
export function paths(a: unknown, b: unknown, path: string, acc: Map<string, string>, budget: { n: number }, depth = 0): void {
  if (budget.n <= 0 || a === b) return;
  budget.n--;
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) return;
  if (typeof a === 'function' || typeof b === 'function') return;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    if (!acc.has(path)) acc.set(path, `${fmt(a)} | ${fmt(b)}`);
    return;
  }
  if (depth > 10) return;
  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    const x = a as unknown as ArrayLike<number>;
    const y = b as unknown as ArrayLike<number>;
    if (x.length !== y.length) acc.set(`${path}.length`, `${x.length} | ${y.length}`);
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      if (x[i] === y[i] || (Number.isNaN(x[i]) && Number.isNaN(y[i]))) continue;
      if (!acc.has(`${path}[]`)) acc.set(`${path}[]`, `[${i}] ${fmt(x[i])} | ${fmt(y[i])}`);
      break;
    }
    return;
  }
  if (a instanceof Map && b instanceof Map) {
    for (const k of new Set([...a.keys(), ...b.keys()])) paths(a.get(k), b.get(k), `${path}<>`, acc, budget, depth + 1);
    return;
  }
  if (a instanceof Set && b instanceof Set) {
    if (a.size !== b.size || [...a].some((x) => !b.has(x))) acc.set(`${path}{}`, `${a.size} | ${b.size}`);
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) acc.set(`${path}.length`, `${a.length} | ${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length); i++) paths(a[i], b[i], `${path}[]`, acc, budget, depth + 1);
    return;
  }
  for (const k of new Set([...Object.keys(a as object), ...Object.keys(b as object)])) {
    // (What a vessel holds of its definitions and its caches is no state; a `name` is a label, which the island's hash leaves out.)
    if (k === 'def' || k === 'defs' || k === 'cache' || k === 'name' || k.startsWith('_')) continue;
    paths((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], path ? `${path}.${k}` : k, acc, budget, depth + 1);
  }
}

function fmt(x: unknown): string {
  if (typeof x === 'number') return Number.isInteger(x) ? String(x) : x.toPrecision(12);
  if (x === undefined) return 'undefined';
  try {
    return (JSON.stringify(x) ?? String(x)).slice(0, 60);
  } catch {
    return String(x);
  }
}
