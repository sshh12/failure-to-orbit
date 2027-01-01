/**
 * THE FLEET'S TEN FLIGHTS, PINNED TO THEIR STATE. tests/unit/fleet asserts how these flights turn out; here each is flown to its
 * end with the fleet's own scenarios, pilots and flat terrain and compared with its recording in fleetFlights.json: the state
 * hash of the session, the runner's counts, the milestones at their instants, and every vessel in view with where it is.
 *
 * Bit for bit where they were recorded, on Windows. The transcendental functions of another platform's Node differ in the last
 * bit, so elsewhere position, velocity and mass may differ by ELSEWHERE and the hash is not asked; everything else is exact.
 *
 * Whoever means to move a flight records anew on Windows, with the reason in the commit:
 * `SESSION_RECORD_FLEET=1 npx vitest run tests/unit/session/fleetFlights.slow.test.ts`.
 *
 * The seven ascents (each vehicle to orbit from its fleet-<vehicle>.json scenario), the Kestrel's entry and
 * splashdown, the Egret's lunar landing and return, the Albatross's departure burn at 4x.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pilot } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import { createAscentPilot } from '@/pilot/generic/ascent';
import { runHeadless } from '@/pilot/runner';
import { createSession } from '@/session';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { fleetTerrain } from '../fleet/flights';
import { DeparturePilot, EntryPilot, LanderPilot } from '../fleet/pilots';
import { loadLibrary } from './fixtures';

interface Pin {
  /** `LocalSession.stateHash()` at the end of the flight. */
  hash: string;
  reason: string;
  ticks: number;
  steps: number;
  railsAdvances: number;
  vessels: string[];
  /** Position (m), velocity (m/s) and mass (kg) of each of `vessels`, about its body. */
  states: number[][];
  milestones: string[];
}

const EXACT = process.platform === 'win32';
/** Bounds of a vessel's position (m), velocity (m/s) and mass (kg) on another platform. */
const ELSEWHERE = [5, 0.05, 0.1] as const;
/** How far two of `states` are apart in each of the three. */
const between = (a: number[], b: number[]): number[] => [[0, 3], [3, 6], [6, 7]].map(([from, to]) => Math.hypot(...a.slice(from, to).map((x, k) => x - b[from! + k]!)));

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fleetFlights.json');
const RECORD = process.env['SESSION_RECORD_FLEET'] === '1';
const recorded: Record<string, Pin> = existsSync(FILE) ? (JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, Pin>) : {};
const flown: Record<string, Pin> = {};

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});
afterAll(() => {
  if (RECORD) writeFileSync(FILE, `${JSON.stringify(flown, null, 1)}\n`);
});

async function fly(scenarioId: string, pilot: Pilot, maxSimTime: number): Promise<Pin> {
  const session = createSession(defs, scenarioId, { terrain: fleetTerrain(defs) });
  const result = await runHeadless(session, pilot, { maxSimTime, record: false });
  const s = session.peek();
  const pin: Pin = {
    hash: session.stateHash(),
    reason: result.reason,
    ticks: result.stats.ticks,
    steps: result.stats.steps,
    railsAdvances: result.stats.railsAdvances,
    vessels: s.vessels.map((v) => `${v.id} ${v.situation} ${v.tier}`),
    states: s.vessels.map((v) => [v.r.x, v.r.y, v.r.z, v.v.x, v.v.y, v.v.z, v.mass]),
    milestones: s.milestones.map((m) => `${m.id}@${m.ut}`),
  };
  session.dispose();
  return pin;
}

function pinned(scenarioId: string, pilot: () => Pilot, maxSimTime: number): void {
  it(`${scenarioId}: the flight ends in its recorded state`, async () => {
    const pin = await fly(scenarioId, pilot(), maxSimTime);
    flown[scenarioId] = pin;
    if (RECORD) return;
    const was = recorded[scenarioId];
    expect(was, `${scenarioId} has no recording in tests/unit/session/fleetFlights.json`).toBeDefined();
    if (!EXACT) {
      expect({ ...pin, hash: '', states: [] }).toEqual({ ...was, hash: '', states: [] });
      const apart = pin.states.map((state, i) => between(state, was!.states[i]!));
      const told = apart.map((x, i) => `${pin.vessels[i]}: ${x.map((d) => d.toExponential(1)).join(', ')}`);
      console.log(`${scenarioId}, from its recording (m, m/s, kg)\n  ${told.join('\n  ')}`);
      expect(told.filter((_, i) => !apart[i]!.every((d, k) => d < ELSEWHERE[k]!)), `THE FLIGHT MOVED: ${scenarioId} ends elsewhere than its recording`).toEqual([]);
      return;
    }
    expect(pin.hash, `THE FLIGHT MOVED: ${scenarioId} ends in another state than its recording (${pin.steps} steps, recorded ${was!.steps})`).toBe(was!.hash);
    expect(pin).toEqual(was);
  }, 300_000);
}

describe("fleet-data's ten flights on the session, each against its recorded state", () => {
  for (const id of ['azimuth-pathfinder', 'solstice-kestrel', 'solstice-atoll', 'solstice-pelican', 'meridian-egret', 'meridian-albatross', 'meridian-pelican-heavy']) {
    pinned(`fleet-${id}`, () => createAscentPilot(analyzeVehicle(defs, defs.vehicles[id]!), { separateInOrbit: true }), 2400);
  }
  pinned('fleet-kestrel-entry', () => new EntryPilot(analyzeVehicle(defs, defs.vehicles['solstice-kestrel']!)), 7200);
  pinned('fleet-egret-lunar', () => new LanderPilot(analyzeVehicle(defs, defs.vehicles['meridian-egret']!), { orbit: { periapsis: 18000, apoapsis: 30000 }, maxG: 3 }), 7200);
  pinned('fleet-albatross-departure', () => new DeparturePilot(analyzeVehicle(defs, defs.vehicles['meridian-albatross']!)), 3600);
});
