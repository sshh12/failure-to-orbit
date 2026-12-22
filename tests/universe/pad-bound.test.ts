/**
 * THE BOUND COSTS AN ORDINARY FLIGHT NOTHING (request universe-directory-42, from the server's `shared: true`; the lead's
 * condition on the work bound of request -36). Switch `host.work.refill`.
 *
 * THE SCENE: Ann's Meridian seated on Ka Lae's LC-1 under the pad duties (its launch clamp a member of its island), on a
 * host of a SHARED universe (the rules' work bound and the canonical cut), full throttle and stage, flown eight seconds in
 * passes of one control tick of up-time (the server's), each pass `runAwaited` as every lane of the shard runs it - its
 * rounds after a terrain answer are further calls at the same up-time.
 *
 *   never behind   after every pass her island stands at its due tick (it steps every tick under thrust), it never
 *                  falls behind and she is told nothing of the kind
 *   costs nothing  her island's journal and its hash at the end are those of the same flight with the bound switched
 *                  off (`host.work.rules`): the bound never acted
 *
 * WHAT IT WAS (the server's probe, out/scratch/server-persistence/b16/padwork-ov3.log): 3.2 s after lift-off her island
 * made 3 of a pass's 4 steps at a unit each and stopped with its bucket at 0 - the first round of the pass waited for
 * ground (no step), and the next round, at the same up-time, gave nothing and CUT THE BUCKET TO ONE STEP's worth (the
 * cap of a refill applied to a call that refilled nothing). Behind, dilated to 0.5, told.
 */
import { describe, expect, it } from 'vitest';
import type { ScenarioDef } from '@/core/contracts/defs';
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import { padOf } from '@/core/defs/sites';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { placeStart, settleRequests, warmStartSurface } from '@/sim/island/start';
import type { Vessel } from '@/sim/vessel';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { padsOf } from '@/universe/pads';
import type { VehicleFacts, VesselRec } from '@/universe/records';
import { controls } from '../unit/sim-island/helpers';
import { TPS, rulesWith } from './fixtures';
import type { UniverseRules } from '@/core/contracts/net';
import { hostRig, type HostRig } from './hostRig';

const SITE = 'ka-lae';
const PAD = 'lc-1';
const VEHICLE = 'meridian-lunar';
const PASS_MS = (CONTROL_TICK_STEPS * 1000) / TPS;

/** The craft of a row the directory seated on a pad, built from its vehicle on the pad (a shard's `materialise`; ./pad-launch.test.ts). */
function materialise(rg: HostRig, asked: Pick<VesselRec, 'id'>): Vessel | null {
  const rec = rg.u.row(asked.id);
  if (!rec || rec.pad === null || !rec.landed || rec.crafts.length !== 1) return null;
  const craft = rec.crafts[0]!;
  const [siteId, padId] = rec.pad.split('/') as [string, string];
  const tick = rec.headTick;
  const frames = rg.host.frames;
  const sc: ScenarioDef = { id: `spawn:${craft.craftId}`, name: craft.name, vehicle: craft.vehicleId, site: siteId, pad: padId, startUt: utOfTick(tick), start: { kind: 'pad' }, stagesAlreadyFired: 0, target: null, suggestedLanding: null, milestones: [] };
  const vessel = placeStart(rg.defs, frames, sc, padId, { craftId: craft.craftId, ids: rg.u.craftIds }, tick, true).vessel;
  for (const c of vessel.crafts) c.ownerId = craft.ownerId;
  const fixed = quat.rotateInv(frames.orientAt(rec.bodyId, utOfTick(tick)), vessel.r);
  const radius = v3.len(vessel.r);
  rg.u.setState(rec, tick, rec.bodyId, true, { x: Math.asin(fixed.z / radius), y: Math.atan2(fixed.y, fixed.x), z: radius - frames.info(rec.bodyId).radius }, { x: 0, y: 0, z: 0 });
  warmStartSurface(frames, rec.bodyId, vessel, utOfTick(tick));
  return vessel;
}

