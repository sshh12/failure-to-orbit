/**
 * A PLAN HELD AGAINST THE REAL GROUND, and against itself. A new site is a line that `--find` prints and the landing places that
 * `--spots` prints, copied into the plan's file.
 *
 *   npx tsx tools/plan/site.ts <plan>                               every site: jacks, floors, stands, landing places, the way of a truck
 *   npx tsx tools/plan/site.ts <plan> --spots=<lat>,<lon>,<heading>   landing places for the plan with its origin there, degrees
 *   npx tsx tools/plan/site.ts <plan> --find=<lat>,<lon> [--within=5000] [--step=1000]   other places where all of it stands
 *
 * Reads data/tiles and writes nothing.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BodyId, DefLibrary } from '@/core/contracts/defs';
import type { PlanSlot, PlanSpot, TownPlan } from '@/core/contracts/townPlan';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { DEG, RAD } from '@/core/math/scalar';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { floors, joinedSlots, placePose, stand, type Ground, type Origin, type Span, type Stance } from '@/sim/settlement/plan';
import { facing, type Facing, type PortFace } from '@/sim/settlement/build';
import { createRealTerrain, loadLibrary } from '../sim/realWorld';

// ----------------------------------------------------------------------------------------------- the module standard

interface Standard {
  height: [number, number];
  jack: { side: number; in: number; min: number; max: number };
  door: { width: number; height: number; sill: number };
  tunnel: NonNullable<PortFace['flex']>;
  ports: Record<string, { at: [number, number]; out: Vec3Tuple; up: Vec3Tuple }>;
  classes: Record<string, { half: [number, number]; ports: string[]; lies?: number; outside?: true }>;
}
export const STANDARD = JSON.parse(readFileSync(fileURLToPath(new URL('./standard.json', import.meta.url)), 'utf8')) as Standard;

/** A port of the class, in the axes of the module. */
export function standardPort(cls: string, id: string): { at: Vec3; out: Vec3; up: Vec3 } {
  const [w, l] = STANDARD.classes[cls]!.half;
  const p = STANDARD.ports[id]!;
  // (Above and below a node's axis its sockets stand as far out as its sides do.)
  return { at: v3.new(p.at[0] * w, p.at[1] * l, p.out[2] * w), out: v3.fromTuple(p.out), up: v3.fromTuple(p.up) };
}

export function standardStance(slot: PlanSlot): Stance {
  const c = STANDARD.classes[slot.accepts[0]!];
  if (c === undefined) throw new Error(`tools/plan/standard.json has no class "${slot.accepts[0]}"`);
  const [w, l] = c.half;
  const belly = STANDARD.height[0];
  if (c.lies !== undefined) return { feet: [], belly, hull: slot.outline ?? [-w, -l, w, l], lies: c.lies };
  const { side, in: inward, min, max } = STANDARD.jack;
  const y = l - inward;
  return { feet: [-side, side].flatMap((x) => [-y, y].map((at) => ({ x, y: at, z: belly, min, max }))), belly, hull: [-w, -l, w, l] };
}

// -------------------------------------------------------------------------------------------------- against itself

/** Where every module stands with its plan's first class in it: m in the axes of the plan, z up from the modules' own height. */
export function layOut(plan: TownPlan): Map<string, { p: Vec3; q: Quat }> {
  const out = new Map<string, { p: Vec3; q: Quat }>();
  if (plan.orbit === null) {
    for (const s of plan.slots) out.set(s.id, { p: v3.new(s.at![0], s.at![1], 0), q: quat.fromAxisAngle(v3.new(0, 0, 1), -s.headingDeg * DEG) });
    return out;
  }
  const cls = (id: string): string => plan.slots.find((s) => s.id === id)!.accepts[0]!;
  for (let left = plan.slots; left.length > 0; ) {
    const now = left.filter((s) => s.join.every((j) => out.has(j.slot)));
    if (now.length === 0) throw new Error(`nothing leads to ${left.map((s) => s.id).join(', ')}`);
    for (const s of now) {
      const j = s.join[0];
      if (j === undefined) {
        out.set(s.id, { p: v3.zero(), q: quat.identity() });
        continue;
      }
      const host = out.get(j.slot)!;
      const theirs = standardPort(cls(j.slot), j.socket);
      const own = standardPort(cls(s.id), j.own);
      const basis = (y: Vec3, z: Vec3): Quat => quat.fromBasis(v3.cross(y, z), y, z);
      const face = basis(v3.neg(quat.rotate(host.q, theirs.out)), quat.rotate(host.q, theirs.up));
      const q = quat.mul(face, quat.conj(basis(own.out, own.up)));
      out.set(s.id, { p: v3.sub(v3.add(host.p, quat.rotate(host.q, theirs.at)), quat.rotate(q, own.at)), q });
    }
    left = left.filter((s) => !out.has(s.id));
  }
  return out;
}

