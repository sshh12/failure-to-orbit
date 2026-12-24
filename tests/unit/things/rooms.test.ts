/** The rooms a town and a station are made of, whole: hull, door rings and cargo points together, as they come off the truck. */
import { describe, expect, it } from 'vitest';
import type { AssemblyLink } from '@/core/contracts/assembly';
import type { FormDef, PartChannels } from '@/core/contracts/form';
import type { DriveModuleState } from '@/core/contracts/machines';
import type { SettlementModule } from '@/core/contracts/settlement';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { jointPose } from '@/core/form/pose';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { gapTo, moved, placeAt, type Body } from '@/render/vehicle/kit/bodies';
import { solidsAt } from '@/render/vehicle/kit/check';
import { xf } from '@/render/vehicle/geom/builder';
import { reach, way, type Assembly, type Gate } from '@/sim/assembly';
import { facing, portAt, portsMate, portsOf, standing, type Makers, type PortFace } from '@/sim/settlement/build';
import { jacksAt, setDown, stanceOf } from '@/sim/settlement/plan';
import { setOfForm } from '@/sim/support/set';
import { buildVehicle } from '@/sim/vessel/assemble';
import type { PartRuntime } from '@/sim/vessel/types';
import { fliesFromPad } from '@/universe/kinds';
import { standardPort } from '../../../tools/plan/site';
import { makersOf, moduleOfClass, rolling, townOf } from '../settlement/kit';

const defs = await loadDefs(fsDefSource());
const NODE = 'module-node';
const ROOMS = ['module-hab', 'module-commons', 'module-ops', 'module-store'];
const ALL = [NODE, ...ROOMS];

const partsOf = (id: string): PartRuntime[] => buildVehicle(defs, id, { craftId: id }).parts;
const doorPorts = (id: string): PortFace[] => portsOf(partsOf(id), id).filter((f) => f.cls === 'h-door');
const near = (a: Vec3, b: Vec3): boolean => v3.dist(a, b) < 1e-6;

