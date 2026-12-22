/**
 * REVIEW 2's FINDING 2 BY THE LEAD's RULING 3 (request netcode-client-17): A PILOT's COMMAND IS ADDRESSED TO HER SEAT AND REACHES
 * THE CRAFT HER SEAT HOLDS AT THE TICK IT IS APPLIED, ON THE SERVER's ISLAND AND IN HER REPLICA's ALIKE, whatever became of the
 * craft's id between her press and that tick. The island resolves it (request contact-docking-23, contact's 0b2e11a2: a command,
 * a lever or a reference of an account with a seat in the island is applied to the member her seat is in; the vessel id it states
 * decides nothing), so the client resolves nothing: it gives the island her input as she gave it, the first time and at every
 * replay (builder 20: the replica's own skip of an input whose stated vessel was no member, `applyOwnNow`, is gone).
 *
 * THE REVIEWER's `dockAwk` FLIGHTS (out/scratch/netcode-client-review-2/probes/dockAwk.test.ts, cases `both` and `toggle`), taken
 * into the suite on the scene of ./dockScene.ts, behind 150 ms each, on the harness's server or the product's shard rig
 * (`NET_SERVER=rig`), on the contact stream of the run (`NET_CONTACT`):
 *  - THROUGH THE TWO-PILOT DOCK: Ann flies the scene's hard dock (`dockAgainPilot`: her undock, away, back, capture, the hard dock
 *    that absorbs her ferry into an assembly of a new id, the stay) and BOB, aboard his station and at its helm, PRESSES EVERY p
 *    CONTROL TICKS - his lights, his fine control, his RCS and his SAS in turn, each set to the other of what his picture shows -
 *    through the dock, then undocks the assembly from its helm with a press in the same turn.
 *  - THROUGH HER OWN UNDOCK: Ann at the mated pair's helm, Bob aboard; ANN PRESSES EVERY p CONTROL TICKS (the same four) and at
 *    3 s gives her five commands at one control tick (RCS, SAS, control point, arm, undock), pressing on through the parting.
 * for p = 3, 5, 7 and 11 (the fault was one of parity: an odd number of presses in the gap left a toggle wrong for good). On
 * e8d0ce16 (the review) and on 87f85248 (builder 18) the presser's replica was not her server's for the rest of the flight:
 * 462 settled ticks (her undock, every 11, harness stated), 254 (Bob through the dock, `both`, every 7), 789 (her undock, every
 * 7, rig compact) - her own command refused 'No vessel' by her replica's island where the server applied it.
 *
 * WHAT IS HELD, FOR EACH PILOT OF EACH FLIGHT: EVERY SETTLED TICK THE SERVER's BY MEMBER (the comparison's law,
 * tests/net/client/harness/compare.ts; every kind under its ceiling), the open findings of the docking scene apart (`OPEN_DOCK`,
 * named in ./dockScene.ts) - and NOT ONE UNEXPLAINED TICK NAMES A SWITCH of any member (`SWITCHES`: every unexplained tick is
 * judged in detail, `Bot.detailAll`); at the end each pilot's craft in her picture has the switches the server's island has;
 * nothing reversed, no island asked for, no command of hers the server said it never applied that her replica applied
 * (`NetStats.ownInputs.differs`, ruling 3(c)). THE CASE FLIES THE GAP: the presser's replica applied inputs of hers to another
 * member than the one they stated (`ownInputs.rebound`, the island's own count) in the flights of each kind.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { PlayerCommands } from '@/core/contracts/controls';
import type { SimEvent, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { FERRY_PORT, STATION_PORT } from '../docking/dockSession';
import type { KindCounts } from '../../net/client/harness/compare';
import { contactSettings } from '../../net/client/harness/server';
import { comparisonLine, holdComparison, library, profileOf, type Bot, type OpenFinding } from '../../net/client/harness/world';
import { dockAgainPilot, keyOf, matedPair, ON_RIG, OPEN_DOCK, type DockFlight, type DockWorld } from './dockScene';

const COMPACT = contactSettings().compact;
const PERIODS = [3, 5, 7, 11] as const;
/** The paths of a member's switches (and what they drive) in the comparison's words: an unexplained tick naming one is finding 2's. */
const SWITCHES = /lightsOn|fineControl|rcsEnabled|sas\.enabled|modules\[\]\.on\b|firing|throttleActual/;
/** The pilot's switches themselves (of the four presses and a module's own switch): finding 2's wherever they differ. */
const PILOT_SWITCHES = /lightsOn|fineControl|rcsEnabled|sas\.enabled|modules\[\]\.on\b/;

