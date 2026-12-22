/**
 * THE REVIEWER'S HARD LANDINGS AT 150 AND AT 300 ms (review 1 of netcode-client, finding 2; the lead's line at the
 * close of the fix round): seeds 1052, 1070 and 1232 of the zero-reversal line - landings whose threshold watch armed
 * under a second and a quarter before the ground, the craft flown through its break at 150 ms on the commit the review
 * read (16, 16 and 7 ticks late; what was left of it 3.45, 3.45 and 1.51 m off) - each flown at its own profile, 150
 * ms, AND at 300 ms (`RunOptions.profile`: the same flight, pilot and injector seed), and seed 1073, the review's late
 * watch at 300 ms. Run in process (no stack):
 *
 *   NET=1 node tools/dev/heavy.mjs --class=cpu -- node tools/dev/at-head.mjs -- npx vitest run tests/net/client/landings.test.ts
 *
 * WHAT IS HELD OF EVERY FLIGHT:
 *  - THE OWN CRAFT'S FORESEEABLE EVENT IS HELD AT THE EVENT: its break is shown in the frame the picture comes to the
 *    tick the server broke it at (within two frames: `crash.heldMs`), never before (no threshold outcome before the
 *    server), the own craft is never put back whole by half a metre nor its break shown late outside a stall's second
 *    (`ownCraftFaultsOf`), and the picture stood before it where the watch armed too late to drain (`foreseen`).
 *  - NOTHING IS DRAWN BELOW THE GROUND WHERE THE SERVER'S CRAFT IS NOT: in every frame that draws the craft whole, its
 *    origin is where the server's craft's origin is AT THE SAME TICK, to `SAME_TICK_M` (a frame is drawn up to a tick
 *    behind the tick it names, and the fastest of these falls is 0.1 m a tick). So no part of the picture's own share
 *    is below the ground. THE LOWEST POINT DRAWN (the lowest end of any part's bounds, as the lab page measures it), and
 *    so the server's craft's at that tick, is STATED per flight, not held. WHAT THE SERVER'S CRAFT DOES THERE
 *    (on contact-docking's c4a1810e, "WHAT A CONTACT DOES CHANGES"): its legs collapse at the touchdown
 *    and what is left of each is a rigid structural contact at the length its strut had; at these seeds (7.75 to 7.8 m/s)
 *    the remains meet the ground faster than the structural crash tolerance (6 m/s), the gear is destroyed in that tick,
 *    the craft falls about 1.1 m onto its descent stage, which its own impact destroys, and the rest comes to rest - no
 *    part of its contact geometry more than the contact's own give (0.25 m) in the ground at any tick. Before that commit
 *    a collapsed leg carried nothing and the craft fell on through the ground, its gear up to 1.07 m in,
 * and this line held that the whole craft was drawn below the ground in some frame; it holds no
 *    longer, and is not asked (a part's bounds are not its contact geometry: the bounds of a gear in its stroke reach below
 *    its pads, 0.38 m at a soft touchdown, contact-docking's hand-off 19.1).
 *  - ZERO REVERSALS, and the zero-reversal line's own faults (`faultsOf`).
 */
import { describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { faultsOf, ownCraftFaultsOf, reversalRun, runOf, type RunResult } from './harness/reversalRuns';
import { library, type ProfileName } from './harness/world';

/** The drawn origin against the server's at the same tick, m (the browser line's bound: tests/net/client/browser/net.spec.ts). */
const SAME_TICK_M = 0.15;

const FLIGHTS: readonly [number, ProfileName][] = [
  [1052, 'rtt150'],
  [1052, 'rtt300'],
  [1070, 'rtt150'],
  [1070, 'rtt300'],
  [1232, 'rtt150'],
  [1232, 'rtt300'],
  [1073, 'rtt300'],
];

interface Drawn {
  tick: number;
  /** The own craft's origin and its lowest point above the ground (the body's radius: the suites' ground is flat), m; its parts. */
  origin: number;
  lowest: number;
  parts: number;
}

/** The own craft as a frame drew it: the origin above the ground and the lowest end of any part's bounds (as the lab page measures it, labs/net/main.ts). */
function drawnOf(defs: DefLibrary, snap: SimSnapshot, ownId: string): Drawn | null {
  const v = snap.vessels.find((x) => x.id === (snap.activeVesselId ?? ownId));
  if (!v) return null;
  const radius = defs.bodies[v.bodyId]!.radius;
  let lowest = Infinity;
  for (const part of v.parts) {
    const def = defs.parts[part.def];
    if (!def) continue;
    const centre = v3.add(v.r, quat.rotate(v.q, part.localPos));
    const axis = quat.rotate(v.q, quat.rotate(part.localRot, { x: 0, y: 1, z: 0 }));
    for (const end of [def.bounds.yMin, def.bounds.yMax]) lowest = Math.min(lowest, v3.len(v3.add(centre, v3.scale(axis, end))) - radius);
  }
  return { tick: snap.time.myTick, origin: v3.len(v.r) - radius, lowest, parts: v.parts.length };
}

describe('the review\'s hard landings at 150 and at 300 ms', () => {
  for (const [seed, profile] of FLIGHTS) {
    it(`seed ${seed} at ${profile}${runOf(seed).profile === profile ? '' : ` (its own profile is ${runOf(seed).profile})`}: the own craft's break held at the event, nothing of the picture below the ground where the server's craft is not, zero reversals`, async () => {
      expect(runOf(seed).kind).toBe('landing');
      const defs = await library();
      const drawn: Drawn[] = [];
      let poses: (tick: number) => number | null = () => null;
      let whole = 0;
      const r: RunResult = await reversalRun(defs, seed, {
        profile,
        watch: (world, bot) => {
          const ownId = world.server.u.pilots.get('ann')!.vesselId!;
          const radius = (bodyId: string): number => defs.bodies[bodyId]!.radius;
          poses = (tick) => {
            const p = world.server.poses.get(`${ownId}@${tick}`);
            return p ? v3.len(p.r) - radius(p.bodyId) : null;
          };
          return () => {
            const d = bot.last ? drawnOf(defs, bot.last, ownId) : null;
            if (!d) return;
            whole = Math.max(whole, d.parts);
            drawn.push(d);
          };
        },
      });
      // (The server's poses are read at the end: the picture runs a lead ahead of the server's island.)
      const compared = drawn.filter((d) => d.parts === whole).map((d) => ({ ...d, server: poses(d.tick) })).filter((d) => d.server !== null);
      const off = compared.reduce((a, d) => Math.max(a, Math.abs(d.origin - d.server!)), 0);
      const below = compared.filter((d) => d.lowest < 0);
      const lowest = compared.reduce((a, d) => Math.min(a, d.lowest), Infinity);
      const atLowest = compared.find((d) => d.lowest === lowest);
      const c = r.contact!;
      const line =
        `seed ${seed} (${r.kind} at ${r.profile}): stands ${r.foreseen?.stands} (the longest ${r.foreseen?.longestMs.toFixed(0)} ms, let go ${r.foreseen?.letGo}); the first outcome ${JSON.stringify(r.crash)}; own craft put back whole ${c.ownBeyond} (${c.ownLargest.toFixed(2)} m), its break late ${c.ownBreaksLate} (${c.ownBreakLateTicks} ticks); ` +
        `frames of the whole craft ${compared.length} (of ${drawn.length}), the drawn origin off the server's at the same tick by at most ${off.toFixed(3)} m; frames with the craft's lowest point below the ground ${below.length}, the lowest ${lowest.toFixed(2)} m (tick ${atLowest?.tick}: the drawn origin ${atLowest?.origin.toFixed(2)} m, the server's ${atLowest?.server?.toFixed(2)} m); ` +
        `reversals ${r.reversals}; threshold outcomes shown ${r.thresholdShown}, before the server ${r.thresholdBeforeServer}; corrections ${r.corrections} (the largest ${r.maxCorrection.toFixed(3)} m); resyncs ${r.resyncsAsked}`;
      console.log(`[landing] ${line}`);
      // THE OWN CRAFT'S EVENT HELD AT THE EVENT.
      expect(r.crash, line).not.toBeNull();
      expect(Math.abs(r.crash!.heldMs), line).toBeLessThanOrEqual(34);
      expect(ownCraftFaultsOf(r), line).toEqual([]);
      expect(r.thresholdBeforeServer, line).toBe(0);
      expect(r.foreseen!.letGo, line).toBe(0);
      // NOTHING OF THE PICTURE BELOW THE GROUND WHERE THE SERVER'S CRAFT IS NOT: the whole craft drawn where the server's stands at that tick.
      // (These falls are short by their nature - the watch armed late - and at 300 ms the session draws the last few
      // frames of the whole craft only: 8 of them for seed 1052. The lowest point drawn is stated in the line, not held:
      // request netcode-client-10, the header.)
      expect(compared.length, line).toBeGreaterThanOrEqual(5);
      expect(off, line).toBeLessThan(SAME_TICK_M);
      // ZERO REVERSALS, and nothing else of the line.
      expect(r.reversals, line).toBe(0);
      expect(faultsOf(r), line).toEqual([]);
      expect(r.resyncsAsked, line).toBe(0);
    }, 240_000);
  }
});
