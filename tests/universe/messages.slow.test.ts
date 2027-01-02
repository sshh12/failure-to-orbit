/**
 * THE TYPED MESSAGES OF THE HOST (hand-off 1.F): `src/universe/messages.ts`.
 *
 * The test that decides: a REPLICA that is given NOTHING but the messages `HostMessages` hands a session,
 * each batch encoded to a frame by the wire's own codec and decoded again, and its pilot's own inputs (which
 * a client has), is the host's island at every control tick: through a launch from the pad, the staging, the
 * spent stage leaving, a break-up in the air, and a rendezvous of two craft whose islands merge. It applies
 * what it receives by the rule of island-core 1.4: the operations stamped k when it stands at k, after its
 * own step from k - 1, then its own inputs acknowledged for k.
 *
 * And the menu's and the map's stores: every member of the session contract's `ClientStores` that the
 * universe feeds is filled from the host's messages.
 */
import { describe, expect, it } from 'vitest';
import type { PadState } from '@/core/contracts/net';
import type { CensusEntry, ServerMessage } from '@/core/contracts/wire';
import { DEFAULT_UNIVERSE_RULES, wireLimits } from '@/core/contracts/net';
import type { ClientStores, LaunchQueueEntry } from '@/core/contracts/session';
import { v3 } from '@/core/math/vec3';
import { assembleFrame, decodeDocument, decodeFrame, encodeDocument } from '@/net/codec/framing';
import { HandleTableIn, HandleTableOut } from '@/net/codec/handles';
import { dequantizePose, makePose, quantizePose } from '@/net/codec/quant';
import { seededCraftIds } from '@/sim/vessel';
import { placeStart, settleLanded } from '@/sim/island/start';
import { budgetOptionsOf } from '@/net/session/server';
import { CensusBook, censusEntryOf, nameInfoOf, padsMessageOf, presenceOf, rulesOf, shipsOf, type KeyFrame, type SessionKey } from '@/universe/messages';
import { rosterOf } from '@/universe/pilotList';
import { TestGateway } from '../unit/net/helpers/gateway';
import { controls, orbiter } from '../unit/sim-island/helpers';
import { TPS } from './fixtures';
import { FERRY } from './hostRig';
import { Replica, overTheWire, rigWithMessages, sameIsland, wireExact } from './replica';
import { NARROW_LIMITS } from '../unit/net/helpers/narrow';

// (The client's side of a session, the replica and its rule: tests/universe/replica.ts.)

