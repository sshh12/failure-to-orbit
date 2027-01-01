/**
 * THE PLACE IN THE HANDS: on a screen that fingers work, the controls of the scheme of the player's place stand on the glass,
 * where the page's hands feel for them (inputCore.ts). Here is what is the glass's own: what stands on it now, what a thumb in
 * a hurry did not mean, and the words of every text, which are then those of the glass (thumbWords.ts).
 */
import type { ButtonAction } from '@/core/contracts/controls';
import type { SimSnapshot } from '@/core/contracts/sim';
import { schemeOf, sheetActs } from '@/core/defs/controls';
import { ACTIONS, HOLDS, type ControlNames, type UiAction } from '@/input';
import { listenTouch, type TouchControl } from '@/input/devices/touch';
import { CONDITIONS, type HandsFrame } from '@/input/hands';
import { glassOf, type GlassControl, type Scheme } from '@/input/schemes';
import { createGlass, createHolding, type DockingCardView, type GlassItem, type GuideCardView, type HudImpl, type LeverView, type PlacedItem, type SheetAct } from '@/ui';
import type { GameFrame, GameScene } from './gamePart';
import { answers, offerOf } from './handPlace';
import { calledIn, cardForThumbs, dockingForThumbs, forThumbs, thumbWords, type Called, type ThumbPlace, type ThumbWords } from './thumbWords';

/** What stays on the glass over the map, whose own things take the free finger. */
const OVER_MAP: ReadonlySet<string> = new Set(['lever', 'main', 'menu', 'map', 'strip', 'steady', 'auto']);
/**
 * The whole ship is Auto's: held upright, what flies by hand is off the glass then, and one button takes the ship back. It stands on
 * the ground of the stick, so that a second tap on it fires nothing when the controls are back.
 */
const TAKE_OVER = { slot: 'auto', kind: 'button', label: 'Take over', icon: 'stick', act: 'auto', sectors: [], at: 'rudder' } as const;
/** The climb to orbit has the ship back this long, s, after the hands let go. A goal leaves them what they took, and asks for it when it needs it. */
const SHARED = 8;
/** A second tap this soon, s, after the one that gave Auto the ship or took it back is still the first one's, and undoes nothing. */
const HURRIED = 0.6;
/** What a hold that cannot be had now waits for. */
const HOLD_NEEDS: Partial<Record<(typeof HOLDS)[number], string>> = { target: 'a ship as its target', antiTarget: 'a ship as its target', portAlign: 'a docking port as its target', maneuver: 'a planned burn' };
const FULL_SCREEN = 'page.full';
const BALL = 'view.navball';

