/**
 * THE FLEET'S TEN FLIGHTS, PINNED TO THEIR STATE (review 1 of session-switch, finding 7). Until the switch
 * `tests/unit/session/gate.test.ts` flew these flights on both hosts and compared them; it was retired with
 * the old host, and tests/unit/fleet asserts outcomes, no state. Since then nothing said that the flights are
 * bit for bit what they were. Here each is flown as that test flew it (the fleet's own scenarios and pilots,
 * the fleet's flat terrain, the headless runner to its end) and compared with a recording of this package's
 * own, `fleetFlights.json`: the state hash of the session at the end, the runner's counts, the vessels in view
 * and the milestones at their instants.
 *
 * THE RECORDING was made once on the session over the universe (2026-12-03) and is, flight for flight, what
 * the reviewer measured on the old host AND on the session (`out/scratch/review-session-switch/fleet-world.txt`
 * and `fleet-head.txt`: the ten state hashes equal). It is not the mission's golden and has no other reader. A
 * flight that moves fails here on its own line; whoever means to move one records anew, with the reason in the
 * commit: `SESSION_RECORD_FLEET=1 npx vitest run tests/unit/session/fleetFlights.test.ts`.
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
  milestones: string[];
}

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
    expect(pin.hash, `THE FLIGHT MOVED: ${scenarioId} ends in another state than its recording (${pin.steps} steps, recorded ${was!.steps})`).toBe(was!.hash);
    expect(pin).toEqual(was);
  }, 300_000);
}

describe("fleet-data's ten flights on the session, each against its recorded state", () => {
  for (const id of ['azimuth-pathfinder', 'solstice-kestrel', 'solstice-atoll', 'solstice-pelican', 'meridian-egret', 'meridian-albatross', 'meridian-pelican-heavy']) {
    pinned(`fleet-${id}`, () => createAscentPilot(analyzeVehicle(defs, defs.vehicles[id]!), { separateInOrbit: true }), 2400);
  }
  pinned('fleet-kestrel-entry', () => new EntryPilot(analyzeVehicle(defs, defs.vehicles['solstice-kestrel']!)), 7200);
  pinned('fleet-egret-lunar', () => new LanderPilot(analyzeVehicle(defs, defs.vehicles['meridian-egret']!), { targetAltitude: 30000, cutoffPeriapsis: 18000, maxG: 3 }), 7200);
  pinned('fleet-albatross-departure', () => new DeparturePilot(analyzeVehicle(defs, defs.vehicles['meridian-albatross']!)), 3600);
});
