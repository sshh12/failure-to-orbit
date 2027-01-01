/** How crafts are joined: upright or not at all, in rings, by a latch; and what is pumped between them. */
import { holdOn } from '@/sim/support/hold';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { reach } from '@/sim/assembly';
import { meeting } from '@/sim/contact/capture';
import { decodeIsland, type Island } from '@/sim/island';
import type { PortRef } from '@/sim/island/docking';
import { cloneVessel } from '@/sim/vessel/assemble';
import { addLink, dockMerge, momentumOf, undock } from '@/sim/vessel/dock';
import { vesselMass } from '@/sim/vessel/massProps';
import type { Vessel } from '@/sim/vessel';
import { arm } from '../docking/dockScenes';
import { craft, lowOrbit } from '../docking/scenes';
import { input, islandAt, loadLibrary, setup, type Setup, TICK0 } from '../sim-island/helpers';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

/** Puts `b` before port `pa` of `a`, its port face to face with it at `gap`, turned `rollDeg` from upright, drifting in at `closing`; `aside`: off its own axis, m. */
function bring(a: Vessel, pa: PortRef, b: Vessel, pb: PortRef, o: { rollDeg?: number; gap?: number; closing?: number; aside?: number } = {}): void {
  const { fa, fb, envelope } = meeting(a.parts[pa.part]!, pa.def, b.parts[pb.part]!, pb.def);
  const n = quat.rotate(a.q, fa.n);
  const u = quat.rotate(quat.fromAxisAngle(n, (o.rollDeg ?? 0) * DEG), quat.rotate(a.q, fa.u));
  const basis = (x: Vec3, z: Vec3): Quat => quat.fromBasis(x, v3.cross(z, x), z);
  b.q = quat.normalize(quat.mul(basis(u, v3.neg(n)), quat.conj(basis(fb.u, fb.n))));
  const turning = quat.rotate(a.q, a.w);
  b.w = quat.rotateInv(b.q, turning);
  const face = v3.add(a.r, quat.rotate(a.q, fa.pos));
  b.r = v3.sub(v3.add(face, v3.scale(n, o.gap ?? 0.05)), quat.rotate(b.q, fb.pos));
  b.r = v3.add(b.r, quat.rotate(b.q, { x: o.aside ?? 0, y: 0, z: 0 }));
  b.v = v3.add(v3.add(a.v, v3.cross(turning, v3.sub(b.r, a.r))), v3.scale(n, -(o.closing ?? (envelope.minClosing + envelope.maxClosing) / 2)));
}

const module = (id: string, vehicle = 'module-node'): Vessel => craft(s.defs, vehicle, id, lowOrbit(s.defs, 'earth', 400e3), v3.zero(), v3.zero(), quat.identity(), 0);
const port = (v: Vessel, craftId: string, part: string): PortRef => {
  const c = v.crafts.findIndex((x) => x.craftId === craftId);
  const i = v.parts.findIndex((p) => p.craft === c && p.instanceId === part);
  const def = v.parts[i]!.def.modules.find((m) => m.type === 'dockingPort')!;
  return { part: i, def } as PortRef;
};

/** Half the long axis of the orbit the only vessel of an island is on, by its centre of mass. */
const orbitOf = (island: Island): number => {
  const { com, comVelocity } = momentumOf(island.members[0]!.vessel);
  return 1 / (2 / v3.len(com) - v3.dot(comVelocity, comVelocity) / s.defs.bodies['earth']!.mu);
};

/** Steps until the island is one vessel, or the time is over. */
function settle(island: Island, seconds: number, members = 1): string[] {
  const told: string[] = [];
  for (let i = 0; i < seconds * 120 && island.members.length !== members; i++) {
    for (const e of island.step().events) told.push(e.type === 'captureLost' ? `missed by ${e.limit ?? e.reason}` : e.type);
  }
  return told;
}

