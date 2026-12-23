/**
 * WHAT A PART'S FILE MUST STATE OF EACH KIND OF MODULE, which of it is only looks, and what a stage's action needs of the
 * parts it names: one line of the table per kind (src/core/contracts/modules.ts has the types).
 *
 * `fields`: a check per required field, and per optional one `optional(...)`. A field that is stated and not named here is
 * refused, so a misspelt optional field is an error at load and not a default in flight. `whole`: what one field alone
 * cannot say. `simulated`: the module as the simulation reads it, with what is presentation left out
 * (./simProjection.ts); absent = all of it. `actions`: per action of the kind, which of its modules can do it (absent =
 * every one) and what such a module is called.
 */
import type { ActionOf, ModuleAction, ModuleDef, ModuleKinds, ModuleType } from '../contracts/modules';

/** What a value must be, in words, or null when it is. */
type Check = (x: unknown) => string | null;

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const holds = (is: (x: unknown) => boolean, words: string): Check => (x) => (is(x) ? null : words);

const number = holds(isNumber, 'a finite number');
const positive = holds((x) => isNumber(x) && x > 0, 'a positive number');
const from0 = holds((x) => isNumber(x) && x >= 0, 'a number from 0');
const fraction = holds((x) => isNumber(x) && x >= 0 && x <= 1, 'a number from 0 to 1');
const count = holds((x) => Number.isInteger(x) && (x as number) > 0, 'a whole number from 1');
const count0 = holds((x) => Number.isInteger(x) && (x as number) >= 0, 'a whole number from 0');
const flag = holds((x) => typeof x === 'boolean', 'true or false');
const text = holds((x) => typeof x === 'string' && x !== '', 'a non-empty string');
const vector = holds((x) => Array.isArray(x) && x.length === 3 && x.every(isNumber), 'three finite numbers');
const direction = holds((x) => Array.isArray(x) && x.length === 3 && x.every(isNumber) && x.some((c) => c !== 0), 'three finite numbers that are not all 0');
const oneOf = (...words: string[]): Check => holds((x) => typeof x === 'string' && words.includes(x), `one of ${words.join(', ')}`);
const orNull = (check: Check): Check => (x) => (x === null ? null : ((w) => (w === null ? null : `${w}, or null`))(check(x)));

const optional = (check: Check): Check => (x) => (x === undefined ? null : check(x));

/** The first field of `x` that is not what `fields` says, as `<path>" must be <words>, got <value>`; null = all are. */
function firstBad(x: Record<string, unknown>, fields: Readonly<Record<string, Check>>, at: string): string | null {
  for (const k of Object.keys(fields)) {
    const words = fields[k]!(x[k]);
    if (words !== null) return words.startsWith('"') ? `"${at}${k}.${words.slice(1)}` : `"${at}${k}" must be ${words}, got ${JSON.stringify(x[k])}`;
  }
  for (const k of Object.keys(x)) if (!(k in fields) && k !== 'type' && !k.startsWith('$')) return `"${at}${k}" is not a field it has`;
  return null;
}

/** An object with these fields. A fault inside it is named by its path. */
const record = (fields: Readonly<Record<string, Check>>): Check => (x) => (isObject(x) ? firstBad(x, fields, '') : 'an object');
const numbers = holds((x) => isObject(x) && Object.values(x).every(isNumber), 'an object of finite numbers');
const listOf =
  (check: Check, least = 1): Check =>
  (x) => {
    if (!Array.isArray(x) || x.length < least) return least > 0 ? 'a non-empty list' : 'a list';
    for (let i = 0; i < x.length; i++) {
      const words = check(x[i]);
      if (words !== null) return words.startsWith('"') ? `"${i}.${words.slice(1)}` : `a list whose entry ${i} is ${words}`;
    }
    return null;
  };

interface ActionNeed<D, A> {
  readonly what: string | ((action: A) => string);
  readonly by?: (def: D, action: A) => boolean;
}

type ActionNeeds<K extends ModuleType> = [ActionOf<K>] extends [never] ? unknown : { readonly actions: { readonly [A in ActionOf<K> as A['kind']]: ActionNeed<ModuleKinds[K]['def'], A> } };

type ModuleKindDef<K extends ModuleType, D = ModuleKinds[K]['def']> = {
  readonly fields: { readonly [P in Exclude<keyof D, 'type'>]-?: Check };
  readonly whole?: (def: D) => string | null;
  readonly simulated?: (def: D) => unknown;
} & ActionNeeds<K>;

const camera = record({ pos: vector, lookDir: direction, upDir: direction });
const envelope = record({ maxAlt: optional(number), maxMach: optional(positive), maxSpeed: optional(positive), maxQ: positive });

