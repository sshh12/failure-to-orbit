/**
 * REQUEST contact-docking-20 (builder 25; the lead's ruling 5 of netcode-client-17): EVERYTHING IN THE ISLAND'S HASH REACHES THE
 * REPLICA, OR IS NOT IN THE HASH - THE OUTAGE OF A PILOT'S SOCKET IS NOT. The reviewer's flight (review 2 of netcode-client,
 * finding 5a; review 1's probe `edges.ts` A: the link cut for nine seconds in a burn): after the resume every settled tick of
 * her replica differed from its server's island by one value, her seat's `latchOpenTick` - the server's note of when her
 * socket was lost, which nothing in the island read and which her replica, told nothing while her link was down, could never
 * hold. Since island codec 9 a seat states no such tick and the `timer` inputs 'socketLost' and 'socketBack' change no state.
 *
 * THE CASE, AT THE ISLAND'S LEVEL: a server (authoritative, recording) and the package's island-level replica (`decodeIsland(...,
 * { mode: 'predict' })` of the server's start, given the server's operations at their stamps by `stepBoth`). Her craft burns;
 * 1 s in her socket is lost, her latch ends 3 s later (her levers neutral: real state, given to both), her socket is back at
 * 10 s, and the flight goes on to 14 s. THE REPLICA IS GIVEN EVERY INPUT BUT THE SOCKET'S OWN TWO (hers is the replica the
 * server cannot tell while her link is down), or the socket lost and never back (what the reviewer's server held), or every
 * input. AT EVERY TICK, the outage included, the replica's island is the server's TO THE BYTE: its bytes in the replicated form
 * (what a replica and its server compare) and its hash.
 * RED BEFORE (island codec 8, src/sim as 1723e91a's): the first two flights from the tick her socket was lost - the second to
 * its end, as the reviewer saw it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { decodeIsland, ISLAND_CODEC_VERSION, type AppliedOp, type Island, type IslandInput } from '@/sim/island';
import { encodeIsland } from '@/sim/island/codec';
import type { IslandImpl } from '@/sim/island/island';
import { controls, input, islandAt, loadLibrary, orbiter, PILOT, setup, stepBoth, TICK0, type Setup, type Unstamped } from '../sim-island/helpers';

const EARTH_MU = 3.986004418e14;
const LEO = 6_371_000 + 400_000;
const TPS = 120;

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

type Given = 'all but the socket' | 'the socket lost, never back' | 'every input';

/** The flight's inputs: [tick, input, is it one of the socket's own two]. */
function script(given: Given): [number, Unstamped, boolean][] {
  const out: [number, Unstamped, boolean][] = [
    [TICK0, { kind: 'controls', vesselId: 'alpha', controls: controls({ throttle: 1 }), sasHold: null }, false],
    [TICK0 + 1 * TPS, { kind: 'timer', vesselId: 'alpha', timer: 'socketLost' }, true],
    [TICK0 + 4 * TPS, { kind: 'timer', vesselId: 'alpha', timer: 'latchEnd' }, false],
  ];
  if (given !== 'the socket lost, never back') out.push([TICK0 + 10 * TPS, { kind: 'timer', vesselId: 'alpha', timer: 'socketBack' }, true]);
  return out;
}

const bytesOf = (i: Island): Uint8Array => encodeIsland(i as IslandImpl, false, ISLAND_CODEC_VERSION, 'replicated');
const same = (x: Uint8Array, y: Uint8Array): boolean => x.length === y.length && x.every((b, k) => b === y[k]);

interface Flown {
  ticks: number;
  /** Ticks at which the replica's bytes (replicated form) or hash were not the server's: the first, the last, how many. */
  differ: number;
  first: number | null;
  last: number | null;
  /** The server's levers at the end (the latch's end: real state) and the replica's. */
  throttle: [number, number];
}

function fly(given: Given): Flown {
  const server = islandAt(s, 'earth');
  server.add(orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO), { pilot: PILOT, attended: true });
  server.recordOps = true;
  const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
  const pending: AppliedOp[] = [];
  const inputs = script(given);
  const out: Flown = { ticks: 0, differ: 0, first: null, last: null, throttle: [NaN, NaN] };
  let seq = 0;
  for (let k = 0; k < 14 * TPS; k++) {
    for (const [tick, i, socket] of inputs) {
      if (tick !== server.tick) continue;
      const stamped: IslandInput = { ...input(tick, i), seq: seq++ };
      expect(server.applyInput(stamped).accepted, `${i.kind} on the server`).toBe(true);
      if (!socket || given === 'every input') expect(replica.applyInput(stamped).accepted, `${i.kind} on the replica`).toBe(true);
    }
    stepBoth(server, replica, pending);
    out.ticks++;
    if (!same(bytesOf(server), bytesOf(replica)) || server.hash() !== replica.hash()) {
      out.differ++;
      out.first ??= server.tick;
      out.last = server.tick;
    }
  }
  out.throttle = [server.seatOf(PILOT)!.controls.throttle, replica.seatOf(PILOT)!.controls.throttle];
  return out;
}

describe("a pilot's socket lost in a burn and back: her replica, told nothing of it, is the server's island to the byte at every tick", () => {
  for (const given of ['all but the socket', 'the socket lost, never back', 'every input'] as const) {
    it(`the replica given ${given}`, () => {
      const r = fly(given);
      expect(r.ticks).toBe(14 * TPS);
      expect({ differ: r.differ, first: r.first, last: r.last }, `the replica differs at ${r.differ} of ${r.ticks} ticks`).toEqual({ differ: 0, first: null, last: null });
      // (The latch's end is the outage's real state, carried as its own input: her levers neutral on both.)
      expect(r.throttle).toEqual([0, 0]);
    });
  }
});
