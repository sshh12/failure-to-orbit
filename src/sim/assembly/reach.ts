/**
 * WHO IS CONNECTED WITH WHOM: rooms, air, power and pipes are one graph with another word for what passes. Its nodes are the
 * zones of the parts (a part without zones is one node), its edges come from the definitions and from the links:
 *
 *   doors of a form            between two zones of one part, or to the zone of the part it sits on (`@parent`)
 *   two parts of one craft     where a door of either ends at the socket they share
 *   ports                      face to face over a link or a berth, as far as both let the passage through; nobody walks
 *                              through the door of a port with nobody at it
 *
 * Power and pipes run in the walls: they know no doors, and all zones of a part are one to them.
 */
import type { AssemblyLink, Passage, Zone } from '@/core/contracts/assembly';
import type { PartDef } from '@/core/contracts/defs';
import type { DoorDef, ZoneDef } from '@/core/contracts/form';
import type { PartKey } from '@/core/contracts/ids';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { PartRuntime } from '@/sim/vessel/types';
import type { Assembly, Gate, Reach, ReachInput, ReachResult, Way } from './types';

/** How far a door must stand open for a person and for air, as a share of its way. */
const OPEN_TO_WALK = 0.9;
const OPEN_TO_AIR = 0.02;
/** Pa across an opening that nobody walks through and no door opens against. */
export const PRESSURE_STEP = 500;

/** Two sockets this near and face to face are one joint, m and cosine. */
const SOCKETS_MEET = 0.02;
const FACE_TO_FACE = -0.999;
/** m^2 of an opening whose size nothing states. */
const PLAIN_OPENING = 1;

/** What a door leads to besides a zone of its own part. */
const OUTSIDE = -1;
const PARENT = -2;
const PARENT_ZONE = '@parent';

interface Door {
  id: string;
  /** Its place among the doors of the part. */
  index: number;
  a: number;
  b: number;
  /** Middle of the opening, part frame. */
  mid: Vec3;
  area: number;
  /** An opening for air alone. */
  valve: boolean;
  /** From the part a port sits on to the room behind the port's face: a way for people only while somebody is at the port. */
  ofPort: boolean;
}

interface Port {
  id: string;
  at: Vec3;
  keyed: boolean;
  crew: boolean;
  pipe: boolean;
  /** The zone behind its face, and the doors that end at the face, where a link closes them off from the open. */
  zone: number;
  doors: readonly Door[];
}

/** What a definition says of the graph; made once. */
interface PartPlan {
  zones: readonly ZoneDef[];
  /** Number of nodes: at least one. */
  nodes: number;
  doors: readonly Door[];
  ports: readonly Port[];
  sockets: readonly { at: Vec3; out: Vec3; half: number }[];
  cabled: boolean;
  /** No pipe runs through it. */
  solid: boolean;
}

const plans = new WeakMap<PartDef, PartPlan>();

