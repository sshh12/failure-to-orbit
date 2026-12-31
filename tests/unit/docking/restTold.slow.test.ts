/**
 * REQUEST contact-docking-21 (builder 25; the lead's ruling 5 of netcode-client-17): A CRAFT THE SERVER LETS REST IS THE REPLICA'S
 * CRAFT AT THAT TICK. The sleep (src/sim/dynamics/integrator.ts: a craft resting on the ground, slow, for SLEEP_TIME, is held
 * 'asleep' and no longer integrated) is THE SERVER'S DECISION, TOLD AT ITS TICK: the step that puts a craft to sleep writes its
 * `asleep` outcome at once, stamped with that tick, the member whole (its hold, surface, mode, anchor and rest count) - until
 * this request it was written at the next control tick, and between the two a replica stepped a craft the server held. THE REST
 * COUNT IS COUNTED ON BOTH SIDES by the server's rule (the predicting integrator set it to 0 at every step: every control tick
 * from a touchdown to the sleep differed by it, the leaf followedEnds.test.ts excused). THE WAKE is told at its tick too, and a
 * replica wakes by the same rule (thrust wanted: the levers, inputs both apply, and the switches of a craft both hold to the
 * bit) - docs/handoff/contact-docking.md 30.2 says why.
 *
 * THE CASE, AT THE ISLAND'S LEVEL: a server (authoritative, recording) and the package's island-level replica (`decodeIsland(...,
 * { mode: 'predict' })` of the server's start, given the inputs at their ticks and the server's operations at their stamps by
 * `stepBoth`). AT EVERY CONTROL TICK every member the island holds to the bit (`contactTolerance` null) is the replica's to the
 * bit in its replicated blob - THE REST COUNT INCLUDED, no leaf excused - and every member it follows through a contact has the
 * same parts and legs; THE HOLD of every member is the replica's AT EVERY TICK; the server's every sleep and wake is told by an
 * `outcome` stamped with the tick of the step that made it.
 *  - THE REVIEW'S RELAUNCH: a touchdown at 1 m/s on the Moon, a stand of ten seconds, four seconds of full throttle, eight of
 *    coast - and the same lifted off by the stage command (the ascent stage off the descent stage on its legs). Here the replica
 *    is the server's island TO THE BYTE AT EVERY TICK.
 *  - A CRAFT AT REST ON ITS PAD BEFORE A LAUNCH: held by its clamps for ten seconds, then the throttle and the stage command.
 *  - A LANDER ASLEEP WHEN A SECOND CRAFT TOUCHES DOWN BESIDE IT: 12 m off (the second does not touch it), and 5 m off (the
 *    second's legs rest against the first's: the island follows it through that contact, and puts it to sleep there). At 12 m
 *    the first stays asleep, on both sides, and the second sleeps in turn. At 5 m the second's legs strike the first's as it
 *    lands, and A CONTACT WAKES A SLEEPER (request contact-docking-23 B; builder 25 found the first slept on, nothing in the
 *    island woke a held craft by a contact): woken at that tick and told so, it sleeps again, then the second.
 * RED BEFORE (src/sim as 857877c1's): the relaunch and the landers by the rest count from the touchdown, and the sleep told at
 * the control tick after it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { hashLibrary } from '@/core/defs/hash';
import { v3 } from '@/core/math/vec3';
import { tickOfInstant, utOfTick } from '@/sim/clock';
import { createIsland, decodeIsland, type AppliedOp, type Island, type IslandInput } from '@/sim/island';
import { encodeIsland } from '@/sim/island/codec';
import type { IslandImpl } from '@/sim/island/island';
import { applyPose, applyStartResources, landedPose } from '@/sim/island/scenarioStart';
import { assembleVessel, computeMassProps, encodeVessel, seededCraftIds, type Vessel } from '@/sim/vessel';
import { controls, input, loadLibrary, PILOT, setup, stepBoth, type Setup, type Unstamped } from '../sim-island/helpers';
import { fieldsThatDiffer, padScene } from './roundTrip';

const TPS = 120;
const CONTROL = 4;

let s: Setup;
let tick0: number;
beforeAll(async () => {
  s = setup(await loadLibrary());
  tick0 = tickOfInstant(s.defs.scenarios['qa-powered-descent']!.startUt, 'qa-powered-descent');
});

/** The lander of qa-powered-descent at touchdown mass (hardFall.ts's 'touchdown lander'), its craft `id`, its pads 5 cm over the Moon at `lonDeg`, coming down at `speed`. */
function lander(id: string, lonDeg: number, speed: number, tick: number): Vessel {
  const sc = s.defs.scenarios['qa-powered-descent']!;
  const v = assembleVessel(s.defs, sc.vehicle, { stagesAlreadyFired: 6, craft: { craftId: id, joinedTick: 0, ids: seededCraftIds() } });
  if (sc.resources) applyStartResources(v, sc.resources);
  for (const p of v.parts) if (p.def.id === 'heron-descent-stage') p.resources = p.resources.map((x, i) => (i < 2 ? x * 0.07 : x));
  computeMassProps(v);
  v.hold = null;
  v.surface = 'none';
  applyPose(v, landedPose(s.system, 'moon', 0.67, lonDeg, v, utOfTick(tick), 0, 0.05));
  const g = s.defs.bodies['moon']!.mu / s.defs.bodies['moon']!.radius ** 2;
  v.v = v3.sub(v.v, v3.scale(v3.normalize(v.r), Math.sqrt(Math.max(0, speed * speed - 2 * g * 0.05))));
  return v;
}

