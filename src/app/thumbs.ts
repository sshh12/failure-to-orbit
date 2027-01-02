/**
 * THE PLACE IN THE HANDS: on a screen that fingers work, the controls of the scheme of the player's place stand on the glass,
 * where the page's hands feel for them (inputCore.ts). Here is what is the glass's own: what stands on it now, what a thumb in
 * a hurry did not mean, and the words of every text, which are then those of the glass (thumbWords.ts).
 */
import type { ButtonAction, StickAxis } from '@/core/contracts/controls';
import type { DockingReadout, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { portPose } from '@/camera';
import { activeVesselOf, partKeyOf } from '@/core/access/snapshotAccess';
import { quat } from '@/core/math/quat';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { schemeOf, sheetActs } from '@/core/defs/controls';
import { ACTIONS, AXES, HOLDS, whyNoHold, type ControlNames, type FlightInputFrame, type UiAction } from '@/input';
import { listenTouch, type TouchControl } from '@/input/devices/touch';
import { CONDITIONS, type Device, type HandsFrame } from '@/input/hands';
import { glassOf, type GlassControl, type Scheme } from '@/input/schemes';
import { createGlass, createHolding, type DockingCardView, type GlassItem, type GuideCardView, type HudImpl, type LeverView, noSecondTap, type PlacedItem, type SheetAct, springReach, towerArmed } from '@/ui';
import { createDockHands, type Beside } from './dockHands';
import type { GameFrame, GameScene } from './gamePart';
import { answers } from './handPlace';
import { createRollCoach, type Turn } from './rollCoach';
import { calledIn, cardForThumbs, dockingForThumbs, dockingWay, forThumbs, rollFirst, thumbWords, useWord, type Called, type ThumbPlace, type ThumbWords } from './thumbWords';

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
const pushAxes = ['translateX', 'translateY', 'translateZ'] as const satisfies readonly StickAxis[];
/** A second tap this soon, s, after the one that gave Auto the ship or took it back is still the first one's, and undoes nothing. */
const HURRIED = 0.6;
/** What a second tap in a hurry finds after the flight is the first one's so long, ms. */
const SETTLES = 1000;
const FULL_SCREEN = 'page.full';
const BALL = 'view.navball';
const TOWER = 'tower';

export interface Thumbs {
  /** The page is held in the hands. */
  readonly held: boolean;
  /** What the keys are called, or the controls on the glass in their place; the same object for good. */
  readonly names: ControlNames;
  /** What is pressed to use something: on a ship a text that says so means the docking. */
  readonly use: string | null;
  attach(hud: HudImpl): void;
  /** The flight has the page, or it is left. */
  flight(on: boolean): void;
  words(text: string): string;
  guide(v: GuideCardView | null): GuideCardView | null;
  docking(v: DockingCardView | null): DockingCardView | null;
  /** A press on the sheet. */
  press(act: string): void;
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
  const { touch, hands } = input;
  const scheme = (): Scheme => g.embodiment?.seat?.place.scheme ?? g.places.craft;
  const flies = (): boolean => g.embodiment?.seat?.kind === 'craft';
  /** At controls of any kind. */
  const sits = (): boolean => flies() || g.embodiment?.seat?.kind === 'station';

  /** What everything is called at a place, by its scheme. */
  const known = new Map<Scheme, { in: (mode: string) => ThumbWords; called: Called }>();
  const wordsAt = (at: Scheme): { in: (mode: string) => ThumbWords; called: Called } => {
    let words = known.get(at);
    if (!words) known.set(at, (words = { in: thumbWords(Object.values(defs.controls ?? {}).find((p) => p.scheme === at.id) ?? null, at), called: calledIn(at) }));
    return words;
  };
  let thumb = wordsAt(scheme()).in('');
  let called = wordsAt(scheme()).called;

  const holding = createHolding(uiRoot);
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

  /** Whether the words are the glass's. */
  let byHand: boolean | null = null;
  let hud: HudImpl | null = null;
  let flying = inFlight;
  /** When the flight was left, ms: the second tap of the one that left it comes down on what is there then. */
  let landed = -Infinity;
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
  /** When Auto asked something that a second tap answers. */
  let askedAt = -Infinity;

  const look = (): void => {
    const changed = holding.look();
    const held = holding.now;
    byHand = held !== null;
    if (changed) hud?.arrange(held?.screen ?? null, held?.text);
  };
  look();
  /** The same thumb does something else now, and is called by it. */
  const say = (mode: string): void => {
    const words = wordsAt(scheme());
    thumb = words.in(mode);
    called = words.called;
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
    const d = flies() ? s.readouts.docking : null;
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
    const d = flies() ? s.readouts.docking : null;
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
    const goes = parts && me?.id === parts.me && other && other !== me && flies() && clock - parts.since < PARTS.within && going(me, other, false);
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
  const named = (axis: StickAxis): string => ([-1, 1] as const).flatMap((to) => thumb.names.axis(axis, to) ?? []).join(' ');
  /** What the docking asks for, of a ship that far off is as good as in line. */
  const asks = (): string | undefined => {
    const text = flies() ? g.embodiment?.docking.card?.text : undefined;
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
    if (text !== undefined && PUSHES.test(text) && !rcsEnabled) return `Switch the thrusters on with ${thumb.names.key('toggleRcs')}.`;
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

  /** Auto was pressed, and meant: it is in the next frame that is heard. */
  let asksAuto = false;
  const planned = (): boolean => g.embodiment?.planned ?? false;

  /** An act that is the page's own on a screen in the hands; false: it goes the way of every other. */
  const onPage = (name: string): boolean => {
    if (name === 'view.sheet') sheet();
    else if (name === BALL) {
      showsBall = !showsBall;
      hud?.root.classList.toggle('ph-noball', !showsBall);
    } else if (name === FULL_SCREEN) g.hud?.toggleKeyboardCapture();
    else if (name === TOWER) g.sim.commands.armTower(towerArmed(g.snapshot()) !== true);
    else if (name === 'auto' && sits()) {
      if ((again = frames - pressed.in < 2)) return true;
      const plan = planned();
      // (A second tap in a hurry is still the first one's. But where Auto has the ship before and after that one, it only asked.)
      if (clock - Math.max(turnedAt, aloneSince) < HURRIED || (clock - pressed.at < HURRIED && !(pressed.plan && plan))) return true;
      pressed = { in: frames, at: clock, plan, on: laid?.find((p) => p.act === 'auto') };
      // (It may ask where to, over what lies there.)
      if (hud) hud.phone.open = false;
      asksAuto = true;
    } else return false;
    return true;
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
    if (!flies()) return false;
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
    if (c.act === 'use') return g.embodiment?.use?.wanted ?? false;
    if (c.act === 'auto') return sits() && g.embodiment?.auto != null;
    // (`still` only lets go of the controls, and a ship drifts on after that: no button says that it stops.)
    return does(c.act) || c.act === 'mode.next' || c.act === 'view.sheet' || c.act === 'ring:holdMode';
  };
  const does = (act: string): boolean => act !== 'ring:holdMode' && answers(g.embodiment?.seat ?? null, act);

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
      ...(flies() ? { gear: g.snapshot().readouts.legsDeployed !== null } : {}),
    };
    const acts = sheetActs(schemeOf(defs, scheme().id), 'touch', mode);
    const list = acts.filter((a) => (does(a.act) || (a.act === BALL && flies())) && (can[a.act] ?? (!a.show || hands.now.has(a.show)))).map(({ act: id, label, icon }) => ({ act: id, label, icon }));
    if (flies() && towerArmed(g.snapshot()) !== null) list.push({ act: TOWER, label: 'Tower', icon: 'abort' });
    if (document.fullscreenEnabled) list.push({ act: FULL_SCREEN, label: input.fullscreen ? 'Window' : 'Full', icon: 'expand' });
    return list;
  };

  /** What is on, by the act that turns it. */
  const isOn = (name: string | null): boolean => {
    const s = g.snapshot();
    const r = s.readouts;
    if (name !== null && name !== 'auto' && !flies() && !name.startsWith('view.')) {
      const { station, person } = s.viewer ?? {};
      if (name === 'lamp' || name === 'helmet' || name === 'boots') return person?.body[name] ?? false;
      const at = g.embodiment?.seat?.place.profile?.channels.findIndex((c) => c.id === name) ?? -1;
      return name === 'assist' ? station != null && station.level !== g.embodiment?.seat?.place.profile?.assist?.levels[0] : at >= 0 && (station?.controls.values[at] ?? 0) !== 0;
    }
    switch (name) {
      case 'assist':
        return r.sasEnabled;
      case 'auto':
        return g.embodiment?.auto?.on ?? false;
      case 'rcs':
        return r.rcsEnabled;
      case 'fine':
        return r.fineControl;
      case 'gear':
        return r.legsDeployed === true;
      case 'lights':
        return r.lightsOn;
      case 'mode.next':
        return now?.mode === scheme().modes[1]?.id;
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

  /** Where the levers stand that are no throttle: one that springs back where the thumb has it, another where the hands left it. */
  const leversOf = (s: SimSnapshot): Record<string, LeverView> => {
    const out: Record<string, LeverView> = {};
    const { profile, drivers } = g.embodiment?.seat?.place ?? { profile: null, drivers: [] };
    const groups = [...new Set(profile?.channels.map((c) => c.group))];
    for (const p of glass.placed) {
      if (p.kind !== 'lever' && p.kind !== 'springLever' && p.kind !== 'bells' && p.kind !== 'slider') continue;
      const bind = hands.now.mode?.binds.find((b) => b.touch.some((t) => t.slot === p.slot && t.part === null));
      const at = profile?.channels.findIndex((c) => c.id === bind?.channel) ?? -1;
      const c = profile?.channels[at];
      // (The speed of a camera is the hands' alone: nobody else has it, and it stays where it was put.)
      const camera = bind?.channel.startsWith('view.') ? now?.view[bind.channel.slice(5)] : undefined;
      if (camera !== undefined) out[p.slot] = { asked: camera, applied: null, other: false };
      else if (!c || c.rest === 'spring') out[p.slot] = { asked: touch.pull(p.slot) ?? 0, applied: null, other: false };
      else out[p.slot] = { asked: (now?.values[at] ?? 0) / 127, applied: (s.viewer?.station?.applied[at] ?? 0) / 127, other: (drivers[groups.indexOf(c.group)] ?? 'hand') !== 'hand' };
    }
    return out;
  };

  /** Lays the controls out for what is so now; their places go to the hands with them. */
  const layOut = (): void => {
    const held = holding.now;
    const { mode } = hands.now;
    if (!held || !mode) return;
    const use = g.embodiment?.use;
    const items: GlassItem[] = glassOf(mode, new Set(CONDITIONS.filter((c) => hands.now.has(c)))).filter(serves).map((c) => (c.act === 'use' && use?.says ? { ...c, label: useWord(use.says) } : c.act === 'auto' && g.goalDesk?.goals?.busy ? { ...c, label: 'Wait' } : c));
    if (alone) items.push(TAKE_OVER);
    // (Held upright, the hands' own corner ends over the ship: what is there to save its crew must not hide it.)
    const abort = held.screen.width < held.screen.height ? items.findIndex((c) => c.act === 'abort') : -1;
    if (abort >= 0) items[abort] = { ...items[abort]!, at: 'head' };
    const others = g.embodiment?.friends.view;
    const lies = hud?.visible && (hud.phone.open || others?.list != null || others?.phrases != null);
    const placed = glass.lay(items, held.screen, lies ? (hud?.phone.boxes?.sheet ?? null) : null);
    if (placed === laid) return;
    laid = placed;
    touch.layout(held.screen.width, held.screen.height, placed.map((p): TouchControl => ({ slot: p.slot, kind: p.kind, x: p.x, y: p.y, w: p.w, h: p.h, round: p.round, ...(p.zone ? { zone: p.zone } : {}), sectors: p.sectors.length, ...(p.kind === 'springLever' ? { reach: springReach(p) } : {}) })));
  };

  /** What the hands push a ship that docks by thumb: the thumbs ask for a speed there. */
  const dockBy = (input: FlightInputFrame, h: HandsFrame): FlightInputFrame => {
    const { axes } = input;
    const channels = g.embodiment?.seat?.place.profile?.channels ?? [];
    const by = (axis: StickAxis): Device | null => {
      const [id] = AXES.find(([, a]) => a === axis)!;
      return h.by[channels.findIndex((c) => c.id === id)] ?? null;
    };
    const thumbed = pushAxes.filter((a) => by(a) === 'touch');
    byKeys = pushAxes.some((a) => by(a) !== null && by(a) !== 'touch') || (byKeys && thumbed.length === 0);
    // (Each until its own thumb lifts: one is on the stick, the other on the lever.)
    spent = near ? [] : spent.filter((a) => (a === 'translateY' ? thumbed.includes(a) : thumbed.some((b) => b !== 'translateY')));
    const left = { ...axes };
    for (const a of spent) left[a] = 0;
    // (Also while the stick turns the ship: what was closing in comes to rest.)
    const ask = { x: left.translateX, y: left.translateY, z: left.translateZ };
    if (v3.len(ask) > 0) parts = null;
    return told({ ...input, axes: left }, ask);
  };
  /** The same with the thrusters told what the docking makes of `ask`. */
  const told = (input: FlightInputFrame, ask: Vec3): FlightInputFrame => {
    const to = easing(ask);
    return to ? { ...input, axes: { ...input.axes, translateX: to.x, translateY: to.y, translateZ: to.z } } : input;
  };

  return {
    get held() {
      return byHand === true;
    },
    names: {
      key: (action) => (byHand ? thumb.names : input.names).key(action),
      axis: (axis, sign) => (byHand ? thumb.names : input.names).axis(axis, sign),
    },
    get use() {
      return byHand ? called('use') : input.names.key('ui:use');
    },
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
      if (!onPage(name)) hands.press(name);
      // (What opens in its place or changes the view is looked at next; switches are pressed one after the other.)
      if (/^view\.(people|talk|centre|next|screen\d|guide|hud)$/.test(name) && hud) hud.phone.open = false;
    },
    input(f) {
      look();
      clock = f.now / 1000;
      const mine = byHand === true && flying && !f.inMenu && !f.held;
      const usable = mine && !(g.menu?.flightMenuOpen ?? false);
      glass.setVisible(usable);
      if (!usable) {
        // (Nothing of the glass is under a finger then that turns what the menu shows.)
        if (laid) touch.layout(1, 1, []);
        laid = now = null;
        again = asksAuto = false;
        if (mine) {
          // (The flight goes on under its menu. There no thumb holds on: a ship that docks by thumb stops.)
          lookBeside();
          f.input = told(f.input, v3.zero());
          return;
        }
        turn = coach(null);
        near = wasNear = parts = null;
        dockHands(null);
        return;
      }
      const wasAway = now === null;
      const plan = planned();
      const h = (now = f.input.hands);
      say(h.mode);
      lookBeside();
      // (What makes the ship slow to answer is for the pad.)
      if (near && !freed && g.snapshot().readouts.fineControl) g.sim.commands.setFineControl(false);
      freed = near !== null || (freed && !!g.embodiment?.docking.card?.scope);
      // (Given the ship by the plan's own button, Auto is not asked twice with this one. Held upright, "Take over" comes to where that was.)
      if (flew !== plan && !wasAway && (!plan || !listed || holding.now!.screen.width < holding.now!.screen.height)) turnedAt = clock;
      flew = plan;
      listed = g.goalDesk?.goals?.open ?? false;
      if (!plan) handsAt = askedAt = -Infinity;
      else if (h.takes.length > 0 || Object.values(f.input.axes).some((x) => x !== 0)) handsAt = clock;
      const had = alone;
      alone = autoHasAll();
      if (alone && !had && !wasAway) aloneSince = clock;
      layOut();
      if (flies()) f.input = dockBy(f.input, h);
      const { pointer } = h;
      const pointing = pointer.buttons !== 0 || pointer.pressed || pointer.released || pointer.doubleClick || pointer.wheel !== 0;
      f.input = { ...f.input, pointer: pointing ? pointer : { ...pointer, x: -1, y: -1, overUi: true } };
      // (Nor is a second tap where "Take over" just was one on the ground that shows there now.)
      if (pressed.plan && pressed.on && clock - pressed.at < HURRIED && Math.hypot(pointer.x - pressed.on.x, pointer.y - pressed.on.y) <= pressed.on.w / 2) f.input.pointer = { ...f.input.pointer, pressed: false, doubleClick: false };
      frames++;
      if (again) {
        again = false;
        onPage('auto');
      }
      const presses = new Set<ButtonAction>(f.input.pressed);
      const ui = new Set<UiAction>(f.input.ui);
      for (const { action, arg } of h.acts) {
        const mode = flies() && action === 'holdMode' && arg?.kind === 'number' ? HOLDS[arg.value] : undefined;
        const ring = mode && glass.placed.find((p) => p.act === 'ring:holdMode');
        // (Not sent on: the press would take the ship from Auto, and then do nothing.)
        const why = ring && arg?.kind === 'number' ? whyNoHold(mode, g.snapshot(), `${ring.label} › ${ring.sectors[arg.value]}`) : null;
        if (why === null) continue;
        presses.delete(`sas:${mode!}`);
        g.notify(why, 'caution');
      }
      if (h.page.includes('auto') && sits()) ui.delete('ui:autopilot');
      for (const word of h.page) onPage(word);
      if (asksAuto) ui.add('ui:autopilot');
      asksAuto = false;
      f.input = { ...f.input, pressed: presses, ui };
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
      const slides = now.mode !== '' && now.mode === scheme().modes[1]?.id;
      glass.setBare(!hud.visible);
      glass.draw({
        grips: touch.grips,
        pushes,
        levers: flies() && !slides ? { lever: { asked, applied: s.readouts.throttle, wanted: g.goalDesk?.goals?.lever ?? null, other: plan } } : leversOf(s),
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
          now: flies() && s.readouts.sasEnabled ? HOLDS.indexOf(s.readouts.sasMode) : null,
          can: HOLDS.map((m) => s.readouts.sasModesAvailable.includes(m)),
        },
      });
      const acts = sheetOf(now.mode).map((a): SheetAct => ({ ...a, on: isOn(a.act), lead: lead?.act === a.act }));
      const enough = turn !== null && turn.rolls && turn.way === 0 && touch.held('dial') && (turn.begun || /^Roll with\b/.test(nearText() ?? ''));
      // (Felt, for the eyes may be on the thumb.)
      if (enough && !lets) navigator.vibrate?.(ENOUGH);
      lets = enough;
      hud.phone.twist(lead?.slot === 'dial' ? way : 0, touch.held('dial'), enough);
      const { strip } = scheme();
      hud.phone.offer(strip.length > 0 ? strip : g.places.craft.strip, acts, lead?.slot === 'strip');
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