/**
 * Every kind's ceiling for a pilot's flight. ON THE HARNESS each is THE MOST READ ON THE WORKING TREE OF BUILDER 20 (not yet a
 * proof; `b20/logs/case-wt-{stated,compact}.log`) WITH A MARGIN, said so: the dock - queued 2,518, atOperation 74, inContact 326,
 * outcomeReplaced 313 (stated; 0 compact); her undock - queued 361 and no other kind. ON THE RIG (every tick hashed) five times
 * the harness's, and THE DOCK's `outcomeDue` (on the harness the tick of the capture and the tick of the hard dock and no other: the
 * server alone decides either, and its word goes out at the next control tick; the rig hashes every tick) the most read on the rig on 4a998369's export (builder 21, `b20/logs/rig-{stated,compact}-4a998369.log`):
 * 166 stated (Ann, every 3; 36 to 166 a pilot), 0 compact - with half again.
 */
const SCALE = ON_RIG ? 5 : 1;
const DOCK: KindCounts = { queued: 3000 * SCALE, atOperation: 120 * SCALE, atEnter: 0, inContact: 450 * SCALE, afterMerge: 0, outcomeReplaced: 400 * SCALE, outcomeDue: ON_RIG ? 250 : 2 };
const UNDOCK: KindCounts = { queued: 500 * SCALE, atOperation: 20 * SCALE, atEnter: 0, inContact: 0, afterMerge: 0, outcomeReplaced: 0, outcomeDue: 0 };
/**
 * OPEN FINDINGS, NAMED AND HELD AT THEIR MEASURE (NOT explained here - the hand-off's STATE has them with their first ticks): the
 * dock flights - F2 (a member followed through a contact beyond the island's velocity tolerance, `OPEN_DOCK`).
 * F9, CURED (builder 21): on the compact stream Bob's own `rcs(false)` stamped the tick after the hard dock (..905177) was refused
 * by HIS replica while it did not yet hold the merge ('No command authority', his station alone) and never applied again once it
 * did - his replica's assembly fired its RCS from `i2@112588905180`, 580 settled ticks not the server's (every 3 and 7), 6 and 14
 * naming a switch (builder 20's fca6bf4b; this case's red before). THE CAUSE: the host's false 'dropped' of that command (it was
 * taken naming his station, whose id the dock retired: request universe-directory-54) arrived BEFORE his replica held the merge,
 * and ruling 3(c) as fca6bf4b built it judged the word at once - his replica's island had not applied it, so the session TOOK IT
 * OUT of the replica, and the replay the merge brought had nothing to re-apply. (On the stated stream the merge's outcome states
 * the assembly whole and hid it.) THE CURE: the word is judged at the settled stamp (`PredictingReplica.ownDropped`): the replay
 * that brings the merge applies it to the assembly, as the server's island did, and the false word is then counted as a
 * difference (below).
 * THE SERVER's WORD IS TRUE (request universe-directory-54, RESOLVED by the universe's 80270d6b): until then a command taken
 * naming an id the dock or her undock retires (every 5 of her undock: fineControl stamped ..898760; every 3 and 7 of the dock:
 * Bob's rcs stamped ..905177) was told DROPPED by the universe's host while the server's island applied it by her seat, and the
 * session counted it (`ownInputs.differs`) and asked for the island; the host now keeps such an input under her seat's member.
 * HELD: no command of hers said dropped, none counted as differing, no island asked for (builder 21's overlay over b8fd821c, the
 * rig and the harness, both streams: 0 in every flight).
 */
const OPEN_DOCK_HERE: OpenFinding = OPEN_DOCK;
const SWITCH_TICKS_OPEN = 0;
const DROPPED_OPEN = 0;

let defs: DefLibrary;
beforeAll(async () => {
  defs = await library();
}, 120_000);

