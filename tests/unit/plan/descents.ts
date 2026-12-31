import type { DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, FlightPlan, Goal, GoalRecord, LegOutput, PlanAnswer, PlanState, PlanWorld } from '@/core/contracts/plan';
import { fakePlanWorld } from '@/core/fakes/planWorld';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { Flyer, seen, stateOf } from '@/plan/flyer';
import { LEGS } from '@/plan/legs';
import { plan } from '@/plan/plan';
import { capabilitiesOf } from '@/plan/state';
import type { BodySystem } from '@/sim/bodies';
import { controlProfiles } from '@/sim/control/stations';
import { makeOrbit, propagate } from '@/sim/orbit';
import { assembleVessel, computeMassProps, fireNextStage, setRcsEnabled, setSasEnabled, stepVessel, toggleLegs, type Vessel } from '@/sim/vessel';
import { applyStageInstant } from '@/sim/vessel/staging';
import { controls, makeEnv, type FakeEnv } from '../sim-vessel/helpers';

const TICK = 4;
const DT = 1 / TICKS_PER_SECOND;

export interface Start {
  vehicle: string;
  /** Stages that are gone. */
  fired: number;
  /** kg in tanks, by part and resource; the others are full. */
  tanks?: Record<string, Record<string, number>>;
  body: string;
  r: Vec3;
  v: Vec3;
  /** s of the universe. */
  ut?: number;
  /** Its engines give so many times what the plan is told. */
  strength?: number;
  /** So often they can still be lit; without it as often as is wanted. */
  starts?: number;
  /** Height of the ground, m, along a direction in the axes of the body. */
  ground?: (dir: Vec3) => number;
  world?: Partial<PlanWorld>;
}

/** A ship near a body without air, flown to its goal by the plan alone: the ship and the ground are the simulation's, everything else is left away. */
export class Descent {
  readonly vessel: Vessel;
  readonly env: FakeEnv;
  readonly world: PlanWorld;
  readonly legs: string[] = [];
  readonly events: string[] = [];
  /** Why no plan was found, the last time. */
  refused: string | null = null;
  plan: FlightPlan | null = null;
  end: { kind: 'done' | 'failed' | 'held'; why: string } | null = null;
  /** While true nothing that is sent arrives. */
  cut = false;
  /** Engines that give nothing. */
  dead = false;
  /** Fastest it met the ground, m/s. */
  touch: { sink: number; drift: number } | null = null;
  /** What somebody at the stick holds. The attitude is theirs until Auto is pressed again: a stick that is let go of only stands still. */
  hand: Partial<Record<'pitch' | 'yaw' | 'roll', number>> | null = null;
  private lent = false;
  record!: GoalRecord;
  private flyer!: Flyer;
  private caps: { of: string; are: Capabilities } | null = null;
  private channels: Record<string, number> = {};

  constructor(
    private readonly defs: DefLibrary,
    private readonly system: BodySystem,
    private readonly start: Start,
    goal: Goal,
  ) {
    const { vehicle, fired, tanks = {}, body, ut = 0, ground = () => 0, strength = 1, starts } = start;
    this.vessel = assembleVessel(defs, vehicle, { stagesAlreadyFired: 0 });
    for (let k = 0; k < fired; k++) applyStageInstant(this.vessel, k);
    this.vessel.hold = null;
    this.vessel.surface = 'none';
    for (const p of this.vessel.parts) {
      for (const [name, kg] of Object.entries(tanks[p.instanceId] ?? {})) p.resources[p.def.resources!.findIndex((x) => x.resource === name)] = kg;
      if (strength !== 1) p.def = { ...p.def, modules: p.def.modules.map((m) => (m.type === 'engine' ? { ...m, thrustVac: m.thrustVac * strength } : m)) };
    }
    if (starts !== undefined) for (const m of this.vessel.parts.flatMap((p) => p.modules)) if (m.type === 'engine') m.ignitionsLeft = starts;
    computeMassProps(this.vessel);
    setSasEnabled(this.vessel, true);
    const info = system.body(body);
    this.env = makeEnv({ mu: info.mu, radius: info.radius, terrain: ground });
    Object.assign(this.env, { bodyId: body, spin: v3.clone(info.spin) });
    const near = (lat: number, lon: number): number => ground({ x: Math.cos(lat) * Math.cos(lon), y: Math.cos(lat) * Math.sin(lon), z: Math.sin(lat) });
    this.world = fakePlanWorld({ system, ground: (_b, lat, lon) => ({ height: near(lat, lon), slope: 0, rough: 0 }), ...start.world });
    this.asks(goal);
    this.put(start.r, start.v, ut);
  }

  /** Auto is pressed for this, whatever it did before. */
  asks(goal: Goal): this {
    const { craftId } = this.vessel.crafts[0]!;
    this.record = {
      format: 1, id: 'goal', owner: 'somebody', enter: null, craft: craftId, tasks: [{ craft: craftId, goal }], task: 0, after: [], at: 0,
      state: 'flying', heldBy: null, dueUpMs: null, reason: null, leg: null, coast: 'soon', learned: {}, failures: 0, endsUpMs: 0, version: 1,
    };
    this.flyer = new Flyer(LEGS, this.record);
    this.end = this.refused = this.touch = null;
    this.lent = false;
    this.legs.length = 0;
    return this;
  }

