/**
 * PROTOCOL 10'S `input` OPERATION, END TO END (request netcode-client-8; the lead's order of 2026-12-08, item 1 (d)): FOR EVERY
 * KIND OF INPUT THE OPERATION CARRIES, A SERVER UNDER THE CANONICAL CUT AND A REPLICA FED ONLY THE WIRE ARE ONE REPLICATED HASH
 * at the first landing after the input, at the next control tick and a second later, and NO ISLAND IS SENT FOR IT.
 *
 * THE SERVER is the client's harness server (tests/net/client/harness/server.ts) with THE UNIVERSE'S OWN STREAM AND ITS CARRIER
 * (`MessagesOptions.carryInputs`, request universe-directory-43 as amended A to D; builder 15, request netcode-client-12): the
 * host's island is given the input as the directory or the host gives it - through the island the host journals
 * (`UniverseHost.journaled`: a journal row, then the call) - and the stream sends it when the island takes it (one applied in
 * the call at its stamp, one queued WHEN IT IS QUEUED). THE CLIENT is a `NetSession` behind a link of 50 ms round trip: its replica hears
 * nothing but the wire's messages. The scene is the shared one (`pileAHostWelds` through a host by value; the inputs are given
 * seconds before its first touch at 45.5 s): ann's capsule and six covers admitted to her island as copies.
 *
 * Each kind is given twice: AT ONCE (stamped at the island's tick, where it stands) and QUEUED (stamped 9 ticks ahead, off the
 * grid: the island lands and steps there for it). A command is bob's (seated in ann's capsule first): her own command her replica
 * applies as hers, and the stream does not send it back to her. Compared: the server's island's `replicatedHash` as the host
 * left it at each landing, against the replica's ring state of that tick (decoded) once the replica has settled it (the stream
 * past it, half a second behind, no input of the pilot's unanswered).
 *
 * NOT FLOWN HERE: an `add` input (a vessel the directory holds no row of would enter the host's island: the host's own rows
 * would not follow it) - its bytes travel in the wire's corpus (tests/unit/net/protocol10.test.ts) and the island applies them
 * to its replica as its server did in contact-docking's tests/unit/sim-island/inputCarrier.test.ts; the levers and the
 * reference are not this operation's (the control frames: the two pilots' case).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { CONTROL_TICKS } from '@/sim/clock';
import { decodeIsland, type IslandInput } from '@/sim/island';
import { carriedByInput } from '@/universe/messages';
import { library, profileOf } from '../../net/client/harness/world';
import { weldWorld } from './weldScene';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await library();
});

type Unstamped = IslandInput extends infer I ? (I extends IslandInput ? Omit<I, 'tick' | 'accountId' | 'seq'> : never) : never;

/** The cases: each an input of one kind, by its author, made of the scene's ids (`own` ann's capsule, `c` the covers). */
interface Case {
  name: string;
  /** One input, or several given in this order at one stamp. */
  make: (own: string, c: string[], partKey: string) => { i: Unstamped; account: string } | { i: Unstamped; account: string }[];
}
const CASES: readonly Case[] = [
  { name: 'command lights', make: (own) => ({ i: { kind: 'command', vesselId: own, command: { kind: 'lights' } }, account: 'bob' }) },
  { name: 'command abort', make: (own) => ({ i: { kind: 'command', vesselId: own, command: { kind: 'abort' } }, account: 'bob' }) },
  { name: 'command controlPoint', make: (own, _c, partKey) => ({ i: { kind: 'command', vesselId: own, command: { kind: 'controlPoint', partKey } }, account: 'bob' }) },
  { name: 'seat', make: (_own, c) => ({ i: { kind: 'seat', vesselId: c[0]!, aboard: true, craftId: null }, account: 'carol' }) },
  { name: 'helm', make: (own) => ({ i: { kind: 'helm', vesselId: own, pilot: 'bob', craftId: null, controlPartKey: null }, account: 'ann' }) },
  { name: 'remove', make: (_own, c) => ({ i: { kind: 'remove', vesselId: c[5]!, reason: 'left' }, account: '' }) },
  { name: 'reservation', make: (_own, c) => ({ i: { kind: 'reservation', vesselId: c[1]!, state: 'granted' }, account: '' }) },
  { name: 'timer', make: (own) => ({ i: { kind: 'timer', timer: 'socketLost', vesselId: own }, account: 'bob' }) },
  { name: 'rate', make: () => ({ i: { kind: 'rate', rate: 2 }, account: '' }) },
  { name: 'mergeAt', make: () => ({ i: { kind: 'mergeAt', mergeTick: 1e15 }, account: '' }) },
  { name: 'protect', make: (_own, c) => ({ i: { kind: 'protect', vesselId: c[2]!, on: true }, account: '' }) },
  { name: 'settle', make: (_own, c) => ({ i: { kind: 'settle', vesselId: c[3]! }, account: '' }) },
  { name: 'clearing', make: (own, c) => ({ i: { kind: 'clearing', a: own, b: c[4]!, on: true, sinceTick: 0 }, account: '' }) },
  // TWO INPUTS OF ONE STAMP GIVEN AGAINST THE ISLAND'S ORDER (builder 14): the island applies the inputs queued for a tick in the
  // canonical order (tick, account, sequence), not as they were given - bob's rate 3 first, then amy's rate 2: queued, the island
  // takes amy's and then bob's and runs at 3. A stream that carried them as given (the harness's until builder 14) left the
  // replica at 2. At once each is applied in its call, as given: 2 on both sides.
  {
    name: 'two rates of one stamp, given against the canonical order',
    make: () => [
      { i: { kind: 'rate', rate: 3 }, account: 'bob' },
      { i: { kind: 'rate', rate: 2 }, account: 'amy' },
    ],
  },
];

