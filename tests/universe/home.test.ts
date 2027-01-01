/**
 * A WHOLE COMPANY COMES HOME: what stands on what, who sits and who walks beside it, all of them or nobody; and what is in
 * their way there, by shape. On boxes with seats that stand on each other, a module of a town and people on foot.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { PersonDoc, PersonRules } from '@/core/contracts/person';
import type { DriveModuleState } from '@/core/contracts/machines';
import { homeMoonId } from '@/core/defs/home';
import { driveAfter } from '@/core/form/drive';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createIsland } from '@/sim/island';
import { standing } from '@/sim/settlement/build';
import { crewsOf } from '@/universe/access';
import { seatsIn } from '@/universe/persons';
import { viewOf } from '@/universe/solid';
import { box, truck, yardSetup } from '../unit/docking/stacks';
import { makersOf, moduleOfClass } from '../unit/settlement/kit';
import { loadLibrary, setup } from '../unit/sim-island/helpers';
import { DAY, EPOCH, rulesWith, TPS } from './fixtures';
import { hostRig, type HostRig } from './hostRig';
import { auditRestore } from './restore-audit';

const HOME = { kind: 'home' } as const;
const PERSON = JSON.parse(readFileSync(new URL('../../data/defs/rules/persons.json', import.meta.url), 'utf8')) as PersonRules;
const rules = rulesWith({ expiry: { craftRetention: 1e9 }, person: PERSON });

/** Half the length of a truck, along the line east on which everything here stands, m; and how high its middle is over the ground. */
const HALF = 3;
const UP = 1.42;
/** A truck's middle when it stands on a lander: 3 m high on its own feet. */
const ABOARD = 1.67 + 1.5 + 1.27;
const SETTLE = 8 * TPS;

interface Yard {
  rg: HostRig;
  /** A pile put down `east` metres along the line and left to fall asleep up to `tick`; `speed`: thrown east instead, and awake. */
  put(east: number, tick: number, pile: readonly { id: string; owner: string; kind: 'truck' | 'lander' | 'container'; up?: number }[], speed?: number): void;
  /** Somebody on foot, on the live clock unless said. */
  walks(who: string, east: number, clockId?: string): void;
  /** The place `east` metres along the line, in the axes of the Moon, and the way up there. */
  spot(east: number): { p: Vec3; up: Vec3; q: Quat };
  /** How far along the line a vessel stands, m, and how high. */
  at(id: string): { east: number; up: number };
}

/** A ramp a truck may have: 1 rad in some two seconds. */
const RAMP = { type: 'drive', id: 'ramp', joint: 'ramp', rate: 0.5, soft: 0.4 } as const;

async function yard(): Promise<Yard> {
  const defs = await loadLibrary();
  const plain = truck(defs);
  const y = yardSetup(defs, { truck: { ...plain, part: { modules: [...plain.part!.modules!, RAMP] } }, lander: { ...plain, size: [6, 9, 3] } });
  const deps = { ...y.deps, terrain: setup(y.defs).deps.terrain };
  const rg = await hostRig(rules, { shared: true }, { defs: y.defs, system: y.system, epochTick: EPOCH });
  const moon = homeMoonId(y.defs)!;
  const { radius, spin } = y.system.body(moon);
  const spot = (east: number): { p: Vec3; up: Vec3; q: Quat } => {
    const a = 0.3 + east / radius;
    const up = { x: Math.cos(a), y: Math.sin(a), z: 0 };
    return { p: v3.scale(up, radius), up, q: quat.fromTo({ x: 0, y: 0, z: 1 }, up) };
  };
  return {
    rg,
    spot,
    put(east, tick, pile, speed = 0) {
      const start = speed === 0 ? tick - SETTLE : tick;
      const turn = rg.host.frames.orientAt(moon, start / TPS);
      const s = spot(east);
      const vessels = pile.map(({ id, owner, kind, up = UP }) => {
        const v = box(y, moon, kind, id, up);
        v.q = quat.normalize(quat.mul(turn, s.q));
        v.r = quat.rotate(turn, v3.scale(s.up, radius + up));
        v.v = v3.add(v3.cross(spin, v.r), quat.rotate(turn, v3.scale({ x: -s.up.y, y: s.up.x, z: 0 }, speed)));
        for (const c of v.crafts) c.ownerId = owner;
        if (!rg.u.crews.has(owner)) rg.u.account(owner);
        return v;
      });
      if (speed !== 0) return vessels.forEach((v) => rg.host.enter(v, moon, tick));
      const island = createIsland(deps, { id: `yard-${pile[0]!.id}`, tick: start, bodyId: moon, mode: 'authoritative' });
      for (const v of vessels) island.add(v);
      for (let i = 0; i < SETTLE; i++) island.step();
      for (const { id } of pile) rg.host.enter(island.remove(id)!, moon, tick);
    },
    walks(who, east, clockId = 'live') {
      const { p, up } = spot(east);
      rg.u.account(who);
      const doc = { format: 1, id: `p-${who}`, account: who, name: who.toUpperCase(), frame: { kind: 'body', body: moon }, mode: 'stand', p, up, v: v3.zero(), q: null, clockId, tick: rg.u.tickOf(rg.u.clocks.get(clockId)!), upMs: rg.u.up } as unknown as PersonDoc;
      rg.u.persons.set(doc.id, { doc, island: null, goneUpMs: null });
    },
    at(id) {
      const p = rg.host.vesselOf(id)!.vessel.hold!.p;
      return { east: (Math.atan2(p.y, p.x) - 0.3) * radius, up: v3.len(p) - radius };
    },
  };
}

