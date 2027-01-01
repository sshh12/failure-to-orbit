/** Modules as the plans expect them, in memory: a hull on four jacks with its ports, by class (tools/plan/standard.json). */
import type { DefLibrary, PartDef, SurfaceLibrary, VehicleDef } from '@/core/contracts/defs';
import type { DriveModuleState } from '@/core/contracts/machines';
import type { FormDef } from '@/core/contracts/form';
import type { CraftDoc, SettlementDoc, SettlementModule } from '@/core/contracts/settlement';
import { DEFAULT_ACCESS } from '@/core/contracts/things';
import type { TownPlan } from '@/core/contracts/townPlan';
import { quat } from '@/core/math/quat';
import { v3, type Vec3Tuple } from '@/core/math/vec3';
import { crewView } from '@/core/rights';
import type { DocumentOf } from '@/sim/settlement/anchor';
import type { Makers } from '@/sim/settlement/build';
import type { Facts } from '@/sim/settlement/ops';
import type { Ground } from '@/sim/settlement/plan';
import { boxTree, setOfForm, setOfPart } from '@/sim/support/set';
import type { SupportSet } from '@/sim/support/types';
import { buildVehicle, createCraft, createPart } from '@/sim/vessel/assemble';
import type { PartRuntime } from '@/sim/vessel/types';
import { STANDARD, standardPort } from '../../../tools/plan/site';

export const MOON = 1737400;
const RING = 0.5;

// ------------------------------------------------------------------------------------------------------ definitions

const form = (id: string, more: Partial<FormDef>): FormDef => ({ id, envelope: { min: [0, 0, 0], max: [0, 0, 0] }, joints: [], solids: [], drive: [], ladders: [], doors: [], zones: [], stations: [], sockets: [], marks: [], rails: [], uses: [], panes: [], rest: {}, ...more }) as FormDef;
const part = (id: string, more: Partial<PartDef>): PartDef => ({ id, name: id, category: 'habitat', dryMass: 1000, comOffset: [0, 0, 0], inertiaShape: { kind: 'box', size: [4, 6, 4] }, bounds: { radius: 2, yMin: -1, yMax: 1 }, attachNodes: [], thermal: { surfaces: [] }, joint: { maxAccelG: 10 }, modules: [], visual: null, ...more }) as PartDef;

function hullOf(cls: string): PartDef {
  const c = STANDARD.classes[cls]!;
  const [w, l] = c.half;
  const [z0, z1] = STANDARD.height;
  const { jack } = STANDARD;
  const jacks = c.lies !== undefined || cls === 'spar' || cls === 'cupola' ? [] : [-1, 1].flatMap((x) => [-1, 1].map((y): Vec3Tuple => [x * jack.side, y * (l - jack.in), z0]));
  return part(`${cls}-hull`, {
    dryMass: 8000,
    modules: jacks.map((_, i) => ({ type: 'drive', id: `jack-${i}`, joint: `jack-${i}`, rate: 0.12, soft: 0.4 })) as PartDef['modules'],
    form: form(`${cls}-hull`, {
      joints: jacks.map((at, i) => ({ id: `jack-${i}`, type: 'slide', parent: '', at, axis: [0, 0, -1], range: [jack.min, jack.max], channel: `jack-${i}` })),
      solids: [{ kind: 'box', at: [0, 0, (z0 + z1) / 2], size: [2 * w, 2 * l - 0.2, z1 - z0], surface: 'metal' }, ...jacks.map((_, i) => ({ kind: 'box' as const, on: `jack-${i}`, at: [0, 0, 0.1] as Vec3Tuple, size: [0.15, 0.4, 0.2] as Vec3Tuple, surface: 'metal' }))],
      doors: c.outside ? [{ id: 'out', zoneA: 'room', zoneB: '', at: [0, -l, -1.05], up: [0, 0, 1], width: 1.2, height: 2.1, joint: null }] : [],
    }),
  });
}

