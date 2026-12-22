/**
 * THE DIRECTORY'S ROWS FOLLOW A WELD OF DEBRIS (request universe-directory-26, the rows; `UniverseHost.welded`,
 * `lineage.weld`).
 *
 * The island welds a piece of debris into another of its vessels when it holds more vessels than its budget (or
 * a step has more pairs in contact than the rules allow) and says so in `AdvanceReport.merged`. Nothing told the
 * directory: the row of the welded piece stood among the island's vessels, a row that is no member, for good.
 *
 * THE SCENE: a ferry is hit at 150 m/s and both craft break into more pieces than the island's vessel budget,
 * stated at 6 for this flight (it is a field of the rules; the default is 64). The island welds pieces at the
 * control ticks that follow until it is at its budget.
 *
 *   the rows are the members   at the end every vessel the directory counts in the island is a member of it, and
 *                              every member has its row.
 *   the lineage                the row of every piece that was welded and had a row is a tombstone; its
 *                              lineage (a piece welded into a piece that was welded on) ends at a vessel of the
 *                              island, the one the island's last weld of that chain names.
 */
import { describe, expect, it } from 'vitest';
import type { AdvanceReport, MergedFragment } from '@/sim/island';
import { isRetired } from '@/universe/lineage';
import { rulesWith } from './fixtures';
import { FERRY, hostRig } from './hostRig';

