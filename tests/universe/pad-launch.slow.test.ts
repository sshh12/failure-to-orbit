/**
 * A REAL VEHICLE LAUNCHED FROM A PAD UNDER THE PAD DUTIES
 * (the lead's decisions of 2026-12-02). Until the first server nothing had flown one: `LocalSession` runs with
 * `padDuties: false` and never calls `Universe.spawn`, and the pad suites say `padCleared` themselves on rows
 * without islands. Here the directory seats the vehicle (`Universe.spawn`), the host takes its vessel in
 * (`HostOptions.materialise`, as a shard does) and flies it.
 *
 *   THE PAD IS CLEARED BY THE RULE'S CONDITION: above `pads.clearAltitude` over the pad AND more than
 *     `pads.clearDistance` from it AND NO LONGER A THREAT TO IT (above `pads.rangeSafetyAltitude`, or its
 *     instantaneous impact point outside the pad's keep-out: the lead's rule of 2026-12-03, `pads.threatensPad`),
 *     or destroyed. Until then the vehicle is on its pad's record. So the fleet's slowest launcher, flown straight
 *     up with the next pilot waiting, is not destroyed by that pilot's seat; and a launcher that fails after its
 *     pad was cleared and falls back on it is destroyed by the range, in the air;
 *   THE LAUNCH PAD IS NOT "ANOTHER PAD" for range safety until another vehicle's interval has begun on it: a
 *     launcher that falls back onto its own empty pad is not destroyed by the range; once somebody else is
 *     seated there it is;
 *   A VEHICLE THAT HAS NOT LIFTED OFF stands on its pad for its stay: no safing runs behind it and recovers it;
 *   THE QUEUE'S QUOTE of the pad follows what the vehicle really does.
 */
import { describe, expect, it } from 'vitest';
import type { ScenarioDef } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { placeStart, settleRequests, warmStartSurface } from '@/sim/island/start';
import type { Vessel } from '@/sim/vessel';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { padOf } from '@/core/defs/sites';
import { shipsOf } from '@/universe/messages';
import { clearOfPad, padsOf } from '@/universe/pads';
import type { VehicleFacts, VesselRec } from '@/universe/records';
import { controls } from '../unit/sim-island/helpers';
import { at, LIGHT_FACTS, pick, rig, TPS } from './fixtures';
import { hostRig, type HostRig } from './hostRig';

const SITE = 'ka-lae';
const PAD = 'lc-1';
const VEHICLE = 'meridian-lunar';

