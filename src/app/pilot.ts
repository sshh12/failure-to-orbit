/**
 * The scripted test pilot inside the page (ARCHITECTURE 18.2): the same pilot that flies the headless mission
 * (src/pilot), driven by the simulation's own control ticks, `Sim.advance(realDt, onControlTick)`, 30 times a
 * second of simulation time. Inside a tick it reads `sim.peek()` and answers with `sim.setControls()` and
 * `sim.commands`: the two interfaces the keyboard uses. It never touches vehicle state, time or the debug API.
 *
 * While the pilot flies, the app does not hand the keyboard controller's output to the simulation (the pilot's
 * latched controls would otherwise be overwritten every frame); view, map, HUD and pause keys keep working.
 */
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { SimSession } from '@/core/contracts/session';
import { createMissionPilot, type MissionPilot, type MissionPilotOptions } from '@/pilot';

export interface PilotDriver {
  /** True while the pilot is flying. */
  readonly engaged: boolean;
  /** The pilot of the last start (also after it finished or gave up), null before the first start. */
  readonly pilot: MissionPilot | null;
  /**
   * Engage the pilot for `mission` (default: the page's own scenario). On the menu path the session's scenario
   * enters no craft and the mission is the one the launched craft carries: the caller names it.
   */
  start(mission?: ScenarioDef): void;
  /**
   * `start` for the frame loop, which must not throw (B28 of docs/qa/v2/trailer-platform-feedback.md): where the
   * pilot cannot fly the mission (`createMissionPilot` refuses it: a scenario without a target body, a launch site
   * the library does not have) it stays disengaged and `onRefused` is told why, ONCE PER MISSION: a caller that
   * asks every frame hears of a refusal once. The test API's `start` still throws to its caller.
   */
  startOrReport(mission: ScenarioDef | undefined, onRefused: (message: string) => void): void;
  stop(): void;
  /** The control-tick callback for `Sim.advance` while engaged, else undefined. */
  readonly onControlTick: (() => void) | undefined;
  /** Called once per frame after the advance: disengages when the pilot is done or has given up. */
  afterFrame(): { finished: boolean };
  /**
   * Main-thread time of the pilot since the last call, ms: its control ticks (each a `peek()`, which builds a
   * snapshot, and the pilot's update) and its look after the frame. The frame's timer books it to the pilot,
   * not to the simulation it ran inside (timing.ts `pilot`).
   */
  takeMs(): number;
}

/**
 * `options` are handed to every pilot this driver makes (footage: `{ physicsWarp: false }` for `&pilotwarp=0`,
 * settings.ts); absent, the pilot's own defaults.
 */
export function createPilotDriver(defs: DefLibrary, sim: Pick<SimSession, 'peek' | 'setControls' | 'commands'>, own: ScenarioDef, options?: Pick<MissionPilotOptions, 'physicsWarp'>): PilotDriver {
  let pilot: MissionPilot | null = null;
  let engaged = false;
  let prevUt = 0;
  let spentMs = 0;
  /** The missions the pilot refused (by scenario id), each reported once. */
  const refused = new Set<string>();

  const tick = (): void => {
    if (!engaged || !pilot) return;
    const t0 = performance.now();
    const s = sim.peek();
    sim.setControls(pilot.update(s, sim.commands, s.simUt - prevUt));
    prevUt = s.simUt;
    spentMs += performance.now() - t0;
  };

  const start = (mission?: ScenarioDef): void => {
    if (engaged) return;
    // The pilot starts in the phase that fits the state it finds, so a fresh one is made for every start.
    pilot = createMissionPilot(defs, mission ?? own, options);
    prevUt = sim.peek().simUt;
    engaged = true;
  };

  return {
    get engaged() {
      return engaged;
    },
    get pilot() {
      return pilot;
    },
    get onControlTick() {
      return engaged ? tick : undefined;
    },
    start,
    startOrReport(mission, onRefused) {
      const scenario = mission ?? own;
      if (engaged || refused.has(scenario.id)) return;
      try {
        start(scenario);
      } catch (e) {
        refused.add(scenario.id);
        onRefused(`pilot: the scripted pilot cannot fly "${scenario.id}": ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    stop() {
      engaged = false;
    },
    afterFrame() {
      if (!engaged || !pilot) return { finished: false };
      const t0 = performance.now();
      const s = sim.peek();
      spentMs += performance.now() - t0;
      if (pilot.done || pilot.failure !== null || s.mission.failed) {
        engaged = false;
        return { finished: true };
      }
      return { finished: false };
    },
    takeMs() {
      const ms = spentMs;
      spentMs = 0;
      return ms;
    },
  };
}
