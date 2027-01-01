/** What stands about on a page: the world's own things at home, which no message tells of. */
import { describe, expect, it } from 'vitest';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { ServerMessage } from '@/core/contracts/wire';
import { Standing } from '@/sim/world/standing';
import { assembleVessel, vesselPartSnapshots } from '@/sim/vessel/public';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { createLocalSession } from '@/session';
import { library, profileOf, World } from '../../net/client/harness/world';
import { flatTerrain } from '../session/fixtures';
import { hillside, lab, DEG, PORT, R, type Lab } from './lab';

const TPS = 120;
const port = dirFromLatLon(PORT.lat * DEG, PORT.lon * DEG);
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** The body turns and travels; the pilot's craft hangs `up` metres over the port. */
function snapshot(ut: number, more: { up?: number; offset?: number; liveTick?: number; rate?: number; clockId?: string | null; vessels?: unknown[] } = {}): SimSnapshot {
  const body = { id: 'home', rRoot: { x: 1e9 + 3e4 * ut, y: -2e8, z: 5e7 }, qFixedToRoot: quat.fromAxisAngle(v3.normalize({ x: 0.1, y: 0.2, z: 1 }), 7e-5 * ut) };
  const own = { id: 'own', crafts: [{ id: 'own' }], parts: [], bodyId: 'home', rRoot: v3.add(body.rRoot, quat.rotate(body.qFixedToRoot, v3.scale(port, R + 40 + (more.up ?? 100)))), q: quat.identity() };
  return {
    ut, frame: { epoch: 0 }, time: { clockId: more.clockId === undefined ? 'c' : more.clockId, clockKind: more.offset === undefined ? 'live' : 'private', rate: more.rate ?? 1, offset: more.offset ?? 0, liveTick: more.liveTick ?? ut * TPS - (more.offset ?? 0) },
    bodies: [body], vessels: [own, ...(more.vessels ?? [])], followedVesselId: 'own',
  } as unknown as SimSnapshot;
}

/** A page: `loaded` says whether the ground at a point is there at full detail; what it asks for comes when `arrive` is called. */
function page(l: Lab, loaded: (dir: Vec3) => boolean = () => true, lost = '') {
  const asked: { slot: string; dir: Vec3 }[] = [];
  const held = new Map<string, Vec3>();
  const coming: (() => void)[] = [];
  const near = (dir: Vec3): boolean => [...held.values()].some((d) => v3.dist(d, dir) * R < 30);
  const terrain = {
    residency: (_body: string, dir: Vec3) => ({ complete: loaded(dir) || near(dir) }),
    heightAt: (_body: string, dir: Vec3) => hillside(dir),
    loadDisc: (_body: string, dir: Vec3, _radius: number, slot: string) => {
      asked.push({ slot, dir });
      return new Promise((resolve) => coming.push(() => {
        if (!slot.includes(lost || '?')) held.set(slot, dir);
        resolve({ ok: held.has(slot) });
      }));
    },
    release: (slot: string) => void held.delete(slot),
  } as unknown as TerrainProvider;
  const standing = new Standing({ defs: l.defs, terrain, slot: (entry, k) => l.slots.get(`${entry}/${k}`) ?? null });
  const names = (s: SimSnapshot): string[] => standing.at(s).map((t) => t.craft).sort();
  return { standing, names, asked, held, arrive: async () => { for (const go of coming.splice(0)) go(); await flush(); } };
}

const ALL = ['carts-aboard#0', 'carts-aboard#1', 'carts-aboard#2', 'carts-ashore#0', 'carts-ashore#1', 'dinghy-1#0', 'ferry-1#0', 'hopper-1#0'];

/** How far a standing thing is from where the server's formula has it at a tick, m and as the sine of half an angle. */
function errorOf(l: Lab, s: SimSnapshot, t: ReturnType<Standing['at']>[number], tick: number): number {
  const [entry, k] = t.craft.split('#') as [string, string];
  const home = l.roster.homeInBody(entry, Number(k), tick)!;
  const body = s.bodies[0]!;
  const p = quat.rotateInv(body.qFixedToRoot, v3.sub(t.poseRoot.p, body.rRoot));
  const q = quat.mul(quat.conj(quat.mul(body.qFixedToRoot, home.q)), t.poseRoot.q);
  return Math.max(v3.dist(p, home.p), Math.hypot(q.x, q.y, q.z) * 10);
}

