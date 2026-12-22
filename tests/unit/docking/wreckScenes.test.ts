/**
 * THE SHARED SCENES HOLD WHAT tests/unit/docking/wreckScenes.ts SAYS OF THEM (the guarantees at the file's top),
 * each flown on an island as a server flies one (`recordOps`, `compactOutcomes`), and the same flight again from the
 * island decoded from its bytes at the start (the scenes are a function of their members: one hash at the end).
 * THE PILE A HOST WELDS is flown twice more: every member entered through `UniverseHost.enter` by value at one tick on
 * the live clock (the piloted craft for its pilot's seat, every other member into the far set and admitted to her
 * island as a copy), as the client's harness and the server's shard enter vessels, on a host of a shared universe.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES, type UniverseRules } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import { createHash } from 'node:crypto';
import { crashToleranceOf } from '@/sim/contact/damage';
import { contactTuning } from '@/sim/contact/tuning';
import { decodeIsland, type AdvanceReport, type AppliedOp, type Island, type MergedFragment } from '@/sim/island';
import { vesselClearance, type Vessel } from '@/sim/vessel';
import { hostRig } from '../../universe/hostRig';
import { loadLibrary, PILOT, setup, type Setup } from '../sim-island/helpers';
import { BREAK_AFTER_TOUCH, BREAK_AFTER_WELD, islandOf, PILE_PAIR_BUDGET, pileAHostWelds, pileAHostWeldsAndBreaks, pileTheWeldRuleTakes, shedPieces, TENS_START_GAP, u5Gap, WELD_EVERY, WELD_PAIRS, wreckOfTens, wreckRules, type BreakScene, type SharedScene, type WeldScene } from './wreckScenes';
import { NARROW_LIMITS } from '../net/helpers/narrow';

let s: Setup;
let pieces: Vessel[];
beforeAll(async () => {
  s = setup(await loadLibrary());
  pieces = shedPieces(s);
});

interface Flown {
  island: Island;
  outcomes: { tick: number; id: string; bytes: number }[];
  welds: MergedFragment[];
  /** The step (from the start) of each weld, in order. */
  weldTicks: number[];
  /** Every collision event, as `<vessel> <other>`. */
  collisions: string[];
  events: Map<string, number>;
  joined: string[];
  left: string[];
}

function fly(scene: SharedScene, decodeFirst = false): Flown {
  let island = islandOf(s.deps, scene);
  if (decodeFirst) island = decodeIsland({ ...s.deps, rules: scene.rules }, island.encode());
  island.recordOps = true;
  island.compactOutcomes = true;
  const out: Flown = { island, outcomes: [], welds: [], weldTicks: [], collisions: [], events: new Map(), joined: [], left: [] };
  for (let k = 0; k < scene.ticks; k++) {
    const r = island.step();
    for (const e of r.events) {
      out.events.set(e.type, (out.events.get(e.type) ?? 0) + 1);
      if (e.type === 'collision') out.collisions.push(`${e.vesselId} ${e.otherVesselId}`);
    }
    for (const w of r.merged ?? []) {
      out.welds.push(w);
      out.weldTicks.push(k);
    }
    for (const a of r.arrivals) out.joined.push(a.vesselId);
    for (const d of r.departures) out.left.push(d.vesselId);
    for (const o of r.ops) if (o.body.op === 'outcome') out.outcomes.push({ tick: k, id: o.vesselId, bytes: o.body.member.length });
  }
  return out;
}

/** The outcome bytes of each second of a flight (by its ticks from the start). */
function bytesPerSecond(outcomes: readonly { tick: number; bytes: number }[]): number[] {
  const out: number[] = [];
  for (const o of outcomes) out[Math.floor(o.tick / 120)] = (out[Math.floor(o.tick / 120)] ?? 0) + o.bytes;
  return Array.from(out, (x) => x ?? 0);
}