/** What a pilot pressed, and what the server's island answered the presser's replica (the island's own count). */
interface Pressed {
  given: number;
  refused: string[];
}

/** A turn every `every` control ticks: her lights, fine control, RCS and SAS in turn, each set to the other of what her picture shows. */
function press(every: number, pressed: Pressed): (s: SimSnapshot, commands: PlayerCommands) => void {
  let turn = 0;
  let k = 0;
  return (s, commands) => {
    if (++turn % every !== 0) return;
    const r = s.readouts;
    const which = k++ % 4;
    const result = which === 0 ? commands.toggleLights() : which === 1 ? commands.setFineControl(!r.fineControl) : which === 2 ? commands.setRcsEnabled(!r.rcsEnabled) : commands.setSasEnabled(!r.sasEnabled);
    pressed.given++;
    if (!result.ok && pressed.refused.length < 4) pressed.refused.push(result.reason ?? 'refused');
  };
}

/**
 * Each unexplained tick of a bot that names a switch, kept (the first few) and counted - EXCEPT where what differs is only what a
 * switch DRIVES (a thruster's firing, an engine's throttle) OF A MEMBER THE SERVER HELD IN CONTACT BEYOND ITS POSE's TOLERANCE:
 * that member's SAS answers the other pose (F2, open and held in `OPEN_DOCK`), and no switch of it differs. Those are counted
 * apart (`f2Driven`; the rig hashes every tick and met one a dock flight, `i1@112588904211`, the harness none) and said.
 */
function watchSwitches(bot: Bot): { ticks: number; first: string[]; f2Driven: number } {
  const w = { ticks: 0, first: [] as string[], f2Driven: 0 };
  bot.detailAll = true;
  bot.onUnexplained = (key, words) => {
    const named = words.filter((x) => SWITCHES.test(x));
    if (named.length === 0) return;
    if (named.every((x) => x.includes('(in contact) beyond its tolerance') && !PILOT_SWITCHES.test(x))) {
      w.f2Driven++;
      return;
    }
    w.ticks++;
    if (w.first.length < 3) w.first.push(`${key}: ${words.join('; ').slice(0, 400)}`);
  };
  return w;
}

/** The switches of her craft as her picture has it against the server's island at the end. */
function switchesAtEnd(world: DockWorld, bot: Bot): { mine: string; server: string } {
  const s = bot.session.peek();
  const r = s.readouts;
  const id = s.activeVesselId;
  const v = id !== null ? world.server.host.islandOfMember(id)?.island.member(id)?.vessel : undefined;
  return {
    mine: `lights ${r.lightsOn}, fine ${r.fineControl}, rcs ${r.rcsEnabled}, sas ${r.sasEnabled}`,
    server: v ? `lights ${v.lightsOn}, fine ${v.fineControl}, rcs ${v.rcsEnabled}, sas ${v.sas.enabled}` : `no member "${id}"`,
  };
}

/** The gap flown: the presser's replica's applications of an own input to another member than it stated, by flight kind. */
const rebound: Record<'dock' | 'undock', number[]> = { dock: [], undock: [] };

function holdPilot(world: DockWorld, bot: Bot, ceilings: KindCounts, open: OpenFinding | null, sw: { ticks: number; first: string[] }, line: string): void {
  const st = bot.stats;
  const end = switchesAtEnd(world, bot);
  const words = `${bot.accountId}: ${line}`;
  expect(bot.session.seated, words).toBe(true);
  expect(st.reversals, words).toBe(0);
  // (Each island asked for is one the session's own comparison asked: the server's false 'dropped', universe-directory-54.)
  expect(st.ownInputs.differs, words).toBeLessThanOrEqual(DROPPED_OPEN);
  expect(st.commandsDropped, words).toBeLessThanOrEqual(DROPPED_OPEN);
  expect(st.resyncsAsked, words).toBe(st.ownInputs.differs);
  // (`ownInputs.refusedAtStamp` is not 0 and is not a fault: Bob's station alone has no command authority - no crew, no probe
  // core - and the island refuses each of his presses until the hard dock makes it part of an assembly with Ann's crewed capsule,
  // and again after the undock: on the server's island and in each replica alike. Said in the line.)
  expect(holdComparison(bot, ceilings, 200, open), words).toEqual([]);
  // FINDING 2's OWN LINE: no settled tick of either replica differs from the server's island by a switch (F9 open on compact).
  expect(sw.ticks, `${words}; the first: ${sw.first.join(' || ')}`).toBeLessThanOrEqual(SWITCH_TICKS_OPEN);
  expect(end.mine, words).toBe(end.server);
}