describe('the directory\'s rows follow a weld of debris (request universe-directory-26)', () => {
  it('a wreck above the island\'s vessel budget: the island welds pieces of debris, and the row of every welded piece is a tombstone whose lineage ends at a vessel of the island; the rows the directory counts in the island are its members', async () => {
    const rg = await hostRig(rulesWith({ docking: { islandVesselBudget: 6 } }), { recordOps: true, padDuties: false });
    rg.parked('alpha', 'ann', 0, undefined, FERRY);
    rg.parked('beta', null, 60, undefined, FERRY, -150);
    const { islandId } = rg.seat('ann', 'alpha');
    const welds: MergedFragment[] = [];
    /** Each welded piece's holder AT THE END OF ITS REPORT: its `into`, followed through that report's later welds (review 4 of contact-docking, N1). */
    const holderAtEnd = new Map<string, string>();
    /** The welded pieces that had a row when the island said so. */
    const hadRow = new Set<string>();
    rg.host.listener = {
      ...rg.host.listener,
      advanced: (id: string, report: AdvanceReport) => {
        if (id !== islandId || !report.merged) return;
        welds.push(...report.merged);
        const into = new Map(report.merged.map((w) => [w.vesselId, w.intoVesselId] as const));
        for (const w of report.merged) {
          let holder = w.intoVesselId;
          for (let guard = 0; into.has(holder) && guard < report.merged.length; guard++) holder = into.get(holder)!;
          holderAtEnd.set(w.vesselId, holder);
        }
      },
    };
    // (Asked before the host follows the report: `ops` is told before the births and the welds are entered.)
    rg.host.taps.push({
      ops: (id) => {
        if (id !== islandId) return;
        for (const rec of rg.u.vessels.values()) if (rec.status !== 'tombstone' && rec.islandId === islandId) hadRow.add(rec.id);
      },
    });
    await rg.fly(8);
    // The scene did what it is for: the island was above its budget and welded, by that rule.
    expect(welds.length).toBeGreaterThan(3);
    expect(new Set(welds.map((w) => w.rule))).toEqual(new Set(['budget']));
    const h = rg.host.islands.get(islandId)!;
    const members = h.island.members.map((m) => m.vessel.id).sort();
    expect(members.length).toBeLessThanOrEqual(6);
    // THE ROWS ARE THE MEMBERS.
    expect([...rg.u.islands.get(islandId)!.vessels].sort()).toEqual(members);
    for (const id of members) expect(rg.u.vessels.get(id)?.status === 'attended' || rg.u.vessels.get(id)?.status === 'unattended', id).toBe(true);
    // THE LINEAGE of every welded piece that had a row: a tombstone that names the vessel its parts went into, and so on to a vessel of the island.
    const followed = [...new Set(welds.map((w) => w.vesselId))].filter((id) => hadRow.has(id));
    expect(followed.length).toBeGreaterThan(0);
    // (AN ID IS WELDED ONCE: the island never issues the id of a welded piece again, so every weld names another row.)
    expect(new Set(welds.map((w) => w.vesselId)).size).toBe(welds.length);
    const destroyed = new Set(rg.fates.map((x) => x.vesselId));
    let live = 0;
    for (const id of followed) {
      const row = rg.u.vessels.get(id)!;
      expect(row.status, id).toBe('tombstone');
      expect(isRetired(row), `${id} is the row of a piece a weld ended`).toBe(true);
      // (The vessel that holds its parts at the end of the report of its one weld: its `into`, or where that report's later
      // welds put it - universe F24, review 4 of contact-docking's N1; until then the `into` alone, and a piece welded into
      // one born and welded on in the same report kept a row that was no member.)
      expect(row.mergedInto, id).toBe(holderAtEnd.get(id));
      expect(row.crafts, id).toEqual([]);
      // ITS LINEAGE ENDS AT A VESSEL OF THE ISLAND, OR AT ONE THAT WAS DESTROYED SINCE (a piece welded into a stage
      // that hit the ground a second later: whatever pointed at the piece now points at nothing, which is true).
      const end = rg.u.vessel(id);
      if (end !== null) {
        expect(members, `${id} leads to ${end.id}`).toContain(end.id);
        live++;
        continue;
      }
      let last = row;
      for (let next = rg.u.vessels.get(last.mergedInto!); next; next = next.mergedInto !== null ? rg.u.vessels.get(next.mergedInto) : undefined) last = next;
      expect(last.status, `the chain of ${id} ends at a tombstone`).toBe('tombstone');
      expect(rg.u.vessels.has(last.mergedInto!), `the vessel ${last.mergedInto} that ${id} ends at has no row`).toBe(false);
      expect(destroyed.has(last.mergedInto!), `${id} ends at ${last.mergedInto}, which the island reported destroyed`).toBe(true);
    }
    expect(live, 'welded pieces whose lineage ends at a vessel of the island').toBeGreaterThan(0);
    rg.host.dispose();
  }, 120_000);

  // REQUEST contact-docking-2, SECTION 3, AS THE ISLAND FLIES IT SINCE ITS 3a66d9f1 (the island retires the id of a
  // welded piece and issues the next generation for a piece that breaks off later under the same root part). Until
  // then the island issued `alpha~vela-2v` twice, for two craft, and the directory reopened the first one's
  // tombstone: the lineage of the first was gone. NOW THE TWO ARE TWO ROWS, each with its own lineage, and the
  // directory itself never lets a row a weld ended be borne again (`lineage.isRetired`), whoever says the id.
  it('A WELD, THEN A BREAK UNDER THE SAME ROOT: the second piece bears the next generation of the id and has a row of its own; the first row stays the tombstone of the first piece, with its lineage; and a vessel born under an id a weld retired is refused by the directory, the tombstone untouched', async () => {
    const rg = await hostRig(rulesWith({ docking: { islandVesselBudget: 6 } }), { recordOps: true, padDuties: false });
    rg.parked('alpha', 'ann', 0, undefined, FERRY);
    rg.parked('beta', null, 60, undefined, FERRY, -150);
    const { islandId } = rg.seat('ann', 'alpha');
    const welds: MergedFragment[] = [];
    rg.host.listener = {
      ...rg.host.listener,
      advanced: (id: string, report: AdvanceReport) => {
        if (id === islandId && report.merged) welds.push(...report.merged);
      },
    };
    await rg.fly(8);
    // The flight of the request: one root part bore two pieces, the second after the first was welded away.
    const generations = welds.map((w) => w.vesselId).filter((id) => /~\d+$/.test(id));
    expect(generations.length, `the welds: ${welds.map((w) => `${w.vesselId} > ${w.intoVesselId}`).join(', ')}`).toBeGreaterThan(0);
    const second = generations[0]!;
    const first = second.replace(/~\d+$/, '');
    const firstWeld = welds.find((w) => w.vesselId === first)!;
    const secondWeld = welds.find((w) => w.vesselId === second)!;
    expect(firstWeld, `${first} was welded before ${second} came to be`).toBeDefined();
    expect(welds.indexOf(firstWeld)).toBeLessThan(welds.indexOf(secondWeld));
    // TWO ROWS, TWO LINEAGES: neither took the other's place.
    const a = rg.u.vessels.get(first)!;
    const b = rg.u.vessels.get(second)!;
    expect(a).toMatchObject({ status: 'tombstone', mergedInto: firstWeld.intoVesselId });
    expect(b).toMatchObject({ status: 'tombstone', mergedInto: secondWeld.intoVesselId });
    expect(isRetired(a) && isRetired(b)).toBe(true);
    expect(a.lineageTick!).toBeLessThan(b.lineageTick!);
    // THE DIRECTORY'S OWN LINE: a vessel born under the retired id (an island that knows nothing of the weld) is refused, and said.
    const record = rg.u.islands.get(islandId)!;
    const logs = (): number => rg.u.effects.filter((e) => e.kind === 'log' && e.what === 'born').length;
    const before = logs();
    const lineage = { mergedInto: a.mergedInto, lineageTick: a.lineageTick };
    const born = rg.u.holder.born(islandId, { id: first, kind: 'debris', crafts: [], bodyId: record.bodyId, landed: false, r: { x: 7e6, y: 0, z: 0 }, v: { x: 0, y: 7500, z: 0 }, radius: 1, massKg: 10 }, record.epoch);
    expect(born, 'a row a weld ended is never reopened by another craft').toBeNull();
    expect(logs() - before).toBe(1);
    expect({ status: a.status, mergedInto: a.mergedInto, lineageTick: a.lineageTick }).toEqual({ status: 'tombstone', ...lineage });
    expect(record.vessels.has(first)).toBe(false);
    rg.host.dispose();
  }, 120_000);

  // THE PIECES OF A WRECK UNDER THE IDENTITY SCHEME (request universe-directory-48, item 2; restated by F21 - the crash
  // law, request -46, moved the scene, and the scheme took its premise). Until island codec 8 an island issued a piece's
  // id from a count of its own and RETIRED the ids of welded pieces, and the retired ids travelled with a piece that left
  // for another island or a stay outside them (request universe-directory-32, section 3: the `add` row, `retired/<id>`).
  // NOW A PIECE'S ID IS ITS ROOT PART'S ORIGIN AND COUNT, MADE BY THE VESSEL PACKAGE AND NEVER MADE TWICE: there is
  // nothing to carry (`Island.retiredIds()` is the frozen empty list) and the law of the rows is the piece's own id.
  // What the case holds of it, in the wreck above the budget (welds and re-breaks under one root): EVERY PIECE IS BORN
  // UNDER AN ID NO ROW EVER HAD (none twice, none an id issued before it was born) - so no birth is refused, and every
  // member has its own row; NO ISLAND RETIRES ANYTHING, and nothing is written beside a piece outside the islands; and a
  // host restored from the store holds the same islands to the hash. (The carriers of the retired ids - `keepRetired`,
  // `retiredOf`, an `add` row's `retired` - stay inert until a drain; the replay of a stored row of before stays.)
  it('THE PIECES OF A WRECK UNDER THE IDENTITY SCHEME (request universe-directory-48): every piece is born under an id no row ever had, no island retires anything and nothing is written beside a piece outside the islands, no birth is refused, every member has its row, and a host restored from the store holds the same islands', async () => {
    const rg = await hostRig(rulesWith({ docking: { islandVesselBudget: 6 } }), { recordOps: true, padDuties: false });
    rg.parked('alpha', 'ann', 0, undefined, FERRY);
    rg.parked('beta', null, 60, undefined, FERRY, -150);
    const { islandId } = rg.seat('ann', 'alpha');
    // (Every id the directory had issued when each piece was told born, and the pieces in the order they were.)
    const born: string[] = [];
    const clashes: string[] = [];
    rg.host.taps.push({
      born: (_island, vesselId) => {
        if (born.includes(vesselId)) clashes.push(`${vesselId} born twice`);
        born.push(vesselId);
      },
    });
    const issuedBefore = new Set([...rg.u.vessels.keys(), ...rg.u.goneIds]);
    await rg.fly(30);
    expect(born.length, 'the wreck broke into pieces').toBeGreaterThan(3);
    for (const id of born) if (issuedBefore.has(id)) clashes.push(`${id} was issued before the flight`);
    expect(clashes).toEqual([]);
    expect(rg.host.refusedBirths, 'births refused').toBe(0);
    for (const h of rg.host.islands.values()) {
      expect(h.island.retiredIds(), `island ${h.id} retires nothing`).toEqual([]);
      const rec = rg.u.islands.get(h.id)!;
      for (const m of h.island.members) expect(rec.vessels.has(m.vessel.id) || rec.copies.has(m.vessel.id), `${m.vessel.id} of ${h.id} has its row`).toBe(true);
    }
    rg.u.flush();
    const beside = rg.storage.read()!.rows.get('host')!;
    expect([...beside.keys()].filter((k) => k.startsWith('retired/')), 'ids written beside a piece outside the islands').toEqual([]);
    // A RESTORED HOST HOLDS THE SAME islands, to the hash.
    const before = [...rg.host.islands.values()].map((h) => `${h.id}@${h.island.tick}=${h.island.hash()}`).sort();
    await rg.restore();
    expect([...rg.host.islands.values()].map((h) => `${h.id}@${h.island.tick}=${h.island.hash()}`).sort()).toEqual(before);
    rg.host.dispose();
  }, 300_000);
});
