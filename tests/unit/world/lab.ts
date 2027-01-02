/**
 * A coast that is nobody's: a sea at an odd level, a slope down to it, a ship with a deck, stands and lanes, a cart, a boat and a small
 * rocket. The tests of the world's things are about any ground and any ship, so they bring their own.
 */
import type { BodyDef, DefLibrary, EarthworkDef, LaunchSiteDef, PartDef, VehicleDef, VehicleKind } from '@/core/contracts/defs';
import type { DriveDef, FormDef } from '@/core/contracts/form';
import type { RosterSlot } from '@/core/contracts/things';
import { worldDefs, type WorldFiles } from '@/core/defs/world';
import { quat } from '@/core/math/quat';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { WorldRoster } from '@/sim/world/roster';

export const DEG = Math.PI / 180;
export const R = 2_500_000;
export const SEA = 14.5;
/** The reference point of the site. */
export const PORT = { lat: 41.2, lon: -73.9 };

const form = (id: string, min: Vec3Tuple, max: Vec3Tuple, drive: DriveDef[] = [], rest: Record<string, number> = {}): FormDef =>
  ({ id, envelope: { min, max }, joints: [], solids: [], drive, ladders: [], doors: [], zones: [], stations: [], sockets: [], marks: [], rails: [], uses: [], panes: [], rest }) as unknown as FormDef;

const part = (id: string, f: FormDef | null, more: Partial<PartDef> = {}): PartDef =>
  ({
    id,
    name: id,
    category: 'vehicle',
    dryMass: 1000,
    comOffset: [0, 0, 0],
    inertiaShape: { kind: 'box', size: [1, 1, 1] },
    bounds: { radius: 1, yMin: -1, yMax: 1 },
    attachNodes: [],
    thermal: { surfaces: [] },
    joint: { maxAccelG: 10 },
    modules: [],
    visual: null,
    form: f,
    ...more,
  }) as PartDef;

const vehicle = (id: string, kind: VehicleKind, parts: Partial<VehicleDef['parts'][number]>[]): VehicleDef =>
  ({ id, name: id, kind, parts: parts.map((p) => ({ parent: null, stageGroup: 'all', ...p })), stageGroups: [{ id: 'all', label: 'All' }], stages: [], abort: [], actionGroups: {}, crew: [], cameras: { chase: { defaultDistance: 10, minDistance: 1, maxDistance: 100 } } }) as unknown as VehicleDef;

const rect = (x0: number, x1: number, y0: number, y1: number, z: number): Vec3Tuple[] => [[x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]];

export const DECK = 9;
export const DECK_DRIVES: DriveDef[] = [
  { id: 'main', outline: rect(-18, 18, -90, 90, DECK), surface: 'deck' },
  { id: 'wires', outline: [[-14, -88, DECK], [6, -88, DECK], [-1, 60, DECK], [-21, 60, DECK]], surface: 'deck', role: 'landing', axis: [[-4, -88, DECK], [-11, 60, DECK]] },
  { id: 'stand-1', outline: rect(8, 18, 20, 36, DECK), surface: 'deck', role: 'parking', axis: [[13, 22, DECK], [13, 30, DECK]] },
  { id: 'stand-2', outline: rect(8, 18, 0, 16, DECK), surface: 'deck', role: 'parking', axis: [[16, 4, DECK], [11, 12, DECK]] },
  { id: 'spine', outline: rect(6, 10, -60, 60, DECK), surface: 'deck', role: 'lane', axis: [[8, -60, DECK], [8, 60, DECK]] },
  { id: 'to-wires', outline: rect(-12, 10, -72, -56, DECK), surface: 'deck', role: 'lane', axis: [[8, -60, DECK], [2, -66, DECK], [-4.8, -70, DECK]] },
];

/** The bow is a part of its own, bolted on turned a quarter to starboard. */
const BOW: DriveDef[] = [{ id: 'bow-stand', outline: rect(-5, 5, -5, 5, 0), surface: 'deck', role: 'parking', axis: [[0, -4, 0], [0, 4, 0]] }];

const SPRING = 30_000;
const SAG = 0.12;
export const TYRE = { id: 'fat', radius: 0.45, width: 0.3, stiffness: 200_000, load: 5000, grip: 1, slipStiffness: 10, relaxation: 0.3, inertia: 2 };
/** Hubs of the cart at full droop. The origin is somewhere in its body and not in the middle of its wheels. */
export const HUBS: Vec3Tuple[] = [[-0.9, 1.6, -0.4], [0.9, 1.6, -0.4], [-0.9, -1.1, -0.4], [0.9, -1.1, -0.4]];
/** Of the origin over level ground. */
export const CART_HEIGHT = TYRE.radius - (SPRING * SAG) / TYRE.stiffness - (HUBS[0]![2] + SAG);
const wheels = HUBS.map((at, i) => ({ id: `w${i}`, at, up: [0, 0, 1], spring: SPRING, stroke: 0.3, compress: 1, rebound: 1, steer: 0, drive: true, brake: 1, park: true }));

