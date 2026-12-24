/** How long a thing is kept: whose it is on which day, what goes at its date, what a full universe takes, and how much one account may have. Wall time; every number a field of the rules. */
import { describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { WORLD_OWNER } from '@/core/contracts/ids';
import type { Crew } from '@/core/contracts/things';
import { fixedPosition } from '@/sim/frames/bodyFrames';
import { crewsOf, editCraft, may, type Deed } from '@/universe/access';
import { anchorCraft, expiryOf, isClaimable, placeRefusal, slotRefusal, slotsUsed, takeOver } from '@/universe/keep';
import { MemoryStorage } from '@/universe/memory';
import { admitLaunch, padsOf } from '@/universe/pads';
import { restoreUniverse } from '@/universe/universe';
import { EPOCH, LIGHT_FACTS, TPS, at, beside, circular, coast, craft, debris, fly, pick, rig, rulesWith, ship, type Rig } from './fixtures';
import { FERRY, hostRig } from './hostRig';
import { place, stand } from './parked';

const HOUR = 3600;
const DAY = 24 * HOUR;
const { expiry: E } = DEFAULT_UNIVERSE_RULES;

/** Time passes, and whoever answers next sweeps first. */
function later(rg: Rig, seconds: number): { vesselId: string; reason: string }[] {
  rg.time.advance(seconds * 1000);
  rg.u.run();
  return rg.u.sweep().removed;
}

/** They come for a minute and close the page. */
function visit(rg: Rig, ...accounts: string[]): void {
  for (const a of accounts) rg.u.connect(a, a.toUpperCase());
  rg.wait(60);
  for (const a of accounts) rg.u.socketLost(a);
  rg.wait(rg.u.rules.disconnect.reconnectGrace + 1);
}

/** A craft that stands on the ground of the moon. */
function parked(rg: Rig, id: string, owner: string | null, north = 0, vehicleId = 'jeep', east = 0): void {
  const { latitude, longitude } = place(rg, north, east);
  rg.u.addPassive({ id, kind: 'ship', crafts: [craft(id, owner, { vehicleId })], tick: rg.u.liveTick(), bodyId: rg.moon, landed: true, r: { x: latitude, y: longitude, z: 0 }, v: { x: 0, y: 0, z: 0 }, radius: 2, massKg: 900 });
}

const ownerOf = (rg: Rig, id: string): string | null | undefined => rg.u.vessels.get(id)?.crafts[0]!.ownerId;
/** May they do this with it? */
const allowed = (rg: Rig, who: string, deed: Deed, id: string): boolean => {
  const rec = rg.u.vessel(id)!;
  return may(rg.u, who, deed, rec, rec.crafts[0]!);
};
const orbit = (rg: Rig, i: number) => circular(rg.mu, 8_000_000 + i * 40_000, 0.3, i);
const crew = (id: string, ...members: string[]): Crew => ({ format: 1, id, name: id, members: Object.fromEntries(members.map((m) => [m, 'member' as const])), invited: {} });

/** The server was down for a while. */
function down(rg: Rig, seconds: number): void {
  rg.u.flush(true);
  const stored = rg.storage.read()!;
  rg.time.down(seconds * 1000);
  const storage = new MemoryStorage(Infinity, stored);
  const { crews } = rg.u;
  rg.u = restoreUniverse({ defs: rg.defs, system: rg.system, rules: rg.u.rules, time: rg.time, storage, epochTick: EPOCH }, stored);
  rg.storage = storage;
  rg.u.crews = crews;
  rg.u.restarted(false);
}

describe('a rover somebody left', () => {
  /** Ann leaves it and is not seen for `days`. */
  const left = async (days: number): Promise<Rig> => {
    const rg = await rig();
    parked(rg, 'rover', 'ann');
    visit(rg, 'ann');
    for (let d = 0; d < days; d++) expect(later(rg, DAY)).toEqual([]);
    rg.u.connect('eve', 'EVE');
    return rg;
  };

  it('is theirs on day 179, and nobody else may take it', async () => {
    const rg = await left(179);
    expect(rg.u.attach('eve', 'rover').ok).toBe(false);
    expect(allowed(rg, 'eve', 'tow', 'rover')).toBe(false);
    expect(ownerOf(rg, 'rover')).toBe('ann');
  });

  it('is on day 181 whoever\'s takes it first: it is on their quota then, and its owner is told', async () => {
    const rg = await left(181);
    expect(allowed(rg, 'eve', 'tow', 'rover')).toBe(true);
    expect(rg.u.attach('eve', 'rover').ok).toBe(true);
    expect(ownerOf(rg, 'rover')).toBe('eve');
    expect([slotsUsed(rg.u, 'ann'), slotsUsed(rg.u, 'eve')]).toEqual([0, 1]);
    rg.u.connect('ann', 'ANN');
    expect(rg.u.attach('ann', 'rover').ok).toBe(false);
    expect(rg.u.removedWhileAway('ann')).toMatchObject([{ craftId: 'rover', reason: 'expired', boardable: false }]);
  });

  it('is simply theirs again when they are back on day 182 before anybody took it', async () => {
    const rg = await left(181);
    rg.wait(DAY);
    rg.u.connect('ann', 'ANN');
    expect(rg.u.attach('eve', 'rover').ok).toBe(false);
    expect(rg.u.removedWhileAway('ann')).toEqual([]);
    expect(rg.u.attach('ann', 'rover').ok).toBe(true);
    expect(ownerOf(rg, 'rover')).toBe('ann');
  });

  it('stays its owner\'s when who wanted it has no place for one more', async () => {
    const rg = await left(181);
    for (let i = 0; i < E.shipSlots; i++) ship(rg, `eves-${i}`, 'eve', orbit(rg, i));
    expect(rg.u.attach('eve', 'rover')).toMatchObject({ ok: false, reason: expect.stringMatching(/ship slots are in use/) });
    expect(ownerOf(rg, 'rover')).toBe('ann');
    visit(rg, 'ann');
    expect(rg.u.removedWhileAway('ann')).toEqual([]);
  });

  it('is never removed for its age', async () => {
    const rg = await left(181);
    for (let y = 0; y < 5; y++) expect(later(rg, 365 * DAY)).toEqual([]);
    rg.u.connect('ann', 'ANN');
    expect(rg.u.attach('ann', 'rover').ok).toBe(true);
  });
});

describe('what a visit keeps', () => {
  it('a town whose crew looks in once a year stands after ten years, and is anybody\'s a year after the last of them', async () => {
    const rg = await rig();
    rg.u.crews = crewsOf([crew('crew-1', 'ann', 'bob')]);
    const structure = Object.values(rg.defs.vehicles).find((v) => v.kind === 'structure')!.id;
    const town = Array.from({ length: 12 }, (_, i) => `module-${i}`);
    town.forEach((id, i) => parked(rg, id, 'crew-1', i * 30, structure));
    for (let year = 0; year < 10; year++) {
      // (One of them, in turn.)
      visit(rg, year % 2 ? 'ann' : 'bob');
      for (let week = 0; week < 52; week++) expect(later(rg, 7 * DAY)).toEqual([]);
      expect(town.map((id) => allowed(rg, 'eve', 'part', id))).toEqual(town.map(() => false));
    }
    expect(town.map((id) => ownerOf(rg, id))).toEqual(town.map(() => 'crew-1'));
    expect(allowed(rg, 'ann', 'part', town[0]!)).toBe(true);
    expect(later(rg, 3 * DAY)).toEqual([]);
    expect(town.every((id) => rg.u.vessels.has(id) && allowed(rg, 'eve', 'part', id))).toBe(true);
  }, 60_000);

  it('everything an owner has at once, and only the account is written for it', async () => {
    const rg = await rig();
    for (let i = 0; i < 20; i++) ship(rg, `s${i}`, 'ann', orbit(rg, i));
    visit(rg, 'ann');
    later(rg, 170 * DAY);
    rg.u.flush(true);
    rg.storage.batches.length = 0;
    visit(rg, 'ann');
    rg.u.flush(true);
    expect(rg.storage.writes('account').some((w) => w.accountId === 'ann')).toBe(true);
    expect(rg.storage.writes('vessel')).toEqual([]);
    later(rg, 170 * DAY);
    expect(Array.from({ length: 20 }, (_, i) => isClaimable(rg.u, rg.u.vessel(`s${i}`)!))).not.toContain(true);
  });

  it('an assembly as a whole, by whichever owner aboard is seen', async () => {
    const rg = await rig();
    const station = ship(rg, 'station', 'old', circular(rg.mu, 7_000_000));
    rg.u.unindexOwners(station);
    station.crafts.push(craft('ferry', 'new', { joinedTick: station.crafts[0]!.joinedTick + 500 }));
    rg.u.indexOwners(station);
    visit(rg, 'old');
    expect(anchorCraft(rg.u, station)!.craftId).toBe('station');
    for (let half = 0; half < 6; half++) {
      visit(rg, 'new');
      later(rg, 180 * DAY);
      expect(allowed(rg, 'eve', 'part', 'station')).toBe(false);
    }
    expect(station.crafts.map((c) => c.ownerId)).toEqual(['old', 'new']);
    // The helm is with who is still seen.
    expect(anchorCraft(rg.u, station)!.craftId).toBe('ferry');
    expect(expiryOf(rg.u, station)).toMatchObject({ rule: 'structureRetention', protectedBy: 'NEW' });
    later(rg, 186 * DAY);
    expect(allowed(rg, 'eve', 'part', 'station')).toBe(true);
    expect(rg.u.vessel('station')!.crafts).toHaveLength(2);
  });

  it('what is the world\'s is kept without anybody', async () => {
    const rg = await rig();
    parked(rg, 'cart', WORLD_OWNER);
    for (let y = 0; y < 3; y++) expect(later(rg, 365 * DAY)).toEqual([]);
    expect(ownerOf(rg, 'cart')).toBe(WORLD_OWNER);
    expect(isClaimable(rg.u, rg.u.vessel('cart')!)).toBe(false);
    // What is left of one that broke is cleared away like anybody's.
    debris(rg, 'crushed', orbit(rg, 0), undefined, WORLD_OWNER);
    debris(rg, 'crushed.wheel', orbit(rg, 1), undefined, WORLD_OWNER);
    expect(later(rg, E.wreckRetention + DAY).map((r) => r.vesselId)).toEqual(['crushed', 'crushed.wheel']);
  });
});

describe('a week in which the server is down', () => {
  it('costs nobody anything: not a rover on its last day, nor a wreck, nor a stage dropped before it', async () => {
    const rg = await rig();
    parked(rg, 'rover', 'ann');
    visit(rg, 'ann');
    later(rg, 179 * DAY + 12 * HOUR);
    debris(rg, 'gone', orbit(rg, 0), undefined, 'bob');
    debris(rg, 'gone.stage', orbit(rg, 1), undefined, 'bob');
    down(rg, 7 * DAY);
    expect(rg.u.sweep().removed).toEqual([]);
    rg.u.connect('eve', 'EVE');
    expect(rg.u.attach('eve', 'rover').ok).toBe(false);
    // Each goes on for as long as it had.
    expect(later(rg, E.debrisRetention - HOUR)).toEqual([]);
    expect(later(rg, 2 * HOUR)).toEqual([{ vesselId: 'gone.stage', reason: 'expired' }]);
    later(rg, 12 * HOUR);
    expect(rg.u.attach('eve', 'rover').ok).toBe(true);
    expect(later(rg, 6 * DAY)).toEqual([]);
    expect(later(rg, DAY)).toEqual([{ vesselId: 'gone', reason: 'expired' }]);
  });
});

describe('what goes at its date', () => {
  it('a stage two hours after it was dropped, what is left of a ship after a week, and nothing somebody put down', async () => {
    const rg = await rig();
    debris(rg, 'ship', orbit(rg, 0), undefined, 'ann');
    debris(rg, 'ship.tank', orbit(rg, 1), undefined, 'ann');
    debris(rg, 'bolt', orbit(rg, 2));
    // A light thing without a command part, whole: a container somebody carried out.
    const whole = Object.values(rg.defs.vehicles).find((v) => !v.parts.some((p) => rg.defs.parts[p.def]!.modules.some((m) => m.type === 'command')));
    if (whole) rg.u.addPassive({ id: 'box', kind: 'ship', crafts: [craft('box', 'ann', { vehicleId: whole.id, command: false })], tick: rg.u.liveTick(), bodyId: rg.moon, landed: true, r: { x: 0.1, y: 0.2, z: 0 }, v: { x: 0, y: 0, z: 0 }, radius: 0.5, massKg: rg.u.rules.contact.fragmentMassLimit / 2 });
    expect(later(rg, E.debrisRetention - 60)).toEqual([]);
    expect(later(rg, 120).map((r) => r.vesselId)).toEqual(['bolt', 'ship.tank']);
    expect(later(rg, E.wreckRetention - E.debrisRetention - HOUR)).toEqual([]);
    expect(later(rg, 2 * HOUR)).toEqual([{ vesselId: 'ship', reason: 'expired' }]);
    later(rg, 100 * DAY);
    expect(rg.u.vessels.has('box')).toBe(whole !== undefined);
  });

  it('a stage that stayed beside its ship for three hours is kept for two hours from when they part', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    const off = { x: 50, y: 0, z: 0 };
    ship(rg, 'a', 'ann', s);
    fly(rg, 'ann', 'a');
    const island = rg.u.islandOf('a')!;
    rg.u.born(island.id, { id: 'a~tank', kind: 'debris', crafts: [craft('a.tank', 'ann', { command: false })], bodyId: rg.earth, landed: false, r: beside(s, off).r, v: s.v, radius: 2, massKg: 800 });
    rg.time.advance(3 * HOUR * 1000);
    const now = rg.u.liveTick();
    rg.u.report(island.id, island.epoch, now, [at('a', rg.earth, coast(rg, s, island.tick, now)), at('a~tank', rg.earth, coast(rg, beside(s, off), island.tick, now))]);
    expect(rg.u.toPassive('a~tank')).toBe(true);
    expect(rg.u.sweep().removed).toEqual([]);
    expect(later(rg, E.debrisRetention - 60)).toEqual([]);
    expect(later(rg, 120)).toEqual([{ vesselId: 'a~tank', reason: 'expired' }]);
  });

  it('the oldest pieces of an account that leaves more than its share, and of a body with more than anybody\'s', async () => {
    const rg = await rig(rulesWith({ expiry: { unownedPerSoi: 5 } }));
    for (let i = 0; i < E.debrisPerAccount + 2; i++) {
      debris(rg, `a.${String(i).padStart(2, '0')}`, orbit(rg, i), undefined, 'ann');
      rg.time.advance(1000);
    }
    for (let i = 0; i < 8; i++) {
      debris(rg, `u${i}`, orbit(rg, 40 + i));
      rg.time.advance(1000);
    }
    expect(rg.u.sweep().removed.map((r) => [r.vesselId, r.reason])).toEqual(['a.00', 'a.01', 'u0', 'u1', 'u2'].map((id) => [id, 'limit']));
  });

  it('a splinter that nobody is near a minute after it broke off, and whatever leaves the system', async () => {
    const rg = await rig(rulesWith({ expiry: { lostDistance: 50_000_000 } }));
    const s = circular(rg.mu, 30_000_000);
    ship(rg, 'a', 'ann', s);
    fly(rg, 'ann', 'a');
    const island = rg.u.islandOf('a')!;
    const off = beside(s, { x: 50, y: 0, z: 0 });
    const joinedTick = rg.u.liveTick() - (rg.u.rules.contact.fragmentLifetime + 1) * TPS;
    for (const [id, massKg] of [['a~chip', rg.u.rules.contact.fragmentMassLimit - 1], ['a~stage', 4000]] as const) {
      rg.u.born(island.id, { id, kind: 'debris', crafts: [craft(id.replace('~', '.'), 'ann', { command: false, parent: 'a', joinedTick })], bodyId: rg.earth, landed: false, ...off, radius: 1, massKg });
      rg.u.report(island.id, island.epoch, island.tick, [at(id, rg.earth, off)]);
      rg.u.toPassive(id);
    }
    expect([rg.u.vessels.has('a~chip'), rg.u.vessels.has('a~stage')]).toEqual([false, true]);
    const root = rg.system.body(rg.system.rootId);
    const out = Math.max(60_000_000, 3 * root.radius);
    const away = (radius: number, k: number) => {
      const c = circular(root.mu, radius);
      return { r: c.r, v: { x: c.v.x * k, y: c.v.y * k, z: c.v.z * k } };
    };
    for (const [id, k] of [['bound', 1], ['far', 1.6]] as const)
      rg.u.addPassive({ id, kind: 'debris', crafts: [craft(id, null, { command: false })], tick: rg.u.liveTick(), bodyId: rg.system.rootId, landed: false, ...away(out, k), radius: 2, massKg: 500 }, 'live');
    expect(rg.u.sweep().removed).toEqual([{ vesselId: 'far', reason: 'lost' }]);
    rg.u.report(island.id, island.epoch, island.tick, [at('a', rg.system.rootId, away(out + 10_000_000, 1.6))]);
    expect(rg.u.vessels.has('a')).toBe(false);
    expect(pick(rg.effects(), 'removed')).toContainEqual(expect.objectContaining({ vesselId: 'a', reason: 'lost' }));
  });

  it('a piece that comes out of the air at a speed nothing has: the server does not look for where it would go', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    ship(rg, 'a', 'ann', s);
    fly(rg, 'ann', 'a');
    const island = rg.u.islandOf('a')!;
    const off = beside(s, { x: 50, y: 0, z: 0 });
    rg.u.born(island.id, { id: 'a~tank', kind: 'debris', crafts: [craft('a.tank', 'ann', { command: false, parent: 'a' })], bodyId: rg.earth, landed: false, ...off, radius: 2, massKg: 800 });
    expect(rg.u.toReduced('a~tank')).toBe(true);
    const at = rg.u.liveTick();
    rg.u.reportReduced('a~tank', at, { bodyId: rg.earth, landed: false, r: off.r, v: { x: 8e15, y: 6e15, z: 0 } }, true);
    rg.wait(60);
    expect(rg.u.vessels.has('a~tank')).toBe(false);
    expect(pick(rg.effects(), 'removed')).toContainEqual(expect.objectContaining({ vesselId: 'a~tank', reason: 'lost' }));
  });

  it('nothing that is flown, and what somebody has reserved only when it is let go', async () => {
    const rg = await rig(rulesWith({ expiry: { craftRetention: 600, debrisRetention: 60 } }));
    const s = circular(rg.mu, 30_000_000);
    ship(rg, 'flown', 'ann', s);
    debris(rg, 'beside', beside(s, { x: 500, y: 0, z: 0 }));
    fly(rg, 'ann', 'flown');
    const island = rg.u.islandOf('flown')!;
    rg.u.admit(island.id, 'beside');
    rg.u.reserve(island.id, island.epoch, 'beside');
    // One that burns on after its pilot is gone.
    const far = circular(rg.mu, 12_000_000, 0.3, 2, 1);
    ship(rg, 'running', 'bob', far);
    fly(rg, 'bob', 'running');
    const run = rg.u.islandOf('running')!;
    rg.u.report(run.id, run.epoch, rg.u.liveTick(), [at('running', rg.earth, far, { integrated: true })]);
    rg.u.socketLost('bob');
    rg.wait(rg.u.rules.disconnect.reconnectGrace + 1);
    rg.time.down(10 * DAY * 1000);
    expect(rg.u.sweep()).toMatchObject({ removed: [], deferred: ['beside'] });
    expect(['running', 'flown', 'beside'].every((id) => rg.u.vessels.has(id))).toBe(true);
    expect(rg.u.attach('ann', 'running').ok).toBe(false);
    rg.u.leave('ann');
    expect(rg.u.vessels.has('beside')).toBe(false);
  });

  it('an account that has nothing 400 days after its last visit; one with a ship is kept with it', async () => {
    const rg = await rig();
    ship(rg, 'k', 'keeper', orbit(rg, 0));
    visit(rg, 'gone', 'keeper');
    rg.time.advance((E.accountRetention - DAY) * 1000);
    expect(rg.u.sweep().accountsDeleted).toEqual([]);
    rg.time.advance(2 * DAY * 1000);
    expect(rg.u.sweep().accountsDeleted).toEqual(['gone']);
    expect(rg.u.accounts.has('keeper')).toBe(true);
  });
});