const replicated = (i: Island): Uint8Array => encodeIsland(i as IslandImpl, false, 'replicated');
const same = (x: Uint8Array | null, y: Uint8Array | null): boolean => x !== null && y !== null && x.length === y.length && x.every((b, k) => b === y[k]);
const legsOf = (v: Vessel): string =>
  v.parts
    .flatMap((p, i) => p.modules.flatMap((m) => (m.type === 'legs' ? [`${i}:${m.broken.map((b) => (b ? 'X' : '-')).join('')}`] : [])))
    .join(' ');

interface Flown {
  ticks: number;
  /** Ticks at which the whole island (replicated bytes and hash) was not the replica's. */
  islandDiffers: number;
  /** What breaks the law: each with its tick, member and what differs. */
  misses: string[];
  /** Member-control-ticks held to the bit, and followed through a contact. */
  held: number;
  followed: number;
  /** The server's sleeps and wakes (`vessel@tick`, the tick its step ended at) and the outcomes that told them (`kind:vessel@stamp`). */
  sleeps: string[];
  wakes: string[];
  told: string[];
  /** Crafts woken by an input applied where the island stood (a stage command): the input is the word, both apply it. */
  wokenByInput: string[];
  /** Member-ticks asleep on the server, and the most rest count a member had on the server at a control tick before its sleep. */
  asleepTicks: number;
  restSeen: number;
}

