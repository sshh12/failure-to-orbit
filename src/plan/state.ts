/**
 * WHAT A PLAN KNOWS OF ITS OWN CRAFT, read from the vessel that flies: where it is and what is in its tanks (`planStateOf`, for every plan)
 * and what it can do (`capabilitiesOf`, once per combination of parts). Burns come from the readout the player sees (`stagingInfo`): the
 * card and the staging panel cannot disagree.
 */
import type { DefLibrary, DockingPortModuleDef, PartDef, VehicleDef } from '@/core/contracts/defs';
import type { PartKey } from '@/core/contracts/ids';
import type { Capabilities, PlanState, SeenPort } from '@/core/contracts/plan';
import type { LinkJoin } from '@/core/contracts/assembly';
import { VACUUM, type VesselEnvironment } from '@/core/contracts/simInternal';
import { G0 } from '@/core/math/scalar';
import { hashU32 } from '@/core/math/hash';
import { facesOf, type PartFace } from '@/core/defs/sockets';
import { quat } from '@/core/math/quat';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { portFrame } from '@/sim/contact/capture';
import { computeAuthority } from '@/sim/control/allocation';
import { isAboard } from '@/sim/control/stations';
import { aeroOut, evalAero, refreshAeroCoefficients } from '@/sim/dynamics/aero';
import { shipIn } from '@/sim/hull/afloat';
import { cloneVessel, computeMassProps, legFootLocal, legsDeployed, partMass, separateVessel, setRcsEnabled, shownRadarAltitude, stagingInfo, structureOf, switchedThrusters, thrustersAnswer, type PartRuntime, type Vessel } from '@/sim/vessel';
import type { BurnResult } from '@/sim/vessel/facade';
import { partDir, partPoint } from '@/sim/vessel/geometry';
import { isGroundFixed } from '@/sim/vessel/massProps';
import { portConditions, portModulesOf, portStateAt } from '@/sim/modules/dockingPortState';
import { buildOf } from '@/sim/modules/registry';
import { nameOfPart } from '@/sim/vessel/ids';
import { applyStageInstant, nextLiveStage } from '@/sim/vessel/staging';

type StageEntry = PlanState['stages'][number];

/** Air at the ground of a body with much of it, kg/m^3: the density a sink speed under canopies is stated for. */
const SEA_LEVEL_DENSITY = 1.225;
/** A craft is flown with up to this angle to the airflow without anybody meaning to, rad: it sets the pressure its joints bear. */
const STRAY_ANGLE = (5 * Math.PI) / 180;
/** Share of the angle a standing craft tips at that a plan uses: the rest is for the feet that sink in and the push it lands with. */
const SAFE_TILT = 0.5;
/** Points of a craft within this of its lowest one meet level ground with it, m. */
const LOWEST = 0.3;
/** A share of its mass that is rounding, not a part or a drop of propellant. */
const NOTHING = 1e-9;

// ------------------------------------------------------------------------------------------------ where it is

const isLit = (p: PartRuntime): boolean => p.rt.some((rt) => rt.type === 'engine' && rt.lit);

/** kg of what flies: the clamps stay on the pad. */
const flyingMass = (vessel: Vessel): number => vessel.parts.reduce((kg, p) => (isGroundFixed(p) ? kg : kg + partMass(p)), 0);

/** What the readout says of each burn still to come, and of what is left after the last stage. `stage`: null for what is dropped before anything burns. */
interface Drop {
  stage: number | null;
  burn: BurnResult | null;
  /** kg on the way out when its tanks are empty. */
  dry: number;
  /** Its engines go with it. */
  goes: boolean;
}

function dropsOf(vessel: Vessel, env: VesselEnvironment, craft: number, kg: number): Drop[] {
  const burns: { stage: number; burn: BurnResult }[] = [];
  let last = kg;
  let aboard: boolean[] = [];
  stagingInfo(vessel, env, craft, (stage, burn) => {
    if (stage < vessel.crafts[craft]!.vehicle.stages.length) {
      if (burn.mass0 - burn.mass1 > NOTHING * burn.mass0) burns.push({ stage, burn });
    } else {
      last = burn.mass0;
      aboard = burn.aboard;
    }
  });
  const drops: Drop[] = [];
  const before = kg - (burns[0]?.burn.mass0 ?? last);
  if (before > NOTHING * kg) drops.push({ stage: null, burn: null, dry: before, goes: true });
  burns.forEach(({ stage, burn }, i) => {
    const next = burns[i + 1]?.burn;
    const stays = next?.aboard ?? aboard;
    const dry = burn.mass1 - (next?.mass0 ?? last);
    drops.push({ stage, burn, dry: dry > NOTHING * kg ? dry : 0, goes: burn.engines.every((p) => !stays[p]) });
  });
  return drops;
}

function entryOf(vessel: Vessel, { burn, dry, goes }: Drop): StageEntry {
  if (burn === null) return { dry, propellant: 0, left: 0, waste: dry, lit: false, spool: 0, fade: 0, thrust: 0, exhaust: 0, ignitions: 0, minThrottle: 1 };
  const left = burn.mass0 - burn.mass1;
  let ignitions: number | null = null;
  let minThrottle = 0;
  let spool = 0;
  let fade = 0;
  let lit = false;
  for (const i of burn.engines) {
    const p = vessel.parts[i]!;
    lit ||= isLit(p);
    p.def.modules.forEach((m, k) => {
      const s = p.modules[k]!;
      if (m.type !== 'engine' || s.type !== 'engine' || m.fixedBurn) return;
      minThrottle = Math.max(minThrottle, m.throttleable ? m.minThrottle : 1);
      spool = Math.max(spool, m.spoolUp);
      fade = Math.max(fade, m.spoolDown);
      if (s.ignitionsLeft !== null) ignitions = Math.min(ignitions ?? Infinity, s.ignitionsLeft);
    });
  }
  return {
    dry,
    propellant: burn.capacity,
    left,
    waste: goes ? dry + left : dry,
    lit,
    spool,
    fade,
    thrust: burn.thrustVac,
    exhaust: burn.dvVac / Math.log(burn.mass0 / burn.mass1),
    ignitions,
    minThrottle,
  };
}

