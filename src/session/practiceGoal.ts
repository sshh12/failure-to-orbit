/**
 * AUTO IN PRACTICE. Without a server the session's own ship is flown by the same planner and the same pilot, asked for in the same words
 * (`GoalMessage`) and shown by the same records (`GoalsMessage`): a page that shows the goals of a universe shows these.
 *
 * There is one pilot here and one ship they sit in, so there is one goal: a new one takes the place of the last once there is a way to
 * it. The clock is theirs too: a wait is spent at the highest warp there is, and whoever slows it down has their way until the next one.
 */
import type { CommandResult } from '@/core/contracts/controls';
import { MAX_PHYSICS_WARP_INDEX, WARP_LEVELS } from '@/core/contracts/defs';
import type { CraftId } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, Goal, GoalRecord, LegOutput, Plan, PlanAnswer, PlanState, PlanWorld, SeenCraft, TimeWish } from '@/core/contracts/plan';
import type { LocalSession } from '@/core/contracts/session';
import type { GoalMessage, GoalsMessage } from '@/core/contracts/wire';
import { stepsOf } from '@/core/controls/bind';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { hasGround } from '@/plan/body';
import { difference, Flyer, type FlyerView, type FlyerWish, linkedPort, seen, stateOf } from '@/plan/flyer';
import { LEGS } from '@/plan/legs';
import { type Offer, offersFor, type Target } from '@/plan/offers';
import { plan as planned } from '@/plan/plan';
import { type Crafts, settleEntered, settleTask } from '@/plan/refs';
import { capabilitiesOf, portsSeen } from '@/plan/state';
import { controlProfiles, type Profile } from '@/sim/control/stations';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { makeOrbit, propagate } from '@/sim/orbit';
import { structureOf, type Vessel } from '@/sim/vessel';
import type { StationRuntime } from '@/sim/vessel/types';
import { comOf } from '@/sim/view/snapshot';
import { PILOT_ACCOUNT } from './api';
import { LocalUniverseSession } from './local';

type Ask = GoalMessage['ask'];
/** Whoever has a thread to spare for it answers later: the plan is taken when it comes. */
export type Planner = (...ask: Parameters<Plan>) => PlanAnswer | Promise<PlanAnswer>;

const OK: CommandResult = { ok: true };
const no = (reason: string): CommandResult => ({ ok: false, reason });
const ONE_SHIP = 'Practice flies the ship you sit in.';
const NO_SEAT = 'You sit at no controls.';
const YOURS = 'You have the ship. Auto takes it back from here.';
const LOST = 'The ship is lost.';
type Refusal = Extract<PlanAnswer, { ok: false }>;
const noWay = (reason: string): Refusal => ({ ok: false, reason, missing: [], instead: null });
const BROKEN = noWay('The way there could not be worked out.');

/** Craft further away than this, m, are in nobody's way. */
const NEAR = 1000;
/** A goal is given up after this many times what its plan takes, and s on top. */
const PATIENCE = 3;
const SPARE = 3600;
/** Two waits for ticks this near to each other, s, are one. */
const SAME_WAIT = 30;
/** m to each side at which the lie of the ground is felt. */
const FEET = 20;

interface Seat {
  vessel: Vessel;
  craft: CraftId;
  station: StationRuntime;
  profile: Profile;
}

/** The goal that is under way or was last. */
interface Run {
  record: GoalRecord;
  /** Null: nothing flies it. */
  flyer: Flyer | null;
  /** Counts what was asked of it: an answer to an older wish comes too late. */
  turn: number;
  /** What was still to come when it was let go of. */
  left: { time: number; dv: number } | null;
  /** The last wait that was asked for, the warp it got, and whether the player has chosen another since. */
  wait: { tick: number; index: number; slowed: boolean } | null;
}

export class PracticeGoals {
  private run: Run | null = null;
  /** Asked for while another is under way: that one flies on until this one has its plan. */
  private next: Run | null = null;
  private news: GoalsMessage['plan'] = null;
  private caps: { of: string; are: Capabilities } | null = null;
  private count = 0;
  private seq = 0;
  private readonly world: PlanWorld;

