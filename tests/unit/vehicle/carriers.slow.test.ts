/**
 * THE TWO THAT CARRY A TOWN, flown with their loads through the controls a player has: the heavy rocket takes the cargo lander to
 * orbit with a light, a standard and the heaviest load on its hoist; the lander sets the standard load down on the real ground of
 * the first landing place a plan offers; the medium rocket takes the tug to orbit with a load on its nose, and the tug docks that
 * load to a station by the load's free port.
 *
 * A scenario names one vehicle and no loads, so a load is put aboard by value before anything moves, as a launch does it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef, VehicleDef, VehiclePartPlacement } from '@/core/contracts/defs';
import type { LocalSession } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { VehicleCapabilities } from '@/core/contracts/vehicle';
import { fsDefSource } from '@/core/defs/fsSource';
import { composeLaunch } from '@/core/defs/loads';
import { loadDefs } from '@/core/defs/loader';
import { fittingFaces } from '@/core/defs/sockets';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { quat } from '@/core/math/quat';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createDockingPilot } from '@/pilot';
import { createAscentPilot } from '@/pilot/generic/ascent';
import { GenericPilot } from '@/pilot/generic/common';
import { brakingGuidance, hoverGuidance, type LandingState } from '@/pilot/guidance';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { bcbfToBci } from '@/sim/frames/bodyFrames';
import type { Island } from '@/sim/island';
import { armPort } from '@/sim/modules/dockingPortState';
import { invalidateStructure, settleStored, structureOf, type Vessel } from '@/sim/vessel';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { buildVehicle, linkRoll, takeAboard } from '@/sim/vessel/assemble';
import { createRealTerrain, tilesRoot } from '../../../tools/sim/realWorld';
import { weakestJoint } from '../fleet/ascent';
import { fly } from '../fleet/flights';
import { flatTerrain, makeSim, orbitScenario, withScenario } from '../session/fixtures';

const LANDER = 'heavy-lander';
const TUG = 'tug-medium';
/** The load that both carriers promise to deliver, kg. */
const STANDARD = 13000;

const library = await loadDefs(fsDefSource());
const plan = Object.values(library.plans ?? {}).find((p) => p.sites.length > 0)!;
const site = plan.sites[0]!;
const tiles = path.join(tilesRoot, library.bodies[site.body]!.terrain!.tileset, 'manifest.json');

const islandOf = (session: object): Island => (session as { island: Island }).island;
const numberOf = (v: Vessel, instanceId: string, from = 0): number => v.parts.findIndex((p, i) => i >= from && p.instanceId === instanceId);

/** The library with a habitat of the game that weighs `kg` in all. */
function withRoom(defs: DefLibrary, kg: number): { defs: DefLibrary; room: string } {
  const room = `room-${kg}`;
  const base = defs.vehicles['module-hab']!;
  const [hull, ...rest] = base.parts;
  const fittings = rest.reduce((sum, p) => sum + defs.parts[p.def]!.dryMass, 0);
  const part = { ...defs.parts[hull!.def]!, id: room, dryMass: kg - fittings };
  const vehicle: VehicleDef = { ...base, id: room, name: `${kg} kg`, parts: [{ ...hull!, def: room }, ...rest] };
  return { defs: { ...defs, parts: { ...defs.parts, [room]: part }, vehicles: { ...defs.vehicles, [room]: vehicle } }, room };
}

/** The load in the carrier's bay, posed and joined as a launch poses and joins it. */
function putAboard(defs: DefLibrary, session: LocalSession, vehicle: string): void {
  const v = islandOf(session).members[0]!.vessel;
  const carrier = v.crafts[0]!;
  const launch = composeLaunch(carrier.vehicle, [{ bay: carrier.vehicle.bays![0]!.id, vehicle }], defs);
  if (typeof launch === 'string') throw new Error(launch);
  const load = launch.crafts[1]!;
  const link = launch.links[0]!;
  const from = takeAboard(v, buildVehicle(defs, load.vehicle, { craftId: 'load', ownerId: carrier.ownerId }), load.pose);
  const a = numberOf(v, link.a.part);
  const b = numberOf(v, link.b.part, from);
  const face = fittingFaces(v.parts[a]!.def, v.parts[b]!.def)!.a.out;
  v.links.push({ a, b, roll: linkRoll(v.parts[a]!, v.parts[b]!, quat.rotate(v.parts[a]!.rot, face)), join: link.join, gap: 0 });
  invalidateStructure(v);
  settleStored(v);
  structureOf(v);
}