/** How the two doors of every join of the plan stand to each other. */
export function joinsOf(plan: TownPlan): { name: string; faces: Facing }[] {
  const at = layOut(plan);
  const face = (id: string, port: string): PortFace => {
    const { p, q } = at.get(id)!;
    const f = standardPort(plan.slots.find((s) => s.id === id)!.accepts[0]!, port);
    return { key: { craft: id, part: port }, at: v3.add(p, quat.rotate(q, f.at)), out: quat.rotate(q, f.out), up: quat.rotate(q, f.up), size: 0, cls: '', mates: [], flex: STANDARD.tunnel };
  };
  return plan.slots.flatMap((s) => s.join.map((j) => ({ name: `${j.slot}:${j.socket} to ${s.id}:${j.own}`, faces: facing(face(j.slot, j.socket), face(s.id, j.own)) })));
}

/** What each module covers when all have unfolded, least and greatest corner; they all stand square to the plan. */
function boxesOf(plan: TownPlan): Map<string, { lo: Vec3; hi: Vec3 }> {
  const at = layOut(plan);
  return new Map(
    plan.slots.map((s) => {
      const c = STANDARD.classes[s.accepts[0]!]!;
      const [x0, y0, x1, y1] = s.outline ?? [-c.half[0], -c.half[1], c.half[0], c.half[1]];
      const { p, q } = at.get(s.id)!;
      const lo = v3.new(Infinity, Infinity, Infinity);
      const hi = v3.new(-Infinity, -Infinity, -Infinity);
      const z = s.accepts[0] === 'spar' ? [-c.half[0], c.half[0]] : STANDARD.height;
      for (const x of [x0, x1]) {
        for (const y of [y0, y1]) {
          for (const h of z) {
            const k = v3.add(p, quat.rotate(q, v3.new(x, y, h)));
            for (const a of ['x', 'y', 'z'] as const) [lo[a], hi[a]] = [Math.min(lo[a], k[a]), Math.max(hi[a], k[a])];
          }
        }
      }
      return [s.id, { lo, hi }];
    }),
  );
}

/** Pairs of slots whose modules would stand in each other. */
export function overlaps(plan: TownPlan): string[] {
  const all = [...boxesOf(plan)];
  const out: string[] = [];
  const e = 1e-6;
  all.forEach(([a, A], i) => {
    for (const [b, B] of all.slice(i + 1)) if ((['x', 'y', 'z'] as const).every((k) => A.lo[k] < B.hi[k] - e && B.lo[k] < A.hi[k] - e)) out.push(`${a} and ${b}`);
  });
  return out;
}

// ------------------------------------------------------------------------------------------- against the ground

export const LANDING = {
  /** Steepest ground under a lander over 8 m, degrees, and the greatest difference of height in its circle, m. */
  slopeDeg: 3.5,
  relief: 1,
  /** Between two landing places, m. */
  apart: 60,
  /** What a loaded truck climbs, degrees, on cells of this width, m. */
  wayDeg: 7,
  cell: 4,
} as const;

