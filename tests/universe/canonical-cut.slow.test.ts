/**
 * A SHARED HOST LANDS ITS ISLANDS ON THE CANONICAL CUT (request universe-directory-40; the lead's decision on contact's
 * review 2, finding 5, and its correction: contact-docking's 0563925c and 27d08111 - `Island.canonicalCut`,
 * `cutStride`, `nextGridTick`, `landingsBetween`). Switch `host.cut`.
 *
 * In a shared universe an island on rails lands only on the grid of its rate (the multiples of `cutStride(rate)`: every
 * control tick at rate 1, every 4 x rate ticks above), at every tick it steps and at every tick a record of its log
 * names - nowhere else, whatever a pass's length. A pass that ends between two landings ends ON the last one: the island
 * stands short of its due tick by less than a stride, is not behind, and is never stepped to catch up.
 *
 * THE SCENES: two sessions in one island, Ann's and Bob's ferries 600 m apart, both seated; Bob's session follows the
 * stream with a replica that lands by the cut (./replica.ts `cut: 'canonical'`). Passes of 1, 5 and 37 strides of the
 * grid (4, 20 and 148 ticks of up-time at any whole rate), each ending ONE TICK OF UP-TIME PAST a tick of the grid, so
 * that every pass ends between two landings.
 *   RATE 1     the live clock, a low orbit; Ann burns at the start and cuts her engine at a tick every pass length
 *              begins a pass at
 *   RATE 1,000 a shared clock of the two (Ann forks, Bob links, follows and jumps onto it; Ann asks 1,000, the rules'
 *              physics warp raised to 1,000 so that an island runs there), 40,000 km up; Ann asks 50 at a tick every
 *              pass length begins a pass at (A RATE CHANGE MID-FLIGHT: the grid's stride goes from 4,000 to 200). THE
 *              DIRECTORY IS A SHARED UNIVERSE's as the hosts are (the rig's default, F23): each change is pending a lead
 *              (`time.rateChangeLead`, request -49 B), its `rate` input queued and carried - a pass of 37 strides passes
 *              its tick - and it is ONE landing the log names off the grid, at the change (switch `rate.leadQuiet`)
 *
 *   one island   at every pass length the island stands at every tick of its grid, and is one replicated hash at each
 *                across the lengths
 *   the replica  Bob's replica is the island's replicated hash at every landing both stand at
 *   on time     no pass leaves it behind, and it never stands a stride short of its due tick
 *   landings     a second of real time holds at most 30 landings on rails on the grid (4 ticks of up-time a stride at any
 *                whole rate), and one more a landing the log names off it (the rate change)
 *   restored     a host restored from its store in the middle of the flight lands as the live one did
 *   local        a host that is not shared sets nothing
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import type { Vec3 } from '@/core/math/vec3';
import { cutStride } from '@/sim/island';
import { TPS } from '@/universe/records';
import { rulesWith } from './fixtures';
import { FERRY, hostRig, type HostRig } from './hostRig';
import { rule } from './mutation';
import { messagesOver } from './portRig';
import { Replica, wireExact } from './replica';

interface Flight {
  /** The island's replicated hash and rate at every tick of its grid it landed at (its first report there), by tick. */
  at: Map<number, { hash: string; rate: number }>;
  /** Bob's replica's replicated hash at every control tick it stood at, by tick. */
  replica: Map<number, string>;
  first: number;
  last: number;
  /** The island's rails landings and steps over the flight, and the up-time it took, in ticks. */
  rails: number;
  steps: number;
  upTicks: number;
  /** The most the island stood short of its due tick after a pass, in strides of its grid; whether a pass put it behind. */
  shortest: number;
  behind: boolean;
}

/** Ann's cut-off (rate 1) or her request of 50 (rate 1,000), and the flight's length, ticks of up-time from the first pass's start: common multiples of every pass length (4, 20 and 148). */
const MIDDLE = 740;
const LENGTH = 2 * MIDDLE;
/** 40,000 km up (Earth's altitude limits allow 1,000x there), as an offset and a dv from the rig's low orbit point. */
const HIGH = 6_371_000 + 40_000_000;
const high = (rg: HostRig, along: number): [Vec3, Vec3] => [{ x: HIGH - rg.leo, y: along, z: 0 }, { x: 0, y: Math.sqrt(rg.mu / HIGH) - Math.sqrt(rg.mu / rg.leo), z: 0 }];
const level = (rate: number): number => WARP_LEVELS.indexOf(rate as (typeof WARP_LEVELS)[number]);