const SHELLS: ReadonlySet<string> = new Set(['decouple', 'jettisonLES', 'jettisonFairing', 'fireSeparationMotors', 'enableRcs']);

/** kg that the next press of the stage key takes off without ending the burn of `engines`; 0: it ends it, or what goes is the load that was to be brought up. */
function shellOf(vessel: Vessel, craft: number, engines: readonly number[]): number {
  const stage = nextLiveStage(vessel, craft);
  const [next, ...later] = vessel.crafts[craft]!.vehicle.stages.slice(stage);
  if (!next?.actions.every((a) => SHELLS.has(a.kind)) || !later.some((x) => x.actions.some((a) => a.kind === 'igniteEngines'))) return 0;
  const work = cloneVessel(vessel);
  const gone = applyStageInstant(work, stage, craft);
  const burns = (v: Vessel): boolean => v.parts.some((p) => p.def.modules.some((m) => m.type === 'engine' && !m.fixedBurn));
  if (gone.some(burns) || work.parts.filter((p) => engines.some((i) => vessel.parts[i]!.instanceId === p.instanceId)).length < engines.length) return 0;
  return flyingMass(vessel) - flyingMass(work);
}

/** What a craft is joined to. */
interface Joints {
  /** The one it hangs on, and whether that carries it in a latch. */
  host: { id: string; carries: boolean } | null;
  /** Its own load, what it can put down by itself before what it holds in a latch. */
  loads: string[];
  /** The joint it can undo by itself: between one of `of` and `from`. What is in its own latch only whoever takes it out does. */
  opens: { of: readonly string[]; from: string } | null;
}

interface Joint {
  craft: number;
  join: LinkJoin;
  /** The other one is held by this one as its load. */
  holds: boolean;
}

function jointsAt(vessel: Vessel, craft: number): Joint[] {
  return vessel.links.flatMap(({ a, b, join }) => {
    const [ca, cb] = [vessel.parts[a]!.craft, vessel.parts[b]!.craft];
    if (ca === cb || (ca !== craft && cb !== craft)) return [];
    return [{ craft: ca === craft ? cb : ca, join, holds: ca === craft && (join === 'latch' || join === 'stowed') }];
  });
}

/**
 * A load is what was put into a latch or a bay, with what it carries itself. A ship or a station that docked is none, wherever it docked,
 * whosever it is and however light: it stays where it is when the craft goes. So a load on the nose that has docked to one is brought, and
 * let go of; one in the latch cannot be, and lets go of the other itself.
 */
export function jointsOf(vessel: Vessel, craft: number): Joints {
  const idOf = (c: number): string => vessel.crafts[c]!.craftId;
  const joints = jointsAt(vessel, craft);
  const on = joints.find((j) => !j.holds);
  let host: Joints['host'] = on === undefined ? null : { id: idOf(on.craft), carries: on.join === 'latch' };
  const stowed: string[] = [];
  const latched: string[] = [];
  for (const { craft: load, join } of joints.filter((j) => j.holds)) {
    const all = [load];
    let visitor: number | null = null;
    for (const at of all) {
      for (const j of jointsAt(vessel, at)) {
        if (j.craft === craft || all.includes(j.craft)) continue;
        if (j.holds) all.push(j.craft);
        else visitor ??= j.craft;
      }
    }
    if (join === 'latch') latched.push(...all.map(idOf));
    else if (visitor === null) stowed.push(...all.map(idOf));
    if (visitor !== null) host ??= { id: idOf(join === 'latch' ? visitor : load), carries: false };
  }
  const loads = [...new Set([...stowed, ...latched])];
  const own = [idOf(craft)];
  return { host, loads, opens: host !== null ? { of: [...own, ...loads], from: host.id } : stowed.length > 0 ? { of: own, from: stowed[0]! } : null };
}

/** The craft it hangs on, and which it leaves before it flies anywhere. Null: none, or only its own load, which comes along. */
export const hostOf = ({ dockedTo, loads }: Pick<PlanState, 'dockedTo' | 'loads'>): string | null => (dockedTo === null || loads.includes(dockedTo) ? null : dockedTo);

/** Whether `other` is one with the craft in that state: itself, its load, what it is still joined to. */
export const isWith = (s: Pick<PlanState, 'craft' | 'dockedTo' | 'loads' | 'apart'>, other: string): boolean =>
  other === s.craft || s.loads.includes(other) || (s.apart !== undefined && (s.dockedTo === null || s.dockedTo === other));

/** The craft with all that stays joined to it once that joint is undone: the vessel an undocking makes of it. */
function pieceApart(vessel: Vessel, craft: number, { of, from }: NonNullable<Joints['opens']>): { piece: Vessel; craft: number } {
  const id = vessel.crafts[craft]!.craftId;
  const work = cloneVessel(vessel);
  const nameOf = (part: number): string => work.crafts[work.parts[part]!.craft]!.craftId;
  const parts = (a: string, b: string): boolean => a === from && of.includes(b);
  work.links = work.links.filter((l) => !parts(nameOf(l.a), nameOf(l.b)) && !parts(nameOf(l.b), nameOf(l.a)));
  const pieces = [work, ...separateVessel(work, [], [], { ut: 0, env: null, instant: true, events: [], spawned: [] })];
  const piece = pieces.find((v) => indexOfCraft(v, id) >= 0)!;
  computeMassProps(piece);
  return { piece, craft: indexOfCraft(piece, id) };
}