const PARTS: PartDef[] = [
  part('hull', form('hull', [-18, -100, -8], [18, 100, DECK], DECK_DRIVES)),
  part('bow', form('bow', [-6, -6, -4], [6, 6, 0], BOW)),
  part('cart', form('cart', [-1, -2, -0.6], [1, 2, 1.4], [], Object.fromEntries(wheels.map((w) => [`${w.id}.travel`, SAG]))), { modules: [{ type: 'wheels', tyre: 'fat', tread: TYRE, wheels } as unknown as PartDef['modules'][number]] }),
  part('dinghy', form('dinghy', [-1, -3, -0.5], [1, 3, 1])),
  part('hopper', form('hopper', [-2, -3, -2], [2, 4, 2]), { contactPoints: [[-1.5, -3, -1.5], [1.5, -3, -1.5], [1.5, -3, 1.5], [-1.5, -3, 1.5]].map((pos) => ({ pos: pos as Vec3Tuple, radius: 0.1, crashTolerance: 5 })) }),
];
const VEHICLES: VehicleDef[] = [
  vehicle('ferry', 'sea', [{ id: 'hull', def: 'hull' }, { id: 'bow', def: 'bow', parent: 'hull', position: [0, 104, DECK + 1], rotationDeg: [0, 0, -90] }]),
  vehicle('cart', 'ground', [{ id: 'body', def: 'cart' }]),
  vehicle('dinghy', 'sea', [{ id: 'boat', def: 'dinghy' }]),
  vehicle('hopper', 'spacecraft', [{ id: 'core', def: 'hopper' }]),
];

const works: EarthworkDef[] = [
  { kind: 'area', id: 'field', east: -400, north: 300, length: 900, width: 40, headingDeg: 70, heights: [30, 36], surface: 'asphalt', markings: { kind: 'runway', designators: ['07', '25'] } },
  { kind: 'ribbon', id: 'taxi', points: [[-150, 200, 34], [-90, 260, 34], [-160, 387.35, 34.4]], width: 14, bend: 25, surface: 'asphalt', markings: { kind: 'taxiway' } },
  { kind: 'ribbon', id: 'shore', points: [[-150, 200, 34], [0, 120, 28], [200, 0, 20]], width: 8, bend: 40, surface: 'asphalt', markings: { kind: 'road' } },
  { kind: 'area', id: 'yard', east: 200, north: 0, length: 60, width: 60, headingDeg: 0, heights: [20, 20], surface: 'concrete' },
] as EarthworkDef[];
const site = (at: typeof PORT): LaunchSiteDef =>
  ({ id: 'port', name: 'Port', bodyId: 'home', location: { latDeg: at.lat, lonDeg: at.lon, padElevation: 40, pads: { b: { latDeg: at.lat + 0.02, lonDeg: at.lon, padElevation: 55 } } }, pads: [{ id: 'a' }, { id: 'b', earthworks: [{ kind: 'ribbon', id: 'ring', points: [[-50, 0], [0, 50], [50, 0]], width: 6, bend: 20, surface: 'asphalt', markings: { kind: 'road' } }] }], earthworks: works }) as unknown as LaunchSiteDef;

