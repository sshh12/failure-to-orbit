/**
 * Loads data/defs/** into a DefLibrary. Platform-neutral: the caller supplies a DefSource (fetch-based in
 * the browser, fs-based in Node; see fetchSource.ts / fsSource.ts).
 *
 * Layout (paths relative to data/defs):
 *   bodies/*.json  sites/*.json  parts/*.json  assemblies/*.json  vehicles/*.json  scenarios/*.json
 *                                                                                   one definition per file; a vehicle
 *                                                                                   that `uses` assemblies is flattened
 *                                                                                   into a flat VehicleDef (assemblies.ts)
 *                                                                                   and every vehicle is held to the
 *                                                                                   structural checks (vehicleStructure.ts)
 *   rules/*.json                                                                    one UniverseRules document per file, stored as
 *                                                                                   overrides of the default document (completeRules)
 *   plans/*.json                                                                    layouts of towns and stations (plans.ts)
 * A key that starts with '$' other than "$ref" annotates a file ("$comment": JSON has no comments) and is
 * dropped: it is not part of the definition.
 *   routes/*.json  rosters/*.json  places/*.json                                    lines at sea, things that are always somewhere, places to
 *                                                                                   begin (world.ts)
 *   resources.json                                                                  array of ResourceDef
 *   surfaces.json                                                                   SurfaceLibrary (its classes an array)
 *   things/<id>/{form,physics,look}.json  kits/*.json                               a part each, with a shape one can enter, stand
 *                                                                                   on and drive, or the shape of a part of parts/;
 *                                                                                   the kits are what things share (things.ts)
 *   render/materials/*.json                                                         what looks are drawn with (materials.ts)
 *   audio/**.json  visuals/**.json  tyres/*.json                                    sections (DefLibrary.sections)
 *   controls/*.json  schemes/*.json  gear/*.json  rules/persons.json                what hands and people can do (controls.ts); the rules of
 *                                                                                   people are part of every rules document
 * Only files whose name has no extra dot segment are definitions ("earth.json" yes, "earth.atmosphere.json"
 * and "ka-lae.location.json" no): dotted files are sections pulled in through { "$ref": ... }.
 * A data table that lives beside the definitions of a directory is declared in TABLE_FILES
 * ("bodies/radii.json") and is never read as a definition; any other file of a definition directory that is
 * not a definition is an error that names the file.
 * A second root can be laid over the first (overlayDefSource): its bodies replace or add to the first's,
 * and its other files are "$ref" targets, so a staged library loads without a "$ref" leaving a defs root.
 * Every JSON file under the section directories is additionally exposed, with its $refs resolved, in
 * DefLibrary.sections under its path without the extension ("visuals/plumes", "audio/engines", ...).
 * `regions/` (bake manifests) is not loaded: only the Python bake tools read it.
 *
 * Sites (the tighten step after sub-wave 3.2): a site file states its pads in `pads`
 * (v1's single pad is refused by name), and the loader fills `location.pads` with the first pad at the
 * reference point, so every pad of a loaded site has a location (normaliseSite below).
 */
import type {
  AssemblyDef,
  BodyDef,
  DefLibrary,
  LaunchSiteDef,
  PadDef,
  PartDef,
  ResourceDef,
  ScenarioDef,
  TyreDef,
  VehicleKind,
  VehicleDef,
} from '../contracts/defs';
import type { ControlProfile, ControlScheme } from '../contracts/control';
import type { KitDef } from '../contracts/form';
import type { GearDef, PersonRules } from '../contracts/person';
import type { TownPlan } from '../contracts/townPlan';
import { DEFAULT_UNIVERSE_RULES, type PadClass, type UniverseRules } from '../contracts/net';
import { AssemblyError, checkAssemblyShape, flattenVehicle } from './assemblies';
import { checkControls, checkPersonRules } from './controls';
import { checkEarthworks, checkGround, surfaceLibrary } from './earthworks';
import { enterRules } from './enter';
import { materialLibrary, MATERIALS_DIR } from './materials';
import { moduleProblem } from './moduleKinds';
import { checkPlans } from './plans';
import { padsOf } from './sites';
import { checkKit, composeThing, ThingError, type KnownNames, type ThingFiles } from './things';
import { structuralIssues } from './vehicleStructure';
import { worldDefs, type PlaceSource, type RosterSource, type RouteSource } from './world';

export interface DefSource {
  /** All JSON file paths under the defs root, relative, forward slashes (e.g. "bodies/earth.json"). */
  list(): Promise<string[]>;
  /** Parsed JSON content, or undefined when the file does not exist. */
  read(path: string): Promise<unknown | undefined>;
  /** Told of what loads and looks like a slip, with its file: only who writes the files can say. */
  warn?(what: string): void;
}

