/**
 * TWO HOSTS ON ONE DIRECTORY: AN EFFECT IS TAKEN BY ITS ADDRESSEE (request universe-directory-25, item 1, commit 5;
 * `DirectoryEndpoint.routed`; docs/handoff/universe-directory.md, 0.00000000000000000.T, D2 and D5; switch
 * `effects.routed`).
 *
 * With one host everything the directory decides passes through the host that drains it. With two, whoever
 * drained first took everything: a stamped input, a hand-over and a decision for a session of an island the
 * OTHER host holds were handed to a host that does not hold it, which drops them; and what the directory
 * decided for a session was told by the stream of whoever drained, in a sequence its island's events are not
 * numbered in.
 *
 * THE RIG: one `Universe`, two hosts, each over a mirror of its own with no directory beside it (two workers'
 * shape: ./portRig.ts), an `IslandStream` beside each host, ONE `DirectoryDocuments` and ONE `TakeJoin` where the
 * directory stands. THE PLACEMENT is the server's of today: every island of a clock about a body on one host.
 * Ann flies on the live clock, on the first host (which also holds what is outside the islands); Bob flies on a
 * clock of his own, and his island is migrated to the second host before his session is handed anything. THE SECOND
 * HOST IS OF THE RIG'S KIND (`HostRig.shared`; F21): made not shared under `HOST_RIG_SHARED=1` it was handed an island
 * of the canonical cut and landed it on no grid - Bob's input applied at ..079 there and at ..072 in one isolate (the
 * first differing row of his journal the rouse's `advance`); a host refuses that hand-over now (`MigratingIsland.cut`).
 *
 * THE LINE: the same script flown in one isolate (one host that holds the `Universe`, `HostMessages`) and on the
 * two hosts hands every session THE SAME MESSAGES, ENTRY FOR ENTRY, bytes included: every take and every key.
 */
import { describe, expect } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import type { ServerMessage } from '@/core/contracts/net';
import { UniverseHost, restoreHost, type SeatInput } from '@/universe/host';
import type { Effect } from '@/universe/records';
import { IslandStream, type DirectoryDocuments, type HostMessages, type TakeJoin } from '@/universe/messages';
import { FERRY, hostRig, type HostRig } from './hostRig';
import { rule } from './mutation';
import { hostDied, messagesOver, mirrorEnds, mirrorPort } from './portRig';
import { wireExact } from './replica';

const PILOTS = ['ann', 'bob'] as const;
const SLICES = 200;

const text = (m: unknown): string => JSON.stringify(m, (_k, v: unknown) => (v instanceof Uint8Array ? `bytes:${Buffer.from(v).toString('base64')}` : v));

interface Flown {
  /** What every session was handed, a line an entry: the slice, the account, a take's message or a key. */
  lines: string[];
  /** Effects each host carried out and told its listeners, by host. */
  effects: number[];
  /** The islands each host holds at the end, and what its endpoint says it holds. */
  holds: string[][];
  held: string[][];
  islands: { ann: string; bob: string };
  rates: number[];
}

