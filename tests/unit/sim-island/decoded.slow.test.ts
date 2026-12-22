/**
 * AN ISLAND DECODED FROM ITS CODEC IS THE ISLAND THAT WAS NEVER ENCODED (request island-core-11; hand-off 1.5,
 * invariant 1, and 1.6). Not only the same hash: THE SAME ANSWER TO EVERY NEXT CALL, and so the same state for
 * as long as the two are given the same calls. A host restores an island from a checkpoint and replays its
 * journal; a replica is an island decoded at an `islandEnter`; both rest on it.
 *
 * What is run (seeded; every configuration of the second review: Armed members beside integrated ones, a
 * converging cluster, neighbours that ignite, a sphere-of-influence edge crossed with Armed members, the star's
 * sphere at 1 AU and at 30 AU):
 *  - THE SEQUENCES. A seeded sequence of the mutating calls a host has (steps, rails advances of every length,
 *    inputs at the tick and queued ahead (every kind but `reference`), vessels put in by the host, by value, as
 *    an input and as an operation, vessels that leave for the far set and come back on their conics, removals,
 *    a jump of the clock, a merge decided ahead and made by value, seats, helm grants, timers, staging, a
 *    destruct, pose and outcome operations, the pair lists, `settle`, `refreshMargins` wherever a host may call
 *    it, the terrain calls). The host is busy for a while (burns, vessels inside a margin and closing) and then
 *    quiet (the levers let go, what stands inside a margin taken out), so that the island both integrates beside
 *    Armed members and coasts with them: rails advances that move. AFTER EVERY CALL the island is
 *    encoded and decoded, and the decoded island (with its far set made again through `FarSet.adopt`) is given
 *    every call of the rest of the sequence beside the island that was never encoded: the return of every call
 *    (the report of a step and of an advance with its events, operations, arrivals, departures and re-plans; a
 *    receipt; a checksum or a refusal), the tick it left the island at, `nextEvent`, `mustIntegrate`, every
 *    member's mode, tier, event and cause of integration, and the hash are compared, call by call, to the end.
 *  - THE LANDINGS. At every point of shorter sequences, and for every target of a range (one tick to minutes,
 *    on and around the test interval of the armed margin), an island that was never encoded (the sequence made
 *    again up to that point) and the island decoded there are asked for the same rails advance, and then for a
 *    step: the same landing tick and the same everything else.
 *  - THE ASSERTION MODE (`auditArmedTier`) is on in all of them, on both islands: every answer of the Armed
 *    tier's schedule is compared with the rule evaluated on every pair at every test tick, from what `encode`
 *    writes. The schedule is derived and differs between the two islands; what it answers may not.
 *  - THE STATE COPY ON A RING (request island-core-12; `rollbacks`): over the same sequences an island that
 *    keeps `saveState` states of itself is rolled back after every call (`restoreState`, in place or through
 *    the bytes of the state's shape) and given the calls since again beside the island decoded from its bytes
 *    of that point: one answer to every call.
 *  - The cases that were found, each by itself: the fuzzer's seed 412 at the island's level (the tier empties
 *    between two test ticks, the island coasts on, members are armed again), a newcomer put in at a test tick
 *    without `refreshMargins`, a hand-over put off for a companion that leaves its conic at the landing.
 *
 * WHAT IS NOT COMPARED, because `encode` does not carry it and hand-off 1.6 says so: `counters`, names, the
 * previous pose of the presentation, terrain requests; and two things of the REPORTS (never of the state) that
 * the sequences therefore do not make: threshold outcomes not yet written between two control ticks, and the
 * receipts of queued inputs that an input arriving at their tick brought forward (the next advance reports
 * them). The generator gives an input for the island's own tick only when nothing queued is due at it.
 * The sequences run on the flat terrain of the unit fixtures, on which every body is home. THE GROUND OF AN AWAY
 * BODY, loaded on demand, has two flights of its own at the end of this file (the island held for the body,
 * resumed, in the terrain regime and out of it, the body let go), decoded after every call. NOT RUN: a refusal
 * of the terrain authority, and `applyReported` (a replica's call).
 *
 * `DECODED_REPORT=<file>` appends what a run counted; `DECODED_SEEDS`, `DECODED_CALLS`, `DECODED_LANDING_CALLS`
 * size it; `DECODED_AUDIT=0` runs the comparison without the assertion mode.
 */
import fs from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { hashLibrary } from '@/core/defs/hash';
import { Prng } from '@/core/math/hash';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createBodySystem, type BodySystem } from '@/sim/bodies/bodySystem';
import { utOfTick } from '@/sim/clock';
import {
  ArmedAuditError,
  auditArmedTier,
  BodyFrames,
  createIsland,
  decodeIsland,
  FarSet,
  IslandOpError,
  orbitOf,
  refusalText,
  type AdvanceReport,
  type FarSink,
  type Island,
  type IslandCommand,
  type IslandDeps,
  type IslandInput,
  type IslandTimer,
  type PairHook,
  type ReservationState,
} from '@/sim/island';
import type { TerrainAuthority } from '@/terrain';
import { hasTiles, terrainOf } from './lazyGround';
import { encodeMember } from '@/sim/island/codec';
import type { IslandImpl } from '@/sim/island/island';
import { assembleVessel, decodeVessel, encodeVessel, hashBytes, libraryResolver, seededCraftIds, type Vessel } from '@/sim/vessel';
import { blob, controls, loadLibrary, loadLibraryOver, PILOT, setup, TICK0, VEHICLE, type Setup, type Unstamped } from './helpers';
import { debrisOf, shedPieces, wreckRules } from '../docking/wreckScenes';
import { StateRing, type RingCopy } from './stateRing';

const AU = 149_597_870_700;
const TEST_TICKS = 12;
/** Ticks a rails advance is asked to cover: single ticks, the test interval of the armed margin and its neighbours, seconds, minutes. */
const SPANS: readonly number[] = [1, 2, 3, 4, 5, 7, 8, 11, 12, 13, 23, 24, 25, 36, 60, 119, 120, 480, 1200, 3601, 6000, 14_400];
/** The targets of the landing comparison, from every point. */
const TARGETS: readonly number[] = [1, 2, 3, 4, 7, 11, 12, 13, 24, 25, 60, 480, 6000];

/** A vessel of the mission vehicle with `stages` stages gone, at a state about the island's body. */
interface Craft {
  id: string;
  stages: number;
  r: Vec3;
  v: Vec3;
}

/** One call of a host, as data: the same call is given to every island of a comparison. */
type Op =
  | { k: 'step' }
  | { k: 'advance'; to: number }
  | { k: 'input'; input: IslandInput }
  | { k: 'add'; craft: Craft; pilot: string | null }
  | { k: 'addValue'; via: 'call' | 'op'; id: string; bytes: Uint8Array; bornTick: number }
  | { k: 'outside'; craft: Craft }
  | { k: 'guest'; id: string; beside: string; range: number }
  | { k: 'join'; id: string }
  | { k: 'park'; id: string }
  | { k: 'remove'; id: string }
  | { k: 'settle'; id: string }
  | { k: 'margins' }
  | { k: 'pose'; id: string; dr: Vec3; dv: Vec3 }
  | { k: 'outcome'; id: string }
  | { k: 'pair'; list: 'nascent' | 'clearing' | 'capture'; a: string; b: string; on: boolean }
  | { k: 'terrain' }
  | { k: 'hint'; id: string; on: boolean };

interface Config {
  name: string;
  s: Setup;
  bodyId: string;
  frames: BodyFrames;
  defsHash: string;
  /** The members the island begins with and what the host does about them first. */
  initial: Op[];
  maxMembers: number;
  /** Members within this range of each other are put in the contact regime by the pair hook; 0 = the island's own hook (the pair pass). */
  contactRange: number;
  /** Members the host never takes out of the island by itself when it makes the island quiet (wreckage: it is nobody's to park). */
  stays?: (id: string) => boolean;
}

/** An island with the far set of its clock, as a host holds the two. */
interface Rig {
  cfg: Config;
  island: Island;
  far: FarSet;
  /** The order the next vessel of the far set is given (the host's). */
  order: number;
}

const SINK: FarSink = { event: () => undefined, removed: () => undefined, needsRun: () => undefined };

function build(cfg: Config, craft: Craft): Vessel {
  const vessel = assembleVessel(cfg.s.defs, VEHICLE, { stagesAlreadyFired: craft.stages, craft: { craftId: craft.id, joinedTick: TICK0, ids: seededCraftIds() } });
  vessel.r = v3.clone(craft.r);
  vessel.v = v3.clone(craft.v);
  vessel.hold = null;
  vessel.surface = 'none';
  vessel.anchor = null;
  return vessel;
}

const revive = (cfg: Config, bytes: Uint8Array): Vessel => decodeVessel(bytes, { resolver: libraryResolver(cfg.s.defs) }).vessel;

/** The assertion mode of the Armed tier is on in every island of these tests (`DECODED_AUDIT=0`: off, to see what the comparison alone finds). */
const AUDIT = process.env.DECODED_AUDIT !== '0';

/** What a host sets on an island it holds, made or decoded: none of it is state. */
function dress(cfg: Config, island: Island): Island {
  island.recordOps = true;
  auditArmedTier(island, AUDIT);
  if (cfg.contactRange > 0) {
    const hook: PairHook = { regime: (a, b) => (v3.dist(a.vessel.r, b.vessel.r) < cfg.contactRange ? 'contact' : 'free'), solve: () => undefined };
    island.setPairHook(hook);
  }
  return island;
}

function newRig(cfg: Config): Rig {
  return { cfg, island: dress(cfg, createIsland(cfg.s.deps, { id: 'i-1', tick: TICK0, bodyId: cfg.bodyId })), far: new FarSet(cfg.frames, SINK), order: 0 };
}

