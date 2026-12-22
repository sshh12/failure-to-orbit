/**
 * A UNIVERSE WITH REAL ISLANDS, KILLED AND RESTORED (review 1, finding 3; ARCHITECTURE 15.4, 28.2). The harness
 * is ./hostRestore.ts: a script flown once and never stopped, and universes made again from its store at batch
 * boundaries (a new directory, a new host, nothing else), each held to the one that never stopped.
 */
import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES, type TimeRequest } from '@/core/contracts/net';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { DEFAULT_CHECKPOINT_CADENCE } from '@/core/contracts/universe';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { utOfTick } from '@/sim/clock';
import { assembleVessel, createCraft, seededCraftIds, structureOf, type Vessel } from '@/sim/vessel';
import { createPart, emptyVessel } from '@/sim/vessel/assemble';
import { HostMessages } from '@/universe/messages';
import { scheduleTick } from '@/universe/clock';
import { loadLibraryOver } from '../../tools/sim/realWorld';
import { controls, orbiter, TICK0, VEHICLE } from '../unit/sim-island/helpers';
import { hasTiles, passOver, terrainOf } from '../unit/sim-island/lazyGround';
import { rulesWith, TPS } from './fixtures';
import { expectSame, fly, flyCut, holdTo, newFlight, pickPoints, report, restoredAt, sameFlights, storedAt, storesDiffer, tally, type Flight, type Operation, type Script } from './hostRestore';
import { CAPSULE, FERRY, hostRig } from './hostRig';
import { Replica, sameIsland, ServerHashes, wireExact } from './replica';

const RULES = rulesWith({ expiry: { craftRetention: 7200, unownedCraftRetention: 1800, unownedAssemblyRetention: 1800, debrisRetention: 600, sweepInterval: 1 } });

function rng(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0;
  return () => {
    s = (Math.imul(s ^ (s >>> 15), 2246822507) + 0x9e3779b9) >>> 0;
    s = Math.imul(s ^ (s >>> 13), 3266489909) >>> 0;
    return ((s ^= s >>> 16) >>> 0) / 4294967296;
  };
}

// ------------------------------------------------------------------------------------------ operations

/** The island of the vessel a pilot is seated in, as the host holds it. */
const islandOf = (f: Flight, accountId: string) => {
  const vesselId = f.rg.u.pilots.get(accountId)?.vesselId ?? null;
  return vesselId !== null ? f.rg.host.islandOfMember(vesselId) : null;
};

/** A pilot's input on the vessel it is seated in, stamped `ahead` ticks after its island's tick (0: applied at once; more: queued in the island). */
const input = (accountId: string, what: (vesselId: string) => Parameters<Flight['rg']['host']['input']>[1], ahead = 0): Operation => (f, say) => {
  const vesselId = f.rg.u.pilots.get(accountId)?.vesselId ?? null;
  const h = islandOf(f, accountId);
  if (vesselId === null || !h) return say(`input ${accountId}: no seat`);
  // (A pilot stamps with its clock: an island that rests stands at the tick of its last landing, behind it.)
  const clock = f.rg.u.clocks.get(h.clockId);
  const a = f.rg.host.input(accountId, what(vesselId), Math.max(h.island.tick, clock ? f.rg.u.tickOf(clock) : h.island.tick) + ahead);
  say(`input ${accountId} ${vesselId} +${ahead} -> ${a.acceptance.accepted ? `applied ${a.receipt?.appliedTick} ${a.receipt?.accepted ? 'ok' : a.receipt?.reason}` : a.acceptance.reason} seq ${a.seq}`);
};
const throttle = (accountId: string, value: number, ahead = 0): Operation => input(accountId, (vesselId) => ({ kind: 'controls', vesselId, controls: controls({ throttle: value }), sasHold: null }), ahead);
const thrust = (accountId: string, translate: Vec3, ahead = 0): Operation => input(accountId, (vesselId) => ({ kind: 'controls', vesselId, controls: controls({ translate }), sasHold: null }), ahead);
const command = (accountId: string, kind: 'stage' | 'rcs', ahead = 0): Operation => input(accountId, (vesselId) => ({ kind: 'command', vesselId, command: kind === 'rcs' ? { kind: 'rcs', on: true } : { kind: 'stage' } }), ahead);

const seat = (accountId: string, vesselId: string, clockId: string | null = null): Operation => (f, say) => {
  if (!f.rg.u.pilots.has(accountId)) f.rg.u.connect(accountId, accountId.toUpperCase());
  const a = f.rg.u.attach(accountId, vesselId, clockId);
  f.rg.host.settle();
  say(`attach ${accountId} ${vesselId} -> ${a.ok ? a.clockId : a.reason}`);
};

const ask = (accountId: string, request: (tick: number) => TimeRequest): Operation => (f, say) => {
  const p = f.rg.u.pilots.get(accountId);
  const clock = p?.clockId ? f.rg.u.clocks.get(p.clockId) : null;
  if (!clock) return say(`time ${accountId}: no clock`);
  const tick = f.rg.u.tickOf(clock);
  const r = request(tick);
  const a = f.rg.u.timeRequest(accountId, tick, r);
  f.rg.host.settle();
  say(`time ${accountId} ${r.kind} -> ${a.ok ? 'ok' : a.reason}`);
};

/** The first touch of an admitted copy, as contact detection will call it: the island that holds the copy commits it (U4). */
const commit = (vesselId: string): Operation => (f, say) => {
  const island = [...f.rg.u.islands.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).find((i) => i.copies.has(vesselId));
  if (!island) return say(`commit ${vesselId}: no island holds a copy`);
  const a = f.rg.u.commit(island.id, island.epoch, vesselId);
  f.rg.host.settle();
  say(`commit ${island.id} ${vesselId} -> ${a.ok ? 'ok' : a.reason}`);
};