  constructor(
    private readonly session: LocalUniverseSession,
    private readonly planner: Planner = planned,
  ) {
    this.world = worldOf(session);
  }

  get goals(): readonly GoalRecord[] {
    return this.run === null ? [] : [this.run.record];
  }

  /** The newest plan: of the goal that flies, or the answer to a preview, or why a goal did not take the place of the one under way. */
  get plan(): GoalsMessage['plan'] {
    return this.news;
  }

  ask(ask: Ask, cmdId: number | null = null): CommandResult {
    const at = this.seat();
    if (at === null) return no(NO_SEAT);
    if (ask.kind === 'set' || ask.kind === 'preview') {
      if (ask.enter !== null || (ask.kind === 'set' && ask.after.length > 0)) return no(ONE_SHIP);
      const { tasks, waits } = settleEntered(ask.tasks, this.crafts(at.craft));
      if (waits !== null) return no(waits);
      if (tasks.length === 0 || tasks.some((t) => t.craft !== at.craft)) return no(ONE_SHIP);
      if (ask.kind === 'preview') {
        this.make(tasks[0]!.goal, null, (answer) => void (this.news = { goal: null, cmdId, answer }));
        return OK;
      }
      const now = this.session.time.upMs();
      const record: GoalRecord = {
        format: 1, id: ask.id ?? `practice-${++this.count}`, owner: PILOT_ACCOUNT, enter: null, craft: at.craft, tasks, task: 0, after: [], at: now,
        state: 'waiting', heldBy: null, dueUpMs: null, reason: null, leg: null, coast: ask.coast, learned: {}, failures: 0, endsUpMs: now + SPARE * 1000, version: 1,
      };
      const run: Run = { record, flyer: null, turn: 0, left: null, wait: null };
      if (this.run !== null && (this.run.flyer !== null || this.run.record.state === 'held')) this.next = run;
      else [this.run, this.next] = [run, null];
      this.begin(run, cmdId);
      return OK;
    }
    const { run } = this;
    if (ask.kind === 'cancel' && this.next?.record.id === ask.id) {
      this.next = null;
      return OK;
    }
    if (run === null || run.record.id !== ask.id) return no('There is no such goal.');
    if (ask.kind === 'cancel') {
      this.letGo(run);
      this.run = null;
      return OK;
    }
    if (run.record.state === 'done' || run.record.state === 'failed') return no('That goal is over.');
    if (ask.kind === 'hold') this.hold(run, 'owner', YOURS);
    else if (run.record.craft !== at.craft) return no(ONE_SHIP);
    else this.begin(run, cmdId);
    return OK;
  }

  /** What the ship can do with a thing the player points at; nothing without a seat at its controls. */
  offers(target: Target): Offer[] {
    const at = this.seat();
    if (at === null) return [];
    const { craft, vessel } = at;
    const state = this.state(vessel);
    const { body, landed, dockedTo } = state;
    const heldBy = dockedTo === null ? null : linkedPort(vessel, craft, { craft: dockedTo, part: '' });
    return offersFor(target, { craft, body, landed, dockedTo, heldBy, carries: null }, this.capabilities(vessel, state), this.session.defs.bodies);
  }

  /** What a pilot who had every lever of the ship would see now: for whoever shows the player what to do with them. */
  look(): FlyerView | null {
    const at = this.seat();
    if (at === null) return null;
    const state = this.state(at.vessel);
    return this.view(at, state, { ...at.station, drivers: at.station.drivers.map(() => 'plan' as const), warned: 0 });
  }

  /** Called at every control tick, before the steps it is for (`FlightSession.advance`). */
  tick(): void {
    const { run, session } = this;
    if (run === null || run.flyer === null) return;
    const { flyer, record } = run;
    const at = this.seat();
    if (at === null || at.craft !== record.craft) {
      const alive = session.roster.some((v) => v.crafts.some((c) => c.craftId === record.craft) && session.view.entry(v) !== null);
      if (alive) this.hold(run, 'hand', 'You left the ship.');
      else this.end(run, 'failed', LOST);
      return;
    }
    if (at.station.goal !== record.id) {
      this.hold(run, 'hand', YOURS);
      return;
    }
    if (session.time.upMs() > record.endsUpMs) flyer.giveUp('It took far longer than planned.');
    this.watchWarp(run);
    const state = this.state(at.vessel);
    const { leg } = record;
    for (const wish of flyer.step(this.view(at, state, at.station))) this.grant(run, flyer, wish, state);
    if (run.flyer !== flyer) return;
    if (at.station.confirm !== flyer.confirm) this.engage(record.id, at, flyer.confirm, at.station.drivers.map((d) => d === 'plan'));
    if (record.leg !== leg) {
      if (record.leg?.kind !== leg?.kind) record.reason = flyer.stopping;
      record.version++;
    }
  }