describe('a replica fed only the host\'s messages, through the wire\'s codec, is the host\'s island at control ticks', () => {
  it('a launch from the pad, the staging and the spent stage leaving', async () => {
    const { rg, feed } = await rigWithMessages();
    const tick = rg.u.liveTick();
    const base = rg.defs.scenarios['lunar-direct']!;
    const sc = { ...base, startUt: tick / TPS };
    const placed = placeStart(rg.defs, rg.host.frames, sc, base.pad!, { craftId: 'rocket', ids: seededCraftIds() }, tick, true);
    settleLanded(rg.host.frames, sc, placed, tick);
    for (const c of placed.vessel.crafts) c.ownerId = 'ann';
    rg.u.account('ann');
    rg.host.enter(placed.vessel, placed.bodyId, tick, 'live', { seated: true });
    rg.seat('ann', placed.vessel.id);
    const ann = new Replica(rg, feed, 'ann');
    ann.sync();
    expect(ann.enters).toBe(1);
    expect(sameIsland(ann)).toBe(true);
    const id = placed.vessel.id;
    ann.press({ kind: 'controls', vesselId: id, controls: controls({ throttle: 1 }), sasHold: null });
    ann.press({ kind: 'command', vesselId: id, command: { kind: 'stage' } });
    let compared = 0;
    let seen = 0;
    let stagings = 0;
    let key: KeyFrame | null = null;
    let deltas = 0;
    const pose = makePose();
    await rg.fly(210, () => {
      const batch = ann.sync();
      if (sameIsland(ann)) compared++;
      void batch;
      const h = ann.hosted();
      if (!h) return;
      // The pilot: the next stage when the engines of this one have burnt out (twice: the first stage and the second).
      for (; seen < rg.events.length; seen++) {
        const e = rg.events[seen]!;
        if (e.type === 'engineShutdown' && e.flameout && e.vesselId === id && stagings < 2) {
          stagings++;
          ann.press({ kind: 'command', vesselId: id, command: { kind: 'stage' } });
        }
      }
      // Keys once a second and deltas between them: the decoded pose is the member's own, on the delta's grid.
      if (h.island.tick % TPS === 0 || key === null || feed.delta('ann', key, quantizePose) === null) key = feed.key('ann');
      else {
        const delta = feed.delta('ann', key, quantizePose)!;
        const [decoded] = overTheWire([delta], new HandleTableOut(), new HandleTableIn());
        if (decoded?.type !== 'islandDelta') throw new Error('not a delta');
        for (const dv of decoded.vessels) {
          const at = key.message.vessels.findIndex((kv) => kv.slot === dv.slot);
          expect(dequantizePose(key.message.vessels[at]!, decoded.tick - decoded.keyTick, dv.pose!, pose)).toBe(true);
          const m = h.island.member(key.vesselIds[at]!)!;
          // A slot is the vessel's index in the island's member order (what `islandEnter.members` lists).
          expect(h.island.members[dv.slot]!.vessel.id).toBe(key.vesselIds[at]);
          expect(v3.dist(pose.pos, m.vessel.r)).toBeLessThan(2e-3);
          expect(v3.dist(pose.vel, m.vessel.v)).toBeLessThan(1e-4);
          deltas++;
        }
      }
    });
    // It flew: off the pad, through a stage separation, with the spent stage gone from its island.
    const types = rg.events.map((e) => e.type);
    expect(types).toContain('clampsReleased');
    expect(types).toContain('decoupled');
    expect(stagings).toBeGreaterThanOrEqual(1);
    const h = ann.hosted()!;
    const altitude = v3.len(h.island.stateOf(id)!.r) - rg.system.body(rg.earth).radius;
    expect(altitude).toBeGreaterThan(20_000);
    expect(compared).toBeGreaterThan(2000);
    expect(deltas).toBeGreaterThan(1000);
    // THE ISLAND WAS SENT ONCE, when the session entered it: the stagings are the pilot's own inputs, the spent
    // stage leaving is a `remove` operation.
    expect(ann.reasons()).toEqual([['entered', 1]]);
    expect(ann.kinds.get('islandOp') ?? 0).toBeGreaterThan(0);
    // The events of the flight reached the session, and the pilot's inputs were acknowledged.
    expect(ann.events.map((e) => e.type)).toEqual(expect.arrayContaining(['stageFired', 'clampsReleased', 'decoupled']));
    expect(ann.kinds.get('inputAck')).toBeGreaterThanOrEqual(2);
    console.info(`launch: ${compared} control ticks compared, ${ann.enters} islandEnter, ${ann.operations} islandOp, ${deltas} delta poses, altitude ${(altitude / 1000).toFixed(1)} km; messages ${JSON.stringify([...ann.kinds])}`);
  }, 600_000);

  it('a break-up in the air: destroys, splits and outcomes as operations', async () => {
    const { rg, feed } = await rigWithMessages();
    // The stack of 42 parts thrown at the air, too steep and too fast (the island's own break-up flight).
    const vessel = orbiter(rg.defs, 'stack', FERRY, rg.mu, rg.system.body(rg.earth).radius + 52_000, v3.zero(), { x: -3800, y: -1500, z: 0 });
    for (const c of vessel.crafts) c.ownerId = 'ann';
    rg.u.account('ann');
    rg.host.enter(vessel, rg.earth, rg.u.liveTick(), 'live', { seated: true });
    rg.seat('ann', 'stack');
    const ann = new Replica(rg, feed, 'ann');
    ann.sync();
    ann.press({ kind: 'controls', vesselId: 'stack', controls: controls({ pitch: 0.4 }), sasHold: null });
    let compared = 0;
    const bodies = new Map<string, number>();
    await rg.fly(40, () => {
      const batch = ann.sync();
      for (const m of batch) if (m.type === 'islandOp') bodies.set(m.body.op, (bodies.get(m.body.op) ?? 0) + 1);
      // (What broke off strikes the ship and its like on its way.)
      if (sameIsland(ann, true)) compared++;
    });
    expect(rg.events.some((e) => e.type === 'partDestroyed')).toBe(true);
    expect(bodies.get('destroy') ?? 0).toBeGreaterThan(0);
    expect(bodies.get('outcome') ?? 0).toBeGreaterThan(0);
    expect(compared).toBeGreaterThan(100);
    // Provisional until durable (15.1): an event is released with the flag while the batch of its tick is not
    // durable, and the `durable` tick passes it when the store has made that batch durable.
    const flagged = ann.events.filter((e) => e.provisional === true);
    expect(flagged.length).toBeGreaterThan(0);
    expect(flagged.some((e) => e.type === 'partDestroyed')).toBe(true);
    const last = Math.max(...ann.events.map((e) => Math.round(e.ut * TPS)));
    const durable = feed.durable('ann');
    expect(durable).not.toBeNull();
    expect(durable!.tick).toBeGreaterThanOrEqual(last);
    expect(feed.durable('ann')).toBeNull();
    console.info(`break-up: ${compared} control ticks compared, islandEnter ${JSON.stringify(ann.reasons())}, operations ${JSON.stringify([...bodies])}`);
  }, 600_000);

  it('a rendezvous of two craft: two islands merge, and both pilots\' replicas hold the island through the approach and a burn', async () => {
    const { rg, feed } = await rigWithMessages();
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    // 3 km off, closing at 12 m/s.
    rg.ship('beta', 'bob', { x: 0, y: 3000, z: 0 }, { x: 0, y: -12, z: 0 }, FERRY);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    const ann = new Replica(rg, feed, 'ann');
    const bob = new Replica(rg, feed, 'bob');
    ann.sync();
    bob.sync();
    expect(ann.hosted()!.id).not.toBe(bob.hosted()!.id);
    let compared = 0;
    let merged = -1;
    let burnt = false;
    let burning = false;
    let together = false;
    let slice = 0;
    // A store that lags (from the merge on, for a while): what is decided meanwhile is not durable.
    const write = rg.storage.write.bind(rg.storage);
    let lag = false;
    let lagFrom = 0;
    let heldBack = 0;
    rg.storage.write = (batch) => {
      const before = rg.storage.durableSeq;
      write(batch);
      if (lag) rg.storage.durableSeq = before;
    };
    await rg.fly(260, () => {
      slice++;
      ann.sync();
      bob.sync();
      if (sameIsland(ann)) compared++;
      if (sameIsland(bob)) compared++;
      const one = ann.hosted()!.id === bob.hosted()!.id;
      if (one && merged < 0) merged = slice;
      // After the merge bob burns for five seconds, then he lets go.
      if (one && !burnt && slice > merged + 50) {
        burnt = true;
        bob.press({ kind: 'controls', vesselId: 'beta', controls: controls({ throttle: 1 }), sasHold: null });
      }
      if (burnt && slice === merged + 75) {
        burning = rg.u.vessel('beta')!.integrated && ann.hosted()!.island.mustIntegrate();
        together = ann.hosted()!.island.members.map((m) => m.vessel.id).join() === 'alpha,beta' && ann.hosted()!.island.member('beta')!.pilot === 'bob';
      }
      // The durable tick: it never passes what the store has not made durable, and moves on when it has. (Bob
      // trims his throttle every slice meanwhile: every slice has an input of its own to make durable.)
      if (burnt && slice >= merged + 52 && slice <= merged + 72) bob.press({ kind: 'controls', vesselId: 'beta', controls: wireExact({ throttle: slice % 2 === 0 ? 1 : 0.9 }), sasHold: null });
      if (one && slice === merged + 52) {
        lag = true;
        lagFrom = ann.hosted()!.island.tick;
      }
      if (lag) {
        const d = feed.durable('bob');
        if (d !== null) expect(d.tick).toBeLessThanOrEqual(lagFrom);
        else heldBack++;
        if (slice === merged + 70) lag = false;
      } else if (lagFrom > 0 && slice === merged + 72) expect(feed.durable('bob')!.tick).toBeGreaterThan(lagFrom);
      if (burnt && slice === merged + 100) bob.press({ kind: 'controls', vesselId: 'beta', controls: controls({ throttle: 0 }), sasHold: null });
    });
    expect(merged).toBeGreaterThan(0);
    expect(burnt).toBe(true);
    // One island holds both from the merge on. NEITHER REPLICA WAS SENT THE ISLAND FOR THE OTHER PILOT'S LEVERS (23
    // inputs of bob's reached ann as control frames): each was sent it when it entered and at the merge itself (ann: a
    // vessel entered with its seat; bob: he is in another island). The merge tick, a directory input, is protocol 10's
    // `input` operation (the stream's default since F20; on protocol 9's stream it cost each the island said again,
    // 'input mergeAt'). After his burn bob leaves: the island splits, he is in another island again, and ann, who
    // stayed, is sent a `remove` operation and no island.
    expect(together).toBe(true);
    expect(heldBack).toBeGreaterThan(10);
    expect(ann.reasons()).toEqual([['entered', 1], ['add', 1]]);
    expect(bob.reasons()).toEqual([['entered', 1], ['moved', 2]]);
    expect(ann.kinds.get('controlFrame') ?? 0).toBeGreaterThanOrEqual(20);
    expect(bob.kinds.get('controlFrame') ?? 0).toBe(0);
    // (A floor of what was compared: before the two meet each craft coasts alone and its island rests between the looks of formation.)
    expect(compared).toBeGreaterThan(3500);
    // It was a burn, not a coast: the island integrated bob's craft under thrust while ann's replica held it.
    expect(burning).toBe(true);
    console.info(`rendezvous: merged at slice ${merged}, ${compared} control ticks compared; islandEnter ann ${JSON.stringify(ann.reasons())}, bob ${JSON.stringify(bob.reasons())}; control frames to ann ${ann.kinds.get('controlFrame')}`);
  }, 600_000);
});