/** The island decoded from the bytes of `rig`'s (over `deps`: a host's own, or another terrain authority's), and the far set made again member by member from what a store holds of each. */
function decoded(rig: Rig, deps: IslandDeps = rig.cfg.s.deps): Rig {
  const cfg: Config = deps === rig.cfg.s.deps ? rig.cfg : { ...rig.cfg, s: { ...rig.cfg.s, deps } };
  const island = dress(cfg, decodeIsland(deps, rig.island.encode()));
  const far = new FarSet(cfg.frames, SINK);
  for (const o of rig.far.objects) {
    if (o.removed) continue;
    far.adopt(revive(cfg, encodeVessel(o.vessel, { defsHash: cfg.defsHash })), o.bodyId, {
      tier: o.tier,
      waiting: o.waiting,
      orbit: o.orbit ? orbitOf(cfg.frames, o.bodyId, { r: o.orbit.r0, v: o.orbit.v0 }, o.orbit.t0) : null,
      railsEvent: o.railsEvent ? { ...o.railsEvent } : null,
      reducedTick: o.reducedTick,
      bornTick: o.bornTick,
      revision: o.revision,
      order: o.order,
    });
  }
  return { cfg, island, far, order: rig.order };
}

// ------------------------------------------------------------------------------------------ answers

const plain = (_key: string, x: unknown): unknown => (x instanceof Uint8Array ? `bytes ${x.length} ${hashBytes(x)}` : x);

function report(r: AdvanceReport): unknown {
  return {
    events: r.events,
    ops: r.ops,
    commands: r.commands,
    departures: r.departures.map((d) => ({ vesselId: d.vesselId, ut: d.ut, reason: d.reason, bodyId: d.bodyId, latitude: d.latitude, longitude: d.longitude, revision: d.revision, r: d.vessel.r, v: d.vessel.v })),
    arrivals: r.arrivals,
    replan: r.replan,
    incompleteTerrain: r.incompleteTerrain,
    held: r.held,
    frameChange: r.frameChange,
    // (The lineage of the welds of an island above its vessel budget; absent in every other report.)
    merged: r.merged,
  };
}

/** Give the island one call; what the call returned. */
function exec(rig: Rig, op: Op): unknown {
  const { island, far, cfg } = rig;
  switch (op.k) {
    case 'step':
      return report(island.step());
    case 'advance':
      return report(island.advanceTo(op.to));
    case 'input': {
      const r = island.applyInput(op.input);
      return { appliedTick: r.appliedTick, accepted: r.accepted, reason: r.reason, outcome: r.outcome, report: r.report ? report(r.report) : null };
    }
    case 'add': {
      const m = island.add(build(cfg, op.craft), op.pilot === null ? {} : { pilot: op.pilot, attended: true });
      return { slot: m.slot, mode: m.mode };
    }
    case 'addValue': {
      if (op.via === 'op') return island.applyOp({ op: 'add', vesselId: op.id, vessel: blob(op.bytes) });
      const m = island.add(revive(cfg, op.bytes), { bornTick: op.bornTick, revision: 2 });
      return { slot: m.slot, mode: m.mode };
    }
    case 'outside': {
      const o = far.add(build(cfg, op.craft), island.bodyId, island.tick, { bornTick: island.tick, revision: 0, orbit: null, railsEvent: null, order: rig.order++ });
      return { tier: o.tier, event: o.railsEvent };
    }
    case 'guest': {
      // A vessel that comes on its conic (through the far set) to stand `range` metres from a member, where that member is now.
      const s = island.stateOf(op.beside);
      if (!s) return null;
      far.add(build(cfg, { id: op.id, stages: 7, r: v3.add(s.r, { x: 0, y: op.range, z: 0 }), v: v3.clone(s.v) }), island.bodyId, island.tick, { bornTick: island.tick, revision: 0, orbit: null, railsEvent: null, order: rig.order++ });
      const m = far.release(island, op.id, island.tick);
      return m ? { slot: m.slot, mode: m.mode, event: m.railsEvent } : null;
    }
    case 'join': {
      const m = far.release(island, op.id, island.tick);
      return m ? { slot: m.slot, mode: m.mode, event: m.railsEvent } : null;
    }
    case 'park': {
      const o = far.receive(island, op.id, rig.order++);
      return o ? { tier: o.tier, conic: o.orbit !== null, event: o.railsEvent } : null;
    }
    case 'remove': {
      const v = island.remove(op.id);
      return v ? { r: v.r, v: v.v } : null;
    }
    case 'settle':
      island.settle(op.id);
      return null;
    case 'margins':
      island.refreshMargins();
      return null;
    case 'pose': {
      const m = island.member(op.id);
      if (!m) return null;
      const v = m.vessel;
      return island.applyOp({ op: 'pose', slot: m.slot, r: v3.add(v.r, op.dr), v: v3.add(v.v, op.dv), q: { ...v.q }, w: v3.clone(v.w) });
    }
    case 'outcome': {
      // The member in the codec's own form, as a server sends it after a threshold outcome: here the member as it stands (read through the island first: an Armed member's vessel is evaluated when read).
      const m = island.member(op.id);
      if (!m) return null;
      const impl = island as unknown as IslandImpl;
      return island.applyOp({ op: 'outcome', slot: m.slot, outcomes: [], member: encodeMember(impl, impl.rec(op.id)!) });
    }
    case 'pair': {
      const pair = { a: op.a, b: op.b };
      if (op.list === 'nascent') island.setNascent(pair, op.on);
      else if (op.list === 'clearing') island.setClearing(pair, op.on);
      else island.setCapture(op.on ? { ...pair, aPort: 0, bPort: 1, state: new Uint8Array([7, 1, 2]), clampTicks: 3, ageTicks: 40, dwellTicks: 0 } : pair, op.on);
      return null;
    }
    case 'terrain':
      // (What is in flight at the terrain authority is not the island's state: a request or a hint made before a decode is not made again by it.)
      void island.terrainPending();
      return null;
    case 'hint':
      island.hintImpact(op.id, op.on ? { bodyId: island.bodyId, latitude: 0.3, longitude: -1.1 } : null);
      return null;
  }
}

/** What the island says of itself after a call (every read a host decides by), with or without the hash. */
function picture(rig: Rig, hash: boolean): unknown {
  const island = rig.island;
  return {
    tick: island.tick,
    bodyId: island.bodyId,
    next: island.nextEvent(),
    must: island.mustIntegrate(),
    anchor: island.anchorId,
    merge: island.mergeTick,
    rate: island.rate,
    reference: island.reference,
    members: island.members.map((m) => [m.vessel.id, m.mode, m.tier, m.pilot, m.attended, m.revision, m.controllable, m.railsEvent, island.integrationCause(m.vessel.id)]),
    far: rig.far.objects.filter((o) => !o.removed).map((o) => [o.vessel.id, o.tier, o.revision, o.railsEvent]),
    hash: hash ? island.hash() : null,
  };
}

/** One call and what it left, as text. A refusal of an operation, and the step refused at a pending merge tick, are answers too; nothing else that is thrown is. */
function answer(rig: Rig, op: Op, hash: boolean): string {
  let got: unknown;
  try {
    got = exec(rig, op);
  } catch (e) {
    if (e instanceof ArmedAuditError) throw e;
    if (e instanceof IslandOpError) got = { refused: e.info };
    else if (e instanceof Error && /pending merge tick/.test(e.message)) got = { thrown: e.message };
    else throw e;
  }
  return `${JSON.stringify(got, plain)} => ${JSON.stringify(picture(rig, hash), plain)}`;
}

const say = (op: Op): string => JSON.stringify(op, plain);

/** What a run counted (the output of a passing test is not shown): appended to the file `DECODED_REPORT` names. */
function tell(text: string): void {
  const file = process.env.DECODED_REPORT;
  if (file) fs.appendFileSync(file, `${text}\n`);
}

/** Where two texts part, with what is around it. */
function parting(want: string, got: string): string {
  let i = 0;
  while (i < want.length && i < got.length && want[i] === got[i]) i++;
  const from = Math.max(0, i - 160);
  return `\n  never encoded: ...${want.slice(from, i + 240)}\n  decoded:       ...${got.slice(from, i + 240)}`;
}

// ---------------------------------------------------------------------------------------- the generator

/** The seeded host: the next call, decided on the island that was never encoded. */
class Host {
  private readonly rng: Prng;
  private readonly todo: Op[] = [];
  private seq = 0;
  private made = 0;
  /** Ticks of the inputs queued ahead (an input for the island's own tick is given only when none of them is due at it). */
  private queued: number[] = [];
  /** The host's mood, and the calls left of it (`next`). */
  private quiet = false;
  private left = 0;

  constructor(
    private readonly cfg: Config,
    seed: number,
  ) {
    // (Another sequence in every configuration: the names of the configurations differ, and so do their hosts.)
    let salt = 0;
    for (let i = 0; i < cfg.name.length; i++) salt = (Math.imul(salt, 31) + cfg.name.charCodeAt(i)) >>> 0;
    this.rng = new Prng((seed * 7919 + salt) >>> 0);
  }

  private pick(n: number): number {
    return Math.min(n - 1, Math.floor(n * this.rng.next()));
  }

  private of<T>(list: readonly T[]): T {
    return list[this.pick(list.length)]!;
  }

  private stamp(rig: Rig, ahead: boolean, body: Unstamped, accountId: string = PILOT): Op {
    const tick = rig.island.tick;
    this.queued = this.queued.filter((t) => t >= tick);
    const at = ahead || this.queued.includes(tick) ? tick + 1 + this.pick(40) : tick;
    if (at > tick) this.queued.push(at);
    return { k: 'input', input: { ...body, tick: at, accountId, seq: this.seq++ } as IslandInput };
  }

  private id(): string {
    return `d${String(this.made++).padStart(2, '0')}`;
  }

