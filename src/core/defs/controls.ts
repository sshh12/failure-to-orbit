/**
 * WHAT HANDS CAN DO, as data: the profiles both ends agree on, the schemes that say which key, button and thumb does it, what
 * people put on and how they move. The checks here hold a file to one promise: whatever a profile has, somebody with only a
 * keyboard, only a pad or only their thumbs can reach.
 */
import type { Act, Bind, ControlProfile, ControlScheme } from '../contracts/control';
import type { DefLibrary } from '../contracts/defs';
import type { PersonRules } from '../contracts/person';
import { channelRef, stepsOf, valueOf } from '../controls/bind';
import { gearShape, PAD_AXES, personShape, profileShape, schemeShape } from './controlsShape';
import { actTouch, bindTouches, inMode, SURFACE_PARTS, thumbControls, TOUCH_SLOTS, touchRefs } from './controlsSlots';

export type InputDevice = 'keys' | 'pad' | 'touch';
export const INPUT_DEVICES: readonly InputDevice[] = ['keys', 'pad', 'touch'];

/** The scheme file whose controls every other scheme has as well: menu, map, view, time. */
const COMMON = 'common';
/** The act that opens the sheet, on which stands every act that has no control of its own on the device in hand. */
const SHEET = 'view.sheet';

// ------------------------------------------------------------------------------------------------ reading

type Library = Pick<DefLibrary, 'controls' | 'schemes' | 'gear' | 'rules'>;

/** The profiles in the order that numbers them (`Controls.profile`): both ends hold the same definitions, so the same numbers. */
export function numberedProfiles(defs: Library): readonly ControlProfile[] {
  const all = defs.controls ?? {};
  return Object.keys(all)
    .sort()
    .map((id) => all[id]!);
}

export function profileOf(defs: Library, id: string): ControlProfile {
  const p = defs.controls?.[id];
  if (!p) throw new Error(`no control profile "${id}"; there are ${Object.keys(defs.controls ?? {}).join(', ')}`);
  return p;
}

/** A scheme with what all schemes share. `DefLibrary.schemes` holds the files as they are, without it. */
export function schemeOf(defs: Library, id: string): ControlScheme {
  const s = defs.schemes?.[id];
  if (!s) throw new Error(`no control scheme "${id}"; there are ${Object.keys(defs.schemes ?? {}).join(', ')}`);
  const common = defs.schemes?.[COMMON];
  if (!common || id === COMMON) return s;
  return { ...s, bind: [...s.bind, ...common.bind], acts: [...s.acts, ...common.acts], surfaces: [...s.surfaces, ...common.surfaces] };
}

/** How people move: one table for every universe, so the copy of any rules document will do. */
export function personRulesOf(defs: Library): PersonRules {
  for (const rules of Object.values(defs.rules ?? {})) if (rules.person) return rules.person;
  throw new Error('the definitions have no rules of people (rules/persons.json)');
}

/** Whether an act has a control of its own on a device in a mode. */
function hasControl(a: Act, device: InputDevice, mode: string): boolean {
  return device === 'keys' ? a.key !== undefined : device === 'pad' ? inMode(a.pad, mode) !== undefined : actTouch(a, mode) !== null;
}

/** What stands on the sheet in a mode: the acts without a control of their own on the device in hand. */
export function sheetActs(scheme: ControlScheme, device: InputDevice, mode: string): Act[] {
  return scheme.acts.filter((a) => a.act !== SHEET && !hasControl(a, device, mode));
}

// ----------------------------------------------------------------------------------------------- checking

/** Refuses a file by its path and what is wrong with it. */
type Refuse = (file: string, what: string) => never;

export function checkPersonRules(rules: unknown, refuse: Refuse): void {
  const wrong = personShape(rules, '');
  if (wrong !== null) refuse('rules/persons.json', wrong);
}