const MODULE_KIND_DEFS: { readonly [K in ModuleType]: ModuleKindDef<K> } = {
  command: {
    fields: {
      crewCapacity: count0,
      sas: flag,
      maxRateDegPerS: from0,
      seats: listOf(record({ id: text, pos: vector, lookDir: direction, upDir: direction }), 0),
      hatch: optional(record({ pos: vector, dir: direction })),
      remote: optional(flag),
      cockpit: optional(orNull(text)),
      sensorCamera: optional(camera),
    },
    // The cabin and where a camera looks are presentation; a seat's `id` and `pos` are not: the crew's g dose is taken there.
    simulated: ({ cockpit: _cockpit, sensorCamera: _sensorCamera, seats, ...simulated }) => ({ ...simulated, seats: seats.map((s) => ({ id: s.id, pos: s.pos })) }),
  },
  engine: {
    fields: {
      thrustVac: positive,
      ispVac: positive,
      ispSL: from0,
      minThrottle: fraction,
      throttleable: flag,
      spoolUp: from0,
      spoolDown: from0,
      maxIgnitions: orNull(count),
      propellants: listOf(record({ resource: text, ratio: number })),
      nozzles: listOf(record({ pos: vector, dir: direction, exitDiameter: positive, exitPressure: from0 })),
      gimbal: optional(record({ rangeDeg: from0, rateDegPerS: from0 })),
      fixedBurn: optional(record({ duration: positive })),
      chamberPressure: positive,
      plume: text,
      sound: text,
    },
    whole: (m) => {
      if (m.ispSL > m.ispVac) return `"ispSL" must be from 0 to its ispVac ${m.ispVac}, got ${m.ispSL}`;
      const sum = m.propellants.reduce((s, x) => s + x.ratio, 0);
      if (m.propellants.some((x) => !(x.ratio > 0)) || Math.abs(sum - 1) > 1e-6) return `its propellant ratios must be positive and sum to 1, got ${m.propellants.map((x) => x.ratio).join(' + ')}`;
      return null;
    },
    simulated: ({ plume: _plume, sound: _sound, ...simulated }) => simulated,
    actions: {
      igniteEngines: { what: 'an engine' },
      shutdownEngines: { what: 'an engine' },
      fireSeparationMotors: { what: 'a fixed-burn motor', by: (m) => m.fixedBurn !== undefined },
    },
  },
  rcs: {
    fields: { thrusters: listOf(record({ pos: vector, dir: direction, thrust: positive })), isp: positive, resource: text },
    actions: { enableRcs: { what: 'RCS thrusters' } },
  },
  reactionWheel: { fields: { torque: vector } },
  decoupler: { fields: { impulse: from0, separationPlaneY: number } },
  fairing: { fields: { panels: count, impulse: from0, shields: listOf(text, 0) } },
  launchClamp: { fields: {} },
  les: { fields: {} },
  legs: {
    fields: {
      legs: listOf(record({ hinge: vector, footDeployed: vector, footStowed: vector, stroke: positive, k: positive, c: from0, preload: from0 })),
      deployTime: from0,
    },
    actions: { deployLegs: { what: 'landing legs' } },
  },
  parachute: {
    fields: {
      mode: oneOf('drogue', 'main'),
      count,
      cdAFull: positive,
      reefStages: listOf(record({ fraction, duration: from0 }), 0),
      fullInflateTime: from0,
      safe: envelope,
      destroy: envelope,
      attach: vector,
      lineLength: positive,
      canopyDiameter: positive,
    },
    actions: {
      deployParachute: { what: (action) => `a ${action.mode} parachute`, by: (m, action) => m.mode === action.mode },
      cutParachute: { what: 'a parachute' },
    },
  },
  heatShield: { fields: { ablatorResource: text, area: positive, qThreshold: from0, heff: positive, conductFraction: fraction } },
  light: { fields: { params: numbers } },
  antenna: { fields: { params: numbers } },
  dockingPort: {
    fields: {
      node: text,
      portType: text,
      gender: oneOf('androgynous', 'active', 'passive'),
      capture: record({ range: positive, maxLateral: from0, maxAngleDeg: from0, maxRollDeg: from0, rollStepDeg: from0, minClosing: number, maxClosing: positive, maxLateralSpeed: from0, maxRateDegPerS: from0 }),
      soft: record({ frequencyHz: positive, damping: from0, maxForce: positive, maxTorque: positive, retractRate: positive, timeout: positive }),
      hard: record({ maxForce: positive, maxTorque: positive }),
      undockImpulse: from0,
      transfer: record({ crew: flag, resources: listOf(text, 0), maxRate: from0 }),
    },
  },
};

const isModuleType = (x: unknown): x is ModuleType => typeof x === 'string' && Object.hasOwn(MODULE_KIND_DEFS, x);

const lineOf = <K extends ModuleType>(type: K): ModuleKindDef<K> => MODULE_KIND_DEFS[type] as ModuleKindDef<K>;

const ACTION_NEEDS: ReadonlyMap<string, { type: ModuleType; need: ActionNeed<never, never> }> = new Map(
  (Object.keys(MODULE_KIND_DEFS) as ModuleType[]).flatMap((type) => {
    const line = MODULE_KIND_DEFS[type];
    return 'actions' in line ? Object.entries(line.actions).map(([kind, need]) => [kind, { type, need }] as const) : [];
  }),
);

/** What a module's own action needs on each part it names: which modules can do it and what such a one is called; null for an action no kind has. */
export function actionNeeds(action: ModuleAction): { test: (m: ModuleDef) => boolean; what: string } | null {
  const found = ACTION_NEEDS.get(action.kind);
  if (found === undefined) return null;
  const { type, need } = found;
  return { test: (m) => m.type === type && (need.by === undefined || need.by(m as never, action as never)), what: typeof need.what === 'string' ? need.what : need.what(action as never) };
}

/** What is wrong with a module as a file states it, naming its kind and field; null = nothing. */
export function moduleProblem(module: unknown): string | null {
  const type = isObject(module) ? module['type'] : undefined;
  if (!isObject(module) || !isModuleType(type)) return `a module of the unknown type ${JSON.stringify(type)}`;
  const line = lineOf(type);
  const why = firstBad(module, line.fields, '') ?? line.whole?.(module as unknown as ModuleDef & { type: typeof type }) ?? null;
  return why === null ? null : `a "${type}" module: ${why}`;
}

/** What the saved state of a part depends on in one of its module definitions. */
export function moduleSimProjection(module: ModuleDef): unknown {
  const simulated = lineOf(module.type).simulated;
  return simulated === undefined ? module : simulated(module);
}
