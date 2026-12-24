/**
 * The launch hardware of every pad of every site, generated from parameters: the pad's class (heavy, medium,
 * light), the vehicles that fly from a pad of that class (their clamps, their heights, the umbilicals and the
 * crew hatch their `padInterface` names) and a variation drawn from the pad's id, so that the pads of a class are
 * siblings, not copies (the tower's side, the side of the propellant farms, the masts' and the floodlights'
 * placing, a few metres in the layout). A pad whose structures are a `$ref` to a file of their own is drawn by
 * hand and never touched (Ka Lae LC-1: it is in the reference images); every other pad gets its structures
 * and
 * earthworks (pad-works.ts: slabs, stone, roads) written inline into its entry of the site file (one a line), in
 * place of what the tool wrote before.
 *
 *   node tools/dev/heavy.mjs --class=cpu -- npx tsx tools/vehicle/pad-layout.ts [--check]
 *
 * `--check` writes nothing and exits 1 when a file would change. After it: `site-ground.ts survey` (every pad
 * with structures needs its ground survey), then `site-ground.ts verify`.
 *
 * Frames: a structure's `offsetEnu` is east, north, up from the pad centre; its heading turns it clockwise from
 * north. The layout is drawn in a canonical plan (x east, z SOUTH, the frame of the roads' strings: the
 * tower east of the vehicle, the propellant farms and the roads to the west) and then mirrored: east-west (the
 * tower to the west, the whole complex turned half round) and north-south (the service side).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DefLibrary, EarthworkDef, LaunchSiteDef, PadDef, SiteStructureDef } from '../../src/core/contracts/defs';
import { fsDefSource } from '../../src/core/defs/fsSource';
import { loadDefs } from '../../src/core/defs/loader';
import { padsOf } from '../../src/core/defs/sites';
import { armFit } from '../../src/render/vehicle/site/armFit';
import { buildVehicle } from '../../src/sim/vessel/assemble';
import { fliesFromPad } from '../../src/universe/kinds';
import { padWorks } from './pad-works';

type Cls = 'heavy' | 'medium' | 'light';

/** Hardware of a class: sizes of the mount, trench and apron (fitted to the class's clamps and mount height), and the plan's scale. */
interface ClassSpec {
  /** Scale of the service layout (farms, roads, fence) against the heavy pad's. */
  plan: number;
  apronHalf: number;
  trench: { halfWidth: number; wallThickness: number; wallHeight: number; halfLength: number; deflectorHeight: number; deflectorRun: number; fullLength: number };
  mount: { deckThickness: number; half: number; pierSize: number; pierCentre: number; seatSize: number; serviceMast?: { x: number; height: number } };
  /** The tower: half its width, its axis's distance from the vehicle's. */
  tower: { half: number; distance: number };
  masts: { count: 2 | 3; radius: number; baseHalf: number; topHalf: number; sag: number };
  flood: { count: number; radius: number; height: number };
  farms: { scale: number; lh2: boolean };
  /** The deluge's water tower (null: a light pad's deluge is fed from the farm; the tower's column does not scale down). */
  water: { columnHeight: number; tankRadius: number; tankHalfHeight: number } | null;
  crawler: { trackWidth: number; median: number } | null;
  cameras: number;
}

