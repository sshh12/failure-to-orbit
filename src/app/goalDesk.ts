/**
 * WHO FLIES BUT THE PLAYER. Auto, where the flight has goals: what to pick, the plan and the pilot of it (goalPicker.ts, loaded when a
 * flight that has them begins). And the scripted pilot (pilot.ts) that the page's address asks for: it acts in the session's control ticks
 * and its look after the frame; while it is engaged the keyboard's controls rest.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import type { ScenarioDef } from '@/core/contracts/defs';
import type { Planner } from '@/session/practiceGoal';
import type { GoalAssist } from './assist';
import type { GameFrame, GamePart, GameScene } from './gamePart';
import type { GoalPicker } from './goalPicker';
import { createPilotDriver, type PilotDriver } from './pilot';

export interface GoalDesk extends GamePart {
  readonly pilot: PilotDriver;
  /** The goals of the flight on the page; null: it has none, or they are not here yet. */
  readonly goals: GoalPicker | null;
  /** The flight has goals, and they are not on the page yet. */
  readonly coming: boolean;
  /** What is done before each control tick of the session, while somebody other than the player flies or leads. */
  readonly onControlTick: (() => void) | undefined;
  /** The ship is the pilot's now, where the page asked for one. `mission`: what the launch carried; absent, the page's own scenario. */
  takeOver(mission?: ScenarioDef): void;
  /** The frame's keys and pointer, for what is open. */
  input(f: GameFrame): void;
  /** What the player's hands say to the ship while a goal flies it. */
  hands(controls: ControlInputs): ControlInputs;
  /** After the simulation has moved. */
  frame(f: GameFrame): void;
  /** Once the frame has its camera. */
  view(): void;
}

/** A file that did not arrive is asked for again after so many seconds, each time after twice as many. */
const AGAIN = { first: 2, most: 60 };

export interface GoalDeskOptions {
  /** Who plans; absent: the game's own planner. */
  planner?: Planner;
}

export function createGoalDesk(g: GameScene, { planner }: GoalDeskOptions = {}): GoalDesk {
  const { defs, settings, reportError } = g.deps;
  // `&pilotwarp=0` (footage): the pilot flies its integrated phases at 1x.
  const pilot = createPilotDriver(defs, g.sim, g.scenario, settings.pilotWarp ? undefined : { physicsWarp: false });
  /** A mission the scripted pilot cannot fly (one without a target body) never throws in the frame: said once, and the craft stays the player's. */
  const refuse = (message: string): void => {
    reportError(message);
    g.notify('Test pilot cannot fly this mission');
  };

  /** Undefined: not here yet; null: nobody keeps goals for this flight. */
  let made: GoalPicker | null | undefined;
  let asked = false;
  let missed = 0;
  let wait = 0;
  let stopped = false;
  // (The page's own universe flies goals, and the server does.)
  const here = (): boolean => g.sim.active === g.home || g.link != null;
  const load = (): void => {
    asked = true;
    import('./goalPicker')
      .then(({ createGoalPicker }) => {
        if (!stopped) made = createGoalPicker(g, planner);
      })
      .catch((e: unknown) => {
        if (missed === 0) reportError(`goals: ${e instanceof Error ? e.message : String(e)}`);
        wait = Math.min(AGAIN.most, AGAIN.first * 2 ** missed++);
        asked = false;
      });
  };

  return {
    pilot,
    get goals() {
      return (here() && made) || null;
    },
    get coming() {
      return here() && made === undefined;
    },
    get onControlTick() {
      return pilot.onControlTick ?? (here() ? made?.onControlTick : undefined);
    },
    takeOver(mission) {
      if (settings.pilot) pilot.startOrReport(mission, refuse);
    },
    input(f) {
      if (here()) made?.input(f);
    },
    hands: (controls) => (here() ? made?.hands(controls) : undefined) ?? controls,
    frame(f) {
      wait -= f.realDt;
      if (!asked && wait <= 0 && here() && !f.menuCamera && g.snapshot().activeVesselId !== null) load();
      made?.frame(f);
      if (!pilot.afterFrame().finished) return;
      // Back to the keyboard: the lever starts where the pilot left the throttle.
      g.embodiment?.controller.setThrottle(g.snapshot().appliedControls.throttle);
      const p = pilot.pilot;
      g.notify(p?.failure ? `Test pilot gave up: ${p.failure}` : 'Test pilot finished');
    },
    view: () => made?.view(),
    stop() {
      stopped = true;
      made?.stop();
    },
  };
}

/** The goals as the assist asks for them: its button and its card. */
export const goalAssist = (g: GameScene): GoalAssist => ({
  get button() {
    return g.goalDesk?.goals?.button;
  },
  get card() {
    return g.goalDesk?.goals?.card;
  },
  press: (byKey) => g.goalDesk?.goals?.press(byKey),
  putAway: () => g.goalDesk?.goals?.putAway(),
  giveWay: () => g.goalDesk?.goals?.giveWay(),
});
