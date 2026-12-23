/**
 * What the probe shows: six pictures of the world the game has, with what it is to have standing in them (shapes.ts). Each is a
 * snapshot made of the library alone, as a menu's is: no session, no server and no clock, so that every phone draws the same ones.
 */
import type { DefLibrary, PadDef } from '@/core/contracts/defs';
import type { CameraState } from '@/core/contracts/render';
import type { BodySnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { homeBodyId } from '@/core/defs/home';
import { padLocationOf } from '@/core/defs/sites';
import { Prng } from '@/core/math/hash';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createBodySystem } from '@/sim/bodies';
import { fixedPosition } from '@/sim/frames/bodyFrames';
import { presentationVessel } from '@/sim/view/presentation';
import { neutralFlightBlocks, neutralNavball, privateClockView } from '@/sim/view/snapshot';
import { assembleVessel, vesselPartSnapshots } from '@/sim/vessel/public';
import { DECK, MODULE, MODULES, STANDS } from './shapes';

export const PICTURES = ['deck', 'pad', 'town', 'inside', 'orbit', 'people'] as const;
export type PictureId = (typeof PICTURES)[number];

/** Something that stands about: metres east, north and up of the place, and the way it heads, rad from east. */
export interface Thing {
  model: string;
  at: Vec3;
  heading: number;
}

export interface Person {
  at: Vec3;
  heading: number;
  /** Where in their step they are, 0..1; null: they stand. */
  step: number | null;
}

export interface Place {
  /** Centre in the axes of the frame, and east, north and up to those. */
  at: Vec3;
  q: Quat;
}

export interface Picture {
  id: PictureId;
  snapshot: SimSnapshot;
  place: Place;
  things: readonly Thing[];
  people: readonly Person[];
  /** Places of the lamps that burn, as a thing's. */
  lamps: readonly Vec3[];
  camera(seconds: number): CameraState;
}

export interface Stage {
  pictures: Record<PictureId, Picture>;
  /** The town with everybody in it, walked round and through: what is drawn for ten minutes. */
  walk: Picture;
}

/** The Sun's height the pictures are lit by: long shadows cost more than short ones, and a low Sun is not every day. */
const SUN_HEIGHT = 35 * DEG;
const SEA_OUT = 6000;
/** The town stands off the middle of its pad, on the level ground outside its fence: metres east and north. */
const TOWN: readonly [number, number] = [-40, 330];
const ORBIT_HEIGHT = 4e5;
const PEOPLE = 30;
const EYE = 1.65;
/** One round of the walk, s. */
const ROUND = 60;

const ROWS = 3;
const PITCH = MODULE.length + 1.4;
const ROW_APART = 9;
const alongRow = (i: number): number => (i - (MODULES / ROWS - 1) / 2) * PITCH;
const acrossRows = (row: number): number => (row - (ROWS - 1) / 2) * ROW_APART;

const DOWN_THE_DECK: Thing[] = [
  { model: 'deck', at: v3.zero(), heading: 0 },
  ...Array.from({ length: 8 }, (_, i): Thing => ({ model: 'parked', at: { x: -90 + i * 22, y: i % 2 ? -18 : 12, z: DECK.top }, heading: 0.35 })),
  ...Array.from({ length: 10 }, (_, i): Thing => ({ model: `stand-${i}`, at: { x: -60 + i * 12, y: -29, z: DECK.top }, heading: i })),
];

