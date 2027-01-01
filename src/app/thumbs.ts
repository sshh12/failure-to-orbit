/**
 * THE FLIGHT IN THE HANDS: on a screen that fingers work, the controls of the seat's scheme stand on the glass, and what the
 * thumbs do goes the way of the keys: axes and the lever into the frame's input, presses as the page's own actions. The words
 * of every text are then those of the glass (thumbWords.ts).
 */
import type { AxisAction } from '@/core/contracts/controls';
import type { Driver } from '@/core/contracts/control';
import type { DockingReadout, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { portPose } from '@/camera';
import { activeVesselOf, partKeyOf } from '@/core/access/snapshotAccess';
import { quat } from '@/core/math/quat';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { profileOf, schemeOf, sheetActs } from '@/core/defs/controls';
import { whyNoHold, type Binding } from '@/input';
import { createTouch, listenTouch, type Touch, type TouchControl } from '@/input/devices/touch';
import { CONDITIONS, createHands, type Condition, type HandPlace, type HandsFrame } from '@/input/hands';
import { glassOf, joinScheme, type GlassControl, type Scheme } from '@/input/schemes';
import { createGlass, createHolding, type DockingCardView, type GlassItem, type GuideCardView, type HudImpl, noSecondTap, type PlacedItem, type SheetAct, springPush, towerArmed } from '@/ui';
import type { GameFrame, GameScene } from './gamePart';
import { createDockHands, type Beside } from './dockHands';
import { createRollCoach, type Turn } from './rollCoach';
import { ACTIONS, AXES, calledIn, cardForThumbs, dockingForThumbs, dockingWay, forThumbs, HOLDS, rollFirst, thumbWords, type ThumbPlace, useWord } from './thumbWords';

/** What a seat of a craft is worked by, while a craft does not say it itself. */
const SEAT_PROFILE = 'rocket';
/** What stays on the glass over the map, whose own things take the free finger. */
const OVER_MAP: ReadonlySet<string> = new Set(['lever', 'main', 'menu', 'map', 'strip', 'steady', 'auto']);
/**
 * The whole ship is Auto's: held upright, what flies by hand is off the glass then, and one button takes the ship back. It stands on
 * the ground of the stick, so that a second tap on it fires nothing when the controls are back.
 */
const TAKE_OVER = { slot: 'auto', kind: 'button', label: 'Take over', icon: 'stick', act: 'auto', sectors: [], at: 'rudder' } as const;
/** The climb to orbit has the ship back this long, s, after the hands let go. A goal leaves them what they took, and asks for it when it needs it. */
const SHARED = 8;
/** What a thumb feels when it is to let go, ms. */
const ENOUGH = 40;
/** Ports that meet this soon, s, leave no time for a twist. */
const TWISTS = 12;
/** What of the docking card is done with the thrusters, and with what. */
const PUSHES = /^(Slide toward|Stop here and slide|Close in with|Too fast|Lined up|You are beside)\b/;
/** So far beside the port, for each metre before it, still is in line: both ships sway a little, and far off that is more than the latches' reach. */
const CONE = 0.02;
/** Behind the other port nothing counts as within: there the ship faces it when it is turned to it as nearly as this, degrees. */
const TURNED = 15;
const faces = (d: DockingReadout): boolean => d.within.angle || (d.axial < 0 && Math.hypot(...d.angleDeg) < TURNED);
/** The thrusters are on, and have something to burn. */
const pushes = (s: SimSnapshot): boolean => s.readouts.rcsEnabled && s.readouts.rcsFraction !== 0;
/** A docking that ends under way: the ship stops beside the other one, within this, s, and is at rest below that, m/s. */
const PARTS = { within: 60, still: 0.005 };
/** Up to here a ship goes round with the other one's port, rad/s; not at all with one that turns twice as fast. */
const SPINS = 1.5 * DEG;
interface Moving {
  r: Vec3;
  v: Vec3;
}
const pushAxes = ['translateX', 'translateY', 'translateZ'] as const;
/** A second tap this soon, s, after the one that gave Auto the ship or took it back is still the first one's, and undoes nothing. */
const HURRIED = 0.6;
/** A push of the lever's keys that moves nothing: the word for "I fly now". */
const NUDGE = 1e-6;
/** What a second tap in a hurry finds after the flight is the first one's so long, ms. */
const SETTLES = 1000;
const FULL = { lever: 65535, stick: 127 };
const FULL_SCREEN = 'page.full';
const BALL = 'view.navball';
const TOWER = 'tower';

export interface Thumbs {
  /** The page is held in the hands. */
  readonly held: boolean;
  /** The keys' table, or the words of the glass in its place; the same list for good. */
  readonly bindings: readonly Binding[];
  attach(hud: HudImpl): void;
  /** The flight has the page, or it is left. */
  flight(on: boolean): void;
  words(text: string): string;
  guide(v: GuideCardView | null): GuideCardView | null;
  docking(v: DockingCardView | null): DockingCardView | null;
  /** A press on the sheet. */
  press(act: string): void;
  /** Whether a press on the button for the thing at hand is meant, wherever that button is: a second one in a hurry does not mean what it says since the first. */
  offered(): boolean;
  /** Where its controls are, CSS px: what is written over the picture keeps off them. */
  readonly places: readonly { x: number; y: number; width: number; height: number }[];
  input(f: GameFrame): void;
  /** What it is all like now, drawn. */
  frame(): void;
  stop(): void;
}

export function createThumbs(g: GameScene, inFlight: boolean): Thumbs {
  const { defs, uiRoot } = g.deps;
  const { input } = g;
  const profile = profileOf(defs, SEAT_PROFILE);
  const common = defs.schemes!['common']!;
  const seatDef = schemeOf(defs, profile.scheme);
  const seatScheme = joinScheme(defs.schemes![profile.scheme]!, common);
  /** Nobody's seat: the map, the menu and the views. */
  const noSeat: Scheme = joinScheme({ ...common, bind: [], acts: [], surfaces: [] }, common);
  const wordsIn = thumbWords(profile, seatScheme);
  const called = calledIn(seatScheme);
  let thumb = wordsIn('');
  const lever = profile.channels.findIndex((c) => c.id === 'throttle');
  const axes = AXES.map(([channel, axis]) => ({ axis, index: profile.channels.findIndex((c) => c.id === channel) }));
  const groups = new Set(profile.channels.map((c) => c.group)).size;

  const holding = createHolding(uiRoot);
  const fingers = createTouch();
  /** A thumb comes down on a lever that springs back, where that lies, and pushes by where it is, for the ends of the lever say what they do. Null: by how far it goes. */
  let spring: PlacedItem | null = null;
  const touch: Touch = Object.create(fingers, {
    pull: {
      value(slot: string): number | null {
        const grip = spring?.slot === slot ? fingers.grips.find((q) => q.slot === slot) : undefined;
        return grip ? springPush(spring!, grip.fingerY) : fingers.pull(slot);
      },
    },
  }) as Touch;
  const hands = createHands({ touch }, 'touch');
  const glass = createGlass();
  uiRoot.prepend(glass.root);
  const unlisten = listenTouch(touch, glass.root);
  // (All of the page while there is a flight. A thumb that goes to the stick or the lever, or a hand that looks round, stays down: only
  // what a tap would do is not meant.)
  const once = noSecondTap([uiRoot, g.deps.canvas], ({ target, clientX: x, clientY: y, timeStamp: at }) => {
    if (!flying && at - landed > SETTLES) return true;
    if (target !== glass.root) return target === g.deps.canvas && !mapped();
    const on = glass.placed.find((p) => Math.abs(x - p.x) <= p.w / 2 && Math.abs(y - p.y) <= p.h / 2);
    return on ? on.kind !== 'button' && on.kind !== 'ring' && on.kind !== 'strip' : !mapped();
  });
  // (Who fills the screen with a phone held across keeps it so when the hands tip it. Few browsers can.)
  const unwatch = input.onKeyboardLockChange((_, full) => {
    const { screen: on } = holding.now ?? {};
    const orientation = screen.orientation as (ScreenOrientation & { lock?(to: string): Promise<void> }) | undefined;
    if (full && on && on.width > on.height) void orientation?.lock?.('landscape').catch(() => undefined);
  });

  const bindings: Binding[] = [];
  /** Whether the words are the glass's. */
  let byHand: boolean | null = null;
  let hud: HudImpl | null = null;
  let flying = inFlight;
  /** When the flight was left, ms: the second tap of the one that left it comes down on what is there then. */
  let landed = -Infinity;
  let seat: string | null = null;
  let number = 0;
  /** The throttle as the hands left it. */
  let left = 0;
  /** The lever was taken from the autopilot, which puts it where it had it as it lets go: the thumb's word counts. */
  let tookIt = false;
  let now: HandsFrame | null = null;
  let laid: readonly PlacedItem[] | null = null;
  let showsBall = true;
  let clock = 0;
  /** When the hands last worked the ship that Auto flies, and when it was Auto's or theirs again; -Infinity: not yet. */
  let handsAt = -Infinity;
  let turnedAt = -Infinity;
  let flew = false;
  /** The list of goals or a plan was on the page a frame ago. */
  let listed = false;
  let alone = false;
  let aloneSince = -Infinity;
  /** The last press of Auto that counted, and whether Auto had the ship then. What came of it shows two frames later: a second tap waits for that. */
  let frames = 0;
  let pressed: { in: number; at: number; plan: boolean; on: PlacedItem | undefined } = { in: -Infinity, at: -Infinity, plan: false, on: undefined };
  let again = false;
  /** What the button for the thing at hand said when it was last pressed. */
  let used: { label: string; at: number } = { label: '', at: -Infinity };
  /** When Auto asked something that a second tap answers. */
  let askedAt = -Infinity;

  const look = (): void => {
    const changed = holding.look();
    const held = holding.now;
    if (byHand !== (held !== null)) {
      byHand = held !== null;
      bindings.splice(0, bindings.length, ...(byHand ? thumb.bindings : input.bindings));
    }
    if (changed) hud?.arrange(held?.screen ?? null, held?.text);
  };
  look();
  /** The same thumb does something else now, and is called by it. */
  const say = (mode: string): void => {
    const words = wordsIn(mode);
    if (words === thumb) return;
    thumb = words;
    if (byHand) bindings.splice(0, bindings.length, ...thumb.bindings);
  };
  /** The way to a control that a card names: one that the map, the view or a switch has taken off the glass is brought back by another. */
  const reach = (p: ThumbPlace | null): ThumbPlace | null => {
    if (!p) return null;
    if (mapped() && !OVER_MAP.has(p.slot)) return { slot: 'map', act: null, first: called('view.map') };
    if (p.slot !== 'dial' || serves({ slot: 'dial', act: null, kind: 'dial' })) return p;
    const back = g.view?.camera.kind === 'interior' ? 'view.next' : BALL;
    return { slot: 'strip', act: back, first: `More › ${called(back)}` };
  };
  const firstOf = (cap: string): string | null => reach(thumb.placeOf(cap))?.first ?? null;
  const coach = createRollCoach();
  let turn: Turn | null = null;
  /** The thumb on the ball is told to let go. */
  let lets = false;
  /** The docking ship's roll, for a port that looks along the nose: any other is not turned about itself by a roll. */
  const coachRoll = (): Turn | null => {
    const s = g.snapshot();
    const d = s.readouts.docking;
    const v = d && s.vessels.find((x) => x.id === s.activeVesselId);
    const port = v && portPose(defs, v, d.ownPort);
    if (!port || quat.rotateInv(v.q, port.axis).y <= 0.9) return coach(null);
    return coach({ toGo: d.rollDeg, within: d.within.roll, rate: v.w.y / DEG, push: s.appliedControls.roll, held: touch.held('dial'), asked: /^Roll with\b/.test(asks() ?? ''), soon: d.axial < d.closing * TWISTS, at: clock });
  };
  const dockHands = createDockHands();
  let near: (Omit<Beside, 'ask' | 'push' | 'at'> & { wide: number; other: string }) | null = null;
  /** The ship that it docked with a frame ago, and the one it has left off docking with under way: since when. */
  let wasNear: string | null = null;
  let parts: { me: string; from: string; since: number } | null = null;
  /** Pushes of a thumb that asked for a speed and is still held, and the docking has ended under it: they are not turned into thrust. */
  let spent: readonly (typeof pushAxes)[number][] = [];
  /** Keys or a pad pushed last, for hands that have those too: theirs is a push, and the ship glides on. */
  let byKeys = false;
  /** Fine control was switched off for this docking: who switches it on again means it. */
  let freed = false;
  const eased = (): boolean => near !== null && !byKeys && !planned();
  /** How a ship goes beside another; `turns`: which she goes round with, unless it spins. */
  const going = (me: VesselSnapshot, other: VesselSnapshot, turns: boolean): Pick<Beside, 'speed' | 'given' | 'apart' | 'q'> => {
    // (By their middles: what is told of a ship is told of its first part, which swings as the ship turns.)
    const [a, b] = [me, other].map((v) => ({ r: v3.add(v.rRoot, quat.rotate(v.q, v.comLocal)), v: v3.add(v.vRoot, quat.rotate(v.q, v3.cross(v.w, v.comLocal))) })) as [Moving, Moving];
    const apart = v3.sub(a.v, b.v);
    const round = turns ? clamp(2 - v3.len(other.w) / SPINS, 0, 1) : 0;
    return {
      // (The other ship may be turning: who stands still before its port goes round with it.)
      speed: quat.rotateInv(me.q, v3.sub(apart, v3.scale(v3.cross(quat.rotate(other.q, other.w), v3.sub(a.r, b.r)), round))),
      given: me.translationMode === 'integrated' ? me.properAccel : v3.zero(),
      apart,
      q: me.q,
    };
  };
  /** Where the other port is, for a ship that docks with the one on her nose while the hold keeps her facing it: the thumbs ask for a speed then. Null: for a push, as keys do. */
  const besidePort = (): typeof near => {
    const s = g.snapshot();
    const d = s.readouts.docking;
    const me = activeVesselOf(s);
    const other = d && s.vessels.find((v) => v.parts.some((p) => partKeyOf(v, p) === d.targetPort));
    const own = me && d && portPose(defs, me, d.ownPort);
    const port = other && portPose(defs, other, d.targetPort);
    if (!turn || !own || !port || !g.embodiment?.docking.card?.scope || !s.readouts.sasEnabled || !pushes(s) || !faces(d) || (d.phase !== 'approach' && d.phase !== 'far')) return null;
    const [a, b] = [own.def.capture, port.def.capture];
    const wide = Math.max(1, (CONE * d.axial) / a.maxLateral);
    return {
      wide,
      other: other.id,
      off: quat.rotateInv(me.q, v3.sub(port.face, own.face)),
      ...going(me, other, true),
      touch: (Math.max(a.minClosing, b.minClosing) + Math.min(a.maxClosing, b.maxClosing)) / 2,
      inLine: d.within.lateral || Math.hypot(...d.lateral) < CONE * d.axial,
      fits: d.within.lateral && d.within.angle && d.within.roll,
    };
  };
  /** Of a ship that has left off docking: how she still goes, until she stands beside the other one or is flown elsewhere. */
  const parting = (): Omit<Beside, 'ask' | 'push' | 'at'> | null => {
    const s = g.snapshot();
    const [me, other] = [activeVesselOf(s), s.vessels.find((v) => v.id === parts?.from)];
    const goes = parts && me?.id === parts.me && other && other !== me && clock - parts.since < PARTS.within && going(me, other, false);
    if (goes && pushes(s) && s.readouts.docking?.phase !== 'soft' && s.appliedControls.throttle === 0 && !planned() && v3.len(goes.speed) > PARTS.still) return { ...goes, off: v3.zero(), touch: 0, inLine: false, fits: false };
    parts = null;
    return null;
  };
  const lookBeside = (): void => {
    turn = coachRoll();
    near = besidePort();
    if (near) parts = null;
    else if (wasNear !== null) {
      spent = pushAxes;
      const me = g.snapshot().activeVesselId;
      parts = byKeys || me === null ? null : { me, from: wasNear, since: clock };
    }
    wasNear = near?.other ?? null;
  };
  /** What the thrusters are told by who docks, and asks for this. Null: what the hands push. */
  const easing = (ask: Vec3): Vec3 | null => {
    const beside = near ?? parting();
    return dockHands(beside && { ...beside, ask: near && !eased() ? null : ask, push: g.snapshot().appliedControls.translate, at: clock });
  };
  const named = (axis: AxisAction): string => [-1, 1].flatMap((to) => thumb.bindings.filter((b) => b.kind === 'axis' && b.action === axis && b.value === to).map((b) => b.code)).join(' ');
  /** What the docking asks for, of a ship that far off is as good as in line. */
  const asks = (): string | undefined => {
    const text = g.embodiment?.docking.card?.text;
    const d = g.snapshot().readouts.docking;
    if (near && d?.targetArmed && d.axial < 0) return `You are beside the port. Back off with ${named('translateY')}.`;
    if (!near?.inLine || !/^Slide toward\b/.test(text ?? '')) return text;
    return d?.within.roll ? `Close in with ${named('translateY')}.` : `Roll with ${named('roll')} until the roll reads zero.`;
  };
  /** What the docking card says. */
  const nearText = (): string | null => {
    const text = asks();
    const { rcsEnabled, rcsFraction } = g.snapshot().readouts;
    if (text !== undefined && PUSHES.test(text) && rcsFraction === 0) return 'Nothing is left for the thrusters. The other ship has to come to you.';
    if (text !== undefined && PUSHES.test(text) && !rcsEnabled) return `Switch the thrusters on with ${thumb.bindings.find((b) => b.kind === 'button' && b.action === 'toggleRcs')?.code}.`;
    if (text === undefined) return null;
    const first = rollFirst(text, turn, named('roll'));
    // (A ship that is let go stops: what is in line is still to be held, and nobody is too fast.)
    return eased() && /^(Lined up|Too fast)\b/.test(first) ? `Close in with ${named('translateY')}.` : first;
  };
  /** The control the card speaks of. */
  const spokenOf = (): ThumbPlace | null => {
    const near = nearText();
    if (near !== null) {
      const place = thumb.namedIn(near);
      // (Nothing is to be done with a ball that is to be let go.)
      return place?.slot === 'dial' && turn?.rolls && turn.way === 0 ? null : reach(place);
    }
    const cap = g.embodiment?.assist.card?.key?.caps[0];
    return cap ? reach(thumb.placeOf(cap)) : null;
  };

  /** Which way that control is to go, forward and clockwise 1; 0: nobody says. */
  const wayOf = (): number => {
    const near = nearText();
    if (near !== null) return dockingWay(near, turn);
    const cap = g.embodiment?.assist.card?.key?.caps[0] ?? '';
    return /[→↑]$/.test(cap) ? 1 : /[←↓]$/.test(cap) ? -1 : 0;
  };

  const planned = (): boolean => (g.embodiment?.assist.autopilot?.on ?? false) || (g.goalDesk?.pilot.engaged ?? false);

  const placeNow = (): HandPlace => {
    const s = g.snapshot();
    const sits = g.embodiment?.loss.loss ? null : s.activeVesselId;
    if (sits !== seat || number === 0) {
      seat = sits;
      number++;
    }
    if (sits === null) return { number, profile: null, scheme: noSeat, values: [], drivers: [], level: '', atRest: true, has: new Set() };
    const has = new Set<Condition>();
    if (s.readouts.legsDeployed !== null) has.add('gear');
    if (s.staging.nextStage < s.staging.stages.length) has.add('stages').add('abortable');
    const asked = planned() ? s.appliedControls.throttle : (g.embodiment?.controller.throttle ?? 0);
    const driver: Driver = planned() ? 'plan' : 'hand';
    return {
      number,
      profile,
      scheme: seatScheme,
      values: profile.channels.map((_, i) => (i === lever ? Math.round(asked * FULL.lever) : 0)),
      drivers: new Array<Driver>(groups).fill(driver),
      level: s.readouts.sasEnabled ? (profile.assist?.default ?? '') : (profile.assist?.levels[0] ?? ''),
      atRest: true,
      has,
    };
  };

  const offered = (): boolean => {
    const { label } = g.embodiment?.docking.card?.action ?? {};
    if (label === undefined || (label !== used.label && clock - used.at < HURRIED)) return false;
    used = { label, at: clock };
    return true;
  };

  const act = (name: string, value?: number): void => {
    if (name === 'holdMode') {
      const mode = value === undefined ? undefined : HOLDS[value];
      const ring = glass.placed.find((p) => p.act === 'ring:holdMode');
      // (Not sent on: the press would take the ship from Auto, and then do nothing.)
      const why = mode && ring ? whyNoHold(mode, g.snapshot(), `${ring.label} › ${ring.sectors[value!]}`) : null;
      if (why !== null) g.notify(why, 'caution');
      else if (mode) input.trigger(`sas:${mode}`);
    } else if (name === 'use') {
      if (offered()) input.trigger(ACTIONS['use']!);
    } else if (name === 'view.sheet') sheet();
    else if (name === 'mode.next') {
      // (It changes with the next frame. Sliding is the thrusters' work.)
      if (now?.mode === seatScheme.modes[0]!.id && !g.snapshot().readouts.rcsEnabled) input.trigger('toggleRcs');
    } else if (name === BALL) {
      showsBall = !showsBall;
      hud?.root.classList.toggle('ph-noball', !showsBall);
    } else if (name === FULL_SCREEN) g.hud?.toggleKeyboardCapture();
    else if (name === TOWER) g.sim.commands.armTower(towerArmed(g.snapshot()) !== true);
    else if (name === 'auto') {
      if ((again = frames - pressed.in < 2)) return;
      const plan = planned();
      // (A second tap in a hurry is still the first one's. But where Auto has the ship before and after that one, it only asked.)
      if (clock - Math.max(turnedAt, aloneSince) < HURRIED || (clock - pressed.at < HURRIED && !(pressed.plan && plan))) return;
      pressed = { in: frames, at: clock, plan, on: laid?.find((p) => p.act === 'auto') };
      // (It may ask where to, over what lies there.)
      if (hud) hud.phone.open = false;
      input.trigger(ACTIONS['auto']!);
    }
    else if (ACTIONS[name]) input.trigger(ACTIONS[name]);
  };

  /** The strip was pressed: it opens and shuts what lies under it, whichever that is. */
  const sheet = (): void => {
    if (!hud) return;
    const other = g.embodiment?.friends.view;
    if (!hud.visible) hud.setVisible(true);
    else if (other?.phrases) input.trigger('openQuickComms');
    else if (other?.list) input.trigger('toggleRoster');
    else hud.phone.open = !hud.phone.open;
  };

  const mapped = (): boolean => g.view?.camera.kind === 'map';

  /** Asked in every frame: the controls are back with the first one in which Auto has let go, however it came to that. */
  const autoHasAll = (): boolean => {
    const { width, height } = holding.now!.screen;
    const { autopilot, card } = g.embodiment?.assist ?? {};
    const shares = (g.goalDesk?.goals?.button?.on ? handsAt !== -Infinity : clock - handsAt <= SHARED) || clock - askedAt <= SHARED;
    // (What a finger is on stays under it.)
    const busy = !alone && touch.grips.some((grip) => laid?.some((p) => p.slot === grip.slot && p.act !== 'auto' && !staysUnderAuto(p)));
    // (A card that names a control while Auto has the ship asks for a hand: on the pad it may lift off sooner.)
    return width < height && (autopilot?.on ?? false) && card?.key == null && !shares && !busy;
  };
  const staysUnderAuto = (c: Pick<GlassControl, 'act' | 'kind'>): boolean => c.kind === 'dial' || c.kind === 'strip' || c.act === 'abort' || (c.act?.startsWith('view.') ?? false);

  /** What the glass has a control for and this flight an answer to. */
  const serves = (c: Pick<GlassControl, 'slot' | 'act' | 'kind'>): boolean => {
    if (alone && !staysUnderAuto(c)) return false;
    if (mapped() && !OVER_MAP.has(c.slot)) return false;
    if (c.kind === 'dial') return showsBall && g.view?.camera.kind !== 'interior';
    if (c.act === null) return true;
    if (c.act === 'use') return g.embodiment?.docking.card?.action != null;
    if (c.act === 'auto') return g.embodiment?.assist.autopilot != null;
    // (`still` only lets go of the controls, and a ship drifts on after that: no button says that it stops.)
    return c.act in ACTIONS || c.act === 'mode.next' || c.act === 'view.sheet' || c.act === 'ring:holdMode';
  };

  const sheetOf = (mode: string): { act: string; label: string; icon: string }[] => {
    const { friends } = g.embodiment ?? {};
    const others = friends?.view;
    const kind = g.view?.camera.kind;
    const can: Record<string, boolean> = {
      'view.accept': others?.prompt != null,
      'view.people': others?.online != null,
      'view.talk': others?.online != null,
      'view.centre': g.view?.camera.mode === 'chase',
      'view.screen1': kind === 'interior',
      'view.screen2': kind === 'interior',
      'view.screen3': kind === 'interior',
      [BALL]: kind !== 'interior',
      gear: g.snapshot().readouts.legsDeployed !== null,
    };
    // (Without a seat only what every scheme has; 'all' is the common scheme's one mode.)
    const acts = seat === null ? common.acts.filter((a) => a.touch === 'sheet') : sheetActs(seatDef, 'touch', mode);
    const list = acts.filter((a) => (a.act in ACTIONS || a.act === BALL) && (can[a.act] ?? true)).map(({ act: id, label, icon }) => ({ act: id, label, icon }));
    if (seat !== null && towerArmed(g.snapshot()) !== null) list.push({ act: TOWER, label: 'Tower', icon: 'abort' });
    if (document.fullscreenEnabled) list.push({ act: FULL_SCREEN, label: input.fullscreen ? 'Window' : 'Full', icon: 'expand' });
    return list;
  };

  /** What is on, by the act that turns it. */
  const isOn = (name: string | null): boolean => {
    const r = g.snapshot().readouts;
    switch (name) {
      case 'assist':
        return r.sasEnabled;
      case 'auto':
        return g.embodiment?.assist.autopilot?.on ?? false;
      case 'rcs':
        return r.rcsEnabled;
      case 'fine':
        return r.fineControl;
      case 'gear':
        return r.legsDeployed === true;
      case 'lights':
        return r.lightsOn;
      case 'mode.next':
        return now?.mode === seatScheme.modes[1]?.id;
      case 'view.map':
        return mapped();
      case 'view.guide':
        return g.embodiment?.assist.card != null;
      case TOWER:
        return towerArmed(g.snapshot()) === true;
      case BALL:
        return showsBall;
      case FULL_SCREEN:
        return input.fullscreen;
      default:
        return false;
    }
  };

  /** Lays the controls out for what is so now; their places go to the hands with them. */
  const layOut = (): void => {
    const held = holding.now;
    const { mode } = hands.now;
    if (!held || !mode) return;
    const use = g.embodiment?.docking.card?.action;
    const items: GlassItem[] = glassOf(mode, new Set(CONDITIONS.filter((c) => hands.now.has(c)))).filter(serves).map((c) => (c.act === 'use' && use ? { ...c, label: useWord(use.label) } : c.act === 'auto' && g.goalDesk?.goals?.busy ? { ...c, label: 'Wait' } : c));
    if (alone) items.push(TAKE_OVER);
    // (Held upright, the hands' own corner ends over the ship: what is there to save its crew must not hide it.)
    const abort = held.screen.width < held.screen.height ? items.findIndex((c) => c.act === 'abort') : -1;
    if (abort >= 0) items[abort] = { ...items[abort]!, at: 'head' };
    const others = g.embodiment?.friends.view;
    const lies = hud?.visible && (hud.phone.open || others?.list != null || others?.phrases != null);
    const placed = glass.lay(items, held.screen, lies ? (hud?.phone.boxes?.sheet ?? null) : null);
    const lever = placed.find((p) => p.kind === 'springLever') ?? null;
    if (!spring || !touch.held(spring.slot)) spring = lever && !touch.held(lever.slot) ? lever : null;
    else if (lever?.y !== spring.y || lever.drawn.h !== spring.drawn.h) {
      // (It has gone from under the thumb, which pushes nothing by that.)
      touch.startOver(new Set([spring.slot]));
      spring = null;
    }
    if (placed === laid) return;
    laid = placed;
    touch.layout(held.screen.width, held.screen.height, placed.map((p): TouchControl => ({ slot: p.slot, kind: p.kind, x: p.x, y: p.y, w: p.w, h: p.h, round: p.round, ...(p.zone ? { zone: p.zone } : {}), sectors: p.sectors.length })));
  };

  return {
    get held() {
      return byHand === true;
    },
    bindings,
    attach(made) {
      hud = made;
      made.arrange(holding.now?.screen ?? null, holding.now?.text);
    },
    flight(on) {
      if (flying && !on) landed = performance.now();
      flying = on;
      if (hud) hud.phone.open = false;
    },
    words(text) {
      if (!byHand) return text;
      // (A question that a second tap answers: what to tap is there with it.)
      if (alone && /\bonce more\b/.test(text)) askedAt = clock;
      return forThumbs(text, called);
    },
    guide(v) {
      if (!byHand || !v) return v;
      const card = cardForThumbs(v, called, firstOf);
      return alone ? { ...card, text: card.text.replace('Touch the stick to take over', `${TAKE_OVER.label} gives you the ship`) } : card;
    },
    docking(v) {
      if (!byHand || !v) return v;
      // (By what it says now, which the frame's input has not seen yet.)
      if (now) {
        near = besidePort();
        turn = coachRoll();
      }
      const text = nearText() ?? v.text;
      // (The ring is as wide as what is taken for in line.)
      const scope = v.scope && near ? { ...v.scope, x: v.scope.x / near.wide, y: v.scope.y / near.wide, ok: near.inLine } : v.scope;
      return dockingForThumbs({ ...v, text, scope }, called, reach(thumb.namedIn(text))?.first ?? null, turn, eased());
    },
    get places() {
      return now ? glass.placed.map((p) => ({ x: p.x - p.w / 2, y: p.y - p.h / 2, width: p.w, height: p.h })) : [];
    },
    press(name) {
      act(name);
      // (What opens in its place or changes the view is looked at next; switches are pressed one after the other.)
      if (/^view\.(people|talk|centre|next|screen\d|guide|hud)$/.test(name) && hud) hud.phone.open = false;
    },
    offered,
    input(f) {
      look();
      clock = f.now / 1000;
      const active = byHand === true && flying && !f.inMenu && !(g.menu?.flightMenuOpen ?? false);
      const usable = active && !f.held;
      glass.setVisible(usable);
      if (!usable) {
        if (now) hands.update(f.now / 1000, null, null);
        now = null;
        again = false;
        if (byHand === true && flying && !f.inMenu && !f.held) {
          // (The flight goes on under its menu. There no thumb holds on: a ship that docks by thumb stops.)
          lookBeside();
          const told = easing(v3.zero());
          if (told) f.input = { ...f.input, axes: { ...f.input.axes, translateX: told.x, translateY: told.y, translateZ: told.z } };
          return;
        }
        turn = coach(null);
        near = wasNear = parts = null;
        dockHands(null);
        return;
      }
      const wasAway = now === null;
      const plan = planned();
      lookBeside();
      // (What makes the ship slow to answer is for the pad.)
      if (near && !freed && g.snapshot().readouts.fineControl) g.sim.commands.setFineControl(false);
      freed = near !== null || (freed && !!g.embodiment?.docking.card?.scope);
      const controller = g.embodiment?.controller;
      const place = placeNow();
      if (!plan && !tookIt && controller && controller.throttle !== left) hands.set('throttle', controller.throttle);
      const h = (now = hands.update(f.now / 1000, place, null, false));
      say(h.mode);
      // (Given the ship by the plan's own button, Auto is not asked twice with this one. Held upright, "Take over" comes to where that was.)
      if (flew !== plan && !wasAway && (!plan || !listed || holding.now!.screen.width < holding.now!.screen.height)) turnedAt = clock;
      flew = plan;
      listed = g.goalDesk?.goals?.open ?? false;
      if (!plan) handsAt = askedAt = -Infinity;
      else if (h.takes.length > 0 || h.values.some((v, i) => i !== lever && v !== 0) || Object.values(f.input.axes).some((x) => x !== 0)) handsAt = clock;
      const had = alone;
      alone = autoHasAll();
      if (alone && !had && !wasAway) aloneSince = clock;
      layOut();
      if (place.profile) {
        const moved: Record<AxisAction, number> = { ...f.input.axes };
        // (The device that pushes has the axis: a thumb and a key are never added.)
        for (const { axis, index } of axes) if (h.values[index]) moved[axis] = h.values[index]! / FULL.stick;
        const takes = plan && h.takes.includes(profile.channels[lever]!.group);
        if (takes) moved.throttleRate ||= (h.values[lever] ?? 0) / FULL.lever < (controller?.throttle ?? 0) ? -NUDGE : NUDGE;
        if (controller && !plan) {
          const asked = (h.values[lever] ?? 0) / FULL.lever;
          if (tookIt || Math.abs(asked - controller.throttle) > 0.75 / FULL.lever) controller.setThrottle(asked);
        }
        const keys = f.input.axes;
        const thumbsPush = pushAxes.some((a) => moved[a] !== keys[a]);
        byKeys = pushAxes.some((a) => keys[a]) || (byKeys && !thumbsPush);
        // (Each until its own thumb lifts: one is on the stick, the other on the lever.)
        const held = (a: (typeof pushAxes)[number]): boolean => (a === 'translateY' ? [a] : (['translateX', 'translateZ'] as const)).some((b) => moved[b] !== keys[b]);
        spent = near ? [] : spent.filter(held);
        for (const a of spent) moved[a] = keys[a];
        // (Also while the stick turns the ship: what was closing in comes to rest.)
        const ask = { x: moved.translateX, y: moved.translateY, z: moved.translateZ };
        if (v3.len(ask) > 0) parts = null;
        const told = easing(ask);
        if (told) [moved.translateX, moved.translateY, moved.translateZ] = [told.x, told.y, told.z];
        tookIt = takes;
        if (controller) left = controller.throttle;
        f.input = { ...f.input, axes: moved };
      }
      const { pointer } = h;
      const pointing = pointer.buttons !== 0 || pointer.pressed || pointer.released || pointer.doubleClick || pointer.wheel !== 0;
      f.input = { ...f.input, pointer: pointing ? pointer : { ...pointer, x: -1, y: -1, overUi: true } };
      // (Nor is a second tap where "Take over" just was one on the ground that shows there now.)
      if (pressed.plan && pressed.on && clock - pressed.at < HURRIED && Math.hypot(pointer.x - pressed.on.x, pointer.y - pressed.on.y) <= pressed.on.w / 2) f.input.pointer = { ...f.input.pointer, pressed: false, doubleClick: false };
      frames++;
      if (again) {
        again = false;
        act('auto');
      }
      for (const a of h.acts) act(a.action, a.arg?.kind === 'number' ? a.arg.value : undefined);
      for (const word of h.page) act(word);
      // (Whoever only taps what has to be held is told what it waits for.)
      const tapped = h.armed === null ? undefined : glass.placed.find((p) => p.act === h.armed);
      if (tapped) g.notify(`Hold ${tapped.label} down, or tap it twice.`, 'caution');
      if (h.tick) navigator.vibrate?.(8);
    },
    frame() {
      if (!now || !hud) return;
      const s = g.snapshot();
      const plan = planned();
      const lead = spokenOf();
      const on = new Set(glass.placed.filter((p) => isOn(p.act)).map((p) => p.slot));
      const asked = plan ? s.appliedControls.throttle : (g.embodiment?.controller.throttle ?? 0);
      const pushes: Record<string, { x: number; y: number }> = {};
      for (const grip of touch.grips) {
        const push = touch.stick(grip.slot);
        if (push) pushes[grip.slot] = push;
      }
      const way = lead ? wayOf() : 0;
      const { ring } = touch;
      const holds = now.holding;
      const held = holds && glass.placed.find((p) => p.act === holds.act);
      const slides = now.mode !== '' && now.mode === seatScheme.modes[1]?.id;
      glass.setBare(!hud.visible);
      glass.draw({
        grips: touch.grips,
        pushes,
        levers: { lever: slides ? { asked: touch.pull('lever') ?? 0, applied: null, other: false } : { asked, applied: s.readouts.throttle, wanted: g.goalDesk?.goals?.lever ?? null, other: plan } },
        on,
        lead: lead?.slot ?? null,
        way,
        aim: near && lead?.slot === 'stick' ? { x: near.off.x, y: near.off.z } : null,
        holding: holds && held ? { slot: held.slot, share: holds.share } : null,
        ring: ring && {
          slot: ring.slot,
          x: ring.x,
          y: ring.y,
          at: ring.at,
          now: s.readouts.sasEnabled ? HOLDS.indexOf(s.readouts.sasMode) : null,
          can: HOLDS.map((m) => s.readouts.sasModesAvailable.includes(m)),
        },
      });
      const acts = sheetOf(now.mode).map((a): SheetAct => ({ ...a, on: isOn(a.act), lead: lead?.act === a.act }));
      const enough = turn !== null && turn.rolls && turn.way === 0 && touch.held('dial') && (turn.begun || /^Roll with\b/.test(nearText() ?? ''));
      // (Felt, for the eyes may be on the thumb.)
      if (enough && !lets) navigator.vibrate?.(ENOUGH);
      lets = enough;
      hud.phone.twist(lead?.slot === 'dial' ? way : 0, touch.held('dial'), enough);
      hud.phone.offer(hands.now.scheme?.strip.length ? hands.now.scheme.strip : seatScheme.strip, acts, lead?.slot === 'strip');
    },
    stop() {
      unwatch();
      unlisten();
      once();
      holding.dispose();
      glass.dispose();
    },
  };
}