describe('how much one account may have', () => {
  it('one ship too many is refused with what stands unused longest; nothing is removed for it, and giving one up makes room', async () => {
    const rg = await rig();
    for (let i = 0; i < E.shipSlots; i++) {
      ship(rg, `s${i}`, 'ann', orbit(rg, i));
      rg.time.advance(DAY * 1000);
    }
    rg.u.connect('ann');
    const pad = [...padsOf(rg.u).values()].find((p) => p.class === 'light')!;
    const launch = (reqId: number) => rg.u.spawn('ann', reqId, { vehicleId: 'x', site: pad.siteId, pad: pad.padId, slot: { kind: 'live' }, name: 'one more' }, LIGHT_FACTS);
    expect(launch(1)).toMatchObject({ state: 'refused', reason: expect.stringMatching(new RegExp(`All ${E.shipSlots} ship slots are in use.*s0 \\(.*s1 \\(.*s2 \\(`)) });
    expect(slotsUsed(rg.u, 'ann')).toBe(E.shipSlots);
    expect(rg.u.abandon('ann', 's0')).toBe(true);
    expect(launch(2).state).toBe('seated');
  });

  it('one given up while it is docked counts on until its assembly is no more', async () => {
    const rg = await rig();
    const station = ship(rg, 'station', 'bob', orbit(rg, 0));
    rg.u.unindexOwners(station);
    station.crafts.push(craft('module', 'ann'));
    rg.u.indexOwners(station);
    rg.u.connect('ann');
    expect(rg.u.abandon('ann', 'module')).toBe(true);
    expect(station.crafts.map((c) => c.ownerId)).toEqual(['bob', null]);
    expect(slotsUsed(rg.u, 'ann')).toBe(1);
  });

  it('modules count for themselves, and what is given to a crew for whoever gave it', async () => {
    const rg = await rig(rulesWith({ expiry: { shipSlots: 2, structureSlots: 1 } }));
    rg.u.crews = crewsOf([crew('crew-1', 'ann', 'bob')]);
    const structure = Object.values(rg.defs.vehicles).find((v) => v.kind === 'structure')!.id;
    parked(rg, 'module', 'ann', 0, structure);
    expect(slotRefusal(rg.u, 'ann', structure)).toMatch(/structure slots are in use/);
    expect(slotRefusal(rg.u, 'ann', 'jeep')).toBeNull();
    for (const id of ['one', 'two']) {
      parked(rg, id, 'ann');
      expect(editCraft(rg.u, 'ann', id, { owner: 'crew-1' }).ok).toBe(true);
    }
    expect(slotRefusal(rg.u, 'ann', 'jeep')).toMatch(/ship slots are in use/);
    expect(slotRefusal(rg.u, 'bob', 'jeep')).toBeNull();
  });

  it('a place takes sixty vehicles, and the next one two hundred metres on is welcome', async () => {
    const rg = await rig();
    const refused = (north: number, east: number) => {
      const { latitude, longitude } = place(rg, north, east);
      return placeRefusal(rg.u, rg.moon, fixedPosition(latitude, longitude, rg.system.body(rg.moon).radius));
    };
    for (let i = 0; i < E.vehiclesPerPlace; i++) {
      const [north, east] = [(i % 8) * 8, Math.floor(i / 8) * 8];
      expect(refused(north, east)).toBeNull();
      parked(rg, `v${i}`, `owner-${i}`, north, 'jeep', east);
    }
    expect(refused(30, 30)).toMatch(/60 vehicles stand here/);
    expect(refused(230, 30)).toBeNull();
  });
});