export class DefError extends Error {
  constructor(
    public readonly file: string,
    message: string,
  ) {
    super(`${file}: ${message}`);
    this.name = 'DefError';
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function joinPath(baseFile: string, rel: string): string {
  const parts = baseFile.split('/').slice(0, -1);
  for (const seg of rel.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) throw new DefError(baseFile, `$ref "${rel}" escapes the defs root`);
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join('/');
}

/** Recursively replace { $ref, optional? } objects by the referenced file content. */
export async function resolveRefs(value: unknown, file: string, source: DefSource, depth = 0): Promise<unknown> {
  if (depth > 16) throw new DefError(file, '$ref nesting too deep (cycle?)');
  if (Array.isArray(value)) {
    return Promise.all(value.map((v) => resolveRefs(v, file, source, depth)));
  }
  if (!isObject(value)) return value;
  if (typeof value['$ref'] === 'string') {
    const target = joinPath(file, value['$ref']);
    const loaded = await source.read(target);
    if (loaded === undefined) {
      if (value['optional'] === true) return null;
      throw new DefError(file, `$ref target "${target}" not found`);
    }
    return resolveRefs(loaded, target, source, depth + 1);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    // A key that starts with '$' (other than the "$ref" form above) annotates the FILE ("$comment"): it is not part of the definition.
    if (k.startsWith('$')) continue;
    out[k] = await resolveRefs(v, file, source, depth);
  }
  return out;
}

/**
 * Data tables beside the definitions of a directory, by path under a defs root.
 * A table is not a definition and is never read as one, in the first root or in an overlay. The list is
 * the declaration: a table that is not listed here is taken for a definition and fails loudly.
 *   bodies/radii.json    mean, equatorial and polar radius of every body (the bodies generator's cross-check)
 *   rules/persons.json   no rules document: the part about people that every one of them gets (`UniverseRules.person`)
 *   rules/enter.json     the same of how people come in (`UniverseRules.enter`)
 */
export const TABLE_FILES: readonly string[] = ['bodies/radii.json', 'rules/persons.json', 'rules/enter.json'];

/** Directories of a second root that overlayDefSource lays over the first by default. */
export const OVERLAY_DIRS: readonly string[] = ['bodies'];

/**
 * A defs root with a second root laid over it (the staged bodies of data/staged over
 * data/defs until the activation step moves them).
 *
 * - Under the directories `dirs` (default: `bodies`) the overlay REPLACES OR ADDS: its files are listed
 *   with the base's, and a path that both roots have is read from the overlay.
 * - Every other file of the overlay is a "$ref" target only: it is not listed (so it is never a definition
 *   or a section), and it is read when the base has no file at that path. A staged body can therefore refer
 *   to "../terrain/<id>.terrain.json" of its own root and to "../render/<id>.surface.json" of the base alike,
 *   and no "$ref" leaves a defs root.
 * - TABLE_FILES are tables in either root.
 */
export function overlayDefSource(base: DefSource, overlay: DefSource, dirs: readonly string[] = OVERLAY_DIRS): DefSource {
  const laidOver = (path: string): boolean => dirs.some((d) => path.startsWith(`${d}/`));
  let listing: Promise<string[]> | null = null;
  return {
    list() {
      listing ??= Promise.all([base.list(), overlay.list()]).then(([b, o]) => [...new Set([...b, ...o.filter(laidOver)])].sort());
      return listing;
    },
    async read(path) {
      const [first, second] = laidOver(path) ? [overlay, base] : [base, overlay];
      const found = await first.read(path);
      return found !== undefined ? found : second.read(path);
    },
    warn: (what) => (overlay.warn ?? base.warn)?.(what),
  };
}

const isDefinitionFile = (path: string, dir: string): boolean => {
  if (!path.startsWith(`${dir}/`) || TABLE_FILES.includes(path)) return false;
  const name = path.slice(dir.length + 1);
  return !name.includes('/') && name.endsWith('.json') && name.slice(0, -5).indexOf('.') === -1;
};

async function loadDir<T extends { id: string }>(source: DefSource, files: string[], dir: string): Promise<Record<string, T>> {
  const out: Record<string, T> = {};
  for (const file of files.filter((f) => isDefinitionFile(f, dir)).sort()) {
    const raw = await source.read(file);
    const def = (await resolveRefs(raw, file, source)) as T;
    if (!isObject(def) || typeof def.id !== 'string') throw new DefError(file, 'definition must be an object with a string "id"');
    const expected = file.slice(dir.length + 1, -5);
    if (def.id !== expected) throw new DefError(file, `id "${def.id}" must equal the file name "${expected}"`);
    if (out[def.id]) throw new DefError(file, `duplicate id "${def.id}"`);
    out[def.id] = def;
  }
  return out;
}

const PAD_CLASSES: readonly PadClass[] = ['light', 'medium', 'heavy'];
const VEHICLE_KINDS: readonly VehicleKind[] = ['launcher', 'spacecraft', 'aircraft', 'ground', 'sea', 'structure'];
/** How far a pad's `offsetEnu` and its resolved coordinates may be apart: this many metres, or this share of its distance from the reference point. */
export const PAD_OFFSET_TOLERANCE_M = 20;
export const PAD_OFFSET_TOLERANCE_SHARE = 0.002;

/**
 * The characters that compose runtime ids (contracts/sim.ts, "Ids"): '/' joins a craft id and an instance
 * id into a part key, '~' separates the fields of derived vessel ids, '.' the lineage of a craft that left
 * another as a piece, '@' the origin of a re-rooted piece in its craft id (vessel codec 6: a piece is named
 * by its root part's origin and count). A vehicle id (craft ids are made from it) and a
 * part's instance id contain none.
 */
export const ID_SEPARATORS: readonly string[] = ['/', '~', '.', '@'];
/**
 * The one vehicle id that is refused whole: an assembly's vessel id is `a~<id>~<tick>`, and a piece of a
 * craft named 'a' would be `a~<name>~<count>` (the proof that no id is made twice needs it).
 */
export const RESERVED_VEHICLE_ID = 'a';
const separatorIn = (id: string): string | null => ID_SEPARATORS.find((c) => id.includes(c)) ?? null;
const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isPlace = (v: unknown): v is { latDeg: number; lonDeg: number; padElevation: number | 'terrain' } =>
  isObject(v) && isFiniteNumber(v['latDeg']) && isFiniteNumber(v['lonDeg']) && (isFiniteNumber(v['padElevation']) || v['padElevation'] === 'terrain');

function checkPad(pad: unknown, index: number, file: string, seen: Set<string>): void {
  const at = `pads[${index}]`;
  if (!isObject(pad) || typeof pad['id'] !== 'string' || pad['id'] === '') throw new DefError(file, `${at} must be an object with a non-empty string "id"`);
  const id = pad['id'];
  const bad = (what: string): never => {
    throw new DefError(file, `pad "${id}" (${at}): ${what}`);
  };
  if (seen.has(id)) bad('duplicate pad id');
  seen.add(id);
  if (typeof pad['name'] !== 'string' || pad['name'].trim() === '') bad('"name" must be a non-empty string');
  const offset = pad['offsetEnu'];
  if (!Array.isArray(offset) || offset.length !== 2 || !offset.every(isFiniteNumber)) bad('"offsetEnu" must be [east, north] in metres');
  if (!isFiniteNumber(pad['azimuthDeg'])) bad('"azimuthDeg" must be a number of degrees');
  if (!PAD_CLASSES.includes(pad['class'] as PadClass)) bad(`"class" must be one of ${PAD_CLASSES.join(', ')}`);
  // The limits are the class's (UniverseRules.pads.classLimits) unless the pad states its own.
  for (const k of ['maxLiftoffMass', 'maxDiameter']) {
    if (pad[k] !== undefined && !(isFiniteNumber(pad[k]) && pad[k] > 0)) bad(`"${k}" must be a positive finite number when present (absent = the limit of the pad's class)`);
  }
  const flat = pad['flatRadius'];
  const blend = pad['blendRadius'];
  if (!(isFiniteNumber(flat) && isFiniteNumber(blend) && flat >= 0 && blend > flat)) bad('needs 0 <= flatRadius < blendRadius');
  if (!(isFiniteNumber(pad['mountHeight']) && pad['mountHeight'] >= 0)) bad('"mountHeight" must be a number of metres from 0');
  if (pad['keepOutRadius'] !== undefined && !(isFiniteNumber(pad['keepOutRadius']) && pad['keepOutRadius'] > 0)) bad('"keepOutRadius" must be a positive number when present');
  const parking = pad['parking'];
  if (parking !== undefined) {
    const at = isObject(parking) ? parking['offsetEnu'] : null;
    if (!isObject(parking) || !Array.isArray(at) || at.length !== 2 || !at.every(isFiniteNumber) || !isFiniteNumber(parking['rowDeg'])) bad('"parking" needs "offsetEnu" ([east, north] of the pad, metres) and "rowDeg"');
    else if (!(isFiniteNumber(parking['spacing']) && parking['spacing'] > 0) || !(Number.isInteger(parking['slots']) && (parking['slots'] as number) > 0)) bad('"parking" needs a positive "spacing" (metres) and a whole number of "slots"');
  }
  if (!Array.isArray(pad['structures'])) bad('"structures" must be an array (it may be empty)');
}

/**
 * A site as the library holds it (the tighten step after sub-wave 3.2): its pad
 * list checked, and a location for every pad.
 *
 * - A site states its pads in `pads`, at least one. v1's single pad (`pad`, `padAzimuthDeg`, `structures`
 *   of the site) is no longer read: a file that states one of the three is refused by name, with or
 *   without a list (its pad is the first entry of `pads`: `flatRadius`, `blendRadius`, `mountHeight` for
 *   v1's `clampHeight`, `azimuthDeg`, `structures`).
 * - `location.pads` holds every pad afterwards: the first pad at the reference point (an entry for it in
 *   the file must equal the reference point), every other pad at the resolved coordinates the file states
 *   (the site-resolve bake tool writes them; an elevation cannot be derived from an offset).
 */
export function normaliseSite(site: LaunchSiteDef, file: string, bodyRadius?: number): void {
  const raw = site as unknown as Record<string, unknown>;
  if (!isPlace(raw['location'])) throw new DefError(file, '"location" needs latDeg, lonDeg and padElevation (metres, or "terrain")');
  for (const k of ['pad', 'padAzimuthDeg', 'structures']) {
    if (raw[k] !== undefined) throw new DefError(file, `"${k}" is the single pad of a v1 site file, which is no longer read: a site states its pads in "pads" (the single pad is the first entry)`);
  }
  const list = raw['pads'];
  if (!Array.isArray(list) || list.length === 0) throw new DefError(file, '"pads" must be a non-empty array');
  const seen = new Set<string>();
  list.forEach((p, i) => checkPad(p, i, file, seen));
  const pads = padsOf(site);
  const standing = raw['standing'];
  if (standing !== undefined && !Array.isArray(standing)) throw new DefError(file, '"standing" must be an array of { pad, vehicle }');
  for (const s of site.standing ?? []) {
    if (!pads.some((p) => p.id === s.pad)) throw new DefError(file, `"standing" names the pad "${s.pad}", which the site does not have`);
  }
  const stated = (raw['location'] as Record<string, unknown>)['pads'];
  if (stated !== undefined && !isObject(stated)) throw new DefError(file, '"location.pads" must be an object: pad id -> latDeg, lonDeg, padElevation');
  const resolved = (site.location.pads ??= {});
  for (const id of Object.keys(resolved)) {
    if (!pads.some((p) => p.id === id)) throw new DefError(file, `location.pads names "${id}", which is not a pad of the site (pads: ${pads.map((p) => p.id).join(', ')})`);
    if (!isPlace(resolved[id])) throw new DefError(file, `location.pads["${id}"] needs latDeg, lonDeg and padElevation (metres, or "terrain")`);
  }
  const reference = { latDeg: site.location.latDeg, lonDeg: site.location.lonDeg, padElevation: site.location.padElevation };
  const firstId = pads[0]!.id;
  const firstAt = resolved[firstId];
  if (firstAt === undefined) resolved[firstId] = reference;
  else if (firstAt.latDeg !== reference.latDeg || firstAt.lonDeg !== reference.lonDeg || firstAt.padElevation !== reference.padElevation) {
    throw new DefError(file, `location.pads["${firstId}"] differs from the reference point: the reference point of a site is the location of its first pad`);
  }
  for (const p of pads.slice(1)) {
    if (resolved[p.id] === undefined) throw new DefError(file, `pad "${p.id}" has no resolved coordinates (location.pads["${p.id}"]: latDeg, lonDeg, padElevation, written by the site-resolve bake tool)`);
  }
  // A pad's place is stated twice: as metres east and north of the reference point (`offsetEnu`) and as
  // its resolved coordinates. The two must be one place, to the rounding of the offset and of a flat
  // map over a few kilometres (PAD_OFFSET_TOLERANCE_M, or PAD_OFFSET_TOLERANCE_SHARE of the distance).
  if (bodyRadius !== undefined && bodyRadius > 0) {
    const rad = Math.PI / 180;
    for (const p of pads) {
      const at = resolved[p.id]!;
      const east = (at.lonDeg - reference.lonDeg) * rad * Math.cos(reference.latDeg * rad) * bodyRadius;
      const north = (at.latDeg - reference.latDeg) * rad * bodyRadius;
      const apart = Math.hypot(east - p.offsetEnu[0], north - p.offsetEnu[1]);
      const allowed = Math.max(PAD_OFFSET_TOLERANCE_M, PAD_OFFSET_TOLERANCE_SHARE * Math.hypot(east, north));
      if (!(apart <= allowed)) {
        throw new DefError(file, `pad "${p.id}": offsetEnu [${p.offsetEnu[0]}, ${p.offsetEnu[1]}] and its resolved coordinates (${east.toFixed(1)} m east, ${north.toFixed(1)} m north of the reference point) are ${apart.toFixed(1)} m apart (allowed ${allowed.toFixed(1)} m): one place is stated twice and the two disagree`);
      }
    }
  }
}

/** What a pad class takes: both limits positive finite numbers, for each of the three classes. */
function checkClassLimits(value: unknown, file: string, at: string): void {
  if (!isObject(value)) throw new DefError(file, `"${at}" must be an object: pad class -> maxLiftoffMass, maxDiameter`);
  for (const k of Object.keys(value)) if (!PAD_CLASSES.includes(k as PadClass)) throw new DefError(file, `"${at}.${k}" is not a pad class (${PAD_CLASSES.join(', ')})`);
  for (const c of PAD_CLASSES) {
    const limits = value[c];
    if (!isObject(limits)) throw new DefError(file, `"${at}.${c}" is missing (every class has its limits)`);
    for (const k of ['maxLiftoffMass', 'maxDiameter']) {
      if (!(isFiniteNumber(limits[k]) && limits[k] > 0)) throw new DefError(file, `"${at}.${c}.${k}" must be a positive finite number, got ${JSON.stringify(limits[k])}`);
    }
    for (const k of Object.keys(limits)) if (k !== 'maxLiftoffMass' && k !== 'maxDiameter') throw new DefError(file, `"${at}.${c}.${k}" is not a limit of a pad class`);
  }
}

/**
 * Fields of UniverseRules with a check of their own, by path. Such a field is stated WHOLE by a file that
 * states it (it replaces the default's value instead of being laid over it field by field) and is held to
 * its check, not to the shape of the default's value. The table is asked first, whether or not the
 * default document states the field: the class limits were optional in the contract until the lead moved
 * their default into the document, and a file that states them is read the same way before and after.
 */
const RULE_FIELD_CHECKS: Readonly<Record<string, (value: unknown, file: string, at: string) => void>> = {
  'pads.classLimits': checkClassLimits,
};

/** One value of a rules document against the default's value at the same place. */
function checkRuleValue(value: unknown, model: unknown, file: string, at: string): void {
  if (Array.isArray(model)) {
    if (!Array.isArray(value)) throw new DefError(file, `"${at}" must be an array`);
  } else if (typeof model === 'number') {
    if (!isFiniteNumber(value)) throw new DefError(file, `"${at}" must be a finite number, got ${JSON.stringify(value)}`);
  } else if (typeof model === 'boolean') {
    if (typeof value !== 'boolean') throw new DefError(file, `"${at}" must be true or false, got ${JSON.stringify(value)}`);
  } else if (model === null) {
    if (value !== null && !isFiniteNumber(value)) throw new DefError(file, `"${at}" must be a finite number or null, got ${JSON.stringify(value)}`);
  } else if (typeof model === 'string' && typeof value !== 'string' && !Array.isArray(value)) {
    throw new DefError(file, `"${at}" must be a string or a list, got ${JSON.stringify(value)}`);
  }
}

/**
 * The complete rules document a rules FILE stands for (contracts/net.ts, `UniverseRules`). A file is stored
 * as OVERRIDES of the default document: it states its id, its version and the fields in which it differs,
 * and the library holds the default with the file's values over it. A field the contract gains is
 * therefore the default's value in every document without a change to a file. A file may state only
 * fields of UniverseRules: anything else is refused by its path (a mistyped name would otherwise be a
 * silent default).
 */
export function completeRules(stated: unknown, file: string): UniverseRules {
  if (!isObject(stated)) throw new DefError(file, 'a rules file must be an object');
  if (typeof stated['id'] !== 'string' || stated['id'] === '') throw new DefError(file, '"id" must be a non-empty string (the file name)');
  if (!Number.isInteger(stated['version']) || (stated['version'] as number) < 1) throw new DefError(file, `"version" must be an integer from 1, got ${String(stated['version'])}`);
  const doc = JSON.parse(JSON.stringify(DEFAULT_UNIVERSE_RULES)) as Record<string, unknown>;
  const overlay = (target: Record<string, unknown>, value: Record<string, unknown>, model: Record<string, unknown>, at: string): void => {
    for (const k of Object.keys(value)) {
      const path = at === '' ? k : `${at}.${k}`;
      const own = RULE_FIELD_CHECKS[path];
      if (own) {
        own(value[k], file, path);
        target[k] = value[k];
      } else if (!(k in model)) {
        throw new DefError(file, `"${path}" is not a field of UniverseRules`);
      } else if (isObject(model[k])) {
        if (!isObject(value[k])) throw new DefError(file, `"${path}" must be an object`);
        overlay(target[k] as Record<string, unknown>, value[k], model[k], path);
      } else {
        checkRuleValue(value[k], model[k], file, path);
        target[k] = value[k];
      }
    }
  };
  overlay(doc, stated, JSON.parse(JSON.stringify(DEFAULT_UNIVERSE_RULES)) as Record<string, unknown>, '');
  return doc as unknown as UniverseRules;
}

/**
 * A COMPLETE rules document (as the library holds it, or as a test builds one): every field of the
 * contract's default document and nothing else, a finite number wherever the default has a number, a
 * field with a check of its own (RULE_FIELD_CHECKS) held to that check, and a version from 1.
 */
export function validateRules(doc: UniverseRules, file: string): void {
  const walk = (value: unknown, model: unknown, at: string): void => {
    if (isObject(model)) {
      if (!isObject(value)) throw new DefError(file, `"${at}" must be an object`);
      const path = (k: string): string => (at === '' ? k : `${at}.${k}`);
      for (const k of Object.keys(model)) {
        if (!(k in value)) throw new DefError(file, `"${path(k)}" is missing from the complete document`);
        const own = RULE_FIELD_CHECKS[path(k)];
        if (own) own(value[k], file, path(k));
        else walk(value[k], model[k], path(k));
      }
      for (const k of Object.keys(value)) {
        if (k in model || path(k) === 'person' || path(k) === 'enter') continue;
        const own = RULE_FIELD_CHECKS[path(k)];
        if (!own) throw new DefError(file, `"${path(k)}" is not a field of UniverseRules`);
        own(value[k], file, path(k));
      }
    } else checkRuleValue(value, model, file, at);
  };
  walk(doc, DEFAULT_UNIVERSE_RULES, '');
  if (!Number.isInteger(doc.version) || doc.version < 1) throw new DefError(file, `"version" must be an integer from 1, got ${String(doc.version)}`);
}

/** Structural cross-reference checks shared by every consumer. Deeper physical validation lives with each owner. */
/**
 * A body's deck and rings: a deck only on a body with `surface: 'none'`, rings render data only on
 * a body with rings; every field what the giants feature relies on. (A body with `surface: 'none'` and no deck is
 * the giants feature's to say: it draws no deck for it and reports the error.)
 */
function validateDeckAndRings(b: BodyDef): void {
  const file = `bodies/${b.id}.json`;
  const fail = (what: string): never => {
    throw new DefError(file, what);
  };
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  // (A test library may leave a body's render section out.)
  const render = b.render as BodyDef['render'] | undefined;
  const deck = render?.deck;
  if (deck) {
    if (b.surface !== 'none') fail("render.deck is for a body with surface 'none'");
    if (typeof deck.maps !== 'string' || typeof deck.map !== 'string') fail('render.deck.maps and .map must name a descriptor and a map in it');
    const w = deck.zonalWind;
    if (!w || (w.latitude !== 'planetographic' && w.latitude !== 'planetocentric')) fail('render.deck.zonalWind.latitude must be "planetographic" or "planetocentric"');
    const lat = w.latitudeDeg;
    const u = w.eastwardMps;
    if (!Array.isArray(lat) || !Array.isArray(u) || lat.length < 2 || lat.length !== u.length || !lat.every(finite) || !u.every(finite)) fail('render.deck.zonalWind: latitudeDeg and eastwardMps must be equally long lists of numbers');
    if (lat[0] !== -90 || lat[lat.length - 1] !== 90) fail('render.deck.zonalWind.latitudeDeg must run from -90 to 90');
    for (let i = 1; i < lat.length; i++) if (!(lat[i]! > lat[i - 1]!)) fail('render.deck.zonalWind.latitudeDeg must increase');
    if (u[0] !== 0 || u[u.length - 1] !== 0) fail('render.deck.zonalWind: the wind must be 0 at the poles');
    if (!finite(deck.flowPeriodHours) || deck.flowPeriodHours <= 0) fail('render.deck.flowPeriodHours must be a positive number');
    const p = deck.photometry;
    if (!p || !Array.isArray(p.discCentreIF) || p.discCentreIF.length !== 3 || !p.discCentreIF.every((v) => finite(v) && v > 0 && v < 1)) fail('render.deck.photometry.discCentreIF must be three I/F values in (0, 1)');
    if (!finite(p.albedoCeiling) || !(p.albedoCeiling > 0 && p.albedoCeiling < 1)) fail('render.deck.photometry.albedoCeiling must lie in (0, 1)');
    const un = p.unprint;
    if (!un || typeof un !== 'object') fail('render.deck.photometry.unprint (the map un-printed: channels, beltZone, zoneRedOverGreen) is required');
    if (un.channels !== 'rgb' && un.channels !== 'luminance') fail('render.deck.photometry.unprint.channels must be "rgb" or "luminance"');
    if (un.beltZone !== null && (!Array.isArray(un.beltZone) || un.beltZone.length !== 3 || !un.beltZone.every((v) => finite(v) && v > 0 && v <= 1))) fail('render.deck.photometry.unprint.beltZone must be null or three ratios in (0, 1]');
    if (un.zoneRedOverGreen !== null && (!finite(un.zoneRedOverGreen) || un.zoneRedOverGreen <= 0)) fail('render.deck.photometry.unprint.zoneRedOverGreen must be null or a positive number');
    if (un.whiteClouds !== null && (!finite(un.whiteClouds) || un.whiteClouds <= 1)) fail('render.deck.photometry.unprint.whiteClouds must be null or a number over 1');
    if (un.maxBlueOverRed !== null && (!finite(un.maxBlueOverRed) || un.maxBlueOverRed <= 0)) fail('render.deck.photometry.unprint.maxBlueOverRed must be null or a positive number');
    if (!Array.isArray(p.multipleScatteringIF) || p.multipleScatteringIF.length !== 3 || !p.multipleScatteringIF.every((v) => finite(v) && v >= 0 && v < 1)) fail('render.deck.photometry.multipleScatteringIF must be three I/F values in [0, 1)');
    const d = deck.detail;
    if (!d || typeof d !== 'object') fail('render.deck.detail (the deck\'s weather below its map) is required');
    if (!finite(d.resolvedKm) || d.resolvedKm <= 0) fail('render.deck.detail.resolvedKm must be a positive number (km)');
    // (Round 5, ruling A of planet-render-3: its wavelength at most four of the map's texels - the giants feature checks that against the map.)
    if (!finite(d.largestKm) || d.largestKm <= 0) fail('render.deck.detail.largestKm must be a positive number of km');
    if (!finite(d.share) || d.share < 0 || d.share > 2) fail('render.deck.detail.share must lie in [0, 2]');
    if (!finite(d.calm) || d.calm < 0 || d.calm > 1) fail('render.deck.detail.calm must lie in [0, 1]');
    if (!finite(d.turnoverHours) || d.turnoverHours <= 0) fail('render.deck.detail.turnoverHours must be a positive number of hours');
    if (!finite(d.relief) || d.relief < 0 || d.relief > 1) fail('render.deck.detail.relief must lie in [0, 1]');
    if (!Number.isInteger(d.seed) || d.seed < 0) fail('render.deck.detail.seed must be an integer >= 0');
    const vx = d.vortices;
    if (!vx || !Array.isArray(vx.named) || !Array.isArray(vx.bands)) fail('render.deck.detail.vortices needs the lists named and bands');
    for (const n of vx.named) {
      if (typeof n.name !== 'string' || !finite(n.latDeg) || Math.abs(n.latDeg) >= 90 || !finite(n.lonDeg) || !Array.isArray(n.semiAxesKm) || n.semiAxesKm.length !== 2 || !n.semiAxesKm.every((v) => finite(v) && v > 0) || !finite(n.turns)) fail('render.deck.detail.vortices.named: each needs a name, latDeg in (-90, 90), lonDeg, two positive semiAxesKm and turns');
    }
    for (const b of vx.bands) {
      if (!finite(b.latDeg) || Math.abs(b.latDeg) >= 90 || !Number.isInteger(b.count) || b.count < 0 || !Array.isArray(b.radiusKm) || b.radiusKm.length !== 2 || !(b.radiusKm[0]! > 0 && b.radiusKm[1]! >= b.radiusKm[0]!) || !finite(b.aspect) || b.aspect <= 0 || !finite(b.turns) || (b.core !== 'light' && b.core !== 'red')) fail('render.deck.detail.vortices.bands: each needs latDeg in (-90, 90), an integer count >= 0, radiusKm [min, max] > 0, aspect > 0, turns, core "light" or "red"');
    }
  }
  const rings = render?.rings;
  if (rings) {
    if ((b.rings?.length ?? 0) === 0) fail('render.rings on a body without rings');
    if (typeof rings.maps !== 'string' || typeof rings.map !== 'string') fail('render.rings.maps and .map must name a descriptor and a strip in it');
    const ph = rings.phase;
    if (!ph || !finite(ph.backwardG) || ph.backwardG <= -1 || ph.backwardG > 0) fail('render.rings.phase.backwardG must lie in (-1, 0]');
    if (!finite(ph.forwardG) || ph.forwardG < 0 || ph.forwardG >= 1) fail('render.rings.phase.forwardG must lie in [0, 1)');
    if (!finite(ph.forwardShare) || ph.forwardShare < 0 || ph.forwardShare > 1) fail('render.rings.phase.forwardShare must lie in [0, 1]');
    const t = rings.opticalDepth;
    if (!Array.isArray(t) || t.length < 2 || (t.length & (t.length - 1)) !== 0 || !t.every((v) => finite(v) && v >= 0)) fail('render.rings.opticalDepth must be a power-of-two number of optical depths >= 0');
    const ph2 = rings.photometry;
    if (!ph2 || typeof ph2 !== 'object') fail('render.rings.photometry (the rings\' I/F by region) is required');
    if (!finite(ph2.phaseDeg) || !Array.isArray(ph2.elevationsDeg) || ph2.elevationsDeg.length === 0 || !ph2.elevationsDeg.every((e) => finite(e) && e > 0 && e <= 90)) fail('render.rings.photometry needs phaseDeg and elevationsDeg in (0, 90]');
    if (!finite(ph2.tauExponent) || ph2.tauExponent < 0 || ph2.tauExponent > 1) fail('render.rings.photometry.tauExponent must lie in [0, 1]');
    if (!Array.isArray(ph2.regions) || ph2.regions.length === 0) fail('render.rings.photometry.regions are required');
    for (const g of ph2.regions) {
      if (typeof g.name !== 'string' || !finite(g.fromKm) || !finite(g.toKm) || !(g.toKm > g.fromKm)) fail('render.rings.photometry: a region needs a name and fromKm < toKm');
      if (g.iF) {
        if (!Array.isArray(g.iF) || g.iF.length !== ph2.elevationsDeg.length || !g.iF.every((v) => Array.isArray(v) && v.length === 3 && v.every((x) => finite(x) && x > 0 && x < 1))) fail(`render.rings.photometry: region ${g.name}: iF must hold one I/F triple per elevation`);
      } else if (!g.scaleOf || typeof g.scaleOf.region !== 'string' || !finite(g.scaleOf.factor) || g.scaleOf.factor <= 0) fail(`render.rings.photometry: region ${g.name}: iF or scaleOf is required`);
    }
    const lit = rings.litIF;
    if (!Array.isArray(lit) || lit.length !== t.length || !lit.every((v) => Array.isArray(v) && v.length === 3 && v.every((x) => finite(x) && x >= 0))) fail('render.rings.litIF (the body generator\'s table) must hold one I/F triple (>= 0) per entry of opticalDepth');
  }
}

export function validateLibrary(lib: DefLibrary): void {
  const bodyIds = Object.keys(lib.bodies);
  const roots = bodyIds.filter((id) => lib.bodies[id]!.parent === null);
  if (roots.length !== 1) throw new DefError('bodies', `expected exactly one root body, found ${roots.length}`);
  for (const b of Object.values(lib.bodies)) {
    if (b.parent !== null && !lib.bodies[b.parent]) throw new DefError(`bodies/${b.id}.json`, `unknown parent "${b.parent}"`);
    if (!(b.mu > 0) || !(b.radius > 0)) throw new DefError(`bodies/${b.id}.json`, 'mu and radius must be positive');
    if (b.parent !== null && b.orbit === null) throw new DefError(`bodies/${b.id}.json`, 'non-root body needs an orbit');
    validateDeckAndRings(b);
    const bad = (what: string): never => {
      throw new DefError(`bodies/${b.id}.json`, what);
    };
    if (b.terrain?.ground) checkGround(b.terrain.ground, lib.surfaces, bad);
    for (const m of b.terrain?.modifiers ?? []) if (m.kind === 'earthworks') checkEarthworks(m.works, lib.surfaces, bad);
  }
  for (const s of Object.values(lib.sites)) {
    if (!lib.bodies[s.bodyId]) throw new DefError(`sites/${s.id}.json`, `unknown body "${s.bodyId}"`);
    if (s.earthworks) {
      checkEarthworks(s.earthworks, lib.surfaces, (what) => {
        throw new DefError(`sites/${s.id}.json`, what);
      });
    }
    for (const p of padsOf(s)) {
      if (!p.earthworks) continue;
      checkEarthworks(p.earthworks, lib.surfaces, (what) => {
        throw new DefError(`sites/${s.id}.json`, `pad "${p.id}": ${what}`);
      });
    }
  }
  for (const r of Object.values(lib.rules ?? {})) validateRules(r, `rules/${r.id}.json`);
  checkControls(lib, (file, what) => {
    throw new DefError(file, what);
  });
  for (const p of Object.values(lib.parts)) {
    const file = `parts/${p.id}.json`;
    // Numbers a flight rests on: positive and finite where a zero or a negative is nonsense.
    if (!(isFiniteNumber(p.dryMass) && p.dryMass > 0)) throw new DefError(file, `"dryMass" must be a positive number of kg, got ${String(p.dryMass)}`);
    for (const m of p.modules) if (m.type === 'command' && m.profile !== undefined && !lib.controls?.[m.profile]) throw new DefError(file, `"profile" names the unknown control profile "${m.profile}"`);
    for (const r of p.resources ?? []) {
      if (!lib.resources[r.resource]) throw new DefError(file, `unknown resource "${r.resource}"`);
      if (!(isFiniteNumber(r.capacity) && r.capacity >= 0)) throw new DefError(file, `the capacity of "${r.resource}" must be a number of kg from 0, got ${String(r.capacity)}`);
    }
    for (const m of p.modules ?? []) {
      const problem = moduleProblem(m);
      if (problem !== null) throw new DefError(file, problem);
    }
  }
  for (const site of Object.values(lib.sites)) {
    for (const s of site.standing ?? []) if (!lib.vehicles[s.vehicle]) throw new DefError(`sites/${site.id}.json`, `"standing" names the unknown vehicle "${s.vehicle}"`);
  }
  for (const v of Object.values(lib.vehicles)) {
    if (!VEHICLE_KINDS.includes(v.kind)) throw new DefError(`vehicles/${v.id}.json`, `"kind" must be one of ${VEHICLE_KINDS.join(', ')}`);
    const ids = new Set<string>();
    const inVehicleId = separatorIn(v.id);
    if (inVehicleId !== null) throw new DefError(`vehicles/${v.id}.json`, `the vehicle id contains '${inVehicleId}', which composes runtime ids (craft ids are made from vehicle ids)`);
    if (v.id === RESERVED_VEHICLE_ID) throw new DefError(`vehicles/${v.id}.json`, `the vehicle id '${RESERVED_VEHICLE_ID}' is the prefix of an assembly's vessel id and is not a vehicle's`);
    for (const p of v.parts) {
      const inPartId = typeof p.id === 'string' ? separatorIn(p.id) : null;
      if (inPartId !== null) throw new DefError(`vehicles/${v.id}.json`, `part instance id "${p.id}" contains '${inPartId}', which composes runtime ids ('/' the part key, '~' derived vessel ids, '.' the lineage of a piece)`);
      if (!lib.parts[p.def]) throw new DefError(`vehicles/${v.id}.json`, `part "${p.id}" uses unknown def "${p.def}"`);
      if (ids.has(p.id)) throw new DefError(`vehicles/${v.id}.json`, `duplicate part instance id "${p.id}"`);
      ids.add(p.id);
    }
    for (const p of v.parts) {
      if (p.parent !== null && !ids.has(p.parent)) throw new DefError(`vehicles/${v.id}.json`, `part "${p.id}" has unknown parent "${p.parent}"`);
    }
    // The structural checks (src/core/defs/vehicleStructure.ts): one root, reachability, node kinds and
    // occupancy, declared stage groups, actions on parts with the module they need, a command part.
    const found = structuralIssues(lib.parts, v).filter((i) => i.severity === 'error');
    if (found.length > 0) {
      const more = found.length > 1 ? ` (and ${found.length - 1} more: ${[...new Set(found.slice(1).map((i) => i.code))].join(', ')})` : '';
      throw new DefError(`vehicles/${v.id}.json`, `${found[0]!.message}${more}`);
    }
  }
  for (const s of Object.values(lib.scenarios)) {
    const file = `scenarios/${s.id}.json`;
    if (!lib.vehicles[s.vehicle]) throw new DefError(file, `unknown vehicle "${s.vehicle}"`);
    const site = lib.sites[s.site];
    if (!site) throw new DefError(file, `unknown site "${s.site}"`);
    const pad: unknown = s.pad;
    if (pad !== undefined && (typeof pad !== 'string' || !padsOf(site).some((p) => p.id === pad))) {
      throw new DefError(file, `unknown pad ${JSON.stringify(pad)} of site "${s.site}" (pads: ${padsOf(site).map((p) => p.id).join(', ')})`);
    }
    // The start is one of the contract's kinds. A scenario that enters no craft ('none': the universe with nobody
    // in it) has no craft to describe: no stage fired, no resource amounts, no objectives (they ride on a spawn).
    const kind: unknown = (s.start as { kind?: unknown } | undefined)?.kind;
    if (kind !== 'pad' && kind !== 'orbit' && kind !== 'landed' && kind !== 'state' && kind !== 'none') {
      throw new DefError(file, `"start.kind" must be one of pad, orbit, landed, state, none; got ${JSON.stringify(kind)}`);
    }
    if (kind === 'none') {
      const what = "a start of kind 'none' enters no craft";
      if (s.stagesAlreadyFired !== 0) throw new DefError(file, `${what}: "stagesAlreadyFired" must be 0, got ${String(s.stagesAlreadyFired)}`);
      if (s.resources !== undefined) throw new DefError(file, `${what}: "resources" must be absent`);
      if (Array.isArray(s.milestones) && s.milestones.length > 0) throw new DefError(file, `${what}: "milestones" must be empty (the objectives of a craft ride on its spawn)`);
    }
    if (s.target !== null && !lib.bodies[s.target]) throw new DefError(file, `unknown target "${s.target}"`);
    if (s.suggestedLanding && !lib.bodies[s.suggestedLanding.bodyId]) throw new DefError(file, `unknown landing body "${s.suggestedLanding.bodyId}"`);
    if (s.resources !== undefined) {
      if (!isObject(s.resources)) throw new DefError(file, '"resources" must be an object: part instance id -> resource id -> kg');
      const vehicle = lib.vehicles[s.vehicle]!;
      for (const [partId, amounts] of Object.entries(s.resources as Record<string, unknown>)) {
        const placement = vehicle.parts.find((p) => p.id === partId);
        if (!placement) throw new DefError(file, `resources: vehicle "${s.vehicle}" has no part "${partId}"`);
        if (!isObject(amounts)) throw new DefError(file, `resources of part "${partId}" must be an object: resource id -> kg`);
        const tanks = lib.parts[placement.def]!.resources ?? [];
        for (const [resource, kg] of Object.entries(amounts)) {
          const tank = tanks.find((t) => t.resource === resource);
          if (!tank) throw new DefError(file, `resources: part "${partId}" (${placement.def}) holds no "${resource}"`);
          // Amounts captured from a flight may sit a rounding error above the capacity.
          if (typeof kg !== 'number' || !Number.isFinite(kg) || kg < 0 || kg > tank.capacity * (1 + 1e-6)) {
            throw new DefError(file, `resources: "${resource}" of part "${partId}" must be a number of kg from 0 to its capacity ${tank.capacity}, got ${String(kg)}`);
          }
        }
      }
    }
    if (!Array.isArray(s.milestones)) throw new DefError(file, '"milestones" must be an array (it may be empty)');
    const seen = new Set<string>();
    for (const m of s.milestones) {
      if (typeof m.id !== 'string' || m.id === '') throw new DefError(file, 'every milestone needs a non-empty string id');
      if (seen.has(m.id)) throw new DefError(file, `duplicate milestone id "${m.id}"`);
      if (!isObject(m.trigger) || typeof m.trigger.kind !== 'string') throw new DefError(file, `milestone "${m.id}" needs a trigger with a kind`);
      // What the HUD announces: optional, and a real title when it is there.
      const title: unknown = m.title;
      if (title !== undefined && (typeof title !== 'string' || title.trim() === '')) throw new DefError(file, `milestone "${m.id}": "title" must be a non-empty string when present`);
      const bodyId = (m.trigger as { bodyId?: unknown }).bodyId;
      if (bodyId !== undefined && (typeof bodyId !== 'string' || !lib.bodies[bodyId])) throw new DefError(file, `milestone "${m.id}" refers to unknown body "${String(bodyId)}"`);
      for (const dep of m.after ?? []) {
        if (!seen.has(dep)) throw new DefError(file, `milestone "${m.id}" must be listed after its prerequisite "${dep}"`);
      }
      seen.add(m.id);
    }
  }
}

/** Directories whose JSON files are exposed as DefLibrary.sections. */
export const SECTION_DIRS = ['audio', 'visuals', 'tyres'] as const;

/** A section by key (path under data/defs without ".json"); throws a DefError naming the file when absent. */
export function getSection<T>(lib: DefLibrary, key: string): T {
  if (!(key in lib.sections)) throw new DefError(`${key}.json`, 'section file not found under data/defs');
  return lib.sections[key] as T;
}

/** All sections whose key starts with `prefix` (e.g. "visuals/cockpits/"), keyed by the remainder of the key. */
export function listSections<T>(lib: DefLibrary, prefix: string): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(lib.sections).sort()) {
    if (key.startsWith(prefix)) out[key.slice(prefix.length)] = lib.sections[key] as T;
  }
  return out;
}

