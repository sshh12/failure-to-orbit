/**
 * THE TOWNS AND BASES NEAR THE PAGE. The server says once that one came near and that it went (`nearSet`), and how it is built and
 * where its doors stand by documents (./documents.ts). From those this page has the walls its island steps against, the same as the
 * server's, the places people and ships in it are drawn at, and what there is to draw.
 *
 * WHERE A DOOR STANDS is what the island says for a town the island has: whoever walks through it sees it where it stops them. A
 * town farther off, and any for one who only looks on, goes by its state as the server sent it last. Either way it is one law of
 * time, so nothing is sent while a door swings.
 */
import type { FrameRef, Pose } from '@/core/contracts/frames';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { DriveModuleDef } from '@/core/contracts/machines';
import type { JointDrive, SettlementDoc, SettlementModule, SettlementState } from '@/core/contracts/settlement';
import type { PartSnapshot, SimSnapshot } from '@/core/contracts/sim';
import type { StandingSnapshot } from '@/core/contracts/viewer';
import type { PartChannels } from '@/core/contracts/form';
import { driveTime } from '@/core/form/drive';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodySystem } from '@/sim/bodies/bodySystem';
import type { BodyFrames, Island } from '@/sim/island';
import { channelsAt, hasJoint, jointAt } from '@/sim/island/joints';
import { vesselOf } from '@/sim/settlement/anchor';
import { bodyOf, standing, tunnelRings, type Makers, type Standing } from '@/sim/settlement/build';
import { advanceTo, readPower, type Town } from '@/sim/settlement/state';
import { townFrom } from '@/sim/settlement/town';
import type { SettlementBody } from '@/sim/settlement/types';
import { type PartRuntime, structureOf } from '@/sim/vessel';
import { vesselPartSnapshots } from '@/sim/vessel/public';
import type { Documents } from './documents';
import type { Drawn, DrawnFrames } from './frames';
import { placed } from './tracks';

export interface TownsHost {
  documents: Documents;
  makers: Makers;
  system: BodySystem;
  frames: BodyFrames;
  /** The island this page steps, or null. */
  island(): Pick<Island, 'fixtures'> | null;
  now(): number;
  /** The up-time of the picture, ms. */
  up(): number;
  /** The world's own UT at an up-time, s; null: its clock was not told yet. */
  utOf(upMs: number): number | null;
}

/** To a page that comes back the server says within this, ms, what is near: a town it does not name by then is not. */
const NAMED_WITHIN_MS = 10_000;
/** The charge of a town is looked at this often, ms: its lamps go out at dusk and nobody sees by the second when. */
const POWER_EVERY_MS = 5000;
/** So many ways of being built are kept made. */
const KINDS = 256;
/** Steps of the light of a lamp that can be told apart. */
const LIGHT_STEPS = 64;

/** What modules that are built alike have in common. */
interface Kind {
  parts: readonly PartSnapshot[];
  /** The channels of each part as `parts` has them. */
  rest: readonly (readonly number[])[];
  radius: number;
  /** Where the axes of `parts` stand in those of the module. */
  origin: Pose;
}

type Channels = StandingSnapshot['channels'];

interface Shown {
  module: SettlementModule;
  standing: Standing;
  kind: Kind;
  /** In the axes of the body. */
  p: Vec3;
  q: Quat;
  /** All of its entry that does not go with its body. Never written into: it is another one when something changed. */
  entry: Omit<StandingSnapshot, 'poseRoot'>;
  /** The tick from which its joints stand still. */
  until: number;
}

interface Seen {
  doc: SettlementDoc;
  shown: Shown[];
  at: Map<string, number>;
  drives: readonly JointDrive[] | null;
  /** Joints are where they are at this tick of the drives' clock. */
  tick: number;
  town: Town | null;
  /** What the server said last, and the same as it has gone on since. */
  said: SettlementState | null;
  state: SettlementState | null;
  powerAtMs: number;
}

/** A part of something that is no vessel and stands on a body. */
export interface Stood {
  body: string;
  /** In the axes of the body. */
  at: Pose;
  part: PartRuntime;
  channels: PartChannels | null;
}

const NOTHING: readonly StandingSnapshot[] = [];
const NO_DRIVES: readonly JointDrive[] = [];
const NO_CHANNELS: Channels = {};

export class Towns {
  /** What the server says is near; and since when, ms, it is to be said anew. */
  private readonly told = new Map<string, number | null>();
  /** What documents are held of. */
  private readonly held = new Set<string>();
  private readonly seen = new Map<string, Seen>();
  private readonly kinds = new Map<string, Kind>();
  private last: { ut: number; epoch: number; towns: readonly string[]; things: readonly StandingSnapshot[] } | null = null;

