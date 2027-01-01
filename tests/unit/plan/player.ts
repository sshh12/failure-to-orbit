import { type ControlInputs, NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Goal, GoalRecord } from '@/core/contracts/plan';
import { createLocalSession, type LocalUniverseSession } from '@/session';
import { type Planner, PracticeGoals } from '@/session/practiceGoal';
import { padScenario } from '../ascent/handOver';
import { FERRY, IN_ORBIT } from '../docking/scenes';
import { fleetTerrain } from '../fleet/flights';
import { orbitScenario, withScenario } from '../session/fixtures';

const FRAME = 1 / 30;

/** What a climb leads to by itself. */
export const LOW: Goal = { kind: 'orbit', body: 'earth', pe: 195e3, ap: 215e3, plane: 'any' };

/** Somebody at the controls of a practice flight: what their hands hold, and what the step card tells them. */
export class Player {
  hands: ControlInputs = NEUTRAL_CONTROLS;
  readonly goals: PracticeGoals;

  private constructor(
    readonly session: LocalUniverseSession,
    planner?: Planner,
  ) {
    this.goals = new PracticeGoals(session, planner);
  }

  private static async in(defs: DefLibrary, scenario: string, planner?: Planner): Promise<Player> {
    const session = createLocalSession(defs, scenario, { terrain: fleetTerrain(defs) });
    await session.ready;
    return new Player(session, planner);
  }

  static onPad(defs: DefLibrary, vehicle: string = FERRY, planner?: Planner): Promise<Player> {
    return Player.in(defs, padScenario(defs, vehicle), planner);
  }

  static inOrbit(defs: DefLibrary, planner?: Planner): Promise<Player> {
    const pad = defs.scenarios[padScenario(defs, FERRY)]!;
    return Player.in(withScenario(defs, orbitScenario(pad, 'aloft', 'earth', 400e3, 400e3, IN_ORBIT)), 'aloft', planner);
  }

  get goal(): GoalRecord {
    return this.goals.goals[0]!;
  }

  auto(goal: Goal, coast: 'soon' | 'live' = 'soon', cmdId: number | null = null) {
    return this.goals.ask({ kind: 'set', id: null, enter: null, tasks: [{ craft: 'mine', goal }], after: [], coast }, cmdId);
  }

  /** The part of this name fails, as by a load it was not made for. */
  loses(part: string): void {
    const { island, active } = this.session;
    const { slot, vessel } = island.member(active!.id)!;
    island.applyOp({ op: 'destroy', slot, parts: [vessel.parts.findIndex((p) => p.instanceId === part)], cause: 'collision' });
  }

  /** Frames of the page for so many seconds, or until something is so. */
  async plays(seconds: number, until: () => boolean = () => false): Promise<void> {
    for (let t = 0; t < seconds && !until(); t += FRAME) {
      await this.session.terrainPending();
      this.session.setControls(this.hands);
      const flown = this.goal?.state === 'flying';
      this.session.advance(FRAME, () => this.goals.tick());
      // (The page's lever stands where a plan that is over has put it.)
      if (flown && this.goal.state !== 'flying') this.hands = { ...this.hands, throttle: this.session.active!.throttle };
    }
  }

  readonly over = (): boolean => this.goal.state === 'done' || this.goal.state === 'failed';
}
