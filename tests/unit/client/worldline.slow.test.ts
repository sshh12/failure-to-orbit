/**
 * A VESSEL CARRIED BY ITS WORLDLINE PAST THE NEAR TIER'S REACH (the lead's decision of 2026-12-03 on request
 * lead-15, item 5; ARCHITECTURE 14: "a spent stage stays visible and continuous after it leaves its island:
 * near-tier samples while it is in the Reduced tier, the census while it is passive, its fate's sampled
 * worldline to its owner and to nearby viewers"). NO SERVER SENDS A FATE'S WORLDLINE YET: the client's reader
 * and its drawing are built against the contract's `WorldlineMessage` and held here with a CRAFTED one, pushed
 * through the real server half as a gateway would send it.
 *
 * Two landers 5 km apart on one low orbit (two islands); Bob watches Ann's craft in his near tier. Then the
 * tier stops naming it, as it does past its reach. Without a worldline the craft is gone from Bob's picture
 * within the band's time. With one (a conic for twenty seconds, then an arc of 1 Hz samples for twenty) it
 * stays in every frame, goes over to the worldline without a step, is drawn where the worldline has it at the
 * tick drawn, and is gone when the worldline ends.
 */
import { describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { TICKS_PER_SECOND, type WorldlineMessage } from '@/core/contracts/net';
import { conicFromState } from '@/core/math/conic';
import { v3, type Vec3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { conicStateAtTime } from '@/sim/orbit/kepler';
import { stateBodyOf } from '../../net/client/harness/reversalRuns';
import { library, profileOf, World, type Bot } from '../../net/client/harness/world';

function twoOnOrbit(defs: DefLibrary): { defs: DefLibrary; bodyId: string } {
  const base = defs.scenarios['qa-powered-descent']!;
  const bodyId = stateBodyOf(defs.scenarios['qa-entry']!);
  const body = defs.bodies[bodyId]!;
  const r = body.radius + 400_000;
  const speed = Math.sqrt(body.mu / r);
  const at = (id: string, along: number): ScenarioDef => ({ ...base, id, milestones: [], start: { kind: 'state', bodyId, r: [r * Math.cos(along / r), r * Math.sin(along / r), 0], v: [-speed * Math.sin(along / r), speed * Math.cos(along / r), 0], attitude: 'prograde' } });
  return { defs: { ...defs, scenarios: { ...defs.scenarios, 'line-a': at('line-a', 0), 'line-b': at('line-b', 5000) } }, bodyId };
}

interface Watched {
  world: World;
  bob: Bot;
  vesselId: string;
  bodyId: string;
  /** What Bob's session drew of Ann's craft, frame by frame: the tick, the place about the body, and whether it was on its worldline. */
  frames: { tick: number; r: Vec3 | null; onLine: boolean }[];
}

async function watching(): Promise<Watched> {
  const made = twoOnOrbit(await library());
  const world = await World.create({ scenario: 'line-a', defs: made.defs });
  world.server.nearTier = {};
  const a = await world.server.addScenarioCraft('line-a', 'ann', { name: 'Alpha', seated: false });
  const b = await world.server.addScenarioCraft('line-b', 'bob', { name: 'Beta', seated: false });
  const ann = world.addBot('ann', profileOf('rtt150', 3));
  const bob = world.addBot('bob', profileOf('rtt150', 4));
  await world.seat(ann, a.vesselId);
  await world.seat(bob, b.vesselId);
  const frames: Watched['frames'] = [];
  bob.onFrame = (_snap, session) => {
    const near = session.nearStates();
    const s = near ? near.states.get(a.vesselId) : undefined;
    frames.push({ tick: session.replica.tick, r: s && s.drawn ? { ...s.r } : null, onLine: session.near.onWorldline(a.vesselId) });
  };
  await world.run(4);
  return { world, bob, vesselId: a.vesselId, bodyId: made.bodyId, frames };
}

describe('a vessel past the reach of the near tier', () => {
  it('WITHOUT A WORLDLINE it is gone from the picture within the time of its band once no sample names it', async () => {
    const w = await watching();
    expect(w.frames[w.frames.length - 1]!.r, 'the craft is in the picture while the tier names it').not.toBeNull();
    w.world.server.nearTier = null;
    const from = w.frames.length;
    await w.world.run(4);
    const after = w.frames.slice(from);
    const last = after.findLastIndex((f) => f.r !== null);
    console.log(`without a worldline: in the picture for ${((last + 1) / 60).toFixed(2)} s after the last sample was sent, then gone`);
    expect(last).toBeLessThan(120);
    expect(after[after.length - 1]!.r).toBeNull();
    w.bob.session.dispose();
  }, 120_000);

  it('WITH ITS WORLDLINE (crafted: a conic, then an arc of 1 Hz samples) it stays in every frame, goes over without a step, is drawn where the worldline has it, and is gone at its end', async () => {
    const w = await watching();
    const mu = w.world.defs.bodies[w.bodyId]!.mu;
    // The craft's own conic, from the server's state of it now (the origin of the vessel, as the tier's samples state it).
    const island = w.world.server.host.islandOfMember(w.vesselId)!.island;
    const s0 = island.stateOf(w.vesselId)!;
    const tick0 = island.tick;
    const conic = conicFromState(mu, s0.r, s0.v, utOfTick(tick0));
    const truth = (tick: number): Vec3 => conicStateAtTime(conic, utOfTick(tick)).r;
    const conicEnd = tick0 + 20 * TICKS_PER_SECOND;
    const arcEnd = conicEnd + 20 * TICKS_PER_SECOND;
    const samples = [];
    for (let t = conicEnd; t <= arcEnd; t += TICKS_PER_SECOND) {
      const s = conicStateAtTime(conic, utOfTick(t));
      samples.push({ tick: t, r: s.r, v: s.v });
    }
    const message: WorldlineMessage = {
      type: 'worldline',
      vesselId: w.vesselId,
      fromTick: tick0,
      toTick: arcEnd,
      segments: [
        { kind: 'conic', bodyId: w.bodyId, conic, fromTick: tick0, toTick: conicEnd },
        { kind: 'arc', bodyId: w.bodyId, samples },
      ],
    };
    w.world.server.gateOfAccount('bob')!.driver.push(message);
    await w.world.run(1);
    // While the tier names the craft, the samples draw it: the worldline waits.
    expect(w.frames[w.frames.length - 1]!.onLine).toBe(false);
    // THE TIER STOPS NAMING IT.
    w.world.server.nearTier = null;
    const from = w.frames.length;
    await w.world.run(45);
    const after = w.frames.slice(from);
    const speed = v3.len(s0.v);
    let missing = 0;
    let worstConic = 0;
    let worstArc = 0;
    let worstStep = 0;
    let firstOnLine = -1;
    let lastDrawn = -1;
    for (let i = 0; i < after.length; i++) {
      const f = after[i]!;
      if (f.tick > arcEnd) break;
      if (f.r === null) {
        missing++;
        continue;
      }
      lastDrawn = i;
      if (f.onLine && firstOnLine < 0) firstOnLine = i;
      // (From a quarter of a second after the worldline took over: the blend has ended.)
      if (f.onLine && firstOnLine >= 0 && i - firstOnLine > 15) {
        const off = v3.dist(f.r, truth(f.tick));
        if (f.tick <= conicEnd) worstConic = Math.max(worstConic, off);
        else worstArc = Math.max(worstArc, off);
      }
      const prev = after[i - 1];
      if (i > 0 && prev && prev.r) worstStep = Math.max(worstStep, Math.abs(v3.dist(f.r, prev.r) - (speed * (f.tick - prev.tick)) / TICKS_PER_SECOND));
    }
    const gone = after.findIndex((f) => f.tick > arcEnd && f.r === null);
    const stillAfter = after.filter((f) => f.tick > arcEnd + 3 * TICKS_PER_SECOND && f.r !== null).length;
    const line =
      `on its worldline from frame ${firstOnLine} after the last sample (${(firstOnLine / 60).toFixed(2)} s); ${missing} frames without the craft up to the worldline's end; drawn within ${(worstConic * 1000).toFixed(3)} mm of the worldline on its conic and ${(worstArc * 1000).toFixed(3)} mm on its arc of 1 Hz samples; ` +
      `the largest step between two frames beyond what its speed makes ${worstStep.toFixed(4)} m; gone ${gone < 0 ? 'NEVER' : `${((after[gone]!.tick - arcEnd) / TICKS_PER_SECOND).toFixed(2)} s after the worldline's end`}`;
    console.log(line);
    expect(firstOnLine, line).toBeGreaterThan(0);
    expect(firstOnLine, line).toBeLessThan(120);
    expect(missing, line).toBe(0);
    // (The worldline ends forty seconds after the state it was made from: some thirty-five seconds of frames from here.)
    expect(lastDrawn, line).toBeGreaterThan(33 * 60);
    expect(worstConic, line).toBeLessThan(1e-3);
    expect(worstArc, line).toBeLessThan(1e-3);
    expect(worstStep, line).toBeLessThan(0.05);
    expect(gone, line).toBeGreaterThan(0);
    expect(stillAfter, line).toBe(0);
    // A message without segments ends a worldline; one for a vessel the picture does not hold draws nothing.
    w.world.server.gateOfAccount('bob')!.driver.push({ type: 'worldline', vesselId: 'no-such-vessel', fromTick: tick0, toTick: arcEnd, segments: message.segments });
    await w.world.run(1);
    expect(w.bob.session.near.onWorldline('no-such-vessel')).toBe(false);
    w.bob.session.dispose();
  }, 180_000);
});
