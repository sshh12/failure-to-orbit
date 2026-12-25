/**
 * WHO FLIES THE MISSION BUT THE PLAYER: the scripted pilot (pilot.ts) that the page's address asks for. It acts in the
 * session's control ticks and its look after the frame; while it is engaged the keyboard's controls rest.
 */
import type { ScenarioDef } from '@/core/contracts/defs';
import type { GameFrame, GamePart, GameScene } from './gamePart';
import { createPilotDriver, type PilotDriver } from './pilot';

export interface GoalDesk extends GamePart {
  readonly pilot: PilotDriver;
  /** The ship is the pilot's now, where the page asked for one. `mission`: what the launch carried; absent, the page's own scenario. */
  takeOver(mission?: ScenarioDef): void;
  /** After the simulation has moved. */
  frame(f: GameFrame): void;
}

export function createGoalDesk(g: GameScene): GoalDesk {
  const { defs, settings, reportError } = g.deps;
  // `&pilotwarp=0` (footage): the pilot flies its integrated phases at 1x.
  const pilot = createPilotDriver(defs, g.sim, g.scenario, settings.pilotWarp ? undefined : { physicsWarp: false });
  /** A mission the scripted pilot cannot fly (one without a target body) never throws in the frame: said once, and the craft stays the player's. */
  const refuse = (message: string): void => {
    reportError(message);
    g.notify('Test pilot cannot fly this mission');
  };
  return {
    pilot,
    takeOver(mission) {
      if (settings.pilot) pilot.startOrReport(mission, refuse);
    },
    frame() {
      if (!pilot.afterFrame().finished) return;
      // Back to the keyboard: the lever starts where the pilot left the throttle.
      g.embodiment?.controller.setThrottle(g.snapshot().appliedControls.throttle);
      const p = pilot.pilot;
      g.notify(p?.failure ? `Test pilot gave up: ${p.failure}` : 'Test pilot finished');
    },
  };
}
