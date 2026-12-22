/**
 * PROTOCOL 7 (2026-12-03; requests server-persistence-1, -2, -3, lead-14 items 3 and 4, and the brief's lead
 * note 2): `resync`; `inputDropped`; the control frame's delivery class; the order of an island's stream (a
 * frame never crosses an operation of its island); the members that are on the wire before their producers
 * state them; the downstream budget of the ACCOUNT across reconnects (the reconnect storm).
 */
import { describe, expect, it } from 'vitest';
import type { ClockState, IslandOpBody, ServerMessage, ShipRecord, TimeOffer, WireControls } from '@/core/contracts/net';
import { DEFAULT_UNIVERSE_RULES, TICKS_PER_SECOND, WIRE_PROTOCOL_VERSION } from '@/core/contracts/net';
import { assembleFrame, decodeFrame, encodeMessage } from '@/net/codec/framing';
import { isControlFrame, obsoletedKeys, operationRole, randomMessage, specOf, supersedeKey } from '@/net/codec/messages';
import { Gen } from '@/net/codec/schema';
import { BudgetAccount, budgetClassOf, DownstreamBudget } from '@/net/session/budget';
import { InputWindow } from '@/net/session/inputs';
import { budgetOptionsOf, ServerSession } from '@/net/session/server';
import { Sender } from '@/net/transport/sender';
import type { Transport } from '@/net/transport/types';
import { NO_LOAN, TestGateway, type Sent } from './helpers/gateway';
import { NARROW, NARROW_RULES } from './helpers/narrow';

const LIVE: ClockState = { id: 'live', kind: 'live', tick0: 0, anchorUpMs: 0, rate: 1, untilTick: null, limitedBy: null, members: [], proposals: [], pending: null };
const LEVERS: WireControls = { throttle: 255, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 };

const decodeOne = (record: Uint8Array): ServerMessage => decodeFrame(assembleFrame([record]), { source: 'server' }).messages[0] as ServerMessage;

/** A gateway session online with a pilot clock, and what it sent and forwarded. */
function online(): { s: ServerSession; sent: () => ServerMessage[]; forwarded: () => string[] } {
  const s = new ServerSession({ build: 'b', defsHash: 'd', serverId: 'gw', rules: DEFAULT_UNIVERSE_RULES, nonce: () => new Uint8Array(8) }, 0, 0);
  s.messages([{ type: 'hello', protocol: WIRE_PROTOCOL_VERSION, build: 'b', defsHash: 'd', cpuScore: null, resume: null }]);
  s.messages([{ type: 'auth', accountId: 'a', signature: new Uint8Array(2) }]);
  s.authResult({ ok: true, accountId: 'a', callsign: 'A', session: 'tok', liveClock: LIVE, serverMs: 0, upMs: 0 });
  s.setClock(LIVE);
  s.drain();
  const out: ServerMessage[] = [];
  const fwd: string[] = [];
  const collect = (): void => {
    for (const a of s.drain()) {
      if (a.kind === 'send') for (const r of a.records) out.push(decodeOne(r));
      if (a.kind === 'forward') fwd.push(a.message.type === 'input' ? `input ${a.message.samples.map((x) => x.seq).join(',')}` : a.message.type);
    }
  };
  return {
    s,
    sent: () => {
      collect();
      return out.splice(0, out.length);
    },
    forwarded: () => {
      collect();
      return fwd.splice(0, fwd.length);
    },
  };
}

const sample = (seq: number, applyTick: number) => ({ seq, applyTick, ...LEVERS, sasHold: null });