const { door, tunnel } = STANDARD;
const RING_PART = part('ring', {
  dryMass: 350,
  zones: [{ id: 'rim', v0: 1, v1: 6, b: 1, e0: 0.2, wear: 1, lose: 'part' }],
  attachNodes: [{ id: 'face', pos: [0, RING, 0], dir: [0, 1, 0], size: 2.9, kind: 'dock' }],
  modules: [{ type: 'dockingPort', node: 'face', portType: 'h-door', gender: 'androgynous', flex: tunnel }] as unknown as PartDef['modules'],
  form: form('ring', {
    solids: [{ kind: 'box', at: [0, RING / 2, 0], size: [2.6, RING, 2.6], surface: 'metal' }],
    doors: [{ id: 'door', zoneA: '@parent', zoneB: 'lip', at: [0, RING, door.sill], up: [0, 0, 1], width: door.width, height: door.height, joint: 'door' }],
    sockets: [{ id: 'face', at: [0, RING, 0], out: [0, 1, 0], up: [0, 0, 1], cls: 'h-door', size: 2.9 }],
  }),
});

const HULLS = new Map(Object.keys(STANDARD.classes).map((c) => [c, hullOf(c)]));
const vehicleOf = (id: string): VehicleDef => ({ id, name: id, kind: 'structure', parts: [{ id: 'hull', def: id, parent: null, stageGroup: '' }], stageGroups: [], stages: [], abort: [], actionGroups: {}, crew: [], cameras: { chase: { defaultDistance: 1, minDistance: 1, maxDistance: 1 } }, cockpit: null, slotClass: id }) as VehicleDef;
const VEHICLES = new Map(Object.keys(STANDARD.classes).map((c) => [c, vehicleOf(c)]));

function modulePartsOf(cls: string): PartRuntime[] {
  const hull = createPart('hull', HULLS.get(cls)!, '');
  return [
    hull,
    ...STANDARD.classes[cls]!.ports.map((id) => {
      const f = standardPort(cls, id);
      return { ...createPart(id, RING_PART, ''), parent: 0, pos: v3.addScaled(f.at, f.out, -RING), rot: quat.fromBasis(v3.cross(f.out, f.up), f.out, f.up) };
    }),
  ];
}

// ----------------------------------------------------------------------------------------------------------- shapes

const SURFACES = { default: 'metal', classes: { metal: {} } } as unknown as SurfaceLibrary;
const solidOf = (p: PartRuntime): SupportSet => (p.def.form ? setOfForm({ ...p.def, form: p.def.form }, SURFACES) : setOfPart(p, 0));

/** What a document tells of a drive that has come to rest. */
const stoodAt = (to: number): { from: number; to: number; rate: number } => ({ from: to, to, rate: 0.12 });

/** `defs`: vehicles of the library stand beside the modules of this kit. */
export function makersOf(defs?: DefLibrary): Makers {
  return {
    craft(doc) {
      const vehicle = VEHICLES.get(doc.vehicle);
      const stock = vehicle ? null : buildVehicle(defs!, doc.vehicle, { craftId: doc.craft });
      const all = stock?.parts ?? modulePartsOf(doc.vehicle);
      const craft = { ...(stock?.crafts[0] ?? createCraft(vehicle!, { craftId: doc.craft })), name: doc.name, ownerId: doc.owner, parent: doc.parent, root: doc.root, ...(doc.solo !== undefined ? { solo: doc.solo } : {}) };
      const kept = all.filter((p) => !doc.parts[p.instanceId]?.gone);
      const parts = kept.map((p) => ({ ...p, parent: p.parent < 0 ? -1 : kept.indexOf(all[p.parent]!) }));
      for (const p of parts) {
        p.def.modules.forEach((m, i) => {
          const told = m.type === 'drive' ? doc.parts[p.instanceId]?.state?.[m.id!] : undefined;
          if (told !== undefined) p.modules[i] = { ...(p.modules[i] as DriveModuleState), ...told };
        });
      }
      return { parts, craft };
    },
    solid: solidOf,
    joint(p, joint) {
      const j = p.def.form?.joints[joint - 1];
      if (j === undefined) return { p: v3.zero(), q: quat.identity() };
      const i = p.def.modules.findIndex((m) => m.type === 'drive' && m.joint === j.id);
      return { p: v3.addScaled(v3.fromTuple(j.at), v3.fromTuple(j.axis), (p.modules[i] as DriveModuleState).to), q: quat.identity() };
    },
    hulls: (solids) => setOfForm({ form: form('walls', { solids: solids.map((points) => ({ kind: 'hull', points: [...points], surface: 'metal' })) }) }, SURFACES),
    tree: boxTree,
  };
}

