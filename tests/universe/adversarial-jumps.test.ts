/**
 * The adversarial case of docs/ARCHITECTURE.md 28.2 about the CHAINED IN-PHASE JUMP, written whole (builder 3D):
 *
 *   "a jump arriving on a crossing path is refused with the latest clean tick as alternative, and the chained
 *    'jump, pass, jump' completes an in-phase jump through a crowded orbit"; "a vessel that goes passive inside
 *    another clock's cleared interval shortens that clearance, never to a displayed tick".
 *   U8: "A refusal names the reason and carries an alternative: the latest clean tick ... The planner chains
 *   'jump, pass at 1x, jump' so an in-phase offer completes in a crowded orbit ... The planner offers a jump
 *   that arrives in phase (the first tick at or after the target's time at which the chaser's coast puts it at
 *   the wanted phase angle)." U10: "Every later conic commit by anyone is re-screened against clearances
 *   already granted and may shorten untilTick, but only to a tick the client has not yet displayed."
 *
 * On directory records: the case is about the time rules (a jump is a decision of the directory; the pass at
 * 1x is an island coasting, reported as the suites of the rules report one).
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { v3 } from '@/core/math/vec3';
import { inPhaseTick } from '@/sim/orbit/conjunction';
import { scheduleTick } from '@/universe/clock';
import { isSolidFor } from '@/universe/solid';
import { planChainedJump } from '@/universe/timeRules';
import { DAY, TPS, aboutBody, circular, coast, coastIsland, crossing, debris, fly, pick, rig, ship, type Rig } from './fixtures';

const level = (factor: number): number => WARP_LEVELS.indexOf(factor as (typeof WARP_LEVELS)[number]);
const clockOf = (rg: Rig, accountId: string) => rg.u.clocks.get(rg.u.pilots.get(accountId)!.clockId!)!;

/** The angle by which the target is ahead of the chaser at `tick`, in the chaser's plane and direction of motion. */
function phaseAt(rg: Rig, chaserId: string, targetId: string, tick: number): number {
  const c = aboutBody(rg, rg.u.vessel(chaserId)!, tick)!;
  const t = aboutBody(rg, rg.u.vessel(targetId)!, tick)!;
  const w = v3.normalize(v3.cross(c.r, c.v));
  const along = v3.normalize(c.r);
  return Math.atan2(v3.dot(t.r, v3.cross(w, along)), v3.dot(t.r, along));
}

/** NEVER LANDING INSIDE A SOLID WINDOW: after an arrival at `tick`, nothing that is solid for the pilot comes inside Ra + Rb + clearance in the look-ahead. By brute force, tick by tick. */
function clearArrival(rg: Rig, vesselId: string, tick: number): void {
  const t = rg.u.rules.time;
  const rec = rg.u.vessel(vesselId)!;
  const clock = rg.u.clocks.get(rec.clockId!)!;
  const here = aboutBody(rg, rec, tick)!;
  for (const other of rg.u.vessels.values()) {
    if (other === rec || other.status !== 'passive' || !isSolidFor(rg.u, other, clock, 'ann', tick)) continue;
    const there = aboutBody(rg, other, tick);
    // (Nothing in orbit about this body closes faster than 16 km/s: what is further than that for the look-ahead cannot come near.)
    if (!there || v3.dist(here.r, there.r) > 16_000 * t.jumpArrivalLookahead + 1000) continue;
    for (let k = 0; k <= t.jumpArrivalLookahead * TPS; k++) {
      const sep = rg.u.separation(rec, other, tick + k);
      if (sep && sep.distance < rec.radius + other.radius + t.jumpArrivalClearance - 1) throw new Error(`the jump landed at ${tick} and ${other.id} is ${sep.distance.toFixed(1)} m away ${k / TPS} s later`);
    }
  }
}