/** Holds every profile, scheme and piece of gear of a library to its shape, and each to the others. */
export function checkControls(lib: Library, refuse: Refuse): void {
  const { controls = {}, schemes = {}, gear = {} } = lib;
  const shaped = (dir: string, all: Record<string, unknown>, rule: (x: unknown, at: string) => string | null): void => {
    for (const [id, x] of Object.entries(all)) {
      const wrong = rule(x, '');
      if (wrong !== null) refuse(`${dir}/${id}.json`, wrong);
    }
  };
  shaped('controls', controls, profileShape);
  shaped('schemes', schemes, schemeShape);
  shaped('gear', gear, gearShape);
  for (const p of Object.values(controls)) {
    checkProfile(p, (what) => refuse(`controls/${p.id}.json`, what));
    if (!schemes[p.scheme] || p.scheme === COMMON) refuse(`controls/${p.id}.json`, `"scheme" names "${p.scheme}", which is no scheme of a station`);
  }
  for (const id of Object.keys(schemes)) {
    if (id === COMMON) continue;
    const bad = (what: string): never => refuse(`schemes/${id}.json`, what);
    const whole = schemeOf(lib, id);
    const served = Object.values(controls).filter((p) => p.scheme === id);
    // A scheme nobody sits down with moves the camera only.
    for (const p of served.length > 0 ? served : [null]) checkMeaning(whole, p, bad);
    checkModes(whole, bad);
    for (const { id: mode } of whole.modes) checkMode(whole, mode, bad);
    checkReach(whole, bad);
  }
  for (const [id, rules] of Object.entries(lib.rules ?? {})) {
    if (rules.person && !controls[rules.person.profile]) refuse('rules/persons.json', `"profile" names the unknown control profile "${rules.person.profile}" (rules "${id}")`);
  }
}

type Bad = (what: string) => never;

const twice = (all: readonly string[]): string | undefined => all.find((x, i) => all.indexOf(x) !== i);

function checkProfile(p: ControlProfile, bad: Bad): void {
  for (const [what, ids] of [['channel', p.channels.map((c) => c.id)], ['action', p.actions.map((a) => a.id)], ['level', p.assist?.levels ?? []]] as const) {
    const id = twice(ids);
    if (id !== undefined) bad(`there are two of the ${what} "${id}"`);
  }
  const groups = new Set(p.channels.map((c) => c.group));
  if (groups.size > 8) bad(`its channels are in ${groups.size} groups, and a station has 8 at most`);
  if (p.assist && !p.assist.levels.includes(p.assist.default)) bad(`"assist.default" is "${p.assist.default}", which is none of its levels (${p.assist.levels.join(', ')})`);
  for (const a of p.actions) {
    // A sample would turn back what an act has moved, so what an act moves must be out of the hands' reach.
    const moved = a.params?.['channel'];
    if (moved !== undefined && !p.channels.some((c) => c.id === moved && c.by === 'act')) bad(`the action "${a.id}" moves "${String(moved)}", which is no channel with "by": "act"`);
  }
}