  constructor(private readonly host: TownsHost) {}

  // ---------------------------------------------------------------------------------------- what the server says

  came(id: string, revision: number): void {
    const { documents } = this.host;
    this.told.set(id, null);
    this.held.add(id);
    const newest = documents.newest(id)?.revision ?? -1;
    if (newest > revision) documents.doubt(id);
    else if (newest < revision) documents.need('settlement', id, revision);
    documents.need('settlementState', id, 0);
  }

  gone(id: string): void {
    this.told.delete(id);
  }

  /** Whatever is still near is said again. */
  saidAnew(): void {
    for (const id of this.told.keys()) this.told.set(id, this.host.now());
  }

  /** What is out of sight goes, unless the island stands on it. */
  prune(): void {
    if (this.held.size === 0) return;
    for (const [id, sinceMs] of this.told) if (sinceMs !== null && this.host.now() - sinceMs > NAMED_WITHIN_MS) this.told.delete(id);
    for (const id of this.held) {
      if (this.inUse(id)) continue;
      this.held.delete(id);
      this.seen.delete(id);
      this.host.documents.letGo(id);
    }
    if (this.held.size === 0) this.kinds.clear();
  }

  inUse(id: string): boolean {
    return this.told.has(id) || this.fixture(id) !== undefined;
  }

  /** What there is to stand on of a town, as an island asks for it (`IslandDeps.settlements`). */
  readonly body = (id: string, revision: number): SettlementBody | null => {
    this.held.add(id);
    return this.host.documents.body(id, revision);
  };

  private fixture(id: string): Island['fixtures'][number] | undefined {
    return this.host.island()?.fixtures.find((f) => f.id === id);
  }

  // ------------------------------------------------------------------------------------------------ what stands

  /** The modules of every town here at the time of a snapshot. */
  at(s: SimSnapshot): readonly StandingSnapshot[] {
    const towns = [...this.held].filter((id) => this.inUse(id) && this.host.documents.newest(id) !== null);
    if (towns.length === 0) return NOTHING;
    let changed = false;
    for (const id of towns) changed = this.look(id, s.ut * TICKS_PER_SECOND) || changed;
    const { last } = this;
    if (!changed && last !== null && last.ut === s.ut && last.epoch === s.frame.epoch && last.towns.length === towns.length && towns.every((id, i) => id === last.towns[i])) return last.things;
    const things: StandingSnapshot[] = [];
    for (const id of towns) {
      const { doc, shown } = this.seen.get(id)!;
      const b = s.bodies.find((x) => x.id === doc.body);
      if (b === undefined) continue;
      for (const { p, q, entry } of shown) things.push({ ...entry, poseRoot: { p: v3.add(b.rRoot, quat.rotate(b.qFixedToRoot, p)), q: quat.mul(b.qFixedToRoot, q) } });
    }
    this.last = { ut: s.ut, epoch: s.frame.epoch, towns, things };
    return things;
  }

  /** A part of a module at a tick, in the axes of its body, and how its joints stand; null: it is of no town here. */
  partAt(ref: Extract<FrameRef, { kind: 'part' }>, viewTick: number): Stood | null {
    for (const id of this.held) {
      const doc = this.host.documents.newest(id);
      if (doc === null || !this.inUse(id)) continue;
      let seen = this.seen.get(id);
      if (seen?.doc !== doc) seen = this.build(id, doc);
      const k = seen.at.get(ref.craft);
      if (k === undefined) continue;
      const { module } = seen.shown[k]!;
      const part = seen.shown[k]!.standing.parts.find((p) => p.instanceId === ref.part);
      if (part === undefined) return null;
      const { drives, tick } = this.drivesOf(id, viewTick);
      const turn = quat.fromTuple(module.q);
      const at = { p: v3.add(v3.fromTuple(module.p), quat.rotate(turn, part.pos)), q: quat.normalize(quat.mul(turn, part.rot)) };
      return { body: doc.body, at, part, channels: channelsAt(part, tick, { craft: ref.craft, drives }) };
    }
    return null;
  }

  /** Where a part of a module is drawn, or a piece of it that moves by itself; null: it is of no town here. */
  placeOf(ref: Extract<FrameRef, { kind: 'part' }>, places: DrawnFrames): Drawn | null {
    const on = this.partAt(ref, places.tick);
    if (on === null) return null;
    const { body, at, part, channels } = on;
    const m = placed(places.bodyAt(body, places.tick), { ...jointAt(part, at, hasJoint(part, ref.joint) ? ref.joint : undefined, channels), v: v3.zero(), w: v3.zero() });
    return { bodyId: body, state: { o: m.p, r: m.q, v: m.v, w: m.w } };
  }

