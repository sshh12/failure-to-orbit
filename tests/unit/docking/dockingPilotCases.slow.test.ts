/**
 * THE DOCKING PILOT FLIES WHAT THE ENVELOPE ALLOWS (finding [6] of review 1; request contact-docking-4, B16): the
 * pilot of src/pilot/dockingPilot.ts on the cases the review and the trailer's takes flew, each in a `LocalSession`
 * through the snapshot, the levers and `PlayerCommands` (the client's loop of dockingPilot.test.ts). Every case ENDS:
 * DOCKED INSIDE THE ENVELOPE (the instrument's last look before the capture inside every limit of the pair's envelope,
 * a hard dock), or WITH THE PILOT'S FAILURE IN WORDS - never waiting for ever (each flight is bounded, and the bound is
 * asserted not to be what ended it). The RCS propellant each case spends is printed, and none spends more than
 * `FUEL_SHARE` of the ferry's.
 *
 * WHAT MAKES EACH CASE (a player's hands, or the station's placement in the vehicle file; the pilot is given no word):
 *  - A LATERAL OFFSET: at the pilot's first look in 'align' (at the stand-off) a hand takes the sideways lever and
 *    moves the craft by about the offset off the axis (full lever until half of it, the same time back: at rest there),
 *    then lets go;
 *  - A ROLL: the station turned about the docking axis in the vehicle file (`tandemLibrary`'s `rollDeg`), so that the
 *    roll the instrument reads from the ferry's port to the station's is 30 or 90 degrees (the step nearest each is 0
 *    and 120: 30 degrees to fly either way). The file's own mate is 60 degrees from a step (dockingPilot.test.ts);
 *  - A TUMBLING TARGET: before the pilot takes over, the mated pair is pitched with the lever, the SAS off, to the rate
 *    (the review's probe); the station keeps it after the undock;
 *  - A MISS: on the first approach, inside 0.4 m of the face, a hand holds the sideways lever full until the latches
 *    miss (the review's case 3 inside 0.6 m for two seconds was caught all the same); and the review's case 2, the
 *    forward lever held to the face (a bump at 0.64 m/s);
 *  - A WAIT AT THE GATE: on the first approach, inside the gate, a hand pushes the craft off the axis whenever it is
 *    less than 0.15 m off it (the gate does not open: it opens at a quarter of the envelope's 0.2 m).
 *  - THE DOCKED PAIR'S ATTITUDE: the side-port station (the latches pull 4 m from its centre of mass) whose owner left
 *    its SAS off; the flight ends at the hard dock (`stay` null) and the assembly is watched for a minute.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { ControlInputs } from '@/core/contracts/controls';
import type { DefLibrary, DockingPortModuleDef } from '@/core/contracts/defs';
import type { SimEvent, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { createDockingPilot, type DockingPilot } from '@/pilot';
import { active, controls, flatTerrain, loadLibrary, makeSim } from '../session/fixtures';
import { armTargetPort, FERRY_PORT, stationSasOff, tandemLibrary } from './dockSession';

/** No case spends more than this share of the ferry's RCS propellant (the pilot's own budget, `propellantBudget`, is 15 %; the most a case spent when it was written: 4.8 %, the wait at the gate against a hand). */
const FUEL_SHARE = 0.06;
/** A flight is given this many control intervals (4 steps each) at most: 800 s. */
const BOUND = 24_000;

let defs: DefLibrary;
let envelope: DockingPortModuleDef['capture'];
beforeAll(async () => {
  defs = await loadLibrary();
  const port = defs.parts['dock-port-c']!.modules.find((x): x is DockingPortModuleDef => x.type === 'dockingPort')!;
  envelope = port.capture;
});

const keyOf = (v: VesselSnapshot, instanceId: string): string => {
  const p = v.parts.find((x) => x.instanceId === instanceId)!;
  return `${p.craftId}/${p.instanceId}`;
};