/** Height of the ground at a point of the plan, m. */
type Field = (x: number, y: number) => number;
const fieldOf = (origin: Origin, ground: Ground): Field => (x, y) => ground.height(v3.normalize(placePose(origin, { at: [x, y], headingDeg: 0 }, ground.radius, ground.radius).p));

export interface SiteReport {
  /** By slot: between which heights over the reference it can stand level; null = it cannot. */
  spans: Map<string, Span | null>;
  /** Largest difference of height between two modules that are joined, m; one height for all = 0. */
  step: number;
  spots: { id: string; slopeDeg: number; relief: number; /** m on wheels to the first module; null = there is none. */ way: number | null; /** What of the plan stands in its circle. */ in: string | null }[];
}

export function slopeAt(h: Field, x: number, y: number): number {
  let worst = 0;
  for (let a = -8; a <= 8; a += 4) {
    for (let b = -8; b <= 8; b += 4) worst = Math.max(worst, Math.hypot(h(x + a + 4, y + b) - h(x + a - 4, y + b), h(x + a, y + b + 4) - h(x + a, y + b - 4)) / 8);
  }
  return Math.atan(worst) * RAD;
}

export function reliefAt(h: Field, x: number, y: number, radius: number): number {
  let lo = Infinity;
  let hi = -Infinity;
  for (let a = -radius; a <= radius; a += 2) {
    for (let b = -radius; b <= radius; b += 2) {
      if (a * a + b * b > radius * radius) continue;
      const z = h(x + a, y + b);
      lo = Math.min(lo, z);
      hi = Math.max(hi, z);
    }
  }
  return hi - lo;
}

/** The town as a truck finds it when all of it stands: how far it is on wheels from the first module that is joined to others to a point, m. */
export function waysFrom(plan: TownPlan, h: Field, reach: { x0: number; y0: number; x1: number; y1: number }): (x: number, y: number) => number | null {
  const s = LANDING.cell;
  const nx = Math.ceil((reach.x1 - reach.x0) / s) + 1;
  const ny = Math.ceil((reach.y1 - reach.y0) / s) + 1;
  const z = new Float64Array(nx * ny);
  for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) z[i * ny + j] = h(reach.x0 + i * s, reach.y0 + j * s);
  const steep = Math.tan(LANDING.wayDeg * DEG);
  const boxes = boxesOf(plan);
  const from = boxes.get(plan.slots.find((q) => joinedSlots(plan, q.id).length > 0)?.id ?? plan.slots[0]!.id)!;
  /** m from a cell to a box, over the ground. */
  const off = (b: { lo: Vec3; hi: Vec3 }, x: number, y: number): number => Math.hypot(Math.max(0, b.lo.x - x, x - b.hi.x), Math.max(0, b.lo.y - y, y - b.hi.y));
  const open = new Uint8Array(nx * ny);
  const cost = new Float64Array(nx * ny).fill(Infinity);
  const heap: number[] = [];
  const push = (id: number): void => {
    let k = heap.push(id) - 1;
    for (; k > 0 && cost[heap[(k - 1) >> 1]!]! > cost[id]!; k = (k - 1) >> 1) heap[k] = heap[(k - 1) >> 1]!;
    heap[k] = id;
  };
  const pop = (): number => {
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      let k = 0;
      for (;;) {
        let c = 2 * k + 1;
        if (c >= heap.length) break;
        if (c + 1 < heap.length && cost[heap[c + 1]!]! < cost[heap[c]!]!) c++;
        if (cost[heap[c]!]! >= cost[last]!) break;
        heap[k] = heap[c]!;
        k = c;
      }
      heap[k] = last;
    }
    return top;
  };
  for (let i = 1; i < nx - 1; i++) {
    for (let j = 1; j < ny - 1; j++) {
      const id = i * ny + j;
      const x = reach.x0 + i * s;
      const y = reach.y0 + j * s;
      const slope = Math.hypot(z[id + ny]! - z[id - ny]!, z[id + 1]! - z[id - 1]!) / (2 * s);
      if (slope > steep || [...boxes.values()].some((b) => off(b, x, y) < 2)) continue;
      open[id] = 1;
      if (off(from, x, y) < 10) {
        cost[id] = 0;
        push(id);
      }
    }
  }
  while (heap.length > 0) {
    const id = pop();
    for (let a = -1; a <= 1; a++) {
      for (let b = -1; b <= 1; b++) {
        const to = id + a * ny + b;
        const c = cost[id]! + s * Math.hypot(a, b);
        if (open[to] === 1 && c < cost[to]!) {
          cost[to] = c;
          push(to);
        }
      }
    }
  }
  return (x, y) => {
    const c = cost[Math.round((x - reach.x0) / s) * ny + Math.round((y - reach.y0) / s)];
    return c !== undefined && Number.isFinite(c) ? c : null;
  };
}