/** THE START OF THE PILE A HOST WELDS (guarantee 1), held of the scene as it is made. */
function holdsItsStart(scene: WeldScene): void {
  // EVERY NUMBER IS THE RULES': the start gap, the closing speed, the pair budget, the welds.
  expect(scene.startGap).toBe(scene.rules.claim.materialiseClearance + 1);
  expect(scene.closing).toBe(scene.rules.contact.restitutionMinSpeed / 2);
  expect(contactTuning(scene.rules).contactPairBudget).toBe(PILE_PAIR_BUDGET);
  expect(scene.welds).toBe(WELD_PAIRS - PILE_PAIR_BUDGET);
  expect(scene.welds).toBeGreaterThanOrEqual(1);
  expect(scene.members.filter((m) => m.pilot === PILOT).map((m) => m.vessel.id)).toEqual(['alpha']);
  // APART: every two members at least the start gap apart as U5 measures it (the first pair exactly).
  const vs = scene.members.map((m) => m.vessel);
  let least = Infinity;
  for (let i = 0; i < vs.length; i++) for (let j = i + 1; j < vs.length; j++) least = Math.min(least, u5Gap(vs[i]!, vs[j]!));
  expect(least).toBeGreaterThanOrEqual(scene.startGap - 1e-6);
  // ON CLOSING PATHS, SLOWER THAN EVERY CRASH TOLERANCE: the covers of a pair close at `closing`, the k-th pair meets at
  // its gap over that speed, `WELD_EVERY` after the one before.
  for (let k = 0; k < WELD_PAIRS; k++) {
    const a = scene.members.find((m) => m.vessel.id.includes(`weld-a${k}`))!.vessel;
    const b = scene.members.find((m) => m.vessel.id.includes(`weld-b${k}`))!.vessel;
    expect(a.v.z - b.v.z).toBeCloseTo(scene.closing, 12);
    expect(vesselClearance(a, b) / scene.closing).toBeCloseTo(scene.meets[k]!, 4);
    if (k > 0) expect(scene.meets[k]! - scene.meets[k - 1]!).toBeCloseTo(WELD_EVERY, 9);
    for (const p of [...a.parts, ...b.parts]) expect(crashToleranceOf(p, scene.rules), p.instanceId).toBeGreaterThan(scene.closing);
  }
  expect(scene.closing).toBeLessThan(scene.rules.contact.restitutionMinSpeed);
  expect(scene.ticks).toBe(Math.ceil((scene.meets[WELD_PAIRS - 1]! + WELD_EVERY) * 120));
}

/** THE START OF THE PILE A HOST WELDS AND THEN BREAKS (its guarantees 1 to 4 as far as the start states them). */
function holdsItsBreakStart(scene: BreakScene): void {
  expect(scene.startGap).toBe(scene.rules.claim.materialiseClearance + 1);
  expect(scene.closing).toBe(scene.rules.contact.restitutionMinSpeed / 2);
  expect(contactTuning(scene.rules).contactPairBudget).toBe(PILE_PAIR_BUDGET);
  expect(scene.members.filter((m) => m.pilot === PILOT).map((m) => m.vessel.id)).toEqual(['alpha']);
  const vs = scene.members.map((m) => m.vessel);
  let least = Infinity;
  for (let i = 0; i < vs.length; i++) for (let j = i + 1; j < vs.length; j++) least = Math.min(least, u5Gap(vs[i]!, vs[j]!));
  expect(least).toBeGreaterThanOrEqual(scene.startGap - 1e-6);
  const v = (id: string): Vessel => vs.find((x) => x.id === id)!;
  // The two slow pairs close at `closing` (the lower one up, the upper one down), under every crash tolerance of their parts.
  for (const [lo, hi] of [
    [scene.tower, scene.panel],
    [scene.trigger[0], scene.trigger[1]],
  ] as const) {
    expect(v(lo).v.z - v(hi).v.z).toBeCloseTo(scene.closing, 12);
    for (const p of [...v(lo).parts, ...v(hi).parts]) expect(crashToleranceOf(p, scene.rules), p.instanceId).toBeGreaterThan(scene.closing);
  }
  expect(scene.closing).toBeLessThan(scene.rules.contact.restitutionMinSpeed);
  // The trigger's towers are each heavier than the panel; the striker comes at `strike`.
  for (const id of scene.trigger) expect(v(id).mp.mass).toBeGreaterThan(v(scene.panel).mp.mass);
  expect(v(scene.striker).v.z).toBe(scene.strike);
  expect(scene.meets[1] - scene.meets[0]).toBeCloseTo(BREAK_AFTER_TOUCH, 6);
  expect(Math.abs(scene.strikeAt - scene.meets[1] - BREAK_AFTER_WELD)).toBeLessThanOrEqual(1 / 120);
  expect(scene.ticks).toBe(Math.ceil((scene.strikeAt + 1) * 120));
}

/** What a flight of the pile a host welds and breaks holds of it, on a bare island. */
interface BreakFlown {
  island: Island;
  /** The first tick (from the start) at whose end the tower and the panel are within the pass's reach: the scene's first touch. */
  firstTouch: number;
  firstOutcome: number;
  welds: { tick: number; vesselId: string; intoVesselId: string; rule: string }[];
  /** `split` and `destroy` operations of the welded body (the tower), and the members born, each with its tick. */
  breaks: { tick: number; op: string }[];
  born: { tick: number; vesselId: string; from: string }[];
  collisions: string[];
}