/** The craft of a row the directory seated on a pad: built from its vehicle on the pad, at the row's tick (what a shard's `materialise` does). */
function materialise(rg: HostRig, asked: Pick<VesselRec, 'id'>): Vessel | null {
  // (The host names the row as its port has it; what is written is the directory's own.)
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

interface Launch {
  rg: HostRig;
  facts: VehicleFacts;
  vesselId: string;
  /** Height over the pad and distance from it, m, of the vehicle as its island holds it now; null when it is gone. */
  where(): { height: number; distance: number; altitude: number } | null;
  rangeNotices(): string[];
}

/** A pilot seated in a real vehicle on the pad, under the pad duties, the ground under the pad held. */
async function launch(VEHICLE = 'meridian-lunar'): Promise<Launch> {
  let rg!: HostRig;
  rg = await hostRig(undefined, { padDuties: true, materialise: (rec) => materialise(rg, rec) });
  const site = rg.defs.sites[SITE]!;
  const pad = padsOf(rg.u).get(`${SITE}/${PAD}`)!;
  const body = rg.host.frames.base(site.bodyId);
  await rg.host.policy.request(`pad:${SITE}/${PAD}`, site.bodyId, body.info.radius, dirFromLatLon(pad.latitude, pad.longitude), padOf(site, PAD).blendRadius + 600);
  await settleRequests(rg.host.policy, 'the launch pad');
  const caps = analyzeVehicle(rg.defs, rg.defs.vehicles[VEHICLE]!, { rules: rg.u.rules, launchBodyId: site.bodyId });
  const facts: VehicleFacts = { vehicleId: VEHICLE, massKg: caps.massWet, diameter: caps.diameter, radius: Math.max(caps.height, caps.diameter) / 2, command: true };
  rg.u.connect('ann', 'ANN');
  const a = rg.u.spawn('ann', 1, { vehicleId: VEHICLE, site: SITE, pad: PAD, slot: { kind: 'live' }, name: 'A' }, facts);
  if (a.state !== 'seated') throw new Error(`pad launch: not seated (${a.state})`);
  rg.host.settle();
  const vesselId = a.vesselId;
  return {
    rg,
    facts,
    vesselId,
    where() {
      const island = rg.island(vesselId);
      const s = island?.stateOf(vesselId);
      if (!island || !s) return null;
      const at = v3.scale(quat.rotate(rg.host.frames.orientAt(pad.bodyId, island.ut), dirFromLatLon(pad.latitude, pad.longitude)), body.info.radius + pad.altitude);
      return { height: v3.len(s.r) - v3.len(at), distance: v3.dist(s.r, at), altitude: v3.len(s.r) - body.info.radius };
    },
    rangeNotices: () => pick(rg.seen, 'notice').filter((n) => n.notice === 'range').map((n) => n.text),
  };
}

const interval = (l: Launch) => padsOf(l.rg.u).get(`${SITE}/${PAD}`)!.timetable.intervals.find((i) => i.vesselId === l.vesselId) ?? null;

/** On rows alone: a pilot seated on a light pad who has flown to the craft; `aloft` reports the vehicle 2 km over its pad, rising, at the live tick. */
async function onRows(padId = 'lc-4') {
  const rg = await rig();
  const pad = padsOf(rg.u).get(`${SITE}/${padId}`)!;
  const seat = (accountId: string, reqId: number) => {
    rg.u.connect(accountId);
    return rg.u.spawn(accountId, reqId, { vehicleId: 'x', site: SITE, pad: padId, slot: { kind: 'live' }, name: accountId }, LIGHT_FACTS);
  };
  const a = seat('ann', 1);
  if (a.state !== 'seated') throw new Error('not seated');
  rg.u.flownTo('ann');
  const aloft = (vesselId: string): number => {
    const island = rg.u.islandOf(vesselId)!;
    const tick = rg.u.liveTick();
    const up = dirFromLatLon(pad.latitude, pad.longitude);
    const state = { r: v3.scale(up, rg.system.body(pad.bodyId).radius + 2000), v: v3.scale(up, 50) };
    const reports = [...island.vessels].sort().map((id) => at(id, pad.bodyId, state, { integrated: true }));
    expect(rg.u.report(island.id, island.epoch, tick, reports)).toBe(true);
    return tick;
  };
  /** It falls toward `own` for longer than the range's warning: whether the range destroys it. */
  const falls = (id: string): boolean => {
    const own = { latitude: pad.latitude, longitude: pad.longitude };
    if (rg.u.rangeSafety(id, 1000, true, own)) return true;
    rg.wait(rg.u.rules.pads.rangeWarning + 0.1);
    aloft(id);
    return rg.u.rangeSafety(id, 1000, true, own);
  };
  return { rg, pad, seat, aloft, falls, vesselId: a.vesselId };
}

describe('the launch pad and the range, on rows (9.4; the lead\'s decision on request universe-directory-12)', () => {
  it('range safety does not count the pad a vehicle was launched from until another vehicle\'s interval has begun on it', async () => {
    const { rg, pad, seat, aloft, falls, vesselId } = await onRows();
    const p = rg.u.rules.pads;
    rg.wait(40);
    expect(rg.u.padCleared(vesselId, aloft(vesselId))).toBe(true);
    // Its own interval is in safing, then done: the pad it left is not another pad, before and after.
    expect(falls(vesselId)).toBe(false);
    rg.wait(p.safingTime + 1);
    aloft(vesselId);
    expect(rg.u.padStates(SITE).find((s) => s.padId === pad.padId)!.state).toBe('free');
    expect(pad.timetable.intervals.map((i) => [i.vesselId, i.phase])).toEqual([[vesselId, 'done']]);
    expect(falls(vesselId)).toBe(false);
    // Somebody else is seated there: from the tick that interval begins the pad is another's.
    const b = seat('bob', 2);
    expect(b).toMatchObject({ state: 'seated', padId: pad.padId });
    rg.wait(1);
    aloft(vesselId);
    rg.effects();
    expect(falls(vesselId)).toBe(true);
    expect(pick(rg.effects(), 'islandInput').map((e) => e.input)).toEqual([expect.objectContaining({ kind: 'destruct', vesselId })]);
  });

  it('the launch is kept by the launcher\'s finished interval, which a restart restores and a later interval\'s end takes out', async () => {
    const { rg, pad, seat, aloft, vesselId } = await onRows();
    const p = rg.u.rules.pads;
    rg.u.padCleared(vesselId, aloft(vesselId));
    rg.wait(p.safingTime + 1);
    aloft(vesselId);
    const b = seat('bob', 2);
    if (b.state !== 'seated') throw new Error('not seated');
    expect(pad.timetable.intervals.map((i) => [i.vesselId, i.phase])).toEqual([[vesselId, 'done'], [b.vesselId, 'reserved']]);
    // The store holds both; bob's roll-back ends his interval, and the launcher's (older than a finished one) goes.
    rg.u.flush();
    expect([...rg.storage.read()!.rows.get('interval')!.keys()].sort()).toEqual([`${pad.key}@${vesselId}`, `${pad.key}@${b.vesselId}`].sort());
    rg.wait(p.reservationHold + 1);
    expect(pad.timetable.intervals.map((i) => [i.vesselId, i.phase])).toEqual([[b.vesselId, 'done']]);
    expect(pad.timetable.consistent()).toBe(true);
  });

  it('what a launcher shed has its launcher\'s pad: a stage that falls back on the empty pad is left alone, one that falls on the next vehicle there is destroyed; a stranger that was launched from nowhere never is', async () => {
    const { rg, pad, seat, aloft, falls, vesselId } = await onRows();
    const island = rg.u.islandOf(vesselId)!;
    rg.u.padCleared(vesselId, aloft(vesselId));
    rg.wait(rg.u.rules.pads.safingTime + 1);
    const up = dirFromLatLon(pad.latitude, pad.longitude);
    const state = { r: v3.scale(up, rg.system.body(pad.bodyId).radius + 1500), v: v3.scale(up, -20) };
    const born = (id: string, craftId: string | null) =>
      rg.u.born(island.id, { id, kind: 'debris', crafts: craftId === null ? [] : [{ craftId, parent: vesselId, ownerId: 'ann', vehicleId: 'x', name: id, command: false, station: false, advanceLimit: null, abandonedBy: null, joinedTick: 0 }], bodyId: pad.bodyId, landed: false, ...state, radius: 3, massKg: 900 })!;
    const stage = born(`${vesselId}~s-ic`, `${vesselId}.s-ic`);
    const shard = born(`${vesselId}~panel`, null);
    const stranger = born('zed-9~s-ic', 'zed-9.s-ic');
    for (const id of [stage.id, shard.id, stranger.id]) expect(falls(id), id).toBe(false);
    expect(seat('bob', 2)).toMatchObject({ state: 'seated', padId: pad.padId });
    rg.wait(1);
    aloft(vesselId);
    expect(falls(stranger.id)).toBe(false);
    expect(falls(stage.id)).toBe(true);
    expect(falls(shard.id)).toBe(true);
  });

  it('a vehicle destroyed on its pad has cleared it: safing runs from that tick and the pad is free a safing later', async () => {
    const { rg, pad, vesselId } = await onRows();
    const p = rg.u.rules.pads;
    rg.wait(30);
    const tick = rg.u.islandOf(vesselId)!.tick;
    rg.effects();
    expect(rg.u.remove(vesselId, 'destroyed', true)).toBe('removed');
    expect(pad.timetable.intervals[0]).toMatchObject({ vesselId, phase: 'safing', toTick: tick + p.safingTime * TPS });
    rg.wait(p.safingTime + 1);
    expect(pick(rg.effects(), 'padReleased')).toEqual([{ kind: 'padReleased', accountId: 'ann', siteId: SITE, padId: pad.padId, reason: 'cleared' }]);
    expect(rg.u.padStates(SITE).find((s) => s.padId === pad.padId)!.state).toBe('free');
  });
});

describe('a real vehicle launched from its pad under the pad duties (request universe-directory-12 item 1)', () => {
  it('the condition of 9.4: above clearAltitude over the pad AND more than clearDistance from it, each by itself', async () => {
    const l = await launch();
    const p = l.rg.u.rules.pads;
    expect(clearOfPad(l.rg.u, p.clearAltitude - 1, p.clearDistance + 5000)).toBe(false);
    expect(clearOfPad(l.rg.u, p.clearAltitude + 5000, p.clearDistance - 1)).toBe(false);
    expect(clearOfPad(l.rg.u, p.clearAltitude, p.clearDistance)).toBe(false);
    expect(clearOfPad(l.rg.u, p.clearAltitude + 1, p.clearDistance + 1)).toBe(true);
  });

  it('full throttle and stage: on its pad\'s record until the condition, no fate; then safing, and the pad is free a safing later',
    async () => {
      const l = await launch();
      const { rg, vesselId } = l;
      const p = rg.u.rules.pads;
      rg.host.input('ann', { kind: 'controls', vesselId, controls: controls({ throttle: 1 }), sasHold: null });
      rg.host.input('ann', { kind: 'command', vesselId, command: { kind: 'stage' } });
      // THE REQUEST'S CASE: thirty seconds after its first input it is where it lifted off from, on the pad's record.
      let clearAt: number | null = null;
      let last = l.where()!;
      const look = (): void => {
        const now = l.where();
        if (!now) return;
        // (Straight up its impact point is on the pad it left for as long as it is below the range's altitude: the
        // third part of the condition, `pads.threatensPad`, is the altitude here.)
        const clear = (w: { height: number; distance: number; altitude: number }): boolean => w.height > p.clearAltitude && w.distance > p.clearDistance && w.altitude >= p.rangeSafetyAltitude;
        const row = rg.u.vessel(vesselId)!;
        // (The host looks at control ticks: a slice of a tenth of a second ends within one of the look that says it.)
        if (!clear(now)) expect(row.pad, `at ${now.height.toFixed(0)} m over the pad, ${now.distance.toFixed(0)} m from it`).toBe(`${SITE}/${PAD}`);
        if (clear(last)) expect(row.pad).toBeNull();
        if (row.pad === null && clearAt === null) clearAt = rg.u.liveTick();
        last = now;
      };
      await rg.fly(30, look);
      expect(rg.u.vessel(vesselId)?.pad).toBe(`${SITE}/${PAD}`);
      expect(shipsOf(rg.host, 'ann').ships.map((s) => typeof s.liftoffTick)).toEqual(['number']);
      expect(interval(l)).toMatchObject({ phase: 'occupied' });
      expect(rg.fates).toEqual([]);
      expect(l.rangeNotices()).toEqual([]);
      expect(l.where()!.height).toBeGreaterThan(100);
      // UNTIL THE CONDITION: then the interval is in safing, for `safingTime` from the tick the host said so.
      for (let s = 0; s < 60 && clearAt === null; s++) await rg.fly(1, look);
      expect(clearAt).not.toBeNull();
      const row = rg.u.vessel(vesselId)!;
      expect(row.clearedTick).not.toBeNull();
      // Her mission time counts from the lift-off, long before the pad was clear.
      const liftoff = shipsOf(rg.host, 'ann').ships.find((s) => s.vesselId === vesselId)!.liftoffTick!;
      expect(liftoff).toBeGreaterThan(rg.u.liveTick() - 90 * TPS);
      expect(liftoff).toBeLessThan(row.clearedTick! - 10 * TPS);
      expect(interval(l)).toMatchObject({ phase: 'safing', toTick: row.clearedTick! + p.safingTime * TPS });
      // (Not free: the safing runs, and the clamps the launcher left rest inside the keep-out, which closes the pad.)
      expect(rg.u.padStates(SITE).find((s) => s.padId === PAD)!.state).toBe('closed');
      expect(rg.fates).toEqual([]);
      const cleared = l.where()!;
      await rg.fly(p.safingTime + 0.5, look);
      // THE SAFING'S END: what the launcher left on the pad is recovered with it (wreckage, nobody aboard), the pad is free.
      expect(rg.u.padStates(SITE).find((s) => s.padId === PAD)!.state).toBe('free');
      expect(pick(rg.seen, 'padReleased')).toEqual([{ kind: 'padReleased', accountId: 'ann', siteId: SITE, padId: PAD, reason: 'cleared' }]);
      expect(rg.fates.map((f) => [f.name, f.reason])).toEqual([['Launch clamps', 'recovered']]);
      expect(l.rangeNotices()).toEqual([]);
      expect(rg.island(vesselId)?.stateOf(vesselId)).not.toBeNull();
      if (process.env.PAD_LAUNCH_REPORT) {
        const free = l.where()!;
        const seconds = (tick: number): string => ((tick - interval(l)!.fromTick) / TPS).toFixed(1);
        process.stderr.write(`pad launch: ${VEHICLE} straight up at full throttle: cleared ${seconds(row.clearedTick!)} s after its seat at ${cleared.height.toFixed(0)} m over the pad; the pad free ${seconds(rg.u.liveTick())} s after the seat with the launcher at ${free.altitude.toFixed(0)} m (range safety acts below ${p.rangeSafetyAltitude} m)\n`);
      }
    },
    240_000,
  );

  it('a vehicle that has not lifted off stands on its pad for its stay: nothing clears the pad, runs a safing behind it or recovers it', async () => {
    const l = await launch();
    const { rg, vesselId } = l;
    const p = rg.u.rules.pads;
    // Its first input (the levers at rest): the session has flown to it, its island wakes.
    rg.host.input('ann', { kind: 'controls', vesselId, controls: controls({ throttle: 0 }), sasHold: null });
    await rg.fly(p.safingTime + p.restRecoveryTime + 10);
    expect(rg.u.vessel(vesselId)?.pad).toBe(`${SITE}/${PAD}`);
    expect(interval(l)).toMatchObject({ phase: 'occupied' });
    expect(rg.fates).toEqual([]);
    expect(l.rangeNotices()).toEqual([]);
    expect(pick(rg.seen, 'padReleased')).toEqual([]);
    expect(rg.u.pilot('ann')?.vesselId).toBe(vesselId);
  }, 240_000);

  it('a launcher that falls back onto its own empty pad is not destroyed by the range; once another vehicle is seated there, it is, and so is each piece of it, once each',
    async () => {
      const l = await launch();
      const { rg, vesselId } = l;
      const p = rg.u.rules.pads;
      rg.host.input('ann', { kind: 'controls', vesselId, controls: controls({ throttle: 1 }), sasHold: null });
      rg.host.input('ann', { kind: 'command', vesselId, command: { kind: 'stage' } });
      for (let s = 0; s < 90 && rg.u.vessel(vesselId)?.pad !== null; s++) await rg.fly(1);
      expect(rg.u.vessel(vesselId)?.pad).toBeNull();
      // The engines are shut: it rises on, turns and comes down where it went up. Its pad is free a safing later.
      rg.host.input('ann', { kind: 'controls', vesselId, controls: controls({ throttle: 0 }), sasHold: null });
      await rg.fly(p.safingTime + 0.5);
      expect(rg.u.padStates(SITE).find((s) => s.padId === PAD)!.state).toBe('free');
      // (It left its pad's record above the range's altitude, `pads.threatensPad`: it coasts on up and falls back into the range's reach.)
      for (let s = 0; s < 300 && (l.where()?.altitude ?? 0) >= p.rangeSafetyAltitude - 300; s++) await rg.fly(1);
      // BELOW THE RANGE'S ALTITUDE, ITS IMPACT POINT ON THE PAD IT LEFT, NOBODY THERE: the range does nothing.
      expect(l.rangeNotices()).toEqual([]);
      expect(l.where()).not.toBeNull();
      const falling = l.where()!;
      expect(falling.altitude).toBeLessThan(p.rangeSafetyAltitude);
      expect(falling.altitude).toBeGreaterThan(200);
      expect(Math.sqrt(Math.max(0, falling.distance ** 2 - falling.height ** 2))).toBeLessThan(padsOf(rg.u).get(`${SITE}/${PAD}`)!.keepOutRadius);
      await rg.fly(1);
      expect(l.rangeNotices()).toEqual([]);
      // (Whole: the air does not break a stack that falls back tail first.)
      expect(rg.fates.map((f) => [f.name, f.reason])).toEqual([['Launch clamps', 'recovered']]);
      expect(rg.island(vesselId)?.stateOf(vesselId)).not.toBeNull();
      // It drops its first stage as it falls, which goes on falling beside it.
      rg.host.input('ann', { kind: 'command', vesselId, command: { kind: 'stage' } });
      await rg.fly(3);
      // ANOTHER VEHICLE IS SEATED ON IT: the pad is another's from that moment, and the range acts at its next look.
      rg.u.connect('bob', 'BOB');
      const b = rg.u.spawn('bob', 2, { vehicleId: VEHICLE, site: SITE, pad: PAD, slot: { kind: 'live' }, name: 'B' }, l.facts);
      expect(b).toMatchObject({ state: 'seated', padId: PAD });
      rg.host.settle();
      // WARNED FIRST, and destroyed when the warning is over.
      await rg.fly(0.5);
      expect(l.rangeNotices().map((t) => t.startsWith('RANGE SAFETY'))).toEqual([false]);
      expect(rg.island(vesselId)?.stateOf(vesselId)).not.toBeNull();
      await rg.fly(p.rangeWarning + 0.5);
      // (The stage falls on it too: the range destroys each piece, once.)
      const destroyed = pick(rg.seen, 'log').filter((e) => e.what === 'rangeSafety').map((e) => e.detail.split(' over ')[0]!);
      expect(destroyed.length).toBeGreaterThan(1);
      expect(destroyed).toContain(vesselId);
      expect(new Set(destroyed).size).toBe(destroyed.length);
      expect(destroyed.every((id) => id === vesselId || id.startsWith(`${vesselId}~`))).toBe(true);
      expect(pick(rg.seen, 'notice').filter((n) => n.notice === 'range' && n.accountIds.includes('ann') && n.text.startsWith('RANGE SAFETY')).map((n) => n.text)).toEqual([`RANGE SAFETY: destroyed, it was falling on the vehicle that stands on pad ${PAD}`]);
    },
    240_000,
  );

  /** The launcher of the fleet with the least thrust for its weight at liftoff (`analyzeVehicle`: the first stage that burns, at sea level). */
  const slowestLauncher = (rg: Pick<HostRig, 'defs' | 'u'>): { vehicleId: string; twr: number } => {
    let slowest: { vehicleId: string; twr: number } | null = null;
    for (const vehicle of Object.values(rg.defs.vehicles)) {
      const caps = analyzeVehicle(rg.defs, vehicle, { rules: rg.u.rules, launchBodyId: rg.defs.sites[SITE]!.bodyId });
      const first = caps.stages.find((s) => s.twrVac > 0);
      if (first && caps.padClass === 'heavy' && (slowest === null || first.twrSeaLevel < slowest.twr)) slowest = { vehicleId: vehicle.id, twr: first.twrSeaLevel };
    }
    return slowest!;
  };

  /** bob asks for the pad ann stands on (the other pad of the class withdrawn): queued behind her. Returns every quote he is told, with the tick it promises. */
  const queuedBehind = (l: Launch, vehicleId: string) => {
    const { rg } = l;
    for (const other of padsOf(rg.u).values()) if (other.siteId === SITE && other.class === 'heavy' && other.padId !== PAD) rg.u.withdrawPad(SITE, other.padId);
    rg.u.connect('bob', 'BOB');
    expect(rg.u.spawn('bob', 2, { vehicleId, site: SITE, pad: PAD, slot: { kind: 'live' }, name: 'B' }, l.facts)).toMatchObject({ state: 'queued', position: 1 });
    rg.host.settle();
    const told: { atTick: number; readyTick: number; reason: string | null }[] = [];
    let seen = 0;
    const look = (): void => {
      const all = pick(rg.seen, 'spawnQueued').filter((e) => e.accountId === 'bob');
      for (const e of all.slice(seen)) told.push({ atTick: rg.u.liveTick(), readyTick: rg.u.liveTick() + e.etaSeconds * TPS, reason: e.reason?.kind ?? null });
      seen = all.length;
    };
    look();
    const seat = () => pick(rg.seen, 'seatResult').find((e) => e.accountId === 'bob') ?? null;
    return { told, look, seat };
  };

  it('A PAD IS NOT CLEARED WHILE ITS LAUNCHER STILL THREATENS IT: the fleet\'s slowest launcher flown straight up with the next pilot waiting is on its pad\'s record until it is above the range\'s altitude; the next pilot is seated a safing after that, at the tick he was last told, and the range does nothing to the launcher',
    async () => {
      const probe = await rig();
      const { vehicleId, twr } = slowestLauncher(probe);
      expect(twr).toBeLessThan(1.35);
      const l = await launch(vehicleId);
      const { rg, vesselId } = l;
      const p = rg.u.rules.pads;
      const pad = padsOf(rg.u).get(`${SITE}/${PAD}`)!;
      const queue = queuedBehind(l, vehicleId);
      const slice = 0.1 * TPS + 1;
      rg.host.input('ann', { kind: 'controls', vesselId, controls: controls({ throttle: 1 }), sasHold: null });
      rg.host.input('ann', { kind: 'command', vesselId, command: { kind: 'stage' } });
      const ignition = rg.u.liveTick();
      // BY HEIGHT AND DISTANCE ALONE it has left its pad at `clearAltitude`; it is on the pad's record all the same.
      let leftAt: number | null = null;
      let clearedAt: { tick: number; altitude: number } | null = null;
      const look = (): void => {
        queue.look();
        const now = l.where();
        if (!now) return;
        if (leftAt === null && now.height > p.clearAltitude && now.distance > p.clearDistance) leftAt = rg.u.liveTick();
        const row = rg.u.vessel(vesselId)!;
        if (row.pad !== null) expect(now.altitude, 'on its pad\'s record').toBeLessThan(p.rangeSafetyAltitude + 60);
        if (row.pad === null && clearedAt === null) clearedAt = { tick: row.clearedTick!, altitude: now.altitude };
      };
      for (let s = 0; s < 1200 && clearedAt === null; s++) await rg.fly(0.1, look);
      expect(leftAt).not.toBeNull();
      expect(clearedAt).not.toBeNull();
      // CLEARED ABOVE THE RANGE'S ALTITUDE (straight up its impact point never leaves the keep-out), seconds after it had the height and the distance.
      expect(clearedAt!.altitude).toBeGreaterThanOrEqual(p.rangeSafetyAltitude);
      expect((clearedAt!.tick - leftAt!) / TPS).toBeGreaterThan(5);
      const freeTick = clearedAt!.tick + p.safingTime * TPS;
      expect(interval(l)).toMatchObject({ phase: 'safing', toTick: freeTick });
      // THE QUEUE IS TOLD THE SAFING'S END AT THE CLEARANCE, to the tick.
      const last = queue.told[queue.told.length - 1]!;
      expect(last.atTick).toBeGreaterThanOrEqual(clearedAt!.tick);
      expect(Math.abs(last.readyTick - freeTick)).toBeLessThanOrEqual(slice);
      // THE NEXT PILOT IS SEATED THEN; the launcher is out of the range's reach, and nothing destroys it.
      for (let s = 0; s < 600 && queue.seat() === null; s++) await rg.fly(0.1, look);
      const seat = queue.seat()!;
      expect(seat).toMatchObject({ ok: true });
      const mine = pad.timetable.intervals.find((i) => i.vesselId === seat.vesselId)!;
      expect(mine.fromTick).toBeGreaterThanOrEqual(freeTick);
      expect(mine.fromTick - freeTick).toBeLessThanOrEqual(slice);
      const atSeat = l.where()!;
      expect(atSeat.altitude).toBeGreaterThan(p.rangeSafetyAltitude);
      await rg.fly(10, look);
      expect(l.rangeNotices()).toEqual([]);
      expect(rg.fates.map((f) => [f.name, f.reason])).toEqual([['Launch clamps', 'recovered']]);
      expect(rg.island(vesselId)?.stateOf(vesselId)).not.toBeNull();
      // NO QUOTE PROMISED THE PAD SOONER THAN IT CAME (inside the planning cycle the plan is the cycle's end; at the clearance the safing's end).
      for (const t of queue.told) expect(t.readyTick, `told at ${t.atTick}`).toBeGreaterThanOrEqual(mine.fromTick - slice);
      if (process.env.PAD_LAUNCH_REPORT) {
        const s = (tick: number): string => ((tick - ignition) / TPS).toFixed(1);
        process.stderr.write(`pad threat: ${vehicleId} (thrust-to-weight ${twr.toFixed(3)} at liftoff) straight up at full throttle: ${p.clearAltitude} m over the pad and ${p.clearDistance} m from it ${s(leftAt!)} s after ignition; CLEARED ${s(clearedAt!.tick)} s after ignition at ${clearedAt!.altitude.toFixed(0)} m; the next pilot seated ${s(mine.fromTick)} s after ignition with the launcher at ${atSeat.altitude.toFixed(0)} m; quotes told: ${queue.told.map((t) => `${s(t.atTick)}->${s(t.readyTick)}${t.reason ? ` (${t.reason})` : ''}`).join(', ')}\n`);
      }
    },
    240_000,
  );

  it(
    'a launcher that fails after its pad was given away and falls back on it IS destroyed by the range, in the air above the keep-out; the vehicle that stands there is not touched',
    async () => {
      const l = await launch();
      const { rg, vesselId } = l;
      const p = rg.u.rules.pads;
      const pad = padsOf(rg.u).get(`${SITE}/${PAD}`)!;
      const queue = queuedBehind(l, VEHICLE);
      rg.host.input('ann', { kind: 'controls', vesselId, controls: controls({ throttle: 1 }), sasHold: null });
      rg.host.input('ann', { kind: 'command', vesselId, command: { kind: 'stage' } });
      for (let s = 0; s < 1200 && rg.u.vessel(vesselId)?.pad !== null; s++) await rg.fly(0.1, queue.look);
      expect(rg.u.vessel(vesselId)?.pad).toBeNull();
      // THE PAD IS CLEARED AND PROMISED TO THE NEXT PILOT, and the launcher's engines fail: it coasts on up.
      rg.host.input('ann', { kind: 'controls', vesselId, controls: controls({ throttle: 0 }), sasHold: null });
      for (let s = 0; s < 600 && queue.seat() === null; s++) await rg.fly(0.1, queue.look);
      const seat = queue.seat()!;
      expect(seat).toMatchObject({ ok: true });
      // THE PAD IS ANOTHER'S NOW. The launcher is above the range's altitude still; nothing was done to it.
      expect(l.where()!.altitude).toBeGreaterThan(p.rangeSafetyAltitude);
      expect(l.rangeNotices()).toEqual([]);
      // (bob flies to his craft: it stands on the pad for its stay, its pilot aboard.)
      rg.host.input('bob', { kind: 'controls', vesselId: seat.vesselId!, controls: controls({ throttle: 0 }), sasHold: null });
      // IT DROPS ITS FIRST STAGE, TURNS AND COMES DOWN WHERE IT WENT UP.
      rg.host.input('ann', { kind: 'command', vesselId, command: { kind: 'stage' } });
      let apex = 0;
      // THE ALTITUDE OF EVERY PIECE OF THE LAUNCHER, slice by slice (contact-docking's
      // builder 2): the tumbling stack sheds pieces, and since vessel-to-vessel contact is real (the pair pass,
      // c6404a10) the pieces of a break-up are solid to each other and no longer fall through one another within a
      // hundred metres: the range's first notice names a piece the stack shed, the launcher 151 m above it. The
      // bound below is of THE VESSEL THE NOTICE NAMES, where it was last seen (it is gone when the notice is told).
      const seenAt = new Map<string, number>();
      const radius = rg.host.frames.base(rg.defs.sites[SITE]!.bodyId).info.radius;
      for (let s = 0; s < 4000 && l.rangeNotices().length === 0; s++) {
        await rg.fly(0.1);
        const now = l.where();
        if (now) apex = Math.max(apex, now.altitude);
        for (const id of rg.u.vessels.keys()) {
          if (id !== vesselId && !id.startsWith(`${vesselId}~`)) continue;
          const island = rg.island(id);
          const at = island?.stateOf(id);
          if (at) seenAt.set(id, v3.len(at.r) - radius);
        }
      }
      const first = pick(rg.seen, 'notice').find((n) => n.notice === 'range');
      const named = first?.vesselIds[0] ?? '';
      const lowest = seenAt.get(named) ?? Infinity;
      if (process.env.PAD_LAUNCH_REPORT) process.stderr.write(`pad fall-back: apex ${apex.toFixed(0)} m, the first notice names "${named}", last seen at ${lowest.toFixed(0)} m (the launcher at ${(seenAt.get(vesselId) ?? NaN).toFixed(0)} m); notices ${JSON.stringify(pick(rg.seen, 'notice').filter((n) => n.notice === 'range'))}; fates ${JSON.stringify(rg.fates.map((f) => [f.vesselId, f.name, f.reason, Math.round(f.ut)]))}\n`);
      expect(named === vesselId || named.startsWith(`${vesselId}~`), `the first range notice names "${named}"`).toBe(true);
      // DESTROYED WHEN IT CAME BACK INTO THE RANGE'S REACH WITH ITS IMPACT POINT ON THE PAD, kilometres above it: the
      // launcher and every piece of it (the stack parts as it tumbles), each once, at the range's altitude.
      expect(apex).toBeGreaterThan(p.rangeSafetyAltitude + 1000);
      expect(lowest).toBeLessThan(p.rangeSafetyAltitude + 100);
      expect(lowest).toBeGreaterThan(p.rangeSafetyAltitude - 300);
      await rg.fly(3);
      expect(new Set(l.rangeNotices().filter((text) => text.startsWith('RANGE SAFETY')))).toEqual(new Set([`RANGE SAFETY: destroyed, it was falling on the vehicle that stands on pad ${PAD}`]));
      const destroyed = pick(rg.seen, 'log').filter((e) => e.what === 'rangeSafety').map((e) => e.detail.split(' over ')[0]!);
      expect(destroyed.length).toBeGreaterThan(1);
      expect(destroyed).toContain(vesselId);
      expect(new Set(destroyed).size).toBe(destroyed.length);
      expect(destroyed.every((id) => id === vesselId || id.startsWith(`${vesselId}~`))).toBe(true);
      expect(pick(rg.seen, 'notice').filter((n) => n.notice === 'range' && n.accountIds.includes('ann') && n.text.startsWith('RANGE SAFETY')).length).toBe(1);
      // The vehicle on the pad stands there, on its pad's record, its pilot aboard.
      await rg.fly(2);
      expect(rg.u.vessel(seat.vesselId!)).toMatchObject({ pad: pad.key, landed: true });
      expect(rg.u.pilot('bob')?.vesselId).toBe(seat.vesselId);
      expect(rg.fates.some((f) => f.vesselId === seat.vesselId)).toBe(false);
    },
    240_000,
  );

  it(
    'the queue is quoted what the vehicle on the pad really does: past its planning cycle the end of its booked stay as padOccupied seconds, at its clearance the safing\'s end, and the seat comes at the tick last told',
    async () => {
      const l = await launch();
      const { rg, vesselId } = l;
      const p = rg.u.rules.pads;
      const pad = padsOf(rg.u).get(`${SITE}/${PAD}`)!;
      // (One pad of the class: the other heavy pad is withdrawn, so the request waits for THIS vehicle.)
      for (const other of padsOf(rg.u).values()) if (other.siteId === SITE && other.class === 'heavy' && other.padId !== PAD) rg.u.withdrawPad(SITE, other.padId);
      rg.host.input('ann', { kind: 'controls', vesselId, controls: controls({ throttle: 0 }), sasHold: null });
      rg.u.connect('bob', 'BOB');
      expect(rg.u.spawn('bob', 2, { vehicleId: VEHICLE, site: SITE, pad: PAD, slot: { kind: 'live' }, name: 'B' }, l.facts)).toMatchObject({ state: 'queued', position: 1 });
      rg.host.settle();
      // Every telling, with the tick it promises (the live tick of the look that found it, within a slice).
      const told: { atTick: number; readyTick: number; reason: string | null; seconds: number | null }[] = [];
      let seen = 0;
      const look = (): void => {
        const all = pick(rg.seen, 'spawnQueued').filter((e) => e.accountId === 'bob');
        for (const e of all.slice(seen)) told.push({ atTick: rg.u.liveTick(), readyTick: rg.u.liveTick() + e.etaSeconds * TPS, reason: e.reason?.kind ?? null, seconds: e.reason?.seconds ?? null });
        seen = all.length;
      };
      look();
      const slice = 0.1 * TPS + 1;
      // IT STANDS THERE PAST ITS PLANNING CYCLE: the quote is the end of what is booked, and says why.
      await rg.fly(p.meanCycle + 5, look);
      expect(rg.u.vessel(vesselId)?.pad).toBe(pad.key);
      const booked = interval(l)!.toTick;
      const late = told[told.length - 1]!;
      expect(late.reason).toBe('padOccupied');
      expect(Math.abs(late.readyTick - booked)).toBeLessThanOrEqual(slice);
      expect(late.seconds!).toBeGreaterThan(p.maxStay - p.meanCycle - 1);
      // IT LIFTS OFF AND CLEARS THE PAD: the quote is the end of the safing, to the tick.
      rg.host.input('ann', { kind: 'controls', vesselId, controls: controls({ throttle: 1 }), sasHold: null });
      rg.host.input('ann', { kind: 'command', vesselId, command: { kind: 'stage' } });
      for (let s = 0; s < 900 && rg.u.vessel(vesselId)?.pad !== null; s++) await rg.fly(0.1, look);
      const row = rg.u.vessel(vesselId)!;
      expect(row.pad).toBeNull();
      const freeTick = row.clearedTick! + p.safingTime * TPS;
      expect(interval(l)).toMatchObject({ phase: 'safing', toTick: freeTick });
      const sooner = told[told.length - 1]!;
      expect(sooner.atTick).toBeGreaterThanOrEqual(row.clearedTick!);
      expect(Math.abs(sooner.readyTick - freeTick)).toBeLessThanOrEqual(slice);
      // THE SEAT AT THAT TICK, and nothing told in between that promised less.
      for (let s = 0; s < 300 && pick(rg.seen, 'seatResult').every((e) => e.accountId !== 'bob'); s++) await rg.fly(0.1, look);
      const seat = pick(rg.seen, 'seatResult').find((e) => e.accountId === 'bob')!;
      expect(seat).toMatchObject({ ok: true });
      const mine = pad.timetable.intervals.find((i) => i.vesselId === seat.vesselId)!;
      expect(mine.fromTick).toBeGreaterThanOrEqual(freeTick);
      expect(mine.fromTick - freeTick).toBeLessThanOrEqual(slice);
      for (const t of told) expect(t.readyTick, `told at ${t.atTick}`).toBeLessThanOrEqual(Math.max(booked, mine.fromTick) + slice);
      expect(told[told.length - 1]!.readyTick).toBeGreaterThanOrEqual(mine.fromTick - slice);
    },
    240_000,
  );
});
