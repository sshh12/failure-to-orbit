/**
 * ONE ANSWER TO "WHERE IS BOB" (request universe-directory-51; review 2 of netcode-client, finding 1 (iii)): a second pilot's
 * attach taken round another pilot's undock or round a hard dock, on a SHARED host. At every pass end after the attach THE
 * DIRECTORY's WORD (`pilots.get('bob').vesselId`) AND THE ISLAND's SEAT ARE ONE FACT: the member the island seats him in, or,
 * while his seat waits in its queue for its stamp, the member it will be applied in (the one that holds the craft it names).
 *
 * THE SCENE: the mated pair of tests/unit/docking/dockSession.ts on the low orbit (Ann's crew ferry on the port of Bob's Atoll
 * core, both ports armed by their owners), entered by value; Ann seated at the helm. A pass every 12 ticks of up-time (a
 * shard's 100 ms): what is given between passes - Ann's undock, Bob's attach - is given where the clock stands, up to a pass
 * ahead of the island. Bob names the member that holds his craft as the server's island stands at his attach.
 *
 *   round Ann's undock   her undock stamped 24 ticks ahead of her clock; Bob's attach at every tick from 6 before its stamp to
 *                        14 after. FOUND ON 0f7237d8 (F24's probe): an attach taken before the directory followed the undock,
 *                        stamped after it (offsets +1 to +6), left the directory with Bob in ANN's ferry (the keeper rule:
 *                        the island held no seat of his at the undock) and the island with him in his station (it applies
 *                        a seat naming his craft where that craft is, contact-docking-23 item 1) - for the rest of the flight.
 *                        Cure: `PilotRec.seatCraft`, `lineage.undock` (switch `seat.pendingCraft`).
 *   round a hard dock    Ann undocks, holds off until both ports are ready, flies back (contact's inputAddress.test.ts pilot);
 *                        Bob's attach at every tick from 4 before the dock to 14 after. FOUND ON 0f7237d8: an attach to his
 *                        station alone named no craft; stamped at or after the dock (offsets +0 to +8) the island refused it
 *                        ('No vessel': the dock gave the station another id) while the directory, following the dock, seated
 *                        him in the assembly. Cure: a seat in a vessel of one craft names it (`sessions.seatCraftOf`, switch
 *                        `seat.oneCraft`).
 *
 * In the undock's flights both replicas (Ann's and Bob's) are the server's island at every control tick compared (the
 * replicated hash; a tick at which the server's queue holds the replica's OWN input stamped ahead is not compared: the client
 * keeps that input in its own list until its stamp, `ServerHashes`' 'settled'). Not in the dock's: the rig's replica solves no
 * contact (the client's harness holds the replicas there: tests/unit/client/seatSweep.test.ts).
 */
import { describe, expect } from 'vitest';
import type { ControlInputs } from '@/core/contracts/controls';
import type { DockingPortModuleDef } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { portFrame } from '@/sim/contact/capture';
import type { Island, IslandCommand, IslandInput, IslandMember } from '@/sim/island';
import { assembleVessel, seededCraftIds } from '@/sim/vessel';
import { armPort } from '@/sim/vessel/modules/dockingPortState';
import { FERRY_PORT, STATION_PORT, TANDEM, tandemLibrary } from '../unit/docking/dockSession';
import { EPOCH, TPS, world } from './fixtures';
import { hostRig, type HostRig } from './hostRig';
import { rule } from './mutation';
import { messagesOver } from './portRig';
import { Replica } from './replica';

/** A shard's pass, ticks of up-time. */
const PASS = 12;
/** Ann's undock is given at this tick of the flight, stamped UNDOCK_LEAD ticks ahead of her clock. */
const PRESS_AT = 30;
const UNDOCK_LEAD = 24;
/** Flown so long past the later of the event and the attach. */
const AFTER = 3 * TPS;

type Round = 'undock' | 'dock';

interface Flown {
  /** The undock's stamp, or the hard dock's tick. */
  eventTick: number;
  /** What did not hold, in words (empty: all of it held). */
  faults: string[];
  /** Where the directory and the island have Bob at the end. */
  end: string;
  /** Inputs the islands applied to another member than they named (the seat across the undock or the dock). */
  rebound: number;
}