const CLASS: Record<Cls, ClassSpec> = {
  heavy: {
    plan: 1,
    apronHalf: 62,
    trench: { halfWidth: 6, wallThickness: 1.7, wallHeight: 6.2, halfLength: 78, deflectorHeight: 5.4, deflectorRun: 11, fullLength: 26 },
    mount: { deckThickness: 4.6, half: 11, pierSize: 4.4, pierCentre: 8.7, seatSize: 1, serviceMast: { x: 7.2, height: 5.6 } },
    tower: { half: 5, distance: 27 },
    masts: { count: 3, radius: 100, baseHalf: 6.5, topHalf: 1.1, sag: 9 },
    flood: { count: 6, radius: 80, height: 34 },
    farms: { scale: 1, lh2: true },
    water: { columnHeight: 52, tankRadius: 9.5, tankHalfHeight: 6.5 },
    crawler: { trackWidth: 12, median: 14 },
    cameras: 3,
  },
  medium: {
    plan: 0.66,
    apronHalf: 44,
    trench: { halfWidth: 4.5, wallThickness: 1.3, wallHeight: 4.4, halfLength: 56, deflectorHeight: 3.8, deflectorRun: 8, fullLength: 18 },
    mount: { deckThickness: 3, half: 8, pierSize: 3, pierCentre: 6.3, seatSize: 1, serviceMast: { x: 5.6, height: 4.4 } },
    tower: { half: 4, distance: 19 },
    masts: { count: 3, radius: 68, baseHalf: 4.5, topHalf: 0.9, sag: 6 },
    flood: { count: 6, radius: 56, height: 26 },
    farms: { scale: 0.7, lh2: true },
    water: { columnHeight: 34, tankRadius: 6.5, tankHalfHeight: 4.5 },
    crawler: { trackWidth: 9, median: 9 },
    cameras: 2,
  },
  light: {
    plan: 0.33,
    apronHalf: 22,
    trench: { halfWidth: 1.6, wallThickness: 0.6, wallHeight: 1.9, halfLength: 26, deflectorHeight: 1.6, deflectorRun: 2.8, fullLength: 8 },
    mount: { deckThickness: 1.4, half: 4.2, pierSize: 1.4, pierCentre: 3, seatSize: 0.3 },
    tower: { half: 3.5, distance: 10 },
    masts: { count: 2, radius: 34, baseHalf: 2.2, topHalf: 0.5, sag: 3.5 },
    flood: { count: 4, radius: 36, height: 18 },
    farms: { scale: 0.45, lh2: false },
    water: null,
    crawler: null,
    cameras: 1,
  },
};

/** LC-1's floodlight: 3e7 cd at 80 m from the vehicle, 170 m of reach; a smaller ring keeps its light on the vehicle. */
const FLOOD_CANDELA_AT_80 = 3.0e7;
/** The gap an arm's hoses cross to the vehicle's plate (LC-1: the M-3 arm 3.56 m on its 3.3 m stage), m. */
const HOSE = 0.26;
/** Crew arm: from the tower to the white room's door at a capsule of the shared mould line (LC-1), m. */
const CREW_REACH = 1.65;

/** Deterministic variation from a pad's id (FNV-1a, then xorshift). */
function rngOf(key: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619) >>> 0;
  let s = h || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

const r1 = (v: number): number => Math.round(v * 10) / 10;
const r2 = (v: number): number => Math.round(v * 100) / 100;
const DEG = Math.PI / 180;

interface Need {
  /** Height of the mount's deck over which every vehicle of the class stands (its clamps' feet). */
  clampCircle: number;
  /** The vehicles: origin height over the pad plane, their tops, their arms' needs, their hatches. */
  vehicles: { id: string; height: number; top: number; parts: { def: string; localPos: { x: number; y: number; z: number }; localRot: { x: number; y: number; z: number; w: number } }[]; arms: { y: number; reach: number }[]; crew: number | null }[];
  bodyRadius: number;
}

