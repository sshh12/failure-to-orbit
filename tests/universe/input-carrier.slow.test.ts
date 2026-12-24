/**
 * PROTOCOL 10's CARRIER, THE HOST'S STREAM (request universe-directory-43 and its amendment of 2026-12-08; the lead's
 * decision on request universe-directory-6; `IslandStream.inputTaken`, `MessagesOptions.carryInputs`).
 *
 * THE LAW: a session that is given an island's bytes at one tick is handed, from then on, EVERY input the island takes
 * that those bytes do not hold (of a kind `carriedByInput` names), EXACTLY ONCE, in the island's canonical order within a
 * stamp, with its stamp, as the `input` operation - and the island is not said again for it. Never to a session whose
 * bytes hold it (an `islandEnter` written after the input was queued), never to the author of a command.
 *
 * THE SCENE: three ferries 150 m apart in one island of a SHARED host (the canonical cut), Ann's, Bob's and Cy's, each
 * seated; a replica of each session fed nothing but the stream (./replica.ts, landing by the cut). For every kind the
 * host can give an island, AT ONCE (stamped where the island stands) and QUEUED (stamped nine ticks ahead, off the
 * grid), given through the journaled island (`UniverseHost.journaled`, a session's seat's way) or, a pilot's command,
 * through the host's input route (`UniverseHost.input`): Cy's session is sent its island again right after a queued one
 * is given (an `islandEnter` written after the queueing: its bytes hold the input). Then, at every pass end from the
 * input's tick to a second after it - the next landing, the next control tick, a second later among them - every
 * replica stands at the island's tick and is its replicated hash; Bob's replica applied the input exactly once (Ann's
 * not, when it is her own command); Cy's not at all when it was in the bytes it was sent; no session was sent the
 * island for it. The twin: the stream of protocol 9 (`carryInputs` false) sends the island again for each.
 */