const holding = (island: Island, craftId: string): IslandMember | null => island.members.find((m) => m.vessel.crafts.some((c) => c.craftId === craftId)) ?? null;
const clamp = (x: number): number => Math.max(-1, Math.min(1, x));

/** Where the islands have `accountId`: the member that seats him, else the member his queued seat will be applied in (the one holding the craft it names), else null. */
function islandWord(rg: HostRig, accountId: string): string | null {
  const hosted = [...rg.host.islands.values()];
  for (const h of hosted) {
    const s = h.island.seatOf(accountId);
    if (s) return s.vesselId;
  }
  for (const h of hosted) {
    const q = h.island.queued().find((x) => x.kind === 'seat' && x.accountId === accountId && x.aboard) as Extract<IslandInput, { kind: 'seat' }> | undefined;
    if (q) return q.craftId ? (holding(h.island, q.craftId)?.vessel.id ?? null) : q.vesselId;
  }
  return null;
}

/** A port of a member: its point, outward axis and the point's velocity in the island's frame, and its state. */
function portOf(m: IslandMember, craftId: string, instanceId: string): { p: Vec3; n: Vec3; v: Vec3; state: string } {
  const v = m.vessel;
  const part = v.parts.find((p) => p.instanceId === instanceId && v.crafts[p.craft]!.craftId === craftId)!;
  const f = portFrame(part, part.def.modules.find((x) => x.type === 'dockingPort') as DockingPortModuleDef);
  const arm = quat.rotate(v.q, f.pos);
  const state = (part.modules.find((x) => x.type === 'dockingPort') as { state: string } | undefined)?.state ?? 'none';
  return { p: v3.add(v.r, arm), n: quat.rotate(v.q, f.n), v: v3.add(v.v, v3.cross(quat.rotate(v.q, v.w), arm)), state };
}

/**
 * ANN BACK TO THE STATION after her undock (contact-docking's tests/unit/docking/inputAddress.test.ts): away, she holds 0.6 m off
 * until both ports are ready; back, she closes at 0.08 m/s along the station's port axis, the lateral held to nought by her
 * translation; captured, her levers neutral and her SAS off. Read off the server's island (her picture).
 */
class AnnBack {
  phase: 'away' | 'back' | 'captured' = 'away';
  private switched = false;
  act(island: Island, annCraft: string, bobCraft: string): { controls?: ControlInputs; commands: IslandCommand[] } {
    const out: { controls?: ControlInputs; commands: IslandCommand[] } = { commands: [] };
    const mine = holding(island, annCraft);
    const theirs = holding(island, bobCraft);
    if (!mine || !theirs || mine === theirs || this.phase === 'captured') return out;
    if (!this.switched) {
      this.switched = true;
      out.commands.push({ kind: 'sas', on: true }, { kind: 'rcs', on: true });
    }
    const a = portOf(theirs, bobCraft, STATION_PORT);
    const b = portOf(mine, annCraft, FERRY_PORT);
    const gap = v3.sub(b.p, a.p);
    const d = v3.dot(gap, a.n);
    const lat = v3.sub(gap, v3.scale(a.n, d));
    const rel = v3.sub(b.v, a.v);
    const closing = -v3.dot(rel, a.n);
    const latV = v3.sub(rel, v3.scale(a.n, -closing));
    if (this.phase === 'away' && d > 0.3 && a.state === 'ready' && b.state === 'ready') this.phase = 'back';
    const still: ControlInputs = { pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 0 };
    if (this.phase === 'back' && (b.state === 'soft' || b.state === 'hard')) {
      this.phase = 'captured';
      out.controls = still;
      out.commands.push({ kind: 'sas', on: false });
      return out;
    }
    const want = this.phase === 'away' ? Math.max(-0.1, Math.min(0.1, 0.25 * (d - 0.6))) : 0.08;
    const accel = v3.add(v3.scale(a.n, -2 * (want - closing)), v3.scale(v3.add(v3.scale(lat, 0.3), v3.scale(latV, 1.1)), -1));
    const q = mine.vessel.q;
    const along = (axis: Vec3): number => clamp(v3.dot(accel, quat.rotate(q, axis)) / 0.077);
    out.controls = { ...still, translate: { x: along({ x: 1, y: 0, z: 0 }), y: along({ x: 0, y: 1, z: 0 }), z: along({ x: 0, y: 0, z: 1 }) } };
    return out;
  }
}

