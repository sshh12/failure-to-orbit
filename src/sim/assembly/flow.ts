/**
 * PROPELLANT FROM SHIP TO SHIP. A pump is a constant rate between two moments at which something happens, so it is settled when
 * somebody looks and not stepped. Every tank of the giver gives in proportion to what it holds and every tank of the taker takes in
 * proportion to its room: all of them end together, and it does not matter how often it is settled on the way. Every tank: of those a
 * pipe joins, for a stage behind a wall without one neither gives nor takes.
 *
 * Amounts live in the parts. A flow whose one end is not among them (what a town set aside for this ship, or room it keeps for what
 * the ship brings) is bounded there by `left` alone; who keeps that amount books what was pumped. One that runs through a line to such
 * a tank is taken out of nothing when it ends: it stands still with what is left of it until it has been booked.
 */
import type { Flow, TankLine } from '@/core/contracts/assembly';
import type { ResourceId } from '@/core/contracts/defs';
import type { CraftId, PartKey, PrincipalId } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { G0 } from '@/core/math/scalar';
import { firstZones, reach, way, zoneIndex } from './reach';
import type { Assembly, ReachInput, ReachResult } from './types';

export interface FlowAsk {
  id: number;
  from: CraftId;
  to: CraftId;
  /** Null: what the taker burns. */
  mix: Flow['mix'] | null;
  /** Null: until full. */
  kg: number | null;
  by: PrincipalId;
  /** One of the two crafts is a settlement's, and this is the way to it. */
  line?: TankLine;
}

/** done: all that was asked for. empty, full: a tank of `resource` ran dry, or has no more room. burn: an engine of either craft lit. parted: no pipe leads there any more. */
export interface FlowEnd {
  flow: Flow;
  why: 'done' | 'empty' | 'full' | 'burn' | 'parted';
  resource: ResourceId | null;
}

/** Ends nearer than this many ticks are now: no end is missed for the last digit of a division. */
const NOW = 1e-6;
/** Ends that lie nearer to each other than this, s, are one: two propellants held in the ratio they are burnt in run out together. */
const TOGETHER = 1e-9;
/** A tank with less in it than this, or less room, is empty, or full, kg. */
const DREGS = 1e-6;

interface Tank {
  amounts: number[];
  k: number;
  capacity: number;
}

/** Tanks of a craft for one resource that a pump can reach into. */
interface Pool {
  resource: ResourceId;
  tanks: Tank[];
  held: number;
  room: number;
  /** kg/s in and out, of all flows. */
  net: number;
}

const craftIndex = (v: Assembly, craft: CraftId): number => v.crafts.findIndex((c) => c.craftId === craft);

/** The pipes as they are now: the graph, and where in it the parts of each assembly begin. */
interface Pipes {
  reached: ReachResult;
  first: number[][];
}
const pipesOf = (input: ReachInput): Pipes => ({ reached: reach(input, 'flow'), first: firstZones(input.assemblies) });

const running = (flows: readonly Flow[]): Flow[] => flows.filter((f) => f.rate > 0);

/** The zone of a port that a line can be at: a pipe goes through it, and nothing is docked to it. */
function zoneOfPort(input: ReachInput, pipes: Pipes, port: PartKey): number | null {
  for (const [k, v] of input.assemblies.entries()) {
    const i = v.parts.findIndex((p) => p.instanceId === port.part && v.crafts[p.craft]!.craftId === port.craft);
    if (i < 0) continue;
    const open = v.parts[i]!.def.modules.some((m) => m.type === 'dockingPort' && m.transfer.maxRate > 0) && v.links.every((l) => l.a !== i && l.b !== i);
    return open ? pipes.first[k]![i]! : null;
  }
  return null;
}

type Ends = Pick<FlowAsk, 'from' | 'to' | 'line'>;

/**
 * Where a pipe joins two crafts: a tank of each, by zone, and the group both are in. The first group with tanks of both for all of
 * `carries`, else the first with any. Null = none. How full the tanks are does not count: a pump keeps to its tanks while it runs.
 * At the far end of a line stands the port it is at.
 */
