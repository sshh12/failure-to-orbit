/**
 * REQUEST contact-docking-23 ITEM 1 (builder 26; the lead's design on ruling 3(b) of netcode-client-17, review 2 of
 * netcode-client's finding 2): A PILOT'S INPUT IS HERS, NOT A VESSEL ID'S. The island applies it AT ITS STAMP to the member that
 * THEN holds what she sits in (`IslandImpl.addressOf`): a command, her levers and her reference to the member her seat is in; a
 * seat naming a craft to the member that holds the craft - however the craft's id changed between her press, the server's take
 * and the stamp (an undock, a hard dock). The same code on the server's island and in every replica: neither translates an id.
 * Until this request the island resolved the id the input named: a press in the gap was refused at its stamp ('No vessel', 'Not
 * aboard this vessel'), without a word, and the server (which names the craft by her seat when it takes the input) and her
 * replica (which names it by her picture's id at her press) applied one input to two islands.
 *
 * THE CASE, AT THE ISLAND'S LEVEL (a server, authoritative and recording, and the package's island-level replica, decoded from
 * the server's start and given the server's operations at their stamps, `stepBoth`'s rule):
 *  - THE REVIEW'S FLIGHTS - THE TWO-PILOT DOCK: Bob ('pilot-b') at the helm of his station, Ann ('pilot-a') at the helm of her
 *    ferry, its port meeting the station's side port. Capture, hard dock, a stay of 2 s, HER UNDOCK, she backs away and holds
 *    while the ports cool down, flies back by her translation, capture, hard dock, a stay, HER UNDOCK again, 3 s on - four
 *    changes of the craft's ids (two made by the server's contact, two by her command). Bob gives his lights, fine control, RCS
 *    and SAS every 3, 5, 7 and 11 control ticks; Ann her levers at every control tick she flies, her SAS and her undocks. EVERY
 *    INPUT IS TAKEN AT T AND STAMPED T + n, n = 0, 1, 4, 12, 30, AND NAMES THE VESSEL ITS PILOT BELIEVED AT HER PRESS, `LAG`
 *    ticks before the take (the seat's member as it stood then: her picture's id). In ONE WORD the server and the replica are
 *    given that same input; in TWO WORDS (what the review saw on the wire) the server's copy names the craft by her seat at its
 *    take, her replica's by her picture at her press.
 *    THE LAW: the replica the server's island TO THE BYTE AT EVERY TICK (two words: every member and every seat at every tick,
 *    the whole island wherever the two queues are one - the stated id is the sender's belief, in the bytes until the next
 *    protocol step); every command answered at its stamp; Bob's switches on the member his seat is in what he last said, at every
 *    tick; nothing refused (`InputCounters.refusedAtStamp` 0, at once nothing); and the gap flown (`rebound` above 0).
 *  - THE SEAT's SWEEP: Bob's attach to his station (the universe's `seat` input naming his craft) taken at every tick offset round
 *    Ann's undock and round the hard dock, naming the vessel as it stood at the take and stamped `SEAT_LEAD` later: his seat is
 *    applied, on both sides, in the member that holds his craft.
 *  - A PILOT WHO LEAVES BETWEEN A COMMAND's TAKE AND ITS STAMP: refused 'Not aboard this vessel' on both sides, and counted.
 * RED BEFORE (src/sim as 7a2cd117's): the commands of the gap refused at their stamp (one word: lost on both sides; two words: the
 * server applies what the replica refuses - the review's lights, wrong to the flight's end).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { ControlInputs } from '@/core/contracts/controls';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { portFrame } from '@/sim/contact/capture';
import { decodeIsland, ISLAND_CODEC_VERSION, type AppliedOp, type CommandOutcome, type Island, type IslandCommand, type IslandInput, type IslandMember } from '@/sim/island';
import { encodeIsland } from '@/sim/island/codec';
import type { IslandImpl } from '@/sim/island/island';
import type { DockingPortModuleDef } from '@/core/contracts/defs';
import { applyStamped, controls, islandAt, loadLibrary, PILOT, replicaAgrees, setup, type Setup } from '../sim-island/helpers';
import { arm, meet, middle } from './dockScenes';
import { craft, FERRY, lowOrbit, STATION } from './scenes';

const TPS = 120;
const CONTROL = 4;
const ANN = PILOT;
const BOB = 'pilot-b';
/** Her picture's id at her press: so many ticks before the server takes the input (a round trip of 150 ms). */
const LAG = 18;
/** The universe stamps an attach so far ahead of the island in the seat's sweep (the server's lead). */
const SEAT_LEAD = 8;
const STATION_PORT = 'sc-c-port-1';
const FERRY_PORT = 'sc-port';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

