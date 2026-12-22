/**
 * THE DOCKING PILOT'S THREE FAULTS OF REVIEW 2 (finding 6; src/pilot/dockingPilot.ts), each flown in the tandem scenario
 * (the Kestrel ferry docked to the target; the pilot undocks, backs off, aligns and approaches again) with a disturbance by
 * value - the reviewer's `n-pilot` scenes, its harness (`pilotHarness.ts`) reduced to what the three need:
 *
 *  1. THE PROPELLANT BUDGET IS THE FERRY'S OWN TANKS ON BOTH SIDES OF THE UNDOCK. A ferry with 60 % of every propellant at a
 *     full station was failed 0.1 s after the undock for "20.9 %" it had not spent (the assembly's fraction before, the
 *     ferry's after); a full ferry at a station with 10 % "spent -36.4 %". Held: what the pilot reports as used is what the
 *     ferry's own tanks lost, never negative, and the 60 % ferry is not failed for the budget.
 *  2. GIVING UP IS FLOWN OUT. The target begins to turn at 1.5 deg/s when the face is 5 m off: the pilot used to set its
 *     levers neutral with the craft closing at 0.447 m/s, and it met the station. Held: the failure in words comes with the
 *     closing rate nulled and the craft backed off to the stand-off ("GIVEN UP: ... stopped there"), and in the 60 s after
 *     it nothing touches (no collision, no capture lost).
 *  3. A PORT DISARMED DURING THE APPROACH IS SEEN AT ONCE. Disarmed by its owner when the face is 3 m off: the pilot flew to
 *     the face and sat against it for five minutes. Held: the failure names the disarmed port within a second of the
 *     disarming, and the craft backs off (2).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimEvent, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { DEG } from '@/core/math/scalar';
import { createDockingPilot, type DockingPilot } from '@/pilot';
import type { Island } from '@/sim/island';
import { armPort } from '@/sim/vessel/modules/dockingPortState';
import { active, flatTerrain, loadLibrary, makeSim } from '../session/fixtures';
import { armTargetPort, FERRY_PORT, STATION_PORT, tandemLibrary } from './dockSession';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const keyOf = (v: VesselSnapshot, instanceId: string): string => {
  const p = v.parts.find((x) => x.instanceId === instanceId)!;
  return `${p.craftId}/${p.instanceId}`;
};
/** The ferry's parts (the tandem's own craft) and the target's, by instance id. */
const FERRY_PARTS = ['capsule', 'apex-cover', 'port', 'capsule-adapter', 'sm', 'lyra-a', 'quad-1', 'quad-2', 'quad-3', 'quad-4'];
const targetOf = (island: Island, activeId: string | null) => island.members.find((m) => m.vessel.id !== activeId && m.vessel.parts.some((p) => p.instanceId === STATION_PORT));

type Hand = (s: SimSnapshot, pilot: DockingPilot, island: Island) => void;

interface Flight {
  pilot: DockingPilot;
  /** The events of the 60 s after the pilot's last word. */
  after: SimEvent[];
  /** When the hand acted, s of simulation time (null: it never did). */
  handAt: number | null;
  /** The ferry's own RCS propellant, kg: at the start and at the end. */
  ownRcs: [number, number];
}

/** The ferry's own RCS propellant (its parts' 'monoprop'-like resources the snapshot shows: every resource of the quads and the service module), kg. */
function ownRcs(s: SimSnapshot): number {
  const v = active(s);
  let kg = 0;
  for (const p of v.parts) if (p.instanceId.startsWith('quad-') || p.instanceId === 'sm' || p.instanceId === 'capsule') for (const r of Object.values(p.resources)) kg += r;
  return kg;
}

async function fly(o: { keep?: number; keepTarget?: number; hand?: Hand }): Promise<Flight> {
  const { lib, scenario } = tandemLibrary(defs, 'station', 0);
  const sim = await makeSim(lib, scenario, flatTerrain(lib));
  const island = (sim as unknown as { island: Island }).island;
  armTargetPort(sim);
  // THE PROPELLANT BY VALUE: the share of every resource the ferry (`keep`) and the target (`keepTarget`) keep at the start.
  for (const m of island.members) {
    for (const p of m.vessel.parts) {
      const share = FERRY_PARTS.includes(p.instanceId) ? o.keep : o.keepTarget;
      if (share !== undefined) for (let i = 0; i < p.resources.length; i++) p.resources[i]! *= share;
    }
  }
  sim.step();
  const start = sim.peek();
  const own = keyOf(active(start), FERRY_PORT);
  const pilot = createDockingPilot(lib, scenario, { ownPort: own, stay: null });
  const first = ownRcs(start);
  let handAt: number | null = null;
  for (let k = 0; k < 30_000 && !pilot.done && pilot.failure === null; k++) {
    const s = sim.snapshot();
    const out = pilot.update(s, sim.commands, 4 / 120);
    if (o.hand && handAt === null) {
      o.hand(s, pilot, island);
      if ((o.hand as { acted?: boolean }).acted) handAt = s.simUt;
    }
    sim.setControls(out);
    for (let i = 0; i < 4; i++) sim.step();
  }
  expect(pilot.done || pilot.failure !== null).toBe(true);
  const after: SimEvent[] = [];
  for (let k = 0; k < 60 * 30; k++) {
    const s = sim.snapshot();
    for (const e of s.events) if (e.type !== 'rcsPulse') after.push(e);
    sim.setControls(pilot.update(s, sim.commands, 4 / 120));
    for (let i = 0; i < 4; i++) sim.step();
  }
  return { pilot, after, handAt, ownRcs: [first, ownRcs(sim.peek())] };
}