/** Every name a scheme uses is one of the profile's or of the page's, and is used as what it is. */
function checkMeaning(s: ControlScheme, p: ControlProfile | null, bad: Bad): void {
  const whose = p === null ? 'no profile has the scheme, so it has only "view." channels' : `the profile "${p.id}" has`;
  const sampled = (name: string): { latched: boolean; ends: readonly [number, number] } | null => {
    const ref = p && channelRef(p, name);
    const c = ref && p.channels[ref.index]!;
    if (!c || c.by || c.range === 'dir' || (c.range === 'flags' && ref.mask === 0)) return null;
    return { latched: c.rest === 'latched', ends: [c.range === 'signed' ? -1 : 0, ref.mask !== 0 ? 1 : valueOf(c, stepsOf(c, Infinity))] };
  };
  const bound = twice(s.bind.map((b) => b.channel));
  if (bound !== undefined) bad(`"${bound}" is bound twice`);
  for (const b of s.bind) {
    if (/^view\.[a-z]\w*$/.test(b.channel)) continue;
    const c = sampled(b.channel);
    if (!c) return bad(`it binds "${b.channel}", which is no channel or flag a hand moves (${whose}${p ? ` ${handsOf(p).join(', ')}` : ''})`);
    if (c.latched && b.keys && !b.look && b.rate === undefined && !b.detents) bad(`"${b.channel}" stays where it is left, so its keys need a "rate" or "detents"`);
    for (const k of ['stops', 'detents'] as const) if (b[k]?.some((v) => v < c.ends[0] || v > c.ends[1])) bad(`"${k}" of "${b.channel}" leave its range ${c.ends[0]} to ${c.ends[1]}`);
  }
  for (const name of p ? handsOf(p) : []) if (!s.bind.some((b) => b.channel === name)) bad(`nothing moves the channel "${name}" of the profile "${p!.id}"`);

  const actions = p?.actions ?? [];
  const given = new Set<string>();
  for (const a of s.acts) {
    const [word, name] = a.act.includes(':') ? [a.act.slice(0, a.act.indexOf(':')), a.act.slice(a.act.indexOf(':') + 1)] : ['', a.act];
    if ((word === 'ring') !== (a.ring !== undefined)) bad(`the act "${a.act}": "ring" is what "ring:<action>" lets one choose from`);
    if ((word === 'card') !== (a.sets !== undefined)) bad(`the act "${a.act}": "sets" is what "card:<name>" gives`);
    if (word === 'set') {
      const [channel = '', value = ''] = name.split('=');
      const c = sampled(channel);
      const to = value === '' ? NaN : Number(value);
      if (!c?.latched || !(to >= c.ends[0] && to <= c.ends[1])) bad(`the act "${a.act}" must set a lever of the profile to a value in its range`);
    } else if (word === 'ring') {
      const of = actions.find((x) => x.id === name);
      if (of?.arg !== 'number') bad(`the act "${a.act}" needs an action that takes a number (${whose} ${actions.filter((x) => x.arg === 'number').map((x) => x.id).join(', ')})`);
      given.add(name);
    } else if (word === 'card') {
      for (const id of a.sets!) {
        if (!actions.some((x) => x.id === id)) bad(`the card "${name}" gives "${id}", which is no action (${whose} ${actions.map((x) => x.id).join(', ')})`);
        given.add(id);
      }
    } else if (actions.some((x) => x.id === name)) given.add(name);
    else if (word !== '' || !/^((view|time)\.[a-z]\w*|auto|still|mode\.next)$/.test(name)) bad(`the act "${a.act}" is no action and no word of the page (${whose} ${actions.map((x) => x.id).join(', ')})`);
  }
  // (No key can say a way: only a plan does.)
  for (const a of actions) if (!given.has(a.id) && a.arg !== 'path') bad(`nothing does the action "${a.id}" of the profile "${p!.id}"`);
}

/** What of a profile hands move: a flag by its own name. Not what acts or the law move, nor a direction, which the page works out. */
function handsOf(p: ControlProfile): string[] {
  return p.channels.filter((c) => !c.by && c.range !== 'dir').flatMap((c) => c.flags?.map((f) => `${c.id}.${f}`) ?? [c.id]);
}

function checkModes(s: ControlScheme, bad: Bad): void {
  const id = twice(s.modes.map((m) => m.id));
  if (id !== undefined) bad(`there are two of the mode "${id}"`);
  const turned = s.modes.filter((m) => !m.while).length;
  if (turned > 1 !== s.acts.some((a) => a.act === 'mode.next')) bad(`the act "mode.next" goes round the modes without a "while", and there are ${turned}`);
}