describe('a module as a whole', () => {
  it('weighs what lifts, trucks and landers are told it weighs', () => {
    const mass = (id: string): number => partsOf(id).reduce((s, p) => s + p.def.dryMass, 0);
    expect(Object.fromEntries(ALL.map((id) => [id, mass(id)]))).toEqual({ 'module-node': 9500, 'module-hab': 12000, 'module-commons': 10500, 'module-ops': 11000, 'module-store': 4000 });
  });

  it('draws the power a town reckons with, and holds air for who is in it', () => {
    const draws = (id: string): number => partsOf(id).flatMap((p) => p.def.modules).reduce((s, m) => s + (m.type === 'load' ? m.kW : 0), 0);
    expect(ALL.map(draws)).toEqual([2, 4, 4, 5, 1]);
    for (const id of ALL) expect(partsOf(id)[0]!.def.form!.zones.map((z) => [z.volume, z.sealed]), id).toEqual([[74, true]]);
  });

  it('has its doors where a plan lays them out, upright', () => {
    for (const id of ALL) {
      const cls = defs.vehicles[id]!.slotClass!;
      const ports = doorPorts(id);
      expect(ports.map((f) => f.key.part).sort(), id).toEqual(id === NODE ? ['a', 'b', 'l', 'r'] : ['a', 'b']);
      for (const f of portsOf(partsOf(id), id)) {
        const plan = standardPort(cls, f.key.part);
        expect(near(f.out, plan.out) && near(f.up!, plan.up), `${id} ${f.key.part}`).toBe(true);
        // What lies under a node is held off the ground by its jacks and off a deck by its keel: that ring ends where the keel does.
        expect(v3.dist(f.at, f.key.part === 'u' ? v3.new(0, 0, -2.2) : plan.at), `${id} ${f.key.part}`).toBeLessThan(1e-6);
      }
    }
  });

  it('is lifted by an eye over its middle and stands with its keel on a deck', () => {
    for (const id of ALL) {
      const parts = partsOf(id);
      const socket = (cls: string): { at: Vec3; out: Vec3 } => {
        const p = parts.find((x) => x.def.form!.sockets.some((s) => s.cls === cls))!;
        const s = p.def.form!.sockets.find((x) => x.cls === cls)!;
        return { at: v3.add(p.pos, quat.rotate(p.rot, v3.fromTuple(s.at))), out: quat.rotate(p.rot, v3.fromTuple(s.out)) };
      };
      const [eye, keel] = [socket('lift-14'), socket('keel-14')];
      expect(near(eye.out, v3.new(0, 0, 1)) && Math.hypot(eye.at.x, eye.at.y) < 1e-6, id).toBe(true);
      expect(near(keel.out, v3.new(0, 0, -1)) && near(keel.at, v3.new(0, 0, -2.2)), id).toBe(true);
      const lowest = Math.min(...bodiesOf(parts, 0).map((b) => b.min[2]));
      expect(lowest, id).toBeGreaterThan(-2.25);
    }
  });

  it('is no rocket: nobody is given a launch pad for one alone, but for a station that comes with its own', () => {
    for (const id of ALL) expect(fliesFromPad(defs.vehicles[id]), id).toBe(false);
    expect(Object.values(defs.vehicles).some((v) => v.kind === 'structure' && fliesFromPad(v))).toBe(true);
  });

  it('takes a ring of its own size, one without a door too, and no other', () => {
    const [a, t] = [portsOf(partsOf(NODE), 'n').find((f) => f.key.part === 'a')!, portsOf(partsOf(NODE), 'n').find((f) => f.key.part === 't')!];
    expect([portsMate(a, a), portsMate(a, t), portsMate(t, a), portsMate(t, t)]).toEqual([true, true, true, true]);
    expect(portsMate(a, { ...t, cls: 'c', mates: [] })).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------------------ on foot

/** Every solid of the parts in the axes of the module, the doors of its rings `open` from 0 to 1. */
function bodiesOf(parts: readonly PartRuntime[], open: number): Body[] {
  return parts.flatMap((p) => {
    const form = p.def.form!;
    const state = Object.fromEntries(form.doors.flatMap((d) => {
      const j = form.joints.find((x) => x.id === d.joint);
      return j ? [[j.channel, open * j.range![1]] as const] : [];
    }));
    const [x, y, z] = [v3.new(1, 0, 0), v3.new(0, 1, 0), v3.new(0, 0, 1)].map((a) => quat.rotate(p.rot, a)) as [Vec3, Vec3, Vec3];
    const m = Float64Array.of(x.x, y.x, z.x, p.pos.x, x.y, y.y, z.y, p.pos.y, x.z, y.z, z.z, p.pos.z);
    return solidsAt(form, state).map((s) => moved(s.body, m));
  });
}

const SILL = -1.05;
/** Everywhere somebody in the stiffest suit gets to over the floor of a module, a tenth of a metre apart, from a place. */
function walk(bodies: readonly Body[], from: readonly [number, number]): (x: number, y: number) => boolean {
  const suit = Object.values(defs.gear!).flatMap((g) => (g.kind === 'suit' ? [g] : [])).sort((a, b) => b.r - a.r)[0]!;
  const free = (x: number, y: number): boolean => {
    const over = (z: number): [number, number, number] => [x, y, SILL + z];
    if (bodies.some((b) => gapTo(b, over(suit.step + suit.r), over(suit.h - suit.r), suit.r - 0.01) < suit.r - 0.01)) return false;
    // Something to stand on, no more than a centimetre off the height of the sills.
    return bodies.some((b) => gapTo(b, over(0), over(0), 0.02) < 0.01);
  };
  const seen = new Set<string>();
  const been: [number, number][] = [];
  const next: [number, number][] = [[0, 0]];
  while (next.length > 0) {
    const [i, j] = next.pop()!;
    const key = `${i},${j}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const [x, y] = [from[0] + i / 10, from[1] + j / 10];
    if (Math.abs(x) > 2.3 || Math.abs(y) > 3.3 || !free(x, y)) continue;
    been.push([x, y]);
    next.push([i + 1, j], [i - 1, j], [i, j + 1], [i, j - 1]);
  }
  return (x, y) => been.some((p) => Math.hypot(p[0] - x, p[1] - y) < 0.36);
}

describe('somebody in a suit', () => {
  it('walks from every bunk and seat to every door of the module and stands in it, and stays inside while the doors are shut', () => {
    for (const id of ALL) {
      const parts = partsOf(id);
      const form = parts[0]!.def.form!;
      const beds = form.stations.flatMap((s) => s.paths.map((p) => ({ name: s.id, at: p.points[0]! })));
      const start: readonly [number, number] = beds[0] ? [beds[0].at[0], beds[0].at[1]] : [0, 0];
      const [open, shut] = [walk(bodiesOf(parts, 1), start), walk(bodiesOf(parts, 0), start)];
      for (const b of beds) expect(open(b.at[0], b.at[1]), `${id}: ${b.name}`).toBe(true);
      for (const f of doorPorts(id)) {
        // Between the leaves and the face where the next ring begins.
        const [x, y] = [f.at.x - 0.1 * f.out.x, f.at.y - 0.1 * f.out.y];
        expect(open(x, y), `${id}: door ${f.key.part}`).toBe(true);
        expect(shut(x, y), `${id}: door ${f.key.part}, shut`).toBe(false);
      }
    }
  });

  it('has a bunk for four, a table for ten and desks for four', () => {
    const places = (id: string, pose: string): number => partsOf(id)[0]!.def.form!.stations.filter((s) => (s.pose ?? 'sit') === pose).length;
    expect([places('module-hab', 'lie'), places('module-commons', 'sit'), places('module-ops', 'sit')]).toEqual([4, 10, 4]);
  });
});

// ------------------------------------------------------------------------------------------------------- joined to others

/** Modules side by side in one graph, joined port to port. */
function joined(ids: readonly string[], ports: readonly (readonly [number, string, number, string])[], tunnel: number): Assembly {
  const built = ids.map((id, i) => buildVehicle(defs, id, { craftId: `${i}` }));
  const first = built.map((_, i) => built.slice(0, i).reduce((n, b) => n + b.parts.length, 0));
  const parts = built.flatMap((b, i) => b.parts.map((p) => ({ ...p, craft: i, parent: p.parent < 0 ? -1 : p.parent + first[i]! })));
  const at = (i: number, port: string): number => first[i]! + built[i]!.parts.findIndex((p) => p.instanceId === port);
  const links = ports.map(([a, pa, b, pb]): AssemblyLink => ({ a: at(a, pa), b: at(b, pb), roll: 0, join: tunnel > 0 ? 'flex' : 'mated', gap: tunnel }));
  return { parts, crafts: built.map((b) => b.crafts[0]!), links };
}

describe('modules joined at their doors', () => {
  const link = [[0, 'l', 1, 'a']] as const;
  for (const [how, tunnel] of [['through a tunnel', 2.5], ['face to face', 0]] as const) {
    it(`are one way from room to room ${how}, once both doors are open`, () => {
      const town = joined([NODE, 'module-hab'], link, tunnel);
      const from = (shut: (g: Gate) => boolean, passage: 'walk' | 'air' | 'power'): boolean => {
        const input = { assemblies: [town], berths: [], shut };
        const r = reach(input, passage);
        const room = (craft: string): number => r.zones.findIndex((z) => z.craft === craft && z.zone === 'hull.room');
        return way(input, r, room('0'), room('1'), passage) !== null;
      };
      expect(from(() => false, 'walk')).toBe(true);
      expect(from(() => false, 'air')).toBe(true);
      for (const [craft, part] of [['0', 'l'], ['1', 'a']]) expect(from((g) => g.craft === craft && g.part === part, 'walk'), `door ${craft}/${part} shut`).toBe(false);
      expect(from(() => true, 'air')).toBe(false);
      expect(from(() => true, 'power')).toBe(true);
    });
  }

  it('pass fuel through a node to what is docked across from the tank', () => {
    const chain = joined([NODE, NODE, NODE], [[0, 'a', 1, 'l'], [1, 'r', 2, 'b']], 0);
    const r = reach({ assemblies: [chain], berths: [], shut: () => false }, 'flow');
    const group = (craft: string): number => r.group[r.zones.findIndex((z) => z.craft === craft && z.zone === 'hull.room')]!;
    expect(group('0')).toBe(group('2'));
  });

  it('let nobody through a ring without a door, but light and power', () => {
    const station = joined([NODE, 'module-hab'], [[0, 't', 1, 'b']], 0);
    const input = { assemblies: [station], berths: [], shut: () => false };
    const same = (passage: 'walk' | 'power'): boolean => {
      const r = reach(input, passage);
      const group = (craft: string): number => r.group[r.zones.findIndex((z) => z.craft === craft && z.zone === 'hull.room')]!;
      return group('0') === group('1');
    };
    expect([same('walk'), same('power')]).toEqual([false, true]);
  });
});

// ---------------------------------------------------------------------------------------------------------- on the ground

/** The joints of a part as its drives hold them. */
function channelsOf(p: PartRuntime): PartChannels {
  const form = p.def.form!;
  const at = p.def.modules.flatMap((m, i) => (m.type === 'drive' ? [[form.joints.find((j) => j.id === m.joint)!.channel, (p.modules[i] as DriveModuleState).to] as const] : []));
  return { names: at.map(([name]) => name), values: Float64Array.from(at.map(([, q]) => q)) };
}
const make: Makers = {
  ...makersOf(defs),
  solid: (p) => setOfForm({ ...p.def, form: p.def.form! }, defs.surfaces!),
  joint: (p, i) => {
    const form: FormDef = p.def.form!;
    const pose = { p: v3.zero(), q: quat.identity() };
    return i === 0 ? pose : jointPose(form, form.joints[i - 1]!.id, channelsOf(p), pose);
  },
};

describe('a town of these modules', () => {
  const plan = defs.plans!['first-town']!;
  const JACKS = ['jack-a-l', 'jack-a-r', 'jack-b-l', 'jack-b-r'];
  const vehicleOf = (slot: string, cls: string): string | null => (cls === 'node' ? NODE : (ROOMS.find((id) => id === `module-${slot.replace(/-\d+$/, '')}`) ?? null));
  const module = (vehicle: string, slot: string, jacks: readonly number[]): SettlementModule => ({
    ...moduleOfClass(vehicle, slot, 'crew'),
    slot,
    parts: { hull: { state: { swing: { q: 1 }, ...Object.fromEntries(jacks.map((q, i) => [JACKS[i]!, { q }])) } } },
  });

  // As large as a moon and as a planet that has air.
  for (const radius of [1_737_400, 3_389_500]) {
    it(`stands level on four feet each, every door within a tunnel of the next, on rolling ground of a world of ${Math.round(radius / 1000)} km`, () => {
      const ground = { ...rolling(0.6, 1), radius };
      const doc = townOf(plan);
      for (const slot of plan.slots) {
        const vehicle = vehicleOf(slot.id, slot.accepts[0]!);
        if (vehicle === null) continue;
        const folded = standing(module(vehicle, slot.id, [0, 0, 0, 0]), make);
        const stance = stanceOf(folded, make);
        expect(stance.feet.length, slot.id).toBe(4);
        const pose = setDown(doc, plan, slot, folded, ground, make);
        if (typeof pose === 'string') throw new Error(`${slot.id}: ${pose}`);
        for (const [i, out] of jacksAt(pose, stance, ground).entries()) {
          const f = stance.feet[i]!;
          const foot = v3.add(pose.p, quat.rotate(pose.q, v3.new(f.x, f.y, f.z - out)));
          expect(Math.abs(v3.len(foot) - radius - ground.height(v3.normalize(foot))), `${slot.id}, foot ${i + 1}`).toBeLessThan(0.02);
        }
        doc.modules.push({ ...module(vehicle, slot.id, jacksAt(pose, stance, ground)), p: v3.toTuple(pose.p), q: quat.toTuple(pose.q) });
      }
      const port = (slot: string, id: string): PortFace | null => {
        const m = doc.modules.find((x) => x.slot === slot);
        return m ? portAt(standing(m, make).ports.find((f) => f.key.part === id)!, v3.fromTuple(m.p), quat.fromTuple(m.q)) : null;
      };
      let joins = 0;
      for (const s of plan.slots) {
        for (const j of s.join) {
          const [a, b] = [port(s.id, j.own), port(j.slot, j.socket)];
          if (a === null || b === null) continue;
          joins++;
          const { gap, aside, askewDeg, leanDeg } = facing(a, b);
          const { min, max, offset, angleDeg } = a.flex!;
          expect(gap >= min && gap <= max && aside <= offset && askewDeg <= angleDeg && leanDeg <= 8, `${s.id} to ${j.slot}: ${gap.toFixed(2)} m, ${aside.toFixed(2)} m aside, ${askewDeg.toFixed(1)} degrees`).toBe(true);
        }
      }
      expect(joins).toBe(8);
    });
  }
});

describe('the mast of the operations room', () => {
  it('lies along the crown until it is raised, and then stands eight metres over it', () => {
    const form = partsOf('module-ops')[0]!.def.form!;
    const top = (mast: number): number => Math.max(...solidsAt(form, { mast }).map((s) => s.body.max[2]));
    expect(top(0)).toBeLessThan(2.3);
    expect(top(1)).toBeGreaterThan(2.1 + 7.9);
    const m = placeAt(form, 'mast', { mast: 1 });
    expect(Math.acos(Math.min(1, xf.dir(m, [0, 1, 0])[2])) / DEG).toBeLessThan(0.01);
  });
});
