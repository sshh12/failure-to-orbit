/**
 * THE CANONICAL CUT (the lead's decision of 2026-12-08 on review 2's finding 5, and its correction of the same day: THE
 * GRID SCALES WITH THE ISLAND'S CLOCK RATE; src/sim/island/schedule.ts `cutStride`, `landingsBetween`, `followSchedule`
 * with `{ cut: 'canonical' }`, `Island.canonicalCut`): IN A SHARED UNIVERSE AN ISLAND ON RAILS LANDS ONLY AT the multiples
 * of the control interval times its rate (its own state), every tick it steps, every tick a record of its log names (an
 * accepted input steps; an operation; an outcome due) and every tick its rate changes (an input: it steps) - and nowhere
 * else; a refused input is no landing as it is no step.
 *
 * THE PROPERTY: an island advanced by the canonical cut in host passes of 1, 5 and 37 ticks OF REAL TIME (at rate r a pass
 * of k real ticks is k x r ticks of the island), and a replica that follows its log by the canonical cut after every pass
 * and after every fifth, are ONE HASH IN THE REPLICATED FORM AT EVERY LANDING - every one of them: the server lands at each,
 * and so does the replica, whatever its call's length. AND across pass lengths the server is ONE island (the same hash at
 * every landing for passes of 1, 5 and 37). AND THE LANDINGS IN A SECOND OF REAL TIME ARE BOUNDED AT ANY WARP: 30 on the
 * grid at a whole rate, besides the steps and the records (counted as the flight goes: a flight that passes the bound is
 * stopped there, so the red of a grid that does not scale is the count, not a clock).
 * The scenes are the reviewer's (`n-schedule` T1, T1b, T1c, T3): a capsule on rails that does not turn and one that turns at
 * 0.03 rad/s with its SAS off; the turning capsule with a piece of debris 2 km off tumbling at 0.22 rad/s (the Armed tier);
 * a still capsule with that piece; a piece added and removed by the host at ticks on rails. They are flown at rates 1, 50,
 * 1,000 and 10,000,000, two seconds of real time at one rate and two at the next (the host's `rate` input mid-flight).
 * Red before (the rule of 0563925c, a landing at every control tick): the reviewer's numbers at rate 1 (T1 spin 0.03, every
 * fifth pass: 20 of 20 control ticks differ; T1b: the piece's attitude 0.0224 against 0.1118 rad); at 50 and above, the count
 * of landings (30 x the rate a second of real time: 1,500 at 50, 30,000 at 1,000, 300 million at 10,000,000).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { Quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import { CONTROL_TICKS } from '@/sim/clock';
import { cutStride, decodeIsland, followSchedule, joinRuns, landingsBetween, type AppliedOp, type Island, type IslandDeps, type IslandInput, type ScheduleLog, type SteppedRun } from '@/sim/island';
import { encodeVessel, hashBytes, type Vessel } from '@/sim/vessel';
import type { Say } from '../../support/said';
import { HOST, input, loadLibrary, orbiter, PILOT, setup, TICK0, type Setup } from '../sim-island/helpers';
import { debrisOf, EARTH_MU, islandOf, LEO, shedPieces, type SharedScene } from './wreckScenes';

let s: Setup;
let pieces: Vessel[];
beforeAll(async () => {
  s = setup(await loadLibrary());
  pieces = shedPieces(s);
});

/** Real ticks a second (the island's ticks a second of real time at rate 1). */
const REAL = 120;
/** The grid's landings a second of real time at a whole rate: the control rate. */
const GRID_PER_REAL_SECOND = REAL / CONTROL_TICKS;

/** The flight went past the bound on its landings: stopped there (the count is the red, not a clock). */
class TooManyLandings extends Error {}

/** A host's pass to `end` by the canonical cut: steps where the island must integrate, rails advances elsewhere; it stops where the island will not land (a target off the cut). */
function hostPass(island: Island, end: number, log: { ops: AppliedOp[]; runs: SteppedRun[] }, onLanding: (i: Island, stepped: boolean) => void): void {
  while (island.tick < end) {
    const before = island.tick;
    const stepping = island.mustIntegrate();
    const r = stepping ? island.step() : island.advanceTo(end);
    for (const op of r.ops) log.ops.push(op);
    if (r.stepped) log.runs.push(r.stepped);
    if (island.tick === before || r.held) return;
    onLanding(island, stepping);
  }
}

