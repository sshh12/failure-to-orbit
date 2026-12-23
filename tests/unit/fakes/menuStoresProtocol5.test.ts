/**
 * The menu fixture's members of protocol 5 (2026-12-01), against the contracts and the directory's own words:
 *  - `LaunchQueueEntry.reason` (`LaunchDelay`): whenever the estimate GROWS the entry states a kind and the
 *    seconds it adds; while the estimate is the planned one it states none;
 *  - what was removed while the account had no session (`RemovedShip`; the store is the shell session's until
 *    `ClientStores` carries it);
 *  - the ships of an owner who is online: no date, and the directory's sentence (src/universe/expiry.ts).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, WIRE_CONSTANTS, WIRE_RANGES, type LaunchDelay, type RemovedShip } from '@/core/contracts/net';
import type { SpawnRequest } from '@/core/contracts/session';
import { presentableVehicleIds } from '@/core/access/presentable';
import { padOf } from '@/core/defs/sites';
import { createMenuFixture, menuRemovedFixture, menuShipsFixture } from '@/core/fakes/menuStores';
import { expiryOf } from '@/universe/expiry';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { circular, fly, rig, ship } from '../../universe/fixtures';

const KINDS: LaunchDelay['kind'][] = ['padOccupied', 'stayExtended', 'padWithdrawn'];
const REASONS: RemovedShip['reason'][] = ['expired', 'limit', 'pressure', 'rolledBack', 'recovered', 'lost', 'burnedUp', 'impact', 'collision', 'crewLost', 'destroyed'];
const NOW = 1_800_000_000_000;

let defs: DefLibrary;
let request: SpawnRequest;
beforeAll(async () => {
  defs = await loadLibrary();
  const site = Object.values(defs.sites)[0]!;
  request = { vehicleId: Object.keys(defs.vehicles)[0]!, site: site.id, pad: padOf(site).id, slot: { kind: 'live' }, name: 'Test 1' };
});

describe('the launch queue entry states why its estimate grew', () => {
  it('live: every growth of the estimate carries a reason of the contract with the seconds it adds; the planned estimate carries none', () => {
    const f = createMenuFixture(defs, { padLoad: 'full', live: true, queueStart: 6, queueStepSeconds: 60 });
    void f.universe.spawn(request);
    const first = f.stores.launchQueue.get()!;
    expect(first.reason ?? null).toBeNull();
    let last = first;
    let grew = 0;
    let cleared = 0;
    const kinds = new Set<string>();
    for (let i = 0; i < 330; i++) {
      f.advance(1);
      const e = f.stores.launchQueue.get();
      if (!e) break;
      if (e.etaSeconds > last.etaSeconds + 0.5) {
        grew++;
        expect(e.reason, `the estimate grew from ${last.etaSeconds} to ${e.etaSeconds} s`).not.toBeNull();
        expect(KINDS).toContain(e.reason!.kind);
        // What the reason adds is what the estimate grew by (a second of the clock has passed meanwhile).
        expect(e.reason!.seconds).toBeGreaterThanOrEqual(e.etaSeconds - last.etaSeconds - 0.01);
        expect(e.reason!.seconds).toBeLessThanOrEqual(e.etaSeconds - last.etaSeconds + 1.01);
        kinds.add(e.reason!.kind);
      }
      if (e.position !== last.position) {
        // The queue moved up: the estimate is the timetable's plan again.
        cleared++;
        expect(e.reason ?? null).toBeNull();
        expect(e.etaSeconds).toBeCloseTo(e.position * 60, 0);
      }
      last = e;
    }
    expect(grew).toBeGreaterThan(3);
    expect(cleared).toBeGreaterThan(2);
    // More than one kind turns up over a few minutes of a live lobby.
    expect(kinds.size).toBeGreaterThan(1);
  });

  it('at rest the estimate only shrinks and no reason is ever stated; delayQueue states one until the queue moves up', () => {
    const f = createMenuFixture(defs, { padLoad: 'full', queueStart: 3, queueStepSeconds: 30 });
    // Nothing waits: a delay has nothing to act on.
    f.delayQueue({ kind: 'padOccupied', seconds: 140 });
    expect(f.stores.launchQueue.get()).toBeNull();
    void f.universe.spawn(request);
    for (let i = 0; i < 20; i++) {
      f.advance(1);
      expect(f.stores.launchQueue.get()!.reason ?? null).toBeNull();
    }
    const before = f.stores.launchQueue.get()!;
    f.delayQueue({ kind: 'stayExtended', seconds: 140 });
    const after = f.stores.launchQueue.get()!;
    expect(after).not.toBe(before);
    expect(after.reason).toEqual({ kind: 'stayExtended', seconds: 140 });
    expect(after.etaSeconds).toBeCloseTo(before.etaSeconds + 140, 6);
    expect(after.position).toBe(before.position);
    // A second reason replaces the first and adds to the estimate.
    f.delayQueue({ kind: 'padWithdrawn', seconds: 45 });
    expect(f.stores.launchQueue.get()!.reason).toEqual({ kind: 'padWithdrawn', seconds: 45 });
    expect(f.stores.launchQueue.get()!.etaSeconds).toBeCloseTo(before.etaSeconds + 185, 6);
    // The next step of the queue: one place up, the planned estimate, no reason.
    f.advance(10);
    const moved = f.stores.launchQueue.get()!;
    expect(moved.position).toBe(before.position - 1);
    expect(moved.reason ?? null).toBeNull();
    expect(moved.etaSeconds).toBeCloseTo(moved.position * 30, 0);
  });
});

describe('what was removed while the account had no session', () => {
  it('is empty unless the fixture is given a list, and is stated as given', () => {
    expect(createMenuFixture(defs).removedShips.get()).toEqual([]);
    const removed = menuRemovedFixture(defs, NOW);
    const f = createMenuFixture(defs, { removed });
    expect(f.removedShips.get()).toEqual(removed);
    // The contract's member is that same store; the stand-in beside `stores` goes when the shell reads the member.
    expect(f.stores.removedShips).toBe(f.removedShips);
    expect(createMenuFixture(defs).stores.removedShips?.get()).toEqual([]);
    // A store like the others: a new list is a new version, and listeners hear of it.
    let heard = 0;
    f.removedShips.subscribe(() => heard++);
    const v = f.removedShips.version;
    f.removedShips.set([]);
    expect(f.removedShips.version).toBe(v + 1);
    expect(heard).toBe(1);
  });

  it('the recorded list is one the wire could carry: oldest first, inside the account retention, names within the limit, reasons of the contract', () => {
    const removed = menuRemovedFixture(defs, NOW);
    expect(removed.length).toBeGreaterThanOrEqual(3);
    expect(removed.length).toBeLessThanOrEqual(WIRE_CONSTANTS.removedShipsMax);
    const shown = presentableVehicleIds(defs);
    for (const r of removed) {
      expect(REASONS).toContain(r.reason);
      expect(Object.keys(defs.vehicles)).toContain(r.vehicleId);
      if (shown.length > 0) expect(shown).toContain(r.vehicleId);
      expect(r.removedWallMs).toBeLessThan(NOW);
      expect(NOW - r.removedWallMs).toBeLessThan(DEFAULT_UNIVERSE_RULES.expiry.accountRetention * 1000);
      expect(new TextEncoder().encode(r.name).length).toBeLessThanOrEqual(WIRE_RANGES.maxNameBytes);
      expect(r.name).not.toMatch(/[\u0000-\u001f]/);
    }
    for (let i = 1; i < removed.length; i++) expect(removed[i]!.removedWallMs).toBeGreaterThanOrEqual(removed[i - 1]!.removedWallMs);
    expect(new Set(removed.map((r) => r.craftId)).size).toBe(removed.length);
    // The two a returning player meets most: a ship that lapsed, and a craft left on its pad.
    expect(removed.map((r) => r.reason)).toEqual(expect.arrayContaining(['expired', 'rolledBack']));
    // None of them is still among the account's ships.
    const ships = menuShipsFixture(defs, NOW).map((s) => s.craftId);
    for (const r of removed) expect(ships).not.toContain(r.craftId);
  });
});

describe('the ships of an owner who is online', () => {
  it('state no date and the directory own sentence, word for word', async () => {
    const ships = menuShipsFixture(defs, NOW);
    const idle = ships.filter((s) => s.sessionState === 'idle');
    expect(idle.length).toBeGreaterThan(0);
    for (const s of idle) {
      expect(s.expiry.atWallMs).toBeNull();
      expect(s.expiry.rule).toBe('craftRetention');
      expect(s.expiry.reasonText).toBe('Kept while its owner is online');
    }
    const flown = ships.filter((s) => s.sessionState !== 'idle');
    expect(flown.length).toBeGreaterThan(0);
    for (const s of flown) {
      expect(s.expiry.atWallMs).toBeNull();
      expect(s.expiry.rule).toBe('attended');
    }
    // The directory says the same of a ship that is parked and of one that is flown.
    const rg = await rig();
    rg.u.connect('ann');
    for (const id of ['parked', 'flown']) ship(rg, id, 'ann', circular(rg.mu, 7_000_000 + 10_000 * id.length));
    fly(rg, 'ann', 'flown');
    const said = (id: string) => expiryOf(rg.u, rg.u.vessel(id)!);
    for (const s of ships) expect({ ...s.expiry, protectedBy: null }).toMatchObject(said(s.sessionState === 'idle' ? 'parked' : 'flown'));
  });
});
