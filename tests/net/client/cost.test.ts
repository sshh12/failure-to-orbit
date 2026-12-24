/**
 * THE SESSION'S COST ON THE APP'S THREAD (brief `netcode-client`, acceptance: "Session cost on the main thread:
 * p99 at most 1.5 ms per frame with two vessels; a 150 ms replay of ten vessels at most 2 ms (measured through
 * the gate)").
 *
 *   NET=1 COST_REPORT=out/scratch/netcode-client/cost.jsonl node tools/dev/heavy.mjs --class=cpu -- npx vitest run tests/net/client/cost.test.ts
 *
 * THE METHOD. Real time (`performance.now`) around the calls an app makes on its thread, in Node, one process,
 * through the CPU gate (three slots: other builders' jobs run beside it, and PACKAGE_RULES 16 holds: a number
 * taken under load is provisional). The first frames of each measurement warm the code and are left out
 * (stated). Each line states its median, its 99th percentile and its largest value.
 *
 * (1) THE FRAME WITH TWO VESSELS: two pilots in one island behind 150 ms each, both integrated (Ann's main
 * engine open, Bob's thrusters pushing another way every half second, so that Ann's replica is corrected by
 * what she hears of him: a restore and a replay several times a second). What is timed is Ann's
 * `session.advance(dt, pilot)` and `session.snapshot()` of every frame for 40 s: the session's whole frame.
 * (2) A 150 ms REPLAY OF TEN VESSELS: a `PredictingReplica` alone, 18 ticks ahead of an island of ten
 * integrated craft; another helm's lever arrives for the tick 18 ticks back, and the `advance` that restores
 * that tick and replays the 18 is timed, 300 times.
 *
 * THE BOUNDS ARE ASSERTED ONLY UNDER `COST_ASSERT=1` (a wall-clock line is no line of a correctness suite on a
 * machine other jobs share); the structure (two vessels in one island, replays of 18 ticks of ten integrated
 * vessels) is always asserted, and the numbers are always printed.
 */
import { said } from '../../support/said';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ControlInputs } from '@/core/contracts/controls';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { codecCopier, PredictingReplica, RING_STRIDE, stateCopier, type IslandCopier } from '@/client/net/replica';
import type { IslandDeps, IslandInput } from '@/sim/island';
import { controlProfiles } from '@/sim/control/stations';
import { stationsOf } from './harness/stations';
import { controls, islandAt, orbiter, PILOT, setup } from '../../unit/sim-island/helpers';
import { stateBodyOf } from './harness/reversalRuns';
import { library, profileOf, World } from './harness/world';

const ASSERT = process.env.COST_ASSERT === '1';
/**
 * The ring a session runs on (the island's state copy, a state at every tick), the sparse one beside it
 * (`ReplicaOptions.ringStride`: an option), and THE CODEC'S COPIER beside both: the proof's copier, what the
 * two rows were measured on before the island had a state copy (contact-docking's 241731b6).
 */
const RINGS: [string, number, 'state' | 'codec'][] = [
  ['THE STATE COPY, a state of the ring at every tick (what a session runs on)', 1, 'state'],
  ['the state copy, one state in four ticks (an option, measured and not adopted)', RING_STRIDE, 'state'],
  ["the codec's copy, a state of the ring at every tick (the proof's copier)", 1, 'codec'],
];
const copierOf = (kind: 'state' | 'codec', deps: IslandDeps): IslandCopier => (kind === 'state' ? stateCopier(deps) : codecCopier(deps));
const REPORT = process.env.COST_REPORT ?? '';

interface Line {
  n: number;
  p50: number;
  p99: number;
  max: number;
}

function lineOf(values: readonly number[]): Line {
  const s = [...values].sort((a, b) => a - b);
  const at = (q: number): number => s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? 0;
  return { n: s.length, p50: at(0.5), p99: at(0.99), max: s[s.length - 1] ?? 0 };
}

const text = (l: Line): string => `median ${l.p50.toFixed(3)} ms, p99 ${l.p99.toFixed(3)} ms, the largest ${l.max.toFixed(3)} ms (${l.n} of them)`;

/**
 * THE SPLIT (builder 6; the lead's order: "state both rows again with the split the client's / the island's
 * copy"). The ring's copier, timed: every copy and every restore of the island (`IslandCopier`: today the
 * codec's, the island's own state copy when src/sim offers it) is THE ISLAND'S COPY; what is left of a frame
 * or of a replay is THE CLIENT'S OWN (the steps of the island in predict mode, the log, the pose tables, the
 * session's view). How many copies a frame makes is the client's choice (the ring's stride), what one costs is
 * the island's.
 */