const socket = (accountId: string, what: 'lost' | 'back' | 'leave'): Operation => (f, say) => {
  if (!f.rg.u.pilots.has(accountId)) return say(`socket ${accountId} ${what}: no session`);
  if (what === 'lost') f.rg.u.socketLost(accountId);
  else if (what === 'back') f.rg.u.socketBack(accountId);
  else f.rg.u.leave(accountId);
  f.rg.host.settle();
  say(`socket ${accountId} ${what}`);
};

/** Something that changes a record and nothing else: the batch that follows it is a restore point of its own. */
const mark = (accountId: string, target: string | null): Operation => (f) => {
  if (f.rg.u.pilots.has(accountId)) f.rg.u.setTarget(accountId, target);
};

/**
 * THE UNIVERSE IS DOWN FOR `ms` OF WALL TIME AND COMES UP AGAIN (15.4, U16, U19). A universe that was restored
 * from the batch written just before says what a restart is with the one call there is for it
 * (`Universe.restarted`: the outage measured from the store's last batch, the resume window, every socket
 * lost). The universe that never stopped is told the same three things through the public surface, so the two
 * are comparable from there on: an outage is no reason to differ.
 */
const outage = (ms: number): Operation => (f, say) => {
  const u = f.rg.u;
  const from = f.rg.time.wallMs();
  f.rg.time.down(ms);
  if (u.restoredAt && u.restoredAt.wallMs === from) {
    const down = u.restarted(false);
    f.notes.push(`restarted ${down}`);
    say(`down for ${down} ms`);
  } else {
    u.noteOutage(from, from + ms);
    u.resume(scheduleTick(u.live, u.up), false);
    for (const accountId of [...u.pilots.keys()].sort()) u.socketLost(accountId);
    // (No flight of the scenario is under way at an outage: nobody is awaited and the live clock runs on.)
    u.resumed();
    f.notes.push(`told ${ms}`);
    say(`down for ${ms} ms`);
  }
  f.rg.host.settle();
};

/** One part as a vessel of its own (debris: nobody can command it). */
function fragment(f: Flight, id: string, r: Vec3, v: Vec3): Vessel {
  const def = f.rg.defs.parts['meridian-interstage-2']!;
  const piece = emptyVessel(id, def.name, createCraft(f.rg.defs.vehicles[VEHICLE]!, { craftId: id }));
  piece.parts.push(createPart(def.id, def, 'debris'));
  piece.r = v3.clone(r);
  piece.v = v3.clone(v);
  structureOf(piece);
  return piece;
}

/** Debris on the fixtures' orbit, `offset` metres from its reference point, entered now. */
const debris = (id: string, offset: Vec3, dv: Vec3 = v3.zero()): Operation => (f) => {
  const speed = Math.sqrt(f.rg.mu / f.rg.leo);
  f.rg.host.enter(fragment(f, id, v3.add({ x: f.rg.leo, y: 0, z: 0 }, offset), v3.add({ x: 0, y: speed, z: 0 }, dv)), f.rg.earth, f.rg.u.liveTick());
};

// ------------------------------------------------------------------------------------- the long scenario

interface Scenario {
  script: Script;
  slices: number;
  sessions: string[];
  /** Slices at which the universe is declared down (an `outage` operation, preceded by a marker operation in the same slice). */
  outages: number[];
}

/**
 * THE LONG SEEDED SCENARIO, through the public surface (about 230 s of a small universe; the seed moves every
 * distance, speed and instant by a little):
 *
 *   ann    a ferry beside a parked station of another owner: she burns toward it (an input stamped ahead, queued
 *          in her island), her island holds the station as a copy, asks for its reservation inside the armed
 *          margin, and commits it at the "first touch"; later she manoeuvres with thrusters beside bob;
 *   bob    a ferry that closes on ann from two kilometres: their islands merge by predicted approach, the two
 *          manoeuvre in one island (thruster inputs from both), bob burns away and the island parts;
 *   cat    a stack with stages left: she burns and stages twice (vessels come into being in her island and
 *          leave it); her socket is lost for good and her seat ends by the grace;
 *   dan    a capsule beside a depot: a rate request (above the physics warp: his craft cruises), a jump, a hold
 *          and its end; his socket is lost and comes back inside the grace;
 *   debris pieces nobody owns, removed by the expiry sweeps of a universe above its pressure threshold;
 *   the universe is down for 40 s (everybody resumes inside the resume window) and for two hours (nobody
 *   resumes: every seat ends by the grace; ann comes back with a new session and flies on).
 */
