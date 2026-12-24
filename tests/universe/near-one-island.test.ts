/**
 * TWO PILOTED CRAFT THAT ARE NEAR EACH OTHER ON ONE CLOCK ARE ONE ISLAND (U3; builder F11).
 * Contact, capture and docking happen inside one island: the pair pass of contact-docking stands on this.
 *
 * WHAT BUILDER F10 SAW ("two attended ships 60 m apart, seated one after the other, were not one island after
 * 30 s") WAS THE RIG, NOT THE DIRECTORY: `hostRig.ship` puts a craft at ONE POINT of the low orbit whatever the
 * tick, so a second craft entered one second after the first stands where the first WAS a second before: one
 * second of orbital motion behind it (7,672.6 m less the 60 m of the offset), outside the join distance (1,000 m
 * + 2 s x closing speed). Two islands is what the rule says of that pair, and the first test states it.
 *
 * Craft that ARE 60 m apart (`hostRig.parked`, or placed beside each other) on one clock are one island
 *   - AT ONCE when the second pilot takes the seat of a craft the first pilot's island holds a copy of (U8b (i)),
 *   - WITHIN ONE CONTROL TICK when the second craft has an island of its own (the merge by predicted approach).
 *
 * ONE FAULT WAS FOUND ON THE WAY AND IS MENDED (`UniverseHost.memberStateAt`): an
 * island whose engine has stopped RESTS, its member still in the integrated mode with no conic, and the merge
 * rule measured such a member WHERE IT STOOD AT ITS ISLAND'S TICK. Two craft that had each burned and stopped
 * rested at two ticks, each measured the other seconds of orbital motion away, and came inside the join distance
 * unseen until one of them next looked: at 300 m/s of closing they were still two islands at a gap of 570 m,
 * where the join distance is 1,600 m and the armed margin 800 m.
 *
 * AND WHEN THE CLOCKS ARE APART (U3: nothing touches across clocks) the last test says what each pilot is told
 * and by which offer the two come together.
 */
import { describe, expect, it } from 'vitest';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { decodeIsland } from '@/sim/island';
import { structureOf } from '@/sim/vessel';
import type { ClockRec } from '@/universe/records';
import { viewOf } from '@/universe/solid';
import { controls, orbiter } from '../unit/sim-island/helpers';
import { TPS } from './fixtures';
import { FERRY, type HostRig } from './hostRig';
import { rigWithMessages } from './replica';

/** The gap between the bounding spheres of the two piloted craft where each IS at the live clock's tick, m. */
function gap(rg: HostRig, a = 'alpha', b = 'beta'): number {
  const tick = rg.u.liveTick();
  const ha = rg.host.islandOfMember(a)!;
  const hb = rg.host.islandOfMember(b)!;
  const ma = ha.island.member(a)!;
  const mb = hb.island.member(b)!;
  return v3.len(v3.sub(rg.host.memberShownAt(ha, ma, tick).r, rg.host.memberShownAt(hb, mb, tick).r)) - structureOf(ma.vessel).boundingRadius - structureOf(mb.vessel).boundingRadius;
}

const oneIsland = (rg: HostRig): boolean => {
  const a = rg.host.islandOfMember('alpha');
  const b = rg.host.islandOfMember('beta');
  return a !== null && b !== null && a.id === b.id;
};

/** Control ticks of up-time (30 a second) until the two craft are in one island; null when they are not after `seconds`. */
async function controlTicksToOneIsland(rg: HostRig, seconds: number, each?: () => void): Promise<number | null> {
  const slices = Math.round(seconds * 30);
  for (let k = 0; k <= slices; k++) {
    if (oneIsland(rg)) return k;
    each?.();
    // (The longer one first: 33 ms are less than a control tick.)
    rg.time.advance(k % 3 === 0 ? 34 : 33);
    await rg.host.runAwaited({ upMs: rg.time.upMs() });
  }
  return null;
}