/** What the craft has of its own once that joint is undone; `whole`: the state of everything joined. */
function apartOf(vessel: Vessel, env: VesselEnvironment, whole: PlanState, craft: number, joint: NonNullable<Joints['opens']>, drops: readonly Drop[]): NonNullable<PlanState['apart']> {
  const { piece, craft: mine } = pieceApart(vessel, craft, joint);
  const s = planStateOf(piece, env, whole.tick, mine);
  const own = new Set(piece.crafts.map((c) => c.craftId));
  const share = drops.map(({ burn }) => {
    if (burn === null) return 0;
    const kg = burn.burnt.reduce((sum, n, p) => (own.has(vessel.crafts[vessel.parts[p]!.craft]!.craftId) ? sum + n : sum), 0);
    return kg / (burn.mass0 - burn.mass1);
  });
  return {
    dockedTo: s.dockedTo,
    loads: s.loads,
    carried: s.configuration['carried']!,
    kg: s.kg,
    stages: s.stages,
    resources: s.resources,
    origin: s.origin,
    ...(s.apart && { apart: s.apart }),
    share,
    at: quat.rotateInv(vessel.q, v3.sub(s.r, whole.r)),
    turned: quat.mul(quat.conj(vessel.q), s.q),
  };
}

/** What holds a ship, and how far a pier is from either side of her; null: nothing of it floats, or there is no sea. */
function afloatOf(vessel: Vessel, env: VesselEnvironment): PlanState['afloat'] | null {
  const ship = shipIn(vessel, env);
  if (ship === null) return null;
  const { hull, state, waterline } = ship;
  const quay = (side: number): number => env.ocean!.toQuay(quat.rotateInv(env.qFixedToInertial, v3.normalize(v3.add(vessel.r, quat.rotate(vessel.q, { ...waterline, x: waterline.x + (side * hull.def.waterline.beam) / 2 })))));
  return { held: vessel.hold?.kind !== 'moored' ? null : state.moor === 'berth' ? 'berth' : 'anchor', quay: [quay(-1), quay(1)] };
}

/** Where a craft's own place is among everything joined, in the axes of the whole. */
const rootOf = ({ parts, crafts }: Vessel, craft: number): Vec3 => (parts.find((p) => p.craft === craft && p.instanceId === crafts[craft]!.root) ?? parts.find((p) => p.craft === craft))?.pos ?? v3.zero();

/** The state a plan is made from. `vessel` is in axes of the body it flies round, as every readout of a vessel takes it; `craft`: which of a docked pair. */
export function planStateOf(vessel: Vessel, env: VesselEnvironment, tick: number, craft: number = vessel.helm.craft): PlanState {
  const kg = flyingMass(vessel);
  const landed = vessel.hold !== null || vessel.surface !== 'none';
  const resources: Record<string, number> = {};
  let chutes = false;
  for (const p of vessel.parts) {
    if (isGroundFixed(p)) continue;
    p.def.resources?.forEach(({ resource }, k) => {
      resources[resource] = (resources[resource] ?? 0) + p.resources[k]!;
    });
    chutes ||= p.modules.some((m) => m.type === 'parachute' && (m.state === 'reefed' || m.state === 'full'));
  }
  const { host, loads, opens } = jointsOf(vessel, craft);
  const com = vessel.mp.com;
  const drops = dropsOf(vessel, env, craft, kg);
  const state: PlanState = {
    tick,
    craft: vessel.crafts[craft]!.craftId,
    body: env.bodyId,
    frame: { kind: landed ? 'body' : 'orbit', body: env.bodyId },
    r: v3.add(vessel.r, quat.rotate(vessel.q, com)),
    v: v3.add(vessel.v, quat.rotate(vessel.q, v3.cross(vessel.w, com))),
    q: { ...vessel.q },
    w: v3.clone(vessel.w),
    origin: v3.sub(rootOf(vessel, craft), com),
    alt: landed ? 0 : shownRadarAltitude(vessel, env),
    landed,
    dockedTo: host?.id ?? loads[0] ?? null,
    loads,
    kg,
    stages: drops.map((d) => entryOf(vessel, d)),
    resources,
    configuration: {
      legs: legsDeployed(vessel, craft) === true,
      rcs: thrustersAnswer(vessel),
      chutes,
      clamped: vessel.hold?.kind === 'clamps',
      carried: host?.carries ?? false,
      // (Whoever walks about in it is known to the host alone, and added there.)
      manned: vessel.parts.some((p) => p.craft === craft && isAboard(p)),
      loaded: vessel.links.some((l) => l.join === 'latch' && vessel.parts[l.a]!.craft === craft && vessel.parts[l.b]!.craft !== craft),
    },
  };
  const burn = state.stages[0]?.lit ? drops[0]!.burn : null;
  const shell = burn === null ? 0 : shellOf(vessel, craft, burn.engines);
  if (shell > 0) state.shell = shell;
  const afloat = afloatOf(vessel, env);
  if (afloat) state.afloat = afloat;
  return opens === null ? state : { ...state, apart: apartOf(vessel, env, state, craft, opens, drops) };
}

/**
 * The state once it has let go of `from`: a leg that undocks it, or has it put down, ends in this. One that puts down a load while it hangs
 * on a host goes nowhere yet: what it weighs then is told by the craft itself.
 */
export function letGo(state: PlanState, from: string | null = state.dockedTo): PlanState {
  if (from !== state.dockedTo) return { ...state, loads: state.loads.filter((id) => id !== from) };
  const { apart, ...whole } = state;
  if (!apart) return { ...whole, dockedTo: null, loads: whole.loads.filter((id) => id !== whole.dockedTo), configuration: { ...whole.configuration, carried: false } };
  const { carried, share: _share, at, turned, ...own } = apart;
  return {
    ...whole,
    ...own,
    configuration: { ...whole.configuration, carried },
    r: v3.add(whole.r, quat.rotate(whole.q, at)),
    v: v3.add(whole.v, quat.rotate(whole.q, v3.cross(whole.w, at))),
    q: quat.normalize(quat.mul(whole.q, turned)),
    w: quat.rotateInv(turned, whole.w),
  };
}

/** Whether the craft let go of another between two states: from there on it has its own tanks and no others. */
export const parted = (before: PlanState, after: PlanState): boolean => before.apart !== undefined && after.dockedTo !== before.dockedTo;

