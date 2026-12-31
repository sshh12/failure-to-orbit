/**
 * What the files of data/defs/{controls,schemes,gear} and rules/persons.json must state, field by field. A field that is not
 * named here is refused, so a misspelt one is an error at load and not a dead lever in flight.
 */
import type { Act, ActionDef, Bind, ChannelDef, ControlProfile, ControlScheme, PadAxis, PadButton, Surface } from '../contracts/control';
import type { PersonMode, PersonRules, SuitDef, ToolDef } from '../contracts/person';
import { SURFACE_PARTS, type SurfaceKind } from './controlsSlots';

/** What is wrong with a value, as a sentence that names its place; null = nothing. */
type Rule = (x: unknown, at: string) => string | null;

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

const must =
  (is: (x: unknown) => boolean, words: string): Rule =>
  (x, at) =>
    is(x) ? null : `"${at}" must be ${words}, got ${JSON.stringify(x)}`;
const oneOf = (words: readonly (string | number)[]): Rule => must((x) => words.includes(x as string), `one of ${words.join(', ')}`);
const text = must((x) => typeof x === 'string' && x !== '', 'a non-empty string');
/** An id that schemes write behind a dot, a colon or an equals sign. */
const id = must((x) => typeof x === 'string' && /^[a-z][A-Za-z0-9]*$/.test(x), 'a word of letters and digits');
/** A word on a button: longer ones do not fit it. */
const label = must((x) => typeof x === 'string' && x.length <= 7, 'a word of at most 7 letters');
const flag = must((x) => typeof x === 'boolean', 'true or false');
const over0 = must((x) => isNumber(x) && x > 0, 'a positive number');
const from0 = must((x) => isNumber(x) && x >= 0, 'a number from 0');
const within = (lo: number, hi: number): Rule => must((x) => isNumber(x) && x >= lo && x <= hi, `a number from ${lo} to ${hi}`);
const orNull =
  (rule: Rule): Rule =>
  (x, at) =>
    x === null ? null : rule(x, at);

const nameOf = (x: unknown): string => {
  const name = isObject(x) ? (x['id'] ?? x['channel'] ?? x['act'] ?? x['slot']) : undefined;
  return typeof name === 'string' ? ` (${name})` : '';
};
const list =
  (rule: Rule, least = 0, most = Infinity): Rule =>
  (x, at) => {
    if (!Array.isArray(x) || x.length < least || x.length > most) return `"${at}" must be a list of ${most === Infinity ? `at least ${least}` : least === most ? least : `${least} to ${most}`}, got ${Array.isArray(x) ? x.length : JSON.stringify(x)}`;
    for (let i = 0; i < x.length; i++) {
      const wrong = rule(x[i], `${at}[${i}]${nameOf(x[i])}`);
      if (wrong !== null) return wrong;
    }
    return null;
  };
const tuple =
  (...rules: Rule[]): Rule =>
  (x, at) => {
    if (!Array.isArray(x) || x.length !== rules.length) return `"${at}" must be a list of ${rules.length}, got ${JSON.stringify(x)}`;
    for (let i = 0; i < rules.length; i++) {
      const wrong = rules[i]!(x[i], `${at}[${i}]`);
      if (wrong !== null) return wrong;
    }
    return null;
  };
/** An object with a rule for every field of its type; those named in `optional` may be left out. */
const record =
  <T extends object>(fields: { readonly [K in keyof T]-?: Rule }, optional: readonly (keyof T & string)[] = []): Rule =>
  (x, at) => {
    if (!isObject(x)) return `"${at}" must be an object, got ${JSON.stringify(x)}`;
    const path = (k: string): string => (at === '' ? k : `${at}.${k}`);
    for (const k of Object.keys(x)) if (!(k in fields)) return `"${path(k)}" is no field of it (${Object.keys(fields).join(', ')})`;
    for (const [k, rule] of Object.entries<Rule>(fields)) {
      if (x[k] === undefined) {
        if (!(optional as readonly string[]).includes(k)) return `"${path(k)}" is missing`;
        continue;
      }
      const wrong = rule(x[k], path(k));
      if (wrong !== null) return wrong;
    }
    return null;
  };
