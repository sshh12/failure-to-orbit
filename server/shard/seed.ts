/**
 * THE SEEDING STEP (the operator's, behind the operator switch; never on production): fixtures that no flight
 * over the wire can make today, entered into the universe at the live tick and MARKED SEEDED. What a rehearsal
 * and the acceptance suites need of them: a passive vessel off its pad (the expiry rows of ARCHITECTURE 15.5,
 * the idle state's sweep before the first document), a craft to coast in (a pilot attaches to a seeded ship of
 * its own), and a parked assembly of several craft (the rollout row).
 *
 * NO RULE OF THE GAME IS HERE. A seed of the form `vehicles` is built by the simulation's own functions
 * (`placeStart` on an orbit as a scenario states one; `dockMerge` at `snapPose` for the second craft on), and
 * enters the universe as every vessel a pilot leaves parked does (`UniverseHost.enter`: a row of the directory
 * and the vessel by value in the far set of the live clock). A seed of the form `row` is a row of the directory
 * alone (`Universe.addPassive`): the rules look at it as at any row. Which vehicle, which orbit, whose it is:
 * all of it is the request's.
 *
 * THE MARK: every seeded craft's name ends with ` (seeded)` (it is in the row, the census, My Ships and the
 * store, and outlives a restart), and the shard logs each one.
 */
import type { DefLibrary, ScenarioDef, ScenarioStart } from '@/core/contracts/defs';
import { utOfTick } from '@/sim/clock';
import { orbitPose } from '@/sim/island/scenarioStart';
import { placeStart } from '@/sim/island/start';
import type { Vessel } from '@/sim/vessel';
import { dockFace, dockMerge, snapPose } from '@/sim/vessel/dock';
import { assemblyId } from '@/sim/vessel/ids';
import type { UniverseHost } from '@/universe/host';
import type { DirectoryPort } from '@/universe/port';
import type { Craft } from '@/universe/records';
import type { Seed, SeedAnswer, SeedOrbit } from '../link/messages';

export const SEEDED_MARK = ' (seeded)';

export interface SeedDeps {
  defs: DefLibrary;
  /** The host's port, and the directory's sequence of craft ids. */
  u: DirectoryPort;
  ids: { next(vehicleId: string): string };
  host: UniverseHost;
  log: (event: string, fields?: Record<string, unknown>) => void;
}

const marked = (name: string): string => (name.endsWith(SEEDED_MARK) ? name : `${name}${SEEDED_MARK}`);

function orbitStart(defs: DefLibrary, o: SeedOrbit): Extract<ScenarioStart, { kind: 'orbit' }> {
  if (!o || typeof o.bodyId !== 'string' || defs.bodies[o.bodyId] === undefined) throw new Error(`no such body: ${String(o?.bodyId)}`);
  for (const k of ['periapsisAltitude', 'apoapsisAltitude', 'inclinationDeg', 'lanDeg', 'argPeDeg', 'trueAnomalyDeg'] as const) if (!Number.isFinite(o[k])) throw new Error(`orbit.${k} is not a number`);
  return { kind: 'orbit', bodyId: o.bodyId, periapsisAltitude: o.periapsisAltitude, apoapsisAltitude: o.apoapsisAltitude, inclinationDeg: o.inclinationDeg, lanDeg: o.lanDeg, argPeDeg: o.argPeDeg, trueAnomalyDeg: o.trueAnomalyDeg };
}

/** The free ports of a vessel by type: a part with a mating face that no link of the vessel uses. */
function freePorts(v: Vessel): { index: number; type: string }[] {
  const used = new Set<number>();
  for (const l of v.links) {
    used.add(l.a);
    used.add(l.b);
  }
  const out: { index: number; type: string }[] = [];
  v.parts.forEach((p, index) => {
    if (used.has(index) || !dockFace(p)) return;
    const port = p.def.modules.find((m) => m.type === 'dockingPort');
    if (port && port.type === 'dockingPort') out.push({ index, type: port.portType });
  });
  return out;
}