  /** A new craft beside the island's anchor: outside every margin while the host is quiet; else sometimes inside one, sometimes closing. */
  private craft(rig: Rig): Craft {
    const island = rig.island;
    const a = island.anchorId !== null ? island.stateOf(island.anchorId)! : { r: v3.zero(), v: v3.zero() };
    const rng = this.rng;
    const near = !this.quiet && rng.next() < 0.3;
    const range = near ? 40 + 150 * rng.next() : 400 + 3500 * rng.next();
    const dir = v3.normalize({ x: rng.next() - 0.5, y: rng.next() - 0.5, z: 0.4 * (rng.next() - 0.5) });
    const offset = v3.scale(dir, range);
    const closing = !this.quiet && rng.next() < 0.3 ? 0.5 + 9 * rng.next() : rng.next() < 0.3 ? 0.3 * rng.next() : 0;
    const dv = v3.add(v3.scale(dir, -closing), { x: 0.05 * (rng.next() - 0.5), y: 0.05 * (rng.next() - 0.5), z: 0 });
    return { id: this.id(), stages: !this.quiet && rng.next() < 0.25 ? 4 : 7, r: v3.add(a.r, offset), v: v3.add(a.v, dv) };
  }

  private byValue(rig: Rig, via: 'call' | 'op'): Op {
    const craft = this.craft(rig);
    return { k: 'addValue', via, id: craft.id, bytes: encodeVessel(build(this.cfg, craft), { defsHash: this.cfg.defsHash }), bornTick: rig.island.tick - this.pick(900) };
  }

  next(rig: Rig): Op {
    if (this.todo.length > 0) return this.todo.shift()!;
    const island = rig.island;
    const rng = this.rng;
    const tick = island.tick;
    const ids = island.members.map((m) => m.vessel.id);
    const room = ids.length < this.cfg.maxMembers;
    const helm = island.seatOf(PILOT)?.vesselId ?? null;
    const others = ids.filter((id) => id !== helm);
    const outside = rig.far.objects.filter((o) => !o.removed).map((o) => o.vessel.id);
    // A merge that was decided ahead and whose tick has come: it is made by value, and the tick is withdrawn.
    if (island.mergeTick !== null && tick >= island.mergeTick) {
      for (let n = 1 + this.pick(2); n > 0 && ids.length + this.todo.length < this.cfg.maxMembers; n--) this.todo.push(this.byValue(rig, 'call'));
      this.todo.push(this.stamp(rig, false, { kind: 'mergeAt', mergeTick: null }));
      if (rng.next() < 0.8) this.todo.push({ k: 'margins' });
      return this.todo.shift()!;
    }
    const steps = (): Op => {
      let n = 1 + this.pick(13);
      if (island.mergeTick !== null) n = Math.min(n, island.mergeTick - tick);
      for (let k = 1; k < n; k++) this.todo.push({ k: 'step' });
      return { k: 'step' };
    };
    // THE HOST HAS TWO MOODS. Busy: burns, vessels put in inside a margin and closing, staging, whatever the
    // seed says. Quiet: the levers are let go, what stands inside a margin is taken out, and the island coasts:
    // rails advances that move, with Armed members, vessels that come and go on their conics, jumps of the clock.
    if (this.left-- <= 0) {
      this.quiet = !this.quiet;
      this.left = this.quiet ? 12 + this.pick(14) : 9 + this.pick(12);
      if (this.quiet) {
        for (const account of [PILOT, 'pilot-b', 'pilot-c']) {
          const seat = island.seatOf(account);
          if (seat && (seat.controls.throttle !== 0 || v3.len(seat.controls.translate) !== 0)) this.todo.push(this.stamp(rig, false, { kind: 'controls', vesselId: seat.vesselId, controls: controls(), sasHold: null }, account));
        }
        let parked = outside.length;
        let staying = ids.length;
        for (const id of others) {
          if (island.integrationCause(id) !== 'margin' || staying <= 2 || this.cfg.stays?.(id)) continue;
          staying--;
          if (parked < 5 && rng.next() < 0.6) {
            this.todo.push({ k: 'park', id });
            parked++;
          } else this.todo.push({ k: 'remove', id });
        }
        if (this.todo.length > 0) {
          this.todo.push({ k: 'margins' });
          return this.todo.shift()!;
        }
      }
    }
    if (this.quiet) {
      const q = this.pick(100);
      if (q < 34) return { k: 'advance', to: tick + this.of(SPANS) };
      if (q < 44) return steps();
      if (q < 54) {
        // What stands inside a margin leaves (the pilot's own craft stays): the island can coast again.
        const inside = others.filter((id) => island.integrationCause(id) === 'margin' && !this.cfg.stays?.(id));
        if (inside.length === 0) return { k: 'margins' };
        return outside.length < 5 && rng.next() < 0.6 ? { k: 'park', id: this.of(inside) } : { k: 'remove', id: this.of(inside) };
      }
      if (q < 59) return { k: 'margins' };
      if (q < 65) {
        // A JUMP OF THE CLOCK, as its host makes it: the vessels nobody is aboard leave the island (copies are
        // released), the island coasts a long way to a tick of any phase, they come back on their conics and the
        // margins are taken; a tick or two later one more is admitted, sometimes inside the margin of one of them.
        const leaving = island.members.filter((m) => !m.attended && m.pilot === null && m.vessel.id !== helm).map((m) => m.vessel.id);
        if (island.mergeTick !== null || leaving.length === 0 || outside.length + leaving.length > 6) return { k: 'margins' };
        for (const id of leaving) this.todo.push({ k: 'park', id });
        const to = tick + 30_000 + this.pick(60_000);
        for (let n = 0; n < 3; n++) this.todo.push({ k: 'advance', to });
        for (const id of leaving) this.todo.push({ k: 'join', id });
        this.todo.push({ k: 'margins' });
        for (let n = this.pick(3); n > 0; n--) this.todo.push({ k: 'step' });
        this.todo.push({ k: 'guest', beside: this.of(leaving), range: rng.next() < 0.6 ? 60 + 100 * rng.next() : 400 + 900 * rng.next(), id: this.id() });
        this.todo.push({ k: 'margins' });
        this.todo.push({ k: 'advance', to: to + 3 + this.of(SPANS) });
        return this.todo.shift()!;
      }
      if (q < 71) {
        // A vessel comes on its conic to stand beside a member; sometimes at a test tick of the armed margin, inside
        // a margin, and with nobody taking the margins before the island is asked to coast.
        const beside = this.of(ids);
        const range = rng.next() < 0.5 ? 60 + 100 * rng.next() : 400 + 1500 * rng.next();
        if (!room) return { k: 'margins' };
        if (rng.next() < 0.5 && island.mergeTick === null) {
          for (let t = tick; t % TEST_TICKS !== 0; t++) this.todo.push({ k: 'step' });
          this.todo.push({ k: 'guest', beside, range, id: this.id() });
          this.todo.push({ k: 'advance', to: tick + 12 + this.of(SPANS) });
          return this.todo.shift()!;
        }
        this.todo.push({ k: 'margins' });
        return { k: 'guest', beside, range, id: this.id() };
      }
      if (q < 77) return outside.length === 0 || (outside.length < 4 && rng.next() < 0.4) ? { k: 'outside', craft: this.craft(rig) } : room ? { k: 'join', id: this.of(outside) } : { k: 'margins' };
      if (q < 80) return others.length > 1 && outside.length < 5 ? { k: 'park', id: this.of(others) } : { k: 'margins' };
      if (q < 84) return this.stamp(rig, rng.next() < 0.4, { kind: 'seat', vesselId: this.of(ids), aboard: rng.next() < 0.5 }, this.of(['pilot-b', 'pilot-c']));
      if (q < 86) return this.stamp(rig, rng.next() < 0.4, { kind: 'timer', vesselId: island.seatOf('pilot-b')?.vesselId ?? this.of(ids), timer: this.of<IslandTimer>(['socketLost', 'socketBack', 'graceEnd']) }, 'pilot-b');
      if (q < 88) return island.mergeTick === null ? this.stamp(rig, false, { kind: 'mergeAt', mergeTick: tick + 15 + this.pick(400) }) : { k: 'margins' };
      if (q < 90) return room ? (rng.next() < 0.5 ? this.byValue(rig, rng.next() < 0.5 ? 'call' : 'op') : { k: 'add', craft: this.craft(rig), pilot: null }) : { k: 'margins' };
      if (q < 92) return { k: 'settle', id: this.of(ids) };
      if (q < 94) return { k: 'outcome', id: this.of(ids) };
      if (q < 96) return { k: 'pose', id: this.of(ids), dr: rng.next() < 0.5 ? v3.zero() : { x: rng.next() - 0.5, y: rng.next() - 0.5, z: 0 }, dv: v3.zero() };
      if (q < 98) return this.stamp(rig, rng.next() < 0.4, { kind: 'reservation', vesselId: this.of(ids), state: this.of<ReservationState>(['none', 'requested', 'granted', 'denied']) });
      return rng.next() < 0.5 ? { k: 'terrain' } : { k: 'hint', id: this.of(ids), on: rng.next() < 0.6 };
    }
    const w = this.pick(110);
    if (w < 20) return steps();
    if (w < 38) return { k: 'advance', to: tick + this.of(SPANS) };
    if (w < 47) {
      const account = rng.next() < 0.7 ? PILOT : 'pilot-b';
      const vesselId = island.seatOf(account)?.vesselId ?? helm ?? this.of(ids);
      const c = rng.next();
      const levers = c < 0.3 ? {} : c < 0.5 ? { throttle: 1 } : c < 0.65 ? { throttle: 0.3, pitch: rng.next() - 0.5 } : c < 0.85 ? { translate: { x: 0, y: rng.next() < 0.5 ? 1 : -1, z: 0 } } : { yaw: rng.next() - 0.5, roll: rng.next() - 0.5 };
      return this.stamp(rig, rng.next() < 0.5, { kind: 'controls', vesselId, controls: controls(levers), sasHold: rng.next() < 0.1 ? { x: 0, y: 1, z: 0 } : null }, account);
    }
    if (w < 53) {
      const stage = room && ids.length + 3 <= this.cfg.maxMembers && rng.next() < 0.3;
      const command: IslandCommand = stage ? { kind: 'stage' } : this.of<IslandCommand>([{ kind: 'rcs', on: rng.next() < 0.7 }, { kind: 'sas', on: rng.next() < 0.5 }, { kind: 'lights' }, { kind: 'sasMode', mode: rng.next() < 0.5 ? 'prograde' : 'stability' }, { kind: 'fineControl', on: rng.next() < 0.5 }]);
      return this.stamp(rig, rng.next() < 0.5, { kind: 'command', vesselId: helm ?? this.of(ids), command });
    }
    if (w < 58) return this.stamp(rig, rng.next() < 0.4, { kind: 'seat', vesselId: this.of(ids), aboard: rng.next() < 0.6 }, this.of(['pilot-b', 'pilot-c']));
    if (w < 60) return this.stamp(rig, rng.next() < 0.4, { kind: 'helm', vesselId: this.of(ids), pilot: this.of([null, 'pilot-b', PILOT]), craftId: null, controlPartKey: null });
    if (w < 63) {
      const account = this.of([PILOT, 'pilot-b']);
      return this.stamp(rig, rng.next() < 0.4, { kind: 'timer', vesselId: island.seatOf(account)?.vesselId ?? this.of(ids), timer: this.of<IslandTimer>(['socketLost', 'socketBack', 'latchEnd', 'deadManRotation', 'deadManThrottle', 'graceEnd']) }, account);
    }
    if (w < 65) return rng.next() < 0.5 ? this.stamp(rig, rng.next() < 0.4, { kind: 'reservation', vesselId: this.of(ids), state: this.of<ReservationState>(['none', 'requested', 'granted', 'denied']) }) : this.stamp(rig, rng.next() < 0.4, { kind: 'rate', rate: this.of([0, 1, 4, 100]) });
    if (w < 68) return island.mergeTick === null ? this.stamp(rig, false, { kind: 'mergeAt', mergeTick: tick + 15 + this.pick(200) }) : { k: 'margins' };
    if (w < 73) return room ? { k: 'add', craft: this.craft(rig), pilot: rng.next() < 0.12 ? 'pilot-c' : null } : { k: 'margins' };
    if (w < 77) {
      if (!room) return { k: 'terrain' };
      if (rng.next() < 0.5) return this.byValue(rig, 'op');
      const craft = this.craft(rig);
      return this.stamp(rig, rng.next() < 0.4, { kind: 'add', vessel: encodeVessel(build(this.cfg, craft), { defsHash: this.cfg.defsHash }), bornTick: tick - this.pick(500), admittedFromHead: rng.next() < 0.5 ? this.pick(1000) : null });
    }
    if (w < 82 || (w < 89 && outside.length === 0)) return outside.length < 5 ? { k: 'outside', craft: this.craft(rig) } : { k: 'join', id: this.of(outside) };
    if (w < 89) return room ? { k: 'join', id: this.of(outside) } : { k: 'margins' };
    if (w < 93) return others.length > 1 && outside.length < 5 ? { k: 'park', id: this.of(others) } : { k: 'margins' };
    if (w < 96) return others.length > 1 ? (rng.next() < 0.7 ? { k: 'remove', id: this.of(others) } : this.stamp(rig, rng.next() < 0.4, { kind: 'remove', vesselId: this.of(others), reason: this.of(['left', 'removed'] as const) })) : { k: 'margins' };
    if (w < 98) return { k: 'settle', id: this.of(ids) };
    if (w < 102) return { k: 'margins' };
    if (w < 104) return { k: 'pose', id: this.of(ids), dr: rng.next() < 0.3 ? v3.zero() : { x: rng.next() - 0.5, y: rng.next() - 0.5, z: 0 }, dv: rng.next() < 0.5 ? v3.zero() : { x: 0.02 * (rng.next() - 0.5), y: 0, z: 0 } };
    if (w < 106) return { k: 'outcome', id: this.of(ids) };
    if (w < 107) return ids.length > 1 ? { k: 'pair', list: this.of(['nascent', 'clearing', 'capture'] as const), a: ids[0]!, b: this.of(ids.slice(1)), on: rng.next() < 0.6 } : { k: 'terrain' };
    if (w < 108) return rng.next() < 0.5 ? { k: 'terrain' } : { k: 'hint', id: this.of(ids), on: rng.next() < 0.6 };
    return others.length > 2 ? this.stamp(rig, rng.next() < 0.4, { kind: 'destruct', vesselId: this.of(others) }) : { k: 'margins' };
  }
}