function timedCopier(inner: IslandCopier): IslandCopier & { ms: number; copies: number; restores: number } {
  const t = {
    kind: inner.kind,
    ms: 0,
    copies: 0,
    restores: 0,
    copy: (island: Parameters<IslandCopier['copy']>[0]) => {
      const t0 = performance.now();
      const c = inner.copy(island);
      t.ms += performance.now() - t0;
      t.copies++;
      return c;
    },
    ofBytes: (bytes: Uint8Array) => inner.ofBytes(bytes),
    restore: (copy: unknown, held: Parameters<IslandCopier['restore']>[1]) => {
      const t0 = performance.now();
      const island = inner.restore(copy, held);
      t.ms += performance.now() - t0;
      t.restores++;
      return island;
    },
    bytes: (copy: unknown) => inner.bytes(copy),
    // (The island `checkSlow` reads, twice a second: the copier's time too.)
    island: (copy: unknown) => {
      const t0 = performance.now();
      const island = inner.island(copy);
      t.ms += performance.now() - t0;
      return island;
    },
    release: (copy: unknown) => inner.release?.(copy),
  };
  return t;
}

function report(row: Record<string, unknown>): void {
  if (!REPORT) return;
  fs.mkdirSync(path.dirname(REPORT), { recursive: true });
  fs.appendFileSync(REPORT, `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`);
}

function twoOnOrbit(defs: DefLibrary): DefLibrary {
  const base = defs.scenarios['qa-powered-descent']!;
  const bodyId = stateBodyOf(defs.scenarios['qa-entry']!);
  const body = defs.bodies[bodyId]!;
  const r = body.radius + 400_000;
  const speed = Math.sqrt(body.mu / r);
  const at = (id: string, along: number): ScenarioDef => ({ ...base, id, milestones: [], start: { kind: 'state', bodyId, r: [r * Math.cos(along / r), r * Math.sin(along / r), 0], v: [-speed * Math.sin(along / r), speed * Math.cos(along / r), 0], attitude: 'prograde' } });
  // (Bob 80 m BEHIND Ann on the orbit: her engine takes her away from him. Ahead of her, as this scene had him
  // until vessel contact was real, she flies into him inside the 40 s and the island holds 14 pieces.)
  return { ...defs, scenarios: { ...defs.scenarios, 'cost-a': at('cost-a', 0), 'cost-b': at('cost-b', -80) } };
}