function vehicles(deps: SeedDeps, seed: Extract<Seed, { form: 'vehicles' }>, tick: number): SeedAnswer['made'][number] {
  const { defs, ids, host } = deps;
  if (!Array.isArray(seed.crafts) || seed.crafts.length === 0) throw new Error('crafts: at least one is needed');
  const start = orbitStart(defs, seed.orbit);
  let base: Vessel | null = null;
  let bodyId = start.bodyId;
  for (const c of seed.crafts) {
    const vehicle = defs.vehicles[c.vehicleId];
    if (!vehicle) throw new Error(`no such vehicle: ${String(c.vehicleId)}`);
    if (!Number.isInteger(c.stagesAlreadyFired) || c.stagesAlreadyFired < 0) throw new Error('stagesAlreadyFired: a whole number is needed');
    if (c.ownerId !== null && typeof c.ownerId !== 'string') throw new Error('ownerId: an account id or null');
    const craftId = ids.next(vehicle.id);
    const name = marked((c.name ?? vehicle.name).trim());
    const sc: ScenarioDef = { id: `seed:${craftId}`, name, vehicle: vehicle.id, site: '', startUt: utOfTick(tick), start, stagesAlreadyFired: c.stagesAlreadyFired, target: null, suggestedLanding: null, milestones: [] };
    const placed = placeStart(defs, host.frames, sc, '', { craftId, ids }, tick, true);
    const vessel = placed.vessel;
    bodyId = placed.bodyId;
    vessel.name = name;
    for (const craft of vessel.crafts) {
      craft.ownerId = c.ownerId;
      if (craft.craftId === craftId) craft.name = name;
    }
    if (base === null) {
      base = vessel;
      continue;
    }
    // The next craft is docked to what stands by value, on the first pair of free ports of one type, at the snap pose.
    const mine = freePorts(base);
    const theirs = freePorts(vessel);
    const pair = mine.flatMap((a) => theirs.filter((b) => b.type === a.type).map((b) => [a.index, b.index] as const))[0];
    if (!pair) throw new Error(`"${vehicle.id}" has no free port of a type the assembly has free (the assembly: ${mine.map((p) => p.type).join(', ') || 'none'}; the craft: ${theirs.map((p) => p.type).join(', ') || 'none'})`);
    dockMerge(base, vessel, pair[0], pair[1], tick, snapPose(base, vessel, pair[0], pair[1]));
  }
  const rec = host.enter(base!, bodyId, tick);
  return { ok: true, vesselId: rec.id, craftIds: rec.crafts.map((c) => c.craftId), kind: rec.kind, clockId: rec.clockId };
}

function row(deps: SeedDeps, seed: Extract<Seed, { form: 'row' }>, tick: number): SeedAnswer['made'][number] {
  const { defs, u, ids } = deps;
  if (!['ship', 'assembly', 'debris', 'wreck'].includes(seed.kind)) throw new Error(`kind: ship, assembly, debris or wreck (not ${String(seed.kind)})`);
  if (!Array.isArray(seed.crafts) || seed.crafts.length === 0) throw new Error('crafts: at least one is needed');
  if (!(seed.massKg > 0) || !(seed.radius > 0)) throw new Error('massKg and radius: positive numbers are needed');
  const crafts: Craft[] = seed.crafts.map((c, i) => {
    if (defs.vehicles[c.vehicleId] === undefined) throw new Error(`no such vehicle: ${String(c.vehicleId)}`);
    if (c.ownerId !== null && typeof c.ownerId !== 'string') throw new Error('ownerId: an account id or null');
    const craftId = ids.next(c.vehicleId);
    return { craftId, parent: null, ownerId: c.ownerId, vehicleId: c.vehicleId, name: marked((c.name ?? `${seed.kind} ${i + 1}`).trim()), command: c.command === true, station: false, advanceLimit: null, abandonedBy: null, joinedTick: tick };
  });
  let at: { bodyId: string; landed: boolean; r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number } };
  if ('orbit' in seed.at) {
    const pose = orbitPose(u.system, orbitStart(defs, seed.at.orbit));
    at = { bodyId: pose.bodyId, landed: false, r: pose.r, v: pose.v };
  } else {
    const a = seed.at;
    if (defs.bodies[a.bodyId] === undefined) throw new Error(`no such body: ${String(a.bodyId)}`);
    for (const p of [a.r, a.v]) if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) throw new Error('r and v: three numbers each');
    at = { bodyId: a.bodyId, landed: a.landed === true, r: { x: a.r.x, y: a.r.y, z: a.r.z }, v: { x: a.v.x, y: a.v.y, z: a.v.z } };
  }
  // (A vessel of several craft has the id of an assembly; a single one its craft's: the convention of src/sim/vessel/ids.ts.)
  const id = crafts.length > 1 ? assemblyId(crafts[0]!.craftId, crafts[1]!.craftId, tick) : crafts[0]!.craftId;
  const rec = u.addPassive({ id, kind: seed.kind, crafts, tick, bodyId: at.bodyId, landed: at.landed, r: at.r, v: at.v, radius: seed.radius, massKg: seed.massKg });
  return { ok: true, vesselId: rec.id, craftIds: crafts.map((c) => c.craftId), kind: rec.kind, clockId: rec.clockId };
}

/** Every seed in the order given, at the live tick; one that cannot be made is answered with its reason and the others are made. */
export function seedVessels(deps: SeedDeps, seeds: readonly Seed[]): SeedAnswer {
  const tick = Math.ceil(deps.u.liveTick());
  const made: SeedAnswer['made'] = [];
  for (const seed of seeds) {
    try {
      const m = seed?.form === 'vehicles' ? vehicles(deps, seed, tick) : seed?.form === 'row' ? row(deps, seed, tick) : null;
      if (m === null) throw new Error('form: vehicles or row');
      made.push(m);
      if (m.ok) deps.log('seeded', { form: seed.form, vesselId: m.vesselId, craftIds: m.craftIds, kind: m.kind, tick });
    } catch (e) {
      made.push({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  deps.host.settle();
  return { tick, made };
}
