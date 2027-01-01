/**
 * WHAT IN A TOWN CAN BE USED OR READ: where its doors stand, what is in its tanks, its charge, its air. A town is never stepped. Its
 * state is true up to `upMs`, and everything later follows from it alone (`advanceTo`), the same on the server and in a client, in
 * one go or in many; a town nobody has visited for a year is brought up to now from one sunrise to the next.
 *
 * Amounts that are as built are not written down: a tank as its module's document says, a full battery, a room at its nominal
 * pressure, a door where it was left.
 */
import type { JointDrive, SettlementModule, SettlementState } from '@/core/contracts/settlement';
import type { ResourceId } from '@/core/contracts/defs';
import type { PartKey, SettlementId } from '@/core/contracts/ids';
import type { Berth, Linear, Passage } from '@/core/contracts/assembly';
import { quat } from '@/core/math/quat';
import { DEG, wrapPi } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { advanceAir, airPlans, holeArea, relayAir, type AirPlan, type AirRun, type AirWorld } from '@/sim/assembly/air';
import { lineAt, UP_TIME } from '@/sim/assembly/linear';
import { wholeMix } from '@/sim/assembly/flow';
import { advancePower, generated, groundDaylight, hasPower, powerFrom, powerPlans, served, wanted, type Daylight, type LoadGroup, type PowerPlan } from '@/sim/assembly/power';
import { airWays, shutBy, type AirWays } from '@/sim/assembly/reach';
import type { Assembly, Gate, ReachInput } from '@/sim/assembly/types';
import { AU, type BodySystem } from '@/sim/bodies';
import type { PartRuntime } from '@/sim/vessel/types';

export interface TownParts {
  assembly: Assembly;
  /** Who is at its ports, on whatever clock: behind the door there is a room and not the open. When one comes or goes the town is made anew and takes over its state (`carryOver`). */
  berths: readonly Berth[];
  air: AirWorld;
  /** The sun over the town, by up-time. */
  daylight: Daylight;
  /** The law every joint moves by: where a drive has it at an up-time, and from when on it stands. */
  joints: { at(drive: JointDrive, upMs: number): number; still(drive: JointDrive): number };
  /** 0 whole .. 1 lost. */
  damage(part: PartRuntime): number;
}

interface Place {
  p: PartRuntime;
  key: PartKey;
}

/** A town as its state reads it. Made once for each revision. */
export interface Town extends TownParts {
  readonly places: ReadonlyMap<string, Place>;
  readonly power: readonly PowerPlan[];
  /** The rooms with every door open: their order, sizes and names. */
  readonly rooms: AirWays;
  /** What feeds a room: kg/s, and the network it runs on; null = it runs on what it has of its own. */
  readonly feeds: readonly { zone: number; supply: number; net: PowerPlan | null }[];
}

const nameOf = (key: PartKey): string => `${key.craft}/${key.part}`;
const sameKey = (a: PartKey, b: PartKey): boolean => a.part === b.part && a.craft === b.craft;

export function makeTown(parts: TownParts): Town {
  const { assembly, berths } = parts;
  const places = new Map<string, Place>();
  for (const p of assembly.parts) {
    const key = { craft: assembly.crafts[p.craft]!.craftId, part: p.instanceId };
    places.set(nameOf(key), { p, key });
  }
  const open: ReachInput = { assemblies: [assembly], berths, shut: () => false };
  const power = powerPlans(open);
  const rooms = airWays(open);
  const netOf = new Map<number, PowerPlan>();
  for (const n of power) for (const z of n.zones) netOf.set(z, n);
  // (Rooms and networks number the zones alike: both go through the parts in their order.)
  const feeds = rooms.zones.flatMap((z, zone) => {
    const { p } = places.get(nameOf(z))!;
    return p.def.modules.flatMap((m, k) => {
      const s = p.modules[k];
      return m.type === 'air' && m.zone === z.zone && s?.type === 'air' && s.on ? [{ zone, supply: m.supply, net: m.own > 0 ? null : (netOf.get(zone) ?? null) }] : [];
    });
  });
  return { ...parts, places, power, rooms, feeds };
}

// ------------------------------------------------------------------------------------------------ doors