describe('protocol 7', () => {
  it('the version is 7, and the two new messages have their codes', () => {
    // (8 since the rules' limits end with the six numbers of interest management, builder 5; 9 since the schedule's
    // `stepped` record, tests/unit/net/protocol9.test.ts; 10 since the `input` operation, tests/unit/net/protocol10.test.ts;
    // 11 since the input's route, the rules' new fields and the clock's pending change, tests/unit/net/protocol11.test.ts;
    // everything of protocol 7 stands.)
    expect(WIRE_PROTOCOL_VERSION).toBe(11);
    const rules = decodeOne(encodeMessage({ type: 'rules', rules: DEFAULT_UNIVERSE_RULES })) as Extract<ServerMessage, { type: 'rules' }>;
    expect(rules.rules.limits).toMatchObject({ nearReach: 300_000, nearBand: 20_000, nearRate: 10, nearFarRate: 2, nearWarmTau: 60, relevantDistance: 2_000_000 });
    expect(rules.rules).toEqual(DEFAULT_UNIVERSE_RULES);
    expect(specOf('resync')).toMatchObject({ code: 19, sender: 'client', delivery: 'reliable' });
    expect(specOf('inputDropped')).toMatchObject({ code: 66, sender: 'server', delivery: 'reliable' });
    expect(budgetClassOf({ type: 'inputDropped', clockTick: 0, ranges: [] })).toBe(1);
  });

  /**
   * THE RULE FIELDS THAT ARE STATED AND NOT CARRIED (the lead's decisions of 2026-12-03: no protocol 9 for them).
   * `limits.downstreamStructureBorrow` (the structural loan's cap) and `limits.downstreamOutcomeWait` (the backlog
   * rule's time) are the SENDER'S; the eighteen numbers of contact of request server-persistence-13 and the two of
   * request server-persistence-15 (the tolerance of a piece of debris in a lasting contact) are the
   * AUTHORITATIVE ISLAND'S (a replica solves no contact). The `rules` message has the layout it had: a document
   * that states other values for them is the same bytes on the wire, and a receiver's document holds the DEFAULT's
   * values of them. They join the wire at the next protocol step.
   * (PROTOCOL 11 carries the host's bound of an island's work - `islandWorkPerTick` and its six weights, request lead-22 -
   * and `time.rateChangeLead`, request lead-20: eight float64s more, 1,534 bytes for the default document; the other
   * twenty of contact and the sender's two are still not carried: protocol11.test.ts.)
   */
  it('THE RULE FIELDS THAT ARE STATED AND NOT CARRIED: the sender\'s two limits and the twenty numbers of contact of the island are not in the `rules` message (1,534 bytes for the default document from protocol 11, 1,470 before its eight new floats); a server\'s document that states others arrives with the default\'s values of them and its own of every carried field', () => {
    const NOT_CARRIED = ['speculativeMargin', 'sweepSlack', 'contactReach', 'impactTolerance', 'penetrationSlop', 'correctionFraction', 'correctionMaxSpeed', 'impactTime', 'hypervelocityReferenceSpeed', 'explosionReachMinDeltaV', 'restRollingTime', 'outcomePositionTolerance', 'outcomeVelocityTolerance', 'outcomeAngleTolerance', 'outcomeFollowTime', 'fragmentMergeMass', 'fragmentMergeDistance', 'contactPairBudget', 'debrisOutcomePositionTolerance', 'debrisOutcomeVelocityTolerance'] as const;
    const d = DEFAULT_UNIVERSE_RULES;
    const plain = encodeMessage({ type: 'rules', rules: d });
    expect(plain.length).toBe(1470 + 8 * 8);
    // A rehearsal's document: every field that is not carried stated otherwise, and one carried field of each block.
    const contact = { ...d.contact, friction: 0.75 };
    for (const k of NOT_CARRIED) contact[k] = d.contact[k] * 3 + 1;
    const stated = { ...d, id: 'rehearsal', contact, limits: { ...d.limits, downstreamStructureBorrow: 12, downstreamOutcomeWait: 2, downstreamBytesPerSecond: 9000 } };
    const bytes = encodeMessage({ type: 'rules', rules: stated });
    // (The same layout: the id is two characters longer, nothing else is.)
    expect(bytes.length).toBe(plain.length + 'rehearsal'.length - 'default'.length);
    const got = (decodeOne(bytes) as Extract<ServerMessage, { type: 'rules' }>).rules;
    expect(got.id).toBe('rehearsal');
    expect([got.contact.friction, got.limits.downstreamBytesPerSecond]).toEqual([0.75, 9000]);
    expect([got.limits.downstreamStructureBorrow, got.limits.downstreamOutcomeWait]).toEqual([d.limits.downstreamStructureBorrow, d.limits.downstreamOutcomeWait]);
    for (const k of NOT_CARRIED) expect(got.contact[k], k).toBe(d.contact[k]);
    // What is not carried is every field of the block that the wire's layout does not name: 21 are carried (14, and protocol 11's 7), 20 are not.
    expect(Object.keys(d.contact)).toHaveLength(14 + 7 + NOT_CARRIED.length);
    // AND THE SENDER READS ITS OWN: a session made with the rehearsal's document has its budget's cap and time from it.
    expect(budgetOptionsOf(stated.limits)).toMatchObject({ structureBorrowSeconds: 12, outcomeWaitSeconds: 2 });
  });

  it('resync: forwarded to the universe, counted by its reason, and limited in the seat window (one dropped by the rate is said as `seat`)', () => {
    const g = online();
    const perSecond = DEFAULT_UNIVERSE_RULES.limits.seatRequestsPerSecond;
    g.s.tick(1000, 1000);
    for (let i = 0; i < perSecond + 1; i++) g.s.messages([{ type: 'resync', island: 3, epoch: 2, tick: 480 + i, reason: 'checksum' }]);
    expect(g.forwarded()).toEqual(new Array(perSecond).fill('resync'));
    expect(g.s.resyncs.checksum).toBe(perSecond);
    expect(g.s.dropped.seat).toBe(1);
    // The window's one answer names the kind; a resync has no request id.
    g.s.tick(2100, 2100);
    const limited = g.sent().filter((m) => m.type === 'rateLimited');
    expect(limited).toHaveLength(1);
    expect(limited[0]).toMatchObject({ what: 'seat', dropped: 1, ids: [] });
    // The next window takes one again.
    g.s.messages([{ type: 'resync', island: 3, epoch: 2, tick: 600, reason: 'ring' }]);
    expect(g.forwarded()).toEqual(['resync']);
    expect(g.s.resyncs.ring).toBe(1);
  });

  it('inputDropped: a sample stamped beyond the window is TOLD IN THE SAME FLUSH, with the pilot clock\'s tick, and its number is spent', () => {
    const g = online();
    g.s.tick(1000, 1000);
    g.sent();
    const tick = TICKS_PER_SECOND; // the live clock at up-time 1 s
    const beyond = tick + Math.ceil(DEFAULT_UNIVERSE_RULES.time.roundTripAllowance * TICKS_PER_SECOND) + 5;
    g.s.messages([{ type: 'input', samples: [sample(1, tick + 2), sample(2, beyond), sample(3, beyond + 1), sample(4, tick + 3)] }]);
    expect(g.forwarded()).toEqual(['input 1,4']);
    const told = g.sent().filter((m) => m.type === 'inputDropped');
    expect(told).toEqual([{ type: 'inputDropped', clockTick: tick, ranges: [{ from: 2, to: 3, reason: 'future' }] }]);
    expect(g.s.inputs.stats.dropped.future).toBe(2);
    // The same numbers again are repeats: nothing is forwarded and nothing more is said.
    g.s.messages([{ type: 'input', samples: [sample(2, tick + 2), sample(3, tick + 2)] }]);
    expect(g.forwarded()).toEqual([]);
    expect(g.sent().filter((m) => m.type === 'inputDropped')).toEqual([]);
    // A stamp before the buffer's span, in a message of its own.
    g.s.messages([{ type: 'input', samples: [sample(5, tick - 5 * TICKS_PER_SECOND - 10)] }]);
    expect(g.sent().filter((m) => m.type === 'inputDropped')).toEqual([{ type: 'inputDropped', clockTick: tick, ranges: [{ from: 5, to: 5, reason: 'past' }] }]);
  });

  it('inputDropped: over the input rate (with the window\'s rateLimited after it), without a pilot clock, and refused by the universe', () => {
    const g = online();
    g.s.tick(1000, 1000);
    g.sent();
    const tick = TICKS_PER_SECOND;
    const rate = DEFAULT_UNIVERSE_RULES.limits.inputsPerSecond;
    const many = Array.from({ length: rate + 3 }, (_, i) => sample(i + 1, tick + 1));
    for (let i = 0; i < many.length; i += 32) g.s.messages([{ type: 'input', samples: many.slice(i, i + 32) }]);
    const dropped = g.sent().filter((m): m is Extract<ServerMessage, { type: 'inputDropped' }> => m.type === 'inputDropped');
    expect(dropped.flatMap((m) => m.ranges)).toEqual([{ from: rate + 1, to: rate + 3, reason: 'rate' }]);
    // The universe did not take number 7 (the directory refused it): told at once, never acknowledged.
    expect(g.s.inputRefused(7)).toBe(true);
    expect(g.sent().filter((m) => m.type === 'inputDropped')).toEqual([{ type: 'inputDropped', clockTick: null, ranges: [{ from: 7, to: 7, reason: 'refused' }] }]);
    expect(g.s.inputRefused(7)).toBe(false);
    expect(g.s.inputApplied(7, tick + 1)).toBe(false);
    expect(g.s.retainedInputs().some((r) => r.sample.seq === 7)).toBe(false);
    // AN INPUT TOLD APPLIED CAN STILL BE TOLD DROPPED (request server-persistence-5: it was queued for a tick
    // ahead and its vessel left the island before): it goes from the buffer and the client is told; once.
    expect(g.s.inputApplied(8, tick + 1)).toBe(true);
    expect(g.s.inputRefused(8)).toBe(true);
    expect(g.s.retainedInputs().some((r) => r.sample.seq === 8)).toBe(false);
    expect(g.s.inputRefused(8)).toBe(false);

    // Without a pilot clock nothing can be placed: said, and the numbers are spent.
    const s = new ServerSession({ build: 'b', defsHash: 'd', serverId: 'gw', rules: DEFAULT_UNIVERSE_RULES, nonce: () => new Uint8Array(8) }, 0, 0);
    s.messages([{ type: 'hello', protocol: WIRE_PROTOCOL_VERSION, build: 'b', defsHash: 'd', cpuScore: null, resume: null }]);
    s.messages([{ type: 'auth', accountId: 'a', signature: new Uint8Array(2) }]);
    s.authResult({ ok: true, accountId: 'a', callsign: 'A', session: 'tok', liveClock: LIVE, serverMs: 0, upMs: 0 });
    s.drain();
    s.messages([{ type: 'input', samples: [sample(1, 10), sample(2, 11)] }]);
    const said = s.drain().flatMap((a) => (a.kind === 'send' ? a.records.map(decodeOne) : []));
    expect(said).toEqual([{ type: 'inputDropped', clockTick: null, ranges: [{ from: 1, to: 2, reason: 'noClock' }] }]);
    expect(s.inputs.lastSeen).toBe(2);
  });

  it('the client half forgets the samples an inputDropped names (they are not sent again), and keeps the others', () => {
    const w = new InputWindow();
    for (let i = 0; i < 4; i++) w.add({ ...LEVERS, throttle: 10 * i }, 100 + i, null);
    const gone = w.dropped({ type: 'inputDropped', clockTick: 90, ranges: [{ from: 2, to: 3, reason: 'future' }] });
    expect(gone.map((s) => s.seq)).toEqual([2, 3]);
    expect(w.pending.map((s) => s.seq)).toEqual([1, 4]);
    expect(w.message()!.samples.map((s) => s.seq)).toEqual([1, 4]);
  });

  // ------------------------------------------------------------------------------- control frames, the order

  /** The first random instance of a message that `has` what a test needs (the generators also make empty ones). */
  function sampleOf<T>(make: (g: Gen) => T | undefined): T {
    for (let seed = 1; seed < 500; seed++) {
      const v = make(new Gen(seed));
      if (v !== undefined) return v;
    }
    throw new Error('no random instance has what the test needs');
  }
  const keyVessel = sampleOf((g) => randomMessage('islandKey', g).vessels[0]);
  const pose = sampleOf((g) => randomMessage('islandDelta', g).vessels.find((v) => v.pose !== null)?.pose ?? undefined);
  /** A key of two members: the pilot's own at slot 0, another one `apart` metres from it at slot 1. */
  const key = (island: number, tick: number, apart = 0): Extract<ServerMessage, { type: 'islandKey' }> => ({
    type: 'islandKey',
    island,
    tick,
    vessels: [
      { ...keyVessel, slot: 0, acc: null },
      { ...keyVessel, slot: 1, acc: null, pos: { x: keyVessel.pos.x + apart, y: keyVessel.pos.y, z: keyVessel.pos.z } },
    ],
  });
  const controls = keyVessel.controls;
  const delta = (island: number, tick: number, keyTick: number): Extract<ServerMessage, { type: 'islandDelta' }> => ({ type: 'islandDelta', island, tick, keyTick, vessels: [{ slot: 0, pose, controls: null, partFast: null, contact: null }, { slot: 1, pose, controls, partFast: null, contact: null }] });
  const frame = (island: number, tick: number, keyTick: number, slot = 1): Extract<ServerMessage, { type: 'islandDelta' }> => ({ type: 'islandDelta', island, tick, keyTick, vessels: [{ slot, pose: null, controls: { ...controls, throttle: tick % 256 }, partFast: null, contact: null }] });
  const op = (island: number, vesselId: string, tick: number, seq: number, body: IslandOpBody): Extract<ServerMessage, { type: 'islandOp' }> => ({ type: 'islandOp', island, epoch: 0, tick, seq, vesselId, body, checksum: null });
  const remove = (island: number, tick: number, seq: number) => op(island, 'panel', tick, seq, { op: 'remove', slot: 1, reason: 'left' });

  it('a control frame is a delta of one vessel with the controls group alone: no supersede key, where every other delta has one', () => {
    expect(delta(1, 8, 0).vessels[0]!.pose).not.toBeNull();
    expect(isControlFrame(frame(1, 12, 0))).toBe(true);
    expect(isControlFrame(delta(1, 8, 0))).toBe(false);
    expect(isControlFrame({ vessels: [frame(1, 12, 0).vessels[0]!, frame(1, 12, 0, 0).vessels[0]!] })).toBe(false);
    expect(isControlFrame({ vessels: [{ slot: 0, pose: null, controls: null, partFast: null, contact: null }] })).toBe(false);
    expect(supersedeKey(frame(1, 12, 0))).toBeNull();
    expect(supersedeKey(delta(1, 8, 0))).toBe('islandDelta:1');
    // The bytes are those of protocol 6: a control frame is no new member.
    expect(decodeOne(encodeMessage(frame(1, 12, 0)))).toEqual(frame(1, 12, 0));
  });

  it('a control frame that waits is not replaced by the island\'s next delta, not made useless by a key, keeps its order among the operations, and takes nothing of the structure reserve', () => {
    const b = new DownstreamBudget({ ...NARROW, burstSeconds: 60, burstStructureShare: 0.5, ...NO_LOAN });
    const offer = (m: ServerMessage, at: number): void => {
      const control = m.type === 'islandDelta' && isControlFrame(m);
      const isFrame = (m.type === 'islandKey' || m.type === 'islandDelta') && !control;
      b.offer(encodeMessage(m), budgetClassOf(m), supersedeKey(m), at, { obsoletes: obsoletedKeys(m), op: operationRole(m), island: isFrame || m.type === 'islandOp' ? m.island : null, frame: isFrame, controlFrame: control });
    };
    const names = (list: { record: Uint8Array; key: string | null }[]): string[] =>
      list.map((x) => {
        const m = decodeOne(x.record);
        return m.type === 'islandDelta' ? (isControlFrame(m) ? `control@${m.tick}` : `delta@${m.tick}`) : m.type === 'islandOp' ? `op#${m.seq}` : m.type;
      });
    // The bucket far in debt, and the ordinary burst spent for this test: nothing of level 1 can borrow.
    b.take(0);
    b.offer(new Uint8Array(13_000), 1, null, 0);
    expect(b.take(0)).toHaveLength(1);
    const reserveBefore = b.structureLeft(0);
    expect(reserveBefore).toBeGreaterThan(0);
    offer(frame(1, 16, 0), 1);
    offer(remove(1, 12, 1), 2);
    offer(frame(1, 20, 0), 3);
    // The next delta and the next key of the island (which makes that delta useless): the frames stay.
    offer(delta(1, 16, 0), 4);
    offer(key(1, 20), 5);
    expect(b.waitingCount).toBe(4);
    expect(b.stats.superseded[1]).toBe(1);
    // The first record of the lane is a control frame: it may not draw the reserve, so the operation behind it waits with it.
    expect(names(b.take(6))).toEqual([]);
    expect(b.structureLeft(6)).toBe(reserveBefore);
    // Once the bucket has the bytes: in the order offered, the control frames among the operations, before the key.
    const out = names(b.take(3000));
    expect(out).toEqual(['control@16', 'op#1', 'control@20', 'islandKey']);
    expect(b.stats.maxReliableWaitMs).toBeGreaterThan(0);
  });

  it('the gateway session offers a control frame whole and reliable: twenty of a FAR member between the deltas all leave, in order, while the delta streams are shed', () => {
    const sent: Sent[] = [];
    const gw = new TestGateway({ bytesPerSecond: 600, burstSeconds: 0 }, (s) => sent.push(s));
    gw.session.setOwnSlot(0);
    gw.at(1000);
    // The member at slot 1 is far from the pilot's own vessel: its deltas are a part of their own.
    gw.push(key(1, 120, 10 * DEFAULT_UNIVERSE_RULES.limits.deltaNearDistance));
    let frames = 0;
    for (let i = 1; i <= 60; i++) {
      gw.at(1000 + i * 33);
      gw.push(delta(1, 120 + 4 * i, 120));
      if (i % 3 === 0) {
        gw.push(frame(1, 120 + 4 * i + 8, 120, 1));
        frames++;
      }
    }
    for (let t = 3000; t <= 8000; t += 250) gw.at(t);
    const deltas = sent.filter((s) => s.type === 'islandDelta');
    const control = deltas.filter((s) => s.key === null).map((s) => decodeOne(s.record) as Extract<ServerMessage, { type: 'islandDelta' }>);
    expect(frames).toBe(20);
    expect(control).toHaveLength(frames);
    expect(control.every((m) => isControlFrame(m) && m.vessels[0]!.slot === 1)).toBe(true);
    expect(control.map((m) => m.tick)).toEqual(Array.from({ length: frames }, (_, i) => 120 + 12 * (i + 1) + 8));
    // The near and the far part were shed (the budget is a tenth of the default): fewer left than were offered.
    expect(deltas.filter((s) => s.key === 'islandDelta:1').length).toBeLessThan(60);
    expect(deltas.filter((s) => s.key === 'islandDeltaFar:1').length).toBeLessThan(60);
    expect(deltas.filter((s) => s.key === 'islandDeltaFar:1').length).toBeGreaterThan(0);
  });

  it('THE ORDER OF THE STREAM: a delta that waits when an operation of its island is offered is dropped, a key that waits leaves before it, and another island\'s frames are left alone', () => {
    const b = new DownstreamBudget({ ...NARROW, burstSeconds: 0 });
    const offer = (m: ServerMessage, at: number): void => {
      const isFrame = m.type === 'islandKey' || m.type === 'islandDelta' || m.type === 'islandSlow' || m.type === 'islandEnter';
      b.offer(encodeMessage(m), budgetClassOf(m), supersedeKey(m), at, { obsoletes: obsoletedKeys(m), op: operationRole(m), island: isFrame || m.type === 'islandOp' ? m.island : null, frame: isFrame });
    };
    const names = (list: { record: Uint8Array; key: string | null }[]): string[] =>
      list.map((x) => {
        const m = decodeOne(x.record);
        return m.type === 'islandOp' ? `op#${m.seq}` : 'island' in m ? `${m.type}:${m.island}${'tick' in m ? `@${m.tick}` : ''}` : m.type;
      });
    b.take(0);
    // In debt beyond what the island's own records may borrow: a key and deltas of two islands wait.
    b.offer(new Uint8Array(13_000), 1, null, 0);
    expect(b.take(0)).toHaveLength(1);
    offer(key(1, 120), 1);
    offer(key(2, 120), 1);
    offer(delta(1, 124, 120), 2);
    offer(delta(2, 124, 120), 2);
    expect(names(b.take(3))).toEqual([]);
    // The panel leaves island 1 at tick 124: slot 1 means another member from here on.
    offer(remove(1, 124, 7), 4);
    expect(b.stats.framesDropped).toBe(1);
    expect(b.stats.framesPinned).toBe(1);
    // The delta made after the operation waits like any other.
    offer(delta(1, 128, 120), 5);
    const out = names(b.take(4000));
    expect(out.indexOf('islandKey:1@120')).toBeGreaterThanOrEqual(0);
    expect(out.indexOf('islandKey:1@120')).toBeLessThan(out.indexOf('op#7'));
    expect(out).not.toContain('islandDelta:1@124');
    expect(out.indexOf('op#7')).toBeLessThan(out.indexOf('islandDelta:1@128'));
    // Island 2 lost nothing.
    expect(out).toContain('islandKey:2@120');
    expect(out).toContain('islandDelta:2@124');
    // An outcome is no such operation (it is the whole member, named by its id): nothing is dropped for it.
    const dropped = b.stats.framesDropped;
    offer(delta(1, 132, 120), 4001);
    offer(op(1, 'alpha', 132, 8, { op: 'outcome', slot: 0, outcomes: ['partDestroyed'], member: new Uint8Array(8) }), 4002);
    expect(b.stats.framesDropped).toBe(dropped);
  });

  it('THE ORDER OF THE STREAM in the socket\'s send queue: a newer frame takes no place before a reliable record queued after the older one', () => {
    let buffered = 1 << 20;
    const frames: Uint8Array[] = [];
    const transport: Transport = { kind: 'test', state: 'open', get bufferedAmount() { return buffered; }, setHandler: () => undefined, send: (f) => void frames.push(f.slice()), close: () => undefined };
    const sender = new Sender(transport);
    const record = (m: ServerMessage): Uint8Array => encodeMessage(m);
    sender.pushRecord(record(delta(1, 124, 120)), 'islandDelta:1', 0);
    sender.pushRecord(record({ type: 'pads', pads: [] }), 'pads', 0);
    sender.pushRecord(record(remove(1, 124, 7)), null, 1);
    // A newer delta of the island, made after the operation: the older one goes, the newer is queued behind the operation.
    sender.pushRecord(record(delta(1, 128, 120)), 'islandDelta:1', 2);
    // A view model is replaced in place, as before.
    sender.pushRecord(record({ type: 'pads', pads: [] }), 'pads', 2);
    // With nothing reliable behind it a frame is replaced in place too.
    sender.pushRecord(record(delta(1, 132, 120)), 'islandDelta:1', 3);
    expect(sender.stats.superseded).toBe(3);
    buffered = 0;
    sender.flush();
    const got = frames.flatMap((f) => decodeFrame(f, { source: 'server' }).messages as ServerMessage[]).map((m) => (m.type === 'islandDelta' ? `delta@${m.tick}` : m.type));
    expect(got).toEqual(['pads', 'islandOp', 'delta@132']);
  });

  // ------------------------------------------------------------------------------- members ahead of their producers

  it('`toClockId` of a rejoin offer and `liftoffTick` of a ship are members every producer states (the `?` of both is gone, builder 5): an id after `toTick`, a nullable tick after `presence`, as protocol 7 put them on the wire', () => {
    const offerOf = (o: TimeOffer): TimeOffer => {
      const m: ServerMessage = { type: 'clock', role: 'own', clock: LIVE, maxRate: 1, offers: [o] };
      return (decodeOne(encodeMessage(m)) as Extract<ServerMessage, { type: 'clock' }>).offers[0]!;
    };
    expect(offerOf({ kind: 'rejoin', toTick: 480, toClockId: 'live', label: 'REJOIN' })).toEqual({ kind: 'rejoin', toTick: 480, toClockId: 'live', label: 'REJOIN' });
    // ("" is what a producer that did not state the id was read back as while the member was optional: the same bytes.)
    expect(offerOf({ kind: 'rejoin', toTick: 480, toClockId: '', label: 'REJOIN' })).toEqual({ kind: 'rejoin', toTick: 480, toClockId: '', label: 'REJOIN' });
    const clock = (o: TimeOffer): Uint8Array => encodeMessage({ type: 'clock', role: 'own', clock: LIVE, maxRate: 1, offers: [o] });
    // The id is a length and its characters: four more bytes for "live" than for "".
    expect(clock({ kind: 'rejoin', toTick: 480, toClockId: 'live', label: 'REJOIN' }).length - clock({ kind: 'rejoin', toTick: 480, toClockId: '', label: 'REJOIN' }).length).toBe(4);

    const base: ShipRecord = { ...sampleOf((g) => randomMessage('ships', g).ships[0]) };
    const ships = (s: ShipRecord): Uint8Array => encodeMessage({ type: 'ships', ships: [s] });
    const back = (s: ShipRecord): ShipRecord => (decodeOne(ships(s)) as Extract<ServerMessage, { type: 'ships' }>).ships[0]!;
    expect(back({ ...base, liftoffTick: 4800 }).liftoffTick).toBe(4800);
    expect(back({ ...base, liftoffTick: null }).liftoffTick).toBeNull();
    // A nullable tick: one byte when null, nine when stated.
    expect(ships({ ...base, liftoffTick: 4800 }).length - ships({ ...base, liftoffTick: null }).length).toBe(8);
  });

  // ------------------------------------------------------------------------------- the account's bucket

  /**
   * A client that loses its socket every `everyS` seconds for ten minutes while its island presses (a delta of
   * 400 B thirty times a second: twice the sustained budget). With `account` every session of it adopts the
   * account's bucket, as the gateway does; without, every socket has a bucket and a burst of its own.
   */
  function storm(everyS: number, account: BudgetAccount | null): { bytes: number; sessions: number; burstSeconds: number } {
    const l = NARROW_RULES.limits;
    const record = new Uint8Array(400);
    let bytes = 0;
    let burstSeconds = 0;
    let sessions = 0;
    let b: DownstreamBudget | null = null;
    const windowMs = l.downstreamBurstWindow * 1000;
    for (let t = 0; t <= windowMs; t += 33) {
      if (b === null || Math.floor(t / (everyS * 1000)) !== Math.floor((t - 33) / (everyS * 1000))) {
        if (b) burstSeconds += b.stats.burstSeconds;
        b = new DownstreamBudget(NARROW);
        if (account) b.adopt(account, t);
        sessions++;
      }
      b.offer(record, 1, 'islandDelta:1', t);
      for (const r of b.take(t)) bytes += r.record.length;
    }
    burstSeconds += b!.stats.burstSeconds;
    return { bytes, sessions, burstSeconds };
  }

  it('THE RECONNECT STORM: with the account\'s bucket an account that reconnects every 5 s (and every second) gets the sustained budget and ONE burst allowance in the window, no more; without it, a fresh bucket and burst per socket', () => {
    const l = NARROW_RULES.limits;
    const windowS = l.downstreamBurstWindow;
    const sustained = l.downstreamBytesPerSecond * windowS;
    const oneBurst = l.downstreamBurstSeconds * (l.downstreamBurstBytesPerSecond - l.downstreamBytesPerSecond);
    // The bucket itself and the one second of debt a level that may borrow can take.
    const slack = 2 * l.downstreamBytesPerSecond + 400;
    const steady = storm(windowS + 1, new BudgetAccount());
    expect(steady.sessions).toBe(1);
    expect(steady.bytes).toBeLessThanOrEqual(sustained + oneBurst + slack);
    for (const everyS of [5, 1]) {
      const kept = storm(everyS, new BudgetAccount());
      expect(kept.sessions).toBeGreaterThanOrEqual(windowS / everyS);
      // The account's ten-minute average: the sustained budget plus one burst (the lead's line), as one socket's.
      expect(kept.bytes).toBeLessThanOrEqual(sustained + oneBurst + slack);
      expect(kept.bytes).toBeGreaterThan(0.9 * steady.bytes);
      expect(kept.burstSeconds).toBeLessThanOrEqual(l.downstreamBurstSeconds * (1 - l.downstreamBurstStructureShare) + 0.1);
      // WITHOUT the account every socket starts with a full bucket and a burst allowance of its own.
      const fresh = storm(everyS, null);
      expect(fresh.bytes).toBeGreaterThan(sustained + oneBurst + slack);
      console.log(`reconnect every ${everyS} s for ${windowS} s (${kept.sessions} sockets), a pressing island: ${(kept.bytes / windowS).toFixed(0)} B/s with the account's bucket (one socket: ${(steady.bytes / windowS).toFixed(0)} B/s; the line: ${((sustained + oneBurst) / windowS).toFixed(0)} B/s), ${(fresh.bytes / windowS).toFixed(0)} B/s with a bucket per socket`);
    }
  });

  it('the account\'s bucket through the gateway session: a second session of the account goes on in the first one\'s debt, and the time away refills at the sustained rate only', () => {
    const account = new BudgetAccount();
    const open = (now: number): ServerSession => {
      const s = new ServerSession({ build: 'b', defsHash: 'd', serverId: 'gw', rules: NARROW_RULES, nonce: () => new Uint8Array(8) }, now, now);
      s.messages([{ type: 'hello', protocol: WIRE_PROTOCOL_VERSION, build: 'b', defsHash: 'd', cpuScore: null, resume: null }]);
      s.messages([{ type: 'auth', accountId: 'a', signature: new Uint8Array(2) }]);
      s.authResult({ ok: true, accountId: 'a', callsign: 'A', session: 'tok', liveClock: LIVE, serverMs: 0, upMs: 0, budget: account });
      s.setClock(LIVE);
      s.drain();
      return s;
    };
    const first = open(0);
    // A reliable record of the island's class of twice the bucket: the account is a second of budget in debt.
    const slow: ServerMessage = { type: 'islandSlow', island: 1, tick: 0, vessels: Array.from({ length: 450 }, (_, i) => ({ slot: i, resources: [{ part: 1, index: 0, fraction: 0 }, { part: 2, index: 0, fraction: 0 }, { part: 3, index: 0, fraction: 0 }], temps: [{ part: 1, kelvin: 300 }, { part: 2, kelvin: 300 }] })) };
    const size = encodeMessage(slow).length;
    expect(size).toBeGreaterThan(NARROW_RULES.limits.downstreamBytesPerSecond);
    expect(size).toBeLessThan(1.9 * NARROW_RULES.limits.downstreamBytesPerSecond);
    first.push(slow);
    expect(first.drain().some((a) => a.kind === 'send')).toBe(true);
    expect(account.tokens).toBeLessThan(0);
    const debt = account.tokens!;
    first.takeOver();
    // The second session, half a second later: the same bucket, refilled by half a second of the sustained rate.
    const second = open(500);
    expect(second.budget.waitingCount).toBe(0);
    const refilled = debt + 0.5 * NARROW_RULES.limits.downstreamBytesPerSecond;
    expect(account.tokens!).toBeLessThanOrEqual(refilled);
    expect(account.tokens!).toBeGreaterThan(refilled - 400);
  });
});