/** m/s the engines have left, all stages burnt to the end one after another. */
export function dvLeft({ kg, stages }: Pick<PlanState, 'kg' | 'stages'>): number {
  let m = kg;
  let dv = 0;
  for (const s of stages) {
    if (s.left > 0) dv += s.exhaust * Math.log(m / (m - s.left));
    m -= s.left + s.dry;
  }
  return dv;
}

/** The same tanks with `kg` of them burnt, and with the first entry gone when it is `dropped`. */
function spend<T extends Pick<PlanState, 'kg' | 'stages' | 'apart'>>(s: T, kg: number, dropped: boolean): T {
  const [first, ...rest] = s.stages.map((x) => ({ ...x }));
  if (first === undefined) return s;
  const burnt = Math.min(kg, first.left);
  first.left -= burnt;
  if (first.waste > first.dry) first.waste = first.dry + first.left;
  const drops = dropped && rest.length > 0;
  const { apart } = s;
  return {
    ...s,
    kg: s.kg - burnt - (drops ? first.left + first.dry : 0),
    stages: drops ? rest : [first, ...rest],
    ...(apart && { apart: { ...spend(apart, burnt * (apart.share[0] ?? 0), drops), share: drops ? apart.share.slice(1) : apart.share } }),
  };
}

/** The state after `dv` of its main engines, empty stages dropped on the way; `short`: m/s it could not give. Time and place are the leg's own business. */
export function afterBurn(state: PlanState, dv: number): { after: PlanState; short: number } {
  let after = state;
  let want = dv;
  while (want > 1e-9 && after.stages.length > 0) {
    const { kg, stages } = after;
    const { left, exhaust } = stages[0]!;
    const burnt = left > 0 ? Math.min(left, kg * (1 - Math.exp(-want / exhaust))) : 0;
    if (burnt > 0) want -= exhaust * Math.log(kg / (kg - burnt));
    const empty = want > 1e-9 && stages.length > 1;
    after = spend(after, burnt, empty);
    if (!empty) break;
  }
  return { after, short: want > 1e-6 ? want : 0 };
}

/** Eight digits that name a state: a plan made from one is not flown from another. */
export function digestOf(state: PlanState): string {
  let h = 0;
  const text = JSON.stringify(state);
  for (let i = 0; i < text.length; i++) h = hashU32(h ^ text.charCodeAt(i));
  return h.toString(16).padStart(8, '0');
}

// ------------------------------------------------------------------------------------------------ what others see of it

const faceOf = (def: PartDef, module: DockingPortModuleDef): Pick<PartFace, 'cls' | 'mates' | 'up'> =>
  facesOf(def).find((f) => f.port && f.node === module.node) ?? { cls: module.portType, mates: [], up: null };
const typeOf = (def: PartDef, module: DockingPortModuleDef): Pick<PartFace, 'cls' | 'mates'> => {
  const { cls, mates } = faceOf(def, module);
  return { cls, mates };
};

/** The ports of one craft of a vessel, for whoever comes to them and for the craft itself. */
export function portsSeen(vessel: Vessel, craft: number): SeenPort[] {
  return vessel.parts.flatMap((part, i) => {
    if (part.craft !== craft) return [];
    return portModulesOf(part).map(({ module, index }): SeenPort => {
      const { link, occupiedBy, armed, shielded, stowed } = portConditions(vessel, i, index);
      const { pos, n, u } = portFrame(part, module);
      const { cls, mates, up } = faceOf(part.def, module);
      return {
        key: nameOfPart(vessel, i),
        cls,
        mates,
        free: link === null && occupiedBy === null,
        armed,
        covered: shielded || stowed,
        soft: portStateAt(part, index).state === 'soft',
        peer: link === null ? null : nameOfPart(vessel, link.a === i ? link.b : link.a),
        at: v3.toTuple(v3.sub(pos, vessel.mp.com)),
        out: v3.toTuple(n),
        side: v3.toTuple(u),
        up: up && v3.toTuple(v3.normalize(v3.reject(quat.rotate(part.rot, up), n))),
        capture: module.capture,
      };
    });
  });
}

// ------------------------------------------------------------------------------------------------ what it can do

/** No air and nothing near: what burns give in vacuum does not depend on where the vessel is. */
const NOWHERE = { mu: 1, radius: 1, atmosphereAt: () => VACUUM } as unknown as VesselEnvironment;

/** Corners enough of a part's outline, in the vessel's axes; a leg is where its foot stands. */
function outline(p: PartRuntime): Vec3[] {
  const out: Vec3[] = [];
  const { radius, yMin, yMax } = p.def.bounds;
  if (p.def.modules.some((m) => m.type === 'legs')) return feetOf(p);
  for (let k = 0; k < 16; k++) {
    const a = (k * Math.PI) / 8;
    const x = radius * Math.sin(a);
    const z = radius * Math.cos(a);
    out.push(partPoint(p, [x, yMin, z]), partPoint(p, [x, yMax, z]));
  }
  return out;
}

const feetOf = (p: PartRuntime): Vec3[] => p.def.modules.flatMap((m) => (m.type === 'legs' ? m.legs.map((_, i) => partPoint(p, legFootLocal(m, i, 1))) : []));

const sizeOf = (vessel: Vessel): Capabilities['size'] => {
  const com = vessel.mp.com;
  let radius = 0;
  const lo = { x: Infinity, y: Infinity, z: Infinity };
  const hi = { x: -Infinity, y: -Infinity, z: -Infinity };
  for (const p of vessel.parts) {
    if (isGroundFixed(p)) continue;
    for (const c of outline(p)) {
      radius = Math.max(radius, v3.dist(c, com));
      for (const k of ['x', 'y', 'z'] as const) {
        lo[k] = Math.min(lo[k], c[k]);
        hi[k] = Math.max(hi[k], c[k]);
      }
    }
  }
  return { radius, length: hi.y - lo.y, width: Math.max(hi.x - lo.x, hi.z - lo.z), below: com.y - lo.y };
};