/** What the vehicles of a class ask of its pads (their definitions only). */
function needOf(defs: DefLibrary, cls: Cls, pad: PadDef, reference: PadDef | null): Need {
  const vehicles: Need['vehicles'] = [];
  const clamps = new Set<number>();
  let bodyRadius = 0;
  for (const v of Object.values(defs.vehicles)) {
    if (!fliesFromPad(v.kind) || (v.padInterface?.class ?? 'heavy') !== cls) continue;
    const vessel = buildVehicle(defs, v.id);
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of vessel.parts) {
      lo = Math.min(lo, p.pos.y + p.def.bounds.yMin);
      hi = Math.max(hi, p.pos.y + p.def.bounds.yMax);
      if (p.def.modules.some((m) => m.type === 'launchClamp')) clamps.add(r2(Math.hypot(p.pos.x, p.pos.z)));
    }
    const height = pad.mountHeight - lo;
    const arms = (v.padInterface?.umbilicals ?? []).map((u) => ({ y: height + u.y, reach: r2(u.radius + HOSE) }));
    const crewArm = v.padInterface?.crewArm;
    bodyRadius = Math.max(bodyRadius, ...(v.padInterface?.umbilicals ?? []).map((u) => u.radius));
    vehicles.push({ id: v.id, height, top: height + hi, parts: vessel.parts.map((p) => ({ def: p.def.id, localPos: p.pos, localRot: p.rot })), arms, crew: crewArm ? height + crewArm.y : null });
  }
  if (clamps.size !== 1) throw new Error(`pad class ${cls}: the vehicles' clamps stand on ${clamps.size} circles (${[...clamps].join(', ')}); one mount cannot hold them all`);
  // The class's reference pad (the first pad of the class that has a tower, drawn by hand) serves the vehicles
  // that state no pad interface (the lunar stack): its arms and crew arm are theirs.
  if (reference) {
    const tower = reference.structures.find((s) => s.model === 'pad.umbilicalTower');
    if (tower) {
      const p = tower.params ?? {};
      const own = String(p['arms'] ?? '')
        .split(';')
        .filter((e) => e.includes('@'))
        .map((e) => e.split('@')[1]!.split(',').map(Number))
        .map(([y, reach]) => ({ y: y! + pad.mountHeight - reference.mountHeight, reach: reach! }));
      const crew = typeof p['crewArmHeight'] === 'number' ? p['crewArmHeight'] + pad.mountHeight - reference.mountHeight : null;
      for (const v of vehicles) {
        if (defs.vehicles[v.id]!.padInterface) continue;
        v.arms.push(...own);
        v.crew = crew;
      }
    }
  }
  return { clampCircle: [...clamps][0]!, vehicles, bodyRadius };
}

/**
 * The tower's arms: every vehicle's, those of one reach within 6 m merged, each meeting at least one vehicle, and
 * no two closer than 5 m (an arm is a girder 2.6 m deep on its hinge): of two too close, the one that meets more
 * of the class's vehicles stays.
 */
function armsOf(defs: DefLibrary, need: Need): { y: number; reach: number }[] {
  const all = need.vehicles.flatMap((v) => v.arms).sort((a, b) => a.y - b.y);
  const groups: { y: number[]; reach: number }[] = [];
  for (const a of all) {
    const g = groups.find((x) => Math.abs(x.reach - a.reach) < 0.05 && a.y - x.y[0]! <= 6);
    if (g) g.y.push(a.y);
    else groups.push({ y: [a.y], reach: a.reach });
  }
  const fits = need.vehicles.map((v) => armFit(defs, v, v.height));
  const met = (a: { y: number; reach: number }): number => fits.filter((f) => f.arm(a.y, a.reach)).length;
  const arms = groups
    .map((g) => ({ y: r2(g.y.reduce((s, y) => s + y, 0) / g.y.length), reach: g.reach }))
    .filter((a) => met(a) > 0)
    .sort((a, b) => a.y - b.y);
  const kept: { y: number; reach: number }[] = [];
  for (const a of arms) {
    const last = kept.at(-1);
    if (last && a.y - last.y < 5) {
      if (met(a) > met(last)) kept[kept.length - 1] = a;
      continue;
    }
    kept.push(a);
  }
  return kept;
}

/** Mirror of the canonical plan (x east, z south): positions and bearings. */
interface Mirror {
  mx: 1 | -1;
  mz: 1 | -1;
}
const pt = (m: Mirror, x: number, z: number): [number, number] => [r1(m.mx * x), r1(m.mz * z)];
/** A bearing (clockwise from north) in the mirrored plan. */
const bearing = (m: Mirror, h: number): number => {
  let b = h;
  if (m.mx < 0) b = -b;
  if (m.mz < 0) b = 180 - b;
  return r1(((b % 360) + 360) % 360);
};
/** An angle of the earthworks' arcs (from +x toward north) in the mirrored plan. */
const arcAngle = (m: Mirror, a: number): number => {
  let b = a;
  if (m.mx < 0) b = 180 - b;
  if (m.mz < 0) b = -b;
  return b;
};
const path2 = (m: Mirror, pts: [number, number][]): string => pts.map(([x, z]) => pt(m, x, z).map((v) => v.toFixed(1)).join(',')).join('>');

