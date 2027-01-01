/**
 * What the thumbs' controls are called, for the texts that name what to press: the guide, the notes, the docking card. They
 * read a table of keys; this is that table for hands that have none, its "keys" being the words on the glass.
 */
import { SAS_MODES, SAS_TARGET_MODES, type AxisAction, type ButtonAction, type SasMode } from '@/core/contracts/controls';
import type { ControlProfile } from '@/core/contracts/control';
import type { Binding, UiAction } from '@/input';
import { createHands, CONDITIONS, type HandPlace } from '@/input/hands';
import { createTouch } from '@/input/devices/touch';
import { createLabels, type PressLabel } from '@/input/labels';
import type { Scheme } from '@/input/schemes';
import type { DockingCardView, GuideCardView } from '@/ui';
import type { Turn } from './rollCoach';

/** The acts of a scheme by the page's own actions. */
export const ACTIONS: Readonly<Record<string, ButtonAction | UiAction>> = {
  use: 'ui:dock',
  stage: 'stage',
  abort: 'abort',
  assist: 'toggleSas',
  auto: 'ui:autopilot',
  rcs: 'toggleRcs',
  fine: 'toggleFineControl',
  gear: 'toggleLegs',
  lights: 'toggleLights',
  reference: 'toggleNavballMode',
  'set:throttle=1': 'throttleFull',
  'set:throttle=0': 'throttleCut',
  'view.map': 'toggleMap',
  'view.menu': 'flightMenu',
  'view.next': 'cycleCamera',
  'view.centre': 'ui:resetCamera',
  'view.hud': 'toggleHud',
  'view.talk': 'openQuickComms',
  'view.people': 'toggleRoster',
  'view.accept': 'acceptPrompt',
  'view.target': 'cycleTarget',
  'view.guide': 'ui:guide',
  'view.screen1': 'mfdCycle:0',
  'view.screen2': 'mfdCycle:1',
  'view.screen3': 'mfdCycle:2',
  'time.slower': 'warpDown',
  'time.faster': 'warpUp',
  'time.live': 'warpStop',
};

/** The attitude holds in the order of the scheme's ring. */
export const HOLDS: readonly SasMode[] = [...SAS_MODES, ...SAS_TARGET_MODES];

/** The channels of a rocket by the axes they move. */
export const AXES: readonly (readonly [channel: string, axis: AxisAction])[] = [
  ['pitch', 'pitch'],
  ['yaw', 'yaw'],
  ['roll', 'roll'],
  ['slideX', 'translateX'],
  ['slideY', 'translateY'],
  ['slideZ', 'translateZ'],
];

export interface ThumbPlace {
  /** The control, or the strip for what lies behind it. */
  slot: string;
  /** The act on the sheet. */
  act: string | null;
  /** The word is another mode's: the control that changes the mode comes first, `slot` is its place and this its word. */
  first: string | null;
}

/** What everything is called while the hands are in one of the scheme's modes. */
export interface ThumbWords {
  bindings: readonly Binding[];
  placeOf(word: string): ThumbPlace | null;
  /** The control a text tells one to work: "... with Push ↑ Push ↓". */
  namedIn(text: string): ThumbPlace | null;
}

/** By mode; of one the scheme does not have: its first. */
export function thumbWords(profile: ControlProfile, scheme: Scheme): (mode: string) => ThumbWords {
  const hands = createHands({ touch: createTouch() }, 'touch');
  const place: HandPlace = { number: 1, profile, scheme, values: [], drivers: [], level: '', atRest: true, has: new Set(CONDITIONS) };
  const labels = createLabels(hands);
  const asked = ['mode.next', ...Object.keys(ACTIONS), ...HOLDS.map((_, i) => `holdMode:${i}`), ...['throttle', ...AXES.map(([c]) => c)].flatMap((c) => [`${c}+`, `${c}-`])];
  const found = scheme.modes.map((mode, i) => {
    hands.setMode(mode.id);
    hands.update(i, place, null);
    return new Map(asked.flatMap((what): [string, PressLabel][] => ((label) => (label?.slot ? [[what, label]] : []))(labels.of(what))));
  });
  const all = new Map(scheme.modes.map((mode, i) => [mode.id, wordsOf(found[i]!, found)]));
  return (mode) => all.get(mode) ?? all.get(scheme.modes[0]!.id)!;
}

