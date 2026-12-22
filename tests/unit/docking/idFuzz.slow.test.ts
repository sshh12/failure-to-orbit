/**
 * THE FUZZ THAT WOULD HAVE FOUND REVIEW 3's FINDING 1 (request contact-docking-14; the design's section 6, its probe `d-fuzz`
 * - on the code before the step a vessel id was issued again in 32 of 40 flights, the first at operation 30 at the median).
 *
 * THE WORLD: WRECKS launches of ONE vehicle (the same part names), three pieces of each (the apex cover, the escape tower of
 * two parts, the capsule adapter of three: `debrisOf` copies of the mission stack's own pieces, each wreck's parts of its own
 * origin), in two islands and a store (vessel bytes held, not loaded), 200 m apart (no contact: the fuzz makes the operations;
 * the islands' own weld rule is off by a vessel budget above the count).
 * THE OPERATIONS, seeded, AT THE ISLAND'S OWN SURFACE, each given to a REPLICA of that island as its server reports it: A WELD
 * of any two members, of one wreck or of two (`remove` 'removed', then `replace` with the bytes of `weldDebris` on copies -
 * the two operations the island's own weld executes); A BREAK (a `split` of one joint, its ids read off `separateVessel` on a
 * copy of the vessel); A PART DESTROYED (`destroy` of one part, which states no ids: the replica names the pieces alone); A
 * DESTRUCTION (`destroy` of every part); A MOVE BY VALUE between the islands, into the store and out of it (`remove` 'left',
 * the bytes, `add`); A RESTORE (the island from its own bytes, the replica made anew from the server's).
 * HELD AFTER EVERY OPERATION: (1) every vessel a division brought into being bears an id no vessel of the flight ever bore -
 * alive, destroyed, welded away, in the other island, in the store - and each of its craft an id no craft ever bore; (2) no
 * two vessels of the islands and the store share a vessel id or a craft id; (3) each replica's members are its server's, id
 * for id and craft for craft, and its hash the server's; (4) every eighth operation, the island decoded from its bytes makes
 * that operation to the same members, vessel for vessel; (5) no guard (`Island.idGuard` 0); (6) the identity a vessel states costs at most a
 * counted constant a part it holds (its strings once); at the end, every piece destroyed, both islands' bytes are an empty
 * island's at that tick.
 * THE BOUND, COUNTED: SEEDS flights of OPS operations; every loop over a list. (RED BEFORE: the same flights on 45b43990, the
 * commit before the step, reissue a vessel id - hand-off 27.)
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { hashLibrary } from '@/core/defs/hash';
import { Prng } from '@/core/math/hash';
import { createIsland, decodeIsland, type Island, type IslandDeps, type IslandOp } from '@/sim/island';
import { cloneVessel, computeMassProps, encodeVessel, hashBytes, separateVessel, type StepContext, type Vessel } from '@/sim/vessel';
import { weldDebris } from '@/sim/vessel/weld';
import { blob, loadLibrary, setup, TICK0, type Setup } from '../sim-island/helpers';
import { debrisOf, shedPieces, wreckRules } from './wreckScenes';

const SEEDS = 40;
const OPS = 400;
const WRECKS = 4;
/** (6): the bytes of what a vessel states of its identity, at most this a part it holds besides the strings it names once. */
const IDENT_BYTES_A_PART = 12;

let s: Setup;
let pieces: Vessel[];
beforeAll(async () => {
  s = setup(await loadLibrary());
  pieces = shedPieces(s);
});

const ctx = (): StepContext => ({ ut: 0, env: null, instant: false, events: [], spawned: [] });

/** What a vessel states of its identity, in bytes (the blob with and without it), and the strings it names. */
function identCost(v: Vessel, defsHash: string): { bytes: number; strings: number } {
  const bare = cloneVessel(v);
  let strings = 0;
  for (const p of bare.parts) {
    if (p.originCraft !== undefined) strings += p.originCraft.length + (p.originName ?? '').length;
    delete p.originCraft;
    delete p.originName;
    delete p.rooted;
  }
  for (const c of bare.crafts) {
    if (c.solo !== undefined) strings += c.solo.length;
    delete c.solo;
  }
  return { bytes: encodeVessel(v, { defsHash }).length - encodeVessel(bare, { defsHash }).length, strings };
}