/** The seconds flown before the input (the session seated and settled) and after it (a second past the next control tick, and the half second the comparison stays behind). */
const BEFORE_S = 2;
const AFTER_S = 2.5;

interface Flown {
  /** The input's tick, and the three ticks compared with what each side held there. */
  T: number;
  /** `opAt`: the replica's log holds an operation stamped with the tick (its ring's state is of before it, the server's of after: the harness's rule, `Bot.compare`'s 'atOperation'). */
  at: { tick: number; server: string | null; replica: string | null; opAt: boolean }[];
  heard: number;
  applied: number;
  refused: number;
  /** Of those heard, the inputs the replica took for its server's queued ones (`ReplicaStats.inputs.queued`): given to its island's queue. */
  queued: number;
  enters: Record<string, number>;
  resyncs: number;
  carried: Record<string, number>;
  /** The replica's count of the clock's words against the carried rate inputs, and the reasons it asked for the island. */
  rateWords: Record<string, number>;
  reasons: string[];
}

/** `word`: a word of the pilot's clock told to the replica as the session tells it (`clockRate`), at the input's tick. */
async function fly(c: Case, queued: boolean, word: { rate: number } | null = null): Promise<Flown> {
  const { world, own } = await weldWorld(defs);
  const server = world.server;
  // The server's island of ann's capsule as the host left it at every landing (`replicatedHash`: what a replica and its server compare).
  const serverAt = new Map<number, string>();
  server.host.taps.push({
    advanced: (id) => {
      const h = server.host.islands.get(id);
      if (h && h.island.member(own.id) !== null) serverAt.set(h.island.tick, h.island.replicatedHash());
    },
  });
  const bot = world.addBot('ann', profileOf('rtt50', 7), 5, true);
  await world.seat(bot, own.id);
  const islandId = server.host.islandOfMember(own.id)!.id;
  bot.pilot = () => null;
  const replica = bot.session.replica;
  const island = (): ReturnType<typeof server.host.journaled> => server.host.journaled(islandId);
  const now = (): number => server.host.islands.get(islandId)!.island.tick;
  let seq = 900;
  const give = (i: Unstamped, account: string, tick: number): void => void island()!.applyInput({ ...i, tick, accountId: account, seq: ++seq } as IslandInput);
  // (Bob sits in ann's capsule: his commands are a pilot's aboard who is not at the helm, carried as every seat.)
  give({ kind: 'seat', vesselId: own.id, aboard: true, craftId: null }, 'bob', now());
  await world.run(BEFORE_S);
  const covers = server.host.islands.get(islandId)!.island.members.map((m) => m.vessel.id).filter((id) => id !== own.id).sort();
  const v = server.host.islands.get(islandId)!.island.member(own.id)!.vessel;
  const part = v.parts.find((p) => p.command !== null)!;
  const made = [c.make(own.id, covers, `${v.crafts[part.craft]!.craftId}/${part.instanceId}`)].flat();
  for (const { i, account } of made) expect(carriedByInput({ ...i, tick: 0, accountId: account, seq: 0 } as IslandInput), c.name).toBe(true);
  const T = queued ? now() + 9 : now();
  for (const { i, account } of made) give(i, account, T);
  if (word) replica.clockRate(T, word.rate);
  // THE THREE TICKS: the server's first landing after T, the next control tick, a second after it.
  const out: Flown = { T, at: [], heard: 0, applied: 0, refused: 0, queued: 0, enters: {}, resyncs: 0, carried: {}, rateWords: {}, reasons: [] };
  const control = (Math.floor(T / CONTROL_TICKS) + 1) * CONTROL_TICKS;
  let targets: number[] | null = null;
  bot.onFrame = () => {
    if (targets === null) {
      const first = [...serverAt.keys()].filter((t) => t > T).sort((a, b) => a - b)[0];
      if (first === undefined) return;
      targets = [...new Set([first, control, control + TICKS_PER_SECOND])];
    }
    const settled = Math.min(now(), replica.tick) - TICKS_PER_SECOND / 2;
    for (const t of targets) {
      if (out.at.some((x) => x.tick === t) || t > settled || t >= replica.unansweredFrom || !serverAt.has(t)) continue;
      const bytes = replica.bytesAt(t);
      let mine: string | null = null;
      if (bytes !== null) {
        const held = decodeIsland(replica.deps, bytes, { mode: 'predict' });
        mine = held.replicatedHash();
        held.dispose();
      }
      out.at.push({ tick: t, server: serverAt.get(t) ?? null, replica: mine, opAt: replica.opAt(t) });
    }
  };
  await world.run(AFTER_S);
  world.finish();
  out.heard = replica.stats.inputs.heard;
  out.applied = replica.stats.inputs.applied;
  out.refused = replica.stats.inputs.refused;
  out.queued = replica.stats.inputs.queued ?? 0;
  out.enters = Object.fromEntries(server.feed.stream.entersOf('ann'));
  out.resyncs = bot.stats.resyncsAsked;
  out.rateWords = { ...replica.stats.rateWords };
  out.reasons = [...bot.stats.resyncReasons];
  out.carried = { ...server.inputsTaken.byKind };
  bot.session.stop();
  return out;
}