function planOf(def: PartDef): PartPlan {
  const had = plans.get(def);
  if (had !== undefined) return had;
  const form = def.form ?? null;
  const zones = form?.zones ?? [];
  const valves = new Set(def.modules.flatMap((m) => (m.type === 'valve' ? [m.joint] : [])));
  const place = (z: string, d: DoorDef): number => {
    if (z === '') return OUTSIDE;
    if (z === PARENT_ZONE) return PARENT;
    const i = zones.findIndex((x) => x.id === z);
    if (i < 0) throw new Error(`${def.id}: door "${d.id}" names the zone "${z}", which the form does not have`);
    return i;
  };
  const doors = (form?.doors ?? []).map((d, index) => ({
    id: d.id,
    index,
    a: place(d.zoneA, d),
    b: place(d.zoneB, d),
    mid: v3.addScaled(v3.fromTuple(d.at), v3.fromTuple(d.up), d.height / 2),
    area: d.width * d.height,
    valve: d.joint !== null && valves.has(d.joint),
    ofPort: false,
  }));
  const ports = def.modules.flatMap((m): Port[] => {
    if (m.type !== 'dockingPort') return [];
    const node = def.attachNodes.find((n) => n.id === m.node);
    const socket = form?.sockets.find((s) => s.id === m.node);
    const pos = socket?.at ?? node?.pos;
    if (pos === undefined) throw new Error(`${def.id}: its docking port names the attach node "${m.node}", which the part does not have`);
    const at = v3.fromTuple(pos);
    return [
      {
        id: m.id ?? m.type,
        at,
        keyed: socket?.up !== undefined,
        crew: m.transfer.crew,
        pipe: m.transfer.resources.length > 0 && m.transfer.maxRate > 0,
        zone: zoneNear(zones, at),
        doors: doorsAt(doors, at, (socket?.size ?? node!.size) / 2, leadsOut),
      },
    ];
  });
  for (const d of doors) d.ofPort = leadsToParent(d) && ports.some((q) => q.zone === innerOf(d));
  const plan: PartPlan = {
    zones,
    nodes: Math.max(1, zones.length),
    doors,
    ports,
    sockets: (form?.sockets ?? []).map((s) => ({ at: v3.fromTuple(s.at), out: v3.fromTuple(s.out), half: s.size / 2 })),
    cabled: def.modules.some((m) => (m.type === 'generator' || m.type === 'load') && m.cable === true),
    // A port is closed to the engines' feed lines and open to a pump.
    solid: def.crossfeed === false && !ports.some((p) => p.pipe),
  };
  plans.set(def, plan);
  return plan;
}

/** The zone a point is in, or the nearest to it; the first where two are as near. */
function zoneNear(zones: readonly ZoneDef[], p: Vec3): number {
  let best = 0;
  let least = Infinity;
  zones.forEach((z, i) => {
    for (const { at, size } of z.pieces) {
      const d = Math.hypot(Math.max(0, Math.abs(p.x - at[0]) - size[0] / 2), Math.max(0, Math.abs(p.y - at[1]) - size[1] / 2), Math.max(0, Math.abs(p.z - at[2]) - size[2] / 2));
      if (d < least) {
        least = d;
        best = i;
      }
    }
  });
  return best;
}

const outOf = (p: PartRuntime, x: Vec3): Vec3 => v3.add(p.pos, quat.rotate(p.rot, x));
const into = (p: PartRuntime, x: Vec3): Vec3 => quat.rotateInv(p.rot, v3.sub(x, p.pos));

/** One way from a zone of part `a` to a zone of part `b`, through the doors named. */
interface Passageway {
  za: number;
  zb: number;
  doorA: Door | null;
  doorB: Door | null;
}

/** The ways between two parts that meet: any door of the one with any door of the other, or one alone. `za`, `zb`: the zones there when no door says which. */
function throughDoors(doorsA: readonly Door[], za: number, doorsB: readonly Door[], zb: number): Passageway[] {
  if (doorsA.length === 0 && doorsB.length === 0) return [{ za, zb, doorA: null, doorB: null }];
  const sideA = doorsA.length > 0 ? doorsA.map((d) => ({ z: innerOf(d), d })) : [{ z: za, d: null }];
  const sideB = doorsB.length > 0 ? doorsB.map((d) => ({ z: innerOf(d), d })) : [{ z: zb, d: null }];
  return sideA.flatMap((x) => sideB.flatMap((y) => (x.z < 0 || y.z < 0 ? [] : [{ za: x.z, zb: y.z, doorA: x.d, doorB: y.d }])));
}

/** The ways from port to port, which are the same wherever these two kinds meet. */
const over = new WeakMap<Port, WeakMap<Port, readonly Passageway[]>>();
function overPorts(a: Port, b: Port): readonly Passageway[] {
  let from = over.get(a);
  if (from === undefined) over.set(a, (from = new WeakMap()));
  let ways = from.get(b);
  if (ways === undefined) from.set(b, (ways = throughDoors(a.doors, a.zone, b.doors, b.zone)));
  return ways;
}

const leadsOut = (d: Door): boolean => d.a === OUTSIDE || d.b === OUTSIDE;
const leadsToParent = (d: Door): boolean => d.a === PARENT || d.b === PARENT;
const innerOf = (d: Door): number => (d.a >= 0 ? d.a : d.b);
const doorsAt = (doors: readonly Door[], at: Vec3, half: number, leads: (d: Door) => boolean): Door[] => doors.filter((d) => leads(d) && v3.dist(d.mid, at) <= half);

