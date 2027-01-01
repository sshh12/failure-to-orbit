/**
 * SETTLEMENTS NEAR THE ISLAND. They stand on the body and feel nothing: a craft is held up and stopped by them on the server and
 * on its pilot's page alike, and what a blow does to one is reported, not decided here.
 *
 * Which ones, in which revision and with which joints under way, is told by inputs: an island never looks for one itself. Its
 * bytes hold those numbers and no solids; the documents come from `IslandDeps.settlements`.
 */
import { PHYSICS_DT, type SurfaceDef } from '@/core/contracts/defs';
import type { FrameRef } from '@/core/contracts/frames';
import type { PartKey } from '@/core/contracts/ids';
import type { JointDrive } from '@/core/contracts/settlement';
import { quat, type Quat } from '@/core/math/quat';
import { clamp } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { CONTROL_TICKS } from '../clock';
import type { PairImpacts, Wall } from '../contact/pass';
import { type StepOptions, substepForces, substepIntegrate, type SubstepRun } from '../dynamics/integrator';
import { LEG_OVERSTROKE } from '../modules/legs';
import { aim, type Block, blocksNear, distanceTo, frameOf, heightOver, heldOf, type Instant, mayBeMet, mayTouch, type Shell, type Solid, solidOf, underWay } from '../settlement/fixture';
import type { Fixture } from '../settlement/types';
import { atRest } from '../support/hold';
import { seaOf } from '../support/water';
import { type Ground as Body, groundOf, StepSupport } from '../support/world';
import { structureOf, type StepResult, type Vessel } from '../vessel';
import { collidersOf } from '../vessel/collide/colliders';
import type { PartRuntime } from '../vessel/types';
import type { AdvanceReport, IslandInput } from './api';
import { struckFixed, type Collided } from './breakage';
import type { Deck } from './carriers';
import type { IslandEnv } from './environment';
import type { IslandImpl } from './island';
import type { Rec } from './members';
import { posOf } from './reference';
import { wakeNow } from './rest';
import { nextControlTick } from './schedule';

/** What sleeps this near something that changes looks again at what it stands on, m. */
const WAKE_WITHIN = 5;
/** A sleeper wakes when something that moves comes this near before the next look, and nobody falls asleep nearer to it than the second, m. */
const STIR = 0.25;
const RESTLESS = 0.5;
/** How far beyond what a craft can touch in the step its height over a roof is still said, m and its own radii. */
const SIGHT = 10;
/** What is this near is looked at as if it touched, m. */
const TOUCH = 0.1;
/** Ticks for which the blows of one craft on one module are one. */
const STRIKE_TICKS = 12;
/** Of a crash tolerance: below this share of it a blow leaves nothing. */
export const SCRATCH = 0.3;
/** What is this steep and no steeper is a floor to a landing gear: cosine to the vertical. */
export const FLOOR_LEAN = Math.cos((50 * Math.PI) / 180);
/** How far round the pad's way a leg may be met by the floor its pad stands on, m. */
const FOOT_ROOM = 0.1;

// ------------------------------------------------------------------------------------------------- what is near

const bodyOf = (island: IslandImpl, id: string, revision: number): Fixture['body'] => island.deps.settlements?.(id, revision) ?? null;

const byId = (a: Fixture, b: Fixture): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The list is never written into: a saved state holds it as it was. */
const put = (island: IslandImpl, f: Fixture): void => {
  island.fixtures = [...island.fixtures.filter((x) => x.id !== f.id), f].sort(byId);
};

const solidIn = (f: Fixture): Solid | null => (f.body === null ? null : solidOf(f.id, f.body, f.drives));

/** The `fixture` input: null or why it is refused. */
export function takeFixture(island: IslandImpl, { id, revision }: Extract<IslandInput, { kind: 'fixture' }>): string | null {
  const had = island.fixtures.find((f) => f.id === id);
  if (revision === null) {
    if (had === undefined) return 'No such settlement is near';
    island.fixtures = island.fixtures.filter((f) => f !== had);
    wakeBeside(island, solidIn(had)?.blocks ?? []);
    return null;
  }
  const body = bodyOf(island, id, revision);
  const next: Fixture = { id, revision, seq: had?.seq ?? 0, drives: had?.drives ?? [], body: body ?? had?.body ?? null, made: body !== null ? revision : (had?.made ?? -1) };
  put(island, next);
  if (body !== null) wakeChanged(island, had, next);
  return null;
}

