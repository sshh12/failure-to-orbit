/**
 * Transfer flights (solar-system-sim acceptance; tests, not mission proofs): the generic transfer pilot
 * (src/pilot/generic/transfer.ts) on createSession with the staged Sun-rooted library flies a craft from a 200 km
 * Earth parking orbit into a bound orbit about its target (e < 1 after the capture burn) under real physics,
 * through the player's commands only: the 6.5 km/s stack of data/defs/scenarios/transfer-leo-200.json to Mars
 * from three start dates (one day before the pilot's own Lambert windows of 2030-12, 2033 and 2035).
 *
 * Minutes of CPU per flight, so gated: run on demand (and by session-switch on LocalSession) with
 *   SOLAR_SYSTEM_FLIGHTS=1 node tools/dev/heavy.mjs --class=cpu -- npx vitest run tests/unit/solar-system/transferFlight.test.ts
 * (SOLAR_SYSTEM_FLIGHTS=<target id> flies only that target's flights; SOLAR_SYSTEM_VERBOSE=1 prints the log.)
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '../../../src/core/contracts/defs';
import type { Vec3 } from '../../../src/core/math/vec3';
import { createTransferPilot, type ArrivalRecord, type CaptureRecord, type EscapeRecord, type TransferPilotOptions } from '../../../src/pilot/generic/transfer';
import { runHeadless } from '../../../src/pilot/runner';
import { createSession } from '../../../src/session';
import { refusalText } from '../../../src/sim/island/terrainPolicy';
import { createFsTileSource } from '../../../src/terrain/fsTileSource';
import { createTerrainProvider } from '../../../src/terrain/provider';
import { loadStaged, repoRoot } from './fixtures';
import { arrivalStart, departurePlane } from './flightPlane';

const TILES = path.join(repoRoot, 'data', 'tiles');
const GATE = process.env['SOLAR_SYSTEM_FLIGHTS'] ?? '';
/** What the island reports when the terrain authority refuses ground the clock is held for (the type refusalText takes). */
type TerrainRefusal = Parameters<typeof refusalText>[0];
const HAVE_TILES = existsSync(path.join(TILES, 'earth', 'manifest.json'));
const runs = (targetId: string): boolean => HAVE_TILES && (GATE === '1' || GATE.split(',').includes(targetId));

export interface FlightResult {
  bodyId: string;
  e: number;
  periapsisAltitude: number;
  apoapsisAltitude: number;
  failure: string | null;
  log: string[];
  flown: Record<string, number>;
  /** Delta-v flown in all by the pilot's record (planned less what each burn left), m/s; what the craft had at the start and has at the end by the read-out, m/s. */
  total: number;
  deltaVStart: number;
  deltaVLeft: number;
  simDays: number;
  wallSeconds: number;
  /** How often the clock was held for an away body's ground (the island's `terrainPending`), and the wall time those holds took, s. */
  terrainHolds: number;
  terrainHoldSeconds: number;
  /** The escape as planned and flown, when the departure was a finite burn under the prograde hold (null: a node burn). */
  escape: EscapeRecord | null;
  /** The capture at the target as planned and flown, when it was a finite burn under the retrograde hold (null: a node burn). */
  capture: CaptureRecord | null;
  /** The arrival for a moon: both ways costed, the one taken, the capture sequence as planned and flown (null: a planet target). */
  arrival: ArrivalRecord | null;
  /** The capture at the planet of a capture sequence (null: none). */
  planetCapture: CaptureRecord | null;
}

/**
 * Fly scenario `scenarioId` to `targetId`: from `startUt` in the departure plane of its window, or (with `arrival`)
 * from a state at the planet's sphere on the window's arrival hyperbola; the end state and the pilot's record.
 */
