/**
 * 'committed' SAID AGAIN AFTER A RESTORE FROM A CHECKPOINT OF ISLAND CODEC VERSION 3 (request universe-directory-37
 * (3); `UniverseHost.sayCommitted`).
 *
 * The word 'committed' came with island codec version 4 (contact-docking's 5c6094c0): a checkpoint written at
 * version 3 holds a copy the directory had committed as 'none' (its fixture's shape: tests/unit/sim-island/
 * fixtureV3), and the island welds an admitted copy only once it is 'committed'. THE SCENE is commit-weld's first
 * case (three apex covers of other wrecks entered by value 40 m ahead of Ann's capsule, two of them closing on the
 * third, the rules' pair budget one): the covers are admitted, granted and committed; the store's checkpoint of the
 * island at that moment is laid down again AS A VERSION-3 WRITER WROTE IT (the same island, the committed members
 * 'none'); the directory and the host are restored from that store (`restoreUniverse`, `restoreHost`).
 *
 *   said again   the restored island holds the three covers 'committed': one journaled `reservation` input each,
 *                at the island's tick, in vessel-id order
 *   welded       flown on, the covers meet and the island's cost backstop welds them by the rule 'contact'
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_CHECKPOINT_CADENCE } from '@/core/contracts/universe';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { AdvanceReport, MergedFragment } from '@/sim/island';
import { decodeIsland } from '@/sim/island';
import { encodeIsland } from '@/sim/island/codec';
import type { IslandImpl } from '@/sim/island/island';
import type { Vessel } from '@/sim/vessel';
import { debrisOf, shedPieces } from '../unit/docking/wreckScenes';
import { setup } from '../unit/sim-island/helpers';
import { rulesWith } from './fixtures';
import { CAPSULE, hostRig, type HostRig } from './hostRig';

const COVERS = ['wreck-00', 'wreck-01', 'wreck-02'] as const;
const ALONG = [0, -2, 2];
const CLOSING = [0, 0.3, -0.3];

/** A cover of `wreck` at `along` metres from the rig's orbit point 40 m ahead of Ann, moving `dv` along the orbit (commit-weld's `coverAt`). */
function coverAt(rg: HostRig, cover: Vessel, wreck: string, along: number, dv: number): Vessel {
  const v = debrisOf(cover, wreck, v3.zero());
  const at: Vec3 = { x: 0, y: 40 + along, z: 0 };
  v.r = v3.add({ x: rg.leo, y: 0, z: 0 }, at);
  v.v = { x: 0, y: Math.sqrt(rg.mu / rg.leo) + dv, z: 0 };
  v.q = quat.identity();
  return v;
}

describe('\'committed\' said again after a restore from a version-3 checkpoint (request universe-directory-37 (3))', () => {
  it('A HOST RESTORED FROM A CHECKPOINT WRITTEN AT ISLAND CODEC VERSION 3 SAYS \'committed\' AGAIN for the copies the directory\'s rows hold as committed (one journaled input each), and the covers are welded', async () => {
    // (A checkpoint at every flush that finds the island a tick further: the store's checkpoint is of the moment after the commits.)
    const rg = await hostRig(rulesWith({ contact: { contactPairBudget: 1 } }), { recordOps: true, padDuties: false, checkpoints: { ...DEFAULT_CHECKPOINT_CADENCE, ticks: 1 } });
    const cover = shedPieces(setup(rg.defs))[0]!;
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), CAPSULE);
    const pieces: string[] = [];
    for (let k = 0; k < COVERS.length; k++) {
      const v = coverAt(rg, cover, COVERS[k]!, ALONG[k]!, CLOSING[k]!);
      pieces.push(v.id);
      rg.host.enter(v, rg.earth, rg.u.liveTick());
    }
    pieces.sort();
    const { islandId } = rg.seat('ann', 'alpha');
    await rg.fly(1);
    const record = rg.u.islands.get(islandId)!;
    for (const id of pieces) expect(rg.u.commit(islandId, record.epoch, id), id).toMatchObject({ ok: true });
    rg.host.settle();
    await rg.fly(0.1);
    const live = rg.host.islands.get(islandId)!.island;
    for (const id of pieces) expect(live.member(id)?.reservation, id).toBe('committed');
    // THE STORE AS A VERSION-3 WRITER LEFT IT: the island's checkpoint of this moment, its committed copies 'none'.
    rg.u.flush(true);
    const stored = rg.storage.read()!;
    const entry = stored.islands.get(islandId)!;
    expect(entry.checkpoint?.tick, 'the store\'s checkpoint is of the moment after the commits').toBe(live.tick);
    expect(entry.journal.filter((r) => r.kind === 'input' || r.kind === 'step')).toEqual([]);
    const written = decodeIsland(rg.host.islandDeps, entry.checkpoint!.bytes!) as unknown as IslandImpl;
    for (const r of written.recs) if (r.reservation === 'committed') r.reservation = 'none';
    const v3bytes = encodeIsland(written, true, 3);
    for (const id of pieces) expect(decodeIsland(rg.host.islandDeps, v3bytes).member(id)?.reservation, `${id} in the version-3 bytes`).toBe('none');
    stored.islands.set(islandId, { ...entry, checkpoint: { ...entry.checkpoint!, bytes: v3bytes } });
    const rowsBefore = entry.journal.length;
    await rg.restore(stored);
    rg.host.settle();
    // SAID AGAIN: the three covers 'committed', one journaled input each at the island's tick, in vessel-id order.
    const h = rg.host.islands.get(islandId)!;
    for (const id of pieces) expect(h.island.member(id)?.reservation, `${id} after the restore`).toBe('committed');
    const told = rg.journal(islandId).filter((r) => r.kind === 'input' && (r.input as { kind: string }).kind === 'reservation');
    expect(told.map((r) => `${(r.input as { vesselId: string }).vesselId} ${(r.input as { state: string }).state} ${r.tick}`)).toEqual(pieces.map((id) => `${id} committed ${h.island.tick}`));
    expect(rg.journal(islandId).length).toBeGreaterThanOrEqual(rowsBefore);
    // WELDED: flown on, the covers meet two pairs at once against a budget of one, and the backstop welds by 'contact'.
    const welds: MergedFragment[] = [];
    rg.host.listener = {
      ...rg.host.listener,
      advanced: (id: string, report: AdvanceReport) => {
        if (id === islandId && report.merged) welds.push(...report.merged);
      },
    };
    await rg.fly(10);
    expect(welds.length, 'welds of the covers after the restore').toBeGreaterThan(0);
    for (const w of welds) {
      expect(w.rule).toBe('contact');
      expect(pieces).toContain(w.vesselId);
    }
    rg.host.dispose();
  }, 120_000);
});