// ------------------------------------------------------------------------------------------ the runs

interface Tally {
  points: number;
  calls: number;
  /** Decode points at which a member was Armed, and at which one was integrated beside an Armed one. */
  armedPoints: number;
  mixedPoints: number;
  advances: number;
  /** Advances that landed before their target, and that did not move. */
  short: number;
  stood: number;
  /** Of the advances that moved: how many were made with an Armed member in the island, and how many of those landed short. */
  armedMoves: number;
  armedShort: number;
  /** Why an advance did not move: the members' causes of integration, counted. */
  why: Map<string, number>;
  kinds: Set<string>;
  /** Pieces of debris the never-encoded island welded into others (`AdvanceReport.merged`), and the calls that reported some. */
  welds: number;
  weldCalls: number;
}

const tally = (): Tally => ({ points: 0, calls: 0, armedPoints: 0, mixedPoints: 0, advances: 0, short: 0, stood: 0, armedMoves: 0, armedShort: 0, why: new Map(), kinds: new Set(), welds: 0, weldCalls: 0 });

/** Count one rails advance of the never-encoded island: from `before` toward `to`, with `armed` members Armed when it was asked. */
function noteAdvance(t: Tally, island: Island, before: number, to: number, armed: number): void {
  t.advances++;
  if (island.tick < to) t.short++;
  if (island.tick > before) {
    if (armed > 0) {
      t.armedMoves++;
      if (island.tick < to) t.armedShort++;
    }
    return;
  }
  t.stood++;
  const causes = new Set<string>();
  for (const m of island.members) {
    const cause = island.integrationCause(m.vessel.id);
    if (cause !== null) causes.add(cause);
  }
  for (const cause of causes.size > 0 ? causes : ['none of a member']) t.why.set(cause, (t.why.get(cause) ?? 0) + 1);
}

const advancesOf = (t: Tally): string => `${t.advances} advances (${t.short} landed short, ${t.stood} did not move: ${[...t.why].map(([k, n]) => `${k} ${n}`).join(', ') || '-'}; ${t.armedMoves} moved with an Armed member, ${t.armedShort} of them landing short)`;

function note(t: Tally, rig: Rig): void {
  t.points++;
  const modes = rig.island.members.map((m) => m.mode);
  if (modes.includes('armed')) {
    t.armedPoints++;
    if (modes.includes('integrated')) t.mixedPoints++;
  }
}

/**
 * A seeded sequence of `count` calls after the configuration's own. After every call the island is decoded, and
 * every island decoded so far is given every later call beside the one that was never encoded. Returns the calls.
 */
function sequence(cfg: Config, seed: number, count: number, t: Tally, compare = true): Op[] {
  const live = newRig(cfg);
  const host = new Host(cfg, seed);
  const twins: { rig: Rig; at: number }[] = [];
  const ops: Op[] = [];
  const total = cfg.initial.length + count;
  for (let n = 0; n < total; n++) {
    const op = n < cfg.initial.length ? cfg.initial[n]! : host.next(live);
    ops.push(op);
    t.kinds.add(op.k === 'input' ? `input:${op.input.kind}${op.input.tick > live.island.tick ? ' ahead' : ''}` : op.k === 'addValue' ? `addValue:${op.via}` : op.k);
    const before = live.island.tick;
    const armed = op.k === 'advance' ? live.island.members.filter((m) => m.mode === 'armed').length : 0;
    // The hash of an island decoded long ago is compared every eighth call and at the end; of a fresh one, at every call.
    const last = n === total - 1;
    const want = answer(live, op, true);
    const light = compare ? answer0(want) : '';
    const welded = want.split('"intoVesselId"').length - 1;
    t.welds += welded;
    if (welded > 0) t.weldCalls++;
    if (op.k === 'advance') noteAdvance(t, live.island, before, op.to, armed);
    if (!compare) continue;
    for (const twin of twins) {
      const deep = last || n - twin.at < 12 || n % 8 === 0;
      // (The assertion mode costs every pair at every test tick of an advance: an island decoded some calls ago goes on without it.)
      if (n - twin.at === 4) auditArmedTier(twin.rig.island, false);
      const got = answer(twin.rig, op, deep);
      t.calls++;
      if (got !== (deep ? want : light)) {
        throw new Error(`${cfg.name}, seed ${seed}: the island decoded after call ${twin.at} (${say(ops[twin.at - 1]!)}) answers call ${n + 1} (${say(op)}) otherwise than the island that was never encoded:${parting(deep ? want : light, got)}`);
      }
    }
    twins.push({ rig: decoded(live), at: n + 1 });
    note(t, live);
  }
  return ops;
}

/** The text of an answer without its hash (what an island decoded long ago is compared by between two of its hashes). */
function answer0(text: string): string {
  return text.replace(/"hash":"[0-9a-f]+"\}$/, '"hash":null}');
}

/** An island that was never encoded, after the first `upTo` calls of a sequence. */
function replay(cfg: Config, ops: readonly Op[], upTo: number): Rig {
  const rig = newRig(cfg);
  for (let n = 0; n < upTo; n++) answer(rig, ops[n]!, false);
  return rig;
}

