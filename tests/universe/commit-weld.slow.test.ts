/**
 * A COMMITTED COPY IS THE ISLAND'S IN ITS BYTES TOO (request universe-directory-35; `claims.commit`, switch
 * `U4.commit.told`).
 *
 * A vessel that enters the universe by value reaches an island as an admitted copy; the island is told its
 * reservation (`{ kind: 'reservation', state: 'granted' }`) when the directory grants it. AT THE COMMIT the
 * directory's row lets the reservation go and the vessel is the island's like any other member; until this
 * case the ISLAND was told nothing, its member stayed `reservation: 'granted'` for as long as it lived, and the
 * island's weld rule (`mergeable`: a member that is reserved is never welded) refused it: debris that entered by
 * value was never welded, neither by the cost backstop of contact (`contactPairBudget`) nor under the vessel
 * budget. NOW the commit tells the island `'committed'` at the commit's tick (request -37: the word of the island's
 * codec 4, whose weld rule takes an admitted copy only once it is committed; 24388539 said `'none'`, which the island
 * now keeps for a copy admitted and never reserved, a passive vessel's that is never welded): an input of the
 * island's journal (the member's reservation is island state, in its bytes and its hash, and a replay has it where
 * the commit was).
 *
 * THE SCENE: Ann's capsule on the low orbit and, 40 m from it, three apex covers of other wrecks (60 kg each,
 * debris with a lineage) entered BY VALUE (`UniverseHost.enter`: passive rows in the far set of the live clock),
 * stacked face to face 2 m apart, the outer two closing on the middle one at 0.3 m/s; the pair budget of contact
 * is stated at 1. Ann is seated: the island admits the three as copies and the directory grants their
 * reservations (they are inside the armed margin); each is committed (the call contact's first touch makes,
 * `Universe.commit`). The covers meet some 5 s later: two pairs in one step against a budget of one.
 */
import { describe, expect } from 'vitest';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { AdvanceReport, MergedFragment } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';
import { debrisOf, shedPieces } from '../unit/docking/wreckScenes';
import { setup } from '../unit/sim-island/helpers';
import { rulesWith } from './fixtures';
import { CAPSULE, hostRig, type HostRig } from './hostRig';
import { rule } from './mutation';

const COVERS = ['wreck-00', 'wreck-01', 'wreck-02'] as const;
/** The covers' places along the orbit (BCI +Y, their own axis: face to face) and how fast each moves along it, m and m/s. */
const ALONG = [0, -2, 2];
const CLOSING = [0, 0.3, -0.3];

/** The vessel ids the covers have (a piece of another wreck: `<wreck>.<root>`), by wreck. */
type Ids = Record<(typeof COVERS)[number], string>;

/** A cover of `wreck` at `along` metres from the rig's orbit point 40 m ahead of Ann, moving `dv` along the orbit, in BCI of the Earth. */
function coverAt(rg: HostRig, cover: Vessel, wreck: string, along: number, dv: number): Vessel {
  const v = debrisOf(cover, wreck, v3.zero());
  const speed = Math.sqrt(rg.mu / rg.leo);
  const at: Vec3 = { x: 0, y: 40 + along, z: 0 };
  v.r = v3.add({ x: rg.leo, y: 0, z: 0 }, at);
  v.v = { x: 0, y: speed + dv, z: 0 };
  v.q = quat.identity();
  return v;
}

