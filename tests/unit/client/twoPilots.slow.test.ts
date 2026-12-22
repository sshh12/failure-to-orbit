/**
 * TWO NETSESSIONS IN ONE ISLAND (brief `netcode-client`, acceptance: "both draw both vessels at the same
 * predicted tick; a 0.04 m/s^2 RCS input by one is mispredicted by the other by less than 1 mm at 150 ms").
 *
 * Two landers 80 m apart on one low orbit, a pilot in each, each behind its own 150 ms link. Bob switches his
 * thrusters on and pushes sideways for two seconds; Ann does nothing. What Ann's session drew of Bob's craft
 * at each of her predicted ticks is compared with the server's state of that craft at the same tick: the
 * largest error is the misprediction (she learns of his input from a control frame, restores to its tick and
 * replays). Scaled to the brief's 0.04 m/s^2 with the acceleration the thrusters really gave.
 *
 * THE BOUND OF 1 mm IS MET SINCE THE UNIVERSE TELLS A WATCHER OF AN INPUT WHEN IT IS JOURNALED (request
 * universe-directory-13, commit a765a60b): 0.66 mm at 0.04 m/s^2. Ann stands her lead (142 ms) ahead of the
 * server's clock; the control frame of Bob's input leaves with the pump after the input ARRIVED, stamped with
 * the tick it will be applied at, and travels one way (75 ms): she has drawn his craft without the input for
 * about 180 ms. Before that commit the frame left when the input had been APPLIED, one input margin later:
 * 250 ms and 1.26 mm.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { ControlInputs } from '@/core/contracts/controls';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { v3 } from '@/core/math/vec3';
import { stateBodyOf } from '../../net/client/harness/reversalRuns';
import { library, profileOf, World, type Bot } from '../../net/client/harness/world';

const still = (x = 0): ControlInputs => ({ pitch: 0, yaw: 0, roll: 0, translate: { x, y: 0, z: 0 }, throttle: 0 });

function twoOnOrbit(defs: DefLibrary): DefLibrary {
  // The craft of the descent scenario (it has thrusters), on a low orbit about the body the entry scenario is about.
  const base = defs.scenarios['qa-powered-descent']!;
  const bodyId = stateBodyOf(defs.scenarios['qa-entry']!);
  const body = defs.bodies[bodyId]!;
  const r = body.radius + 400_000;
  const speed = Math.sqrt(body.mu / r);
  const at = (id: string, along: number): ScenarioDef => ({ ...base, id, start: { kind: 'state', bodyId, r: [r * Math.cos(along / r), r * Math.sin(along / r), 0], v: [-speed * Math.sin(along / r), speed * Math.cos(along / r), 0], attitude: 'prograde' } });
  return { ...defs, scenarios: { ...defs.scenarios, 'two-a': at('two-a', 0), 'two-b': at('two-b', 80) } };
}

let ann: Bot;
let bob: Bot;
let acceleration = 0;
let misprediction = 0;
let scaled = 0;
let summary = '';
let members: string[][] = [];
let ids: string[] = [];

beforeAll(async () => {
  const world = await World.create({ scenario: 'two-a', defs: twoOnOrbit(await library()) });
  // (Entered as craft nobody is about to be seated in: a craft entered for its seat is kept for it and no other island admits it.)
  const a = await world.server.addScenarioCraft('two-a', 'ann', { name: 'Alpha', seated: false });
  const b = await world.server.addScenarioCraft('two-b', 'bob', { name: 'Beta', seated: false });
  ids = [a.vesselId, b.vesselId].sort();
  ann = world.addBot('ann', profileOf('rtt150', 3));
  bob = world.addBot('bob', profileOf('rtt150', 4));
  await world.seat(ann, a.vesselId);
  await world.seat(bob, b.vesselId);
  await world.run(2);
  const island = world.server.host.islandOfMember(a.vesselId)!;
  if (world.server.host.islandOfMember(b.vesselId)!.id !== island.id) throw new Error('the two craft are not in one island');
  members = [ann, bob].map((bot) => bot.session.replica.island!.members.map((m) => m.vessel.id).sort());
  const before = Math.max(ann.drawn.otherCoasting, ann.drawn.otherThrusting);
  // Bob's thrusters: on, then a push along his X for two seconds.
  let k = 0;
  bob.pilot = (_s, commands) => {
    k++;
    if (k === 10) commands.setRcsEnabled(true);
    return still(k >= 40 && k < 100 ? 1 : 0);
  };
  const v0 = { ...island.island.stateOf(b.vesselId)!.v };
  const va0 = { ...island.island.stateOf(a.vesselId)!.v };
  await world.run(40 / 30 + 2);
  // The acceleration the push really gave (Bob's velocity change against Ann's, who coasts beside him).
  acceleration = v3.len(v3.sub(v3.sub(island.island.stateOf(b.vesselId)!.v, v0), v3.sub(island.island.stateOf(a.vesselId)!.v, va0))) / 2;
  bob.pilot = () => still(0);
  await world.run(4);
  world.finish();
  const sa = ann.stats;
  const sb = bob.stats;
  // (A craft that pushes with its thrusters has thrust: the harness files it under either of its two tiers.)
  misprediction = Math.max(ann.drawn.otherCoasting, ann.drawn.otherThrusting);
  scaled = acceleration > 0 ? (misprediction * 0.04) / acceleration : 0;
  summary = `the push gave ${acceleration.toFixed(4)} m/s^2; Ann drew Bob's craft within ${(misprediction * 1000).toFixed(3)} mm of the server's state at the same tick (${(scaled * 1000).toFixed(3)} mm at 0.04 m/s^2; before the push ${(before * 1000).toFixed(6)} mm), her own within ${(Math.max(ann.drawn.ownCoasting, ann.drawn.ownThrusting) * 1000).toFixed(6)} mm; Bob drew his own within ${(Math.max(bob.drawn.ownCoasting, bob.drawn.ownThrusting) * 1000).toFixed(6)} mm and Ann's within ${(Math.max(bob.drawn.otherCoasting, bob.drawn.otherThrusting) * 1000).toFixed(6)} mm; Ann: ${sa.corrections.count} corrections (max ${(sa.corrections.maxSize * 1000).toFixed(3)} mm), ${sa.rollbacks} rollbacks, ${sa.enters} islandEnter, lead ${sa.leadMs.toFixed(0)} ms; Bob: ${sb.corrections.count} corrections, ${sb.retimed} re-timed, ${sb.enters} islandEnter, lead ${sb.leadMs.toFixed(0)} ms; hashes Ann ${ann.hashes.compared - ann.hashes.different}/${ann.hashes.compared}, Bob ${bob.hashes.compared - bob.hashes.different}/${bob.hashes.compared}`;
  console.log(summary);
}, 120_000);

describe('two NetSessions in one island at 150 ms', () => {
  it('both hold both craft, each replica is the server island bit for bit, and each pilot draws its own craft exactly', () => {
    expect(members).toEqual([ids, ids]);
    expect(acceleration, summary).toBeGreaterThan(0.005);
    expect(ann.drawn.compared, summary).toBeGreaterThan(500);
    expect(Math.max(bob.drawn.ownCoasting, bob.drawn.ownThrusting), summary).toBeLessThan(1e-6);
    expect(Math.max(ann.drawn.ownCoasting, ann.drawn.ownThrusting), summary).toBeLessThan(1e-6);
    for (const bot of [ann, bob]) {
      expect(bot.hashes.compared, summary).toBeGreaterThan(100);
      expect(bot.hashes.different, summary).toBe(0);
      expect(bot.stats.reversals, summary).toBe(0);
      expect(bot.stats.resyncsAsked, summary).toBe(0);
    }
  });

  it('a thruster input of one is mispredicted by the other by what the time she has not heard of it moves the craft, and no more', () => {
    // The window: Ann's lead and one way, less the margin the input arrived ahead of its stamp by (the frame
    // leaves with the pump after the input arrived: no more than a control tick of slack).
    const window = (ann.stats.leadMs + 75 + 33 - Math.max(0, bob.stats.inputMarginMs ?? 0)) / 1000;
    expect(misprediction, summary).toBeGreaterThan(0);
    expect(scaled, summary).toBeLessThan(0.5 * 0.04 * window * window);
    // Bob's own input needs no correction on his side, and Ann's corrections are those of his two inputs (push on, push off).
    expect(bob.stats.corrections.count, summary).toBe(0);
    expect(ann.stats.corrections.count, summary).toBeLessThanOrEqual(3);
  });

  it('THE LINE OF THE BRIEF: a 0.04 m/s^2 thruster input by one is mispredicted by the other by less than 1 mm at 150 ms', () => {
    expect(scaled, summary).toBeLessThan(1e-3);
  });
});