/** At every point of a sequence and for every target: the island that was never encoded and the island decoded there land the same rails advance on the same tick, and step on alike. */
function landings(cfg: Config, seed: number, count: number, t: Tally): void {
  const ops = sequence(cfg, seed, count, tally(), false);
  for (let at = cfg.initial.length; at <= ops.length; at++) {
    for (const span of TARGETS) {
      const live = replay(cfg, ops, at);
      const twin = decoded(live);
      if (span === TARGETS[0]) note(t, live);
      const from = live.island.tick;
      const armed = live.island.members.filter((m) => m.mode === 'armed').length;
      for (const op of [{ k: 'advance', to: from + span }, { k: 'step' }] as const) {
        const want = answer(live, op, true);
        const got = answer(twin, op, true);
        t.calls++;
        if (got !== want) throw new Error(`${cfg.name}, seed ${seed}: decoded after call ${at} (${say(ops[at - 1]!)}), ${op.k === 'advance' ? `a rails advance of ${span} ticks from tick ${from - TICK0}` : `the step after an advance of ${span} ticks`} is answered otherwise than by the island that was never encoded:${parting(want, got)}`);
        if (op.k === 'advance') noteAdvance(t, live.island, from, from + span, armed);
      }
    }
  }
}

// ------------------------------------------------------------------------------------ the state copy

/** What the ring of the state copy counted in the sequences. */
interface RingTally {
  rollbacks: number;
  inPlace: number;
  decoded: number;
  calls: number;
}

