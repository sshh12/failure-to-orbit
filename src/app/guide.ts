/**
 * GUIDE ME. The plan is flown by the player's hands: the pilot that would fly it (`Flyer`) looks on as a ghost, every control tick, and what
 * it would do becomes one instruction at a time, a bracket on the ball and a mark at the throttle. Nothing is sent. It goes by what the
 * craft does and never by what was asked for, so a slow hand, a late press or a way of the player's own leads on as well.
 */
import type { ActionArg } from '@/core/contracts/control';
import type { ButtonAction, SasMode } from '@/core/contracts/controls';
import type { PartKey } from '@/core/contracts/ids';
import type { DockingPortState } from '@/core/contracts/modules';
import type { FlightPlan, Goal, GoalRecord, PlanAnswer } from '@/core/contracts/plan';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { PushAxis, UiAction } from '@/input';
import type { GuideAct, StickKey } from '@/pilot/launchGuide';
import { Flyer, type FlyerView, NO_RETURN } from '@/plan/flyer';
import { LEGS } from '@/plan/legs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { HOLD_MODES } from '@/sim/control/machine';
import { utOfTick } from '@/sim/clock';
import { formatDuration, type GuideCardView } from '@/ui';

type Key = GuideCardView['key'];

export interface GuideOptions {
  goal: Goal;
  /** What the pilot of the ship sees now; null: nobody sits at its controls. */
  look(): FlyerView | null;
  /** Asks for a plan from here to there, and gives it to `take` when it comes. */
  plan(goal: Goal, take: (answer: PlanAnswer) => void): void;
  /** The player's own keys. */
  keyOf(act: GuideAct): Key;
  buttonOf(action: ButtonAction | UiAction): Key;
  pushOf(axis: PushAxis, way: 1 | -1): Key;
}

/** The nose is asked for when it is this far off, and further while the engines push already, rad: they are lit well within the first. */
const OFF = 3 * DEG;
const OFF_BURNING = 5 * DEG;
const DONE = 1.2 * DEG;
/** A new turn waits until the last one has come to rest, rad/s; but not where the nose is this far off and goes no nearer. */
const REST = 1 * DEG;
const FAR = 20 * DEG;
/** A stick key is let go so many seconds of turning early: a hand is late. After one that was held down the ship also turns on until the SAS has stopped it. */
const LATE = 1.2;
/** The least a stick is taken to do, rad/s^2. */
const FAINT = 1e-3;
/**
 * A ship that gains less than this from a stick held over, rad/s^2, wants the key held down: taps do not move it. A turn wider than `WIDE`,
 * rad, has room for a ship that gains as much more. It is known after so long with the stick over, s.
 */
const SLUGGISH = 1 * DEG;
const WIDE = 10 * DEG;
const KNOWN = 0.5;
/** A stick that is a key held over, with fine control and without. */
const FINE_STICK = 0.25;
const FULL_STICK = 0.9;
/** The lever may stand this far beside where it belongs, or this share of it. */
const LEVER = 0.06;
const LEVER_SHARE = 0.2;
const SHUT = 0.005;
const FULL = 0.98;
/** A push of the thrusters that is worth a word. */
const PUSH = 0.12;
/** A stage that was just fired, or whose lever was just opened, is not asked for again before it shows what it does, s. */
const FIRES = 4;
/** Engines are to be shut so long before a burn is over, s: a hand takes that long. What lasts less at their least is not for a hand. */
const CUT_LEAD = 2;
/** A short burn is flown with a lever so low that it lasts so long, s. */
const BY_HAND = 5;
/** So many burns in a row that were not for a hand are left to the thrusters; then only Auto comes nearer. */
const LEFT = 2;
/** A wait shorter than this, s, is waited for. */
const WAIT = 60;
/** Where there is no way back a ship is behind when for so long, s, its nose is `FAR` off, or its engines give less than this of the full thrust it needs: then Auto has to catch it. */
const HALF = 0.5;
const BEHIND = 3;

