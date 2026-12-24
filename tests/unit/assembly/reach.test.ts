import type { Passage } from '@/core/contracts/assembly';
import type { PartDef } from '@/core/contracts/defs';
import { airWays, reach, ringsToClose, shutBy, way, zoneIndex, type Assembly, type Gate, type ReachInput } from '@/sim/assembly';
import { linkRoll } from '@/sim/vessel/assemble';
import { describe, expect, it } from 'vitest';
import { dice, door, driven, facing, formDef, partDef, portDef, room, slide, socket, Yard } from './build';

const PASSAGES: Passage[] = ['walk', 'air', 'power', 'flow'];
const gate = (g: Gate): string => `${g.craft}/${g.part}/${g.item}`;

// ------------------------------------------------------------------------ random graphs and a plain search

/** One edge as the builder of the graph meant it. */
interface Meant {
  a: string;
  b: string;
  gates: string[];
  link: boolean;
}

interface Drawn {
  input: ReachInput;
  /** Every zone by name, and every edge for each passage, whatever stands open. */
  zones: string[];
  meant: Record<Passage, Meant[]>;
  shut: Set<string>;
  pressure: Map<string, number>;
}

/** Rooms in a row, doors between them; a hatch at each end if asked for; a valve beside the first door. */
function moduleDef(id: string, n: number, o: { top: boolean; bottom: boolean; solid: boolean; valve: boolean }): PartDef {
  const between = Array.from({ length: n - 1 }, (_, i) => door(`d${i}`, `z${i}`, `z${i + 1}`, 2 * i + 2));
  const doors = [
    ...between,
    ...(o.top ? [door('top', `z${n - 1}`, '', 2 * n)] : []),
    ...(o.bottom ? [door('bottom', '', 'z0', 0)] : []),
    ...(o.valve && n > 1 ? [door('valve', 'z0', 'z1', 2, { width: 0.15, height: 0.15 })] : []),
  ];
  return partDef(id, {
    ...(o.solid ? { crossfeed: false } : {}),
    modules: o.valve ? [{ type: 'valve', joint: 'valve' }] : [],
    form: formDef(id, { zones: Array.from({ length: n }, (_, i) => room(`z${i}`, 2 * i, 2 * i + 2)), doors, joints: doors.map((d) => slide(d.id)), sockets: [socket('low', 0, -1), socket('high', 2 * n, 1)] }),
  });
}