/** A server and its island-level replica from `server`'s start, `ticks` long; `drive(k, give)` gives inputs to both at the tick the server stands at. */
function fly(server: Island, ticks: number, drive: (k: number, give: (i: Unstamped, account?: string) => void) => void): Flown {
  server.recordOps = true;
  const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
  const pending: AppliedOp[] = [];
  let seq = 1_000_000;
  const out: Flown = { ticks: 0, islandDiffers: 0, misses: [], held: 0, followed: 0, sleeps: [], wakes: [], told: [], wokenByInput: [], asleepTicks: 0, restSeen: 0 };
  const holds = new Map<string, string | null>(server.members.map((m) => [m.vessel.id, m.vessel.hold?.kind ?? null]));
  for (let k = 0; k < ticks && out.misses.length < 5; k++) {
    drive(k, (i, account = PILOT) => {
      const x: IslandInput = { ...input(server.tick, i, account), seq: seq++ };
      server.applyInput(x);
      replica.applyInput(x);
    });
    // (A craft an input woke where the island stands - a stage command - was woken by the input both apply: no outcome of a step.)
    for (const m of server.members) {
      if (holds.get(m.vessel.id) === 'asleep' && m.vessel.hold?.kind !== 'asleep') {
        out.wokenByInput.push(`${m.vessel.id}@${server.tick}`);
        if (replica.member(m.vessel.id)?.vessel.hold?.kind === 'asleep') out.misses.push(`tick ${server.tick}: "${m.vessel.id}" woken by an input on the server, asleep on the replica`);
      }
      holds.set(m.vessel.id, m.vessel.hold?.kind ?? null);
    }
    const both = stepBoth(server, replica, pending);
    out.ticks++;
    for (const op of both.server.ops) {
      if (op.body.op !== 'outcome') continue;
      for (const o of op.body.outcomes) if (o === 'asleep' || o === 'awake') out.told.push(`${o}:${op.vesselId}@${op.tick}`);
    }
    if (!same(replicated(server), replicated(replica)) || server.hash() !== replica.hash()) out.islandDiffers++;
    for (const m of server.members) {
      const id = m.vessel.id;
      const r = replica.member(id);
      const was = holds.get(id) ?? null;
      if (m.vessel.hold?.kind === 'asleep' && was !== 'asleep') out.sleeps.push(`${id}@${server.tick}`);
      if (was === 'asleep' && m.vessel.hold?.kind !== 'asleep') out.wakes.push(`${id}@${server.tick}`);
      holds.set(id, m.vessel.hold?.kind ?? null);
      if (m.vessel.hold?.kind === 'asleep') out.asleepTicks++;
      if (!r) {
        out.misses.push(`tick ${server.tick}: "${id}" is no member of the replica`);
        continue;
      }
      // THE HOLD AT EVERY TICK: what the server decided for the craft at this tick, the replica has.
      if (r.vessel.hold?.kind !== m.vessel.hold?.kind || r.mode !== m.mode) out.misses.push(`tick ${server.tick}: "${id}" is ${m.vessel.hold?.kind ?? 'free'} (${m.mode}) on the server, ${r.vessel.hold ?? 'free'} (${r.mode}) on the replica`);
      if (server.tick % CONTROL !== 0) continue;
      if (m.vessel.hold === null) out.restSeen = Math.max(out.restSeen, m.vessel.restTimer);
      if (server.contactTolerance(id) !== null) {
        out.followed++;
        if (m.vessel.parts.length !== r.vessel.parts.length || legsOf(m.vessel) !== legsOf(r.vessel)) out.misses.push(`tick ${server.tick}: "${id}" is followed and of another shape on the replica`);
        continue;
      }
      out.held++;
      if (same(server.replicatedMember(id), replica.replicatedMember(id))) continue;
      const d: string[] = [];
      fieldsThatDiffer(m, r, id, d, 12);
      out.misses.push(`tick ${server.tick}: "${id}" is held to the bit and is not the replica's: ${d.join('; ') || 'an island item of its blob'}`);
    }
  }
  return out;
}

/** The law of the flight, and that every sleep and wake of the server was told by an outcome stamped with its tick. */
function holds(r: Flown): void {
  const line = JSON.stringify({ ...r, misses: r.misses.slice(0, 5) });
  expect(r.misses, line).toEqual([]);
  for (const x of r.sleeps) expect(r.told, line).toContain(`asleep:${x}`);
  for (const x of r.wakes) expect(r.told, line).toContain(`awake:${x}`);
}

