import { beforeAll, describe, expect, it } from 'vitest';
import type { ButtonAction } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { createFlightController } from './flightController';
import { NO_AXES, type FlightInputFrame } from './inputCore';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});

const frame = (pressed: ButtonAction[] = [], lever: number | null = null): Pick<FlightInputFrame, 'pressed' | 'axes' | 'lever'> => ({ axes: NO_AXES, lever, pressed: new Set(pressed) });

describe('flight controller', () => {
  it('leaves the lever where the hands have it, and where it was put when they say nothing of it', () => {
    const sim = createFakeSim(defs, { scene: 'lowOrbit' });
    const c = createFlightController();
    const snap = sim.snapshot();
    const lever = (pressed: ButtonAction[], at: number | null): number => c.update(frame(pressed, at), snap, sim.commands).throttle;
    expect(lever([], null)).toBe(0);
    expect(lever([], 0.25)).toBeCloseTo(0.25, 9);
    c.setThrottle(0.6);
    expect(lever([], null)).toBeCloseTo(0.6, 9);
    expect(lever(['throttleFull'], 0.6)).toBe(1);
    expect(lever(['throttleCut'], 1)).toBe(0);
  });

  it('turns button actions into PlayerCommands and reports refusals', () => {
    const sim = createFakeSim(defs, { scene: 'ascent' });
    const messages: string[] = [];
    const c = createFlightController({ notify: (m) => messages.push(m) });
    let snap = sim.snapshot();
    const press = (...a: ButtonAction[]): void => {
      sim.setControls(c.update(frame(a), snap, sim.commands));
      sim.advance(1 / 60);
      snap = sim.snapshot();
    };
    press('stage');
    expect(snap.staging.nextStage).toBe(1);
    press('toggleSas');
    expect(snap.readouts.sasEnabled).toBe(false);
    press('sas:retrograde');
    expect(snap.readouts.sasEnabled).toBe(true);
    expect(snap.readouts.sasMode).toBe('retrograde');
    press('toggleRcs', 'toggleLegs', 'toggleLights', 'toggleFineControl');
    expect(snap.readouts).toMatchObject({ rcsEnabled: true, legsDeployed: true, lightsOn: true, fineControl: true });
    press('toggleNavballMode');
    expect(snap.navball.mode).toBe('orbit');
    // Ascent is under acceleration: physics warp only (index 3). The fourth step up is refused.
    for (let i = 0; i < 4; i++) press('warpUp');
    expect(snap.warp.index).toBe(3);
    expect(messages).toContain('Cannot warp faster here');
    press('warpDown');
    expect(snap.warp.index).toBe(2);
    press('warpStop');
    expect(snap.warp.index).toBe(0);
    const { sasMode } = snap.readouts;
    press('sas:maneuver', 'sas:target', 'sas:portAlign');
    expect(messages).toEqual(expect.arrayContaining(['This hold needs a planned burn.', 'This hold needs a ship as the target.', 'This hold needs a docking port as the target.']));
    expect(snap.readouts.sasMode).toBe(sasMode);
  });

  it('slower and stop are said at 1x too: they take back a warp that another pilot was asked for', () => {
    const sim = createFakeSim(defs, { scene: 'lowOrbit' });
    const said: number[] = [];
    const commands = { ...sim.commands, setWarpLevel: (index: number) => (said.push(index), { ok: true }) };
    createFlightController().update(frame(['warpDown', 'warpStop']), sim.snapshot(), commands);
    expect(said).toEqual([0, 0]);
  });

  it('does not act on view, HUD, flight menu, roster, prompt, comms or cockpit actions', () => {
    const sim = createFakeSim(defs, { scene: 'pad' });
    const c = createFlightController();
    const snap = sim.snapshot();
    const before = sim.stateHash();
    c.update(frame(['toggleMap', 'cycleCamera', 'toggleHud', 'flightMenu', 'toggleRoster', 'openQuickComms', 'acceptPrompt', 'cycleTarget', 'mfdCycle:0']), snap, sim.commands);
    expect(sim.stateHash()).toBe(before);
  });
});
