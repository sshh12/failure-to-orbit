/**
 * A PAD's GROUND IS MADE READY BEFORE THE CRAFT IS BUILT ON IT (the lead's approval of
 * 2026-12-15; `pads.bookWarming`, `pads.padWarm`, `UniverseHost.warmPads`). On a directory whose host warms
 * a pad's ground (`UniverseDeps.warmsPads`: the server's shard) a launch that gets a free pad BOOKS it - an interval of its own,
 * phase 'warming', no vessel - and waits first in the queue while the host warms the ground (`HostOptions.warmPad`, asked at
 * every pass); at its word the launch is seated on that interval and the craft is built (`materialise`) on the warm ground.
 *
 * THE SCENE: pad-launch.test.ts's - the Meridian on Ka Lae's lc-1, the ground under the pad held, the host building the craft
 * from its vehicle (`materialise`, as a shard does). The host's `warmPad` here answers warm at its Nth call.
 */
import { describe, expect, it } from 'vitest';
import type { ScenarioDef } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { padOf } from '@/core/defs/sites';
import { utOfTick } from '@/sim/clock';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { placeStart, settleRequests, warmStartSurface } from '@/sim/island/start';
import type { Vessel } from '@/sim/vessel';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { padsOf } from '@/universe/pads';
import type { VehicleFacts, VesselRec } from '@/universe/records';
import { pick } from './fixtures';
import { hostRig, type HostRig } from './hostRig';

const SITE = 'ka-lae';
const PAD = 'lc-1';
const VEHICLE = 'meridian-lunar';

