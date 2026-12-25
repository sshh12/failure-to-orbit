/**
 * COMING HOME IN TIME (src/universe/homecoming.ts), on real vessels: who may go back to the live clock and who may not, what
 * a ship is afterwards, that a restart in the middle finds it at one of the two times and nowhere else, that nobody is pushed
 * aside for it, and what becomes of the things a pilot leaves behind ahead of everybody.
 */
import { describe, expect, it } from 'vitest';
import { homeBodyId } from '@/core/defs/home';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { IslandEnv } from '@/sim/island/environment';
import { setFromCom } from '@/sim/island/frames';
import { makeOrbit, propagate } from '@/sim/orbit';
import { assembleVessel, holdOnGround, seededCraftIds, type Vessel } from '@/sim/vessel';
import { FERRY_PORT, TANDEM, tandemLibrary } from '../unit/docking/dockSession';
import { orbiter } from '../unit/sim-island/helpers';
import { circular, craft, DAY, EPOCH, pick, rig, rulesWith, TPS, world } from './fixtures';
import { CAPSULE, FERRY, hostRig, type HostRig } from './hostRig';
import { auditRestore } from './restore-audit';

const HOME = { kind: 'home' } as const;
const rules = rulesWith({ expiry: { craftRetention: 1e9 } });
const rigged = (): Promise<HostRig> => hostRig(rules, { shared: true });

/** A vessel of `owner` at rest on the Moon, `east` metres from a place near its south pole. `upright`: on its base, else as it fell. */
function landed(rg: HostRig, id: string, owner: string, east: number, tick: number, stages = CAPSULE, upright = false): Vessel {
  const b = rg.system.body(rg.moon);
  const vessel = orbiter(rg.defs, id, stages, b.mu, b.radius + 10);
  const lat = -1.4;
  const lon = 0.7 + east / (b.radius * Math.cos(lat));
  const ut = tick / TPS;
  vessel.r = quat.rotate(rg.system.orientation(rg.moon, ut), v3.scale({ x: Math.cos(lat) * Math.cos(lon), y: Math.cos(lat) * Math.sin(lon), z: Math.sin(lat) }, b.radius + 2));
  vessel.v = v3.cross(b.spin, vessel.r);
  if (upright) vessel.q = quat.fromTo({ x: 0, y: 1, z: 0 }, v3.normalize(vessel.r));
  holdOnGround(vessel, rg.host.frames.aim(new IslandEnv(rg.host.terrain, null), rg.moon, vessel.r, ut));
  for (const c of vessel.crafts) c.ownerId = owner;
  rg.u.account(owner);
  rg.host.enter(vessel, rg.moon, tick);
  return vessel;
}

/** A capsule of `owner` on an orbit about `bodyId` from `r` metres with `v` m/s across. */
function orbiting(rg: HostRig, id: string, owner: string, bodyId: string, r: number, v: number, tick: number): void {
  const vessel = orbiter(rg.defs, id, CAPSULE, rg.mu, rg.leo);
  setFromCom(vessel, { x: r, y: 0, z: 0 }, { x: 0, y: v, z: 0 });
  for (const c of vessel.crafts) c.ownerId = owner;
  rg.u.account(owner);
  rg.host.enter(vessel, bodyId, tick);
}

/** A capsule of `owner` in the present, `along` metres from where `refId`, parked ahead, will be when it comes home. */
function atHomeOf(rg: HostRig, id: string, owner: string, refId: string, along: number): void {
  const ref = rg.u.vessel(refId)!;
  const live = rg.u.liveTick();
  const s = propagate(makeOrbit(ref.bodyId, rg.mu, { x: ref.x, y: ref.y, z: ref.z }, { x: ref.vx, y: ref.vy, z: ref.vz }, ref.headTick / TPS), live / TPS);
  const vessel = orbiter(rg.defs, id, CAPSULE, rg.mu, rg.leo);
  setFromCom(vessel, v3.add(s.r, v3.scale(v3.normalize(s.v), along)), s.v);
  for (const c of vessel.crafts) c.ownerId = owner;
  rg.u.account(owner);
  rg.host.enter(vessel, ref.bodyId, live);
}