/** Where a part meets its parent: the ways between them, and the doors of either that end there and not in the open. */
interface Joint {
  parent: PartRuntime;
  ways: readonly Passageway[];
  ends: readonly Door[];
}

/** What a part brings into every graph it is in; made once, and again when it goes over to another craft. */
interface Fixed {
  def: PartDef;
  craft: string;
  plan: PartPlan;
  zones: readonly Zone[];
  /** By the place of the door. */
  gates: readonly Gate[];
  /** How it stands to its parent never changes while the one hangs on the other. */
  joint: Joint | null;
}
const fixed = new WeakMap<PartRuntime, Fixed>();

function fixedOf(p: PartRuntime, craft: string): Fixed {
  const had = fixed.get(p);
  if (had !== undefined && had.craft === craft && had.def === p.def) return had;
  const plan = planOf(p.def);
  const part = p.instanceId;
  const made: Fixed = {
    def: p.def,
    craft,
    plan,
    zones: Array.from({ length: plan.nodes }, (_, z) => ({ craft, part, zone: plan.zones[z]?.id ?? '' })),
    gates: plan.doors.map((d) => ({ craft, part, item: d.id })),
    joint: null,
  };
  fixed.set(p, made);
  return made;
}

function jointOf(n: Node, parent: PartRuntime): Joint {
  const { p, fix } = n;
  const had = fix.joint;
  if (had !== null && had.parent === parent) return had;
  const own = fix.plan;
  const other = planOf(parent.def);
  const ways: Passageway[] = [];
  const ends = new Set<Door>();
  for (const s of own.sockets) {
    const at = outOf(p, s.at);
    const out = quat.rotate(p.rot, s.out);
    const met = other.sockets.find((t) => v3.dist(outOf(parent, t.at), at) < SOCKETS_MEET && v3.dot(quat.rotate(parent.rot, t.out), out) < FACE_TO_FACE);
    if (met === undefined) continue;
    const mine = doorsAt(own.doors, s.at, s.half, (d) => leadsOut(d) || leadsToParent(d));
    const theirs = doorsAt(other.doors, met.at, met.half, leadsOut);
    for (const d of [...mine, ...theirs]) ends.add(d);
    if (mine.length + theirs.length > 0) ways.push(...throughDoors(theirs, zoneNear(other.zones, into(parent, at)), mine, zoneNear(own.zones, s.at)));
  }
  for (const d of own.doors) {
    if (!leadsToParent(d) || ends.has(d)) continue;
    ends.add(d);
    ways.push(...throughDoors([], zoneNear(other.zones, into(parent, outOf(p, d.mid))), [d], 0));
  }
  return (fix.joint = { parent, ways, ends: [...ends] });
}

/** A part where it stands in the graph. */
interface Node {
  p: PartRuntime;
  craft: string;
  plan: PartPlan;
  fix: Fixed;
  /** Number of its first zone. */
  first: number;
  /** The ports somebody is at, for walkers. */
  taken: Port[] | null;
}

/** All parts in order; `start[k]` = the place of the first part of assembly k. */
function layOut(assemblies: readonly Assembly[]): { nodes: Node[]; start: number[]; count: number } {
  const nodes: Node[] = [];
  const start: number[] = [];
  let count = 0;
  for (const v of assemblies) {
    start.push(nodes.length);
    for (const p of v.parts) {
      const { craftId: craft } = v.crafts[p.craft]!;
      const fix = fixedOf(p, craft);
      const { plan } = fix;
      nodes.push({ p, craft, plan, fix, first: count, taken: null });
      count += plan.nodes;
    }
  }
  return { nodes, start, count };
}

/** By assembly and part, the number of the part's first zone in a result. */
export function firstZones(assemblies: readonly Assembly[]): number[][] {
  let count = 0;
  return assemblies.map((v) =>
    v.parts.map((p) => {
      const first = count;
      count += planOf(p.def).nodes;
      return first;
    }),
  );
}