/** `own`: what the mode itself has; what it has not is called as in the first of `modes` that has it. */
function wordsOf(own: ReadonlyMap<string, PressLabel>, modes: readonly ReadonlyMap<string, PressLabel>[]): ThumbWords {
  const change = own.get('mode.next');
  const places = new Map<string, ThumbPlace>();
  const word = (what: string): string | null => {
    const label = own.get(what) ?? modes.find((m) => m.has(what))?.get(what);
    if (!label) return null;
    const sheet = label.slot === 'sheet';
    // (The button for what is at hand says what it does: to dock is all that a text ever asks of it.)
    const said = what === 'use' ? 'Dock' : sheet ? `More › ${label.text}` : what.startsWith('holdMode:') ? `Hold › ${label.text}` : label.text;
    if (own.has(what)) places.set(said, { slot: sheet ? 'strip' : label.slot!, act: sheet ? what : null, first: null });
    else if (change && !places.has(said)) places.set(said, { slot: change.slot!, act: null, first: change.text });
    return said;
  };
  const bindings: Binding[] = [];
  const button = (action: ButtonAction | UiAction, code: string | null): void => void (code !== null && bindings.push({ kind: 'button', action, code }));
  for (const [act, action] of Object.entries(ACTIONS)) button(action, word(act));
  HOLDS.forEach((mode, i) => button(`sas:${mode}`, word(`holdMode:${i}`)));
  for (const [channel, action] of [['throttle', 'throttleRate'] as const, ...AXES])
    for (const [sign, value] of [['+', 1], ['-', -1]] as const) {
      const code = word(`${channel}${sign}`);
      if (code !== null) bindings.push({ kind: 'axis', action, value, code });
    }
  const names = [...places.keys()].sort((a, b) => b.length - a.length);
  return {
    bindings,
    placeOf: (said) => places.get(said) ?? null,
    namedIn(text) {
      const from = text.indexOf(' with ') + ' with '.length;
      const name = from < ' with '.length ? undefined : names.find((n) => text.startsWith(n, from));
      return name === undefined ? null : places.get(name)!;
    },
  };
}

const ARROW = /[←→↑↓]$/;
/** What a scheme calls its controls. */
export interface Called {
  /** The control of an act; null: it has none. */
  (act: string): string | null;
  /** The names of those that work only while they are held down. */
  readonly held: ReadonlySet<string>;
}
export function calledIn(scheme: Scheme): Called {
  const acts = scheme.modes.flatMap((m) => m.acts);
  const words = new Map(acts.map((a) => [a.act, a.label] as const));
  return Object.assign((act: string) => words.get(act) ?? null, { held: new Set(acts.filter((a) => a.on === 'hold').map((a) => a.label)) });
}
/** Said of keys, and what it is for thumbs; `act`: the control that does it, by its name on the glass. */
const SAID: readonly (readonly [RegExp, string | { act: string }])[] = [
  [/\bthe stage key\b/gi, { act: 'stage' }],
  [/\bThe SAS must hold still\b/g, 'The ship must hold still'],
  // ("Set the SAS to prograde": the holds are a control of their own.)
  [/\bthe SAS(?= to \w+grade\b)/gi, { act: 'ring:holdMode' }],
  [/\bthe SAS\b/gi, { act: 'assist' }],
  [/\bHold the key\b/g, 'Keep it pushed'],
  [/\b([Ss])hort taps\b/g, '$1hort pushes'],
  [/\blong press\b/g, 'long push'],
  // (What a desk reads beside and under its ball: here the speed on the strip says what it is measured against, and the card when a burn has done.)
  [/ beside the navball\b| under the ball\b/g, ''],
  [/\bthe navball says Target\b/g, 'the speed says To target'],
  [/\bthe navball says Orbit\b/g, 'the speed says Orbit'],
  [/\bCut when Δv remaining reads [\d.]+ m\/s\b/g, 'Cut when this card says so'],
  [/\b(any |the )?stick keys?\b/g, 'the stick'],
  [/\bkeys\b/g, 'controls'],
  [/\bkey\b/g, 'control'],
  // (No more than what is said of a mouse: a pilot may be called Click.)
  [/\bclick (it|your orbit)\b/g, 'tap $1'],
  [/\bwith a click on\b/g, 'with a tap on'],
  [/\bPress\b/g, 'Tap'],
  [/\bpress\b/g, 'tap'],
  [/ +([.,:;])/g, '$1'],
];

/** What the button for the thing at hand is called: by what it does now. ("Stop" would be taken for a brake.) */
export const useWord = (label: string): string => (/\bagain\b/.test(label) ? 'Again' : label.startsWith('Stop') ? 'Cancel' : label);

/** A text written for keys, for one who has none. */
export function forThumbs(text: string, called: Called): string {
  let out = text.replace(/\bPress (\w+) once more\b/g, (all, name: string) => (called.held.has(name) ? `Hold ${name} down` : all));
  for (const [from, to] of SAID) {
    const said = typeof to === 'string' ? to : called(to.act);
    if (said !== null) out = out.replace(from, said);
  }
  // ("Slide <- Slide ->" is one control and its ways.)
  return out.replace(/(\S+) ([←→↑↓])((?: \1 [←→↑↓])+)/g, (_, name: string, first: string, more: string) => `${name} ${first}${more.replaceAll(`${name} `, '')}`);
}