export const FILES: WorldFiles = {
  routes: { loop: { id: 'loop', body: 'home', points: [{ site: 'port', east: 3000, north: 1500 }, { site: 'port', east: 3000, north: -1500 }, { site: 'port', east: 5500, north: -1500 }, { site: 'port', east: 5500, north: 1500 }], turnRadius: 600 } },
  rosters: {
    port: {
      id: 'port',
      entries: [
        { id: 'ferry-1', name: 'The ferry', vehicle: 'ferry', home: { route: 'loop', speed: 6 }, idle: 60, sight: 5000, out: 1 },
        { id: 'carts-aboard', vehicle: 'cart', home: { on: 'ferry-1', spots: ['stand-1', 'stand-2', 'bow-stand'] }, idle: 60, sight: 300, out: 3 },
        { id: 'carts-ashore', vehicle: 'cart', home: { at: 'slope', count: 2 }, idle: 60, sight: 300, out: 3 },
        { id: 'dinghy-1', vehicle: 'dinghy', home: { at: 'moorings', count: 1 }, idle: 60, sight: 300, out: 1 },
        { id: 'hopper-1', vehicle: 'hopper', home: { at: 'hop', count: 1 }, idle: 60, sight: 300, out: 1 },
      ],
    },
  },
  places: {
    deck: { id: 'deck', name: 'On deck', frame: { roster: 'ferry-1' }, spots: { origin: [-3, 10, DECK], count: 10, spacing: 1.2 }, headingDeg: 0, for: 'anyone', fallback: 'quay', camera: null, picture: false },
    quay: { id: 'quay', name: 'The quay', frame: { site: 'port', east: 200, north: 0 }, spots: { origin: [-1, -5, 0], count: 3, spacing: 1.5 }, headingDeg: 90, for: 'anyone', fallback: null, camera: null, picture: false },
    slope: { id: 'slope', name: 'The slope', frame: { site: 'port', east: 100, north: 50 }, spots: { origin: [0, 0, 0], count: 2, spacing: 5 }, headingDeg: 20, for: 'anyone', fallback: null, camera: null, picture: false },
    moorings: { id: 'moorings', name: 'Moorings', frame: { site: 'port', east: 900, north: 0 }, spots: { origin: [0, 0, 0], count: 1, spacing: 5 }, headingDeg: 180, for: 'anyone', fallback: null, camera: null, picture: false },
    hop: { id: 'hop', name: 'Hop', frame: { site: 'port', east: 120, north: -80 }, spots: { origin: [0, 0, 0], count: 1, spacing: 5 }, headingDeg: 45, for: 'owner', fallback: 'quay', camera: null, picture: false },
    town: { id: 'town', name: 'Town', frame: { settlement: 'town-1' }, spots: { origin: [10, 20, 0], count: 4, spacing: 2 }, headingDeg: 90, for: 'owner', fallback: 'quay', camera: null, picture: false },
  },
};

/** The library, with some files or parts changed, or with its site on another coast. A refused file throws "<file>: <what>". */
export function labDefs(change: (files: WorldFiles, lib: DefLibrary) => void = () => undefined, at = PORT): DefLibrary {
  const files = structuredClone(FILES);
  const lib = {
    bodies: { home: { id: 'home', name: 'Home', parent: null, radius: R, ocean: { seaLevel: SEA } }, dry: { id: 'dry', name: 'Dry', parent: 'home', radius: 900_000 } } as unknown as Record<string, BodyDef>,
    rootBodyId: 'home',
    sites: { port: site(at) },
    resources: {},
    parts: Object.fromEntries(structuredClone(PARTS).map((p) => [p.id, p])),
    vehicles: Object.fromEntries(structuredClone(VEHICLES).map((v) => [v.id, v])),
    sections: { 'tyres/fat': TYRE },
  } as unknown as DefLibrary;
  change(files, lib);
  lib.world = worldDefs(files, lib, (file, what) => {
    throw new Error(`${file}: ${what}`);
  });
  return lib;
}

const up = dirFromLatLon(PORT.lat * DEG, PORT.lon * DEG);
const east = v3.normalize(v3.cross(v3.unitZ(), up));
const north = v3.cross(up, east);
/** Metres east and north of the site. */
export const plan = (d: Vec3): { e: number; n: number } => ({ e: R * v3.dot(d, east), n: R * v3.dot(d, north) });
/** A hillside that falls to the east into the sea, 6 in 100, and to the north, 3 in 100. */
export const hillside = (d: Vec3): number => {
  const { e, n } = plan(d);
  return 32 - 0.06 * e - 0.03 * n;
};

export interface Lab {
  defs: DefLibrary;
  roster: WorldRoster;
  slots: Map<string, RosterSlot>;
  /** null: nothing is loaded. */
  ground: ((dir: Vec3) => number) | null;
  towns: Map<string, { body: string; lat: number; lon: number; heading: number }>;
}
export function lab(defs = labDefs()): Lab {
  const l: Lab = { defs, slots: new Map(), ground: hillside, towns: new Map(), roster: undefined as unknown as WorldRoster };
  l.roster = new WorldRoster(defs, {
    slot: (entry, k) => l.slots.get(`${entry}/${k}`) ?? null,
    ground: (_body, dir) => (l.ground ? l.ground(dir) : null),
    settlement: (id) => l.towns.get(id) ?? null,
  });
  return l;
}

export const turn = (q: Parameters<typeof quat.rotate>[0], x: number, y: number, z: number): Vec3 => quat.rotate(q, { x, y, z });
