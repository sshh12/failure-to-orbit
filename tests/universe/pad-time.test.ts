/**
 * A PAD KEEPS ITS OWN TIME: whoever is moved to another clock while standing on a pad keeps the pad for as long as any other
 * launch, and a rocket that has lifted off is taken off no pad.
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { padsOf } from '@/universe/pads';
import type { VesselRec } from '@/universe/records';
import { circular, fly, LIGHT_FACTS, pick, rig, ship, TPS, type Rig } from './fixtures';

const clockOf = (rg: Rig, accountId: string) => rg.u.clocks.get(rg.u.pilots.get(accountId)!.clockId!)!;
const ask = (rg: Rig, accountId: string, request: Parameters<Rig['u']['timeRequest']>[2]) => rg.u.timeRequest(accountId, rg.u.tickOf(clockOf(rg, accountId)), request);
const warp = (rg: Rig, accountId: string, rate: number) => expect(ask(rg, accountId, { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(rate as (typeof WARP_LEVELS)[number]) })).toMatchObject({ ok: true });
const shipOf = (rg: Rig, accountId: string): VesselRec | null => {
  const id = rg.u.pilots.get(accountId)!.vesselId;
  return id === null ? null : rg.u.vessels.get(id)!;
};

function lightPad(rg: Rig): { site: string; pad: string } {
  const pad = [...padsOf(rg.u).values()].find((p) => p.class === 'light')!;
  return { site: pad.siteId, pad: pad.padId };
}

/** Ann in a high orbit an hour ahead of everybody. */
async function ahead(warmsPads: boolean): Promise<Rig> {
  const rg = await rig(undefined, undefined, undefined, null, true, warmsPads);
  ship(rg, 'kestrel', 'ann', circular(rg.mu, 12_000_000));
  fly(rg, 'ann', 'kestrel');
  expect(ask(rg, 'ann', { kind: 'jumpToTick', tick: rg.u.liveTick() + 3600 * TPS })).toMatchObject({ ok: true });
  return rg;
}

/** Dan launches at Ann's time: seated when the ground of the pad is ready, and at the controls five seconds later. */
function launchAtAnns(rg: Rig): void {
  rg.u.connect('dan', 'DAN');
  const at = lightPad(rg);
  expect(rg.u.spawn('dan', 1, { vehicleId: LIGHT_FACTS.vehicleId, name: 'Finch', ...at, slot: { kind: 'clock', clockId: clockOf(rg, 'ann').id } }, LIGHT_FACTS).state).not.toBe('refused');
  rg.wait(2);
  rg.u.padWarm(`${at.site}/${at.pad}`);
  expect(shipOf(rg, 'dan')?.pad).toBe(`${at.site}/${at.pad}`);
}
const atTheControls = (rg: Rig): void => rg.u.noteInput('dan', rg.u.tickOf(clockOf(rg, 'dan')));

describe('a launch at the time of a friend', () => {
  for (const warmsPads of [false, true]) {
    it(`who warps: the rocket stands on its pad for the whole stay, at 1x (${warmsPads ? 'seated once the ground is ready' : 'seated at once'})`, async () => {
      const rg = await ahead(warmsPads);
      warp(rg, 'ann', 1000);
      rg.wait(2);
      launchAtAnns(rg);
      rg.wait(5);
      atTheControls(rg);
      const { maxStay, safingTime } = rg.u.rules.pads;
      rg.wait(maxStay - 5);
      expect(shipOf(rg, 'dan')?.pad ?? null, 'the pad under his rocket').not.toBeNull();
      expect(clockOf(rg, 'dan').rate).toBe(1);
      const pad = padsOf(rg.u).get(shipOf(rg, 'dan')!.pad!)!;
      expect(pad.timetable.at(rg.u.tickOf(clockOf(rg, 'dan')))?.accountId, 'the pad is booked for him at the time he stands there').toBe('dan');
      rg.effects();
      rg.wait(5 + safingTime);
      expect(shipOf(rg, 'dan')).toBeNull();
      expect(pick(rg.effects(), 'notice').map((n) => n.text)).toContain('The longest stay on the pad has passed');
    });
  }

  it('who begins to warp before the pilot is at the controls', async () => {
    const rg = await ahead(false);
    launchAtAnns(rg);
    warp(rg, 'ann', 1000);
    rg.wait(5);
    atTheControls(rg);
    rg.wait(rg.u.rules.pads.maxStay - 5);
    expect(shipOf(rg, 'dan')?.pad ?? null, 'the pad under his rocket').not.toBeNull();
  });

  it('who leaves before the pilot is at the controls', async () => {
    const rg = await ahead(false);
    warp(rg, 'ann', 1000);
    launchAtAnns(rg);
    expect(rg.u.leave('ann')).toMatchObject({ ok: true });
    rg.wait(5);
    atTheControls(rg);
    rg.wait(rg.u.rules.pads.maxStay - 5);
    expect(shipOf(rg, 'dan')?.pad ?? null, 'the pad under his rocket').not.toBeNull();
  });

  it('who is back at 1x a little ahead: he may come to their time from his pad while it is booked for him there, and not after', async () => {
    const rg = await ahead(false);
    warp(rg, 'ann', 10);
    launchAtAnns(rg);
    atTheControls(rg);
    rg.wait(5);
    warp(rg, 'ann', 1);
    rg.wait(1);
    const gap = rg.u.tickOf(clockOf(rg, 'ann')) - rg.u.tickOf(clockOf(rg, 'dan'));
    expect(gap / TPS).toBeGreaterThan(30);
    rg.u.account('dan').cooldowns.clear();
    expect(ask(rg, 'dan', { kind: 'jumpToClock', clockId: clockOf(rg, 'ann').id })).toMatchObject({ ok: true });
    rg.wait(60);
    expect(shipOf(rg, 'dan')?.pad ?? null, 'the pad under his rocket').not.toBeNull();
    // Ann goes ten minutes ahead: his booking ends before that.
    warp(rg, 'ann', 100);
    rg.wait(6);
    warp(rg, 'ann', 1);
    rg.wait(1);
    rg.u.account('dan').cooldowns.clear();
    expect(ask(rg, 'dan', { kind: 'jumpToClock', clockId: clockOf(rg, 'ann').id })).toMatchObject({ ok: false, reason: expect.stringMatching(/^On the pad/) });
    expect(shipOf(rg, 'dan')?.pad ?? null, 'the pad under his rocket').not.toBeNull();
  });
});