const mapOf =
  (rule: Rule): Rule =>
  (x, at) => {
    if (!isObject(x)) return `"${at}" must be an object, got ${JSON.stringify(x)}`;
    for (const [k, v] of Object.entries(x)) {
      const wrong = rule(v, `${at}.${k}`);
      if (wrong !== null) return wrong;
    }
    return null;
  };

// ---------------------------------------------------------------------------------------------- profiles

/** Widths the wire has for each sort of channel. */
const BITS: Readonly<Record<ChannelDef['range'], readonly number[]>> = { signed: [8, 16], unsigned: [8, 16], angle: [16], flags: [8, 16, 32], dir: [32] };

const channelFields = record<ChannelDef>(
  {
    id,
    range: oneOf(Object.keys(BITS)),
    bits: oneOf([8, 16, 32]),
    rest: oneOf(['spring', 'latched']),
    unmanned: oneOf(['hold', 'neutral', 'full']),
    group: id,
    by: oneOf(['act', 'law']),
    flags: list(id, 1),
  },
  ['by', 'flags'],
);
const channel: Rule = (x, at) => {
  const wrong = channelFields(x, at);
  if (wrong !== null) return wrong;
  const c = x as ChannelDef;
  if (!BITS[c.range].includes(c.bits)) return `"${at}.bits" of a channel "${c.range}" must be ${BITS[c.range].join(' or ')}, got ${c.bits}`;
  if ((c.range === 'flags') !== (c.flags !== undefined)) return `"${at}.flags" names the bits of a channel "flags", and of no other`;
  if (c.flags && c.flags.length > c.bits) return `"${at}.flags" names ${c.flags.length} flags for ${c.bits} bits`;
  if (c.unmanned === 'full' && c.range !== 'signed' && c.range !== 'unsigned') return `"${at}.unmanned" cannot be "full" for a channel "${c.range}"`;
  return null;
};

export const profileShape: Rule = record<ControlProfile>({
  id: text,
  scheme: text,
  channels: list(channel, 1, 32),
  actions: list(
    record<ActionDef>(
      {
        id,
        does: id,
        arg: oneOf(['none', 'number', 'part', 'partNumber', 'use', 'path']),
        optional: flag,
        authority: oneOf(['station', 'craft', 'take']),
        predict: oneOf(['now', 'none']),
        params: mapOf(must((x) => typeof x === 'string' || typeof x === 'boolean' || isNumber(x), 'a string, a number or true or false')),
      },
      ['optional', 'params'],
    ),
  ),
  assist: orNull(record<NonNullable<ControlProfile['assist']>>({ law: text, levels: list(text, 1), default: text, params: mapOf(must(isNumber, 'a finite number')) }, ['params'])),
});

// ----------------------------------------------------------------------------------------------- schemes

/** Which inputs of a pad an axis is; what is not an axis is a button. */
export const PAD_AXES: Readonly<Record<Exclude<PadAxis, PadButton>, readonly string[]>> = {
  leftX: ['leftX'],
  leftY: ['leftY'],
  rightX: ['rightX'],
  rightY: ['rightY'],
  triggers: ['leftTrigger', 'rightTrigger'],
  bumpers: ['leftBumper', 'rightBumper'],
};
const PAD_BUTTONS: Readonly<Record<PadButton, true>> = {
  south: true,
  east: true,
  west: true,
  north: true,
  leftBumper: true,
  rightBumper: true,
  leftTrigger: true,
  rightTrigger: true,
  leftStickClick: true,
  rightStickClick: true,
  dpadUp: true,
  dpadDown: true,
  dpadLeft: true,
  dpadRight: true,
  start: true,
  select: true,
};

/** Whether a person can be in the mode with their own body in hand. */
const OWN_BODY: Readonly<Record<PersonMode, boolean>> = { stand: true, air: true, ladder: true, path: true, float: true, swim: true, down: true, station: false };

/** What a craft or its pilot must have for a button to be there. The hands look it up. */
export const SHOW_CONDITIONS = ['gear', 'hook', 'fold', 'suit', 'boots', 'abortable', 'stages'] as const;

const KEYS =
  /^(Key[A-Z]|Digit\d|F([1-9]|1[0-2])|Numpad(\d|Add|Subtract|Multiply|Divide|Decimal|Enter)|Arrow(Up|Down|Left|Right)|Shift(Left|Right)|Page(Up|Down)|Bracket(Left|Right)|Space|Enter|Tab|CapsLock|Backspace|Backquote|Minus|Equal|Backslash|IntlBackslash|Semicolon|Quote|Comma|Period|Slash|Insert|Delete|Home|End|Escape)$/;