function reachOf(points: readonly (readonly [number, number])[], more: number): { x0: number; y0: number; x1: number; y1: number } {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return { x0: Math.min(...xs) - more, y0: Math.min(...ys) - more, x1: Math.max(...xs) + more, y1: Math.max(...ys) + more };
}

/** Points of the slots that hang together: where trucks come. */
const heart = (plan: TownPlan): [number, number][] => plan.slots.filter((s) => joinedSlots(plan, s.id).length > 0).map((s) => s.at!);

export function measure(plan: TownPlan, origin: Origin, spots: readonly PlanSpot[], ground: Ground): SiteReport {
  const h = fieldOf(origin, ground);
  const spans = new Map(plan.slots.map((s) => [s.id, stand(origin, { at: s.at!, headingDeg: s.headingDeg }, standardStance(s), ground)]));
  const level = new Map([...spans].filter((e): e is [string, Span] => e[1] !== null));
  const floor = floors(plan, level);
  let step = 0;
  for (const s of plan.slots) for (const j of s.join) if (floor.has(s.id) && floor.has(j.slot)) step = Math.max(step, Math.abs(floor.get(s.id)! - floor.get(j.slot)!));
  const way = waysFrom(plan, h, reachOf([...heart(plan), ...spots.map((s) => s.at)], 60));
  const boxes = boxesOf(plan);
  return {
    spans,
    step,
    spots: spots.map((s) => {
      const [x, y] = s.at;
      const near = [...boxes].find(([, b]) => Math.hypot(Math.max(0, b.lo.x - x, x - b.hi.x), Math.max(0, b.lo.y - y, y - b.hi.y)) < s.radius);
      return { id: s.id, slopeDeg: slopeAt(h, x, y), relief: reliefAt(h, x, y, s.radius), way: way(x, y), in: near?.[0] ?? null };
    }),
  };
}

/** Landing places beside the town, those with the shortest way first. */
export function findSpots(plan: TownPlan, origin: Origin, ground: Ground, count: number): { at: [number, number]; way: number }[] {
  const h = fieldOf(origin, ground);
  const right = Math.max(...heart(plan).map((p) => p[0]));
  const field = { x0: right + 260, x1: right + 700, y0: -280, y1: 280 };
  const way = waysFrom(plan, h, reachOf([...heart(plan), [field.x0, field.y0], [field.x1, field.y1]], 40));
  const some: { at: [number, number]; way: number }[] = [];
  for (let x = Math.ceil(field.x0 / 10) * 10; x <= field.x1; x += 10) {
    for (let y = field.y0; y <= field.y1; y += 10) {
      const m = way(x, y);
      if (m !== null && slopeAt(h, x, y) < LANDING.slopeDeg && reliefAt(h, x, y, 12) < LANDING.relief) some.push({ at: [x, y], way: m });
    }
  }
  const out: typeof some = [];
  for (const c of some.sort((a, b) => a.way - b.way)) if (out.length < count && out.every((o) => Math.hypot(o.at[0] - c.at[0], o.at[1] - c.at[1]) >= LANDING.apart)) out.push(c);
  return out;
}

// ---------------------------------------------------------------------------------------------------- the real one