/** How far a joint can go from where it is drawn, in its own unit. */
function wayOf(p: PartRuntime, joint: string): number {
  const range = p.def.form?.joints.find((j) => j.id === joint)?.range;
  return range === undefined ? 1 : Math.max(Math.abs(range[0]), Math.abs(range[1]));
}

/** Where a joint is that no drive of the state names: where its module left it. */
function restOf(p: PartRuntime, joint: string): number {
  const k = p.def.modules.findIndex((m) => m.type === 'drive' && m.joint === joint);
  const s = p.modules[k];
  return s?.type === 'drive' ? s.to : 0;
}

const driveOf = (state: SettlementState, key: PartKey, joint: string): JointDrive | undefined => state.drives.find((d) => d.joint === joint && sameKey(d.key, key));

/** Where a joint stands, in its own unit. */
export function jointAt(town: Town, state: SettlementState, key: PartKey, joint: string, upMs: number): number {
  const place = town.places.get(nameOf(key));
  if (place === undefined) return 0;
  const drive = driveOf(state, key, joint);
  return drive === undefined ? restOf(place.p, joint) : town.joints.at(drive, upMs);
}

const jointOfGate = (town: Town, gate: Gate): { place: Place; joint: string } | null => {
  const place = town.places.get(nameOf(gate));
  const joint = place?.p.def.form?.doors.find((d) => d.id === gate.item)?.joint;
  return place === undefined || joint === null || joint === undefined ? null : { place, joint };
};

/** How far a door or valve stands open now, 0..1. One without a joint always does. */
export function openness(town: Town, state: SettlementState, upMs: number): (gate: Gate) => number {
  return (gate) => {
    const g = jointOfGate(town, gate);
    return g === null ? 1 : Math.abs(jointAt(town, state, g.place.key, g.joint, upMs)) / wayOf(g.place.p, g.joint);
  };
}

/** The graph of a town for one passage, doors as they stand now. */
export function townReach(town: Town, state: SettlementState, passage: Passage, upMs: number): ReachInput {
  const input: ReachInput = { assemblies: [town.assembly], berths: town.berths, shut: shutBy(passage, openness(town, state, upMs)) };
  return passage === 'walk' ? { ...input, pressure: (zone) => pressureAt(town, state, zone, zone.zone, upMs) } : input;
}

// ------------------------------------------------------------------------------------------------ air

const entryOf = (state: SettlementState, z: { craft: string; part: string; zone: string }): Linear | undefined => state.air.find((a) => a.item === z.zone && sameKey(a.zone, z))?.pressure;

/** Pa in a room; what holds no pressure has that of outside. */
export function pressureAt(town: Town, state: SettlementState, key: PartKey, zone: string, upMs: number): number {
  const room = town.places.get(nameOf(key))?.p.def.form?.zones.find((z) => z.id === zone);
  if (room === undefined || !room.sealed) return town.air.outside;
  const line = entryOf(state, { ...key, zone });
  return line === undefined ? town.air.nominal : lineAt(line, UP_TIME, upMs);
}

/** For the air a door is open from the moment it stirs until it has shut: a gap is a gap. */
function airShut(town: Town, state: SettlementState, upMs: number): ReachInput['shut'] {
  return shutBy('air', (gate) => {
    const g = jointOfGate(town, gate);
    if (g === null) return 1;
    const drive = driveOf(state, g.place.key, g.joint);
    if (drive !== undefined && drive.from !== drive.to && upMs < town.joints.still(drive)) return 1;
    return Math.abs(drive === undefined ? restOf(g.place.p, g.joint) : drive.to) / wayOf(g.place.p, g.joint);
  });
}

const waysAt = (town: Town, state: SettlementState, upMs: number): AirWays => airWays({ assemblies: [town.assembly], berths: town.berths, shut: airShut(town, state, upMs) });

/** The rooms as they hang together at `upMs`; `alive`: whether a network has any power. */
function roomsAt(town: Town, state: SettlementState, upMs: number, alive: (net: PowerPlan) => boolean): AirPlan[] {
  const made = new Map<number, number>();
  for (const f of town.feeds) if (f.net === null || alive(f.net)) made.set(f.zone, (made.get(f.zone) ?? 0) + f.supply);
  return airPlans(
    waysAt(town, state, upMs),
    (z) => holeArea(town.damage(town.places.get(nameOf(town.rooms.zones[z]!))!.p)),
    (z) => made.get(z) ?? 0,
  );
}

