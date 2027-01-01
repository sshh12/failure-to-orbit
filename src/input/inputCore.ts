/**
 * The one pair of hands of the page and what a frame of it gives the game: what was pressed in the page's own words, what
 * the hands push of a craft that is flown, the pointer, and the hands' whole word for every other place. No DOM: the page's
 * events come in through the devices (inputSystem.ts).
 */
import type { ControlProfile } from '@/core/contracts/control';
import type { ButtonAction, PointerState, StickAxis } from '@/core/contracts/controls';
import { ACTIONS, AXES, HOLDS, keyNames, LEVER, type ControlNames, type PageAction, type UiAction } from './bindings';
import { createKeyboard, type Keyboard } from './devices/keyboard';
import { createMouse, type Mouse } from './devices/mouse';
import { createPad, type Pad } from './devices/pad';
import { createTouch, type Touch } from './devices/touch';
import { createHands, type HandPerson, type HandPlace, type Hands, type HandsFrame } from './hands';
import { createLabels } from './labels';
import type { Scheme } from './schemes';

/** Where the hands are, asked before every frame. */
export interface HandSeat {
  /** Null while the keys are not the game's: the menu, the loading screen. */
  place: HandPlace | null;
  person: HandPerson | null;
  /** What is drawn in the scene has the pointer (the map's handles): a drag is no look then, and the keys move no lever. */
  pointerTaken?: boolean;
}

export interface FlightInputFrame {
  /** What was pressed since the last frame. */
  pressed: ReadonlySet<ButtonAction>;
  ui: ReadonlySet<UiAction>;
  pointer: PointerState;
  /** What is pushed of a craft that is flown: 0 at every other place. */
  axes: Readonly<Record<StickAxis, number>>;
  /** Where the hands have its throttle, 0..1; null: nothing here has one. */
  lever: number | null;
  /** The player took the lever from a pilot of the page in this frame, by moving it. */
  grabs: boolean;
  hands: HandsFrame;
}

export const NO_AXES: Readonly<Record<StickAxis, number>> = { pitch: 0, yaw: 0, roll: 0, translateX: 0, translateY: 0, translateZ: 0 };
const STICK_STEPS = 127;
export const LEVER_STEPS = 65535;

/** The profile is flown by the page's own commands (stage, holds, the lever): what its acts are called there. */
export const isFlown = (profile: ControlProfile | null): boolean => profile !== null && profile.channels.some((c) => c.id === LEVER);

const isUi = (a: PageAction): a is UiAction => a.startsWith('ui:');

export interface InputCore {
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;
  readonly pad: Pad;
  readonly touch: Touch;
  readonly hands: Hands;
  /** What the player presses, in the words of what they pressed last: keys, or the print on the pad. */
  readonly names: ControlNames;
  /** An action of a control on the page (a HUD button); it is in the next frame. */
  trigger(action: PageAction): void;
  /** The keys belong to somebody else: what is held is let go. */
  setShut(shut: boolean): void;
  /** `now`: s of any steady clock. */
  sample(now: number, seat: HandSeat): FlightInputFrame;
}

/** `scheme`: what the keys are called by before anybody sits anywhere. */
export function createInputCore(scheme: Scheme): InputCore {
  let shut = false;
  let hands: Hands | null = null;
  const keyboard = createKeyboard((code) => !shut && (hands?.wants(code) ?? false));
  const mouse = createMouse();
  const pad = createPad();
  const touch = createTouch();
  const made = (hands = createHands({ keyboard, mouse, pad, touch }, 'keys'));
  const queue = new Set<PageAction>();

  let here = scheme;
  const known = new Map<Scheme, ControlNames>();
  const keys = (): ControlNames => {
    let names = known.get(here);
    if (!names) known.set(here, (names = keyNames(here)));
    return names;
  };
  const labels = createLabels(made, pad);
  const onPad = (what: string): string | null => (made.now.device === 'pad' ? labels.text(what) || null : null);
  const actOf = (action: PageAction): string | null => {
    const hold = action.startsWith('sas:') ? (HOLDS as readonly string[]).indexOf(action.slice(4)) : -1;
    return hold >= 0 ? `holdMode:${hold}` : (Object.keys(ACTIONS).find((act) => ACTIONS[act] === action) ?? null);
  };
  const channelOf = (axis: StickAxis | typeof LEVER): string => AXES.find(([, a]) => a === axis)?.[0] ?? LEVER;
  const names: ControlNames = {
    key(action) {
      const act = actOf(action);
      return (act === null ? null : onPad(act)) ?? keys().key(action);
    },
    axis: (axis, sign) => onPad(`${channelOf(axis)}${sign > 0 ? '+' : '-'}`) ?? keys().axis(axis, sign),
  };

  return {
    keyboard,
    mouse,
    pad,
    touch,
    hands: made,
    names,
    trigger: (action) => void queue.add(action),
    setShut(on) {
      if (on === shut) return;
      shut = on;
      keyboard.loseAll();
      mouse.loseAll();
    },
    sample(now, { place, person, pointerTaken }) {
      const h = made.update(now, shut ? null : place, person, pointerTaken);
      // (Behind a menu and with nobody anywhere the words stay those of the last place.)
      if (place?.profile) here = place.scheme;
      const pressed = new Set<ButtonAction>();
      const ui = new Set<UiAction>();
      const does = (a: PageAction | undefined): void => {
        if (a === undefined) return;
        if (isUi(a)) ui.add(a);
        else pressed.add(a);
      };
      for (const a of queue) does(a);
      queue.clear();
      const flown = h.mode !== '' && isFlown(place?.profile ?? null);
      for (const { action, arg } of h.acts) {
        if (action === 'holdMode') does(flown && arg?.kind === 'number' && HOLDS[arg.value] ? `sas:${HOLDS[arg.value]!}` : undefined);
        // (Using something is the same everywhere; the rest of a seat's own acts goes to what is sat in.)
        else if (flown || action === 'use') does(ACTIONS[action]);
      }
      for (const word of [...h.page, ...h.sets]) does(ACTIONS[word]);
      const axes = { ...NO_AXES };
      let lever: number | null = null;
      let grabs = false;
      if (flown)
        place!.profile!.channels.forEach((c, i) => {
          if (c.id === LEVER) {
            lever = (h.values[i] ?? 0) / LEVER_STEPS;
            // (Full and cut are presses, which may be held back.)
            grabs = h.takes.includes(c.group) && !pressed.has('throttleFull') && !pressed.has('throttleCut');
          }
          const axis = AXES.find(([channel]) => channel === c.id)?.[1];
          if (axis) axes[axis] = (h.values[i] ?? 0) / STICK_STEPS;
        });
      return { pressed, ui, pointer: h.pointer, axes, lever, grabs, hands: h };
    },
  };
}