export interface Thumbs {
  /** The page is held in the hands. */
  readonly held: boolean;
  /** What the keys are called, or the controls on the glass in their place; the same object for good. */
  readonly names: ControlNames;
  attach(hud: HudImpl): void;
  /** The flight has the page, or it is left. */
  flight(on: boolean): void;
  words(text: string): string;
  guide(v: GuideCardView | null): GuideCardView | null;
  docking(v: DockingCardView | null): DockingCardView | null;
  /** A press on the sheet. */
  press(act: string): void;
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
  let now: HandsFrame | null = null;
  let laid: readonly PlacedItem[] | null = null;
  let showsBall = true;
  let clock = 0;
  /** When the hands last worked the ship that Auto flies, and when it was Auto's or theirs again; -Infinity: not yet. */
  let handsAt = -Infinity;
  let turnedAt = -Infinity;
  let flew = false;
  let alone = false;
  let aloneSince = -Infinity;
  /** The last press of Auto that counted, and whether Auto had the ship then. What came of it shows two frames later: a second tap waits for that. */
  let frames = 0;
  let pressed = { in: -Infinity, at: -Infinity, plan: false };
  let again = false;
  /** When Auto asked something that a second tap answers. */
  let askedAt = -Infinity;
  /** The act that was being held down. */
  let heldAct: string | null = null;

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
  /** The control the card speaks of. */
  const spokenOf = (): ThumbPlace | null => {
    const near = g.embodiment?.docking.card;
    if (near) return reach(thumb.namedIn(near.text));
    const cap = g.embodiment?.assist.card?.key?.caps[0];
    return cap ? reach(thumb.placeOf(cap)) : null;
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
    else if (name === 'auto' && flies()) {
      if ((again = frames - pressed.in < 2)) return true;
      const plan = planned();
      // (A second tap in a hurry is still the first one's. But where Auto has the ship before and after that one, it only asked.)
      if (clock - Math.max(turnedAt, aloneSince) < HURRIED || (clock - pressed.at < HURRIED && !(pressed.plan && plan))) return true;
      pressed = { in: frames, at: clock, plan };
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
    if (c.act === 'use') return offerOf(g.snapshot()) !== null || (flies() && g.embodiment?.docking.card?.action != null);
    if (c.act === 'auto') return flies() && g.embodiment?.assist.autopilot != null;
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
    if (document.fullscreenEnabled) list.push({ act: FULL_SCREEN, label: input.fullscreen ? 'Window' : 'Full', icon: 'expand' });
    return list;
  };

  /** What is on, by the act that turns it. */
  const isOn = (name: string | null): boolean => {
    const s = g.snapshot();
    const r = s.readouts;
    if (name !== null && !flies() && !name.startsWith('view.')) {
      const { station, person } = s.viewer ?? {};
      if (name === 'lamp' || name === 'helmet' || name === 'boots') return person?.body[name] ?? false;
      const at = g.embodiment?.seat?.place.profile?.channels.findIndex((c) => c.id === name) ?? -1;
      return name === 'assist' ? station != null && station.level !== g.embodiment?.seat?.place.profile?.assist?.levels[0] : at >= 0 && (station?.controls.values[at] ?? 0) !== 0;
    }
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
        return now?.mode === scheme().modes[1]?.id;
      case 'view.map':
        return mapped();
      case 'view.guide':
        return g.embodiment?.assist.card != null;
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
      if (!c || c.rest === 'spring') out[p.slot] = { asked: touch.pull(p.slot) ?? 0, applied: null, other: false };
      else out[p.slot] = { asked: (now?.values[at] ?? 0) / 127, applied: (s.viewer?.station?.applied[at] ?? 0) / 127, other: (drivers[groups.indexOf(c.group)] ?? 'hand') !== 'hand' };
    }
    return out;
  };

  /** Lays the controls out for what is so now; their places go to the hands with them. */
  const layOut = (): void => {
    const held = holding.now;
    const { mode } = hands.now;
    if (!held || !mode) return;
    const items: GlassItem[] = glassOf(mode, new Set(CONDITIONS.filter((c) => hands.now.has(c)))).filter(serves);
    if (alone) items.push(TAKE_OVER);
    // (Held upright, the hands' own corner ends over the ship: what is there to save its crew must not hide it.)
    const abort = held.screen.width < held.screen.height ? items.findIndex((c) => c.act === 'abort') : -1;
    if (abort >= 0) items[abort] = { ...items[abort]!, at: 'head' };
    const others = g.embodiment?.friends.view;
    const lies = hud?.visible && (hud.phone.open || others?.list != null || others?.phrases != null);
    const placed = glass.lay(items, held.screen, lies ? (hud?.phone.boxes?.sheet ?? null) : null);
    if (placed === laid) return;
    laid = placed;
    touch.layout(held.screen.width, held.screen.height, placed.map((p): TouchControl => ({ slot: p.slot, kind: p.kind, x: p.x, y: p.y, w: p.w, h: p.h, round: p.round, ...(p.zone ? { zone: p.zone } : {}), sectors: p.sectors.length })));
  };