describe('two rooms with a floor', () => {
  it.each([90, 180, -90, 20])('turned %s degrees they do not dock', (rollDeg) => {
    const island = islandAt(s, 'earth');
    const [a, b] = [module('one'), module('two')];
    bring(a, arm(a, 'a'), b, arm(b, 'b'), { rollDeg });
    island.add(a);
    island.add(b);
    expect(settle(island, 20)).toContain('missed by roll');
    expect(island.members).toHaveLength(2);
  });

  it('upright they do, and stand on one floor, whether the port has a door or none', () => {
    for (const [on, by, rollDeg] of [['a', 'b', 4], ['t', 'b', -3]] as const) {
      const island = islandAt(s, 'earth');
      const [a, b] = [module('one'), module('two')];
      bring(a, arm(a, on), b, arm(b, by), { rollDeg });
      island.add(a);
      island.add(b);
      expect(settle(island, 60), on).toContain('docked');
      const v = island.members[0]!.vessel;
      const hulls = v.parts.filter((p) => p.instanceId === 'hull');
      const up = (k: number): Vec3 => quat.rotate(hulls[k]!.rot, { x: 0, y: 0, z: 1 });
      if (on === 'a') expect(v3.dot(up(0), up(1))).toBeCloseTo(1, 9);
      expect(v.links.map((l) => l.join)).toEqual(['mated']);
    }
  });
});

describe('a ring of six rooms in orbit', () => {
  /** A ladder two wide: each new room is brought to a port of one that is there. */
  const PLAN = [
    ['r2', 'r1', 'a', 'b'],
    ['r3', 'r2', 'a', 'b'],
    ['r4', 'r3', 'r', 'l'],
    ['r5', 'r4', 'b', 'a'],
    ['r6', 'r5', 'b', 'a'],
  ] as const;

  const ring = (): Island => {
    const island = islandAt(s, 'earth');
    const v = module('r1');
    for (const p of ['a', 'b', 'l', 'r']) arm(v, p);
    for (const [id, at, on, by] of PLAN) {
      const next = module(id);
      for (const p of ['a', 'b', 'l', 'r']) arm(next, p);
      bring(v, port(v, at, on), next, port(next, id, by), id === 'r6' ? { gap: 0.5, aside: 0.06 } : { gap: 0, closing: 0 });
      // (The last is flown in, the others stand there.)
      if (id !== 'r6') dockMerge(v, next, port(v, at, on).part, port(next, id, by).part, TICK0);
      else {
        island.add(v);
        island.add(next);
        expect(settle(island, 90), id).toContain('docked');
      }
    }
    return island;
  };
  /** Whether everybody can still get to every room, by the crafts' names. */
  const rooms = (v: Vessel): number => {
    const { zones, group } = reach({ assemblies: [v], berths: [], shut: () => false }, 'walk');
    return new Set(zones.flatMap((z, i) => (z.part === 'hull' ? [group[i]!] : []))).size;
  };

  it('the sixth closes more ports than the one it came to; any may be opened, and the ring holds', () => {
    const island = ring();
    const v = island.members[0]!.vessel;
    expect(v.crafts).toHaveLength(6);
    const byCraft = v.links.map((l) => [l.a, l.b].map((i) => v.crafts[v.parts[i]!.craft]!.craftId).sort().join('-')).sort();
    expect(byCraft).toEqual(['r1-r2', 'r1-r6', 'r2-r3', 'r2-r5', 'r3-r4', 'r4-r5', 'r5-r6']);
    expect(rooms(v)).toBe(1);
    // It is in the bytes as it is in the island.
    const copy = decodeIsland(s.deps, island.encode());
    expect(copy.members[0]!.vessel.links).toEqual(v.links);
    for (let k = 0; k < v.links.length; k++) {
      const w = cloneVessel(v);
      const spawned: Vessel[] = [];
      expect(undock(w, k, 800, { ut: 0, env: null as never, instant: false, events: [], spawned })).toEqual([]);
      expect(w.links).toHaveLength(6);
      expect(rooms(w)).toBe(1);
      expect(w.v).toEqual(v.v);
    }
  });
});