describe("the session's cost on the app's thread", () => {
  it.each(RINGS)('THE FRAME WITH TWO VESSELS, %s: `advance` and `snapshot` of a session that predicts two integrated craft behind 150 ms and is corrected several times a second', async (ring, stride, kind) => {
    const world = await World.create({ scenario: 'cost-a', defs: twoOnOrbit(await library()) });
    let annCopier: ReturnType<typeof timedCopier> | null = null;
    world.botOptions = (accountId) => ({ ringStride: stride, ...(accountId === 'ann' ? { copier: (deps: IslandDeps) => (annCopier = timedCopier(copierOf(kind, deps))) } : { copier: (deps: IslandDeps) => copierOf(kind, deps) }) });
    const a = await world.server.addScenarioCraft('cost-a', 'ann', { name: 'Alpha', seated: false });
    const b = await world.server.addScenarioCraft('cost-b', 'bob', { name: 'Beta', seated: false });
    const ann = world.addBot('ann', profileOf('rtt150', 3));
    const bob = world.addBot('bob', profileOf('rtt150', 4));
    await world.seat(ann, a.vesselId);
    await world.seat(bob, b.vesselId);
    const levers = (throttle: number, x = 0): ControlInputs => ({ pitch: 0, yaw: 0, roll: 0, translate: { x, y: 0, z: 0 }, throttle });
    let thrusters = false;
    ann.pilot = () => levers(0.3);
    bob.pilot = (_s, commands) => {
      if (!thrusters) thrusters = commands.setRcsEnabled(true).ok;
      return levers(0, Math.floor(world.scheduler.now() / 500) % 2 === 0 ? 0.6 : -0.6);
    };
    // The warm-up: five seconds that are not timed.
    await world.run(5);
    ann.cost = { advance: [], snapshot: [] };
    const before = ann.stats;
    const rollbacks0 = before.rollbacks;
    const replay0 = before.replayTicks;
    // (The ring's share of every frame: the copier's time between two frames.)
    const timed = annCopier as ReturnType<typeof timedCopier> | null;
    expect(timed).not.toBeNull();
    const ringOf: number[] = [];
    let ringAt = timed!.ms;
    const copies0 = timed!.copies;
    const restores0 = timed!.restores;
    ann.onFrame = () => {
      ringOf.push(timed!.ms - ringAt);
      ringAt = timed!.ms;
    };
    await world.run(40);
    const cost = ann.cost;
    ann.cost = null;
    ann.onFrame = null;
    world.finish();
    const island = ann.session.replica.island!;
    const stats = ann.stats;
    const whole = cost.advance.map((x, i) => x + cost.snapshot[i]!);
    const own = whole.map((x, i) => Math.max(0, x - (ringOf[i] ?? 0)));
    const l = { frame: lineOf(whole), advance: lineOf(cost.advance), snapshot: lineOf(cost.snapshot), ring: lineOf(ringOf), own: lineOf(own) };
    const line =
      `${ring}: two vessels in one island (${island.members.length} members, ${island.members.filter((m) => m.mode === 'integrated').length} integrated), 150 ms, 40 s: THE FRAME ${text(l.frame)}; of it \`advance\` ${text(l.advance)}, \`snapshot\` ${text(l.snapshot)}; ` +
      `THE SPLIT: the island's copy (${timed!.copies - copies0} copies and ${timed!.restores - restores0} restores of the ring, the ${timed!.kind} copier) ${text(l.ring)}; the client's own (the frame without them) ${text(l.own)}; ` +
      `${stats.rollbacks - rollbacks0} restores replayed ${stats.replayTicks - replay0} ticks (${((stats.rollbacks - rollbacks0) / 40).toFixed(1)} a second, the deepest ${stats.deepestRollback} ticks); ${stats.corrections.count} corrections, the largest ${(stats.corrections.maxSize * 1000).toFixed(2)} mm`;
    console.log(line);
    report({ what: 'frame-two-vessels', stride, copier: kind, ...l, copies: timed!.copies - copies0, restores: timed!.restores - restores0, rollbacks: stats.rollbacks - rollbacks0, replayTicks: stats.replayTicks - replay0 });
    expect(island.members.length, line).toBe(2);
    expect(island.members.every((m) => m.mode === 'integrated'), line).toBe(true);
    expect(stats.rollbacks - rollbacks0, line).toBeGreaterThan(40);
    expect(l.frame.n, line).toBeGreaterThan(2000);
    if (ASSERT && stride === 1 && kind === 'state') expect(l.frame.p99, line).toBeLessThanOrEqual(1.5);
    ann.session.dispose();
    bob.session.dispose();
  }, 600_000);

  it.each(RINGS)('A 150 ms REPLAY OF TEN VESSELS, %s: the `advance` of a replica that restores the tick 18 ticks back and replays them, ten integrated craft in its island', async (ring, stride, kind) => {
    const s = setup(await library());
    const bodyId = stateBodyOf(s.defs.scenarios['qa-entry']!);
    const body = s.system.body(bodyId);
    const radius = body.radius + 400_000;
    const LEAD = 18;
    const server = islandAt(s, bodyId);
    const pilotOf = (i: number): string => (i === 0 ? PILOT : `pilot-${i}`);
    for (let i = 0; i < 10; i++) server.add(orbiter(s.defs, `craft-${i}`, 6, body.mu, radius, { x: 0, y: 60 * i, z: 0 }), { pilot: pilotOf(i), attended: true });
    server.refreshMargins();
    let seq = 0;
    const give = (i: number, x: number): void => {
      server.applyInput(said({ kind: 'controls', vesselId: `craft-${i}`, controls: controls({ translate: { x, y: 0, z: 0 } }), sasHold: null, tick: server.tick, accountId: pilotOf(i), seq: ++seq }) as IslandInput);
    };
    // Every craft's thrusters push: all ten are integrated.
    for (let i = 0; i < 10; i++) {
      server.applyInput(said({ kind: 'command', vesselId: `craft-${i}`, command: { kind: 'rcs', on: true }, tick: server.tick, accountId: pilotOf(i), seq: ++seq }) as IslandInput);
      give(i, 0.3);
    }
    // (The copier is made of the replica's own deps: its islands' terrain asks go through the replica's slot guard.)
    let made: ReturnType<typeof timedCopier> | null = null;
    // (On the server's schedule, as a session's replica is: the server's runs are handed over as they are made.)
    const replica = new PredictingReplica(s.deps, PILOT, { ringTicks: 120, tailTicks: 720, ringStride: stride, copier: (deps: IslandDeps) => (made = timedCopier(copierOf(kind, deps))), followSchedule: true });
    const timed = made as unknown as ReturnType<typeof timedCopier>;
    replica.enter({ island: 1, islandId: 'i-1', epoch: 1, tick: server.tick }, server.encode());
    server.recordOps = true;
    let ms = 0;
    let recordSeq = 0;
    /** The ring's share of the last frame (its copies and restores), ms. */
    let ringOfLast = 0;
    const frame = (): number => {
      const stepped = server.step().stepped;
      if (stepped) replica.op({ type: 'islandOp', island: 1, epoch: 1, tick: stepped.first + stepped.count, seq: ++recordSeq, vesselId: '', body: { op: 'stepped', first: stepped.first, count: stepped.count }, checksum: null });
      ms += 1000 / 120;
      const r0 = timed.ms;
      const t0 = performance.now();
      replica.advance(server.tick + LEAD, ms);
      const took = performance.now() - t0;
      ringOfLast = timed.ms - r0;
      return took;
    };
    // The warm-up: two seconds, with ten replays that are not timed.
    const sign = new Array<number>(10).fill(1);
    let levers = 0;
    const lever = (): void => {
      // Another pilot moves a lever NOW at the server; the replica hears of it 18 ticks of its own later (it stands
      // 18 ahead: the state is of the tick 18 back), restores that tick and replays to where it stood.
      const i = 1 + (levers++ % 9);
      sign[i] = -sign[i]!;
      give(i, 0.5 * sign[i]!);
      replica.controlState(server.tick, server.member(`craft-${i}`)!.slot, stationsOf(server.member(`craft-${i}`)!.vessel, controlProfiles(s.defs)));
    };
    for (let k = 0; k < 240; k++) {
      if (k % 24 === 12) lever();
      frame();
    }
    const replays: number[] = [];
    const plain: number[] = [];
    const depths: number[] = [];
    const replayRing: number[] = [];
    const replayOwn: number[] = [];
    const plainRing: number[] = [];
    const plainOwn: number[] = [];
    const copies0 = timed.copies;
    for (let k = 0; k < 300 * 24; k++) {
      const due = k % 24 === 12;
      const rollbacks = replica.stats.rollbacks;
      const ticks = replica.stats.replayTicks;
      if (due) lever();
      const took = frame();
      if (replica.stats.rollbacks > rollbacks) {
        replays.push(took);
        replayRing.push(ringOfLast);
        replayOwn.push(Math.max(0, took - ringOfLast));
        depths.push(replica.stats.replayTicks - ticks);
      } else {
        plain.push(took);
        plainRing.push(ringOfLast);
        plainOwn.push(Math.max(0, took - ringOfLast));
      }
    }
    const members = replica.island!.members;
    const l = { replay: lineOf(replays), plain: lineOf(plain), replayRing: lineOf(replayRing), replayOwn: lineOf(replayOwn), plainRing: lineOf(plainRing), plainOwn: lineOf(plainOwn) };
    const line =
      `${ring}: ten vessels in one island (${members.filter((m) => m.mode === 'integrated').length} integrated; ${members.reduce((n, m) => n + m.vessel.parts.length, 0)} parts in all), the replica ${LEAD} ticks ahead: A RESTORE AND A REPLAY OF ${Math.min(...depths)} TO ${Math.max(...depths)} TICKS, with the step to the next tick: ${text(l.replay)}; ` +
      `THE SPLIT of a replay: the island's copy (the ring's copies and its one restore, the ${timed.kind} copier) ${text(l.replayRing)}; the client's own (the replay without them) ${text(l.replayOwn)}; ` +
      `an \`advance\` of one tick without a restore: ${text(l.plain)}, of it the island's copy ${text(l.plainRing)} and the client's own ${text(l.plainOwn)}; ${((timed.copies - copies0) / (300 * 24)).toFixed(2)} copies a tick; ${replica.stats.resyncs} resyncs asked`;
    console.log(line);
    report({ what: 'replay-ten-vessels', stride, copier: kind, ...l, copies: timed.copies - copies0, depthMin: Math.min(...depths), depthMax: Math.max(...depths) });
    expect(members.length, line).toBe(10);
    expect(members.every((m) => m.mode === 'integrated'), line).toBe(true);
    expect(replays.length, line).toBe(300);
    // (A restore goes to the state of the ring before the tick: up to three ticks more than the 18.)
    expect(Math.min(...depths), line).toBeGreaterThanOrEqual(LEAD);
    expect(Math.max(...depths), line).toBeLessThanOrEqual(LEAD + stride - 1);
    expect(replica.needsResync, line).toBeNull();
    if (ASSERT && stride === 1 && kind === 'state') expect(l.replay.p50, line).toBeLessThanOrEqual(2);
    replica.dispose();
  }, 600_000);
});