async function flown(hosts: 1 | 2): Promise<Flown> {
  const rg: HostRig = await hostRig(undefined, { recordOps: true, padDuties: false, port: hosts === 1 ? 'direct' : 'mirror-split' });
  const feed: HostMessages = messagesOver(rg.host, rg.u);
  const documents: DirectoryDocuments = feed.documents;
  const join: TakeJoin = feed.joined;
  // Two craft half a thousand kilometres apart: they cannot meet in this flight.
  rg.ship('alpha', 'ann', { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, FERRY);
  rg.ship('beta', 'bob', { x: 0, y: 500_000, z: 0 }, { x: 0, y: 0, z: 0 }, FERRY);
  const ann = rg.seat('ann', 'alpha').islandId;
  rg.seat('bob', 'beta');
  const rate = (factor: number): void => {
    const clock = rg.u.clocks.get(rg.u.pilots.get('bob')!.clockId!)!;
    expect(rg.u.timeRequest('bob', Math.floor(rg.u.tickOf(clock)), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(factor as (typeof WARP_LEVELS)[number]) })).toMatchObject({ ok: true });
  };
  // Bob's clock is his own from here (a rate of his own forks him off the live clock, into an island of that clock).
  rate(2);
  rg.host.settle();
  const bob = rg.u.vessels.get('beta')!.islandId!;
  expect(rg.u.islands.get(bob)!.clockId).not.toBe(rg.u.islands.get(ann)!.clockId);
  const all: UniverseHost[] = [rg.host];
  const streams = new Map<string, IslandStream>();
  if (hosts === 2) {
    // THE SECOND HOST, over a mirror and an endpoint of its own on the one directory; Bob's island goes to it by value.
    const second = new UniverseHost({ universe: mirrorPort(rg.u, { alone: true }), terrain: rg.host.terrain, recordOps: true, padDuties: false, shared: rg.shared });
    const ends = mirrorEnds(second.u)!;
    ends.endpoint.listen((effect, at) => documents.effect(effect, at));
    const stream = new IslandStream(second, { told: (effect, at) => ends.port.told(effect, at) });
    const moving = rg.host.emigrate(bob);
    expect(moving).not.toBeNull();
    second.immigrate(moving!);
    // (Her island changed hosts: what was decided for the sessions so far is before everything the new holder's stream says. Nothing was lost.)
    documents.restarted();
    join.restarted(Number.MAX_SAFE_INTEGER);
    all.push(second);
    streams.set('bob', stream);
  }
  const effects = all.map(() => 0);
  all.forEach((host, i) => host.taps.push({ effect: () => void effects[i]!++ }));
  const hostOf = (accountId: string): UniverseHost => {
    const islandId = rg.u.vessel(rg.u.pilots.get(accountId)!.vesselId!)!.islandId!;
    return all.find((h) => h.islands.has(islandId))!;
  };
  const input = (accountId: string, what: SeatInput): void => {
    expect(hostOf(accountId).input(accountId, what).acceptance.accepted, `${accountId}: ${what.kind}`).toBe(true);
  };
  const lever = (accountId: string, vesselId: string, throttle: number): void => input(accountId, { kind: 'controls', vesselId, controls: wireExact({ throttle }), sasHold: null });
  const out: Flown = { lines: [], effects, holds: [], held: [], islands: { ann, bob }, rates: [] };
  for (let k = 0; k < SLICES; k++) {
    if (k === 5) lever('ann', 'alpha', 1);
    if (k === 10) lever('bob', 'beta', 1);
    if (k === 40) rate(1);
    if (k === 60) input('ann', { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } });
    if (k === 80) rg.u.effect({ kind: 'notice', accountIds: ['ann', 'bob'], notice: 'info', text: 'A word to both', vesselIds: [], untilUpMs: null });
    if (k === 100) rate(2);
    if (k === 120) input('bob', { kind: 'command', vesselId: 'beta', command: { kind: 'stage' } });
    if (k === 150) lever('ann', 'alpha', 0.5);
    if (k === 151) lever('bob', 'beta', 0.5);
    rg.time.advance(k % 3 === 2 ? 34 : 33);
    for (const host of all) await host.runAwaited({ upMs: rg.time.upMs() });
    for (const accountId of PILOTS) {
      // (A gateway: the stream of the host that holds the session's island, the documents where the directory stands, joined by their places.)
      const stream = streams.get(accountId) ?? feed.stream;
      const taken = stream.take(accountId);
      const messages: ServerMessage[] = join.join(accountId, taken, documents.take(accountId, taken));
      for (const m of messages) out.lines.push(`${k} ${accountId} take ${text(m)}`);
      out.lines.push(`${k} ${accountId} key ${text(stream.key(accountId)?.message ?? null)}`);
    }
    if (k === 110) out.rates.push(all.find((h) => h.islands.has(bob))!.islands.get(bob)!.island.rate);
  }
  out.holds = all.map((h) => [...h.islands.keys()].sort());
  out.held = all.map((h) => mirrorEnds(h.u)?.endpoint.held ?? [...h.islands.keys()].sort());
  for (const host of all) host.dispose();
  return out;
}

/**
 * THE SECOND HOST IS GONE WHILE THE DIRECTORY AND THE FIRST HOST LIVE (src/universe/hostGone.ts, over two hosts):
 * Bob's island is fenced and held; the first host flies Ann on. What the directory decides meanwhile that names
 * Bob's island, or is for his session, IS HANDED TO NOBODY: it waits for the host that restores the island (the
 * first host holds the outside of the islands, and would have dropped it, or told it in a sequence Bob's island
 * is not numbered in). A third host restores Bob's island alone from the store and is handed what waited.
 */