function meet(input: ReachInput, pipes: Pipes, { from, to, line }: Ends, carries: readonly ResourceId[]): { a: number; b: number; group: number } | null {
  const tanks = (craft: CraftId): { zone: number; group: number; of: readonly ResourceId[] }[] => {
    if (line !== undefined && craft !== line.own.craft) {
      const zone = zoneOfPort(input, pipes, line.own);
      return zone === null ? [] : [{ zone, group: pipes.reached.group[zone]!, of: carries }];
    }
    return input.assemblies.flatMap((v, k) => {
      const c = craftIndex(v, craft);
      if (c < 0) return [];
      return v.parts.flatMap((p, i) => {
        const of = p.craft === c ? (p.def.resources ?? []).flatMap((r) => (r.transferable !== false && carries.includes(r.resource) ? [r.resource] : [])) : [];
        const zone = pipes.first[k]![i]!;
        return of.length === 0 ? [] : [{ zone, group: pipes.reached.group[zone]!, of }];
      });
    });
  };
  const [givers, takers] = [tanks(from), tanks(to)];
  const joined = givers.flatMap((g) => {
    const t = takers.find((x) => x.group === g.group);
    return t === undefined ? [] : [{ a: g.zone, b: t.zone, group: g.group }];
  });
  const all = (side: typeof givers, group: number): boolean => carries.every((r) => side.some((t) => t.group === group && t.of.includes(r)));
  return joined.find((m) => all(givers, m.group) && all(takers, m.group)) ?? joined[0] ?? null;
}

/** Of a craft of the vessel; `at`: only tanks in that group of the pipes, absent = all it has. */
function poolOf(v: Assembly, craft: number, resource: ResourceId, at?: { pipes: Pipes; group: number }): Pool {
  const pool: Pool = { resource, tanks: [], held: 0, room: 0, net: 0 };
  for (const [i, p] of v.parts.entries()) {
    if (p.craft !== craft || (at !== undefined && at.pipes.reached.group[at.pipes.first[0]![i]!] !== at.group)) continue;
    p.def.resources?.forEach((r, k) => {
      if (r.resource !== resource || r.transferable === false) return;
      const amount = p.resources[k]!;
      pool.tanks.push({ amounts: p.resources, k, capacity: r.capacity });
      pool.held += amount;
      pool.room += Math.max(0, r.capacity - amount);
    });
  }
  return pool;
}

/** Move `kg` in (or, negative, out), each tank by its share. */
function pour(pool: Pool, kg: number): void {
  const whole = kg > 0 ? pool.room : pool.held;
  if (kg === 0 || whole <= 0) return;
  const all = Math.abs(kg) >= whole;
  for (const t of pool.tanks) {
    const had = t.amounts[t.k]!;
    const share = kg > 0 ? Math.max(0, t.capacity - had) : had;
    t.amounts[t.k] = all ? (kg > 0 ? had + share : 0) : had + (share / whole) * kg;
  }
}

/** The group of the pipes each flow runs in; null = no pipe joins its two ends. */
type Runs = ReadonlyMap<Flow, number | null>;
const runsOf = (input: ReachInput, pipes: Pipes, flows: readonly Flow[]): Runs => new Map(running(flows).map((f) => [f, meet(input, pipes, f, f.mix.map((m) => m.resource))?.group ?? null]));

const poolKey = (v: Assembly, craft: CraftId, resource: ResourceId, group: number | null | undefined): string => `${craftIndex(v, craft)} ${resource} ${group}`;