const linesOf = (town: Town, state: SettlementState): Linear[] => town.rooms.zones.map((z) => entryOf(state, z) ?? { value: town.air.nominal, rate: 0, at: { upMs: state.upMs } });

/** Only what is not as it should be is written down. */
function airEntries(town: Town, lines: readonly Linear[]): SettlementState['air'] {
  return town.rooms.zones.flatMap((z, i) => {
    const pressure = lines[i]!;
    return !town.rooms.rooms[i]!.sealed || (pressure.rate === 0 && pressure.value === town.air.nominal) ? [] : [{ zone: { craft: z.craft, part: z.part }, item: z.zone, pressure }];
  });
}

const runOf = (town: Town, plans: AirRun['plans']): AirRun => ({ world: town.air, clock: UP_TIME, volume: (z) => town.rooms.rooms[z]!.volume, plans });

/** The doors that stand open around the rooms of a part: those to shut when its wall is holed. */
export function openDoors(town: Town, state: SettlementState, key: PartKey, upMs: number): { key: PartKey; joint: string }[] {
  const out = new Map<string, { key: PartKey; joint: string }>();
  for (const w of waysAt(town, state, upMs).between) {
    if (!sameKey(town.rooms.zones[w.a]!, key) && !sameKey(town.rooms.zones[w.b]!, key)) continue;
    for (const gate of w.gates) {
      const g = jointOfGate(town, gate);
      if (g !== null) out.set(`${nameOf(gate)}/${g.joint}`, { key: g.place.key, joint: g.joint });
    }
  }
  return [...out.values()];
}

// ------------------------------------------------------------------------------------------------ power

/** A network is written down under its first battery; one without has nothing to write. */
const chargeOf = (state: SettlementState, net: PowerPlan): SettlementState['power'][number] | undefined => {
  const first = net.batteries[0];
  return first === undefined ? undefined : state.power.find((e) => sameKey(e.zone, first));
};

const chargeAt = (town: Town, state: SettlementState, net: PowerPlan, upMs: number): number => {
  const entry = chargeOf(state, net);
  return entry === undefined ? net.capacity : lineAt(entry.stored, UP_TIME, upMs, 0, net.capacity);
};

const liveAt = (town: Town, state: SettlementState, upMs: number): ((net: PowerPlan) => boolean) => {
  return (net) => hasPower(net, chargeAt(town, state, net, upMs), town.daylight(upMs).share);
};

/** What the panel says of a network: kJ, kW, and what each group of loads gets of what it asks for. */
export interface PowerReading {
  zones: readonly number[];
  stored: number;
  capacity: number;
  generated: number;
  wanted: number;
  served: Record<LoadGroup, number>;
}
export function readPower(town: Town, state: SettlementState, upMs: number): PowerReading[] {
  const { share } = town.daylight(upMs);
  return town.power.map((net) => {
    const stored = chargeAt(town, state, net, upMs);
    return { zones: net.zones, stored, capacity: net.capacity, generated: generated(net, share), wanted: wanted(net), served: served(net, stored, share) };
  });
}

// ------------------------------------------------------------------------------------------------ time

/** The state of a town that has just been founded, or was never written down. */
export function newState(town: Town, id: SettlementId, upMs: number): SettlementState {
  const state: SettlementState = { id, seq: 0, upMs, drives: [], tanks: [], power: [], air: [], held: [] };
  return settle(town, null, state, upMs);
}

