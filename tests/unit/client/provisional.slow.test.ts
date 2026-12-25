/**
 * WHAT THE SERVER SAID PROVISIONALLY: WHAT CLEARS IT, AND WHAT THE PICTURE DOES WHEN IT IS TAKEN BACK
 * (the universe's 39fdadd1; the lead's word of 2026-12-03).
 *
 * THE RULE THE CLIENT CLEARS BY. An event of the server says `provisional` until the call that made it is durable.
 * AN EVENT IS DURABLE ONCE A `durable` MESSAGE THAT ARRIVES AFTER IT NAMES ITS TICK OR A LATER ONE: by the order of
 * arrival. Not "its tick is at or below the largest durable tick heard": an event of a command applied where the
 * island stood carries a tick the session was told durable BEFORE the event, and the server says `durable` again
 * with the SAME tick when that call's row is durable. What a shell holds an event's tick against is
 * `LinkState.durableTick`: the session states there the newest `durable` heard, NEVER AT OR PAST THE TICK OF AN
 * EVENT THAT IS STILL PROVISIONAL (`NetSession.durablePresented`).
 *
 * WHAT THE PICTURE DOES WHEN THE SERVER TAKES IT BACK. The islands' host is gone and its islands are restored from
 * a store that had not made the last calls durable: the session is sent a FRESH ISLAND THAT STANDS BEFORE what it
 * was told provisionally. Those events are not the picture's any more: one that still waited for the picture is
 * never shown; A CRAFT THAT WAS SHOWN DESTROYED AND IS WHOLE IN THE FRESH ISLAND IS ON SCREEN AGAIN IN THAT FRAME, its
 * pilot aboard again, AND IT IS SAID, NEVER SILENT: the view is told `resynced` with the cause 'island', once,
 * and the feed (the shell's ticker and ops log) has a line that names what did not stand. The server's own word
 * on what did not happen again in the restored flight (its `notice` of kind 'resync') is a line of the feed too.
 *
 * THE SCENE: a lander on a low orbit with its engine open, behind 150 ms. The messages of the cases are handed to
 * the session where the stream arrives (`ClientLink.receive`), in the order a server says them.
 */
import { describe, expect, it } from 'vitest';
import type { ScenarioDef } from '@/core/contracts/defs';
import type { IslandEnterMessage } from '@/core/contracts/net';
import type { ServerMessage } from '@/core/contracts/wire';
import type { SimEvent } from '@/core/contracts/sim';
import { stateBodyOf } from '../../net/client/harness/reversalRuns';
import { library, profileOf, World, type Bot } from '../../net/client/harness/world';

interface Flight {
  world: World;
  bot: Bot;
  craftId: string;
  /** A message as the stream hands it to the session. */
  say: (m: ServerMessage) => void;
  /** From here on nothing the harness's server says reaches the session: only what the case says. */
  cut: () => void;
}

async function flying(): Promise<Flight> {
  const base = await library();
  const from = base.scenarios['qa-powered-descent']!;
  const bodyId = stateBodyOf(base.scenarios['qa-entry']!);
  const radius = base.bodies[bodyId]!.radius + 400_000;
  const scenario: ScenarioDef = { ...from, id: 'provisional-burn', milestones: [], start: { kind: 'state', bodyId, r: [radius, 0, 0], v: [0, Math.sqrt(base.bodies[bodyId]!.mu / radius), 0], attitude: 'prograde' } };
  const world = await World.create({ scenario: scenario.id, defs: { ...base, scenarios: { ...base.scenarios, [scenario.id]: scenario } } });
  const craft = await world.server.addScenarioCraft(scenario.id, 'ann', { seated: false });
  const bot = world.addBot('ann', profileOf('rtt150', 3));
  await world.seat(bot, craft.vesselId);
  bot.pilot = () => ({ pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 1 });
  await world.run(3);
  const s = bot.line as unknown as { receive(m: ServerMessage): void };
  const real = s.receive.bind(s);
  let open = true;
  s.receive = (m) => {
    if (open) real(m);
  };
  return { world, bot, craftId: craft.vesselId, say: real, cut: () => void (open = false) };
}