function longScenario(seed: number): Scenario {
  const next = rng(seed);
  const jitter = (n: number): number => Math.floor(next() * n);
  const at = new Map<number, Operation[]>();
  const on = (k: number, ...ops: Operation[]): void => void at.set(k, [...(at.get(k) ?? []), ...ops]);
  // (Every number the seed moves is drawn HERE, once: an operation is flown by more than one universe and draws nothing.)
  const gap = 270 + jitter(60);
  const closing = 18 + jitter(10);
  const behind = 2000 + jitter(300);
  const jump = 300 + jitter(200);
  on(
    0,
    (f) => void f.rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY),
    // (40 m to the side of her track: she passes it inside the armed margin and does not touch it.)
    (f) => void f.rg.ship('station', 'sam', { x: 40, y: gap, z: 0 }),
    // (60 m to the side of hers: he passes her inside the armed margin.)
    (f) => void f.rg.ship('bravo', 'bob', { x: 60, y: -behind, z: 0 }, { x: 0, y: closing, z: 0 }, FERRY),
    (f) => void f.rg.ship('carrier', 'cat', { x: 0, y: -60_000, z: 0 }, v3.zero(), 2),
    (f) => void f.rg.ship('delta', 'dan', { x: 0, y: 90_000, z: 0 }, v3.zero(), CAPSULE),
    (f) => void f.rg.ship('depot', 'own2', { x: 0, y: 90_000 + 700, z: 0 }),
    debris('junk-1', { x: 300, y: 30_000, z: 0 }),
    debris('junk-2', { x: -200, y: 30_400, z: 100 }),
    debris('junk-3', { x: 0, y: -25_000, z: 0 }, { x: 0, y: 0.5, z: 0 }),
    debris('junk-4', { x: 500, y: -25_300, z: 0 }),
    seat('ann', 'alpha'),
    seat('bob', 'bravo'),
    seat('cat', 'carrier'),
    seat('dan', 'delta'),
  );
  // ann: toward the station (a burn stamped ahead: queued in her island, applied at its tick), then the claim.
  on(20 + jitter(4), throttle('ann', 1, 20));
  on(30 + jitter(4), throttle('ann', 0, 12));
  for (const k of [150, 220, 290, 360, 430]) on(k + jitter(5), commit('station'));
  // cat: a burn and two stagings.
  on(60 + jitter(6), throttle('cat', 1));
  on(90 + jitter(6), command('cat', 'stage'));
  on(130 + jitter(6), command('cat', 'stage', 16));
  on(170 + jitter(6), throttle('cat', 0));
  // dan: a rate above the physics warp, a jump, a hold.
  on(150 + jitter(10), ask('dan', () => ({ kind: 'setRate', warpIndex: 6 })));
  on(210 + jitter(10), ask('dan', () => ({ kind: 'setRate', warpIndex: 0 })));
  on(250 + jitter(10), ask('dan', (tick) => ({ kind: 'jumpToTick', tick: tick + jump * TPS })));
  on(300 + jitter(10), ask('dan', () => ({ kind: 'hold', on: true })));
  on(360 + jitter(10), ask('dan', () => ({ kind: 'hold', on: false })));
  on(400 + jitter(10), socket('dan', 'lost'));
  on(470 + jitter(10), socket('dan', 'back'));
  // The universe is down for 40 s; everybody resumes inside the window.
  const first = 560 + jitter(10);
  on(first, mark('ann', 'station'), outage(40_000));
  for (const [i, accountId] of ['ann', 'bob', 'cat', 'dan'].entries()) on(first + 40 + 15 * i, socket(accountId, 'back'));
  // ann and bob in one island: thrusters from both, then bob burns away and the island parts.
  const meet = 1000 + jitter(20);
  on(meet, command('ann', 'rcs'), command('bob', 'rcs'));
  on(meet + 10, thrust('ann', { x: 0, y: -1, z: 0 }), thrust('bob', { x: 1, y: 0, z: 0 }, 8));
  on(meet + 40, thrust('ann', { x: 0, y: 0, z: 0 }), thrust('bob', { x: -1, y: 0, z: 0 }));
  on(meet + 70, thrust('bob', { x: 0, y: 0, z: 0 }));
  on(meet + 100, throttle('bob', 1));
  on(meet + 300, throttle('bob', 0));
  // cat's socket is lost for good.
  on(1300 + jitter(20), socket('cat', 'lost'));
  // The universe is down for two hours; nobody resumes.
  const second = 1700 + jitter(10);
  on(second, mark('ann', null), outage(2 * 3600 * 1000));
  // ann comes back with a new session, takes her craft again and flies on.
  on(second + 450, seat('ann', 'alpha'));
  on(second + 480, throttle('ann', 0.5));
  on(second + 510, throttle('ann', 0));
  return { script: (k) => at.get(k) ?? [], slices: second + 600, sessions: ['ann', 'bob', 'cat', 'dan'], outages: [first, second] };
}

/**
 * WHAT A FAR SET HOLDS THAT MOVES (the lead's decision on finding 3: a far member is rebuilt from what is
 * written): two pieces of debris and a ship nobody attends, 150 km up and coming down, beside a pilot far above
 * them whose island steps their clock. The debris meets the air on its conic, is stepped at 2 Hz in the
 * Reduced tier and burns up or meets the ground; the ship waits at its entry and is flown by an island of its
 * own that the directory opens for it (U13).
 */
/** Slices of the air scenario: its ship meets the ground about 490 s in. */
const AIR_SLICES = Number(process.env.HOST_RESTORE_AIR_SLICES ?? 5200);

