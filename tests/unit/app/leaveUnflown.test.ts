/**
 * B33 WITH THE LEAD'S WORD OF 2026-12-08: A CRAFT
 * THAT NEVER FLEW AND IS LEFT - FROM THE TRANSIT AS FROM THE PAD - IS ROLLED BACK AND ITS PAD IS FREE AT ONCE, BY THE
 * SAME PATH THE LEAVE TAKES (src/app/seatLeaving.ts: one rule, used by the menu host's `leave` and `riseBack`).
 *
 * On the page's own kind of universe (a LocalSession over 'local-universe', as game.ts makes it for the menu path):
 * a launch lands its seat on a pad ('reserved': the board's "Taken · by a briefing"); the camera rises back from the
 * transit, turned round after the seat had landed, or from the pad by the flight menu's Leave; the rule names the
 * seat and leaves it; the pad is 'free' in the pads store when the command has answered, the craft is gone and was
 * never a ship. The red twin is the transit as it was: it glided back and left nothing, and the pad stayed reserved.
 *
 * THE TWO CASES OF THE LEAVE ARE RED UNTIL REQUEST session-switch-12 IS BUILT (found by this case, at 2a22def3): the
 * LocalSession's `detach` leaves a never-flown craft standing on its pad ('passive' in the directory, the pads store
 * 'reserved') and rolls it back only when the next launch is seated - the trailer's own repro of B33 (title, Launch,
 * the transit, Esc, Leave, without flying). The app's part (the transit turned round leaves its seat as the Leave
 * does) is in; the roll-back at the leave is the session's.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { isThere, leaveSeat, seatToLeave, type RiseFrom } from '@/app/seatLeaving';
import { createLocalSession } from '@/session';

type Session = ReturnType<typeof createLocalSession>;
import { controls, flatTerrain, loadLibrary } from '../session/fixtures';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

/** What the shell's transit says when its "Back to the menu" is taken after the hold (src/shell/shell.ts, transit:back). */
const TRANSIT_BACK: RiseFrom = { kind: 'riseBack', reason: 'The player went back while the server had not answered.' };

describe('the rule: which seat is left as the camera rises back', () => {
  it('the Leave leaves the seat held; a transit turned round leaves the seat it was flying to; skip, a seat not landed and no seat leave nothing', () => {
    expect(seatToLeave({ kind: 'leave' }, 'v1', null)).toBe('v1');
    expect(seatToLeave(TRANSIT_BACK, 'v1', 'v1')).toBe('v1');
    // A place in the queue or a refusal: the transit was flying to no seat.
    expect(seatToLeave({ kind: 'riseBack', reason: null }, null, null)).toBeNull();
    expect(seatToLeave({ kind: 'riseBack', reason: 'No pad of that class is free.' }, null, null)).toBeNull();
    // 'skip' only hurries the transit on.
    expect(seatToLeave({ kind: 'riseBack', reason: 'skip' }, 'v1', 'v1')).toBeNull();
    // A seat the session holds that is not the transit's (none such on this page; never left by a turned-round transit).
    expect(seatToLeave(TRANSIT_BACK, 'v0', null)).toBeNull();
    expect(seatToLeave(TRANSIT_BACK, 'v0', 'v1')).toBeNull();
    expect(seatToLeave({ kind: 'leave' }, null, null)).toBeNull();
  });

  it('the flight menu\'s Leave takes somebody out of the world on their own feet too, and nobody where nobody is', () => {
    const at = (activeVesselId: string | null, person: object | null): SimSnapshot => ({ activeVesselId, viewer: { person } }) as unknown as SimSnapshot;
    expect([at('v1', null), at(null, {}), at(null, null)].map(isThere)).toEqual([true, true, false]);
  });
});

describe('a craft that never flew, left from the transit or from the pad, on the menu path\'s universe', () => {
  const launch = async (sim: Session, pad: string, name: string): Promise<{ vesselId: string; site: string }> => {
    const sc = defs.scenarios['lunar-direct']!;
    const r = await sim.universe.spawn({ vehicleId: sc.vehicle, site: sc.site, pad, slot: { kind: 'live' }, name });
    if (!r.ok) throw new Error(r.reason);
    // Frames go by with the levers at rest (the transit's flight to the pad: the player has no controls yet).
    for (let k = 0; k < 60; k++) {
      sim.setControls(controls());
      sim.advance(1 / 60);
      sim.snapshot();
    }
    return { vesselId: r.vesselId, site: sc.site };
  };
  const heavyPad = (): string => {
    const sc = defs.scenarios['lunar-direct']!;
    return defs.sites[sc.site]!.pads.find((p) => p.class === 'heavy')!.id;
  };
  const padState = (sim: Session, site: string, pad: string) => sim.stores.pads.get().find((p) => p.siteId === site && p.padId === pad);

  for (const [from, rise, transitSeat] of [
    ['the transit turned round after its seat landed ("Back to the menu")', TRANSIT_BACK, true],
    ["the pad, by the flight menu's Leave", { kind: 'leave' } as RiseFrom, false],
  ] as const) {
    it(`from ${from}: the seat is left, the craft rolled back, the pad free at once (red until request session-switch-12)`, async () => {
      const sim = createLocalSession(defs, 'local-universe', { terrain: flatTerrain(defs, { earth: 21.62, moon: -1900 }) });
      await sim.ready;
      const pad = heavyPad();
      const { vesselId, site } = await launch(sim, pad, 'Never flown');
      expect(padState(sim, site, pad), 'the board says "Taken · by a briefing"').toMatchObject({ state: 'reserved', vesselId });
      expect(sim.stores.ships.get(), 'a seat on a pad is no ship').toEqual([]);

      const seat = seatToLeave(rise, sim.peek().activeVesselId, transitSeat ? vesselId : null);
      expect(seat, 'the rule names the seat').toBe(vesselId);
      const reported: string[] = [];
      await leaveSeat(sim.universe, (m) => reported.push(m));
      expect(reported, 'the universe took the command').toEqual([]);

      expect(padState(sim, site, pad), 'the pad is free at once').toMatchObject({ state: 'free', vesselId: null });
      expect(sim.directory.vessels.has(vesselId), 'the craft was rolled back to the hangar').toBe(false);
      expect(sim.stores.ships.get(), 'it never was a ship').toEqual([]);
      expect(sim.peek().activeVesselId, 'the session holds no seat').toBeNull();
      sim.dispose();
    });
  }

  it('THE RED TWIN - the transit as it was (it glided back and left nothing): the pad stays reserved for a craft nobody flies to', async () => {
    const sim = createLocalSession(defs, 'local-universe', { terrain: flatTerrain(defs, { earth: 21.62, moon: -1900 }) });
    await sim.ready;
    const pad = heavyPad();
    const { vesselId, site } = await launch(sim, pad, 'Never flown');
    for (let k = 0; k < 60; k++) {
      sim.setControls(controls());
      sim.advance(1 / 60);
      sim.snapshot();
    }
    expect(padState(sim, site, pad)).toMatchObject({ state: 'reserved', vesselId });
    expect(sim.directory.vessels.has(vesselId)).toBe(true);
    sim.dispose();
  });
});