describe('the session\'s own vessel, by id and by slot, for the wire\'s near tier', () => {
  it('six piloted craft under thrust in one island, through the REAL gateway session at a budget that binds: told the own slot, the session keeps the near members at the delta floor and sheds the far ones; untold, it cannot', async () => {
    // A line of six ferries: the own one, two within the near distance of it (the rules' deltaNearDistance), three beyond it.
    const flight = async (tell: boolean): Promise<{ near: number; far: number; ownRate: number; seconds: number; slots: (number | null)[] }> => {
      const { rg, feed } = await rigWithMessages();
      const limits = wireLimits(rg.u.rules);
      const along = [0, 0.3, 0.6, 1.3, 1.9, 2.5].map((f) => f * limits.deltaNearDistance);
      along.forEach((y, i) => {
        rg.ship(`f${i}`, `p${i}`, { x: 0, y, z: 0 }, v3.zero(), FERRY);
        rg.seat(`p${i}`, `f${i}`);
      });
      await rg.fly(1);
      // One island (each is within the join distance of its neighbour); everybody burns, so every member is stepped.
      for (let i = 0; i < along.length; i++) expect(rg.host.input(`p${i}`, { kind: 'controls', vesselId: `f${i}`, controls: controls({ throttle: 1 }), sasHold: null }).receipt?.accepted).toBe(true);
      await rg.fly(0.5);
      feed.take('p0');
      const h = rg.host.islandOfMember('f0')!;
      expect(h.island.members.map((m) => m.vessel.id)).toEqual(along.map((_, i) => `f${i}`));
      expect(h.island.members.every((m) => m.mode === 'integrated')).toBe(true);
      // The real gateway session with a third of the narrowest line.
      const sent: { atMs: number; slots: number[]; far: boolean }[] = [];
      const gw = new TestGateway({ ...budgetOptionsOf(limits), bytesPerSecond: NARROW_LIMITS.downstreamBytesPerSecond / 3, burstBytesPerSecond: NARROW_LIMITS.downstreamBytesPerSecond / 3 }, (s) => {
        if (s.type !== 'islandDelta') return;
        const res = decodeFrame(assembleFrame([s.record]), { source: 'server' });
        if (!res.ok || res.messages[0]?.type !== 'islandDelta') throw new Error('not a delta');
        sent.push({ atMs: s.atMs, slots: res.messages[0].vessels.map((v) => v.slot), far: s.key !== null && s.key.startsWith('islandDeltaFar') });
      });
      const slots: (number | null)[] = [];
      let key: SessionKey | null = null;
      let ms = 0;
      const seconds = 20;
      // Keys once a second, a delta at each of the island's control ticks between (30 Hz, the rules' target).
      for (let k = 0; k < seconds * 30; k++) {
        rg.time.advance(k % 3 === 2 ? 34 : 33);
        ms += k % 3 === 2 ? 34 : 33;
        await rg.host.runAwaited({ upMs: rg.time.upMs() });
        gw.at(ms);
        feed.take('p0');
        const delta = key !== null && k % 30 !== 0 ? feed.delta('p0', key, quantizePose) : null;
        if (delta) gw.push(delta);
        else {
          key = feed.key('p0')!;
          // THE HOST SAYS WHICH MEMBER IS THE SESSION'S OWN: by id, and by its slot in this key.
          expect(key.ownVesselId).toBe('f0');
          expect(key.message.vessels[key.vesselIds.indexOf('f0')]!.slot).toBe(key.ownSlot);
          slots.push(key.ownSlot);
          if (tell) gw.session.setOwnSlot(key.ownSlot);
          gw.push(key.message);
        }
      }
      const own = h.island.member('f0')!.slot;
      const withOwn = sent.filter((s) => s.slots.includes(own));
      return { near: sent.filter((s) => !s.far).length / seconds, far: sent.filter((s) => s.far).length / seconds, ownRate: withOwn.length / seconds, seconds, slots };
    };
    const told = await flight(true);
    const untold = await flight(false);
    const limits = wireLimits(DEFAULT_UNIVERSE_RULES);
    expect(told.slots.every((s) => s === 0)).toBe(true);
    // Told: the deltas are cut; the near part (the own vessel and the two beside it) holds the floor, the far part gives way.
    expect(told.far).toBeGreaterThan(0);
    expect(told.ownRate).toBeGreaterThanOrEqual(limits.deltaRateFloor * 0.95);
    expect(told.far).toBeLessThan(told.near);
    // Untold, every member counts as near: nothing is cut, and the own vessel's poses arrive less often at the same budget.
    expect(untold.far).toBe(0);
    expect(untold.ownRate).toBeLessThan(told.ownRate);
    console.info(`near tier at ${NARROW_LIMITS.downstreamBytesPerSecond / 3} B/s, six members: told the own slot ${told.ownRate.toFixed(1)} Hz for the own vessel (near part ${told.near.toFixed(1)} Hz, far part ${told.far.toFixed(1)} Hz); untold ${untold.ownRate.toFixed(1)} Hz`);
  }, 600_000);
});