function airScenario(seed: number): Scenario {
  const next = rng(seed);
  const at = new Map<number, Operation[]>();
  const low = (id: string, kind: 'debris' | 'ship', along: number, down: number, altitude: number): Operation => (f) => {
    const radius = f.rg.system.body(f.rg.earth).radius + altitude;
    const speed = Math.sqrt(f.rg.mu / radius);
    const vessel = orbiter(f.rg.defs, id, CAPSULE, f.rg.mu, radius);
    vessel.r = { x: radius * Math.cos(along), y: radius * Math.sin(along), z: 0 };
    vessel.v = { x: -(speed - 600) * Math.sin(along) - down * Math.cos(along), y: (speed - 600) * Math.cos(along) - down * Math.sin(along), z: 0 };
    if (kind === 'debris') {
      // A capsule nobody is aboard and nobody can command: debris heavier than a fragment (which the host removes a minute after it came off).
      for (const p of vessel.parts) for (const m of p.modules) if (m.type === 'command') m.crew = 0;
    } else {
      for (const c of vessel.crafts) c.ownerId = 'own1';
      f.rg.u.account('own1');
    }
    f.rg.host.enter(vessel, f.rg.earth, f.rg.u.liveTick());
  };
  at.set(0, [
    (f) => void f.rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY),
    low('hulk-1', 'debris', 0.4 + 0.1 * next(), 150 + 100 * next(), 150_000),
    low('hulk-2', 'debris', 1.3 + 0.1 * next(), 250 + 100 * next(), 146_000),
    low('hulk-3', 'debris', 2.2 + 0.1 * next(), 250 + 100 * next(), 141_000),
    // A SHIP of an owner who is away (U13): the directory opens an island of its own for it at its horizon, and it
    // is flown there at full fidelity to its fate (`fate-run.test.ts`; builder F4 mended what F3 found here: the
    // island was let go and opened again in every pass).
    low('wanderer', 'ship', 3.1 + 0.1 * next(), 200 + 100 * next(), 148_000),
    seat('ann', 'alpha'),
  ]);
  return { script: (k) => at.get(k) ?? [], slices: AIR_SLICES, sessions: ['ann'], outages: [] };
}

/** Rules of a small universe under pressure: debris of minutes, a cap of a few rows, a short reconnect grace. */
const LONG_RULES = rulesWith({
  expiry: { craftRetention: 7200, unownedCraftRetention: 1800, unownedAssemblyRetention: 1800, debrisRetention: 45, wreckRetention: 45, sweepInterval: 1, lobbyObjectCap: 16, pressureStart: 0.5, pressureFloor: 20, pressureFloorSingleSession: 20, pressureNotice: 5 },
  disconnect: { reconnectGrace: 30 },
});

const SEEDS = (process.env.HOST_RESTORE_SEEDS ?? '1,2,3').split(',').map(Number);
const POINTS = Number(process.env.HOST_RESTORE_POINTS ?? 24);

