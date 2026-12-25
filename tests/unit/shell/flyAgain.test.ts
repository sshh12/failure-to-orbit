/** The first ship a new player is offered, and flying a lost one again. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { PadState } from '@/core/contracts/net';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { padsOf } from '@/core/defs/sites';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { menuLibraryOf } from '@/shell/library';
import { INITIAL_SHELL_STATE, transition } from '@/shell/machine';
import { launchAgain, offeredVehicles } from '@/shell/screens';
import type { ShellSession } from '@/shell/types';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource('data/defs'));
});

const difficulty = (id: string): string => (defs.sections[`visuals/vehicles/${id}`] as { difficulty: string }).difficulty;

describe('the first launch', () => {
  it('is offered in the easiest ship to fly', () => {
    const offered = offeredVehicles(menuLibraryOf(defs));
    expect(difficulty(offered[0]!.id)).toBe('beginner');
  });
});

describe('fly again', () => {
  const VEHICLE = 'solstice-kestrel';
  const again = (state: (siteId: string, padId: string) => PadState['state'], from: { site?: string; pad?: string }, link: 'online' | 'local' = 'online') => {
    const pads = Object.values(defs.sites).flatMap((site) => padsOf(site).map((p) => ({ siteId: site.id, padId: p.id, state: state(site.id, p.id), vesselId: 'wreck', nextLiveTick: 0, nextCohortTick: null }) as unknown as PadState));
    const store = <T>(v: T) => ({ get: () => v, subscribe: () => () => undefined });
    const session = { stores: { pads: store(pads), presence: store({ lobbies: [] }), link: store({ state: link }) } } as unknown as ShellSession;
    const caps = analyzeVehicle(defs, defs.vehicles[VEHICLE]!);
    // (No limits here: which pads take which mass is the pad rules' own test.)
    const fit = { massWet: 0, diameter: 0, rules: { pads: { classes: {} } }, tolerance: { massShare: 0, diameter: 0 } } as never;
    return launchAgain(defs, { vehicleId: VEHICLE, name: 'Second try', ...from }, session, caps.padClass, fit);
  };
  const own = (): { site: string; pad: string } => {
    const cls = analyzeVehicle(defs, defs.vehicles[VEHICLE]!).padClass;
    const site = Object.values(defs.sites).find((s) => padsOf(s).filter((p) => p.class === cls).length > 1)!;
    return { site: site.id, pad: padsOf(site).filter((p) => p.class === cls).at(-1)!.id };
  };

  it('is the same ship under the same name from the same pad', () => {
    const from = own();
    expect(again(() => 'free', from)).toEqual({ vehicleId: VEHICLE, name: 'Second try', ...from, slot: { kind: 'live' } });
  });

  it('goes to another free pad of the site while somebody stands on the first', () => {
    const from = own();
    const r = again((s, p) => (s === from.site && p === from.pad ? 'occupied' : 'free'), from)!;
    expect(r.site).toBe(from.site);
    expect(r.pad).not.toBe(from.pad);
  });

  it("clears the player's own wreck off the pad on the page's own universe", () => {
    const from = own();
    expect(again((s, p) => (s === from.site && p === from.pad ? 'occupied' : 'free'), from, 'local')).toMatchObject(from);
  });

  it('a ship that was resumed flies from a free pad', () => {
    expect(again(() => 'free', {})).toMatchObject({ vehicleId: VEHICLE, slot: { kind: 'live' } });
  });

  it('leads from the flight straight to the pad, and to the briefing when the range is full', () => {
    const inFlight = { ...INITIAL_SHELL_STATE, main: 'flight' as const };
    const going = transition(inFlight, { type: 'again' })!;
    expect(going.main).toBe('transit');
    expect(transition(going, { type: 'waitForPad' })).toMatchObject({ main: 'deploy', step: 'briefing' });
    expect(transition({ ...INITIAL_SHELL_STATE, main: 'hub' }, { type: 'again' })).toBeNull();
  });
});