const RING_DEPTH = 12;
const FAR_CALLS: readonly Op['k'][] = ['outside', 'guest', 'join', 'park'];
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * THE STATE COPY OVER THE SAME SEQUENCES (request island-core-12; `Island.saveState` / `restoreState`): a second
 * island is given every call beside the one that was never encoded and keeps a state of itself before every
 * call, in a ring of states that are written again (`StateRing`: with the island's bytes of each shape a
 * state names). After every call it is ROLLED BACK up to eleven calls (as far as the far set did not change:
 * the ring holds the island, not the host's far set), in place where the island still has the state's shape,
 * through the shape's bytes where a stage, a destruct, a vessel put in or taken out lies between; restored, its
 * bytes are the bytes of that point; and it is given the calls since again BESIDE THE ISLAND DECODED FROM THOSE
 * BYTES: the two answer every call alike (the return, the picture, the hash), and as the island that was never
 * encoded answered it the first time.
 */
function rollbacks(cfg: Config, seed: number, count: number, t: RingTally): void {
  const live = newRig(cfg);
  const host = new Host(cfg, seed);
  const ringed = decoded(live);
  const ring = new StateRing(cfg.s.deps, 'authoritative', (island) => dress(cfg, island));
  const rng = new Prng(seed * 2_654_435 + 17);
  const ops: Op[] = [];
  const wants: string[] = [];
  const copies: RingCopy[] = [];
  const bytes: Uint8Array[] = [];
  const total = cfg.initial.length + count;
  for (let n = 0; n < total; n++) {
    const op = n < cfg.initial.length ? cfg.initial[n]! : host.next(live);
    ops.push(op);
    copies[n % RING_DEPTH] = ring.save(ringed.island, copies[n % RING_DEPTH]);
    bytes[n % RING_DEPTH] = ringed.island.encode();
    const want = answer(live, op, true);
    wants.push(want);
    const got = answer(ringed, op, true);
    if (got !== want) throw new Error(`${cfg.name}, seed ${seed}: the island on the ring answers call ${n + 1} (${say(op)}) otherwise than the island that was never encoded:${parting(want, got)}`);
    // How far back: as long as no call in between moved a vessel between the island and the far set.
    let reach = 0;
    while (reach < RING_DEPTH - 1 && reach <= n && !FAR_CALLS.includes(ops[n - reach]!.k)) reach++;
    if (reach === 0) continue;
    const depth = 1 + Math.floor(rng.next() * reach);
    const m = n + 1 - depth;
    const before = ring.counts.decoded;
    ringed.island = ring.restore(copies[m % RING_DEPTH]!, ringed.island);
    t.rollbacks++;
    if (ring.counts.decoded > before) t.decoded++;
    else t.inPlace++;
    if (!sameBytes(ringed.island.encode(), bytes[m % RING_DEPTH]!)) throw new Error(`${cfg.name}, seed ${seed}: after call ${n + 1} the island was put back to the state before call ${m + 1} (${say(ops[m]!)}) and its bytes are not the bytes it had there`);
    const twin: Rig = { ...decoded(ringed), island: dress(cfg, decodeIsland(cfg.s.deps, bytes[m % RING_DEPTH]!)) };
    for (let j = m; j <= n; j++) {
      const a = answer(ringed, ops[j]!, true);
      const b = answer(twin, ops[j]!, true);
      t.calls++;
      if (a !== b) throw new Error(`${cfg.name}, seed ${seed}: put back to the state before call ${m + 1} after call ${n + 1}, the island answers call ${j + 1} (${say(ops[j]!)}) otherwise than the island decoded from the bytes of that point:${parting(b, a)}`);
      if (a !== wants[j]) throw new Error(`${cfg.name}, seed ${seed}: put back to the state before call ${m + 1} after call ${n + 1}, the island answers call ${j + 1} (${say(ops[j]!)}) otherwise than the island that was never encoded did:${parting(wants[j]!, a)}`);
    }
  }
}

// ---------------------------------------------------------------------------------- the configurations

describe('an island decoded from its codec answers every call as the island that was never encoded', () => {
  let earth: Setup;
  let star: Setup;
  const configs: Config[] = [];

  /** A state on the circular orbit of `radius` about a body, `offset` metres from its point, with `dv` more. */
  const orbitAt = (mu: number, radius: number, offset: Vec3 = v3.zero(), dv: Vec3 = v3.zero()): { r: Vec3; v: Vec3 } => ({ r: v3.add({ x: radius, y: 0, z: 0 }, offset), v: v3.add({ x: 0, y: Math.sqrt(mu / radius), z: 0 }, dv) });

  function config(name: string, s: Setup, bodyId: string, members: [id: string, stages: number, state: { r: Vec3; v: Vec3 }, pilot: string | null][], more: Partial<Config> = {}): Config {
    const initial: Op[] = members.map(([id, stages, state, pilot]) => ({ k: 'add', craft: { id, stages, r: state.r, v: state.v }, pilot }));
    for (const [id] of members) initial.push({ k: 'settle', id });
    initial.push({ k: 'margins' });
    return { name, s, bodyId, frames: new BodyFrames(s.system, s.deps.terrain, undefined, s.deps.rules.expiry.lostDistance), defsHash: hashLibrary(s.defs), initial, maxMembers: 9, contactRange: 0, ...more };
  }

  beforeAll(async () => {
    earth = setup(await loadLibrary());
    star = setup(await loadLibraryOver());
    const mu = earth.system.body('earth').mu;
    const leo = earth.system.body('earth').radius + 400_000;
    // Armed members beside integrated ones: the piloted stack, a capsule inside its margin, two outside every margin.
    configs.push(
      config('Armed beside integrated', earth, 'earth', [
        ['alpha', 4, orbitAt(mu, leo), PILOT],
        ['bravo', 7, orbitAt(mu, leo, { x: 0, y: 700, z: 0 }), null],
        ['charlie', 7, orbitAt(mu, leo, { x: 0, y: -60, z: 5 }), null],
        ['delta', 7, orbitAt(mu, leo, { x: 300, y: 2500, z: 0 }), null],
      ]),
    );
    // The same with a pair hook that puts members within 150 m of each other in the contact regime.
    configs.push(
      config(
        'a pair in the contact regime',
        earth,
        'earth',
        [
          ['alpha', 4, orbitAt(mu, leo), PILOT],
          ['bravo', 7, orbitAt(mu, leo, { x: 0, y: 900, z: 0 }), null],
          ['charlie', 7, orbitAt(mu, leo, { x: 0, y: -80, z: 5 }), null],
        ],
        { contactRange: 150 },
      ),
    );
    // A converging cluster: each falls toward the middle, to pass it some minutes from now.
    const rng = new Prng(12345);
    const cluster: [string, number, { r: Vec3; v: Vec3 }, string | null][] = [['alpha', 4, orbitAt(mu, leo), PILOT]];
    for (let k = 0; k < 6; k++) {
      const at = { x: 3000 * (rng.next() - 0.5), y: 3000 * (rng.next() - 0.5), z: 3000 * (rng.next() - 0.5) };
      cluster.push([`c${k}`, 7, orbitAt(mu, leo, at, v3.add(v3.scale(at, -1 / (40 + 30 * k)), { x: rng.next() - 0.5, y: rng.next() - 0.5, z: 0 })), null]);
    }
    configs.push(config('a converging cluster', earth, 'earth', cluster, { maxMembers: 11 }));
    // A parked craft between two ferries whose pilots burn.
    configs.push(
      config('neighbours that ignite', earth, 'earth', [
        ['ferry-a', 4, orbitAt(mu, leo, { x: 0, y: -1500, z: 0 }), PILOT],
        ['ferry-b', 4, orbitAt(mu, leo, { x: 0, y: 1700, z: 0 }), 'pilot-b'],
        ['station', 7, orbitAt(mu, leo), null],
      ]),
    );
    // The edge of the Moon's sphere: three craft a few kilometres outside it, falling in (the island hands over on the way).
    const soi = earth.system.body('moon').soiRadius!;
    const moon = earth.system.stateRelParent('moon', utOfTick(TICK0));
    const out = v3.normalize(v3.neg(moon.r));
    const across = v3.normalize(v3.cross(out, { x: 0, y: 0, z: 1 }));
    const edge = (outside: number, side: number): { r: Vec3; v: Vec3 } => ({ r: v3.add(moon.r, v3.add(v3.scale(out, soi + outside), v3.scale(across, side))), v: v3.add(moon.v, v3.add(v3.scale(out, -900), v3.scale(across, 1200))) });
    configs.push(
      config('a sphere-of-influence edge', earth, 'earth', [
        ['alpha', 7, edge(2500, 0), PILOT],
        ['bravo', 7, edge(2500, 600), null],
        ['charlie', 7, edge(2900, -1500), null],
      ]),
    );
    // The star's sphere, where the island integrates offsets from a reference orbit.
    const starId = star.system.starId;
    const muStar = star.system.body(starId).mu;
    for (const [name, dist] of [
      ['the star at 1 AU', AU],
      ['the star at 30 AU', 30 * AU],
    ] as const) {
      configs.push(
        config(name, star, starId, [
          ['alpha', 4, orbitAt(muStar, dist), PILOT],
          ['bravo', 7, orbitAt(muStar, dist, { x: 0, y: 150, z: 0 }), null],
          ['charlie', 7, orbitAt(muStar, dist, { x: 0, y: -900, z: 40 }), null],
          ['delta', 7, orbitAt(muStar, dist, { x: 500, y: 2600, z: 0 }), null],
        ]),
      );
    }
  }, 120_000);

  const SEEDS = Number(process.env.DECODED_SEEDS ?? 3);
  const CALLS = Number(process.env.DECODED_CALLS ?? 130);

  it(`${SEEDS} seeded sequences of ${CALLS} calls in each of seven configurations: decoded after every call, every decoded island answers every later call as the island that was never encoded`, () => {
    const all = tally();
    const lines: string[] = [];
    const differences: string[] = [];
    for (const cfg of configs) {
      const t = tally();
      for (let seed = 1; seed <= SEEDS; seed++) {
        // (Every sequence is run, whatever an earlier one found: the first difference of each is said.)
        try {
          sequence(cfg, seed, CALLS, t);
        } catch (e) {
          differences.push(e instanceof Error ? e.message : String(e));
        }
      }
      lines.push(`${cfg.name}: ${t.points} decode points (${t.armedPoints} with an Armed member, ${t.mixedPoints} beside an integrated one), ${t.calls} calls compared, ${advancesOf(t)}, ${t.kinds.size} kinds of call`);
      if (differences.length > 0) continue;
      // Every configuration meets the Armed tier at its decode points, and rails advances that end before their target.
      expect(t.armedPoints, cfg.name).toBeGreaterThan(SEEDS * 10);
      expect(t.short, cfg.name).toBeGreaterThan(0);
      all.points += t.points;
      all.calls += t.calls;
      all.mixedPoints += t.mixedPoints;
      for (const k of t.kinds) all.kinds.add(k);
    }
    tell(`decoded islands, the sequences (${SEEDS} seeds of ${CALLS} calls, audit ${AUDIT ? 'on' : 'off'}):\n  ${lines.join('\n  ')}\n  kinds of call: ${[...all.kinds].sort().join(', ')}\n  differences: ${differences.length}${differences.map((d) => `\n    ${d.split('\n')[0]!.slice(0, 400)}`).join('')}`);
    expect(differences.join('\n\n')).toBe('');
    expect(all.mixedPoints).toBeGreaterThan(SEEDS * 20);
    // Every kind of call the generator has was made.
    for (const k of ['step', 'advance', 'add', 'addValue:call', 'addValue:op', 'outside', 'guest', 'join', 'park', 'remove', 'settle', 'margins', 'pose', 'outcome', 'pair', 'terrain', 'hint']) expect(all.kinds.has(k), k).toBe(true);
    for (const k of ['controls', 'command', 'seat', 'helm', 'timer', 'reservation', 'rate', 'mergeAt', 'add', 'remove', 'destruct']) expect([...all.kinds].some((x) => x.startsWith(`input:${k}`)), `input ${k}`).toBe(true);
    expect([...all.kinds].some((x) => x.endsWith(' ahead'))).toBe(true);
  }, 3_600_000);

  it(`the state copy on a ring over ${SEEDS} seeded sequences of ${CALLS} calls in each of seven configurations: rolled back after every call and given the calls again, the island is the island decoded from its bytes of that point at every call`, () => {
    const lines: string[] = [];
    const differences: string[] = [];
    const all: RingTally = { rollbacks: 0, inPlace: 0, decoded: 0, calls: 0 };
    for (const cfg of configs) {
      const t: RingTally = { rollbacks: 0, inPlace: 0, decoded: 0, calls: 0 };
      for (let seed = 1; seed <= SEEDS; seed++) {
        try {
          rollbacks(cfg, seed, CALLS, t);
        } catch (e) {
          differences.push(e instanceof Error ? e.message : String(e));
        }
      }
      lines.push(`${cfg.name}: ${t.rollbacks} rollbacks (${t.inPlace} in place, ${t.decoded} through the bytes of the state's shape), ${t.calls} calls given again beside the decoded island`);
      all.rollbacks += t.rollbacks;
      all.inPlace += t.inPlace;
      all.decoded += t.decoded;
      all.calls += t.calls;
    }
    tell(`the state copy on a ring, the sequences (${SEEDS} seeds of ${CALLS} calls):\n  ${lines.join('\n  ')}\n  differences: ${differences.length}${differences.map((d) => `\n    ${d.split('\n')[0]!.slice(0, 400)}`).join('')}`);
    console.log(`the state copy on a ring over the island's fuzz sequences: ${all.rollbacks} rollbacks (${all.inPlace} in place, ${all.decoded} through the bytes of the state's shape), ${all.calls} calls given again beside the island decoded at that point`);
    expect(differences.join('\n\n')).toBe('');
    expect(all.rollbacks).toBeGreaterThan(SEEDS * 7 * CALLS * 0.8);
    // Both ways back are taken: in place, and through the bytes of a shape a structural call left behind.
    expect(all.inPlace).toBeGreaterThan(all.rollbacks / 2);
    expect(all.decoded).toBeGreaterThan(SEEDS * 7);
  }, 3_600_000);

  const LANDING_CALLS = Number(process.env.DECODED_LANDING_CALLS ?? 26);

  it(`from every point of sequences of ${LANDING_CALLS} calls, in every configuration, a rails advance to each of ${TARGETS.length} targets lands the never-encoded island and the decoded one on the same tick, and they step on alike`, () => {
    const lines: string[] = [];
    const differences: string[] = [];
    for (const cfg of configs) {
      const t = tally();
      for (let seed = 101; seed <= 102; seed++) {
        try {
          landings(cfg, seed, LANDING_CALLS, t);
        } catch (e) {
          differences.push(e instanceof Error ? e.message : String(e));
        }
      }
      lines.push(`${cfg.name}: ${t.points} points (${t.armedPoints} with an Armed member), ${advancesOf(t)}`);
      if (differences.length > 0) continue;
      expect(t.armedPoints, cfg.name).toBeGreaterThan(10);
      expect(t.short, cfg.name).toBeGreaterThan(0);
    }
    tell(`decoded islands, the landings (2 seeds of ${LANDING_CALLS} calls, ${TARGETS.length} targets from every point, audit ${AUDIT ? 'on' : 'off'}):\n  ${lines.join('\n  ')}\n  differences: ${differences.length}${differences.map((d) => `\n    ${d.split('\n')[0]!.slice(0, 400)}`).join('')}`);
    expect(differences.join('\n\n')).toBe('');
  }, 3_600_000);

  // ------------------------------------------------------------------------------ a wreck above its vessel budget

  /**
   * FRAGMENT MERGING IN THE SEQUENCES (contact-docking: `IslandImpl.mergeFragments`; no configuration above is over
   * its vessel budget, so none of them welds): the piloted stack and, 150 m from it, seven apex covers of other
   * wrecks 4 m apart and at rest to each other (in reach of each other for a weld, never in contact), under rules
   * with a vessel budget of FOUR. The first control tick welds the covers down to the budget; every vessel the
   * host puts in after that, and every piece the stack sheds when it is staged, puts the island over its budget
   * again while debris is in reach. (The welds of pieces that TOUCH, the rules' pair budget, are flown beside the
   * decoded island and on the ring in tests/unit/docking/pile.test.ts: what an island tells of members in contact
   * is not state, and a decoded island's reports differ there by rule.)
   */
  function wreckConfig(): Config {
    const s: Setup = { ...earth, deps: { ...earth.deps, rules: wreckRules({}, { islandVesselBudget: 4 }) } };
    const mu = s.system.body('earth').mu;
    const leo = s.system.body('earth').radius + 400_000;
    const at = orbitAt(mu, leo);
    // (The host's quiet mood takes out what stands inside a margin so that the island can coast: the wreckage it leaves.)
    const cfg = config('a wreck above its vessel budget', s, 'earth', [['alpha', 4, at, PILOT]], { maxMembers: 12, stays: (id) => id.startsWith('wreck-') });
    // (Shed under the default rules: an island with a budget of four would weld the pieces as the stack sheds them.)
    const cover = shedPieces(earth)[0]!;
    const adds: Op[] = [];
    for (let k = 0; k < 7; k++) {
      const piece = debrisOf(cover, `wreck-${k}`, v3.zero());
      piece.r = v3.add(at.r, { x: 150 + 4 * (k % 3), y: 4 * Math.floor(k / 3), z: 0 });
      piece.v = v3.clone(at.v);
      adds.push({ k: 'addValue', via: 'call', id: piece.id, bytes: encodeVessel(piece, { defsHash: cfg.defsHash }), bornTick: TICK0 - 300 });
    }
    // (The stack and the covers as the host put them in: integrated, the margins taken.)
    cfg.initial = [cfg.initial[0]!, ...adds, { k: 'margins' }];
    return cfg;
  }

  it(`a wreck above its vessel budget: ${SEEDS} seeded sequences of ${CALLS} calls that WELD (decoded after every call, every decoded island answers every later call as the island that was never encoded), and the state copy's ring over the same sequences, across the welds`, () => {
    const cfg = wreckConfig();
    const t = tally();
    const ring: RingTally = { rollbacks: 0, inPlace: 0, decoded: 0, calls: 0 };
    const differences: string[] = [];
    for (let seed = 1; seed <= SEEDS; seed++) {
      try {
        sequence(cfg, seed, CALLS, t);
        rollbacks(cfg, seed, CALLS, ring);
      } catch (e) {
        differences.push(e instanceof Error ? e.message : String(e));
      }
    }
    const line = `a wreck above its vessel budget (${SEEDS} seeds of ${CALLS} calls): ${t.welds} welds in ${t.weldCalls} calls, ${t.points} decode points, ${t.calls} calls compared; the ring: ${ring.rollbacks} rollbacks (${ring.inPlace} in place, ${ring.decoded} through the bytes of the state's shape), ${ring.calls} calls given again beside the decoded island; differences: ${differences.length}`;
    tell(`${line}${differences.map((d) => `\n    ${d.split('\n')[0]!.slice(0, 400)}`).join('')}`);
    console.log(line);
    expect(differences.join('\n\n')).toBe('');
    // Every sequence welds at its first control tick (seven covers and the stack over a budget of four), and later ones do again.
    expect(t.welds).toBeGreaterThanOrEqual(SEEDS * 4);
    expect(t.weldCalls).toBeGreaterThan(SEEDS);
    expect(ring.decoded).toBeGreaterThan(SEEDS);
  }, 3_600_000);

  // ------------------------------------------------------------------------------ the cases, each by itself

  /** The islands of a case: the one that was never encoded, and the one decoded from it now. */
  const both = (rig: Rig): [Rig, Rig] => [rig, decoded(rig)];

  it('seed 412 of the island fuzzer, at the island\'s level: the tier empties between two test ticks, the island coasts past the tick of the sweep that was due, copies are armed again between two test ticks: the next advance lands where the decoded island\'s does', () => {
    const cfg = configs[0]!;
    const mu = earth.system.body('earth').mu;
    const leo = earth.system.body('earth').radius + 400_000;
    const rig = newRig(cfg);
    const { island, far } = rig;
    const place = (id: string, offset: Vec3): Craft => {
      const a = island.stateOf('s2')!;
      return { id, stages: 7, r: v3.add(a.r, offset), v: v3.clone(a.v) };
    };
    island.add(build(cfg, { id: 's2', stages: 7, ...orbitAt(mu, leo) }), { pilot: PILOT, attended: true });
    island.add(build(cfg, place('s3', { x: 0, y: 900, z: 0 })));
    island.settle('s2');
    island.settle('s3');
    island.refreshMargins();
    expect(island.tierOf('s3')).toBe('armed');
    // The schedule sweeps, and holds the tick of its next sweep (minutes ahead).
    island.advanceTo(TICK0 + 2400);
    expect(island.counters.armedSweeps).toBeGreaterThan(0);
    // The copies of the clock are released (a jump): the tier is empty, and the island coasts on, far past that tick, to a tick between two tests.
    expect(far.receive(island, 's3', rig.order++)).not.toBeNull();
    const jump = Math.floor((TICK0 + 120 * 1800) / TEST_TICKS) * TEST_TICKS + 4;
    while (island.tick < jump) island.advanceTo(jump);
    // The copies come back on their conics, with two more that stand inside each other's margin, and are armed there.
    for (const [id, offset] of [
      ['s6', { x: 0, y: -1400, z: 0 }],
      ['s7', { x: 0, y: 2000, z: 0 }],
    ] as const) {
      far.add(build(cfg, place(id, offset)), 'earth', island.tick, { bornTick: island.tick, revision: 0, orbit: null, railsEvent: null, order: rig.order++ });
    }
    for (const id of ['s3', 's6', 's7']) expect(far.release(island, id, island.tick)).not.toBeNull();
    island.refreshMargins();
    island.step();
    far.add(build(cfg, place('s0', { x: 0, y: 2000 + 120, z: 0 })), 'earth', island.tick, { bornTick: island.tick, revision: 0, orbit: null, railsEvent: null, order: rig.order++ });
    expect(far.release(island, 's0', island.tick)).not.toBeNull();
    island.refreshMargins();
    expect(island.tick % TEST_TICKS).toBe(5);
    expect(['s0', 's3', 's6', 's7'].map((id) => island.tierOf(id))).toEqual(['armed', 'armed', 'armed', 'armed']);
    expect(island.mustIntegrate()).toBe(false);
    // The advance the host asks for: both land on the next test tick, where the two inside a margin leave the tier.
    const [live, twin] = both(rig);
    const to = island.tick + 11;
    const want = answer(live, { k: 'advance', to }, true);
    expect(answer(twin, { k: 'advance', to }, true)).toBe(want);
    expect(live.island.tick).toBe(to - 4);
    expect(live.island.tick % TEST_TICKS).toBe(0);
    expect(['s0', 's7'].map((id) => live.island.integrationCause(id))).toEqual(['margin', 'margin']);
    for (let k = 0; k < 40; k++) expect(answer(twin, { k: 'step' }, true)).toBe(answer(live, { k: 'step' }, true));
  });

  it('a vessel put in at a test tick inside the margin of an Armed member, without `refreshMargins`: the next rails advance does not move either island, and both take the margins there', () => {
    const cfg = configs[0]!;
    const mu = earth.system.body('earth').mu;
    const leo = earth.system.body('earth').radius + 400_000;
    const rig = newRig(cfg);
    const { island } = rig;
    island.add(build(cfg, { id: 'alpha', stages: 7, ...orbitAt(mu, leo) }), { pilot: PILOT, attended: true });
    island.add(build(cfg, { id: 'bravo', stages: 7, ...orbitAt(mu, leo, { x: 0, y: 900, z: 0 }) }));
    island.settle('alpha');
    island.settle('bravo');
    island.refreshMargins();
    island.advanceTo(TICK0 + 600);
    while (island.tick % TEST_TICKS !== 0) island.step();
    expect(island.tierOf('bravo')).toBe('armed');
    const b = island.stateOf('bravo')!;
    island.add(build(cfg, { id: 'charlie', stages: 7, r: v3.add(b.r, { x: 0, y: 90, z: 0 }), v: v3.clone(b.v) }));
    expect(island.mustIntegrate()).toBe(false);
    const [live, twin] = both(rig);
    const from = island.tick;
    const want = answer(live, { k: 'advance', to: from + 600 }, true);
    expect(answer(twin, { k: 'advance', to: from + 600 }, true)).toBe(want);
    expect(live.island.tick).toBe(from);
    expect(live.island.tierOf('bravo')).toBe('full');
    expect(live.island.integrationCause('bravo')).toBe('margin');
    for (let k = 0; k < 40; k++) expect(answer(twin, { k: 'step' }, true)).toBe(answer(live, { k: 'step' }, true));
  });

  it('a hand-over that is put off for a companion that leaves its conic at the landing is made at the landing: nothing of it waits, unwritten, for the next step', () => {
    const cfg = configs[0]!;
    const moonBody = earth.system.body('moon');
    const rig = newRig({ ...cfg, bodyId: 'moon' });
    const { island } = rig;
    // About the Moon: a piece on its way down to the ground, and the attended craft half a second from the edge of the sphere, leaving it.
    const down = moonBody.radius + 30_000;
    island.add(build(cfg, { id: 'a-piece', stages: 7, r: { x: down, y: 0, z: 0 }, v: { x: -300, y: 0.3 * Math.sqrt(moonBody.mu / down), z: 0 } }));
    const edge = moonBody.soiRadius! - 600;
    island.add(build(cfg, { id: 'b-craft', stages: 7, r: { x: 0, y: edge, z: 0 }, v: { x: 0, y: 1200, z: 0 } }), { pilot: PILOT, attended: true });
    island.settle('a-piece');
    island.settle('b-craft');
    expect(island.anchorId).toBe('b-craft');
    expect(island.member('b-craft')!.railsEvent?.kind).toBe('soiExit');
    const ground = island.nextEvent()!;
    expect(ground.vesselId).toBe('a-piece');
    expect(island.member('b-craft')!.railsEvent!.ut).toBeLessThan(ground.ut);
    // The advance lands where the piece leaves its conic; the anchor's crossing lies before it, and the piece is integrated when the anchor's turn comes.
    const report = island.advanceTo(TICK0 + 10_000_000);
    expect(island.tick).toBe(ground.tick);
    expect(island.member('a-piece')!.mode).toBe('integrated');
    // The island has handed over, at the landing, and says so in this report.
    expect(island.bodyId).toBe('earth');
    expect(report.frameChange).toMatchObject({ fromBodyId: 'moon', toBodyId: 'earth' });
    expect(report.events.filter((e) => e.type === 'soiChange').map((e) => e.vesselId).sort()).toEqual(['a-piece', 'b-craft']);
    const [live, twin] = both(rig);
    for (let k = 0; k < 40; k++) {
      const want = answer(live, { k: 'step' }, true);
      expect(answer(twin, { k: 'step' }, true)).toBe(want);
      expect(want).not.toContain('soiChange');
    }
    expect(live.island.bodyId).toBe('earth');
  });
});

// ------------------------------------------------------- an away body whose ground is loaded on demand

/** The site of the away-body flights (a body-fixed direction of Iapetus; that of `lazyBody.test.ts`). */
const SITE: Vec3 = v3.normalize({ x: 0.48, y: -0.6, z: 0.64 });

/**
 * THE STATE A SERVER IS RESTORED IN WHILE A CRAFT IS NEAR THE GROUND OF ANOTHER WORLD. Two flights about Iapetus
 * on the baked tiles, the body served LAZILY (nothing of it in memory until an island holds it): one comes down
 * from 60 km on a path that meets the ground (the island asks for the body, is HELD, goes on when it is in,
 * enters the terrain regime, and a vessel is put in beside it inside the regime), one climbs from inside the
 * regime out of it and, faster than the body's escape speed, out of reach (the body is let go). The host's
 * protocol is the whole of it: `terrainPending` is awaited before every advance and every read; a step asked of
 * an island that is held does nothing and says so. AFTER EVERY CALL, BEFORE THE ISLAND LOOKS AT ANYTHING AGAIN,
 * it is decoded: most copies over the same terrain authority under a policy of their own (each asks for the
 * body, is held and waits as any island), every twentieth over an authority that holds NOTHING; each copy is
 * given the calls that follow and compared after each, once what it needs has been awaited: the return, the
 * tick, the reads, every member's terrain regime and ground, the hash. Skipped without the baked tiles.
 * (A refusal of the authority for its byte budget is not flown here.)
 */
describe.skipIf(!hasTiles('iapetus'))('an island decoded about an away body whose ground is loaded on demand answers as the island that was never encoded', () => {
  let defs: DefLibrary;
  let system: BodySystem;
  let stable: number;
  beforeAll(async () => {
    defs = await loadLibraryOver();
    system = createBodySystem(defs);
    stable = (await terrainOf(defs, 'iapetus', false)).stableHeightAt('iapetus', SITE, 40);
  }, 300_000);

  /**
   * The host's protocol before an advance and before a read: what the island needs is asked for and awaited.
   * While something is in flight the island may be HELD (it needs a body that is not in): a step asked of it
   * then does nothing and says so, which is asked here once each time, to see it said. Returns how often.
   */
  async function awaited(island: Island): Promise<number> {
    let held = 0;
    for (let p = island.terrainPending(); p !== null; p = island.terrainPending()) {
      if (island.terrainHeld()) {
        held++;
        const tick = island.tick;
        const hash = island.hash();
        const refusal = island.step();
        if (!refusal.held || island.tick !== tick || island.hash() !== hash) throw new Error(`an island that is held stepped all the same (tick ${tick} to ${island.tick})`);
      }
      await p;
    }
    const refused = island.terrainRefusal();
    if (refused !== null) throw new Error(`the terrain authority refused: ${refusalText(refused)}`);
    return held;
  }

  /** One call through the protocol; what it returned, and how often the island was held before it. */
  async function through(rig: Rig, op: Op): Promise<{ got: string; held: number }> {
    const held = await awaited(rig.island);
    const got = exec(rig, op);
    if (got !== null && typeof got === 'object' && (got as { held?: boolean }).held === true) throw new Error(`the island is held after what it needs was awaited (${say(op)})`);
    return { got: JSON.stringify(got, plain), held };
  }

  /** What the island says of itself once what it needs has been awaited: the picture of every other test, and every member's terrain regime and ground. Also how often it was held meanwhile. */
  async function seen(rig: Rig): Promise<{ text: string; held: number }> {
    const held = await awaited(rig.island);
    const island = rig.island;
    return { held, text: JSON.stringify({ ...(picture(rig, true) as object), regimes: island.members.map((m) => [m.vessel.id, m.terrainRegime, island.hasGround(m.vessel.id)]) }, plain) };
  }

  interface Flown {
    calls: number;
    points: number;
    compared: number;
    held: number;
    heldDecoded: number;
    fresh: number;
    regime: Set<string>;
    left: Set<string>;
    released: boolean;
    terrain: TerrainAuthority;
  }

  /**
   * A flight: the members at `above` metres over the stable surface of the site with `velocity(up, east, ground)`,
   * then the calls `plan` gives (null: the flight is over). Every difference of a decoded copy throws.
   */
  async function flight(name: string, above: number, velocity: (up: Vec3, east: Vec3, ground: Vec3) => Vec3, plan: (rig: Rig, n: number, f: Flown) => Op | null): Promise<Flown> {
    const terrain = await terrainOf(defs, 'iapetus', true);
    const deps: IslandDeps = { defs, system, terrain, rules: DEFAULT_UNIVERSE_RULES };
    const cfg: Config = { name, s: { defs, system, deps }, bodyId: 'iapetus', frames: new BodyFrames(system, terrain, undefined, DEFAULT_UNIVERSE_RULES.expiry.lostDistance), defsHash: hashLibrary(defs), initial: [], maxMembers: 9, contactRange: 0 };
    const info = system.body('iapetus');
    const up = quat.rotate(system.orientation('iapetus', utOfTick(TICK0)), SITE);
    const r = v3.scale(up, info.radius + stable + above);
    const ground = v3.cross(info.spin, r);
    const east = v3.normalize(ground);
    const v = velocity(up, east, ground);
    const live = newRig(cfg);
    const f: Flown = { calls: 0, points: 0, compared: 0, held: 0, heldDecoded: 0, fresh: 0, regime: new Set(), left: new Set(), released: false, terrain };
    // The pilot's craft, and a second one 900 m to the east that nobody is aboard.
    const first: Op[] = [
      { k: 'add', craft: { id: 'alpha', stages: 7, r, v }, pilot: PILOT },
      { k: 'add', craft: { id: 'bravo', stages: 7, r: v3.addScaled(r, east, 900), v }, pilot: null },
      { k: 'settle', id: 'alpha' },
      { k: 'settle', id: 'bravo' },
      { k: 'margins' },
    ];
    const twins: { rig: Rig; at: number; long: boolean }[] = [];
    let loaded = false;
    for (let n = 0; ; n++) {
      const op = n < first.length ? first[n]! : plan(live, n - first.length, f);
      if (op === null) break;
      const made = await through(live, op);
      f.calls++;
      f.held += made.held;
      for (const twin of twins) {
        const again = await through(twin.rig, op);
        f.heldDecoded += again.held;
        if (again.got !== made.got) throw new Error(`${name}: the island decoded after call ${twin.at} returns from call ${n + 1} (${say(op)}) otherwise than the island that was never encoded:${parting(made.got, again.got)}`);
      }
      // Decoded here, before the island that was never encoded looks at anything again.
      const long = f.points % 20 === 10;
      if (long) f.fresh++;
      twins.push({ rig: decoded(live, long ? { defs, system, terrain: await terrainOf(defs, 'iapetus', true), rules: DEFAULT_UNIVERSE_RULES } : deps), at: n + 1, long });
      f.points++;
      const want = await seen(live);
      f.held += want.held;
      for (const twin of twins) {
        const got = await seen(twin.rig);
        f.heldDecoded += got.held;
        f.compared++;
        if (got.text !== want.text) throw new Error(`${name}: the island decoded after call ${twin.at} is, after call ${n + 1} (${say(op)}), not the island that was never encoded:${parting(want.text, got.text)}`);
      }
      // A copy over the host's own authority goes on for six calls; one over an authority of its own for sixty (it holds the body a second time).
      for (let k = twins.length - 1; k >= 0; k--) {
        const twin = twins[k]!;
        if (n + 1 - twin.at < (twin.long ? 60 : 6)) continue;
        twin.rig.island.dispose();
        twins.splice(k, 1);
      }
      for (const m of live.island.members) {
        if (m.terrainRegime) f.regime.add(m.vessel.id);
        else if (f.regime.has(m.vessel.id)) f.left.add(m.vessel.id);
      }
      if (terrain.bodyLoaded('iapetus')) loaded = true;
      else if (loaded) f.released = true;
    }
    for (const twin of twins) twin.rig.island.dispose();
    const last = live.island.member('alpha');
    const where = last ? `alpha ${Math.round(v3.len(live.island.stateOf('alpha')!.r) - info.radius - stable)} m over the stable surface of the site's height, ${last.mode}, ${String(live.island.integrationCause('alpha'))}, ` : '';
    live.island.dispose();
    tell(`decoded islands, ${name}: ${where}${live.island.tick - TICK0} ticks, ${f.calls} calls, ${f.points} decode points (${f.fresh} over a terrain authority that held nothing), ${f.compared} comparisons, held ${f.held} times (the copies ${f.heldDecoded} times), in the regime: ${[...f.regime].join(', ') || '-'}, out of it again: ${[...f.left].join(', ') || '-'}, the body let go: ${f.released}`);
    return f;
  }

  /** The next call of a host that flies whatever the island allows: a step where a member must be integrated, else a rails advance. */
  const fly = (rig: Rig, span: number): Op => (rig.island.mustIntegrate() ? { k: 'step' } : { k: 'advance', to: rig.island.tick + span });

  it('coming down from 60 km: held for the body its path meets, resumed, into the terrain regime, a vessel put in beside it there', async () => {
    let inRegime = 0;
    let guest = -1;
    const f = await flight(
      'Iapetus, the descent',
      60_000,
      (up, _east, ground) => v3.add(ground, v3.scale(up, -350)),
      (rig, n) => {
        const island = rig.island;
        const alpha = island.member('alpha');
        if (!alpha || n > 2500) return null;
        if (alpha.terrainRegime) inRegime++;
        if (inRegime > 260) return null;
        // Forty calls into the regime a vessel is put in 700 m from the pilot's craft, inside the regime itself; the margins are taken five calls later.
        if (inRegime === 40 && guest < 0) {
          guest = n;
          const s = island.stateOf('alpha')!;
          return { k: 'add', craft: { id: 'charlie', stages: 7, r: v3.add(s.r, v3.scale(v3.normalize(v3.cross(s.r, s.v)), 700)), v: v3.clone(s.v) }, pilot: null };
        }
        if (guest >= 0 && n === guest + 5) return { k: 'margins' };
        return fly(rig, 240);
      },
    );
    expect(f.held).toBeGreaterThan(0);
    expect(f.heldDecoded).toBeGreaterThan(0);
    expect(f.fresh).toBeGreaterThan(3);
    expect([...f.regime].sort()).toEqual(['alpha', 'bravo', 'charlie']);
    expect(f.points).toBeGreaterThan(300);
  }, 1_800_000);

  it('climbing from inside the terrain regime: out of the regime, out of reach of the ground, the body let go', async () => {
    let after = 0;
    const f = await flight(
      'Iapetus, the climb',
      1200,
      // (Faster than the body's escape speed: a craft that would fall back stays within reach of the ground all the way.)
      (up, _east, ground) => v3.add(ground, v3.scale(up, 800)),
      (rig, n, flown) => {
        if (rig.island.members.length === 0 || n > 4000) return null;
        if (flown.released && after++ > 20) return null;
        return fly(rig, n < 700 ? 240 : 2400);
      },
    );
    expect(f.held).toBeGreaterThan(0);
    expect([...f.regime].sort()).toEqual(['alpha', 'bravo']);
    expect([...f.left].sort()).toEqual(['alpha', 'bravo']);
    expect(f.released).toBe(true);
    expect(f.points).toBeGreaterThan(100);
  }, 1_800_000);
});