describe('a host of real islands restored from its store', () => {
  it('a burn beside a parked station: restored at EVERY batch of ten seconds, the universe goes on as the one that never stopped (batches, transcript, hashes)', async () => {
    const script: Script = (k) => {
      if (k === 0) {
        return [
          (f) => void f.rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY),
          (f) => void f.rg.ship('station', 'sam', { x: 0, y: -600, z: 0 }),
          (f) => void f.rg.ship('junk', null, { x: 0, y: -40_000, z: 0 }),
          seat('ann', 'alpha'),
        ];
      }
      if (k === 5) return [throttle('ann', 1)];
      if (k === 65) return [throttle('ann', 0)];
      return [];
    };
    // (A host that makes a batch AT EVERY CONTROL TICK OF THE BURN, as every host did before builder F6: the default
    // cadence makes one a second while only state moves, and a batch can fall at any control tick all the same,
    // whenever something is decided or a session is told. Every one of those moments is a restore point here.)
    const a = await newFlight(RULES, { padDuties: false, checkpoints: { ...DEFAULT_CHECKPOINT_CADENCE, stateTicks: 1, eventTicks: 0 } }, ['ann']);
    await fly(a, script, 100);
    expect(a.batches.length).toBeGreaterThan(250);
    const cache = { stored: storedAt(a, 0), next: 1 };
    let points = 0;
    const compared = { hashes: 0, batches: 0 };
    for (let index = 0; index < a.batches.length - 1; index++) {
      if (!a.marks[index]!.whole) continue;
      const b = await restoredAt(a, index, storedAt(a, index, cache));
      await fly(b, script, Math.min(100, b.start.slice + 12), b.start);
      expectSame(a, b, index, 'the burn');
      if (index % 40 === 0) expect(storesDiffer(a, b), `the stores after batch ${index + 1}`).toEqual([]);
      compared.hashes += b.hashes.size;
      compared.batches += b.batches.length - index - 1;
      b.rg.host.dispose();
      points++;
    }
    expect(points).toBeGreaterThan(250);
    // (What was held equal: a control tick of an island and a batch are compared once per restore point that reaches them.)
    expect(compared.hashes).toBeGreaterThan(20 * points);
    expect(compared.batches).toBeGreaterThan(20 * points);
  }, 600_000);

  it(`THE LONG SEEDED SCENARIO (seeds ${SEEDS.join(', ')}; ${POINTS} restore points spread over each, and more in the middle of everything it does): every universe restored at a batch goes on as the one that never stopped`, async () => {
    for (const seed of SEEDS) {
      const s = longScenario(seed);
      const a = await newFlight(LONG_RULES, { padDuties: false }, s.sessions);
      await fly(a, s.script, s.slices);
      if (process.env.HOST_RESTORE_DUMP) writeFileSync(`${process.env.HOST_RESTORE_DUMP}/long-${seed}.txt`, a.lines.join('\n'));
      // IT HOLDS WHAT IT IS FOR: stagings, a merge by predicted approach and a parting, a claim, expiry, jumps, the two outages.
      const count = (pattern: RegExp): number => a.lines.filter((l) => pattern.test(l)).length;
      const during = new Map<string, number>();
      for (const m of a.marks) for (const flag of m.flags) during.set(flag, (during.get(flag) ?? 0) + 1);
      const what = `seed ${seed}: ${a.batches.length} batches, ${a.hashes.size} control ticks of islands, ${a.lines.length} transcript lines; vessels born ${count(/^born /)}, islands opened ${count(/^opened /)} (by a split ${count(/^opened .* split/)}) and closed ${count(/^closed /)}, removed ${count(/"kind":"removed"/)}, commits ${count(/^commit .* -> ok/)}, acknowledgements ${count(/^ack /)}; batches written during: ${tally(during)}`;
      expect(count(/^born /), what).toBeGreaterThan(3);
      expect(count(/^opened .* split/), what).toBeGreaterThan(0);
      expect(count(/"kind":"removed","vesselId":"[^"]*","reason":"expired"/), what).toBeGreaterThan(3);
      expect(count(/^commit .* -> ok/), what).toBeGreaterThan(0);
      for (const flag of ['burn', 'merge', 'copy', 'queued', 'lost']) expect(during.get(flag) ?? 0, `${what}: batches written during "${flag}"`).toBeGreaterThan(0);
      // THE KILLS: spread over the flight, in the middle of each of those, after operations (an input's
      // acknowledgement among them), and THE BATCH BEFORE EACH OUTAGE (the universe restored there is told of the
      // restart by `Universe.restarted`, the one that never stopped by the three calls that make one). A kill in
      // the middle of the executor's pass is compared with ITS EXACT TWIN (`flyCut`): two universes whose pass is
      // cut at the same batches, one of which is also made again from its store at each cut, AGAIN AND AGAIN (a
      // restore of a restore of a restore), over the whole flight.
      const cuts: { slice: number; phase: 'run' | 'op'; n: number }[] = [];
      for (const index of pickPoints(a, POINTS, 3)) {
        const m = a.marks[index]!;
        if (m.phase === 'take' || cuts.some((c) => c.slice === m.slice && c.phase === m.phase)) continue;
        // (The n-th batch of the slice's pass; or the batch of operation n.)
        cuts.push(m.phase === 'op' ? { slice: m.slice, phase: 'op', n: m.index } : { slice: m.slice, phase: 'run', n: a.marks.slice(0, index + 1).filter((x) => x.slice === m.slice && x.phase === 'run').length });
      }
      for (const k of s.outages) cuts.push({ slice: k, phase: 'op', n: s.script(k).length - 2 });
      a.rg.host.dispose();
      const never = await newFlight(LONG_RULES, { padDuties: false }, s.sessions);
      const made = await flyCut(never, s.script, s.slices, cuts, false);
      const killed = await newFlight(LONG_RULES, { padDuties: false }, s.sessions);
      const restored = await flyCut(killed, s.script, s.slices, cuts, true);
      expect(sameFlights(never, killed), `${what}: the universe killed and restored at ${restored.length} batches against the one that never stopped`).toBeNull();
      expect(restored.map((c) => `${c.slice}:${c.phase}:${c.n}`)).toEqual(made.map((c) => `${c.slice}:${c.phase}:${c.n}`));
      expect(restored.length).toBeGreaterThanOrEqual(Math.min(POINTS, 12));
      // Each outage was a restart of a universe restored from the batch before it: said by the one call there is for it.
      expect(killed.notes.filter((n) => n.startsWith('restarted'))).toHaveLength(s.outages.length);
      expect(never.notes.filter((n) => n.startsWith('told'))).toHaveLength(s.outages.length);
      const fell = new Map<string, number>();
      for (const c of restored) for (const flag of c.flags.length > 0 ? c.flags : ['(nothing under way)']) fell.set(flag, (fell.get(flag) ?? 0) + 1);
      report(`host restore, ${what}\n  killed and restored ${restored.length} times (${restored.filter((c) => c.phase === 'run').length} in the middle of the executor's pass, ${restored.filter((c) => c.phase === 'op').length} after an operation): ${killed.hashes.size} control ticks of islands, ${killed.batches.length} batches, ${killed.lines.length} transcript lines equal over the whole flight; the kills fell during: ${tally(fell)}`);
      never.rg.host.dispose();
      killed.rg.host.dispose();
    }
  }, 3_600_000);

  it('write, then tell: an acknowledgement is not sent before the batch that holds its input is durable; after a crash the input IS applied at the acknowledged tick, or the acknowledgement was never sent', async () => {
    const rg = await hostRig(RULES, { padDuties: false, recordOps: true });
    const feed = new HostMessages(rg.host);
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    const { islandId } = rg.seat('ann', 'alpha');
    rg.run(1);
    expect(feed.take('ann').map((m) => m.type)).toContain('islandEnter');
    const throttleOf = (r: typeof rg): number => r.host.islands.get(islandId)!.island.seatOf('ann')!.controls.throttle;
    // THE STORE TAKES A BATCH AND MAKES IT DURABLE LATER (a database).
    rg.storage.lag();
    const answer = rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: controls({ throttle: 1 }), sasHold: null });
    expect(answer.acceptance.accepted).toBe(true);
    const applied = answer.receipt!.appliedTick;
    rg.run(0.5);
    // Taken, not durable: the session is not acknowledged.
    const early = feed.take('ann');
    expect(early.filter((m) => m.type === 'inputAck')).toEqual([]);
    expect(rg.storage.durableSeq).toBeLessThan(rg.u.writeSeq);
    expect(feed.take('ann').filter((m) => m.type === 'inputAck')).toEqual([]);
    // THE CRASH BEFORE IT IS DURABLE: the universe that comes back has no such input, and nobody was told it had.
    const lost = await hostRig(RULES, { padDuties: false, recordOps: true });
    await lost.restore(rg.storage.read()!);
    expect(throttleOf(lost)).toBe(0);
    expect(lost.host.islands.get(islandId)!.island.tick).toBeLessThanOrEqual(applied);
    lost.host.dispose();
    // DURABLE: now it is told, with the tick it was applied at.
    rg.storage.settle();
    const told = feed.take('ann');
    const ack = told.find((m) => m.type === 'inputAck');
    expect(ack).toBeDefined();
    // THE CRASH AFTER: the restored island holds the input, applied at that tick (its journal's row says so, and its replay made it so).
    rg.u.flush();
    rg.storage.settle();
    const kept = await hostRig(RULES, { padDuties: false, recordOps: true });
    await kept.restore(rg.storage.read()!);
    expect(throttleOf(kept)).toBe(1);
    expect(kept.host.islands.get(islandId)!.island.hash()).toBe(rg.host.islands.get(islandId)!.island.hash());
    const row = rg.storage.read()!.islands.get(islandId)!.journal.find((r) => r.kind === 'input' && (r.input as { kind: string; accountId: string }).kind === 'controls' && (r.input as { accountId: string }).accountId === 'ann');
    expect((row!.input as { tick: number }).tick).toBe(applied);
  }, 120_000);

  it('a replica that followed before the kill and resyncs after it: ONE islandEnter when its session resumes, and from the first control tick after it the replica holds the server\'s hash; what it was acknowledged stands', async () => {
    for (const killAt of [23, 61, 97]) {
      const rg = await hostRig(RULES, { padDuties: false, recordOps: true });
      let feed = new HostMessages(rg.host);
      rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
      rg.ship('bravo', 'bob', { x: 0, y: 140, z: 0 }, v3.zero(), FERRY);
      rg.seat('ann', 'alpha');
      rg.seat('bob', 'bravo');
      const ann = new Replica(rg, feed, 'ann');
      const bob = new Replica(rg, feed, 'bob');
      ann.hashes = new Map();
      bob.hashes = new Map();
      let server = new ServerHashes(rg);
      let compared = 0;
      const slice = async (k: number): Promise<void> => {
        if (k === 9) ann.press({ kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: 1 }), sasHold: null });
        if (k === 45) ann.press({ kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: 0 }), sasHold: null });
        if (k === 30) bob.press({ kind: 'command', vesselId: 'bravo', command: { kind: 'rcs', on: true } });
        if (k === 75) bob.press({ kind: 'controls', vesselId: 'bravo', controls: wireExact({ pitch: 0.5 }), sasHold: null });
        rg.time.advance(k % 3 === 2 ? 34 : 33);
        await rg.host.runAwaited({ upMs: rg.time.upMs() });
        for (const r of [ann, bob]) {
          if (!rg.u.pilots.get(r.accountId)?.connected) continue;
          r.sync('keysAndDeltas');
          if (sameIsland(r)) compared++;
        }
      };
      for (let k = 0; k < killAt; k++) await slice(k);
      expect(compared).toBeGreaterThan(killAt / 2);
      expect(server.compare(ann) + server.compare(bob)).toBeGreaterThan(killAt);
      const throttle = rg.host.islandOfMember('alpha')!.island.seatOf('ann')!.controls.throttle;
      // THE KILL (inside ann's burn when it falls there), a restart of 40 s, and the sessions resume inside the window.
      await rg.restore();
      feed = new HostMessages(rg.host);
      rg.time.down(40_000);
      expect(rg.u.restarted(false)).toBe(40_000);
      rg.host.settle();
      expect(rg.host.islandOfMember('alpha')!.island.seatOf('ann')!.controls.throttle).toBe(throttle);
      const enters = { ann: ann.enters, bob: bob.enters };
      rg.u.socketBack('ann');
      rg.u.socketBack('bob');
      rg.host.settle();
      ann.resume(feed);
      bob.resume(feed);
      // (From here: the hashes of the restored server, and of the replicas from their next island on.)
      server = new ServerHashes(rg);
      ann.hashes = new Map();
      bob.hashes = new Map();
      // The resume window holds the live clock; then the flight goes on under thrust, and both replicas with it.
      for (let k = killAt; k < killAt + 30 * 34; k++) {
        if (k === killAt + 30 * 31) ann.press({ kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: 0.5 }), sasHold: null });
        await slice(k);
      }
      expect(ann.enters - enters.ann, `kill at slice ${killAt}: islandEnter to ann after the restart (${JSON.stringify(ann.reasons())})`).toBe(1);
      expect(bob.enters - enters.bob, `kill at slice ${killAt}: islandEnter to bob after the restart (${JSON.stringify(bob.reasons())})`).toBe(1);
      // FROM THE FIRST CONTROL TICK AFTER ITS islandEnter each replica holds the server's hash, at every control tick both stood at.
      const after = server.compare(ann) + server.compare(bob);
      expect(after, `kill at slice ${killAt}: control ticks at which a replica held the server's hash after the restart`).toBeGreaterThan(100);
      rg.host.dispose();
    }
  }, 600_000);

  // WRITE, THEN TELL, AS IT IS DECIDED (hand-off "F4", D66): only the promises that OUTLIVE A SOCKET wait for their
  // batch: an acknowledgement, a seat, a queue place, a removal. Operations, control frames, keys and deltas go
  // out at their tick, and a crash un-does what was sent of the ticks after the last durable batch. That is safe
  // because every socket is lost at a restart and a replica that resumes is sent ONE `islandEnter`, which is
  // the restored island: it keeps nothing of the island it held.
  it('what a crash un-does: a replica that was SENT a burn the store never held resyncs with one islandEnter to the restored island, which stands before it, and holds the restored server\'s hash from there; the seats the directory told of stand, and no acknowledgement was sent for what was lost', async () => {
    const rg = await hostRig(RULES, { padDuties: false, recordOps: true });
    let feed = new HostMessages(rg.host);
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.ship('bravo', 'bob', { x: 0, y: 140, z: 0 }, v3.zero(), FERRY);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'bravo');
    const ann = new Replica(rg, feed, 'ann');
    const bob = new Replica(rg, feed, 'bob');
    ann.hashes = new Map();
    bob.hashes = new Map();
    let server = new ServerHashes(rg);
    const slice = async (k: number): Promise<void> => {
      rg.time.advance(k % 3 === 2 ? 34 : 33);
      await rg.host.runAwaited({ upMs: rg.time.upMs() });
      for (const r of [ann, bob]) if (rg.u.pilots.get(r.accountId)?.connected) r.sync('keysAndDeltas');
    };
    for (let k = 0; k < 30; k++) await slice(k);
    expect(server.compare(ann) + server.compare(bob)).toBeGreaterThan(20);
    const acks = (r: Replica): number => r.kinds.get('inputAck') ?? 0;
    const before = { ann: acks(ann), frames: bob.kinds.get('controlFrame') ?? 0, ops: bob.operations, tick: rg.host.islandOfMember('alpha')!.island.tick };
    // FROM HERE THE STORE TAKES BATCHES AND MAKES NONE DURABLE. ann burns; bob, in the same island, is sent her levers.
    rg.storage.lag();
    const durable = rg.storage.durableSeq;
    ann.press({ kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: 1 }), sasHold: null });
    for (let k = 30; k < 45; k++) await slice(k);
    expect(rg.storage.durableSeq).toBe(durable);
    // SENT, and not durable: the burn reached bob as a control frame and both replicas flew it; ann was NOT acknowledged.
    expect(bob.kinds.get('controlFrame') ?? 0).toBeGreaterThan(before.frames);
    expect(acks(ann)).toBe(before.ann);
    const told = ann.island!.tick;
    expect(told).toBeGreaterThan(before.tick + 40);
    expect(rg.host.islandOfMember('alpha')!.island.seatOf('ann')!.controls.throttle).toBe(1);
    // THE CRASH: the store holds what was durable, and nothing of the burn.
    await rg.restore(rg.storage.read()!);
    feed = new HostMessages(rg.host);
    rg.time.down(40_000);
    expect(rg.u.restarted(false)).toBe(40_000);
    rg.host.settle();
    const restored = rg.host.islandOfMember('alpha')!;
    expect(restored.island.tick).toBeLessThan(told);
    expect(restored.island.seatOf('ann')!.controls.throttle).toBe(0);
    // WHAT THE DIRECTORY TOLD STANDS: both seats, in one island, on the live clock.
    expect(rg.u.pilots.get('ann')).toMatchObject({ vesselId: 'alpha', clockId: 'live' });
    expect(rg.u.pilots.get('bob')).toMatchObject({ vesselId: 'bravo', clockId: 'live' });
    expect(rg.host.islandOfMember('bravo')).toBe(restored);
    const enters = { ann: ann.enters, bob: bob.enters };
    rg.u.socketBack('ann');
    rg.u.socketBack('bob');
    rg.host.settle();
    ann.resume(feed);
    bob.resume(feed);
    server = new ServerHashes(rg);
    ann.hashes = new Map();
    bob.hashes = new Map();
    for (let k = 45; k < 45 + 30 * 34; k++) await slice(k);
    // ONE islandEnter each, which is the restored island (it stood BEFORE what they had been sent), and from the
    // first control tick after it both hold the restored server's hash.
    expect(ann.enters - enters.ann, JSON.stringify(ann.reasons())).toBe(1);
    expect(bob.enters - enters.bob, JSON.stringify(bob.reasons())).toBe(1);
    expect(server.compare(ann) + server.compare(bob)).toBeGreaterThan(100);
    expect(ann.island!.seatOf('ann')!.controls.throttle).toBe(0);
    rg.host.dispose();
  }, 600_000);

  it('WHAT A FAR SET HOLDS THAT MOVES: debris stepped in the Reduced tier and a ship that meets the air, restored while they fall: the far sets rebuilt from the store go on as the ones that never stopped, to the same fates at the same instants', async () => {
    const s = airScenario(1);
    const a = await newFlight(RULES, { padDuties: false }, s.sessions);
    await fly(a, s.script, s.slices);
    if (process.env.HOST_RESTORE_DUMP) writeFileSync(`${process.env.HOST_RESTORE_DUMP}/air.txt`, a.lines.join('\n'));
    const during = new Map<string, number>();
    for (const m of a.marks) for (const flag of m.flags) during.set(flag, (during.get(flag) ?? 0) + 1);
    const fates = a.lines.filter((l) => /^gone /.test(l));
    const what = `${a.batches.length} batches, ${a.lines.length} transcript lines; fates: ${fates.map((l) => l.split(' ').slice(1, 3).join(' ')).join(', ')}; batches written during: ${tally(during)}`;
    // The three pieces of debris were flown by the Reduced tier and are gone by the simulation's own outcome.
    expect(during.get('reduced') ?? 0, what).toBeGreaterThan(50);
    expect(fates.filter((l) => /^gone hulk-/.test(l)).length, what).toBe(3);
    // The ship was flown in ONE island of its own, opened for its fate, to the simulation's own outcome.
    expect(a.lines.filter((l) => /^opened \S+ live fate$/.test(l)).length, what).toBe(1);
    expect(during.get('run') ?? 0, what).toBeGreaterThan(50);
    expect(fates.filter((l) => /^gone wanderer /.test(l)).length, what).toBe(1);
    const points = pickPoints(a, POINTS, 8);
    // WHILE NOTHING IS NEAR THE GROUND everything is compared, the batches and the slice each thing fell in too.
    // Under the ground ceiling the ship's island asks for the discs under it, and WHEN a held island goes on is
    // the loader's to say (a process that was restarted awaits another load than the one it was killed in):
    // from there every hash, every fate and every line told is compared, not the slice it fell in.
    const ground = a.marks.find((m) => m.flags.includes('terrain'))?.slice ?? s.slices;
    const high = points.filter((i) => a.marks[i]!.slice + 30 < ground);
    const held = await holdTo(a, s.script, s.slices, high, 'the air scenario', 30, 0);
    // KILLED IN THE MIDDLE OF THE SHIP'S ENTRY (and once under the ground ceiling), FLOWN TO THE FATES, killed again
    // on the way: the run goes on in the restored island to the same fate at the same instant.
    const some = (list: number[], n: number): number[] => list.filter((_, k) => Math.floor((k * n) / list.length) !== Math.floor(((k - 1) * n) / list.length) || k === 0).slice(0, n);
    const through = [...some(points.filter((i) => a.marks[i]!.flags.includes('run') && a.marks[i]!.slice < ground), 4), ...some(points.filter((i) => a.marks[i]!.slice >= ground), 1)];
    const flown = await holdTo(a, s.script, s.slices, through, 'the air scenario, flown to the fates', 30, 1, false);
    report(`host restore, far sets: ${what}\n  ${held.points} restore points above the ground ceiling: ${held.hashes} control ticks, ${held.batches} batches, ${held.lines} transcript lines equal; where they fell: ${tally(held.flags)}; ${tally(held.phases)}\n  ${flown.points} more flown to the fates and restored again on the way (${flown.deep}): ${flown.hashes} control ticks, ${flown.lines} transcript lines equal; where they fell: ${tally(flown.flags)}`);
    expect(held.flags.get('reduced') ?? 0).toBeGreaterThan(5);
    expect(held.flags.get('run') ?? 0).toBeGreaterThan(5);
    expect(flown.deep).toBeGreaterThanOrEqual(4);
    a.rg.host.dispose();
  }, 1_800_000);
});