/** The carrier's launch with a load of `kg`: in orbit, whole, its load aboard, every stage it left clear of it. Returns the speed it has left, m/s. */
async function toOrbit(vehicle: string, kg: number): Promise<number> {
  const { defs: lib, room } = withRoom(library, kg);
  const defs = withScenario(lib, { ...lib.scenarios[`fleet-${vehicle}`]!, id: 't-laden' });
  const pilot = createAscentPilot(analyzeVehicle(defs, defs.vehicles[vehicle]!));
  const f = await fly(defs, 't-laden', pilot, { maxSimTime: 2400, placed: (session) => putAboard(defs, session, room) });
  const what = `${vehicle} with ${kg} kg`;
  expect(f.result.failure, what).toBeNull();
  expect(f.result.reason, what).toBe('done');
  const r = f.final.readouts;
  console.log(`${what}: ${(r.periapsisAltitude / 1000).toFixed(1)} x ${(r.apoapsisAltitude / 1000).toFixed(1)} km after ${f.result.simTime.toFixed(0)} s, ${(r.mass / 1000).toFixed(1)} t, ${r.deltaVTotal.toFixed(0)} m/s left, q alpha ${f.maxQAlpha.toFixed(0)}`);
  expect(r.periapsisAltitude, what).toBeGreaterThanOrEqual(185_000);
  expect(r.apoapsisAltitude, what).toBeLessThanOrEqual(250_000);
  expect(f.damage, what).toEqual([]);
  expect(f.maxQAlpha, what).toBeLessThan(weakestJoint(defs, vehicle));
  expect(f.active!.crafts.map((c) => c.name), what).toEqual([defs.vehicles[vehicle]!.name, defs.vehicles[room]!.name]);
  expect(f.separations.length, what).toBeGreaterThanOrEqual(3);
  for (const s of f.separations) for (const piece of s.pieces) expect(s.endClearance[piece], `${what}: ${piece}`).toBeGreaterThan(0.5);
  return r.deltaVTotal;
}

describe('the heavy rocket with the cargo lander', () => {
  // From a low orbit over to another body of the system, into an orbit there and down: what the farthest delivery of a plan takes, m/s.
  const DELIVERY = 6100;
  it.each([7000, STANDARD, 15000])('reaches orbit with %d kg on the hoist, and has enough left to deliver it', async (kg) => {
    expect(await toOrbit(LANDER, kg)).toBeGreaterThan(DELIVERY);
  }, 300_000);
});

describe('the medium rocket with the tug', () => {
  it('reaches orbit with a standard load on the nose, and has enough left to climb to a station', async () => {
    expect(await toOrbit(TUG, STANDARD)).toBeGreaterThan(1000);
  }, 300_000);
});

// ------------------------------------------------------------------------------------------ the landing

/** Lands on a place by the law of the crewed landers: brakes over the ground toward it, nulls what is missing above it, comes down. */
class PlaceLander extends GenericPilot {
  touchdown: { speed: number; miss: number } | null = null;
  /** The pressing of the gear's stage, by the height over the ground, m. */
  private static readonly GEAR = 3000;
  /** The end of the braking: height over the place, m, and sink rate, m/s. */
  private static readonly GATE = [220, 4] as const;

  constructor(
    caps: VehicleCapabilities,
    private readonly defs: DefLibrary,
    /** The place, body-fixed. */
    private readonly place: Vec3,
  ) {
    super(caps);
  }

  protected start(): void {
    this.staged = this.v.crafts[0]!.staging.nextStage;
    this.ensureSas(false);
    this.go('coast', 1500);
  }

  private state(): LandingState {
    const radius = v3.len(this.v.r);
    const up = v3.normalize(this.v.r);
    const to = quat.rotate(this.body.qFixedToRoot, this.place);
    const flat = v3.reject(to, up);
    const toTarget = v3.len(flat) > 1e-9 ? v3.normalize(flat) : this.horizon().east;
    const left = v3.cross(up, toTarget);
    const vs = this.surfaceVelocity();
    const height = this.rd.altitudeRadar;
    return {
      range: Math.atan2(v3.len(flat), v3.dot(to, up)) * (radius - height),
      toTarget, left, up,
      vAlong: v3.dot(vs, toTarget), vLeft: v3.dot(vs, left), vUp: v3.dot(vs, up),
      height, gravity: this.defs.bodies[this.v.bodyId]!.mu / radius ** 2, radius,
    };
  }