describe('a universe that runs full', () => {
  it('takes what was left behind, a launch at a time and in this order: debris, wrecks, what nobody owns, vehicles and then stations nobody came back to; never what an owner had who was here lately', async () => {
    const rg = await rig(rulesWith({ expiry: { lobbyObjectCap: 9, pressureStart: 1, structureRetention: E.craftRetention } }));
    let k = 0;
    const next = () => orbit(rg, k++);
    const structure = Object.values(rg.defs.vehicles).find((v) => v.kind === 'structure')!.id;
    ship(rg, 'base', 'long-gone', next(), undefined, { vehicleId: structure });
    ship(rg, 'longest', 'long-gone', next());
    visit(rg, 'long-gone');
    rg.time.advance(5 * DAY * 1000);
    ship(rg, 'long', 'gone', next());
    visit(rg, 'gone');
    rg.time.advance((E.craftRetention - 40 * DAY) * 1000);
    ship(rg, 'away', 'traveller', next());
    visit(rg, 'traveller');
    rg.time.advance(50 * DAY * 1000);
    ship(rg, 'derelict', null, next());
    debris(rg, 'old', next(), undefined, 'gone');
    rg.time.advance(1000);
    debris(rg, 'old.stage', next(), undefined, 'gone');
    rg.time.advance(1000);
    debris(rg, 'later.stage', next(), undefined, 'gone');
    ship(rg, 'mine', 'ann', next());
    visit(rg, 'ann');
    rg.effects();
    const gone: string[] = [];
    let launches = 0;
    while (admitLaunch(rg.u).ok && launches < 20) {
      for (const r of pick(rg.effects(), 'removed')) {
        expect(r.reason).toBe('pressure');
        gone.push(r.vesselId);
      }
      rg.u.account(`p${launches}`);
      ship(rg, `new-${launches}`, `p${launches}`, next());
      launches++;
    }
    expect(gone).toEqual(['old.stage', 'later.stage', 'old', 'derelict', 'longest', 'long', 'base']);
    expect(rg.u.passiveCount).toBe(9);
    // What is left belongs to somebody whose date has not come: the launch is refused, and says so.
    expect(admitLaunch(rg.u)).toMatchObject({ ok: false, reason: expect.stringMatching(/full/) });
    expect(['mine', 'away'].every((id) => rg.u.vessels.has(id))).toBe(true);
  });

  it('keeps what an owner seen inside the floor has, whatever its date says', async () => {
    const rg = await rig(rulesWith({ expiry: { lobbyObjectCap: 4, pressureStart: 0.5, craftRetention: 10 * DAY } }));
    for (let i = 0; i < 4; i++) ship(rg, `s${i}`, `p${i}`, orbit(rg, i));
    visit(rg, 'p0', 'p1', 'p2', 'p3');
    expect(later(rg, E.pressureFloor - DAY)).toEqual([]);
    expect(admitLaunch(rg.u).ok).toBe(false);
    expect(later(rg, 2 * DAY).map((r) => [r.vesselId, r.reason])).toEqual([['s0', 'pressure'], ['s1', 'pressure']]);
  });

  it('levels off below its cap under launches nobody comes back from: none is refused, and the ship left longest ago goes first', async () => {
    const rg = await rig(rulesWith({ expiry: { lobbyObjectCap: 300, pressureStart: 0.7 } }));
    const gone: string[] = [];
    let peak = 0;
    for (let i = 0; i < 600; i++) {
      rg.time.advance(DAY * 1000);
      rg.u.sweepIfDue();
      expect(admitLaunch(rg.u)).toEqual({ ok: true });
      for (const r of pick(rg.effects(), 'removed')) if (r.reason === 'pressure') gone.push(r.vesselId);
      ship(rg, `ship-${i}`, `c${i}`, circular(rg.mu, 7_000_000 + (i % 500) * 1000, 0.3 + (i % 7) * 0.1, i), undefined, {}, 4, null);
      debris(rg, `ship-${i}.stage`, circular(rg.mu, 7_800_000 + (i % 300) * 1000, 0.5, i * 2), undefined, `c${i}`, null);
      peak = Math.max(peak, rg.u.passiveCount);
    }
    expect(gone.length).toBeGreaterThan(300);
    expect(gone).toEqual(gone.map((_, i) => `ship-${i}`));
    expect(peak).toBeLessThanOrEqual(0.7 * 300 + 2);
  }, 60_000);
});