const NOSE: Vec3 = { x: 0, y: 1, z: 0 };
const SLIDES: readonly { channel: string; axis: PushAxis; words: readonly [more: string, less: string] }[] = [
  { channel: 'slideX', axis: 'translateX', words: ['right', 'left'] },
  { channel: 'slideY', axis: 'translateY', words: ['forward', 'back'] },
  { channel: 'slideZ', axis: 'translateZ', words: ['up', 'down'] },
];
const TURNS: Record<StickKey, string> = { pitchUp: 'up', pitchDown: 'down', yawRight: 'right', yawLeft: 'left' };
const HOLDS: Partial<Record<SasMode, string>> = { prograde: 'the way you fly', retrograde: 'back along the way you came' };

const joinedTo = ({ dockedTo, loads }: FlyerView['state']): string => [dockedTo, ...loads].join();

/** What the ship is to be told once; each stands until the ship is so. */
interface Wants {
  /** Number of the stage that is fired now. */
  stage: number | null;
  /** All it was joined to when it was to let go. */
  undock: string | null;
  /** Its legs down. */
  legs: boolean;
  /** Its docking port open. */
  port: PartKey | null;
  steady: boolean;
  hold: SasMode | null;
  /** On, or off again; null: as they are. */
  thrusters: boolean | null;
}

export class Guide {
  /** The plan that is flown, and the leg of it. */
  plan: FlightPlan | null = null;
  /** `fine`: what is left is finer than a hand can do it. */
  over: { kind: 'done' } | { kind: 'fine' } | { kind: 'failed'; why: string } | null = null;
  /** Tick to which there is nothing to do. */
  skip: number | null = null;
  card: GuideCardView | null = null;
  /** The docking port it says to open now. */
  port: PartKey | null = null;
  /** Where the nose belongs, in the axes of the ship, and the lever, 0..1; null: they may stand as they do. */
  nose: Vec3 | null = null;
  lever: number | null = null;
  /** What is left of the goal, also once the way to it is lost: Auto goes on from here. */
  goal: Goal;

  private readonly record: GoalRecord;
  private readonly flyer: Flyer;
  private channels: Readonly<Record<string, number>> = {};
  private wants: Wants = { stage: null, undock: null, legs: false, port: null, steady: false, hold: null, thrusters: null };
  private firedAt = -Infinity;
  /** Where a hand is to have the lever. */
  private wanted = 0;
  /** The lever of the ship as it was drawn last, the tick it was opened at, and the one the ghost looked at last. */
  private have = 0;
  private openedAt = -Infinity;
  private seenAt = 0;
  /** kg at which the burn under way is over, what is left of it at full thrust, s, and the least of that thrust the engines give. */
  private cutAt: number | null = null;
  private burn: { left: number; least: number } | null = null;
  /** The lever a short burn is begun with; 1: it is not short. */
  private low = 1;
  /** The engines were lit for it, and in how many burns in a row they were not, for those were not for a hand. */
  private lit = false;
  private smalls = 0;
  /** The key that turns the nose now, whether it was to be held down, and how far there is to go, rad. */
  private turn: { key: StickKey; hold: boolean; off: number } | null = null;
  /** How long the stick was held over lately, s, and the rate of turn this gained, rad/s. */
  private stick = { time: 0, gained: 0 };
  private was = { ut: Infinity, spin: 0 };
  /** The engines have been lit in the leg under way, and since when the ship is far from what it should do there, s. */
  private burns = false;
  private behindSince: number | null = null;
  private aims: Flyer['aims'] = null;

  constructor(private readonly o: GuideOptions) {
    this.goal = o.goal;
    this.record = {
      format: 1, id: 'guide', owner: '', enter: null, craft: null, tasks: [{ craft: 'mine', goal: o.goal }], task: 0, after: [], at: 0,
      state: 'flying', heldBy: null, dueUpMs: null, reason: null, leg: null, coast: 'soon', learned: {}, failures: 0, endsUpMs: Infinity, version: 1,
    };
    this.flyer = new Flyer(LEGS, this.record);
  }