type Hand = (s: SimSnapshot, pilot: DockingPilot, out: ControlInputs) => ControlInputs;

interface Case {
  target: 'station' | 'buoy' | 'side';
  rollDeg?: number;
  spin?: number;
  hand?: () => Hand;
  stay?: number | null;
  /** Seconds the assembly is watched after a hard dock that ends the flight. */
  watch?: number;
  /** The station's owner left its SAS off (by value, at the first look after the undock). */
  stationSasOff?: boolean;
}

interface Flight {
  pilot: DockingPilot;
  events: SimEvent[];
  phases: string[];
  took: number;
  spun: number;
  handSaid: string;
  rollAtDeparture: number | null;
  /** The assembly's rate after the hard dock, deg/s: each second of the watch. */
  watched: number[];
  watchedSas: string;
  line: string;
}

/** A hand that moves the craft about `x` m off the axis at the pilot's first look in 'align', and lets go at rest. */
function sidestep(x: number): () => Hand {
  return () => {
    let mode: 'wait' | 'out' | 'back' | 'done' = 'wait';
    let out = 0;
    let back = 0;
    let from = 0;
    return (s, pilot, c) => {
      const d = s.readouts.docking;
      if (mode === 'done' || !d) return c;
      const lateral = Math.hypot(d.lateral[0], d.lateral[1]);
      if (mode === 'wait') {
        if (pilot.phase !== 'align') return c;
        mode = 'out';
        from = lateral;
      }
      if (mode === 'out') {
        out++;
        if (lateral - from >= x / 2) mode = 'back';
        return { ...c, translate: { ...c.translate, x: 1 } };
      }
      if (++back >= out) mode = 'done';
      return { ...c, translate: { ...c.translate, x: -1 } };
    };
  };
}

/** On the first approach, inside `from` m of the face, the sideways lever held full until the latches miss or take the craft. */
function sideMiss(from: number): () => Hand {
  return () => {
    let done = false;
    return (s, pilot, c) => {
      const d = s.readouts.docking;
      if (done || pilot.phase !== 'approach' || pilot.report.approaches !== 1 || !d) return c;
      if (s.events.some((e) => e.type === 'captureLost' || e.type === 'dockCapture')) done = true;
      return !done && d.axial < from ? { ...c, translate: { ...c.translate, x: 1 } } : c;
    };
  };
}

/** The review's case 2: on the first approach, inside 2.5 m, the forward lever held to the face. */
function bump(): Hand {
  let pushing = false;
  let done = false;
  return (s, pilot, c) => {
    const d = s.readouts.docking;
    if (done || pilot.phase !== 'approach' || pilot.report.approaches !== 1 || !d) return c;
    if (d.axial < 2.5) pushing = true;
    if (pushing && (s.events.some((e) => e.type === 'captureLost' || e.type === 'dockCapture') || d.axial < 0.02)) done = true;
    return pushing && !done ? { ...c, translate: { x: 0, y: 1, z: 0 } } : c;
  };
}

/** On the first approach, inside the gate, the craft pushed off the axis whenever it is under 0.15 m off it. */
function gateHeld(): Hand {
  return (s, pilot, c) => {
    const d = s.readouts.docking;
    if (pilot.phase !== 'approach' || pilot.report.approaches !== 1 || !d || d.axial > 3) return c;
    return Math.hypot(d.lateral[0], d.lateral[1]) < 0.15 ? { ...c, translate: { ...c.translate, x: 1 } } : c;
  };
}