const link = (rg: HostRig, a: string, b: string): void => {
  rg.u.account(a).links.add(b);
  rg.u.account(b).links.add(a);
};
const clockOf = (rg: HostRig, who: string): string | undefined => rg.u.clocks.get(rg.u.pilots.get(who)?.clockId ?? '')?.kind;
const ahead = (rg: HostRig, id: string): number => rg.u.headOf(rg.u.vessel(id)!) - rg.u.liveTick();
/** Ask from the seat, at the tick the pilot sees. */
function ask(rg: HostRig, who: string, request: Parameters<HostRig['u']['timeRequest']>[2]): ReturnType<HostRig['u']['timeRequest']> {
  const answer = rg.u.timeRequest(who, rg.u.tickOf(rg.u.clocks.get(rg.u.pilots.get(who)!.clockId!)!), request);
  rg.host.settle();
  return answer;
}
/** What a restart would make otherwise than it is now. (The store and the host are the rig's own, not the directory's.) */
const lost = (rg: HostRig): string[] => auditRestore(rg).filter((d) => !/^\.?(hostWrites|shared)\b/.test(d));
const told = (rg: HostRig, who: string): string[] => rg.seen.flatMap((e) => (e.kind === 'notice' && e.accountIds.includes(who) ? [e.text] : []));