  private grant(run: Run, flyer: Flyer, wish: FlyerWish, state: PlanState): void {
    const { record } = run;
    switch (wish.kind) {
      case 'fly':
        this.fly(run, wish.out);
        return;
      case 'ask':
        flyer.told('Practice has no stations of a plan.');
        return;
      case 'plan':
        this.make(flyer.goal, run, (answer) => {
          if (run.flyer !== flyer) return;
          if (answer.ok) this.news = { goal: record.id, cmdId: null, answer };
          flyer.take(answer);
        });
        return;
      case 'time':
        this.wait(run, wish.ask);
        return;
      case 'held':
        run.left = flyer.left(state);
        this.hold(run, 'hand', wish.why);
        return;
      case 'failed':
        this.end(run, 'failed', wish.why);
        return;
      case 'done':
        if (record.task + 1 === record.tasks.length) this.end(run, 'done', null);
        else {
          run.flyer = null;
          run.left = null;
          record.task++;
          this.begin(run, null);
        }
    }
  }

  // ------------------------------------------------------------------------------------------------ the goal

  /** Auto is pressed, or the next task is due: a plan from here, and only with one is the ship taken. Until then whoever flies it flies on. */
  private begin(run: Run, cmdId: number | null): void {
    const { record } = run;
    const refused = (answer: Refusal): void => {
      const { reason } = answer;
      this.news = { goal: run === this.next ? null : record.id, cmdId, answer };
      if (run === this.next) {
        this.next = null;
        return;
      }
      // (Whoever has the ship keeps it, and the goal waits for a better place to begin from.)
      if (record.state === 'held') record.reason = reason;
      else if (record.state === 'waiting' || run.flyer === null) this.end(run, 'failed', reason);
      record.version++;
    };
    const { tasks, waits } = settleTask(record.tasks, record.task, this.crafts(record.craft!));
    if (waits !== null) return refused(noWay(waits));
    record.tasks = tasks;
    const turn = ++run.turn;
    this.make(tasks[record.task]!.goal, run, (answer) => {
      if ((this.run !== run && this.next !== run) || run.turn !== turn) return;
      if (!answer.ok) return refused(answer);
      const at = this.seat();
      if (at === null || at.craft !== record.craft) return refused(noWay(NO_SEAT));
      this.news = { goal: record.id, cmdId, answer };
      // (The ball follows a target only for who flies by it: its holds would be the plan's then.)
      if (this.session.plan.navballMode === 'target') this.session.commands.setNavballMode('orbit');
      this.engage(record.id, at, false, at.profile.groups.map(() => true));
      if (this.next === run) {
        // (From plan to plan the ship passes through no hands: theirs would have the levers for a moment, and take them.)
        if (this.run !== null) this.letGo(this.run);
        [this.run, this.next] = [run, null];
      }
      if (record.heldBy === null || run.left === null) record.reason = null;
      else record.reason = difference(run.left, answer.plan);
      run.left = null;
      run.wait = null;
      record.state = 'flying';
      record.heldBy = null;
      record.endsUpMs = Math.max(record.endsUpMs, this.session.time.upMs() + (PATIENCE * answer.plan.total.time + SPARE) * 1000);
      record.version++;
      run.flyer = new Flyer(LEGS, record);
      run.flyer.take(answer);
    });
  }