describe('a craft that changes hands where it stands', () => {
  it('is its new owner\'s in what is stored of it, and after the server was started again', async () => {
    const rg = await hostRig();
    rg.u.crews = crewsOf([crew('crew-1', 'ann', 'bob')]);
    for (const [i, id] of ['given', 'taken', 'left'].entries()) stand(rg, id, 'ann', i * 100, 0, 0, FERRY);
    await rg.fly(5);
    await rg.restore();
    rg.u.crews = crewsOf([crew('crew-1', 'ann', 'bob')]);
    rg.u.account('eve');
    expect(editCraft(rg.u, 'ann', 'given', { owner: 'crew-1', name: 'Mule' }).ok).toBe(true);
    const taking = takeOver(rg.u, rg.u.vessel('taken')!, 'eve');
    expect(taking.ok).toBe(true);
    expect(rg.u.abandon('ann', 'left')).toBe(true);
    await rg.fly(5);
    await rg.restore();
    const whose = (id: string) => [rg.u.row(id)!.crafts[0]!.ownerId, rg.host.vesselOf(id)!.vessel.crafts[0]!.ownerId];
    expect(whose('given')).toEqual(['crew-1', 'crew-1']);
    expect(whose('taken')).toEqual(['eve', 'eve']);
    expect(whose('left')).toEqual([null, null]);
    expect(rg.u.row('given')!.crafts[0]!.name).toBe('Mule');
  });
});
