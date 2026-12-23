/**
 * Checks of the earthworks and surface classes of the definitions (contracts/defs.ts: EarthworkDef,
 * SurfaceLibrary, BodyGroundDef). A mistake in them is ground that is not where it is drawn, or a road nobody can
 * drive, so a file is refused by the name of the work.
 */
import type { BodyGroundDef, EarthworkDef, SurfaceDef, SurfaceLibrary } from '../contracts/defs';
import { LANDCOVER_CLASS } from '../contracts/terrain';

type Bad = (what: string) => never;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const LOOKS: readonly string[] = ['natural', 'concrete', 'asphalt', 'gravel', 'soil', 'rock'];
const MARKINGS: readonly string[] = ['road', 'taxiway', 'runway', 'launch'];
/** Works are laid out in the tangent plane of their owner, which is the ground only near it. */
const REACH_M = 60_000;

/** surfaces.json as the library holds it. */
export function surfaceLibrary(raw: unknown, bad: Bad): SurfaceLibrary {
  if (raw === undefined) return { default: '', classes: {} };
  if (!isObject(raw) || typeof raw['default'] !== 'string' || !Array.isArray(raw['classes'])) return bad('must be { "default": class id, "classes": [...] }');
  const classes: Record<string, SurfaceDef> = {};
  for (const c of raw['classes'] as unknown[]) {
    if (!isObject(c) || typeof c['id'] !== 'string' || c['id'] === '') return bad('every class needs a non-empty string "id"');
    const id = c['id'];
    if (classes[id]) bad(`duplicate class "${id}"`);
    if (typeof c['name'] !== 'string') bad(`class "${id}" needs a "name"`);
    for (const k of ['friction', 'rollingResistance']) if (!(isNumber(c[k]) && c[k] > 0)) bad(`class "${id}": "${k}" must be a positive number`);
    for (const k of ['frictionWet', 'slide']) if (!(isNumber(c[k]) && c[k] > 0 && c[k] <= 1)) bad(`class "${id}": "${k}" must be a number over 0 and at most 1`);
    if (typeof c['sound'] !== 'string' || c['sound'] === '') bad(`class "${id}" needs a "sound"`);
    const dust = c['dust'];
    if (dust !== null && !(isObject(dust) && Array.isArray(dust['colour']) && dust['colour'].length === 3 && dust['colour'].every(isNumber) && isNumber(dust['amount']) && isNumber(dust['grain']) && dust['grain'] > 0)) {
      bad(`class "${id}": "dust" must be null or a colour of three numbers, an amount and a grain`);
    }
    const soft = c['soft'];
    if (soft !== undefined && !(isObject(soft) && ['c', 'phi', 'k', 'kEq'].every((k) => isNumber(soft[k]) && soft[k] > 0))) bad(`class "${id}": "soft" needs positive c, phi, k and kEq`);
    if (!LOOKS.includes(c['look'] as string)) bad(`class "${id}": "look" must be one of ${LOOKS.join(', ')}`);
    classes[id] = c as unknown as SurfaceDef;
  }
  if (!classes[raw['default']]) bad(`"default" names the unknown class "${raw['default']}"`);
  return { default: raw['default'], classes };
}

export function checkGround(ground: BodyGroundDef, surfaces: SurfaceLibrary, bad: Bad): void {
  const known = (id: unknown, at: string): void => {
    if (typeof id !== 'string' || !surfaces.classes[id]) bad(`terrain.ground.${at} names the unknown surface class ${JSON.stringify(id)}`);
  };
  known(ground.default, 'default');
  if (ground.seaFloor !== undefined) known(ground.seaFloor, 'seaFloor');
  for (const [name, id] of Object.entries(ground.landcover ?? {})) {
    if (!(name in LANDCOVER_CLASS)) bad(`terrain.ground.landcover."${name}" is not a land-cover class (${Object.keys(LANDCOVER_CLASS).join(', ')})`);
    known(id, `landcover.${name}`);
  }
}

export function checkEarthworks(works: readonly EarthworkDef[], surfaces: SurfaceLibrary, bad: Bad): void {
  if (!Array.isArray(works)) bad('"earthworks" must be an array');
  const seen = new Set<string>();
  for (const [i, w] of (works as readonly unknown[]).entries()) {
    if (!isObject(w) || typeof w['id'] !== 'string' || w['id'] === '') return bad(`earthworks[${i}] needs a non-empty string "id"`);
    const no: Bad = (what) => bad(`earthwork "${w['id']}": ${what}`);
    if (seen.has(w['id'])) no('duplicate id');
    seen.add(w['id']);
    checkOne(w as unknown as EarthworkDef, surfaces, no);
  }
}