/** The state at `upMs`: whatever was due by then has happened. `seq` stays, for it is no news: everybody can work it out. */
export function advanceTo(town: Town, state: SettlementState, upMs: number): SettlementState {
  if (upMs <= state.upMs) return state;
  const from = state.upMs;
  const turns: { t: number; net: PowerPlan; live: boolean }[] = [];
  const power = town.power.flatMap((net) => {
    const first = net.batteries[0];
    const entry = chargeOf(state, net);
    const start = entry === undefined ? powerFrom(net, net.capacity, town.daylight, UP_TIME, from) : { zones: net.zones, capacity: net.capacity, stored: entry.stored };
    const { stored } = advancePower(net, start, town.daylight, UP_TIME, upMs, (t, is) => turns.push({ t, net, live: is }));
    return first === undefined ? [] : [{ zone: { craft: first.craft, part: first.part }, stored, capacity: net.capacity }];
  });
  const still = state.drives.map((d) => (d.from === d.to ? -Infinity : town.joints.still(d)));
  const events = [...new Set([...still, ...turns.map((x) => x.t)])].filter((t) => t > from && t <= upMs).sort((a, b) => a - b);
  let air = state.air;
  // Air that stands goes on standing until something happens.
  if (events.length > 0 || air.some((a) => a.pressure.rate !== 0)) {
    const alive = liveAt(town, state, from);
    const plans = (t: number): AirPlan[] => roomsAt(town, state, t, (net) => turns.filter((x) => x.net === net && x.t <= t).reduce((_, x) => x.live, alive(net)));
    air = airEntries(town, advanceAir(runOf(town, plans), linesOf(town, state), events, from, upMs));
  }
  const drives = still.some((t) => t > from && t <= upMs) ? state.drives.map((d, i) => (still[i]! <= upMs && d.from !== d.to ? { ...d, from: d.to } : d)) : state.drives;
  return { ...state, upMs, drives, power, air };
}

/** `state` (true at `upMs`) under a town or with doors that are others than `was` had: lines begin anew where something is different. */
function settle(town: Town, was: { town: Town; state: SettlementState } | null, state: SettlementState, upMs: number): SettlementState {
  let power = state.power;
  if (was === null || was.town !== town) {
    power = town.power.flatMap((net) => {
      const first = net.batteries[0];
      if (first === undefined) return [];
      // Each battery brings the share of the charge it had; a new one comes full.
      const stored = net.batteries.reduce((sum, b) => {
        const old = was?.town.power.find((n) => n.batteries.some((x) => sameKey(x, b)));
        return sum + (was === null || old === undefined ? b.capacity : (b.capacity * chargeAt(was.town, was.state, old, upMs)) / old.capacity);
      }, 0);
      return [{ zone: { craft: first.craft, part: first.part }, stored: powerFrom(net, stored, town.daylight, UP_TIME, upMs).stored, capacity: net.capacity }];
    });
  }
  const next = { ...state, power };
  const before = was === null ? [] : roomsAt(was.town, was.state, upMs, liveAt(was.town, was.state, upMs));
  const after = roomsAt(town, next, upMs, liveAt(town, next, upMs));
  const air = airEntries(town, relayAir(runOf(town, () => after), before, after, linesOf(town, state), upMs));
  return { ...next, air };
}

/** Another revision of the town takes over the state of the last: what is gone takes its share of everything along, what is new comes as built. */
export function carryOver(before: Town, state: SettlementState, after: Town, upMs: number): SettlementState {
  const now = advanceTo(before, state, upMs);
  const stays = (key: PartKey): boolean => after.places.has(nameOf(key));
  const kept: SettlementState = {
    ...now,
    seq: now.seq + 1,
    drives: now.drives.filter((d) => stays(d.key)),
    tanks: now.tanks.filter((t) => stays(t.key)),
    air: now.air.filter((a) => stays(a.zone)),
    held: now.held.filter((h) => stays(h.key)),
  };
  return settle(after, { town: before, state: now }, kept, upMs);
}

/** A joint is sent on its way (`drive.at` is now); one on its way already is given up for the new one. */
export function setDrive(town: Town, state: SettlementState, drive: JointDrive): SettlementState {
  const upMs = UP_TIME.read(drive.at);
  const now = advanceTo(town, state, upMs);
  const drives = [...now.drives.filter((d) => d.joint !== drive.joint || !sameKey(d.key, drive.key)), drive];
  return settle(town, { town, state: now }, { ...now, seq: now.seq + 1, drives }, upMs);
}

// ------------------------------------------------------------------------------------------------ tanks