function layout(defs: DefLibrary, site: LaunchSiteDef, pad: PadDef, reference: PadDef | null): { structures: SiteStructureDef[]; earthworks: EarthworkDef[] } {
  const cls = (pad.class ?? 'heavy') as Cls;
  const C = CLASS[cls];
  const need = needOf(defs, cls, pad, reference);
  const rnd = rngOf(`${site.id}/${pad.id}`);
  const m: Mirror = { mx: rnd() < 0.5 ? 1 : -1, mz: rnd() < 0.5 ? 1 : -1 };
  const D = C.plan;
  const out: SiteStructureDef[] = [];
  /** A structure at canonical (x east, z south) with a canonical bearing. */
  const put = (model: string, x: number, z: number, h: number, params: Record<string, number | string>): void => {
    const [e, s] = pt(m, x, z);
    out.push({ model, offsetEnu: [e, s === 0 ? 0 : -s, 0], headingDeg: bearing(m, h), params });
  };
  /** The tower and the mount turn with the east-west mirror (they are not symmetric): half round. */
  const turn = m.mx < 0 ? 180 : 0;
  const tallest = Math.max(...need.vehicles.map((v) => v.top));

  // ---- the pad proper: apron, trench under the mount, the mount on its piers
  const T = C.trench;
  out.push({ model: 'pad.apron', offsetEnu: [0, 0, 0], headingDeg: 0, params: { halfX: C.apronHalf, halfZ: C.apronHalf, trenchHalfWidth: r2(T.halfWidth + T.wallThickness + 0.1), thickness: 0.3, hazardDecal: 'hazard' } });
  out.push({ model: 'pad.flameTrench', offsetEnu: [0, 0, 0], headingDeg: 0, params: { ...T } });
  const M = C.mount;
  const openingRadius = r2(cls === 'light' ? need.clampCircle - 0.39 : need.clampCircle - 0.82);
  const mount: Record<string, number> = { deckThickness: M.deckThickness, half: M.half, openingRadius, pierSize: M.pierSize, pierCentre: M.pierCentre, clampCircle: need.clampCircle };
  if (M.seatSize !== 1) mount['seatSize'] = M.seatSize;
  if (M.serviceMast) Object.assign(mount, { serviceMastX: M.serviceMast.x, serviceMastHeight: M.serviceMast.height, serviceMastReach: r2(need.bodyRadius + 0.22) });
  else mount['serviceMast'] = 0;
  out.push({ model: 'pad.launchMount', offsetEnu: [0, 0, 0], headingDeg: turn, params: mount });

  // ---- the tower with every arm the class's vehicles need (each meets one of them; the rest stay back on another)
  const arms = armsOf(defs, need);
  const crews = need.vehicles.map((v) => v.crew).filter((c): c is number => c !== null);
  const crewY = crews.length > 0 ? r2(crews.reduce((s, y) => s + y, 0) / crews.length) : 0;
  const towerH = Math.ceil((Math.max(crewY, ...arms.map((a) => a.y)) + 8) / 6) * 6;
  const tower: Record<string, number | string> = { height: towerH, half: C.tower.half, vehicleDistance: C.tower.distance, levelHeight: 6, arms: arms.map((a) => `arm@${a.y},${a.reach}`).join(';') };
  if (crewY > 0) Object.assign(tower, { crewArmHeight: crewY, crewArmReach: CREW_REACH });
  else tower['crewArmHeight'] = 0;
  out.push({ model: 'pad.umbilicalTower', offsetEnu: [m.mx * C.tower.distance, 0, 0], headingDeg: turn, params: tower });

  // ---- lightning masts round the pad, higher than the tallest vehicle and the tower's crane, wired at the top
  const mastH = Math.ceil((Math.max(tallest, towerH + 8) + 20) / 5) * 5;
  const steel = Math.round(mastH * 0.86);
  const spin = (rnd() - 0.5) * 30;
  const mastAngles = C.masts.count === 3 ? [180, 60, -60].map((a) => a + spin) : [135, -45].map((a) => a + spin);
  const masts = mastAngles.map((a) => [C.masts.radius * Math.cos(a * DEG), -C.masts.radius * Math.sin(a * DEG)] as [number, number]);
  for (const [x, z] of masts) put('pad.lightningMast', x, z, 0, { height: mastH, steelHeight: steel, baseHalf: C.masts.baseHalf, topHalf: C.masts.topHalf, bays: Math.max(6, Math.round(steel / 10)) });
  const wires: [number, number][] = C.masts.count === 3 ? [[0, 1], [1, 2], [2, 0]] : [[0, 1]];
  for (const [i, j] of wires) {
    const [x0, z0] = pt(m, masts[i]![0], masts[i]![1]);
    const [x1, z1] = pt(m, masts[j]![0], masts[j]![1]);
    out.push({ model: 'pad.catenary', offsetEnu: [x0, -z0, 0], headingDeg: 0, params: { dx: r1(x1 - x0), dz: r1(z1 - z0), y0: mastH - 0.5, y1: mastH - 0.5, sag: C.masts.sag } });
  }

  // ---- floodlights in a ring, aimed at the vehicle; every other bank high up the stack (a night pad is lit)
  const F = C.flood;
  const fr = F.radius;
  const candela = Math.round((FLOOD_CANDELA_AT_80 * (fr / 80) ** 2) / 1e5) * 1e5;
  const ring0 = 5 + rnd() * 10;
  for (let k = 0; k < F.count; k++) {
    const a = ring0 + (k * 360) / F.count;
    // (Never on the trench's line, north and south of the pad.)
    const north = Math.abs(Math.sin(a * DEG));
    const aa = north > 0.97 ? a + 14 : a;
    const x = fr * Math.cos(aa * DEG);
    const z = -fr * Math.sin(aa * DEG);
    const high = k % 2 === 0;
    const params: Record<string, number> = { height: F.height, candela, range: Math.round((170 * fr) / 80), tiltDeg: 24, aimDistance: fr, aimHeight: Math.round(high ? 0.66 * tallest : 0.26 * tallest) };
    if (high) Object.assign(params, { innerDeg: 20, outerDeg: 36 });
    // Facing the vehicle: the bank's bearing is from the pole to the pad centre.
    put('pad.floodlight', x, z, (Math.atan2(-x, z) / DEG + 360) % 360, params);
  }

  // ---- the service side (west in the canonical plan): farms, water, crawlerway, buildings, roads, fence
  const jitter = (s: number): number => (rnd() - 0.5) * 2 * s;
  const farms: { x: number; z: number; h: number; hx: number; hz: number; kind: 'lox-ch4' | 'lh2' }[] = [];
  const fs = C.farms.scale;
  farms.push({ x: -260 * D + jitter(8 * D), z: 190 * D + jitter(6 * D), h: 30 + jitter(8), hx: r1(34 * fs), hz: r1(26 * fs), kind: 'lox-ch4' });
  if (C.farms.lh2) farms.push({ x: -300 * D + jitter(8 * D), z: -160 * D + jitter(6 * D), h: -20 + jitter(8), hx: r1(34 * fs), hz: r1(26 * fs), kind: 'lh2' });
  for (const f of farms) {
    const p: Record<string, number | string> = { propellant: f.kind, halfX: f.hx, halfZ: f.hz };
    if (fs !== 1) p['scale'] = fs;
    if (f.kind === 'lh2') p['sphereLabel'] = 'lh2';
    else Object.assign(p, { sphereLabel: 'lox', bulletLabel: 'lch4' });
    put('pad.tankFarm', f.x, f.z, f.h, p);
    // The farm's lines run to the pad's west corner of the mount, leaving through the gap in its berm.
    const tx = -(M.half + 4);
    const tz = Math.sign(f.z) * (M.half - 2);
    const sx = f.x + (f.hx + 2) * Math.sign(tx - f.x);
    const sz = f.z + (f.hz * 0.6) * Math.sign(tz - f.z);
    const len = Math.hypot(tx - sx, tz - sz);
    // (A bearing in the plan: east is +x, north is -z.)
    put('pad.pipeRun', sx, sz, (Math.atan2(tx - sx, -(tz - sz)) / DEG + 360) % 360, { length: r1(len), radius: f.kind === 'lh2' ? 0.3 : 0.28, count: f.kind === 'lh2' ? 2 : 3, height: 1.6, material: 'paint-pipe', loopEvery: 70 });
  }
  const W = C.water;
  const water = { x: -120 * D + jitter(5 * D), z: -110 * D + jitter(5 * D) };
  if (W) put('pad.waterTower', water.x, water.z, 0, { columnHeight: W.columnHeight, tankRadius: W.tankRadius, tankHalfHeight: W.tankHalfHeight, labels: 'h2o@135,0.34' });
  const terminal = { x: -150 * D + jitter(6 * D), z: 62 * D + jitter(4 * D) };
  const tSize = cls === 'heavy' ? [32, 14, 7] : cls === 'medium' ? [24, 12, 6] : [16, 10, 5];
  put('pad.building', terminal.x, terminal.z, 0, { sizeX: tSize[0]!, sizeZ: tSize[1]!, height: tSize[2]! });
  const pump = cls === 'light' ? null : { x: -(C.apronHalf * 0.4), z: -(C.apronHalf * 0.6) };
  if (pump) put('pad.building', pump.x, pump.z, 90, { sizeX: cls === 'heavy' ? 12 : 9, sizeZ: cls === 'heavy' ? 8 : 6, height: cls === 'heavy' ? 4.5 : 4 });
  // The water main from the tower to the pump house by the apron.
  if (W && pump) {
    const tx = pump.x - 4;
    const tz = pump.z;
    const sx = water.x + W.tankRadius * 0.9;
    const sz = water.z;
    put('pad.pipeRun', sx, sz, (Math.atan2(tx - sx, -(tz - sz)) / DEG + 360) % 360, { length: r1(Math.hypot(tx - sx, tz - sz)), radius: 0.5, count: 1, height: 1.5, material: 'paint-red', loopEvery: 200 });
  }
  const crawlerLength = C.crawler ? r1(330 * D) : 0;
  if (C.crawler) put('pad.crawlerway', -(C.apronHalf + crawlerLength / 2 + 1), 0, 90, { length: crawlerLength, trackWidth: C.crawler.trackWidth, median: C.crawler.median });

  // Roads: a perimeter loop open where the crawlerway crosses it, the access road from the west gate to the
  // apron, spurs to the farms, a spur to the tower's side of the apron.
  const west = -372 * D;
  const east = 214 * D;
  const S = 250 * D;
  const gap = C.crawler ? (C.crawler.trackWidth * 2 + C.crawler.median) / 2 + 2 : 0;
  const loop: [number, number][] = [
    [west, -0.74 * S],
    [0.87 * west, -0.98 * S],
    [0.4 * west, -S],
    [0.29 * east, -0.89 * S],
    [0.78 * east, -0.6 * S],
    [east, -0.18 * S],
    [east, 0.21 * S],
    [0.75 * east, 0.61 * S],
    [0.2 * east, 0.86 * S],
    [0.48 * west, 1.05 * S],
    [0.9 * west, 1.02 * S],
    [west, 0.6 * S],
  ];
  const access = 46 * D;
  const roadW = cls === 'light' ? 5 : 6;
  const roads: string[] = [];
  // (Without a crawlerway the loop is open where the access road comes through it.)
  const ends: [[number, number], [number, number]] = gap > 0 ? [[west, -gap], [west, gap]] : [[west, access - roadW], [west, access + roadW]];
  roads.push(`${path2(m, [ends[0], ...loop, ends[1]])}@${roadW}~${r1(Math.max(30 * D, 10))}`);
  roads.push(`${path2(m, [[west - 74 * D, access], [-(C.apronHalf + 0.5), access]])}@${roadW + 1}`);
  for (const f of farms) {
    const edge = f.z - Math.sign(f.z) * (f.hz + 10);
    // (A bend's radius is never under 10 m: the shoulders and the embankment's feet run beside the road on its inside.)
    if (f.z > 0) roads.push(`${path2(m, [[f.x - 40 * D, access], [f.x - 40 * D, (access + edge) / 2], [f.x, edge]])}@${roadW}~${r1(Math.max(14 * D, 10))}`);
    else roads.push(`${path2(m, [[west, f.z + 42 * D], [f.x - f.hx - 8, f.z + f.hz * 0.4]])}@${roadW}`);
  }
  const spurZ = 18 * D * (ring0 > 0 ? 1 : -1);
  roads.push(`${path2(m, [[east, spurZ], [C.apronHalf + 2, spurZ]])}@${roadW}`);
  // Stone pads under the farms, the water tower and the terminal; berms between the farms and the pad with a
  // gap where the lines pass; lamp posts along the access road.
  const stone: string[] = farms.map((f) => `${pt(m, f.x, f.z).join(',')},${r1(f.hx + 8)},${r1(f.hz + 8)},${bearing(m, f.h)}`);
  if (W) stone.push(`${pt(m, water.x, water.z).join(',')},${r1(W.tankRadius * 2.3)}`);
  stone.push(`${pt(m, terminal.x, terminal.z).join(',')},${tSize[0]! / 2 + 10},${tSize[1]! / 2 + 9},0`);
  const berms: string[] = [];
  for (const f of farms) {
    const phi = Math.atan2(f.z, -f.x) / DEG;
    const r = r1(f.hx * 1.75);
    for (const [a0, a1] of [[phi - 50, phi - 16], [phi + 4, phi + 44]] as [number, number][]) {
      const b0 = arcAngle(m, a0);
      const b1 = arcAngle(m, a1);
      berms.push(`${pt(m, f.x, f.z).join(',')},${r},${r1(Math.min(b0, b1))},${r1(Math.max(b0, b1))},${r1(3.2 * Math.sqrt(D))}`);
    }
  }
  const poles: string[] = [];
  for (let x = west - 28 * D; x < -(C.apronHalf + 20); x += 46 * D) poles.push(`${pt(m, x, access - 6).join(',')},${bearing(m, 180)}`);
  const gw: Record<string, number | string> = { berms: berms.join(';') };
  if (poles.length > 0) gw['poles'] = poles.join(';');
  out.push({ model: 'pad.groundworks', offsetEnu: [0, 0, 0], headingDeg: 0, params: gw });
  // Fence: the loop pushed out by 9 m, gates where the crawlerway and the access road come in from the west.
  const fence = loop.map(([x, z]) => {
    const l = Math.hypot(x - (west + east) / 2, z);
    return [x + ((x - (west + east) / 2) / l) * 9, z + (z / l) * 9] as [number, number];
  });
  const fx = Math.min(...fence.map((p) => p[0]));
  const fencePath: [number, number][] = [[fx, fence[0]![1]], ...fence.slice(1, -1), [fx, fence[fence.length - 1]![1]]];
  const gates = [`${pt(m, fx, access).join(',')},10,0`];
  if (C.crawler) gates.unshift(`${pt(m, fx, 0).join(',')},${r1(gap * 2 + 6)},1`);
  out.push({ model: 'pad.fence', offsetEnu: [0, 0, 0], headingDeg: 0, params: { path: path2(m, fencePath), closed: 1, fillet: r1(34 * D), height: 2.4, gates: gates.join(';') } });

  // ---- tracking cameras round the pad, parked vehicles by the terminal
  const camAngles = [37, -36, -125].slice(0, C.cameras);
  for (const a0 of camAngles) {
    const a = a0 + jitter(10);
    const rr = 165 * Math.sqrt(D) + jitter(8);
    const x = rr * Math.cos(a * DEG);
    const z = -rr * Math.sin(a * DEG);
    put('pad.cameraTower', x, z, (Math.atan2(-x, z) / DEG + 360) % 360, { height: cls === 'light' ? 8 : 11 });
  }
  const paints = ['paint-white-b', 'paint-grey', 'paint-white-b'];
  const nCars = cls === 'light' ? 2 : 3;
  for (let i = 0; i < nCars; i++) {
    const x = terminal.x - tSize[0]! / 2 - 5.5;
    const z = terminal.z + (i - 1) * 7.5;
    put('pad.vehicle', x, z, i % 2 === 0 ? 0 : 180, { kind: i % 2, paint: paints[Math.floor(rnd() * paints.length)]! });
  }
  return { structures: out, earthworks: padWorks(out, { yard: C.apronHalf * 1.62, beds: stone.join(';'), roads: roads.join(';') }, pad.shape !== undefined) };
}