function town(): { things: Thing[]; people: Person[]; lamps: Vec3[] } {
  const dice = new Prng(11);
  const things: Thing[] = [];
  const lamps: Vec3[] = [];
  for (let i = 0; i < MODULES; i++) {
    const [row, k] = [i % ROWS, Math.floor(i / ROWS)];
    const at = { x: alongRow(k), y: acrossRows(row), z: 0 };
    things.push({ model: `module-${i}`, at, heading: 0 });
    if (k > 0) things.push({ model: 'tunnel', at: { ...at, x: at.x - PITCH / 2 }, heading: 0 });
    for (const x of [-1.7, 1.7]) lamps.push({ x: at.x + x, y: at.y, z: MODULE.axis + 1.5 });
  }
  for (let i = 0; i < STANDS; i++) {
    const a = (i / STANDS) * 2 * Math.PI;
    const out = 22 + dice.next() * 12;
    things.push({ model: `stand-${i}`, at: { x: out * Math.cos(a), y: out * Math.sin(a), z: 0 }, heading: a * 3 });
  }
  // A few in the corridor of the middle row, the others between the rows and about the place.
  const people = Array.from({ length: PEOPLE }, (_, i): Person => {
    if (i < 6) return { at: { x: alongRow(0) + i * 4.4, y: (i % 2 ? 1 : -1) * 0.45, z: MODULE.floor }, heading: i % 2 ? 0 : Math.PI, step: i % 3 ? i / 6 : null };
    const lane = i % 2 ? 1 : -1;
    const aside = i < 18 ? lane * ROW_APART * 0.5 : lane * (ROW_APART + 5 + dice.next() * 3);
    return { at: { x: -15 + ((i * 5.3) % 30), y: aside + dice.next() * 1.2 - 0.6, z: 0 }, heading: dice.next() * 2 * Math.PI, step: i % 3 ? dice.next() : null };
  });
  return { things, people, lamps };
}

/** Everybody before the town, where one picture has them all. */
const CROWD: Person[] = Array.from({ length: PEOPLE }, (_, i) => ({ at: { x: ((i % 10) - 4.5) * 1.7, y: ROW_APART + 5 + Math.floor(i / 10) * 1.8, z: 0 }, heading: Math.PI / 2 + ((i * 7) % 5) * 0.3 - 0.6, step: i % 3 ? (i * 0.37) % 1 : null }));

const mixed = (a: number, b: number, t: number): number => a + (b - a) * (t * t * (3 - 2 * t));

/** Round the town, in at one end of the middle row, down its corridor, out at the other end; where the eye is and looks, after a share of the round. */
function walked(share: number): { eye: Vec3; to: Vec3 } {
  const end = alongRow(MODULES / ROWS - 1) + PITCH;
  if (share < 0.6) {
    const t = share / 0.6;
    const a = t * 2 * Math.PI;
    const out = end + 20 * Math.sin(t * Math.PI);
    return { eye: { x: out * Math.cos(a), y: out * Math.sin(a), z: mixed(MODULE.floor + EYE, 9, Math.sin(t * Math.PI)) }, to: { x: 0, y: 0, z: 2.6 } };
  }
  const t = (share - 0.6) / 0.4;
  // Down the corridor and back out the way it came: the round begins where it ends.
  const x = end * Math.cos(t * 2 * Math.PI);
  const turn = t < 0.5 ? mixed(Math.PI, Math.PI * 0.6, t * 2) : mixed(Math.PI * 0.6, Math.PI, t * 2 - 1);
  const eye = { x, y: 0, z: MODULE.floor + EYE };
  return { eye, to: { x: x + 6 * Math.cos(turn), y: 6 * Math.sin(turn), z: eye.z - 0.3 } };
}