/** The craft of a row the directory seated on a pad, built from its vehicle on the pad at the row's tick (pad-launch.test.ts's). */
function materialise(rg: HostRig, asked: Pick<VesselRec, 'id'>): Vessel | null {
  const rec = rg.u.row(asked.id);
  if (!rec || rec.pad === null || !rec.landed || rec.crafts.length !== 1) return null;
  const craft = rec.crafts[0]!;
  const [siteId, padId] = rec.pad.split('/') as [string, string];
  if (!rg.defs.vehicles[craft.vehicleId]) return null;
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

interface Warm {
  rg: HostRig;
  facts: VehicleFacts;
  /** The pads the host was asked to warm, one entry a call, in order; and the rows it built, with the number of calls of `warmPad` made by then. */
  asked: string[];
  built: { id: string; afterCalls: number }[];
  /** The host's `warmPad` answers warm from its call of this number on (Infinity: never); a case may move it. */
  warmAt: number;
}

/** The rig: a directory whose host warms a pad's ground (`warmsPads`), the host answering warm at its `warmAt`th call (Infinity: never). */
async function warmRig(warmAt: number): Promise<Warm> {
  const out = { asked: [] as string[], built: [] as { id: string; afterCalls: number }[], warmAt } as Warm;
  out.rg = await hostRig(undefined, {
    padDuties: true,
    warmsPads: true,
    materialise: (rec) => {
      out.built.push({ id: rec.id, afterCalls: out.asked.length });
      return materialise(out.rg, rec);
    },
    warmPad: (pad) => {
      out.asked.push(`${pad.siteId}/${pad.padId}`);
      return out.asked.length >= out.warmAt;
    },
  });
  const rg = out.rg;
  const site = rg.defs.sites[SITE]!;
  const pad = padsOf(rg.u).get(`${SITE}/${PAD}`)!;
  const body = rg.host.frames.base(site.bodyId);
  await rg.host.policy.request(`pad:${SITE}/${PAD}`, site.bodyId, body.info.radius, dirFromLatLon(pad.latitude, pad.longitude), padOf(site, PAD).blendRadius + 600);
  await settleRequests(rg.host.policy, 'the launch pad');
  const caps = analyzeVehicle(rg.defs, rg.defs.vehicles[VEHICLE]!, { rules: rg.u.rules, launchBodyId: site.bodyId });
  out.facts = { vehicleId: VEHICLE, massKg: caps.massWet, diameter: caps.diameter, radius: Math.max(caps.height, caps.diameter) / 2, command: true };
  rg.u.connect('ann', 'ANN');
  return out;
}

const request = { vehicleId: VEHICLE, site: SITE, pad: PAD, slot: { kind: 'live' as const }, name: 'A' };
const booking = (rg: HostRig) => padsOf(rg.u).get(`${SITE}/${PAD}`)!.timetable.intervals.filter((i) => i.phase !== 'done');
const padState = (rg: HostRig): string => rg.u.padStates(SITE).find((p) => p.padId === PAD)!.state;

describe('a pad\'s ground is made ready before the craft is built on it (request universe-directory-45, way (a))', () => {
  it('A LAUNCH ON A FREE PAD IS BOOKED, NOT SEATED: answered first in the queue (0 s, no reason); the pad\'s interval \'warming\', no vessel, the pad reserved; no row and nothing built; the host asked at every pass; at its word (the third pass) seated on the booked interval, answered `seatResult`, and only then the craft built and its island opened', async () => {
    const w = await warmRig(3);
    const { rg } = w;
    const answer = rg.u.spawn('ann', 1, request, w.facts);
    expect(answer).toMatchObject({ state: 'queued', position: 1, etaSeconds: 0, reason: null });
    rg.host.settle();
    expect(booking(rg).map((i) => `${i.phase} ${i.vesselId} ${i.accountId}`)).toEqual(['warming null ann']);
    expect(padState(rg)).toBe('reserved');
    expect(rg.u.pilots.get('ann')!.vesselId).toBeNull();
    expect(pick(rg.seen, 'padWarm').map((e) => `${e.siteId}/${e.padId}`)).toEqual([`${SITE}/${PAD}`]);
    // The session was told its place: first, an estimate of 0 s, no reason (`LaunchDelay` has no kind for the ground).
    expect(pick(rg.seen, 'spawnQueued').map((e) => `${e.accountId} ${e.reqId} ${e.position} ${e.etaSeconds} ${JSON.stringify(e.reason)}`)).toEqual(['ann 1 1 0 null']);
    for (let pass = 1; pass <= 2; pass++) {
      await rg.fly(0.1);
      expect(w.asked.length, `pass ${pass}: the host asked once a pass`).toBe(pass);
      expect(rg.u.pilots.get('ann')!.vesselId, `pass ${pass}: not seated while the ground warms`).toBeNull();
      expect(w.built, `pass ${pass}: nothing built`).toEqual([]);
    }
    await rg.fly(0.1);
    expect(w.asked).toEqual([`${SITE}/${PAD}`, `${SITE}/${PAD}`, `${SITE}/${PAD}`]);
    const vesselId = rg.u.pilots.get('ann')!.vesselId;
    expect(vesselId, 'seated at the word').not.toBeNull();
    expect(pick(rg.seen, 'seatResult').map((e) => `${e.reqId} ${e.ok} ${e.vesselId}`)).toEqual([`1 true ${vesselId}`]);
    // ONE interval: the booking, now the seat's, named by its vessel.
    expect(booking(rg).map((i) => `${i.phase} ${i.vesselId} ${i.accountId}`)).toEqual([`reserved ${vesselId} ann`]);
    expect(w.built.map((b) => `${b.id} after ${b.afterCalls}`)).toEqual([`${vesselId} after 3`]);
    expect(rg.island(vesselId!), 'its island, built on the warm ground').not.toBeNull();
    expect(rg.u.queue).toEqual([]);
    rg.host.dispose();
  }, 120_000);

  it('A CANCEL WHILE THE GROUND WARMS FREES THE BOOKING: the pad free again, the session refused with its reason, the queue empty; the host\'s word afterwards seats nobody', async () => {
    const w = await warmRig(2);
    const { rg } = w;
    expect(rg.u.spawn('ann', 1, request, w.facts)).toMatchObject({ state: 'queued', position: 1 });
    rg.host.settle();
    expect(rg.u.cancelSpawn('ann')).toBe(true);
    rg.host.settle();
    expect(booking(rg)).toEqual([]);
    expect(padState(rg)).toBe('free');
    expect(pick(rg.seen, 'seatResult').map((e) => `${e.ok} ${e.reason}`)).toEqual(['false The launch request was withdrawn by the player']);
    await rg.fly(0.3);
    expect(rg.u.pilots.get('ann')!.vesselId).toBeNull();
    expect(w.built).toEqual([]);
    expect(rg.u.queue).toEqual([]);
    rg.host.dispose();
  }, 120_000);

  it('A HOST THAT NEVER SAYS THE WORD HOLDS NOTHING FOR EVER: at `pads.reservationHold` from the booking the launch is seated on it as the ground stands', async () => {
    const w = await warmRig(Infinity);
    const { rg } = w;
    expect(rg.u.spawn('ann', 1, request, w.facts)).toMatchObject({ state: 'queued', position: 1 });
    rg.host.settle();
    rg.wait(rg.u.rules.pads.reservationHold - 1);
    expect(rg.u.pilots.get('ann')!.vesselId, 'not yet').toBeNull();
    rg.wait(1);
    const vesselId = rg.u.pilots.get('ann')!.vesselId;
    expect(vesselId, 'seated at the hold\'s end').not.toBeNull();
    expect(booking(rg).map((i) => `${i.phase} ${i.vesselId}`)).toEqual([`reserved ${vesselId}`]);
    expect(pick(rg.seen, 'seatResult').map((e) => `${e.ok} ${e.vesselId}`)).toEqual([`true ${vesselId}`]);
    rg.host.dispose();
  }, 120_000);

  it('A DIRECTORY RESTORED WHILE THE GROUND WARMS: the booking and the waiting request come back from the store, the new host is told the pad again, and at its word the launch is seated', async () => {
    const w = await warmRig(Infinity);
    const { rg } = w;
    expect(rg.u.spawn('ann', 1, request, w.facts)).toMatchObject({ state: 'queued', position: 1 });
    rg.host.settle();
    await rg.fly(0.2);
    expect(w.asked.length).toBe(2);
    await rg.restore();
    expect(booking(rg).map((i) => `${i.phase} ${i.vesselId} ${i.accountId}`)).toEqual(['warming null ann']);
    expect(rg.u.queue.map((q) => `${q.accountId} ${q.pad}`)).toEqual([`ann ${SITE}/${PAD}`]);
    // (The restored host's first pass asks again: told by the restored directory.)
    const before = w.asked.length;
    await rg.fly(0.1);
    expect(w.asked.length).toBe(before + 1);
    expect(rg.u.pilots.get('ann')!.vesselId).toBeNull();
    // The session's link is back and it sends the request it has no answer to again: it waits on, and is not refused. Another launch is.
    expect(rg.u.spawn('ann', 1, request, w.facts)).toMatchObject({ state: 'queued', position: 1 });
    expect(rg.u.spawn('ann', 2, request, w.facts)).toMatchObject({ state: 'refused' });
    expect(rg.u.queue).toHaveLength(1);
    // Its word: the next call answers warm.
    w.warmAt = w.asked.length + 1;
    await rg.fly(0.1);
    const vesselId = rg.u.pilots.get('ann')!.vesselId;
    expect(vesselId, 'seated at the restored host\'s word').not.toBeNull();
    expect(booking(rg).map((i) => `${i.phase} ${i.vesselId} ${i.accountId}`)).toEqual([`reserved ${vesselId} ann`]);
    expect(rg.u.queue).toEqual([]);
    expect(rg.island(vesselId!), 'its island').not.toBeNull();
    rg.host.dispose();
  }, 120_000);
});
