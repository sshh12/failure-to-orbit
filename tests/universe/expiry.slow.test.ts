/**
 * Expiry and cleanup: every row of the table, the pressure rule, and the churn of
 * single-launch accounts. Wall clock; every number a `UniverseRules.expiry` field.
 */
import { describe, expect, it } from 'vitest';
import { loadDefs } from '@/core/defs/loader';
import { fsDefSource } from '@/core/defs/fsSource';
import { anchorCraft, arcCutoffTick, expiryOf, slotsUsed } from '@/universe/expiry';
import { admitLaunch, padsOf } from '@/universe/pads';
import { TPS, at, beside, circular, coast, craft, debris, fly, pick, rig, rulesWith, ship, type Rig } from './fixtures';

const HOUR = 3600_000;
const DAYMS = 24 * HOUR;

/** The wall clock moves (nobody is connected: the universe idles), then the sweep that a request would trigger. */
function later(rg: Rig, ms: number): ReturnType<Rig['u']['sweep']> {
  rg.time.advance(ms);
  rg.u.run();
  return rg.u.sweep();
}

/** A session of `owner` that came and went (its craft count from its last session). */
function seen(rg: Rig, owner: string): void {
  rg.u.connect(owner);
  rg.u.pilots.delete(owner);
}

describe('the expiry table', () => {
  it('a craft is its owner\'s for the retention after the owner\'s last session, then nobody\'s and still there; any session renews it; the first pilot who boards it owns it', async () => {
    const rg = await rig();
    const e = rg.u.rules.expiry;
    ship(rg, 'a', 'ann', circular(rg.mu, 7_000_000));
    seen(rg, 'ann');
    const rec = rg.u.vessel('a')!;
    expect(expiryOf(rg.u, rec)).toMatchObject({ atWallMs: rg.time.wallMs() + e.craftRetention * 1000, rule: 'craftRetention' });
    later(rg, e.craftRetention * 1000 - HOUR);
    expect(rec.crafts[0]!.ownerId).toBe('ann');
    // A session of the owner renews all of the owner's craft.
    seen(rg, 'ann');
    later(rg, 2 * HOUR);
    expect(rec.crafts[0]!.ownerId).toBe('ann');
    const report = later(rg, e.craftRetention * 1000);
    expect(report.lapsed).toContain('a');
    expect(rec.crafts[0]!.ownerId).toBeNull();
    expect(rg.u.vessels.has('a')).toBe(true);
    // Nothing removes it for its age.
    expect(expiryOf(rg.u, rec)).toMatchObject({ atWallMs: null });
    expect(later(rg, 200 * DAYMS).removed).toEqual([]);
    // Its last owner is offered it for as long as nobody has it, session after session.
    const offered = () => rg.u.removedWhileAway('ann').map((r) => [r.craftId, r.boardable]);
    for (let session = 0; session < 3; session++) {
      rg.u.connect('ann');
      expect(offered()).toEqual([['a', true]]);
      rg.u.socketLost('ann');
      rg.wait(rg.u.rules.disconnect.reconnectGrace + 1);
    }
    rg.u.connect('ann');
    expect(rg.u.attach('ann', 'a').ok).toBe(true);
    expect(offered()).toEqual([]);
    rg.u.leave('ann');
    rg.u.socketLost('ann');
    rg.wait(rg.u.rules.disconnect.reconnectGrace + 1);
    expect(later(rg, e.craftRetention * 1000 + HOUR).lapsed).toContain('a');
    // Whoever boards it first has it, and it counts as theirs.
    rg.u.connect('bob');
    expect(rg.u.attach('bob', 'a').ok).toBe(true);
    expect(rec.crafts[0]!.ownerId).toBe('bob');
    expect(slotsUsed(rg.u, 'bob')).toBe(1);
    rg.u.connect('ann');
    expect(offered()).toEqual([['a', false]]);
    expect(rg.u.attach('ann', 'a').ok).toBe(false);
  });

  it('ship slots: so many craft per account, counting craft abandoned while docked for as long as their assembly exists', async () => {
    const rg = await rig();
    const slots = rg.u.rules.expiry.shipSlots;
    for (let i = 0; i < slots; i++) ship(rg, `s${i}`, 'ann', circular(rg.mu, 7_000_000 + i * 10_000, 0.3, i));
    expect(slotsUsed(rg.u, 'ann')).toBe(slots);
    rg.u.connect('ann');
    const pad = [...padsOf(rg.u).values()][0]!;
    const facts = { vehicleId: 'light-test', massKg: 40_000, diameter: 2, radius: 12, command: true };
    const refused = rg.u.spawn('ann', 1, { vehicleId: 'x', site: pad.siteId, pad: pad.padId, slot: { kind: 'live' }, name: 'eleventh' }, facts);
    expect(refused.state).toBe('refused');
    expect(refused.state === 'refused' && refused.reason).toMatch(/ship slots/);
    // Abandon one that is not docked: the slot is free.
    expect(rg.u.abandon('ann', 's0')).toBe(true);
    expect(slotsUsed(rg.u, 'ann')).toBe(slots - 1);
    expect(rg.u.spawn('ann', 2, { vehicleId: 'x', site: pad.siteId, pad: pad.padId, slot: { kind: 'live' }, name: 'eleventh' }, facts).state).toBe('seated');
    // A craft abandoned WHILE DOCKED still counts: slots cannot be recycled into unowned hardware.
    const station = rg.u.vessel('s1')!;
    rg.u.unindexOwners(station);
    station.crafts.push(craft('module', 'ann'));
    rg.u.indexOwners(station);
    const before = slotsUsed(rg.u, 'ann');
    expect(rg.u.abandon('ann', 'module')).toBe(true);
    expect(slotsUsed(rg.u, 'ann')).toBe(before);
    expect(station.crafts[1]).toMatchObject({ ownerId: null, abandonedBy: 'ann' });
  });

  it('a craft docked in an assembly is kept while any craft of it has an unexpired owner; a lapsed craft becomes unowned-attached and is never removed alone; the anchor role passes', async () => {
    const rg = await rig();
    const e = rg.u.rules.expiry;
    const station = ship(rg, 'station', 'old', circular(rg.mu, 7_000_000));
    seen(rg, 'old');
    rg.u.unindexOwners(station);
    station.crafts.push(craft('ferry', 'new', { joinedTick: station.crafts[0]!.joinedTick + 500 }));
    station.kind = 'assembly';
    rg.u.indexOwners(station);
    expect(anchorCraft(rg.u, station)!.craftId).toBe('station');
    // Ten days before the end of the older owner's time the newer owner has a session.
    rg.time.advance(e.craftRetention * 1000 - 4 * DAYMS);
    seen(rg, 'new');
    const report = later(rg, 4 * DAYMS + HOUR);
    expect(report.lapsed).toEqual(['station']);
    expect(station.crafts.map((c) => c.ownerId)).toEqual([null, 'new']);
    expect(rg.u.vessels.has('station')).toBe(true);
    expect(station.crafts).toHaveLength(2);
    // The anchor role and the helm policy pass to the most senior craft with an unexpired owner.
    expect(anchorCraft(rg.u, station)!.craftId).toBe('ferry');
    expect(expiryOf(rg.u, station)).toMatchObject({ rule: 'craftRetention', protectedBy: 'new' });
    // The advance limit of the assembly is the minimum over its OWNED craft: the unowned one imposes none.
    station.crafts[1]!.advanceLimit = 5 * 86400;
    expect(rg.u.advancePolicyTicks(station.crafts[1]!)).toBe(5 * 86400 * TPS);
    // The last owner lapses: the assembly stands whole, for whoever boards it.
    const lapse = later(rg, e.craftRetention * 1000 - 4 * DAYMS);
    expect(lapse.lapsed).toEqual(['station']);
    expect(rg.u.vessels.has('station')).toBe(true);
    expect(later(rg, 100 * DAYMS).removed).toEqual([]);
    expect(station.crafts.map((c) => c.ownerId)).toEqual([null, null]);
  });

  it('debris goes 2 h after it left every island; the budgets are 24 pieces per account and a cap of unowned objects per sphere, oldest first', async () => {
    const rg = await rig(rulesWith({ expiry: { unownedPerSoi: 5 } }));
    const e = rg.u.rules.expiry;
    debris(rg, 'old', circular(rg.mu, 7_100_000));
    later(rg, e.debrisRetention * 1000 - 60_000);
    expect(rg.u.vessels.has('old')).toBe(true);
    expect(later(rg, 120_000).removed).toEqual([{ vesselId: 'old', reason: 'expired' }]);
    // 26 pieces of one account: the two oldest go (reason `limit`).
    rg.u.account('ann');
    rg.u.connect('ann');
    for (let i = 0; i < e.debrisPerAccount + 2; i++) {
      debris(rg, `d${String(i).padStart(2, '0')}`, circular(rg.mu, 7_200_000 + i * 5000, 0.2, i), rg.u.liveTick(), 'ann');
      rg.time.advance(1000);
    }
    const report = rg.u.sweep();
    expect(report.removed).toEqual([{ vesselId: 'd00', reason: 'limit' }, { vesselId: 'd01', reason: 'limit' }]);
    // Unowned objects of one sphere of influence above the cap: oldest first.
    const rg2 = await rig(rulesWith({ expiry: { unownedPerSoi: 5 } }));
    for (let i = 0; i < 8; i++) {
      debris(rg2, `u${i}`, circular(rg2.mu, 7_200_000 + i * 5000, 0.2, i));
      rg2.time.advance(1000);
    }
    expect(rg2.u.sweep().removed.map((r) => r.vesselId)).toEqual(['u0', 'u1', 'u2']);
    expect(rg2.u.passiveCount).toBe(5);
  });

  it('debris is kept two hours after it LEFT every island: a piece that stayed beside its ship for three hours is not removed by the first sweep after it parts', async () => {
    const rg = await rig();
    const e = rg.u.rules.expiry;
    const s = circular(rg.mu, 7_000_000);
    ship(rg, 'a', 'ann', s);
    fly(rg, 'ann', 'a');
    const island = rg.u.islandOf('a')!;
    const piece = rg.u.born(island.id, { id: 'a~tank', kind: 'debris', crafts: [craft('a~tank', null, { command: false })], bodyId: rg.earth, landed: false, r: beside(s, { x: 50, y: 0, z: 0 }).r, v: s.v, radius: 2, massKg: 800 })!;
    expect(piece.islandId).toBe(island.id);
    const bornWall = rg.time.wallMs();
    // Three hours in the island (longer than the retention), then it parts and goes passive.
    rg.time.advance(3 * HOUR);
    expect(3 * HOUR).toBeGreaterThan(e.debrisRetention * 1000);
    const now = rg.u.liveTick();
    expect(rg.u.report(island.id, island.epoch, now, [at('a', rg.earth, coast(rg, s, island.tick, now)), at('a~tank', rg.earth, coast(rg, beside(s, { x: 50, y: 0, z: 0 }), island.tick, now))])).toBe(true);
    expect(rg.u.toPassive('a~tank')).toBe(true);
    const left = rg.time.wallMs();
    expect(left).toBe(bornWall + 3 * HOUR);
    expect(expiryOf(rg.u, piece).atWallMs).toBe(left + e.debrisRetention * 1000);
    expect(rg.u.sweep().removed).toEqual([]);
    later(rg, e.debrisRetention * 1000 - 60_000);
    expect(rg.u.vessels.has('a~tank')).toBe(true);
    expect(later(rg, 120_000).removed).toEqual([{ vesselId: 'a~tank', reason: 'expired' }]);
  });

  it('a landed wreck goes after 2 h; a fragment under 50 kg is not kept as a passive object at all; a vessel beyond the lost distance is removed as lost', async () => {
    const rg = await rig(rulesWith({ expiry: { lostDistance: 50_000_000 } }));
    const e = rg.u.rules.expiry;
    rg.u.addPassive({ id: 'wreck', kind: 'wreck', crafts: [craft('wreck', null, { command: false })], tick: rg.u.liveTick(), bodyId: rg.moon, landed: true, r: { x: 0.1, y: 0.2, z: 0 }, v: { x: 0, y: 0, z: 0 }, radius: 3, massKg: 2000 });
    expect(expiryOf(rg.u, rg.u.vessel('wreck')!).rule).toBe('wreckRetention');
    later(rg, e.wreckRetention * 1000 - 60_000);
    expect(rg.u.vessels.has('wreck')).toBe(true);
    expect(later(rg, 120_000).removed).toEqual([{ vesselId: 'wreck', reason: 'expired' }]);
    // A fragment below the mass limit that leaves its island is removed, not parked.
    const s = circular(rg.mu, 30_000_000);
    ship(rg, 'a', 'ann', s);
    fly(rg, 'ann', 'a');
    const island = rg.u.islandOf('a')!;
    rg.u.born(island.id, { id: 'a~chip', kind: 'debris', crafts: [craft('a.chip', 'ann', { command: false, parent: 'a' })], bodyId: rg.earth, landed: false, ...beside(s, { x: 5, y: 0, z: 0 }), radius: 0.3, massKg: rg.u.rules.contact.fragmentMassLimit - 1 });
    rg.u.born(island.id, { id: 'a~stage', kind: 'debris', crafts: [craft('a.stage', 'ann', { command: false, parent: 'a' })], bodyId: rg.earth, landed: false, ...beside(s, { x: 50, y: 0, z: 0 }), radius: 4, massKg: 4000 });
    for (const id of ['a~chip', 'a~stage']) rg.u.report(island.id, island.epoch, island.tick, [at(id, rg.earth, beside(s, { x: 50, y: 0, z: 0 }))]);
    expect(rg.u.toPassive('a~chip')).toBe(true);
    expect(rg.u.vessels.has('a~chip')).toBe(false);
    expect(rg.u.toPassive('a~stage')).toBe(true);
    expect(rg.u.vessel('a~stage')!.status).toBe('passive');
    // Beyond the lost distance (50,000 km here) and not bound to the root: a passive vessel at the sweep, a flown one at its report.
    // (THE EDGE OF THE SYSTEM IS ABOUT THE ROOT BODY, BY ROLE: the Earth on a library rooted there, the Sun on the
    // Sun-rooted one. The two pieces are entered about the root, outside it and beyond the lost distance.)
    const root = rg.system.body(rg.system.rootId);
    const out = Math.max(60_000_000, 3 * root.radius);
    const aboutRoot = (id: string, s: { r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number } }): void =>
      void rg.u.addPassive({ id, kind: 'debris', crafts: [craft(id, null, { command: false })], tick: rg.u.liveTick(), bodyId: rg.system.rootId, landed: false, r: s.r, v: s.v, radius: 2, massKg: 500 }, 'live');
    const escaping = (radius: number): { r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number } } => {
      const c = circular(root.mu, radius);
      return { r: c.r, v: { x: c.v.x * 1.6, y: c.v.y * 1.6, z: c.v.z * 1.6 } };
    };
    aboutRoot('bound', circular(root.mu, out));
    aboutRoot('far', escaping(out));
    expect(rg.u.sweep().removed).toEqual([{ vesselId: 'far', reason: 'lost' }]);
    expect(rg.u.vessels.has('bound')).toBe(true);
    rg.effects();
    rg.u.report(island.id, island.epoch, island.tick, [at('a', rg.system.rootId, escaping(out + 10_000_000))]);
    expect(rg.u.vessels.has('a')).toBe(false);
    expect(pick(rg.effects(), 'removed')).toContainEqual(expect.objectContaining({ vesselId: 'a', reason: 'lost' }));
    expect(rg.u.pilots.get('ann')!.vesselId).toBeNull();
  });

  it('sampled arcs are kept 24 h; an account with no ships is deleted a year and more after its last session', async () => {
    const rg = await rig();
    const e = rg.u.rules.expiry;
    expect(arcCutoffTick(rg.u)).toBe(rg.u.liveTick() - e.arcRetention * TPS);
    seen(rg, 'gone');
    seen(rg, 'keeper');
    ship(rg, 'k', 'keeper', circular(rg.mu, 7_000_000));
    rg.time.advance(e.accountRetention * 1000 - DAYMS);
    expect(rg.u.sweep().accountsDeleted).toEqual([]);
    // The keeper comes back in time (its ship lapsed long ago: an account is kept by its sessions).
    seen(rg, 'keeper');
    rg.time.advance(2 * DAYMS);
    const report = rg.u.sweep();
    expect(report.accountsDeleted).toEqual(['gone']);
    expect(rg.u.accounts.has('gone')).toBe(false);
  });

  it('only passive, unreserved vessels expire: never one that is attended, in an island or reserved', async () => {
    const rg = await rig(rulesWith({ expiry: { craftRetention: 600, debrisRetention: 60 } }));
    const s = circular(rg.mu, 30_000_000);
    ship(rg, 'flown', 'ann', s);
    debris(rg, 'beside', beside(s, { x: 500, y: 0, z: 0 }));
    fly(rg, 'ann', 'flown');
    const island = rg.u.islandOf('flown')!;
    expect(rg.u.admit(island.id, 'beside').ok).toBe(true);
    expect(rg.u.reserve(island.id, island.epoch, 'beside').ok).toBe(true);
    // A ship in an island WITHOUT its owner: bob's session ended while his engine ran, and the ship flies on unattended.
    // (An attended ship has its owner online, who is in session: review 1, finding 2. This one's owner is away.)
    const far = circular(rg.mu, 12_000_000, 0.3, 2, 1);
    ship(rg, 'running', 'bob', far);
    fly(rg, 'bob', 'running');
    const run = rg.u.islandOf('running')!;
    rg.u.report(run.id, run.epoch, rg.u.liveTick(), [at('running', rg.earth, far, { integrated: true })]);
    rg.u.socketLost('bob');
    rg.wait(rg.u.rules.disconnect.reconnectGrace + 1);
    expect(rg.u.pilots.has('bob')).toBe(false);
    expect(rg.u.vessels.get('running')).toMatchObject({ status: 'unattended' });
    rg.time.down(10 * DAYMS);
    const report = rg.u.sweep();
    expect(report.removed).toEqual([]);
    expect(report.deferred).toEqual(['beside']);
    expect(rg.u.vessels.has('running')).toBe(true);
    expect(rg.u.vessels.has('flown')).toBe(true);
    expect(rg.u.vessels.has('beside')).toBe(true);
    // The removal waits for the release (U4).
    rg.u.leave('ann');
    expect(rg.u.vessels.has('beside')).toBe(false);
  });
});