function lineOf(bot: Bot, sw: { ticks: number; first: string[]; f2Driven: number }, pressed: Pressed | null): string {
  const st = bot.stats;
  const end = bot.session.peek();
  return `${bot.accountId.toUpperCase()}${pressed ? ` pressed ${pressed.given} (refused at the press ${JSON.stringify(pressed.refused)})` : ''}: resyncs ${st.resyncsAsked} ${JSON.stringify(st.resyncReasons.map((x) => x.slice(0, 160)))}, reversals ${st.reversals} ${JSON.stringify(st.reversalKeys)}, commands dropped ${st.commandsDropped}, own inputs ${JSON.stringify({ ...st.ownInputs, differWords: st.ownInputs.differWords.slice(0, 2) })}, carried inputs ${JSON.stringify({ ...bot.session.replica.stats.inputs, refusals: bot.session.replica.stats.inputs.refusals.length })}, own commands an island sent held in its queue before their answer ${bot.session.replica.stats.ownHeldAtEnter}; ticks naming a switch ${sw.ticks} ${JSON.stringify(sw.first)} (and ${sw.f2Driven} where only what a switch drives differs, of a member in contact beyond its pose: F2's); her vessel at the end "${end.activeVesselId}"; hashes ${comparisonLine(bot)}`;
}