/** The port of a part that looks at another part: of an adapter's two the nearer. */
function portTowards(n: Node, other: Node | null): Port | null {
  const ports = n.plan.ports;
  if (ports.length < 2 || other === null) return ports[0] ?? null;
  const goal = other.plan.ports.map((q) => outOf(other.p, q.at));
  if (goal.length === 0) goal.push(other.p.pos);
  const far = (q: Port): number => Math.min(...goal.map((g) => v3.dist(outOf(n.p, q.at), g)));
  return ports.reduce((best, q) => (far(q) < far(best) ? q : best));
}

const nodeOf = (nodes: readonly Node[], key: PartKey): Node | undefined => nodes.find((n) => n.p.instanceId === key.part && n.craft === key.craft);

interface Meeting {
  a: Node;
  b: Node;
  pa: Port | null;
  pb: Port | null;
  join: AssemblyLink['join'];
}

function meetings(input: ReachInput, nodes: readonly Node[], start: readonly number[]): Meeting[] {
  const out: Meeting[] = [];
  input.assemblies.forEach((v, k) => {
    for (const l of v.links) {
      const a = nodes[start[k]! + l.a]!;
      const b = nodes[start[k]! + l.b]!;
      out.push({ a, b, pa: portTowards(a, b), pb: portTowards(b, a), join: l.join });
    }
  });
  for (const { own, host } of input.berths) {
    const a = nodeOf(nodes, own);
    const b = nodeOf(nodes, host);
    // (A berth whose other side is not here joins nothing.)
    if (a !== undefined && b !== undefined) out.push({ a, b, pa: portTowards(a, null), pb: portTowards(b, null), join: 'mated' });
  }
  return out;
}

/** The opening of a port that nothing shuts at its face: as wide as the door behind it. */
const wayIn = (plan: PartPlan): number => (plan.doors.length === 0 ? PLAIN_OPENING : Math.max(...plan.doors.map((d) => d.area)));

/** Every edge that is open now, in a fixed order: the parts' own, then the links, then the berths. `over`: it crosses from port to port. For air, how wide it is and which doors could shut it. */
type Visit = (a: number, b: number, over: boolean, area: number, gates: readonly Gate[]) => void;
const NO_GATES: readonly Gate[] = [];
const gateOf = (n: Node, d: Door): Gate => n.fix.gates[d.index]!;