function flyBreak(scene: BreakScene, decodeFirst = false): BreakFlown {
  let island = islandOf(s.deps, scene);
  if (decodeFirst) island = decodeIsland({ ...s.deps, rules: scene.rules }, island.encode());
  island.recordOps = true;
  island.compactOutcomes = true;
  const reach = contactTuning(scene.rules).speculativeMargin;
  const out: BreakFlown = { island, firstTouch: -1, firstOutcome: -1, welds: [], breaks: [], born: [], collisions: [] };
  for (let k = 0; k < scene.ticks; k++) {
    const r = island.step();
    for (const e of r.events) if (e.type === 'collision') out.collisions.push(`${e.vesselId} ${e.otherVesselId}`);
    for (const w of r.merged ?? []) out.welds.push({ tick: k, vesselId: w.vesselId, intoVesselId: w.intoVesselId, rule: w.rule });
    for (const a of r.arrivals) out.born.push({ tick: k, vesselId: a.vesselId, from: a.fromVesselId });
    for (const o of r.ops) {
      if (o.body.op === 'outcome' && out.firstOutcome < 0) out.firstOutcome = k;
      if ((o.body.op === 'split' || o.body.op === 'destroy') && o.vesselId === scene.tower) out.breaks.push({ tick: k, op: o.body.op });
    }
    if (out.firstTouch < 0) {
      const a = island.member(scene.tower)?.vessel;
      const b = island.member(scene.panel)?.vessel;
      if (a && b && vesselClearance(a, b) < reach) out.firstTouch = k;
    }
  }
  return out;
}

/** What a flight of the pile a host welds through a host holds of it. */
interface HostFlown {
  welds: { tick: number; vesselId: string; intoVesselId: string; rule: string }[];
  /** Every operation of the island, as `<tick> <vessel> <op>`, in its order: one digest of a flight. */
  digest: string;
  outcomes: { tick: number; bytes: number }[];
  replaces: number;
  removes: number;
  /** The members the host committed on a touch, in order, each with its tick from the entry. */
  committed: { vesselId: string; tick: number }[];
  /** U5 pairs that stood at the end of any slice of a tenth of a second, among the scene's members. */
  clearing: string[];
  /** Collision events that name the piloted craft; slices at whose end it was in contact. */
  alphaTouched: string[];
  alphaAtEnd: boolean;
  destructive: number;
  members: number;
  hash: string;
  /** Every `split` and `destroy` of the island and every member born, each with its tick from the entry; the first outcome's tick. */
  structural: { tick: number; vesselId: string; op: string }[];
  born: { tick: number; vesselId: string; from: string }[];
  firstOutcome: number;
}

/**
 * THE PILE A HOST WELDS ENTERED THROUGH A HOST BY VALUE, as the client's harness (tests/net/client/harness) and the
 * server's shard enter vessels: the piloted craft `{ seated: true }` for its pilot's seat, every other member into the far
 * set of the live clock, all at one tick; the pilot seated (her island admits the covers as copies, the directory grants
 * them); the island with `recordOps` and `compactOutcomes`. `shared`: on a host of a shared universe, as the server's shard
 * (the canonical cut, the rules' work bound); else as the client's harness holds its host (not shared, the canonical cut set
 * on the island). Flown the scene's `ticks` from the tick they entered at.
 */