const extents = new WeakMap<ReturnType<typeof structureOf>, { lo: Vec3; hi: Vec3 }>();
/** Two corners of the box that a craft and all it is joined to are in, in its axes: with its doors open as they go. */
export function extentOf(vessel: Vessel): { lo: Vec3; hi: Vec3 } {
  const structure = structureOf(vessel);
  let known = extents.get(structure);
  if (known !== undefined) return known;
  known = { lo: { x: Infinity, y: Infinity, z: Infinity }, hi: { x: -Infinity, y: -Infinity, z: -Infinity } };
  for (const p of vessel.parts) {
    if (isGroundFixed(p)) continue;
    const { radius: r, yMin, yMax } = p.def.bounds;
    const { min, max } = p.def.form?.envelope ?? { min: [-r, yMin, -r] as const, max: [r, yMax, r] as const };
    for (let i = 0; i < 8; i++) {
      const c = partPoint(p, [(i & 1 ? max : min)[0], (i & 2 ? max : min)[1], (i & 4 ? max : min)[2]]);
      for (const k of ['x', 'y', 'z'] as const) {
        known.lo[k] = Math.min(known.lo[k], c[k]);
        known.hi[k] = Math.max(known.hi[k], c[k]);
      }
    }
  }
  extents.set(structure, known);
  return known;
}

/** Least distance from the axis through the centre of mass to an edge between neighbouring feet: over that edge it tips. */
function stanceOf(feet: readonly Vec3[], com: Vec3): number {
  const round = feet.map((f) => ({ x: f.x - com.x, z: f.z - com.z })).sort((a, b) => Math.atan2(a.x, a.z) - Math.atan2(b.x, b.z));
  let least = Infinity;
  round.forEach((a, i) => {
    const b = round[(i + 1) % round.length]!;
    const along = Math.hypot(b.x - a.x, b.z - a.z);
    if (along > 0) least = Math.min(least, Math.abs(a.x * b.z - a.z * b.x) / along);
  });
  return Number.isFinite(least) ? least : 0;
}

type Space = NonNullable<Capabilities['space']>;

function legsOf(vessel: Vessel, parts: readonly PartRuntime[], below: number): Space['legs'] {
  const feet: Vec3[] = [];
  let work = 0;
  for (const p of parts) {
    p.def.modules.forEach((m, k) => {
      const s = p.modules[k]!;
      if (m.type !== 'legs' || s.type !== 'legs' || s.broken.some(Boolean)) return;
      feet.push(...m.legs.map((_, i) => partPoint(p, legFootLocal(m, i, 1))));
      for (const l of m.legs) work += 0.5 * l.k * l.stroke * l.stroke + l.preload * l.stroke;
    });
  }
  if (feet.length < 3) return null;
  const stance = stanceOf(feet, vessel.mp.com);
  // The struts take the whole fall; sideways they take it the longer the craft stands on its edge, the taller it is.
  const sink = Math.sqrt((2 * work) / vessel.mp.mass);
  return { stance, slope: SAFE_TILT * Math.atan2(stance, below), sink, sideways: SAFE_TILT * sink * Math.min(1, stance / below) };
}

function chutesOf(vessel: Vessel, craft: number, parts: readonly PartRuntime[]): Space['chutes'] {
  const mods = parts.flatMap((p) => p.def.modules.flatMap((m, k) => (m.type === 'parachute' && isWhole(p, k) ? [m] : [])));
  if (mods.length === 0) return null;
  const mains = mods.filter((m) => m.mode === 'main');
  const area = (mains.length > 0 ? mains : mods).reduce((sum, m) => sum + m.count * m.cdAFull, 0);
  const { vehicle, nextStage } = vessel.crafts[craft]!;
  const opens = vehicle.stages.flatMap(({ actions }, stage) => {
    const safe = actions.flatMap((a) => (a.kind !== 'deployParachute' ? [] : parts.filter((p) => a.parts.includes(p.instanceId)).flatMap((p) => p.def.modules.flatMap((m, k) => (m.type === 'parachute' && m.mode === a.mode && isWhole(p, k) ? [m.safe] : [])))));
    const least = (of: (x: (typeof safe)[number]) => number | undefined): number => Math.min(...safe.map((x) => of(x) ?? Infinity));
    return stage < nextStage || safe.length === 0 ? [] : [{ stage, under: least((x) => x.maxAlt), q: least((x) => x.maxQ), speed: least((x) => x.maxSpeed), mach: least((x) => x.maxMach) }];
  });
  return { sink: Math.sqrt((2 * vessel.mp.mass * G0) / (SEA_LEVEL_DENSITY * area)), bears: bearsOf(vessel), opens };
}

/** m/s that what a craft comes down on takes from solid ground: the weakest of its lowest points. */
function bearsOf(vessel: Vessel): number {
  const points = vessel.parts.flatMap((p) => (p.def.contactPoints ?? []).map((c) => ({ y: partPoint(p, c.pos).y, takes: c.crashTolerance })));
  const lowest = Math.min(...points.map(({ y }) => y));
  return Math.min(...points.filter(({ y }) => y < lowest + LOWEST).map(({ takes }) => takes));
}

function isWhole(p: PartRuntime, module: number): boolean {
  const s = p.modules[module]!;
  return s.type === 'parachute' && s.state !== 'cut' && s.state !== 'failed';
}

function shieldOf(parts: readonly PartRuntime[]): Space['shield'] {
  let best: Space['shield'] = null;
  for (const p of parts) {
    for (const m of p.def.modules) {
      if (m.type !== 'heatShield') continue;
      const k = (p.def.resources ?? []).findIndex((r) => r.resource === m.ablatorResource);
      const diameter = 2 * Math.sqrt(m.area / Math.PI);
      if (best === null || diameter > best.diameter) best = { diameter, heat: ((k < 0 ? 0 : p.resources[k]!) * m.heff) / m.area };
    }
  }
  return best;
}