/** The `fixtureState` input. Of what can be used or read only the joints are in anybody's way. */
export function setFixtureState(island: IslandImpl, { id, stateSeq: seq, patch }: Extract<IslandInput, { kind: 'fixtureState' }>): string | null {
  const had = island.fixtures.find((f) => f.id === id);
  if (had === undefined) return 'No such settlement is near';
  if (seq <= had.seq) return 'Older than what is known of the settlement';
  const drives = patch.drives ?? had.drives;
  if (drives.some((d) => !('tick' in d.at))) return "A joint is told to an island in the island's own ticks";
  const next: Fixture = { ...had, seq, drives };
  put(island, next);
  const solid = solidIn(next);
  if (solid === null || patch.drives === undefined) return null;
  const said = (list: readonly JointDrive[], craft: string): string => JSON.stringify(list.filter((d) => d.key.craft === craft));
  wakeBeside(island, solid.blocks.filter((b) => said(drives, b.module.craft) !== said(had.drives, b.module.craft)));
  return null;
}

/** Bodies that were not there when their revision was named are asked for again. False: one of them has never been there. */
function bodiesIn(island: IslandImpl): boolean {
  let all = true;
  for (const f of island.fixtures) {
    if (f.made === f.revision) continue;
    const body = bodyOf(island, f.id, f.revision);
    if (body === null) {
      if (f.body === null) all = false;
      continue;
    }
    const next = { ...f, body, made: f.revision };
    put(island, next);
    wakeChanged(island, f, next);
  }
  return all;
}

/**
 * The island may move: what stands near it is there. ONLY ITS FIRST STEP WAITS: a craft put down on a roof must not begin by
 * falling through it. A change that is late leaves what stood before, and the server's next word puts right what came of it.
 */
export function fixturesReady(island: IslandImpl): boolean {
  return island.fixtures.length === 0 || bodiesIn(island) || island.counters.steps > 0;
}

/** At control ticks and landings: what has come in since, and who sleeps where something that moves will be before the next look. */
export function fixturesNear(island: IslandImpl): void {
  if (island.fixtures.length === 0) return;
  bodiesIn(island);
  if (island.mode !== 'authoritative') return;
  const [from, to] = [island.tick, island.tick + CONTROL_TICKS];
  besideRuns(island, from, to, (rec, block, at, q) => {
    if (rec.vessel.hold?.kind === 'asleep' && mayBeMet(block, collidersOf(rec.vessel), at, quat.mul(quat.conj(q), rec.vessel.q), from, to, STIR)) wakeNow(island, rec);
  });
}

/**
 * The tick an island on rails must land at to look again (`fixturesNear`), and for whom: somebody sleeps where a joint goes that is
 * under way or will be. Null: nobody does.
 */
export function nextStir(island: IslandImpl): { tick: number; vesselId: string } | null {
  let next: { tick: number; vesselId: string } | null = null;
  besideRuns(island, island.tick, Infinity, (rec, block) => {
    for (const run of block.runs) {
      if (run.to <= island.tick) continue;
      const tick = Math.max(Math.ceil(run.from), nextControlTick(island.tick));
      if (next === null || tick < next.tick) next = { tick, vesselId: rec.vessel.id };
    }
  });
  return next;
}

/** Each sleeper within the reach of a module some joint of which is under way between two ticks; `at` is where it is in the axes of the body, `q` the body's attitude. */
function besideRuns(island: IslandImpl, from: number, to: number, each: (rec: Rec, block: Block, at: Vec3, q: Quat) => void): void {
  for (const f of island.fixtures) {
    if (f.drives.length === 0) continue;
    const blocks = solidIn(f)?.blocks.filter((b) => underWay(b, from, to)) ?? [];
    if (blocks.length === 0) continue;
    const q = island.frames.orientAt(island.bodyId, island.ut);
    for (const rec of island.active) {
      if (rec.vessel.hold?.kind !== 'asleep') continue;
      const at = quat.rotateInv(q, posOf(island, rec, island.ut));
      const reach = radiusOf(rec.vessel) + STIR;
      for (const b of blocks) if (distanceTo(b, at) <= reach) each(rec, b, at, q);
    }
  }
}