async function fly(c: Case): Promise<Flight> {
  const { lib, scenario } = tandemLibrary(defs, c.target, c.rollDeg ?? 0);
  const sim = await makeSim(lib, scenario, flatTerrain(lib));
  // (The target's port is armed by its owner in the scenario's start: the pilot arms only her own. By value: seen from the next step.)
  armTargetPort(sim);
  sim.step();
  const start = sim.peek();
  const own = keyOf(active(start), FERRY_PORT);
  let spun = 0;
  if (c.spin !== undefined) {
    // A player's hands before the pilot takes over: the SAS off, the pitch lever until the pair turns at the rate (at most it).
    sim.commands.setRcsEnabled(true);
    sim.commands.setSasEnabled(false);
    for (let k = 0; k < 6000; k++) {
      const rate = v3.len(active(sim.snapshot()).w) / DEG;
      spun = rate;
      if (rate >= c.spin - 0.008) break;
      sim.setControls(controls({ pitch: rate < c.spin - 0.05 ? 1 : 0.15 }));
      for (let i = 0; i < 4; i++) sim.step();
    }
    sim.setControls(controls());
    for (let i = 0; i < 4; i++) sim.step();
    spun = v3.len(active(sim.snapshot()).w) / DEG;
  }
  const t0 = sim.peek().simUt;
  const hand = c.hand ? c.hand() : null;
  const pilot = createDockingPilot(lib, scenario, { ownPort: own, stay: c.stay === undefined ? 3 : c.stay });
  const events: SimEvent[] = [];
  const phases: string[] = [];
  let rollAtDeparture: number | null = null;
  let handSaid = '';
  let sasOff = c.stationSasOff !== true;
  let ticks = 0;
  for (; ticks < BOUND && !pilot.done && pilot.failure === null; ticks++) {
    const s = sim.snapshot();
    for (const e of s.events) if (e.type !== 'rcsPulse') events.push(e);
    if (!sasOff && s.vessels.length === 2) {
      stationSasOff(sim, s.activeVesselId);
      sasOff = true;
    }
    let out = pilot.update(s, sim.commands, 4 / 120);
    if (hand) {
      const before = out;
      out = hand(s, pilot, out);
      if (out !== before && handSaid === '' && s.readouts.docking) handSaid = `the hand took the levers ${s.readouts.docking.axial.toFixed(2)} m from the face`;
    }
    sim.setControls(out);
    if (phases[phases.length - 1] !== pilot.phase) phases.push(pilot.phase);
    const d = s.readouts.docking;
    if (d && d.phase === 'approach' && rollAtDeparture === null) rollAtDeparture = d.rollDeg;
    for (let i = 0; i < 4; i++) sim.step();
  }
  // NEVER WAITING FOR EVER: the flight ended by the pilot's word, not by the bound.
  expect(pilot.done || pilot.failure !== null, `the pilot still flying after ${BOUND / 30} s, in "${pilot.phase}"`).toBe(true);
  const watched: number[] = [];
  let watchedSas = '';
  if (c.watch !== undefined && pilot.done) {
    for (let k = 0; k < c.watch * 30; k++) {
      const s = sim.snapshot();
      sim.setControls(pilot.update(s, sim.commands, 4 / 120));
      if (k % 30 === 0) watched.push(v3.len(active(s).w) / DEG);
      watchedSas = `${s.vessels.length} vessel(s), its SAS ${s.readouts.sasEnabled ? s.readouts.sasMode : 'off'}`;
      for (let i = 0; i < 4; i++) sim.step();
    }
  }
  const end = sim.snapshot();
  for (const e of end.events) if (e.type !== 'rcsPulse') events.push(e);
  const took = end.simUt - t0;
  const r = pilot.report;
  const a = r.atCapture;
  const cap = events.find((e) => e.type === 'dockCapture');
  const dock = events.find((e) => e.type === 'docked');
  const line =
    `${pilot.failure !== null ? `FAILURE "${pilot.failure}"` : 'done'} in ${took.toFixed(1)} s; ${c.spin !== undefined ? `the pair turned to ${spun.toFixed(3)} deg/s; ` : ''}${handSaid ? `${handSaid}; ` : ''}phases ${phases.join(' > ')}; approaches ${r.approaches}, lost [${r.lost.join('; ')}]; ` +
    `events ${events.map((e) => `${e.type}${e.type === 'captureLost' ? `(${e.reason}${e.limit ? `:${e.limit}` : ''})` : ''}@${(e.ut - t0).toFixed(1)}`).join(', ')}; the roll at the departure ${rollAtDeparture?.toFixed(1) ?? '-'} deg; ` +
    (a && cap ? `AT THE CAPTURE gap ${a.axial.toFixed(3)} m, lateral ${a.lateral.toFixed(3)} m, misalignment ${a.angleDeg.toFixed(2)} deg, roll ${a.rollDeg.toFixed(2)} deg, closing ${a.closing.toFixed(3)} m/s, lateral speed ${a.lateralSpeed.toFixed(3)} m/s, rate ${a.rateDegPerS.toFixed(3)} deg/s; ` : '') +
    (cap && dock ? `capture to hard dock ${(dock.ut - cap.ut).toFixed(1)} s; ` : '') +
    (watched.length > 0 ? `THE ASSEMBLY after the hard dock (${watchedSas}): ${watched.map((w) => w.toFixed(3)).join(' ')} deg/s; ` : '') +
    `RCS PROPELLANT ${(100 * r.propellantUsed).toFixed(2)} % of the ferry's`;
  return { pilot, events, phases, took, spun, handSaid, rollAtDeparture, watched, watchedSas, line };
}

