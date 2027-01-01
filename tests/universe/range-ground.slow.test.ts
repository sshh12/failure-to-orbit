/**
 * The ground around a pad with real vehicles under the pad duties: a parked vehicle is towed for a launch and not
 * destroyed, a pilot who is no launch flies and stands over a pad unharmed, a failed launch is stopped before it falls on
 * a vehicle that stands on the next pad, and the pad's published state follows the launch.
 */
import { describe, expect, it } from 'vitest';
import type { ScenarioDef } from '@/core/contracts/defs';
import { padOf } from '@/core/defs/sites';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { finalHeight } from '@/sim/island';
import { attitudeAlong } from '@/sim/island/scenarioStart';
import { placeStart, settleRequests, warmStartSurface } from '@/sim/island/start';
import type { Vessel } from '@/sim/vessel';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { padsOf } from '@/universe/pads';
import type { PadRec, VehicleFacts, VesselRec } from '@/universe/records';
import { controls, orbiter } from '../unit/sim-island/helpers';
import { pick, TPS } from './fixtures';
import { CAPSULE, hostRig, type HostRig } from './hostRig';

const SITE = 'ka-lae';
const PAD = 'lc-1';
const VEHICLE = 'meridian-egret';

/** The craft of a row that stands on a pad, built from its vehicle (what a shard's `materialise` does). */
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

async function range(): Promise<{ rg: HostRig; pad: PadRec; facts: VehicleFacts }> {
  let rg!: HostRig;
  rg = await hostRig(undefined, { padDuties: true, materialise: (rec) => materialise(rg, rec) });
  const site = rg.defs.sites[SITE]!;
  const pad = padsOf(rg.u).get(`${SITE}/${PAD}`)!;
  const { radius } = rg.host.frames.info(site.bodyId);
  await rg.host.policy.request('pad', site.bodyId, radius, dirFromLatLon(pad.latitude, pad.longitude), padOf(site, PAD).blendRadius + 9000);
  await settleRequests(rg.host.policy, 'the range');
  const caps = analyzeVehicle(rg.defs, rg.defs.vehicles[VEHICLE]!, { rules: rg.u.rules, launchBodyId: site.bodyId });
  return { rg, pad, facts: { vehicleId: VEHICLE, massKg: caps.massWet, diameter: caps.diameter, radius: Math.max(caps.height, caps.diameter) / 2, command: true } };
}

/** A capsule of `owner` `height` m over the ground `west` m west of the pad, moving with the ground and `v` (east, up) m/s besides, its pilot aboard. */
function capsule(rg: HostRig, pad: PadRec, id: string, owner: string, west: number, height: number, v: { east: number; up: number } = { east: 0, up: 0 }): void {
  const { frames } = rg.host;
  const R = frames.info(pad.bodyId).radius;
  const tick = rg.u.liveTick();
  const q = frames.orientAt(pad.bodyId, tick / TPS);
  const dir = dirFromLatLon(pad.latitude, pad.longitude - west / (R * Math.cos(pad.latitude)));
  const up = quat.rotate(q, dir);
  const day = rg.system.spin(pad.bodyId);
  const east = v3.normalize(v3.cross(day, up));
  const vessel = orbiter(rg.defs, id, CAPSULE, rg.mu, rg.leo);
  for (const c of vessel.crafts) c.ownerId = owner;
  vessel.q = attitudeAlong(up, east);
  let low = Infinity;
  for (const p of vessel.parts) low = Math.min(low, p.pos.y + p.def.bounds.yMin);
  const r: Vec3 = v3.scale(up, R + finalHeight(frames.terrain, pad.bodyId, dir) + height - low);
  vessel.r = r;
  vessel.v = v3.add(v3.cross(day, r), v3.add(v3.scale(east, v.east), v3.scale(up, v.up)));
  vessel.w = quat.rotateInv(vessel.q, day);
  rg.u.account(owner);
  rg.host.enter(vessel, pad.bodyId, tick);
  rg.seat(owner, id);
}