/** Wake who sleeps beside a module that came, went, was moved or is made otherwise. */
function wakeChanged(island: IslandImpl, had: Fixture | undefined, next: Fixture): void {
  const was = had === undefined ? null : solidIn(had);
  const is = solidIn(next);
  if (was === is) return;
  const same = ({ module: a }: Block, { module: b }: Block): boolean =>
    a.key === b.key && a.sets.length === b.sets.length && v3.dist(a.p, b.p) === 0 && a.q.x === b.q.x && a.q.y === b.q.y && a.q.z === b.q.z && a.q.w === b.q.w;
  const less = (a: readonly Block[], b: readonly Block[]): Block[] => {
    const there = new Map(b.map((x) => [x.module.craft, x]));
    return a.filter((x) => {
      const y = there.get(x.module.craft);
      return y === undefined || !same(x, y);
    });
  };
  const a = was?.blocks ?? [];
  const b = is?.blocks ?? [];
  wakeBeside(island, [...less(a, b), ...less(b, a)]);
}

/** The server's alone, as every wake: a replica is told of it at its tick. */
function wakeBeside(island: IslandImpl, blocks: readonly Block[]): void {
  if (blocks.length === 0 || island.mode !== 'authoritative') return;
  const q = island.frames.orientAt(island.bodyId, island.ut);
  for (const rec of island.active) {
    if (!atRest(rec.vessel.hold)) continue;
    const at = quat.rotateInv(q, posOf(island, rec, island.ut));
    const reach = radiusOf(rec.vessel) + WAKE_WITHIN;
    if (blocks.some((b) => distanceTo(b, at) <= reach)) wakeNow(island, rec);
  }
}

// ---------------------------------------------------------------------------------------------------- in a step

/** What stands near an island in the tick under way. */
export interface Ground {
  fixtures: readonly Fixture[];
  bodyId: string;
  now: Instant;
  solids: Solid[];
  support: StepSupport;
}

/** What of the settlements one craft may touch in a step. */
export interface Near {
  walls: Wall[];
  /** The shell each wall is of. */
  shells: Shell[];
  /** The members it may touch that do not feel it; their walls follow those of the shells. */
  decks?: readonly Deck[];
  options: Partial<StepOptions>;
  /** The craft as its walls met it: its run, its name and its parts (an impact names one by its place among them). */
  run: SubstepRun | null;
  id: string;
  parts: Vessel['parts'];
}

const radiusOf = (v: Vessel): number => Math.max(collidersOf(v).radius, structureOf(v).boundingRadius);

export function groundAt(island: IslandImpl, env: IslandEnv): Ground {
  let g = island.standing;
  if (g === null || g.now.tick !== island.tick || g.fixtures !== island.fixtures || g.bodyId !== island.bodyId) {
    const solids = island.fixtures.flatMap((f) => solidIn(f) ?? []);
    // (No ground is among what it is asked for: a pad meets that by itself.)
    const support = g?.support ?? new StepSupport({ at: () => null }, island.deps.rules.support.heavyRatio);
    g = island.standing = { fixtures: island.fixtures, bodyId: island.bodyId, now: { tick: island.tick, q: { ...env.qFixedToInertial }, spin: { ...env.spin } }, solids, support };
    support.begin(island.ut, null, solids.map((s) => s.stand), island.carrying.taken);
  }
  // (Islands of one server share the solids: whoever steps has them where its own tick is.)
  for (const s of g.solids) aim(s, g.now);
  return g;
}

const surfaceLists = new WeakMap<object, readonly SurfaceDef[]>();
/** The surfaces in the order of their numbers. */
export function surfacesOf(island: IslandImpl): readonly SurfaceDef[] {
  const library = island.deps.defs.surfaces;
  let list = surfaceLists.get(library);
  if (list === undefined) surfaceLists.set(library, (list = Object.values(library.classes)));
  return list;
}

const bodies = new WeakMap<object, Map<string, Body | null>>();
/** The solid ground and the sea of a body, for whoever asks the support about them; null: it has none. */
export function groundOn({ deps, frames }: IslandImpl, bodyId: string): Body | null {
  let known = bodies.get(deps);
  if (known === undefined) bodies.set(deps, (known = new Map()));
  let g = known.get(bodyId);
  if (g === undefined) {
    const { def, info, calms } = frames.base(bodyId);
    known.set(bodyId, (g = groundOf(deps.terrain, def, deps.defs.surfaces, def.ocean ? seaOf(def.ocean, info.mu, info.radius, calms) : null)));
  }
  return g;
}