  get leg(): GoalRecord['leg'] {
    return this.record.leg;
  }

  /** Before each control tick. */
  tick(): void {
    const seen = this.over === null ? this.o.look() : null;
    if (seen === null) return;
    const { wants } = this;
    const { state: s, tick } = seen;
    const stage = seen.value('stage');
    if (wants.stage !== null) {
      // (The ghost waits for the hand: it would take a press that did not come for engines that are dead.)
      if (stage === wants.stage) return;
      wants.stage = null;
      // (What is left of the ship turns another way.)
      this.stick = { time: 0, gained: 0 };
      this.turn = null;
      this.firedAt = tick;
    }
    this.seenAt = tick;
    const engine = s.stages[0];
    this.burn = this.cutAt === null || !engine || !(engine.thrust > 0) ? null : { left: (Math.max(0, s.kg - this.cutAt) * engine.exhaust) / engine.thrust, least: Math.max(0.01, engine.minThrottle) };
    this.wanted = this.byHand();
    const { leg } = this.record;
    // (Engines whose lever is still shut are not dead ones. But a ship that comes down does not wait for a hand, nor does what it needs.)
    if (this.wanted > SHUT && this.have <= SHUT && !(leg !== null && NO_RETURN.has(leg.kind))) return;
    if (wants.undock !== null) {
      if (joinedTo(s) === wants.undock) return;
      wants.undock = null;
    }
    if (this.skip !== null && tick >= this.skip) this.skip = null;
    for (const wish of this.flyer.step(ghostly(seen, leg?.kind === 'ascend'))) {
      switch (wish.kind) {
        case 'fly':
          this.channels = wish.out.channels;
          for (const p of wish.out.setPoints) if (p.kind === 'value' && p.id === 'cutAtKg' && Number.isFinite(p.value)) this.cutAt = p.value;
          for (const { action, arg } of wish.out.acts) this.ask(action, arg, seen);
          break;
        case 'plan':
          this.burnt();
          if (this.smalls >= LEFT) {
            this.over = { kind: 'fine' };
            return;
          }
          this.o.plan(this.flyer.goal, (answer) => {
            if (answer.ok) this.plan = answer.plan;
            this.flyer.take(answer);
          });
          break;
        case 'time':
          if (wish.ask.kind === 'jump' && wish.ask.tick - tick > WAIT * TICKS_PER_SECOND) this.skip = wish.ask.tick;
          break;
        case 'done':
        case 'failed':
          this.over = wish;
          break;
        case 'held':
          this.over = { kind: 'failed', why: wish.why };
      }
    }
    if (this.record.leg?.kind !== leg?.kind) {
      this.skip = null;
      this.burnt();
      wants.thrusters = wants.port = null;
      wants.legs = this.burns = false;
    }
    this.wanted = this.byHand();
    this.aims = this.flyer.aims;
    // (A pilot that gives up only wants the ship at rest.)
    if (this.flyer.stopping === null) this.goal = this.flyer.goal;
  }

  private burnt(): void {
    if (this.cutAt !== null) this.smalls = this.lit ? 0 : this.smalls + 1;
    this.cutAt = null;
    this.lit = false;
  }

  /** Where a hand is to have the lever: low for a short burn, shut a moment early, and not opened for what is over before it is shut again. */
  private byHand(): number {
    const lever = this.channels['throttle'] ?? 0;
    const { burn, have } = this;
    if (burn === null || lever === 0) return lever;
    const { left, least } = burn;
    this.lit ||= have > SHUT;
    if (have > SHUT) return left / (least + (1 - least) * have) < CUT_LEAD ? 0 : this.low < 1 ? have : 1;
    if (left / least < CUT_LEAD) return 0;
    return (this.low = Math.max(LEVER, Math.min(1, (left / BY_HAND - least) / Math.max(0.01, 1 - least))));
  }