describe('a committed copy is the island\'s in its bytes too (request universe-directory-35)', () => {
  rule('U4.commit.told', 'DEBRIS ENTERED BY VALUE, ADMITTED, RESERVED AND COMMITTED IS WELDED BY CONTACT\'S COST BACKSTOP: the island is told at the commit that the member is committed (one `reservation` input of state `committed` a commit, in the journal at the commit\'s tick), and three covers that meet two pairs at once over a pair budget of one weld', async () => {
    const rg = await hostRig(rulesWith({ contact: { contactPairBudget: 1 } }), { recordOps: true, padDuties: false });
    const cover = shedPieces(setup(rg.defs))[0]!;
    expect(cover.mp.mass).toBeLessThan(100);
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), CAPSULE);
    const ids = {} as Ids;
    for (let k = 0; k < COVERS.length; k++) {
      const v = coverAt(rg, cover, COVERS[k]!, ALONG[k]!, CLOSING[k]!);
      ids[COVERS[k]!] = v.id;
      rg.host.enter(v, rg.earth, rg.u.liveTick());
      expect(rg.u.vessels.get(v.id)!.status).toBe('passive');
    }
    const pieces = Object.values(ids);
    const { islandId, island } = rg.seat('ann', 'alpha');
    const welds: MergedFragment[] = [];
    rg.host.listener = {
      ...rg.host.listener,
      advanced: (id: string, report: AdvanceReport) => {
        if (id === islandId && report.merged) welds.push(...report.merged);
      },
    };
    await rg.fly(1);
    // ADMITTED AND RESERVED: each a copy of the island's record that the directory granted, and the island holds it reserved.
    const record = rg.u.islands.get(islandId)!;
    for (const id of pieces) {
      expect(record.copies.get(id)?.reservation, id).toBe('granted');
      expect(island.member(id)?.reservation, id).toBe('granted');
    }
    expect(welds).toEqual([]);
    // COMMITTED (the call contact's first touch makes): the vessel is the island's.
    const rowsBefore = rg.journal(islandId).length;
    for (const id of pieces) expect(rg.u.commit(islandId, record.epoch, id), id).toMatchObject({ ok: true });
    rg.host.settle();
    for (const id of pieces) {
      expect(rg.u.vessels.get(id)!.status, id).toBe('unattended');
      expect(record.vessels.has(id) && !record.copies.has(id), id).toBe(true);
      expect(rg.u.vessels.get(id)!.reservation, id).toBeNull();
    }
    // (What the island was told at the commit, and what it holds of the members' reservations: asserted after the flight.)
    const commitTick = island.tick;
    const told = rg.journal(islandId).slice(rowsBefore).filter((r) => r.kind === 'input' && (r.input as { kind: string }).kind === 'reservation');
    const held = pieces.map((id) => `${id} ${island.member(id)?.reservation}`);
    // THE COVERS MEET: two pairs in a step against a budget of one, and the cost backstop welds the slowest pair of debris.
    const retiredBefore = island.retiredIds().length;
    await rg.fly(10);
    expect(welds.length, `welds of the covers; the members' reservations after the commits: ${held.join(', ')}`).toBeGreaterThan(0);
    // THE ISLAND WAS TOLD: one `reservation` input of state `committed` a commit, in the journal at the commit's tick, and the member was committed.
    expect(told.map((r) => (r.input as { vesselId: string; state: string }).vesselId).sort()).toEqual([...pieces].sort());
    for (const r of told) expect({ state: (r.input as { state: string }).state, tick: r.tick }).toEqual({ state: 'committed', tick: commitTick });
    expect(held).toEqual(pieces.map((id) => `${id} committed`));
    for (const w of welds) {
      expect(w.rule).toBe('contact');
      expect(pieces).toContain(w.vesselId);
      expect(pieces).toContain(w.intoVesselId);
    }
    // THE ENDED IDS ARE THE VESSELS' (way 2, contact-docking's d4ae7194; request universe-directory-41): a cover welded
    // into ANOTHER wreck's cover ends an id of a lineage no member holds any more - its parts are the other craft's now -
    // which no division can derive again, so no vessel keeps it and the island's derived `retiredIds()` does not grow
    // (it grows only for a weld into a piece of its own lineage). THE LAW - a welded id is never born again - is the
    // directory's: every welded cover is a tombstone (below), and no member of the island holds it.
    expect(island.retiredIds().length).toBe(retiredBefore);
    for (const w of welds) expect(island.member(w.vesselId), `${w.vesselId} welded`).toBeNull();
    // The directory follows the weld (`UniverseHost.welded`): the row of the welded cover is a tombstone that names the one it went into.
    for (const w of welds) expect(rg.u.vessels.get(w.vesselId)).toMatchObject({ status: 'tombstone', mergedInto: w.intoVesselId });
    // Ann's capsule is never welded.
    expect(island.member('alpha')).not.toBeNull();
    rg.host.dispose();
  }, 120_000);

  // REQUEST universe-directory-26, ITEM 1: WHAT THE HOST KEEPS APART FROM EVERY WELD (`UniverseHost.protectMembers`;
  // the island's `protect` input since contact-docking's 42c12e25, the member's flag in its bytes). The same three
  // covers, committed; Ann targets the middle one, which both pairs touch: a protected member is never welded away
  // and takes no weld, so nothing welds.
  rule('host.protect', 'A PIECE OF DEBRIS A PILOT TARGETS IS KEPT APART FROM EVERY WELD: the host gives the island one `protect` input for it at a control tick (journaled), the member is protected in the island\'s bytes, and the covers that meet it two pairs at once over a pair budget of one weld nothing; when she lets the target go the protection is taken back', async () => {
    const rg = await hostRig(rulesWith({ contact: { contactPairBudget: 1 } }), { recordOps: true, padDuties: false });
    const cover = shedPieces(setup(rg.defs))[0]!;
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), CAPSULE);
    const ids = {} as Ids;
    for (let k = 0; k < COVERS.length; k++) {
      const v = coverAt(rg, cover, COVERS[k]!, ALONG[k]!, CLOSING[k]!);
      ids[COVERS[k]!] = v.id;
      rg.host.enter(v, rg.earth, rg.u.liveTick());
    }
    const middle = ids['wreck-00'];
    const { islandId, island } = rg.seat('ann', 'alpha');
    const welds: MergedFragment[] = [];
    rg.host.listener = {
      ...rg.host.listener,
      advanced: (id: string, report: AdvanceReport) => {
        if (id === islandId && report.merged) welds.push(...report.merged);
      },
    };
    rg.u.setTarget('ann', middle);
    await rg.fly(1);
    const record = rg.u.islands.get(islandId)!;
    for (const id of Object.values(ids)) expect(rg.u.commit(islandId, record.epoch, id), id).toMatchObject({ ok: true });
    rg.host.settle();
    await rg.fly(10);
    const protects = (): { vesselId: string; on: boolean }[] => rg.journal(islandId).filter((r) => r.kind === 'input' && (r.input as { kind: string }).kind === 'protect').map((r) => {
        const input = r.input as { vesselId: string; on: boolean };
        return { vesselId: input.vesselId, on: input.on };
      });
    // NOTHING WELDS: the middle cover, which both pairs touch, is protected.
    expect(welds.map((w) => `${w.vesselId} > ${w.intoVesselId}`)).toEqual([]);
    expect(island.member(middle)?.protected).toBe(true);
    // ONE INPUT, for the target and for nothing else (the other covers and Ann's capsule are no target).
    expect(protects()).toEqual([{ vesselId: middle, on: true }]);
    for (const id of [ids['wreck-01'], ids['wreck-02'], 'alpha']) expect(island.member(id)?.protected, id).toBe(false);
    // SHE LETS IT GO: the protection is taken back at the next control tick, by one input.
    rg.u.setTarget('ann', null);
    await rg.fly(0.5);
    expect(protects()).toEqual([
      { vesselId: middle, on: true },
      { vesselId: middle, on: false },
    ]);
    expect(island.member(middle)?.protected).toBe(false);
    rg.host.dispose();
  }, 120_000);

  // GROUP B (i): THE FIRST TOUCH COMMITS A RESERVED COPY (`UniverseHost.firstTouch`). The same three covers, NOT
  // committed by the case: the host commits each when the island's advance touches it, the copies of one advance
  // together (none a clearing pair of another), and the pile welds. Until this nothing at the host called `commit`,
  // and debris that entered by value and touched stayed a reserved copy.
  rule(['U4.firstTouch', 'U4.firstTouch.together'], 'THE FIRST TOUCH COMMITS: three covers entered by value, granted and never committed by anybody but the host, meet; the host commits each one the advance touched (its row the island\'s, the island told it is committed), none a clearing pair of another, and the pile welds by the rule `contact`', async () => {
    const rg = await hostRig(rulesWith({ contact: { contactPairBudget: 1 } }), { recordOps: true, padDuties: false });
    const cover = shedPieces(setup(rg.defs))[0]!;
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), CAPSULE);
    const ids = {} as Ids;
    for (let k = 0; k < COVERS.length; k++) {
      const v = coverAt(rg, cover, COVERS[k]!, ALONG[k]!, CLOSING[k]!);
      ids[COVERS[k]!] = v.id;
      rg.host.enter(v, rg.earth, rg.u.liveTick());
    }
    const pieces = Object.values(ids);
    const { islandId, island } = rg.seat('ann', 'alpha');
    const welds: MergedFragment[] = [];
    rg.host.listener = {
      ...rg.host.listener,
      advanced: (id: string, report: AdvanceReport) => {
        if (id === islandId && report.merged) welds.push(...report.merged);
      },
    };
    await rg.fly(1);
    const record = rg.u.islands.get(islandId)!;
    for (const id of pieces) expect(record.copies.get(id)?.reservation, id).toBe('granted');
    // NOTHING TOUCHED YET: nothing is committed.
    for (const id of pieces) expect(rg.u.vessels.get(id)!.status, id).toBe('passive');
    await rg.fly(10);
    const committed = (rg.storage.batches.flatMap((b) => b.writes) as { kind: string; vesselId?: string; result?: string }[]).filter((w) => w.kind === 'reservation' && w.result === 'committed').map((w) => w.vesselId!);
    // THE THREE WERE TOUCHED AND COMMITTED BY THE HOST, each once; the island was told each time; no clearing pair among them.
    expect([...committed].sort()).toEqual([...pieces].sort());
    const told = rg.journal(islandId).filter((r) => r.kind === 'input' && (r.input as { kind: string; state?: string }).kind === 'reservation' && (r.input as { state: string }).state === 'committed');
    expect(told.length).toBe(pieces.length);
    expect([...record.clearing.keys()].filter((key) => pieces.some((id) => key.includes(id)))).toEqual([]);
    // AND THE PILE WELDS.
    expect(welds.length, 'welds of the covers').toBeGreaterThan(0);
    for (const w of welds) expect(w.rule).toBe('contact');
    for (const id of pieces) expect(rg.u.vessels.get(id)!.status === 'unattended' || rg.u.vessels.get(id)!.status === 'tombstone', id).toBe(true);
    expect(island.member('alpha')).not.toBeNull();
    rg.host.dispose();
  }, 120_000);
});
