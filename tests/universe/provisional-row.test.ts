/**
 * WHAT IS TOLD BEFORE IT IS DURABLE SAYS SO (ARCHITECTURE 15.1, decision 53 d; the lead's word of 2026-12-03 on
 * what builder F14 found under the rule for a host that is gone; `IslandStream.events`, `.durable`, switch
 * `event.rowDurable`).
 *
 * An island's event said `provisional` when ITS TICK was past the tick the store holds. A command applied where
 * the island stands (a stage pressed with no lead, a directory input) makes its events AT THE TICK THE ISLAND
 * STANDS AT, which the store may hold already, while the command's own journal row is in a batch that is not
 * durable: such an event said nothing, and a session was shown as final what a lost batch takes back.
 *
 *   the flag     an event of a call made where the island stands says `provisional` while the batch that holds
 *                the call's journal row is not durable, whatever its tick;
 *   what clears  the `durable` message, as before: an event is durable once a `durable` that ARRIVES AFTER IT
 *                names its tick or a later one. While the call's row waits the island is not said durable up to
 *                that call's tick, and when the row is durable the tick is said AGAIN, the same tick when the
 *                island has not moved.
 */
import { describe, expect, it } from 'vitest';
import type { ServerMessage } from '@/core/contracts/net';
import { v3 } from '@/core/math/vec3';
import { encodeFrame } from '@/net/codec/framing';
import { HandleTableOut } from '@/net/codec/handles';
import { CAPSULE, FERRY } from './hostRig';
import { flyControlTicks, rigWithMessages, wireExact } from './replica';

type EventMessage = Extract<ServerMessage, { type: 'event' }>;

describe('an event says provisional until the call that made it is durable (15.1)', () => {
  it('a stage pressed where the island stands, at a tick the store already holds: its event says `provisional`; the island is not said durable up to that tick while the row waits, and the tick is said again when the row is durable', async () => {
    const { rg, feed } = await rigWithMessages();
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    const { islandId } = rg.seat('ann', 'alpha');
    feed.take('ann');
    // Under thrust: the island is stepped with its clock, and every take makes the batch of what it has flown.
    expect(rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: 1 }), sasHold: null }).acceptance.accepted).toBe(true);
    await flyControlTicks(rg, 1, () => void feed.take('ann'));
    const h = rg.host.islands.get(islandId)!;
    // Everything it has said is durable, and the session is told up to which tick: the tick the island stands at.
    const first = feed.durable('ann');
    expect(first).not.toBeNull();
    expect(feed.durable('ann'), 'nothing moved: nothing is said again').toBeNull();
    // FROM HERE THE STORE TAKES BATCHES AND MAKES NONE DURABLE.
    rg.storage.lag();
    const at = h.island.tick;
    expect(first!.tick, 'the island stands at a tick the session was told durable').toBe(at);
    expect(rg.host.input('ann', { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } }).fate).toBe('atOnce');
    const told = feed.take('ann').filter((m): m is EventMessage => m.type === 'event');
    const stage = told.find((m) => m.event.type === 'stageFired');
    expect(stage, 'the stage is told').toBeDefined();
    expect(stage!.tick, 'at the tick the island stood at').toBe(at);
    // THE FLAG: its row is in a batch the store has not made durable.
    expect(stage!.event.provisional, 'an event of a call whose row is not durable says so').toBe(true);
    // WHAT THE FLAG COSTS ON THE WIRE: the event with it against the same event without (the wire's own encoder).
    const { provisional: _flag, ...bare } = stage!.event;
    const bytes = (m: ServerMessage): number => encodeFrame([m], new HandleTableOut()).length;
    const cost = bytes(stage!) - bytes({ ...stage!, event: bare as EventMessage['event'] });
    console.log(`the provisional flag on a stageFired event: ${cost} byte(s) of ${bytes(stage!)}`);
    expect(cost).toBeGreaterThanOrEqual(0);
    expect(cost).toBeLessThanOrEqual(1);
    // WHILE THE ROW WAITS the island is not said durable up to that tick again.
    expect(feed.durable('ann')).toBeNull();
    // THE STORE MAKES IT DURABLE: the tick is said again, though the island may not have moved past what was told.
    rg.storage.settle();
    const cleared = feed.durable('ann');
    expect(cleared, 'the row is durable: said, after the event').not.toBeNull();
    expect(cleared!.tick).toBeGreaterThanOrEqual(stage!.tick);
    expect(feed.durable('ann'), 'once').toBeNull();
    rg.host.dispose();
  }, 60_000);

  it('the events of an advance are told as before: provisional by their tick', async () => {
    const { rg, feed } = await rigWithMessages();
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), CAPSULE);
    rg.ship('beta', 'bob', { x: 0, y: 150, z: 0 }, v3.zero(), FERRY);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    feed.take('ann');
    feed.take('bob');
    await flyControlTicks(rg, 1, () => {
      feed.take('ann');
      feed.take('bob');
    });
    expect(rg.u.vessels.get('alpha')!.islandId, 'the two craft are in one island').toBe(rg.u.vessels.get('beta')!.islandId);
    // Bob fires a stage with a lead: it is queued, and applied by the advance that reaches its tick. Ann watches.
    const lead = 12;
    const answer = rg.host.input('bob', { kind: 'command', vesselId: 'beta', command: { kind: 'stage' } }, Math.ceil(rg.u.liveTick()) + lead);
    expect(answer.fate).toBe('queued');
    const events: EventMessage[] = [];
    await flyControlTicks(rg, 1, () => {
      for (const m of feed.take('ann')) if (m.type === 'event') events.push(m);
      feed.take('bob');
    });
    const stage = events.find((m) => m.event.type === 'stageFired');
    expect(stage).toBeDefined();
    expect(stage!.event.provisional, 'an event of an advance is of a tick past what the store holds').toBe(true);
    // (And nothing else moved with the rule: every event ann was told of bob's island says provisional, as it did.)
    expect(events.every((m) => m.epoch === 0 || m.event.provisional === true)).toBe(true);
    rg.host.dispose();
  }, 60_000);
});