  private ask(action: string, arg: ActionArg, { state, tick, value: of }: FlyerView): void {
    const { wants } = this;
    const value = arg.kind === 'number' ? arg.value : 0;
    // (An engine that nobody has lit yet, or not at all because the burn is not for a hand, is not a dead one. On its pad a ship is let go by the press.)
    if (action === 'stage' && this.channels['throttle']! > 0 && this.have <= SHUT && this.record.leg?.kind !== 'ascend') return;
    if (action === 'stage' && tick - Math.max(this.firedAt, this.openedAt) > FIRES * TICKS_PER_SECOND) wants.stage = of('stage');
    else if (action === 'undock') wants.undock = joinedTo(state);
    else if (action === 'gear') wants.legs = true;
    else if (action === 'armPort' && arg.kind === 'partNumber') wants.port = arg.key;
    else if (action === 'assist') wants.steady = value > 0;
    else if (action === 'holdMode') wants.hold = HOLD_MODES[value] ?? null;
    else if (action === 'rcs') wants.thrusters = state.configuration['rcs'] === false;
  }

  /** What the page shows of it, by the snapshot that is drawn. */
  look(s: SimSnapshot): void {
    const ship = s.vessels.find((v) => v.id === s.activeVesselId);
    this.lever = this.over === null && this.channels['throttle'] !== undefined ? this.wanted : null;
    this.nose = null;
    if (this.over === null && ship && this.aims) {
      const { axis, dir } = this.aims;
      const at = quat.rotate(ship.q, v3.fromTuple(axis));
      const nose = quat.rotate(quat.fromTo(at, v3.fromTuple(dir)), quat.rotate(ship.q, NOSE));
      this.nose = quat.rotateInv(ship.q, nose);
    }
    // (Done once, it is the player's to do otherwise.)
    const { wants } = this;
    const { sasEnabled, sasMode, sasModesAvailable, rcsEnabled, legsDeployed } = s.readouts;
    if (sasEnabled) wants.steady = false;
    if (sasMode === wants.hold || !sasModesAvailable.some((m) => m === wants.hold)) wants.hold = null;
    if (rcsEnabled === wants.thrusters) wants.thrusters = null;
    if (legsDeployed !== false) wants.legs = false;
    if (wants.port !== null && !(ship && isShut(ship, wants.port))) wants.port = null;
    const { throttle } = s.appliedControls;
    if (throttle > SHUT && this.have <= SHUT) this.openedAt = this.seenAt;
    this.have = throttle;
    this.burns ||= throttle > SHUT;
    if (ship) this.steer(s, ship.w);
    this.behindSince = this.isBehind() ? (this.behindSince ?? s.simUt) : null;
    this.card = this.say(s);
  }

  private isBehind(): boolean {
    const { record, nose, lever, have } = this;
    if (!this.burns || record.leg === null || !NO_RETURN.has(record.leg.kind)) return false;
    return (nose !== null && nose.y < Math.cos(FAR)) || (lever !== null && lever > FULL && have < HALF);
  }