/**
 * Where the value of a pad's key stands in its site file's text: [start, end) of the value (an array or a
 * `$ref` object), found inside the pad's own entry. A pad without the key gets an empty list before its structures.
 */
function placeOf(text: string, padId: string, key: string, file: string): { text: string; at: [number, number] } {
  const start = text.indexOf(`"id": "${padId}"`);
  const structures = text.indexOf('"structures": ', start);
  const own = text.indexOf(`"${key}": `, start);
  if (start >= 0 && structures >= 0 && (own < 0 || own > structures)) text = `${text.slice(0, structures)}"${key}": [],${String.fromCharCode(10)}      ${text.slice(structures)}`;
  return { text, at: valueOf(text, padId, key, file) };
}

function valueOf(text: string, padId: string, name: string, file: string): [number, number] {
  const at = text.indexOf(`"id": "${padId}"`);
  const key = text.indexOf(`"${name}": `, at);
  if (at < 0 || key < 0) throw new Error(`${file}: no "${name}" in the entry of pad ${padId}`);
  const start = key + `"${name}": `.length;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      depth--;
      if (depth === 0) return [start, i + 1];
    }
  }
  throw new Error(`${file}: "${name}" of pad ${padId} does not close`);
}

/** A list in a site file: one entry a line, as LC-1's hand-made file has them. */
function listText(list: readonly object[]): string {
  const NL = String.fromCharCode(10);
  return `[${NL}${list.map((s) => `        ${JSON.stringify(s)}`).join(`,${NL}`)}${NL}      ]`;
}