/** One resource of one part of a town: kg in it, and what goes in. */
function tankAt(town: Town, state: SettlementState, key: PartKey, resource: ResourceId): { kg: number; capacity: number } | null {
  const p = town.places.get(nameOf(key))?.p;
  const k = p?.def.resources?.findIndex((r) => r.resource === resource && r.transferable !== false) ?? -1;
  if (p === undefined || k < 0) return null;
  const line = state.tanks.find((t) => t.resource === resource && sameKey(t.key, key))?.kg;
  const capacity = p.def.resources![k]!.capacity;
  return { kg: line === undefined ? p.resources[k]! : lineAt(line, UP_TIME, state.upMs, 0, capacity), capacity };
}

/** kg of a resource in a tank of the town, and how much more goes in beside what is promised to ships; null = there is no such tank. */
export function tankOf(town: Town, state: SettlementState, key: PartKey, resource: ResourceId): { kg: number; room: number } | null {
  const tank = tankAt(town, state, key, resource);
  if (tank === null) return null;
  let promised = 0;
  for (const h of state.held) if (sameKey(h.key, key)) for (const m of h.mix) if (m.resource === resource) promised += Math.abs(h.kg) * m.share;
  return { kg: tank.kg, room: Math.max(0, tank.capacity - tank.kg - promised) };
}

/** The document of a module with what is in its tanks now: what ships took from it and brought to it goes along when it leaves the town. */
export function asFilled(town: Town, state: SettlementState, module: SettlementModule): SettlementModule {
  const parts = { ...module.parts };
  for (const { key, resource } of state.tanks) {
    const tank = key.craft === module.craft ? tankAt(town, state, key, resource) : null;
    if (tank !== null) parts[key.part] = { ...parts[key.part], res: { ...parts[key.part]?.res, [resource]: tank.kg } };
  }
  return { ...module, parts };
}

type Held = SettlementState['held'][number];

function pour(town: Town, state: SettlementState, key: PartKey, mix: Held['mix'], kg: number): SettlementState['tanks'] {
  let tanks = state.tanks;
  for (const { resource, share } of mix) {
    const had = tankAt(town, state, key, resource)!.kg;
    const entry = { key, resource, kg: { value: had + kg * share, rate: 0, at: { upMs: state.upMs } } };
    tanks = [...tanks.filter((t) => t.resource !== resource || !sameKey(t.key, key)), entry];
  }
  return tanks;
}

/**
 * Set something aside for a ship that is going to pump: with `kg` > 0 it leaves the tank at once, so nobody can have it twice; with
 * `kg` < 0 room is kept for what the ship brings. At most what there is; how much is in the `held` it returns. A string = why not.
 */
export function setAside(town: Town, state: SettlementState, ask: Held, name: (r: ResourceId) => string): { state: SettlementState; held: Held } | string {
  if (state.held.some((h) => h.id === ask.id)) throw new Error(`something is set aside under ${ask.id} already`);
  const mix = wholeMix(ask.mix);
  if (mix === null) return 'Say what to pump, in shares of one whole';
  if (!Number.isFinite(ask.kg) || ask.kg === 0) return 'Say how much';
  let most = Math.abs(ask.kg);
  for (const { resource, share } of mix) {
    const tank = tankOf(town, state, ask.key, resource);
    if (tank === null) return `There is no tank for ${name(resource)}`;
    const has = ask.kg > 0 ? tank.kg : tank.room;
    if (has <= 0) return ask.kg > 0 ? `There is no ${name(resource)} left` : `The tank for ${name(resource)} is full`;
    most = Math.min(most, has / share);
  }
  const held: Held = { ...ask, mix, kg: ask.kg > 0 ? most : -most };
  const tanks = held.kg > 0 ? pour(town, state, held.key, held.mix, -held.kg) : state.tanks;
  return { state: { ...state, seq: state.seq + 1, tanks, held: [...state.held, held] }, held };
}

/** The pump has ended: `pumped` kg went to the ship, or came from it. The rest goes back; asked twice it changes nothing. */
export function endHeld(town: Town, state: SettlementState, id: number, pumped: number): SettlementState {
  const held = state.held.find((h) => h.id === id);
  if (held === undefined) return state;
  const moved = Math.min(Math.max(pumped, 0), Math.abs(held.kg));
  const back = held.kg > 0 ? held.kg - moved : moved;
  return { ...state, seq: state.seq + 1, held: state.held.filter((h) => h !== held), tanks: back === 0 ? state.tanks : pour(town, state, held.key, held.mix, back) };
}