  private hold(run: Run, by: 'hand' | 'owner', reason: string): void {
    const { record } = run;
    if (by === 'owner' && run.flyer !== null) {
      const at = this.seat();
      if (at !== null) run.left = run.flyer.left(this.state(at.vessel));
    }
    // (Of a stay only what is left of it is still to come.)
    const { flyer } = run;
    if (flyer !== null && flyer.stopping === null) record.tasks = record.tasks.map((task, i) => (i === record.task ? { ...task, goal: flyer.goal } : task));
    this.letGo(run);
    record.state = 'held';
    record.heldBy = by;
    record.leg = null;
    record.reason = reason;
    record.version++;
  }

  private end(run: Run, state: 'done' | 'failed', reason: string | null): void {
    this.letGo(run);
    Object.assign(run.record, { state, reason, heldBy: null, leg: null });
    run.record.version++;
  }

  /** The levers stay where the plan had them, and everything answers to the hands again: also in a ship the player has left. */
  private letGo(run: Run): void {
    run.flyer = null;
    run.turn++;
    const { id } = run.record;
    for (const h of this.session.universeHost.islands.values()) {
      for (const { vessel } of h.island.members) {
        const station = stationOf(vessel, id);
        const island = station && this.session.universeHost.journaled(h.id);
        if (island) island.applyInput({ kind: 'engage', key: station.key, item: station.station, goal: null, groups: 0, confirm: false, tick: island.tick, accountId: id, seq: ++this.seq });
      }
    }
    if (run.wait !== null && !run.wait.slowed) this.session.commands.setWarpLevel(0);
    run.wait = null;
    this.session.touch();
  }

  // ------------------------------------------------------------------------------------------------ the ship

  /** Where the player sits, if one can fly from there. */
  private seat(): Seat | null {
    const { session } = this;
    const vessel = session.active;
    if (vessel === null || !session.seated || !session.hasIsland || !session.view.present) return null;
    const seat = session.island.seatOf(PILOT_ACCOUNT);
    const profile = seat?.profile ? controlProfiles(session.defs).get(seat.profile.id) : undefined;
    if (!seat?.station || profile === undefined || seat.vesselId !== vessel.id) return null;
    return { vessel, craft: vessel.crafts[vessel.helm.craft]!.craftId, station: seat.station, profile };
  }

  private state(vessel: Vessel): PlanState {
    const { island } = this.session;
    return stateOf(vessel, island.environmentOf(vessel.id)!, island.tick);
  }

  private view({ vessel, profile }: Seat, state: PlanState, station: Parameters<typeof seen>[0]['station']): FlyerView {
    return seen({ vessel, state, caps: this.capabilities(vessel, state), body: this.session.system.body(state.body), station, profile, ahead: 0, others: (id) => this.world.craft(id, state.tick) });
  }

  private capabilities(vessel: Vessel, s: PlanState): Capabilities {
    const of = `${vessel.id} ${vessel.parts.length} ${s.stages.length} ${s.dockedTo}`;
    if (this.caps?.of !== of) this.caps = { of, are: capabilitiesOf(this.session.defs, vessel) };
    return this.caps.are;
  }

  private crafts(mine: CraftId): Crafts {
    return { mine, of: () => null, load: () => null, carrier: () => null };
  }

  private make(goal: Goal, run: Run | null, then: (answer: PlanAnswer) => void): void {
    const at = this.seat();
    if (at === null) return then(noWay(NO_SEAT));
    const state = this.state(at.vessel);
    // (What it weighs has changed since the last look: how fast it turns goes by that.)
    this.caps = null;
    // (A planner that breaks says no: the flight goes on without it.)
    let answer: PlanAnswer | Promise<PlanAnswer> = BROKEN;
    try {
      answer = this.planner(state, this.capabilities(at.vessel, state), this.world, goal, state.tick);
    } catch {
      if (run !== null) run.record.failures++;
    }
    if (!(answer instanceof Promise)) return then(answer);
    void answer
      .catch(() => {
        if (run !== null) run.record.failures++;
        return BROKEN;
      })
      .then(then);
  }

  private engage(goal: string, { station, profile }: { station: StationRuntime; profile: Profile }, confirm: boolean, taken: readonly boolean[]): void {
    const groups = profile.groups.reduce((bits, _, g) => (taken[g] ? bits + 2 ** g : bits), 0);
    this.session.inputs.applyInput({ kind: 'engage', key: station.key, item: station.station, goal, groups, confirm, tick: this.session.tick, accountId: goal, seq: ++this.seq });
    this.session.touch();
  }