const replicated = (i: Island): Uint8Array => encodeIsland(i as IslandImpl, false, ISLAND_CODEC_VERSION, 'replicated');
const same = (x: Uint8Array | null, y: Uint8Array | null): boolean => x !== null && y !== null && x.length === y.length && x.every((b, k) => b === y[k]);
const holding = (island: Island, craftId: string): IslandMember | null => island.members.find((m) => m.vessel.crafts.some((c) => c.craftId === craftId)) ?? null;
const clamp = (x: number): number => Math.max(-1, Math.min(1, x));

/** The station (Bob at its helm; `bobAboard` false: nobody in it) and the ferry (Ann at hers), the ferry's port meeting the station's side port 5 cm off, closing in the middle of the band. */
function twoPilots(bobAboard = true): Island {
  const orbit = lowOrbit(s.defs, 'earth', 400e3);
  const island = islandAt(s, 'earth');
  const station = craft(s.defs, STATION, 'station', orbit, v3.zero());
  const ferry = craft(s.defs, FERRY, 'visitor', orbit, { x: 0, y: 0, z: 40 });
  const pa = arm(station, STATION_PORT);
  const pb = arm(ferry, FERRY_PORT);
  meet(station, pa, ferry, pb, middle(pa, pb));
  island.add(station, bobAboard ? { pilot: BOB, attended: true } : {});
  island.add(ferry, { pilot: ANN, attended: true });
  island.recordOps = true;
  return island;
}

/** A port of a member: its point, outward axis and the point's velocity in the island's frame, and its state. */
function port(m: IslandMember, craftId: string, instanceId: string): { p: Vec3; n: Vec3; v: Vec3; state: string } | null {
  const v = m.vessel;
  const i = v.parts.findIndex((p) => p.instanceId === instanceId && v.crafts[p.craft]!.craftId === craftId);
  if (i < 0) return null;
  const part = v.parts[i]!;
  const f = portFrame(part, part.def.modules.find((x) => x.type === 'dockingPort') as DockingPortModuleDef);
  const arm = quat.rotate(v.q, f.pos);
  const state = (part.modules.find((x) => x.type === 'dockingPort') as { state: string } | undefined)?.state ?? 'none';
  return { p: v3.add(v.r, arm), n: quat.rotate(v.q, f.n), v: v3.add(v.v, v3.cross(quat.rotate(v.q, v.w), arm)), state };
}

type Phase = 'meet' | 'stay' | 'away' | 'back' | 'captured' | 'stay2' | 'coast' | 'done';
interface Act {
  controls?: ControlInputs;
  commands: IslandCommand[];
}

/**
 * ANN, AT HER FERRY'S HELM (read off the island as it stands: her picture). Her SAS at the start; at the hard dock a stay of 2 s
 * and her undock; away, she brakes to hold 0.6 m off until both ports are ready again (their cooldown); back, she closes at
 * 0.08 m/s along the station's port axis, its lateral offset and speed held to nought by her translation; captured, her levers
 * neutral; at the second hard dock a stay and her undock again; then 3 s and the flight is over.
 */