describe('a latch', () => {
  const held = (): { v: Vessel; at: number } => {
    const [a, b] = [module('store'), module('load', 'module-hab')];
    for (const v of [a, b]) for (const p of ['a', 'b']) arm(v, p);
    const keel = b.parts.findIndex((p) => p.instanceId === 'cargo-top');
    const top = a.parts.findIndex((p) => p.instanceId === 'cargo-top');
    b.r = v3.add(a.r, { x: 0.02, y: 0, z: 4.6 });
    dockMerge(a, b, top, keel, TICK0, undefined, 'latch');
    return { v: a, at: top };
  };

  it('holds a load where it is, quiet, and lets go of it without a push', () => {
    const { v } = held();
    expect(v.links).toMatchObject([{ join: 'latch', gap: 0 }]);
    const load = v.parts.findIndex((p) => p.instanceId === 'hull' && p.craft === 1);
    expect(v.parts[load]!.pos.x).toBeCloseTo(0.02, 6);
    const ports = (w: Vessel, craftId: string): string[] => {
      const c = w.crafts.findIndex((x) => x.craftId === craftId);
      return w.parts.filter((p) => p.craft === c).flatMap((p) => p.modules.flatMap((m) => (m.type === 'dockingPort' ? [m.state] : [])));
    };
    expect(new Set(ports(v, 'load'))).toEqual(new Set(['disabled']));
    expect(ports(v, 'store')).toContain('ready');
    const spawned: Vessel[] = [];
    const [free] = undock(v, 0, 800, { ut: 0, env: null as never, instant: false, events: [], spawned });
    expect(v3.dist(free!.v, v.v)).toBeLessThan(1e-9);
    expect(new Set(ports(free!, 'load'))).toEqual(new Set(['ready']));
  });

  it('closes on what lies on the ground without waking either, and what it lets go lies there still', () => {
    const [a, b] = [module('store'), module('load', 'module-hab')];
    b.r = v3.add(a.r, { x: 0, y: 0, z: 4.6 });
    for (const v of [a, b]) {
      v.hold = holdOn('asleep', { kind: 'body', body: 'moon' }, { ...v.r }, { ...v.q });
      v.surface = 'landed';
    }
    const where = { ...b.r };
    dockMerge(a, b, a.parts.findIndex((p) => p.instanceId === 'cargo-top'), b.parts.findIndex((p) => p.instanceId === 'cargo-top'), TICK0, undefined, 'latch');
    expect(a.hold?.kind).toBe('asleep');
    const [free] = undock(a, 0, 800, { ut: 0, env: null as never, instant: false, events: [], spawned: [] });
    expect([a.hold?.kind, free!.hold?.kind]).toEqual(['asleep', 'asleep']);
    expect(v3.dist(free!.hold!.p, where)).toBeLessThan(1e-6);
  });

  it('is no port to a second latch or to a hose: each link says how it joins, in every copy', () => {
    const { v, at } = held();
    addLink(v, at, v.parts.findIndex((p) => p.instanceId === 'cargo-keel' && p.craft === 1), 'latch');
    v.links.push({ a: v.parts.findIndex((p) => p.instanceId === 'a' && p.craft === 0), b: v.parts.findIndex((p) => p.instanceId === 'b' && p.craft === 1), roll: 0, join: 'flex', gap: 3.5 });
    const island = islandAt(s, 'earth');
    island.add(v);
    const copy = decodeIsland(s.deps, island.encode()).members[0]!.vessel;
    expect(copy.links.map((l) => [l.join, l.gap])).toEqual([['latch', 0], ['latch', 0], ['flex', 3.5]]);
  });
});