function draw(seed: number): Drawn {
  const rnd = dice(seed);
  const one = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const zones: string[] = [];
  const meant: Record<Passage, Meant[]> = { walk: [], air: [], power: [], flow: [] };
  const gates: string[] = [];
  const both = (list: Passage[], m: Meant): void => list.forEach((k) => meant[k].push(m));
  const ports: { name: string; yard: Yard; i: number; crew: boolean; pipe: boolean; keyed: boolean; craft: string; part: string }[] = [];
  const yards = Array.from({ length: 1 + Math.floor(rnd() * 2) }, () => new Yard());
  let made = 0;
  for (const yard of yards) {
    const crafts = 1 + Math.floor(rnd() * 5);
    for (let c = 0; c < crafts; c++) {
      const craft = `c${made++}`;
      yard.craft(craft);
      const modules: { i: number; n: number; name: string; solid: boolean; o: { top: boolean } }[] = [];
      const count = 1 + Math.floor(rnd() * 3);
      for (let m = 0; m < count; m++) {
        const n = 1 + Math.floor(rnd() * 3);
        const o = { top: rnd() < 0.5, bottom: rnd() < 0.5, solid: rnd() < 0.25, valve: rnd() < 0.3 };
        const below = modules[m - 1];
        const i = yard.part(`m${m}`, moduleDef(`${craft}-m${m}`, n, o), below?.i ?? -1, { x: 0, y: below === undefined ? 0 : 2 * below.n, z: 0 });
        const name = `${craft}/m${m}`;
        for (let z = 0; z < n; z++) zones.push(`${name}/z${z}`);
        for (let z = 1; z < n; z++) {
          both(['walk', 'air'], { a: `${name}/z${z - 1}`, b: `${name}/z${z}`, gates: [`${name}/d${z - 1}`], link: false });
          both(['power', 'flow'], { a: `${name}/z0`, b: `${name}/z${z}`, gates: [], link: false });
        }
        if (o.valve && n > 1) both(['air'], { a: `${name}/z0`, b: `${name}/z1`, gates: [`${name}/valve`], link: false });
        gates.push(...['top', 'bottom', 'valve', 'd0', 'd1'].map((d) => `${name}/${d}`));
        if (below !== undefined) {
          const hatches = [...(below.o.top ? [`${below.name}/top`] : []), ...(o.bottom ? [`${name}/bottom`] : [])];
          if (hatches.length > 0) both(['walk', 'air'], { a: `${below.name}/z${below.n - 1}`, b: `${name}/z0`, gates: hatches, link: false });
          both(['power'], { a: `${below.name}/z0`, b: `${name}/z0`, gates: [], link: false });
          if (!below.solid && !o.solid) both(['flow'], { a: `${below.name}/z0`, b: `${name}/z0`, gates: [], link: false });
        }
        modules.push({ i, n, name, solid: o.solid, o });
      }
      const sides = 2 + Math.floor(rnd() * 3);
      for (let s = 0; s < sides; s++) {
        const m = one(modules);
        const z = Math.floor(rnd() * m.n);
        const side = s % 2 === 0 ? 1 : -1;
        const o = { keyed: rnd() < 0.8, crew: rnd() < 0.9, resources: rnd() < 0.8 ? ['LOX'] : [] };
        const i = yard.part(`p${s}`, portDef(`${craft}-p${s}`, o), m.i, { x: 2 * side, y: 2 * z + 1, z: 0 }, facing(side, 0));
        const name = `${craft}/p${s}`;
        zones.push(`${name}/lip`);
        gates.push(`${name}/door`, `${name}/dockingPort`);
        both(['walk', 'air'], { a: `${m.name}/z${z}`, b: `${name}/lip`, gates: [`${name}/door`], link: false });
        both(['power'], { a: `${m.name}/z0`, b: `${name}/lip`, gates: [], link: false });
        const pipe = o.resources.length > 0;
        if (pipe && !m.solid) both(['flow'], { a: `${m.name}/z0`, b: `${name}/lip`, gates: [], link: false });
        ports.push({ name, yard, i, crew: o.crew, pipe, keyed: o.keyed, craft, part: `p${s}` });
      }
    }
  }
  const berths: ReachInput['berths'][number][] = [];
  const free = [...ports];
  const met = new Set<string>();
  while (free.length > 1 && rnd() < 0.9) {
    const a = free.splice(Math.floor(rnd() * free.length), 1)[0]!;
    const b = free.splice(Math.floor(rnd() * free.length), 1)[0]!;
    const join = a.yard === b.yard ? one(['mated', 'mated', 'flex', 'latch'] as const) : 'berth';
    if (join === 'berth') berths.push({ own: { craft: a.craft, part: a.part }, host: { craft: b.craft, part: b.part }, roll: 0, gap: 1.5 });
    else a.yard.link(a.i, b.i, join);
    const edge = { a: `${a.name}/lip`, b: `${b.name}/lip`, link: true };
    both(['power'], { ...edge, gates: [] });
    if (join === 'latch') continue;
    met.add(edge.a).add(edge.b);
    if (a.crew && b.crew) both(a.keyed && b.keyed ? ['walk', 'air'] : ['air'], { ...edge, gates: [] });
    if (a.pipe && b.pipe) both(['flow'], { ...edge, gates: [`${a.name}/dockingPort`, `${b.name}/dockingPort`] });
  }
  // Nobody goes through the door of a port with nobody at it.
  meant.walk = meant.walk.filter((e) => e.link || !e.b.endsWith('/lip') || met.has(e.b));
  const shut = new Set(gates.filter(() => rnd() < 0.25));
  const pressure = new Map(zones.map((z) => [z, rnd() < 0.1 ? 0 : 56500 + 200 * rnd()]));
  return { input: { assemblies: yards, berths, shut: (g) => shut.has(gate(g)), pressure: (z) => pressure.get(`${z.craft}/${z.part}/${z.zone}`)! }, zones, meant, shut, pressure };
}

const partOf = (zone: string): string => zone.slice(0, zone.lastIndexOf('/'));

/** The edges that are open, asked one by one. */
const openEdges = (d: Drawn, passage: Passage): Meant[] => d.meant[passage].filter((e) => e.gates.every((g) => !d.shut.has(g)) && (passage !== 'walk' || Math.abs(d.pressure.get(e.a)! - d.pressure.get(e.b)!) < 500));

/** Fewest links from a zone to every zone it can get to, by going on until nothing changes. */
function plainSearch(edges: Meant[], from: string): Map<string, number> {
  const far = new Map([[from, 0]]);
  for (let changed = true; changed; ) {
    changed = false;
    for (const e of edges) {
      for (const [x, y] of [[e.a, e.b], [e.b, e.a]] as const) {
        const next = (far.get(x) ?? Infinity) + (e.link ? 1 : 0);
        if (next < (far.get(y) ?? Infinity)) {
          far.set(y, next);
          changed = true;
        }
      }
    }
  }
  return far;
}

