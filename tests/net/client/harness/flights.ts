/**
 * THE SOLO FLIGHTS OF THE FIRST ACCEPTANCE ROW (brief `netcode-client`: "Solo ascent to orbit, entry and a lunar
 * touchdown at 150 ms: no correction above tolerance outside the first second after a stall; correction count
 * and size per latency reported; at 300 ms with stalls the flight still completes").
 *
 * One flight is one `NetSession` bot behind the injector with THE SCRIPTED MISSION PILOT of src/pilot at its
 * levers, called at every control tick of the session exactly as the app's loop calls a pilot
 * (`advance(realDt, onControlTick)`: `pilot.update(session.peek(), session.commands, dt)`), against the
 * in-process server:
 *
 *   ascent     the stack of `lunar-direct` from its pad to the parking orbit (the pilot's phase after SECO);
 *   entry      the capsule of `qa-entry` from the entry interface through the canopies to the water;
 *   touchdown  the lander of `qa-powered-descent` from the braking burn to the lunar ground.
 *
 * A network session flies no scenario (the lobby has none): the pilot is made for the scenario WITHOUT its
 * milestone rules and judges its own phases (`PilotCore.reached`), and the session is given what an app
 * gives it of the flight (`NetSession.setFlight`: the scenario's named places).
 */
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import { createMissionPilot, type MissionPilotOptions } from '@/pilot';
import { buildSurfaceTargets } from '@/sim/nav';
import type { KindCounts } from './compare';
import { makeShardRig, type ShardRig } from './shard';
import type { InProcessServer } from './server';
import { profileOf, World, type ProfileName } from './world';

/**
 * THE SERVER A FLIGHT IS FLOWN AGAINST (builder 16, the lead's item 3): `harness` the client's in-process server (every line
 * of this package), `rig` THE PRODUCT'S SHARD BEHIND THE PRODUCT'S GATEWAY (./shard.ts).
 */
export type FlightServer = 'harness' | 'rig';

export const FLIGHTS = ['ascent', 'entry', 'touchdown'] as const;
export type FlightKind = (typeof FLIGHTS)[number];

const PLAN: Record<FlightKind, { scenario: string; seconds: number; arrived: (phase: string, events: ReadonlySet<SimEvent['type']>) => boolean }> = {
  // (The pad's range holds the clock at 1x: the pilot waits for its plane crossing, ten minutes, before it ignites.)
  ascent: { scenario: 'lunar-direct', seconds: 1500, arrived: (phase) => phase === 'parkingCoast' },
  // (On the suites' flat ground the sea is ground: the capsule's arrival is the server's `touchdown`, or `splash` on real terrain.)
  entry: { scenario: 'qa-entry', seconds: 1500, arrived: (phase, events) => (phase === 'splashdown' || phase === 'done') && (events.has('splash') || events.has('touchdown')) },
  touchdown: { scenario: 'qa-powered-descent', seconds: 1200, arrived: (phase, events) => phase === 'surface' && events.has('touchdown') },
};

export interface FlightResult {
  flight: FlightKind;
  profile: ProfileName;
  /** The pilot reached the end of the flight (its phase and the server's event), and how. */
  completed: boolean;
  failure: string | null;
  phase: string;
  phases: readonly string[];
  simSeconds: number;
  /** Corrections of what was drawn: all of them, those beyond the comparison tolerance in position, the largest, m. */
  corrections: number;
  beyondTolerance: number;
  largest: number;
  /**
   * Corrections beyond tolerance that came more than a second after the last stall ended (with no stall in the profile: all
   * of them), and the largest of those, m: in the second after the craft went onto or came off the rails, and at any other time.
   */
  atTimeChange: number;
  largestAtTimeChange: number;
  outsideStalls: number;
  largestOutsideStalls: number;
  resynced: number;
  stalls: number;
  retimed: number;
  inputsLost: number;
  /**
   * THE COMPARISON (`Bot.hashes`; the law of ./compare.ts since builder 19, ruling 4 of request netcode-client-17): every
   * settled tick the server hashed (the queued ones included: before builder 19 `hashesCompared` left them out), those at
   * which something differs that no kind names (held at zero by the flight test), the ticks at which each kind named a
   * difference (`hashesKinds`), settled ticks not judged for want of the server's bytes, and ticks the flight ended on before
   * an outcome stamped at or before them reached the session. (Reports of before builder 19 have `hashesAtOperation`,
   * `hashesResting`, `hashesAtEnter`, `hashesInContact`: kinds that explained a tick, not a difference.)
   */
  hashesCompared: number;
  hashesDifferent: number;
  hashesEqual?: number;
  hashesKinds?: KindCounts;
  hashesUnjudged?: number;
  hashesUnsettled?: number;
  /** The first ticks that differ unexplained, with what differs. */
  hashesFirst?: readonly string[];
  drawnOwn: number;
  reversals: number;
  reversalKeys: readonly string[];
  enters: number;
  resyncsAsked: number;
  resyncReasons: readonly string[];
  reappeared: number;
  rejoined: number;
  timeRequests: number;
  /** Where the flight ended, from the session's read-outs. */
  altitude: number;
  periapsisAltitude: number;
  speedSurface: number;
  wallMs: number;
}