/** The tanks the flows touch, and how fast each fills or empties. */
function poolsOf(v: Assembly, pipes: Pipes, runs: Runs, flows: readonly Flow[]): Map<string, Pool> {
  const pools = new Map<string, Pool>();
  const add = (craft: CraftId, resource: ResourceId, group: number, rate: number): void => {
    const c = craftIndex(v, craft);
    if (c < 0) return;
    const key = poolKey(v, craft, resource, group);
    const pool = pools.get(key) ?? poolOf(v, c, resource, { pipes, group });
    pool.net += rate;
    pools.set(key, pool);
  };
  for (const f of flows) {
    const group = runs.get(f) ?? null;
    if (group === null) continue;
    for (const { resource, share } of f.mix) {
      add(f.from, resource, group, -f.rate * share);
      add(f.to, resource, group, f.rate * share);
    }
  }
  return pools;
}

/** Seconds until a pool is dry or full. */
const lasts = (p: Pool): number => (p.net < 0 ? p.held / -p.net : p.net > 0 ? p.room / p.net : Infinity);

/** Seconds until the first of the flows ends. */
function firstEnd(flows: readonly Flow[], pools: Map<string, Pool>): number {
  let t = Infinity;
  for (const p of pools.values()) t = Math.min(t, lasts(p));
  for (const f of flows) if (f.left !== null && f.rate > 0) t = Math.min(t, f.left / f.rate);
  return t;
}

const burns = (v: Assembly, craft: CraftId): boolean => {
  const c = craftIndex(v, craft);
  return v.parts.some((p) => p.craft === c && p.modules.some((m) => m.type === 'engine' && m.thrust > 0));
};

/**
 * Bring the tanks of `input.assemblies[0]` to `tick`, through the pipes as they have been since the last time. Takes the flows
 * that have ended out of `flows`, or lets them stand there (`endFlow`), and says why each did. To be called before anything reads or burns what is in the tanks, and before
 * a flow is started, stopped or led another way; whoever keeps the vessel's mass then works it out again.
 */
export function settleFlows(input: ReachInput, flows: Flow[], tick: number): FlowEnd[] {
  const ends: FlowEnd[] = [];
  if (running(flows).length === 0) {
    for (const f of flows) f.settled = tick;
    return ends;
  }
  let ticks = tick - flows[0]!.settled;
  if (ticks < 0 || flows.some((f) => f.settled !== flows[0]!.settled)) throw new Error(`flows settled at ${flows.map((f) => f.settled).join(', ')} cannot be settled at ${tick}`);
  const end = (f: Flow, why: FlowEnd['why'], resource: ResourceId | null): void => {
    endFlow(flows, f);
    ends.push({ flow: f, why, resource });
  };
  const v = input.assemblies[0]!;
  const pipes = pipesOf(input);
  const runs = runsOf(input, pipes, flows);
  for (const f of running(flows)) if (runs.get(f) === null) end(f, 'parted', null);
  while (running(flows).length > 0) {
    const pools = poolsOf(v, pipes, runs, flows);
    const first = firstEnd(flows, pools);
    const over = first * TICKS_PER_SECOND <= ticks + NOW;
    const dt = over ? first : ticks / TICKS_PER_SECOND;
    const dry = over ? [...pools.values()].filter((p) => lasts(p) <= first + TOGETHER) : [];
    for (const p of pools.values()) pour(p, over && lasts(p) <= first ? (p.net > 0 ? p.room : -p.held) : p.net * dt);
    const done = flows.filter((f) => f.left !== null && f.rate > 0 && f.left / f.rate <= first + TOGETHER);
    for (const f of flows) if (f.left !== null) f.left = over && done.includes(f) ? 0 : f.left - f.rate * dt;
    if (!over) break;
    ticks = Math.max(0, ticks - first * TICKS_PER_SECOND);
    for (const f of done) end(f, 'done', null);
    for (const f of running(flows)) {
      const at = (craft: CraftId, filling: boolean): ResourceId | undefined => f.mix.find(({ resource }) => dry.some((p) => p === pools.get(poolKey(v, craft, resource, runs.get(f))) && p.net > 0 === filling))?.resource;
      const empty = at(f.from, false);
      const full = at(f.to, true);
      if (empty !== undefined) end(f, 'empty', empty);
      else if (full !== undefined) end(f, 'full', full);
    }
  }
  for (const f of flows) f.settled = tick;
  for (const f of running(flows)) if (burns(v, f.from) || burns(v, f.to)) end(f, 'burn', null);
  for (const e of ends) e.flow.settled = tick;
  return ends;
}