interface Flown {
  /** Passes after which her island stood short of its due tick, or was behind. */
  short: string[];
  behind: boolean;
  toldBehind: boolean;
  /** Her island's journal (kind and tick a row) and its hash at the end. */
  journal: string;
  hash: string;
  members: number;
}

/** The rules with an allowance no island can spend. */
const unbounded = rulesWith({ contact: { islandWorkPerTick: 1e12 } });

async function launch(rules?: UniverseRules): Promise<Flown> {
  let rg!: HostRig;
  rg = await hostRig(rules, { padDuties: true, shared: true, materialise: (rec) => materialise(rg, rec) });
  const site = rg.defs.sites[SITE]!;
  const pad = padsOf(rg.u).get(`${SITE}/${PAD}`)!;
  const body = rg.host.frames.base(site.bodyId);
  await rg.host.policy.request(`pad:${SITE}/${PAD}`, site.bodyId, body.info.radius, dirFromLatLon(pad.latitude, pad.longitude), padOf(site, PAD).blendRadius + 600);
  await settleRequests(rg.host.policy, 'the launch pad');
  const caps = analyzeVehicle(rg.defs, rg.defs.vehicles[VEHICLE]!, { rules: rg.u.rules, launchBodyId: site.bodyId });
  const facts: VehicleFacts = { vehicleId: VEHICLE, massKg: caps.massWet, diameter: caps.diameter, radius: Math.max(caps.height, caps.diameter) / 2, command: true };
  rg.u.connect('ann', 'ANN');
  const a = rg.u.spawn('ann', 1, { vehicleId: VEHICLE, site: SITE, pad: PAD, slot: { kind: 'live' }, name: 'A' }, facts);
  if (a.state !== 'seated') throw new Error(`pad bound: not seated (${a.state})`);
  rg.host.settle();
  const vesselId = a.vesselId;
  rg.host.input('ann', { kind: 'controls', vesselId, controls: controls({ throttle: 1 }), sasHold: null });
  rg.host.input('ann', { kind: 'command', vesselId, command: { kind: 'stage' } });
  const out: Flown = { short: [], behind: false, toldBehind: false, journal: '', hash: '', members: 0 };
  for (let pass = 0; pass < 8 * 30; pass++) {
    rg.time.advance(PASS_MS);
    const plans = await rg.host.runAwaited({ upMs: rg.time.upMs() });
    const h = rg.host.islandOfMember(vesselId)!;
    const plan = plans.find((p) => p.islandId === h.id);
    out.members = Math.max(out.members, h.island.members.length);
    if (h.behind || (plan && h.island.mustIntegrate() && h.island.tick < plan.dueTick)) out.short.push(`pass ${pass}: ${h.island.tick} for ${plan?.dueTick} behind ${h.behind} bucket ${h.work?.bucket} step ${h.work?.step}`);
    out.behind ||= h.behind;
  }
  out.toldBehind = (rg.seen as readonly { kind: string; notice?: string; accountIds?: readonly string[] }[]).some((e) => e.kind === 'notice' && e.notice === 'behind' && e.accountIds?.includes('ann') === true);
  const h = rg.host.islandOfMember(vesselId)!;
  out.journal = rg.journal(h.id).map((r) => `${r.kind}@${r.tick}`).join(' ');
  out.hash = h.island.hash();
  rg.host.dispose();
  return out;
}

describe('the bound costs an ordinary flight nothing (request universe-directory-42)', () => {
  it('A MERIDIAN LAUNCHED FROM ITS PAD WITH ITS CLAMP, ON A SHARED HOST, EIGHT SECONDS IN PASSES OF A CONTROL TICK: never short of its due tick, never behind, never told; its journal and its hash those of the same flight with the bound off', async () => {
    const bound = await launch();
    expect(bound.members, 'the launch clamp is a member of its island').toBeGreaterThan(1);
    expect(bound.short, 'passes that left her island short or behind').toEqual([]);
    expect(bound.behind).toBe(false);
    expect(bound.toldBehind, 'Ann told "Behind"').toBe(false);
    const free = await launch(unbounded);
    expect(bound.journal, 'the journal with the bound and without').toBe(free.journal);
    expect(bound.hash, 'the island with the bound and without').toBe(free.hash);
  }, 600_000);
});