/** Docked inside the envelope: one capture, one hard dock, the instrument's last look before it inside every limit. */
function dockedInside(f: Flight): void {
  const r = f.pilot.report;
  expect(f.pilot.failure).toBeNull();
  expect(r.captures).toBe(1);
  expect(r.docks).toBe(1);
  const a = r.atCapture!;
  expect(a.lateral).toBeLessThan(envelope.maxLateral);
  expect(a.angleDeg).toBeLessThan(envelope.maxAngleDeg);
  expect(Math.abs(a.rollDeg)).toBeLessThan(envelope.maxRollDeg);
  expect(a.closing).toBeGreaterThan(envelope.minClosing);
  expect(a.closing).toBeLessThan(envelope.maxClosing);
  expect(a.lateralSpeed).toBeLessThan(envelope.maxLateralSpeed);
  expect(a.rateDegPerS).toBeLessThan(envelope.maxRateDegPerS);
  expect(f.events.filter((e) => e.type === 'collision' || e.type === 'partDestroyed')).toEqual([]);
}

const report = (name: string, f: Flight): void => {
  console.log(`DOCKING PILOT CASE ${name}: ${f.line}`);
  expect(f.pilot.report.propellantUsed, 'the RCS propellant spent').toBeLessThan(FUEL_SHARE);
};

