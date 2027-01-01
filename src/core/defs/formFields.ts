/**
 * WHAT THE FILES OF A THING MUST STATE: a check per field of every list of a form, a kit, a look and a physics file. A field
 * that is stated and not named here is refused, so a misspelt optional field is an error at load and not a default in play.
 *
 * A check answers null, or a sentence that begins with the path of the field inside its entry.
 */
import type { FormDef, FormSource } from '../contracts/form';

export type Check = (x: unknown, at: string) => string | null;

export const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isNumbers = (x: unknown, n: number): x is number[] => Array.isArray(x) && x.length === n && x.every(isNumber);

const shown = (x: unknown): string => {
  const s = x === undefined ? 'nothing' : JSON.stringify(x);
  return s.length > 60 ? `${s.slice(0, 57)}...` : s;
};
export const is =
  (test: (x: unknown) => boolean, words: string): Check =>
  (x, at) =>
    test(x) ? null : `"${at}" must be ${words}, got ${shown(x)}`;
export const optional =
  (check: Check): Check =>
  (x, at) =>
    x === undefined ? null : check(x, at);
const orNull =
  (check: Check): Check =>
  (x, at) =>
    x === null ? null : check(x, at);
export const listOf =
  (check: Check, least = 0, most = Infinity): Check =>
  (x, at) => {
    if (!Array.isArray(x) || x.length < least || x.length > most) {
      return `"${at}" must be a list${least > 0 ? ` of at least ${least}` : ''}${most < Infinity ? `${least > 0 ? ' and' : ' of'} at most ${most}` : ''}, got ${Array.isArray(x) ? x.length : shown(x)}`;
    }
    for (let i = 0; i < x.length; i++) {
      const wrong = check(x[i], `${at}[${i}]`);
      if (wrong !== null) return wrong;
    }
    return null;
  };
export const record =
  (fields: Readonly<Record<string, Check>>): Check =>
  (x, at) => {
    if (!isObject(x)) return at === '' ? `must be an object, got ${shown(x)}` : `"${at}" must be an object, got ${shown(x)}`;
    const path = (k: string): string => (at === '' ? k : `${at}.${k}`);
    for (const k of Object.keys(x)) if (!Object.hasOwn(fields, k)) return `"${path(k)}" is not a field it has (${Object.keys(fields).join(', ')})`;
    for (const k of Object.keys(fields)) {
      const wrong = fields[k]!(x[k], path(k));
      if (wrong !== null) return wrong;
    }
    return null;
  };
const mapOf =
  (check: Check): Check =>
  (x, at) => {
    if (!isObject(x)) return `"${at}" must be an object, got ${shown(x)}`;
    for (const [k, v] of Object.entries(x)) {
      const wrong = check(v, `${at}.${k}`);
      if (wrong !== null) return wrong;
    }
    return null;
  };
const oneOf = (...words: readonly unknown[]): Check => is((x) => words.includes(x), `one of ${words.map((w) => JSON.stringify(w)).join(', ')}`);

export const number = is(isNumber, 'a number');
export const positive = is((x) => isNumber(x) && x > 0, 'a number over 0');
const from0 = is((x) => isNumber(x) && x >= 0, 'a number from 0');
export const share = is((x) => isNumber(x) && x >= 0 && x <= 1, 'a number from 0 to 1');
const count = is((x) => Number.isInteger(x) && (x as number) > 0, 'a whole number from 1');
const flag = is((x) => typeof x === 'boolean', 'true or false');
const yes = is((x) => x === true, 'true, or left out');
export const text = is((x) => typeof x === 'string' && x !== '', 'a word');
const word0 = is((x) => typeof x === 'string', 'a word, or empty');
/** An entry's own id. Empty, it takes the name of the use of its kit. */
const id = is((x) => typeof x === 'string' && /^([a-z][a-z0-9]*(-[a-z0-9]+)*)?$/.test(x), 'a name of small letters, digits and single dashes');
const name = is((x) => x !== '' && id(x, '') === null, 'a name of small letters, digits and single dashes');
export const vector = is((x) => isNumbers(x, 3), 'three numbers');
const direction = is((x) => isNumbers(x, 3) && x.some((c) => c !== 0), 'a direction: three numbers, not all 0');
const size3 = is((x) => isNumbers(x, 3) && x.every((c) => c > 0), 'three lengths over 0');
const size2 = is((x) => isNumbers(x, 2) && x.every((c) => c > 0), 'two lengths over 0');
const range = is((x) => isNumbers(x, 2) && x[0]! <= x[1]!, 'two numbers, the lower one first');
const quaternion = is((x) => isNumbers(x, 4) && Math.abs(x.reduce((s, c) => s + c * c, 0) - 1) < 1e-3, 'a unit quaternion, scalar last');
const curve: Check = is(
  (x) => Array.isArray(x) && x.length >= 2 && x.every((p) => isNumbers(p, 2)) && x.every((p: number[], i) => i === 0 || p[0]! > (x[i - 1] as number[])[0]!),
  'at least two [value, position] pairs, the values rising',
);
const rectangle = is((x) => isNumbers(x, 4) && x[2]! > x[0]! && x[3]! > x[1]!, 'the id of a door or a pane, or [u0, v0, u1, v1]');
const opening: Check = (x, at) => (typeof x === 'string' && x !== '' ? null : rectangle(x, at));
const pairOf = (check: Check): Check => listOf(check, 2, 2);
const when = optional(mapOf(oneOf(0, 1)));
const on = optional(text);
const contactPoint = record({ pos: vector, radius: from0, k: optional(positive), c: optional(from0), mu: optional(from0), crashTolerance: positive, crashToleranceWater: optional(positive) });
const setPoint = listOf(record({ joint: text, to: (x, at) => (typeof x === 'string' && x !== '' ? null : number(x, at)) }), 1);

