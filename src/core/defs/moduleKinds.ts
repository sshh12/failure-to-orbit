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
import type { ActionOf, ModuleAction, ModuleDef, ModuleDefBase, ModuleKinds, ModuleType } from '../contracts/modules';

/** What a value must be, in words, or null when it is. */
type Check = (x: unknown) => string | null;

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const holds = (is: (x: unknown) => boolean, words: string): Check => (x) => (is(x) ? null : words);

const number = holds(isNumber, 'a finite number');
const positive = holds((x) => isNumber(x) && x > 0, 'a positive number');
const over1 = holds((x) => isNumber(x) && x > 1, 'a number over 1');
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

/** What a definition of a kind must state (above). */
export interface ModuleDescription<D> {
  readonly fields: { readonly [P in Exclude<keyof D, keyof ModuleDefBase>]-?: Check };
  readonly whole?: (def: D) => string | null;
  readonly simulated?: (def: D) => unknown;
}

type ModuleKindDef<K extends ModuleType> = ModuleDescription<ModuleKinds[K]['def']> & ActionNeeds<K>;

const camera = record({ pos: vector, lookDir: direction, upDir: direction });
const envelope = record({ maxAlt: optional(number), maxMach: optional(positive), maxSpeed: optional(positive), maxQ: positive });

const pair = holds((x) => Array.isArray(x) && x.length === 2 && x.every(isNumber), 'two finite numbers');
const share = holds((x) => isNumber(x) && x >= -1 && x <= 1, 'a number from -1 to 1');
const table = listOf(pair);
/** Every value of an object is this. */
const mapOf =
  (check: Check): Check =>
  (x) => {
    if (!isObject(x)) return 'an object';
    for (const [k, v] of Object.entries(x)) {
      const words = check(v);
      if (words !== null) return words.startsWith('"') ? `"${k}.${words.slice(1)}` : `an object whose "${k}" is ${words}`;
    }
    return null;
  };
/** What a module of any kind may state. */
const base: { readonly [P in Exclude<keyof ModuleDefBase, 'type'>]-?: Check } = { id: optional(text), bind: optional(mapOf(record({ channel: text, gain: optional(number), offset: optional(number) }))) };
const needs = oneOf('oxygen', 'charge');
const zones = holds((x) => Array.isArray(x) && x.length === 2 && x.every((z) => typeof z === 'string'), 'two zones');