const ahead = (rg: HostRig, id: string): number => (rg.u.headOf(rg.u.vessel(id)!) - rg.u.liveTick()) / DAY;
const clockOf = (rg: HostRig, who: string): string | undefined => rg.u.clocks.get(rg.u.pilots.get(who)?.clockId ?? '')?.kind;
function ask(rg: HostRig, who: string, request: Parameters<HostRig['u']['timeRequest']>[2] = HOME): ReturnType<HostRig['u']['timeRequest']> {
  const answer = rg.u.timeRequest(who, rg.u.tickOf(rg.u.clocks.get(rg.u.pilots.get(who)!.clockId!)!), request);
  rg.host.settle();
  return answer;
}
const told = (rg: HostRig, who: string): string[] => rg.seen.flatMap((e) => (e.kind === 'notice' && e.accountIds.includes(who) ? [e.text] : []));
const lost = (rg: HostRig): string[] => auditRestore(rg).filter((d) => !/^\.?(hostWrites|shared)\b/.test(d));
const link = (rg: HostRig, a: string, b: string): void => {
  rg.u.account(a).links.add(b);
  rg.u.account(b).links.add(a);
};
const inIslandOf = (rg: HostRig, id: string): string[] => rg.island(id)?.members.map((m) => m.vessel.id).sort() ?? [];

describe('she lands three days ahead and comes home', () => {
  it('a friend who sits beside the place has her ship before them within a second, where she set it down', async () => {
    const y = await yard();
    const { rg } = y;
    link(rg, 'ann', 'bob');
    y.put(20, rg.u.liveTick(), [{ id: 'b', owner: 'bob', kind: 'truck' }]);
    y.put(0, rg.u.liveTick() + 3 * DAY, [{ id: 'a', owner: 'ann', kind: 'truck' }]);
    // (Ann first: what she left ahead comes home by itself as soon as a friend looks for her.)
    rg.seat('ann', 'a');
    rg.seat('bob', 'b');
    await rg.fly(2);
    expect(inIslandOf(rg, 'b')).toEqual(['b']);
    const was = y.at('a');
    expect(ask(rg, 'ann')).toMatchObject({ ok: true, clockId: 'live' });
    await rg.fly(1);
    expect(inIslandOf(rg, 'b')).toEqual(['a', 'b']);
    expect(y.at('a').east).toBeCloseTo(was.east, 3);
    expect(y.at('a').up).toBeCloseTo(was.up, 3);
    expect(rg.fates).toEqual([]);
    expect(lost(rg)).toEqual([]);
  });
});