/**
 * What a docking card says first to hands: a ship that rolls on, or would come to rest where it should not, is seen to before it closes
 * in, and a twist that is begun is brought to its end. `ball`: the words of what rolls it.
 */
export function rollFirst(text: string, turn: Turn | null, ball: string): string {
  if (!turn || !(turn.begun ? /^(Stop here and slide|Slide toward|Close in with|Lined up)\b/ : /^(Close in with|Lined up)\b/).test(text)) return text;
  return turn.way !== 0 || turn.rolls ? `Roll with ${ball} until the roll reads zero.` : text;
}

/** Which way the control a docking card asks for is to go, forward and clockwise 1; 0: it does not say. `turn`: null for a port that does not look along the nose, which is what these ways are for. */
export function dockingWay(text: string, turn: Turn | null): number {
  if (!turn) return 0;
  if (/\bRoll with\b/.test(text)) return turn.way;
  if (/\bClose in with\b/.test(text)) return 1;
  return /\b(Back off|slow down below [\d.]+ m\/s) with\b/.test(text) ? -1 : 0;
}

/** What a docking card asks, where the thumbs ask for a speed (dockHands.ts): a control is held, and the ship does the rest. */
const HELD: readonly (readonly [RegExp, string])[] = [
  [/^(?:Stop here and slide|Slide) toward the dot\b.*/, 'Hold the stick toward the dot. Let go when it is in the ring: the ship stops.'],
  [/^Close in with (\w+)\b.*/, 'Hold $1 forward until the ships touch. The ship slows down by itself.'],
  [/\bBack off with (\w+)\b.*/, 'Hold $1 back.'],
];

/** `first`: the control that has to be tapped before the one the text names is on the glass. `eased`: the thumbs ask for a speed. */
export function dockingForThumbs(v: DockingCardView, called: Called, first: string | null = null, turn: Turn | null = null, eased = false): DockingCardView {
  const way = dockingWay(v.text, turn);
  if (turn?.rolls && way === 0 && /\bRoll with\b/.test(v.text)) first = null;
  const text = (eased ? HELD : []).reduce((t, [from, to]) => t.replace(from, to), forThumbs(v.text, called))
    .replace(/\bRoll with (\w+) ← → until\b.*/, (as, name: string) => {
      if (way !== 0) return `Drag the ${name.toLowerCase()} ${way < 0 ? 'left' : 'right'} along the arrow. Hold on until you read "Let go".`;
      return !turn?.rolls ? as : turn.held ? 'Let go now: the ship rolls on and stops by itself.' : 'The ship rolls on and stops by itself. Wait for it.';
    })
    .replace(/\bwith (\w+) ↑ ↓/, (as, name: string) => (way === 0 ? as : `with ${name} ${way < 0 ? '↓' : '↑'}`));
  return { ...v, text: `${first === null ? '' : `Tap ${first} first. `}${text}`, action: v.action && { ...v.action, label: forThumbs(v.action.label, called) } };
}

/** `firstOf`: the control that has to be tapped before the one of this name is on the glass; null: it is there. */
export function cardForThumbs(v: GuideCardView, called: Called, firstOf: (cap: string) => string | null = () => null): GuideCardView {
  const cap = v.key?.caps[0] ?? '';
  const first = v.key ? firstOf(cap) : null;
  const way = ARROW.exec(cap)?.[0];
  const turns = way === '←' || way === '→';
  const does = called.held.has(cap) ? 'Hold' : !way ? 'Tap' : v.key?.verb === 'Tap' ? 'Nudge' : v.key?.verb === 'Press' ? 'Pull' : turns && cap.startsWith('Ball') ? 'Twist' : 'Push';
  // (A control may be called by what is done with it.)
  const verb = cap.startsWith(`${does} `) ? 'Hold' : does;
  // (A card that asks for one of the holds means the hold, not the button that switches them all off.)
  const ring = called('ring:holdMode');
  const by: Called = ring !== null && cap.startsWith(`${ring} › `) ? Object.assign((act: string) => called(act === 'assist' ? 'ring:holdMode' : act), { held: called.held }) : called;
  return {
    ...v,
    title: forThumbs(v.title, by),
    text: first === null ? forThumbs(v.text, by) : `${cap} is not on the glass now: ${first} brings it.`,
    key: first !== null ? { verb: 'Tap', caps: [first] } : v.key && { verb, caps: v.key.caps },
    goals: v.goals.map((g) => ({
      ...g,
      title: forThumbs(g.title, called),
      steps: g.steps.map((s) => {
        const before = s.keys.map(firstOf).find((x) => x !== null);
        return { ...s, text: `${before === undefined ? '' : `Tap ${before} first. `}${forThumbs(s.text, called)}` };
      }),
    })),
  };
}