// ------------------------------------------------------------------------------------------------ on the wire

type Lists = Pick<SettlementState, 'drives' | 'tanks' | 'power' | 'air' | 'held'>;
type ListName = keyof Lists;
/** What a change of state sends: the entries that are new or different, and the names of those that are gone. */
export type StatePatch = { seq: number; upMs: number } & Partial<Lists> & { gone?: Partial<Record<ListName, string[]>> };

/** What an entry is called within its list. */
const NAMES: { [K in ListName]: (e: Lists[K][number]) => string } = {
  drives: (d) => `${nameOf(d.key)}/${d.joint}`,
  tanks: (t) => `${nameOf(t.key)}/${t.resource}`,
  power: (p) => nameOf(p.zone),
  air: (a) => `${nameOf(a.zone)}/${a.item}`,
  held: (h) => String(h.id),
};

export function patchOf(before: SettlementState, after: SettlementState): StatePatch {
  const patch: StatePatch = { seq: after.seq, upMs: after.upMs };
  const list = <K extends ListName>(k: K): void => {
    if (before[k] === after[k]) return;
    const name = NAMES[k] as (e: Lists[K][number]) => string;
    const had = new Map((before[k] as Lists[K][number][]).map((e) => [name(e), JSON.stringify(e)]));
    const news = (after[k] as Lists[K][number][]).filter((e) => had.get(name(e)) !== JSON.stringify(e));
    for (const e of after[k]) had.delete(name(e));
    if (news.length > 0) Object.assign(patch, { [k]: news });
    if (had.size > 0) (patch.gone ??= {})[k] = [...had.keys()];
  };
  for (const k of Object.keys(NAMES) as ListName[]) list(k);
  return patch;
}

/** The state after a patch made from the state it is applied to. */
export function applyPatch(state: SettlementState, patch: StatePatch): SettlementState {
  const out = { ...state, seq: patch.seq, upMs: patch.upMs };
  const list = <K extends ListName>(k: K): void => {
    const name = NAMES[k] as (e: Lists[K][number]) => string;
    const news = (patch[k] ?? []) as Lists[K][number][];
    const gone = new Set(patch.gone?.[k]);
    if (news.length === 0 && gone.size === 0) return;
    const by = new Map((state[k] as Lists[K][number][]).filter((e) => !gone.has(name(e))).map((e) => [name(e), e]));
    for (const e of news) by.set(name(e), e);
    Object.assign(out, { [k]: [...by.values()] });
  };
  for (const k of Object.keys(NAMES) as ListName[]) list(k);
  return out;
}

// ------------------------------------------------------------------------------------------------ the sun

/** The sun over a place on a body, by up-time. `utOf`: the live clock's UT at an up-time, s. Hills and other bodies are left out. */
export function siteDaylight(system: BodySystem, body: string, latDeg: number, lonDeg: number, utOf: (upMs: number) => number): Daylight {
  const [lat, lon] = [latDeg * DEG, lonDeg * DEG];
  const up: Vec3 = { x: Math.cos(lat) * Math.cos(lon), y: Math.cos(lat) * Math.sin(lon), z: Math.sin(lat) };
  const radius = system.body(body).def.radius;
  const lit = (ut: number): { dir: Vec3; distance: number } => {
    const q = system.orientation(body, ut);
    const { dir, distance } = system.sunDirectionAt(body, v3.scale(quat.rotate(q, up), radius), ut);
    return { dir: quat.rotateInv(q, dir), distance };
  };
  // How long a day is there: by how far the sun goes round the body's axis in an hour.
  const [a, b] = [lit(utOf(0)).dir, lit(utOf(3_600_000)).dir];
  const turn = Math.abs(wrapPi(Math.atan2(b.y, b.x) - Math.atan2(a.y, a.x)));
  const day = turn > 1e-9 ? (2 * Math.PI * 3_600_000) / turn : 365 * 86_400_000;
  return groundDaylight((upMs) => v3.dot(lit(utOf(upMs)).dir, up), day, (upMs) => (AU / lit(utOf(upMs)).distance) ** 2);
}
