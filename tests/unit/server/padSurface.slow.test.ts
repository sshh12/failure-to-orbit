/**
 * A SPAWN'S PASS DOES NOT BUILD THE COLLISION SURFACE UNDER ITS PAD (builder 17 of server-persistence, the lead's item 4:
 * "a spawn's pass holds the shard's thread 40 to 60 ms ... a hitch for every pilot of the shard whenever anyone
 * launches"). WHAT THE PASS WAS MADE OF, measured in the unit rig on the baked tiles (out/scratch/server-persistence/
 * b17/spawnPass.test.ts, five pilots under thrust and a sixth spawning): the spawn's pass 69.4 ms, of which the craft's
 * `warmStartSurface` (src/sim/island/start.ts: the collision surface under the craft, cold on a pad nobody stood on)
 * 65.2 ms; the vehicle built from its parts 0.3 to 0.5 ms, the pad's height 0.2 ms, the directory's spawn 0.2 ms, the
 * island's two encodes 0.3 ms, its checkpoint 0.04 ms, the batch out 0.5 ms. THE CURE (server/shard/core.ts
 * `awaitPadSurface`): a request that builds a craft on a pad whose surface is cold waits, and every pass evaluates at
 * most `PAD_WARM_SLICE` vertices of that surface until none is missing; the craft is then built on a surface that is
 * whole. HELD HERE BY COUNTS (the terrain's own count of vertices evaluated, no clock): one pilot spawns the stack
 * suites' vehicle on a Ka Lae pad on the server's terrain authority over the baked tiles - the surface is cold at the
 * request (its precondition), no pass evaluates more than a slice of it, the pass that builds the craft evaluates
 * none, and the request waited as many passes as the slices take. Without the cure the pass that seats the craft
 * evaluates the whole surface at once (on the parent of the commit that brings it: some 15,000 vertices in one pass).
 * SINCE REQUEST universe-directory-45 WAY (a) (the universe's d793d042; builder 20's form, committed by builder 21) THE
 * SPAWN DOES NOT WAIT IN THE SHARD: the directory BOOKS THE PAD before the seat and holds the launch first in its queue
 * (`spawnQueued` position 1, 0 s); the host asks the shard's `warmPad` once a pass (`warmPadGround`: a slice of the widest
 * disc a vehicle asked for builds there), and in the pass whose slice leaves none missing the launch is seated and the
 * craft built.
 *
 *   node tools/dev/heavy.mjs --class=cpu -- npx vitest run tests/unit/server/padSurface.test.ts
 */
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { Vec3 } from '@/core/math/vec3';
import { createTerrainProvider } from '@/terrain';
import { createFsTileSource } from '@/terrain/fsTileSource';
import { PAD_WARM_SLICE } from '../../../server/shard/core';
import { shardTerrainOptions } from '../../../server/shard/ground';
import { loadLibrary, repoRoot } from '../../../tools/sim/realWorld';
import { makeRig } from './rig';
import { hasTiles } from '../sim-island/lazyGround';

/** The vehicle the stack's suites fly (tests/net/server/script.ts: fleet-azimuth-pathfinder) and a pad of its site nobody stood on. */
const VEHICLE = 'azimuth-pathfinder';
const SITE = 'ka-lae';
const PAD = 'lc-4';