async function secondHostGone(): Promise<{ first: Effect[]; waited: Effect[]; bob: string; ann: string; held: string[][]; bobTold: string[]; annTold: string[]; ticks: { gone: number; back: number; end: number }; annTicks: { gone: number; back: number } }> {
  const rg: HostRig = await hostRig(undefined, { recordOps: true, padDuties: false, port: 'mirror-split' });
  const feed: HostMessages = messagesOver(rg.host, rg.u);
  const documents: DirectoryDocuments = feed.documents;
  const join: TakeJoin = feed.joined;
  rg.ship('alpha', 'ann', { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, FERRY);
  rg.ship('beta', 'bob', { x: 0, y: 500_000, z: 0 }, { x: 0, y: 0, z: 0 }, FERRY);
  const ann = rg.seat('ann', 'alpha').islandId;
  rg.seat('bob', 'beta');
  const clock = rg.u.clocks.get(rg.u.pilots.get('bob')!.clockId!)!;
  expect(rg.u.timeRequest('bob', Math.floor(rg.u.tickOf(clock)), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(2) })).toMatchObject({ ok: true });
  rg.host.settle();
  const bob = rg.u.vessels.get('beta')!.islandId!;
  const options = { terrain: rg.host.terrain, recordOps: true, padDuties: false, shared: rg.shared };
  const second = new UniverseHost({ universe: mirrorPort(rg.u, { alone: true }), ...options });
  const ends = mirrorEnds(second.u)!;
  ends.endpoint.listen((effect, at) => documents.effect(effect, at));
  let stream = new IslandStream(second, { told: (effect, at) => ends.port.told(effect, at) });
  second.immigrate(rg.host.emigrate(bob)!);
  documents.restarted();
  join.restarted(Number.MAX_SAFE_INTEGER);
  const first: Effect[] = [];
  rg.host.taps.push({ effect: (e) => void first.push(e) });
  const told = { ann: [] as string[], bob: [] as string[] };
  let hosts: UniverseHost[] = [rg.host, second];
  const pass = async (who: readonly ('ann' | 'bob')[]): Promise<void> => {
    rg.time.advance(33);
    for (const host of hosts) await host.runAwaited({ upMs: rg.time.upMs() });
    for (const accountId of who) {
      const from = accountId === 'bob' ? stream : feed.stream;
      const taken = from.take(accountId);
      for (const m of join.join(accountId, taken, documents.take(accountId, taken))) told[accountId].push(text(m));
    }
  };
  const lever = (host: UniverseHost, accountId: string, vesselId: string): void => {
    expect(host.input(accountId, { kind: 'controls', vesselId, controls: wireExact({ throttle: 1 }), sasHold: null }).acceptance.accepted).toBe(true);
  };
  lever(rg.host, 'ann', 'alpha');
  lever(second, 'bob', 'beta');
  for (let k = 0; k < 30; k++) await pass(PILOTS);

  // THE SECOND HOST'S ISOLATE ENDS. The directory is told through the dead host's endpoint.
  const ticks = { gone: second.islands.get(bob)!.island.tick, back: 0, end: 0 };
  const annTicks = { gone: rg.host.islands.get(ann)!.island.tick, back: 0 };
  hostDied(second.u, rg.u);
  const gone = ends.endpoint.hostGone();
  expect(gone.held.map((g) => g.islandId)).toEqual([bob]);
  documents.hostGone(gone);
  hosts = [rg.host];
  // WHILE IT IS GONE the directory decides for both sessions.
  rg.u.effect({ kind: 'notice', accountIds: ['ann', 'bob'], notice: 'info', text: 'A word to both', vesselIds: [], untilUpMs: null });
  for (let k = 0; k < 20; k++) await pass(['ann']);
  annTicks.back = rg.host.islands.get(ann)!.island.tick;
  const waited = rg.u.effects.slice();

  // A THIRD HOST RESTORES BOB'S ISLAND ALONE, from what the store holds, over a mirror of its own.
  const stored = rg.storage.read()!;
  const third = await restoreHost({ universe: mirrorPort(rg.u, { alone: true }), ...options }, stored, { islands: [bob] });
  expect(third.restoredInexact).toEqual([]);
  const ends3 = mirrorEnds(third.u)!;
  ends3.endpoint.listen((effect, at) => documents.effect(effect, at));
  stream = new IslandStream(third, { told: (effect, at) => ends3.port.told(effect, at) });
  documents.restarted();
  join.restarted(rg.u.durableSeq);
  hosts = [rg.host, third];
  for (let k = 0; k < 30; k++) {
    await pass(PILOTS);
    if (k === 0) ticks.back = third.islands.get(bob)!.island.tick;
  }
  ticks.end = third.islands.get(bob)!.island.tick;
  const held = [mirrorEnds(rg.host.u)!.endpoint.held, ends3.endpoint.held];
  for (const host of [rg.host, second, third]) host.dispose();
  return { first, waited, bob, ann, held, bobTold: told.bob, annTold: told.ann, ticks, annTicks };
}