describe("the review's relaunch: a touchdown, a stand of ten seconds, a lift-off - the replica is the server's island to the byte at every tick", () => {
  for (const by of ['the throttle', 'the stage command'] as const) {
    it(`lifted off by ${by}`, () => {
      const island = createIsland(s.deps, { id: 'land', tick: tick0, bodyId: 'moon', mode: 'authoritative' });
      island.add(lander('lander', 23.47, 1, tick0), { pilot: PILOT, attended: true });
      const r = fly(island, 22 * TPS, (k, give) => {
        if (k === 10 * TPS) {
          give({ kind: 'controls', vesselId: 'lander', controls: controls({ throttle: 1 }), sasHold: null });
          if (by === 'the stage command') give({ kind: 'command', vesselId: 'lander', command: { kind: 'stage' } });
        }
        if (k === 14 * TPS) give({ kind: 'controls', vesselId: island.seatOf(PILOT)!.vesselId, controls: controls({ throttle: 0 }), sasHold: null });
      });
      holds(r);
      expect(r.islandDiffers, `the island differs at ${r.islandDiffers} of ${r.ticks} ticks`).toBe(0);
      // It went through the request's state: a rest counted at control ticks, a sleep, a stand asleep, and a wake.
      expect(r.restSeen).toBeGreaterThan(1);
      // (Lifted off by the stage command, what the ascent stage leaves on the legs comes to rest in turn and sleeps too.)
      expect(r.sleeps[0]).toMatch(/^lander@/);
      expect(r.sleeps).toHaveLength(by === 'the throttle' ? 1 : 2);
      expect(r.asleepTicks).toBeGreaterThan(7 * TPS);
      // The throttle wakes it in the step (told by `awake` at its tick); the stage command where the island stands (the input).
      if (by === 'the throttle') expect([r.wakes.length, r.wokenByInput.length]).toEqual([1, 0]);
      else expect([r.wakes.length, r.wokenByInput.length]).toEqual([0, 1]);
    });
  }
});

describe('a craft at rest on its pad before a launch: every member the replica\'s at every control tick, its hold at every tick', () => {
  it('held by its clamps ten seconds, then the throttle and the stage command: lift-off', () => {
    const island = padScene(s).flight().island;
    const r = fly(island, 20 * TPS, (k, give) => {
      if (k !== 10 * TPS) return;
      const vesselId = island.seatOf(PILOT)!.vesselId;
      give({ kind: 'controls', vesselId, controls: controls({ throttle: 1 }), sasHold: null });
      give({ kind: 'command', vesselId, command: { kind: 'stage' } });
    });
    holds(r);
    expect(r.held).toBeGreaterThan(0);
  });
});

describe('a lander asleep when a second craft touches down beside it', () => {
  for (const apart of [12, 5]) {
    it(`the second set down ${apart} m from the first, 6 s after it`, () => {
      const island = createIsland(s.deps, { id: 'two', tick: tick0, bodyId: 'moon', mode: 'authoritative' });
      island.add(lander('first', 23.47, 1, tick0), { pilot: PILOT, attended: true });
      const radius = s.defs.bodies['moon']!.radius;
      const dLon = ((apart / (radius * Math.cos((0.67 * Math.PI) / 180))) * 180) / Math.PI;
      const r = fly(island, 16 * TPS, (k, give) => {
        if (k === 6 * TPS) give({ kind: 'add', vessel: encodeVessel(lander('second', 23.47 + dLon, 2, island.tick), { defsHash: hashLibrary(s.defs) }), bornTick: island.tick, admittedFromHead: null }, 'host');
      });
      holds(r);
      // Both asleep in the end, the first asleep when the second came. 12 m off nothing touches it. 5 m off the second's legs
      // strike the first's as it lands: A CONTACT WAKES A SLEEPER (request contact-docking-23 B; until then it slept on through
      // it) - the first woken at that tick, told by `awake` of it (`holds`), and asleep again before the second.
      expect(r.sleeps.map((x) => x.split('@')[0])).toEqual(apart === 12 ? ['first', 'second'] : ['first', 'first', 'second']);
      expect(r.wakes.map((x) => x.split('@')[0])).toEqual(apart === 12 ? [] : ['first']);
      expect(Number(r.sleeps[0]!.split('@')[1])).toBeLessThan(tick0 + 6 * TPS);
      // At 5 m the island followed the second through its contact with the first, and put it to sleep there.
      if (apart === 5) expect(r.followed).toBeGreaterThan(0);
    });
  }
});