async function flyHosted<S extends SharedScene>(shared: boolean, make: (s: Setup, pieces: readonly Vessel[], rules: UniverseRules) => S, holds: (scene: S) => void): Promise<{ scene: S; f: HostFlown }> {
  // (The scene's rules, the default document with the pair budget stated: the directory and every island read the same.)
  const rg = await hostRig(wreckRules({ contactPairBudget: PILE_PAIR_BUDGET }), { recordOps: true, padDuties: false, shared });
  const hs = setup(rg.defs);
  const scene = make(hs, shedPieces(hs), rg.u.rules);
  // (Held of the scene as it is made: the host takes its vessels and flies them.)
  holds(scene);
  const own = scene.members.find((m) => m.pilot === PILOT)!.vessel;
  const ids = new Set(scene.members.map((m) => m.vessel.id));
  rg.u.account('ann');
  for (const c of own.crafts) c.ownerId = 'ann';
  const entered = rg.u.liveTick();
  for (const m of scene.members) rg.host.enter(m.vessel, rg.earth, entered, rg.u.live.id, { seated: m.vessel === own });
  rg.host.settle();
  const ops: AppliedOp[] = [];
  const welds: HostFlown['welds'] = [];
  const born: HostFlown['born'] = [];
  const alphaTouched: string[] = [];
  let destructive = 0;
  rg.host.taps.push({
    ops: (_islandId, list) => void ops.push(...list),
    advanced: (_islandId, report: AdvanceReport) => {
      // (A weld's tick: the tick of its `remove`, the operation that names the welded vessel.)
      for (const w of report.merged ?? []) {
        const removed = report.ops.find((o) => o.body.op === 'remove' && o.vesselId === w.vesselId);
        welds.push({ tick: (removed ? removed.tick : NaN) - entered, vesselId: w.vesselId, intoVesselId: w.intoVesselId, rule: w.rule });
      }
      // (A member born: the tick of the `split` that made it.)
      for (const a of report.arrivals) {
        if (a.vesselId === a.fromVesselId) continue;
        const split = report.ops.find((o) => o.body.op === 'split' && o.vesselId === a.fromVesselId);
        born.push({ tick: (split ? split.tick : NaN) - entered, vesselId: a.vesselId, from: a.fromVesselId });
      }
    },
    events: (_source, list: readonly SimEvent[]) => {
      for (const e of list) {
        if (e.type === 'collision' && (e.vesselId === own.id || e.otherVesselId === own.id)) alphaTouched.push(`${e.vesselId} ${e.otherVesselId}`);
        if (e.type === 'partDestroyed' || e.type === 'jointBroken' || e.type === 'explosion') destructive++;
      }
    },
  });
  const { islandId, island } = rg.seat('ann', own.id);
  island.compactOutcomes = true;
  if (!shared) island.canonicalCut = true;
  const record = rg.u.islands.get(islandId)!;
  const clearing = new Set<string>();
  await rg.fly(scene.ticks / 120, () => {
    for (const key of record.clearing.keys()) if ([...ids].some((id) => key.includes(id))) clearing.add(key);
    for (const p of island.clearingPairs) clearing.add(`${p.a}|${p.b}`);
    if (island.member(own.id)?.vessel.contact.anyContact) alphaTouched.push(`in contact at ${island.tick - entered}`);
  });
  const committed = (rg.storage.batches.flatMap((b) => b.writes) as { kind: string; vesselId?: string; result?: string; tick?: number }[]).filter((w) => w.kind === 'reservation' && w.result === 'committed').map((w) => ({ vesselId: w.vesselId!, tick: w.tick! - entered }));
  const digest = createHash('sha256');
  for (const o of ops) digest.update(`${o.tick} ${o.vesselId} ${o.body.op};`);
  const f: HostFlown = {
    welds,
    digest: digest.digest('hex').slice(0, 16),
    outcomes: ops.filter((o) => o.body.op === 'outcome').map((o) => ({ tick: o.tick - entered, bytes: o.body.op === 'outcome' ? o.body.member.length : 0 })),
    replaces: ops.filter((o) => o.body.op === 'replace').length,
    removes: ops.filter((o) => o.body.op === 'remove').length,
    committed,
    clearing: [...clearing],
    alphaTouched,
    alphaAtEnd: island.member(own.id) !== null && !ops.some((o) => o.vesselId === own.id && o.body.op === 'destroy'),
    destructive,
    members: island.members.length,
    hash: island.hash(),
    structural: ops.filter((o) => o.body.op === 'split' || o.body.op === 'destroy').map((o) => ({ tick: o.tick - entered, vesselId: o.vesselId, op: o.body.op })),
    born,
    firstOutcome: (ops.find((o) => o.body.op === 'outcome')?.tick ?? NaN) - entered,
  };
  rg.host.dispose();
  return { scene, f };
}