describe('the pressure rule', () => {
  it('above 70 % of the cap, abandoned ships go before any launch is refused: single-session accounts first, then by oldest last session, down to the floors', async () => {
    // (No sweep is due while the universe is filled: a session that opens sweeps first when one is due, review 1
    // finding 19, and the accounts of this test are made by sessions over two days and a half. The sweeps the
    // test is about are the ones it makes.)
    const rg = await rig(rulesWith({ expiry: { lobbyObjectCap: 20, pressureStart: 0.7, sweepInterval: 100 * 3600 } }));
    const e = rg.u.rules.expiry;
    // 18 parked ships of 18 accounts, a day and a bit apart; the regular (two sessions) is the oldest.
    seen(rg, 'regular');
    seen(rg, 'regular');
    ship(rg, 'r', 'regular', circular(rg.mu, 7_000_000));
    rg.time.advance(DAYMS);
    for (let i = 0; i < 17; i++) {
      seen(rg, `once${String(i).padStart(2, '0')}`);
      ship(rg, `o${String(i).padStart(2, '0')}`, `once${String(i).padStart(2, '0')}`, circular(rg.mu, 7_100_000 + i * 20_000, 0.3, i));
      rg.time.advance(2 * HOUR);
    }
    expect(rg.u.passiveCount).toBe(18);
    const notice = rg.u.rules.expiry.pressureNotice * 1000;
    // Above the threshold (14). The sweep that finds it DECIDES (lead decision D-B): the single-session accounts
    // older than their floor (24 h), oldest first, as many as the count needs, are given the date their ships go.
    const decided = rg.u.sweep();
    expect(decided.removed).toEqual([]);
    expect(decided.pressured).toEqual(['once00', 'once01', 'once02', 'once03']);
    rg.time.advance(notice);
    // When the date has come they go: single-session accounts first, oldest first.
    const report = rg.u.sweep();
    const removed = report.removed.map((r) => r.vesselId);
    expect(report.removed.every((r) => r.reason === 'pressure')).toBe(true);
    expect(removed).toEqual(['o00', 'o01', 'o02', 'o03']);
    expect(rg.u.passiveCount).toBe(14);
    // The regular, although the oldest, is kept: its floor is 72 h and single-session accounts go first.
    expect(rg.u.vessels.has('r')).toBe(true);
    expect(e.pressureFloor).toBeGreaterThan(e.pressureFloorSingleSession);
    // The shortened date is what My Ships and the census show.
    const next = rg.u.vessel('o04')!;
    const account = rg.u.accounts.get('once04')!;
    account.pressureRetention = e.pressureFloorSingleSession;
    account.pressureAtWallMs = rg.time.wallMs() + notice;
    // (The earliest it can go: a single craft under pressure goes at the date the rule set, with no time as an unowned craft.)
    expect(expiryOf(rg.u, next)).toMatchObject({ rule: 'pressureFloor', atWallMs: account.pressureAtWallMs });
    // A session of the owner ends the shortening.
    seen(rg, 'once04');
    expect(account.pressureRetention).toBeNull();
    expect(account.pressureAtWallMs).toBeNull();
    expect(expiryOf(rg.u, next).rule).toBe('craftRetention');
    // DOWN TO THE FLOORS and no further: with the threshold at 6 of 20 the rule wants twelve gone, and takes only
    // the six whose owner was last seen a floor ago or more. Nobody seen inside its floor loses a ship to pressure.
    const tight = await rig(rulesWith({ expiry: { lobbyObjectCap: 20, pressureStart: 0.3, sweepInterval: 100 * 3600 } }));
    seen(tight, 'regular');
    seen(tight, 'regular');
    ship(tight, 'r', 'regular', circular(tight.mu, 7_000_000));
    tight.time.advance(DAYMS);
    for (let i = 0; i < 17; i++) {
      seen(tight, `once${String(i).padStart(2, '0')}`);
      ship(tight, `o${String(i).padStart(2, '0')}`, `once${String(i).padStart(2, '0')}`, circular(tight.mu, 7_100_000 + i * 20_000, 0.3, i));
      tight.time.advance(2 * HOUR);
    }
    expect(tight.u.sweep().removed).toEqual([]);
    tight.time.advance(notice);
    const second = tight.u.sweep();
    expect(second.removed.map((r) => r.vesselId)).toEqual(['o00', 'o01', 'o02', 'o03', 'o04', 'o05']);
    expect(tight.u.passiveCount).toBe(12);
    expect(tight.u.passiveCount).toBeGreaterThan(Math.floor(0.3 * 20));
    expect(tight.u.vessels.has('r')).toBe(true);
  });

  it('THE PRESSURE RULE IS VISIBLE BEFORE IT ACTS: a retention it shortens is set ahead by the notice, every census entry shows the date from the sweep that decided it, nothing goes before it, and a session of the owner inside the notice renews as always', async () => {
    const rg = await rig(rulesWith({ expiry: { lobbyObjectCap: 20, pressureStart: 0.7 } }));
    const notice = rg.u.rules.expiry.pressureNotice * 1000;
    // 16 parked ships of single-session accounts, all seen two days ago: every one is past its floor.
    for (let i = 0; i < 16; i++) {
      seen(rg, `a${String(i).padStart(2, '0')}`);
      ship(rg, `s${String(i).padStart(2, '0')}`, `a${String(i).padStart(2, '0')}`, circular(rg.mu, 7_100_000 + i * 20_000, 0.3, i));
      rg.time.advance(1000);
    }
    rg.time.advance(2 * DAYMS);
    // (Every entry states its date already, as after any earlier sweep: what the census is told below is what changed.)
    for (const rec of rg.u.vessels.values()) rec.expiresWallMs = expiryOf(rg.u, rec).atWallMs;
    rg.effects();
    // THE SWEEP THAT DECIDES REMOVES NOTHING. Two owners are reached (16 against a threshold of 14).
    const decidedAt = rg.time.wallMs();
    const first = rg.u.sweep();
    expect(first.removed).toEqual([]);
    expect(first.pressured).toEqual(['a00', 'a01']);
    // Their entries show the date from now on: the census is told, My Ships shows it, and it is the notice ahead.
    expect(pick(rg.effects(), 'census').map((c) => c.vesselId).sort()).toEqual(['s00', 's01']);
    for (const id of ['s00', 's01']) {
      expect(rg.u.vessel(id)!.expiresWallMs).toBe(decidedAt + notice);
      expect(expiryOf(rg.u, rg.u.vessel(id)!)).toMatchObject({ rule: 'pressureFloor', atWallMs: decidedAt + notice });
    }
    expect(expiryOf(rg.u, rg.u.vessel('s02')!).rule).toBe('craftRetention');
    // Inside the notice nothing goes, sweep after sweep, and nobody else is reached (the two count as gone).
    for (let k = 1; k < 6; k++) {
      rg.time.advance(notice / 6);
      const during = rg.u.sweep();
      expect(during.removed).toEqual([]);
      expect(during.pressured).toEqual([]);
      // One of the two comes back half-way: a session renews, and the next sweep reaches the next owner instead.
      if (k === 3) {
        seen(rg, 'a01');
        expect(expiryOf(rg.u, rg.u.vessel('s01')!).rule).toBe('craftRetention');
        const after = rg.u.sweep();
        expect(after.pressured).toEqual(['a02']);
        expect(after.removed).toEqual([]);
        expect(rg.u.vessel('s02')!.expiresWallMs).toBe(rg.time.wallMs() + notice);
      }
    }
    rg.time.advance(notice / 6);
    // At the date: the one whose notice has run goes; the one decided half-way has half its notice left.
    const due = rg.u.sweep();
    expect(due.removed).toEqual([{ vesselId: 's00', reason: 'pressure' }]);
    expect(rg.time.wallMs()).toBe(decidedAt + notice);
    expect(rg.u.vessels.has('s01')).toBe(true);
    expect(rg.u.vessels.has('s02')).toBe(true);
    rg.time.advance(notice / 2);
    expect(rg.u.sweep().removed).toEqual([{ vesselId: 's02', reason: 'pressure' }]);
    expect(rg.u.passiveCount).toBe(14);
  });

  it('a launch is refused for the cap only when every remaining object belongs to an account seen inside its floor', async () => {
    const rg = await rig(rulesWith({ expiry: { lobbyObjectCap: 6, pressureStart: 0.7 } }));
    for (let i = 0; i < 6; i++) {
      seen(rg, `p${i}`);
      ship(rg, `s${i}`, `p${i}`, circular(rg.mu, 7_100_000 + i * 20_000, 0.3, i));
    }
    // Everybody was seen a moment ago: the pressure rule has nothing to take, and the cap refuses.
    expect(admitLaunch(rg.u)).toMatchObject({ ok: false });
    // The sweep of that refusal reached the two owners the count needs and SET THEIR DATE: the floor after their
    // session (a day ahead: more than the notice). It is what their entries show from now on.
    const first = rg.u.accounts.get('p0')!;
    expect(expiryOf(rg.u, rg.u.vessel('s0')!)).toMatchObject({ rule: 'pressureFloor', atWallMs: first.lastSessionWallMs + rg.u.rules.expiry.pressureFloorSingleSession * 1000 });
    // Until then the cap refuses, sweep after sweep.
    rg.time.advance(DAYMS - HOUR);
    expect(admitLaunch(rg.u)).toMatchObject({ ok: false });
    expect(rg.u.passiveCount).toBe(6);
    // A day after they were seen their date has come: the sweep takes them and the launch goes ahead.
    rg.time.advance(2 * HOUR);
    expect(admitLaunch(rg.u)).toEqual({ ok: true });
    expect(rg.u.passiveCount).toBeLessThan(6);
    // THE CAP BINDS, AND WHAT IS NOBODY'S GOES FIRST: at the cap with a piece of debris inside its retention, the
    // debris is recovered (reason `pressure`, no notice: it has no owner) and the launch goes ahead under the cap.
    const mixed = await rig(rulesWith({ expiry: { lobbyObjectCap: 6, pressureStart: 0.7 } }));
    for (let i = 0; i < 5; i++) {
      seen(mixed, `p${i}`);
      ship(mixed, `s${i}`, `p${i}`, circular(mixed.mu, 7_100_000 + i * 20_000, 0.3, i));
    }
    debris(mixed, 'junk', circular(mixed.mu, 7_400_000));
    expect(mixed.u.passiveCount).toBe(6);
    mixed.effects();
    expect(admitLaunch(mixed.u)).toEqual({ ok: true });
    expect(mixed.u.passiveCount).toBe(5);
    expect(pick(mixed.effects(), 'removed').map((r) => [r.vesselId, r.reason])).toEqual([['junk', 'pressure']]);
  });

  it('at the cap unowned objects go before a launch is refused, in this order: debris, then wrecks, then unowned craft, each oldest first; a sweep never leaves the count above the cap; a launch is refused only when nothing removable is left', async () => {
    const rg = await rig(rulesWith({ expiry: { lobbyObjectCap: 6, pressureStart: 0.9 } }));
    const at = (k: number): ReturnType<typeof circular> => circular(rg.mu, 7_100_000 + k * 20_000, 0.3, k);
    let k = 0;
    // Two ships of pilots seen a moment ago; an unowned craft; a wreck; two pieces of debris, the second the older.
    for (const p of ['p0', 'p1']) {
      seen(rg, p);
      ship(rg, `ship-${p}`, p, at(k++));
    }
    ship(rg, 'derelict', null, at(k++));
    debris(rg, 'wreck', at(k++)).kind = 'wreck';
    debris(rg, 'stage-new', at(k++));
    debris(rg, 'stage-old', at(k++)).expiryBaseWallMs -= 1000;
    rg.u.vessel('wreck')!.expiryBaseWallMs -= 5000;
    rg.u.vessel('derelict')!.expiryBaseWallMs -= 9000;
    expect(rg.u.passiveCount).toBe(6);
    rg.effects();
    const gone: string[] = [];
    // Four launches, each admitted after ONE object that is nobody's has gone; each leaves a ship of a pilot just seen.
    for (let n = 0; n < 4; n++) {
      expect(admitLaunch(rg.u), `launch ${n}`).toEqual({ ok: true });
      for (const r of pick(rg.effects(), 'removed')) {
        expect(r.reason).toBe('pressure');
        gone.push(r.vesselId);
      }
      expect(rg.u.passiveCount).toBe(5);
      seen(rg, `q${n}`);
      ship(rg, `ship-q${n}`, `q${n}`, at(k++));
    }
    // Debris first (the older piece before the newer, although the wreck and the unowned craft are older still), then the wreck, then the unowned craft.
    expect(gone).toEqual(['stage-old', 'stage-new', 'wreck', 'derelict']);
    // Nothing removable is left: six ships of pilots seen a moment ago. The fifth launch is refused.
    expect(rg.u.passiveCount).toBe(6);
    expect(admitLaunch(rg.u)).toMatchObject({ ok: false });
    expect(pick(rg.effects(), 'removed')).toEqual([]);

    // A SWEEP NEVER LEAVES THE COUNT ABOVE THE CAP: what a launch left behind above it (its spent stages) goes, oldest first.
    const over = await rig(rulesWith({ expiry: { lobbyObjectCap: 6, pressureStart: 0.9 } }));
    for (let i = 0; i < 5; i++) {
      seen(over, `p${i}`);
      ship(over, `s${i}`, `p${i}`, circular(over.mu, 7_100_000 + i * 20_000, 0.3, i));
    }
    for (let i = 0; i < 3; i++) {
      debris(over, `stage${i}`, circular(over.mu, 7_400_000 + i * 20_000, 0.2, i), over.u.liveTick(), 'p4');
      over.time.advance(1000);
    }
    expect(over.u.passiveCount).toBe(8);
    const swept = over.u.sweep();
    expect(swept.removed).toEqual([{ vesselId: 'stage0', reason: 'pressure' }, { vesselId: 'stage1', reason: 'pressure' }]);
    expect(over.u.passiveCount).toBe(6);
  });
});