  // ------------------------------------------------------------------------------------------------- made ready

  /** The entries of a town as they are now. True: one of them is another than before. */
  private look(id: string, viewTick: number): boolean {
    const doc = this.host.documents.newest(id)!;
    let seen = this.seen.get(id);
    const built = seen?.doc !== doc;
    if (seen === undefined || built) seen = this.build(id, doc);
    const moved = this.move(id, seen, viewTick);
    return this.charge(id, seen) || moved || built;
  }

  private build(id: string, doc: SettlementDoc): Seen {
    const { makers } = this.host;
    const before = this.seen.get(id);
    const body = bodyOf(doc, makers);
    const all = new Map(doc.modules.map((m) => [m.craft, standing(m, makers)]));
    const shown = doc.modules.flatMap((module, i): Shown[] => {
      const own = all.get(module.craft)!;
      if (own.parts.length === 0) return [];
      const { key } = body.modules[i]!;
      const was = before?.shown[before.at.get(module.craft) ?? -1];
      if (was?.module === module && was.entry.revision === key) return [was];
      const kind = this.kindOf(own, doc.body);
      const turn = quat.fromTuple(module.q);
      const { origin } = kind;
      const tunnels = doc.links.flatMap((l) => {
        const far = l.join === 'flex' && l.a.craft === module.craft ? all.get(l.b.craft) : undefined;
        const rings = far === undefined ? null : tunnelRings(own, far, l);
        return rings === null ? [] : [rings.map((ring) => ring.map((x) => quat.rotateInv(origin.q, v3.sub(x, origin.p))))];
      });
      const radius = Math.max(kind.radius, ...tunnels.flat(2).map(v3.len));
      const entry: Shown['entry'] = {
        craft: module.craft, settlement: id, vehicleId: module.vehicle, body: doc.body, radius, parts: kind.parts, channels: NO_CHANNELS, revision: key,
        name: module.name, owner: module.owner, ...(module.paint ? { paint: module.paint } : {}), ...(tunnels.length > 0 ? { tunnels } : {}),
        ...(was?.entry.power !== undefined ? { power: was.entry.power } : {}),
      };
      return [{ module, standing: own, kind, p: v3.add(v3.fromTuple(module.p), quat.rotate(turn, origin.p)), q: quat.normalize(quat.mul(turn, origin.q)), entry, until: -Infinity }];
    });
    const seen: Seen = { doc, shown, at: new Map(shown.map((x, i) => [x.module.craft, i])), drives: null, tick: -Infinity, town: null, said: null, state: null, powerAtMs: -Infinity };
    this.seen.set(id, seen);
    return seen;
  }

  private kindOf(own: Standing, body: string): Kind {
    const { module, parts, sets } = own;
    const name = JSON.stringify([module.vehicle, module.design ?? null, module.parts]);
    let kind = this.kinds.get(name);
    if (kind === undefined) {
      if (this.kinds.size >= KINDS) this.kinds.clear();
      const vessel = vesselOf(module, body, this.host.makers);
      const [first] = parts;
      const rest: number[][] = [];
      const snapshots = vesselPartSnapshots(vessel).map((s, i) => {
        const channels = channelsAt(parts[i]!, 0, { craft: module.craft, drives: [] });
        rest.push(channels === null ? [] : Array.from(channels.values));
        return channels === null ? s : { ...s, channels };
      });
      const radius = Math.max(structureOf(vessel).boundingRadius, ...sets.map((x) => v3.dist(x.p, first!.pos) + reachOf(x)));
      this.kinds.set(name, (kind = { parts: snapshots, rest, radius, origin: { p: first!.pos, q: first!.rot } }));
    }
    return kind;
  }

  /** The drives of a town and the tick they are read at. */
  private drivesOf(id: string, viewTick: number): { drives: readonly JointDrive[]; tick: number } {
    const fixture = this.fixture(id);
    if (fixture !== undefined) return { drives: fixture.drives, tick: viewTick };
    const state = this.host.documents.state(id);
    return { drives: state === null ? NO_DRIVES : inTicks(state), tick: (this.host.up() * TICKS_PER_SECOND) / 1000 };
  }