import { said } from '../support/said';
import { describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import type { IslandInput } from '@/sim/island';
import { decodeIslandInput } from '@/sim/island/codec';
import type { SeatInput } from '@/universe/host';
import { HostMessages } from '@/universe/messages';
import { DIRECTORY_ACCOUNT } from '@/universe/records';
import { FERRY, hostRig, type HostRig } from './hostRig';
import { Replica, flyControlTicks, wireExact } from './replica';

/** The ticks a queued input is stamped ahead of the island (off its grid: the island lands on multiples of 4 at rate 1). */
const AHEAD = 9;

interface Scene {
  rg: HostRig;
  feed: HostMessages;
  islandId: string;
  ann: Replica;
  bob: Replica;
  cy: Replica;
  pass(): Promise<void>;
}

/** `rails`: the three parked on one orbit 600 m apart (the island coasts on rails and lands on its grid, canonical-cut.test.ts's scene); else 150 m apart, inside each other's margin (the island steps every tick). */
async function scene(carryInputs: boolean, rails = false): Promise<Scene> {
  const rg = await hostRig(undefined, { recordOps: true, padDuties: false, shared: true });
  const feed = new HostMessages(rg.host, { carryInputs });
  if (rails) {
    rg.parked('alpha', 'ann', 0, undefined, FERRY);
    rg.parked('beta', 'bob', 600, undefined, FERRY);
    rg.parked('gamma', 'cy', -600, undefined, FERRY);
  } else {
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.ship('beta', 'bob', { x: 0, y: 150, z: 0 }, v3.zero(), FERRY);
    rg.ship('gamma', 'cy', { x: 0, y: -150, z: 0 }, v3.zero(), FERRY);
  }
  rg.seat('ann', 'alpha');
  rg.seat('bob', 'beta');
  rg.seat('cy', 'gamma');
  await rg.fly(3);
  const islandId = rg.host.islandOfMember('alpha')!.id;
  expect(rg.host.islandOfMember('beta')!.id).toBe(islandId);
  expect(rg.host.islandOfMember('gamma')!.id).toBe(islandId);
  expect(rg.host.islands.get(islandId)!.island.canonicalCut).toBe(true);
  const [ann, bob, cy] = ['ann', 'bob', 'cy'].map((a) => {
    const r = new Replica(rg, feed, a);
    r.cut = 'canonical';
    r.sync();
    return r;
  }) as [Replica, Replica, Replica];
  let slice = 0;
  const pass = async (): Promise<void> => {
    rg.time.advance(slice++ % 3 === 2 ? 34 : 33);
    await rg.host.runAwaited({ upMs: rg.time.upMs() });
  };
  return { rg, feed, islandId, ann, bob, cy, pass };
}

/** How often a replica applied this input (by its account, sequence and kind: a carried one is restamped where it was applied). */
const appliedCount = (r: Replica, input: IslandInput): number => r.inputsApplied.filter((i) => i.accountId === input.accountId && i.seq === input.seq && i.kind === input.kind).length;

type Given = { by: 'island'; input: (tick: number, seq: number) => IslandInput } | { by: 'pilot'; seat: SeatInput };

/** Every kind the host gives an island and the `input` operation carries (the `add` input the host never gives: its own `add` call is a row of its own, `UNCARRIED`; a `remove` input is the directory's, flown in the product's scenes). */
const KINDS: { name: string; given: Given }[] = [
  { name: 'seat (Dan aboard Cy\'s ferry)', given: { by: 'island', input: (tick, seq) => (said({ tick, accountId: 'dan', seq, kind: 'seat', vesselId: 'gamma', aboard: true })) } },
  { name: 'helm (to Dan)', given: { by: 'island', input: (tick, seq) => ({ tick, accountId: 'cy', seq, kind: 'helm', vesselId: 'gamma', pilot: 'dan', craftId: null, controlPartKey: null }) } },
  { name: 'helm (back to Cy)', given: { by: 'island', input: (tick, seq) => ({ tick, accountId: 'dan', seq, kind: 'helm', vesselId: 'gamma', pilot: 'cy', craftId: null, controlPartKey: null }) } },
  { name: 'seat (Dan leaves)', given: { by: 'island', input: (tick, seq) => (said({ tick, accountId: 'dan', seq, kind: 'seat', vesselId: 'gamma', aboard: false })) } },
  { name: 'reservation (granted)', given: { by: 'island', input: (tick, seq) => ({ tick, accountId: DIRECTORY_ACCOUNT, seq, kind: 'reservation', vesselId: 'gamma', state: 'granted' }) } },
  { name: 'reservation (committed)', given: { by: 'island', input: (tick, seq) => ({ tick, accountId: DIRECTORY_ACCOUNT, seq, kind: 'reservation', vesselId: 'gamma', state: 'committed' }) } },
  { name: 'timer (Bob\'s stick is released)', given: { by: 'island', input: (tick, seq) => ({ tick, accountId: 'bob', seq, kind: 'timer', timer: 'handsOff', vesselId: 'beta' }) } },
  { name: 'timer (Bob\'s engines are shut)', given: { by: 'island', input: (tick, seq) => ({ tick, accountId: 'bob', seq, kind: 'timer', timer: 'enginesOff', vesselId: 'beta' }) } },
  { name: 'rate (the clock\'s own)', given: { by: 'island', input: (tick, seq) => ({ tick, accountId: DIRECTORY_ACCOUNT, seq, kind: 'rate', rate: 1 }) } },
  { name: 'mergeAt (none)', given: { by: 'island', input: (tick, seq) => ({ tick, accountId: DIRECTORY_ACCOUNT, seq, kind: 'mergeAt', mergeTick: null }) } },
  { name: 'protect (Cy\'s ferry)', given: { by: 'island', input: (tick, seq) => ({ tick, accountId: DIRECTORY_ACCOUNT, seq, kind: 'protect', vesselId: 'gamma', on: true }) } },
  { name: 'protect (taken back)', given: { by: 'island', input: (tick, seq) => ({ tick, accountId: DIRECTORY_ACCOUNT, seq, kind: 'protect', vesselId: 'gamma', on: false }) } },
  { name: 'settle (Cy\'s ferry)', given: { by: 'island', input: (tick, seq) => ({ tick, accountId: DIRECTORY_ACCOUNT, seq, kind: 'settle', vesselId: 'gamma' }) } },
  { name: 'clearing (a pair made)', given: { by: 'island', input: (tick, seq) => ({ tick, accountId: DIRECTORY_ACCOUNT, seq, kind: 'clearing', a: 'alpha', b: 'beta', on: true, sinceTick: tick }) } },
  { name: 'clearing (taken away)', given: { by: 'island', input: (tick, seq) => ({ tick, accountId: DIRECTORY_ACCOUNT, seq, kind: 'clearing', a: 'alpha', b: 'beta', on: false, sinceTick: tick }) } },
  { name: 'command lights (Ann\'s)', given: { by: 'pilot', seat: { kind: 'command', vesselId: 'alpha', command: { kind: 'lights' } } } },
  { name: 'command sas (Ann\'s: one of the helm\'s four, amendment A)', given: { by: 'pilot', seat: { kind: 'command', vesselId: 'alpha', command: { kind: 'sas', on: false } } } },
  { name: 'command rcs (Ann\'s)', given: { by: 'pilot', seat: { kind: 'command', vesselId: 'alpha', command: { kind: 'rcs', on: true } } } },
];

interface Flown {
  /** Pass ends compared, from the input's tick on (the first is the next landing at or after it). */
  compared: number;
  /** The first tick compared, and the tick the input was applied at. */
  first: number;
  tick: number;
  input: IslandInput;
  /** Carried inputs Cy was handed meanwhile (from her island sent again, for a queued one). */
  cyHanded: number;
}

/** One input given at once or queued; every replica compared at every pass end from its tick to a second after it. */
async function flyOne(s: Scene, given: Given, queued: boolean): Promise<Flown> {
  const { rg, islandId, ann, bob, cy } = s;
  const h = rg.host.islands.get(islandId)!;
  const tick = h.island.tick + (queued ? AHEAD : 0);
  let input: IslandInput;
  if (given.by === 'island') {
    input = given.input(tick, rg.u.nextInputSeq(islandId) ?? 0);
    const receipt = rg.host.journaled(islandId)!.applyInput(input);
    expect(receipt.accepted, `${input.kind}: ${receipt.reason ?? ''}`).toBe(true);
  } else {
    const stamp = ann.press(given.seat, queued ? AHEAD : 0);
    expect(stamp).toBe(tick);
    const sent = rg.host.journalOf(islandId).filter((r) => r.kind === 'input' && (r.input as IslandInput).accountId === 'ann');
    input = sent[sent.length - 1]!.input as IslandInput;
  }
  const cyBefore = cy.inputs;
  // A SESSION SENT ITS ISLAND BETWEEN THE QUEUEING AND THE TICK: Cy asks for it again (its bytes hold the queued input).
  if (queued) {
    s.feed.resync('cy');
    cy.sync();
  }
  const cyEntered = cy.inputs;
  let compared = 0;
  let first = -1;
  for (let n = 0; h.island.tick < tick + 30 * 4 + 4; n++) {
    if (n > 200) throw new Error(`the island did not reach tick ${tick + 124} (it stands at ${h.island.tick})`);
    await s.pass();
    for (const r of [ann, bob, cy]) r.sync();
    if (h.island.tick < tick) continue;
    if (first < 0) first = h.island.tick;
    for (const r of [ann, bob, cy]) {
      expect(r.island!.tick, `${r.accountId}'s replica stands where the island does`).toBe(h.island.tick);
      expect(r.island!.replicatedHash(), `${input.kind} ${queued ? 'queued' : 'at once'}: ${r.accountId}'s replica at ${h.island.tick} (${compared} compared before)`).toBe(h.island.replicatedHash());
    }
    compared++;
  }
  // EXACTLY ONCE to Bob; to Ann not her own command; to Cy not again when her bytes held it.
  expect(appliedCount(bob, input), `Bob applied ${input.kind} once`).toBe(1);
  if (given.by === 'pilot') expect(appliedCount(ann, input), 'Ann is not handed her own command').toBe(0);
  else expect(appliedCount(ann, input)).toBe(1);
  // (Cy's count of inputs handed may grow by what the host gives on its own meanwhile: its protection rule takes back a
  // craft's protection at its next look. This input is judged by its own account, sequence and kind.)
  expect(appliedCount(cy, input), queued ? 'Cy, sent the island after the queueing, is not handed it' : 'Cy is handed it once').toBe(queued ? 0 : 1);
  return { compared, first, tick, input, cyHanded: cy.inputs - (queued ? cyEntered : cyBefore) };
}

describe('protocol 10: the host\'s stream carries every input the island takes as the input operation (request universe-directory-43)', () => {
  it.each([
    ['an island that steps every tick (150 m apart)', false],
    ['an island on rails that lands on its grid (600 m apart)', true],
  ])('%s - every kind the host gives, at once and queued nine ticks ahead off the grid: each replica fed the stream alone is the island\'s replicated hash at every pass end from the input\'s tick to a second after it; Bob is handed it exactly once, Ann not her own command, Cy not when the island she was sent after the queueing holds it; no session is sent the island for any', async (_what, rails) => {
    const s = await scene(true, rails);
    const lines: string[] = [];
    for (const { name, given } of KINDS) {
      for (const queued of [false, true]) {
        const f = await flyOne(s, given, queued);
        // (The next landing at or after its tick, the next control tick and a second later are among the pass ends compared.)
        expect(f.first - f.tick).toBeLessThanOrEqual(4);
        expect(f.compared).toBeGreaterThanOrEqual(30);
        lines.push(`${name} ${queued ? 'queued' : 'at once'}: tick ${f.tick}, compared ${f.compared} pass ends from ${f.first}; Cy handed ${f.cyHanded} carried input(s) meanwhile`);
      }
    }
    // NO ISLAND SAID AGAIN for any of them: Ann and Bob entered once; Cy once and again at each of her asks.
    expect(s.ann.reasons()).toEqual([['entered', 1]]);
    expect(s.bob.reasons()).toEqual([['entered', 1]]);
    expect(s.cy.reasons()).toEqual([['entered', 1], ['asked', KINDS.length]]);
    console.info(`protocol 10's carrier, ${KINDS.length} kinds at once and queued:\n  ${lines.join('\n  ')}\n  inputs handed: ann ${s.ann.inputs}, bob ${s.bob.inputs}, cy ${s.cy.inputs}`);
  }, 240_000);

  it('two inputs of two accounts queued for one tick, given against the canonical order (amendment B): carried in the island\'s order, the replicas are the island where it applied them', async () => {
    const s = await scene(true);
    const h = s.rg.host.islands.get(s.islandId)!;
    const t = h.island.tick + AHEAD;
    const island = s.rg.host.journaled(s.islandId)!;
    // ('zz' given first, a merge tick far ahead; 'aa' after, none: the island applies 'aa' first - it ends WITH the tick.)
    const far = t + 1_000_000;
    expect(island.applyInput({ tick: t, accountId: 'zz', seq: 1, kind: 'mergeAt', mergeTick: far }).accepted).toBe(true);
    expect(island.applyInput({ tick: t, accountId: 'aa', seq: 1, kind: 'mergeAt', mergeTick: null }).accepted).toBe(true);
    for (let n = 0; h.island.tick < t + 8; n++) {
      if (n > 20) throw new Error('the island did not pass the tick');
      await s.pass();
      for (const r of [s.ann, s.bob]) r.sync();
    }
    expect(h.island.mergeTick).toBe(far);
    for (const r of [s.ann, s.bob]) {
      // (Carried when queued, in the order given; the replica's island queued both and applied them in its own order.)
      expect(r.inputsApplied.slice(-2).map((i) => i.accountId)).toEqual(['zz', 'aa']);
      expect(r.queuedOnReceipt).toBeGreaterThanOrEqual(2);
      expect(r.island!.mergeTick).toBe(far);
      expect(r.island!.replicatedHash()).toBe(h.island.replicatedHash());
    }
  }, 60_000);

  /**
   * THE ROUTE STATED (protocol 11's `ahead`; request lead-25, the sender's half of request universe-directory-49 A). The
   * `input` operation says how far ahead of the authoritative island the host took the input: its stamp less the tick the
   * island stood at in the call (`IslandStream.inputTaken`, told by `UniverseHost.giveInput` right after the island's
   * `applyInput`, which moves no island) - k > 0 for an input the island QUEUED, standing at `tick - k`; 0 for one it took
   * in the call, at its stamp, and for one stamped before the island's tick (late: applied at once and carried restamped
   * at the island's tick). Read off the wire, each operation decoded as a client decodes it; then the replicas of every
   * session are the island at every pass end to a second past the queued one's tick (the route they placed it by is the
   * island's).
   */
  it('THE ROUTE STATED (protocol 11, `ahead`): an input queued nine ticks ahead is carried with ahead 9 - its stamp less the island\'s tick at the take; one at the island\'s tick, and one stamped five ticks before it (late, carried restamped there), with 0; every replica is the island after', async () => {
    const s = await scene(true);
    const h = s.rg.host.islands.get(s.islandId)!;
    const island = s.rg.host.journaled(s.islandId)!;
    const carried = (): { tick: number; ahead: number; seq: number; at: number }[] =>
      s.bob.sync().flatMap((m) => (m.type === 'islandOp' && m.body.op === 'input' ? [{ tick: m.tick, ahead: m.body.ahead, seq: decodeIslandInput(m.body.input).seq, at: decodeIslandInput(m.body.input).tick }] : []));
    carried();
    const at = h.island.tick;
    const give = (tick: number, on: boolean): number => {
      const seq = s.rg.u.nextInputSeq(s.islandId) ?? 0;
      const receipt = island.applyInput({ tick, accountId: DIRECTORY_ACCOUNT, seq, kind: 'protect', vesselId: 'gamma', on });
      expect(receipt.accepted, receipt.reason ?? '').toBe(true);
      return seq;
    };
    const queued = give(at + AHEAD, true);
    const now = give(at, true);
    const late = give(at - 5, false);
    expect(h.island.tick, 'no input moved the island').toBe(at);
    const ops = carried();
    expect(ops.map((o) => [o.seq, o.tick, o.at, o.ahead]), 'each input operation: its seq, the message\'s stamp, the input\'s own stamp, its route').toEqual([
      [queued, at + AHEAD, at + AHEAD, AHEAD],
      [now, at, at, 0],
      [late, at, at, 0],
    ]);
    let compared = 0;
    for (let n = 0; h.island.tick < at + AHEAD + 120; n++) {
      if (n > 200) throw new Error('the island did not pass a second after the queued input');
      await s.pass();
      for (const r of [s.ann, s.bob, s.cy]) {
        r.sync();
        expect(r.island!.tick).toBe(h.island.tick);
        expect(r.island!.replicatedHash(), `${r.accountId}'s replica at ${h.island.tick}`).toBe(h.island.replicatedHash());
      }
      compared++;
    }
    expect(compared).toBeGreaterThan(30);
  }, 60_000);

  /**
   * THE RESERVATION SCENE (host.test.ts's held island, U4): a ship parked 150 m ahead of Ann with its head two seconds
   * ahead of her clock; when her clock reaches it the island admits it (the host's `add` call: an islandEnter, which no
   * carrier ends) and the directory grants its reservation (an island input). Before the carrier Ann's session is sent
   * the island again for the grant; carried, it is an `input` operation, and her replica is the island at every pass end.
   */
  it.each([
    ['the stream of protocol 9 (carryInputs false)', false],
    ['protocol 10\'s carrier (carryInputs true)', true],
  ])('a copy admitted and its reservation granted, %s: the islandEnter of the session, and its replica the island at every pass end', async (_stream, carryInputs) => {
    const rg = await hostRig(undefined, { recordOps: true });
    const feed = new HostMessages(rg.host, { carryInputs });
    rg.parked('ann-1', 'ann', 0, undefined, FERRY);
    const { islandId } = rg.seat('ann', 'ann-1');
    const ann = new Replica(rg, feed, 'ann');
    ann.sync();
    let compared = 0;
    const each = (): void => {
      ann.sync();
      const h = rg.host.islands.get(islandId)!;
      if (ann.island!.tick !== h.island.tick) return;
      expect(ann.island!.replicatedHash(), `the replica at ${h.island.tick}`).toBe(h.island.replicatedHash());
      compared++;
    };
    await flyControlTicks(rg, 1.5, each);
    const head = rg.u.liveTick() + 2 * 120 + 12;
    rg.parked('parked', 'own', 150, head);
    await flyControlTicks(rg, 5, each);
    const rec = rg.u.islands.get(islandId)!;
    expect([...rec.copies.values()].map((c) => [c.vesselId, c.reservation])).toEqual([['parked', 'granted']]);
    const reasons = Object.fromEntries(ann.reasons());
    expect(reasons).toEqual(carryInputs ? { entered: 1, add: 1 } : { entered: 1, add: 1, 'input reservation': 1 });
    expect(compared).toBeGreaterThan(100);
    console.info(`a reservation, ${carryInputs ? 'carried' : 'protocol 9'}: islandEnter ${JSON.stringify(ann.reasons())}; carried inputs handed ${ann.inputs} (${ann.inputsApplied.map((i) => i.kind).join(', ')}); ${compared} pass ends compared`);
  }, 120_000);

  /**
   * THE STREAM'S BYTES A SECOND FOR FIVE PILOTS UNDER THRUST, BEFORE AND AFTER (the lead's measure for F19's item 1): five
   * ferries 150 m apart in one island, each pilot at her own throttle and stick (a lever every four control ticks), and
   * each switching her lights once, at the fifth second. Every session fed the stream through the wire's codec, a key a
   * second and a delta at the floor between (./replica.ts `sync('keysAndDeltas')`); what each is sent, by message type.
   */
  it('five pilots under thrust for ten seconds, each switching her lights once: what every session is sent a second, on the stream of protocol 9 and carried', async () => {
    const said: string[] = [];
    const totals: number[] = [];
    for (const carryInputs of [false, true]) {
      const rg = await hostRig(undefined, { recordOps: true, padDuties: false, shared: true });
      const feed = new HostMessages(rg.host, { carryInputs });
      const pilots = ['ann', 'bob', 'cy', 'dee', 'eve'];
      pilots.forEach((p, i) => rg.ship(`${p}-1`, p, { x: 0, y: 150 * i, z: 0 }, v3.zero(), FERRY));
      for (const p of pilots) rg.seat(p, `${p}-1`);
      await rg.fly(2);
      const islandId = rg.host.islandOfMember('ann-1')!.id;
      for (const p of pilots) expect(rg.host.islandOfMember(`${p}-1`)!.id).toBe(islandId);
      const replicas = pilots.map((p) => new Replica(rg, feed, p));
      for (const r of replicas) r.sync('keysAndDeltas');
      const before = replicas.map((r) => [...r.bytes.values()].reduce((a, b) => a + b, 0));
      const SECONDS = 10;
      await flyControlTicks(rg, SECONDS, (k) => {
        replicas.forEach((r, i) => {
          r.sync('keysAndDeltas');
          if (k % 4 === i % 4) r.press({ kind: 'controls', vesselId: `${pilots[i]}-1`, controls: wireExact({ throttle: 0.02 + 0.01 * Math.sin(k * 0.1 + i), pitch: 0.2 * Math.sin(k * 0.05 + i) }), sasHold: null });
          if (k === 150 + i) r.press({ kind: 'command', vesselId: `${pilots[i]}-1`, command: { kind: 'lights' } });
        });
      });
      for (const r of replicas) r.sync('keysAndDeltas');
      const perSecond = replicas.map((r, i) => ([...r.bytes.values()].reduce((a, b) => a + b, 0) - before[i]!) / SECONDS);
      const mean = perSecond.reduce((a, b) => a + b, 0) / perSecond.length;
      totals.push(mean);
      const kinds = [...replicas[1]!.bytes].map(([t, n]) => `${t} ${(n / SECONDS).toFixed(0)}`).join(', ');
      said.push(`${carryInputs ? 'carried' : 'protocol 9'}: ${mean.toFixed(0)} B/s a session (${perSecond.map((x) => x.toFixed(0)).join(', ')}); bob's by type ${kinds}; islandEnter bob ${JSON.stringify(replicas[1]!.reasons())}`);
      if (carryInputs) for (const r of replicas) expect(r.reasons()).toEqual([['entered', 1]]);
      else expect(replicas[1]!.reasons()).toEqual([['entered', 1], ['command lights', 4]]);
      rg.host.dispose();
    }
    console.info(`five pilots under thrust, ten seconds:\n  ${said.join('\n  ')}`);
    // The four other pilots' lights are four islands said again on the stream of protocol 9; carried, four inputs.
    expect(totals[1]!).toBeLessThan(totals[0]!);
  }, 240_000);

  it('TWIN: the stream of protocol 9 (carryInputs false) sends the island again for each - a seat, a protect, Ann\'s lights to Bob', async () => {
    const s = await scene(false);
    const island = s.rg.host.journaled(s.islandId)!;
    const tick = (): number => s.rg.host.islands.get(s.islandId)!.island.tick;
    island.applyInput(said({ tick: tick(), accountId: 'dan', seq: 1, kind: 'seat', vesselId: 'gamma', aboard: true }));
    s.bob.sync();
    island.applyInput({ tick: tick(), accountId: DIRECTORY_ACCOUNT, seq: s.rg.u.nextInputSeq(s.islandId) ?? 0, kind: 'protect', vesselId: 'gamma', on: true });
    s.bob.sync();
    s.ann.press({ kind: 'command', vesselId: 'alpha', command: { kind: 'lights' } });
    s.bob.sync();
    expect(s.bob.reasons()).toEqual([['entered', 1], ['input station', 1], ['input protect', 1], ['command lights', 1]]);
    expect(s.bob.inputs).toBe(0);
  }, 60_000);
});