/**
 * The churn with a cap the pressure rule must work against: accounts launch once each (every `regularEvery`-th
 * has had a session before) and never return. Each launch leaves a parked ship and two spent stages. At every
 * launch the model checks the promises of 15.5 on its own books, not on the directory's.
 */
/** The notice of the churn, s of wall time: half the single-session floor of the staging rules (the default document's hour is its 24 h floor's twenty-fourth). */
const CHURN_NOTICE = 30;

async function churnUnderPressure(cap: number, launches: number, everyMs: number | null, regularEvery: number): Promise<{ every: number; threshold: number; refused: number; peak: number; peakAfterSweep: number; counts: number[]; pressure: number; expired: number; pressureRegular: number; pressuredAccounts: number; shownChecked: number; leastNoticeS: number; stagesByPressure: number; unownedAtCap: number; admittedAtCap: number; longestKeptS: number }> {
  const defs = await loadDefs(fsDefSource());
  const staging = defs.rules!.staging!;
  // (The staging document's own notice is its hour with a day shortened to a minute, 2.5 s; the churn keeps the harder 30 s.)
  const rg = await rig({ ...staging, expiry: { ...staging.expiry, lobbyObjectCap: cap, pressureNotice: CHURN_NOTICE } });
  const noticeMs = CHURN_NOTICE * 1000;
  const e = rg.u.rules.expiry;
  const threshold = Math.floor(e.pressureStart * e.lobbyObjectCap);
  const every = everyMs ?? (staging.pads.meanCycle * 1000) / [...padsOf(rg.u).values()].length;
  interface Parked {
    id: string;
    account: string;
    floorMs: number;
    seenWallMs: number;
    /** What the census entry and My Ships showed at the last look: the date and its rule; and since when they have shown THIS date. */
    shown: { atWallMs: number | null; rule: string };
    shownSince: number;
  }
  const live = new Map<string, Parked>();
  const stages = new Set<string>();
  const stats = { every, threshold, refused: 0, peak: 0, peakAfterSweep: 0, counts: [] as number[], pressure: 0, expired: 0, pressureRegular: 0, pressuredAccounts: 0, shownChecked: 0, leastNoticeS: Infinity, stagesByPressure: 0, unownedAtCap: 0, admittedAtCap: 0, longestKeptS: 0 };
  const pressured = new Set<string>();
  for (let i = 0; i < launches; i++) {
    rg.time.advance(every);
    rg.u.sweepIfDue();
    const admitted = admitLaunch(rg.u).ok;
    const wall = rg.time.wallMs();
    // What went, by the directory's own account of it.
    let regularWent = false;
    for (const r of pick(rg.effects(), 'removed')) {
      if (stages.delete(r.vesselId) && r.reason === 'pressure') stats.stagesByPressure++;
      const parked = live.get(r.vesselId);
      if (!parked) continue;
      live.delete(r.vesselId);
      if (r.reason !== 'pressure') {
        stats.expired++;
        continue;
      }
      // A ship whose owner's retention had run out is NOBODY'S (anybody may claim it): at the cap it
      // goes before a launch is refused, with no notice, like a spent stage.
      if (wall - parked.seenWallMs >= e.craftRetention * 1000) {
        stats.unownedAtCap++;
        continue;
      }
      stats.pressure++;
      if (parked.floorMs === e.pressureFloor * 1000) {
        stats.pressureRegular++;
        regularWent = true;
      }
      // NOBODY SEEN INSIDE ITS FLOOR LOSES A SHIP TO PRESSURE.
      expect(wall - parked.seenWallMs, `${r.vesselId} went ${(wall - parked.seenWallMs) / 1000} s after its owner was seen`).toBeGreaterThanOrEqual(parked.floorMs);
      // THE RULE IS VISIBLE BEFORE IT ACTS (lead decision D-B): NO CRAFT IS EVER REMOVED WHOSE ENTRY DID NOT SHOW
      // ITS REMOVAL TIME FOR THE WHOLE NOTICE. The entry showed the shortened date, the ship did not go before
      // it, and the entry had shown that very date for the notice or longer.
      expect(parked.shown.rule, `${r.vesselId} went by pressure at ${wall} (seen ${parked.seenWallMs}, floor ${parked.floorMs}; its entry showed ${JSON.stringify(parked.shown)} since ${parked.shownSince})`).toBe('pressureFloor');
      expect(wall).toBeGreaterThanOrEqual(parked.shown.atWallMs!);
      expect(wall - parked.shownSince, `${r.vesselId} showed its removal time for ${(wall - parked.shownSince) / 1000} s`).toBeGreaterThanOrEqual(noticeMs);
      stats.shownChecked++;
      stats.leastNoticeS = Math.min(stats.leastNoticeS, (wall - parked.shownSince) / 1000);
      stats.longestKeptS = Math.max(stats.longestKeptS, (wall - parked.seenWallMs) / 1000);
    }
    // The census entries and My Ships, looked at after every sweep.
    for (const p of live.values()) {
      const rec = rg.u.vessel(p.id)!;
      const view = expiryOf(rg.u, rec);
      // (The entry of the census is the row's own date: the same as My Ships'.)
      if (view.rule === 'pressureFloor') expect(rec.expiresWallMs).toBe(view.atWallMs);
      if (view.atWallMs !== p.shown.atWallMs || view.rule !== p.shown.rule) p.shownSince = wall;
      p.shown = { atWallMs: view.atWallMs, rule: view.rule };
      if (view.rule === 'pressureFloor') pressured.add(p.account);
    }
    const sweptNow = rg.u.lastSweepWallMs === wall;
    // THE CAP BINDS: after a sweep the count is never above it.
    if (sweptNow) {
      expect(rg.u.passiveCount).toBeLessThanOrEqual(e.lobbyObjectCap);
      stats.peakAfterSweep = Math.max(stats.peakAfterSweep, rg.u.passiveCount);
    }
    const pastFloor = [...live.values()].filter((p) => wall - p.seenWallMs >= p.floorMs);
    const unreached = pastFloor.filter((p) => p.shown.rule !== 'pressureFloor');
    const onTheirWay = [...live.values()].filter((p) => p.shown.rule === 'pressureFloor' && wall < p.shown.atWallMs!).length;
    // DOWN TO THE FLOORS UNTIL THE COUNT IS BACK UNDER THE THRESHOLD: after a sweep that left the count above it,
    // nothing whose date has come is left, and the rule has reached as many owners as the count needs (or all of them).
    if (rg.u.passiveCount > threshold && sweptNow) {
      expect([...live.values()].filter((p) => p.shown.rule === 'pressureFloor' && wall >= p.shown.atWallMs!).map((p) => p.id)).toEqual([]);
      if (rg.u.passiveCount - onTheirWay > threshold) expect(unreached.map((p) => p.id)).toEqual([]);
    }
    // SINGLE-SESSION ACCOUNTS FIRST: a regular's ship went only when every single-session account past its floor had been reached.
    if (regularWent) expect(unreached.filter((p) => p.floorMs === e.pressureFloorSingleSession * 1000).map((p) => p.id)).toEqual([]);
    if (admitted && rg.u.passiveCount >= e.lobbyObjectCap) stats.admittedAtCap++;
    if (!admitted) {
      stats.refused++;
      // A LAUNCH IS REFUSED FOR THE CAP ONLY WHEN NOTHING REMOVABLE IS LEFT: no spent stage (what is nobody's went
      // first), and no ship whose date has come (the model's own books: every passive object is a parked ship
      // or a spent stage of a launch).
      expect(rg.u.passiveCount).toBeGreaterThanOrEqual(e.lobbyObjectCap);
      expect(stages.size).toBe(0);
      expect(live.size).toBe(rg.u.passiveCount);
      expect([...live.values()].filter((p) => p.shown.rule === 'pressureFloor' && wall >= p.shown.atWallMs!)).toEqual([]);
      continue;
    }
    const account = `c${i}`;
    const regular = i % regularEvery === regularEvery - 1;
    if (regular) seen(rg, account);
    seen(rg, account);
    ship(rg, `ship${i}`, account, circular(rg.mu, 6_771_000 + (i % 500) * 1000, 0.3 + (i % 7) * 0.1, i), rg.u.liveTick(), {}, 4, null);
    debris(rg, `stage${i}a`, circular(rg.mu, 6_800_000 + (i % 300) * 1000, 0.5, i * 2), rg.u.liveTick(), account, null);
    debris(rg, `stage${i}b`, circular(rg.mu, 6_900_000 + (i % 300) * 1000, 0.7, i * 3), rg.u.liveTick(), account, null);
    const floorMs = (regular ? e.pressureFloor : e.pressureFloorSingleSession) * 1000;
    const view = expiryOf(rg.u, rg.u.vessel(`ship${i}`)!);
    live.set(`ship${i}`, { id: `ship${i}`, account, floorMs, seenWallMs: wall, shown: { atWallMs: view.atWallMs, rule: view.rule }, shownSince: wall });
    for (const id of [`stage${i}a`, `stage${i}b`]) stages.add(id);
    if (rg.u.passiveCount > stats.peak) stats.peak = rg.u.passiveCount;
    if (i % Math.floor(launches / 10) === Math.floor(launches / 10) - 1) stats.counts.push(rg.u.passiveCount);
    if (i % 512 === 0) {
      rg.u.flush();
      rg.storage.batches.length = 0;
    }
  }
  stats.pressuredAccounts = pressured.size;
  return stats;
}