  private say(s: SimSnapshot): GuideCardView {
    this.port = null;
    const stages = this.plan?.legs.map((l) => l.say.next) ?? [];
    const { leg, plan, over, wants } = this;
    const stage = Math.max(0, plan?.legs.findIndex((l) => l.kind === leg?.kind) ?? 0);
    const card = (tone: GuideCardView['tone'], title: string, text: string, key: Key = null, progress: number | null = null): GuideCardView => ({ heading: 'Guide me', stages, goals: [], tone, stage, title, text, key, progress });
    if (over?.kind === 'done') return card('done', 'You are there', 'All of it was flown by you.');
    if (over?.kind === 'fine') return card('done', 'The rest is for Auto', 'What is left is over sooner than a hand can end it.', this.o.buttonOf('ui:autopilot'));
    if (over) return card('warn', 'The way is lost', over.why);
    if (plan === null || leg === null) return card('wait', 'Working out the way', 'Keep the ship as it is.');
    const left = leg.endsAt === null ? null : utOfTick(leg.endsAt) - s.simUt;
    const doing = `${leg.say}${left !== null && left > 0 ? `, ${formatDuration(left)} left` : ''}.`;
    const want = this.lever ?? 0;
    const { o, have } = this;

    if (this.behindSince !== null && s.simUt - this.behindSince > BEHIND) return card('warn', 'Let Auto catch it', 'The ship is far off its way, and there is little time to bring it back by hand.', o.buttonOf('ui:autopilot'));

    if (want < SHUT && have > SHUT) return card('do', 'Cut the engines', doing, o.keyOf({ kind: 'throttle', lever: 0 }));
    if (wants.steady) return card('do', 'Switch the SAS on', 'It keeps the nose where you leave it.', o.keyOf({ kind: 'sasOn' }));
    const { hold } = wants;
    if (hold !== null && s.readouts.sasEnabled) {
      const to = HOLDS[hold];
      return card('do', to ? 'Let the SAS turn it' : 'Hold it steady', to ? `The SAS turns the nose ${to}, and keeps it there.` : 'The SAS stops the turn, and the stick is yours.', o.keyOf({ kind: 'sas', mode: hold }));
    }
    const full = want > FULL;
    const beside = want < SHUT ? 0 : want - have;
    const { turn } = this;
    const shut = want > SHUT && have <= SHUT;
    // (One thing at a time: a hand that turns the ship stays at the stick, but not while its engines are out.)
    if ((turn === null || wants.stage !== null || shut) && (shut || (full && have < 0.95) || Math.abs(beside) > Math.min(want, Math.max(LEVER, LEVER_SHARE * want)))) {
      const act: GuideAct = full ? { kind: 'throttle', lever: 1 } : { kind: beside > 0 ? 'throttleUp' : 'throttleDown' };
      return card('do', full ? 'Open the throttle' : `Throttle to ${Math.max(1, Math.round(want * 100))} %`, full ? 'All the way: the mark at the throttle shows where.' : 'To the mark at the throttle.', o.keyOf(act));
    }
    if (wants.stage !== null) return card('do', 'Stage now', doing, o.keyOf({ kind: 'stage' }));
    if (wants.legs) return card('do', 'Let down the legs', 'The ship is to stand on them.', o.buttonOf('toggleLegs'));
    if (wants.port !== null) {
      this.port = wants.port;
      return card('do', 'Open the docking port', 'A closed one takes hold of nothing.', o.buttonOf('ui:use'));
    }
    if (wants.undock !== null) return card('do', 'Undock', 'Let go of the port, and it slides away.', o.buttonOf('ui:use'));
    if (wants.thrusters !== null) return card('do', `Switch the thrusters ${wants.thrusters ? 'on' : 'off'}`, wants.thrusters ? 'They turn and slide the ship where its engines do not.' : 'The ship drifts now, and each push of theirs would change its way.', o.keyOf({ kind: 'rcsOn' }));
    if (turn !== null) {
      const { key, hold: down, off } = turn;
      return card('do', `Turn the nose ${TURNS[key]}`, `${Math.max(1, Math.round(off / DEG))}° to go. ${down ? 'Hold the key' : 'Short taps'} until the bracket is in the middle of the ball.`, o.keyOf({ kind: 'steer', key, hold: down }));
    }
    const slide = SLIDES.map((x) => ({ ...x, push: this.channels[x.channel] ?? 0 })).sort((a, b) => Math.abs(b.push) - Math.abs(a.push))[0]!;
    if (Math.abs(slide.push) > PUSH) return card('do', `Push ${slide.words[slide.push > 0 ? 0 : 1]}`, 'The last of it is for the thrusters.', o.pushOf(slide.axis, slide.push > 0 ? 1 : -1));
    if (this.skip !== null) return card('wait', 'Nothing to do now', `${doing} Skip ahead takes you to the next step.`);
    return card('wait', 'Good: keep it so', doing);
  }

