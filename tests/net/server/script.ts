/**
 * What the stack suites of this directory share: THE SCRIPT (a flight of the generic ascent pilot on an in-process
 * session of the same vehicle on the same pad at the same tick, recorded as the island's own inputs of the
 * pilot's seat with the levers on the wire's grid, and played back over a socket at those ticks: a wire-level
 * client has no replica, it cannot steer, it replays), and the game process's own account of itself (`/ops.json`).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ControlInputs, Pilot, PlayerCommands } from '@/core/contracts/controls';
import { TICKS_PER_SECOND, type WireControls } from '@/core/contracts/net';
import type { SimSnapshot } from '@/core/contracts/sim';
import { createAscentPilot } from '@/pilot/generic/ascent';
import { runHeadless } from '@/pilot/runner';
import { utOfTick } from '@/sim/clock';
import type { IslandInput } from '@/sim/island';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { PILOT_ACCOUNT } from '@/session/api';
import type { UniverseHost } from '@/universe/host';
import { controlsOfWire } from '@/universe/messages';
import type { Seed, SeedAnswer, ShardMetrics } from '../../../server/link/messages';
import { createRealTerrain, loadLibrary, openSession, repoRoot } from '../../../tools/sim/realWorld';
import { withScenario } from '../../unit/session/fixtures';
import type { WireClient } from './client';
import { endpoints, stackState } from './stack';

export const SCENARIO = 'fleet-azimuth-pathfinder';
/** How far ahead of the pilot's clock an input is sent, ticks (150 ms: the local link has no lag to speak of). */
export const LEAD_TICKS = 18;
const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
export const wireOf = (c: ControlInputs): WireControls => ({ throttle: clamp(Math.round(c.throttle * 255), 0, 255), pitch: clamp(Math.round(c.pitch * 127), -127, 127), yaw: clamp(Math.round(c.yaw * 127), -127, 127), roll: clamp(Math.round(c.roll * 127), -127, 127), tx: clamp(Math.round(c.translate.x * 127), -127, 127), ty: clamp(Math.round(c.translate.y * 127), -127, 127), tz: clamp(Math.round(c.translate.z * 127), -127, 127) });

export type ScriptEntry = { offset: number; input: Extract<IslandInput, { kind: 'controls' | 'reference' | 'command' }> };

export interface Ops {
  state: string;
  instance: string;
  build: string;
  rules: { id: string; version: number } | null;
  defsHash: string;
  lease: { token: string | null };
  connections: number;
  /** (`seq` of an island: its journal's place, `IslandLine.seq`: an island at a tick is one state only at one place.) */
  ready: { restored: boolean; restoreMs: number; outageMs: number; islands: { islandId: string; tick: number; hash: string; seq: number }[]; restoredInexact: string[] } | null;
  /** The recoveries of a database that went away under the live directory (15.4): how many, the last one, the one under way. */
  recovery?: { count: number; last: { why: string; freezeMs: number; attempts: number; token: string; previous: string | null; batchesKeptAtTheLoss: number; batchesWrittenAfter: number; batchesTheDatabaseAlreadyHeld: number; durableSeq: number; frozenLiveTick: number | null; frozenIslands: { id: string; tick: number; hash: string }[] } | null; now: { why: string; attempts: number; forMs: number } | null };
  store: { transactions: number; batches: number; rows: number; bytes: number; journalRows: number; journalBytesRaw: number; journalBytesStored: number; checkpoints: number; checkpointBytesStored: number; durableSeq: number; commitP50: number | null; commitP99: number | null };
  gateway: { bytesOut: number; framesToShard: number; online: number; inputs: Record<string, number> } | null;
  mainThread: { totals: { wallMs: number; activeMs: number; idleMs: number; sections: Record<string, { ms: number; n: number }> } };
  shard: ShardMetrics | null;
  memory: { rssBytes: number; heapUsedBytes: number; arrayBuffersBytes: number };
  cpu: { user: number; system: number };
  islands: { islandId: string; tick: number; hash: string; seq: number; held: boolean; behind: boolean; members: string[]; pilots: { accountId: string; connected: boolean }[] }[] | null;
  universe: {
    liveTick: number;
    upMs: number;
    resting?: boolean;
    heldSites?: string[];
    nextDueUpMs?: number | null;
    vessels?: number;
    passive?: number;
    documents?: { asked: number; sweeps: number; swept: number };
    sweepsInPass?: number;
    seeded?: string[];
    rows?: { id: string; kind: string; status: string; clockId: string | null; islandId: string | null; pad: string | null; anchor: string | null; expiry: { atWallMs: number | null; rule: string; reasonText: string }; crafts: { craftId: string; ownerId: string | null; name: string; command: boolean }[] }[];
    pilots?: { accountId: string; connected: boolean; vesselId: string | null; clockId: string | null }[];
  } | null;
}