describe('fuel from a tanker to a lander', () => {
  const LANDER = 52_000;
  /** The library with tanks and ports of the sizes the crews use. */
  const large = (defs: DefLibrary): DefLibrary => {
    const change = (id: string, f: (p: PartDef) => void): [string, PartDef] => {
      const p = structuredClone(defs.parts[id]!);
      f(p);
      return [id, p];
    };
    const tank = (kg: number) => (p: PartDef): void => {
      p.resources!.find((r) => r.resource === 'LOX')!.capacity = (kg * 18) / 23;
      p.resources!.find((r) => r.resource === 'CH4')!.capacity = (kg * 5) / 23;
    };
    const wide = (p: PartDef): void => {
      for (const m of p.modules) if (m.type === 'dockingPort') m.transfer.maxRate = 200;
    };
    return { ...defs, parts: { ...defs.parts, ...Object.fromEntries([change('egret-tank', tank(LANDER)), change('pelican-tank', tank(60_000)), change('dock-port-c', wide)]) } };
  };
  const kg = (island: Island, craftId: string): number => {
    for (const { vessel: v } of island.members) {
      const c = v.crafts.findIndex((x) => x.craftId === craftId);
      if (c >= 0) return v.parts.reduce((sum, p) => sum + (p.craft === c ? (p.def.resources ?? []).reduce((t, r, k) => t + (r.resource === 'LOX' || r.resource === 'CH4' ? p.resources[k]! : 0), 0) : 0), 0);
    }
    throw new Error(`no craft ${craftId}`);
  };
  /** The two docked in low orbit, the lander with 16 t. */
  const docked = (): Island => {
    const defs = large(s.defs);
    const own = setup(defs);
    const orbit = lowOrbit(defs, 'earth', 400e3);
    /** The ship without the rocket that brought it up. */
    const alone = (vehicle: string, id: string): Vessel => {
      for (let fired = 4; ; fired++) {
        const v = craft(defs, vehicle, id, orbit, v3.zero(), v3.zero(), quat.identity(), fired);
        if (v.parts.every((p) => p.instanceId.startsWith('sc-'))) return v;
      }
    };
    const lander = alone('meridian-egret', 'lander');
    const tanker = alone('solstice-pelican', 'tanker');
    const tank = lander.parts.find((p) => p.def.id === 'egret-tank')!;
    tank.resources = tank.def.resources!.map((r) => (r.resource === 'LOX' ? (16_000 * 18) / 23 : r.resource === 'CH4' ? (16_000 * 5) / 23 : r.capacity));
    bring(tanker, arm(tanker, 'sc-nose-port'), lander, arm(lander, 'sc-port'), { gap: 0, closing: 0 });
    dockMerge(tanker, lander, port(tanker, 'tanker', 'sc-nose-port').part, port(lander, 'lander', 'sc-port').part, TICK0);
    const island = islandAt(own, 'earth');
    island.add(tanker);
    return island;
  };
  const start = (island: Island, more: object = {}): ReturnType<Island['applyInput']> => island.applyInput(input(island.tick, { kind: 'flow', start: { id: 1, from: 'tanker', to: 'lander', mix: null, kg: null, by: 'ann', ...more } }));

  it('36 t across in three minutes, to the kilogram, with nobody at the tanker; nothing of the flight changes', () => {
    const island = docked();
    const before = orbitOf(island);
    const mass = vesselMass(island.members[0]!.vessel);
    const all = kg(island, 'tanker') + kg(island, 'lander');
    expect(start(island)).toEqual({ appliedTick: TICK0, accepted: true });
    // Stepped for a minute, then on rails to the end: the clock may be run as fast as anybody likes.
    for (let i = 0; i < 60 * 120; i++) island.step();
    expect(kg(island, 'lander')).toBeGreaterThan(27_900);
    const told: string[] = [];
    let end = 0;
    for (let i = 0; i < 40 && end === 0; i++) {
      const r = island.advanceTo(TICK0 + 400 * 120);
      if (r.events.some((e) => e.type === 'flowEnded')) end = island.tick;
      for (const e of r.events) if (e.type === 'flowEnded') told.push(e.why);
      if (!end && r.events.length === 0) island.step();
    }
    expect(told).toEqual(['full']);
    expect((end - TICK0) / 120).toBeCloseTo(180, 1);
    expect(kg(island, 'lander')).toBeCloseTo(LANDER, 3);
    expect(kg(island, 'lander') + kg(island, 'tanker')).toBeCloseTo(all, 3);
    const v = island.members[0]!.vessel;
    expect(vesselMass(v)).toBeCloseTo(mass, 3);
    expect(v.mp.mass).toBeCloseTo(mass, 3);
    expect(Math.abs(orbitOf(island) - before)).toBeLessThan(0.01);
  });

  it('parted in the middle, each keeps what it has by then, and the same is there as before', () => {
    const island = docked();
    const all = kg(island, 'tanker') + kg(island, 'lander');
    start(island);
    for (let i = 0; i < 30 * 120; i++) island.step();
    // The bytes hold the pump: a server that takes the island over pumps on.
    const own = setup(large(s.defs));
    const other = decodeIsland(own.deps, island.encode());
    // A client that is put back a second and catches up has pumped the same.
    const then = other.saveState();
    for (let i = 0; i < 120; i++) other.step();
    const ahead = kg(other, 'lander');
    other.restoreState(then);
    expect(kg(other, 'lander')).toBe(kg(island, 'lander'));
    for (let i = 0; i < 120; i++) other.step();
    expect(kg(other, 'lander')).toBe(ahead);
    other.restoreState(then);
    for (const x of [island, other]) {
      const v = x.members[0]!.vessel;
      const op = { op: 'release' as const, a: 0, aPort: v.links[0]!.a, b: 0, bPort: v.links[0]!.b };
      x.applyOp(op);
      expect(x.members).toHaveLength(2);
      expect(kg(x, 'lander')).toBeCloseTo(16_000 + 30 * 200, 3);
      for (let i = 0; i < 120; i++) x.step();
      expect(kg(x, 'lander')).toBeCloseTo(16_000 + 30 * 200, 3);
      expect(kg(x, 'lander') + kg(x, 'tanker')).toBeCloseTo(all, 3);
    }
    expect(other.hash()).toBe(island.hash());
  });

  it('somebody stops it; what cannot be is refused with the reason', () => {
    const island = docked();
    start(island, { kg: 1000 });
    expect(start(island)).toMatchObject({ accepted: false });
    for (let i = 0; i < 120; i++) island.step();
    expect(island.applyInput(input(island.tick, { kind: 'flow', stop: 1 }))).toMatchObject({ accepted: true });
    const now = kg(island, 'lander');
    expect(now).toBeCloseTo(16_200, 3);
    for (let i = 0; i < 120; i++) island.step();
    expect(kg(island, 'lander')).toBeCloseTo(now, 9);
    expect(island.applyInput(input(island.tick, { kind: 'flow', stop: 1 }))).toMatchObject({ accepted: false });
    expect(start(island, { id: 2, from: 'nobody' })).toMatchObject({ accepted: false, reason: 'That ship is not docked here any more' });
  });
});