describe(`a pilot's command addressed to her seat through the two-pilot dock and through her own undock, behind 150 ms, on the ${ON_RIG ? 'rig' : 'harness'} (${COMPACT ? 'compact' : 'stated'})`, () => {
  for (const every of PERIODS) {
    it(`THROUGH THE TWO-PILOT DOCK, Bob at his station's helm pressing every ${every} control ticks: each replica the server's by member at every settled tick, no switch of any member ever not the server's, his switches at the end the server's`, async () => {
      const f = await matedPair(defs, 'station', ['ann', 'bob']);
      const { world, bot: ann } = f;
      const bob = world.addBot('bob', profileOf('rtt150', 4));
      await world.seat(bob, f.vesselId);
      const sw = { ann: watchSwitches(ann), bob: watchSwitches(bob) };
      const flight: DockFlight = { phase: 'mated', phases: [], undocks: [], atCapture: null };
      const pressed: Pressed = { given: 0, refused: [] };
      const bobPress = press(every, pressed);
      bob.pilot = (s, commands) => {
        bobPress(s, commands);
        return null;
      };
      ann.pilot = dockAgainPilot(flight);
      await world.run(120, () => flight.phase === 'stayed');
      // THE UNDOCK BY THE ASSEMBLY's HELM (Bob's: his station is the base), his presses going on.
      const docked = world.server.events.find((e) => e.event.type === 'docked')?.event as Extract<SimEvent, { type: 'docked' }> | undefined;
      const helm = docked ? (world.server.host.islandOfMember(docked.vesselId)?.island.member(docked.vesselId)?.pilot ?? null) : null;
      const own = bob.session.peek().vessels.find((v: VesselSnapshot) => v.id === bob.session.activeVesselId);
      const undock = helm === 'bob' && own ? bob.session.commands.undock!(keyOf(own, STATION_PORT)) : { ok: false, reason: `the helm is ${helm}` };
      await world.run(4);
      ann.pilot = () => null;
      bob.pilot = () => null;
      await world.run(2);
      world.finish();
      rebound.dock.push(bob.stats.ownInputs.rebound);
      const line = `every ${every}: phases ${flight.phases.join(' > ')}; Ann's undocks ${JSON.stringify(flight.undocks)}; the dock ${docked ? `of "${docked.absorbedVesselId}" into "${docked.vesselId}"` : 'NEVER MADE'}; the helm's undock ${JSON.stringify(undock)}; switches at the end ann ${JSON.stringify(switchesAtEnd(world, ann))}, bob ${JSON.stringify(switchesAtEnd(world, bob))}; ${lineOf(ann, sw.ann, null)}; ${lineOf(bob, sw.bob, pressed)}`;
      console.log(`[commandAddress] the dock: ${line}`);
      expect(flight.phases, line).toEqual(['away', 'back', 'captured', 'docked', 'stayed']);
      expect(flight.undocks.map((u) => u.ok), line).toEqual([true]);
      expect(undock.ok, line).toBe(true);
      expect(pressed.given, line).toBeGreaterThan(20);
      holdPilot(world, ann, DOCK, OPEN_DOCK_HERE, sw.ann, line);
      holdPilot(world, bob, DOCK, OPEN_DOCK_HERE, sw.bob, line);
      ann.session.dispose();
      bob.session.dispose();
    }, 600_000);
  }

  for (const every of PERIODS) {
    it(`THROUGH HER OWN UNDOCK, Ann at the pair's helm pressing every ${every} control ticks, Bob aboard: each replica the server's by member at every settled tick, no switch of any member ever not the server's, her switches at the end the server's`, async () => {
      const f = await matedPair(defs, 'station', ['ann', 'bob']);
      const { world, bot: ann } = f;
      const bob = world.addBot('bob', profileOf('rtt150', 4));
      await world.seat(bob, f.vesselId);
      const sw = { ann: watchSwitches(ann), bob: watchSwitches(bob) };
      const pressed: Pressed = { given: 0, refused: [] };
      const annPress = press(every, pressed);
      const t0 = world.scheduler.now();
      let undock: { ok: boolean; reason?: string } | null = null;
      ann.pilot = (s, commands) => {
        if (undock === null && world.scheduler.now() - t0 >= 3000) {
          // HER FIVE COMMANDS AT ONE CONTROL TICK (the reviewer's `fiveAtOnce`), her presses going on.
          const own = s.vessels.find((v) => v.id === s.activeVesselId);
          if (own) {
            const key = keyOf(own, FERRY_PORT);
            commands.setRcsEnabled(true);
            commands.setSasEnabled(true);
            commands.setControlPoint!(key);
            commands.armPort!(key, true);
            undock = commands.undock!(key);
          }
        }
        annPress(s, commands);
        return null;
      };
      await world.run(10);
      ann.pilot = () => null;
      await world.run(3);
      world.finish();
      rebound.undock.push(ann.stats.ownInputs.rebound);
      const u = undock as { ok: boolean; reason?: string } | null;
      const line = `every ${every}: her undock ${JSON.stringify(u)}; switches at the end ann ${JSON.stringify(switchesAtEnd(world, ann))}, bob ${JSON.stringify(switchesAtEnd(world, bob))}; ${lineOf(ann, sw.ann, pressed)}; ${lineOf(bob, sw.bob, null)}`;
      console.log(`[commandAddress] her undock: ${line}`);
      expect(u?.ok, line).toBe(true);
      expect(pressed.given, line).toBeGreaterThan(20);
      holdPilot(world, ann, UNDOCK, null, sw.ann, line);
      holdPilot(world, bob, UNDOCK, null, sw.bob, line);
      ann.session.dispose();
      bob.session.dispose();
    }, 600_000);
  }

  afterAll(() => {
    console.log(`[commandAddress] the presser's own inputs applied to another member than they stated (ownInputs.rebound), by period ${PERIODS.join(', ')}: the dock ${JSON.stringify(rebound.dock)}, her undock ${JSON.stringify(rebound.undock)}`);
  });

  it('THE CASE FLIES THE GAP: in the flights of each kind the presser\'s replica applied inputs of hers to another member than the vessel they stated (the island\'s own count)', () => {
    expect(rebound.dock.length + rebound.undock.length, 'the flights above ran').toBe(2 * PERIODS.length);
    expect(rebound.dock.reduce((a, n) => a + n, 0), JSON.stringify(rebound)).toBeGreaterThan(0);
    expect(rebound.undock.reduce((a, n) => a + n, 0), JSON.stringify(rebound)).toBeGreaterThan(0);
  });
});
