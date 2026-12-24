/**
 * PROPELLANT FROM SHIP TO SHIP. A pump is a constant rate between two moments at which something happens, so it is settled when
 * somebody looks and not stepped. Every tank of the giver gives in proportion to what it holds and every tank of the taker takes in
 * proportion to its room: all of them end together, and it does not matter how often it is settled on the way.
 *
 * Amounts live in the parts. A flow whose one end is not among them (what a town set aside for this ship, or room it keeps for what
 * the ship brings) is bounded there by `left` alone; who keeps that amount books what was pumped.
 */
import type { Flow } from '@/core/contracts/assembly';
import type { ResourceId } from '@/core/contracts/defs';
import type { CraftId, PrincipalId } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { G0 } from '@/core/math/scalar';
import { reach, way } from './reach';
import type { Assembly, ReachInput } from './types';

export interface FlowAsk {
  id: number;
  from: CraftId;
  to: CraftId;
  /** Null: what the taker burns. */
  mix: Flow['mix'] | null;
  /** Null: until full. */
  kg: number | null;
  by: PrincipalId;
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

/** All tanks of a craft for one resource that a pump can reach into. */
interface Pool {
  resource: ResourceId;
  tanks: Tank[];
  held: number;
  room: number;
  /** kg/s in and out, of all flows. */
  net: number;
}

const craftIndex = (v: Assembly, craft: CraftId): number => v.crafts.findIndex((c) => c.craftId === craft);

function poolOf(v: Assembly, craft: number, resource: ResourceId): Pool {
  const pool: Pool = { resource, tanks: [], held: 0, room: 0, net: 0 };
  for (const p of v.parts) {
    if (p.craft !== craft) continue;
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

/** The tanks the flows touch, and how fast each fills or empties. */
function poolsOf(v: Assembly, flows: readonly Flow[]): Map<string, Pool> {
  const pools = new Map<string, Pool>();
  const add = (craft: CraftId, resource: ResourceId, rate: number): void => {
    const c = craftIndex(v, craft);
    if (c < 0) return;
    const key = `${c} ${resource}`;
    const pool = pools.get(key) ?? poolOf(v, c, resource);
    pool.net += rate;
    pools.set(key, pool);
  };
  for (const f of flows) {
    for (const { resource, share } of f.mix) {
      add(f.from, resource, -f.rate * share);
      add(f.to, resource, f.rate * share);
    }
  }
  return pools;
}

const poolAt = (v: Assembly, pools: Map<string, Pool>, craft: CraftId, resource: ResourceId): Pool | undefined => pools.get(`${craftIndex(v, craft)} ${resource}`);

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
 * Bring the tanks to `tick`. Takes the flows that have ended out of `flows` and says why each did. To be called before anything
 * reads or burns what is in the tanks, and before a flow is started, stopped or led another way; whoever keeps the vessel's mass
 * then works it out again.
 */
export function settleFlows(v: Assembly, flows: Flow[], tick: number): FlowEnd[] {
  const ends: FlowEnd[] = [];
  if (flows.length === 0) return ends;
  let ticks = tick - flows[0]!.settled;
  if (ticks < 0 || flows.some((f) => f.settled !== flows[0]!.settled)) throw new Error(`flows settled at ${flows.map((f) => f.settled).join(', ')} cannot be settled at ${tick}`);
  const end = (f: Flow, why: FlowEnd['why'], resource: ResourceId | null): void => {
    flows.splice(flows.indexOf(f), 1);
    ends.push({ flow: f, why, resource });
  };
  while (flows.length > 0) {
    const pools = poolsOf(v, flows);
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
    for (const f of [...flows]) {
      const at = (craft: CraftId, filling: boolean): ResourceId | undefined => f.mix.find(({ resource }) => dry.some((p) => p === poolAt(v, pools, craft, resource) && p.net > 0 === filling))?.resource;
      const empty = at(f.from, false);
      const full = at(f.to, true);
      if (empty !== undefined) end(f, 'empty', empty);
      else if (full !== undefined) end(f, 'full', full);
    }
  }
  for (const f of [...flows]) {
    f.settled = tick;
    if (burns(v, f.from) || burns(v, f.to)) end(f, 'burn', null);
  }
  for (const e of ends) e.flow.settled = tick;
  return ends;
}

/** The first tick at which one of the flows ends by itself; null = none does. An island on rails wakes for it. */
export function flowEnds(v: Assembly, flows: readonly Flow[]): number | null {
  const first = firstEnd(flows, poolsOf(v, flows));
  return Number.isFinite(first) ? flows[0]!.settled + Math.max(0, Math.ceil(first * TICKS_PER_SECOND - NOW)) : null;
}

/** The ports a flow goes through, by their place in the graph; null = no pipe leads there. */
function portsOf(input: ReachInput, reached: ReturnType<typeof reach>, from: CraftId, to: CraftId, carries: readonly ResourceId[]): { key: string; maxRate: number; passes: boolean }[] | null {
  const tanks = (craft: CraftId): { craft: CraftId; part: string }[] =>
    input.assemblies.flatMap((v) => {
      const c = craftIndex(v, craft);
      return c < 0 ? [] : v.parts.filter((p) => p.craft === c && p.def.resources?.some((r) => carries.includes(r.resource) && r.transferable !== false)).map((p) => ({ craft, part: p.instanceId }));
    });
  const at = (k: { craft: CraftId; part: string }): number => reached.zones.findIndex((z) => z.part === k.part && z.craft === k.craft);
  const givers = tanks(from).map(at);
  const takers = tanks(to).map(at);
  const a = givers.find((i) => takers.some((j) => reached.group[i] === reached.group[j]));
  if (a === undefined) return null;
  const b = takers.find((j) => reached.group[a] === reached.group[j])!;
  const parts = way(input, reached, a, b, 'flow')!;
  return parts.flatMap(({ craft, part }) => {
    for (const v of input.assemblies) {
      const p = v.parts.find((x) => x.instanceId === part && v.crafts[x.craft]!.craftId === craft);
      if (p === undefined) continue;
      return p.def.modules.flatMap((m) => (m.type === 'dockingPort' ? [{ key: `${craft} ${part} ${m.node}`, maxRate: m.transfer.maxRate, passes: carries.every((r) => m.transfer.resources.includes(r)) }] : []));
    }
    return [];
  });
}

/**
 * Lead the flows through the ports as these stand now, and share each port between the flows that go through it. To be called when a
 * flow has started or ended, a link has opened or closed, or a valve has turned. Those with no way left end.
 */
export function routeFlows(input: ReachInput, flows: Flow[]): FlowEnd[] {
  if (flows.length === 0) return [];
  const reached = reach(input, 'flow');
  const ports = new Map(flows.map((f) => [f, portsOf(input, reached, f.from, f.to, f.mix.map((m) => m.resource))]));
  const ends: FlowEnd[] = [];
  const users = new Map<string, number>();
  for (const f of [...flows]) {
    const through = ports.get(f)!;
    if (through === null || through.some((p) => !p.passes)) {
      flows.splice(flows.indexOf(f), 1);
      ends.push({ flow: f, why: 'parted', resource: null });
    } else for (const p of through) users.set(p.key, (users.get(p.key) ?? 0) + 1);
  }
  for (const f of flows) f.rate = Math.min(...ports.get(f)!.map((p) => p.maxRate / users.get(p.key)!));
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

/** For a craft without engines: whatever the giver has, it has room for and the ports of both let through, all to end together. */
function whatFits(v: Assembly, from: number, to: number): Flow['mix'] {
  const passes = (craft: number): Set<ResourceId> => new Set(v.parts.flatMap((p) => (p.craft === craft ? p.def.modules.flatMap((m) => (m.type === 'dockingPort' ? m.transfer.resources : [])) : [])));
  const kinds = [...passes(from)].filter((r) => passes(to).has(r));
  const fits = [...kinds].map((resource) => ({ resource, kg: Math.min(poolOf(v, from, resource).held, poolOf(v, to, resource).room) })).filter((x) => x.kg > DREGS);
  const sum = fits.reduce((s, x) => s + x.kg, 0);
  return fits.map((x) => ({ resource: x.resource, share: x.kg / sum }));
}

/**
 * Start a pump at `tick`; the flows already running give it its share of the ports they go through. A string is the sentence for the
 * pilot why not. `input.assemblies[0]` is the vessel whose tanks are pumped; a giver or a taker that is not in it needs `kg` and `mix`.
 * Who may take from whom is asked before. `name`: how a resource is called.
 */
export function startFlow(input: ReachInput, flows: Flow[], ask: FlowAsk, tick: number, name: (r: ResourceId) => string): Flow | string {
  const v = input.assemblies[0]!;
  if (flows.some((f) => f.settled !== tick)) throw new Error(`flows must be settled at ${tick} before another starts`);
  const called = (craft: CraftId): string => input.assemblies.flatMap((x) => x.crafts).find((c) => c.craftId === craft)?.name ?? 'It';
  if (ask.from === ask.to) return 'A ship cannot be filled from itself';
  const from = craftIndex(v, ask.from);
  const to = craftIndex(v, ask.to);
  const known = from >= 0 && to >= 0;
  const mix = ask.mix ?? burnsOf(v, ask.to) ?? (known ? whatFits(v, from, to) : null);
  if (!known && (mix === null || ask.kg === null)) throw new Error('a flow with one end outside the vessel says what and how much');
  if (mix === null || mix.length === 0) return `${called(ask.from)} has nothing ${called(ask.to)} has room for`;
  if (ask.kg !== null && !(ask.kg > 0)) return 'Say how much';
  for (const { resource } of mix) {
    if (from >= 0 && poolOf(v, from, resource).held <= DREGS) return `${called(ask.from)} has no ${name(resource)} left`;
    if (to < 0) continue;
    const pool = poolOf(v, to, resource);
    if (pool.tanks.length === 0) return `${called(ask.to)} has no tank for ${name(resource)}`;
    if (pool.room <= DREGS) return `${called(ask.to)} is full of ${name(resource)}`;
  }
  if (burns(v, ask.from) || burns(v, ask.to)) return 'Engines off first';
  const through = portsOf(input, reach(input, 'flow'), ask.from, ask.to, mix.map((m) => m.resource));
  if (through === null) return `No pipe leads from ${called(ask.from)} to ${called(ask.to)}`;
  if (through.some((p) => !p.passes)) return `The ports between ${called(ask.from)} and ${called(ask.to)} do not pass ${mix.map((m) => name(m.resource)).join(' and ')}`;
  const flow: Flow = { id: ask.id, from: ask.from, to: ask.to, mix, rate: 0, left: ask.kg, settled: tick, by: ask.by };
  flows.push(flow);
  routeFlows(input, flows);
  return flow;
}