describe('churn where the pressure rule must engage (ARCHITECTURE 15.5, 28.2; lead remark (c))', () => {
  it('staging rules with a cap under the natural plateau: abandoned ships go by pressure, single-session accounts first and nobody inside its floor, the count plateaus at the threshold, no launch is refused, and no ship goes before the date My Ships showed', async () => {
    // Without pressure this churn plateaus at one ship for each launch of the retention: a cap of 100 puts the threshold (70) under it.
    const s = await churnUnderPressure(100, 10_000, null, 25);
    expect(s.threshold).toBe(70);
    expect(s.pressure).toBeGreaterThan(9_000);
    expect(s.refused).toBe(0);
    expect(s.peak).toBeLessThan(100);
    // The plateau is the threshold (by then ships of regulars, who go last), the ships of single sessions that run out
    // their floor, and what one launch adds before the next sweep.
    const pipeline = Math.ceil((60 * 1000) / s.every);
    for (const c of s.counts.slice(1)) {
      expect(c).toBeGreaterThanOrEqual(s.threshold);
      expect(c).toBeLessThanOrEqual(s.threshold + pipeline + 3);
    }
    expect(s.admittedAtCap).toBe(0);
    // EVERY removal by pressure had shown its date for the whole notice (asserted at each; counted here).
    expect(s.shownChecked).toBe(s.pressure);
    expect(s.leastNoticeS).toBeGreaterThanOrEqual(CHURN_NOTICE);
    console.log(`churn under pressure, staging rules with a cap of 100 (threshold ${s.threshold}) and a notice of ${CHURN_NOTICE} s: 10,000 launches at one per ${(s.every / 1000).toFixed(1)} s; passive count by 1,000 launches ${s.counts.join(', ')}; peak ${s.peak} (${s.peakAfterSweep} after a sweep); ${s.pressure} ships went by pressure (${s.pressureRegular} of regulars), ${s.expired} by their own date; 0 launches refused; a ship was kept at most ${s.longestKeptS.toFixed(0)} s after its owner's session (floors 60 s and 180 s); EVERY ONE of the ${s.shownChecked} removals by pressure had shown its removal time for ${s.leastNoticeS.toFixed(0)} s or longer before it went, none before the date; ${s.pressuredAccounts} accounts showed a shortened date`);
  }, 300_000);

  it('a cap inside the floors: launches are refused, each one only while every remaining object belongs to an account seen inside its floor, and the count never passes the cap', async () => {
    // Ten launches fall inside the single-session floor (60 s at one per 6 s): a cap of 8 is reached by ships whose owners were all just seen.
    const s = await churnUnderPressure(8, 3_000, null, 25);
    expect(s.refused).toBeGreaterThan(300);
    expect(s.pressure).toBeGreaterThan(500);
    // THE CAP BINDS: no launch was admitted at or above it, and after every sweep the count is at most the cap
    // (asserted at each). Between two sweeps it stands above it by what the launch admitted last left: its ship
    // and its two spent stages.
    expect(s.admittedAtCap).toBe(0);
    expect(s.peakAfterSweep).toBeLessThanOrEqual(8);
    expect(s.peak).toBeLessThanOrEqual(8 + 2);
    expect(s.shownChecked).toBe(s.pressure);
    expect(s.leastNoticeS).toBeGreaterThanOrEqual(CHURN_NOTICE);
    console.log(`churn at a cap of 8 (threshold ${s.threshold}): 3,000 launch attempts at one per ${(s.every / 1000).toFixed(1)} s; ${s.refused} refused (each with no spent stage left and no ship whose date had come), none admitted at the cap, at most ${s.peakAfterSweep} after a sweep and ${s.peak} between two (the two stages of the launch admitted last), ${s.pressure} ships went by pressure, each after showing its date for ${s.leastNoticeS.toFixed(0)} s or longer; ${s.stagesByPressure} spent stages went at the cap`);
  }, 300_000);

  it('the same cap with spent stages among the objects at every admission (launches three times as fast as the stages expire): the stages go before a launch is refused', async () => {
    const s = await churnUnderPressure(8, 3_000, 2_000, 25);
    expect(s.refused).toBeGreaterThan(1_000);
    expect(s.admittedAtCap).toBe(0);
    expect(s.peakAfterSweep).toBeLessThanOrEqual(8);
    expect(s.peak).toBeLessThanOrEqual(8 + 2);
    // What is nobody's went first: spent stages were taken at the cap (reason `pressure`), and no launch was refused while one was left.
    expect(s.stagesByPressure).toBeGreaterThan(100);
    expect(s.shownChecked).toBe(s.pressure);
    console.log(`churn at a cap of 8 with stages about (one launch attempt per 2 s, stages kept 5 s): ${s.refused} of 3,000 refused (none while a spent stage was left), none admitted at the cap, at most ${s.peakAfterSweep} after a sweep, peak ${s.peak}; ${s.stagesByPressure} spent stages and ${s.pressure} ships went by pressure`);
  }, 300_000);
});