/** A short burn of a pilot's craft: its island is stepped, then quiescent again with its member in the integrated mode (no conic). */
async function pulse(rg: HostRig, accountId: string, vesselId: string): Promise<void> {
  expect(rg.host.input(accountId, { kind: 'controls', vesselId, controls: controls({ throttle: 0.05 }), sasHold: null }).receipt?.accepted).toBe(true);
  await rg.fly(0.2);
  expect(rg.host.input(accountId, { kind: 'controls', vesselId, controls: controls({ throttle: 0 }), sasHold: null }).receipt?.accepted).toBe(true);
}

describe('two piloted craft near each other on one clock are one island (6.1, 7.3)', () => {
  it('what builder F10 saw was the rig: a craft entered by `ship` one second after another stands one second of orbital motion from it, outside the join distance, and the two are two islands by the rule', async () => {
    const { rg } = await rigWithMessages();
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.seat('ann', 'alpha');
    await rg.fly(1);
    rg.ship('beta', 'bob', { x: 0, y: 60, z: 0 }, v3.zero(), FERRY);
    rg.seat('bob', 'beta');
    // Both are on the live clock: no clock is apart, no seat is private.
    expect(rg.u.pilots.get('ann')!.clockId).toBe(rg.u.live.id);
    expect(rg.u.pilots.get('bob')!.clockId).toBe(rg.u.live.id);
    const c = rg.u.rules.claim;
    const speed = Math.sqrt(rg.mu / rg.leo);
    const radii = 2 * structureOf(rg.host.islandOfMember('alpha')!.island.member('alpha')!.vessel).boundingRadius;
    // One second of the orbit less the 60 m: 7,612.6 m between the craft, at rest to each other.
    expect(gap(rg) + radii).toBeGreaterThan(speed * 1 - 60 - 5);
    expect(gap(rg) + radii).toBeLessThan(speed * 1 - 60 + 5);
    expect(gap(rg)).toBeGreaterThan(c.joinDistanceBase * 7);
    for (let k = 0; k < 60; k++) await rg.fly(0.5);
    expect(oneIsland(rg)).toBe(false);
    expect(gap(rg)).toBeGreaterThan(c.joinDistanceBase * 7);
    rg.host.dispose();
  }, 120_000);

  it('60 m apart, the second craft arriving after the first pilot was seated: one island within one control tick of the second seat', async () => {
    const { rg } = await rigWithMessages();
    rg.parked('alpha', 'ann', 0, undefined, FERRY);
    rg.seat('ann', 'alpha');
    await rg.fly(1);
    rg.parked('beta', 'bob', 60, undefined, FERRY);
    rg.seat('bob', 'beta');
    expect(rg.u.pilots.get('bob')!.clockId).toBe(rg.u.pilots.get('ann')!.clockId);
    expect(gap(rg)).toBeLessThan(60);
    expect(await controlTicksToOneIsland(rg, 2)).toBeLessThanOrEqual(1);
    // Both at their helms, in the island's step loop.
    const h = rg.host.islandOfMember('alpha')!;
    expect(h.island.member('alpha')!.pilot).toBe('ann');
    expect(h.island.member('beta')!.pilot).toBe('bob');
    rg.host.dispose();
  }, 120_000);

  it('60 m apart, both parked before either seat, the seats taken a second apart: the second pilot is seated IN the first pilot\'s island (it holds a copy of the parked craft), at once', async () => {
    const { rg } = await rigWithMessages();
    rg.parked('alpha', 'ann', 0, undefined, FERRY);
    rg.parked('beta', 'bob', 60, undefined, FERRY);
    rg.seat('ann', 'alpha');
    await rg.fly(1);
    expect(rg.host.islandOfMember('beta')?.id).toBe(rg.host.islandOfMember('alpha')!.id);
    expect(rg.u.vessels.get('beta')!.status).toBe('passive');
    rg.seat('bob', 'beta');
    expect(oneIsland(rg)).toBe(true);
    expect(rg.u.vessels.get('beta')!.status).toBe('attended');
    expect(rg.host.islandOfMember('beta')!.island.member('beta')!.pilot).toBe('bob');
    rg.host.dispose();
  }, 120_000);

  it('60 m apart, the first pilot at rest after a burn (her island rests, its member has no conic): one island within one control tick of the second seat', async () => {
    const { rg } = await rigWithMessages();
    rg.parked('alpha', 'ann', 0, undefined, FERRY);
    rg.seat('ann', 'alpha');
    await rg.fly(0.5);
    await pulse(rg, 'ann', 'alpha');
    await rg.fly(6);
    const h = rg.host.islandOfMember('alpha')!;
    const m = h.island.member('alpha')!;
    // (She rests: seconds behind her clock, quiescent, in the integrated mode.)
    expect(rg.u.liveTick() - h.island.tick).toBeGreaterThan(4 * TPS);
    expect(m.orbit).toBeNull();
    expect(h.island.mustIntegrate()).toBe(false);
    // Bob's craft is put 60 m ahead of where she IS at the live clock's tick, at rest to her.
    const s = rg.host.memberShownAt(h, m, rg.u.liveTick());
    const vessel = orbiter(rg.defs, 'beta', FERRY, rg.mu, rg.leo);
    for (const c of vessel.crafts) c.ownerId = 'bob';
    rg.u.account('bob');
    vessel.r = v3.addScaled(s.r, v3.normalize(s.v), 60);
    vessel.v = v3.clone(s.v);
    rg.host.enter(vessel, rg.earth, rg.u.liveTick());
    rg.seat('bob', 'beta');
    expect(gap(rg)).toBeLessThan(60);
    expect(await controlTicksToOneIsland(rg, 2)).toBeLessThanOrEqual(1);
    rg.host.dispose();
  }, 120_000);

  it('two pilots who have each burned and stopped, at rest in two islands that stand at two ticks, closing at 300 m/s: each is measured where it IS at the tick asked for (the conic through its state at its island\'s tick, the one its island lands on: within a millimetre of a copy of the island brought there), and the two are one island before either is inside the join distance, never two islands inside the armed margin', async () => {
    const { rg } = await rigWithMessages();
    const closing = 300;
    rg.parked('alpha', 'ann', 0, undefined, FERRY);
    rg.parked('beta', 'bob', 3600, undefined, FERRY, -closing);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    await pulse(rg, 'ann', 'alpha');
    await rg.fly(3);
    await pulse(rg, 'bob', 'beta');
    await rg.fly(1);
    const ha = rg.host.islandOfMember('alpha')!;
    const hb = rg.host.islandOfMember('beta')!;
    expect(ha.id).not.toBe(hb.id);
    // BOTH REST, AT TWO TICKS, EACH WITH ITS MEMBER IN THE INTEGRATED MODE: no conic says where either is now.
    const now = rg.u.liveTick();
    for (const [h, id] of [[ha, 'alpha'], [hb, 'beta']] as const) {
      expect(h.island.mustIntegrate()).toBe(false);
      expect(h.island.member(id)!.orbit).toBeNull();
      expect(now - h.island.tick).toBeGreaterThan(0);
    }
    expect(Math.abs(ha.island.tick - hb.island.tick)).toBeGreaterThan(2 * TPS);
    // WHERE EACH IS AT THE CLOCK'S TICK: a copy of its island brought there says, and `memberStateAt` says the same.
    for (const [h, id] of [[ha, 'alpha'], [hb, 'beta']] as const) {
      const copy = decodeIsland(rg.host.islandDeps, h.island.encode());
      copy.advanceTo(now);
      expect(copy.tick).toBe(now);
      const there = copy.stateOf(id)!;
      const said = rg.host.memberStateAt(h, h.island.member(id)!, now);
      expect(said.exact, `${id}: its state at the clock's tick is known`).toBe(true);
      expect(v3.len(v3.sub(said.r, there.r)), `${id}: where it is at the clock's tick, against a copy of its island brought there, m`).toBeLessThan(1e-3);
      // (The origin's velocity, to a centimetre a second: the island stops a slow residual turn when it goes on rails, and the origin turns about the centre of mass with it.)
      expect(v3.len(v3.sub(said.v, there.v))).toBeLessThan(1e-2);
    }
    // THE APPROACH, a control tick of up-time at a time: the gap while they are two islands.
    const c = rg.u.rules.claim;
    const join = c.joinDistanceBase + c.joinClosingTime * closing;
    const armed = c.armedMarginBase + c.armedClosingTime * closing;
    let least = Infinity;
    const merged = await controlTicksToOneIsland(rg, 30, () => void (least = Math.min(least, gap(rg))));
    expect(merged, 'the two are one island').not.toBeNull();
    expect(least, `the least gap while two islands (the join distance is ${join} m, the armed margin ${armed} m)`).toBeGreaterThan(armed);
    // (One island by the first control tick inside the join distance: a control tick of the closing speed, 10 m, and the slice it was seen in.)
    expect(least).toBeGreaterThan(join - 3 * closing / 30);
    rg.host.dispose();
  }, 120_000);


  // THE REGRESSION OF THIS RULE'S FIRST FORM (commit 1aaffaec; found by netcode-client's observed flight, bisected by
  // its builder): the member was given the conic of its centre of mass and its ORIGIN LEFT UN-TURNED, and the state
  // was called exact. A craft that turns while its island rests carries its origin round its centre of mass; the
  // near tier stated it right (`memberShownAt`), and whoever took `memberStateAt` for the craft's place (the
  // client's harness takes it for the server's truth) read the watcher's picture 2.5 m off.
  it('a craft that TURNS while its island rests after its burn, watched from 5 km: what `memberStateAt` calls exact is the craft\'s ORIGIN where a copy of its island brought to the tick has it, within a millimetre (the origin left un-turned is more than half a metre away), and it is the state the near tier shows the watcher (`memberShownAt`) to the bit', async () => {
    const { rg } = await rigWithMessages();
    rg.parked('alpha', 'ann', 0, undefined, FERRY);
    rg.parked('beta', 'bob', 5000, undefined, FERRY);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    await rg.fly(1);
    expect(rg.host.input('bob', { kind: 'command', vesselId: 'beta', command: { kind: 'sas', on: false } }).receipt?.accepted).toBe(true);
    expect(rg.host.input('bob', { kind: 'controls', vesselId: 'beta', controls: controls({ throttle: 1, pitch: 0.3 }), sasHold: null }).receipt?.accepted).toBe(true);
    await rg.fly(3);
    expect(rg.host.input('bob', { kind: 'controls', vesselId: 'beta', controls: controls({}), sasHold: null }).receipt?.accepted).toBe(true);
    const hb = rg.host.islandOfMember('beta')!;
    expect(hb.id).not.toBe(rg.host.islandOfMember('alpha')!.id);
    for (let k = 0; k < 100 && hb.island.integrationCause('beta') !== null; k++) await rg.fly(0.1);
    expect(hb.island.integrationCause('beta')).toBeNull();
    const m = hb.island.member('beta')!;
    const stood = hb.island.tick;
    let compared = 0;
    let worst = 0;
    let unturned = 0;
    let turnRate = 0;
    // FIVE SECONDS OF REST: the island's tick stands, its member has no conic, the craft turns.
    await rg.fly(5, () => {
      if (hb.island.tick !== stood || m.orbit !== null) return;
      const tick = rg.u.liveTick();
      if (tick === stood) return;
      const copy = decodeIsland(rg.host.islandDeps, hb.island.encode());
      copy.advanceTo(tick);
      expect(copy.tick).toBe(tick);
      const there = copy.stateOf('beta')!;
      const said = rg.host.memberStateAt(hb, m, tick);
      expect(said.exact, 'its state at the tick is known').toBe(true);
      worst = Math.max(worst, v3.len(v3.sub(said.r, there.r)));
      // (The first form: the conic of the centre of mass, the origin by the attitude of the island's tick.)
      const com = m.vessel.mp.com;
      const comThere = v3.add(there.r, quat.rotate(copy.member('beta')!.vessel.q, com));
      unturned = Math.max(unturned, v3.len(v3.sub(v3.sub(comThere, quat.rotate(m.vessel.q, com)), there.r)));
      turnRate = v3.len(m.vessel.w);
      const shown = rg.host.memberShownAt(hb, m, tick);
      expect(said.r).toEqual(shown.r);
      expect(said.v).toEqual(shown.v);
      compared++;
    });
    expect(compared).toBeGreaterThan(20);
    expect((turnRate * 180) / Math.PI, 'the craft turns, deg/s').toBeGreaterThan(2);
    expect(unturned, 'how far the un-turned origin is from the craft\'s origin over the rest, m: the test can see the fault').toBeGreaterThan(0.5);
    expect(worst, 'what memberStateAt calls exact, against a copy of the island brought to the tick, m').toBeLessThan(1e-3);
    rg.host.dispose();
  }, 120_000);
});