/** A pump runs no more. What went through a line stands until its tank is booked: only then does anybody know what became of all of it. */
export function endFlow(flows: Flow[], f: Flow): void {
  if (f.line === undefined) flows.splice(flows.indexOf(f), 1);
  else f.rate = 0;
}

/** The first tick at which one of the flows ends by itself; null = none does. An island on rails wakes for it. */
export function flowEnds(input: ReachInput, flows: readonly Flow[]): number | null {
  if (running(flows).length === 0) return null;
  const pipes = pipesOf(input);
  const first = firstEnd(flows, poolsOf(input.assemblies[0]!, pipes, runsOf(input, pipes, flows), flows));
  return Number.isFinite(first) ? flows[0]!.settled + Math.max(0, Math.ceil(first * TICKS_PER_SECOND - NOW)) : null;
}

/** The ports on the pipe between two zones, by their place in the graph; null = there is none. */
function portsBetween(input: ReachInput, pipes: Pipes, a: number, b: number): { key: string; maxRate: number; resources: readonly ResourceId[] }[] | null {
  const parts = way(input, pipes.reached, a, b, 'flow');
  if (parts === null) return null;
  return parts.flatMap(({ craft, part }) => {
    for (const v of input.assemblies) {
      const p = v.parts.find((x) => x.instanceId === part && v.crafts[x.craft]!.craftId === craft);
      if (p === undefined) continue;
      return p.def.modules.flatMap((m) => (m.type === 'dockingPort' ? [{ key: `${craft} ${part} ${m.node}`, maxRate: m.transfer.maxRate, resources: m.transfer.resources }] : []));
    }
    return [];
  });
}

/** The ports a flow goes through; null = no pipe leads there. */
function portsOf(input: ReachInput, pipes: Pipes, ends: Ends, carries: readonly ResourceId[]): { key: string; maxRate: number; passes: boolean }[] | null {
  const met = meet(input, pipes, ends, carries);
  return met && portsBetween(input, pipes, met.a, met.b)!.map(({ key, maxRate, resources }) => ({ key, maxRate, passes: carries.every((r) => resources.includes(r)) }));
}

/** The pipe between two parts: kg/s, and what its ports let through; null = none leads from the one to the other. */
export function pipeBetween(input: ReachInput, a: PartKey, b: PartKey): { rate: number; passes(resource: ResourceId): boolean } | null {
  const pipes = pipesOf(input);
  const ports = portsBetween(input, pipes, zoneIndex(pipes.reached, a), zoneIndex(pipes.reached, b));
  return ports && { rate: Math.min(...ports.map((p) => p.maxRate)), passes: (r) => ports.every((p) => p.resources.includes(r)) };
}

/** What a line at a port of the first assembly can give and take: the tanks of the port's own craft that a pipe leads to. Null = there is no such port, or something is docked to it. */
export function behindPort(input: ReachInput, port: PartKey): { resource: ResourceId; held: number; room: number }[] | null {
  const pipes = pipesOf(input);
  const zone = zoneOfPort(input, pipes, port);
  const v = input.assemblies[0]!;
  const c = craftIndex(v, port.craft);
  if (zone === null || c < 0) return null;
  const at = { pipes, group: pipes.reached.group[zone]! };
  const kinds = new Set(v.parts.flatMap((p) => (p.craft === c ? (p.def.resources ?? []).map((r) => r.resource) : [])));
  const through = v.parts.find((p) => p.craft === c && p.instanceId === port.part)!.def.modules.flatMap((m) => (m.type === 'dockingPort' ? m.transfer.resources : []));
  return [...kinds].flatMap((resource) => {
    const pool = poolOf(v, c, resource, at);
    return pool.tanks.length > 0 && through.includes(resource) ? [{ resource, held: pool.held, room: pool.room }] : [];
  });
}