export async function fly(defs: DefLibrary, flight: FlightKind, profile: ProfileName, seed = 3, options: MissionPilotOptions = {}, server: FlightServer = 'harness', ended?: (world: World<InProcessServer | ShardRig>) => void): Promise<FlightResult> {
  const started = Date.now();
  const plan = PLAN[flight];
  const base = defs.scenarios[plan.scenario]!;
  const scenario: ScenarioDef = { ...base, id: `net-${flight}`, milestones: [] };
  const lib: DefLibrary = { ...defs, scenarios: { ...defs.scenarios, [scenario.id]: scenario } };
  let world: World<InProcessServer | ShardRig>;
  if (server === 'rig') {
    const rig = await World.on({ scenario: scenario.id, defs: lib }, makeShardRig);
    await rig.server.start();
    world = rig;
  } else world = await World.create({ scenario: scenario.id, defs: lib });
  // (A craft on its pad is entered for its seat, as a spawn's is; one in flight as the directory paces it.)
  const craft = await world.server.addScenarioCraft(scenario.id, 'ann', { seated: scenario.start.kind === 'pad' });
  const bot = world.addBot('ann', profileOf(profile, seed), 5, true);
  await world.seat(bot, craft.vesselId);
  bot.session.setFlight({ surfaceTargets: buildSurfaceTargets(lib, scenario), liftoffUt: scenario.start.kind === 'pad' ? null : scenario.startUt });
  const pilot = createMissionPilot(lib, scenario, { physicsWarp: false, ...options });
  const phases: string[] = [];
  const shown = new Set<SimEvent['type']>();
  let prevUt = bot.session.peek().simUt;
  let arrived = false;
  bot.pilot = (s, commands) => {
    if (arrived || pilot.failure !== null) return null;
    const controls = pilot.update(s, commands, s.simUt - prevUt);
    prevUt = s.simUt;
    if (phases[phases.length - 1] !== pilot.phase) phases.push(pilot.phase);
    return controls;
  };
  const timeChanges: number[] = [];
  let onRails = false;
  bot.onFrame = (snapshot) => {
    if (snapshot.time.rate > world.rules.time.physicsWarpMax !== onRails) {
      onRails = !onRails;
      timeChanges.push(world.scheduler.now());
    }
    for (const e of snapshot.events) shown.add(e.type);
    if (!arrived && plan.arrived(pilot.phase, shown)) arrived = true;
  };
  const t0 = bot.session.peek().simUt;
  // (A link that reconnects is no end of a flight: the pilot flies on when the session is back.)
  await world.run(plan.seconds, () => arrived || pilot.failure !== null);
  // The link drains: what was predicted last is confirmed, or it is a reversal.
  bot.pilot = () => null;
  await world.run(5);
  world.finish();
  const stats = bot.stats;
  const end = bot.session.peek();
  // The stalls of the link, both ways: a correction is "after a stall" for a second from the arrival of a unit a stall held.
  const stallEnds: number[] = [];
  for (const link of bot.link) for (const u of link.log) if (u.stalled) stallEnds.push(u.arriveMs);
  stallEnds.sort((a, b) => a - b);
  let beyond = 0;
  let outside = 0;
  let largestOutside = 0;
  let atChange = 0;
  let largestAtChange = 0;
  for (const c of bot.session.correctionLog) {
    // (A craft on its legs may be put right by what the rules allow there: that it came to rest is told, and never guessed.)
    if (c.size <= c.allowed) continue;
    beyond++;
    const near = stallEnds.some((t) => c.atMs >= t - 20 && c.atMs <= t + 1000);
    if (near) continue;
    if (timeChanges.some((t) => c.atMs >= t - 20 && c.atMs <= t + 1000)) {
      atChange++;
      largestAtChange = Math.max(largestAtChange, c.size);
      continue;
    }
    outside++;
    largestOutside = Math.max(largestOutside, c.size);
  }
  const result: FlightResult = {
    flight,
    profile,
    completed: arrived && pilot.failure === null,
    failure: pilot.failure ?? (arrived ? null : `not arrived after ${plan.seconds} s: phase ${pilot.phase}, link ${bot.session.stores.link.get().state}`),
    phase: pilot.phase,
    phases,
    simSeconds: end.simUt - t0,
    corrections: stats.corrections.count,
    beyondTolerance: beyond,
    largest: stats.corrections.maxSize,
    atTimeChange: atChange,
    largestAtTimeChange: largestAtChange,
    outsideStalls: outside,
    largestOutsideStalls: largestOutside,
    resynced: stats.corrections.resynced,
    stalls: stallEnds.length,
    retimed: stats.retimed,
    inputsLost: stats.inputsLost,
    hashesCompared: bot.hashes.compared,
    hashesDifferent: bot.hashes.different,
    hashesEqual: bot.hashes.equal,
    hashesKinds: { ...bot.hashes.kinds },
    hashesUnjudged: bot.hashes.unjudged,
    hashesUnsettled: bot.hashes.unsettled,
    hashesFirst: [...bot.hashes.first],
    drawnOwn: Math.max(bot.drawn.ownCoasting, bot.drawn.ownThrusting),
    reversals: stats.reversals,
    reversalKeys: stats.reversalKeys,
    enters: stats.enters,
    resyncsAsked: stats.resyncsAsked,
    resyncReasons: stats.resyncReasons,
    reappeared: bot.reappeared,
    rejoined: bot.rejoined,
    timeRequests: world.server.timeRequests,
    altitude: end.readouts.altitudeAsl,
    periapsisAltitude: end.readouts.periapsisAltitude,
    speedSurface: end.readouts.speedSurface,
    wallMs: Date.now() - started,
  };
  bot.session.dispose();
  ended?.(world);
  return result;
}