/**
 * One flight: the pair, Ann seated; her undock; for the dock, her way back. `attachAt`: the live tick at which Bob's attach is
 * taken (null: none). The one fact is checked at every pass end after the attach.
 */
async function flight(round: Round, attachAt: number | null): Promise<Flown> {
  const { defs, system } = await world();
  // (Turned by 60 degrees for the dock: the file's mate is 60 degrees from a step of the type C port's roll, which a capture refuses.)
  const { lib } = tandemLibrary(defs, 'station', round === 'dock' ? 60 : 0);
  const rg = await hostRig(undefined, { padDuties: false, recordOps: true, shared: true }, { defs: lib, system, epochTick: EPOCH });
  const ids = seededCraftIds();
  const pair = assembleVessel(lib, TANDEM, { stagesAlreadyFired: 1, craft: { craftId: ids.next(TANDEM), joinedTick: rg.u.liveTick(), ids } });
  const [annCraft, bobCraft] = pair.crafts.map((c) => c.craftId) as [string, string];
  pair.crafts[0]!.ownerId = 'ann';
  pair.crafts[1]!.ownerId = 'bob';
  pair.r = { x: rg.leo, y: 0, z: 0 };
  pair.v = { x: 0, y: Math.sqrt(rg.mu / rg.leo), z: 0 };
  pair.q = quat.identity();
  pair.w = v3.zero();
  pair.hold = null;
  pair.surface = 'none';
  pair.anchor = null;
  for (const id of [FERRY_PORT, STATION_PORT]) armPort(pair, pair.parts.findIndex((p) => p.instanceId === id), true);
  rg.u.account('ann');
  rg.u.account('bob');
  rg.host.enter(pair, rg.earth, rg.u.liveTick());
  rg.seat('ann', pair.id);
  rg.u.connect('bob', 'BOB');
  const port = pair.parts.find((p) => p.instanceId === FERRY_PORT)!;
  const portKey = `${pair.crafts[port.craft]!.craftId}/${port.instanceId}`;
  const feed = messagesOver(rg.host, rg.u);
  // The server's replicated hash at its first report at a control tick, with the accounts whose inputs its queue holds then.
  const server = new Map<string, { hash: string; queued: Set<string> }>();
  rg.host.taps.push({
    advanced: (id) => {
      const h = rg.host.islands.get(id);
      if (!h || h.island.tick % 4 !== 0) return;
      const where = `${id}@${h.island.tick}`;
      if (!server.has(where)) server.set(where, { hash: h.island.replicatedHash(), queued: new Set(h.island.queued().map((x) => x.accountId)) });
    },
  });
  const ann = new Replica(rg, feed, 'ann');
  ann.cut = 'canonical';
  ann.hashes = new Map();
  let bob: Replica | null = null;
  if (round === 'undock') ann.sync();
  const pilot = round === 'dock' ? new AnnBack() : null;
  const out: Flown = { eventTick: -1, faults: [], end: '', rebound: 0 };
  const base = rg.time.upMs();
  let attached = false;
  let end = Infinity;
  for (let k = 1; k < 90 * TPS && rg.u.liveTick() < end; k++) {
    rg.time.advance(base + (k * 1000) / TPS + 0.001 - rg.time.upMs());
    const live = rg.u.liveTick();
    if (pilot && k > PRESS_AT && k % PASS === 0) {
      const h = rg.host.islandOfMember(rg.u.pilots.get('ann')!.vesselId!)!;
      const act = pilot.act(h.island, annCraft, bobCraft);
      const own = h.island.seatOf('ann')!.vesselId;
      for (const command of act.commands) ann.press({ kind: 'command', vesselId: own, command });
      if (act.controls) ann.press({ kind: 'controls', vesselId: own, controls: act.controls, sasHold: null });
    }
    if (k === PRESS_AT) {
      const stamp = live + UNDOCK_LEAD;
      ann.pressAt({ kind: 'command', vesselId: pair.id, command: { kind: 'undock', portId: portKey } }, stamp);
      if (round === 'undock') out.eventTick = stamp;
    }
    if (!attached && attachAt !== null && live >= attachAt) {
      attached = true;
      const named = holding(rg.host.islandOfMember(rg.u.pilots.get('ann')!.vesselId!)!.island, bobCraft)!.vessel.id;
      const answer = rg.u.attach('bob', named, null);
      expect(answer, `Bob's attach to "${named}" at live ${live}`).toMatchObject({ ok: true });
      rg.host.settle();
      if (round === 'undock') {
        bob = new Replica(rg, feed, 'bob');
        bob.cut = 'canonical';
        bob.hashes = new Map();
      }
    }
    if (k % PASS !== 0) continue;
    await rg.host.runAwaited({ upMs: rg.time.upMs() });
    if (round === 'undock') for (const r of [ann, bob]) r?.sync();
    if (round === 'dock' && out.eventTick < 0) {
      const docked = rg.events.find((e) => e.type === 'docked');
      if (docked) out.eventTick = Math.round(docked.ut * TPS);
    }
    if (out.eventTick >= 0 && (attachAt === null || attached)) end = Math.max(out.eventTick, attachAt ?? 0) + AFTER;
    if (!attached) continue;
    // THE ONE FACT.
    const dir = rg.u.pilots.get('bob')?.vesselId ?? null;
    const isl = islandWord(rg, 'bob');
    if (dir !== isl && out.faults.length < 3) out.faults.push(`at live ${live} the directory has Bob in ${JSON.stringify(dir)}, the island ${JSON.stringify(isl)}`);
  }
  const dir = rg.u.pilots.get('bob')?.vesselId ?? null;
  const isl = islandWord(rg, 'bob');
  out.end = `the directory ${JSON.stringify(dir)}, the island ${JSON.stringify(isl)}`;
  if (attachAt !== null && (dir === null || dir !== isl)) out.faults.push(`at the end ${out.end}: not seated in one vessel by both`);
  for (const h of rg.host.islands.values()) out.rebound += h.island.counters.inputs.rebound;
  for (const r of round === 'undock' ? [ann, bob] : []) {
    if (!r) continue;
    let compared = 0;
    for (const [where, hash] of r.hashes ?? []) {
      const s = server.get(where);
      if (hash === null || s === undefined || s.queued.has(r.accountId)) continue;
      compared++;
      if (s.hash !== hash) {
        out.faults.push(`${r.accountId}'s replica is not the server's island at ${where}`);
        break;
      }
    }
    if (compared < 40) out.faults.push(`${r.accountId}'s replica compared at ${compared} control ticks only`);
  }
  rg.host.dispose();
  return out;
}