/** A part of what was built here by its key, as a copy; null: none of that name. */
export function builtPart(island: IslandImpl, key: PartKey): PartRuntime | null {
  for (const { body } of island.fixtures) for (const m of body?.modules ?? []) if (m.craft === key.craft) for (const s of m.sets) if (s.part === key.part) return { ...s.of };
  return null;
}

const near: Block[] = [];

/**
 * What a craft may touch of the settlements in the step that begins; null = none is about. `as`: a twin of a member is stepped
 * beside it in the same tick, and what the two meet must not be taken for one.
 */
export function meet(island: IslandImpl, rec: Rec, env: IslandEnv, as = ''): Near | null {
  const v = rec.vessel;
  // (Among the planets nothing stands near, and what is held on the body runs into nothing.)
  if (island.fixtures.length === 0 || env.origin !== undefined || v.hold !== null || v.parts.length === 0) return null;
  const g = groundAt(island, env);
  const radius = radiusOf(v);
  const way = 2 * v3.len(v3.sub(v.v, v3.cross(env.spin, v.r))) * PHYSICS_DT;
  const reach = radius + way + 1;
  // (No point of the craft goes farther than this against the ground in the step.)
  const most = way + 2 * v3.len(v.w) * radius * PHYSICS_DT + TOUCH;
  const craft = collidersOf(v);
  const sight = 3 * radius + way + SIGHT;
  const high = v3.len(v.r);
  let at: Vec3 | null = null;
  let turn: Quat | null = null;
  let about = false;
  let clearance = Infinity;
  const walls: Wall[] = [];
  const shells: Shell[] = [];
  for (const solid of g.solids) {
    if (high - v3.len(solid.centre) > solid.radius + sight) continue;
    at ??= quat.rotateInv(env.qFixedToInertial, v.r);
    blocksNear(solid, at, sight, near);
    for (const block of near) {
      clearance = Math.min(clearance, heightOver(block, at, radius));
      if (distanceTo(block, at) > reach) continue;
      about = true;
      turn ??= quat.mul(quat.conj(env.qFixedToInertial), v.q);
      // NOBODY FALLS ASLEEP ON OR BESIDE WHAT MOVES, however slowly: rest is judged against the body, and what is held is met by nothing.
      if (mayBeMet(block, craft, at, turn, island.tick, island.tick + CONTROL_TICKS, RESTLESS)) v.restTimer = 0;
      if (!mayTouch(block, craft, at, turn, most)) continue;
      for (const shell of block.shells) {
        shells.push(shell);
        walls.push({ name: shell.name + as, set: shell.set, at: (sub) => frameOf(shell, sub), spares: onItsPad });
      }
    }
  }
  if (!about) return clearance === Infinity ? null : { walls, shells, options: { clearance }, run: null, id: v.id, parts: v.parts };
  return { walls, shells, options: { pairContact: true, support: g.support, surfaces: surfacesOf(island), clearance }, run: null, id: v.id, parts: v.parts };
}

/** The step of a craft that nothing else touches: its sub-steps against its walls. */
export function alone(island: IslandImpl, rec: Rec, n: Near | null): Partial<StepOptions> | undefined {
  if (n === null) return undefined;
  if (n.options.pairContact !== true) return n.options;
  const walls = n.walls.map((wall) => ({ member: 0, wall }));
  return {
    ...n.options,
    lockstep: (run) => {
      touched(n, rec, run);
      const group = { members: [rec], runs: [run], pairs: [], walls };
      for (let i = 0; i < run.count; i++) {
        substepForces(run, i);
        island.pass.solve(group, island.tick, i);
        substepIntegrate(run, i);
      }
    },
  };
}

/** The craft comes to its sub-steps: this is what the walls will meet. */
export function touched(n: Near, rec: Rec, run: SubstepRun): void {
  n.run = run;
  n.id = rec.vessel.id;
  n.parts = rec.vessel.parts.slice();
}