class Ann {
  phase: Phase = 'meet';
  phases: string[] = [];
  /** Her last measures, a second apart, while she flies (what a flight that never docks again says of itself). */
  trace: string[] = [];
  private since = 0;
  private sasAfterUndock = false;
  private go(p: Phase, k: number): void {
    this.phase = p;
    this.since = k;
    this.phases.push(`${p}@${k}`);
  }
  act(island: Island, k: number): Act {
    const out: Act = { commands: [] };
    if (k === 0) out.commands.push({ kind: 'sas', on: true });
    const mine = holding(island, 'visitor');
    const theirs = holding(island, 'station');
    if (!mine || !theirs) return out;
    const docked = mine === theirs;
    const a = port(theirs, 'station', STATION_PORT)!;
    const b = port(mine, 'visitor', FERRY_PORT)!;
    switch (this.phase) {
      case 'meet':
      case 'captured':
        if (docked && b.state === 'hard') this.go(this.phase === 'meet' ? 'stay' : 'stay2', k);
        return out;
      case 'stay':
      case 'stay2':
        if (k - this.since >= 2 * TPS) {
          out.commands.push({ kind: 'undock', portId: `visitor/${FERRY_PORT}` });
          this.sasAfterUndock = false;
          this.go(this.phase === 'stay' ? 'away' : 'coast', k);
        }
        return out;
      case 'coast':
        if (k - this.since >= 3 * TPS + 60) this.go('done', k);
        return out;
      case 'done':
        return out;
      default:
        break;
    }
    // AWAY AND BACK (her undock applied: two members). Her SAS and her RCS on her own ferry, once (it left the assembly with
    // the assembly's switches, which are Bob's at its helm).
    if (docked) return out;
    if (!this.sasAfterUndock) {
      this.sasAfterUndock = true;
      out.commands.push({ kind: 'sas', on: true }, { kind: 'rcs', on: true });
    }
    const gap = v3.sub(b.p, a.p);
    const d = v3.dot(gap, a.n);
    const lat = v3.sub(gap, v3.scale(a.n, d));
    const rel = v3.sub(b.v, a.v);
    const closing = -v3.dot(rel, a.n);
    const latV = v3.sub(rel, v3.scale(a.n, -closing));
    if (this.phase === 'away' && d > 0.3 && a.state === 'ready' && b.state === 'ready') this.go('back', k);
    if (this.phase === 'back' && (b.state === 'soft' || b.state === 'hard')) {
      // (Captured: her levers neutral and her SAS off, so the latches draw the two into line - the reviewer's pilot.)
      this.go('captured', k);
      out.controls = controls();
      out.commands.push({ kind: 'sas', on: false });
      return out;
    }
    if (k % TPS < CONTROL) {
      const angle = (Math.acos(Math.max(-1, Math.min(1, -v3.dot(a.n, b.n)))) * 180) / Math.PI;
      this.trace.push(`${this.phase}@${k}: d ${d.toFixed(3)} lat ${v3.len(lat).toFixed(3)} closing ${closing.toFixed(3)} latV ${v3.len(latV).toFixed(3)} angle ${angle.toFixed(2)} ports ${a.state}/${b.state}`);
      if (this.trace.length > 12) this.trace.shift();
    }
    const want = this.phase === 'away' ? Math.max(-0.1, Math.min(0.1, 0.25 * (d - 0.6))) : 0.08;
    // The acceleration she asks for, in the island's axes: along the station's port axis toward it, and against the lateral offset.
    const accel = v3.add(v3.scale(a.n, -2 * (want - closing)), v3.scale(v3.add(v3.scale(lat, 0.3), v3.scale(latV, 1.1)), -1));
    const q = mine.vessel.q;
    const AMAX = 0.077;
    out.controls = controls({
      translate: {
        x: clamp(v3.dot(accel, quat.rotate(q, { x: 1, y: 0, z: 0 })) / AMAX),
        y: clamp(v3.dot(accel, quat.rotate(q, { x: 0, y: 1, z: 0 })) / AMAX),
        z: clamp(v3.dot(accel, quat.rotate(q, { x: 0, y: 0, z: 1 })) / AMAX),
      },
    });
    return out;
  }
}

/** BOB, AT HIS STATION's HELM: his lights, SAS, RCS and fine control at his first turn; then his lights at every turn, and one of fine control, RCS and SAS in turn, each three turns on and three off. */
function bob(turn: number): IslandCommand[] {
  if (turn === 0) return [{ kind: 'lights' }, { kind: 'sas', on: true }, { kind: 'rcs', on: true }, { kind: 'fineControl', on: true }];
  const on = Math.floor(turn / 3) % 2 === 0;
  const which = turn % 3;
  return [{ kind: 'lights' }, which === 0 ? { kind: 'fineControl', on } : which === 1 ? { kind: 'rcs', on } : { kind: 'sas', on }];
}

