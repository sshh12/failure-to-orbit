/**
 * THE RULE OF A REPLICA (lead decision D-A; hand-off decision D36; `src/universe/messages.ts`): AN `islandEnter`
 * IS NOT A WAY TO SAY "SOMETHING CHANGED". A session is sent its island once when it enters one, and again only
 * when the island's identity changes for it, when it asks, or for a call the wire has no carrier for
 * (`UNCARRIED`). Another pilot's work at the controls reaches it as control frames (a delta at the tick the
 * input was applied at, that member's `controls`) and as the island's own stage event.
 *
 * The test that decides: two sessions in one island, one pilot working the controls for 60 s (attitude,
 * throttle, SAS, RCS, the velocity reference, a staging): the other session receives NO `islandEnter`, its
 * replica holds the server's hash at EVERY control tick, and the bytes it is sent, by message type, stay inside
 * the sustained downstream budget of the rules with the near members at the delta target. The same through a
 * merge and a split, with the reason of every `islandEnter`.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES, wireLimits } from '@/core/contracts/net';
import { v3 } from '@/core/math/vec3';
import type { SeatInput } from '@/universe/host';
import { UNCARRIED, UNCARRIED_BEFORE_PROTOCOL_10 } from '@/universe/messages';
import { FERRY } from './hostRig';
import { Replica, ServerHashes, flyControlTicks, rigWithMessages, wireExact } from './replica';
import { NARROW_LIMITS } from '../unit/net/helpers/narrow';

const SECONDS = 60;

describe('an islandEnter is not a way to say that something changed', () => {
  it('two sessions in one island, one pilot working the controls for 60 s (attitude, throttle, SAS, RCS, the reference, a staging): the other is sent no islandEnter, its replica holds the server\'s hash at every control tick, and its bytes by message type stay inside the budget', async () => {
    const { rg, feed } = await rigWithMessages();
    const limits = wireLimits(rg.u.rules);
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.ship('beta', 'bob', { x: 0, y: 150, z: 0 }, v3.zero(), FERRY);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    // The two form one island; then the sessions are attached (what was sent before the window is not the test's).
    await rg.fly(3);
    expect(rg.host.islandOfMember('alpha')!.id).toBe(rg.host.islandOfMember('beta')!.id);
    const server = new ServerHashes(rg);
    const ann = new Replica(rg, feed, 'ann');
    const bob = new Replica(rg, feed, 'bob');
    ann.hashes = new Map();
    bob.hashes = new Map();
    ann.sync('keysAndDeltas');
    bob.sync('keysAndDeltas');
    expect(bob.reasons()).toEqual([['entered', 1]]);
    const before = new Map(bob.bytes);
    const framesBefore = bob.kinds.get('controlFrame') ?? 0;

    // ANN'S WORK, by control tick of the window (30 a second): what a pilot does in a minute of a burn.
    // BOB FLIES FORMATION: he follows her levers a control tick later (not her switches, not her staging), so the
    // two burn side by side and stay one island; each session is the watcher of the other's stick.
    const press = (input: SeatInput): void => void ann.press(input);
    const follow = new Map<number, Parameters<typeof wireExact>[0]>();
    let now = 0;
    let followed = 0;
    const lever = (c: Parameters<typeof wireExact>[0]): void => {
      press({ kind: 'controls', vesselId: 'alpha', controls: wireExact(c), sasHold: null });
      if (staged < 0) follow.set(now + 1, c);
    };
    let inputs = 0;
    let staged = -1;
    let gap = 0;
    const work = (k: number): void => {
      const before = inputs;
      const s = k / 30;
      now = k;
      const mine = follow.get(k);
      if (mine) {
        bob.press({ kind: 'controls', vesselId: 'beta', controls: wireExact(mine), sasHold: null });
        followed++;
      }
      // Attitude: the stick moves eight times a second for the first twenty seconds, with the throttle coming up
      // (a station-keeping burn: the two stay one island for the minute).
      if (s < 20 && k % 4 === 0) {
        lever({ pitch: Math.sin(s * 1.7) * 0.6, yaw: Math.cos(s * 1.1) * 0.4, roll: Math.sin(s * 0.6) * 0.3, throttle: (1 + (k % 3)) / 255 });
        inputs++;
      }
      if (k === 30 * 20) lever({}), inputs++;
      // The switches: SAS and its mode, RCS, fine control, the velocity reference.
      if (k === 30 * 21) press({ kind: 'command', vesselId: 'alpha', command: { kind: 'sas', on: false } }), inputs++;
      if (k === 30 * 22) press({ kind: 'command', vesselId: 'alpha', command: { kind: 'sas', on: true } }), inputs++;
      if (k === 30 * 23) press({ kind: 'command', vesselId: 'alpha', command: { kind: 'sasMode', mode: 'prograde' } }), inputs++;
      if (k === 30 * 24) press({ kind: 'reference', vesselId: 'alpha', reference: 'surface' }), inputs++;
      if (k === 30 * 25) press({ kind: 'command', vesselId: 'alpha', command: { kind: 'rcs', on: true } }), inputs++;
      if (k === 30 * 26) press({ kind: 'command', vesselId: 'alpha', command: { kind: 'fineControl', on: true } }), inputs++;
      if (k === 30 * 27) press({ kind: 'command', vesselId: 'alpha', command: { kind: 'sasMode', mode: 'stability' } }), inputs++;
      // A throttle that is trimmed at every control tick for five seconds (the worst a lever does).
      if (s >= 30 && s < 35) {
        lever({ throttle: 0.02 + 0.015 * Math.sin(k * 0.3) });
        inputs++;
      }
      if (k === 30 * 35) lever({}), inputs++;
      if (k === 30 * 38) lever({ throttle: 0.03 }), inputs++;
      // THE STAGING, under thrust; then the burn of what is left, and the cut-off.
      if (k === 30 * 40) {
        press({ kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } });
        staged = k;
        inputs++;
        // (Bob's burn ends where hers does: what is left of her craft has no engine of that size.)
        bob.press({ kind: 'controls', vesselId: 'beta', controls: wireExact({}), sasHold: null });
        followed++;
      }
      if (k === 30 * 45) lever({ throttle: 0.05, pitch: 0.2 }), inputs++;
      if (k === 30 * 55) lever({ throttle: 0 }), inputs++;
      void before;
    };

    await flyControlTicks(rg, SECONDS, (k) => {
      ann.sync('keysAndDeltas');
      bob.sync('keysAndDeltas');
      const a = rg.host.islandOfMember('alpha')!;
      const beta = a.island.stateOf('beta');
      if (beta) gap = v3.dist(a.island.stateOf('alpha')!.r, beta.r);
      expect(rg.host.islandOfMember('beta')!.id, `one island throughout (control tick ${k} of the window; ${gap.toFixed(0)} m apart a tick before)`).toBe(a.id);
      work(k);
    });
    ann.sync('keysAndDeltas');
    bob.sync('keysAndDeltas');

    // The staging happened, in the island both are in.
    expect(staged).toBeGreaterThan(0);
    expect(rg.events.some((e) => e.type === 'stageFired' && e.vesselId === 'alpha')).toBe(true);
    const h = rg.host.islandOfMember('alpha')!;
    expect(rg.host.islandOfMember('beta')!.id).toBe(h.id);

    // (1) NO islandEnter after the first: for the pilot at the controls and for the one who watches.
    expect(bob.reasons()).toEqual([['entered', 1]]);
    expect(ann.reasons()).toEqual([['entered', 1]]);

    // (2) The watcher's replica is the server's island at EVERY control tick of the minute (and so is the pilot's).
    const compared = server.compare(bob);
    expect(compared).toBeGreaterThanOrEqual(SECONDS * 30 - 2);
    expect(server.compare(ann)).toBeGreaterThanOrEqual(SECONDS * 30 - 2);
    // What carried it: a control frame for every input that changed the control state, the stage off the island's event.
    const frames = (bob.kinds.get('controlFrame') ?? 0) - framesBefore;
    expect(frames).toBeGreaterThan(250);
    expect(frames).toBeLessThanOrEqual(inputs);
    expect(bob.commandsFromEvents).toBe(1);
    // And the pilot is sent the follower's levers the same way: a frame each, never the island.
    expect(ann.kinds.get('controlFrame') ?? 0).toBeGreaterThan(150);
    expect(ann.kinds.get('controlFrame') ?? 0).toBeLessThanOrEqual(followed);

    // (3) The bytes the watcher is sent, per second, by message type: with a key a second and a delta at every
    // control tick (the near tier's TARGET rate, three times its floor) they are inside the sustained budget.
    const perSecond = new Map<string, number>();
    let total = 0;
    for (const [type, n] of bob.bytes) {
      const rate = (n - (before.get(type) ?? 0)) / SECONDS;
      if (rate > 0) perSecond.set(type, rate);
      total += rate;
    }
    expect(perSecond.has('islandEnter')).toBe(false);
    expect(total).toBeLessThan(NARROW_LIMITS.downstreamBytesPerSecond);
    // The other pilot's whole minute at the controls costs the watcher less than a tenth of its budget.
    expect(perSecond.get('controlFrame')!).toBeLessThan(NARROW_LIMITS.downstreamBytesPerSecond / 10);
    // At the near tier's floor (a delta every third control tick) the same minute:
    const atFloor = total - (perSecond.get('islandDelta') ?? 0) * (1 - limits.deltaRateFloor / 30);
    console.info(
      `two pilots, one island, ${SECONDS} s: ${inputs} inputs of the pilot (${frames} control frames, 1 stage off its event), ${compared} control ticks compared; ` +
        `the watcher is sent ${total.toFixed(0)} B/s of ${NARROW_LIMITS.downstreamBytesPerSecond} (${[...perSecond].map(([t, r]) => `${t} ${r.toFixed(0)}`).join(', ')}); with deltas at the floor of ${limits.deltaRateFloor} Hz ${atFloor.toFixed(0)} B/s`,
    );
  }, 900_000);

  // (BEFORE AND AFTER PROTOCOL 10's CARRIER, request universe-directory-43: the merge tick is an island input; on the
  // stream of protocol 9 it is the island said again to both sessions, carried it is an `input` operation and nothing more.)
  it.each([
    ['the stream of protocol 9 (carryInputs false)', false],
    ['protocol 10\'s carrier (carryInputs true)', true],
  ])('through a merge and a split, %s: the reason of every islandEnter, and both replicas at every control tick', async (_stream, carryInputs) => {
    const { rg, feed } = await rigWithMessages(undefined, { carryInputs });
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    // 2.5 km off and 200 m aside, passing at 40 m/s: the islands merge on the way in and split on the way out.
    rg.ship('beta', 'bob', { x: 200, y: 2500, z: 0 }, { x: 0, y: -40, z: 0 }, FERRY);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    const server = new ServerHashes(rg);
    const ann = new Replica(rg, feed, 'ann');
    const bob = new Replica(rg, feed, 'bob');
    ann.hashes = new Map();
    bob.hashes = new Map();
    ann.sync();
    bob.sync();
    expect(ann.hosted()!.id).not.toBe(bob.hosted()!.id);
    let merged = -1;
    let split = -1;
    let atMerge: { ann: string; bob: string } | null = null;
    let atSplit: { ann: string; bob: string } | null = null;
    const said = (): { ann: string; bob: string } => ({ ann: JSON.stringify(ann.reasons()), bob: JSON.stringify(bob.reasons()) });
    await flyControlTicks(rg, 170, (k) => {
      ann.sync();
      bob.sync();
      const one = ann.hosted()!.id === bob.hosted()!.id;
      if (one && merged < 0) {
        merged = k;
        atMerge = said();
      }
      if (!one && merged >= 0 && split < 0) {
        split = k;
        atSplit = said();
      }
      // While they are one island bob works his stick: none of it is an islandEnter for ann.
      if (one && k % 6 === 0) bob.press({ kind: 'controls', vesselId: 'beta', controls: wireExact({ pitch: Math.sin(k * 0.05) * 0.5 }), sasHold: null });
    });
    expect(merged).toBeGreaterThan(0);
    expect(split).toBeGreaterThan(merged);
    // THE MERGE. Decided ahead: the merge tick is a directory input of both islands, which the wire cannot carry
    // (one islandEnter each). At the merge the session whose island changed is in another island (one
    // islandEnter); the one that stayed is sent the island for the vessel that entered with its seat (`add`: no
    // operation of the wire carries a vessel with the options and the seats it enters with).
    // (Carried, the merge tick is an `input` operation: no islandEnter for it.)
    const mergeAt: [string, number][] = carryInputs ? [] : [['input mergeAt', 1]];
    expect(atMerge).toEqual({ ann: JSON.stringify([['entered', 1], ...mergeAt, ['add', 1]]), bob: JSON.stringify([['entered', 1], ...mergeAt, ['moved', 1]]) });
    // THE SPLIT. One islandEnter for the session whose island changed; NONE for the one that stayed: the vessel
    // that left is a `remove` operation.
    const stayed = ann.hosted()!.id === rg.host.islandOfMember('alpha')!.id && JSON.parse(atSplit!.ann).length === 2 + mergeAt.length;
    expect(stayed).toBe(true);
    expect(JSON.parse(atSplit!.ann)).toEqual([['entered', 1], ...mergeAt, ['add', 1]]);
    expect(JSON.parse(atSplit!.bob)).toEqual([['entered', 1], ...mergeAt, ['moved', 2]]);
    // And nothing since: every reason is one of the list the request to the wire names, or an identity change.
    expect(said()).toEqual(atSplit);
    for (const [why] of [...ann.reasons(), ...bob.reasons()]) expect(['entered', 'moved', ...UNCARRIED, ...(carryInputs ? [] : UNCARRIED_BEFORE_PROTOCOL_10)]).toContain(why);
    if (carryInputs) expect(ann.inputs + bob.inputs).toBeGreaterThan(0);
    expect(ann.kinds.get('controlFrame') ?? 0).toBeGreaterThan(20);
    // (Where both coast the islands advance on rails: a control tick is compared where the island stood at it.)
    const compared = server.compare(ann) + server.compare(bob);
    // (A floor: where a craft coasts alone its island rests between the looks of formation, and stands at few control ticks.)
    expect(compared).toBeGreaterThan(1800);
    console.info(`merge and split: merged at control tick ${merged}, split at ${split}; ${compared} control ticks compared over the two replicas; islandEnter ann ${JSON.stringify(ann.reasons())}, bob ${JSON.stringify(bob.reasons())}; control frames to ann ${ann.kinds.get('controlFrame')}`);
  }, 900_000);
});