interface Flight {
  ops: Record<string, number>;
  findings: string[];
  firstAt: number;
  longestCraftId: string;
}

function fly(seed: number): Flight {
  const deps: IslandDeps = { ...s.deps, rules: wreckRules({}, { islandVesselBudget: 10_000 }) };
  const defsHash = hashLibrary(s.defs);
  const rng = new Prng(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.min(list.length - 1, Math.floor(rng.next() * list.length))]!;
  const servers: Island[] = [createIsland(deps, { id: 'i-A', tick: TICK0, bodyId: 'earth' }), createIsland(deps, { id: 'i-B', tick: TICK0, bodyId: 'earth' })];
  const replicaOf = (i: Island): Island => decodeIsland(deps, i.encode(), { mode: 'predict' });
  const replicas = servers.map(replicaOf);
  const store: { id: string; crafts: string[]; bytes: Uint8Array }[] = [];
  const everVessel = new Map<string, string>();
  const everCraft = new Map<string, string>();
  const out: Flight = { ops: {}, findings: [], firstAt: -1, longestCraftId: '' };
  const find = (op: number, what: string): void => {
    if (out.firstAt < 0) out.firstAt = op;
    if (out.findings.length < 6) out.findings.push(`op ${op}: ${what}`);
  };
  const kinds = [pieces[0]!, pieces.find((p) => p.parts.length === 2)!, pieces.find((p) => p.parts.length === 3)!];
  let k = 0;
  for (let w = 0; w < WRECKS; w++) {
    for (const piece of kinds) {
      const v = debrisOf(piece, `w${w}`, { x: 200 * (k % 7), y: 200 * Math.floor(k / 7), z: 0 });
      k++;
      // (Drained: a part destroyed with propellant aboard explodes, and the joints its blast breaks are the server's next
      // operations, which this fuzz does not carry to the replica - ids are what it is about, not blasts.)
      for (const p of v.parts) p.resources = p.resources.map(() => 0);
      computeMassProps(v);
      everVessel.set(v.id, v.crafts[0]!.craftId);
      everCraft.set(v.crafts[0]!.craftId, v.id);
      const at = Math.floor(rng.next() * 2);
      servers[at]!.add(cloneVessel(v));
      replicas[at]!.add(v);
    }
  }
  /** (1) A vessel a division brought into being: an id never borne, craft ids never borne. */
  const born = (op: number, v: Vessel, how: string): void => {
    const crafts = v.crafts.map((c) => c.craftId).join('+');
    const had = everVessel.get(v.id);
    if (had !== undefined) find(op, `VESSEL ID "${v.id}" ISSUED AGAIN (${how}): first for craft ${had}, now for ${crafts}`);
    else everVessel.set(v.id, crafts);
    for (const c of v.crafts) {
      if (c.craftId.length > out.longestCraftId.length) out.longestCraftId = c.craftId;
      const first = everCraft.get(c.craftId);
      if (first !== undefined) find(op, `CRAFT ID "${c.craftId}" ISSUED AGAIN (${how}): first in vessel ${first}, now in ${v.id}`);
      else everCraft.set(c.craftId, v.id);
    }
    const cost = identCost(v, defsHash);
    if (cost.bytes > IDENT_BYTES_A_PART * v.parts.length + cost.strings) find(op, `"${v.id}" states ${cost.bytes} B of identity for ${v.parts.length} parts and ${cost.strings} characters`);
  };
  /** An operation on server `at` and its replica, as reported; the members it brought into being. */
  const apply = (at: number, op: number, body: (i: Island) => IslandOp, vesselId: string, how: string): void => {
    const server = servers[at]!;
    const before = new Set(server.members.map((m) => m.vessel.id));
    const check = op % 8 === 0 ? decodeIsland(deps, server.encode()) : null;
    const checksum = server.applyOp(body(server));
    try {
      replicas[at]!.applyReported({ tick: server.tick, vesselId, body: body(replicas[at]!), checksum });
    } catch (e) {
      find(op, `the replica of island ${at} did not take the ${how} of "${vesselId}": ${e instanceof Error ? e.message : String(e)}`);
      replicas[at] = replicaOf(server);
    }
    if (check !== null) {
      check.applyOp(body(check));
      // (Its members, vessel for vessel: the island's own items need not be the same - two vessels born in one tick are a
      // nascent pair, and which were born earlier in the tick is no state; the fuzz makes every operation in one tick.)
      const a = server.members.map((m) => `${m.vessel.id}:${hashBytes(encodeVessel(m.vessel, { defsHash }))}`).join(' ');
      const b = check.members.map((m) => `${m.vessel.id}:${hashBytes(encodeVessel(m.vessel, { defsHash }))}`).join(' ');
      if (a !== b) find(op, `the island decoded from its bytes made the ${how} to other members`);
    }
    // (A vessel that enters by value is no birth: only a division brings one into being.)
    if (how === 'break' || how === 'part destroyed' || how === 'destruction') for (const m of server.members) if (!before.has(m.vessel.id)) born(op, m.vessel, how);
    out.ops[how] = (out.ops[how] ?? 0) + 1;
  };
  for (let op = 0; op < OPS; op++) {
    const x = rng.next();
    const at = Math.floor(rng.next() * 2);
    const server = servers[at]!;
    const members = server.members.map((m) => m.vessel);
    if (x < 0.35) {
      if (members.length < 2) continue;
      const stays = pick(members);
      const ends = pick(members.filter((m) => m !== stays));
      const welded = cloneVessel(stays);
      const absorbed = cloneVessel(ends);
      absorbed.r = { x: welded.r.x + 6, y: welded.r.y, z: welded.r.z };
      absorbed.v = { ...welded.v };
      weldDebris(welded, absorbed);
      const bytes = encodeVessel(welded, { defsHash });
      const endsId = ends.id;
      const staysId = stays.id;
      apply(at, op, (i) => ({ op: 'remove', slot: i.member(endsId)!.slot, reason: 'removed' }), endsId, 'weld');
      apply(at, op, (i) => ({ op: 'replace', slot: i.member(staysId)!.slot, vessel: blob(bytes) }), staysId, 'weld');
    } else if (x < 0.65) {
      const whole = members.filter((m) => m.parts.some((p) => p.parent >= 0));
      if (whole.length === 0) continue;
      const v = pick(whole);
      const joints: number[] = [];
      v.parts.forEach((p, i) => {
        if (p.parent >= 0) joints.push(i);
      });
      const cut = pick(joints);
      const ids = separateVessel(cloneVessel(v), [cut], [], ctx()).map((p) => p.id);
      const id = v.id;
      apply(at, op, (i) => ({ op: 'split', slot: i.member(id)!.slot, cutJoints: [cut], newVesselIds: ids }), id, 'break');
    } else if (x < 0.72) {
      if (members.length === 0) continue;
      const v = pick(members);
      const id = v.id;
      const part = Math.floor(rng.next() * v.parts.length);
      apply(at, op, (i) => ({ op: 'destroy', slot: i.member(id)!.slot, parts: [part], cause: 'impact' }), id, 'part destroyed');
    } else if (x < 0.78) {
      if (members.length === 0) continue;
      const v = pick(members);
      const id = v.id;
      const all = v.parts.map((_, i) => i);
      apply(at, op, (i) => ({ op: 'destroy', slot: i.member(id)!.slot, parts: all, cause: 'explosion' }), id, 'destruction');
    } else if (x < 0.94) {
      const y = rng.next();
      if (y < 0.8) {
        if (members.length === 0) continue;
        const v = pick(members);
        const id = v.id;
        // (By value: the vessel's own bytes - no step is flown, so where it stands does not matter.)
        const bytes = encodeVessel(v, { defsHash });
        apply(at, op, (i) => ({ op: 'remove', slot: i.member(id)!.slot, reason: 'left' }), id, 'move');
        if (y < 0.5) {
          const there = 1 - at;
          if (servers[there]!.member(id)) find(op, `a move by value of "${id}" meets a member of that id`);
          else apply(there, op, () => ({ op: 'add', vesselId: id, vessel: blob(bytes) }), id, 'move');
        } else store.push({ id, crafts: v.crafts.map((c) => c.craftId), bytes });
      } else {
        if (store.length === 0) continue;
        const e = store.splice(Math.floor(rng.next() * store.length), 1)[0]!;
        if (server.member(e.id)) find(op, `a vessel out of the store, "${e.id}", meets a member of that id`);
        else apply(at, op, () => ({ op: 'add', vesselId: e.id, vessel: blob(e.bytes) }), e.id, 'move');
      }
    } else {
      servers[at] = decodeIsland(deps, server.encode());
      replicas[at] = replicaOf(servers[at]!);
      out.ops['restore'] = (out.ops['restore'] ?? 0) + 1;
    }
    // (2) and (3), (5) after every operation.
    const ids = [...servers.flatMap((i) => i.members.map((m) => m.vessel.id)), ...store.map((e) => e.id)];
    const crafts = [...servers.flatMap((i) => i.members.flatMap((m) => m.vessel.crafts.map((c) => c.craftId))), ...store.flatMap((e) => e.crafts)];
    if (new Set(ids).size !== ids.length) find(op, `two vessels share an id: ${ids.join(' ')}`);
    if (new Set(crafts).size !== crafts.length) find(op, `two craft share an id: ${crafts.join(' ')}`);
    for (let i = 0; i < 2; i++) {
      const a = servers[i]!.members.map((m) => `${m.vessel.id}:${m.vessel.crafts.map((c) => c.craftId).join('+')}`).join(' ');
      const b = replicas[i]!.members.map((m) => `${m.vessel.id}:${m.vessel.crafts.map((c) => c.craftId).join('+')}`).join(' ');
      if (a !== b) find(op, `the replica of island ${i} holds ${b} where its server holds ${a}`);
      else if (replicas[i]!.hash() !== servers[i]!.hash()) find(op, `the replica of island ${i} is not its server to the hash`);
      // (`|| 0`: the same flights are flown on the build before the step, which has no guard - hand-off 27.)
      if ((servers[i]!.idGuard || 0) + (replicas[i]!.idGuard || 0) !== 0) find(op, `the guard named a vessel anew in island ${i}`);
    }
  }
  // (6) THE END: every piece destroyed and the store emptied - both islands' bytes are an empty island's at their tick.
  for (let i = 0; i < 2; i++) {
    const server = servers[i]!;
    for (const id of server.members.map((m) => m.vessel.id)) apply(i, OPS, (x) => ({ op: 'remove', slot: x.member(id)!.slot, reason: 'destroyed' }), id, 'end');
    const empty = createIsland(deps, { id: server.id, tick: server.tick, bodyId: 'earth' });
    if (!sameBytes(server.encode({ names: false }), empty.encode({ names: false }))) find(OPS, `island ${i} with every piece gone is not an empty island's bytes`);
  }
  return out;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

describe('THE FUZZ OF THE DESIGN (contact-docking-14, section 6): every vessel id and every craft id ever issued anywhere distinct; a replica names every piece as its server does', () => {
  it(`${SEEDS} seeded flights of ${OPS} operations, ${WRECKS} wrecks of one vehicle in two islands and a store`, () => {
    const total: Record<string, number> = {};
    const bad: string[] = [];
    let longest = '';
    for (let seed = 1; seed <= SEEDS; seed++) {
      const f = fly(seed * 7919);
      for (const [key, n] of Object.entries(f.ops)) total[key] = (total[key] ?? 0) + n;
      if (f.longestCraftId.length > longest.length) longest = f.longestCraftId;
      if (f.findings.length > 0) bad.push(`seed ${seed * 7919} (first at operation ${f.firstAt}): ${f.findings.join(' | ')}`);
    }
    console.log(`THE FUZZ: ${SEEDS} flights x ${OPS} operations: ${JSON.stringify(total)}; FLIGHTS WITH A FINDING: ${bad.length}; the longest craft id made: ${longest} (${longest.split('.').length} segments)\n  ${bad.slice(0, 5).join('\n  ')}`);
    expect(bad).toEqual([]);
    // THE CRAFT ID'S BOUND (S4): at most one segment for the lineage's top, then one a part launched with it (six parts a wreck here: three pieces of 1, 2 and 3 parts).
    expect(longest.split('.').length).toBeLessThanOrEqual(2 + 6);
  }, 600_000);
});