/**
 * PRESSURE_RELEASE_SCALE=1 runs it (the gate does): 83 hours of wall time on the model clock, 5,000 sweeps over
 * up to 35,611 rows, two to three minutes of CPU, which is more than the rest of this suite together. The
 * hour-long notice itself is in every run at a small cap (`pressure.notice`, above, on the default
 * rules), and under churn with the staging rules (the churn where the pressure rule must engage).
 * MEASURED 2026-12-01 (hand-off 0.0): engaged at launch 32,590; plateau 35,610 to 35,611; headroom 14,389.
 */
const RELEASE_SCALE = process.env.PRESSURE_RELEASE_SCALE === '1';

describe('the pressure notice at release scale (15.5; decision D38): the DEFAULT rules, their notice of an hour and their cap, on the model clock', () => {
  it.skipIf(!RELEASE_SCALE)('50,000 single-launch accounts at the sustained rate of the complex: every removal by pressure had shown its date in the census for the whole notice, a session of the owner inside the notice renews, the count plateaus under the cap and no launch is refused', async () => {
    const rg = await rig();
    const e = rg.u.rules.expiry;
    const noticeMs = rg.u.rules.expiry.pressureNotice * 1000;
    expect(noticeMs).toBe(3_600_000);
    const threshold = Math.floor(e.pressureStart * e.lobbyObjectCap);
    const pads = [...padsOf(rg.u).values()].length;
    // The complex at its sustained rate (5.9): one launch every cycle / pads seconds (6 s with 25 pads and 150 s).
    const every = (rg.u.rules.pads.meanCycle * 1000) / pads;
    const LAUNCHES = 50_000;
    interface Shown {
      account: string;
      seenWallMs: number;
      /** What the census entry of the ship shows (the date and its rule), and since when it has shown that. */
      atWallMs: number | null;
      rule: string;
      sinceWallMs: number;
    }
    const ships = new Map<string, Shown>();
    const stages = new Set<string>();
    const look = (id: string): { atWallMs: number | null; rule: string } => {
      const view = expiryOf(rg.u, rg.u.vessel(id)!);
      return { atWallMs: view.atWallMs, rule: view.rule };
    };
    const stats = { refused: 0, peak: 0, engagedAt: -1, pressure: 0, leastNoticeS: Infinity, stagesAtCap: 0, expired: 0, counts: [] as number[], audits: 0, pressured: 0, renewed: 0 };
    /** Owners who come back half-way through their notice (one in 400 of those the rule reaches). */
    const returning: { atWallMs: number; shipId: string; wasAtWallMs: number }[] = [];
    const renewed = new Map<string, number>();
    for (let i = 0; i < LAUNCHES; i++) {
      rg.time.advance(every);
      const wall = rg.time.wallMs();
      // A session of the owner inside the notice: the date is the retention's again, and the census is told.
      while (returning.length > 0 && returning[0]!.atWallMs <= wall) {
        const back = returning.shift()!;
        const s = ships.get(back.shipId)!;
        expect(s.rule).toBe('pressureFloor');
        expect(wall).toBeLessThan(back.wasAtWallMs);
        seen(rg, s.account);
        s.seenWallMs = wall;
        expect(look(back.shipId).rule).toBe('craftRetention');
        expect(pick(rg.u.drainEffects(), 'census').some((c) => c.vesselId === back.shipId)).toBe(true);
        Object.assign(s, look(back.shipId), { sinceWallMs: wall });
        renewed.set(back.shipId, back.wasAtWallMs);
        stats.renewed++;
      }
      rg.u.sweepIfDue();
      if (!admitLaunch(rg.u).ok) stats.refused++;
      // What the directory told, in order: a census entry whose date changed, then (an hour or more later) the removal.
      for (const fx of rg.effects()) {
        if (fx.kind === 'census') {
          const s = ships.get(fx.vesselId);
          if (!s || !rg.u.vessels.has(fx.vesselId)) continue;
          const now = look(fx.vesselId);
          if (now.atWallMs === s.atWallMs && now.rule === s.rule) continue;
          Object.assign(s, now, { sinceWallMs: wall });
          if (now.rule === 'pressureFloor') {
            stats.pressured++;
            // THE DATE IS SET AHEAD BY THE NOTICE, and never before the floor after the owner's session.
            expect(now.atWallMs!).toBeGreaterThanOrEqual(wall + noticeMs);
            expect(now.atWallMs!).toBeGreaterThanOrEqual(s.seenWallMs + e.pressureFloorSingleSession * 1000);
            if (stats.pressured % 400 === 0) returning.push({ atWallMs: wall + noticeMs / 2, shipId: fx.vesselId, wasAtWallMs: now.atWallMs! });
          }
          continue;
        }
        if (fx.kind !== 'removed') continue;
        if (stages.delete(fx.vesselId)) {
          if (fx.reason === 'pressure') stats.stagesAtCap++;
          continue;
        }
        const s = ships.get(fx.vesselId);
        if (!s) continue;
        ships.delete(fx.vesselId);
        if (fx.reason !== 'pressure') {
          stats.expired++;
          continue;
        }
        // EVERY REMOVAL BY PRESSURE WAS VISIBLE IN THE CENSUS FOR THE WHOLE NOTICE: the entry showed the shortened
        // date, the ship did not go before it, and the entry had shown that very date for an hour or longer.
        expect(s.rule, `${fx.vesselId} went by pressure while its entry showed ${s.rule} ${s.atWallMs}`).toBe('pressureFloor');
        expect(wall).toBeGreaterThanOrEqual(s.atWallMs!);
        expect(wall - s.sinceWallMs, `${fx.vesselId} showed its removal time for ${(wall - s.sinceWallMs) / 1000} s`).toBeGreaterThanOrEqual(noticeMs);
        expect(wall - s.seenWallMs).toBeGreaterThanOrEqual(e.pressureFloorSingleSession * 1000);
        expect(renewed.has(fx.vesselId), `${fx.vesselId} went by pressure after its owner's session inside the notice`).toBe(false);
        stats.pressure++;
        stats.leastNoticeS = Math.min(stats.leastNoticeS, (wall - s.sinceWallMs) / 1000);
      }
      const account = `c${i}`;
      seen(rg, account);
      ship(rg, `ship${i}`, account, circular(rg.mu, 6_771_000 + (i % 500) * 1000, 0.3 + (i % 7) * 0.1, i), rg.u.liveTick(), {}, 4, null);
      debris(rg, `stage${i}a`, circular(rg.mu, 6_800_000 + (i % 300) * 1000, 0.5, i * 2), rg.u.liveTick(), account, null);
      debris(rg, `stage${i}b`, circular(rg.mu, 6_900_000 + (i % 300) * 1000, 0.7, i * 3), rg.u.liveTick(), account, null);
      rg.u.drainEffects();
      ships.set(`ship${i}`, { account, seenWallMs: wall, ...look(`ship${i}`), sinceWallMs: wall });
      stages.add(`stage${i}a`).add(`stage${i}b`);
      if (rg.u.passiveCount > stats.peak) stats.peak = rg.u.passiveCount;
      if (stats.engagedAt < 0 && stats.pressured > 0) stats.engagedAt = i;
      if (i % 2500 === 2499) stats.counts.push(rg.u.passiveCount);
      // THE CENSUS WAS TOLD OF EVERY CHANGE: every ten minutes each entry is read afresh and is what the model was told.
      if (i % 100 === 99) {
        stats.audits++;
        for (const [id, s] of ships) {
          const rec = rg.u.vessel(id)!;
          const view = expiryOf(rg.u, rec);
          if (view.atWallMs !== s.atWallMs || view.rule !== s.rule) throw new Error(`${id}: the entry shows ${view.rule} ${view.atWallMs}, the census was last told ${s.rule} ${s.atWallMs}`);
          if (view.rule === 'pressureFloor' && rec.expiresWallMs !== view.atWallMs) throw new Error(`${id}: the row's date is not the entry's`);
        }
      }
      if (i % 512 === 0) {
        rg.u.flush();
        rg.storage.batches.length = 0;
      }
    }
    // NO LAUNCH REFUSED, nothing taken at the cap, and the cap never near.
    expect(stats.refused).toBe(0);
    expect(stats.stagesAtCap).toBe(0);
    expect(stats.peak).toBeLessThan(e.lobbyObjectCap);
    // The rule engaged (the count passed 70 % of the cap), and from then on the count is a PLATEAU: the threshold,
    // the ships whose hour of notice is running, and what the launches between two sweeps add.
    expect(stats.engagedAt).toBeGreaterThan(0);
    const pipeline = Math.ceil(noticeMs / every);
    const after = stats.counts.slice(Math.ceil((stats.engagedAt + 2 * pipeline) / 2500));
    expect(after.length).toBeGreaterThanOrEqual(4);
    for (const c of after) {
      expect(c).toBeGreaterThanOrEqual(threshold);
      expect(c).toBeLessThanOrEqual(threshold + pipeline + 3 * Math.ceil((e.sweepInterval * 1000) / every));
    }
    expect(stats.pressure).toBeGreaterThan(10_000);
    expect(stats.leastNoticeS).toBeGreaterThanOrEqual(noticeMs / 1000);
    // The owners who came back inside their notice kept their ships: not one went at the date it had been given.
    expect(stats.renewed).toBeGreaterThan(20);
    for (const id of renewed.keys()) expect(rg.u.vessels.has(id), `${id} is gone although its owner came back inside the notice`).toBe(true);
    console.log(`pressure at release scale: ${LAUNCHES} single-launch accounts at one launch per ${(every / 1000).toFixed(0)} s (${((LAUNCHES * every) / 3_600_000).toFixed(1)} h of wall time) on the DEFAULT rules (cap ${e.lobbyObjectCap}, threshold ${threshold}, floor ${e.pressureFloorSingleSession / 3600} h, notice ${noticeMs / 1000} s); the rule engaged at launch ${stats.engagedAt}; passive count by 2,500 launches ${stats.counts.join(', ')}; PLATEAU ${Math.min(...after)} to ${Math.max(...after)}, peak ${stats.peak}, HEADROOM under the cap ${e.lobbyObjectCap - stats.peak}; ${stats.pressure} ships went by pressure, EVERY ONE after its census entry had shown its removal date for ${stats.leastNoticeS.toFixed(0)} s or longer (${stats.pressured} dates set, each an hour or more ahead; ${stats.audits} audits of every entry against what the census was told); ${stats.renewed} owners came back half-way through their notice and kept their ships; ${stats.expired} went by their own date; 0 launches refused, 0 objects taken at the cap`);
  }, 600_000);
});