export async function fly(
  scenarioId: string,
  targetId: string,
  startUt: number,
  arrival?: { startUt: number; bodyId: string; r: Vec3; v: Vec3 },
  pilotOptions: Partial<TransferPilotOptions> = {},
  maxSimYears = 8,
): Promise<FlightResult> {
  const t0 = performance.now();
  const { defs: base } = await loadStaged();
  const sc0 = base.scenarios[scenarioId]!;
  if (sc0.start.kind !== 'orbit') throw new Error(`${scenarioId}: not an orbit start`);
  let sc: ScenarioDef;
  if (arrival) {
    const tuple = (x: Vec3): [number, number, number] => [x.x, x.y, x.z];
    sc = { ...sc0, startUt: arrival.startUt, start: { kind: 'state', bodyId: arrival.bodyId, r: tuple(arrival.r), v: tuple(arrival.v), attitude: 'retrograde' } };
  } else {
    const plane = await departurePlane(targetId, startUt, sc0.start.inclinationDeg, base.bodies['earth']!.radius + sc0.start.periapsisAltitude);
    sc = { ...sc0, startUt, start: { ...sc0.start, ...plane } };
  }
  startUt = sc.startUt;
  const defs: DefLibrary = { ...base, scenarios: { ...base.scenarios, [sc.id]: sc } };
  const terrain = await createTerrainProvider(defs, createFsTileSource(TILES), { preload: 'launchSystems' });
  // No terrain is loaded by hand: the island holds its away body's ground before a member is within reach of it and
  // holds the clock until it is in (`terrainPending`, which the loop of runHeadless awaits). A refusal (the
  // provider's byte budget) never settles that promise, so the flight asks for it first and ends with its text.
  const session = createSession(defs, sc.id, { terrain });
  const log: string[] = [];
  const wall = (): string => `${((performance.now() - t0) / 1000).toFixed(0)} s`;
  let terrainHolds = 0;
  let terrainHoldSeconds = 0;
  const sim = new Proxy(session, {
    get(target, key): unknown {
      if (key === 'terrainPending')
        return (): Promise<void> | null => {
          // (the session's contract type does not state the member yet; the world and the local session both have it)
          const refused = (target as unknown as { terrainRefusal?: () => TerrainRefusal | null }).terrainRefusal?.() ?? null;
          if (refused) throw new Error(`terrain refused at ut ${target.peek().simUt.toFixed(3)}: ${refusalText(refused)}`);
          const pending = target.terrainPending();
          if (pending === null) return null;
          const from = performance.now();
          const ut = target.peek().simUt;
          return pending.then(() => {
            terrainHolds++;
            terrainHoldSeconds += (performance.now() - from) / 1000;
            // (the loads: tens of milliseconds each; the thousands of holds a planning pass near a moon makes settle in under one)
            if (performance.now() - from > 20) log.push(`${((ut - startUt) / 86400).toFixed(3)} d [${wall()}] terrain: the clock was held for ground for ${(performance.now() - from).toFixed(0)} ms of wall time (bodies loaded: ${terrain.loadedBodies().join(', ')})`);
          });
        };
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  const pilot = createTransferPilot(defs, sim.scenario!, { targetId, ...pilotOptions, onLog: (e) => log.push(`${((e.ut - startUt) / 86400).toFixed(3)} d [${wall()}] ${e.phase}: ${e.note}`) });
  await sim.ready;
  const deltaVStart = sim.peek().readouts.deltaVTotal;
  let run: Awaited<ReturnType<typeof runHeadless>>;
  try {
    run = await runHeadless(sim, pilot, { maxSimTime: maxSimYears * 365.25 * 86400, record: false });
  } catch (e) {
    console.log(log.join('\n'));
    throw e;
  }
  const s = sim.snapshot();
  const v = s.vessels.find((x) => x.id === s.activeVesselId)!;
  const flown = { ...pilot.flown };
  const total = Object.values(flown).reduce((a, b) => a + b, 0);
  const wallSeconds = (performance.now() - t0) / 1000;
  log.unshift(sc.start.kind === 'orbit' ? `parking orbit: ${sc.start.inclinationDeg.toFixed(2)} deg, node ${sc.start.lanDeg.toFixed(2)} deg` : `arrival start in the sphere of ${sc.start.kind === 'state' ? sc.start.bodyId : '?'} at ${sc.startUt}`);
  log.push(`end: ${run.reason}, body ${v.bodyId}, e ${s.readouts.eccentricity.toFixed(4)}, flown ${total.toFixed(0)} of ${deltaVStart.toFixed(0)} m/s, ${s.readouts.deltaVTotal.toFixed(0)} m/s left by the read-out, ${(run.simTime / 86400).toFixed(1)} d, ${wallSeconds.toFixed(0)} s wall; terrain holds ${terrainHolds}, ${terrainHoldSeconds.toFixed(2)} s of wall time; loaded at the end: ${terrain.loadedBodies().join(', ')}`);
  if (process.env['SOLAR_SYSTEM_VERBOSE']) console.log(log.join('\n'));
  return {
    bodyId: v.bodyId,
    e: s.readouts.eccentricity,
    periapsisAltitude: s.readouts.periapsisAltitude,
    apoapsisAltitude: s.readouts.apoapsisAltitude,
    failure: pilot.failure ?? (run.reason === 'done' ? null : `${run.reason}: ${run.failure ?? ''}`),
    log,
    flown,
    total,
    deltaVStart,
    deltaVLeft: s.readouts.deltaVTotal,
    simDays: run.simTime / 86400,
    wallSeconds,
    terrainHolds,
    terrainHoldSeconds,
    escape: pilot.escape ? { ...pilot.escape } : null,
    capture: pilot.capture ? { ...pilot.capture } : null,
    arrival: pilot.arrival ? { ...pilot.arrival } : null,
    planetCapture: pilot.planetCapture ? { ...pilot.planetCapture } : null,
  };
}

describe.skipIf(!runs('mars'))('transfer flights to Mars on the staged library', () => {
  // one day before the pilot's Lambert windows of 2030-12-24, 2033-04-16 and 2035-06-26 (whole hours: on the tick grid)
  it.each([977493600, 1050422400, 1119636000])('the 6.5 km/s stack from a 200 km Earth orbit into a bound orbit about Mars (start %i)', async (startUt) => {
    const r = await fly('transfer-leo-200', 'mars', startUt);
    expect(r.failure, r.log.join('\n')).toBeNull();
    expect(r.bodyId).toBe('mars');
    expect(r.e).toBeLessThan(1);
    expect(r.periapsisAltitude).toBeGreaterThan(0);
    expect(r.total).toBeLessThan(r.deltaVStart);
  }, 3_600_000);
});

describe.skipIf(!runs('venus'))('a transfer flight to an inner planet: Venus', () => {
  // one day before the pilot's Lambert window of 2031-06-05
  it('the 6.5 km/s stack from a 200 km Earth orbit into a bound orbit about Venus', async () => {
    const r = await fly('transfer-leo-200', 'venus', 991573200);
    expect(r.failure, r.log.join('\n')).toBeNull();
    expect(r.bodyId).toBe('venus');
    expect(r.e).toBeLessThan(1);
    expect(r.periapsisAltitude).toBeGreaterThan(0);
    expect(r.total).toBeLessThan(r.deltaVStart);
  }, 3_600_000);
});

describe.skipIf(!runs('callisto'))('a transfer flight to a moon of a giant: Callisto', () => {
  // fourteen days before the pilot's Lambert window of 2030-01-25 (a 910-day arc to Jupiter, the flyby tangent to
  // Callisto's orbit): the cruiser's 27-minute departure is flown as two perigee kicks, a plane trim at the apoapsis
  // of the six-day kick orbit and the escape about its perigee, all under SAS holds (the kicks start six days early)
  it('the Albatross cruiser (10.2 km/s) from a 200 km Earth orbit into a bound orbit about Callisto', async () => {
    const r = await fly('transfer-albatross-leo-200', 'callisto', 947581200);
    expect(r.failure, r.log.join('\n')).toBeNull();
    expect(r.bodyId).toBe('callisto');
    expect(r.e).toBeLessThan(1);
    expect(r.periapsisAltitude).toBeGreaterThan(0);
    expect(r.total).toBeLessThan(r.deltaVStart);
    // the escape: a finite burn about the perigee (the fault of 2098fa6 put its node 12.7 hours before it), which
    // leaves on the asymptote the transfer wants within 0.5 deg and 20 m/s and never comes near the air
    const esc = r.escape!;
    expect(esc, 'the escape was flown as a finite burn').not.toBeNull();
    expect(esc.ignitionUt).toBeLessThan(esc.centreUt);
    expect(esc.cutoffUt).toBeGreaterThan(esc.centreUt);
    expect(esc.cutoffUt - esc.ignitionUt).toBeLessThan(900);
    expect(esc.flown).not.toBeNull();
    expect((esc.flownAngle * 180) / Math.PI).toBeLessThan(0.5);
    const len = (x: Vec3): number => Math.hypot(x.x, x.y, x.z);
    expect(Math.abs(len(esc.flown!) - len(esc.wanted))).toBeLessThan(20);
    expect(Math.abs(esc.flownDeltaV - esc.plannedDeltaV)).toBeLessThan(0.01 * esc.plannedDeltaV);
    expect(esc.plannedDeltaV - esc.impulsive).toBeLessThan(0.03 * esc.impulsive);
    expect(esc.lowestAltitude).toBeGreaterThan(154e3);
    // the whole departure (kicks, trim, escape) against the one impulse from the parking orbit to the same excess speed
    const { defs } = await loadStaged();
    const earth = defs.bodies['earth']!;
    const rPark = earth.radius + 200e3;
    const departure = Object.entries(r.flown).reduce((a, [k, x]) => (k.startsWith('kick') || k === 'plane-trim' || k === 'departure' ? a + x : a), 0);
    const impulse = Math.sqrt(len(esc.wanted) ** 2 + (2 * earth.mu) / rPark) - Math.sqrt(earth.mu / rPark);
    expect(departure).toBeGreaterThan(impulse);
    expect(departure - impulse).toBeLessThan(0.03 * impulse);
    // THE ARRIVAL: decided by cost, both costs in the record. Jupiter's approach lies 7.5 deg out of Callisto's plane:
    // the flyby (flown until af918e5: 320 m/s left) meets Callisto at 5.0 km/s, the capture sequence at 2.7 km/s
    const a = r.arrival!;
    expect(a, 'the arrival for a moon was planned').not.toBeNull();
    expect(a.byCost).toBe(true);
    expect(a.flybyCost).not.toBeNull();
    expect(a.captureCost).not.toBeNull();
    expect(a.choice).toBe(a.captureCost! < a.flybyCost! ? 'capture' : 'flyby');
    // the long capture burn (at Jupiter by the capture sequence, at Callisto by the flyby): a finite burn under the
    // retrograde hold, within 1 % of its plan and 3 % of the impulse, above its floor
    const cap = a.choice === 'capture' ? r.planetCapture! : r.capture!;
    expect(cap, 'the capture was flown as a finite burn').not.toBeNull();
    expect(Math.abs(cap.flownDeltaV - cap.plannedDeltaV)).toBeLessThan(0.01 * cap.plannedDeltaV);
    expect(cap.plannedDeltaV - cap.impulsive).toBeLessThan(0.03 * cap.impulsive);
    expect(cap.lowestAltitude).toBeGreaterThan(cap.floorAltitude);
    if (a.choice === 'flyby') expect(Math.abs(r.periapsisAltitude - cap.lowestAltitude)).toBeLessThan(5e3);
    else {
      // the capture orbit prograde, its apse line in Callisto's plane; the far-node burn within 10 % of the plan's
      expect((a.flownInclination * 180) / Math.PI).toBeLessThan(90);
      expect(Math.abs((a.flownApseLatitude * 180) / Math.PI)).toBeLessThan(0.5);
      expect(Math.abs(a.nodeBurn - a.nodeDeltaV)).toBeLessThan(0.1 * a.nodeDeltaV);
    }
    // and it leaves a margin by the read-out (the propellant, not the pilot's record of its burns)
    expect(r.deltaVLeft).toBeGreaterThan(100);
  }, 3_600_000);
});

/**
 * The arrival legs (until request solar-system-sim-4 lets a craft cross the Sun's sphere on this World): each
 * target's flight from the planet's sphere on its window's arrival hyperbola, the periapsis off the aim by
 * `share`, with the stack the departure would leave. Gated with the flights (SOLAR_SYSTEM_FLIGHTS=arrival or 1).
 */
describe.skipIf(!runs('arrival'))('the arrival legs: from the planet sphere on the window hyperbola into a bound orbit', () => {
  const PARK = 6371000 + 200000;
  it.each([
    ['mars', 'transfer-leo-200', 977493600, 1.5, 'planner'],
    ['venus', 'transfer-leo-200', 991573200, 1.5, 'planner'],
    // Callisto both ways from the same start (a hyperbola set for the flyby): the flyby asked for, and the planner's own choice
    ['callisto', 'transfer-albatross-leo-200', 948790800, 1.006, 'flyby'],
    ['callisto', 'transfer-albatross-leo-200', 948790800, 1.006, 'planner'],
    ['phobos', 'transfer-leo-200', 1119636000, 1, 'planner'],
  ] as const)('%s (%s, window from %i, periapsis share %f, arrival by %s)', async (targetId, scenarioId, windowFrom, share, way) => {
    const start = await arrivalStart(targetId, windowFrom, PARK, share, targetId !== 'phobos');
    const r = await fly(scenarioId, targetId, start.startUt, start, way === 'planner' ? {} : { arrival: way });
    if (process.env['SOLAR_SYSTEM_VERBOSE'] && r.arrival) console.log(`arrival: ${JSON.stringify(r.arrival)}`);
    if (way !== 'planner') {
      expect(r.arrival!.choice).toBe(way);
      expect(r.arrival!.byCost).toBe(false);
    }
    expect(r.failure, r.log.join('\n')).toBeNull();
    expect(r.bodyId).toBe(targetId);
    expect(r.e).toBeLessThan(1);
    expect(r.periapsisAltitude).toBeGreaterThan(0);
  }, 3_600_000);
});

describe.skipIf(!runs('phobos'))('a transfer flight to a tiny moon: Phobos (SOI 16.6 km)', () => {
  // one day before the pilot's Lambert window of 2035-06-26 to Mars; the rendezvous after the capture at Mars
  it('the 6.5 km/s stack from a 200 km Earth orbit into a closed orbit about Phobos, between its highest ground and its sphere', async () => {
    const r = await fly('transfer-leo-200', 'phobos', 1119636000);
    expect(r.failure, r.log.join('\n')).toBeNull();
    expect(r.bodyId).toBe('phobos');
    expect(r.e).toBeLessThan(1);
    const { defs } = await loadStaged();
    const ph = defs.bodies['phobos']!;
    // periapsis above the highest ground, apoapsis inside the sphere (16.6 km): altitudes above the reference radius
    expect(r.periapsisAltitude).toBeGreaterThan(ph.terrain!.maxElevation);
    expect(ph.radius + r.apoapsisAltitude).toBeLessThan(16.6e3);
    expect(r.total).toBeLessThan(r.deltaVStart);
  }, 3_600_000);
});