/** An event of the server as the wire carries it. */
const eventOf = (f: Flight, tick: number, event: SimEvent): ServerMessage => ({ type: 'event', tick, epoch: f.bot.session.replica.epoch, event });
const clearing = (f: Flight, tick: number, provisional: boolean): SimEvent => ({ type: 'rangeClearing', ut: tick / 120, vesselId: f.craftId, otherVesselId: 'another', active: true, ...(provisional ? { provisional: true } : {}) });
const durableTick = (f: Flight): number | null => f.bot.session.stores.link.get().durableTick;

describe('what the server said provisionally', () => {
  it("AN EVENT IS DURABLE ONCE A `durable` THAT ARRIVES AFTER IT NAMES ITS TICK OR A LATER ONE: an event of a tick that was told durable before it stays provisional until the server says that tick again; an advance's event until a `durable` reaches it; the link store's durable tick never covers an event that is still provisional", async () => {
    const f = await flying();
    // (Nothing of the flight's own is open: what the harness's server said provisionally has been cleared by its own `durable`.)
    for (let i = 0; i < 40 && f.bot.stats.provisional.open > 0; i++) await f.world.run(0.1);
    f.cut();
    const before = f.bot.stats.provisional;
    expect(before.open).toBe(0);
    // (A tick past the newest `durable` the flight's own stream said, and one the picture has come to.)
    const T = Math.max((durableTick(f) ?? 0) + 2, f.bot.session.replica.tick - 40);
    expect(T + 9).toBeLessThanOrEqual(f.bot.session.replica.tick);

    // THE ISLAND STANDS AT T, DURABLY, AND THE SESSION IS TOLD SO.
    f.say({ type: 'durable', tick: T });
    expect(durableTick(f)).toBe(T);
    // A COMMAND IS APPLIED WHERE THE ISLAND STANDS: its event is of tick T, and says `provisional`.
    f.say(eventOf(f, T, clearing(f, T, true)));
    expect(f.bot.stats.provisional.open).toBe(1);
    // By the comparison of ticks it would be final at once (the largest durable tick heard IS its tick). It is not:
    // the tick the link store states does not reach it.
    expect(durableTick(f)).toBe(T - 1);
    expect(durableTick(f)!).toBeLessThan(T);
    // THE SERVER SAYS `durable` AGAIN, THE SAME TICK (the call's row is durable; the island has not moved): news.
    f.say({ type: 'durable', tick: T });
    expect(f.bot.stats.provisional.open).toBe(0);
    expect(f.bot.stats.provisional.cleared).toBe(before.cleared + 1);
    expect(durableTick(f)).toBe(T);

    // AN ADVANCE'S EVENT, of a tick past every durable tick heard: a `durable` short of it clears nothing, one that
    // reaches it clears it.
    f.say(eventOf(f, T + 5, clearing(f, T + 5, true)));
    expect(durableTick(f)).toBe(T);
    f.say({ type: 'durable', tick: T + 3 });
    expect(f.bot.stats.provisional.open).toBe(1);
    expect(durableTick(f)).toBe(T + 3);
    f.say({ type: 'durable', tick: T + 5 });
    expect(f.bot.stats.provisional.open).toBe(0);
    expect(durableTick(f)).toBe(T + 5);

    // TWO EVENTS, AND A `durable` BETWEEN THEM THAT NAMES THE TICK OF BOTH: it clears the one that arrived before it.
    f.say(eventOf(f, T + 9, clearing(f, T + 9, true)));
    f.say({ type: 'durable', tick: T + 9 });
    f.say(eventOf(f, T + 9, clearing(f, T + 9, true)));
    expect(f.bot.stats.provisional.open).toBe(1);
    expect(durableTick(f)).toBe(T + 8);
    // AN EVENT THAT DOES NOT SAY IT is final and holds nothing back.
    f.say(eventOf(f, T + 9, clearing(f, T + 9, false)));
    expect(f.bot.stats.provisional.open).toBe(1);
    f.say({ type: 'durable', tick: T + 9 });
    expect(f.bot.stats.provisional.open).toBe(0);
    expect(durableTick(f)).toBe(T + 9);

    // THE VIEW WAS GIVEN EVERY ONE OF THEM ONCE, with what the server said of it.
    await f.world.run(0.1);
    const shown = f.bot.events.map((e) => e.event).filter((e) => e.type === 'rangeClearing');
    expect(shown.length).toBe(5);
    expect(shown.filter((e) => e.provisional === true).length).toBe(4);
    expect(f.bot.stats.provisional.takenBack).toBe(0);
    f.bot.session.dispose();
  }, 120_000);

  it("A FRESH ISLAND THAT STANDS BEFORE WHAT WAS SAID PROVISIONALLY: the craft that was shown destroyed is on screen again and its pilot aboard, the view is told `resynced` with the cause 'island' once, the feed names what did not stand; an event that still waited for the picture is never shown; the server's word on the rolled-back flight is a line of the feed", async () => {
    const f = await flying();
    for (let i = 0; i < 40 && f.bot.stats.provisional.open > 0; i++) await f.world.run(0.1);
    const s = f.bot.session;
    const r = s.replica;
    // THE ISLAND AS IT STANDS NOW: what a store holds, and what the server restores from.
    const stored = { tick: r.tick, bytes: r.island!.encode(), members: r.island!.members.map((m) => m.vessel.id), parts: r.island!.member(f.craftId)!.vessel.parts.length };
    await f.world.run(1);
    f.cut();
    expect(s.seated).toBe(true);
    const at = r.tick;
    expect(at).toBeGreaterThan(stored.tick + 60);
    const eventsBefore = f.bot.events.length;

    // THE SERVER SAYS, PROVISIONALLY, THAT HER CRAFT BROKE AND IS GONE; and one more thing of a tick the picture has not come to.
    f.say(eventOf(f, at, { type: 'partDestroyed', ut: at / 120, vesselId: f.craftId, partId: `${f.craftId}/capsule`, cause: 'impact', posVes: { x: 0, y: 0, z: 0 }, provisional: true } as SimEvent));
    f.say(eventOf(f, at, { type: 'vesselRemoved', ut: at / 120, vesselId: f.craftId, reason: 'impact', provisional: true }));
    f.say(eventOf(f, at + 600, clearing(f, at + 600, true)));
    await f.world.run(0.2);
    // THE PICTURE SHOWS IT: nobody aboard, the craft not drawn.
    expect(s.seated).toBe(false);
    expect(f.bot.last!.activeVesselId).toBeNull();
    // (What stays in view is the place the craft was at, with no part of it: `Presenter.keepWreck`.)
    expect(f.bot.last!.vessels.find((v) => v.id === f.craftId)?.parts.length ?? 0).toBe(0);
    expect(f.bot.stats.provisional.open).toBe(3);
    const told = f.bot.events.slice(eventsBefore).map((e) => e.event);
    expect(told.filter((e) => e.type === 'vesselRemoved' && e.provisional === true).length).toBe(1);
    expect(told.filter((e) => e.type === 'rangeClearing').length).toBe(0);

    // THE HOST IS GONE; THE ISLAND IS RESTORED FROM THE STORE AND SENT: it stands before all three.
    const feedBefore = s.stores.feed.get().length;
    const mark = f.bot.events.length;
    const enter: IslandEnterMessage = { type: 'islandEnter', island: r.islandNumber!, islandId: r.islandId!, clockId: s.peek().time!.clockId!, epoch: r.epoch, tick: stored.tick, members: stored.members, state: { encoding: 'raw', rawLength: stored.bytes.byteLength, bytes: stored.bytes } };
    f.say(enter);
    for (let i = 0; i < 5; i++) {
      await f.world.run(0.1);
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    // THE CRAFT IS ON SCREEN AGAIN, WHOLE, AND SHE IS ABOARD.
    expect(s.seated).toBe(true);
    expect(f.bot.last!.activeVesselId).toBe(f.craftId);
    expect(f.bot.last!.vessels.find((v) => v.id === f.craftId)!.parts.length).toBe(stored.parts);
    // AND IT IS SAID: `resynced` with the cause 'island', once; a line of the feed that names what did not stand.
    const after = f.bot.events.slice(mark).map((e) => e.event);
    const said = after.filter((e) => e.type === 'resynced');
    expect(said.length).toBe(1);
    expect(said[0]!.type === 'resynced' && said[0]!.cause).toBe('island');
    const lines = s.stores.feed.get().slice(feedBefore);
    expect(lines.length).toBe(1);
    expect(lines[0]!.kind).toBe('notice');
    expect(lines[0]!.text).toContain(`partDestroyed of ${f.craftId}`);
    expect(lines[0]!.text).toContain(`vesselRemoved of ${f.craftId}`);
    expect(lines[0]!.text).toContain('taken back');
    expect(lines[0]!.vesselIds).toEqual([f.craftId]);
    // WHAT STILL WAITED FOR THE PICTURE IS NEVER SHOWN, and nothing provisional is open.
    expect(after.filter((e) => e.type === 'rangeClearing').length).toBe(0);
    const p = f.bot.stats.provisional;
    expect(p.open).toBe(0);
    expect(p.takenBack).toBe(3);
    expect(p.saidTakenBack).toBe(2);
    expect(f.bot.stats.reversals).toBe(0);

    // THE SERVER'S WORD ON THE FLIGHT THAT WAS LOST: a line of the feed, in its words.
    const word = `Rolled back: vesselRemoved of ${f.craftId} was shown in the part of the flight that was lost when its server failed, and did not happen again in the flight as it was restored`;
    f.say({ type: 'notice', kind: 'resync', text: word, untilUpMs: null });
    expect(s.stores.feed.get().at(-1)!.text).toBe(word);

    // SHOULD THE RESTORED FLIGHT MAKE THE EVENT AGAIN, it is the server's event of that flight and is shown as every event is.
    const again = f.bot.events.length;
    const t2 = r.tick;
    f.say(eventOf(f, t2, { type: 'vesselRemoved', ut: t2 / 120, vesselId: f.craftId, reason: 'impact', provisional: true }));
    await f.world.run(0.1);
    expect(f.bot.events.slice(again).map((e) => e.event).filter((e) => e.type === 'vesselRemoved').length).toBe(1);
    expect(s.seated).toBe(false);
    f.bot.session.dispose();
  }, 120_000);

  it('A FRESH ISLAND WITH NOTHING PROVISIONAL BEFORE IT (the island asked for again, the same flight) says nothing of the kind', async () => {
    const f = await flying();
    for (let i = 0; i < 40 && f.bot.stats.provisional.open > 0; i++) await f.world.run(0.1);
    f.cut();
    const s = f.bot.session;
    const r = s.replica;
    const feedBefore = s.stores.feed.get().length;
    const mark = f.bot.events.length;
    const bytes = r.island!.encode();
    f.say({ type: 'islandEnter', island: r.islandNumber!, islandId: r.islandId!, clockId: s.peek().time!.clockId!, epoch: r.epoch, tick: r.tick, members: r.island!.members.map((m) => m.vessel.id), state: { encoding: 'raw', rawLength: bytes.byteLength, bytes } });
    for (let i = 0; i < 3; i++) {
      await f.world.run(0.1);
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(f.bot.events.slice(mark).map((e) => e.event).filter((e) => e.type === 'resynced').length).toBe(0);
    expect(s.stores.feed.get().length).toBe(feedBefore);
    expect(f.bot.stats.provisional.takenBack).toBe(0);
    expect(s.seated).toBe(true);
    f.bot.session.dispose();
  }, 120_000);
});