describe('churn (ARCHITECTURE 28.2)', () => {
  it('8,000 distinct accounts launch once each and never return, on staging rules: their ships become nobody\'s and the oldest of those go, so the passive count plateaus under the cap and no spawn is refused for the cap', async () => {
    const defs = await loadDefs(fsDefSource());
    const staging = defs.rules!.staging!;
    expect(staging.id).toBe('staging');
    // (A fifth of the default limit of what is nobody's around one body: the plateau comes sooner.)
    const rg = await rig({ ...staging, expiry: { ...staging.expiry, unownedPerSoi: 1000 } });
    const pads = [...padsOf(rg.u).values()].length;
    // The complex at its sustained rate: one launch every cycle / pads seconds.
    const every = (staging.pads.meanCycle * 1000) / pads;
    let refused = 0;
    let peak = 0;
    const counts: number[] = [];
    for (let i = 0; i < 8_000; i++) {
      rg.time.advance(every);
      rg.u.sweepIfDue();
      if (!admitLaunch(rg.u).ok) refused++;
      const account = `c${i}`;
      seen(rg, account);
      // What one launch leaves behind: the ship parked in orbit, and two spent stages.
      const s = circular(rg.mu, 6_771_000 + (i % 500) * 1000, 0.3 + (i % 7) * 0.1, i);
      ship(rg, `ship${i}`, account, s, rg.u.liveTick(), {}, 4, null);
      debris(rg, `stage${i}a`, circular(rg.mu, 6_800_000 + (i % 300) * 1000, 0.5, i * 2), rg.u.liveTick(), account, null);
      debris(rg, `stage${i}b`, circular(rg.mu, 6_900_000 + (i % 300) * 1000, 0.7, i * 3), rg.u.liveTick(), account, null);
      if (rg.u.passiveCount > peak) peak = rg.u.passiveCount;
      if (i % 1000 === 999) counts.push(rg.u.passiveCount);
      if (i % 64 === 0) rg.effects();
      if (i % 512 === 0) {
        rg.u.flush();
        rg.storage.batches.length = 0;
      }
    }
    expect(refused).toBe(0);
    expect(peak).toBeLessThan(staging.expiry.lobbyObjectCap);
    // A plateau: the second half of the run holds no more than the first half's end, within a sweep's worth.
    const last = counts.at(-1)!;
    const mid = counts[Math.floor(counts.length / 2)]!;
    expect(Math.abs(last - mid)).toBeLessThan(0.05 * mid + 3 * pads);
    console.log(`churn: 8,000 launches at one per ${(every / 1000).toFixed(1)} s on staging rules; passive count by 1,000 launches ${counts.join(', ')}; peak ${peak} of a cap of ${staging.expiry.lobbyObjectCap}`);
  }, 300_000);
});