/** What stands before its shield by more than this covers it, m. */
const COVERS = 0.1;
/** The Mach numbers a fall through air is reckoned at, and how often it is let swing toward the angle it comes to by itself. */
const MACHS = [0.3, 0.6, 0.8, 0.95, 1.1, 1.3, 1.7, 2.2, 3, 5, 8, 15, 30];
const SWINGS = 80;
/** Further from its shield than this it does not come to rest behind it, rad; and what is left then of the turning, as a share of area times width. */
const BEHIND = (40 * Math.PI) / 180;
const AT_REST = 1e-4;

/** The angle to the air a craft comes to by itself with its shield ahead, and what the air then does to it. */
function glideOf(vessel: Vessel, parts: readonly PartRuntime[]): Space['glide'] {
  const bearer = parts.find((p) => p.def.modules.some((m) => m.type === 'heatShield'));
  const area = bearer?.def.modules.reduce((most, m) => (m.type === 'heatShield' ? Math.max(most, m.area) : most), 0) ?? 0;
  if (bearer === undefined || !(area > 0)) return null;
  const ahead = partDir(bearer, [0, -1, 0]);
  const reach = (p: PartRuntime): number => Math.max(...outline(p).map((c) => v3.dot(c, ahead)));
  if (vessel.parts.some((p) => p !== bearer && !isGroundFixed(p) && reach(p) > reach(bearer) + COVERS)) return null;
  const st = structureOf(vessel);
  const width = 2 * Math.sqrt(area / Math.PI);
  /** Force and turning in m^2 and m^3 when it moves toward `h`. */
  const air = (h: Vec3): { force: Vec3; turning: Vec3 } => {
    evalAero(vessel, st, 2, h.x, h.y, h.z, 0, 0, 0, aeroOut);
    return { force: { x: aeroOut.fx, y: aeroOut.fy, z: aeroOut.fz }, turning: { x: aeroOut.tx, y: aeroOut.ty, z: aeroOut.tz } };
  };
  const [mach, drag, lift]: [number[], number[], number[]] = [[], [], []];
  let h = ahead;
  let rides: { into: Vec3Tuple; up: Vec3Tuple } | null = null;
  // (From the fastest down: by then it rides where it will for most of the way.)
  for (const m of [...MACHS].reverse()) {
    refreshAeroCoefficients(st, m);
    const swing = (): Vec3 => v3.reject(air(h).turning, h);
    for (let i = 0; i < SWINGS; i++) h = v3.normalize(v3.sub(h, v3.scale(v3.cross(swing(), h), 1 / (area * width))));
    if (v3.angle(h, ahead) > BEHIND || v3.len(swing()) > AT_REST * area * width) return null;
    const { force } = air(h);
    const side = v3.reject(force, h);
    mach.unshift(m);
    drag.unshift(-v3.dot(force, h));
    lift.unshift(v3.len(side));
    rides ??= { into: v3.toTuple(h), up: v3.toTuple(v3.len(side) > 0 ? v3.normalize(side) : v3.anyOrthogonal(h)) };
  }
  return { ...rides!, kg: vessel.mp.mass, mach, drag, lift };
}

/** Thrusters pushing along each axis: a thruster asked to push that way gives its share, as the simulation fires it. */
function thrustersOf(thrusters: readonly Thruster[]): { rcs: Space['rcs']; exhaust: number } {
  const rcs: Space['rcs'] = [0, 0, 0, 0, 0, 0];
  let force = 0;
  let flow = 0;
  for (const { def, force: dir } of thrusters) {
    def.thrusters.forEach(({ thrust }, t) => {
      force += thrust;
      flow += thrust / (def.isp * G0);
      for (let axis = 0; axis < 3; axis++) {
        const along = dir[t * 3 + axis]!;
        rcs[2 * axis + (along > 0 ? 0 : 1)]! += thrust * along * along;
      }
    });
  }
  return { rcs, exhaust: flow > 0 ? force / flow : 0 };
}

type Thruster = ReturnType<typeof switchedThrusters>[number];

/** kg in the tanks they draw from. */
function feedOf(vessel: Vessel, rcs: readonly Thruster[]): number {
  const tanks = new Map(rcs.flatMap((r) => r.tanks.map((t) => [`${t.part} ${t.res}`, t] as const)));
  return [...tanks.values()].reduce((kg, t) => kg + vessel.parts[t.part]!.resources[t.res]!, 0);
}

/**
 * N along each way with the lever full and the stick that then keeps the craft from turning. Asked right after the simulation has
 * reckoned what it turns with: what each thruster does about the centre of mass stands in its `arm`.
 */
function heldOf(rcs: readonly Thruster[]): Space['held'] {
  const [most, turned] = [[0, 0, 0], [0, 0, 0]];
  const each = (act: (level: (a: Vec3Tuple) => number, arm: Vec3Tuple, thrust: number) => void): void => {
    for (const { def, force, arm } of rcs) {
      def.thrusters.forEach(({ thrust }, t) => {
        const at = (list: readonly number[]): Vec3Tuple => [list[3 * t]!, list[3 * t + 1]!, list[3 * t + 2]!];
        const f = at(force);
        act(([x, y, z]) => f[0] * x + f[1] * y + f[2] * z, at(arm), thrust);
      });
    }
  };
  each((_, arm) => arm.forEach((a, k) => void (most[k] = Math.max(most[k]!, Math.abs(a)))));
  const share = (arm: Vec3Tuple, stick: readonly number[]): number => arm.reduce((sum, a, k) => (most[k]! > 0 ? sum + (a * stick[k]!) / most[k]! : sum), 0);
  each((_, arm) => arm.forEach((a, k) => void (turned[k] = turned[k]! + (a > 0 && most[k]! > 0 ? (a * a) / most[k]! : 0))));
  return [0, 1, 2, 3, 4, 5].map((i) => {
    const way = [0, 0, 0].map((_, k) => (k === i >> 1 ? (i % 2 === 0 ? 1 : -1) : 0)) as Vec3Tuple;
    const torque = [0, 0, 0];
    each((along, arm) => arm.forEach((a, k) => void (torque[k] = torque[k]! + Math.max(0, along(way)) * a)));
    const stick = torque.map((t, k) => (Math.abs(t) > NOTHING && turned[k]! > 0 ? Math.max(-1, Math.min(1, -t / turned[k]!)) : 0));
    let force = 0;
    each((along, arm, thrust) => void (force += Math.max(0, Math.min(1, along(way) + share(arm, stick))) * thrust * along(way)));
    return Math.max(0, force);
  }) as Space['held'];
}