describe('a pilot comes home from ahead of the live clock', () => {
  it('from the ground: the same ship on the same spot, seated, on the live clock, in one step; time went back for nobody else', async () => {
    const rg = await rigged();
    const H = rg.u.liveTick() + 3 * DAY;
    landed(rg, 'a', 'ann', 0, H, FERRY);
    const { clockId } = rg.seat('ann', 'a');
    await rg.fly(3);
    const was = rg.host.vesselOf('a')!.vessel;
    const tick0 = rg.island('a')!.tick;
    const turn0 = rg.system.orientation(rg.moon, tick0 / TPS);
    const place = quat.rotateInv(turn0, was.r);
    const upright = quat.mul(quat.conj(turn0), was.q);
    const flown = (rg.u.tickOf(rg.u.clocks.get(clockId)!) - H) / TPS;
    const live0 = rg.u.liveTick();

    expect(ask(rg, 'ann', HOME)).toMatchObject({ ok: true, clockId: 'live' });
    expect(clockOf(rg, 'ann')).toBe('live');
    expect(rg.u.clocks.has(clockId), 'the clock of the later time ended with her').toBe(false);
    expect(rg.u.liveTick()).toBe(live0);
    const now = rg.host.vesselOf('a')!;
    const turn = rg.system.orientation(rg.moon, rg.island('a')!.tick / TPS);
    expect(v3.dist(place, quat.rotateInv(turn, now.vessel.r))).toBeLessThan(1e-3);
    const q = quat.mul(quat.conj(turn), now.vessel.q);
    expect(Math.abs(q.x * upright.x + q.y * upright.y + q.z * upright.z + q.w * upright.w)).toBeCloseTo(1, 12);
    expect(now.vessel.age, 'its age is its own: the days it was ahead are neither added nor given back').toBeCloseTo(flown, 1);
    expect(rg.u.vessel('a')).toMatchObject({ status: 'attended', clockId: 'live' });
    expect(lost(rg)).toEqual([]);
  });

  it('from an orbit: at the point of the same orbit where it was at the live tick, and it comes to the same point again', async () => {
    const rg = await rigged();
    const H = rg.u.liveTick() + 3 * DAY;
    const { rec } = rg.parked('a', 'ann', 0, H, FERRY);
    const there = rg.u.stateAt(rec, H)!;
    rg.seat('ann', 'a');
    rg.run(2);
    expect(ask(rg, 'ann', HOME).ok).toBe(true);
    expect(clockOf(rg, 'ann')).toBe('live');
    const again = rg.u.stateAt(rg.u.vessel('a')!, H)!;
    expect(v3.dist(there.r, again.r)).toBeLessThan(0.05);
    expect(v3.dist(there.v, again.v)).toBeLessThan(1e-4);
    expect(lost(rg)).toEqual([]);
  });

  it('a server that dies before the step is written has her ahead, one that dies after it has her home; both restores are exact', async () => {
    for (const died of ['before', 'after'] as const) {
      const rg = await rigged();
      landed(rg, 'a', 'ann', 0, rg.u.liveTick() + 3 * DAY, FERRY);
      rg.seat('ann', 'a');
      await rg.fly(2);
      rg.u.flush(true);
      const before = rg.storage.read()!;
      expect(ask(rg, 'ann', HOME).ok).toBe(true);
      await rg.restore(died === 'before' ? before : undefined);
      expect(clockOf(rg, 'ann')).toBe(died === 'before' ? 'private' : 'live');
      expect(Math.round(ahead(rg, 'a') / DAY)).toBe(died === 'before' ? 3 : 0);
      await rg.fly(2);
      expect(rg.host.vesselOf('a'), 'she sits in her ship').not.toBeNull();
      expect(lost(rg)).toEqual([]);
    }
  });

  it('who holds the ship still comes home from there as well', async () => {
    const rg = await rigged();
    landed(rg, 'a', 'ann', 0, rg.u.liveTick() + DAY);
    rg.seat('ann', 'a');
    await rg.fly(1);
    expect(ask(rg, 'ann', { kind: 'hold', on: true }).ok).toBe(true);
    expect(ask(rg, 'ann', HOME).ok).toBe(true);
    expect(rg.u.pilots.get('ann')).toMatchObject({ holding: false, clockId: 'live' });
  });

  it('only from a path that was always this one: not from an escape, a pass through the air, the way to the Moon, or an orbit of the Sun; and not from live', async () => {
    const rg = await rigged();
    const H = rg.u.liveTick() + DAY;
    const earth = rg.system.body(rg.earth);
    const moon = rg.system.body(rg.moon);
    const vis = (mu: number, r: number, a: number): number => Math.sqrt(mu * (2 / r - 1 / a));
    const sun = rg.system.body('sun').mu;
    const ways: [string, string, number, number, boolean][] = [
      ['escape', rg.earth, 7e6, 11_500, false],
      ['intoTheAir', rg.earth, 8e6, vis(earth.mu, 8e6, (8e6 + earth.radius + 100e3) / 2), false],
      ['toTheMoon', rg.earth, 6.8e6, vis(earth.mu, 6.8e6, (6.8e6 + 385e6) / 2), false],
      ['solar', 'sun', 1.5e11, vis(sun, 1.5e11, 1.5e11), false],
      ['transfer', rg.earth, 6.7e6, vis(earth.mu, 6.7e6, (6.7e6 + 42.2e6) / 2), true],
      ['lowLunar', rg.moon, moon.radius + 30e3, vis(moon.mu, moon.radius + 30e3, moon.radius + 30e3), true],
    ];
    for (const [id, body, r, v, may] of ways) {
      const who = `p-${id}`;
      orbiting(rg, id, who, body, r, v, H);
      rg.seat(who, id);
      const answer = ask(rg, who, HOME);
      expect(answer.ok, `${id}: ${answer.reason}`).toBe(may);
      if (may) continue;
      expect(answer.reason).toMatch(/stable orbit/);
      expect(clockOf(rg, who), `${id} stays as it was`).toBe('private');
      expect(rg.u.vessel(id)!.status).toBe('attended');
    }
    expect(ask(rg, 'p-lowLunar', HOME)).toMatchObject({ ok: false, reason: 'You are not ahead of the live clock' });
  });

  it('not under thrust', async () => {
    const rg = await rigged();
    rg.parked('a', 'ann', 0, rg.u.liveTick() + DAY, FERRY);
    const { islandId } = rg.seat('ann', 'a');
    void islandId;
    rg.u.vessel('a')!.integrated = true;
    expect(ask(rg, 'ann', HOME).reason).toMatch(/stands still on the ground or coasts in orbit/);
  });
});