  /** What the lit engines give at the full lever, m/s^2, and how far down the lever goes. */
  private engines(): { accel: number; least: number } {
    let thrust = 0;
    let least = 0;
    for (const p of this.v.parts) {
      const lit = p.modules.some((m) => m.type === 'engine' && m.active);
      for (const m of lit ? this.defs.parts[p.def]!.modules : []) {
        if (m.type !== 'engine') continue;
        thrust += m.thrustVac;
        least = Math.max(least, m.minThrottle);
      }
    }
    return { accel: thrust / this.rd.mass, least };
  }

  /** Points the nose along the thrust asked for; burns when told. Returns the share of the full thrust it takes. */
  private thrustAlong(accel: Vec3, burn: boolean): number {
    const { accel: full, least } = this.engines();
    const off = this.pointAt(v3.normalize(accel), { maxRate: 10 * DEG });
    const share = v3.len(accel) / full;
    if (burn) this.out.throttle = clamp(off > 25 * DEG ? 0.3 * share : share, least, 1);
    return share;
  }

  protected tick(): void {
    const s = this.state();
    const over = Math.hypot(s.vAlong, s.vLeft);
    const hover = { velocityGain: 0.6, positionGain: 0.15, maxSpeed: 10, sinkGain: 0.8 };
    switch (this.phase) {
      case 'coast':
        if (this.thrustAlong(brakingGuidance(s, ...PlaceLander.GATE).accel, false) >= 0.85) this.go('brake', 1500, `${(s.range / 1000).toFixed(0)} km out, ${(s.height / 1000).toFixed(1)} km up`);
        return;
      case 'brake':
        this.thrustAlong(brakingGuidance(s, ...PlaceLander.GATE).accel, true);
        if (s.height < PlaceLander.GEAR && this.stageCap(this.staged) !== null) this.fireStage('low over the ground');
        if ((over < 6 && s.range < 150) || s.range < 20 || s.vAlong < 1) this.go('over', 600, `${s.range.toFixed(0)} m off, ${s.height.toFixed(0)} m up`);
        return;
      case 'over':
        this.thrustAlong(hoverGuidance(s, { ...hover, nullPosition: true, maxTiltDeg: over > 6 ? 35 : 18, sink: clamp((110 - s.height) * 0.25, -8, 3) }).accel, true);
        if ((s.range < 3 && over < 0.5 && s.height < 140) || s.height < 60) this.go('down', 400, `${s.range.toFixed(1)} m off, ${s.height.toFixed(0)} m up`);
        return;
      case 'down':
        this.thrustAlong(hoverGuidance(s, { ...hover, nullPosition: false, maxTiltDeg: 10, sink: -clamp(s.height / 8, 1, 6) }).accel, true);
        if (this.v.contact.anyContact) {
          this.touchdown = { speed: Math.hypot(over, s.vUp), miss: s.range };
          this.out.throttle = this.out.pitch = this.out.yaw = this.out.roll = 0;
          this.go('stand', 60, `down at ${this.touchdown.speed.toFixed(2)} m/s, ${s.range.toFixed(1)} m off`);
        }
        return;
      default:
        if (this.v.situation === 'landed' && this.phaseTime > 20) this.finish('it stands');
    }
  }
}