describe('what a craft has under way goes on at home as if no time had been taken back', () => {
  it.each([['out for an hour', 3600], ['on its way', 1]])('a ramp that is %s', async (_, seconds) => {
    const y = await yard();
    const { rg } = y;
    const H = rg.u.liveTick() + 3 * DAY;
    y.put(0, H, [{ id: 'a', owner: 'ann', kind: 'truck' }]);
    const ramp = (): DriveModuleState => rg.host.vesselOf('a')!.vessel.parts[0]!.modules.find((m): m is DriveModuleState => m.type === 'drive')!;
    const at = (): number => driveAfter(ramp(), RAMP.soft, (rg.u.tickOf(rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!) - ramp().since) / TPS).q;
    Object.assign(ramp(), { from: 0, to: 1, rate: RAMP.rate, since: H - seconds * TPS });
    rg.seat('ann', 'a');
    const was = at();
    expect(was).toBeGreaterThan(0.2);
    expect(ask(rg, 'ann')).toMatchObject({ ok: true, clockId: 'live' });
    expect(at()).toBeCloseTo(was, 2);
    await rg.fly(3);
    expect(at()).toBe(1);
    expect(lost(rg)).toEqual([]);
  });
});

describe('what is in the way on the ground is told by its shape', () => {
  /** A module of the town with its middle at 0; `edge`: where its wall is, along the line. */
  async function town(): Promise<Yard & { edge: number }> {
    const y = await yard();
    const room = standing(moduleOfClass('room', 'room-1', 'crew'), makersOf());
    const s = y.spot(0);
    const module = { name: 'Room 1', p: v3.addScaled(s.p, s.up, 0.05 - room.box[2]!), q: s.q, solid: room };
    y.rg.host.settled = { near: () => [module], frame: () => null, rooms: () => null };
    return { ...y, edge: room.box[4]! };
  }

  it('a rover half a metre from a module comes home, though each is deep in the sphere about the other', async () => {
    const { rg, put, edge, at } = await town();
    put(edge + HALF + 0.5, rg.u.liveTick() + DAY, [{ id: 'a', owner: 'ann', kind: 'truck' }]);
    expect(rg.u.vessel('a')!.radius).toBeGreaterThan(HALF);
    rg.seat('ann', 'a');
    expect(ask(rg, 'ann')).toMatchObject({ ok: true });
    await rg.fly(1);
    expect(clockOf(rg, 'ann')).toBe('live');
    expect(at('a').east).toBeCloseTo(edge + HALF + 0.5, 1);
  });

  it('a rover that would stand in the wall of a module stays where it is, and she is told which', async () => {
    const { rg, put, edge } = await town();
    put(edge + HALF - 0.6, rg.u.liveTick() + DAY, [{ id: 'a', owner: 'ann', kind: 'truck' }]);
    rg.seat('ann', 'a');
    expect(ask(rg, 'ann')).toMatchObject({ ok: false, why: 'blocked', reason: 'Room 1 stands in this place: 1 m more between the two are needed' });
    expect(ahead(rg, 'a')).toBeCloseTo(1, 3);
    expect(clockOf(rg, 'ann')).not.toBe('live');
  });

  it('a truck somebody drives through the place now refuses it by name; when it is past, she comes', async () => {
    const y = await yard();
    const { rg } = y;
    y.put(0, rg.u.liveTick() + 3 * DAY, [{ id: 'a', owner: 'ann', kind: 'truck' }]);
    rg.seat('ann', 'a');
    y.put(-5, rg.u.liveTick(), [{ id: 'b', owner: 'bob', kind: 'truck' }], 9);
    rg.seat('bob', 'b');
    await rg.fly(0.5);
    expect(ask(rg, 'ann')).toMatchObject({ ok: false, why: 'blocked', reason: expect.stringMatching(/^BOB's .* is in this place: \d m more between the two are needed$/) });
    expect(ahead(rg, 'a')).toBeCloseTo(3, 3);
    await rg.fly(5);
    expect(ask(rg, 'ann')).toMatchObject({ ok: true });
    await rg.fly(2);
    expect(inIslandOf(rg, 'a')).toEqual(['a', 'b']);
    expect(rg.fates).toEqual([]);
  });

  it('somebody who walks there is told, once, and she comes as soon as they have walked on', async () => {
    const y = await yard();
    const { rg } = y;
    y.put(0, rg.u.liveTick() + 3 * DAY, [{ id: 'a', owner: 'ann', kind: 'truck' }]);
    rg.seat('ann', 'a');
    y.walks('wren', 1);
    expect(ask(rg, 'ann')).toMatchObject({ ok: false, why: 'people', reason: expect.stringContaining('WREN is walking where you would stand') });
    await rg.fly(10);
    expect(told(rg, 'wren')).toEqual(['ANN comes in here in a moment: step aside']);
    expect(ahead(rg, 'a')).toBeCloseTo(3, 3);
    y.walks('wren', HALF + 1);
    await rg.fly(3.2);
    expect(clockOf(rg, 'ann')).toBe('live');
    expect(Math.abs(ahead(rg, 'a'))).toBeLessThan(1e-4);
  });

  it('one who asks over and over is no nuisance to a passer-by; who walks in later is told too', async () => {
    const y = await yard();
    const { rg } = y;
    y.put(0, rg.u.liveTick() + 3 * DAY, [{ id: 'a', owner: 'ann', kind: 'truck' }]);
    rg.seat('ann', 'a');
    y.walks('wren', 1);
    for (let i = 0; i < 20; i++) {
      if (i === 10) y.walks('eve', -1);
      expect(ask(rg, 'ann').ok).toBe(false);
      await rg.fly(1);
    }
    for (const who of ['wren', 'eve']) expect(told(rg, who), who).toEqual(['ANN comes in here in a moment: step aside']);
  });

  it('who loses the line there is waited for like anybody; once their session has ended they keep nobody out', async () => {
    const y = await yard();
    const { rg } = y;
    y.put(0, rg.u.liveTick() + 3 * DAY, [{ id: 'a', owner: 'ann', kind: 'truck' }]);
    rg.seat('ann', 'a');
    y.walks('wren', 1);
    const wren = rg.u.persons.get('p-wren')!;
    Object.assign(wren, { goneUpMs: rg.u.up, island: 'theirs' });
    expect(ask(rg, 'ann')).toMatchObject({ ok: false, why: 'people' });
    await rg.fly(4);
    expect(ahead(rg, 'a')).toBeCloseTo(3, 3);
    wren.island = null;
    await rg.fly(3.2);
    expect(clockOf(rg, 'ann')).toBe('live');
  });

  it('who sat down in the present and has gone ahead since is in nobody\'s way here', async () => {
    const y = await yard();
    const { rg } = y;
    y.put(1, rg.u.liveTick(), [{ id: 'b', owner: 'bob', kind: 'truck' }]);
    rg.seat('bob', 'b');
    await rg.fly(1);
    expect(ask(rg, 'bob', { kind: 'jumpToTick', tick: rg.u.liveTick() + 2 * DAY })).toMatchObject({ ok: true });
    y.put(0, rg.u.liveTick() + 3 * DAY, [{ id: 'a', owner: 'ann', kind: 'truck' }]);
    rg.seat('ann', 'a');
    expect(ask(rg, 'ann')).toMatchObject({ ok: true, clockId: 'live' });
  });

  it('who stands there since the time they were at has ended is waited for like anybody', async () => {
    const y = await yard();
    const { rg } = y;
    y.put(-300, rg.u.liveTick() + DAY, [{ id: 's', owner: 'sam', kind: 'truck' }]);
    const { clockId } = rg.seat('sam', 's');
    rg.u.connect('wren', 'WREN');
    rg.u.pilots.get('wren')!.clockId = clockId;
    y.walks('wren', 1, clockId);
    rg.u.leave('sam');
    await rg.fly(1);
    expect(clockOf(rg, 'wren')).toBe('live');
    y.put(0, rg.u.liveTick() + 3 * DAY, [{ id: 'a', owner: 'ann', kind: 'truck' }]);
    rg.seat('ann', 'a');
    expect(ask(rg, 'ann')).toMatchObject({ ok: false, why: 'people', reason: expect.stringContaining('WREN is walking where you would stand') });
  });

  it('who went elsewhere in time instead is not brought home when the place is free', async () => {
    const y = await yard();
    const { rg } = y;
    y.put(0, rg.u.liveTick() + 3 * DAY, [{ id: 'a', owner: 'ann', kind: 'truck' }]);
    rg.seat('ann', 'a');
    y.walks('wren', 1);
    expect(ask(rg, 'ann').ok).toBe(false);
    expect(ask(rg, 'ann', { kind: 'jumpToTick', tick: rg.u.liveTick() + 4 * DAY })).toMatchObject({ ok: true });
    y.walks('wren', 50);
    await rg.fly(8);
    expect(ahead(rg, 'a')).toBeCloseTo(4, 3);
  });
});

describe('a lander with a truck aboard, its pilot and a friend in the truck', () => {
  const IDS = ['lander', 'truck'];
  async function company(): Promise<Yard> {
    const y = await yard();
    const { rg } = y;
    link(rg, 'ann', 'bob');
    y.put(0, rg.u.liveTick() + 3 * DAY, [{ id: 'lander', owner: 'ann', kind: 'lander', up: 1.67 }, { id: 'truck', owner: 'bob', kind: 'truck', up: ABOARD }]);
    const { clockId } = rg.seat('ann', 'lander');
    rg.seat('bob', 'truck', clockId);
    await rg.fly(1);
    expect(inIslandOf(rg, 'lander')).toEqual(IDS);
    return y;
  }
  /** Ann asks, and Bob says yes. */
  function together(rg: HostRig): void {
    const asked = ask(rg, 'ann');
    expect(asked).toMatchObject({ ok: true, proposalId: expect.any(String) });
    expect(clockOf(rg, 'ann'), 'not before Bob has agreed').not.toBe('live');
    expect(ask(rg, 'bob', { kind: 'reply', proposalId: asked.proposalId!, accept: true })).toMatchObject({ ok: true });
  }

  it('all of them come home, the truck on the lander as it stood', async () => {
    const y = await company();
    const { rg } = y;
    const was = IDS.map(y.at);
    together(rg);
    expect([clockOf(rg, 'ann'), clockOf(rg, 'bob')]).toEqual(['live', 'live']);
    await rg.fly(3);
    IDS.forEach((id, i) => {
      expect(Math.abs(ahead(rg, id)), id).toBeLessThan(1e-3);
      expect(y.at(id).east, id).toBeCloseTo(was[i]!.east, 2);
      expect(y.at(id).up, id).toBeCloseTo(was[i]!.up, 2);
    });
    expect(inIslandOf(rg, 'truck')).toEqual(IDS);
    expect(rg.u.clocks.size, 'the clock of the later time has ended').toBe(1);
    expect(rg.fates).toEqual([]);
    expect(lost(rg)).toEqual([]);
  });

  it('with something in the way of one of them nobody comes, and both are told why', async () => {
    const y = await company();
    const { rg } = y;
    const asked = ask(rg, 'ann');
    y.put(6, rg.u.liveTick(), [{ id: 'c', owner: 'cat', kind: 'container' }]);
    ask(rg, 'bob', { kind: 'reply', proposalId: asked.proposalId!, accept: true });
    for (const who of ['ann', 'bob']) expect(told(rg, who).filter((t) => t.startsWith('Not home yet'))).toEqual([expect.stringMatching(/cat's container stands in this place/)]);
    await rg.fly(1);
    for (const id of IDS) expect(ahead(rg, id), id).toBeCloseTo(3, 3);
    expect(inIslandOf(rg, 'lander')).toEqual(IDS);
    expect([clockOf(rg, 'ann'), clockOf(rg, 'bob')]).not.toContain('live');
    rg.u.remove('c', 'recovered', true);
    rg.wait(rules.time.proposalInterval);
    together(rg);
    expect([clockOf(rg, 'ann'), clockOf(rg, 'bob')]).toEqual(['live', 'live']);
  });

  it('a server that dies has all of them ahead or all of them home', async () => {
    for (const died of ['before', 'after'] as const) {
      const { rg } = await company();
      rg.u.flush(true);
      const before = structuredClone(rg.storage.read()!);
      together(rg);
      await rg.restore(died === 'before' ? before : undefined);
      await rg.fly(1);
      for (const id of IDS) expect(ahead(rg, id), `${id}, died ${died}`).toBeCloseTo(died === 'before' ? 3 : 0, 3);
      expect(inIslandOf(rg, 'lander')).toEqual(IDS);
      expect(new Set(['ann', 'bob'].map((who) => clockOf(rg, who) === 'live'))).toEqual(new Set([died === 'after']));
    }
  });

  it('the friend in the truck cannot take a stranger\'s lander home under it', async () => {
    const { rg } = await company();
    rg.u.leave('ann');
    rg.u.account('bob').links.delete('ann');
    rg.host.settle();
    expect(ask(rg, 'bob')).toMatchObject({ ok: false, why: 'notYours', reason: expect.stringContaining('is not yours to bring home') });
    for (const id of IDS) expect(ahead(rg, id), id).toBeCloseTo(3, 3);
  });
});

describe('two in one truck come home', () => {
  it.each(['first', 'last'] as const)('each sits where they sat, the friend in the %s seat, which they had asked for', async (which) => {
    const y = await yard();
    const { rg } = y;
    rg.u.crews = crewsOf([{ format: 1, id: 'crew-1', name: 'Moon Crew', members: { ann: 'lead', bob: 'member' }, invited: {} }]);
    y.put(0, rg.u.liveTick() + 3 * DAY, [{ id: 'a', owner: 'crew-1', kind: 'truck' }]);
    const { craftId } = rg.u.vessel('a')!.crafts[0]!;
    const seats = seatsIn(rg.u, craftId).map((s) => s.item);
    const his = which === 'first' ? seats[0]! : seats[seats.length - 1]!;
    rg.u.connect('bob', 'BOB');
    expect(rg.u.enter('bob', { kind: 'station', craft: craftId, station: his })).toMatchObject({ ok: true });
    rg.host.settle();
    rg.seat('ann', 'a');
    await rg.fly(1);
    const sits = (): Record<string, unknown> => Object.fromEntries(['ann', 'bob'].map((who) => [who, [rg.island('a')!.seatOf(who)?.item, rg.u.pilots.get(who)!.seatAt?.item, rg.u.persons.get(who)!.doc.hold?.item]]));
    const hers = which === 'first' ? seats[1]! : seats[0]!;
    const were = { ann: [hers, hers, hers], bob: [his, his, his] };
    expect(sits()).toEqual(were);
    const asked = ask(rg, 'ann');
    expect(ask(rg, 'bob', { kind: 'reply', proposalId: asked.proposalId!, accept: true })).toMatchObject({ ok: true });
    expect([clockOf(rg, 'ann'), clockOf(rg, 'bob')]).toEqual(['live', 'live']);
    await rg.fly(1);
    expect(sits()).toEqual(were);
  });
});

describe('who stands on something and takes their time ahead', () => {
  async function aboard(owner: string): Promise<Yard> {
    const y = await yard();
    const { rg } = y;
    link(rg, 'ann', 'bob');
    y.put(0, rg.u.liveTick(), [{ id: 'lander', owner, kind: 'lander', up: 1.67 }, { id: 'truck', owner: 'ann', kind: 'truck', up: ABOARD }]);
    rg.seat('ann', 'truck');
    await rg.fly(1);
    expect(inIslandOf(rg, 'truck')).toEqual(['lander', 'truck']);
    return y;
  }

  it('is told that a friend\'s lander does not come along, and is not dropped where it would be missing', async () => {
    const { rg, at } = await aboard('bob');
    const now = rg.u.liveTick();
    for (const request of [{ kind: 'jumpToTick', tick: now + 2 * DAY }, { kind: 'warpTo', tick: now + 2 * DAY }, { kind: 'setRate', warpIndex: 3 }] as const) {
      expect(ask(rg, 'ann', request), request.kind).toMatchObject({ ok: false, reason: expect.stringMatching(/^You stand on bob's lander, which does not come along: move off it first$/) });
      await rg.fly(1);
    }
    expect(clockOf(rg, 'ann')).toBe('live');
    expect(at('truck').up).toBeCloseTo(ABOARD, 1);
  });

  it('goes with her own lander under her', async () => {
    const { rg, at } = await aboard('ann');
    expect(ask(rg, 'ann', { kind: 'jumpToTick', tick: rg.u.liveTick() + 2 * DAY })).toMatchObject({ ok: true });
    await rg.fly(3);
    expect(inIslandOf(rg, 'truck')).toEqual(['lander', 'truck']);
    expect(at('truck').up).toBeCloseTo(ABOARD, 1);
  });
});

describe('on foot', () => {
  it('she comes home with her truck beside her and the friend who walks there; what is a stranger\'s stays', async () => {
    const y = await yard();
    const { rg } = y;
    link(rg, 'ann', 'bob');
    const H = rg.u.liveTick() + 3 * DAY;
    y.put(0, H, [{ id: 'a', owner: 'ann', kind: 'truck' }]);
    y.put(15, H, [{ id: 's', owner: 'sam', kind: 'truck' }]);
    y.put(-300, H, [{ id: 'b', owner: 'bob', kind: 'truck' }]);
    const { clockId } = rg.seat('bob', 'b');
    await rg.fly(1);
    // (Ann has climbed out of hers.)
    rg.u.connect('ann', 'ANN');
    rg.u.pilots.get('ann')!.clockId = clockId;
    y.walks('ann', HALF + 2, clockId);
    y.walks('eve', HALF + 3, clockId);
    y.walks('cy', HALF + 4, clockId);
    link(rg, 'ann', 'eve');
    expect(ask(rg, 'ann')).toMatchObject({ ok: true, clockId: 'live' });
    expect(rg.u.pilots.get('ann')!.clockId).toBe('live');
    expect(rg.seen, 'her page is told').toContainEqual({ kind: 'seat', accountId: 'ann', vesselId: null, clockId: 'live' });
    expect(Object.fromEntries([...rg.u.persons.values()].map((p) => [p.doc.account, p.doc.clockId]))).toEqual({ ann: 'live', eve: 'live', cy: clockId, bob: clockId });
    expect(Math.abs(ahead(rg, 'a'))).toBeLessThan(1e-3);
    for (const id of ['s', 'b']) expect(ahead(rg, id), id).toBeCloseTo(3, 3);
    expect(clockOf(rg, 'bob')).not.toBe('live');
  });
});

describe('what she leaves behind ahead of the live clock', () => {
  /** Ann leaves her truck three days ahead, with Eve in the back of it. */
  async function leaves(awake: boolean): Promise<Yard> {
    const y = await yard();
    const { rg } = y;
    y.put(0, rg.u.liveTick() + 3 * DAY, [{ id: 'a', owner: 'ann', kind: 'truck' }]);
    const { clockId } = rg.seat('ann', 'a');
    y.walks('eve', 0, clockId);
    const eve = rg.u.persons.get('p-eve')!;
    eve.doc = { ...eve.doc, frame: { kind: 'part', craft: rg.u.vessel('a')!.crafts[0]!.craftId, part: 'box' }, p: v3.zero() };
    if (awake) {
      rg.u.connect('eve', 'EVE');
      rg.u.pilots.get('eve')!.clockId = clockId;
    } else eve.goneUpMs = rg.u.up;
    await rg.fly(1);
    rg.u.leave('ann');
    await rg.fly(1);
    return y;
  }

  it('comes home with whoever sleeps in it', async () => {
    const { rg } = await leaves(false);
    expect(Math.abs(ahead(rg, 'a'))).toBeLessThan(1e-3);
    expect(rg.u.persons.get('p-eve')!.doc.clockId).toBe('live');
  });

  it('not under somebody who is up and about in it', async () => {
    const { rg } = await leaves(true);
    expect(ahead(rg, 'a')).toBeCloseTo(3, 3);
  });
});

describe('what rests ahead of the live clock', () => {
  it('a mate who is five days ahead finds the truck of their crew an echo, while she drives it at home; home again they meet it', async () => {
    const y = await yard();
    const { rg } = y;
    rg.u.crews = crewsOf([{ format: 1, id: 'crew-1', name: 'Moon Crew', members: { ann: 'lead', bob: 'member' }, invited: {} }]);
    y.put(0, rg.u.liveTick(), [{ id: 'a', owner: 'crew-1', kind: 'truck' }]);
    y.put(12, rg.u.liveTick() + 5 * DAY, [{ id: 'b', owner: 'bob', kind: 'truck' }]);
    rg.seat('bob', 'b');
    await rg.fly(3);
    expect(inIslandOf(rg, 'b')).toEqual(['b']);
    const his = rg.u.clocks.get(rg.u.pilots.get('bob')!.clockId!)!;
    expect(viewOf(rg.u, rg.u.vessel('a')!, his, 'bob', rg.u.tickOf(his)).presence).toBe('projectedEcho');
    rg.seat('ann', 'a');
    await rg.fly(1);
    expect(clockOf(rg, 'ann')).toBe('live');
    expect(inIslandOf(rg, 'a')).toEqual(['a']);
    expect(ask(rg, 'bob')).toMatchObject({ ok: true });
    await rg.fly(1);
    expect(inIslandOf(rg, 'a')).toEqual(['a', 'b']);
  });

  it('her own things are as solid to her there as at home; a friend\'s are not', async () => {
    const y = await yard();
    const { rg } = y;
    link(rg, 'ann', 'bob');
    y.put(0, rg.u.liveTick(), [{ id: 'a', owner: 'ann', kind: 'truck' }]);
    y.put(12, rg.u.liveTick(), [{ id: 'hers', owner: 'ann', kind: 'container' }]);
    y.put(-12, rg.u.liveTick(), [{ id: 'his', owner: 'bob', kind: 'container' }]);
    rg.seat('ann', 'a');
    await rg.fly(1);
    expect(inIslandOf(rg, 'a')).toEqual(['a', 'hers', 'his']);
    expect(ask(rg, 'ann', { kind: 'jumpToTick', tick: rg.u.liveTick() + 2 * DAY })).toMatchObject({ ok: true });
    await rg.fly(2);
    expect(inIslandOf(rg, 'a')).toEqual(['a', 'hers']);
    expect(Math.abs(ahead(rg, 'his'))).toBeLessThan(1e-3);
  });

  it('the truck a friend came there in with her is still there for her when he has left it', async () => {
    const y = await yard();
    const { rg } = y;
    link(rg, 'ann', 'bob');
    y.put(0, rg.u.liveTick() + 2 * DAY, [{ id: 'a', owner: 'ann', kind: 'truck' }]);
    y.put(12, rg.u.liveTick() + 2 * DAY, [{ id: 'b', owner: 'bob', kind: 'truck' }]);
    const { clockId } = rg.seat('ann', 'a');
    rg.seat('bob', 'b', clockId);
    await rg.fly(1);
    rg.u.leave('bob');
    await rg.fly(15);
    expect(rg.u.vessel('b')).toMatchObject({ status: 'passive' });
    expect(ahead(rg, 'b')).toBeCloseTo(2, 3);
    expect(inIslandOf(rg, 'a')).toEqual(['a', 'b']);
  });

  it('the truck of her crew that she took to a mate\'s time and got out of is there for her when she sits in her own beside it', async () => {
    const y = await yard();
    const { rg } = y;
    rg.u.crews = crewsOf([{ format: 1, id: 'crew-1', name: 'Moon Crew', members: { ann: 'lead', bob: 'member' }, invited: {} }]);
    const H = rg.u.liveTick() + 2 * DAY;
    y.put(2000, H, [{ id: 'b', owner: 'bob', kind: 'truck' }]);
    y.put(0, rg.u.liveTick(), [{ id: 'crews', owner: 'crew-1', kind: 'truck' }]);
    y.put(12, H, [{ id: 'hers', owner: 'ann', kind: 'truck' }]);
    const { clockId } = rg.seat('bob', 'b');
    rg.seat('ann', 'crews');
    expect(ask(rg, 'ann', { kind: 'jumpToClock', clockId })).toMatchObject({ ok: true, clockId });
    await rg.fly(1);
    rg.u.leave('ann');
    await rg.fly(1);
    rg.seat('ann', 'hers', clockId);
    await rg.fly(2);
    expect(inIslandOf(rg, 'hers')).toEqual(['crews', 'hers']);
  });

  it('a friend who drops out beside her there and comes back is with her again, on one clock', async () => {
    const y = await yard();
    const { rg } = y;
    link(rg, 'ann', 'bob');
    const H = rg.u.liveTick() + 2 * DAY;
    y.put(0, H, [{ id: 'a', owner: 'ann', kind: 'truck' }]);
    y.put(12, H, [{ id: 'b', owner: 'bob', kind: 'truck' }]);
    const { clockId } = rg.seat('ann', 'a');
    rg.seat('bob', 'b', clockId);
    await rg.fly(2);
    rg.u.leave('bob');
    await rg.fly(20);
    expect(rg.seat('bob', 'b').clockId).toBe(clockId);
    await rg.fly(1);
    expect(inIslandOf(rg, 'a')).toEqual(['a', 'b']);
  });
});