const MODULE_KIND_DEFS: { readonly [K in ModuleType]: ModuleKindDef<K> } = {
  command: {
    fields: {
      crewCapacity: count0,
      sas: flag,
      maxRateDegPerS: from0,
      seats: listOf(record({ id: text, pos: vector, lookDir: direction, upDir: direction }), 0),
      hatch: optional(record({ pos: vector, dir: direction })),
      profile: optional(text),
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
  fairing: { fields: { panels: count, impulse: from0, cover: optional(record({ radius: positive, yMin: number, yMax: number })) } },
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
      armed: optional(flag),
      capture: record({ range: positive, maxLateral: from0, maxAngleDeg: from0, maxRollDeg: from0, rollStepDeg: from0, minClosing: number, maxClosing: positive, maxLateralSpeed: from0, maxRateDegPerS: from0 }),
      soft: record({ frequencyHz: positive, damping: from0, maxForce: positive, maxTorque: positive, retractRate: positive, timeout: positive }),
      hard: record({ maxForce: positive, maxTorque: positive }),
      undockImpulse: from0,
      transfer: record({ crew: flag, resources: listOf(text, 0), maxRate: from0 }),
      flex: optional(record({ min: from0, max: positive, offset: from0, angleDeg: from0 })),
    },
  },
  wheels: {
    fields: {
      tyre: text,
      wheels: listOf(
        record({
          id: text,
          on: optional(text),
          at: vector,
          up: direction,
          spring: positive,
          stroke: positive,
          compress: from0,
          rebound: from0,
          preload: optional(from0),
          pair: optional(text),
          antiRoll: optional(from0),
          steer: share,
          drive: flag,
          brake: from0,
          park: flag,
        }),
      ),
      drive: optional(record({ power: positive, force: positive, topSpeed: positive, eta: fraction, mode: oneOf('open', 'locked', 'hub'), needs, burn: from0, fuel: optional(text) })),
      steer: optional(record({ max: positive, rate: positive, crab: optional(flag) })),
      lateral: positive,
      // (Laid in once the tyres are read: a file need not state it.)
      tread: optional(holds(isObject, 'what "tyre" names')),
    },
    whole: (m) => {
      const ids = new Set(m.wheels.map((w) => w.id));
      if (ids.size < m.wheels.length) return 'two of its wheels have one id';
      if (m.drive && m.drive.burn > 0 && m.drive.fuel === undefined) return 'it burns something ("burn") and names no "fuel"';
      const lone = m.wheels.find((w) => w.pair !== undefined && !ids.has(w.pair));
      return lone ? `wheel "${lone.id}" is paired with "${lone.pair}", which it does not have` : null;
    },
  },
  surface: { fields: { channel: text, rate: positive } },
  airEngine: {
    fields: {
      cycle: oneOf('jet', 'shaft'),
      at: optional(vector),
      dir: optional(direction),
      mil: positive,
      max: positive,
      idle: from0,
      milAt: fraction,
      TR: positive,
      tau: positive,
      sfc: from0,
      needs,
      fuel: optional(text),
      reverse: optional(fraction),
      nozzle: optional(record({ marks: listOf(text), throatDiameter: positive, exitDiameter: positive, pressureRatio: over1, look: text })),
    },
    whole: (m) => {
      if (m.cycle === 'jet' && !(m.at && m.dir && m.nozzle)) return 'a jet needs "at", "dir" and "nozzle"';
      if (m.cycle === 'shaft' && m.nozzle) return 'only a jet has a "nozzle"';
      if (m.nozzle && m.nozzle.exitDiameter < m.nozzle.throatDiameter) return 'the exit of a "nozzle" is not narrower than its throat';
      return m.sfc > 0 && m.fuel === undefined ? 'it burns something ("sfc") and names no "fuel"' : null;
    },
    simulated: ({ nozzle: _nozzle, ...simulated }) => simulated,
  },
  disc: { fields: { at: vector, axis: direction, radius: positive, driven: text, eta: fraction, fom: fraction, ctMax: positive, revs: positive } },
  hull: {
    fields: {
      waterline: record({ length: positive, beam: positive, draught: positive, depth: positive, cwp: fraction }),
      gm: positive,
      kg: number,
      period: record({ heave: positive, pitch: positive, roll: positive }),
      damping: record({ heave: from0, pitch: from0, roll: from0, rollWithSpeed: from0, rollQuadratic: from0 }),
      addedMass: record({ surge: from0, sway: from0, yaw: from0 }),
      yawRadius: positive,
      hullForce: record({ Yb: number, Yr: number, Nb: number, Nr: number, crossFlowCd: from0 }),
      wetted: positive,
      residuary: table,
      windArea: record({ front: from0, side: from0 }),
      columns: holds((x) => Array.isArray(x) && x.length === 2 && x.every((n) => Number.isInteger(n) && (n as number) > 0), 'two whole numbers from 1'),
    },
  },
  screw: {
    fields: { at: vector, diameter: positive, kt0: positive, kt1: from0, revsAhead: positive, revsAstern: positive, spool: positive, wake: fraction, deduction: fraction, astern: fraction, power: positive, steer: optional(record({ maxDeg: positive, rateDeg: positive })) },
  },
  rudder: { fields: { at: vector, area: positive, aspect: positive, inSlipstream: fraction, screw: optional(text), maxDeg: positive, rateDeg: positive } },
  fender: { fields: { from: text, to: text, count, k: positive, damping: from0, max: positive } },
  line: { fields: { at: text, length: positive, k: positive, max: positive } },
  hook: { fields: { at: vector, pivot: vector, speed: pair, offCentre: positive } },
  wire: { fields: { from: text, to: text, runout: positive, maxForce: positive, maxEnergy: positive, reset: from0, height: positive } },
  catapult: {
    fields: { from: text, to: text, maxAccel: positive, endSpeed: pair, maxEnergy: positive, jerkTime: positive, capture: record({ distance: positive, angleDeg: positive }), reset: from0, shield: optional(text) },
  },
  launchBar: { fields: { at: vector } },
  drive: {
    fields: {
      joint: text,
      rate: positive,
      soft: positive,
      load: optional(positive),
      stop: optional(oneOf('person')),
      needs: optional(oneOf('charge')),
      power: optional(from0),
      presets: optional(numbers),
      waits: optional(record({ equal: optional(zones), below: optional(positive), shut: optional(listOf(text)) })),
    },
  },
  latch: { fields: { at: text, on: optional(text), cls: text, reach: record({ distance: positive, angleDeg: positive, speed: positive }), load: positive } },
  pad: { fields: { at: text, on: optional(text), out: optional(pair), crash: positive } },
  stand: { fields: { gear: text, count } },
  battery: { fields: { kWh: positive } },
  generator: { fields: { source: oneOf('sun', 'steady'), kW: positive, cable: optional(flag) } },
  load: { fields: { kW: positive, shed: oneOf('garden', 'work', 'comfort', 'locks', 'light'), cable: optional(flag) } },
  air: { fields: { zone: text, supply: from0, own: from0 } },
  valve: { fields: { joint: text } },
};

const LINES = new Map<string, ModuleDescription<never>>(Object.entries(MODULE_KIND_DEFS));

/** A kind that brings its own description, for one that is not in the table. */
export function describeModuleKind(type: string, description: ModuleDescription<never>): void {
  if (LINES.has(type)) throw new Error(`module kind "${type}" is described twice`);
  LINES.set(type, description);
}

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
  const line = typeof type === 'string' ? LINES.get(type) : undefined;
  if (!isObject(module) || line === undefined) return `a module of the unknown type ${JSON.stringify(type)}`;
  const why = firstBad(module, { ...base, ...line.fields }, '') ?? line.whole?.(module as never) ?? null;
  return why === null ? null : `a "${type}" module: ${why}`;
}

/** What the saved state of a part depends on in one of its module definitions. */
export function moduleSimProjection(module: ModuleDef): unknown {
  const simulated = LINES.get(module.type)?.simulated;
  return simulated === undefined ? module : simulated(module as never);
}