  private move(id: string, seen: Seen, viewTick: number): boolean {
    const { drives, tick } = this.drivesOf(id, viewTick);
    const others = drives !== seen.drives;
    const before = seen.tick;
    seen.drives = drives;
    seen.tick = tick;
    let changed = false;
    seen.shown.forEach((x, k) => {
      if (!others && Math.min(tick, before) >= x.until) return;
      const own = drives.filter((d) => d.key.craft === x.module.craft);
      const until = Math.max(-Infinity, ...own.map((d) => endOf(d, x.standing)));
      const channels = own.length === 0 ? NO_CHANNELS : channelsOf(x, own, tick);
      const same = alike(channels, x.entry.channels);
      if (same && until === x.until) return;
      seen.shown[k] = { ...x, until, entry: same ? x.entry : { ...x.entry, channels } };
      changed ||= !same;
    });
    return changed;
  }

  /** What the lamps of each module get. */
  private charge(id: string, seen: Seen): boolean {
    const { documents, now, up, utOf, makers: make, system, frames } = this.host;
    const said = documents.state(id);
    if (said === null || seen.doc.site === null || utOf(up()) === null) return false;
    if (said === seen.said && now() - seen.powerAtMs < POWER_EVERY_MS) return false;
    if (said !== seen.said) seen.state = seen.said = said;
    seen.powerAtMs = now();
    seen.town ??= townFrom(seen.doc, { make, system, frames, utOf: (upMs) => utOf(upMs) ?? 0 });
    const { town } = seen;
    const upMs = Math.max(up(), said.upMs);
    seen.state = advanceTo(town, seen.state!, upMs);
    const power = new Map<string, number>();
    for (const net of readPower(town, seen.state, upMs)) for (const z of net.zones) power.set(town.rooms.zones[z]!.craft, Math.round(net.served.light * LIGHT_STEPS) / LIGHT_STEPS);
    let changed = false;
    seen.shown.forEach((x, k) => {
      const own = power.get(x.module.craft);
      if (own === undefined || own === x.entry.power) return;
      seen.shown[k] = { ...x, entry: { ...x.entry, power: own } };
      changed = true;
    });
    return changed;
  }
}

/** How far from the origin of a part its solids can come, however its joints stand: all that lies between them end to end. */
function reachOf({ of, set }: Standing['sets'][number]): number {
  const joints = of.def.form?.joints ?? [];
  let most = 0;
  for (const g of set.groups) {
    if (g.pieces.length === 0) continue;
    const b = g.tree.bounds;
    let far = Math.hypot(...[0, 1, 2].map((k) => Math.max(Math.abs(b[k]!), Math.abs(b[k + 3]!))));
    for (let j = joints[g.joint - 1]; j !== undefined; ) {
      const { at, type, range, parent } = j;
      far += Math.hypot(...at) + (type === 'slide' && range ? Math.max(...range.map(Math.abs)) : 0);
      j = joints.find((x) => x.id === parent);
    }
    most = Math.max(most, far);
  }
  return most;
}

/** The tick a joint has arrived at. */
function endOf(d: JointDrive, { parts }: Standing): number {
  if (d.from === d.to || !('tick' in d.at)) return -Infinity;
  const def = parts.find((p) => p.instanceId === d.key.part)?.def.modules.find((m): m is DriveModuleDef => m.type === 'drive' && m.joint === d.joint);
  return def === undefined ? -Infinity : d.at.tick + driveTime(d, def.soft) * TICKS_PER_SECOND;
}

function channelsOf({ standing: { parts }, kind }: Shown, drives: readonly JointDrive[], tick: number): Channels {
  const out: Record<string, readonly number[]> = {};
  parts.forEach((part, i) => {
    if (!drives.some((d) => d.key.part === part.instanceId)) return;
    const values = Array.from(channelsAt(part, tick, { craft: drives[0]!.key.craft, drives })?.values ?? []);
    if (values.some((x, k) => x !== kind.rest[i]![k])) out[part.instanceId] = values;
  });
  return out;
}

function alike(a: Channels, b: Channels): boolean {
  const names = Object.keys(a);
  return names.length === Object.keys(b).length && names.every((n) => b[n] !== undefined && a[n]!.every((x, i) => x === b[n]![i]));
}

const counted = new WeakMap<SettlementState, readonly JointDrive[]>();
/** The drives of a state with their starts in ticks of up-time. */
function inTicks(state: SettlementState): readonly JointDrive[] {
  let drives = counted.get(state);
  if (drives === undefined) counted.set(state, (drives = state.drives.map((d) => ('upMs' in d.at ? { ...d, at: { tick: (d.at.upMs * TICKS_PER_SECOND) / 1000 } } : d))));
  return drives;
}