/** Bob's switches as he last said them (`stamp`: the tick each was applied at) and as the member his seat is in has them. */
interface Said {
  stamp: number;
  command: IslandCommand;
}
function bobsSwitches(said: readonly Said[], tick: number): { lit: boolean; sas: boolean | null; rcs: boolean | null; fine: boolean | null } {
  let lit = false;
  let sas: boolean | null = null;
  let rcs: boolean | null = null;
  let fine: boolean | null = null;
  for (const x of said) {
    if (x.stamp >= tick) continue;
    const c = x.command;
    if (c.kind === 'lights') lit = !lit;
    else if (c.kind === 'sas') sas = c.on;
    else if (c.kind === 'rcs') rcs = c.on;
    else if (c.kind === 'fineControl') fine = c.on;
  }
  return { lit, sas, rcs, fine };
}
function switchesOf(island: Island, account: string, craftId: string): { lit: boolean; sas: boolean; rcs: boolean; fine: boolean } | null {
  const seat = island.seatOf(account);
  const m = seat ? island.member(seat.vesselId) : null;
  if (!m) return null;
  const v = m.vessel;
  let lamps = 0;
  let lit = false;
  for (const p of v.parts) {
    if (v.crafts[p.craft]!.craftId !== craftId) continue;
    for (const x of p.modules) {
      if (x.type !== 'light') continue;
      lamps++;
      if (x.on) lit = true;
    }
  }
  return { lit: lamps > 0 ? lit : v.lightsOn, sas: v.sas.enabled, rcs: v.rcsEnabled, fine: v.fineControl };
}

/**
 * THE REPLICA AGAINST ITS SERVER AT A TICK (the package's law): both pilots' seats the server's; the queue the server's (two
 * words: but for the ids its inputs state - the sender's belief, in the bytes until the next protocol step); where the queues are
 * one and the server follows no member through a contact, THE WHOLE ISLAND TO THE BYTE (its replicated bytes and its hash). Through
 * a capture the server follows the pair (a replica solves no contact, and is told such a member when it leaves the tolerances):
 * then every member it holds to the bit is the replica's to the bit at every tick, a followed one has the same parts, and at every
 * control tick `replicaAgrees` (the followed within the reconciliation tolerances). `whole`: set when the island was compared
 * whole. Null: it holds.
 */
function lawOf(server: Island, replica: Island, words: 'one' | 'two', whole: { n: number }): string | null {
  for (const who of [ANN, BOB]) if (JSON.stringify(server.seatOf(who)) !== JSON.stringify(replica.seatOf(who))) return `${who}'s seat is ${JSON.stringify(replica.seatOf(who))} on the replica, ${JSON.stringify(server.seatOf(who))} on the server`;
  const queue = (i: Island, ids: boolean): string => JSON.stringify(i.queued().map((x) => (ids || !('vesselId' in x) ? x : { ...x, vesselId: '' })));
  const one = queue(server, true) === queue(replica, true);
  if (!one && (words === 'one' || queue(server, false) !== queue(replica, false))) return `the queues differ: ${queue(replica, true)} on the replica, ${queue(server, true)} on the server`;
  const followed = server.members.some((m) => server.contactTolerance(m.vessel.id) !== null);
  if (one && !followed) {
    whole.n++;
    return same(replicated(server), replicated(replica)) && server.hash() === replica.hash() ? null : "the island is not the server's to the byte";
  }
  if (server.members.length !== replica.members.length) return `${replica.members.length} members on the replica, ${server.members.length} on the server`;
  for (const m of server.members) {
    const id = m.vessel.id;
    const r = replica.member(id);
    if (!r) return `"${id}" is no member of the replica`;
    if (server.contactTolerance(id) !== null ? r.vessel.parts.length !== m.vessel.parts.length : !same(server.replicatedMember(id), replica.replicatedMember(id))) return `"${id}" is not the replica's`;
  }
  return one && server.tick % CONTROL === 0 ? replicaAgrees(server, replica) : null;
}

interface Flown {
  ticks: number;
  phases: string[];
  /** Ann's last measures while she flew (`Ann.trace`). */
  trace: string[];
  /** What breaks the law, each with its tick (at most a few). */
  misses: string[];
  /** Ticks at which the replica was not the server's (`lawOf`), and ticks at which the island was compared whole, to the byte. */
  differs: number;
  wholeTicks: number;
  commandsGiven: number;
  commandsAnswered: number;
  bobPresses: number;
  /** The server's and the replica's `InputCounters` at the end, and the inputs refused at once on either. */
  server: { rebound: number; refusedAtStamp: number };
  replica: { rebound: number; refusedAtStamp: number };
  refusedAtOnce: number;
}