/** THE SEEDING STEP over the operator's route (`POST /ops/seed`, behind the operator switch; server/shard/seed.ts) of the stack's game process, or of `server`: the vessels made, in the order asked. */
export async function seed(seeds: Seed[], server?: { url: string; token: string }): Promise<{ vesselId: string; craftIds: string[]; kind: string }[]> {
  const { url, token } = server ?? { url: endpoints().api[0]!, token: stackState().control!.token };
  const res = await fetch(`${url}/ops/seed`, { method: 'POST', headers: { 'x-ops-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ seeds }) });
  if (res.status !== 200) throw new Error(`/ops/seed answered ${res.status}: ${await res.text()}`);
  const answer = (await res.json()) as SeedAnswer;
  return answer.made.map((m, i) => {
    if (!m.ok) throw new Error(`seed ${i} was not made: ${m.error}`);
    return { vesselId: m.vesselId, craftIds: m.craftIds, kind: m.kind };
  });
}

export async function ops(): Promise<Ops> {
  const res = await fetch(`${endpoints().api[0]}/ops.json`, { headers: { 'x-ops-token': stackState().control!.token } });
  if (res.status !== 200) throw new Error(`/ops.json answered ${res.status}`);
  return (await res.json()) as Ops;
}

/** The last line of the game process's log with `event` (the old process is gone when its drain is read). */
export function lastLogged(event: string): Record<string, unknown> {
  const lines = fs.readFileSync(path.join(stackState().dataDir, 'logs', 'game.log'), 'utf8').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.includes(`"event":"${event}"`)) continue;
    return JSON.parse(lines[i]!) as Record<string, unknown>;
  }
  throw new Error(`the game log has no "${event}" line`);
}

export interface Reference {
  script: ScriptEntry[];
  /** Ticks from the start to the script's orbit; null for a script that was recorded for its first `seconds` only. */
  orbitOffset: number | null;
  simSeconds: number;
  periapsis: number;
  apoapsis: number;
  cpuSeconds: number;
}

/**
 * The reference flight from `startTick`: the island's inputs of the pilot's seat, by their offset from the start.
 * `seconds`: only the first so many seconds of the flight are flown (a suite that plays the ascent's first minute
 * need not fly to orbit); absent, the flight must reach orbit.
 */
export async function recordScript(startTick: number, seconds?: number): Promise<Reference> {
  const t0 = performance.now();
  // A SCRIPT OF THE ASCENT'S FIRST SECONDS IS KEPT (out/scratch, not tracked) and played from any start: its entries
  // are offsets from lift-off, and what plays it compares nothing with the reference flight. The reference is
  // flown on the WORKING TREE's src/session and src/universe, which another builder may have half edited at this
  // minute (run of 2026-12-03 07:08Z: `w.heldFor is not a function`); the server processes are HEAD's either way.
  // `SCRIPT_CACHE=0` records anew.
  // (`SP_SCRATCH_DIR`: a run through the at-head tool reads the repository's kept script, not an empty export's.)
  const kept = path.join(process.env.SP_SCRATCH_DIR ?? path.join(repoRoot, 'out', 'scratch', 'server-persistence'), 'script-cache.json');
  if (seconds !== undefined && process.env.SCRIPT_CACHE !== '0' && fs.existsSync(kept)) {
    const c = JSON.parse(fs.readFileSync(kept, 'utf8')) as { seconds: number; script: ScriptEntry[]; periapsis: number; apoapsis: number };
    if (c.seconds >= seconds) return { script: c.script.filter((e) => e.offset <= seconds * TICKS_PER_SECOND), orbitOffset: null, simSeconds: seconds, periapsis: c.periapsis, apoapsis: c.apoapsis, cpuSeconds: 0 };
  }
  const defs = await loadLibrary();
  const base = defs.scenarios[SCENARIO]!;
  const lib = withScenario(defs, { ...base, id: 'slice', startUt: utOfTick(startTick), milestones: [] });
  const sim = openSession(lib, 'slice', { terrain: await createRealTerrain(defs) });
  await sim.ready;
  const script: ScriptEntry[] = [];
  (sim as unknown as { universeHost: UniverseHost }).universeHost.taps.push({
    journal: (_islandId, row) => {
      if (row.kind !== 'input') return;
      const input = row.input as IslandInput;
      if (input.accountId !== PILOT_ACCOUNT || (input.kind !== 'controls' && input.kind !== 'reference' && input.kind !== 'command')) return;
      script.push({ offset: input.tick - startTick, input: structuredClone(input) });
    },
  });
  const inner = createAscentPilot(analyzeVehicle(defs, defs.vehicles[base.vehicle]!), {});
  // The levers on the wire's grid: the reference flies what the server will be sent, to the bit.
  const pilot: Pilot = {
    update: (snapshot: SimSnapshot, commands: PlayerCommands, dt: number): ControlInputs => controlsOfWire(wireOf(inner.update(snapshot, commands, dt))),
    get done() {
      return inner.done;
    },
    get failure() {
      return inner.failure;
    },
  } as Pilot;
  const result = await runHeadless(sim, pilot, { maxSimTime: seconds ?? 2400 });
  const readouts = result.last.readouts;
  if (seconds !== undefined) {
    if (result.reason !== 'simTimeLimit') throw new Error(`the reference flight ended in its first ${seconds} s: ${result.reason} ${result.failure ?? ''}`);
    fs.mkdirSync(path.dirname(kept), { recursive: true });
    fs.writeFileSync(kept, JSON.stringify({ seconds, startTick, script, periapsis: readouts.periapsisAltitude, apoapsis: readouts.apoapsisAltitude }));
    return { script, orbitOffset: null, simSeconds: result.simTime, periapsis: readouts.periapsisAltitude, apoapsis: readouts.apoapsisAltitude, cpuSeconds: (performance.now() - t0) / 1000 };
  }
  if (result.reason !== 'done' || inner.orbitUt === null) throw new Error(`the reference flight did not reach orbit: ${result.reason} ${result.failure ?? ''}`);
  return { script, orbitOffset: Math.round((inner.orbitUt - utOfTick(startTick)) * TICKS_PER_SECOND), simSeconds: result.simTime, periapsis: readouts.periapsisAltitude, apoapsis: readouts.apoapsisAltitude, cpuSeconds: (performance.now() - t0) / 1000 };
}

/** One client's play of a script that starts at `startTick` on the client's own clock: every entry is sent LEAD_TICKS ahead. */
export class ScriptPlayer {
  next = 0;
  sent = 0;
  /** The input samples among what was sent (the rest are commands: answered, not acknowledged). */
  sentInputs = 0;
  lastControls: ScriptEntry | null = null;

  constructor(
    readonly client: WireClient,
    readonly script: readonly ScriptEntry[],
    public startTick: number,
  ) {}

  send(e: ScriptEntry, tick: number): void {
    const i = e.input;
    if (i.kind === 'controls') {
      this.client.input(wireOf(i.controls), tick, i.sasHold);
      this.sentInputs++;
    } else if (i.kind === 'reference') this.client.command(tick, { kind: 'velocityReference', reference: i.reference });
    else this.client.command(tick, i.command);
    this.sent++;
  }

  /** Send what is due up to `untilOffset`; true when everything up to it has been sent. */
  play(untilOffset: number): boolean {
    const now = this.client.online ? this.client.tickNow() : null;
    if (now === null) return false;
    while (this.next < this.script.length && this.script[this.next]!.offset <= untilOffset && this.startTick + this.script[this.next]!.offset <= now + LEAD_TICKS) {
      const e = this.script[this.next++]!;
      if (e.input.kind === 'controls') this.lastControls = e;
      this.send(e, this.startTick + e.offset);
    }
    return this.next >= this.script.length || this.script[this.next]!.offset > untilOffset;
  }

  /** Played to `offset` and the clock is there. */
  at(offset: number): boolean {
    return this.play(offset) && this.client.tickNow()! >= this.startTick + offset;
  }
}

/** The main thread between two readings of `/ops.json`: its utilisation and the milliseconds per second of each timed section. */
export function mainThreadBetween(a: Ops, b: Ops): { seconds: number; utilisation: number; msPerS: Record<string, number> } {
  const x = a.mainThread.totals;
  const y = b.mainThread.totals;
  const seconds = (y.wallMs - x.wallMs) / 1000;
  const msPerS: Record<string, number> = {};
  for (const [name, s] of Object.entries(y.sections)) msPerS[name] = Math.round(((s.ms - (x.sections[name]?.ms ?? 0)) / seconds) * 1000) / 1000;
  return { seconds, utilisation: (y.activeMs - x.activeMs) / (y.activeMs - x.activeMs + y.idleMs - x.idleMs), msPerS };
}