describe('the shared scenes', () => {
  it('A WRECK OF TENS OF OUTCOMES: the pieces start apart and meet a few at a time; more than 50 outcomes and fewer than 200, of at least 20 members and of the piloted craft; no second over half the rules\' downstream rate; nothing destroyed, broken, welded, added or taken away', () => {
    const scene = wreckOfTens(s, pieces);
    // THE START: every two members apart by the stated gap at least.
    const vs = scene.members.map((m) => m.vessel);
    let least = Infinity;
    for (let i = 0; i < vs.length; i++) for (let j = i + 1; j < vs.length; j++) least = Math.min(least, vesselClearance(vs[i]!, vs[j]!));
    expect(least).toBeGreaterThanOrEqual(TENS_START_GAP - 1e-6);
    expect(scene.members.filter((m) => m.pilot === PILOT).map((m) => m.vessel.id)).toEqual(['alpha']);
    const f = fly(scene);
    const perSecond: number[] = [];
    for (const o of f.outcomes) perSecond[Math.floor(o.tick / 120)] = (perSecond[Math.floor(o.tick / 120)] ?? 0) + o.bytes;
    const members = new Set(f.outcomes.map((o) => o.id));
    // A FEW AT A TIME: the members first told in each second.
    const first = new Map<string, number>();
    for (const o of f.outcomes) if (!first.has(o.id)) first.set(o.id, Math.floor(o.tick / 120));
    const told: number[] = [];
    for (const sec of first.values()) told[sec] = (told[sec] ?? 0) + 1;
    const peak = Math.max(...Array.from(perSecond, (x) => x ?? 0));
    console.log(`the wreck of tens of outcomes: ${f.outcomes.length} outcomes (${f.outcomes.reduce((n, o) => n + o.bytes, 0)} B) of ${members.size} members; outcome bytes a second ${Array.from(perSecond, (x) => x ?? 0).join(' ')} (the rules' rate ${NARROW_LIMITS.downstreamBytesPerSecond}); members first told a second ${Array.from(told, (x) => x ?? 0).join(' ')}; events ${[...f.events].map(([k, n]) => `${k} ${n}`).join(', ')}`);
    expect(f.outcomes.length).toBeGreaterThan(50);
    expect(f.outcomes.length).toBeLessThan(200);
    expect(members.size).toBeGreaterThanOrEqual(20);
    expect(members.has('alpha')).toBe(true);
    expect(peak).toBeLessThan(NARROW_LIMITS.downstreamBytesPerSecond / 2);
    // A few at a time: in no second are more than a quarter of the members touched first.
    expect(Math.max(...Array.from(told, (x) => x ?? 0))).toBeLessThanOrEqual(Math.ceil(members.size / 4));
    for (const k of ['partDestroyed', 'jointBroken', 'explosion', 'vesselRemoved']) expect(f.events.get(k) ?? 0, k).toBe(0);
    expect(f.welds).toEqual([]);
    expect([f.joined, f.left]).toEqual([[], []]);
    expect(f.island.members).toHaveLength(scene.members.length);
    // A function of its members: made again and flown from the island decoded at the start, the same island at the end.
    expect(fly(wreckOfTens(s, pieces), true).island.hash()).toBe(f.island.hash());
  });

  it('A PILE THE WELD RULE TAKES: under the stated pair budget it welds (the panel into the tower at the first control tick, its id retired), and the welded panel is broken off again by a collision within the first second, under the id of its generation', () => {
    const scene = pileTheWeldRuleTakes(s, pieces);
    expect(contactTuning(scene.rules).contactPairBudget).toBe(PILE_PAIR_BUDGET);
    const f = fly(scene);
    // (Island codec 8: the island remembers no ids; the ids a weld ended are those of the pieces it took away.)
    const ended = new Set(f.welds.map((w) => w.vesselId));
    const reborn = f.island.members.map((m) => m.vessel.id).filter((id) => [...ended].some((r) => id.startsWith(`${r}~`)));
    console.log(`the pile: welds ${f.welds.map((w) => `${w.vesselId} into ${w.intoVesselId} (${w.rule})`).join('; ')}; born of the welded body ${f.joined.join(', ')}; at the end ${f.island.members.map((m) => m.vessel.id).join(', ')}; events ${[...f.events].map(([k, n]) => `${k} ${n}`).join(', ')}`);
    expect(f.welds.length).toBeGreaterThanOrEqual(1);
    expect(f.welds[0]).toMatchObject({ vesselId: 'pile~fairing#panel0', intoVesselId: 'pile~les', rule: 'contact' });
    expect(f.island.retiredIds()).toEqual([]);
    // RE-BROKEN: the panel leaves the welded body again as a new craft, its part's second piece (`<the ended id>~2`), born
    // within the first second; its craft id hangs on the lineage's top (S4 of contact-docking-14).
    expect(f.island.member('pile~fairing#panel0~2')!.vessel.crafts.map((c) => c.craftId)).toEqual(['pile.pile@fairing#panel0@2']);
    expect(f.joined).toContain('pile~fairing#panel0~2');
    expect(reborn).toContain('pile~fairing#panel0~2');
    expect(f.island.member('pile~fairing#panel0~2')!.bornTick - f.island.member('alpha')!.bornTick).toBeLessThan(120);
    expect(f.events.get('jointBroken') ?? 0).toBeGreaterThan(0);
    expect(fly(pileTheWeldRuleTakes(s, pieces), true).island.hash()).toBe(f.island.hash());
  });

  it('A PILE A HOST WELDS, ON A BARE ISLAND: every two members start the rules\' materialiseClearance and a metre apart as U5 measures it, the covers of each pair close slower than every crash tolerance and half the rules\' restitution speed and come to rest on each other, and the pair budget welds at least WELD_PAIRS less the budget times within the scene\'s ticks; the piloted craft is never touched; no second over half the rules\' downstream rate; nothing broken; one island from its bytes', () => {
    const scene = pileAHostWelds(s, pieces);
    holdsItsStart(scene);
    const f = fly(scene);
    const perSecond = bytesPerSecond(f.outcomes);
    const covers = scene.members.filter((m) => m.pilot === undefined).map((m) => m.vessel.id);
    // COME TO REST ON EACH OTHER: the pairs not welded at the end lie in contact, their speed against each other gone.
    const resting: string[] = [];
    for (let k = 0; k < WELD_PAIRS; k++) {
      const a = f.island.member(covers[2 * k]!)?.vessel;
      const b = f.island.member(covers[2 * k + 1]!)?.vessel;
      if (a && b) resting.push(`pair ${k}: ${(vesselClearance(a, b) * 1000).toFixed(2)} mm apart, ${(Math.abs(a.v.z - b.v.z) * 1000).toFixed(3)} mm/s`);
    }
    console.log(`the pile a host welds, a bare island: start gap ${scene.startGap} m, closing ${scene.closing} m/s, meets ${scene.meets.map((t) => t.toFixed(2)).join(', ')} s, ${scene.ticks} ticks; welds ${f.welds.map((w, i) => `${w.vesselId} into ${w.intoVesselId} (${w.rule}) at ${f.weldTicks[i]}`).join('; ')}; at rest ${resting.join('; ')}; outcome bytes a second ${perSecond.join(' ')} (half the rules' rate ${NARROW_LIMITS.downstreamBytesPerSecond / 2}); events ${[...f.events].map(([k, n]) => `${k} ${n}`).join(', ')}`);
    expect(f.welds.length).toBeGreaterThanOrEqual(scene.welds);
    for (const w of f.welds) {
      expect(w.rule).toBe('contact');
      expect(covers).toContain(w.vesselId);
      expect(covers).toContain(w.intoVesselId);
    }
    // No weld before a second pair touches (one pair is within a budget of one), every weld within the scene's ticks.
    expect(f.weldTicks[0]!).toBeGreaterThan(scene.meets[0]! * 120);
    expect(Math.max(...f.weldTicks)).toBeLessThan(scene.ticks);
    expect(resting.length).toBe(WELD_PAIRS - f.welds.length);
    for (let k = 0; k < WELD_PAIRS; k++) {
      const a = f.island.member(covers[2 * k]!)?.vessel;
      const b = f.island.member(covers[2 * k + 1]!)?.vessel;
      if (!a || !b) continue;
      expect(vesselClearance(a, b)).toBeLessThan(contactTuning(scene.rules).speculativeMargin);
      expect(Math.abs(a.v.z - b.v.z)).toBeLessThan(scene.closing / 100);
    }
    // THE PILOTED CRAFT: never in a collision, there at the end.
    expect(f.collisions.filter((c) => c.split(' ').includes('alpha'))).toEqual([]);
    expect(f.island.member('alpha')).not.toBeNull();
    for (const k of ['partDestroyed', 'jointBroken', 'explosion']) expect(f.events.get(k) ?? 0, k).toBe(0);
    expect(Math.max(...perSecond)).toBeLessThan(NARROW_LIMITS.downstreamBytesPerSecond / 2);
    expect(f.island.members).toHaveLength(scene.members.length - f.welds.length);
    expect(fly(pileAHostWelds(s, pieces), true).island.hash()).toBe(f.island.hash());
  });

  it('A PILE A HOST WELDS, ENTERED THROUGH A HOST BY VALUE (every member at one tick on the live clock, the piloted craft for its pilot\'s seat, the covers admitted to her island as copies; recordOps and compactOutcomes; a host of a shared universe as the server\'s shard, and a host as the client\'s harness holds it): no U5 clearing pair among them; the host commits the covers on their first touch and the pair budget then welds at least WELD_PAIRS less the budget times within the scene\'s ticks, each weld a remove and a replace; the piloted craft never touched and not destroyed; no second over half the rules\' downstream rate; the same flight twice', async () => {
    const holds = (name: string, scene: WeldScene, f: HostFlown): void => {
      const perSecond = bytesPerSecond(f.outcomes);
      console.log(`the pile a host welds, through ${name}: welds ${f.welds.map((w) => `${w.vesselId} into ${w.intoVesselId} (${w.rule}) at ${w.tick}`).join('; ')}; committed on the touch ${f.committed.map((c) => `${c.vesselId} at ${c.tick}`).join(', ')}; ${f.replaces} replace, ${f.removes} remove; outcome bytes a second ${perSecond.join(' ')}; ${f.members} members at the end; ops digest ${f.digest}, hash ${f.hash}`);
      expect(f.clearing, name).toEqual([]);
      expect(f.welds.length, name).toBeGreaterThanOrEqual(scene.welds);
      for (const w of f.welds) {
        expect(w.rule).toBe('contact');
        expect(w.tick).toBeGreaterThan(scene.meets[0]! * 120);
        expect(w.tick).toBeLessThan(scene.ticks);
        // AFTER THE COMMITS THE HOST MADE ON THE FIRST TOUCH: both pieces committed, at the weld's tick or before.
        for (const id of [w.vesselId, w.intoVesselId]) {
          const c = f.committed.find((x) => x.vesselId === id);
          expect(c, `${name}: ${id} committed`).toBeDefined();
          expect(c!.tick).toBeLessThanOrEqual(w.tick);
        }
      }
      expect(f.replaces).toBeGreaterThanOrEqual(f.welds.length);
      expect(f.removes).toBeGreaterThanOrEqual(f.welds.length);
      expect(f.alphaTouched, name).toEqual([]);
      expect(f.alphaAtEnd, name).toBe(true);
      expect(f.destructive, name).toBe(0);
      expect(Math.max(...perSecond), name).toBeLessThan(NARROW_LIMITS.downstreamBytesPerSecond / 2);
    };
    const { scene, f } = await flyHosted(true, pileAHostWelds, holdsItsStart);
    holds('a shared host', scene, f);
    // DETERMINISTIC: the same flight again, every operation of the island in its order and the island at the end.
    const again = await flyHosted(true, pileAHostWelds, holdsItsStart);
    expect([again.f.digest, again.f.hash, again.f.welds]).toEqual([f.digest, f.hash, f.welds]);
    const harness = await flyHosted(false, pileAHostWelds, holdsItsStart);
    holds('a host as the client\'s harness holds it', harness.scene, harness.f);
  }, 600_000);

  it('A PILE A HOST WELDS AND THEN BREAKS, ON A BARE ISLAND (request contact-docking-12): every two members start the rules\' materialiseClearance and a metre apart as U5 measures it; the panel rests on the tower, no outcome before that first touch; MORE THAN 3 s AFTER IT the pair budget welds the panel into the tower (rule \'contact\'); WITHIN A SECOND OF THE WELD the striker cuts the welded body (a split) and the panel is a member again under its next generation; the piloted craft never touched; one island from its bytes', () => {
    const scene = pileAHostWeldsAndBreaks(s, pieces);
    holdsItsBreakStart(scene);
    const f = flyBreak(scene);
    const reborn = `${scene.panel}~2`;
    console.log(`the pile a host welds and breaks, a bare island: meets ${scene.meets.map((t) => t.toFixed(3)).join(', ')} s, strike ${scene.strikeAt.toFixed(3)} s, ${scene.ticks} ticks; first touch ${f.firstTouch}, first outcome ${f.firstOutcome}; welds ${f.welds.map((w) => `${w.vesselId} into ${w.intoVesselId} (${w.rule}) at ${w.tick}`).join('; ')}; the welded body ${f.breaks.map((b) => `${b.op} at ${b.tick}`).join(', ')}; born ${f.born.map((b) => `${b.vesselId} of ${b.from} at ${b.tick}`).join(', ')}; at the end ${f.island.members.map((m) => m.vessel.id).join(', ')}; retired ${f.island.retiredIds().join(', ')}`);
    // THE FIRST TOUCH is the pile's, where the scene says; nothing is told before it.
    expect(Math.abs(f.firstTouch - scene.meets[0] * 120)).toBeLessThan(120);
    expect(f.firstOutcome).toBeGreaterThanOrEqual(f.firstTouch);
    // THE WELD: the panel into the tower by the pair budget, more than 3 s after the first touch.
    expect(f.welds.length).toBeGreaterThanOrEqual(1);
    expect(f.welds[0]).toMatchObject({ vesselId: scene.panel, intoVesselId: scene.tower, rule: 'contact' });
    const weld = f.welds[0]!.tick;
    expect(weld - f.firstTouch).toBeGreaterThan(3 * 120);
    // THE BREAK: within a second of the weld the welded body is cut, and the panel is born again under `<panel>~2`.
    const cut = f.breaks.find((b) => b.tick > weld);
    expect(cut).toMatchObject({ op: 'split' });
    expect(cut!.tick - weld).toBeLessThan(120);
    expect(f.born.find((b) => b.vesselId === reborn)).toMatchObject({ from: scene.tower, tick: cut!.tick });
    expect(f.island.retiredIds()).toEqual([]);
    expect(f.island.member(reborn)).not.toBeNull();
    expect(f.island.member(scene.panel)).toBeNull();
    // THE PILOTED CRAFT: never in a collision, there at the end.
    expect(f.collisions.filter((c) => c.split(' ').includes('alpha'))).toEqual([]);
    expect(f.island.member('alpha')).not.toBeNull();
    expect(flyBreak(pileAHostWeldsAndBreaks(s, pieces), true).island.hash()).toBe(f.island.hash());
  });

  it('A PILE A HOST WELDS AND THEN BREAKS, ENTERED THROUGH A HOST BY VALUE (as the pile a host welds is entered; a host of a shared universe as the server\'s shard, and a host as the client\'s harness holds it): no U5 clearing pair among them; the host commits the pile on its first touch, no outcome before it; MORE THAN 3 s AFTER IT the pair budget welds the panel into the tower, a remove and a replace; WITHIN A SECOND the welded body is split and the panel is born again under its next generation; the piloted craft never touched and not destroyed; the same flight twice', async () => {
    const holds = (name: string, scene: BreakScene, f: HostFlown): void => {
      const touch = Math.min(...f.committed.filter((c) => c.vesselId === scene.tower || c.vesselId === scene.panel).map((c) => c.tick));
      console.log(`the pile a host welds and breaks, through ${name}: committed ${f.committed.map((c) => `${c.vesselId} at ${c.tick}`).join(', ')}; first outcome ${f.firstOutcome}; welds ${f.welds.map((w) => `${w.vesselId} into ${w.intoVesselId} (${w.rule}) at ${w.tick}`).join('; ')}; ${f.structural.map((x) => `${x.op} ${x.vesselId} at ${x.tick}`).join(', ')}; born ${f.born.map((b) => `${b.vesselId} of ${b.from} at ${b.tick}`).join(', ')}; ${f.members} members at the end; ops digest ${f.digest}, hash ${f.hash}`);
      expect(f.clearing, name).toEqual([]);
      expect(Number.isFinite(touch), name).toBe(true);
      expect(f.firstOutcome, name).toBeGreaterThanOrEqual(touch);
      expect(f.welds.length, name).toBeGreaterThanOrEqual(1);
      expect(f.welds[0], name).toMatchObject({ vesselId: scene.panel, intoVesselId: scene.tower, rule: 'contact' });
      const weld = f.welds[0]!.tick;
      expect(weld - touch, name).toBeGreaterThan(3 * 120);
      expect(f.replaces, name).toBeGreaterThanOrEqual(1);
      expect(f.removes, name).toBeGreaterThanOrEqual(1);
      const cut = f.structural.find((x) => x.vesselId === scene.tower && x.tick > weld);
      expect(cut, name).toMatchObject({ op: 'split' });
      expect(cut!.tick - weld, name).toBeLessThan(120);
      expect(f.born.find((b) => b.vesselId === `${scene.panel}~2`), name).toMatchObject({ from: scene.tower, tick: cut!.tick });
      expect(f.alphaTouched, name).toEqual([]);
      expect(f.alphaAtEnd, name).toBe(true);
    };
    const { scene, f } = await flyHosted(true, pileAHostWeldsAndBreaks, holdsItsBreakStart);
    holds('a shared host', scene, f);
    const again = await flyHosted(true, pileAHostWeldsAndBreaks, holdsItsBreakStart);
    expect([again.f.digest, again.f.hash, again.f.welds, again.f.born]).toEqual([f.digest, f.hash, f.welds, f.born]);
    const harness = await flyHosted(false, pileAHostWeldsAndBreaks, holdsItsBreakStart);
    holds('a host as the client\'s harness holds it', harness.scene, harness.f);
  }, 900_000);
});