describe('the island inputs protocol 10 carries, end to end: a server under the canonical cut and a replica fed only the wire', () => {
  for (const c of CASES) {
    for (const queued of [false, true]) {
      it(`${c.name} ${queued ? 'queued 9 ticks ahead' : 'at once'}: one replicated hash at the first landing after it, the next control tick and a second later; no island sent for it`, async () => {
        const f = await fly(c, queued);
        const line = `[carrier] ${c.name} ${queued ? 'queued' : 'at once'} at ${f.T}: ${JSON.stringify(f.at.map((x) => ({ tick: x.tick, same: x.server === x.replica, held: x.replica !== null, opAt: x.opAt })))}; inputs heard ${f.heard}, applied ${f.applied}, refused ${f.refused}, taken for queued ${f.queued}; carried ${JSON.stringify(f.carried)}; enters ${JSON.stringify(f.enters)}; resyncs ${f.resyncs}`;
        console.log(line);
        expect(f.at.length, line).toBe(3);
        for (const x of f.at) {
          expect(x.replica, line).not.toBeNull();
          // (A tick with an operation stamped at it is compared after it by the next: `protect` owes its member an outcome at
          // the next control tick - contact-docking-8, "redundant with the input carried" - and the ring's state of that tick
          // is of before it. Every other tick to the bit.)
          if (!x.opAt) expect(x.replica, `${line} at ${x.tick}`).toBe(x.server);
        }
        // A second later, to the bit whatever was stamped where.
        expect(f.at[f.at.length - 1]!.replica, line).toBe(f.at[f.at.length - 1]!.server);
        expect(f.enters, line).toEqual({ entered: 1 });
        expect(f.resyncs, line).toBe(0);
        expect(f.heard, line).toBeGreaterThanOrEqual(2);
        expect(f.refused, line).toBe(0);
        // (Carried when queued, request netcode-client-12: the replica took it for one its server queued, into its island's queue.)
        if (queued) expect(f.queued, line).toBeGreaterThanOrEqual(1);
        // (No word of the clock was given here but the session's own, which the host's plans carry as inputs: none disagrees.)
        expect(f.rateWords['unmatched'], line).toBe(0);
        expect(f.rateWords['contradicted'], line).toBe(0);
      }, 120_000);
    }
  }
});