// A held Control and the W of a throttle close the page: no browser lets it object.
const key = must((x) => typeof x === 'string' && KEYS.test(x), 'the KeyboardEvent.code of a key that is not the browser\'s own (Control, Alt, Meta)');
const pad = oneOf([...Object.keys(PAD_AXES), ...Object.keys(PAD_BUTTONS)]);
const button = must((x) => typeof x === 'string' && x.replace(/:hold$/, '') in PAD_BUTTONS, `a button of the pad (${Object.keys(PAD_BUTTONS).join(', ')}), or one with ":hold"`);
const throwOf = must((x) => isNumber(x) && x !== 0 && Math.abs(x) <= 1, 'a number from -1 to 1 that is not 0');
const marks: Rule = (x, at) => list(within(-1, 1), 1)(x, at) ?? ((x as number[]).some((v, i, all) => i > 0 && v <= all[i - 1]!) ? `"${at}" must go up, got ${JSON.stringify(x)}` : null);
const seconds = tuple(from0, from0);

/** The rule of a scheme with these modes. */
const schemeFields = (modes: readonly string[]): Rule => {
  const byMode =
    (rule: Rule): Rule =>
    (x, at) => {
      if (!isObject(x)) return rule(x, at);
      for (const [mode, v] of Object.entries(x)) {
        if (!modes.includes(mode)) return `"${at}.${mode}" is for a mode the scheme does not have (${modes.join(', ')})`;
        const wrong = rule(v, `${at}.${mode}`);
        if (wrong !== null) return wrong;
      }
      return null;
    };
  return record<ControlScheme>(
    {
      id: text,
      modes: list(record<ControlScheme['modes'][number]>({ id, while: list(oneOf(Object.keys(OWN_BODY).filter((m) => OWN_BODY[m as PersonMode])), 1) }, ['while']), 1),
      pointer: oneOf(['capture']),
      bind: list(
        record<Bind>(
          {
            channel: text,
            keys: byMode(list(tuple(key, throwOf), 1)),
            ramp: seconds,
            rate: over0,
            stops: marks,
            detents: marks,
            look: oneOf(['x', 'y']),
            pad: byMode(pad),
            padRate: over0,
            touch: byMode((x, at) => (Array.isArray(x) ? list(text, 1)(x, at) : text(x, at))),
            tilt: oneOf(['roll', 'pitch']),
            cone: within(0, 90),
          },
          ['keys', 'ramp', 'rate', 'stops', 'detents', 'look', 'pad', 'padRate', 'touch', 'tilt', 'cone'],
        ),
      ),
      acts: list(
        record<Act>(
          {
            act: text,
            key,
            pad: byMode(button),
            touch: byMode(text),
            on: oneOf(['press', 'release', 'hold']),
            icon: text,
            label,
            show: oneOf(SHOW_CONDITIONS),
            ring: list(tuple(key, must(isNumber, 'a finite number'), label), 1),
            sets: list(id, 1),
          },
          ['key', 'pad', 'touch', 'on', 'show', 'ring', 'sets'],
        ),
      ),
      surfaces: list(record<Surface>({ slot: text, kind: byMode(oneOf(Object.keys(SURFACE_PARTS) as SurfaceKind[])), mode: oneOf(modes), label: byMode(label) }, ['mode'])),
      strip: list(text, 0, 3),
      dial: orNull(text),
      views: list(record<ControlScheme['views'][number]>({ id: text, rig: text, mark: text }, ['mark'])),
    },
    ['pointer'],
  );
};

export const schemeShape: Rule = (x, at) => {
  const modes = isObject(x) && Array.isArray(x['modes']) ? (x['modes'] as unknown[]).flatMap((m) => (isObject(m) && typeof m['id'] === 'string' ? [m['id']] : [])) : [];
  const wrong = schemeFields(modes)(x, at);
  if (wrong !== null) return wrong;
  const s = x as ControlScheme;
  if (!s.modes.some((m) => m.while)) return null;
  const left = Object.keys(OWN_BODY).filter((m) => OWN_BODY[m as PersonMode] && !s.modes.some((o) => !o.while || o.while.includes(m as PersonMode)));
  return left.length > 0 ? `no mode is for a person in ${left.join(', ')}` : null;
};