/**
 * THE FLIGHT: the two-pilot dock, every input taken at the tick the server stands at and stamped `n` later. One word: the server
 * and the replica given the input naming the vessel its pilot believed at her press (`LAG` ticks before); two words: the
 * server's copy naming the vessel her seat is in at the take.
 */
function fly(n: number, period: number, words: 'one' | 'two'): Flown {
  const server = twoPilots();
  const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
  const pending: AppliedOp[] = [];
  const ann = new Ann();
  const whole = { n: 0 };
  const out: Flown = { ticks: 0, phases: ann.phases, trace: ann.trace, misses: [], differs: 0, wholeTicks: 0, commandsGiven: 0, commandsAnswered: 0, bobPresses: 0, server: { rebound: 0, refusedAtStamp: 0 }, replica: { rebound: 0, refusedAtStamp: 0 }, refusedAtOnce: 0 };
  const seatAt: { [account: string]: string | null }[] = [];
  const given = new Map<string, IslandCommand>();
  const answered = new Set<string>();
  const said: Said[] = [];
  let seq = 0;
  let turn = 0;
  const miss = (x: string): void => {
    if (out.misses.length < 6) out.misses.push(x);
  };
  const note = (outcomes: readonly CommandOutcome[]): void => {
    for (const c of outcomes) {
      const key = `${c.accountId}#${c.seq}`;
      if (!given.has(key)) continue;
      answered.add(key);
      if (!c.ok) miss(`tick ${c.tick}: ${key} (${given.get(key)!.kind}) answered ${c.reason ?? 'not ok'}`);
    }
  };
  const give = (k: number, account: string, body: (vesselId: string) => IslandInput): void => {
    const press = seatAt[Math.max(0, k - LAG)]![account] ?? seatAt[k]![account]!;
    const take = seatAt[k]![account]!;
    const x = body(press);
    const y = words === 'one' ? x : { ...x, vesselId: take };
    const a = server.applyInput(y);
    const b = replica.applyInput(x);
    if (!a.accepted || !b.accepted) {
      out.refusedAtOnce++;
      miss(`tick ${server.tick}: ${account}'s ${x.kind} for ${x.tick} refused when given (${a.reason ?? 'accepted'} | ${b.reason ?? 'accepted'})`);
    }
    if (a.outcome) note([a.outcome]);
  };
  // (When Ann's flight is over nobody presses any more, and it is flown on past the last stamp: every input given comes due.)
  let drain = n + 2;
  for (let k = 0; k < 60 * TPS && (ann.phase !== 'done' || drain-- > 0); k++) {
    const T = server.tick;
    seatAt.push({ [ANN]: server.seatOf(ANN)?.vesselId ?? null, [BOB]: server.seatOf(BOB)?.vesselId ?? null });
    if (T % CONTROL === 0 && ann.phase !== 'done') {
      const act = ann.act(server, k);
      const stamp = T + n;
      if (act.controls) {
        const c = act.controls;
        give(k, ANN, (vesselId) => ({ kind: 'controls', vesselId, controls: c, sasHold: null, tick: stamp, accountId: ANN, seq: ++seq }));
      }
      for (const command of act.commands) {
        const q = ++seq;
        given.set(`${ANN}#${q}`, command);
        give(k, ANN, (vesselId) => ({ kind: 'command', vesselId, command, tick: stamp, accountId: ANN, seq: q }));
      }
      const c = T / CONTROL;
      if (k >= 2 * CONTROL && (turn === 0 || c % period === 0)) {
        for (const command of bob(turn)) {
          const q = ++seq;
          given.set(`${BOB}#${q}`, command);
          said.push({ stamp, command });
          if (command.kind === 'lights') out.bobPresses++;
          give(k, BOB, (vesselId) => ({ kind: 'command', vesselId, command, tick: stamp, accountId: BOB, seq: q }));
        }
        turn++;
      }
    }
    const report = server.step();
    for (const op of report.ops) pending.push(op);
    note(report.commands);
    applyStamped(replica, pending);
    replica.step();
    applyStamped(replica, pending);
    out.ticks++;
    // THE REPLICA IS THE SERVER'S, AT EVERY TICK.
    const why = lawOf(server, replica, words, whole);
    if (why !== null) {
      out.differs++;
      miss(`tick ${server.tick}: ${why}`);
    }
    // BOB'S SWITCHES ARE WHAT HE LAST SAID, on the member his seat is in.
    const want = bobsSwitches(said, server.tick);
    const has = switchesOf(server, BOB, 'station');
    if (has === null) miss(`tick ${server.tick}: Bob has no seat`);
    else if (has.lit !== want.lit || (want.sas !== null && has.sas !== want.sas) || (want.rcs !== null && has.rcs !== want.rcs) || (want.fine !== null && has.fine !== want.fine)) {
      miss(`tick ${server.tick}: Bob's switches on "${server.seatOf(BOB)!.vesselId}" are ${JSON.stringify(has)}, he said ${JSON.stringify(want)}`);
    }
  }
  out.wholeTicks = whole.n;
  out.commandsGiven = given.size;
  out.commandsAnswered = answered.size;
  for (const key of given.keys()) if (!answered.has(key)) miss(`${key} (${given.get(key)!.kind}) never answered: refused at its stamp`);
  const counts = (i: Island): { rebound: number; refusedAtStamp: number } => ({ rebound: i.counters.inputs.rebound, refusedAtStamp: i.counters.inputs.refusedAtStamp });
  out.server = counts(server);
  out.replica = counts(replica);
  return out;
}