// THE CLOCK'S WORD AND THE CARRIED `rate` INPUT NAME ONE TICK AND ONE RATE, OR THE ISLAND IS ASKED FOR (the lead's ruling of
// 2026-12-08 on builder 13's `clockRate`: one fact, one authority; an announcement is no second path only if the two can never
// disagree - `PredictingReplica.checkRateWords`). The word is told to the replica as the session tells it, at the input's tick
// (queued 9 ticks ahead): the same rate - agreed, nothing asked; another rate, or no rate input at all - counted, and a resync
// asked with its reason, never followed silently.
describe("the clock's word of a rate against the carried rate input of its tick", () => {
  const rate = CASES.find((c) => c.name === 'rate')!;
  const none = CASES.find((c) => c.name === 'mergeAt')!;
  it('the same tick and rate: agreed; nothing is asked', async () => {
    const f = await fly(rate, true, { rate: 2 });
    const line = `[carrier] word 2, input 2: ${JSON.stringify(f.rateWords)}; resyncs ${f.resyncs} ${JSON.stringify(f.reasons)}`;
    expect(f.rateWords, line).toMatchObject({ told: 1, agreed: 1, unmatched: 0, contradicted: 0 });
    expect(f.resyncs, line).toBe(0);
    expect(f.at[f.at.length - 1]!.replica, line).toBe(f.at[f.at.length - 1]!.server);
  }, 120_000);
  it('a carried rate that contradicts the word: counted, and the island asked for with the reason', async () => {
    const f = await fly(rate, true, { rate: 3 });
    const line = `[carrier] word 3, input 2: ${JSON.stringify(f.rateWords)}; resyncs ${f.resyncs} ${JSON.stringify(f.reasons)}`;
    expect(f.rateWords, line).toMatchObject({ told: 1, agreed: 0, unmatched: 0, contradicted: 1 });
    expect(f.resyncs, line).toBe(1);
    expect(f.reasons.some((r) => r.includes("contradicts the clock's word (rate 3)")), line).toBe(true);
    expect(f.at[f.at.length - 1]!.replica, line).toBe(f.at[f.at.length - 1]!.server);
  }, 120_000);
  it('a word with no carried rate input of its tick: counted, and the island asked for with the reason', async () => {
    const f = await fly(none, true, { rate: 2 });
    const line = `[carrier] word 2, no rate input: ${JSON.stringify(f.rateWords)}; resyncs ${f.resyncs} ${JSON.stringify(f.reasons)}`;
    expect(f.rateWords, line).toMatchObject({ told: 1, agreed: 0, unmatched: 1, contradicted: 0 });
    expect(f.resyncs, line).toBe(1);
    expect(f.reasons.some((r) => r.includes("has no carried rate input")), line).toBe(true);
    expect(f.at[f.at.length - 1]!.replica, line).toBe(f.at[f.at.length - 1]!.server);
  }, 120_000);
});