export function stageOf(defs: DefLibrary): Stage {
  const home = homeBodyId(defs);
  const system = createBodySystem(defs);
  const scenarios = Object.values(defs.scenarios);
  const launch = scenarios.find((s) => s.start.kind === 'pad' && defs.sites[s.site]?.bodyId === home);
  if (!launch) throw new Error('probe: the library has no launch from a pad of its home');
  const site = defs.sites[launch.site]!;
  const pad = site.pads.find((p) => p.id === launch.pad) ?? site.pads[0]!;
  // A town stands on level ground: the widest pad that is a plain disc.
  const level = [...site.pads].filter((p) => p !== pad && !p.shape).sort((a, b) => b.flatRadius - a.flatRadius)[0] ?? pad;
  const { radius } = defs.bodies[home]!;

  const bodiesAt = (ut: number): BodySnapshot[] => {
    const bodies = system.buildBodySnapshots(ut);
    const { rRoot: r, vRoot: v } = bodies.find((b) => b.id === home)!;
    return bodies.map((b) => ({ ...b, rRoot: v3.sub(b.rRoot, r), vRoot: v3.sub(b.vRoot, v) }));
  };
  const placeOn = (bodies: readonly BodySnapshot[], of: PadDef, height: number, east = 0, north = 0): Place => {
    const where = padLocationOf(site, of.id);
    const turn = bodies.find((b) => b.id === home)!.qFixedToRoot;
    const up0 = fixedPosition(where.latDeg * DEG, where.lonDeg * DEG, 1);
    const axes = (up: Vec3): [Vec3, Vec3] => {
      const e = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, up));
      return [e, v3.cross(up, e)];
    };
    const [e0, n0] = axes(up0);
    const up = v3.normalize(v3.addScaled(v3.addScaled(up0, e0, east / radius), n0, north / radius));
    const [e, n] = axes(up);
    return { at: quat.rotate(turn, v3.scale(up, radius + height)), q: quat.mul(turn, quat.fromBasis(e, n, up)) };
  };
  const levelHeight = Number(padLocationOf(site, level.id).padElevation);

  const sunOver = (ut: number): number => {
    const bodies = bodiesAt(ut);
    const at = placeOn(bodies, pad, 0).at;
    return Math.asin(v3.dot(v3.normalize(at), v3.normalize(v3.sub(bodies.find((b) => b.id === system.starId)!.rRoot, at))));
  };
  let ut = launch.startUt;
  for (let i = 0, best = Infinity; i < 96; i++) {
    const t = launch.startUt + i * 900;
    const off = Math.abs(sunOver(t) - SUN_HEIGHT);
    if (off < best) [best, ut] = [off, t];
  }

  const bodies = bodiesAt(ut);
  const ground = bodies.find((b) => b.id === home)!;
  const snapshotOf = (vessels: VesselSnapshot[]): SimSnapshot => ({
    ...neutralFlightBlocks(),
    ut,
    simUt: ut,
    revision: 1,
    frame: { epoch: 0, origin: { kind: 'body', bodyId: home }, rebase: null },
    time: privateClockView(Math.round(ut * TICKS_PER_SECOND), 1, 1, null),
    warp: { index: 0, factor: 1, maxIndex: 0, limitedBy: null, onRails: false },
    scenario: null,
    surfaceTargets: [],
    terrain: { complete: true, pending: false, incompleteQueries: 0 },
    bodies,
    starId: system.starId,
    vessels,
    followedVesselId: null,
    navball: neutralNavball('surface'),
    events: [],
    milestones: [],
    mission: { failed: false, failureReason: null, crewAlive: true },
    cheatCounter: 0,
  });
  const look = (place: Place, eye: Vec3, to: Vec3, more: Partial<CameraState> = {}): CameraState => {
    const inFrame = (p: Vec3): Vec3 => v3.add(place.at, quat.rotate(place.q, p));
    const from = inFrame(eye);
    const ahead = v3.normalize(v3.sub(inFrame(to), from));
    const right = v3.normalize(v3.cross(ahead, quat.rotate(place.q, { x: 0, y: 0, z: 1 })));
    return { mode: 'chase', kind: 'external', positionRoot: from, qViewToRoot: quat.fromBasis(right, v3.cross(right, ahead), v3.neg(ahead)), fovY: 0.95, insideVesselId: null, focusVesselId: null, focusBodyId: null, exposureCompensation: 0, minEv100: null, fillLight: 0, ...more };
  };
  /** Slowly round a point: `out` metres from it, `up` metres over the place. */
  const round = (place: Place, to: Vec3, out: number, up: number, from: number, more?: Partial<CameraState>) => (seconds: number): CameraState => {
    const a = from + seconds * 0.04;
    return look(place, { x: to.x + out * Math.cos(a), y: to.y + out * Math.sin(a), z: up }, to, more);
  };

  const standing = presentationVessel(defs, launch.vehicle, { body: ground, site: site.id, pad: pad.id });
  const padPlace = placeOn(bodies, pad, Number(padLocationOf(site, pad.id).padElevation));
  const height = Math.max(...standing.parts.map((p) => p.localPos.y)) - Math.min(...standing.parts.map((p) => p.localPos.y));

  const azimuth = pad.azimuthDeg * DEG;
  const sea = placeOn(bodies, pad, 0, Math.sin(azimuth) * SEA_OUT, Math.cos(azimuth) * SEA_OUT);

  const flown = scenarios.find((s) => s.start.kind === 'orbit' && s.start.bodyId === home) ?? launch;
  const orbit = placeOn(bodies, pad, ORBIT_HEIGHT);
  const flying: VesselSnapshot = {
    ...presentationVessel(defs, flown.vehicle, { body: ground, site: site.id, pad: pad.id }),
    parts: vesselPartSnapshots(assembleVessel(defs, flown.vehicle, { stagesAlreadyFired: flown.stagesAlreadyFired })),
    situation: 'orbiting',
    rRoot: orbit.at,
    vRoot: v3.zero(),
    q: quat.mul(orbit.q, quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, 0.7)),
    w: v3.zero(),
  };
  // (The craft's axis is y; what is left of the stack need not lie about its origin.)
  const middle = flying.parts.reduce((sum, p) => sum + p.localPos.y, 0) / Math.max(flying.parts.length, 1);
  const craft = quat.rotate(quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, 0.7), { x: 0, y: middle, z: 0 });

  const { things, people, lamps } = town();
  const townPlace = placeOn(bodies, level, levelHeight, ...TOWN);
  const empty = snapshotOf([]);
  const nothing = { things: [], people: [], lamps: [] };
  const middleRow = alongRow(0) - PITCH * 0.35;
  return {
    pictures: {
      deck: { id: 'deck', snapshot: empty, place: sea, ...nothing, things: DOWN_THE_DECK, camera: round(sea, { x: 0, y: 0, z: DECK.top }, 150, 62, -2.5) },
      pad: { id: 'pad', snapshot: snapshotOf([standing]), place: padPlace, ...nothing, camera: round(padPlace, { x: 0, y: 0, z: height * 0.45 }, height * 1.35, height * 0.3, azimuth + 2.4, { focusVesselId: standing.id }) },
      town: { id: 'town', snapshot: empty, place: townPlace, things, people: [], lamps, camera: round(townPlace, { x: 0, y: 0, z: 2 }, 34, 9, -2.2) },
      inside: { id: 'inside', snapshot: empty, place: townPlace, things, people: [], lamps, camera: (s) => look(townPlace, { x: middleRow, y: 0.15 * Math.sin(s), z: MODULE.floor + EYE }, { x: middleRow + 5, y: 0.6 * Math.sin(s * 0.5), z: MODULE.floor + EYE - 0.35 }, { fovY: 1.15 }) },
      orbit: { id: 'orbit', snapshot: snapshotOf([flying]), place: orbit, ...nothing, camera: round(orbit, craft, 26, 14, 0.5, { focusVesselId: flying.id }) },
      people: { id: 'people', snapshot: empty, place: townPlace, things, people: CROWD, lamps, camera: round(townPlace, { x: 0, y: ROW_APART + 6.5, z: 1.2 }, 12, 2.6, 1.3) },
    },
    walk: {
      id: 'people',
      snapshot: empty,
      place: townPlace,
      things,
      people,
      lamps,
      camera: (s) => {
        const { eye, to } = walked((s / ROUND) % 1);
        return look(townPlace, eye, to, { fovY: 1.05 });
      },
    },
  };
}
