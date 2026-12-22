/**
 * THE ISLAND'S PROTECTION CAP AT THE HOST (request universe-directory-40 item 3; contact-docking's 0563925c: an island
 * protects at most `contactPairBudget` pieces of debris at once and refuses a `protect` beyond it). Switch
 * `host.protect.cap`.
 *
 * THE SCENE: commit-weld's three apex covers entered by value 40 m ahead of Ann's capsule, the rules' pair budget one;
 * the host's own hook protects every piece (`UniverseHost.protect`). The island takes one protection and refuses two:
 * each is asked ONCE, one journaled input each, not again at every look of the host.
 */
import { describe, expect, it } from 'vitest';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Vessel } from '@/sim/vessel';
import { debrisOf, shedPieces } from '../unit/docking/wreckScenes';
import { setup } from '../unit/sim-island/helpers';
import { rulesWith } from './fixtures';
import { CAPSULE, hostRig, type HostRig } from './hostRig';

/** A cover of `wreck` at `along` metres from the rig's orbit point 40 m ahead of Ann (commit-weld's `coverAt`, standing still). */
function coverAt(rg: HostRig, cover: Vessel, wreck: string, along: number): Vessel {
  const v = debrisOf(cover, wreck, v3.zero());
  const at: Vec3 = { x: 0, y: 40 + along, z: 0 };
  v.r = v3.add({ x: rg.leo, y: 0, z: 0 }, at);
  v.v = { x: 0, y: Math.sqrt(rg.mu / rg.leo), z: 0 };
  v.q = quat.identity();
  return v;
}

describe('the island\'s protection cap at the host (request universe-directory-40 item 3)', () => {
  it('THREE PIECES THE HOST WOULD PROTECT, A CAP OF ONE: one protected, two refused, each asked once - three journaled protect inputs in all however long the island flies', async () => {
    const rg = await hostRig(rulesWith({ contact: { contactPairBudget: 1 } }), { recordOps: true, padDuties: false });
    const cover = shedPieces(setup(rg.defs))[0]!;
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), CAPSULE);
    const pieces: string[] = [];
    for (const [k, along] of [0, -12, 12].entries()) {
      const v = coverAt(rg, cover, `wreck-0${k}`, along);
      pieces.push(v.id);
      rg.host.enter(v, rg.earth, rg.u.liveTick());
    }
    rg.host.protect = (v) => pieces.includes(v.id);
    const { islandId, island } = rg.seat('ann', 'alpha');
    await rg.fly(5);
    for (const id of pieces) expect(island.member(id), `${id} is a member`).not.toBeNull();
    const asked = rg.journal(islandId).filter((r) => r.kind === 'input' && (r.input as { kind: string }).kind === 'protect');
    const held = pieces.filter((id) => island.member(id)?.protected);
    expect(held.length, 'protected at once: the cap').toBe(1);
    expect(asked.map((r) => (r.input as { vesselId: string }).vesselId).sort(), 'each piece asked once').toEqual([...pieces].sort());
    rg.host.dispose();
  }, 120_000);
});