function eachWay(input: ReachInput, passage: Passage, nodes: readonly Node[], start: readonly number[], visit: Visit): void {
  const doors = passage === 'walk' || passage === 'air';
  const open = (n: Node, d: Door | null): boolean => d === null || ((passage === 'air' || !d.valve) && !input.shut(gateOf(n, d)));
  const level = (a: Node, za: number, b: Node, zb: number): boolean =>
    passage !== 'walk' || input.pressure === undefined || Math.abs(input.pressure(zoneOf(a, za)) - input.pressure(zoneOf(b, zb))) < PRESSURE_STEP;
  const enter = (a: Node, b: Node, over: boolean, w: Passageway): void => {
    if (!open(a, w.doorA) || !open(b, w.doorB) || !level(a, w.za, b, w.zb)) return;
    if (passage !== 'air') return visit(a.first + w.za, b.first + w.zb, over, 0, NO_GATES);
    const gates = [...(w.doorA === null ? [] : [gateOf(a, w.doorA)]), ...(w.doorB === null ? [] : [gateOf(b, w.doorB)])];
    visit(a.first + w.za, b.first + w.zb, over, gates.length === 0 ? wayIn(a.plan) : Math.min(w.doorA?.area ?? Infinity, w.doorB?.area ?? Infinity), gates);
  };
  const met = meetings(input, nodes, start);
  if (passage === 'walk') {
    for (const { a, b, pa, pb, join } of met) {
      if (join === 'latch') continue;
      if (pa !== null) (a.taken ??= []).push(pa);
      if (pb !== null) (b.taken ??= []).push(pb);
    }
  }
  const deserted = (n: Node, d: Door | null): boolean => passage === 'walk' && d !== null && d.ofPort && n.taken?.some((q) => q.zone === innerOf(d)) !== true;
  let k = -1;
  let cable = -1;
  nodes.forEach((n, i) => {
    while (k + 1 < start.length && start[k + 1] === i) {
      k++;
      cable = -1;
    }
    const plan = n.plan;
    if (doors) {
      for (const d of plan.doors) if (d.a >= 0 && d.b >= 0 && open(n, d) && level(n, d.a, n, d.b)) visit(n.first + d.a, n.first + d.b, false, d.area, passage === 'air' ? [gateOf(n, d)] : NO_GATES);
    } else for (let z = 1; z < plan.nodes; z++) visit(n.first, n.first + z, false, 0, NO_GATES);
    if (n.p.parent >= 0) {
      const up = nodes[start[k]! + n.p.parent]!;
      if (!doors) {
        if (passage === 'power' || (!plan.solid && !up.plan.solid)) visit(up.first, n.first, false, 0, NO_GATES);
      } else if (plan.zones.length > 0 && up.plan.zones.length > 0) for (const w of jointOf(n, up.p).ways) if (!deserted(n, w.doorB)) enter(up, n, false, w);
    }
    if (passage === 'power' && plan.cabled) {
      if (cable >= 0) visit(cable, n.first, false, 0, NO_GATES);
      else cable = n.first;
    }
  });
  for (const { a, b, pa, pb, join } of met) {
    if (passage === 'power') visit(a.first, b.first, true, 0, NO_GATES);
    else if (join === 'latch' || pa === null || pb === null) continue;
    else if (passage === 'flow') {
      const valve = (n: Node, q: Port): boolean => q.pipe && !input.shut({ craft: n.craft, part: n.p.instanceId, item: q.id });
      if (valve(a, pa) && valve(b, pb)) visit(a.first, b.first, true, 0, NO_GATES);
    } else if (pa.crew && pb.crew && (passage === 'air' || (pa.keyed && pb.keyed))) {
      // Two ports that may meet at any roll have no common floor: air goes over, nobody walks.
      if (a.plan.zones.length > 0 && b.plan.zones.length > 0) for (const w of overPorts(pa, pb)) enter(a, b, true, w);
    }
  }
}

const zoneOf = (n: Node, z: number): Zone => n.fix.zones[z]!;

export const reach: Reach = (input, passage) => {
  const { nodes, start, count } = layOut(input.assemblies);
  const group = new Int32Array(count);
  for (let i = 0; i < count; i++) group[i] = i;
  const find = (i: number): number => {
    while (group[i] !== i) i = group[i] = group[group[i]!]!;
    return i;
  };
  eachWay(input, passage, nodes, start, (a, b) => {
    const ra = find(a);
    const rb = find(b);
    // The lower number leads, so a group is known by its first zone.
    if (ra < rb) group[rb] = ra;
    else group[ra] = rb;
  });
  const zones: Zone[] = [];
  for (const n of nodes) for (const z of n.fix.zones) zones.push(z);
  for (let i = 0; i < count; i++) group[i] = group[group[i]!]!;
  return { zones, group };
};

/** The number of a zone in a result, or of the first zone of a part; -1 = it is not there. */
export const zoneIndex = (r: ReachResult, key: PartKey, zone?: string): number =>
  r.zones.findIndex((z) => z.part === key.part && z.craft === key.craft && (zone === undefined || z.zone === zone));

/**
 * The parts on the way, both ends among them. The fewest ports are crossed; of ways with as many, the one through the fewest zones;
 * of those the one whose edges come first.
 */
export const way: Way = (input, reached, from, to, passage) => {
  if (reached.group[from] === undefined || reached.group[from] !== reached.group[to]) return null;
  const { nodes, start, count } = layOut(input.assemblies);
  const next: { to: number; over: boolean }[][] = Array.from({ length: count }, () => []);
  eachWay(input, passage, nodes, start, (a, b, over) => {
    next[a]!.push({ to: b, over });
    next[b]!.push({ to: a, over });
  });
  const by = new Int32Array(count).fill(-1);
  // One round for each port crossed; in a round, zones by the number of zones before them.
  let round: [zone: number, via: number][][] = [[[from, from]]];
  while (round.length > 0 && by[to] === -1) {
    const later: typeof round = [];
    for (let far = 0; far < round.length; far++) {
      for (const [i, via] of round[far] ?? []) {
        if (by[i] !== -1) continue;
        by[i] = via;
        for (const e of next[i]!) if (by[e.to] === -1) ((e.over ? later : round)[far + 1] ??= []).push([e.to, i]);
      }
    }
    round = later;
  }
  if (by[to] === -1) return null;
  const out: PartKey[] = [];
  for (let i = to; ; i = by[i]!) {
    const { craft, part } = reached.zones[i]!;
    const last = out[out.length - 1];
    if (last === undefined || last.part !== part || last.craft !== craft) out.push({ craft, part });
    if (i === from) return out.reverse();
  }
};

