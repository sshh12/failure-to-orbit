/**
 * THE MESSAGES OF THE HOST THAT COMPLETE THE SET (hand-off 1.F; lead list item 2): `islandSlow`, the near tier
 * (`nearOrigin`, `near` in its two bands), `worldline`, `assembly`, `feed`, `commandResult`. Each in the exact
 * types of net.ts, each through the wire's own codec, and each against the state it tells of.
 */
import { describe, expect, it } from 'vitest';
import type { NearMessage, NearOriginMessage, ServerMessage } from '@/core/contracts/net';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { HandleTableIn, HandleTableOut } from '@/net/codec/handles';
import { nearAttitude, nearQuat } from '@/net/codec/quant';
import { decodeIsland } from '@/sim/island';
import { makeOrbit, propagate } from '@/sim/orbit';
import { assemblyOf, assemblyViewOf, commandResultOf, farSetNumber, islandNumber, slowValuesOf, timeResultOf, worldlineOf, type NearOptions } from '@/universe/messages';
import { controls } from '../unit/sim-island/helpers';
import { LENT, TPS, rulesWith } from './fixtures';
import { FERRY } from './hostRig';
import { overTheWire, rigWithMessages } from './replica';

const wire = <T extends ServerMessage>(m: T): T => {
  const [back] = overTheWire([m], new HandleTableOut(), new HandleTableIn());
  expect(back!.type).toBe(m.type);
  return back as T;
};