/** rad/s^2 about each axis by the simulation's own reckoning, with the named engines at rest or at full thrust. Changes `vessel`. */
function turning(vessel: Vessel, burning: ReadonlySet<string>): Vec3Tuple {
  const st = structureOf(vessel);
  setRcsEnabled(vessel, true);
  for (const e of st.fitted.engine) {
    e.rt.lit = burning.has(vessel.parts[e.part]!.instanceId) && !e.def.fixedBurn;
    e.state.thrust = e.rt.lit ? e.def.thrustVac : 0;
  }
  computeAuthority(vessel, st);
  const [x, y, z] = vessel.authority;
  const [ixx, iyy, izz] = vessel.mp.i;
  return [x / ixx, y / iyy, z / izz];
}

/** Numbers of `VehicleDef.handling` by the group they make. One name missing: nobody has measured it, and the vehicle does not move like that. */
export const HANDLING = {
  air: ['stall', 'rotateSpeed', 'approachSpeed', 'cruiseSpeed', 'topSpeed', 'ceiling', 'glide', 'climb', 'bank', 'takeoffRun', 'landingRun', 'cruiseBurn'],
  ground: ['wheelbase', 'turnDiameter', 'topSpeed', 'roughSpeed', 'grade', 'clearance', 'range'],
  sea: ['topSpeed', 'stoppingDistance', 'turnDiameter', 'sideForce'],
} as const;

type Measured<K extends keyof typeof HANDLING> = Record<(typeof HANDLING)[K][number], number>;

function measured<K extends keyof typeof HANDLING>(handling: Readonly<Record<string, number>> | undefined, group: K): Measured<K> | null {
  if (!handling || HANDLING[group].some((name) => typeof handling[name] !== 'number')) return null;
  return handling as Measured<K>;
}

/** Its wheels, motor and tanks by what they are built like; `root`: its own place. */
function rollsOn(parts: readonly PartRuntime[], root: Vec3, { lo, hi }: ReturnType<typeof extentOf>): Pick<NonNullable<Capabilities['ground']>, 'axle' | 'ahead' | 'behind' | 'width' | 'over' | 'fuel'> {
  const turns = parts.find((p) => buildOf(p.def)['steerPivot'] !== undefined);
  const axle = turns === undefined ? 0 : partPoint(turns, [0, buildOf(turns.def)['steerPivot']!, 0]).y;
  const burns = parts.flatMap((p) => p.def.modules).find((m) => m.type === 'wheels' && m.drive?.fuel !== undefined);
  const id = burns?.type === 'wheels' ? burns.drive?.fuel : undefined;
  const kg = parts.flatMap((p) => p.def.resources ?? []).reduce((sum, t) => (t.resource === id ? sum + t.capacity : sum), 0);
  return { axle: axle - root.y, ahead: hi.y - axle, behind: axle - lo.y, width: hi.x - lo.x, over: root.z - lo.z, fuel: id === undefined ? null : { id, kg } };
}

function movesOf(vessel: Vessel, craft: number, parts: readonly PartRuntime[], handling: Readonly<Record<string, number>> | undefined): Pick<Capabilities, 'air' | 'ground' | 'sea'> {
  const modules = parts.flatMap((p) => p.def.modules);
  const has = (type: (typeof modules)[number]['type']): boolean => modules.some((m) => m.type === type);
  const wings = has('surface') ? measured(handling, 'air') : null;
  const lateral = Math.min(...modules.map((m) => (m.type === 'wheels' ? m.lateral : Infinity)));
  const wheels = Number.isFinite(lateral) && wings === null ? measured(handling, 'ground') : null;
  const hull = modules.find((m) => m.type === 'hull');
  const afloat = hull && wings === null ? measured(handling, 'sea') : null;
  return {
    air: wings && {
      stall: wings.stall,
      rotate: wings.rotateSpeed,
      approach: wings.approachSpeed,
      cruise: wings.cruiseSpeed,
      max: wings.topSpeed,
      ceiling: wings.ceiling,
      glide: wings.glide,
      climb: wings.climb,
      bank: wings.bank,
      takeoff: wings.takeoffRun,
      land: wings.landingRun,
      hook: has('hook'),
      launchBar: has('launchBar'),
      floats: hull !== undefined,
      burn: wings.cruiseBurn,
    },
    ground: wheels && {
      wheelbase: wheels.wheelbase,
      turnRadius: wheels.turnDiameter / 2,
      road: wheels.topSpeed,
      rough: wheels.roughSpeed,
      grade: wheels.grade,
      lateral,
      clearance: wheels.clearance,
      range: wheels.range,
      ...rollsOn(parts, rootOf(vessel, craft), extentOf(vessel)),
    },
    sea:
      hull && afloat
        ? {
            draught: hull.waterline.draught,
            length: hull.waterline.length,
            beam: hull.waterline.beam,
            max: afloat.topSpeed,
            stop: afloat.stoppingDistance,
            turnRadius: afloat.turnDiameter / 2,
            sideForce: afloat.sideForce,
          }
        : null,
  };
}