/** What the air of a set of assemblies can do now: go from zone to zone, and get out. Areas in m^2. */
export interface AirWays {
  zones: readonly Zone[];
  /** m^3, and whether it holds pressure at all. */
  rooms: readonly { volume: number; sealed: boolean }[];
  between: { a: number; b: number; area: number; gates: readonly Gate[] }[];
  out: { zone: number; area: number }[];
}

/** Of a berth it is enough to know one side: the door there then leads to somebody's room, which keeps its air, and not into the open. */
export function airWays(input: ReachInput): AirWays {
  const { nodes, start } = layOut(input.assemblies);
  const ways: AirWays = {
    zones: nodes.flatMap((n) => n.fix.zones),
    rooms: nodes.flatMap((n) => (n.plan.zones.length === 0 ? [{ volume: 0, sealed: false }] : n.plan.zones.map((z) => ({ volume: z.volume, sealed: z.sealed })))),
    between: [],
    out: [],
  };
  eachWay(input, 'air', nodes, start, (a, b, _over, area, gates) => ways.between.push({ a, b, area, gates }));
  // Doors that end at another part, and ports that somebody is at, do not lead into the open.
  const closed = new Map<Node, Set<Door>>();
  const close = (n: Node, doors: readonly Door[]): void => {
    const had = closed.get(n) ?? new Set();
    for (const d of doors) had.add(d);
    closed.set(n, had);
  };
  input.assemblies.forEach((v, k) => {
    v.parts.forEach((p, i) => {
      if (p.parent < 0) return;
      const n = nodes[start[k]! + i]!;
      const up = nodes[start[k]! + p.parent]!;
      const { ends } = jointOf(n, up.p);
      close(n, ends);
      close(up, ends);
    });
  });
  const takenAt = new Map<Node, Set<Port>>();
  const take = (n: Node, q: Port): void => {
    close(n, q.doors);
    takenAt.set(n, (takenAt.get(n) ?? new Set()).add(q));
  };
  for (const { a, b, pa, pb, join } of meetings(input, nodes, start)) {
    if (join === 'latch' || pa === null || pb === null) continue;
    take(a, pa);
    take(b, pb);
  }
  for (const { own, host } of input.berths) {
    for (const key of [own, host]) {
      const n = nodeOf(nodes, key);
      const q = n === undefined ? null : portTowards(n, null);
      if (n !== undefined && q !== null) take(n, q);
    }
  }
  for (const n of nodes) {
    const plan = n.plan;
    if (plan.zones.length === 0) continue;
    for (const d of plan.doors) {
      const inner = Math.max(d.a, d.b);
      if (inner < 0 || Math.min(d.a, d.b) >= 0 || closed.get(n)?.has(d) || input.shut(gateOf(n, d))) continue;
      ways.out.push({ zone: n.first + inner, area: d.area });
    }
    for (const q of plan.ports) {
      // A port whose door is behind its face stands open to space when nobody is at it.
      if (!q.crew || takenAt.get(n)?.has(q) || q.doors.length > 0) continue;
      ways.out.push({ zone: n.first + q.zone, area: wayIn(plan) });
    }
  }
  return ways;
}

/** The answer of `ReachInput.shut` from how far each door and valve stands open, 0 shut .. 1 open. */
export const shutBy =
  (passage: Passage, openness: (gate: Gate) => number): ReachInput['shut'] =>
  (gate) =>
    openness(gate) < (passage === 'walk' ? OPEN_TO_WALK : OPEN_TO_AIR);