// ------------------------------------------------------------------------------------------ people and gear

const suitShape = record<SuitDef>({
  id: text,
  kind: oneOf(['suit']),
  look: text,
  mass: over0,
  r: over0,
  h: over0,
  afloat: over0,
  step: from0,
  slope: within(0, 90),
  speed: record<SuitDef['speed']>({ walk: over0, run: over0, jump: from0, climb: over0 }),
  o2: over0,
  pack: from0,
  packAccel: from0,
  on: from0,
});
const toolShape = record<ToolDef>({ id: text, kind: oneOf(['tool']), look: text, mass: over0, runs: flag });
export const gearShape: Rule = (x, at) => {
  const kind = isObject(x) ? x['kind'] : undefined;
  if (kind === 'tool') return toolShape(x, at);
  return kind === 'suit' ? (suitShape(x, at) ?? rising(x as SuitDef, 'speed', ['walk', 'run'])) : oneOf(['suit', 'tool'])(kind, 'kind');
};

/** Numbers of a group that mean nothing in another order: who lets go above what they stand at trembles between the two. */
function rising<T extends object>(rules: T, group: keyof T & string, order: readonly string[]): string | null {
  const g = rules[group] as Record<string, number>;
  for (let i = 1; i < order.length; i++) if (g[order[i]!]! < g[order[i - 1]!]!) return `"${group}.${order[i]}" must be at least its ${order[i - 1]} ${g[order[i - 1]!]}, got ${g[order[i]!]}`;
  return null;
}

const personFields = record<PersonRules>({
  profile: text,
  size: record<PersonRules['size']>({ r: over0, h: over0, step: from0, slope: within(0, 90), mass: over0, eye: over0, afloat: over0 }),
  speed: record<PersonRules['speed']>({ walk: over0, run: over0, sprint: over0, duck: over0, jump: from0, airSteer: from0, coyote: from0, snap: from0 }),
  low: record<PersonRules['low']>({ below: from0, walk: over0, run: over0 }),
  weight: record<PersonRules['weight']>({ stand: over0, letGo: from0, upWithin: within(0, 90), upRate: over0 }),
  sway: record<PersonRules['sway']>({ lean: from0, noRun: from0, push: from0, mean: over0, downG: over0, downFor: from0, rail: from0 }),
  fall: record<PersonRules['fall']>({ fine: over0, hurt: over0, down: over0, waterTimes: over0 }),
  ladder: record<PersonRules['ladder']>({ up: over0, down: over0, slide: over0, letGoG: over0 }),
  path: record<PersonRules['path']>({ start: from0, speed: over0, hurry: over0, turning: from0 }),
  sit: mapOf(label),
  reach: record<PersonRules['reach']>({ hand: over0, slack: from0 }),
  float: record<PersonRules['float']>({ speed: over0, push: from0, near: from0, anywhere: from0 }),
  swim: record<PersonRules['swim']>({ speed: over0, accel: over0, depth: over0 }),
  tether: record<PersonRules['tether']>({ length: over0, pull: from0 }),
  edge: record<PersonRules['edge']>({ drop: from0, ahead: from0 }),
  rescue: record<PersonRules['rescue']>({ after: from0, mark: text }),
  down: record<PersonRules['down']>({ still: over0, for: from0 }),
  wake: from0,
  outOfSight: from0,
  energy: record<PersonRules['energy']>({ still: from0, walk: from0, run: from0, o2PerKJ: from0 }),
});

export const personShape: Rule = (x, at) => {
  const wrong = personFields(x, at);
  if (wrong !== null) return wrong;
  const p = x as PersonRules;
  if (p.size.eye >= p.size.h) return `"size.eye" must be under the height ${p.size.h}, got ${p.size.eye}`;
  return rising(p, 'speed', ['walk', 'run', 'sprint']) ?? rising(p, 'low', ['walk', 'run']) ?? rising(p, 'weight', ['letGo', 'stand']) ?? rising(p, 'sway', ['lean', 'noRun', 'push']) ?? rising(p, 'fall', ['fine', 'hurt', 'down']);
};