describe('the docking pilot flies what the envelope allows (finding [6], B16)', () => {
  it('a lateral offset of 0.3 m and of 1 m at the stand-off: flown out in the target port\'s frame, docked inside the envelope', async () => {
    for (const x of [0.3, 1]) {
      const f = await fly({ target: 'station', hand: sidestep(x) });
      report(`lateral ${x} m`, f);
      dockedInside(f);
      expect(f.pilot.report.approaches).toBe(1);
    }
  }, 600_000);

  it('a roll of 30 and of 90 degrees (30 degrees to fly to the nearest step, each way): docked inside the envelope', async () => {
    for (const [roll, file] of [
      [30, -30],
      [90, 30],
    ] as const) {
      const f = await fly({ target: 'station', rollDeg: file });
      report(`roll ${roll} deg`, f);
      dockedInside(f);
      expect(Math.abs(f.rollAtDeparture!)).toBeCloseTo(30, 0);
    }
  }, 600_000);

  it('both together - 1 m off the axis and a roll of 90 degrees - at the station, at the light buoy and at the side port of the fleet\'s Atoll: docked inside the envelope', async () => {
    for (const target of ['station', 'buoy', 'side'] as const) {
      const f = await fly({ target, rollDeg: 30, hand: sidestep(1) });
      report(`1 m and 90 deg at the ${target}`, f);
      dockedInside(f);
    }
  }, 600_000);

  it('a target that tumbles at 0.3 and at 0.6 deg/s (the envelope\'s rate between the ports is 0.6): followed in its turning frame and docked; at 0.75 deg/s the pilot says it turns faster than the envelope and does not let go', async () => {
    for (const rate of [0.3, 0.6]) {
      const f = await fly({ target: 'station', spin: rate });
      report(`tumbling at ${rate} deg/s`, f);
      expect(f.spun).toBeGreaterThan(rate - 0.01);
      expect(f.spun).toBeLessThanOrEqual(envelope.maxRateDegPerS);
      dockedInside(f);
    }
    const f = await fly({ target: 'station', spin: 0.75 });
    report('tumbling at 0.75 deg/s', f);
    expect(f.pilot.failure).toMatch(/^init: the pair turns at 0\.7\d\d deg\/s, and its target would turn so once undocked: faster than the 0\.600 deg\/s of the ports' capture envelope that this pilot follows; not undocked$/);
    expect(f.pilot.report.undocks).toBe(0);
  }, 600_000);

  it('a deliberate miss (the sideways lever inside 0.37 m): the latches miss, the pilot backs off to the stand-off, approaches again and docks inside the envelope', async () => {
    const f = await fly({ target: 'station', hand: sideMiss(0.37) });
    report('a miss sideways, then a second approach', f);
    expect(f.pilot.report.lost).toEqual(['outside the envelope (lateralSpeed)']);
    expect(f.pilot.report.approaches).toBe(2);
    expect(f.phases).toEqual(['depart', 'align', 'approach', 'retreat', 'align', 'approach', 'capture', 'docked', 'leave']);
    expect(f.pilot.failure).toBeNull();
    expect(f.pilot.report.docks).toBe(1);
  }, 600_000);

  it('a wait at the gate longer than the pilot\'s 60 s: it backs off to the stand-off, approaches again and docks', async () => {
    const f = await fly({ target: 'station', hand: gateHeld });
    report('held at the gate, then a second approach', f);
    expect(f.pilot.report.lost).toHaveLength(1);
    expect(f.pilot.report.lost[0]).toMatch(/^held at the gate for 60 s \(0\.\d{3} m off the axis/);
    expect(f.pilot.report.approaches).toBe(2);
    dockedInside(f);
  }, 600_000);

  it('the review\'s bump (the forward lever held to the face): the miss is told, and the station it set turning faster than the envelope is not approached again - the pilot says so', async () => {
    const f = await fly({ target: 'station', hand: bump });
    report('a bump at the face', f);
    expect(f.pilot.report.lost).toEqual(['outside the envelope (closing)']);
    // (Review 2's finding 6: the failure is flown out - the craft backs off to the stand-off before the pilot lets go.)
    expect(f.pilot.failure).toMatch(/^safe: the target turns at \d\.\d{3} deg\/s, faster than the 0\.600 deg\/s of the ports' capture envelope that this pilot follows: no approach .*; GIVEN UP: the closing rate nulled, backed off to /);
  }, 600_000);

  it('THE DOCKED PAIR\'S ATTITUDE: at the side port of a station whose owner left its SAS off, the pilot keeps its SAS on through the capture and the assembly (the station its base, so the station\'s SAS state) is held from the hard dock', async () => {
    const f = await fly({ target: 'side', stay: null, watch: 60, stationSasOff: true });
    report('the side port, the station\'s SAS off, the assembly watched for 60 s', f);
    dockedInside(f);
    expect(f.watchedSas).toBe('1 vessel(s), its SAS stability');
    // From the tenth second on, the assembly turns at under a tenth of a degree a second (the SAS's own dead band).
    expect(Math.max(...f.watched.slice(10))).toBeLessThan(0.1);
  }, 600_000);
});
