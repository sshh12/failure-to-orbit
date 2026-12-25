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
import type { GuideCardView } from '@/ui';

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

export interface ThumbWords {
  bindings: readonly Binding[];
  /** Where the control of a word is: its slot, or the act on the sheet. */
  placeOf(word: string): { slot: string; act: string | null } | null;
}

export function thumbWords(profile: ControlProfile, scheme: Scheme): ThumbWords {
  const hands = createHands({ touch: createTouch() }, 'touch');
  const place: HandPlace = { number: 1, profile, scheme, values: [], drivers: [], level: '', atRest: true, has: new Set(CONDITIONS) };
  const labels = createLabels(hands);
  const found = new Map<string, PressLabel>();
  const asked = [...Object.keys(ACTIONS), ...HOLDS.map((_, i) => `holdMode:${i}`), ...['throttle', ...AXES.map(([c]) => c)].flatMap((c) => [`${c}+`, `${c}-`])];
  scheme.modes.forEach((mode, i) => {
    hands.setMode(mode.id);
    hands.update(i, place, null);
    for (const what of asked) {
      const label = found.has(what) ? null : labels.of(what);
      if (label) found.set(what, label);
    }
  });
  const places = new Map<string, { slot: string; act: string | null }>();
  const word = (what: string): string | null => {
    const label = found.get(what);
    if (!label) return null;
    const said = label.slot === 'sheet' ? `More › ${label.text}` : what.startsWith('holdMode:') ? `Hold › ${label.text}` : label.text;
    places.set(said, { slot: label.slot === 'sheet' ? 'strip' : label.slot!, act: label.slot === 'sheet' ? what : null });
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
  return { bindings, placeOf: (said) => places.get(said) ?? null };
}

const ARROW = /[←→↑↓]$/;
/** Said of keys, and what it is for thumbs. */
const SAID: readonly (readonly [RegExp, string])[] = [
  [/\bthe stage key\b/gi, 'Stage'],
  [/\bHold the key\b/g, 'Keep it pushed'],
  [/\bShort taps\b/g, 'Short pushes'],
  // (The number beside the ball is a desk's.)
  [/ beside the navball\b/g, ''],
  [/\b(any |the )?stick keys?\b/g, 'the stick'],
  [/\bkeys\b/g, 'controls'],
  [/\bkey\b/g, 'control'],
  [/\bPress\b/g, 'Tap'],
  [/\bpress\b/g, 'tap'],
  [/ +([.,:;])/g, '$1'],
];

/** A text written for keys, for one who has none. */
export function forThumbs(text: string): string {
  let out = text;
  for (const [from, to] of SAID) out = out.replace(from, to);
  // ("Slide <- Slide ->" is one control and its ways.)
  return out.replace(/(\S+) ([←→↑↓])((?: \1 [←→↑↓])+)/g, (_, name: string, first: string, more: string) => `${name} ${first}${more.replaceAll(`${name} `, '')}`);
}

export function cardForThumbs(v: GuideCardView): GuideCardView {
  const cap = v.key?.caps[0] ?? '';
  const way = ARROW.exec(cap)?.[0];
  const turns = way === '←' || way === '→';
  const verb = !v.key ? null : !way ? 'Tap' : v.key.verb === 'Tap' ? 'Nudge' : v.key.verb === 'Press' ? 'Pull' : turns && cap.startsWith('Ball') ? 'Twist' : 'Push';
  return {
    ...v,
    title: forThumbs(v.title),
    text: forThumbs(v.text),
    key: v.key && verb ? { verb, caps: v.key.caps } : null,
    goals: v.goals.map((g) => ({ ...g, title: forThumbs(g.title), steps: g.steps.map((s) => ({ ...s, text: forThumbs(s.text) })) })),
  };
}