describe('the menu\'s and the map\'s stores are filled from the host\'s messages', () => {
  it('every store of ClientStores the universe feeds: census (the relevant set and the public documents), pads, ships, roster, rules, presence, prompts, the launch queue; the clocks of the time strip', async () => {
    const { rg, feed } = await rigWithMessages();
    const { u, host } = rg;
    const out = new HandleTableOut();
    const into = new HandleTableIn();
    // A parked station, a passing piece of debris, and two pilots in their ships, one of whom asks the other to link.
    rg.ship('station', 'sam', { x: 0, y: -20_000, z: 0 });
    u.vessel('station')!.crafts[0]!.station = true;
    // (A craft changed in place is said by whoever changes it, `touchRow`: the row is written.)
    u.touchRow(u.vessel('station')!);
    rg.ship('junk', null, { x: 0, y: 900_000, z: 0 });
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.ship('beta', 'bob', { x: 0, y: 5000, z: 0 }, v3.zero(), FERRY);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    rg.run(2);
    const link = u.timeRequest('bob', u.liveTick(), { kind: 'link', accountId: 'ann' });
    expect(link.ok).toBe(true);
    host.settle();

    // The stores of ann's client, filled by nothing but decoded messages.
    const census = new Map<string, CensusEntry>();
    let pads: readonly PadState[] = [];
    const stores: Partial<{ [K in keyof ClientStores]: unknown }> = {};
    const apply = (messages: readonly ServerMessage[]): void => {
      for (const m of overTheWire(messages, out, into)) {
        if (m.type === 'relevantFull') {
          census.clear();
          for (const e of m.entries) census.set(e.vesselId, e);
        } else if (m.type === 'relevantDelta') {
          for (const e of m.changed) census.set(e.vesselId, e);
          for (const id of m.removed) census.delete(id);
        } else if (m.type === 'pads') pads = m.pads;
        else if (m.type === 'ships') stores.ships = m.ships;
        else if (m.type === 'roster') stores.roster = m.entries;
        else if (m.type === 'rules') stores.rules = m.rules;
        else if (m.type === 'prompts') stores.prompts = m.prompts;
        else if (m.type === 'enterQueued') stores.launchQueue = { position: m.position, etaSeconds: m.etaSeconds, padClass: m.padClass } satisfies Omit<LaunchQueueEntry, 'request'>;
        else if (m.type === 'entered') stores.launchQueue = null;
        else if (m.type === 'clock') stores.link = m.clock;
      }
    };
    const site = Object.values(rg.defs.sites)[0]!;
    apply(feed.take('ann'));
    apply([feed.relevant('ann', 50_000)!, padsMessageOf(u, [site.id]), shipsOf(host, 'ann'), rosterOf(u, 'ann'), rulesOf(u)]);

    // census: ann's own ship, bob's (within the distance tier), the station (a station is always relevant); not the far debris.
    expect([...census.keys()].sort()).toEqual(['alpha', 'beta', 'station']);
    const keys: (keyof CensusEntry)[] = ['vesselId', 'craftIds', 'kind', 'name', 'vehicleId', 'ownerIds', 'ownerCallsigns', 'bodyId', 'patches', 'landed', 'headTick', 'horizonTick', 'chainEndTick', 'clockId', 'reservedBy', 'limitTick', 'radius', 'expiresWallMs', 'thrusting', 'revision'];
    for (const e of census.values()) for (const k of keys) expect(e[k], `${e.vesselId}.${k}`).not.toBeUndefined();
    const parked = census.get('station')!;
    expect(parked).toMatchObject({ kind: 'ship', ownerIds: ['sam'], ownerCallsigns: ['sam'], clockId: null, reservedBy: null, landed: null, horizonTick: null });
    expect(parked.craftIds).toHaveLength(parked.ownerIds.length);
    expect(parked.patches).toHaveLength(1);
    expect(parked.patches[0]).toMatchObject({ bodyId: rg.earth, forecast: true, fromTick: parked.headTick, toTick: parked.chainEndTick });
    expect(parked.limitTick).toBe(u.liveTick() + u.rules.time.advanceLimitStation * TPS);
    expect(Number.isInteger(parked.expiresWallMs!)).toBe(true);
    expect(census.get('alpha')!).toMatchObject({ clockId: 'live', ownerIds: ['ann'] });
    // The conic that travelled is the row's orbit: evaluated at the head it is the row's position (to the wire's own rounding).
    expect(parked.patches[0]!.conic.e).toBeLessThan(1e-2);
    // Unchanged: nothing more to send. A commit that changes a row is a delta.
    expect(feed.relevant('ann', 50_000)).toBeNull();
    u.vessel('station')!.crafts[0]!.name = 'Halcyon';
    u.writeRow(u.vessel('station')!);
    const delta = feed.relevant('ann', 50_000)!;
    expect(delta).toMatchObject({ type: 'relevantDelta', removed: [] });
    apply([delta]);
    expect(census.get('station')!.name).toBe('Halcyon');

    // The public census of the sphere: the same document for everybody, without names; a delta against it.
    const book = new CensusBook(u, 1, 8);
    const snapshot = decodeDocument(encodeDocument(book.snapshot(rg.earth)));
    if (!snapshot.ok || snapshot.document.type !== 'censusSnapshot') throw new Error('the wire refused the census snapshot');
    expect(snapshot.document.entries.map((e) => e.vesselId).sort()).toEqual(['alpha', 'beta', 'junk', 'station']);
    expect(snapshot.document.entries.every((e) => e.name === '' && e.ownerCallsigns.every((c) => c === null))).toBe(true);
    expect(nameInfoOf(u, ['station', 'nobody'], ['sam', 'nobody'])).toEqual({ type: 'nameInfo', vessels: [{ id: 'station', name: 'Halcyon' }], accounts: [{ id: 'sam', callsign: 'sam' }] });
    expect(book.delta(rg.earth, snapshot.document.seq)).toMatchObject({ changed: [], removed: [] });
    u.remove('junk', 'expired', true);
    host.settle();
    const change = decodeDocument(encodeDocument(book.delta(rg.earth, snapshot.document.seq)!));
    if (!change.ok || change.document.type !== 'censusDelta') throw new Error('the wire refused the census delta');
    expect(change.document).toMatchObject({ baseSeq: snapshot.document.seq, removed: ['junk'] });
    expect(book.delta(rg.earth, 0)).toBeNull();
    expect(censusEntryOf(u, u.vessel('station')!).revision).toBe(u.vessel('station')!.revision);

    // pads, ships, roster, rules, presence, prompts.
    expect(pads.length).toBe(site.pads.length);
    expect(pads.every((p) => p.siteId === site.id && p.state === 'free')).toBe(true);
    const ships = stores.ships as ReturnType<typeof shipsOf>['ships'];
    expect(ships).toHaveLength(1);
    expect(ships[0]).toMatchObject({ craftId: 'alpha', vesselId: 'alpha', isAssembly: false, sessionState: 'flownHere', situation: 'In orbit', bodyId: rg.earth, presence: 'solid', surface: null });
    expect(ships[0]!.deltaVRemaining).toBeGreaterThan(100);
    expect(ships[0]!.orbit!.periapsisAltitude).toBeGreaterThan(300_000);
    expect(stores.roster).toEqual([expect.objectContaining({ accountId: 'bob', callsign: 'BOB', vesselId: 'beta', vehicleId: 'meridian-lunar', place: 'orbit', bodyId: rg.earth, clockId: 'live', timeOffset: 0, aboard: false })]);
    expect(stores.rules).toEqual(u.rules);
    expect(presenceOf(u)).toEqual({ online: 2, flying: 2, byBody: { [rg.earth]: 2 }, queued: 0 });
    expect(stores.prompts).toEqual([expect.objectContaining({ id: link.proposalId, kind: 'link', fromCallsign: 'BOB' })]);
    // The time strip: the pilot's own clock and the live clock arrived as `clock` messages (the closed form both sides evaluate).
    expect(stores.link).toMatchObject({ id: 'live', kind: 'live', rate: 1 });

    // The launch queue: a full complex makes a request wait, with its place and an honest wait; then the seat.
    const facts = { vehicleId: 'light-test', massKg: 40_000, diameter: 2, radius: 12, command: true };
    const tight = await rigWithMessages();
    const crowd = tight.rg.u;
    const where = Object.values(tight.rg.defs.sites).sort((a, b) => b.pads.length - a.pads.length)[0]!;
    for (let i = 0; i < where.pads.length; i++) {
      crowd.connect(`p${i}`);
      expect(crowd.spawn(`p${i}`, i + 1, { vehicleId: 'x', site: where.id, pad: where.pads[i]!.id, slot: { kind: 'live' }, name: 'x' }, facts).state).toBe('seated');
    }
    crowd.connect('zoe');
    expect(crowd.spawn('zoe', 99, { vehicleId: 'x', site: where.id, pad: where.pads[0]!.id, slot: { kind: 'live' }, name: 'late' }, facts).state).toBe('queued');
    tight.rg.host.settle();
    const queued = overTheWire(tight.feed.take('zoe'), new HandleTableOut(), new HandleTableIn());
    const first = queued.find((m) => m.type === 'enterQueued');
    expect(first).toMatchObject({ type: 'enterQueued', reqId: 99, position: 1, padClass: 'light' });
    if (first?.type === 'enterQueued') expect(first.etaSeconds).toBeGreaterThanOrEqual(tight.rg.u.rules.pads.safingTime);
    // The unflown seats are held for reservationHold, then rolled back: the pad events reach their sessions, and the queue is served.
    tight.rg.wait(crowd.rules.pads.reservationHold + 1);
    const rolled = overTheWire(tight.feed.take('p0'), new HandleTableOut(), new HandleTableIn());
    expect(rolled.some((m) => m.type === 'event' && m.event.type === 'padReleased' && m.event.reason === 'rolledBack' && m.event.siteId === where.id)).toBe(true);
    const seated = overTheWire(tight.feed.take('zoe'), new HandleTableOut(), new HandleTableIn());
    expect(seated.find((m) => m.type === 'entered')).toMatchObject({ type: 'entered', reqId: 99, result: { ok: true } });
  }, 120_000);
});