describe('two hosts on one directory: an effect is taken by its addressee (request universe-directory-25, item 1, commit 5)', () => {
  rule(['effects.routed', 'hostGone.hold'], 'the second host is gone while the directory and the first host live: the first host flies its island on and is handed nothing that names the other\'s island or is for its session alone; what was decided for them meanwhile waits, and the host that restores the island is handed it: the pilot is told the word that waited once, her flight restored, and flies on', async () => {
    const f = await secondHostGone();
    // THE FIRST HOST FLEW ON, and was handed nothing of Bob's island.
    expect(f.annTicks.back).toBeGreaterThan(f.annTicks.gone);
    const named = (e: Effect): boolean => ('islandId' in e && e.islandId === f.bob) || ('accountIds' in e && (e.accountIds as readonly string[]).includes('bob'));
    expect(f.first.filter(named).map((e) => e.kind), 'effects of the other host\'s island that the first host was handed').toEqual([]);
    // (Its own half of the word to both was: the notice is split by account.)
    expect(f.first.filter((e) => e.kind === 'notice' && e.text === 'A word to both').map((e) => (e as Extract<Effect, { kind: 'notice' }>).accountIds)).toEqual([['ann']]);
    expect(f.annTold.filter((l) => l.includes('A word to both')).length).toBe(1);
    // WHAT WAITED, at the end of the outage: Bob's half of the word.
    expect(f.waited.filter(named).map((e) => e.kind)).toEqual(['notice']);
    // THE THIRD HOST HOLDS BOB'S ISLAND, restored where the store had it, and it flies on.
    expect(f.held).toEqual([[f.ann], [f.bob]]);
    expect(f.ticks.back).toBeLessThanOrEqual(f.ticks.gone + 2);
    expect(f.ticks.end).toBeGreaterThan(f.ticks.back);
    // BOB IS TOLD: the word that waited, once, and that his flight was restored; and he is sent his island again.
    expect(f.bobTold.filter((l) => l.includes('A word to both')).length).toBe(1);
    expect(f.bobTold.filter((l) => l.includes('Flight restored: the server that flew it failed')).length).toBe(1);
    const restoredAt = f.bobTold.findIndex((l) => l.includes('Flight restored'));
    expect(f.bobTold.slice(restoredAt).some((l) => l.includes('"type":"islandEnter"')), 'the restored island is entered again').toBe(true);
    console.log(`two hosts, the second gone: the first host carried out ${f.first.length} effects, none of the other's island; ${f.waited.length} effect(s) waited for the host that restored it; the island stood at tick ${f.ticks.gone}, was restored at ${f.ticks.back} and flew on to ${f.ticks.end}`);
  }, 300_000);

  rule('effects.routed', 'the same script in one isolate and on two hosts, each over a mirror of its own, the islands of the second clock on the second host: every session is handed the same messages, entry for entry; what was decided for an island reached the host that holds it, and what was decided for a session was told by the stream of the host that holds its island', async () => {
    const one = await flown(1);
    const two = await flown(2);
    // THE PLACEMENT: each island on its host, and the directory's side knows which (`DirectoryEndpoint.held`).
    expect(two.holds).toEqual([[two.islands.ann], [two.islands.bob]]);
    expect(two.held).toEqual([[two.islands.ann], [two.islands.bob]]);
    // BOTH HOSTS CARRIED OUT WHAT WAS THEIRS (the second: the rates of Bob's clock, his stage's seat, the word to both).
    expect(two.effects[1]!).toBeGreaterThan(3);
    expect(two.rates, 'the rate Bob asked for at slice 100 reached his island on the second host').toEqual(one.rates);
    expect(one.rates).toEqual([2]);
    // THE LINE.
    expect(one.lines.length).toBeGreaterThan(SLICES * 2);
    const at = one.lines.findIndex((l, i) => l !== two.lines[i]);
    expect(at < 0 ? '' : `entry ${at}:\n  two hosts: ${(two.lines[at] ?? '(none)').slice(0, 1500)}\n one isolate: ${one.lines[at]!.slice(0, 1500)}`).toBe('');
    expect(two.lines.length).toBe(one.lines.length);
    // (The flight did what the line is for: both sessions were handed operations, acknowledgements, a decision of the directory and their clocks.)
    for (const accountId of PILOTS) {
      const mine = one.lines.filter((l) => l.includes(` ${accountId} take `));
      for (const type of ['islandEnter', 'inputAck', 'notice', 'clock', 'event']) expect(mine.some((l) => l.includes(`"type":"${type}"`)), `${accountId} was handed a ${type}`).toBe(true);
    }
    console.log(`two hosts on one directory: ${one.lines.length} entries compared entry for entry over ${SLICES} control ticks, 0 differ; the second host carried out ${two.effects[1]} effects, the first ${two.effects[0]}`);
  }, 300_000);
});