const away = (rg: HostRig, pad: PadRec, id: string): number => {
  const rec = rg.u.vessels.get(id)!;
  return v3.dist(dirFromLatLon(rec.x, rec.y), dirFromLatLon(pad.latitude, pad.longitude)) * rg.host.frames.info(pad.bodyId).radius;
};
const stateOf = (rg: HostRig) => rg.u.padStates(SITE).find((p) => p.padId === PAD)!;
const notices = (rg: HostRig, accountId: string): string[] => pick(rg.seen, 'notice').filter((n) => n.notice === 'range' && n.accountIds.includes(accountId)).map((n) => n.text);

describe('a vehicle parked near a pad', () => {
  it('blocks nothing, is towed to the parking row when the launch counts, stands there whole and level, and its owner flies it again', async () => {
    const { rg, pad, facts } = await range();
    capsule(rg, pad, 'parked', 'bob', 120, 0.01);
    await rg.fly(15);
    expect(rg.u.vessels.get('parked')).toMatchObject({ landed: true });
    expect(rg.u.leave('bob').ok).toBe(true);
    rg.host.settle();
    await rg.fly(rg.u.rules.pads.restRecoveryTime + 5);
    // An hour or a minute: nobody recovers it, and the pad is free.
    expect(away(rg, pad, 'parked')).toBeLessThan(130);
    expect(stateOf(rg)).toMatchObject({ state: 'free', range: 'open' });
    rg.u.connect('ann', 'ANN');
    const a = rg.u.spawn('ann', 1, { vehicleId: VEHICLE, site: SITE, pad: PAD, slot: { kind: 'live' }, name: 'A' }, facts);
    if (a.state !== 'seated') throw new Error(a.state);
    rg.host.settle();
    await rg.fly(2);
    expect(stateOf(rg)).toMatchObject({ range: 'open' });
    rg.host.input('ann', { kind: 'controls', vesselId: a.vesselId, controls: controls({ throttle: 1 }), sasHold: null });
    await rg.fly(2);
    expect(stateOf(rg).range).toBe('count');
    const towed = away(rg, pad, 'parked');
    expect(towed).toBeGreaterThan(pad.towRadius);
    expect(notices(rg, 'bob').some((t) => /towed/.test(t))).toBe(true);
    rg.host.input('ann', { kind: 'command', vesselId: a.vesselId, command: { kind: 'stage' } });
    const states = new Set<string>();
    for (let s = 0; s < 120 && stateOf(rg).state !== 'free'; s++) {
      await rg.fly(1);
      states.add(stateOf(rg).range);
    }
    expect([...states]).toEqual(['hot', 'safing', 'open']);
    expect(stateOf(rg)).toMatchObject({ state: 'free', range: 'open' });
    expect(rg.u.vessels.get('parked')).toMatchObject({ status: 'passive', landed: true });
    // Back in it: it stands still, whole, where it was towed.
    expect(rg.u.attach('bob', 'parked').ok).toBe(true);
    rg.host.settle();
    await rg.fly(5);
    const island = rg.island('parked')!;
    const s = island.stateOf('parked')!;
    const ground = v3.cross(rg.system.spin(pad.bodyId), s.r);
    expect(v3.dist(s.v, ground)).toBeLessThan(0.5);
    expect(rg.fates.filter((f) => f.vesselId === 'parked')).toEqual([]);
    expect(Math.abs(away(rg, pad, 'parked') - towed)).toBeLessThan(3);
  }, 300_000);

  it('whoever sits in one is told once when the launch counts, and it is towed as soon as they leave it there; the lever closed again opens the range', async () => {
    const { rg, pad, facts } = await range();
    rg.u.connect('ann', 'ANN');
    const a = rg.u.spawn('ann', 1, { vehicleId: VEHICLE, site: SITE, pad: PAD, slot: { kind: 'live' }, name: 'A' }, facts);
    if (a.state !== 'seated') throw new Error(a.state);
    rg.host.settle();
    capsule(rg, pad, 'near', 'bob', 200, 0.01);
    capsule(rg, pad, 'far', 'cleo', 550, 0.01);
    await rg.fly(15);
    const throttle = (v: number) => rg.host.input('ann', { kind: 'controls', vesselId: a.vesselId, controls: controls({ throttle: v }), sasHold: null });
    throttle(1);
    await rg.fly(0.2);
    expect(stateOf(rg).range).toBe('count');
    expect(away(rg, pad, 'near')).toBeLessThan(210);
    expect(rg.u.leave('bob').ok).toBe(true);
    rg.host.settle();
    await rg.fly(1.2);
    expect(away(rg, pad, 'near')).toBeGreaterThan(pad.towRadius);
    for (const who of ['bob', 'cleo']) expect(notices(rg, who).filter((t) => /about to begin/.test(t)), who).toHaveLength(1);
    throttle(0);
    await rg.fly(0.2);
    expect(stateOf(rg)).toMatchObject({ state: 'occupied', range: 'open' });
  }, 120_000);

  it('one left on the mount is towed off after a minute, its pilot told first and put out of the seat, and the pad is free', async () => {
    const { rg, pad } = await range();
    capsule(rg, pad, 'lander', 'bob', 30, 0.01);
    await rg.fly(12);
    expect(stateOf(rg).state).toBe('closed');
    expect(notices(rg, 'bob')[0]).toMatch(/move off/);
    await rg.fly(rg.u.rules.pads.restRecoveryTime + 3);
    expect(away(rg, pad, 'lander')).toBeGreaterThan(pad.towRadius);
    expect(rg.u.vessels.get('lander')!.crafts[0]!.ownerId).toBe('bob');
    expect(stateOf(rg).state).toBe('free');
  }, 120_000);

  it('a towed one is where it was towed to after a restart of the server, when its owner boards it, and the next launch has the pad for itself', async () => {
    const { rg, pad, facts } = await range();
    capsule(rg, pad, 'lander', 'bob', 30, 0.01);
    await rg.fly(12);
    expect(rg.u.leave('bob').ok).toBe(true);
    rg.host.settle();
    rg.u.flush(true);
    rg.wait(rg.u.rules.pads.restRecoveryTime + 5);
    expect(rg.u.recoverResting()).toEqual(['lander']);
    rg.host.settle();
    const towed = away(rg, pad, 'lander');
    expect(towed).toBeGreaterThan(pad.towRadius);
    rg.wait(5);
    rg.u.flush(true);
    await rg.restore();
    await rg.host.policy.request('pad', pad.bodyId, rg.host.frames.info(pad.bodyId).radius, dirFromLatLon(pad.latitude, pad.longitude), 9000);
    await settleRequests(rg.host.policy, 'the range');
    rg.u.restarted(false);
    rg.host.settle();
    rg.u.connect('bob', 'BOB');
    expect(rg.u.attach('bob', 'lander').ok).toBe(true);
    rg.host.settle();
    await rg.fly(3);
    const island = rg.island('lander')!;
    const flat = quat.rotateInv(rg.host.frames.orientAt(pad.bodyId, island.ut), island.stateOf('lander')!.r);
    const stands = v3.dist(v3.normalize(flat), dirFromLatLon(pad.latitude, pad.longitude)) * rg.host.frames.info(pad.bodyId).radius;
    expect(Math.abs(stands - towed)).toBeLessThan(3);
    expect(Math.abs(away(rg, pad, 'lander') - towed)).toBeLessThan(3);
    rg.u.connect('ann', 'ANN');
    expect(rg.u.spawn('ann', 1, { vehicleId: VEHICLE, site: SITE, pad: PAD, slot: { kind: 'live' }, name: 'A' }, facts)).toMatchObject({ state: 'seated', padId: PAD });
    rg.host.settle();
    await rg.fly(3);
    expect(rg.fates).toEqual([]);
  }, 120_000);
});