describe("the review's flights at the island's level: the two-pilot dock, every input queued n ticks ahead and named as its pilot believed at her press", () => {
  for (const words of ['one', 'two'] as const) {
    for (const n of [0, 1, 4, 12, 30]) {
      it(`${words === 'one' ? 'ONE WORD (the server and the replica given the same input)' : "TWO WORDS (the server's at its take, hers at her press)"}, n = ${n}: Bob every 3, 5, 7 and 11 control ticks - the replica the server's, every command answered and applied where her seat is, nothing refused, the gap flown`, () => {
        for (const period of [3, 5, 7, 11]) {
          const r = fly(n, period, words);
          const line = `period ${period}: ${JSON.stringify(r)}`;
          expect(r.misses, line).toEqual([]);
          expect(r.differs, line).toBe(0);
          expect(r.commandsAnswered, line).toBe(r.commandsGiven);
          // The flight went through the four changes of its ids: capture, hard dock, her undock, back, capture, hard dock, her undock.
          expect(r.phases.map((p) => p.split('@')[0]), line).toEqual(['stay', 'away', 'back', 'captured', 'stay2', 'coast', 'done']);
          expect([r.server.refusedAtStamp, r.replica.refusedAtStamp, r.refusedAtOnce], line).toEqual([0, 0, 0]);
          // THE GAP WAS FLOWN: inputs that named another member than the one their pilot's seat was in at the stamp - her press's
          // word on both sides (one word), on her replica (two words: the server's word names her seat's member at its take, and
          // rebounds only where an id changes within the n ticks to the stamp).
          if (words === 'one') expect(r.server.rebound, line).toBe(r.replica.rebound);
          expect(r.replica.rebound, line).toBeGreaterThan(0);
          expect(r.bobPresses, line).toBeGreaterThan(10);
        }
      });
    }
  }
});

/** One tick of the server and its replica (`stepBoth`'s rule, its operations kept in `pending`). */
function tickBoth(server: Island, replica: Island, pending: AppliedOp[]): ReturnType<Island['step']> {
  const report = server.step();
  for (const op of report.ops) pending.push(op);
  applyStamped(replica, pending);
  replica.step();
  applyStamped(replica, pending);
  return report;
}

interface SeatFlight {
  server: Island;
  replica: Island;
  /** The flight's tick (`k`) whose step made the hard dock, and the one at which Ann undocked (null: she did not). */
  kDocked: number;
  kUndocked: number | null;
  /** What Bob's attach named, and its stamp. */
  named: string;
  stamp: number;
}

/**
 * A FLIGHT OF THE SEAT's SWEEP: Ann at her ferry's helm, the station nobody's; their ports meet and dock; with `undock`, 2 s after
 * the hard dock Ann undocks (given to both where they stand). At the flight's tick `attachK` Bob's attach is given to both - the
 * universe's `seat`, aboard, naming his craft ('station') and the member that held it `LAG` ticks before (the directory's record
 * of it), stamped `SEAT_LEAD` ticks on. Flown to `end`.
 */