/**
 * Lead the flows through the ports as these stand now, and share each port between the flows that go through it. To be called when a
 * flow has started or ended, a link has opened or closed, or a valve has turned. Those with no way left end.
 */
export function routeFlows(input: ReachInput, flows: Flow[]): FlowEnd[] {
  const all = running(flows);
  if (all.length === 0) return [];
  const pipes = pipesOf(input);
  const ports = new Map(all.map((f) => [f, portsOf(input, pipes, f, f.mix.map((m) => m.resource))]));
  const ends: FlowEnd[] = [];
  const users = new Map<string, number>();
  for (const f of all) {
    const through = ports.get(f)!;
    if (through === null || through.some((p) => !p.passes)) {
      endFlow(flows, f);
      ends.push({ flow: f, why: 'parted', resource: null });
    } else for (const p of through) users.set(p.key, (users.get(p.key) ?? 0) + 1);
  }
  for (const f of running(flows)) f.rate = Math.min(f.line?.rate ?? Infinity, ...ports.get(f)!.map((p) => p.maxRate / users.get(p.key)!));
  return ends;
}

/**
 * What a craft burns, as shares of the mass: of its engines that can light again, the propellants that most of the flow is of. Null:
 * it has no such engine.
 */
export function burnsOf(v: Assembly, craft: CraftId): Flow['mix'] | null {
  const c = craftIndex(v, craft);
  const kinds = new Map<string, { kgPerS: number; mix: Flow['mix'] }>();
  for (const p of v.parts) {
    if (p.craft !== c) continue;
    for (const m of p.def.modules) {
      if (m.type !== 'engine' || m.fixedBurn !== undefined) continue;
      const sum = m.propellants.reduce((s, r) => s + r.ratio, 0);
      const mix = m.propellants.map((r) => ({ resource: r.resource, share: r.ratio / sum }));
      const key = mix.map((r) => `${r.resource} ${r.share.toFixed(6)}`).join();
      const kind = kinds.get(key) ?? { kgPerS: 0, mix };
      kind.kgPerS += m.thrustVac / (m.ispVac * G0);
      kinds.set(key, kind);
    }
  }
  let best: { kgPerS: number; mix: Flow['mix'] } | null = null;
  for (const k of kinds.values()) if (best === null || k.kgPerS > best.kgPerS) best = k;
  return best?.mix ?? null;
}

/** What the ports of both crafts let through. */
function passes(v: Assembly, from: number, to: number): ResourceId[] {
  const of = (craft: number): Set<ResourceId> => new Set(v.parts.flatMap((p) => (p.craft === craft ? p.def.modules.flatMap((m) => (m.type === 'dockingPort' ? m.transfer.resources : [])) : [])));
  const other = of(to);
  return [...of(from)].filter((r) => other.has(r));
}

/** Shares are of one whole when they are off it by no more than a wire's rounding. */
const ROUNDING = 1e-3;
/** A mix somebody asked for, its shares brought to exactly one whole; null = it is none: a share is missing, below nothing or no number, a resource comes twice, or they are not shares of one whole. */
export function wholeMix(mix: Flow['mix']): Flow['mix'] | null {
  const sum = mix.reduce((s, m) => s + m.share, 0);
  if (!(Math.abs(sum - 1) <= ROUNDING) || mix.some((m) => !(m.share > 0)) || new Set(mix.map((m) => m.resource)).size < mix.length) return null;
  return Math.abs(sum - 1) < 1e-12 ? mix : mix.map((m) => ({ resource: m.resource, share: m.share / sum }));
}

/**
 * Start a pump at `tick`; the flows already running give it its share of the ports they go through. A string is the sentence for the
 * pilot why not, whatever was asked. `input.assemblies[0]` is the vessel whose tanks are pumped; a giver or a taker that is in
 * another assembly needs `kg` and `mix`, set aside before. Who may take from whom is asked before. `name`: how a resource is called.
 */
