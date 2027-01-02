/**
 * A leg flown on the real simulation, for the tests of the climb: a rocket on its pad, the leg's output turned into what a player has
 * (stick, lever, stage key, switches), and what may befall a craft that nobody flies for a while.
 */
import { NEUTRAL_CONTROLS, type ControlInputs, type SasMode } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Capabilities, FlightPlan, Goal, LegOutput, PlanAnswer, PlanState, PlanWorld } from '@/core/contracts/plan';
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import { fakePlanWorld } from '@/core/fakes/planWorld';
import { bendingAngle } from '@/core/math/scalar';
import { v3, type Vec3Tuple } from '@/core/math/vec3';
import { apsidesOf, bodyOf, floorOf } from '@/plan/body';
import { LADDERS } from '@/plan/ladder';
import { climbTo } from '@/plan/legs/ascend';
import { LEGS } from '@/plan/legs';
import { planner } from '@/plan/plan';
import { capabilitiesOf, dvLeft, planStateOf } from '@/plan/state';
import { createLocalSession, type LocalUniverseSession } from '@/session';
import type { Vessel } from '@/sim/vessel';
import { fleetTerrain } from '../fleet/flights';
import { padScenario } from '../ascent/handOver';

const HOLDS: readonly SasMode[] = ['stability', 'prograde', 'retrograde'];

export interface Arrived {
  state: PlanState;
  path: { pe: number; ap: number };
  /** m/s left in the tanks, and s it took. */
  dv: number;
  seconds: number;
  /** What broke since the leg began. */
  damage: string[];
  /** The largest pressure times angle to the airflow, as a share of what the joints bear. */
  strain: number;
}

export class Ship {
  readonly damage: string[] = [];
  readonly world: PlanWorld;
  private caps: { stages: number; is: Capabilities } | null = null;

  private constructor(
    readonly defs: DefLibrary,
    readonly session: LocalUniverseSession,
  ) {
    this.world = fakePlanWorld({ system: session.system });
  }

  static async on(defs: DefLibrary, scenario: string): Promise<Ship> {
    const session = createLocalSession(defs, scenario, { terrain: fleetTerrain(defs) });
    await session.ready;
    return new Ship(defs, session);
  }

  static onPad = (defs: DefLibrary, vehicle: string): Promise<Ship> => Ship.on(defs, padScenario(defs, vehicle));

  get vessel(): Vessel {
    return this.session.island.member(this.session.peek().activeVesselId!)!.vessel;
  }

  state(): PlanState {
    const { vessel } = this;
    const env = this.session.island.environmentOf(vessel.id)!;
    const at = env.origin ? { ...vessel, r: v3.add(vessel.r, env.origin.r), v: v3.add(vessel.v, env.origin.v) } : vessel;
    return planStateOf(at, env, this.session.island.tick);
  }

  capabilities(s: PlanState): Capabilities {
    if (this.caps?.stages !== s.stages.length) this.caps = { stages: s.stages.length, is: capabilitiesOf(this.defs, this.vessel) };
    return this.caps.is;
  }

  /** Runs the simulation for `seconds` or until `each`, asked at every control tick, answers false. */
  async run(seconds: number, each: (s: PlanState, t: number) => { controls: ControlInputs; skipTo?: number } | false): Promise<void> {
    const { session } = this;
    const from = session.island.tick;
    for (;;) {
      await session.terrainPending();
      const t = (session.island.tick - from) / 120;
      for (const e of session.peek().events) if (e.type === 'jointBroken' || e.type === 'partDestroyed' || e.type === 'crewLost') this.damage.push(`${e.type} ${'partId' in e ? String(e.partId) : ''} at ${t.toFixed(0)} s`);
      if (!session.peek().activeVesselId || (this.damage.length > 0 && !session.island.member(session.peek().activeVesselId!))) return;
      if (session.island.tick % CONTROL_TICK_STEPS === 0) {
        if (t >= seconds) return;
        const next = each(this.state(), t);
        if (next === false) return;
        session.setControls(next.controls);
        while (next.skipTo !== undefined && !session.needsIntegration && session.island.tick < next.skipTo) {
          const before = session.island.tick;
          session.advanceRails(Math.min(session.nextEventUt, next.skipTo / 120));
          if (session.island.tick === before) break;
        }
      }
      session.step();
    }
  }

  /** Does what a leg asks for by the means of a player. */
  private act({ acts }: LegOutput, s: PlanState): void {
    const { commands } = this.session;
    for (const { action, arg } of acts) {
      const n = arg.kind === 'number' ? arg.value : 0;
      if (action === 'stage') commands.stage();
      else if (action === 'assist') commands.setSasEnabled(n > 0);
      else if (action === 'holdMode') commands.setSasMode(HOLDS[n]!);
      else if (action === 'rcs') commands.setRcsEnabled(!s.configuration['rcs']);
      else if (action === 'fine') commands.setFineControl(!this.vessel.fineControl);
      else throw new Error(`a climb has no use for "${action}"`);
    }
  }