function seatFlight(attachK: number | null, undock: boolean, end: number): SeatFlight {
  const server = twoPilots(false);
  const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
  const pending: AppliedOp[] = [];
  const held: string[] = [];
  const out: SeatFlight = { server, replica, kDocked: -1, kUndocked: null, named: '', stamp: -1 };
  for (let k = 0; k < end; k++) {
    held.push(holding(server, 'station')!.vessel.id);
    if (undock && out.kDocked >= 0 && out.kUndocked === null && k === out.kDocked + 2 * TPS) {
      const x: IslandInput = { kind: 'command', vesselId: server.seatOf(ANN)!.vesselId, command: { kind: 'undock', portId: `visitor/${FERRY_PORT}` }, tick: server.tick, accountId: ANN, seq: 1 };
      expect(server.applyInput(x).outcome?.ok).toBe(true);
      expect(replica.applyInput(x).outcome?.ok).toBe(true);
      out.kUndocked = k;
    }
    if (k === attachK) {
      out.named = held[Math.max(0, k - LAG)]!;
      out.stamp = server.tick + SEAT_LEAD;
      const x: IslandInput = { kind: 'seat', vesselId: out.named, aboard: true, craftId: 'station', tick: out.stamp, accountId: BOB, seq: 2 };
      expect([server.applyInput(x).accepted, replica.applyInput(x).accepted]).toEqual([true, true]);
    }
    const report = tickBoth(server, replica, pending);
    if (out.kDocked < 0 && report.events.some((e) => e.type === 'docked')) out.kDocked = k;
  }
  return out;
}

describe("the seat's sweep: a second pilot's attach at every tick round the other pilot's undock and round a hard dock", () => {
  for (const round of ['the hard dock', "Ann's undock"] as const) {
    it(`round ${round}: taken from ${SEAT_LEAD + 2} ticks before it to ${LAG + 2} after, naming the member that held his craft ${LAG} ticks before the take, stamped ${SEAT_LEAD} after it - his seat is applied, on both sides, in the member that holds his craft`, () => {
      const plain = seatFlight(null, true, 1200);
      const at = round === 'the hard dock' ? plain.kDocked + 1 : plain.kUndocked!;
      expect(plain.kDocked).toBeGreaterThan(0);
      let rebound = 0;
      const lines: string[] = [];
      for (let o = -(SEAT_LEAD + 2); o <= LAG + 2; o++) {
        const f = seatFlight(at + o, round !== 'the hard dock', at + o + SEAT_LEAD + 12);
        for (const island of [f.server, f.replica]) {
          const seat = island.seatOf(BOB);
          const his = holding(island, 'station')!;
          const line = `offset ${o}: named "${f.named}", stamped ${f.stamp}; ${island === f.server ? 'server' : 'replica'} at ${island.tick}: his seat ${JSON.stringify(seat && { vesselId: seat.vesselId, craftId: seat.craftId })}, his craft in "${his.vessel.id}"`;
          expect(seat, line).not.toBeNull();
          expect([seat!.vesselId, seat!.craftId], line).toEqual([his.vessel.id, 'station']);
          expect(island.counters.inputs.refusedAtStamp, line).toBe(0);
          if (island === f.server) {
            rebound += island.counters.inputs.rebound;
            if (island.counters.inputs.rebound > 0) lines.push(line);
          }
        }
        expect(f.replica.counters.inputs.rebound).toBe(f.server.counters.inputs.rebound);
        while (f.server.tick % CONTROL !== 0) tickBoth(f.server, f.replica, []);
        expect(replicaAgrees(f.server, f.replica), `offset ${o}`).toBeNull();
      }
      // The window flown: attaches that named a member gone at their stamp (the station renamed into the assembly, the assembly
      // divided), applied where his craft was.
      expect(rebound, lines.join('\n')).toBeGreaterThan(0);
    });
  }
});