describe('two that have parted', () => {
  it('pass through each other only until they are clear of each other, then they touch again', () => {
    const island = islandAt(s, 'earth');
    const [a, b] = [module('one'), module('two')];
    bring(a, arm(a, 'a'), b, arm(b, 'b'));
    island.add(a);
    island.add(b);
    settle(island, 60);
    const v = island.members[0]!.vessel;
    island.applyOp({ op: 'release', a: 0, aPort: v.links[0]!.a, b: 0, bPort: v.links[0]!.b });
    const [x, y] = island.members.map((m) => m.vessel);
    expect(island.nascentPairs).toHaveLength(1);
    const apart = v3.normalize(v3.sub(y!.r, x!.r));
    y!.v = v3.add(x!.v, v3.scale(apart, 0.5));
    for (let i = 0; i < 4 * 120; i++) island.step();
    expect(island.nascentPairs).toEqual([]);
    y!.v = v3.add(x!.v, v3.scale(apart, -0.5));
    let nearest = Infinity;
    for (let i = 0; i < 12 * 120; i++) {
      island.step();
      nearest = Math.min(nearest, v3.dot(v3.sub(y!.r, x!.r), apart));
    }
    // Their hulls are 6.6 m between middles when the faces meet.
    expect(nearest).toBeGreaterThan(6.4);
    expect(nearest).toBeLessThan(6.8);
  });
});