/** The island with every landing it makes recorded (its replicated hash at each tick it stands at); after each landing `feed` gives it what it is due (the inputs its server was given at that tick). */
function watched(island: Island, at: Map<number, string>, feed: () => void, landed: () => void): Island {
  const record = (before: number): void => {
    if (island.tick !== before) {
      at.set(island.tick, island.replicatedHash());
      landed();
    }
    feed();
  };
  return new Proxy(island, {
    get(target, key, receiver) {
      if (key === 'step' || key === 'advanceTo') {
        return (...args: unknown[]) => {
          const before = target.tick;
          const r = (target[key] as (...a: unknown[]) => unknown).apply(target, args);
          record(before);
          return r;
        };
      }
      const v = Reflect.get(target, key, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

/** A stretch of the flight: `seconds` of real time at clock rate `rate` (the host's `rate` input at its start when it changes the rate). */
interface Stretch {
  rate: number;
  seconds: number;
}

interface Flown {
  /** The server's replicated hash at every landing. */
  server: Map<number, string>;
  /** The server's members alone (each member's blob in the replicated form), at every landing. */
  members: Map<number, string>;
  replica: Map<number, string>;
  steps: number;
  /** The server's landings (every advance that moved it), and of them the steps' and the rails advances'. */
  landings: number;
  rails: number;
  /** The real time flown, s, and the inputs the host gave (each may be a landing of its own). */
  realSeconds: number;
  inputs: number;
  /** How the first member stands at the end. */
  end: { r: Vec3; v: Vec3; q: Quat; w: Vec3 };
}

/**
 * The server flown by a host in passes of `pass` ticks OF REAL TIME under the canonical cut (`pass` x the rate in force ticks
 * of the island), through `stretches`: THE HOST'S RATE INPUTS are given at the first pass - the first stretch's at once when
 * it is not the island's rate, each later one stamped for the tick its stretch begins (whole seconds of real time after the
 * last: off the grid; a queued input is a landing of its own, and its tick steps) - and the flight ends where the island
 * stands after the host's pass to the last stretch's end (the last landing at or before it). The replica follows its log by
 * the cut after every `every`-th pass and at the end. `inputs`: what else the host gives the server before a pass; the
 * replica is given each AT THE TICK THE SERVER WAS (a replica is given what its server queued when it reaches the tick it
 * was queued at), so that the two queues - in the island's bytes - are one at every tick both stand at. The flight is
 * stopped (`TooManyLandings`) as soon as the server's or the replica's rails landings pass 30 a second of real time flown so
 * far plus the inputs given plus two.
 */
function fly(scene: SharedScene, stretches: readonly Stretch[], pass: number, every: number, inputs: (server: Island) => IslandInput[] = () => []): Flown {
  const deps: IslandDeps = { ...s.deps, rules: scene.rules };
  const server = islandOf(deps, scene);
  server.recordOps = true;
  server.compactOutcomes = true;
  server.canonicalCut = true;
  const replicaAt = new Map<number, string>();
  const decoded = decodeIsland(deps, server.encode(), { mode: 'predict' });
  decoded.canonicalCut = true;
  const pending: { at: number; input: IslandInput }[] = [];
  const feed = (): void => {
    while (pending.length > 0 && pending[0]!.at <= decoded.tick) expect(decoded.applyInput(pending.shift()!.input).accepted).toBe(true);
  };
  let realSoFar = 0;
  let given = 0;
  let replicaLandings = 0;
  const bound = (): number => Math.ceil(realSoFar * GRID_PER_REAL_SECOND) + given + 2;
  const replica = watched(decoded, replicaAt, feed, () => {
    if (++replicaLandings > bound() + steps) throw new TooManyLandings(`the replica landed ${replicaLandings} times in ${realSoFar.toFixed(3)} s of real time`);
  });
  const serverAt = new Map<number, string>();
  const members = new Map<number, string>();
  let landings = 0;
  let steps = 0;
  let rails = 0;
  const atLanding = (i: Island, stepped: boolean): void => {
    landings++;
    if (stepped) steps++;
    else if (++rails > bound()) throw new TooManyLandings(`the server landed ${rails} times on rails in ${realSoFar.toFixed(3)} s of real time`);
    serverAt.set(i.tick, i.replicatedHash());
    members.set(i.tick, i.members.map((m) => `${m.vessel.id}:${hashBytes(i.replicatedMember(m.vessel.id)!)}`).join(' '));
  };
  serverAt.set(server.tick, server.replicatedHash());
  replicaAt.set(replica.tick, replica.replicatedHash());
  const lg: ScheduleLog = { ops: [], runs: [] };
  // The stretches' first ticks, and the host's rate inputs for them.
  const starts: number[] = [];
  let at = server.tick;
  for (const st of stretches) {
    starts.push(at);
    at += Math.round(st.seconds * REAL * st.rate);
  }
  const end = at;
  // (Each with its own sequence number in every flight: a queued input is in the island's bytes, and the flights of one scene
  // are held to be one island.)
  const plan = stretches.flatMap((st, k): IslandInput[] => (k > 0 || st.rate !== server.rate ? [{ ...input(starts[k]!, { kind: 'rate', rate: st.rate }, HOST), seq: k }] : []));
  let passes = 0;
  let due = server.tick;
  for (;;) {
    let k = 0;
    while (k + 1 < stretches.length && starts[k + 1]! <= server.tick) k++;
    const rate = stretches[k]!.rate;
    const stop = k + 1 < stretches.length ? starts[k + 1]! : end;
    const give = [...(passes === 0 ? plan : []), ...inputs(server)];
    for (const i of give) {
      expect(server.applyInput(i).accepted).toBe(true);
      pending.push({ at: server.tick, input: i });
      given++;
    }
    feed();
    const from = Math.max(due, server.tick);
    due = Math.min(stop, from + pass * rate);
    realSoFar += (due - from) / (REAL * rate);
    const got: { ops: AppliedOp[]; runs: SteppedRun[] } = { ops: [], runs: [] };
    hostPass(server, due, got, atLanding);
    lg.ops.push(...got.ops);
    lg.runs = joinRuns([...lg.runs, ...got.runs]);
    passes++;
    // The pass to the end leaves the island at its last landing at or before it: the flight is over there.
    const over = due === end;
    if (passes % every !== 0 && !over) continue;
    feed();
    followSchedule(replica, lg, server.tick, { cut: 'canonical' });
    expect(replica.tick).toBe(server.tick);
    if (over) break;
  }
  // It stands within one stride of the end (the control interval times the last rate: the grid as the lead set it).
  expect(end - server.tick).toBeLessThan(CONTROL_TICKS * Math.max(1, Math.floor(stretches[stretches.length - 1]!.rate)));
  const stood = server.members[0]!.vessel;
  return { server: serverAt, members, replica: replicaAt, steps, landings, rails, realSeconds: realSoFar, inputs: given, end: { r: { ...stood.r }, v: { ...stood.v }, q: { ...stood.q }, w: { ...stood.w } } };
}

const capsule = (spin: number): SharedScene => {
  const v = orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO);
  v.w = { x: spin, y: 0, z: 0 };
  return { members: [{ vessel: v, pilot: PILOT }], rules: DEFAULT_UNIVERSE_RULES, ticks: 10 * 120 };
};
const withPiece = (spin: number): SharedScene => {
  const sc = capsule(spin);
  sc.members.push({ vessel: debrisOf(pieces[0]!, 'wreck-x', { x: 2000, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0.2, y: 0.1, z: 0 }) });
  return sc;
};

/** The two maps are one at every landing of the server; the replica stood at every landing the server did. */
function oneHash(f: Flown, name: string, least: number): void {
  let held = 0;
  for (const [tick, h] of f.server) {
    expect(f.replica.get(tick), `${name}: the replica at the server's landing ${tick}`).toBe(h);
    held++;
  }
  expect(held).toBeGreaterThan(least);
}

const SCENES: [string, () => SharedScene][] = [
  ['T1 a capsule on rails that does not turn', () => capsule(0)],
  ['T1 a capsule turning at 0.03 rad/s, SAS off', () => capsule(0.03)],
  ['T1b the turning capsule and a piece 2 km off tumbling at 0.22 rad/s (the Armed tier)', () => withPiece(0.03)],
  ['T1c a still capsule and the tumbling piece', () => withPiece(0)],
];

describe('THE CANONICAL CUT: the server and its replica are one hash at every landing, whatever their passes', () => {
  for (const [name, scene] of SCENES) {
    it(`${name} (rate 1, 8 s)`, () => {
      let first: Map<number, string> | null = null;
      for (const pass of [1, 5, 37]) {
        for (const every of [1, 5]) {
          const f = fly(scene(), [{ rate: 1, seconds: 8 }], pass, every);
          oneHash(f, `${name}, passes of ${pass}, the replica every ${every}`, 100);
          // The server is one island whatever its passes.
          if (first === null) first = f.server;
          else for (const [tick, h] of f.server) expect(first.get(tick), `${name}: the server at ${tick} with passes of ${pass}`).toBe(h);
        }
      }
    });
  }

  it('T3 a member added and removed by the host at ticks on rails', () => {
    const born = TICK0 - 5 + 3 * 120;
    const gone = TICK0 - 5 + 5 * 120;
    for (const pass of [1, 5, 37]) {
      for (const every of [1, 5]) {
        let sentAdd = false;
        let sentRemove = false;
        const piece = debrisOf(pieces[1]!, 'wreck-n', { x: 60, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0.1, y: 0, z: 0 });
        const f = fly(capsule(0), [{ rate: 1, seconds: 8 }], pass, every, (server) => {
          const out: IslandInput[] = [];
          if (!sentAdd) {
            sentAdd = true;
            out.push(input(born, { kind: 'add', vessel: encodeVessel(piece, { defsHash: 'test' }), bornTick: born, admittedFromHead: null }, HOST));
          }
          if (!sentRemove && server.tick >= born) {
            sentRemove = true;
            out.push(input(gone, { kind: 'remove', vesselId: piece.id, reason: 'removed' }, HOST));
          }
          return out;
        });
        oneHash(f, `T3, passes of ${pass}, the replica every ${every}`, 100);
      }
    }
  });

  it('WHAT A PASSENGER DOES IS NO LANDING: a button of the helm, refused, changes no hash; their own levers, kept at their seat, move nothing; both queued for ticks on rails', () => {
    const passenger = 'pilot-b';
    /** The flight with a passenger who does `word` twenty times, each for a tick on rails; null: they only sit there. */
    const flown = (word: Say | null): { f: Flown; last: number } => {
      const sent = new Set<number>();
      let aboard = false;
      const f = fly(capsule(0.03), [{ rate: 1, seconds: 4 }], 5, 1, (server) => {
        if (!aboard) {
          aboard = true;
          return [input(server.tick, { kind: 'seat', vesselId: 'alpha', aboard: true, craftId: 'alpha' }, passenger)];
        }
        const at = server.tick + 3;
        if (word === null || at % CONTROL_TICKS === 0 || sent.has(at) || sent.size >= 20) return [];
        sent.add(at);
        return [input(at, word, passenger)];
      });
      expect(sent.size).toBe(word === null ? 0 : 20);
      return { f, last: Math.max(...sent) };
    };
    const plain = flown(null).f;
    const refused = flown({ kind: 'command', vesselId: 'alpha', command: { kind: 'sasMode', mode: 'retrograde' } });
    expect(refused.f.steps).toBe(plain.steps);
    expect(refused.f.landings).toBe(plain.landings);
    // Every member to the bit at every landing (the queues differ while the refused inputs wait: they are in the island's
    // bytes until the landing that refuses them); once the last is refused, the whole island is one.
    for (const [tick, m] of plain.members) expect(refused.f.members.get(tick), `landing ${tick}`).toBe(m);
    for (const [tick, h] of plain.server) if (tick >= refused.last + CONTROL_TICKS) expect(refused.f.server.get(tick), `landing ${tick}`).toBe(h);
    oneHash(refused.f, 'a refused button', 100);

    const levers = flown({ kind: 'controls', vesselId: 'alpha', controls: { pitch: 1, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 0 }, sasHold: null }).f;
    expect(levers.steps).toBe(plain.steps);
    expect([...levers.server.keys()]).toEqual([...plain.server.keys()]);
    expect(levers.end).toEqual(plain.end);
    oneHash(levers, "a passenger's levers", 100);
  });
});

describe('THE GRID SCALES WITH THE RATE: at 1, 50, 1,000 and 10,000,000 the landings a second of real time are bounded, and the server and its replica are one hash at every landing', () => {
  // Each flight: two seconds of real time at the rate, then the host's `rate` input and two seconds at the next.
  // THE ARMED PAIR (T1b, T1c) IS FLOWN AT 1, 50 AND 1,000, NOT AT 10,000,000: there one landing spans 4e7 ticks (3.9 days),
  // and the Armed tier's look-ahead over a landing's span grows with the span - one such landing with the tumbling piece
  // did not end in 200 s (out/scratch/contact-docking/b14/warp.test.ts). That is the tier's cost under rails warp, not the
  // grid's (a host without the cut lands every 1e7 ticks at that warp and pays the same): said to the lead.
  const RATES = [1, 50, 1000, 10_000_000];
  const lines: string[] = [];
  for (let k = 0; k < RATES.length; k++) {
    const rate = RATES[k]!;
    const then = RATES[(k + 1) % RATES.length]!;
    for (const [name, scene] of SCENES.filter(([n]) => Math.max(rate, then) <= 1000 || !n.startsWith('T1b') && !n.startsWith('T1c'))) {
      it(`rate ${rate}, then ${then}: ${name}`, () => {
        let first: Map<number, string> | null = null;
        for (const pass of [1, 5, 37]) {
          for (const every of [1, 5]) {
            const label = `${name} at ${rate} then ${then}, passes of ${pass} real ticks, the replica every ${every}`;
            let f: Flown;
            try {
              f = fly(scene(), [{ rate, seconds: 2 }, { rate: then, seconds: 2 }], pass, every);
            } catch (e) {
              if (e instanceof TooManyLandings) expect.fail(`${label}: ${e.message} - over 30 a second of real time on the grid`);
              throw e;
            }
            oneHash(f, label, 100);
            if (first === null) first = f.server;
            else for (const [tick, h] of f.server) expect(first.get(tick), `${label}: the server at ${tick}`).toBe(h);
            // THE BOUND: the rails landings a second of real time are the grid's 30, besides the inputs (each may land).
            const perSecond = f.rails / f.realSeconds;
            expect(f.rails, label).toBeLessThanOrEqual(Math.ceil(f.realSeconds * GRID_PER_REAL_SECOND) + f.inputs + 2);
            if (pass === 5 && every === 1) lines.push(`${label}: ${f.landings} landings (${f.steps} steps, ${f.rails} on rails) in ${f.realSeconds.toFixed(2)} s of real time = ${perSecond.toFixed(1)} on rails a second; ${f.server.size} hashes held`);
          }
        }
      });
    }
  }

  it('cutStride and landingsBetween: the grid of the rate in force over each stretch, the records, each rate change', () => {
    // (The count of every flight above, passes of 5 real ticks, the replica every pass.)
    console.log(lines.join('\n'));
    expect([0, 0.5, 1, 2.5, 50, 1000, 10_000_000].map(cutStride)).toEqual([4, 4, 4, 8, 200, 4000, 40_000_000]);
    // Rate 1: the control ticks, the runs' first ticks and stamps, the operations' stamps in (from, to] (as before).
    const runs: SteppedRun[] = [{ first: 1005, count: 2 }];
    const ops = [{ tick: 1006 } as AppliedOp, { tick: 1013 } as AppliedOp];
    expect(landingsBetween(1000, 1013, { ops, runs })).toEqual([1004, 1005, 1006, 1007, 1008, 1012, 1013]);
    expect(landingsBetween(1000, 1003, { ops: [], runs: [] })).toEqual([]);
    // Rate 25 (a stride of 100) to the change at 400, then 50 (200): the change is a landing, the new grid from there.
    expect(landingsBetween(0, 1000, { ops: [], runs: [], rates: [{ tick: 400, rate: 50 }] }, 25)).toEqual([100, 200, 300, 400, 600, 800, 1000]);
    // A change off the old grid: 330 lands, and the new grid's next multiple after it.
    expect(landingsBetween(0, 1000, { ops: [], runs: [], rates: [{ tick: 330, rate: 50 }] }, 25)).toEqual([100, 200, 300, 330, 400, 600, 800, 1000]);
    // At the rails warp a second of real time (1.2e9 ticks) holds 30 landings of the grid.
    expect(landingsBetween(0, 1_200_000_000, { ops: [], runs: [] }, 10_000_000)).toHaveLength(30);
  });
});