describe('`Island.queued()` (request contact-docking-22 item 1)', () => {
  it('the inputs the island holds for a later tick, in the order it will apply them (tick, account, sequence), a new array at every call; an input applied at once is never there; those of a tick leave it when the island applies them', () => {
    const island = twoPilots();
    const T = island.tick;
    const given: IslandInput[] = [
      { kind: 'command', vesselId: 'station', command: { kind: 'lights' }, tick: T + 9, accountId: BOB, seq: 5 },
      { kind: 'controls', vesselId: 'visitor', controls: controls({ pitch: 0.5 }), sasHold: null, tick: T + 3, accountId: ANN, seq: 7 },
      { kind: 'command', vesselId: 'visitor', command: { kind: 'lights' }, tick: T + 3, accountId: ANN, seq: 6 },
      { kind: 'command', vesselId: 'station', command: { kind: 'rcs', on: false }, tick: T + 3, accountId: BOB, seq: 1 },
    ];
    for (const x of given) expect(island.applyInput(x)).toEqual({ appliedTick: x.tick, accepted: true });
    // At once: applied in the call, never queued.
    expect(island.applyInput({ kind: 'command', vesselId: 'visitor', command: { kind: 'fineControl', on: true }, tick: T, accountId: ANN, seq: 8 }).outcome?.ok).toBe(true);
    const order = (i: Island): string[] => i.queued().map((x) => `${x.tick - T}:${x.accountId}#${x.seq}`);
    expect(order(island)).toEqual([`3:${ANN}#6`, `3:${ANN}#7`, `3:${BOB}#1`, `9:${BOB}#5`]);
    expect(island.queued()).not.toBe(island.queued());
    // The island's bytes hold the same queue: a decoded island reads it alike.
    expect(order(decodeIsland(s.deps, island.encode()))).toEqual(order(island));
    for (let k = 0; k < 4; k++) island.step();
    expect(order(island)).toEqual([`9:${BOB}#5`]);
    for (let k = 0; k < 6; k++) island.step();
    expect(island.queued()).toEqual([]);
  });
});

describe("a pilot who leaves between a command's take and its stamp", () => {
  it("his command is refused at its stamp on both sides and counted (`refusedAtStamp`), nothing of it applied; given where he has no seat, refused at once for the reason it always was ('Not aboard this vessel', a helm's command 'Not at the helm')", () => {
    const server = twoPilots();
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    for (let k = 0; k < 40; k++) tickBoth(server, replica, pending);
    const lit = switchesOf(server, BOB, 'station')!.lit;
    const T = server.tick;
    const lights: IslandInput = { kind: 'command', vesselId: 'station', command: { kind: 'lights' }, tick: T + 8, accountId: BOB, seq: 1 };
    expect([server.applyInput(lights).accepted, replica.applyInput(lights).accepted]).toEqual([true, true]);
    for (let k = 0; k < 3; k++) tickBoth(server, replica, pending);
    const leave: IslandInput = { kind: 'seat', vesselId: server.seatOf(BOB)!.vesselId, aboard: false, tick: server.tick, accountId: BOB, seq: 2 };
    expect([server.applyInput(leave).accepted, replica.applyInput(leave).accepted]).toEqual([true, true]);
    let answered = 0;
    for (let k = 0; k < 8; k++) answered += tickBoth(server, replica, pending).commands.length;
    for (const island of [server, replica]) {
      expect(island.seatOf(BOB)).toBeNull();
      expect(island.counters.inputs.refusedAtStamp).toBe(1);
      const station = holding(island, 'station')!.vessel;
      const lamps = station.parts.filter((p) => station.crafts[p.craft]!.craftId === 'station').flatMap((p) => p.modules.filter((x) => x.type === 'light' && x.on));
      expect(lamps.length > 0 || (station.crafts.length === 1 && station.lightsOn)).toBe(lit);
    }
    // (A refused queued command leaves no word: the advance answered none.)
    expect(answered).toBe(0);
    for (const island of [server, replica]) {
      expect(island.applyInput({ kind: 'command', vesselId: 'station', command: { kind: 'lights' }, tick: island.tick, accountId: BOB, seq: 3 }).reason).toBe('Not aboard this vessel');
      expect(island.applyInput({ kind: 'command', vesselId: 'station', command: { kind: 'sas', on: true }, tick: island.tick, accountId: BOB, seq: 4 }).reason).toBe('Not at the helm');
      // (Refused at once: its caller has the refusal - not counted at a stamp.)
      expect(island.counters.inputs.refusedAtStamp).toBe(1);
    }
    while (server.tick % CONTROL !== 0) tickBoth(server, replica, pending);
    expect(replicaAgrees(server, replica)).toBeNull();
  });
});