const solid = { on, surface: text, zone: optional(text), hullOnly: optional(yes), when };
const SOLIDS: Readonly<Record<string, Check>> = {
  box: record({ kind: text, ...solid, at: vector, size: size3, rotDeg: optional(vector) }),
  cylinder: record({ kind: text, ...solid, at: vector, axis: direction, radius: positive, height: positive }),
  hull: record({ kind: text, ...solid, points: listOf(vector, 4, 32) }),
};
const wall = { kind: text, id, on, surface: text, zone: optional(text), thick: positive, openings: listOf(opening), at: vector };
const WALLS: Readonly<Record<string, Check>> = {
  flat: record({ ...wall, u: direction, v: direction, size: size2 }),
  drum: record({ ...wall, axis: direction, zero: direction, radius: positive, length: positive, wedges: is((x) => Number.isInteger(x) && (x as number) >= 6 && (x as number) <= 96, 'a whole number from 6 to 96') }),
  disc: record({ ...wall, out: direction, up: direction, radius: positive }),
};
/** An entry of which the word `kind` says what else it states. */
const byKind =
  (kinds: Readonly<Record<string, Check>>): Check =>
  (x, at) => {
    const kind = isObject(x) ? x['kind'] : undefined;
    if (typeof kind !== 'string' || !Object.hasOwn(kinds, kind)) return `"${at === '' ? 'kind' : `${at}.kind`}" must be one of ${Object.keys(kinds).join(', ')}, got ${shown(kind)}`;
    return kinds[kind]!(x, at);
  };

/** The lists of a form that hold entries, those a kit may bring. `walls` become solids and are in no expanded form. */
export type FormList = Exclude<{ [K in keyof FormSource]-?: NonNullable<FormSource[K]> extends readonly unknown[] ? K : never }[keyof FormSource], 'kits' | undefined>;

export const FORM_LISTS: { readonly [K in FormList]: Check } = {
  joints: record({ id: name, type: oneOf('hinge', 'slide', 'spin'), parent: word0, at: vector, axis: direction, turn: optional(quaternion), range: optional(range), channel: text, curve: optional(curve), sense: optional(oneOf('same')) }),
  solids: byKind(SOLIDS),
  walls: byKind(WALLS),
  drive: record({
    id,
    on,
    outline: listOf(vector, 3),
    holes: optional(listOf(listOf(vector, 3))),
    surface: text,
    when,
    role: optional(oneOf('landing', 'parking', 'lane', 'catapult', 'berth')),
    axis: optional(listOf(vector, 2, 16)),
    aim: optional(from0),
    glide: optional(positive),
    accepts: optional(listOf(text, 1)),
  }),
  ladders: record({ id, on, from: vector, to: vector, out: direction, rung: positive, foot: orNull(vector), head: orNull(vector) }),
  doors: record({ id, zoneA: word0, zoneB: word0, at: vector, up: direction, width: positive, height: positive, joint: orNull(text), auto: optional(flag) }),
  zones: record({ id: name, pieces: listOf(record({ at: vector, size: size3 }), 1), up: orNull(direction), volume: positive, sealed: flag, sound: text, light: text, canopy: optional(yes), when }),
  stations: record({
    id,
    eye: vector,
    look: direction,
    up: direction,
    at: vector,
    profile: orNull(text),
    helm: flag,
    straps: from0,
    hands: optional(orNull(pairOf(vector))),
    handsOn: optional(orNull(text)),
    feet: optional(orNull(pairOf(vector))),
    back: optional(number),
    pose: optional(oneOf('sit', 'stand', 'lie')),
    wear: optional(text),
    paths: listOf(record({ id: name, points: listOf(vector, 2), door: orNull(text) })),
  }),
  sockets: record({ id, at: vector, out: direction, up: optional(direction), cls: text, mates: optional(listOf(text, 1)), size: positive }),
  marks: record({ id, on, at: vector, out: optional(direction) }),
  rails: record({ id, on, points: listOf(vector, 2) }),
  uses: record({
    id,
    on,
    at: vector,
    verb: text,
    label: is((x) => typeof x === 'string' && x !== '' && x.length <= 18, 'a word of at most 18 letters'),
    reach: optional(positive),
    set: optional(setPoint),
    back: optional(record({ label: text, set: setPoint })),
    args: optional(mapOf((x, at) => (typeof x === 'string' ? null : number(x, at)))),
    needs: optional(text),
    hold: optional(from0),
  }),
  panes: record({ id, zoneA: word0, zoneB: word0, at: vector, normal: direction, up: direction, width: positive, height: positive, clear: share }),
  contactPoints: contactPoint,
};