describe('the chained in-phase jump through a crowded orbit (28.2; U8, U10)', () => {
  it('a pilot asks for the jump that arrives in phase with her target, three days ahead through a shell of 300 passive objects: refused with the latest clean tick, the chain "jump, pass at 1x, jump" takes her there past every crosser, no jump lands inside a solid window, and a clearance she is warping under is shortened by a later commit but never to a displayed tick',
    async () => {
      const rg = await rig();
      const t = rg.u.rules.time;
      // The chaser on a circular orbit of 30,000 km; her target on the same plane 200 km higher, 0.6 rad ahead.
      // She gains 1.2e-6 rad a second on it: the wanted phase (0.3 rad ahead) comes in a little under three days.
      const sa = circular(rg.mu, 30_000_000);
      ship(rg, 'a', 'ann', sa);
      ship(rg, 'target', 'tom', circular(rg.mu, 30_200_000, 0.5, 0, 0.6));
      // THE CROWD: 300 passive objects in the shell between the two orbits and below, on 300 planes.
      for (let i = 0; i < 300; i++) debris(rg, `d${String(i).padStart(3, '0')}`, circular(rg.mu, 29_900_000 + ((i * 37) % 290) * 1000, 0.1 + (i % 17) * 0.17, i * 0.7, i * 1.3), rg.u.liveTick(), 'ann');
      fly(rg, 'ann', 'a');
      rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
      const clock = clockOf(rg, 'ann');
      rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: 0 });
      const rec = rg.u.vessel('a')!;
      const now = rg.u.tickOf(clock);
      const here = coast(rg, sa, rec.headTick, now);
      // THE IN-PHASE TICK (U8): the first tick at which her coast puts the target 0.3 rad ahead of her.
      const phase = 0.3;
      const inPhase = inPhaseTick(rg.u.chainOf(rec, now + 10 * DAY)!, rg.u.chainOf(rg.u.vessel('target')!, now + 10 * DAY)!, phase, now, now + 10 * DAY)!;
      expect(inPhase).toBeGreaterThan(now + 2 * DAY);
      expect(inPhase).toBeLessThan(now + 4 * DAY);
      expect(Math.abs(phaseAt(rg, 'a', 'target', inPhase) - phase)).toBeLessThan(1e-5);
      expect(Math.abs(phaseAt(rg, 'a', 'target', now) - 0.6)).toBeLessThan(1e-3);
      // On her way: three objects that cross her path within the encounter margin (6 m between centres), and one
      // that passes 40 m from her twelve seconds after the in-phase tick itself.
      const encounters = [now + DAY / 2, now + Math.round(1.3 * DAY), now + Math.round(2.2 * DAY)];
      encounters.forEach((tick, i) => debris(rg, `x${i + 1}`, crossing(rg, here, now, tick, 6, 0.9 + 0.2 * i), now, 'ann'));
      debris(rg, 'near', crossing(rg, here, now, inPhase + 12 * TPS, 40), now, 'ann');
      expect(Math.abs(rg.u.separation(rec, rg.u.vessel('near')!, inPhase + 12 * TPS)!.distance - 40)).toBeLessThan(0.5);
      const clean = (tick: number): number => tick - (t.jumpArrivalLookahead + t.jumpAlternativeLead) * TPS;

      // ---- THE JUMP IS REFUSED, with its reason and its alternative: the latest clean tick before the first crosser.
      const refused = rg.u.timeRequest('ann', now, { kind: 'jumpToTick', tick: inPhase });
      expect(refused.ok).toBe(false);
      expect(refused.reason).toMatch(/encounter with .*x1/);
      expect(Math.abs(refused.alternativeTick! - clean(encounters[0]!))).toBeLessThanOrEqual(2);
      expect(rg.u.tickOf(clock)).toBe(now);
      // THE CHAIN: jump, pass, jump, pass, jump, pass, jump, and the last stretch at 1x (the arrival itself is too close to the fourth).
      const legs = planChainedJump(rg.u, rec, ['ann'], now, inPhase)!;
      expect(legs.map((l) => l.kind)).toEqual(['jump', 'pass', 'jump', 'pass', 'jump', 'pass', 'jump', 'pass']);
      expect(legs[0]!.toTick).toBe(refused.alternativeTick);
      encounters.forEach((tick, i) => {
        const pass = legs[2 * i + 1]!;
        expect(pass.fromTick).toBeLessThan(tick - t.jumpArrivalLookahead * TPS);
        expect(pass.toTick).toBeGreaterThan(tick);
      });
      expect(legs.at(-1)!.toTick).toBe(inPhase);
      // The arrival rule by itself: from the last clean tick the jump to the in-phase tick is refused for the object 40 m away.
      const last = legs.at(-1)!.fromTick;
      expect(Math.abs(last - clean(inPhase + 12 * TPS))).toBeLessThanOrEqual(2);

      // ---- FLOWN: at every turn she asks for what is left; the directory refuses with the next clean tick or lets her go.
      const flown = { jumps: [] as number[], passes: 0, admitted: new Set<string>() };
      const island = (): string => rg.u.vessel('a')!.islandId!;
      const pass = (toTick: number): void => {
        // AT 1x, in an island: the crosser is solid for her, comes inside the join distance and is admitted there (U10: "both vessels are in one island").
        // At kilometres a second the join distance (1 km + 2 s of closing) and the armed margin (200 m + 2 s) are nearly one:
        // the copy is admitted and asked for in the same breath, and the island never steps with it unreserved (U4).
        while (rg.u.tickOf(clock) < toTick) {
          coastIsland(rg, island(), 1);
          expect(clock.rate).toBe(1);
          const rec = rg.u.islands.get(island())!;
          for (const id of ['x1', 'x2', 'x3', 'near', 'late', 'sudden']) {
            if (!rg.u.vessels.has(id) || !rg.u.admit(rec.id, id).ok) continue;
            flown.admitted.add(id);
            expect(rg.u.reserve(rec.id, rec.epoch, id)).toMatchObject({ ok: true });
          }
        }
        flown.passes++;
      };
      const fly2 = (untilTick: number): void => {
        for (let turn = 0; turn < 24 && rg.u.tickOf(clock) < untilTick; turn++) {
          const at = rg.u.tickOf(clock);
          const answer = rg.u.timeRequest('ann', at, { kind: 'jumpToTick', tick: untilTick });
          if (answer.ok) {
            flown.jumps.push(untilTick);
            clearArrival(rg, 'a', untilTick);
            return;
          }
          expect(answer.reason).toMatch(/encounter with|too closely/);
          const plan = planChainedJump(rg.u, rg.u.vessel('a')!, ['ann'], at, untilTick)!;
          const leg = plan[0]!;
          if (leg.kind === 'jump') {
            expect(leg.toTick).toBe(answer.alternativeTick);
            expect(rg.u.timeRequest('ann', at, { kind: 'jumpToTick', tick: leg.toTick })).toMatchObject({ ok: true });
            expect(rg.u.tickOf(clock)).toBe(leg.toTick);
            expect(rg.u.vessel('a')!.headTick).toBe(leg.toTick);
            flown.jumps.push(leg.toTick);
            // NEVER LANDING INSIDE A SOLID WINDOW.
            clearArrival(rg, 'a', leg.toTick);
            pass(plan[1]!.toTick);
          } else pass(leg.toTick);
          // (The per-account limit on time requests, 26: a pass is a minute of up-time; she asks twice a turn.)
        }
      };
      // The first two crossers by the chain.
      fly2(clean(encounters[2]!) - 6 * 3600 * TPS);
      expect(flown.jumps.length).toBe(3);
      expect([...flown.admitted].sort()).toEqual(['x1', 'x2']);

      // ---- UNDER WARP, A LATER COMMIT (U10). She warps on (the ladder gives 10,000x here); the clock is cleared to the tick she asked for.
      const from = rg.u.tickOf(clock);
      const top = WARP_LEVELS.filter((f) => f <= 10_000).at(-1)!;
      // What her client has displayed at any moment: the schedule a stop window and a round trip of up-time ahead.
      const shown = Math.round((t.stopWindow + t.roundTripAllowance) * top);
      const to = from + (shown + 9000) * TPS;
      expect(to).toBeLessThan(clean(encounters[2]!));
      expect(rg.u.timeRequest('ann', from, { kind: 'warpTo', tick: to }).ok).toBe(true);
      expect(clock.rate).toBe(top);
      expect(clock.untilTick).toBe(to);
      const anchored = clock.tick0;
      rg.effects();
      // Somebody goes passive on a crossing path inside the cleared interval, beyond what she has been shown: the clearance is shortened to 10 s before it...
      const s = coast(rg, here, now, from);
      const late = from + (shown + 4500) * TPS;
      debris(rg, 'late', crossing(rg, s, from, late, 4), from, 'ann');
      expect(Math.abs(clock.untilTick! - (late - t.encounterLeadTime * TPS))).toBeLessThanOrEqual(2);
      expect(clock.limitedBy).toMatchObject({ kind: 'encounter' });
      expect(pick(rg.effects(), 'clock').some((e) => e.clockId === clock.id)).toBe(true);
      // ...and the schedule she is shown is the one she had: nothing displayed moved.
      expect(clock.tick0).toBe(anchored);
      // One that appears a quarter of a second of up-time ahead of her: the stop cannot be put before the tick her client
      // has displayed (the schedule at now + the stop window + one round trip); the case is logged as inconsistency (a).
      const sudden = from + Math.round(0.25 * clock.rate) * TPS;
      const displayed = scheduleTick(clock, rg.time.upMs() + (t.stopWindow + t.roundTripAllowance) * 1000);
      expect(displayed).toBe(from + shown * TPS);
      expect(displayed).toBeGreaterThan(sudden);
      debris(rg, 'sudden', crossing(rg, s, from, sudden, 4, 1.3), from, 'ann');
      expect(clock.untilTick).toBe(displayed);
      expect(clock.untilTick!).toBeGreaterThan(sudden - t.encounterLeadTime * TPS);
      expect(pick(rg.effects(), 'log').some((l) => l.what === 'inconsistency-a')).toBe(true);
      // She stops the warp and goes on by the chain: past the two newcomers, the third crosser, to the in-phase tick.
      rg.wait(1);
      expect(rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(1) }).ok).toBe(true);
      expect(rg.u.vessel('a')!.status).toBe('attended');
      rg.wait(t.readyCheckTime);
      fly2(inPhase);

      // ---- THERE: at the in-phase tick (the last stretch flown at 1x, a tick or two past it), the target 0.3 rad ahead of her.
      const arrived = rg.u.tickOf(clock);
      expect(arrived).toBeGreaterThanOrEqual(inPhase);
      expect(arrived).toBeLessThan(inPhase + 6 * TPS);
      expect(Math.abs(phaseAt(rg, 'a', 'target', arrived) - phase)).toBeLessThan(1e-4);
      expect(rg.u.vessel('a')!.headTick).toBeGreaterThanOrEqual(inPhase);
      // Every crosser on her way was met at 1x in her island (the one she warped past inside the displayed window is
      // the accepted inconsistency), and every jump she made landed clear of everything solid.
      expect([...flown.admitted].sort()).toEqual(['late', 'x1', 'x2', 'x3']);
      // The one her arrival would have been too close to comes by twelve seconds later, 40 m off, with her at 1x in her island.
      pass(inPhase + 20 * TPS);
      expect(flown.admitted.has('near')).toBe(true);
      expect(flown.jumps.length).toBeGreaterThanOrEqual(5);
      expect(flown.passes).toBeGreaterThanOrEqual(5);
      // Nothing of the crowd was touched: every head is where it was.
      for (const other of rg.u.vessels.values()) if (other.id !== 'a') expect(other.headTick).toBeLessThanOrEqual(from);
    },
    120_000,
  );
});