describe('who is connected with whom', () => {
  it('is what a plain search finds, for two hundred random graphs and everything that passes', () => {
    let joined = 0;
    let apart = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const d = draw(seed);
      for (const passage of PASSAGES) {
        const r = reach(d.input, passage);
        const names = r.zones.map((z) => `${z.craft}/${z.part}/${z.zone}`);
        expect([...names].sort()).toEqual([...d.zones].sort());
        const edges = openEdges(d, passage);
        for (let i = 0; i < names.length; i++) {
          const found = plainSearch(edges, names[i]!);
          const same = names.filter((_, j) => r.group[j] === r.group[i]);
          expect(new Set(same), `seed ${seed} ${passage} ${names[i]}`).toEqual(new Set(found.keys()));
          joined += found.size - 1;
          apart += names.length - found.size;
        }
      }
    }
    expect(joined).toBeGreaterThan(10_000);
    expect(apart).toBeGreaterThan(10_000);
  });

  it('leads people the way that crosses the fewest ports, through open doors only', () => {
    let across = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const d = draw(seed);
      for (const passage of ['walk', 'flow'] as const) {
        const r = reach(d.input, passage);
        const names = r.zones.map((z) => `${z.craft}/${z.part}/${z.zone}`);
        const edges = openEdges(d, passage);
        const links = new Set(edges.filter((e) => e.link).flatMap((e) => [`${e.a} ${e.b}`, `${e.b} ${e.a}`]).map((s) => s.replaceAll('/lip', '')));
        const steps = new Set(edges.flatMap((e) => [`${e.a} ${e.b}`, `${e.b} ${e.a}`]).map((s) => s.split(' ').map(partOf).join(' ')));
        for (const start of new Set([0, names.length >> 1, names.length - 1])) {
          const found = plainSearch(edges, names[start]!);
          names.forEach((name, i) => {
            const parts = way(d.input, r, start, i, passage);
            expect(parts !== null, `seed ${seed} ${passage} ${name}`).toBe(found.has(name));
            if (parts === null) return;
            const keys = parts.map((k) => `${k.craft}/${k.part}`);
            expect(keys[0]).toBe(partOf(names[start]!));
            expect(keys[keys.length - 1]).toBe(partOf(name));
            let crossed = 0;
            for (let k = 1; k < keys.length; k++) {
              expect(steps.has(`${keys[k - 1]} ${keys[k]}`)).toBe(true);
              if (links.has(`${keys[k - 1]} ${keys[k]}`)) crossed++;
            }
            expect(crossed).toBe(found.get(name));
            if (crossed > 1) across++;
          });
        }
      }
    }
    expect(across).toBeGreaterThan(100);
  });
});

// ------------------------------------------------------------------------ rooms one can name

/** Two rooms with a port each, joined. */
function pair(join: 'mated' | 'flex' | 'latch' = 'mated', keyed = true): { yard: Yard; input: (shut?: string[]) => ReachInput } {
  const yard = new Yard();
  const hut = partDef('hut', { form: formDef('hut', { zones: [room('in', 0, 4)] }) });
  yard.craft('a');
  yard.part('hut', hut);
  const pa = yard.part('port', portDef('ring', { keyed }), 0, { x: 2, y: 2, z: 0 }, facing(1, 0));
  yard.craft('b');
  const b = yard.part('hut', hut, -1, { x: 5, y: 0, z: 0 });
  const pb = yard.part('port', portDef('ring', { keyed }), b, { x: -2, y: 2, z: 0 }, facing(-1, 0));
  yard.link(pa, pb, join);
  return { yard, input: (shut = []) => ({ assemblies: [yard], berths: [], shut: (g) => shut.includes(gate(g)) }) };
}
const joined = (input: ReachInput, passage: Passage): boolean => {
  const r = reach(input, passage);
  return r.group[zoneIndex(r, { craft: 'a', part: 'hut' })] === r.group[zoneIndex(r, { craft: 'b', part: 'hut' })];
};