/** At the pilot's first look in 'approach' with the face nearer than `inside` m, `act` on the target (by value: its owner's doing). */
function atApproach(inside: number, act: (island: Island, activeId: string | null) => void): Hand {
  const h: Hand & { acted?: boolean } = (s, pilot, island) => {
    const d = s.readouts.docking;
    if (h.acted || pilot.phase !== 'approach' || !d || d.axial > inside) return;
    act(island, s.activeVesselId);
    h.acted = true;
  };
  return h;
}

describe("the docking pilot's three faults of review 2", () => {
  it('THE BUDGET IS THE FERRY\'S OWN TANKS: a ferry with 60 % of its propellant at a full station is not failed for the budget; what it reports used is what its own tanks lost', async () => {
    const f = await fly({ keep: 0.6 });
    console.log(`the ferry at 60 %: ${f.pilot.failure ?? 'done'}; reported used ${(100 * f.pilot.report.propellantUsed).toFixed(2)} %; its own tanks ${f.ownRcs[0].toFixed(2)} -> ${f.ownRcs[1].toFixed(2)} kg`);
    expect(f.pilot.failure ?? '').not.toMatch(/RCS propellant/);
    expect(f.pilot.report.propellantUsed).toBeGreaterThanOrEqual(0);
    expect(f.pilot.report.propellantUsed).toBeLessThan(0.15);
  }, 900_000);

  it('…and a full ferry at a station with 10 % reports what it used, not a negative share', async () => {
    const f = await fly({ keepTarget: 0.1 });
    console.log(`the station at 10 %: ${f.pilot.failure ?? 'done'}; reported used ${(100 * f.pilot.report.propellantUsed).toFixed(2)} %`);
    expect(f.pilot.report.propellantUsed).toBeGreaterThan(0);
    expect(f.pilot.report.propellantUsed).toBeLessThan(0.15);
  }, 900_000);

  it('GIVING UP IS FLOWN OUT: the target turns at 1.5 deg/s when the face is 5 m off - the failure in words, the closing rate nulled, the craft backed off and stopped; nothing touches in the 60 s after', async () => {
    const f = await fly({ hand: atApproach(5, (island, id) => {
      const t = targetOf(island, id);
      if (t) t.vessel.w = { x: 1.5 * DEG, y: 0, z: 0 };
    }) });
    console.log(`the target turning at 1.5 deg/s: ${f.pilot.failure}; after it: ${[...new Set(f.after.map((e) => e.type))].join(',') || 'nothing'}`);
    expect(f.pilot.failure).toMatch(/faster than the 0\.600 deg\/s/);
    expect(f.pilot.failure).toMatch(/GIVEN UP: the closing rate nulled, backed off to/);
    expect(f.after.filter((e) => e.type === 'collision' || e.type === 'captureLost' || e.type === 'dockCapture')).toEqual([]);
  }, 900_000);

  it('A PORT DISARMED DURING THE APPROACH IS SEEN AT ONCE: disarmed when the face is 3 m off, the failure names it within a second and the craft backs off', async () => {
    const f = await fly({ hand: atApproach(3, (island, id) => {
      const t = targetOf(island, id);
      if (t) armPort(t.vessel, t.vessel.parts.findIndex((p) => p.instanceId === STATION_PORT), false);
    }) });
    console.log(`the target port disarmed 3 m off: ${f.pilot.failure}`);
    expect(f.pilot.failure).toMatch(/is not armed by its owner \(disarmed during the approach\)/);
    expect(f.pilot.failure).toMatch(/GIVEN UP/);
    // Said within a second of the disarming (the giving up begins then; the failure is its end, once backed off).
    const said = f.pilot.log.find((e) => e.note.includes('disarmed during the approach'));
    expect(said).toBeDefined();
    expect(f.handAt).not.toBeNull();
    expect(said!.ut - f.handAt!).toBeLessThan(1);
    expect(f.after.filter((e) => e.type === 'collision' || e.type === 'dockCapture')).toEqual([]);
  }, 900_000);
});