describe('nobody is pushed aside for a home-coming', () => {
  it('in orbit: a parked ship of a stranger in the way refuses it, and when the way is free she comes', async () => {
    const rg = await rigged();
    const L = rg.u.liveTick();
    rg.parked('a', 'ann', 0, L + DAY);
    atHomeOf(rg, 'base', 'bob', 'a', 40);
    rg.seat('ann', 'a');
    rg.run(1);
    const no = ask(rg, 'ann', HOME);
    expect(no).toMatchObject({ ok: false });
    expect(no.reason).toMatch(/BOB|bob/);
    expect(clockOf(rg, 'ann')).toBe('private');
    rg.u.remove('base', 'expired');
    rg.host.settle();
    expect(ask(rg, 'ann', HOME).ok).toBe(true);
  });

  it('in orbit: not right beside a pilot she is not linked with; a friend she may come to', async () => {
    const rg = await rigged();
    const L = rg.u.liveTick();
    rg.parked('a', 'ann', 0, L + DAY);
    atHomeOf(rg, 'b', 'bob', 'a', 400);
    rg.seat('bob', 'b');
    rg.seat('ann', 'a');
    rg.run(1);
    expect(ask(rg, 'ann', HOME).reason).toMatch(/right beside/);
    link(rg, 'ann', 'bob');
    expect(ask(rg, 'ann', HOME).ok).toBe(true);
    expect(told(rg, 'bob')).toContain('ANN has joined your time');
  });

  it('on the ground: what stands in the place now refuses it, by name; what stands there on a later day has to wait its turn; the ships are whole after', async () => {
    const rg = await rigged();
    const L = rg.u.liveTick();
    for (const [i, days] of [0, 1, 6].entries()) {
      const east = i * 200;
      landed(rg, `x${i}`, 'bob', east + 1.3, L + days * DAY);
      landed(rg, `a${i}`, `ann${i}`, east, L + 3 * DAY);
      rg.seat(`ann${i}`, `a${i}`);
      const answer = ask(rg, `ann${i}`, HOME);
      if (days === 0) {
        expect(answer).toMatchObject({ ok: false, reason: expect.stringMatching(/bob's .* stands in this place: \d m more between the two are needed/) });
        expect(ahead(rg, `a${i}`) / DAY).toBeCloseTo(3, 2);
      } else {
        expect(answer, `a ship ${days} days ahead stands there`).toMatchObject({ ok: true });
        expect(Math.abs(ahead(rg, `a${i}`))).toBeLessThan(TPS);
        expect(ahead(rg, `x${i}`) / DAY).toBeCloseTo(days, 2);
      }
      expect(rg.u.vessel(`x${i}`)!.status).toBe('passive');
    }
    // Bob's ship of the next day wants to stand where one of them is now.
    rg.seat('bob', 'x1');
    expect(ask(rg, 'bob', HOME)).toMatchObject({ ok: false, reason: expect.stringMatching(/ANN1's .* stands in this place/) });
    await rg.fly(2);
    expect(rg.fates).toEqual([]);
    // A neighbour thirty metres off is a neighbour.
    landed(rg, 'n', 'cat', 630, L);
    landed(rg, 'c', 'cy', 600, L + DAY);
    rg.seat('cy', 'c');
    expect(ask(rg, 'cy', HOME).ok).toBe(true);
    expect(clockOf(rg, 'cy')).toBe('live');
  });

  it('on the ground: two tall ships with two metres of air between them do not block each other, now or later, in whatever company', async () => {
    const rg = await rigged();
    const L = rg.u.liveTick();
    landed(rg, 'a', 'ann', 0, L + 3 * DAY, FERRY, true);
    landed(rg, 'b', 'ann', 16.5, L + 3 * DAY, FERRY, true);
    landed(rg, 'c', 'bob', 33, L, FERRY, true);
    // (Their spheres reach into each other: nearly fifteen metres each.)
    expect(rg.u.vessel('a')!.radius).toBeGreaterThan(14);
    rg.seat('bob', 'c');
    rg.seat('ann', 'a');
    await rg.fly(1);
    expect(ask(rg, 'ann', HOME)).toMatchObject({ ok: true });
    await rg.fly(rules.claim.clearingTimeout + 5);
    // (The parked one stands in the present and is nobody's to move: its row's own tick may be behind.)
    for (const id of ['a', 'b', 'c']) expect(ahead(rg, id), id).toBeLessThan(TPS);
    expect(told(rg, 'ann')).not.toContain('RANGE: CLEARING');
    expect([...rg.host.islands.values()].map((h) => h.island.members.map((m) => m.vessel.id).sort())).toEqual([['a', 'b', 'c']]);
    expect(rg.seen.filter((e) => e.kind === 'removed' || e.kind === 'clearing')).toEqual([]);
    expect(lost(rg)).toEqual([]);
  });

  it('ten people who built side by side at ten different times stand together in the present, in one island', async () => {
    const rg = await rigged();
    const L = rg.u.liveTick();
    for (let i = 0; i < 10; i++) {
      landed(rg, `l${i}`, `p${i}`, 30 * i, L + Math.round((3 + i * 1.17) * DAY));
      rg.seat(`p${i}`, `l${i}`);
    }
    await rg.fly(1);
    expect(rg.host.islands.size).toBe(10);
    for (let i = 0; i < 10; i++) expect(ask(rg, `p${i}`, HOME), `p${i}`).toMatchObject({ ok: true });
    await rg.fly(3);
    expect([...rg.u.clocks.values()].map((c) => c.kind)).toEqual(['live']);
    expect([...rg.host.islands.values()].map((h) => h.island.members.length)).toEqual([10]);
    expect(lost(rg)).toEqual([]);
  });

  it('from orbit one account comes home once in a while, and is told when it may again; from the ground as often as it likes', async () => {
    const rg = await rigged();
    const L = rg.u.liveTick();
    rg.parked('a', 'ann', 0, L + DAY);
    rg.seat('ann', 'a');
    expect(ask(rg, 'ann', HOME).ok).toBe(true);
    expect(ask(rg, 'ann', { kind: 'jumpToTick', tick: rg.u.liveTick() + DAY }).ok).toBe(true);
    expect(ask(rg, 'ann', HOME)).toMatchObject({ ok: false, reason: 'You came home from orbit a moment ago: you can again in 10 s' });
    rg.run(rules.time.homeInterval);
    expect(ask(rg, 'ann', HOME).ok).toBe(true);
  });
});

describe('ships of several pilots', () => {
  /** A ferry of Ann's docked to a station core of Bob's, three days ahead. */
  async function assembly(): Promise<{ rg: HostRig; id: string }> {
    const w = await world();
    const { lib } = tandemLibrary(w.defs, 'station');
    const rg = await hostRig(rules, { padDuties: false, shared: true }, { defs: lib, system: w.system, epochTick: EPOCH });
    const ids = seededCraftIds();
    const H = rg.u.liveTick() + 3 * DAY;
    const pair = assembleVessel(lib, TANDEM, { stagesAlreadyFired: 1, craft: { craftId: ids.next(TANDEM), joinedTick: H - 3600 * TPS, ids } });
    pair.crafts[0]!.ownerId = 'ann';
    pair.crafts[1]!.ownerId = 'bob';
    const earth = w.system.body('earth');
    const r = earth.radius + 400e3;
    pair.r = { x: r, y: 0, z: 0 };
    pair.v = { x: 0, y: Math.sqrt(earth.mu / r), z: 0 };
    pair.q = quat.identity();
    pair.w = v3.zero();
    pair.hold = null;
    pair.surface = 'none';
    pair.anchor = null;
    rg.u.account('ann');
    rg.u.account('bob');
    rg.host.enter(pair, 'earth', H);
    return { rg, id: pair.id };
  }

  it('two docked craft of two owners come home as one ship with the one who is there; the other finds his craft in the present, and they undock there', async () => {
    const { rg, id } = await assembly();
    rg.seat('ann', id);
    await rg.fly(2);
    const since = (): number[] => rg.u.vessel(id)!.crafts.map((c) => rg.u.tickOf(rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!) - c.joinedTick);
    const joined = since();
    expect(ask(rg, 'ann', HOME)).toMatchObject({ ok: true });
    expect(since(), 'how long each craft has been part of it').toEqual(joined);
    expect(lost(rg)).toEqual([]);
    rg.seat('bob', id);
    expect([clockOf(rg, 'ann'), clockOf(rg, 'bob')]).toEqual(['live', 'live']);
    await rg.fly(2);
    const v = rg.host.vesselOf(id)!.vessel;
    const port = v.parts.find((p) => p.instanceId === FERRY_PORT)!;
    rg.host.input('ann', { kind: 'command', vesselId: id, command: { kind: 'undock', portId: `${v.crafts[port.craft]!.craftId}/${port.instanceId}` } });
    await rg.fly(3);
    const ships = [...rg.u.vessels.values()].filter((r) => r.status !== 'tombstone');
    expect(ships.map((r) => [r.clockId, Math.abs(r.headTick - rg.u.liveTick()) < TPS])).toEqual([['live', true], ['live', true]]);
    expect(lost(rg)).toEqual([]);
  });

  it('with two pilots aboard both have to agree: a no leaves them where they are, a yes takes them home together', async () => {
    const { rg, id } = await assembly();
    rg.seat('ann', id);
    rg.seat('bob', id);
    await rg.fly(1);
    const answerOf = (accept: boolean): void => {
      const asked = ask(rg, 'ann', HOME);
      expect(asked).toMatchObject({ ok: true });
      expect(asked.proposalId).toBeDefined();
      expect(clockOf(rg, 'ann')).not.toBe('live');
      ask(rg, 'bob', { kind: 'reply', proposalId: asked.proposalId!, accept });
    };
    answerOf(false);
    expect([clockOf(rg, 'ann'), clockOf(rg, 'bob')]).toEqual(['shared', 'shared']);
    expect(told(rg, 'ann')).toContain('BOB said no to going home');
    rg.run(rules.time.proposalInterval);
    answerOf(true);
    expect([clockOf(rg, 'ann'), clockOf(rg, 'bob')]).toEqual(['live', 'live']);
    await rg.fly(1);
    expect(rg.u.pilotsAboard(id).map((p) => p.accountId).sort()).toEqual(['ann', 'bob']);
    expect(lost(rg)).toEqual([]);
  });

  it('a friend in a ship of his own stays at the later time, flies on, and is told', async () => {
    const rg = await rigged();
    const H = rg.u.liveTick() + DAY;
    link(rg, 'ann', 'bob');
    rg.parked('a', 'ann', 0, H);
    rg.parked('b', 'bob', 3000, H);
    const { clockId } = rg.seat('ann', 'a');
    rg.seat('bob', 'b', clockId);
    rg.run(1);
    expect(rg.u.pilots.get('bob')!.clockId).toBe(clockId);
    expect(ask(rg, 'ann', HOME).ok).toBe(true);
    expect(clockOf(rg, 'ann')).toBe('live');
    expect(rg.u.pilots.get('bob')!.clockId).toBe(clockId);
    expect(told(rg, 'bob')).toContain('ANN went home to the live clock');
    rg.run(2);
    expect(rg.u.tickOf(rg.u.clocks.get(clockId)!) - rg.u.liveTick()).toBeGreaterThan(DAY - TPS);
    expect(lost(rg)).toEqual([]);
  });
});

describe('what a pilot leaves behind ahead of the live clock comes home by itself', () => {
  it('her ship on the ground, when she leaves it: everybody meets it there at once', async () => {
    const rg = await rigged();
    landed(rg, 'a', 'ann', 0, rg.u.liveTick() + 3 * DAY);
    landed(rg, 'rover', 'ann', 60, rg.u.liveTick() + 2 * DAY);
    rg.seat('ann', 'a');
    await rg.fly(1);
    expect(ahead(rg, 'rover'), 'not while she is ahead herself').toBeGreaterThan(DAY);
    rg.u.leave('ann');
    rg.run(0.2);
    for (const id of ['a', 'rover']) expect(Math.abs(ahead(rg, id)), id).toBeLessThan(TPS);
    expect(told(rg, 'ann').some((t) => t.startsWith('Back in the present: '))).toBe(true);
    expect(lost(rg)).toEqual([]);
    // She takes it up again: on the live clock, with everybody.
    rg.seat('ann', 'a');
    expect(clockOf(rg, 'ann')).toBe('live');
  });

  it('her station in orbit, a few hundred metres or a few lengths from the ship she flies home', async () => {
    for (const gap of [60, 400]) {
      const rg = await rigged();
      const H = rg.u.liveTick() + DAY;
      rg.parked('a', 'ann', 0, H, FERRY);
      rg.parked('station', 'ann', gap, H, FERRY);
      rg.seat('ann', 'a');
      rg.run(1);
      expect(ask(rg, 'ann', HOME).ok).toBe(true);
      rg.run(rules.time.homeInterval + 1);
      expect(Math.abs(ahead(rg, 'station')), `${gap} m off`).toBeLessThan(2 * rules.time.homeInterval * TPS);
      const sep = rg.u.separation(rg.u.vessel('a')!, rg.u.vessel('station')!, rg.u.liveTick())!;
      expect(sep.distance).toBeGreaterThan(gap - 10);
      expect(sep.distance).toBeLessThan(gap + 10);
      expect(told(rg, 'ann')).not.toContain('RANGE: CLEARING');
      expect(lost(rg)).toEqual([]);
    }
  });

  it('her base, when the ship she flew there is lost', async () => {
    const rg = await rigged();
    const H = rg.u.liveTick() + 3 * DAY;
    landed(rg, 'a', 'ann', 0, H);
    landed(rg, 'base', 'ann', 100, H);
    rg.seat('ann', 'a');
    await rg.fly(1);
    rg.u.remove('a', 'destroyed', true);
    await rg.fly(0.3);
    expect(Math.abs(ahead(rg, 'base'))).toBeLessThan(TPS);
    expect(lost(rg)).toEqual([]);
  });

  it('ships in orbit one after another, not all at once', async () => {
    const rg = await rigged();
    const H = rg.u.liveTick() + DAY;
    for (let i = 0; i < 3; i++) rg.parked(`s${i}`, 'ann', 5000 * i, H);
    rg.u.connect('ann', 'ANN');
    const home = (): number => [0, 1, 2].filter((i) => rg.u.vessel(`s${i}`)!.headTick < H).length;
    rg.run(0.2);
    expect(home()).toBe(1);
    rg.run(rules.time.homeInterval);
    expect(home()).toBe(2);
    rg.run(rules.time.homeInterval);
    expect(home()).toBe(3);
  });

  it('her module that was built without a cabin, like a ship; a spent stage in orbit waits there for the live clock', async () => {
    const { defs, system } = await world();
    const whole = defs.vehicles['meridian-lunar']!;
    const box = { ...whole, id: 'box', parts: whole.parts.filter((p) => !defs.parts[p.def]!.modules.some((m) => m.type === 'command')) };
    const rg = await rig(rules, undefined, undefined, { defs: { ...defs, vehicles: { ...defs.vehicles, box } }, system, epochTick: EPOCH });
    const bodyId = homeBodyId(defs);
    const { mu, radius } = system.body(bodyId);
    const H = rg.u.liveTick() + DAY;
    for (const [i, vehicleId] of ['box', 'meridian-lunar'].entries()) {
      const s = circular(mu, radius + 400_000 + i * 50_000);
      rg.u.addPassive({ id: `v${i}`, kind: 'ship', crafts: [craft(`v${i}`, 'ann', { vehicleId, command: false })], tick: H, bodyId, landed: false, r: s.r, v: s.v, radius: 3, massKg: 9000 });
    }
    rg.u.connect('ann', 'ANN');
    rg.wait(rules.time.homeInterval * 3);
    expect(rg.u.vessel('v0')!.headTick).toBeLessThanOrEqual(rg.u.liveTick());
    expect(rg.u.vessel('v1')!.headTick).toBe(H);
    expect(pick(rg.effects(), 'notice').map((n) => n.vesselIds)).toEqual([['v0']]);
  });

  it('not while a friend is ahead who may be on the way to it; when he leaves too, both ships come', async () => {
    const rg = await rigged();
    const H = rg.u.liveTick() + DAY;
    link(rg, 'ann', 'bob');
    landed(rg, 'a', 'ann', 0, H);
    landed(rg, 'b', 'bob', 60, H);
    const { clockId } = rg.seat('ann', 'a');
    rg.seat('bob', 'b', clockId);
    await rg.fly(1);
    rg.u.leave('ann');
    await rg.fly(2);
    expect(ahead(rg, 'a'), 'his docking target does not vanish').toBeGreaterThan(DAY - 10 * TPS);
    rg.u.leave('bob');
    await rg.fly(0.5);
    for (const id of ['a', 'b']) expect(Math.abs(ahead(rg, id)), id).toBeLessThan(TPS);
  });

  it('what was in the way and has gone: her ship comes while she is online, without a word from her', async () => {
    const rg = await rigged();
    const L = rg.u.liveTick();
    landed(rg, 'x', 'bob', 1.3, L);
    landed(rg, 'a', 'ann', 0, L + 3 * DAY);
    rg.seat('ann', 'a');
    rg.u.leave('ann');
    await rg.fly(1);
    expect(ahead(rg, 'a')).toBeGreaterThan(2 * DAY);
    rg.u.remove('x', 'expired');
    rg.run(rules.time.homeInterval + 1);
    expect(ahead(rg, 'a')).toBeLessThan(TPS);
  });

  it('what is in the way keeps it ahead, and it is tried again when she is back', async () => {
    const rg = await rigged();
    const L = rg.u.liveTick();
    landed(rg, 'a', 'ann', 0, L + 3 * DAY);
    rg.seat('ann', 'a');
    landed(rg, 'x', 'bob', 1.3, L);
    rg.u.leave('ann');
    await rg.fly(1);
    expect(ahead(rg, 'a')).toBeGreaterThan(2 * DAY);
    expect(rg.u.vessel('x')!.status).toBe('passive');
    rg.u.remove('x', 'expired');
    rg.u.socketLost('ann');
    await rg.fly(1);
    rg.u.connect('ann', 'ANN');
    await rg.fly(0.3);
    expect(Math.abs(ahead(rg, 'a'))).toBeLessThan(TPS);
  });
});

describe('ahead of the live clock nothing of a stranger is touched', () => {
  /** A stranger comes at 3 m/s from 150 m at Bob's parked ship; how near the two come in two minutes. */
  async function bump(lead: number): Promise<{ rg: HostRig; closest: number; touched: boolean }> {
    const rg = await rigged();
    const L = rg.u.liveTick();
    rg.parked('base', 'bob', 0, L);
    const ref = rg.u.localState(rg.u.vessel('base')!, L + lead)!;
    const v = orbiter(rg.defs, 'a', CAPSULE, rg.mu, rg.leo);
    const dir = v3.normalize(ref.v);
    setFromCom(v, v3.add(ref.r, v3.scale(dir, -150)), v3.add(ref.v, v3.scale(dir, 3)));
    for (const c of v.crafts) c.ownerId = 'ann';
    rg.u.account('ann');
    rg.host.enter(v, ref.bodyId, L + lead);
    rg.seat('ann', 'a');
    let closest = Infinity;
    let touched = false;
    for (let s = 0; s < 80; s++) {
      rg.run(1);
      const base = rg.u.vessel('base')!;
      const sep = rg.u.separation(rg.u.vessel('a')!, base, Math.max(base.headTick, rg.u.tickOf(rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!)));
      if (sep) closest = Math.min(closest, sep.distance);
      touched ||= base.status !== 'passive';
    }
    return { rg, closest, touched };
  }

  it('three days ahead he flies through a parked ship and leaves it in the present; on the live clock he hits it', async () => {
    const away = await bump(3 * DAY);
    expect(away.touched).toBe(false);
    expect(away.closest).toBeLessThan(5);
    expect(away.rg.u.vessel('base')!.headTick, 'its head did not move').toBeLessThanOrEqual(away.rg.u.liveTick());
    const live = await bump(0);
    expect(live.touched).toBe(true);
    expect(Math.abs(ahead(live.rg, 'base'))).toBeLessThan(TPS);
  });
});

export type { Vec3 };