  private fly(run: Run, { channels, setPoints, acts }: LegOutput): void {
    const { session } = this;
    const at = this.seat();
    if (at === null) return;
    const { station, profile, vessel } = at;
    const principal = { station: 0, tick: session.tick, accountId: run.record.id };
    const values = profile.def.channels.map((c, i) => {
      const x = channels[c.id];
      return x === undefined || c.by !== undefined || c.range === 'dir' || station.drivers[profile.groupOf[i]!] !== 'plan' ? station.controls.values[i]! : stepsOf(c, x);
    });
    if (values.some((x, i) => x !== station.controls.values[i])) {
      if (profile.def.channels.some((c, i) => channels[c.id] !== undefined && values[i] !== 0)) this.atOnce(run);
      session.inputs.applyInput({ ...principal, kind: 'controls', controls: { profile: profile.number, values }, seq: ++this.seq });
      session.touch();
    }
    // (What the assist is to keep has a button of its own. The hard stop of a rocket engine has none: its leg closes the lever.)
    const kept = setPoints.flatMap((p) => {
      const button = p.kind === 'value' ? profile.def.actions.find((a) => a.does === 'setPoint' && a.params?.['set'] === p.id) : undefined;
      return button === undefined || p.kind !== 'value' ? [] : [{ action: button.id, arg: { kind: 'number' as const, value: p.value } }];
    });
    for (const act of [...kept, ...acts]) {
      const action = profile.def.actions.findIndex((a) => a.id === act.action);
      if (action < 0) continue;
      const parts = profile.def.actions[action]!.authority === 'craft';
      let { arg } = act;
      if (act.action === 'undock' && arg.kind === 'part') {
        const key = linkedPort(vessel, at.craft, arg.key);
        if (key === null) continue;
        arg = { kind: 'part', key };
      }
      if (parts) this.atOnce(run);
      const receipt = session.inputs.applyInput({ ...principal, kind: 'act', action, arg, seq: ++this.seq });
      if (receipt.report) session.absorb(receipt.report, session.ut);
      if (parts) session.plan.stageInfoDirty = session.plan.patchesDirty = true;
      session.relimit();
      session.touch();
    }
  }

  // ------------------------------------------------------------------------------------------------ the clock

  /** What moves the ship is not done at warp on rails. */
  private atOnce(run: Run): void {
    this.session.liveInput();
    if (run.wait !== null) run.wait.index = this.session.warpIndex;
  }

  private wait(run: Run, ask: TimeWish): void {
    const { session } = this;
    if (ask.kind === 'rate') session.commands.setWarpLevel(Math.max(0, WARP_LEVELS.findLastIndex((x) => x <= ask.rate)));
    // (The clock is everybody's already, and nobody parks a ship they sit in.)
    if (ask.kind !== 'jump') return;
    const same = run.wait !== null && Math.abs(ask.tick - run.wait.tick) < SAME_WAIT * TICKS_PER_SECOND;
    if (same && run.wait!.slowed) return;
    if (session.commands.warpTo?.(ask.tick).ok) run.wait = { tick: ask.tick, index: session.warpIndex, slowed: false };
  }

  /** A level lower than the one that was asked for, that nothing but the player can have set. */
  private watchWarp({ wait }: Run): void {
    if (wait === null) return;
    const { warpIndex, ladder, tick } = this.session;
    if (warpIndex < wait.index && ladder.max >= wait.index && tick < wait.tick && wait.index > MAX_PHYSICS_WARP_INDEX) wait.slowed = true;
    if (!wait.slowed) wait.index = warpIndex;
  }
}

/** The goals of a practice flight, for a page that knows its session by what it does; null for a session that is no practice. */
export const practiceGoals = (session: LocalSession, planner?: Planner): PracticeGoals | null => (session instanceof LocalUniverseSession ? new PracticeGoals(session, planner) : null);

function stationOf(vessel: Vessel, goal: string): StationRuntime | null {
  for (const part of vessel.parts) for (const s of part.stations ?? []) if (s.goal === goal) return s;
  return null;
}