describe('the cargo lander', () => {
  it.skipIf(!fs.existsSync(tiles))('sets a standard load down on the first landing place of the plan, whole and upright, on its legs', async () => {
    const { defs: lib, room } = withRoom(library, STANDARD);
    const body = lib.bodies[site.body]!;
    const spot = site.spots[0]!;
    // The plan's own axes are turned by its heading.
    const [x, y] = spot.at;
    const turn = site.headingDeg * DEG;
    const lat = site.lat * DEG;
    const north = y * Math.cos(turn) - x * Math.sin(turn);
    const east = y * Math.sin(turn) + x * Math.cos(turn);
    const place = latLonToDir(lat + north / body.radius, site.lon * DEG + east / (body.radius * Math.cos(lat)));

    // An orbit whose lowest point lies over the place, taken up well before it.
    const base = lib.scenarios['fleet-egret-lunar']!;
    const low = body.radius + 15_000;
    const high = body.radius + 100_000;
    const e = (high - low) / (high + low);
    const p = low * (1 + e);
    const before = 0.42;
    const system = createBodySystem(lib);
    const then = base.startUt + (before * low) / Math.sqrt(body.mu / low);
    const over = v3.normalize(bcbfToBci(system, body.id, then, place));
    const along = v3.normalize(v3.cross(bcbfToBci(system, body.id, then, { x: 0, y: 0, z: 1 }), over));
    const at = (out: number, ahead: number): Vec3 => v3.add(v3.scale(over, out), v3.scale(along, ahead));
    const r = p / (1 + e * Math.cos(before));
    const k = Math.sqrt(body.mu / p);
    const from = at(r * Math.cos(before), -r * Math.sin(before));
    const speed = at(k * Math.sin(before), k * (e + Math.cos(before)));

    // It comes with what the capture into an orbit there has left it of full tanks.
    const vehicle = lib.vehicles[LANDER]!;
    const caps = analyzeVehicle(lib, vehicle);
    const bay = vehicle.bays![0]!;
    const frame = lib.parts[vehicle.parts.find((x) => x.id === bay.port)!.def]!;
    const full = Object.fromEntries((frame.resources ?? []).map((x) => [x.resource, x.capacity]));
    const main = { LOX: full['LOX']!, CH4: full['CH4']! };
    const CAPTURED = 0.64;
    const scenario: ScenarioDef = {
      ...base, id: 't-descent', vehicle: LANDER, milestones: [],
      // Everything but the gear is fired.
      stagesAlreadyFired: caps.stages.length - 1,
      start: { kind: 'state', bodyId: body.id, r: [from.x, from.y, from.z], v: [speed.x, speed.y, speed.z], attitude: 'retrograde' },
      resources: { [bay.port]: { ...full, LOX: main.LOX * CAPTURED, CH4: main.CH4 * CAPTURED } },
    };
    const defs = withScenario(lib, scenario);
    const pilot = new PlaceLander(caps, defs, place);
    const f = await fly(defs, scenario.id, pilot, { maxSimTime: 2000, terrain: await createRealTerrain(defs, { bodies: [body.id], preload: [body.id] }), placed: (session) => putAboard(defs, session, room), until: () => pilot.done });
    expect(pilot.failure).toBeNull();
    expect(pilot.done).toBe(true);
    const v = f.active!;
    const left = v.parts.find((x) => x.instanceId === bay.port)!.resources;
    console.log(`the lander with ${STANDARD} kg: ${pilot.log.map((n) => n.note).join('; ')}; tilted ${(f.final.readouts.tiltFromVertical / DEG).toFixed(1)} deg, ${(left['LOX']! + left['CH4']!).toFixed(0)} kg of propellant left`);
    expect(pilot.touchdown!.speed).toBeLessThan(1.5);
    expect(pilot.touchdown!.miss).toBeLessThan(spot.radius);
    expect(f.damage).toEqual([]);
    expect(v.situation).toBe('landed');
    expect(f.final.readouts.tiltFromVertical).toBeLessThan(5 * DEG);
    const legs = v.parts.flatMap((x) => x.modules).find((m) => m.type === 'legs')!;
    expect(legs).toMatchObject({ deploy: 1, broken: [false, false, false, false], contact: [true, true, true, true] });
    // The load is still the lander's to put down, and a hover of some seconds was left to find a better place with.
    expect(v.crafts.map((c) => c.name)).toEqual([vehicle.name, defs.vehicles[room]!.name]);
    expect(left['LOX']! + left['CH4']!).toBeGreaterThan(1000);
  }, 300_000);
});

// ------------------------------------------------------------------------------------------ the docking

/** Three crafts of one vehicle, port to port: the tug as it flies in orbit, its load on the nose and a station core at the load's free port. */
function tugAtStation(lib: DefLibrary, room: string): { defs: DefLibrary; scenario: ScenarioDef } {
  const tug = lib.assemblies!['short-tug']!.parts.filter((p) => p.stageGroup === 'tug');
  const quads = tug.filter((p) => p.def.startsWith('rcs-')).map((p) => p.id);
  const module = (id: string, def: string, on: string, onNode: string, node: string, stageGroup: string): VehiclePartPlacement => ({ id, def, parent: on, parentNode: onNode, node, stageGroup });
  const vehicle: VehicleDef = {
    id: 't-tug-at-station', name: 'Tug at a station', kind: 'spacecraft', crew: [], cockpit: null, cameras: lib.vehicles[TUG]!.cameras,
    parts: [
      ...tug,
      module('near', 'port-h-door', 'port', 'face', 'face', 'load'),
      module('hull', room, 'near', 'hull', 'hull.a', 'load'),
      module('free', 'port-h-door', 'hull', 'hull.b', 'hull', 'load'),
      ...lib.vehicles[room]!.parts.filter((p) => p.def.startsWith('cargo-')).map((p) => ({ ...p, stageGroup: 'load' })),
      module('station-port', 'port-h-door', 'free', 'face', 'face', 'station'),
      module('station-core', 'atoll-core', 'station-port', 'hull', 'top', 'station'),
    ],
    stageGroups: [{ id: 'tug', label: 'Tug' }, { id: 'load', label: 'Load' }, { id: 'station', label: 'Station' }],
    stages: [{ label: 'Thrusters', icon: 'decoupler', actions: [{ kind: 'enableRcs', parts: quads }] }],
    abort: [], actionGroups: {},
  };
  const defs = { ...lib, vehicles: { ...lib.vehicles, [vehicle.id]: vehicle } };
  const base = defs.scenarios[`fleet-${TUG}`]!;
  const scenario: ScenarioDef = { ...orbitScenario(base, 't-tug-docks', 'earth', 400_000, 400_000, 1), vehicle: vehicle.id, target: null, suggestedLanding: null };
  return { defs: withScenario(defs, scenario), scenario };
}