describe('a rocket that has lifted off', () => {
  /** Dan's rocket on a live pad, its clamps gone and `height` metres up. */
  async function risen(height: number): Promise<{ rg: Rig; rec: VesselRec; at: { site: string; pad: string } }> {
    const rg = await rig();
    rg.u.connect('dan', 'DAN');
    const at = lightPad(rg);
    rg.u.spawn('dan', 1, { vehicleId: LIGHT_FACTS.vehicleId, name: 'Finch', ...at, slot: { kind: 'live' } }, LIGHT_FACTS);
    rg.u.noteInput('dan', rg.u.liveTick());
    const rec = shipOf(rg, 'dan')!;
    rg.wait(10);
    const tick = rg.u.liveTick();
    rg.u.liftedOff(rec.id, tick);
    const { r, v } = rg.u.stateAt(rec, tick)!;
    const up = 1 + height / Math.hypot(r.x, r.y, r.z);
    rg.u.setState(rec, tick, rec.bodyId, false, { x: r.x * up, y: r.y * up, z: r.z * up }, v);
    rec.integrated = true;
    rg.effects();
    return { rg, rec, at };
  }

  it('is not taken when the longest stay on the pad has passed, and nobody is seated under it until it is clear', async () => {
    const { rg, rec, at } = await risen(400);
    const p = rg.u.rules.pads;
    rg.wait(p.maxStay + p.stayExtension + p.safingTime);
    rg.wait(p.maxStayUpTime);
    expect(shipOf(rg, 'dan')).toBe(rec);
    rg.u.connect('eve', 'EVE');
    const next = rg.u.spawn('eve', 2, { vehicleId: LIGHT_FACTS.vehicleId, name: 'Wren', ...at, slot: { kind: 'live' } }, LIGHT_FACTS);
    if (next.state === 'seated') expect(next.padId).not.toBe(at.pad);
    rg.u.padCleared(rec.id, rg.u.liveTick());
    rg.wait(p.safingTime + 1);
    expect(shipOf(rg, 'dan')).toBe(rec);
    expect(padsOf(rg.u).get(`${at.site}/${at.pad}`)!.timetable.at(rg.u.liveTick())?.accountId ?? null).not.toBe('dan');
  });

  it('is not taken when the link of its pilot is lost, and flies on when she stays away', async () => {
    const { rg, rec } = await risen(400);
    rg.u.socketLost('dan');
    rg.wait(rg.u.rules.pads.disconnectGrace + 5);
    expect(shipOf(rg, 'dan')).toBe(rec);
    rg.wait(rg.u.rules.disconnect.reconnectGrace);
    expect(rg.u.pilots.has('dan')).toBe(false);
    expect(rg.u.vessels.get(rec.id)?.status).toBe('unattended');
  });

  it('and came down on its pad again has the time of anything that rests there', async () => {
    const { rg, rec } = await risen(5);
    rg.u.setState(rec, rg.u.liveTick(), rec.bodyId, true, { x: rec.x, y: rec.y, z: rec.z }, { x: 0, y: 0, z: 0 });
    const pad = padsOf(rg.u).get(rec.pad!)!;
    rg.u.setState(rec, rg.u.liveTick(), rec.bodyId, true, { x: pad.latitude, y: pad.longitude, z: pad.altitude }, { x: 0, y: 0, z: 0 });
    rec.integrated = false;
    rg.wait(rg.u.rules.pads.maxStay + 1);
    expect(shipOf(rg, 'dan')).toBe(rec);
    expect(rec.pad).toBeNull();
  });
});