/**
 * Two pilots `apart` metres from each other along one orbit at every tick, Bob thirty seconds AHEAD in time on a
 * private clock of his own (he jumped; U11 lets him leave alone), Ann on the live clock; with what each is told
 * of the other (5.4) asserted on the way.
 */
async function clocksApart(apart: number): Promise<{ rg: HostRig; annClock: ClockRec; bobClock: ClockRec }> {
  const { rg } = await rigWithMessages();
  rg.parked('alpha', 'ann', 0, undefined, FERRY);
  rg.parked('beta', 'bob', apart, undefined, FERRY);
  rg.seat('ann', 'alpha');
  rg.seat('bob', 'beta');
  await rg.fly(0.5);
  expect(oneIsland(rg)).toBe(true);
  expect(rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'jumpToTick', tick: rg.u.liveTick() + 30 * TPS })).toMatchObject({ ok: true });
  rg.host.settle();
  await rg.fly(0.5);
  const annClock = rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!;
  const bobClock = rg.u.clocks.get(rg.u.pilots.get('bob')!.clockId!)!;
  expect(annClock.kind).toBe('live');
  expect(bobClock.kind).toBe('private');
  expect(rg.u.tickOf(bobClock) - rg.u.tickOf(annClock)).toBe(30 * TPS);
  // NOT ONE ISLAND (U3: nothing touches across clocks), and time alone does not make them one.
  expect(oneIsland(rg)).toBe(false);
  await rg.fly(5);
  expect(oneIsland(rg)).toBe(false);
  // WHAT EACH IS TOLD (5.4), with the action that makes the other reachable.
  const annSees = viewOf(rg.u, rg.u.vessels.get('beta')!, annClock, 'ann', rg.u.tickOf(annClock));
  expect(annSees).toMatchObject({ presence: 'recordedEcho', label: 'ahead', timeOffset: 30 * TPS });
  expect(annSees.offers).toEqual([{ kind: 'jump', toTick: rg.u.tickOf(bobClock), toClockId: bobClock.id, vesselId: 'beta', inPhase: false, label: 'JUMP +0 min 30 s' }]);
  const bobSees = viewOf(rg.u, rg.u.vessels.get('alpha')!, bobClock, 'bob', rg.u.tickOf(bobClock));
  expect(bobSees).toMatchObject({ presence: 'projectedEcho', label: 'behind', timeOffset: -30 * TPS });
  expect(bobSees.offers).toEqual([{ kind: 'askAdvance', vesselId: 'alpha', label: 'ASK TO JOIN' }, { kind: 'hold', label: 'HOLD' }]);
  return { rg, annClock, bobClock };
}