describe.skipIf(!hasTiles('earth', 'moon'))('the collision surface under a pad is built in slices before a craft is built on it', () => {
  it('one pilot spawns on a cold pad on the baked tiles - A PAD\'s RESERVATION IS AN INTERVAL OF ITS OWN, BOOKED BEFORE THE SEAT (request universe-directory-45 way (a)): the spawn is answered queued at once (position 1, 0 s); the surface under the pad, cold at the booking, is warmed A SLICE A PASS by the host\'s `warmPad`; THE SEAT IS ANSWERED AND THE CRAFT BUILT IN THE PASS OF THE LAST SLICE, its own warm-up finding the surface warm; no pass evaluates more than a slice and the craft\'s own few', async () => {
    const defs = await loadLibrary();
    const real = await createTerrainProvider(defs, createFsTileSource(path.join(repoRoot, 'data', 'tiles')), shardTerrainOptions(256 * 1024 * 1024));
    // THE TERRAIN'S OWN COUNT, per pass: every `prewarmCollision` call with what it was let evaluate and what it did.
    let passNo = 0;
    const calls: { pass: number; max: number; evaluated: number; left: number }[] = [];
    const terrain: TerrainProvider = Object.create(real) as TerrainProvider;
    terrain.prewarmCollision = (bodyId: string, dir: Vec3, radius: number, maxVertices: number): number => {
      const before = real.prewarmCollision(bodyId, dir, radius, 0);
      const left = real.prewarmCollision(bodyId, dir, radius, maxVertices);
      calls.push({ pass: passNo, max: maxVertices, evaluated: before - left, left, dir: `${dir.x} ${dir.y} ${dir.z}`, radius } as (typeof calls)[number]);
      return left;
    };
    const a = await makeRig(null, { rules: 'default', shape: 'one', terrain });
    const pass = async (): Promise<void> => {
      passNo++;
      await a.run(1 / 30 - 0.001);
      // (The site's ground comes in on the authority's own time, between two passes.)
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    };
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'PILOT1', token: 'tok-1', resume: false });
    for (let n = 0; n < 6; n++) await pass();
    a.client(1, { type: 'subscribe', change: { padSites: [SITE] } }, { type: 'spawn', reqId: 1, request: { vehicleId: VEHICLE, site: SITE, pad: PAD, slot: { kind: 'live' }, name: 'Pad surface' } });
    const requestedAt = passNo + 1;
    // (A launch seated on its booked pad is told by the directory's own effect, `seatResult` in the session's frame - not the shard's answer to a call.)
    const seatOf = (): { ok: boolean; vesselId?: string } | null => a.seat(1, 1)?.result ?? null;
    // (The pass the session is first told its seat, and the pass it is told it waits first in the queue.)
    let seatedIn = -1;
    let queuedIn = -1;
    let queued: { position: number; etaSeconds: number } | null = null;
    for (let n = 0; n < 3000 && seatOf() === null; n++) {
      await pass();
      const q = a.queued(1, 1);
      if (q && queuedIn < 0) {
        queuedIn = passNo;
        queued = { position: q.position, etaSeconds: q.etaSeconds };
      }
    }
    seatedIn = passNo;
    const seat = seatOf();
    if (seat === null) console.log(`NO SEAT after ${passNo} passes: session 1 was told ${JSON.stringify([...new Set((a.messages.get(1) ?? []).map((m) => m.type))])}; ${calls.filter((c) => c.max === PAD_WARM_SLICE).length} slices asked (the last ${JSON.stringify(calls.at(-1))}); logged ${JSON.stringify(a.logged.slice(-3)).slice(0, 600)}`);
    expect(seat).toEqual(expect.objectContaining({ ok: true }));
    // THE BOOKING: answered queued at once, first in the queue, no wait named - the pad is the pilot's.
    expect(queued, 'the spawn told it waits for its pad').toEqual({ position: 1, etaSeconds: 0 });

    // THE CRAFT'S OWN WARM-UP (`warmStartSurface`, a budget of 4096 a call) is the pass that built it.
    const built = calls.filter((c) => c.max === 4096);
    expect(built.length).toBeGreaterThan(0);
    const builtIn = built[0]!.pass;
    // THE PRECONDITION: the surface under the pad was cold when the request came (the first slice found most of it missing).
    const slices = calls.filter((c) => c.max === PAD_WARM_SLICE);
    expect(slices.length).toBeGreaterThan(0);
    const missingAtFirst = slices[0]!.evaluated + slices[0]!.left;
    expect(missingAtFirst).toBeGreaterThan(4 * PAD_WARM_SLICE);
    // NO PASS EVALUATES MORE THAN A SLICE OF THE PAD's DISC AND THE CRAFT's OWN FEW (the disc warmed is the widest a vehicle
    // asked for builds there, `bookedDisc`; the craft's own warm-up, on its own disc inside it, finds what the last bits of
    // its direction leave: fewer than a quarter of a slice).
    const perPass = new Map<number, number>();
    for (const c of calls) perPass.set(c.pass, (perPass.get(c.pass) ?? 0) + c.evaluated);
    const most = [...perPass].reduce((m, e) => (e[1] > m[1] ? e : m), [0, 0]);
    const ownWarmUp = built.reduce((n, c) => n + c.evaluated, 0);
    expect(ownWarmUp).toBeLessThan(PAD_WARM_SLICE / 4);
    expect(most[1], `pass ${most[0]} (the craft built in ${builtIn}): ${JSON.stringify(calls.filter((c) => c.pass === most[0]))}`).toBeLessThanOrEqual(PAD_WARM_SLICE + ownWarmUp);
    // A SLICE A PASS from the booking (the pass that carried the request out, once its site's ground was in): the host
    // asks `warmPad` once a pass; THE SEAT AND THE CRAFT IN THE PASS OF THE LAST SLICE (the call that left none
    // missing answered warm, the directory seated the launch, the host built the craft right after).
    const sliced = slices.filter((c) => c.evaluated > 0);
    expect(sliced.map((c) => c.pass)).toEqual(sliced.map((_, i) => sliced[0]!.pass + i));
    expect(sliced[0]!.pass).toBeGreaterThanOrEqual(requestedAt);
    // (Told it waits in the frame of the pass after the booking's: the directory's effect leaves with the next part.)
    expect(queuedIn, 'told it waits within a pass of the booking').toBeLessThanOrEqual(sliced[0]!.pass + 1);
    // (As many slices as the disc's missing vertices take, and one more where the margin's last few are found at the end.)
    expect(sliced.length).toBeGreaterThanOrEqual(Math.ceil(missingAtFirst / PAD_WARM_SLICE));
    expect(sliced.length).toBeLessThanOrEqual(Math.ceil(missingAtFirst / PAD_WARM_SLICE) + 1);
    expect(builtIn, 'the craft built in the pass of the last slice').toBe(sliced.at(-1)!.pass);
    // (The seat is the directory's effect of that pass, told in the session's next frame.)
    expect(seatedIn, 'the seat said with the next frame after the pass of the last slice').toBeLessThanOrEqual(builtIn + 1);
    console.log(`the surface under ${SITE}/${PAD} (the disc of the vehicle asked): ${missingAtFirst} vertices missing at the booking (pass ${requestedAt}, told queued in ${queuedIn}: ${JSON.stringify(queued)}), warmed in ${sliced.length} slices of at most ${PAD_WARM_SLICE}, one a pass; the seat said and the craft built in pass ${builtIn}, its own warm-up evaluating ${ownWarmUp}; the most any pass evaluated ${most[1]}`);
  }, 240_000);
});