/** In one mode each key, button and place for a thumb does one thing, and each thing on the glass has a place and a word. */
function checkMode(s: ControlScheme, mode: string, bad: Bad): void {
  const inIt = (what: string): never => bad(`mode "${mode}": ${what}`);
  const taken = new Map<string, { who: string; hand: string }>();
  const take = (what: string, who: string, hand: string): void => {
    const by = taken.get(what);
    // Two channels may move as one, when all that moves one of them moves the other too.
    if (by && (by.hand !== hand || by.who === who)) inIt(`${what} is for "${by.who}" and for "${who}"`);
    taken.set(what, { who, hand });
  };
  // The right stick and a finger on the free screen turn the view, unless looking is a channel of the profile.
  if (!s.bind.some((b) => b.look)) for (const what of ['the pad\'s rightX', 'the pad\'s rightY', 'the touch look.x', 'the touch look.y']) take(what, 'looking', 'looking');

  const kinds = new Map(thumbControls(s, mode).map((c) => [c.slot as string, c.kind]));
  const working = new Set<string>();
  const touch = (text: string, who: string, hand: string): void => {
    for (const { slot, part } of touchRefs(text)) {
      if (slot !== 'look' && !(slot in TOUCH_SLOTS.wide)) inIt(`"${who}" is at "${slot}", which is no place for a thumb (${Object.keys(TOUCH_SLOTS.wide).join(', ')})`);
      const parts = slot === 'look' ? ['x', 'y'] : SURFACE_PARTS[kinds.get(slot)!];
      if (!parts.includes(part)) inIt(`"${who}" is at "${text}": the ${slot === 'look' ? 'free screen' : kinds.get(slot)} there has ${parts.map((x) => (x === '' ? 'itself' : `.${x}`)).join(', ')}`);
      working.add(slot);
      take(`the touch ${part === '' ? slot : `${slot}.${part}`}`, who, hand);
    }
  };
  for (const b of s.bind) {
    const hand = handOf(b, mode);
    for (const [key] of inMode(b.keys, mode) ?? []) take(`the key ${key}`, b.channel, hand);
    const pad = inMode(b.pad, mode);
    if (pad !== undefined) for (const input of PAD_AXES[pad as keyof typeof PAD_AXES] ?? [pad]) take(`the pad's ${input}`, b.channel, hand);
    for (const t of bindTouches(b, mode)) touch(t, b.channel, hand);
  }
  for (const a of s.acts) {
    for (const key of new Set([...(a.key === undefined ? [] : [a.key]), ...(a.ring?.map((r) => r[0]) ?? [])])) take(`the key ${key}`, a.act, a.act);
    const pad = inMode(a.pad, mode);
    if (pad !== undefined) take(`the pad's ${pad}`, a.act, a.act);
    const text = inMode(a.touch, mode);
    if (text !== undefined && text !== 'sheet') touch(text, a.act, a.act);
  }
  const shown = thumbControls(s, mode);
  for (const c of shown) {
    if (!(c.slot in TOUCH_SLOTS.wide)) inIt(`"surfaces" has "${c.slot}", which is no place for a thumb (${Object.keys(TOUCH_SLOTS.wide).join(', ')})`);
    if (c.kind === 'strip' || (c.label !== '' && (working.has(c.slot) || c.kind === 'dial'))) continue;
    inIt(c.label === '' ? `the control in "${c.slot}" has no word: it needs one in "surfaces"` : `the ${c.kind} "${c.label}" in "${c.slot}" does nothing`);
  }
  if ((s.dial !== null) !== shown.some((c) => c.kind === 'dial')) inIt('a "dial" and a surface of the kind "dial" need each other');
}

/** All that moves a binding in a mode. */
const handOf = (b: Bind, mode: string): string => JSON.stringify([inMode(b.keys, mode), inMode(b.pad, mode), bindTouches(b, mode)]);

/** Keyboard, pad and thumbs each do for everything, in some mode of the scheme. */
function checkReach(s: ControlScheme, bad: Bad): void {
  const some = (is: (mode: string) => boolean): boolean => s.modes.some((m) => is(m.id));
  for (const b of s.bind) {
    if (!b.look && !some((m) => inMode(b.keys, m) !== undefined)) bad(`"${b.channel}" has no key`);
    if (!some((m) => inMode(b.pad, m) !== undefined)) bad(`"${b.channel}" has nothing on the pad`);
    if (!some((m) => bindTouches(b, m).length > 0)) bad(`"${b.channel}" has no touch`);
  }
  for (const device of INPUT_DEVICES) {
    if (s.acts.some((a) => a.act === SHEET && some((m) => hasControl(a, device, m)))) continue;
    const lost = s.acts.find((a) => a.act !== SHEET && !some((m) => hasControl(a, device, m)));
    if (lost) bad(`the act "${lost.act}" is not reached by ${device}: it has no control there, and none opens the sheet ("${SHEET}")`);
  }
}