  /** The one key that brings the nose to where it belongs, from when to when: one at a time, and each to its end. */
  private steer(s: SimSnapshot, w: Vec3): void {
    const { pitch, yaw } = s.appliedControls;
    const spin = Math.hypot(w.x, w.z);
    const { stick, was, nose } = this;
    if (Math.max(Math.abs(pitch), Math.abs(yaw)) > (s.readouts.fineControl ? FINE_STICK : FULL_STICK)) {
      stick.time += Math.max(0, s.simUt - was.ut);
      stick.gained += Math.max(0, spin - was.spin);
      if (stick.time > 8 * KNOWN) this.stick = { time: stick.time / 2, gained: stick.gained / 2 };
    }
    this.was = { ut: s.simUt, spin };
    if (nose === null) {
      this.turn = null;
      return;
    }
    const across = Math.hypot(nose.x, nose.z);
    const off = Math.atan2(across, nose.y);
    // (Straight behind there is no nearest way round: up is as good as any.)
    const [x, z] = across > 1e-6 ? [(nose.x / across) * off, (nose.z / across) * off] : [0, off];
    const keys: Record<StickKey, { left: number; rate: number }> = {
      pitchUp: { left: z, rate: w.x },
      pitchDown: { left: -z, rate: -w.x },
      yawRight: { left: x, rate: -w.z },
      yawLeft: { left: -x, rate: w.z },
    };
    const { time, gained } = this.stick;
    // (A key that is held makes it faster until the hand has let go, and the SAS takes as long to stop it as the stick took to turn it.)
    const brings = (key: StickKey, hold: boolean): boolean => {
      const { left, rate } = keys[key];
      if (!hold) return left - LATE * rate < DONE;
      const gains = Math.max(FAINT, gained / time);
      const fastest = rate + gains * LATE;
      return left - (LATE * (rate + fastest)) / 2 - (fastest * Math.abs(fastest)) / (2 * gains) < DONE;
    };
    // (A key that would have to be let go of at once is tapped, and one that is not needed at all is not shown.)
    const wantsHold = (key: StickKey): boolean => time > KNOWN && gained < SLUGGISH * Math.max(1, off / WIDE) * time && !brings(key, true);
    if (this.turn !== null) {
      // (How the ship takes the stick shows while it turns, and the SAS undoes the taps on a heavy one.)
      const { key } = this.turn;
      const hold = this.turn.hold || wantsHold(key);
      this.turn = brings(key, hold) ? null : { key, hold, off };
      return;
    }
    if (off < (s.appliedControls.throttle > SHUT ? OFF_BURNING : OFF)) return;
    const [key, { rate }] = (Object.entries(keys) as [StickKey, { left: number; rate: number }][]).reduce((a, b) => (b[1].left > a[1].left ? b : a));
    if (spin > REST && !(off > FAR && rate < REST)) return;
    const hold = wantsHold(key);
    if (!brings(key, hold)) this.turn = { key, hold, off };
  }
}

function isShut(ship: VesselSnapshot, { craft, part }: PartKey): boolean {
  const port = ship.parts.find((p) => p.craftId === craft && p.instanceId === part)?.modules.find((m): m is DockingPortState => m.type === 'dockingPort');
  return port?.armed === false;
}

/**
 * What the ghost sees: every lever is its own, and what a hand presses is no word against it. `led`: that the nose is led by a hand, for a
 * climb, which would else take a late turn for a stage that has failed; a landing would take it for the choice of another place.
 */
function ghostly(view: FlyerView, led: boolean): FlyerView {
  const own: Readonly<Record<string, number>> = { stage: 0, lock: 0, fine: 0, 'hands:attitude': led ? 1 : 0 };
  return { ...view, value: (name) => own[name] ?? view.value(name) };
}