describe('range safety with real vehicles', () => {
  it('a craft that no pad launched falls past a pad where a rocket stands and is let alone', async () => {
    const { rg, pad, facts } = await range();
    rg.u.connect('ann', 'ANN');
    const ready = rg.u.prepare('ann', { site: SITE, pad: PAD, name: 'Ready', access: 'anyone' }, facts);
    expect(ready.ok).toBe(true);
    rg.host.settle();
    // Its impact point is inside the keep-out all the way down.
    capsule(rg, pad, 'visitor', 'bob', 400, 900);
    await rg.fly(20);
    expect(notices(rg, 'bob')).toEqual([]);
    expect(rg.u.vessels.has((ready as { vesselId: string }).vesselId)).toBe(true);
  }, 120_000);

  it('a launch that fails and falls on the rocket of the next pilot is warned and stopped in the air', async () => {
    const { rg, pad, facts } = await range();
    rg.u.connect('ann', 'ANN');
    expect(rg.u.prepare('ann', { site: SITE, pad: PAD, name: 'Ready', access: 'owner' }, facts).ok).toBe(true);
    rg.host.settle();
    capsule(rg, pad, 'failed', 'bob', 400, 1500);
    rg.u.row('failed')!.underRange = true;
    let height = Infinity;
    for (let s = 0; s < 30 && rg.u.vessels.has('failed'); s++) {
      const state = rg.island('failed')?.stateOf('failed');
      if (state) height = v3.len(state.r) - rg.host.frames.info(pad.bodyId).radius;
      await rg.fly(0.5);
    }
    expect(notices(rg, 'bob').map((t) => t.slice(0, 13))).toEqual(['RANGE: you fa', 'RANGE SAFETY:']);
    expect(rg.u.vessels.has('failed') && rg.u.vessels.get('failed')!.crafts.some((c) => c.command)).toBe(false);
    expect(height).toBeGreaterThan(500);
  }, 120_000);
});