describe('two piloted craft near each other whose CLOCKS ARE APART are not one island (U3): what each pilot is told, and the offer by which they come together', () => {
  it('300 m apart, thirty seconds apart in time: the pilot behind is told RECORDED ECHO, AHEAD and offered the JUMP to the other\'s clock; the pilot ahead is told PROJECTED ECHO, BEHIND and offered ASK TO JOIN and HOLD. The jump onto a stranger\'s clock inside the join distance is refused (U8); LINKED, the same jump is granted and the two are one island within a control tick', async () => {
    const { rg, annClock, bobClock } = await clocksApart(300);
    const refused = rg.u.timeRequest('ann', rg.u.tickOf(annClock), { kind: 'jumpToClock', clockId: bobClock.id });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toMatch(/right beside BOB's .*: its pilot has to invite you/);
    const ask = rg.u.timeRequest('ann', rg.u.tickOf(annClock), { kind: 'link', accountId: 'bob' });
    expect(rg.u.timeRequest('bob', rg.u.tickOf(bobClock), { kind: 'reply', proposalId: ask.proposalId!, accept: true }).ok).toBe(true);
    const granted = rg.u.timeRequest('ann', rg.u.tickOf(annClock), { kind: 'jumpToClock', clockId: bobClock.id });
    expect(granted, `the jump of a linked pilot: ${granted.reason ?? ''}`).toMatchObject({ ok: true, clockId: bobClock.id });
    rg.host.settle();
    expect(rg.u.pilots.get('ann')!.clockId).toBe(bobClock.id);
    expect(await controlTicksToOneIsland(rg, 2)).toBeLessThanOrEqual(1);
    expect(viewOf(rg.u, rg.u.vessels.get('beta')!, bobClock, 'ann', rg.u.tickOf(bobClock))).toMatchObject({ presence: 'solid', offers: [] });
    rg.host.dispose();
  }, 120_000);

  it('60 m apart, thirty seconds apart in time: no jump arrives that close (U8: the arrival would pass inside Ra + Rb + 50 m, linked or not, and the refusal says so); the pilot AHEAD takes the HOLD he is offered, his craft is passive at his tick, her clock reaches it at 1x and it is solid to her, and when he leaves the hold he is seated on her clock (U8b): one island within a control tick', async () => {
    const { rg, annClock, bobClock } = await clocksApart(60);
    const ask = rg.u.timeRequest('ann', rg.u.tickOf(annClock), { kind: 'link', accountId: 'bob' });
    expect(rg.u.timeRequest('bob', rg.u.tickOf(bobClock), { kind: 'reply', proposalId: ask.proposalId!, accept: true }).ok).toBe(true);
    const refused = rg.u.timeRequest('ann', rg.u.tickOf(annClock), { kind: 'jumpToClock', clockId: bobClock.id });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toMatch(/The arrival would pass BOB's .* too closely/);
    // HOLD: rate 0, the pilot stays seated while the craft is, for every purpose, passive (U8).
    const held = rg.u.timeRequest('bob', rg.u.tickOf(bobClock), { kind: 'hold', on: true });
    expect(held, `the hold: ${held.reason ?? ''}`).toMatchObject({ ok: true });
    rg.host.settle();
    const beta = rg.u.vessels.get('beta')!;
    expect(beta.status).toBe('passive');
    const head = beta.headTick;
    expect(head).toBeGreaterThan(rg.u.liveTick());
    // To her it is a recorded echo until her clock reaches its head; then it is solid, and her island admits a copy (U4).
    expect(viewOf(rg.u, beta, annClock, 'ann', rg.u.tickOf(annClock)).presence).toBe('recordedEcho');
    await rg.fly((head - rg.u.liveTick()) / TPS + 1);
    expect(viewOf(rg.u, beta, annClock, 'ann', rg.u.tickOf(annClock)).presence).toBe('solid');
    // He leaves the hold: seated by U8b on HER clock (in her island when it holds his craft already; on the live
    // clock, which is hers, when its next look has not come yet), and the two are one island within a control tick.
    const back = rg.u.timeRequest('bob', beta.headTick, { kind: 'hold', on: false });
    expect(back, `leaving the hold: ${back.reason ?? ''}`).toMatchObject({ ok: true });
    rg.host.settle();
    expect(rg.u.pilots.get('bob')!.clockId).toBe(annClock.id);
    expect(await controlTicksToOneIsland(rg, 2)).toBeLessThanOrEqual(1);
    expect(rg.host.islandOfMember('beta')!.island.member('beta')!.pilot).toBe('bob');
    expect(gap(rg)).toBeLessThan(60);
    rg.host.dispose();
  }, 120_000);
});