// ------------------------------------------------------------------------------------------------ what a plan may ask of this universe

function worldOf(session: LocalUniverseSession): PlanWorld {
  const { system, terrain } = session;

  const craft = (id: CraftId, tick: number): SeenCraft | null => {
    const vessel = session.roster.find((v) => v.crafts.some((c) => c.craftId === id));
    const seenAs = vessel ? session.view.entry(vessel) : null;
    if (vessel === undefined || seenAs === null) return null;
    const { bodyId } = seenAs;
    const { r, v } = comOf(seenAs);
    const [now, then] = [session.ut, tick / TICKS_PER_SECOND];
    const body = system.body(bodyId);
    const rests = vessel.hold !== null || vessel.surface !== 'none';
    const turn = quat.fromRotVec(v3.scale(body.spin, then - now));
    const at = then === now ? { r, v } : rests ? { r: quat.rotate(turn, r), v: quat.rotate(turn, v) } : propagate(makeOrbit(bodyId, body.mu, r, v, now), then);
    const ports = portsSeen(vessel, vessel.crafts.findIndex((c) => c.craftId === id));
    return { ...at, q: rests ? quat.normalize(quat.mul(turn, vessel.q)) : { ...vessel.q }, w: { ...vessel.w }, body: bodyId, radius: structureOf(vessel).boundingRadius, ports };
  };

  const heightAt = (body: string, dir: Vec3): number => terrain.stableHeightAt(body, dir, 0);

  return {
    get liveTick() {
      return session.tick;
    },
    system,
    ground: (body, lat, lon) => {
      const def = session.defs.bodies[body];
      if (!def || !hasGround(def) || !terrain.bodyLoaded(body)) return null;
      const angle = FEET / def.radius;
      const height = heightAt(body, dirFromLatLon(lat, lon));
      const [n, s, e, w] = ([[angle, 0], [-angle, 0], [0, angle], [0, -angle]] as const).map(([a, b]) => heightAt(body, dirFromLatLon(lat + a, lon + b / Math.max(0.01, Math.cos(lat))))) as [number, number, number, number];
      return { height, slope: Math.atan(Math.hypot(n - s, e - w) / (2 * FEET)), rough: Math.max(Math.abs((n + s) / 2 - height), Math.abs((e + w) / 2 - height)) };
    },
    resolve: (at, tick) => {
      // (Only what flies has a place here: practice has no towns, and where a site lies its scenario says, not the universe.)
      const id = at.kind === 'craft' ? at.craft : at.kind === 'port' ? at.key.craft : null;
      const there = typeof id === 'string' ? craft(id, tick) : null;
      if (there === null) return null;
      return { frame: { kind: 'orbit', body: there.body }, p: there.r, v: there.v, up: v3.normalize(there.r), heading: null, strip: null, moving: true };
    },
    near: (s) => {
      let [nearest, id]: [number, CraftId | null] = [NEAR, null];
      for (const vessel of session.roster) {
        const joined = vessel.crafts.some((c) => c.craftId === s.craft);
        const stays = (id: CraftId): boolean => id === s.craft || (s.apart !== undefined && (s.dockedTo === null || s.dockedTo === id));
        const other = (joined ? vessel.crafts.find((c) => !stays(c.craftId)) : vessel.crafts[vessel.helm.craft])?.craftId;
        if (other === undefined) continue;
        const there = craft(other, s.tick);
        const away = there?.body === s.body ? v3.dist(there.r, s.r) : Infinity;
        if (away < nearest) [nearest, id] = [away, other];
      }
      return id;
    },
    craft,
    empty: (body, lat, lon, distance) => {
      const there = dirFromLatLon(lat, lon);
      return session.roster.every((vessel) => {
        const at = vessel.surface === 'none' && vessel.hold === null ? null : session.view.entry(vessel);
        return at?.bodyId !== body || v3.angle(quat.rotateInv(system.orientation(body, session.ut), comOf(at).r), there) * system.body(body).radius > distance;
      });
    },
    free: () => true,
    record: () => ({ flown: 0, succeeded: 0, dvBias: 0, dvSigma: 0 }),
    route: () => ({ why: 'Practice knows no roads.' }),
  };
}

