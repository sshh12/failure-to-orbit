/**
 * DOCKING OVER THE WIRE: THE NETWORK SESSION TELLS THE STORY A LOCAL SESSION TELLS (review 1 of netcode-client,
 * finding 4, with the lead's word after contact-docking's e6726150 and 2206abb1; request server-persistence-14).
 *
 * The scene is tests/unit/docking/dockSession.ts': a crew ferry mated port to port to a target in low orbit, the
 * pilot in the ferry's capsule, flown by a `NetSession` behind a 150 ms link against the in-process server.
 *
 * WHAT IS HELD:
 *  - THE THREE DOCKING COMMANDS REACH THE WIRE: `setControlPoint`, `armPort`, `undock` of `PlayerCommands` were not
 *    mapped by the network session at all (the shard takes them since the server's 4d0f6f94); the replica's
 *    island takes each as the server's will, and after each the replica is the server's island.
 *  - THE PILOT'S VESSEL THROUGH AN UNDOCK: she stays in the piece that holds the part she flies from, her own
 *    craft, named for it; the snapshots name it, never a frame without a vessel of hers, and (as a local
 *    session) no `activeVesselChanged` is told for a vessel that merely has another id.
 *  - THE WHOLE FLIGHT BY THE DOCKING PILOT of src/pilot (undock, back away, align and roll, come back, capture,
 *    hard dock, undock, leave: the flight of tests/unit/docking/dockingPilot.test.ts, over the wire): A HARD
 *    DOCK ASKS FOR NO ISLAND (the merge leaves a vessel of another id and the replica holds the server's
 *    checksum against that vessel), and against the station, where the ferry's vessel is the absorbed one, her
 *    vessel is the assembly from the dock, told by `activeVesselChanged` after the `docked`, and her own ferry
 *    again from the undock, told again. THIS FLIGHT IS SKIPPED WHILE REQUEST contact-docking-3 IS OPEN: the pilot
 *    holds 'portAlign', and the vessel codec does not decode a vessel in a target SAS mode, so no island with
 *    it can be read by anyone. The test asks the codec, and runs by itself from the commit that cures it.
 *  - A HARD DOCK OVER THE WIRE, FLOWN WITH NO TARGET SAS MODE (builder 9: the rows of the fix round that said NOT
 *    FLOWN - the hard dock's story at the session's level, and two piloted vessels through a dock and an undock).
 *    A scripted pilot of this file undocks the ferry from the station, lets the ports' cooldown pass, rolls to the
 *    nearest step of the pair by the docking instrument (the SAS holds the attitude: no 'portAlign'), comes back
 *    along its nose on the translation levers and is captured; the hard dock absorbs her ferry into the station;
 *    the helm undocks again. Her vessel: her ferry from the first undock, unsaid (the pair's vessel goes on as
 *    it); the assembly after the `docked`, told; her ferry after the `undocked`, TOLD (the server's `undocked`
 *    names her ferry a NEW piece: the assembly's vessel goes on as the station - the session missed this until
 *    builder 9 flew it, `NetSession.undockedInto`). Two craft within the pair pass's margin are followed through
 *    a contact on the server, and held to the tolerances there, not to the bit (`Bot.hashes.inContact`).
 *    WITH A SECOND PILOT in the station (Bob owns it; his attach seats him in his own craft since the universe's
 *    d944acd5, request universe-directory-34): each leaves every undock in her own craft. NO ISLAND IS SENT FOR
 *    THE DOCK OR A PARTING; the islands a session is sent because the wire has no carrier for another pilot's seat
 *    or undock (request universe-directory-6) are counted by their reason, exactly, and what each cost its pilot
 *    is stated (`watchEnters`).
 */
import { deflateRawSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { DockingPortState, SimEvent, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { createDockingPilot } from '@/pilot';
import { TOLERANCE } from '@/client/net/replica';
import { decodeIsland } from '@/sim/island';
import { UNCARRIED } from '@/universe/messages';
import { FERRY_PORT, STATION_PORT } from '../docking/dockSession';
import { islandAt, orbiter, PILOT, setup } from '../sim-island/helpers';
import { carrierSetting, contactSettings } from '../../net/client/harness/server';
import { comparisonLine, library, profileOf, type Bot } from '../../net/client/harness/world';
import { dockAgainPilot, keyOf, matedPair, OPEN_DOCK, type DockFlight, type DockWorld } from './dockScene';

/** The contact stream the harness flies (`NET_CONTACT`): the two pilots' case states one count per stream. */
const COMPACT = contactSettings().compact;

let defs: DefLibrary;
/** The reason the vessel codec gives for not decoding a vessel whose SAS holds 'portAlign'; null: it decodes (request contact-docking-3 is answered). */
let codecRefuses: string | null = null;

beforeAll(async () => {
  defs = await library();
  const s = setup(defs);
  const body = Object.keys(defs.bodies).find((id) => defs.bodies[id]!.atmosphere)!;
  const island = islandAt(s, body);
  const v = orbiter(defs, 'probe', 6, s.system.body(body).mu, s.system.body(body).radius + 400_000);
  v.sas.mode = 'portAlign';
  island.add(v, { pilot: PILOT, attended: true });
  try {
    decodeIsland(s.deps, island.encode(), { mode: 'predict' }).dispose();
  } catch (e) {
    codecRefuses = e instanceof Error ? e.message : String(e);
  }
  island.dispose();
}, 120_000);

const DOCKING: ReadonlySet<SimEvent['type']> = new Set<SimEvent['type']>(['undocked', 'dockCapture', 'docked', 'activeVesselChanged']);
const active = (s: SimSnapshot): VesselSnapshot => s.vessels.find((v) => v.id === s.activeVesselId)!;
const portOf = (v: VesselSnapshot, instanceId: string): DockingPortState => v.parts.find((x) => x.instanceId === instanceId)!.modules.find((m): m is DockingPortState => m.type === 'dockingPort')!;

/** The mated pair flown by Ann behind 150 ms (`matedPair` of ./dockScene.ts); `owners`: of each craft of the pair (the ferry, then its target), Ann's where not named. */
function mated(target: 'buoy' | 'station', owners?: readonly string[]): Promise<{ world: DockWorld; bot: Bot; lib: DefLibrary; scenario: ScenarioDef; vesselId: string }> {
  return matedPair(defs, target, owners);
}

describe('the three docking commands of a NetSession, behind a 150 ms link', () => {
  it('`setControlPoint`, `armPort` and `undock` reach the server\'s island and the replica takes them as the server\'s will: the helm flies from the port, the port is disarmed and armed, the mated pair parts and the pilot is in her own craft; no island is asked for, nothing is reversed, and the replica is the server\'s island', async () => {
    const f = await mated('buoy');
    const s = f.bot.session;
    const serverVessel = () => f.world.server.host.islandOfMember(s.activeVesselId!)!.island.member(s.activeVesselId!)!.vessel;
    const start = s.snapshot();
    const own = keyOf(active(start), FERRY_PORT);
    const flown: string[] = [];
    let unseated = 0;
    f.bot.onFrame = (snap) => {
      if (snap.activeVesselId === null) unseated++;
      else if (flown[flown.length - 1] !== snap.activeVesselId) flown.push(snap.activeVesselId);
    };
    await f.world.run(1);
    // CONTROL FROM HERE: the helm's control part is the port, on the server and in the picture.
    const before = active(s.snapshot()).helm.controlPart;
    expect(s.commands.setControlPoint!(own).ok).toBe(true);
    await f.world.run(1);
    const controlled = active(s.snapshot()).helm.controlPart;
    const serverPart = serverVessel().parts[serverVessel().helm.controlPart]!;
    // THE PORT DISARMED, THEN ARMED.
    expect(s.commands.armPort!(own, false).ok).toBe(true);
    await f.world.run(1);
    const disarmed = portOf(active(s.snapshot()), FERRY_PORT).armed;
    expect(s.commands.armPort!(own, true).ok).toBe(true);
    await f.world.run(1);
    const armed = portOf(active(s.snapshot()), FERRY_PORT).armed;
    // THE UNDOCK: the mated pair parts.
    const pair = s.activeVesselId!;
    expect(s.commands.undock!(own).ok).toBe(true);
    await f.world.run(3);
    f.world.finish();
    const after = s.snapshot();
    const stats = s.netStats();
    const events = f.bot.events.map((e) => e.event).filter((e) => DOCKING.has(e.type));
    const line =
      `the control part ${before} -> ${controlled} (the server's helm flies from "${serverPart.instanceId}"); the port armed ${disarmed} then ${armed}; the pilot's vessel ${flown.join(' > ')} (it was ${pair}); vessels after the undock ${after.vessels.map((v) => `${v.id}(${v.parts.length})`).join(', ')}; events ${events.map((e) => e.type).join(', ')}; ` +
      `frames without a vessel of hers ${unseated}; the island asked for ${stats.resyncsAsked} time(s) ${JSON.stringify(stats.resyncReasons)}, checksum mismatches ${stats.checksumMismatches}, reversals ${stats.reversals} ${JSON.stringify(stats.reversalKeys)}, corrections ${stats.corrections.count} (the largest ${stats.corrections.maxSize.toFixed(4)} m); hashes ${f.bot.hashes.different} of ${f.bot.hashes.compared} differ`;
    console.log(`[docking] the commands: ${line}`);
    expect(controlled, line).toBe(own);
    expect(controlled, line).not.toBe(before);
    expect(serverPart.instanceId, line).toBe(FERRY_PORT);
    expect(disarmed, line).toBe(false);
    expect(armed, line).toBe(true);
    // The pair parted: two vessels, the pilot in the one with her capsule, named for her craft; the other holds the target's port.
    expect(after.vessels.length, line).toBe(2);
    expect(active(after).parts.some((p) => p.instanceId === 'capsule'), line).toBe(true);
    expect(after.vessels.find((v) => v.id !== after.activeVesselId)!.parts.some((p) => p.instanceId === STATION_PORT), line).toBe(true);
    expect(events.map((e) => e.type), line).toEqual(['undocked']);
    expect(flown, line).toHaveLength(2);
    expect(flown[0], line).toBe(pair);
    expect(unseated, line).toBe(0);
    expect(s.seated, line).toBe(true);
    // The seat is where the server's island has it.
    expect(f.world.server.u.pilots.get('ann')?.vesselId, line).toBe(after.activeVesselId);
    expect(stats.resyncsAsked, line).toBe(0);
    expect(stats.checksumMismatches, line).toBe(0);
    expect(stats.reversals, line).toBe(0);
    expect(f.bot.hashes.compared, line).toBeGreaterThan(50);
    expect(f.bot.hashes.different, line).toBe(0);
    s.dispose();
  }, 300_000);
});

/** (The hard dock's scripted pilot, `dockAgainPilot`, and the scene are ./dockScene.ts': the seat sweep flies them too.) */

/** What an island the server sent cost the session that entered it: the frame and the island's tick, its bytes (as the codec writes it, and deflated as the wire carries it), how far it moved the pilot's own craft and any member in the picture, m, and the levers lost so far. */
interface EnterCost {
  frame: number;
  tick: number;
  rawBytes: number;
  deflatedBytes: number;
  ownMoved: number;
  largestMoved: number;
  inputsLost: number;
}

function watchEnters(bot: Bot): EnterCost[] {
  const out: EnterCost[] = [];
  const replica = bot.session.replica;
  const enter = replica.enter.bind(replica);
  replica.enter = (message, bytes) => {
    const c = enter(message, bytes);
    const own = bot.session.activeVesselId;
    let largest = 0;
    let ownMoved = 0;
    if (c) {
      for (const [id, o] of c.offsets) {
        const s = Math.hypot(o.x, o.y, o.z);
        largest = Math.max(largest, s);
        if (id === own) ownMoved = s;
      }
    }
    out.push({ frame: bot.frames, tick: message.tick, rawBytes: bytes.byteLength, deflatedBytes: deflateRawSync(bytes).byteLength, ownMoved: Number(ownMoved.toFixed(4)), largestMoved: Number(largest.toFixed(4)), inputsLost: bot.stats.inputsLost });
    return c;
  };
  return out;
}

/** The undock after the stay, commanded by the pilot at the assembly's helm on the server (whose bot is in `bots`), by her own port. */
function undockAgain(world: DockWorld, flight: DockFlight, bots: Record<string, Bot>): void {
  const docked = world.server.events.find((e) => e.event.type === 'docked')?.event as Extract<SimEvent, { type: 'docked' }> | undefined;
  const helm = docked ? (world.server.host.islandOfMember(docked.vesselId)?.island.member(docked.vesselId)?.pilot ?? null) : null;
  const bot = helm !== null ? bots[helm] : undefined;
  if (!docked || !bot) {
    flight.undocks.push({ ok: false, reason: `no pilot of this test at the helm (${helm})` });
    return;
  }
  const own = bot.session.peek().vessels.find((v) => v.id === bot.session.activeVesselId);
  const port = own ? keyOf(own, helm === 'ann' ? FERRY_PORT : STATION_PORT) : '';
  bot.session.commands.setSasEnabled(true);
  flight.undocks.push(bot.session.commands.undock!(port));
  flight.phase = 'left';
  flight.phases.push('left');
}

describe('a hard dock and an undock over the wire, flown with no target SAS mode, behind a 150 ms link', () => {
  it("THE PILOT'S FERRY IS ABSORBED BY THE STATION: undocked from the mated pair she is in her own ferry, unsaid; at the hard dock she is aboard the assembly, told by `activeVesselChanged` after the `docked`; at the undock in her own ferry again, told again; no island is asked for, nothing is reversed, the replica is the server's island at every settled control tick", async () => {
    const f = await mated('station');
    const s = f.bot.session;
    const flight: DockFlight = { phase: 'mated', phases: [], undocks: [], atCapture: null };
    const flown: string[] = [];
    let unseated = 0;
    f.bot.onFrame = (snap) => {
      if (snap.activeVesselId === null) unseated++;
      else if (flown[flown.length - 1] !== snap.activeVesselId) flown.push(snap.activeVesselId);
    };
    f.bot.pilot = dockAgainPilot(flight);
    await f.world.run(120, () => flight.phase === 'stayed');
    // THE UNDOCK, by the pilot at the assembly's helm: hers (the station's helm was vacant).
    undockAgain(f.world, flight, { ann: f.bot });
    await f.world.run(4);
    f.bot.pilot = () => null;
    f.world.finish();
    const stats = s.netStats();
    const events = f.bot.events.map((e) => e.event).filter((e) => DOCKING.has(e.type));
    const docked = f.world.server.events.find((e) => e.event.type === 'docked')?.event as Extract<SimEvent, { type: 'docked' }> | undefined;
    const line =
      `phases ${flight.phases.join(' > ')}; the undocks ${JSON.stringify(flight.undocks)}; at the capture ${JSON.stringify(flight.atCapture)}; the server's dock ${docked ? `of "${docked.absorbedVesselId}" into "${docked.vesselId}"` : 'NONE'}; the pilot's vessel ${flown.join(' > ')} (the server's seat at the end ${f.world.server.u.pilots.get('ann')?.vesselId}); frames without a vessel of hers ${unseated}; events ${events.map((e) => e.type).join(', ')}; ` +
      `the island asked for ${stats.resyncsAsked} time(s) ${JSON.stringify(stats.resyncReasons.map((x) => x.slice(0, 140)))}, checksum mismatches ${stats.checksumMismatches}, islands entered ${stats.enters}; corrections ${stats.corrections.count} (the largest ${stats.corrections.maxSize.toFixed(4)} m), RESYNCED ${stats.corrections.resynced}; reversals ${stats.reversals} ${JSON.stringify(stats.reversalKeys)}; re-timed ${stats.retimed}; hashes ${comparisonLine(f.bot)}`;
    console.log(`[docking] the hard dock over the wire: ${line}`);
    // THE FLIGHT IS FLOWN: undocked, back, captured, hard-docked, undocked.
    expect(flight.phases, line).toEqual(['away', 'back', 'captured', 'docked', 'stayed', 'left']);
    expect(flight.undocks.map((u) => u.ok), line).toEqual([true, true]);
    expect(docked, line).toBeDefined();
    // THE PILOT'S VESSEL: the mated pair, her ferry, the assembly of the dock (the station is the base: her ferry is absorbed), her ferry.
    expect(unseated, line).toBe(0);
    expect(flown, line).toHaveLength(4);
    const ferry = flown[1]!;
    expect(flown[3], line).toBe(ferry);
    expect(docked!.absorbedVesselId, line).toBe(ferry);
    expect(flown[2], line).toBe(docked!.vesselId);
    expect(f.world.server.u.pilots.get('ann')?.vesselId, line).toBe(ferry);
    // WHAT THE VIEW IS TOLD, as a local session tells it: nothing for a vessel that merely has another id (the first undock), the assembly after the `docked`, her ferry after the `undocked`.
    expect(events.map((e) => e.type), line).toEqual(['undocked', 'dockCapture', 'dockCapture', 'docked', 'activeVesselChanged', 'undocked', 'activeVesselChanged']);
    const changes = events.filter((e): e is Extract<SimEvent, { type: 'activeVesselChanged' }> => e.type === 'activeVesselChanged');
    expect(changes[0], line).toMatchObject({ previousVesselId: ferry, vesselId: docked!.vesselId });
    expect(changes[1], line).toMatchObject({ previousVesselId: docked!.vesselId, vesselId: ferry });
    // A HARD DOCK ASKS FOR NO ISLAND, and nothing is reversed: the replica is the server's island.
    expect(s.seated, line).toBe(true);
    expect(stats.resyncsAsked, line).toBe(0);
    expect(stats.checksumMismatches, line).toBe(0);
    expect(stats.enters, line).toBe(1);
    expect(stats.reversals, line).toBe(0);
    expect(stats.corrections.resynced, line).toBe(0);
    expect(stats.corrections.maxSize, line).toBeLessThan(0.5);
    // Every settled control tick is the server's to the bit, but where the server's island followed a member through a
    // contact (the two craft within the pair pass's margin: there a replica holds them to the tolerances; it did here).
    // OPEN (`OPEN_DOCK`, builder 19): what the comparison's law finds beyond the island's tolerance, held at its measure.
    expect(f.bot.hashes.compared, line).toBeGreaterThan(50);
    expect(f.bot.hashes.different, line).toBeLessThanOrEqual(OPEN_DOCK.most);
    expect(f.bot.hashes.unjudged, line).toBe(0);
    expect(f.bot.hashes.kinds.inContact, line).toBeGreaterThan(0);
    s.dispose();
  }, 300_000);
});

describe('two pilots through a hard dock and an undock over the wire, each a NetSession behind its own 150 ms link', () => {
  it("Ann's ferry on Bob's station: THE FIRST UNDOCK leaves each in her own craft (Bob told so); THE HARD DOCK makes Ann's ferry the absorbed one (she is aboard, told so) and Bob keeps the station's helm (unsaid); THE UNDOCK by the helm leaves each in her own craft again (Ann told so); neither asks for the island, nothing is reversed, every settled control tick of each replica is the server's or held to the tolerances; no island is sent for the dock or a parting, and those the wire's missing carriers cost are counted by their reason", async () => {
    const f = await mated('station', ['ann', 'bob']);
    const world = f.world;
    const ann = f.bot;
    const bob = world.addBot('bob', profileOf('rtt150', 4));
    // (What each island sent costs its pilot, watched from before Bob's seat: his attach is a call the wire has no carrier for.)
    const cost = { ann: watchEnters(ann), bob: watchEnters(bob) };
    // THE INPUTS THE SERVER'S ISLAND IS GIVEN BY A PILOT WHO IS NOT AT THE HELM OF THE VESSEL THEY NAME, by kind (builder 9,
    // `NetSession.seatInput`): the island refuses a `reference` 'Not at the helm' when it comes due, and a due input made it
    // STEP at that tick where no other replica was told of it (request contact-docking-6 and the lead's decision). Bob sat
    // aboard the pair and his seat gave its reference every 150 ms; a session sends no input its island will refuse.
    const notAtHelm: Record<string, number> = {};
    {
      const island = world.server.host.islandOfMember(f.vesselId)!.island;
      const apply = island.applyInput.bind(island);
      island.applyInput = (input) => {
        const named = (input as { vesselId?: string }).vesselId;
        if (input.kind !== 'seat' && named !== undefined && island.member(named) && island.member(named)!.pilot !== input.accountId) notAtHelm[`${input.accountId} ${input.kind}`] = (notAtHelm[`${input.accountId} ${input.kind}`] ?? 0) + 1;
        return apply(input);
      };
    }
    await world.seat(bob, f.vesselId);
    const islandOf = () => world.server.host.islandOfMember(world.server.u.pilots.get('ann')!.vesselId!)!.island;
    const seatOf = (p: string): string => {
      const s = islandOf().seatOf(p);
      return s ? `${s.vesselId}/${s.craftId}${islandOf().member(s.vesselId)?.pilot === p ? ' at the helm' : ' aboard'}` : '-';
    };
    const atStart = { ann: seatOf('ann'), bob: seatOf('bob') };
    const crafts = world.server.host.islandOfMember(f.vesselId)!.island.member(f.vesselId)!.vessel.crafts.map((c) => c.craftId);
    // (Bob sits in his own station since the universe's d944acd5, request universe-directory-34: before it his attach seated
    // him in the craft of the pair's helm, Ann's ferry, and he left the undock in it. Held below with the other seats.)
    const watch = (bot: Bot): { flown: string[]; unseated: number } => {
      const w = { flown: [] as string[], unseated: 0 };
      bot.onFrame = (snap) => {
        if (snap.activeVesselId === null) w.unseated++;
        else if (w.flown[w.flown.length - 1] !== snap.activeVesselId) w.flown.push(snap.activeVesselId);
      };
      return w;
    };
    const seen = { ann: watch(ann), bob: watch(bob) };
    const flight: DockFlight = { phase: 'mated', phases: [], undocks: [], atCapture: null };
    const seatsAt: Record<string, { ann: string; bob: string }> = { start: atStart };
    let firstUndock = false;
    ann.pilot = dockAgainPilot(flight);
    await world.run(120, () => {
      if (!firstUndock && flight.phase === 'back') {
        firstUndock = true;
        seatsAt['apart'] = { ann: seatOf('ann'), bob: seatOf('bob') };
      }
      return flight.phase === 'stayed';
    });
    seatsAt['docked'] = { ann: seatOf('ann'), bob: seatOf('bob') };
    undockAgain(world, flight, { ann, bob });
    await world.run(4);
    ann.pilot = () => null;
    world.finish();
    seatsAt['end'] = { ann: seatOf('ann'), bob: seatOf('bob') };
    const dock = world.server.events.find((e) => e.event.type === 'docked')?.event as Extract<SimEvent, { type: 'docked' }> | undefined;
    const dockedAt = world.server.events.find((e) => e.event.type === 'docked')?.tick ?? Infinity;
    const kinds = (bot: Bot): SimEvent[] => bot.events.map((e) => e.event).filter((e) => DOCKING.has(e.type));
    const statsOf = (bot: Bot): string => {
      const st = bot.stats;
      return `the island asked for ${st.resyncsAsked} time(s) ${JSON.stringify(st.resyncReasons.map((x) => x.slice(0, 140)))}, checksum mismatches ${st.checksumMismatches}, islands entered ${st.enters}; corrections ${st.corrections.count} (the largest ${st.corrections.maxSize.toFixed(4)} m), RESYNCED ${st.corrections.resynced}; reversals ${st.reversals} ${JSON.stringify(st.reversalKeys)}; hashes ${comparisonLine(bot)} (an assembly merged from copies held to the tolerances at most ${bot.hashes.afterMergeLargest.position.toExponential(2)} m, ${bot.hashes.afterMergeLargest.velocity.toExponential(2)} m/s off)`;
    };
    // THE ISLANDS EACH SESSION WAS SENT, BY THE SERVER'S REASON (`HostMessages.entersOf`).
    const sent = { ann: Object.fromEntries(world.server.feed.entersOf('ann')), bob: Object.fromEntries(world.server.feed.entersOf('bob')) };
    const line =
      `the crafts ${crafts.join(', ')}; phases ${flight.phases.join(' > ')}; the undocks ${JSON.stringify(flight.undocks)}; the dock ${dock ? `of "${dock.absorbedVesselId}" into "${dock.vesselId}"` : 'NEVER MADE'}; the seats on the server ${JSON.stringify(seatsAt)}; the islands sent, by reason ${JSON.stringify(sent)}; what each cost its pilot ${JSON.stringify(cost)}; inputs given by a pilot not at the helm of the vessel they name ${JSON.stringify(notAtHelm)}; ` +
      `ANN: vessels ${seen.ann.flown.join(' > ')}, frames without one ${seen.ann.unseated}, events ${kinds(ann).map((e) => e.type).join(', ')}; ${statsOf(ann)}; ` +
      `BOB: vessels ${seen.bob.flown.join(' > ')}, frames without one ${seen.bob.unseated}, events ${kinds(bob).map((e) => e.type).join(', ')}; ${statsOf(bob)}`;
    console.log(`[docking] two pilots: ${line}`);
    expect(flight.phases, line).toEqual(['away', 'back', 'captured', 'docked', 'stayed', 'left']);
    expect(flight.undocks.map((u) => u.ok), line).toEqual([true, true]);
    expect(dock, line).toBeDefined();
    // A CARRIED INPUT'S ROUTE IS STATED (protocol 11, `ahead`; request lead-25): each replica places every input it is carried by
    // the route its operation states - a queued one into its island's queue where the server's island stood (counted `queued`;
    // `placedBack` where the replica stood past that tick and replayed from it) - and nothing is held for a frame (protocol 10's
    // rule and its count are gone). The replica is its server's at every settled tick and asks for nothing: asserted above and
    // below. ON THE RIG every route the shard stated is the one its island took (`ShardRig.takes.routesWrong` 0) - among them
    // Bob's seat, taken queued at ..338 and stamped ..369 in a pass that advanced the island to ..369 before the take, which
    // protocol 10's frame rule read as one taken in the call.
    const inputsOf = (bot: Bot): string => JSON.stringify({ ...bot.session.replica.stats.inputs, refusals: bot.session.replica.stats.inputs.refusals.length });
    // (On the rig: the shard's takes that carried an input, the routes they stated, and what framed them - `ShardRig.takes`.)
    const takes = (world.server as unknown as { takes?: { routesWrong: number } }).takes;
    console.log(`[docking] two pilots, the carried inputs at each replica: ann ${inputsOf(ann)}, bob ${inputsOf(bob)}${takes ? `; the shard's takes with an input ${JSON.stringify(takes)}` : ''}`);
    if (takes) expect(takes.routesWrong, line).toBe(0);
    const [ferry, station] = [seen.ann.flown[1], seen.bob.flown[1]];
    // EACH PILOT IN HER OWN CRAFT: at the start Ann at the pair's helm and Bob aboard IN HIS STATION; apart, each at her own helm; docked, Bob at the helm of the assembly (his station is the base) and Ann aboard in her ferry; at the end each at her own helm again.
    expect(atStart, line).toEqual({ ann: `${f.vesselId}/${crafts[0]} at the helm`, bob: `${f.vesselId}/${crafts[1]} aboard` });
    expect(seatsAt['apart'], line).toEqual({ ann: `${ferry}/${crafts[0]} at the helm`, bob: `${station}/${crafts[1]} at the helm` });
    expect(dock!.absorbedVesselId, line).toBe(ferry);
    expect(seatsAt['docked'], line).toEqual({ ann: `${dock!.vesselId}/${crafts[0]} aboard`, bob: `${dock!.vesselId}/${crafts[1]} at the helm` });
    expect(seatsAt['end'], line).toEqual({ ann: `${ferry}/${crafts[0]} at the helm`, bob: `${station}/${crafts[1]} at the helm` });
    // WHAT EACH SESSION TOLD ITS VIEW, as a local session tells it. Ann: her ferry from the first undock, unsaid (the pair's vessel goes on as it); the assembly after the `docked`; her ferry after the `undocked`.
    expect(seen.ann.flown, line).toEqual([f.vesselId, ferry, dock!.vesselId, ferry]);
    expect(kinds(ann).map((e) => e.type), line).toEqual(['undocked', 'dockCapture', 'dockCapture', 'docked', 'activeVesselChanged', 'undocked', 'activeVesselChanged']);
    // Bob: his station from the first undock, told (a new piece); the assembly of the dock, unsaid (his station is the base); his station again, unsaid (it goes on as the assembly's vessel).
    expect(seen.bob.flown, line).toEqual([f.vesselId, station, dock!.vesselId, station]);
    expect(kinds(bob).map((e) => e.type), line).toEqual(['undocked', 'activeVesselChanged', 'dockCapture', 'dockCapture', 'docked', 'undocked']);
    for (const [bot, w] of [
      [ann, seen.ann],
      [bob, seen.bob],
    ] as const) {
      const st = bot.stats;
      expect(w.unseated, line).toBe(0);
      expect(bot.session.seated, line).toBe(true);
      // NO ISLAND IS ASKED FOR AT THE DOCK OR THE UNDOCKS, nothing is reversed, nothing reads RESYNCED, the replica is the
      // server's - ON BOTH STREAMS. (Until the replay followed the server's schedule, on the compact stream Ann asked for
      // hers once during the approach: a state-form outcome of her ferry applied to a copy whose step count and RCS state
      // were not the server's. Request contact-docking-6; the stream's 261948cd, this package's replay.)
      expect(st.resyncsAsked, line).toBe(0);
      expect(st.checksumMismatches, line).toBe(0);
      // Every island the server sent was entered, and no other (the count by reason is below).
      expect(st.enters, line).toBe(Object.values(sent[bot === ann ? 'ann' : 'bob']).reduce((a, n) => a + n, 0));
      expect(st.reversals, line).toBe(0);
      expect(st.corrections.resynced, line).toBe(0);
      expect(st.corrections.maxSize, line).toBeLessThan(0.5);
      expect(bot.hashes.compared, line).toBeGreaterThan(50);
      // EVERY SETTLED CONTROL TICK IS THE SERVER'S TO THE BIT (or, where the server followed a member through a contact,
      // held to the tolerances), BEFORE AND AFTER THE SESSION'S ISLANDS IN FLIGHT. Until the replay followed the server's
      // schedule it was not after the first of them (2,355 of 3,174 settled control ticks for Ann, 2,355 of 3,198 for Bob,
      // builder 9): the server's island integrated at ticks the replica advanced on rails. REQUEST contact-docking-6 AND
      // THE LEAD'S DECISION: the island names its steps (contact-docking's 99ad1b1f), the stream carries them as `stepped`
      // records (protocol 9, 520d1558; the host's stream 261948cd), the replica's settled ticks follow them (69bde095, and
      // `NetSession` turns it on).
      // OPEN (`OPEN_DOCK`, builder 19): what the comparison's law finds beyond the island's tolerance, held at its measure.
      expect(bot.hashes.different, line).toBeLessThanOrEqual(OPEN_DOCK.most);
      expect(bot.hashes.unjudged, line).toBe(0);
      // THE KIND `afterMerge`, EXPLAINED AND BOUNDED (builder 10 traced it member by member; the lead's decision): ON THE
      // STATED-POSE STREAM the two craft are followed through their contact up to the merge, where that stream holds a
      // replica's copies of them to the reconciliation tolerances (stated poses, corrected only beyond them), and the
      // hard dock's assembly is made of those copies: Ann's replica holds it 1.65 um and 3 to 10 nm/s off the server's,
      // with the same step count, mode, temperatures and thresholdWatch, until a whole state of it is sent (the island her
      // undock costs her). The stream is not changed for it: it holds a member in contact to its tolerances by
      // construction. HELD: within the tolerances (`TOLERANCE`, the classification's own bound, every other member the
      // server's exactly), and none before the dock. ON THE COMPACT STREAM NONE: its state forms make the copies exact.
      if (COMPACT) expect(bot.hashes.kinds.afterMerge, line).toBe(0);
      else {
        expect(bot.hashes.afterMergeLargest.position, line).toBeLessThanOrEqual(TOLERANCE.position);
        expect(bot.hashes.afterMergeLargest.velocity, line).toBeLessThanOrEqual(TOLERANCE.velocity);
        // (Under the comparison's law of builder 19 the assembly's ticks after the dock are named by `inContact` - the server's
        // island follows the assembly through the contact - or `outcomeReplaced`; `afterMerge` explains none in this flight
        // (0 for each pilot on 529bd4a1's export, stated). Its bound above stands for a flight where it does.)
      }
      expect(dockedAt, line).toBeLessThan(Infinity);
    }
    // NO ISLAND IS SENT FOR THE DOCK OR FOR A PARTING (reasons 'moved', 'epoch', 'asked': none). THE ISLANDS THE WIRE'S
    // MISSING CARRIERS COST, BY THEIR REASON (src/universe/messages.ts `UNCARRIED`; REQUEST universe-directory-6, open):
    // Bob's attach gives the island a `seat` input, which costs every other session aboard the island again (Ann:
    // 'input seat'); an undock command costs every session aboard but its author the island again ('command
    // lights': Ann's first undock costs Bob one, Bob's undock costs Ann one). THESE COUNTS ARE EXACT ON PURPOSE: the
    // day the wire carries a seat or an undock the count falls and this case turns red, to be restated with the
    // request's commit named. RESTATED (builder 13): PROTOCOL 10 CARRIES THEM (THE WIRE CHANGES: PROTOCOL 10, a0b3442c; the
    // replica's apply in the commit after it) and the universe's own stream sends them (request universe-directory-43,
    // `MessagesOptions.carryInputs`; builder 15): THE ENTERS FALL FROM 3 TO 1 FOR ANN AND FROM 2 TO 1 FOR BOB (each her first),
    // as request netcode-client-8 asked; `NET_CARRIER=enter` flies the stream of before, and the counts of before hold there.
    // A SESSION SENDS NO INPUT ITS ISLAND WILL REFUSE: no reference of a pilot who is not at the helm (Bob's seat gave one every
    // 150 ms while he sat aboard, until builder 9's cure; each made the server's island step where Ann's replica railed).
    expect(notAtHelm['bob reference'] ?? 0, line).toBe(0);
    expect(notAtHelm['ann reference'] ?? 0, line).toBe(0);
    // (No island asked for, on either stream: on the compact one Ann's was 'asked' once until the replay followed the schedule.)
    for (const p of ['ann', 'bob'] as const) for (const reason of Object.keys(sent[p])) expect(reason === 'entered' || (UNCARRIED as readonly string[]).includes(reason), `${p}: ${reason}; ${line}`).toBe(true);
    if (carrierSetting()) expect(sent, line).toEqual({ ann: { entered: 1 }, bob: { entered: 1 } });
    else expect(sent, line).toEqual({ ann: { entered: 1, 'input seat': 1, 'command lights': 1 }, bob: { entered: 1, 'command lights': 1 } });
    ann.session.dispose();
    bob.session.dispose();
  }, 300_000);
});

describe.each(['buoy', 'station'] as const)('the docking pilot over a 150 ms link, at a %s', (target) => {
  it('undocks, backs away, aligns, comes back, is captured, hard-docks, undocks and leaves, through the snapshot, the levers and the commands of a NetSession: no island is asked for, nothing is reversed, and the pilot\'s vessel is told as a local session tells it', async ({ skip }) => {
    // (BLOCKED BY REQUEST contact-docking-3 while the vessel codec refuses a vessel whose SAS holds a target mode: the pilot holds 'portAlign'.)
    if (codecRefuses !== null) console.log(`[docking] the pilot's flight at a ${target} is SKIPPED: request contact-docking-3 is open (${codecRefuses})`);
    skip(codecRefuses !== null);
    const f = await mated(target);
    const session = f.bot.session;
    const start = session.peek();
    const pilot = createDockingPilot(f.lib, f.scenario, { ownPort: keyOf(active(start), FERRY_PORT) });
    const phases: string[] = [];
    const flown: string[] = [];
    let unseated = 0;
    let prevUt = start.simUt;
    f.bot.pilot = (s, commands) => {
      if (pilot.done || pilot.failure !== null) return null;
      const controls = pilot.update(s, commands, s.simUt - prevUt);
      prevUt = s.simUt;
      if (phases[phases.length - 1] !== pilot.phase) phases.push(pilot.phase);
      return controls;
    };
    f.bot.onFrame = (snap) => {
      if (snap.activeVesselId === null) unseated++;
      else if (flown[flown.length - 1] !== snap.activeVesselId) flown.push(snap.activeVesselId);
    };
    await f.world.run(400, () => pilot.done || pilot.failure !== null);
    f.bot.pilot = () => null;
    await f.world.run(4);
    f.world.finish();
    const stats = session.netStats();
    const events = f.bot.events.map((e) => e.event).filter((e) => DOCKING.has(e.type));
    const r = pilot.report;
    const line =
      `the docking pilot over the wire (${target}): ${pilot.failure ?? 'done'}; phases ${phases.join(' > ')}; events ${events.map((e) => e.type).join(', ')}; the pilot's vessel ${flown.join(' > ')}; frames without a vessel of hers ${unseated}; ` +
      `at the capture: lateral ${r.atCapture?.lateral.toFixed(3)} m, misalignment ${r.atCapture?.angleDeg.toFixed(2)} deg, closing ${r.atCapture?.closing.toFixed(3)} m/s; undocks ${r.undocks}, captures ${r.captures}, docks ${r.docks}; ` +
      `the island asked for ${stats.resyncsAsked} time(s) ${JSON.stringify(stats.resyncReasons.map((x) => x.slice(0, 140)))}, checksum mismatches ${stats.checksumMismatches}, islands entered ${stats.enters}; corrections ${stats.corrections.count} (the largest ${stats.corrections.maxSize.toFixed(3)} m), RESYNCED ${stats.corrections.resynced}; reversals ${stats.reversals} ${JSON.stringify(stats.reversalKeys)}; re-timed ${stats.retimed}; hashes ${f.bot.hashes.different} of ${f.bot.hashes.compared} differ`;
    console.log(`[docking] ${line}`);
    // THE FLIGHT IS FLOWN, through the commands of the network session.
    expect(pilot.failure, line).toBeNull();
    expect(pilot.done, line).toBe(true);
    expect(phases, line).toEqual(['depart', 'align', 'approach', 'capture', 'docked', 'leave']);
    expect(r, line).toMatchObject({ undocks: 2, captures: 1, docks: 1, lost: [], approaches: 1 });
    // A DOCK ASKS FOR NO ISLAND, and nothing is reversed.
    expect(stats.resyncsAsked, line).toBe(0);
    expect(stats.checksumMismatches, line).toBe(0);
    expect(stats.enters, line).toBe(1);
    expect(stats.reversals, line).toBe(0);
    expect(stats.corrections.resynced, line).toBe(0);
    // THE PILOT'S VESSEL, as the snapshots name it: the mated pair, her ferry after the first undock, the assembly of the dock, her ferry.
    expect(unseated, line).toBe(0);
    expect(flown, line).toHaveLength(4);
    const ferry = flown[1]!;
    expect(flown[3], line).toBe(ferry);
    const kinds = events.map((e) => e.type);
    if (target === 'buoy') {
      // The ferry is the base: it keeps the pilot through the dock and the undock, and no change of her vessel is told.
      expect(kinds, line).toEqual(['undocked', 'dockCapture', 'dockCapture', 'docked', 'undocked']);
    } else {
      // THE FERRY WAS THE ABSORBED ONE: she is aboard the assembly from the dock, and in her ferry again from the undock, each told after the event that made it so.
      expect(kinds, line).toEqual(['undocked', 'dockCapture', 'dockCapture', 'docked', 'activeVesselChanged', 'undocked', 'activeVesselChanged']);
      const dock = events.find((e): e is Extract<SimEvent, { type: 'docked' }> => e.type === 'docked')!;
      const changes = events.filter((e): e is Extract<SimEvent, { type: 'activeVesselChanged' }> => e.type === 'activeVesselChanged');
      expect(dock.absorbedVesselId, line).toBe(ferry);
      expect(flown[2], line).toBe(dock.vesselId);
      expect(changes[0], line).toMatchObject({ previousVesselId: ferry, vesselId: dock.vesselId });
      expect(changes[1], line).toMatchObject({ previousVesselId: dock.vesselId, vesselId: ferry });
    }
    session.dispose();
  }, 300_000);
});