/** Ann and Bob on one shared clock at `rate` (clocks.test.ts's follower): Ann forks at 2x, Bob links, follows and jumps onto her clock; Ann asks `rate`. */
async function sharedClockAt(rg: HostRig, rate: number): Promise<string> {
  const fork = rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: level(2) });
  expect(fork.ok).toBe(true);
  rg.host.settle();
  await rg.fly(1);
  const clockId = fork.clockId!;
  const ask = rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'link', accountId: 'ann' });
  expect(rg.u.timeRequest('ann', rg.u.tickOf(rg.u.clocks.get(clockId)!), { kind: 'reply', proposalId: ask.proposalId!, accept: true }).ok).toBe(true);
  expect(rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'follow', accountId: 'ann' }).ok).toBe(true);
  expect(rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'jumpToClock', clockId }).ok).toBe(true);
  rg.host.settle();
  await rg.fly(1);
  expect(rg.u.timeRequest('ann', rg.u.tickOf(rg.u.clocks.get(clockId)!), { kind: 'setRate', warpIndex: level(rate) }).ok).toBe(true);
  rg.host.settle();
  await rg.fly(1);
  expect(rg.u.clocks.get(clockId)!.rate).toBe(rate);
  return clockId;
}

async function flight(strides: number, opts: { rate?: 1 | 1000; restoreAt?: number; shared?: boolean } = {}): Promise<Flight> {
  const shared = opts.shared ?? true;
  const fast = opts.rate === 1000;
  const rg: HostRig = await hostRig(fast ? rulesWith({ time: { physicsWarpMax: 1000 } }) : undefined, { recordOps: true, padDuties: false, shared });
  let feed = messagesOver(rg.host, rg.u);
  if (fast) {
    rg.ship('alpha', 'ann', ...high(rg, 0), FERRY);
    rg.ship('beta', 'bob', ...high(rg, 600), FERRY);
  } else {
    rg.parked('alpha', 'ann', 0, undefined, FERRY);
    rg.parked('beta', 'bob', 600, undefined, FERRY);
  }
  rg.seat('ann', 'alpha');
  rg.seat('bob', 'beta');
  await rg.fly(2);
  const clockId = fast ? await sharedClockAt(rg, 1000) : null;
  const islandId = rg.u.vessels.get('alpha')!.islandId!;
  expect(rg.u.vessels.get('beta')!.islandId, 'one island').toBe(islandId);
  const out: Flight = { at: new Map(), replica: new Map(), first: 0, last: 0, rails: 0, steps: 0, upTicks: 0, shortest: 0, behind: false };
  const tap = (): void => {
    rg.host.taps.push({
      advanced: (id, _report, rails) => {
        const h = rg.host.islands.get(id);
        if (id !== islandId || !h) return;
        if (rails) out.rails++;
        else out.steps++;
        // (The first report at a tick of the grid: the island as it landed there, before anything given to it at that tick.)
        const t = h.island.tick;
        if (t % cutStride(h.island.rate) === 0 && !out.at.has(t)) out.at.set(t, { hash: h.island.replicatedHash(), rate: h.island.rate });
      },
    });
  };
  tap();
  const bob = new Replica(rg, feed, 'bob');
  bob.cut = 'canonical';
  bob.hashes = new Map();
  bob.sync('none');
  out.first = rg.host.islands.get(islandId)!.island.tick;
  // Up-time to the microsecond past a tick, counted from the flight's own start (never summed): pass k ends ONE TICK OF
  // UP-TIME PAST a tick of the grid, so that every pass ends between two landings.
  const start = rg.u.liveTick();
  const base = rg.time.upMs();
  const endOf = (k: number): number => 1 + (k + 1) * strides * 4;
  for (let pass = 0; ; pass++) {
    const t = pass === 0 ? 0 : endOf(pass - 1);
    if (t >= LENGTH) break;
    if (opts.restoreAt !== undefined && pass === opts.restoreAt) {
      await rg.restore();
      tap();
      feed = messagesOver(rg.host, rg.u);
      bob.resume(feed);
    }
    if (!fast && (pass === 0 || t === MIDDLE + 1)) expect(rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: pass === 0 ? 1 : 0 }), sasHold: null }).acceptance.accepted).toBe(true);
    if (fast && t === MIDDLE + 1) {
      expect(rg.u.timeRequest('ann', rg.u.tickOf(rg.u.clocks.get(clockId!)!), { kind: 'setRate', warpIndex: level(50) }).ok).toBe(true);
      rg.host.settle();
    }
    rg.time.advance(base + (endOf(pass) * 1000) / TPS + 0.001 - rg.time.upMs());
    expect(rg.u.liveTick() - start, `pass ${pass}: the live clock`).toBe(endOf(pass));
    const plans = await rg.host.runAwaited({ upMs: rg.time.upMs() });
    const h = rg.host.islands.get(islandId)!;
    const due = plans.find((p) => p.islandId === islandId)!.dueTick;
    out.shortest = Math.max(out.shortest, (due - h.island.tick) / cutStride(h.island.rate));
    out.behind ||= h.behind;
    feed.take('ann');
    bob.sync('none');
  }
  out.upTicks = rg.u.liveTick() - start;
  out.last = rg.host.islands.get(islandId)!.island.tick;
  for (const [where, hash] of bob.hashes) if (hash !== null) out.replica.set(Number(where.slice(where.indexOf('@') + 1)), hash);
  for (const h of rg.host.islands.values()) expect(h.island.canonicalCut, `the cut is set on ${h.id}`).toBe(shared);
  rg.host.dispose();
  return out;
}