/**
 * A LEG STANDS ON ITS PAD, and its strut takes the load. The rod drawn from hinge to pad is a solid too, and would hold the craft
 * up stiffly where the strut should give: it is spared the floor the pad has found, near the pad. Against a wall it is as hard as
 * the rest of the craft.
 */
export function onItsPad(run: SubstepRun, part: number, p: readonly [number, number, number], nx: number, ny: number, nz: number): boolean {
  const { body, st } = run;
  const r = Math.sqrt(body.rx * body.rx + body.ry * body.ry + body.rz * body.rz);
  if (-(nx * body.rx + ny * body.ry + nz * body.rz) < FLOOR_LEAN * r) return false;
  for (const pad of st.feet) {
    if (pad.part !== part || pad.legs === null || !pad.floor) continue;
    const { def, state } = pad.legs;
    const room = pad.radius + Math.max(def.legs[pad.leg]!.stroke + LEG_OVERSTROKE, state.broken[pad.leg] ? state.compression[pad.leg]! : 0) + FOOT_ROOM;
    if (Math.hypot(p[0] - pad.x, p[1] - pad.y, p[2] - pad.z) < room) return true;
  }
  return false;
}

// ------------------------------------------------------------------------------------------------------- blows

/** How much of a module's part is gone by a blow that closes at `speed`: nothing up to one speed, all of it from another on. */
function lostBy(island: IslandImpl, block: Block, target: number, mass: number, speed: number): number {
  const { of, zone } = block.targets[target]!;
  const def = of.def.zones?.find((z) => z.id === zone);
  const all = def?.v1 ?? of.def.crashTolerance ?? island.deps.rules.contact.defaultCrashTolerance;
  const none = def?.v0 ?? SCRATCH * all;
  const dv = (speed * mass) / (mass + block.module.mass);
  return clamp((dv * dv - none * none) / (all * all - none * none), 0, 1);
}

/** What the craft's step against the settlements did: to the craft, inside its step; to the settlements, as a report. The server's alone. */
export function blows(island: IslandImpl, rec: Rec, n: Near | null, res: StepResult, ut: number): Collided | null {
  if (n === null || n.run === null || island.mode !== 'authoritative') return null;
  const mass = n.run.vessel.mp.mass;
  const said = (shell: Shell, blows: { target: number; speed: number }[]): void => {
    const { block, solid } = shell;
    const worst = new Map<number, number>();
    let speed = 0;
    for (const b of blows) {
      const lost = lostBy(island, block, b.target, mass, b.speed);
      if (!(lost > 0)) continue;
      worst.set(b.target, Math.max(lost, worst.get(b.target) ?? 0));
      speed = Math.max(speed, b.speed);
    }
    if (worst.size === 0 || !island.pass.tells(n.id, shell.name, island.tick, speed, STRIKE_TICKS)) return;
    const list: NonNullable<AdvanceReport['strikes']> = (island.report.strikes ??= []);
    for (const [target, damage] of worst) {
      const { of, zone } = block.targets[target]!;
      list.push({ settlement: solid.id, report: 'strike', key: { craft: block.module.craft, part: of.instanceId }, zone, damage, by: n.id });
    }
  };
  // (A pad's blow goes into its strut, and what the strut stands on takes it too.)
  for (const { on, speed } of n.run.out.trodden) {
    const shell = n.shells.find((s) => onShell(s, on));
    if (shell !== undefined) said(shell, [{ target: shell.block.targets.findIndex((t) => t.of.instanceId === (on as Extract<FrameRef, { kind: 'part' }>).part), speed }]);
  }
  const hits: { id: string; by: Vessel; hit: PairImpacts }[] = [];
  n.shells.forEach((shell, k) => {
    const hit = island.pass.take(n.id, n.walls[k]!.name);
    if (hit === null || hit.impacts.length === 0) return;
    said(shell, hit.impacts.map((i) => ({ target: i.partB, speed: i.speed })));
    hits.push({ id: shell.solid.id, by: heldOf(shell.block), hit });
  });
  return hits.length === 0 ? null : struckFixed(island, rec, hits, n.parts, res, ut);
}

const onShell = (s: Shell, on: FrameRef): boolean => on.kind === 'part' && on.craft === s.block.module.craft && s.block.targets.some((t) => t.of.instanceId === on.part);