describe('the messages that complete the set, each through the wire\'s codec', () => {
  it('islandSlow: the resources and part temperatures that changed, on the wire\'s grids, round robin; a client that applies them holds the island\'s values', async () => {
    const { rg, feed } = await rigWithMessages();
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.seat('ann', 'alpha');
    expect(feed.take('ann').some((m) => m.type === 'islandEnter')).toBe(true);
    const island = rg.island('alpha')!;
    // What the client holds: the values of the island it was sent.
    const held = new Map(slowValuesOf(island).map((s) => [`${s.slot}|${s.part}|${s.index}`, s.q]));
    expect(feed.slow('ann', 8)).toBeNull();
    rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: controls({ throttle: 1 }), sasHold: null });
    let messages = 0;
    let values = 0;
    let largest = 0;
    await rg.fly(6, () => {
      // (The gateway's 2 Hz; here at every slice: at most eight values a message.)
      const m = feed.slow('ann', 8);
      if (!m) return;
      const back = wire(m);
      expect(back).toEqual(m);
      messages++;
      let n = 0;
      for (const v of back.vessels) {
        for (const r of v.resources) held.set(`${v.slot}|${r.part}|${r.index}`, Math.round(r.fraction * 65535)), n++;
        for (const t of v.temps) held.set(`${v.slot}|${t.part}|-1`, Math.round(t.kelvin * 10)), n++;
      }
      expect(n).toBeLessThanOrEqual(8);
      largest = Math.max(largest, n);
      values += n;
    });
    // The burn used propellant: the messages told of it.
    expect(messages).toBeGreaterThan(10);
    expect(values).toBeGreaterThan(messages);
    // Drained (nothing moves any more once the lever is back): the client holds every value of the island.
    rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: controls({}), sasHold: null });
    await rg.fly(1);
    for (let k = 0; k < 200; k++) {
      const m = feed.slow('ann', 8);
      if (!m) break;
      for (const v of wire(m).vessels) {
        for (const r of v.resources) held.set(`${v.slot}|${r.part}|${r.index}`, Math.round(r.fraction * 65535));
        for (const t of v.temps) held.set(`${v.slot}|${t.part}|-1`, Math.round(t.kelvin * 10));
      }
    }
    const now = slowValuesOf(rg.island('alpha')!);
    expect(now.length).toBeGreaterThan(4);
    let differ = 0;
    for (const s of now) if (held.get(`${s.slot}|${s.part}|${s.index}`) !== s.q) differ++;
    // (Temperatures still drift by a grid step between the last message and now; a resource does not.)
    expect(now.filter((s) => s.index >= 0).every((s) => held.get(`${s.slot}|${s.part}|${s.index}`) === s.q)).toBe(true);
    expect(differ).toBeLessThanOrEqual(now.filter((s) => s.index < 0).length);
    console.info(`islandSlow: ${messages} messages, ${values} values (at most ${largest} a message) over a 6 s burn of ${now.length} slow values`);
  }, 300_000);

  it('the near tier: the vessels of the other islands of the clock and the objects outside every island, each against a reference orbit the session holds, the near band to the millimetre and the far band to the metre', async () => {
    const { rg, feed } = await rigWithMessages();
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.ship('beta', 'bob', { x: 0, y: 5000, z: 0 }, v3.zero(), FERRY);
    rg.ship('gamma', 'cat', { x: 0, y: 40_000, z: 0 }, v3.zero(), FERRY);
    rg.ship('junk', null, { x: 300, y: 8000, z: 0 });
    rg.ship('distant', null, { x: 0, y: 500_000, z: 0 });
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    rg.seat('cat', 'gamma');
    await rg.fly(1);
    rg.host.input('bob', { kind: 'controls', vesselId: 'beta', controls: controls({ throttle: 1 }), sasHold: null });
    const options: NearOptions = { reach: 100_000, nearBand: 20_000, warmTau: 60, attitude: nearAttitude };
    const origins = new Map<number, NearOriginMessage>();
    const mu = rg.mu;
    const truth = (id: string): { r: { x: number; y: number; z: number }; q: { x: number; y: number; z: number; w: number } } => {
      const at = rg.host.vesselOf(id)!;
      const h = at.islandId !== null ? rg.host.islands.get(at.islandId)! : null;
      const far = rg.host.farObject(id);
      // (Where each IS at the tick of the session's clock: an island that rests stands at the tick of its last
      // landing, and an object outside every island is on its conic wherever it was last brought to.)
      const tick = Math.max(rg.island('alpha')!.tick, rg.u.liveTick());
      const r = h ? rg.host.memberStateAt(h, h.island.member(id)!, tick).r : rg.host.farStateAt(far!.far, far!.object, tick).r;
      return { r, q: at.vessel.q };
    };
    let sent = 0;
    let nearSeen = 0;
    let farSeen = 0;
    const check = (m: NearMessage | null, band: 'near' | 'far', ids: string[], tolerance: number): void => {
      expect(m, `the ${band} band`).not.toBeNull();
      const back = wire(m!);
      expect(back).toEqual(m);
      expect(back.band).toBe(band);
      expect(back.vessels.map((v) => v.vesselId).sort()).toEqual(ids);
      for (const v of back.vessels) {
        const o = origins.get(v.island)!;
        expect(o, `the reference orbit of island ${v.island}`).toBeDefined();
        const at = o.tick === back.tick ? { r: o.r, v: o.v } : propagate(makeOrbit(o.bodyId, mu, o.r, o.v, o.tick / TPS), back.tick / TPS);
        const grid = v.coarse ? 1 : 1000;
        const r = { x: at.r.x + v.px / grid, y: at.r.y + v.py / grid, z: at.r.z + v.pz / grid };
        const t = truth(v.vesselId);
        expect(v3.dist(r, t.r), `${v.vesselId} in the ${band} band`).toBeLessThan(tolerance);
        const q = nearQuat(v.attLargest, v.qa, v.qb, v.qc, quat.identity());
        expect(Math.abs(q.x * t.q.x + q.y * t.q.y + q.z * t.q.z + q.w * t.q.w)).toBeGreaterThan(1 - 1e-6);
        expect(v.coarse).toBe(band === 'far');
        if (band === 'near') nearSeen++;
        else farSeen++;
      }
    };
    await rg.fly(4, () => {
      const tier = feed.near('ann', options);
      for (const o of tier.origins) origins.set(o.island, wire(o));
      sent += tier.origins.length;
      // Bob's ship (another island) and the debris (outside every island) within 20 km: the near band. Cat's at 40 km: the far band.
      check(tier.near, 'near', ['beta', 'junk'], 0.002);
      check(tier.far, 'far', ['gamma'], 1);
      // Never the session's own island, never what is beyond its reach.
      const all = [...(tier.near?.vessels ?? []), ...(tier.far?.vessels ?? [])];
      expect(all.some((v) => v.vesselId === 'alpha' || v.vesselId === 'distant')).toBe(false);
      const beta = tier.near!.vessels.find((v) => v.vesselId === 'beta')!;
      expect(beta.island).toBe(islandNumber(rg.host.islandOfMember('beta')!.id));
      expect(beta.burning).toBe(true);
      expect(beta.thrust).not.toBeNull();
      expect(beta.throttle).toBe(255);
      expect(tier.near!.vessels.find((v) => v.vesselId === 'junk')!.island).toBe(farSetNumber('live'));
    });
    // A reference orbit is sent when it is first used, not at every message: three islands, three orbits (a
    // burning ship that leaves its orbit by more than the reach would get a new one).
    expect(sent).toBe(3);
    expect(nearSeen).toBe(80);
    expect(farSeen).toBe(40);
  }, 300_000);

  it('the near tier\'s numbers are the rules\' (request universe-directory-21): asked with the attitude grid alone, a ship inside `limits.nearBand` is in the near band, one inside `limits.nearReach` in the far band, one beyond it in neither unless a pilot flies it; a number stated for a session is that session\'s', async () => {
    const { rg, feed } = await rigWithMessages(rulesWith({ limits: { nearReach: 30_000, nearBand: 3000, relevantDistance: 12_000 } }));
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.ship('beta', 'bob', { x: 0, y: 2000, z: 0 }, v3.zero(), FERRY);
    rg.ship('gamma', 'cat', { x: 0, y: 10_000, z: 0 }, v3.zero(), FERRY);
    rg.ship('delta', 'dan', { x: 0, y: 50_000, z: 0 }, v3.zero(), FERRY);
    for (const [account, vessel] of [['ann', 'alpha'], ['bob', 'beta'], ['cat', 'gamma']] as const) rg.seat(account, vessel);
    await rg.fly(1);
    const ids = (m: { vessels: { vesselId: string }[] } | null): string[] => (m ? m.vessels.map((v) => v.vesselId).sort() : []);
    const byRules = feed.near('ann', { attitude: nearAttitude });
    expect(ids(byRules.near)).toEqual(['beta']);
    expect(ids(byRules.far)).toEqual(['gamma']);
    // A session's own numbers: a reach of 100 km takes the fourth ship in, a near band of 20 km the third.
    const stated = feed.near('ann', { reach: 100_000, nearBand: 20_000, attitude: nearAttitude });
    expect(ids(stated.near)).toEqual(['beta', 'gamma']);
    expect(ids(stated.far)).toEqual(['delta']);
    // The relevant set with no distance stated is within `limits.relevantDistance`: the first three ships.
    const relevant = feed.relevant('ann')!;
    expect(relevant.type).toBe('relevantFull');
    expect((relevant as { entries: { vesselId: string }[] }).entries.map((e) => e.vesselId).sort()).toEqual(['alpha', 'beta', 'gamma']);
    // A pilot in the fourth ship: it is followed wherever it is about the body, and so is a target.
    rg.seat('dan', 'delta');
    await rg.fly(1);
    expect(ids(feed.near('ann', { attitude: nearAttitude }).far)).toEqual(['delta', 'gamma']);
    expect((feed.relevant('ann', null, true) as { entries: { vesselId: string }[] }).entries.map((e) => e.vesselId).sort()).toEqual(['alpha', 'beta', 'delta', 'gamma']);
    rg.host.dispose();
  }, 120_000);

  // REQUEST universe-directory-19 (netcode-client: a burn watched from 5 km). Once another pilot's engine is off
  // her island is quiescent and RESTS: it is not stepped, its tick stands, and its member is still integrated,
  // with no conic. The near tier stated that member where it WAS under ticks that went on, and a watcher drew
  // the craft sliding back along its orbit at orbital speed.
  it('the near tier of a craft whose engine has stopped: its island rests behind the samples\' ticks, and every sample states the craft where it IS at the sample\'s tick: it moves on at its orbital speed, its engine is told off, and the island, brought to the tick of the last sample, stands where that sample said', async () => {
    const { rg, feed } = await rigWithMessages();
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.ship('beta', 'bob', { x: 0, y: 5000, z: 0 }, v3.zero(), FERRY);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    await rg.fly(1);
    rg.host.input('bob', { kind: 'command', vesselId: 'beta', command: { kind: 'sas', on: false } });
    rg.host.input('bob', { kind: 'controls', vesselId: 'beta', controls: controls({ throttle: 1, pitch: 0.3 }), sasHold: null });
    await rg.fly(3);
    const hb = rg.host.islandOfMember('beta')!;
    expect(hb.id).not.toBe(rg.host.islandOfMember('alpha')!.id);
    const options: NearOptions = { reach: 100_000, nearBand: 20_000, warmTau: 60, attitude: nearAttitude };
    const origins = new Map<number, NearOriginMessage>();
    const mu = rg.mu;
    /** The sample of beta in ann's near tier now, as a client reads it: the reference orbit at the sample's tick and the offset on the millimetre grid. */
    const sample = (): { tick: number; r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number }; b: NearMessage['vessels'][number] } => {
      const tier = feed.near('ann', options);
      for (const o of tier.origins) origins.set(o.island, wire(o));
      const m = wire(tier.near!);
      const b = m.vessels.find((v) => v.vesselId === 'beta')!;
      const o = origins.get(b.island)!;
      const at = o.tick === m.tick ? { r: o.r, v: o.v } : propagate(makeOrbit(o.bodyId, mu, o.r, o.v, o.tick / TPS), m.tick / TPS);
      return { tick: m.tick, b, r: { x: at.r.x + b.px / 1000, y: at.r.y + b.py / 1000, z: at.r.z + b.pz / 1000 }, v: { x: at.v.x + b.vx / 1000, y: at.v.y + b.vy / 1000, z: at.v.z + b.vz / 1000 } };
    };
    /** WHERE THE CRAFT IS AT `tick`: its island's state there, or a copy of the island brought to the tick as the island itself would be (stepped while something in it must be integrated, on rails otherwise). */
    const truthAt = (tick: number): { r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number }; q: { x: number; y: number; z: number; w: number } } => {
      if (hb.island.tick === tick) return { ...hb.island.stateOf('beta')!, q: hb.island.member('beta')!.vessel.q };
      const copy = decodeIsland(rg.host.islandDeps, hb.island.encode());
      for (let k = 0; k < 4096 && copy.tick < tick; k++) {
        if (copy.mustIntegrate()) copy.step();
        else copy.advanceTo(tick);
      }
      expect(copy.tick).toBe(tick);
      return { ...copy.stateOf('beta')!, q: copy.member('beta')!.vessel.q };
    };
    /** How far the attitude a sample states is from an attitude, rad. */
    const turned = (b: NearMessage['vessels'][number], q: { x: number; y: number; z: number; w: number }): number => {
      const s = nearQuat(b.attLargest, b.qa, b.qb, b.qc, quat.identity());
      return 2 * Math.acos(Math.min(1, Math.abs(s.x * q.x + s.y * q.y + s.z * q.z + s.w * q.w)));
    };
    // UNDER THRUST, THROUGH THE LEVER'S RETURN AND WHILE THE ENGINE RUNS DOWN: every sample within the grid of where the craft is at the sample's tick.
    let worstBurning = 0;
    let burningSamples = 0;
    const compare = (): void => {
      const s = sample();
      worstBurning = Math.max(worstBurning, v3.dist(s.r, truthAt(s.tick).r));
      burningSamples++;
    };
    await rg.fly(1, compare);
    rg.host.input('bob', { kind: 'controls', vesselId: 'beta', controls: controls({}), sasHold: null });
    for (let k = 0; k < 100 && hb.island.integrationCause('beta') !== null; k++) await rg.fly(0.1, compare);
    expect(burningSamples).toBeGreaterThan(10);
    expect(worstBurning, 'a sample under thrust and while the engine runs down, against the craft at the sample\'s tick').toBeLessThan(0.01);
    // (Nothing in it must be integrated any more, and nothing steps it: its tick stands while the clock goes on.)
    expect(hb.island.integrationCause('beta')).toBeNull();
    expect(hb.island.mustIntegrate()).toBe(false);
    let last: { tick: number; r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number } } | null = null;
    let behind = 0;
    let samples = 0;
    let slowest = Infinity;
    let worstResting = 0;
    let worstTurn = 0;
    let staleTurn = 0;
    // (It turns: the pitch lever was held through the burn, and nothing stops the rate.)
    const rate = v3.len(hb.island.member('beta')!.vessel.w);
    expect(rate).toBeGreaterThan(0.02);
    await rg.fly(4, () => {
      const { tick, r, v, b } = sample();
      const m = { tick };
      // The engine is off, and told off.
      expect(b.burning).toBe(false);
      expect(b.thrust).toBeNull();
      expect(b.throttle).toBe(0);
      if (hb.island.tick < m.tick) behind++;
      const truth = truthAt(tick);
      worstResting = Math.max(worstResting, v3.dist(r, truth.r));
      worstTurn = Math.max(worstTurn, turned(b, truth.q));
      staleTurn = Math.max(staleTurn, turned(b, hb.island.member('beta')!.vessel.q));
      if (last && m.tick > last.tick) {
        // BETWEEN TWO SAMPLES IT MOVES AS ITS VELOCITY SAYS (some 7.7 km/s): a state that stands under a later tick moves by nothing.
        const speed = v3.dist(r, last.r) / ((m.tick - last.tick) / TPS);
        slowest = Math.min(slowest, speed / v3.len(v));
        expect(speed / v3.len(v), `the craft drawn between the ticks ${last.tick} and ${m.tick} (its island stands at ${hb.island.tick})`).toBeGreaterThan(0.999);
        expect(speed / v3.len(v)).toBeLessThan(1.001);
      }
      last = { tick: m.tick, r, v };
      samples++;
    });
    expect(samples).toBe(40);
    // (It is the request's case: the island was not stepped while it was watched.)
    expect(behind, 'samples at which the island of the craft stood behind the sample\'s tick').toBeGreaterThan(30);
    // THE ISLAND, BROUGHT TO THE TICK OF THE LAST SAMPLE, STANDS WHERE THE SAMPLE SAID (13.5: a near-tier craft within 1 m while coasting; here the grid's millimetre and the turn of the craft about its centre of mass).
    for (let k = 0; k < 64 && hb.island.tick < last!.tick; k++) if (rg.host.advanceTo(hb.id, last!.tick) === null) break;
    expect(hb.island.tick).toBe(last!.tick);
    const now = hb.island.stateOf('beta')!;
    const off = v3.dist(now.r, last!.r);
    console.info(`near, after the engine's end: ${samples} samples, ${behind} with the island behind the sample's tick; the slowest drawn speed ${(slowest * 100).toFixed(3)} % of the craft's; the worst sample ${(worstResting * 1000).toFixed(2)} mm from a copy of the island brought to its tick (${burningSamples} samples under thrust and while the engine ran down: ${(worstBurning * 1000).toFixed(2)} mm); the last sample ${(off * 1000).toFixed(2)} mm from the island brought to its tick`);
    expect(worstResting, 'a sample of the resting island against a copy of the island brought to the sample\'s tick').toBeLessThan(0.01);
    // ITS ATTITUDE TOO: the craft turns at its body rate while its island rests, and the samples say so (the attitude the island stands with is up to the whole rest behind).
    console.info(`near, after the engine's end: the craft turns at ${((rate * 180) / Math.PI).toFixed(2)} deg/s; the worst sample's attitude ${((worstTurn * 180) / Math.PI).toFixed(4)} deg from the copy's (the island's own, where it stands: up to ${((staleTurn * 180) / Math.PI).toFixed(2)} deg behind)`);
    expect(worstTurn).toBeLessThan(0.002);
    expect(staleTurn).toBeGreaterThan(0.05);
    expect(off).toBeLessThan(0.05);
    expect(v3.dist(now.v, last!.v)).toBeLessThan(0.05);
    // ON ITS CONIC NOW (the island's advance put it there), STILL TURNING, its island at rest again: the same holds.
    expect(hb.island.member('beta')!.orbit).not.toBeNull();
    let railsBehind = 0;
    let worstRails = 0;
    let worstRailsTurn = 0;
    await rg.fly(1.5, () => {
      const s = sample();
      const truth = truthAt(s.tick);
      if (hb.island.tick < s.tick) railsBehind++;
      worstRails = Math.max(worstRails, v3.dist(s.r, truth.r));
      worstRailsTurn = Math.max(worstRailsTurn, turned(s.b, truth.q));
    });
    console.info(`near, on its conic and turning: ${railsBehind} samples with the island behind; the worst ${(worstRails * 1000).toFixed(2)} mm and ${((worstRailsTurn * 180) / Math.PI).toFixed(4)} deg from the copy's`);
    expect(railsBehind).toBeGreaterThan(5);
    expect(worstRails).toBeLessThan(0.01);
    expect(worstRailsTurn).toBeLessThan(0.002);
  }, 300_000);

  it('the feed tells what becomes of a ship whoever is there to see it, and nothing of what it left behind', async () => {
    const { rg, feed } = await rigWithMessages();
    const news = (): string[] => feed.stream.takeNews().map((l) => l.text);
    for (const [id, owner] of [['alpha', 'ann'], ['beta', 'bob'], ['gamma', null]] as const) rg.ship(id, owner, { x: 0, y: id.length * 1000 + (id === 'beta' ? 90_000 : 0), z: 0 }, v3.zero(), FERRY);
    const names = Object.fromEntries(['alpha', 'beta'].map((id) => [id, rg.u.vessel(id)!.crafts[0]!.name]));
    const h = rg.u.connect('ann', 'ANN') && rg.u.attach('ann', 'alpha');
    expect(h).toMatchObject({ ok: true });
    news();
    // Pieces of a ship carry its name: no line says the ship came down, crashed or is gone when a piece did.
    for (const c of rg.u.vessel('gamma')!.crafts) {
      c.command = false;
      c.name = names['alpha']!;
    }
    const source = { islandId: 'i', clockId: 'live', bodyId: rg.earth, tick: rg.u.liveTick() };
    const ut = source.tick / TPS;
    feed.stream.events(source, [
      { type: 'touchdown', ut, vesselId: 'gamma', speed: 240, surface: 'land', partId: 'leg' },
      { type: 'vesselRemoved', ut, vesselId: 'gamma', reason: 'burnedUp' },
    ]);
    rg.u.remove('gamma', 'burnedUp', true);
    rg.host.settle();
    expect(news()).toEqual([]);
    // Nobody is aboard bob's ship and bob is not here: the public reads its end all the same, and so does ann, far off.
    rg.u.remove('beta', 'burnedUp', true);
    rg.host.settle();
    expect(news()).toEqual([`${rg.u.callsignOf('bob')}'s ${names['beta']} burned up in the atmosphere`]);
    expect(feed.feedOf('ann')!.events.map((e) => e.text)).toEqual([`${rg.u.callsignOf('bob')}'s ${names['beta']} burned up in the atmosphere`]);
    // ann's own, with her aboard: she reads it too, and a crash is not told as a landing before it.
    feed.stream.events(source, [
      { type: 'touchdown', ut, vesselId: 'alpha', speed: 78, surface: 'land', partId: 'leg' },
      { type: 'vesselRemoved', ut, vesselId: 'alpha', reason: 'impact' },
    ]);
    rg.u.remove('alpha', 'impact', true);
    rg.host.settle();
    expect(news()).toEqual([`ANN's ${names['alpha']} was destroyed on impact`]);
    expect(feed.feedOf('ann')!.events.map((e) => e.text)).toEqual([`ANN's ${names['alpha']} was destroyed on impact`]);
  });

  it('worldline, assembly, feed, commandResult: from the store\'s rows, the directory\'s row, the island\'s events and the host\'s answers', async () => {
    const { rg, feed } = await rigWithMessages(LENT);
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.ship('beta', 'bob', { x: 0, y: 60, z: 0 }, v3.zero(), FERRY);
    rg.seat('ann', 'alpha');
    feed.take('ann');

    // COMMAND RESULT: applied at its tick; refused with the island's reason; a time request with its alternative.
    const h = rg.host.islandOfMember('alpha')!;
    const ok = wire(commandResultOf(7, rg.host.input('ann', { kind: 'command', vesselId: 'alpha', command: { kind: 'rcs', on: true } })));
    expect(ok).toEqual({ type: 'commandResult', cmdId: 7, ok: true, appliedTick: h.island.tick, reason: null, alternative: null });
    expect(commandResultOf(8, rg.host.input('ann', { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } })).ok).toBe(true);
    const none = wire(commandResultOf(8, rg.host.input('ann', { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } })));
    expect(none).toEqual({ type: 'commandResult', cmdId: 8, ok: false, appliedTick: null, reason: 'Staging locked out', alternative: null });
    const stranger = wire(commandResultOf(9, rg.host.input('zed', { kind: 'command', vesselId: 'nothing', command: { kind: 'stage' } })));
    expect(stranger.ok).toBe(false);
    expect(stranger.reason).toBe('Not aboard a vessel in flight');
    const back = wire(timeResultOf(rg.u, 'ann', 10, rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'jumpToTick', tick: rg.u.liveTick() - 1000 })));
    expect(back.ok).toBe(false);
    expect(back.reason).not.toBeNull();
    const refusal = rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'jumpToTick', tick: rg.u.liveTick() + 600 * TPS });
    const refused = wire(timeResultOf(rg.u, 'ann', 11, refusal));
    expect(refused.ok).toBe(refusal.ok);
    if (!refusal.ok && refusal.alternativeTick !== undefined) expect(refused.alternative).toEqual({ kind: 'jump', toTick: refusal.alternativeTick, toClockId: null, vesselId: 'alpha', inPhase: false, label: 'Jump to the latest clean tick' });

    // FEED: the island's events as lines of the ticker, to the pilots aboard, with the provisional flag of their event.
    expect(feed.feedOf('ann')).toBeNull();
    for (const tap of rg.host.taps) tap.events?.({ islandId: h.id, clockId: 'live', bodyId: rg.earth, tick: h.island.tick }, [
      { type: 'touchdown', ut: h.island.tick / TPS, vesselId: 'alpha', speed: 1.25, surface: 'land', partId: 'leg' },
      { type: 'undocked', ut: h.island.tick / TPS, vesselId: 'alpha', partId: 'port', otherPartId: 'port', newVesselIds: ['beta'] },
      { type: 'engineIgnition', ut: h.island.tick / TPS, vesselId: 'alpha', partId: 'engine' },
    ]);
    const lines = wire(feed.feedOf('ann')!);
    expect(lines.events.map((e) => e.kind)).toEqual(['landing', 'undocked']);
    expect(lines.events[0]!.vesselIds).toEqual(['alpha']);
    expect(lines.events[0]!.callsigns).toEqual(['ANN']);
    expect(lines.events[0]!.tick).toBe(h.island.tick);
    expect(lines.events[0]!.text).toContain('touched down at 1.3 m/s');
    expect(lines.events[1]!.text).toMatch(/undock/i);
    expect(new Set(lines.events.map((e) => e.id)).size).toBe(2);
    expect(feed.feedOf('ann')).toBeNull();

    // WORLDLINE: the committed segments of a vessel from the rows the directory wrote ahead (the store's).
    await rg.fly(2);
    rg.u.leave('ann');
    rg.host.settle();
    await rg.fly(1);
    const rows = rg.storage.writes('worldline').map((w) => w.row);
    expect(rows.some((r) => r.vesselId === 'alpha' && r.kind === 'conic')).toBe(true);
    const line = worldlineOf(rg.u, rows, 'alpha', 0, rg.u.liveTick());
    const sentLine = wire(line);
    expect(sentLine.vesselId).toBe('alpha');
    expect(sentLine.segments.length).toBeGreaterThan(0);
    const last = sentLine.segments[sentLine.segments.length - 1]!;
    expect(last.kind).toBe('conic');
    if (last.kind === 'conic') {
      // The last committed conic runs to the tick asked for, and is the orbit the row stands on.
      expect(last.toTick).toBe(rg.u.liveTick());
      const rec = rg.u.vessel('alpha')!;
      const now = propagate(makeOrbit(rg.earth, rg.mu, { x: rec.x, y: rec.y, z: rec.z }, { x: rec.vx, y: rec.vy, z: rec.vz }, rec.headTick / TPS), rg.u.liveTick() / TPS);
      expect(Math.abs(last.conic.p / (1 - last.conic.e * last.conic.e) - makeOrbit(rg.earth, rg.mu, now.r, now.v, rg.u.liveTick() / TPS).conic.a)).toBeLessThan(1);
    }
    for (let i = 1; i < sentLine.segments.length; i++) {
      const a = sentLine.segments[i - 1]!;
      const b = sentLine.segments[i]!;
      if (a.kind !== 'arc' && b.kind !== 'arc') expect(b.fromTick).toBeGreaterThanOrEqual(a.toTick);
    }
    // Nothing of another vessel, nothing outside the ticks asked for.
    expect(worldlineOf(rg.u, rows, 'alpha', rg.u.liveTick() + 10, rg.u.liveTick() + 20).segments.length).toBeLessThanOrEqual(1);
    expect(worldlineOf(rg.u, rows, 'nobody', 0, rg.u.liveTick()).segments).toEqual([]);

    // ASSEMBLY: null aboard a single craft; of two docked craft the view by seniority, with the anchor and the helm.
    rg.seat('bob', 'beta');
    expect(wire(assemblyOf(rg.host, 'bob'))).toEqual({ type: 'assembly', view: null });
    rg.u.leave('bob');
    rg.host.settle();
    // (Docking itself is contact-docking's: here the row of a vessel gains a second craft, as a dock leaves it.)
    const rig2 = await rigWithMessages();
    const u = rig2.rg.u;
    rig2.rg.ship('one', 'ann', v3.zero(), v3.zero(), FERRY);
    u.account('bob');
    u.connect('bob', 'BOB');
    rig2.rg.seat('ann', 'one');
    const assembly = u.vessel('one')!;
    assembly.crafts.push({ ...assembly.crafts[0]!, craftId: 'two', ownerId: 'bob', name: 'Two', joinedTick: assembly.crafts[0]!.joinedTick + 100 });
    const view = assemblyViewOf(rig2.rg.host, assembly.id)!;
    expect(wire({ type: 'assembly', view })).toEqual({ type: 'assembly', view });
    expect(view.crafts.map((c) => c.craftId)).toEqual(['one', 'two']);
    expect(view.crafts.map((c) => c.seniority)).toEqual([0, 1]);
    expect(view.crafts.map((c) => c.ownerCallsign)).toEqual(['ANN', 'BOB']);
    expect(view.crafts[0]!.policy).toEqual(u.rules.docking.defaultLendPolicy);
    expect(view.anchorCraftId).toBe('one');
    expect(view.helm.accountId).toBe('ann');
    expect(view.helm.callsign).toBe('ANN');
  }, 300_000);
});