export function lineOf(r: FlightResult): string {
  return `${r.flight} at ${r.profile}: ${r.completed ? 'COMPLETED' : `NOT COMPLETED (${r.failure})`} in ${r.simSeconds.toFixed(0)} s of flight (phases ${r.phases.join(' > ')}); ${r.corrections} corrections, ${r.beyondTolerance} beyond tolerance, largest ${(r.largest * 1000).toFixed(2)} mm; ${r.atTimeChange} of them at a change of time (largest ${(r.largestAtTimeChange * 1000).toFixed(2)} mm), ${r.outsideStalls} else more than a second after a stall (largest ${(r.largestOutsideStalls * 1000).toFixed(2)} mm; ${r.stalls} units stalled); ${r.resynced} above 5 m; ${r.retimed} re-timed, ${r.inputsLost} levers lost; hashes: of ${r.hashesCompared} settled ticks (equal ${r.hashesEqual ?? '?'}) ${r.hashesDifferent} differ unexplained${r.hashesFirst && r.hashesFirst.length > 0 ? ` [${r.hashesFirst.join(' | ')}]` : ''}, kinds ${JSON.stringify(r.hashesKinds ?? null)}, unjudged ${r.hashesUnjudged ?? '?'}, unsettled ${r.hashesUnsettled ?? '?'}; own craft drawn within ${(r.drawnOwn * 1000).toFixed(3)} mm; reversals ${r.reversals} ${JSON.stringify(r.reversalKeys)}; ${r.enters} islandEnter, ${r.resyncsAsked} resyncs ${JSON.stringify(r.resyncReasons)}; ${r.timeRequests} time requests; ended at ${(r.altitude / 1000).toFixed(1)} km, periapsis ${(r.periapsisAltitude / 1000).toFixed(1)} km, ${r.speedSurface.toFixed(1)} m/s over ground; ${(r.wallMs / 1000).toFixed(0)} s of one core (${TICKS_PER_SECOND} ticks a second)`;
}