describe('what stands about', () => {
  it('everything at home is there, where the server has it at that moment, whatever its body does', () => {
    const l = lab();
    const p = page(l);
    for (const ut of [1000, 1000.0123, 4321.5]) {
      const s = snapshot(ut);
      const things = p.standing.at(s);
      expect(things.map((t) => t.craft).sort()).toEqual(ALL);
      for (const t of things) expect(errorOf(l, s, t, ut * TPS), t.craft).toBeLessThan(1e-5);
    }
  });

  it('whoever runs ahead of the world sees its ships where they are now, and they do not tremble when their clock is read a step late', () => {
    const l = lab();
    const p = page(l);
    const offset = 600 * TPS;
    for (const waver of [0, 0.7, -0.9]) {
      const s = snapshot(5000, { offset: offset + waver, liveTick: 5000 * TPS - offset });
      const ferry = p.standing.at(s).find((t) => t.craft === 'ferry-1#0')!;
      expect(errorOf(l, s, ferry, 5000 * TPS - offset)).toBeLessThan(1e-5);
    }
  });

  it('a pilot whose clock leaves the live one, and comes back to it, sees no ship jump', () => {
    const l = lab();
    const p = page(l);
    // The page draws the live clock 15 ticks ahead of the server; for three seconds the pilot has a clock of their own at half the speed.
    const [LEAD, FRAMES] = [15, 180];
    let mine = 0;
    let before: Vec3 | null = null;
    const steps: number[] = [];
    for (let i = 0; i < 3 * FRAMES; i++) {
      const liveTick = 5000 * TPS + 2 * i;
      const live = i < FRAMES || i >= 2 * FRAMES;
      mine = live ? liveTick + LEAD : mine + 1;
      const s = snapshot(mine / TPS, live ? { liveTick } : { liveTick, offset: mine - liveTick, rate: 0.5 });
      const ferry = p.standing.at(s).find((t) => t.craft === 'ferry-1#0')!;
      if (i % FRAMES === FRAMES - 1) expect(errorOf(l, s, ferry, live ? mine : liveTick), `frame ${i}`).toBeLessThan(1e-5);
      const at = quat.rotateInv(s.bodies[0]!.qFixedToRoot, v3.sub(ferry.poseRoot.p, s.bodies[0]!.rRoot));
      if (before) steps.push(v3.dist(at, before));
      before = at;
    }
    expect(Math.min(...steps)).toBeGreaterThan(steps[0]! * 0.8);
    expect(Math.max(...steps)).toBeLessThan(steps[0]! * 1.2);
  });

  it('while a page has lost its clocks the ships wait where they are', () => {
    const l = lab();
    const p = page(l);
    const [ut, offset] = [5000, 600 * TPS];
    const at = (s: SimSnapshot): number => errorOf(l, s, p.standing.at(s).find((t) => t.craft === 'ferry-1#0')!, ut * TPS - offset);
    expect(at(snapshot(ut, { offset }))).toBeLessThan(1e-5);
    // (Without a clock a page takes its own time for the world's.)
    expect(at(snapshot(ut + 0.1, { offset: 0, clockId: null }))).toBeLessThan(1e-5);
  });

  it('a ship on her route says when she is there, by the world\'s clock, and how she has come', () => {
    const l = lab();
    const s = snapshot(5000, { offset: 600 * TPS, liveTick: 4400 * TPS });
    const things = page(l).standing.at(s);
    expect(things.flatMap((t) => (t.sails ? [t.craft] : []))).toEqual(['ferry-1#0']);
    const ship = things.find((t) => t.sails)!;
    const { ut, came } = ship.sails!;
    expect(errorOf(l, s, ship, ut * TPS)).toBeLessThan(1e-5);
    expect(ut).toBeCloseTo(4400, 3);
    expect(ut - came.at(-1)!.ut).toBeGreaterThan(600);
    for (const c of came) expect(v3.dist(c.p, l.roster.homeInBody('ferry-1', 0, c.ut * TPS)!.p)).toBeLessThan(1e-5);
  });

  it('to whoever runs the time faster the ships go on evenly, from the first moment on', () => {
    const l = lab();
    const p = page(l);
    for (let i = 0; i < 180; i++) {
      // Twice as fast: a second ahead after a second, told in whole steps of their clock.
      const liveTick = 5000 * TPS + 1.99 * i;
      const mine = 5000 * TPS + 2 * 1.99 * i;
      const s = snapshot(mine / TPS, { offset: Math.ceil(mine) - liveTick, liveTick, rate: 2 });
      const ferry = p.standing.at(s).find((t) => t.craft === 'ferry-1#0')!;
      expect(errorOf(l, s, ferry, liveTick), `frame ${i}`).toBeLessThan(1e-5);
    }
  });

  it('what somebody takes stands there until it is here as a vessel, and not for long if it never comes', () => {
    const l = lab();
    const p = page(l);
    const taken = (ut: number, there = false): boolean[] => {
      const names = p.names(snapshot(ut, { vessels: there ? [{ id: 'v9', crafts: [{ id: 'carts-ashore#0' }], parts: [], bodyId: 'home', rRoot: v3.zero(), q: quat.identity() }] : [] }));
      return [names.includes('carts-ashore#0'), names.includes('carts-aboard#0')];
    };
    for (const ut of [990, 1000]) expect(taken(ut)).toEqual([true, true]);
    l.slots.set('carts-ashore/0', { entry: 'carts-ashore', k: 0, n: 0, state: 'out', sinceUpMs: 0 });
    // (And what a ship carries stays aboard while she is on her way here as the vessel she is now.)
    l.slots.set('ferry-1/0', { entry: 'ferry-1', k: 0, n: 0, state: 'out', sinceUpMs: 0 });
    expect(taken(1000.1)).toEqual([true, true]);
    expect(taken(1000.4)).toEqual([true, true]);
    expect(taken(1000.5, true)).toEqual([false, true]);
    expect(taken(1000.6)).toEqual([false, true]);
    expect(taken(1010)).toEqual([false, false]);
    expect(taken(1010.1)).toEqual([false, false]);
  });

  it('what was taken long ago does not stay for a while on a page that has just opened and has not been told yet', () => {
    const l = lab();
    const p = page(l);
    const out = { entry: 'carts-ashore', k: 0, n: 0, state: 'out', sinceUpMs: 0 } as const;
    const seen = (ut: number): boolean => p.names(snapshot(ut)).includes('carts-ashore#0');
    seen(1000);
    l.slots.set('carts-ashore/0', out);
    expect(seen(1000.1)).toBe(false);
  });

  it('what is out or lost does not stand at home, and what is there as a vessel is not there twice', () => {
    const l = lab();
    l.slots.set('carts-ashore/0', { entry: 'carts-ashore', k: 0, n: 0, state: 'out', sinceUpMs: 0 });
    l.slots.set('hopper-1/0', { entry: 'hopper-1', k: 0, n: 0, state: 'away', sinceUpMs: 0 });
    const taken = { id: 'dinghy-1#0', crafts: [{ id: 'dinghy-1#0' }], parts: [], rRoot: v3.zero() };
    expect(page(l).names(snapshot(1000, { vessels: [taken] }))).toEqual(ALL.filter((id) => !['carts-ashore#0', 'hopper-1#0', 'dinghy-1#0'].includes(id)));
  });

  it('a ship that somebody sails carries what stands on her deck, wherever she is drawn', () => {
    const l = lab();
    l.slots.set('ferry-1/0', { entry: 'ferry-1', k: 0, n: 0, state: 'out', sinceUpMs: 0 });
    const at = snapshot(1000).vessels[0]!.rRoot;
    const ferry = { id: 'v7', crafts: [{ id: 'ferry-1#0' }], parts: vesselPartSnapshots(assembleVessel(l.defs, 'ferry', { craft: { craftId: 'ferry-1#0', ownerId: null, name: '', joinedTick: 0 } })), bodyId: 'home', rRoot: v3.add(at, { x: 300, y: 0, z: 0 }), q: quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, 1) };
    const things = page(l).standing.at(snapshot(1000, { vessels: [ferry] }));
    const cart = things.find((t) => t.craft === 'carts-aboard#0')!;
    const home = l.roster.homePose('carts-aboard', 0, 0)!;
    expect(v3.dist(cart.poseRoot.p, v3.add(ferry.rRoot, quat.rotate(ferry.q, home.p)))).toBeLessThan(1e-6);
    expect(things.filter((t) => t.craft.startsWith('carts-aboard'))).toHaveLength(3);
  });

  it('what stands on ground that is not in is not shown at a guess: its ground is fetched, one thing after another, and let go of, also while the clock is held', async () => {
    const l = lab();
    const p = page(l, () => false);
    const wheels = ['carts-ashore#0', 'carts-ashore#1', 'hopper-1#0', 'dinghy-1#0'];
    let ut = 1000;
    expect(p.names(snapshot(ut))).toEqual(ALL.filter((id) => !wheels.includes(id)));
    p.names(snapshot(++ut));
    expect(p.asked).toHaveLength(1);
    for (let i = 0; i < wheels.length; i++) {
      await p.arrive();
      expect(p.names(snapshot(ut))).toHaveLength(ALL.length - wheels.length + i + 1);
    }
    expect([p.asked.length, p.held.size]).toEqual([wheels.length, 0]);
  });

  it('ground that cannot be had keeps one thing away and no other', async () => {
    const l = lab();
    const p = page(l, () => false);
    p.names(snapshot(1000));
    const nearest = p.asked[0]!.slot;
    const other = page(l, () => false, nearest);
    let names: string[] = [];
    for (let i = 0; i < 6; i++) {
      names = other.names(snapshot(1000 + i));
      await other.arrive();
    }
    expect(names).toHaveLength(ALL.length - 1);
    expect(other.asked.filter((a) => a.slot === nearest)).toHaveLength(1);
    other.names(snapshot(1030));
    expect(other.asked.filter((a) => a.slot === nearest)).toHaveLength(2);
  });

  it('from so far away that it is no dot a thing is not there, and no ground is fetched for it; coming nearer it is', async () => {
    const l = lab();
    const p = page(l, () => false);
    expect(p.names(snapshot(1000, { up: 2e6 }))).toEqual([]);
    expect(p.asked).toEqual([]);
    expect(p.names(snapshot(1001, { up: 1000 }))).toContain('ferry-1#0');
    expect(p.asked).toHaveLength(1);
  });

  it('who has been far away finds on the way down, at every moment, what a page finds that has just opened there: what was brought home meanwhile, and not what was taken', () => {
    const l = lab();
    const p = page(l);
    l.slots.set('dinghy-1/0', { entry: 'dinghy-1', k: 0, n: 0, state: 'away', sinceUpMs: 0 });
    for (const ut of [1000, 1001]) expect(p.names(snapshot(ut, { up: 3e6 }))).toEqual([]);
    l.slots.set('dinghy-1/0', { entry: 'dinghy-1', k: 0, n: 4, state: 'home', sinceUpMs: 0 });
    l.slots.set('hopper-1/0', { entry: 'hopper-1', k: 0, n: 0, state: 'out', sinceUpMs: 0 });
    const counts = new Set<number>();
    for (let i = 0; i <= 200; i++) {
      const s = snapshot(1004 + i / 30, { up: 3e6 * (100 / 3e6) ** (i / 200) });
      const things = p.standing.at(s);
      expect(things, `step ${i}`).toEqual(page(l).standing.at(s));
      counts.add(things.length);
    }
    expect(p.names(snapshot(1020))).toEqual([...ALL.filter((id) => !['dinghy-1#0', 'hopper-1#0'].includes(id)), 'dinghy-1#4'].sort());
    expect(counts.size, 'one came into sight after the other').toBeGreaterThan(3);
    l.slots.set('hopper-1/0', { entry: 'hopper-1', k: 0, n: 3, state: 'home', sinceUpMs: 0 });
    expect(p.names(snapshot(1020.1)), 'brought home while they look on').toContain('hopper-1#3');
  });

  it('whoever practises alone has them too, where the formula of the world has them', async () => {
    const defs = await library();
    const sim = createLocalSession(defs, Object.values(defs.scenarios).find((x) => x.start.kind === 'pad')!.id, { terrain: flatTerrain(defs) });
    await sim.ready;
    for (const s of [sim.snapshot(), sim.peek()]) {
      const off = s.standing!.flatMap((t) => {
        const home = sim.directory.roster.find(t.craft)!;
        const at = sim.directory.roster.homeInBody(home.entry, home.k, s.ut * TPS);
        const body = s.bodies.find((b) => b.id === t.body)!;
        return at ? [v3.dist(v3.add(body.rRoot, quat.rotate(body.qFixedToRoot, at.p)), t.poseRoot.p)] : [];
      });
      expect(off.length).toBeGreaterThan(1);
      expect(Math.max(...off)).toBeLessThan(1e-3);
    }
    sim.dispose();
  });

  it('a page at a launch pad has the ships of its server where the server has them, and one less as soon as it is told so', async () => {
    const defs = await library();
    const pad = Object.values(defs.scenarios).find((x) => x.start.kind === 'pad')!.id;
    const world = await World.create({ scenario: pad, defs });
    const craft = await world.server.addScenarioCraft(pad, 'ann');
    const bot = world.addBot('ann', profileOf('rtt50', 3));
    await world.seat(bot, craft.vesselId);
    await world.run(2);
    const { roster } = world.server.u;
    const s = bot.session.snapshot();
    const ships = (s.standing ?? []).flatMap((t) => {
      const slot = roster.find(t.craft)!;
      const at = roster.homeInBody(slot.entry, slot.k, s.ut * TPS - (s.time.clockKind === 'live' ? 0 : s.time.offset));
      const body = s.bodies.find((b) => b.id === t.body)!;
      return at ? [{ craft: t.craft, slot, off: v3.dist(v3.add(body.rRoot, quat.rotate(body.qFixedToRoot, at.p)), t.poseRoot.p) }] : [];
    });
    expect(ships.length).toBeGreaterThan(1);
    for (const { craft, off } of ships) expect(off, craft).toBeLessThan(1e-3);
    const { craft: gone, slot } = ships[ships.length - 1]!;
    (bot.line as unknown as { receive(m: ServerMessage): void }).receive({ type: 'worldThings', seq: 2 ** 40, slots: [{ ...slot, state: 'away' }] });
    await world.run(0.1);
    const now = bot.session.snapshot().standing!.map((t) => t.craft);
    expect([now.includes(gone), now.length]).toEqual([false, s.standing!.length - 1]);
  }, 60_000);
});
