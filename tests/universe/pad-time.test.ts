/**
 * A PAD KEEPS ITS OWN TIME: whoever is moved to another clock while standing on a pad keeps the pad for as long as any other
 * launch, and a rocket that has lifted off is taken off no pad.
 */
import { describe, expect, it } from 'vitest';
import { padsOf } from '@/universe/pads';
import type { VesselRec } from '@/universe/records';
import { LIGHT_FACTS, pick, rig, TPS, type Rig } from './fixtures';

const clockOf = (rg: Rig, accountId: string) => rg.u.clocks.get(rg.u.pilots.get(accountId)!.clockId!)!;
const ask = (rg: Rig, accountId: string, request: Parameters<Rig['u']['timeRequest']>[2]) => rg.u.timeRequest(accountId, rg.u.tickOf(clockOf(rg, accountId)), request);
const shipOf = (rg: Rig, accountId: string): VesselRec | null => {
  const id = rg.u.pilots.get(accountId)!.vesselId;
  return id === null ? null : rg.u.vessels.get(id)!;
};

function lightPad(rg: Rig): { site: string; pad: string } {
  const pad = [...padsOf(rg.u).values()].find((p) => p.class === 'light')!;
  return { site: pad.siteId, pad: pad.padId };
}

/** Dan's rocket on a pad of the live clock, and he at its controls; he is seated when the ground of the pad is ready. */
async function onPad(warmsPads = false): Promise<Rig> {
  const rg = await rig(undefined, undefined, undefined, null, true, warmsPads);
  rg.u.connect('dan', 'DAN');
  const at = lightPad(rg);
  expect(rg.u.spawn('dan', 1, { vehicleId: LIGHT_FACTS.vehicleId, name: 'Finch', ...at, slot: { kind: 'live' } }, LIGHT_FACTS).state).not.toBe('refused');
  rg.wait(2);
  rg.u.padWarm(`${at.site}/${at.pad}`);
  expect(shipOf(rg, 'dan')?.pad).toBe(`${at.site}/${at.pad}`);
  rg.u.noteInput('dan', rg.u.liveTick());
  return rg;
}

/** For so long, s, the server does not get to step what stands there; then it holds real time again. */
function behind(rg: Rig, seconds: number): void {
  const { islandId } = shipOf(rg, 'dan')!;
  rg.u.fallBehind(islandId!, 0);
  rg.wait(seconds);
  rg.u.holdsAgain(islandId!);
  rg.wait(1);
  expect((rg.u.liveTick() - rg.u.tickOf(clockOf(rg, 'dan'))) / TPS).toBeGreaterThanOrEqual(seconds);
}

describe('a pilot on his pad whose time fell behind', () => {
  for (const warmsPads of [false, true]) {
    it(`has it for the whole stay, at 1x, and no longer (${warmsPads ? 'seated once the ground is ready' : 'seated at once'})`, async () => {
      const rg = await onPad(warmsPads);
      behind(rg, 30);
      const { maxStay, maxStayUpTime, safingTime } = rg.u.rules.pads;
      rg.wait(maxStay - 31 - 5);
      expect(shipOf(rg, 'dan')?.pad ?? null, 'the pad under his rocket').not.toBeNull();
      expect(clockOf(rg, 'dan').rate).toBe(1);
      const pad = padsOf(rg.u).get(shipOf(rg, 'dan')!.pad!)!;
      expect(pad.timetable.at(rg.u.tickOf(clockOf(rg, 'dan')))?.accountId, 'the pad is booked for him at the time he stands there').toBe('dan');
      rg.effects();
      rg.wait(maxStayUpTime - maxStay + 36 + safingTime);
      expect(shipOf(rg, 'dan')).toBeNull();
      expect(pick(rg.effects(), 'notice').map((n) => n.text)).toContain('The longest stay on the pad has passed');
    });
  }

  it('goes back to the present while the pad is booked for him there, and not after', async () => {
    const rg = await onPad();
    const toLive = () => ask(rg, 'dan', { kind: 'jumpToClock', clockId: 'live' });
    behind(rg, 30);
    expect(toLive()).toMatchObject({ ok: true });
    rg.wait(60);
    expect(clockOf(rg, 'dan').id).toBe('live');
    expect(shipOf(rg, 'dan')?.pad ?? null, 'the pad under his rocket').not.toBeNull();
    behind(rg, rg.u.rules.pads.maxStay);
    expect(toLive()).toMatchObject({ ok: false, reason: expect.stringMatching(/^On the pad/) });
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