/** What this combination of parts can do. `burning`: the engines that burn next. Changes `vessel`, a copy. */
function abilities(defs: DefLibrary, vessel: Vessel, craft: number, burning: ReadonlySet<string>): Capabilities {
  computeMassProps(vessel);
  const { vehicleId, craftId, vehicle } = vessel.crafts[craft]!;
  // Kind and handling are content beside the simulation: a vehicle that came over the wire has none of it.
  const def = defs.vehicles[vehicleId] ?? vehicle;
  const parts = vessel.parts.filter((p) => p.craft === craft && !isGroundFixed(p));
  const key = (p: PartRuntime): PartKey => ({ craft: craftId, part: p.instanceId });
  const size = sizeOf(vessel);
  const ports: Capabilities['ports'] = [];
  const latches: Capabilities['latches'] = [];
  vessel.parts.forEach((p, i) => {
    if (p.craft !== craft) return;
    for (const { module, index } of portModulesOf(p)) {
      // (A port a tower or a fairing stands on is free by the time anybody docks.)
      if (portConditions(vessel, i, index).link !== null) continue;
      const face = p.def.attachNodes.find((n) => n.id === module.node)!;
      ports.push({ key: key(p), ...typeOf(p.def, module), out: v3.toTuple(partDir(p, face.dir)), keyed: module.capture.rollStepDeg > 0, fuel: [...module.transfer.resources] });
    }
    for (const m of p.def.modules) if (m.type === 'latch') latches.push({ key: key(p), item: m.at, accepts: [m.cls], carries: m.load });
  });
  const has = (type: 'engine' | 'rcs'): boolean => parts.some((p) => p.def.modules.some((m) => m.type === type));
  const thrusters = switchedThrusters(vessel);
  const turn = turning(vessel, new Set());
  const held = heldOf(thrusters);
  const { rcs, exhaust } = thrustersOf(thrusters);
  const qAlpha = Math.min(...parts.map((p) => (p.parent < 0 ? undefined : p.def.joint.maxQAlpha) ?? Infinity));
  return {
    vehicle: vehicleId,
    kind: def.kind,
    size,
    ports,
    latches,
    space:
      has('engine') || has('rcs')
        ? {
            rcs,
            held,
            rcsExhaust: exhaust,
            rcsKg: feedOf(vessel, thrusters),
            turn,
            turnBurning: turning(vessel, burning),
            qAlpha,
            q: qAlpha / STRAY_ANGLE,
            legs: legsOf(vessel, parts, size.below),
            shield: shieldOf(parts),
            chutes: chutesOf(vessel, craft, parts),
            glide: glideOf(vessel, parts),
          }
        : null,
    ...movesOf(vessel, craft, parts, def.handling),
  };
}

/** Empty the tanks of the engines that have burnt, as they are when their stage is dropped. */
function drain(vessel: Vessel, burnt: ReadonlySet<string>): void {
  for (const e of structureOf(vessel).fitted.engine) {
    if (!burnt.has(vessel.parts[e.part]!.instanceId)) continue;
    for (const tanks of e.tanks) for (const t of tanks) vessel.parts[t.part]!.resources[t.res] = 0;
  }
}

const DROPS: ReadonlySet<string> = new Set(['decouple', 'jettisonLES', 'jettisonFairing', 'undock', 'releaseClamps']);
/** (What goes when canopies open is still there for the whole way down to where they do.) */
const dropsOnly = ({ actions }: VehicleDef['stages'][number]): boolean => actions.some((a) => DROPS.has(a.kind)) && !actions.some((a) => a.kind === 'deployParachute');

/**
 * What the craft can do now, and in `next` what is left of it after each stage: legs under a lander are no use to the rocket below, and are
 * what the flight ends on. While it is joined to another, `apart` is the same for the craft without that one.
 */
export function capabilitiesOf(defs: DefLibrary, vessel: Vessel, craft: number = vessel.helm.craft): Capabilities {
  const drops = dropsOf(vessel, NOWHERE, craft, flyingMass(vessel));
  const names = drops.map((d) => new Set((d.burn?.engines ?? []).map((i) => vessel.parts[i]!.instanceId)));
  const work = cloneVessel(vessel);
  work.hold = null;
  const { stages } = work.crafts[craft]!.vehicle;
  const at = work.crafts[craft]!.craftId;
  let next = work.crafts[craft]!.nextStage;
  const fireTo = (stage: number): void => {
    for (; next <= stage; next++) applyStageInstant(work, next, indexOfCraft(work, at));
  };
  const now = (mine: number, burning: ReadonlySet<string>): Capabilities => {
    const all = abilities(defs, cloneVessel(work), mine, burning);
    const { opens } = jointsOf(work, mine);
    if (opens === null) return all;
    const own = pieceApart(work, mine, opens);
    return { ...all, apart: capabilitiesOf(defs, own.piece, own.craft) };
  };
  const chain = [now(craft, names[0] ?? new Set())];
  for (let i = 0; i < drops.length; i++) {
    drain(work, names[i]!);
    const after = drops[i + 1];
    if (after === undefined && !(drops[i]!.dry > 0)) break;
    fireTo(after?.stage ?? stages.findLastIndex(dropsOnly));
    const mine = indexOfCraft(work, at);
    if (mine < 0) break;
    chain.push(now(mine, names[i + 1] ?? new Set()));
  }
  return chain.reduceRight((later, now) => ({ ...now, next: later }));
}

const indexOfCraft = (vessel: Vessel, id: string): number => vessel.crafts.findIndex((c) => c.craftId === id);

/** The capabilities that hold once `dropped` entries of `PlanState.stages` are gone. */
export function capsAfter(caps: Capabilities, dropped: number): Capabilities {
  let at = caps;
  for (let i = 0; i < dropped && at.next; i++) at = at.next;
  return at;
}

/** The capabilities that hold in `after`, from those that held in `before`: stages may have gone between the two, and the craft it was joined to. */
export function capsFrom(caps: Capabilities, before: PlanState, after: PlanState): Capabilities {
  if (!parted(before, after)) return capsAfter(caps, before.stages.length - after.stages.length);
  return capsAfter(caps.apart ?? caps, before.apart!.stages.length - after.stages.length);
}

/** This combination and all that can be left of it later. */
export function* combinations(caps: Capabilities): Iterable<Capabilities> {
  for (let at: Capabilities | undefined = caps; at; at = at.next) yield at;
  if (caps.apart) yield* combinations(caps.apart);
}
