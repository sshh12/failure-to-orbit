/**
 * What the thumbs' controls are called, for the texts that name what to press: the guide, the notes, the docking card. They
 * ask by the names of the page's actions, as they do for keys; here the answers are the words on the glass.
 */
import type { ControlProfile } from '@/core/contracts/control';
import { ACTIONS, AXES, HOLDS, type ControlNames, type PageAction } from '@/input';
import { createHands, CONDITIONS, type HandPlace } from '@/input/hands';
import { createTouch } from '@/input/devices/touch';
import { createLabels, type PressLabel } from '@/input/labels';
import type { Scheme } from '@/input/schemes';
import type { DockingCardView, GuideCardView } from '@/ui';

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
  names: ControlNames;
  placeOf(word: string): ThumbPlace | null;
  /** The control a text tells one to work: "... with Push ↑ Push ↓". */
  namedIn(text: string): ThumbPlace | null;
}

/** By mode; of one the scheme does not have: its first. */
export function thumbWords(profile: ControlProfile | null, scheme: Scheme): (mode: string) => ThumbWords {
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
    const said = sheet ? `More › ${label.text}` : what.startsWith('holdMode:') ? `Hold › ${label.text}` : label.text;
    if (own.has(what)) places.set(said, { slot: sheet ? 'strip' : label.slot!, act: sheet ? what : null, first: null });
    else if (change && !places.has(said)) places.set(said, { slot: change.slot!, act: null, first: change.text });
    return said;
  };
  const keys = new Map<PageAction, string>();
  const ways = new Map<string, string>();
  for (const [act, action] of Object.entries(ACTIONS)) {
    const said = word(act);
    if (said !== null) keys.set(action, said);
  }
  HOLDS.forEach((mode, i) => {
    const said = word(`holdMode:${i}`);
    if (said !== null) keys.set(`sas:${mode}`, said);
  });
  for (const [channel, axis] of [['throttle', 'throttle'] as const, ...AXES])
    for (const way of ['+', '-']) {
      const said = word(`${channel}${way}`);
      if (said !== null) ways.set(`${axis}${way}`, said);
    }
  const called = [...places.keys()].sort((a, b) => b.length - a.length);
  return {
    names: { key: (action) => keys.get(action) ?? null, axis: (axis, sign) => ways.get(`${axis}${sign > 0 ? '+' : '-'}`) ?? null },
    placeOf: (said) => places.get(said) ?? null,
    namedIn(text) {
      const from = text.indexOf(' with ') + ' with '.length;
      const name = from < ' with '.length ? undefined : called.find((n) => text.startsWith(n, from));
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
  [/\bPress\b/g, 'Tap'],
  [/\bpress\b/g, 'tap'],
  [/ +([.,:;])/g, '$1'],
];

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

/** `first`: the control that has to be tapped before the one the text names is on the glass. */
export function dockingForThumbs(v: DockingCardView, called: Called, first: string | null = null): DockingCardView {
  return { ...v, text: `${first === null ? '' : `Tap ${first} first. `}${forThumbs(v.text, called)}`, action: v.action && { ...v.action, label: forThumbs(v.action.label, called) } };
}

/** `firstOf`: the control that has to be tapped before the one of this name is on the glass; null: it is there. */
export function cardForThumbs(v: GuideCardView, called: Called, firstOf: (cap: string) => string | null = () => null): GuideCardView {
  const cap = v.key?.caps[0] ?? '';
  const first = v.key ? firstOf(cap) : null;
  const way = ARROW.exec(cap)?.[0];
  const turns = way === '←' || way === '→';
  const does = !way ? 'Tap' : v.key?.verb === 'Tap' ? 'Nudge' : v.key?.verb === 'Press' ? 'Pull' : turns && cap.startsWith('Ball') ? 'Twist' : 'Push';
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