describe('two rooms at one pair of ports', () => {
  it('are one way for people when both doors are open, and each side can shut its own', () => {
    const { input } = pair();
    expect(joined(input(), 'walk')).toBe(true);
    expect(joined(input(['a/port/door']), 'walk')).toBe(false);
    expect(joined(input(['b/port/door']), 'air')).toBe(false);
    expect(joined(input(['a/port/door', 'b/port/door']), 'power')).toBe(true);
  });

  it('let air through a door that has only begun to open, and people when it stands wide', () => {
    const { yard } = pair();
    const at = (passage: Passage, open: number): boolean => joined({ assemblies: [yard], berths: [], shut: shutBy(passage, () => open) }, passage);
    expect([at('air', 0.01), at('air', 0.05), at('walk', 0.5), at('walk', 0.95)]).toEqual([false, true, false, true]);
  });

  it('give power and nothing else to cargo in a latch, and no floor to walk on where a port has no up', () => {
    const latched = pair('latch').input();
    expect(PASSAGES.map((p) => joined(latched, p))).toEqual([false, false, true, false]);
    const plain = pair('mated', false).input();
    expect(PASSAGES.map((p) => joined(plain, p))).toEqual([false, true, true, true]);
  });

  it('leak through an open door only at a port with nobody at it', () => {
    const { yard, input } = pair();
    expect(airWays(input()).out).toEqual([]);
    yard.links.length = 0;
    const ways = airWays(input());
    expect(ways.out.map((o) => ways.zones[o.zone]!.part)).toEqual(['port', 'port']);
  });
});

describe('a ring of six', () => {
  /** Six rooms on a circle, a port at each neighbour; the first five joined one after the other. */
  function ring(): { yard: Yard; last: number } {
    const yard = new Yard();
    const hut = partDef('node', { form: formDef('node', { zones: [room('in', -2, 2)] }), modules: [driven('x')] });
    const side = 5;
    const corner = (k: number): { x: number; y: number } => ({ x: side * Math.cos((k * Math.PI) / 3), y: side * Math.sin((k * Math.PI) / 3) });
    const ports: { left: number; right: number }[] = [];
    let last = 0;
    for (let k = 0; k < 6; k++) {
      yard.craft(`n${k}`);
      const here = corner(k);
      last = yard.part('hut', hut, -1, { ...here, z: 0 });
      const towards = (to: number): number => {
        const there = corner(to);
        const [x, y] = [(there.x - here.x) / side, (there.y - here.y) / side];
        return yard.part(to === (k + 1) % 6 ? 'right' : 'left', portDef('ring'), last, { x: 2 * x, y: 2 * y, z: 0 }, facing(x, y));
      };
      ports.push({ left: towards((k + 5) % 6), right: towards((k + 1) % 6) });
      if (k > 0) yard.link(ports[k - 1]!.right, ports[k]!.left);
    }
    return { yard, last };
  }

  it('closes at two ports when its last room docks at one, and holds when any one is let go', () => {
    const { yard, last } = ring();
    const closing = ringsToClose(yard, last);
    expect(closing.map((l) => [yard.parts[l.a]!, yard.parts[l.b]!].map((p) => `${yard.crafts[p.craft]!.craftId}/${p.instanceId}`))).toEqual([['n0/left', 'n5/right']]);
    const axis = { x: Math.cos((-60 * Math.PI) / 180), y: Math.sin((-60 * Math.PI) / 180), z: 0 };
    expect(Math.abs(closing[0]!.roll)).toBeCloseTo(Math.abs(linkRoll(yard.parts[closing[0]!.a]!, yard.parts[closing[0]!.b]!, axis)), 9);
    const all = [...yard.links, ...closing];
    expect(all).toHaveLength(6);
    for (let open = 0; open < 6; open++) {
      const left: Assembly = { parts: yard.parts, crafts: yard.crafts, links: all.filter((_, k) => k !== open) };
      const input: ReachInput = { assemblies: [left], berths: [], shut: () => false };
      const r = reach(input, 'walk');
      // The two port doors that lead to nobody now are no way; every room still is.
      expect(new Set(r.zones.flatMap((z, i) => (z.part === 'hut' ? [r.group[i]] : []))).size).toBe(1);
      const [a, b] = [open, (open + 1) % 6].map((k) => zoneIndex(r, { craft: `n${k}`, part: 'hut' }));
      expect(new Set(way(input, r, a!, b!, 'walk')!.map((k) => k.craft)).size).toBe(6);
    }
  });

  it('does not close where the faces are three centimetres apart or a ring is of another kind', () => {
    const { yard, last } = ring();
    const right = yard.parts[yard.parts.length - 1]!;
    const stood = right.pos;
    right.pos = { ...stood, z: 0.03 };
    expect(ringsToClose(yard, last)).toEqual([]);
    right.pos = stood;
    right.def = portDef('other', { type: 'tow' });
    expect(ringsToClose(yard, last)).toEqual([]);
  });
});