  return {
    get held() {
      return byHand === true;
    },
    names: {
      key: (action) => (byHand ? thumb.names : input.names).key(action),
      axis: (axis, sign) => (byHand ? thumb.names : input.names).axis(axis, sign),
    },
    attach(made) {
      hud = made;
      made.arrange(holding.now?.screen ?? null, holding.now?.text);
    },
    flight(on) {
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
    docking: (v) => (byHand && v ? dockingForThumbs(v, called, reach(thumb.namedIn(v.text))?.first ?? null) : v),
    press(name) {
      if (!onPage(name)) hands.press(name);
      // (What opens in its place or changes the view is looked at next; switches are pressed one after the other.)
      if (/^view\.(people|talk|centre|next|screen\d|guide|hud)$/.test(name) && hud) hud.phone.open = false;
    },
    input(f) {
      look();
      const active = byHand === true && flying && !f.inMenu && !(g.menu?.flightMenuOpen ?? false);
      const usable = active && !f.held;
      glass.setVisible(usable);
      if (!usable) {
        // (Nothing of the glass is under a finger then that turns what the menu shows.)
        if (laid) touch.layout(1, 1, []);
        laid = now = null;
        again = asksAuto = false;
        return;
      }
      const wasAway = now === null;
      const plan = planned();
      const h = (now = f.input.hands);
      say(h.mode);
      clock = f.now / 1000;
      if (flew !== plan && !wasAway) turnedAt = clock;
      flew = plan;
      if (!plan) handsAt = askedAt = -Infinity;
      else if (h.takes.length > 0 || Object.values(f.input.axes).some((x) => x !== 0)) handsAt = clock;
      const had = alone;
      alone = autoHasAll();
      if (alone && !had && !wasAway) aloneSince = clock;
      layOut();
      const { pointer } = h;
      const pointing = pointer.buttons !== 0 || pointer.pressed || pointer.released || pointer.doubleClick || pointer.wheel !== 0;
      f.input = { ...f.input, pointer: pointing ? pointer : { ...pointer, x: -1, y: -1, overUi: true } };
      // (Nor is a second tap where "Take over" just was one on the ground that shows there now.)
      if (pressed.plan && clock - pressed.at < HURRIED) f.input.pointer = { ...f.input.pointer, pressed: false, doubleClick: false };
      frames++;
      if (again) {
        again = false;
        onPage('auto');
      }
      const presses = new Set<ButtonAction>(f.input.pressed);
      const ui = new Set<UiAction>(f.input.ui);
      for (const { action, arg } of h.acts) {
        const mode = flies() && action === 'holdMode' && arg?.kind === 'number' ? HOLDS[arg.value] : undefined;
        const needs = mode && !g.snapshot().readouts.sasModesAvailable.includes(mode) ? HOLD_NEEDS[mode] : undefined;
        const ring = needs === undefined ? undefined : glass.placed.find((p) => p.act === 'ring:holdMode');
        if (!ring || arg?.kind !== 'number') continue;
        presses.delete(`sas:${mode!}`);
        g.notify(`${ring.label} › ${ring.sectors[arg.value]} needs ${needs}.`, 'caution');
      }
      if (h.page.includes('auto') && flies()) ui.delete('ui:autopilot');
      for (const word of h.page) onPage(word);
      if (asksAuto) ui.add('ui:autopilot');
      asksAuto = false;
      f.input = { ...f.input, pressed: presses, ui };
      // (Whoever only taps what has to be held is told what it waits for.)
      const holds = h.holding?.act ?? null;
      const tapped = heldAct !== null && holds === null && !h.acts.some((a) => a.action === heldAct) ? glass.placed.find((p) => p.act === heldAct) : undefined;
      if (tapped) g.notify(`Hold ${tapped.label} down, or tap it twice.`, 'caution');
      heldAct = holds;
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
      const { strip } = scheme();
      hud.phone.offer(strip.length > 0 ? strip : g.places.craft.strip, acts, lead?.slot === 'strip');
    },
    stop() {
      unwatch();
      unlisten();
      holding.dispose();
      glass.dispose();
    },
  };
}