describe('the tug', () => {
  it('docks a standard load to a station by the load\'s free port, from forty metres off, out of line and turned away', async () => {
    const { defs: lib, room } = withRoom(library, STANDARD);
    const { defs, scenario } = tugAtStation(lib, room);
    const session = await makeSim(defs, scenario, flatTerrain(defs));
    const island = islandOf(session);
    const keyOf = (id: string): string => session.peek().vessels.flatMap((v) => v.parts).filter((p) => p.instanceId === id).map((p) => `${p.craftId}/${p.instanceId}`)[0]!;
    const own = keyOf('free');
    const theirs = keyOf('station-port');
    // Put in by value, because a port answers only to a seat of its own craft: the station's was armed by its owner, and whoever
    // flies the tug speaks for the load in front of them (told again after a parting, which seats them anew).
    const start = island.members[0]!.vessel;
    armPort(start, numberOf(start, 'station-port'), true);
    const speakForTheLoad = (): void => {
      for (const seat of (island as unknown as { seats: Map<string, { craftId: string | null }> }).seats.values()) seat.craftId = own.slice(0, own.indexOf('/'));
    };
    speakForTheLoad();
    expect(session.commands.undock!(own)).toEqual({ ok: true });
    for (let i = 0; i < 8; i++) session.step();
    let s: SimSnapshot = session.snapshot();
    const station = s.vessels.find((v) => v.id !== s.activeVesselId)!;
    const tug = island.member(s.activeVesselId!)!.vessel;
    const away = quat.rotate(tug.q, { x: 9, y: -42, z: 0 });
    tug.r = v3.add(tug.r, away);
    tug.v = { ...island.member(station.id)!.vessel.v };
    tug.q = quat.normalize(quat.mul(tug.q, quat.mul(quat.fromAxisAngle(v3.normalize({ x: 1, y: 0, z: 1 }), 12 * DEG), quat.fromAxisAngle({ x: 0, y: 1, z: 0 }, 25 * DEG))));
    speakForTheLoad();
    session.step();
    expect(session.commands.setTarget({ kind: 'port', vesselId: station.id, portId: theirs })).toEqual({ ok: true });

    const gas = (x: SimSnapshot): number => x.vessels.flatMap((v) => v.parts).filter((p) => p.instanceId === 'body').reduce((sum, p) => sum + p.resources['RCSProp']!, 0);
    const pilot = createDockingPilot(defs, scenario, { ownPort: own, standoff: 30, stay: null });
    s = session.snapshot();
    const [ut, kg] = [s.simUt, gas(s)];
    while (!pilot.done && pilot.failure === null && s.simUt - ut < 1200) {
      session.setControls(pilot.update(s, session.commands, 4 / 120));
      for (let i = 0; i < 4; i++) session.step();
      s = session.snapshot();
    }
    const c = pilot.report.atCapture!;
    console.log(`the tug with ${STANDARD} kg: ${pilot.failure ?? 'docked'} after ${(s.simUt - ut).toFixed(0)} s with ${(kg - gas(s)).toFixed(1)} of ${kg.toFixed(0)} kg of thruster propellant; captured ${(c.lateral * 1000).toFixed(0)} mm and ${c.angleDeg.toFixed(2)} deg off at ${c.closing.toFixed(3)} m/s`);
    expect(pilot.failure).toBeNull();
    expect(pilot.report).toMatchObject({ captures: 1, docks: 1, lost: [], approaches: 1 });
    expect(s.vessels.map((v) => v.crafts.length)).toEqual([3]);
    expect(s.simUt - ut).toBeLessThan(1200);
    expect(kg - gas(s)).toBeLessThan(250);
  }, 300_000);
});