export async function realGround(defs: DefLibrary, body: BodyId): Promise<{ ground: Ground; load(origin: Origin, radius: number): Promise<void> }> {
  const world = await createRealTerrain(defs, { bodies: [body], cacheBytes: 512 * 1024 * 1024 });
  return {
    ground: { radius: defs.bodies[body]!.radius, height: (dir) => world.heightAt(body, dir) },
    load: async (o, radius) => {
      const got = await world.loadDisc(body, latLonToDir(o.lat, o.lon), radius, 'plan-site');
      if (!got.ok) throw new Error(`the ground of "${body}" did not load`);
    },
  };
}

const originOf = (lat: number, lon: number, headingDeg: number): Origin => ({ lat: lat * DEG, lon: lon * DEG, heading: headingDeg * DEG });

async function main(args: readonly string[]): Promise<void> {
  const id = args.find((a) => !a.startsWith('--'));
  const option = (name: string): number[] | null => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3).split(',').map(Number) ?? null;
  const defs = await loadLibrary();
  const plan = defs.plans?.[id ?? ''];
  if (plan === undefined) throw new Error(`usage: site.ts <${Object.keys(defs.plans ?? {}).join(' | ')}> [--spots=lat,lon,heading | --find=lat,lon]`);

  for (const j of joinsOf(plan)) console.log(`${j.name}: ${j.faces.distance.toFixed(2)} m face to face`);
  for (const o of overlaps(plan)) console.log(`${o} stand in each other`);
  if (plan.orbit !== null) return;

  const { ground, load } = await realGround(defs, plan.sites[0]!.body);
  const spotsAt = option('spots');
  const near = option('find');
  if (spotsAt !== null) {
    const origin = originOf(spotsAt[0]!, spotsAt[1]!, spotsAt[2]!);
    await load(origin, 1200);
    findSpots(plan, origin, ground, 24).forEach((s, i) => console.log(`${JSON.stringify({ id: `LZ-${i + 1}`, at: s.at, headingDeg: 90, radius: 12, kind: 'cargo' })}, way ${s.way.toFixed(0)} m`));
    return;
  }
  if (near !== null) {
    const within = option('within')?.[0] ?? 5000;
    const step = option('step')?.[0] ?? 1000;
    for (let n = -within; n <= within; n += step) {
      for (let e = -within; e <= within; e += step) {
        if (Math.hypot(n, e) > within) continue;
        const lat = near[0]! + (n / ground.radius) * RAD;
        const lon = near[1]! + ((e / ground.radius) * RAD) / Math.cos(near[0]! * DEG);
        await load(originOf(lat, lon, 0), 800);
        for (let heading = 0; heading < 360; heading += 30) {
          const origin = originOf(lat, lon, heading);
          if (!plan.slots.every((s) => stand(origin, { at: s.at!, headingDeg: s.headingDeg }, standardStance(s), ground))) continue;
          const { step: rise, spots } = measure(plan, origin, plan.spots, ground);
          if (spots.every((s) => s.slopeDeg < LANDING.slopeDeg)) console.log(`${lat.toFixed(6)},${lon.toFixed(6)},${heading}: all level, floors at most ${rise.toFixed(2)} m apart`);
        }
      }
    }
    return;
  }
  for (const site of plan.sites) {
    const origin = originOf(site.lat, site.lon, site.headingDeg);
    await load(origin, 1200);
    const r = measure(plan, origin, [...plan.spots, ...site.spots], ground);
    const steep = [...r.spans].filter(([, s]) => s === null).map(([k]) => k);
    console.log(`\n${site.name}: ${r.spans.size - steep.length} of ${r.spans.size} slots level${steep.length > 0 ? ` (not ${steep.join(', ')})` : ''}, floors at most ${r.step.toFixed(2)} m apart`);
    for (const s of r.spots) console.log(`  ${s.id}: slope ${s.slopeDeg.toFixed(1)} degrees, relief ${s.relief.toFixed(2)} m, way ${s.way === null ? 'none' : `${s.way.toFixed(0)} m`}${s.in !== null ? `, in ${s.in}` : ''}`);
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