/** The document of a craft that stands or flies: what this kit can tell of it. */
export const documentOf: DocumentOf = (vessel, i) => {
  const c = vessel.crafts[i]!;
  const own = vessel.parts.filter((p) => p.craft === i);
  const parts: CraftDoc['parts'] = {};
  for (const id of c.vehicle.parts.length > 1 ? c.vehicle.parts.map((p) => p.id) : modulePartsOf(c.vehicleId).map((p) => p.instanceId)) if (!own.some((p) => p.instanceId === id)) parts[id] = { gone: true };
  for (const p of own) {
    const state: Record<string, ReturnType<typeof stoodAt>> = {};
    p.def.modules.forEach((m, k) => {
      const to = m.type === 'drive' ? (p.modules[k] as DriveModuleState).to : 0;
      if (to !== 0) state[m.id!] = stoodAt(to);
    });
    if (Object.keys(state).length > 0) parts[p.instanceId] = { state };
  }
  return { craft: c.craftId, vehicle: c.vehicleId, name: c.name, owner: c.ownerId, access: DEFAULT_ACCESS.structure, placedBy: c.ownerId, parent: c.parent, root: c.root, ...(c.solo !== undefined ? { solo: c.solo } : {}), nextStage: c.nextStage, parts };
};

// ----------------------------------------------------------------------------------------------------------- places

/** A module of a class with its jacks `out` m out, standing nowhere yet. */
export function moduleOfClass(cls: string, craft: string, owner: string, jacks: readonly number[] = []): SettlementModule {
  const state = Object.fromEntries(jacks.map((q, i) => [`jack-${i}`, stoodAt(q)]));
  return { craft, vehicle: cls, name: craft, owner, access: DEFAULT_ACCESS.structure, placedBy: owner, parent: null, root: 'hull', nextStage: 0, parts: jacks.length > 0 ? { hull: { state } } : {}, p: [0, 0, 0], q: [0, 0, 0, 1], slot: null };
}

/** Rolling ground: `relief` m between its lowest and highest, in waves of 31 and 41 m. */
export function rolling(relief: number, phase: number): Ground {
  return {
    radius: MOON,
    height: (d) => (relief / 4) * (Math.sin((d.y * MOON) / 6.5 + phase) + Math.sin((d.z * MOON) / 5 + 2.1 * phase)),
  };
}

export const CREW = crewView([{ format: 1, id: 'crew', name: 'Moon Crew', members: { ann: 'lead', ben: 'member' }, invited: {} }]);
const NAMES: Record<string, string> = { ann: 'Ann', ben: 'Ben', eve: 'Eve', crew: 'Moon Crew', '#world': 'the world' };

export const factsFor = (account: string, plan: TownPlan | null, make: Makers, more: Partial<Facts> = {}): Facts => ({
  by: account,
  account,
  crews: CREW,
  upMs: 0,
  live: true,
  plan,
  make,
  bodyRadius: MOON,
  classOf: (c) => VEHICLES.get(c.vehicle)?.slotClass ?? null,
  nameOf: (id) => NAMES[id] ?? id,
  accountOf: (by) => by.replace(/^goal-/, ''),
  people: [],
  bystanders: [],
  berths: [],
  open: () => false,
  room: 200,
  ...more,
});

export function townOf(plan: TownPlan, more: Partial<SettlementDoc> = {}): SettlementDoc {
  const s = plan.sites[0];
  const deg = Math.PI / 180;
  return { format: 1, id: 'town', name: 'First Light', body: s?.body ?? plan.orbit!.body, revision: 1, plan: plan.id, site: s ? { id: s.id, lat: s.lat * deg, lon: s.lon * deg, heading: s.headingDeg * deg } : null, owner: 'crew', access: DEFAULT_ACCESS.structure, modules: [], links: [], claims: [], ...(s ? {} : { filled: {} }), ...more };
}

/** A fixed run of numbers in [0, 1). */
export function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