describe('a prepared rocket', () => {
  it('costs no island while it stands, is boarded and flies off its pad; its pilot has it on the range until it is above it', async () => {
    const { rg, facts } = await range();
    rg.u.connect('ann', 'ANN');
    const ready = rg.u.prepare('ann', { site: SITE, pad: PAD, name: 'Ready', access: 'anyone' }, facts);
    if (!ready.ok) throw new Error(ready.reason);
    rg.host.settle();
    await rg.fly(30);
    expect(rg.host.islands.size).toBe(0);
    rg.u.connect('bob', 'BOB');
    expect(rg.u.attach('bob', ready.vesselId).ok).toBe(true);
    rg.host.settle();
    rg.host.input('bob', { kind: 'controls', vesselId: ready.vesselId, controls: controls({ throttle: 1 }), sasHold: null });
    rg.host.input('bob', { kind: 'command', vesselId: ready.vesselId, command: { kind: 'stage' } });
    await rg.fly(20);
    expect(rg.u.vessels.get(ready.vesselId)).toMatchObject({ landed: false, underRange: true });
    expect(rg.u.vessels.get(ready.vesselId)!.crafts[0]!.ownerId).toBe('bob');
  }, 120_000);

  it('a pilot steps out, the server restarts, and the same rocket is there to board and to launch', async () => {
    const { rg, pad, facts } = await range();
    rg.u.connect('ann', 'ANN');
    const a = rg.u.spawn('ann', 1, { vehicleId: VEHICLE, site: SITE, pad: PAD, slot: { kind: 'live' }, name: 'A' }, facts);
    if (a.state !== 'seated') throw new Error(a.state);
    rg.host.settle();
    rg.u.flownTo('ann');
    await rg.fly(10);
    expect(rg.u.leave('ann').ok).toBe(true);
    rg.host.settle();
    await rg.fly(10);
    expect(rg.host.islands.size).toBe(0);
    expect(stateOf(rg)).toMatchObject({ state: 'prepared', vesselId: a.vesselId, accountId: 'ann' });
    await rg.restore();
    await rg.host.policy.request('pad', pad.bodyId, rg.host.frames.info(pad.bodyId).radius, dirFromLatLon(pad.latitude, pad.longitude), 9000);
    await settleRequests(rg.host.policy, 'the range');
    rg.u.restarted(false);
    rg.host.settle();
    await rg.fly(10);
    expect(stateOf(rg)).toMatchObject({ state: 'prepared', vesselId: a.vesselId });
    rg.u.connect('ann', 'ANN');
    expect(rg.u.attach('ann', a.vesselId).ok).toBe(true);
    rg.host.settle();
    rg.host.input('ann', { kind: 'controls', vesselId: a.vesselId, controls: controls({ throttle: 1 }), sasHold: null });
    rg.host.input('ann', { kind: 'command', vesselId: a.vesselId, command: { kind: 'stage' } });
    await rg.fly(20);
    expect(rg.u.vessels.get(a.vesselId)).toMatchObject({ landed: false });
    expect(stateOf(rg).range).toBe('hot');
  }, 120_000);
});