function checkOne(w: EarthworkDef, surfaces: SurfaceLibrary, bad: Bad): void {
  const known = (id: unknown): void => {
    if (typeof id !== 'string' || !surfaces.classes[id]) bad(`unknown surface class ${JSON.stringify(id)}`);
  };
  if (!(isNumber(w.width) && w.width > 0)) bad('"width" must be a positive number of metres');
  known(w.surface);
  if (w.shoulder !== undefined) {
    if (!isObject(w.shoulder) || !(isNumber(w.shoulder.width) && w.shoulder.width > 0)) bad('"shoulder.width" must be a positive number of metres');
    known(w.shoulder.surface);
  }
  let levelled: boolean;
  if (w.kind === 'area') {
    if (!(isNumber(w.length) && w.length > 0)) bad('"length" must be a positive number of metres');
    if (![w.east, w.north, w.headingDeg].every(isNumber)) bad('needs "east", "north" (m) and "headingDeg"');
    if (Math.hypot(w.east, w.north) + w.length > REACH_M) bad(`lies more than ${REACH_M / 1000} km from its owner`);
    levelled = w.heights !== undefined;
    if (levelled && !(Array.isArray(w.heights) && w.heights.length === 2 && w.heights.every(isNumber))) bad('"heights" must be the height at the start and at the far end');
  } else if (w.kind === 'ribbon') {
    if (!Array.isArray(w.points) || w.points.length < 2) bad('"points" needs at least two points');
    const size = w.points[0]!.length;
    levelled = size === 3;
    w.points.forEach((p, i) => {
      if (!Array.isArray(p) || (size !== 2 && size !== 3) || p.length !== size || !p.every(isNumber)) bad(`points[${i}] must be [east, north, height], or every point [east, north]`);
      if (Math.hypot(p[0], p[1]) > REACH_M) bad(`points[${i}] lies more than ${REACH_M / 1000} km from its owner`);
      const q = w.points[i - 1];
      if (q && Math.hypot(p[0] - q[0], p[1] - q[1]) < 0.1) bad(`points[${i}] repeats the point before it`);
    });
    if (!(isNumber(w.bend) && w.bend >= 0)) bad('"bend" must be a radius in metres from 0');
  } else {
    return bad(`unknown kind ${JSON.stringify((w as { kind?: unknown }).kind)} (area, ribbon)`);
  }
  if (levelled && !(isNumber(w.blend) && w.blend > 0)) bad('a levelled work needs "blend", a positive number of metres');
  if (!levelled && (w.blend !== undefined || w.mode !== undefined)) bad('"blend" and "mode" belong to a work with heights');
  if (w.mode !== undefined && w.mode !== 'cut' && w.mode !== 'fill') bad('"mode" must be "cut" or "fill"');
  if (w.markings !== undefined) {
    if (!isObject(w.markings) || !MARKINGS.includes(w.markings.kind)) bad(`"markings.kind" must be one of ${MARKINGS.join(', ')}`);
    const d = w.markings.designators;
    if (d !== undefined && !(Array.isArray(d) && d.length === 2 && d.every((x) => typeof x === 'string' && /^(0[1-9]|[12][0-9]|3[0-6])$/.test(x)))) bad('"markings.designators" must be two runway numbers of two digits, "01" to "36"');
    if (w.markings.kind === 'runway' && w.kind !== 'area') bad('runway markings belong to an area');
  }
  if (w.lights !== undefined) {
    const rgb = (v: unknown): boolean => Array.isArray(v) && v.length === 3 && v.every((x) => isNumber(x) && x >= 0);
    const l = w.lights;
    if (!isObject(l) || !(isNumber(l.spacing) && l.spacing >= 1) || !(isNumber(l.candela) && l.candela > 0) || !rgb(l.colour)) bad('"lights" needs "spacing" (m), "candela" and "colour" (linear RGB)');
    if (l.ends !== undefined && !(Number.isInteger(l.ends.count) && l.ends.count >= 2 && rgb(l.ends.approach) && rgb(l.ends.over))) bad('"lights.ends" needs "count" (2 or more), "approach" and "over" (linear RGB)');
  }
}