async function main(): Promise<void> {
  const check = process.argv.includes('--check');
  const defs = await loadDefs(fsDefSource());
  let changed = 0;
  const fileOf = (siteId: string): string => path.resolve('data/defs/sites', `${siteId}.json`);
  // A pad drawn by hand: its structures are a `$ref` to a file of their own (Ka Lae LC-1). It stays as it is, and
  // the first of its class is the class's reference (its arms serve the vehicles that state no pad interface).
  // The tool's own are written inline, in the pad's entry.
  const texts = new Map(Object.values(defs.sites).map((s) => [s.id, readFileSync(fileOf(s.id), 'utf8')]));
  const handMade = (s: LaunchSiteDef, p: PadDef): boolean => {
    const text = texts.get(s.id)!;
    const [a, b] = valueOf(text, p.id, 'structures', fileOf(s.id));
    // (A `$ref` to `<site>.<pad>.structures.json` was this tool's first form of its output: it is replaced.)
    return text[a] === '{' && !text.slice(a, b).includes(`"${s.id}.${p.id}.structures.json"`);
  };
  for (const site of Object.values(defs.sites)) {
    const siteFile = fileOf(site.id);
    let siteText = texts.get(site.id)!;
    for (const pad of padsOf(site)) {
      if (handMade(site, pad)) continue;
      const reference = Object.values(defs.sites).flatMap((s) => padsOf(s).filter((p) => p.class === pad.class && handMade(s, p))).at(0) ?? null;
      const before = siteText;
      for (const [key, value] of Object.entries(layout(defs, site, pad, reference))) {
        const place = placeOf(siteText, pad.id, key, siteFile);
        const [a, b] = place.at;
        siteText = `${place.text.slice(0, a)}${listText(value)}${place.text.slice(b)}`;
      }
      if (siteText === before) continue;
      changed++;
      console.log(`${site.id}/${pad.id} (${pad.class}): ${check ? 'would change' : 'written'}`);
    }
    if (!check && siteText !== texts.get(site.id)) writeFileSync(siteFile, siteText);
  }
  if (check && changed > 0) {
    console.error(`pad layout: ${changed} pad(s) would change; run tools/vehicle/pad-layout.ts`);
    process.exitCode = 1;
  }
}

await main();