describe.skipIf(!hasTiles('iapetus'))('a host restored about an away body (island-core 5.6: its ground is held before an island steps)', () => {
  it('an island that comes into the sphere of a body whose ground is not loaded, killed before, at and after its hold for that ground: the restored universe is given a terrain authority that holds nothing, awaits the body, and goes on as the one that never stopped', async () => {
    const defs = await loadLibraryOver();
    const system = createBodySystem(defs);
    const given = { defs, system, epochTick: TICK0 };
    const info = system.body('iapetus');
    // A capsule that comes into the moon's sphere from outside it (given about the planet) on a course into the ground at 3 km/s.
    const pass = passOver(system, 'iapetus', v3.normalize({ x: 0.48, y: -0.6, z: 0.64 }), -50_000, 3000, 1.05 * info.soiRadius! - info.radius, TICK0);
    const moon = system.stateRelParent('iapetus', utOfTick(TICK0));
    const start = { bodyId: info.parentId!, r: v3.add(pass.r, moon.r), v: v3.add(pass.v, moon.v), seconds: pass.periapsisUt - utOfTick(TICK0) };
    const lazy = (): Promise<TerrainProvider> => terrainOf(defs, 'iapetus', true);
    const script: Script = (k) =>
      k === 0
        ? [
            (f) => {
              const vessel = assembleVessel(defs, VEHICLE, { stagesAlreadyFired: CAPSULE, craft: { craftId: 'alpha', joinedTick: TICK0, ids: seededCraftIds() } });
              vessel.r = v3.clone(start.r);
              vessel.v = v3.clone(start.v);
              vessel.hold = null;
              vessel.surface = 'none';
              vessel.anchor = null;
              for (const c of vessel.crafts) c.ownerId = 'ann';
              f.rg.u.account('ann');
              f.rg.host.enter(vessel, start.bodyId, f.rg.u.liveTick());
            },
            seat('ann', 'alpha'),
          ]
        : [];
    const slices = Math.ceil(start.seconds / 60) + 2;
    const a = await newFlight(DEFAULT_UNIVERSE_RULES, {}, ['ann'], { sliceMs: 60_000, make: async () => hostRig(DEFAULT_UNIVERSE_RULES, { recordOps: true, terrain: await lazy() }, given), terrain: lazy });
    await fly(a, script, slices);
    // It crossed into the moon's sphere, held for the ground, went on and met it.
    const crossed = a.lines.findIndex((l) => l.includes('"type":"soiChange"'));
    expect(crossed).toBeGreaterThan(0);
    expect(a.lines.filter((l) => /^gone alpha /.test(l))).toHaveLength(1);
    const waiting = a.marks.filter((m) => m.flags.includes('terrain')).length;
    const points = pickPoints(a, POINTS, 6);
    // (WHEN the island goes on after its hold is the loader's to say, in the universe that was killed and in the one
    // that was restarted with nothing loaded: every hash, every fate and every line told is compared, not the slice it fell in.)
    const held = await holdTo(a, script, slices, points, 'the arrival at an away body', 6, 5, false);
    report(`host restore, away body: ${a.batches.length} batches (${waiting} written while the island waited for ground), ${held.points} restore points (${held.deep} flown to the end and restored again on the way): ${held.hashes} control ticks, ${held.batches} batches, ${held.lines} transcript lines equal; where they fell: ${tally(held.flags)}; ${tally(held.phases)}`);
    expect(held.points).toBeGreaterThan(10);
    a.rg.host.dispose();
  }, 1_800_000);
});