/** Every pair of the island's grid landings in a row is a stride of the rate in force apart (across a rate change, at most the earlier stride): it skipped no tick of its grid. */
function heldTheGrid(f: Flight, name: string): number {
  const ticks = [...f.at.keys()].sort((a, b) => a - b);
  expect(ticks[0]! - f.first, `${name}: its first landing on the grid`).toBeLessThanOrEqual(cutStride(f.at.get(ticks[0]!)!.rate));
  for (let k = 1; k < ticks.length; k++) {
    const [a, b] = [ticks[k - 1]!, ticks[k]!];
    const ra = f.at.get(a)!.rate;
    const gap = b - a;
    if (f.at.get(b)!.rate === ra) expect(gap, `${name}: from tick ${a} of its grid at rate ${ra}`).toBe(cutStride(ra));
    else expect(gap, `${name}: across the rate change at ${a}`).toBeLessThanOrEqual(cutStride(ra));
  }
  return ticks.length;
}

/**
 * One island at every pass length; Bob's replica; on time; THE LANDINGS ON RAILS: at most one a stride of the grid, which
 * is 4 ticks of up-time at any whole rate (30 a second of real time), and one more a landing its log names off the grid
 * (`named`: the rate change's tick).
 */
function oneIsland(flights: Flight[], lengths: number[], label: string, named = 0): void {
  const reference = flights[0]!;
  const common = [...reference.at.keys()].filter((t) => flights.every((f) => t <= f.last));
  expect(common.length, `${label}: ticks of the grid all three stood at`).toBeGreaterThan(300);
  for (const [k, f] of flights.entries()) {
    const name = `${label}, passes of ${lengths[k]} strides`;
    heldTheGrid(f, name);
    for (const t of common) expect(f.at.get(t)?.hash, `${name}: tick ${t}`).toBe(reference.at.get(t)!.hash);
    let compared = 0;
    for (const [t, hash] of f.replica) {
      const at = f.at.get(t);
      if (!at) continue;
      expect(hash, `${name}: Bob's replica at tick ${t}`).toBe(at.hash);
      compared++;
    }
    expect(compared, `${name}: landings compared with Bob's replica`).toBeGreaterThan(300);
    expect(f.behind, `${name}: never behind`).toBe(false);
    expect(f.shortest, `${name}: never a stride short of its due tick`).toBeLessThan(1);
    expect(f.steps, `${name}: the same steps`).toBe(reference.steps);
    expect(f.rails, `${name}: rails landings in ${f.upTicks / TPS} s of real time (30 a second on the grid, ${named} named)`).toBeLessThanOrEqual((f.upTicks / TPS) * 30 + named);
  }
}

describe('a shared host lands its islands on the canonical cut (request universe-directory-40)', () => {
  rule('host.cut', 'RATE 1: PASSES OF 1, 5 AND 37 STRIDES, EACH ENDING BETWEEN TWO LANDINGS, GIVE ONE ISLAND: it stands at every tick of its grid, one replicated hash at each across the three; Bob\'s replica, landing by the cut, is that hash at every landing; never behind, never a stride short; at most 30 landings on rails a second of real time', async () => {
    const lengths = [1, 5, 37];
    const flights: Flight[] = [];
    for (const n of lengths) flights.push(await flight(n));
    oneIsland(flights, lengths, 'rate 1');
  }, 600_000);

  rule('rate.leadQuiet', 'RATE 1,000, THEN 50 (a rate change mid-flight; the directory shared, the change pending a lead after it is decided): the same, on the grid of the rate in force (strides of 4,000 ticks, then 200), the change ONE landing its log names off the grid', async () => {
    const lengths = [1, 5, 37];
    const flights: Flight[] = [];
    for (const n of lengths) flights.push(await flight(n, { rate: 1000 }));
    oneIsland(flights, lengths, 'rate 1,000', 1);
    const rates = new Set([...flights[0]!.at.values()].map((x) => x.rate));
    expect([...rates].sort((a, b) => a - b), 'the grids flown').toEqual([50, 1000]);
  }, 600_000);

  it('RESTORED IN THE MIDDLE OF THE FLIGHT (rate 1, passes of 5 strides, the 30th): the restored host lands as the live one did', async () => {
    const live = await flight(5);
    const restored = await flight(5, { restoreAt: 30 });
    const after = [...live.at.keys()].filter((t) => t > live.first + 30 * 5 * 4 + 8 && t <= restored.last);
    expect(after.length).toBeGreaterThan(100);
    for (const t of after) expect(restored.at.get(t)?.hash, `restored: tick ${t}`).toBe(live.at.get(t)!.hash);
  }, 600_000);

  it('A HOST THAT IS NOT SHARED SETS NOTHING: its islands are not on the cut', async () => {
    const f = await flight(37, { shared: false });
    expect(f.last).toBeGreaterThan(f.first);
  }, 600_000);
});
