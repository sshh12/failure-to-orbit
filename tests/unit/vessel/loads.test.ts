/** What goes up in what: a rocket with a room, a rocket with a pallet and what stands on it. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, PartDef, VehicleDef } from '@/core/contracts/defs';
import type { SocketDef } from '@/core/contracts/form';
import type { LoadRequest } from '@/core/contracts/things';
import { composeLaunch, type LaunchBuild } from '@/core/defs/loads';
import { v3 } from '@/core/math/vec3';
import { undock } from '@/sim/vessel/dock';
import { craftCommandsIn } from '@/sim/island/seats';
import { decodeVessel, encodeVessel, libraryResolver, seededCraftIds, structureOf, type Vessel } from '@/sim/vessel';
import { buildLaunch } from '@/sim/vessel/assemble';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { validateVehicle } from '@/sim/vessel/validate';
import { builtOf, seenOf } from '@/sim/settlement/structure';
import { formDef, partDef } from '../assembly/build';
import { again, free } from '../settlement/documentsKit';
import { loadLibrary } from '../sim-vessel/helpers';

type Bay = NonNullable<VehicleDef['bays']>[number];
const file = (id: string, name: string, parts: VehicleDef['parts'], bays: Bay[], more: Partial<VehicleDef> = {}): VehicleDef => ({ id, name, parts, stageGroups: [{ id: 's', label: 'S' }], stages: [], abort: [], actionGroups: {}, crew: [], cameras: {}, cockpit: null, bays, ...more }) as unknown as VehicleDef;
const at = (id: string, def: string, parent: string | null, more: Partial<VehicleDef['parts'][number]> = {}): VehicleDef['parts'][number] => ({ id, def, parent, stageGroup: 's', ...more });
const box = (x: number, y: number, z: number): Bay['takes']['box'] => ({ min: [-x, 0, -z], max: [x, y, z] });

let defs: DefLibrary;
beforeAll(async () => {
  const lib = await loadLibrary();
  // (The cars stand on their wheels and drive by themselves; the pallet is held by its keel, as a room is.)
  const onWheels = (id: string): [string, PartDef] => {
    const p = structuredClone(lib.parts[id]!);
    const under: SocketDef = { id: 'under', at: [0, 0, p.form!.envelope.min[2]], out: [0, 0, -1], up: [0, 1, 0], cls: 'wheels', size: 2 };
    p.form!.sockets.push(under);
    p.modules.push(...lib.parts['pathfinder-bus']!.modules.filter((m) => m.type === 'command' || m.type === 'reactionWheel'));
    return [id, p];
  };
  const place = partDef('place', { dryMass: 20, bounds: { radius: 1, yMin: 0, yMax: 0.1 }, form: formDef('place', { envelope: { min: [-1, 0, -1], max: [1, 0.1, 1] }, sockets: [{ id: 'top', at: [0, 0.1, 0], out: [0, 1, 0], up: [0, 0, 1], cls: 'wheels', size: 2 }] }) });
  const deck = partDef('pallet', { dryMass: 1500, form: formDef('pallet', { envelope: { min: [-3, 0, -3], max: [3, 0.3, 3] }, sockets: [{ id: 'keel', at: [0, 0, 0], out: [0, -1, 0], up: [0, 0, 1], cls: 'keel-14', size: 2 }] }) });
  const spot = (id: string, x: number): VehicleDef['parts'][number] => at(id, 'place', 'deck', { position: [x, 0.3, 0] });
  const car = (id: string, port: string): Bay => ({ id, port, join: 'latch', takes: { slotClass: null, maxKg: 3000, box: box(1.2, 3, 3) } });
  const pallet = file('pallet', 'Pallet', [at('deck', 'pallet', null), spot('p1', -2), spot('p2', 0), spot('p3', 2)], [car('left', 'p1'), car('middle', 'p2'), car('right', 'p3')], { slotClass: 'pallet' });
  const rocket = file(
    'rocket',
    'Mule',
    [
      at('tank', 'meridian-m3', null),
      at('engine', 'vela-2v', 'tank', { parentNode: 'engine', node: 'top' }),
      at('fairing', 'fairing-6m6-ogive', 'tank', { parentNode: 'top', node: 'bottom' }),
      at('ring', 'port-h-plain', 'tank', { position: [0, 11, 0] }),
      at('cradle', 'cargo-keel', 'tank', { position: [0, 11.3, 0] }),
      at('clamp', 'meridian-launch-clamp', 'tank', { position: [3.3, 0, 3.3] }),
    ],
    [
      { id: 'nose', port: 'ring', join: 'mated', takes: { slotClass: ['room', 'node'], maxKg: 14_000, box: box(2.6, 7, 2.6) } },
      { id: 'floor', port: 'cradle', join: 'latch', takes: { slotClass: null, maxKg: 14_000, box: box(4, 5, 4) } },
    ],
  );
  defs = { ...lib, parts: { ...lib.parts, place, pallet: deck, ...Object.fromEntries([onWheels('pickup'), onWheels('jeep')]) }, vehicles: { ...lib.vehicles, pallet, rocket } };
});

const LADEN: LoadRequest = {
  bay: 'floor',
  vehicle: 'pallet',
  load: [
    { bay: 'left', vehicle: 'jeep', name: 'Beetle' },
    { bay: 'middle', vehicle: 'pickup', resources: { chassis: { Petrol: 10 } } },
    { bay: 'right', vehicle: 'jeep' },
  ],
};
const compose = (loads: LoadRequest[], vehicle = 'rocket'): LaunchBuild | string => composeLaunch(defs.vehicles[vehicle]!, loads, defs);
const built = (loads: LoadRequest[]): { launch: LaunchBuild; v: Vessel } => {
  const launch = compose(loads);
  if (typeof launch === 'string') throw new Error(launch);
  const ids = seededCraftIds();
  return { launch, v: buildLaunch(defs, launch, { ids, craftId: 'launch-1', ownerId: 'ann' }) };
};

describe('a launch with loads', () => {
  it('a rocket with a room is two crafts, joined at their ports; the room goes on by itself', () => {
    const { launch, v } = built([{ bay: 'nose', vehicle: 'module-hab', name: 'Hope' }]);
    expect(v.crafts.map((c) => c.name)).toEqual(['Mule', 'Hope']);
    expect(v.links.map((l) => l.join)).toEqual(['stowed']);
    expect(new Set(v.crafts.map((c) => c.craftId)).size).toBe(2);
    expect(v.crafts.every((c) => c.ownerId === 'ann')).toBe(true);
    const rocket = analyzeVehicle(defs, defs.vehicles['rocket']!);
    const room = analyzeVehicle(defs, defs.vehicles['module-hab']!);
    expect(launch.mass).toBeCloseTo(rocket.massWet + room.massWet, 6);
    expect(v.parts.filter((p) => p.craft === 1).every((p) => p.shielded)).toBe(true);
    const [free] = undock(v, 0, 0, { ut: 0, env: null as never, instant: false, events: [], spawned: [] });
    expect([v.id, free!.id]).toEqual(v.crafts.concat(free!.crafts).map((c) => c.craftId));
  });

  it('with a laden pallet it is five, each where it stands and with what it was given', () => {
    const { launch, v } = built([LADEN]);
    expect(v.crafts.map((c) => c.name)).toEqual(['Mule', 'Pallet', 'Beetle', defs.vehicles['pickup']!.name, defs.vehicles['jeep']!.name]);
    expect(v.links).toHaveLength(4);
    expect(new Set(v.crafts.map((c) => c.craftId)).size).toBe(5);
    expect(v.parts).toHaveLength(launch.parts.length);
    for (const [i, p] of launch.parts.entries()) {
      expect(v.parts[i]!.instanceId).toBe(p.id);
      expect(v3.dist(v.parts[i]!.pos, p.pose.pos)).toBeLessThan(1e-9);
    }
    const truck = v.parts.find((p) => p.def.id === 'pickup')!;
    expect(truck.resources).toEqual([10]);
    const deck = v.parts.find((p) => p.def.id === 'pallet')!;
    // Its wheels stand on the place on the deck, its roof away from the engines.
    expect(truck.pos.y - deck.pos.y).toBeCloseTo(0.4 - truck.def.form!.envelope.min[2], 6);
  });

  it('nobody drives a car on a pallet, and it runs again when it is let go', () => {
    const { v } = built([LADEN]);
    const car = v.crafts[2]!.craftId;
    expect(structureOf(v).fitted.reactionWheel).toHaveLength(0);
    expect(craftCommandsIn(v, car)).toBe(false);
    const on = v.links.findIndex((l) => v.parts[l.b]!.craft === 2);
    const [free] = undock(v, on, 0, { ut: 0, env: null as never, instant: false, events: [], spawned: [] });
    expect(structureOf(free!).fitted.reactionWheel).toHaveLength(1);
    expect(craftCommandsIn(free!, car)).toBe(true);
  });

  it('whoever sees them go by, and whoever finds them put away, has every load held as it is', () => {
    for (const load of [LADEN, { bay: 'nose', vehicle: 'module-hab' }]) {
      const { v } = built([load]);
      const flown = free(v, 2e6, 1600);
      const refs = libraryResolver(defs);
      for (const other of [builtOf(v.id, seenOf(flown, defs), defs), again(flown, 'moon', defs).vessel, decodeVessel(encodeVessel(flown, { defsHash: '', refs }), { resolver: refs }).vessel]) {
        expect(other.links).toEqual(v.links);
        expect(structureOf(other).fitted.reactionWheel).toHaveLength(0);
      }
    }
  });

  it('what does not go in is refused with the reason', () => {
    const change = (f: (b: Bay) => void): void => {
      const rocket = structuredClone(defs.vehicles['rocket']!);
      f(rocket.bays![0]!);
      defs = { ...defs, vehicles: { ...defs.vehicles, small: { ...rocket, id: 'small' } } };
    };
    const hab: LoadRequest = { bay: 'nose', vehicle: 'module-hab' };
    const name = defs.vehicles['module-hab']!.name;
    change((b) => (b.takes.box = box(2.6, 5.5, 2.6)));
    expect(compose([hab], 'small')).toBe(`${name} is 6.6 m long, and the bay of Mule has room for 5.5 m`);
    change((b) => (b.takes.maxKg = 9000));
    expect(compose([hab], 'small')).toMatch(/weighs 1\d\.\d t, and the bay of Mule holds 9\.0 t/);
    expect(compose([{ bay: 'nose', vehicle: 'jeep' }])).toMatch(/is not a load for the bay "nose" of Mule/);
    expect(compose([hab, hab])).toMatch(/holds one load/);
    expect(compose([{ ...hab, bay: 'roof' }])).toMatch(/has no bay "roof"/);
    expect(compose([{ bay: 'floor', vehicle: 'rocket' }])).toMatch(/is launched from a pad/);
    expect(compose([{ bay: 'floor', vehicle: 'pallet', load: [{ bay: 'left', vehicle: 'jeep', load: [hab] }] }])).toMatch(/rides as a load of a load/);
    expect(compose([{ bay: 'floor', vehicle: 'pallet', load: [{ bay: 'left', vehicle: 'jeep', resources: { chassis: { Petrol: 900 } } }] }])).toMatch(/holds 0 to 45 kg of Petrol/);
    // The pallet is judged with what stands on it.
    const heavy = structuredClone(defs.vehicles['rocket']!);
    heavy.bays![1]!.takes.maxKg = 5000;
    defs = { ...defs, vehicles: { ...defs.vehicles, small: { ...heavy, id: 'small' } } };
    expect(compose([LADEN], 'small')).toMatch(/Pallet weighs 7\.\d t with what it carries/);
  });

  it('a room that lies across the rocket goes through its fairing, one that stands in it does not', () => {
    const codes = (load: LoadRequest): string[] => validateVehicle(defs, defs.vehicles['rocket']!, { start: 'orbit', load: [load] }).map((i) => i.code);
    expect(codes({ bay: 'floor', vehicle: 'module-hab' })).toContain('fairingContainment');
    const stands = codes({ bay: 'nose', vehicle: 'module-hab' });
    expect(stands).not.toContain('fairingContainment');
    expect(stands).not.toContain('load');
    expect(codes({ bay: 'nose', vehicle: 'jeep' })).toContain('load');
  });

  it('a bay that holds nothing is found when the vehicle is checked', () => {
    const v = structuredClone(defs.vehicles['rocket']!);
    v.bays![0]!.port = 'tank';
    v.bays![1]!.port = 'attic';
    expect(validateVehicle(defs, v, { start: 'orbit' }).filter((i) => i.code === 'badBay')).toHaveLength(2);
  });
});