export function startFlow(input: ReachInput, flows: Flow[], ask: FlowAsk, tick: number, name: (r: ResourceId) => string): Flow | string {
  const v = input.assemblies[0]!;
  if (flows.some((f) => f.settled !== tick)) throw new Error(`flows must be settled at ${tick} before another starts`);
  if (ask.from === ask.to) return 'A ship cannot be filled from itself';
  const crafts = input.assemblies.flatMap((x) => x.crafts);
  const called = (craft: CraftId): string | undefined => crafts.find((c) => c.craftId === craft)?.name ?? (ask.line === undefined ? undefined : 'the tank');
  const giver = called(ask.from);
  const taker = called(ask.to);
  const from = craftIndex(v, ask.from);
  const to = craftIndex(v, ask.to);
  if (giver === undefined || taker === undefined || (from < 0 && to < 0)) return 'That ship is not docked here any more';
  if (ask.kg !== null && !(Number.isFinite(ask.kg) && ask.kg > 0)) return 'Say how much';
  const asked = ask.mix === null ? null : wholeMix(ask.mix);
  if (ask.mix !== null && asked === null) return 'Say what to pump, in shares of one whole';
  if ((from < 0 || to < 0) && (asked === null || ask.kg === null)) return 'Say what to pump, and how much';

  const pipes = pipesOf(input);
  const parted = `No pipe leads from ${giver} to ${taker}`;
  let mix = asked ?? burnsOf(v, ask.to);
  if (mix === null) {
    // A craft without engines gets whatever the giver has and it has room for, all to end together.
    const kinds = passes(v, from, to);
    const met = meet(input, pipes, ask, kinds);
    if (met === null) return parted;
    const at = { pipes, group: met.group };
    const fits = kinds.map((resource) => ({ resource, kg: Math.min(poolOf(v, from, resource, at).held, poolOf(v, to, resource, at).room) })).filter((x) => x.kg > DREGS);
    const sum = fits.reduce((s, x) => s + x.kg, 0);
    mix = fits.map((x) => ({ resource: x.resource, share: x.kg / sum }));
    if (mix.length === 0) return `${giver} has nothing ${taker} has room for`;
  }
  for (const { resource } of mix) {
    if (from >= 0 && poolOf(v, from, resource).held <= DREGS) return `${giver} has no ${name(resource)} left`;
    if (to < 0) continue;
    const pool = poolOf(v, to, resource);
    if (pool.tanks.length === 0) return `${taker} has no tank for ${name(resource)}`;
    if (pool.room <= DREGS) return `${taker} is full of ${name(resource)}`;
  }
  if (burns(v, ask.from) || burns(v, ask.to)) return 'Engines off first';
  const carries = mix.map((m) => m.resource);
  const met = meet(input, pipes, ask, carries);
  if (met === null) return parted;
  // (What the craft has, but behind a wall no pipe goes through.)
  for (const resource of carries) {
    const at = { pipes, group: met.group };
    if (from >= 0 && poolOf(v, from, resource, at).held <= DREGS) return `No pipe leads to the ${name(resource)} ${giver} has left`;
    if (to >= 0 && poolOf(v, to, resource, at).room <= DREGS) return `No pipe leads to the room ${taker} has for ${name(resource)}`;
  }
  if (portsOf(input, pipes, ask, carries)!.some((p) => !p.passes)) return `The ports between ${giver} and ${taker} do not pass ${carries.map(name).join(' and ')}`;
  // (As fast as anything until it is led through its ports.)
  const flow: Flow = { id: ask.id, from: ask.from, to: ask.to, mix, rate: Infinity, left: ask.kg, settled: tick, by: ask.by, ...(ask.line === undefined ? {} : { line: ask.line }) };
  flows.push(flow);
  routeFlows(input, flows);
  return flow;
}