const isWord = (x: unknown): boolean => x === null || typeof x === 'string' || typeof x === 'boolean' || isNumber(x);
const argument: Check = is((x) => isWord(x) || (Array.isArray(x) && x.every((y) => isWord(y) || (Array.isArray(y) && y.every(isWord)))), 'a number, a word, true, false, null, or a list or table of these');
export const KIT_USE = record({
  kit: name,
  as: name,
  on,
  at: optional(vector),
  rotDeg: optional(vector),
  mirror: optional(yes),
  repeat: optional(record({ count, step: vector })),
  args: optional(mapOf(argument)),
});
export const REST = mapOf(number);
export const ENVELOPE: Check = (x, at) =>
  record({ min: vector, max: vector })(x, at) ?? is((e) => (e as FormDef['envelope']).min.every((lo, i) => lo < (e as FormDef['envelope']).max[i]!), 'a box whose "min" is under its "max"')(x, at);
export const KIT = record({ id: text, params: mapOf(argument), form: optional(is(isObject, 'an object')), look: optional(listOf(is(isObject, 'an object'))) });

export const PIECE = record({
  piece: text,
  on,
  zone: optional(orNull(text)),
  at: optional(vector),
  rotDeg: optional(vector),
  mirror: optional(yes),
  repeat: optional(record({ count, step: vector })),
  materials: optional(mapOf(text)),
  material: optional(text),
  args: is(isObject, 'an object'),
});
export const LOOK = record({
  form: text,
  model: (x, at) => {
    if (isObject(x)) {
      if ('kit' in x) return record({ kit: listOf(is(isObject, 'an object')) })(x, at);
      if ('generator' in x) return record({ generator: text, params: is(isObject, 'an object') })(x, at);
      if ('baked' in x) return record({ baked: text })(x, at);
    }
    return `"${at}" must be one of { "kit": [...] }, { "generator": ..., "params": {...} } and { "baked": ... }, got ${shown(x)}`;
  },
  paint: optional((x, at) => mapOf(record({ default: text, choices: listOf(text, 1) }))(x, at) ?? is((p) => Object.keys(p as object).length <= 4, 'at most 4 slots')(x, at)),
  sounds: optional(listOf(record({ profile: text, mark: text, channels: mapOf(text) }))),
  lamps: optional(listOf(record({ mark: text, channel: text, kind: text }))),
  screens: optional(listOf(record({ mark: text, page: text }))),
  skip: optional(listOf(text)),
  walls: optional(mapOf(record({ in: text, out: text }))),
});

const extents = { r: positive, h: positive };
const inertia: Check = (x, at) => {
  const shapes: Readonly<Record<string, Check>> = {
    solidCylinder: record({ kind: text, ...extents }),
    shellCylinder: record({ kind: text, ...extents }),
    cone: record({ kind: text, ...extents }),
    sphere: record({ kind: text, r: positive }),
    box: record({ kind: text, size: size3 }),
    tensor: record({ kind: text, i: size3, yz: number }),
  };
  return byKind(shapes)(x, at);
};
export const PHYSICS = record({
  name: optional(text),
  category: optional(text),
  dryMass: positive,
  comOffset: vector,
  inertiaShape: inertia,
  crashTolerance: positive,
  joint: record({ maxAccelG: positive, maxQAlpha: optional(positive) }),
  resources: optional(listOf(record({ resource: text, capacity: from0, tankBottomY: number, tankHeight: positive, transferable: optional(flag) }))),
  aero: optional(listOf(is((x) => isObject(x) && typeof x['kind'] === 'string', 'an object with a "kind"'))),
  thermal: optional(record({ surfaces: listOf(is(isObject, 'an object')) })),
  buoyancy: optional(listOf(record({ pos: vector, radius: positive }))),
  crossfeed: optional(flag),
  // Each kind of module has its own table (./moduleKinds.ts).
  modules: listOf(is(isObject, 'an object')),
  zones: optional(
    listOf(
      record({
        id: word0,
        v0: from0,
        v1: positive,
        b: positive,
        e0: share,
        wear: positive,
        wreck: optional(positive),
        lose: oneOf('part', 'module', 'solid'),
        fail: optional(listOf(record({ module: text, at: is((x) => isNumber(x) && x >= 0.3 && x <= 1, 'a number from 0.3 to 1') }))),
      }),
    ),
  ),
});