  /** That share of the engines that burn, at least one of several, is dead from now on. */
  killEngines(share: number): void {
    const lit = this.vessel.parts.flatMap((p) =>
      p.modules.flatMap((m, i) => {
        const def = p.def.modules[i]!;
        return m.type === 'engine' && m.active && def.type === 'engine' && !def.fixedBurn ? [m] : [];
      }),
    );
    for (const m of lit.slice(0, lit.length === 1 ? 0 : Math.max(1, Math.round(share * lit.length)))) [m.active, m.ignitionsLeft] = [false, 0];
    this.caps = null;
  }

  /** A plan to a low orbit of the body it is at, in the plane `normal` or of the tilt `incl`, rad. */
  plan(normal: Vec3Tuple | null = null, incl: number | null = null): PlanAnswer {
    const s = this.state();
    const go = planner(LEGS, {
      ...LADDERS,
      orbit: (x, caps, w) => {
        const body = bodyOf(w, x.body)!;
        return !x.landed && apsidesOf(x, body).pe >= floorOf(body.def) ? 'done' : climbTo(x, caps, w, { height: Infinity, normal, incl });
      },
    });
    const goal: Goal = { kind: 'orbit', body: s.body, pe: 1e6, ap: 1e6, plane: 'any' };
    return go(s, this.capabilities(s), this.world, goal, s.tick);
  }

  /** Flies the first leg of a plan to its end, or for `seconds`. */
  async fly(plan: FlightPlan, seconds = 9000): Promise<Arrived> {
    const flight = LEGS.get(plan.legs[0]!.kind)!.fly(plan.legs[0]!);
    this.damage.length = 0;
    let strain = 0;
    let took = 0;
    await this.run(seconds, (s, t) => {
      took = t;
      const caps = this.capabilities(s);
      const { q, aoa } = this.vessel.aero;
      strain = Math.max(strain, (q * bendingAngle(aoa)) / caps.space!.qAlpha);
      const out: LegOutput = { channels: {}, setPoints: [], acts: [], time: null };
      const gives = (name: string): number => (name === 'fine' ? Number(this.vessel.fineControl) : NaN);
      const word = flight.step({ tick: s.tick, state: s, caps, drivers: [], value: gives, craft: () => null }, out);
      this.act(out, s);
      if (word === 'done' || this.damage.length > 0) return false;
      const { throttle = 0, pitch = 0, yaw = 0, roll = 0, slideX: x = 0, slideY: y = 0, slideZ: z = 0 } = out.channels;
      return { controls: { ...NEUTRAL_CONTROLS, throttle, pitch, yaw, roll, translate: { x, y, z } }, ...(out.time?.kind === 'jump' && { skipTo: out.time.tick }) };
    });
    const state = this.state();
    return { state, path: apsidesOf(state, bodyOf(this.world, state.body)!), dv: dvLeft(state), seconds: took, damage: [...this.damage], strain };
  }
}

/** What befalls a craft on its way up: from the share `at` of its climb on, for `lasts` s, nobody flies it, or somebody does it badly. */
export interface Trouble {
  what: (typeof TROUBLES)[number];
  at: number;
  lasts: number;
  /** Draws in [0, 1) for the rest of it. */
  dice: [number, number, number];
}
export const TROUBLES = ['cut', 'handsOff', 'thrown', 'tumbling', 'stageLost', 'engineOut'] as const;
const LASTS = { cut: [3, 150], handsOff: [5, 60], thrown: [1, 9], tumbling: [4, 20], stageLost: [1, 12], engineOut: [0.1, 0.2] } as const;

/** Troubles of all kinds, spread over the whole climb, the same for the same seed. */
export function troubles(seed: number, count = 12): Trouble[] {
  let a = (Math.imul(seed, 2654435761) ^ 0x9e3779b9) >>> 0;
  const draw = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return Array.from({ length: count }, (_, i) => {
    const what = TROUBLES[i % TROUBLES.length]!;
    const [least, most] = LASTS[what];
    return { what, at: 0.03 + 0.94 * draw(), lasts: least + (most - least) * draw(), dice: [draw(), draw(), draw()] };
  });
}

/** Up from its pad and through the trouble. False when it broke or came down meanwhile, or was in orbit before. */
export async function troubled(ship: Ship, { what, at, lasts, dice }: Trouble): Promise<boolean> {
  const { commands } = ship.session;
  const answer = ship.plan();
  if (!answer.ok) throw new Error(answer.reason);
  const from = at * answer.plan.legs[0]!.need.time;
  const { damage, seconds } = await ship.fly(answer.plan, from);
  if (damage.length > 0 || seconds < from - 1) return false;
  const [a, b, c] = dice.map((x) => 2 * x - 1) as [number, number, number];
  if (what === 'tumbling') commands.setSasEnabled(false);
  if (what === 'stageLost') commands.stage();
  if (what === 'engineOut') ship.killEngines(0.05 + 0.55 * dice[0]);
  const held = what === 'tumbling' ? lasts : what === 'thrown' ? lasts / 3 : 0;
  const throttle = what === 'cut' || (what === 'tumbling' && b > 0) ? 0 : 1;
  await ship.run(lasts, (_s, t) => ({ controls: { ...NEUTRAL_CONTROLS, throttle, ...(t < held && { pitch: Math.sign(a), yaw: b, roll: what === 'tumbling' ? c : 0 }) } }));
  return ship.damage.length === 0 && ship.session.peek().activeVesselId !== null;
}