  private put(r: Vec3, v: Vec3, ut: number): void {
    const { vessel, env } = this;
    const com = quat.rotate(vessel.q, vessel.mp.com);
    vessel.r = v3.sub(r, com);
    vessel.v = v3.sub(v, quat.rotate(vessel.q, v3.cross(vessel.w, vessel.mp.com)));
    env.ut = ut;
    env.qFixedToInertial = this.system.orientation(env.bodyId, ut);
  }

  get tick(): number {
    return Math.round(this.env.ut * TICKS_PER_SECOND);
  }

  /** As the plan sees it: it knows nothing of engines that are off their number. */
  get state(): PlanState {
    const s = stateOf(this.vessel, this.env, this.tick);
    const { strength = 1 } = this.start;
    return { ...s, stages: s.stages.map((x) => ({ ...x, thrust: x.thrust / strength })) };
  }

  get capabilities(): Capabilities {
    const of = `${this.vessel.parts.length} ${this.vessel.crafts[0]!.nextStage}`;
    if (this.caps?.of !== of) this.caps = { of, are: capabilitiesOf(this.defs, this.vessel) };
    return this.caps.are;
  }

  /** m over the ground from the craft to a place. */
  from(dir: Vec3): number {
    const r = quat.rotateInv(this.env.qFixedToInertial, this.state.r);
    return v3.angle(r, dir) * this.env.radius;
  }

  /** rad between its nose and straight up. */
  get lean(): number {
    return v3.angle(quat.rotate(this.vessel.q, v3.unitY()), this.vessel.r);
  }

  /** Flies until it is over, `until` says so, or for `most` seconds. */
  fly(most = 3 * 86400, until: (d: Descent) => boolean = () => false): this {
    const last = this.env.ut + most;
    while (this.end === null && !this.vessel.destroyed && this.env.ut < last && !until(this)) this.step();
    return this;
  }

  private step(): void {
    const { vessel, env, flyer } = this;
    const state = this.state;
    const profile = controlProfiles(this.defs).get('rocket')!;
    const body = this.system.body(env.bodyId);
    this.lent ||= this.hand !== null;
    const drivers = profile.groups.map((g) => (g !== 'attitude' || !this.lent ? 'plan' : this.hand !== null ? 'hand' : 'assist'));
    const view = seen({ vessel, state, caps: this.capabilities, body, station: { drivers, level: 'hold', warned: 0, setPoints: [] }, profile, ahead: 0, others: (id) => this.world.craft(id, state.tick) });
    let jump: number | null = null;
    let out: LegOutput | null = null;
    const was = this.record.leg?.kind;
    if (!this.cut) {
      for (const wish of flyer.step(view)) {
        if (wish.kind === 'fly') out = wish.out;
        else if (wish.kind === 'time') jump = wish.ask.kind === 'jump' ? wish.ask.tick : null;
        else if (wish.kind === 'plan') flyer.take(this.ask(state));
        else if (wish.kind === 'ask') flyer.told('Nobody keeps books here.');
        else this.end = { kind: wish.kind, why: 'why' in wish ? wish.why : '' };
      }
    }
    const now = this.record.leg?.kind;
    if (now !== undefined && now !== was) this.legs.push(now);
    if (out !== null) this.channels = out.channels;
    for (const { action } of out?.acts ?? []) {
      if (action === 'rcs') setRcsEnabled(vessel, !vessel.rcsEnabled);
      if (action === 'gear') toggleLegs(vessel, env.ut);
      if (action === 'stage') fireNextStage(vessel, env);
    }
    if (jump !== null && jump > state.tick && vessel.surface === 'none') {
      const at = propagate(makeOrbit(env.bodyId, env.mu, state.r, state.v, env.ut), jump * DT);
      this.put(at.r, at.v, jump * DT);
      return;
    }
    const held: Record<string, number> | null = this.lent ? { pitch: 0, yaw: 0, roll: 0, ...this.hand } : null;
    const c = (name: string): number => held?.[name] ?? this.channels[name] ?? 0;
    const stick = controls({ throttle: this.dead ? 0 : c('throttle'), pitch: c('pitch'), yaw: c('yaw'), roll: c('roll'), translate: { x: c('slideX'), y: c('slideY'), z: c('slideZ') } });
    for (let i = 0; i < TICK; i++) {
      const before = vessel.surface;
      const rel = v3.sub(vessel.v, v3.cross(env.spin, vessel.r));
      const up = v3.normalize(vessel.r);
      for (const e of stepVessel(vessel, env, stick, DT).events ?? []) if (/destroy|broken|failed|crash/i.test(e.type)) this.events.push(e.type);
      env.ut += DT;
      env.qFixedToInertial = this.system.orientation(env.bodyId, env.ut);
      if (before === 'none' && vessel.surface !== 'none') this.touch ??= { sink: -v3.dot(rel, up), drift: v3.len(v3.reject(rel, up)) };
    }
  }

  private ask(state: PlanState): PlanAnswer {
    const answer = plan(state, this.capabilities, this.world, this.flyer.goal, state.tick);
    if (answer.ok) this.plan = answer.plan;
    else this.refused = answer.reason;
    return answer;
  }
}