/** A thing's fault, or a kit's or a material's, as the loader's. */
function asDefError<T>(make: () => T): T {
  try {
    return make();
  } catch (e) {
    if (e instanceof ThingError) throw new DefError(e.file, e.what);
    throw e;
  }
}

const THING_FILES = ['form', 'physics', 'look'] as const;

/**
 * The parts with those of data/defs/things among them. A table that nobody has written yet (`controls/`, the lamps, the rooms' and
 * sources' sounds) is not held against a thing that names an entry of it.
 */
async function withThings(source: DefSource, files: string[], parts: Record<string, PartDef>, tables: Pick<KnownNames, 'surfaces' | 'resources' | 'materials'>): Promise<Record<string, PartDef>> {
  const read = async (file: string): Promise<unknown> => resolveRefs(await source.read(file), file, source);
  const kits = await loadDir<KitDef>(source, files, 'kits');
  for (const kit of Object.values(kits)) asDefError(() => checkKit(kit));
  const things: Record<string, ThingFiles> = {};
  for (const file of files.filter((f) => f.startsWith('things/'))) {
    const [, id, name, ...deeper] = file.split('/');
    const what = THING_FILES.find((n) => name === `${n}.json`);
    if (id && name && deeper.length === 0 && name.slice(0, -5).includes('.')) continue; // A piece some file refers to.
    if (!id || what === undefined || deeper.length > 0) throw new DefError(file, `a thing is a folder with ${THING_FILES.map((n) => `${n}.json`).join(', ')}`);
    (things[id] ??= {})[what] = await read(file);
  }
  const idsIn = (dir: string): ReadonlySet<string> | undefined => {
    const ids = files.filter((f) => isDefinitionFile(f, dir)).map((f) => f.slice(dir.length + 1, -5));
    return ids.length > 0 ? new Set(ids) : undefined;
  };
  const lamps = await source.read('render/lamps.json');
  const known: KnownNames = {
    ...tables,
    profiles: idsIn('controls'),
    rooms: idsIn('audio/rooms'),
    sounds: idsIn('audio/sources'),
    tyres: idsIn('tyres'),
    lamps: Array.isArray(lamps) ? new Set((lamps as { id: string }[]).map((l) => l.id)) : undefined,
  };
  const out = { ...parts };
  for (const id of Object.keys(things).sort()) out[id] = asDefError(() => composeThing(id, things[id]!, kits, known, parts[id], (what) => source.warn?.(what)));
  return out;
}