/** The sweep: a reference flight without the attach (the event's tick), then one flight an offset. */
async function sweep(round: Round, from: number, to: number): Promise<void> {
  const ref = await flight(round, null);
  expect(ref.eventTick, `the ${round} of the reference flight`).toBeGreaterThan(0);
  const faults: string[] = [];
  let rebound = 0;
  for (let o = from; o <= to; o++) {
    const f = await flight(round, ref.eventTick + o);
    expect(f.eventTick, `offset ${o}: the ${round} where the reference had it`).toBe(ref.eventTick);
    rebound += f.rebound;
    for (const x of f.faults) faults.push(`offset ${o >= 0 ? '+' : ''}${o}: ${x}`);
  }
  expect(faults, faults.join('\n')).toEqual([]);
  // (The window was flown: attaches whose seat the island applied in another member than the one it named.)
  expect(rebound).toBeGreaterThan(0);
}

describe('one answer to "where is Bob" (request universe-directory-51): his attach round another pilot\'s undock and round a hard dock, on a shared host', () => {
  rule('seat.pendingCraft', "ROUND ANN's UNDOCK (Bob's attach from 6 ticks before her undock's stamp to 14 after, a pass every 12 ticks): at every pass end the directory has Bob where the island seats him, or will (his queued seat's craft); at the end both in his station; both replicas the island", () => sweep('undock', -6, 14), 300_000);
  rule('seat.oneCraft', 'ROUND A HARD DOCK (Ann back to the station; Bob\'s attach to his station from 4 ticks before the dock to 14 after): at every pass end the directory has Bob where the island seats him, or will; at the end both in the assembly', () => sweep('dock', -4, 14), 300_000);
});