export async function loadDefs(source: DefSource): Promise<DefLibrary> {
  const files = await source.list();
  const bodies = await loadDir<BodyDef>(source, files, 'bodies');
  const sites = await loadDir<LaunchSiteDef>(source, files, 'sites');
  for (const s of Object.values(sites)) normaliseSite(s, `sites/${s.id}.json`, bodies[s.bodyId]?.radius);
  const stock = await loadDir<PartDef>(source, files, 'parts');
  const assemblies = await loadDir<AssemblyDef>(source, files, 'assemblies');
  for (const a of Object.values(assemblies)) {
    try {
      checkAssemblyShape(a, `assemblies/${a.id}.json`);
    } catch (e) {
      if (e instanceof AssemblyError) throw new DefError(e.file, e.message.slice(e.file.length + 2));
      throw e;
    }
  }
  const stated = await loadDir<VehicleDef>(source, files, 'vehicles');
  const vehicles: Record<string, VehicleDef> = {};
  // The library lists the vehicles stated flat in their files first and the vehicles composed of assemblies
  // after them, each in file order. (Consumers that took the first vehicle of the library for the original
  // stack keep it until they name the vehicle they mean: request fleet-data-3.)
  const order = Object.entries(stated).sort(([, a], [, b]) => Number(a.uses !== undefined) - Number(b.uses !== undefined));
  for (const [id, v] of order) {
    const file = `vehicles/${id}.json`;
    for (const k of ['parts', 'stageGroups', 'stages', 'abort']) {
      if (!Array.isArray((v as unknown as Record<string, unknown>)[k])) throw new DefError(file, `"${k}" must be an array (it may be empty)`);
    }
    if (!isObject((v as unknown as Record<string, unknown>)['actionGroups'])) throw new DefError(file, '"actionGroups" must be an object (it may be empty)');
    try {
      vehicles[id] = flattenVehicle(v, assemblies, file);
    } catch (e) {
      if (e instanceof AssemblyError) throw new DefError(e.file, e.message.slice(e.file.length + 2));
      throw e;
    }
  }
  const scenarios = await loadDir<ScenarioDef>(source, files, 'scenarios');
  const rulesStated = await loadDir<{ id: string }>(source, files, 'rules');
  const rules: Record<string, UniverseRules> = {};
  for (const id of Object.keys(rulesStated)) rules[id] = completeRules(rulesStated[id], `rules/${id}.json`);
  const people = await resolveRefs(await source.read('rules/persons.json'), 'rules/persons.json', source);
  if (people !== undefined) {
    checkPersonRules(people, (file, what) => {
      throw new DefError(file, what);
    });
    for (const doc of Object.values(rules)) doc.person = people as PersonRules;
  }
  const controls = await loadDir<ControlProfile>(source, files, 'controls');
  const schemes = await loadDir<ControlScheme>(source, files, 'schemes');
  const gear = await loadDir<GearDef>(source, files, 'gear');
  const resources: Record<string, ResourceDef> = {};
  const resList = await source.read('resources.json');
  if (resList !== undefined) {
    if (!Array.isArray(resList)) throw new DefError('resources.json', 'must be an array');
    for (const r of resList as ResourceDef[]) resources[r.id] = r;
  }
  const surfaces = surfaceLibrary(await resolveRefs(await source.read('surfaces.json'), 'surfaces.json', source), (what) => {
    throw new DefError('surfaces.json', what);
  });
  const shades = files.filter((f) => f.startsWith(MATERIALS_DIR)).sort();
  const painted = await Promise.all(shades.map(async (file) => ({ file, content: await resolveRefs(await source.read(file), file, source) })));
  const materials = asDefError(() => materialLibrary(painted));
  const parts = await withThings(source, files, stock, { surfaces, resources: new Set(Object.keys(resources)), materials });
  const sections: Record<string, unknown> = {};
  for (const file of files.filter((f) => SECTION_DIRS.some((d) => f.startsWith(`${d}/`)) && f.endsWith('.json')).sort()) {
    sections[file.slice(0, -5)] = await resolveRefs(await source.read(file), file, source);
  }
  const rootBodyId = Object.values(bodies).find((b) => b.parent === null)?.id ?? '';
  const lib: DefLibrary = { bodies, rootBodyId, sites, resources, surfaces, parts, vehicles, assemblies, rules, controls, schemes, gear, scenarios, sections, ...(materials ? { materials } : {}) };
  // (A part is all that the simulation is handed of a wheel. A tyre there is not is refused above.)
  for (const { modules } of Object.values(parts)) for (const m of modules) if (m.type === 'wheels') m.tread = sections[`tyres/${m.tyre}`] as TyreDef;
  validateLibrary(lib);
  lib.plans = await loadDir<TownPlan>(source, files, 'plans');
  checkPlans(lib, (file, what) => {
    throw new DefError(file, what);
  });
  const routes = await loadDir<RouteSource>(source, files, 'routes');
  const rosters = await loadDir<RosterSource>(source, files, 'rosters');
  const places = await loadDir<PlaceSource>(source, files, 'places');
  lib.world = worldDefs({ routes, rosters, places }, lib, (file, what) => {
    throw new DefError(file, what);
  });
  const entry = await source.read('rules/enter.json');
  if (entry !== undefined) {
    const enter = enterRules(entry, places, lib.world, (what) => {
      throw new DefError('rules/enter.json', what);
    });
    for (const doc of Object.values(rules)) doc.enter = enter;
  }
  return lib;
}
