/**
 * THE BOUND OF THE STABLE SURFACE ON THE HOME BODIES (the Earth and the Moon), BY PLACE (the lead's decisions of
 * 2026-12-01): tools/bodies/terrain-bounds.ts proves tile sets of global levels held whole in memory; the home
 * bodies have 131,070 and 32,766 global tiles and sparse regional levels above them (the launch sites, the lunar
 * sites). This tool makes the same proof by STREAMING: one exhaustive pass over EVERY baked height tile of EVERY
 * level above the resident one, a tile at a time, each against the stable surface over its own footprint.
 *
 *   node tools/dev/heavy.mjs --class=bake -- npx tsx tools/bodies/terrain-bounds-home.ts [--bodies earth,moon] [--max-level 5] [--dump out/scratch/dir]
 *
 * ONE COMMAND REGENERATES EVERYTHING from the baked tiles, deterministically (the tiles are read in a fixed order
 * and nothing but them and the definitions enters): tools/bodies/sources/terrain-bounds-home.json (the record) and
 * src/terrain/provenFieldsHome.ts (the fields the provider reads, by content hash). Run it after every bake of
 * either body: a tile set baked again has no field, and the provider then answers null for it.
 *
 * What is proven (src/terrain/surfaceBounds.ts, facts 1 to 3): the stable surface of a home body is the surface of
 * its resident level R (3) alone; the ground at any band is a convex combination of the surfaces of the levels
 * from R up, global and sparse alike (the coverage weights of sparse levels are between 0 and 1), plus the
 * amplification. So the largest value, over every tile of every level above R, of (the tile's Bezier net - the net
 * of its level-R ancestor on the same cells) bounds (data ground - stable surface) everywhere, and the largest
 * over the tiles that reach into a cell of a grid bounds it over that cell: THE FIELD (src/terrain/
 * surfaceField.ts), kept per cell of level ACC_LEVEL here and written at the level of FIELD_LEVEL. A tile nine
 * levels finer than R covers half a cell of its ancestor: the net of that half cell.
 *
 * NOT IN THE MEMORY OF A STORE, so the seams are not reconciled as at run time: a shared sample of two tiles of
 * different quanta may differ from its run-time value by half the coarser quantum (0.25 m). SEAM_ALLOWANCE (1 m)
 * covers it on both nets (0.25 m x the largest absolute weight sum of a control value, 1.78, twice).
 *
 * THE SEA. On a body with an ocean a craft meets the water where the ground is under sea level. A cell whose
 * ground cannot stand above the sea (the greatest control value of its net + the most the amplification raises
 * <= sea level) has nothing to meet and counts nothing. Every other cell counts its whole (ground - stable
 * surface), WITH THE STABLE SURFACE WHERE IT IS, under the sea included: the island measures the hand-over of a
 * height query from the stable surface itself (IslandEnv.terrainHeight), not from the sea, so an island that
 * rises from a sea floor the stable level does not resolve stands its whole height over the sea floor above
 * what the query is measured from. (Until 2026-12-01 this tool took the smaller of that and the height over the
 * sea: right for the regime's trigger, which is measured from the sea, and too small for the query.)
 *
 * NOT IN THE PROOF: the blend rings of the pads' flatten discs. Inside a disc both surfaces are the pad; in a
 * ring ground and stable surface are mixed with the pad by the same weight, so their difference is a share of
 * the natural one, but the collision surface interpolates across a quad in which that weight changes: metres
 * (the weight's change over a quad of 0.15 m x the pad's height over the natural stable surface).
 *
 * It writes the record: per body the bound and its parts, the ten worst places (the worst tile of each, at least
 * a degree apart) with latitude, longitude, level and the height of the ground there, the bound over each of
 * the regions the original mission flies (REGIONS: from tests/mission's record of the flight) and the envelope
 * there, and the description of the field (level, unit, bytes, the share of the surface over 1,200 and 2,000 m).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TileRect } from '../../src/core/contracts/terrain';
import { fsDefSource } from '../../src/core/defs/fsSource';
import { loadDefs } from '../../src/core/defs/loader';
import type { FaceId } from '../../src/core/geo/cubeSphere';
import { decodeTileFile } from '../../src/core/geo/tileCodec';
import { BodyTerrain, faceStDir } from '../../src/terrain/body';
import { createFsTileSource } from '../../src/terrain/fsTileSource';
import { amplificationBound, bezierNet, collisionQuadReach, NET_SIZE, slopeBound } from '../../src/terrain/surfaceBounds';
import { encodeFieldCells, fieldUnit, SurfaceField, type SurfaceFieldRecord } from '../../src/terrain/surfaceField';
import { TileStore } from '../../src/terrain/tileStore';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RECORD = path.join(repoRoot, 'tools', 'bodies', 'sources', 'terrain-bounds-home.json');
const TABLE = path.join(repoRoot, 'src', 'terrain', 'provenFieldsHome.ts');
const BOUNDS = path.join(repoRoot, 'src', 'terrain', 'provenBoundsHome.ts');
const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const DEG = Math.PI / 180;
/** What the unreconciled seams can add to a difference of two nets, m (the module comment). */
const SEAM_ALLOWANCE = 1;
/** The level the pass keeps its cells at (every tile of a level from 2 on has whole cells of it). */
const ACC_LEVEL = 10;
/**
 * The level of the field of each body (docs/handoff/solar-system-sim.md R2.10 has the numbers the choice was
 * made on, from the cells of this pass at levels 6 to 10). The Earth, level 8 (cells of 20 to 39 km): the bound
 * exceeds 1,200 m on 13 % of the surface and 2,000 m on 0.7 % (level 9: 8 % and 0.2 %, for 3.4 times the bytes;
 * no level brings the launch site under 1,200 m: its own 2 km hold 1,297 m). The Moon, level 6 (cells of 14 to
 * 43 km): its relief above the stable surface is nowhere steep but at the two poles.
 */
const FIELD_LEVEL: Record<string, number> = { earth: 8, moon: 6 };
const DEFAULT_FIELD_LEVEL = 7;
/** Outward rounding to the centimetre, with a centimetre for the arithmetic (as tools/bodies/terrain-bounds.ts). */
const up = (v: number): number => Math.ceil(v * 100) / 100 + 0.01;

interface Region {
  body: string;
  name: string;
  /** A disc (centre, radius km) or a box of latitude and longitude (degrees). */
  latDeg: number;
  lonDeg: number;
  radiusKm: number;
  box?: { lat0: number; lat1: number; lon0: number; lon1: number };
}
/**
 * Where the original mission flies below a few kilometres (tests/mission: the record of the flight; the scenario
 * lunar-direct): the pad at Ka Lae and the ascent to 6 km of altitude (4 km downrange at 15 km of altitude), the
 * landing site in Mare Tranquillitatis and the band its approach from a low-inclination orbit lies in, the
 * splashdown at 15.07 N 140.80 W.
 */
const REGIONS: Region[] = [
  { body: 'earth', name: 'launch: Ka Lae, 2 km about the pad (the ascent to 2 km of radar altitude)', latDeg: 18.987556, lonDeg: -155.603239, radiusKm: 2 },
  { body: 'earth', name: 'launch: Ka Lae, 10 km about the pad (the ascent to 6 km of altitude)', latDeg: 18.987556, lonDeg: -155.603239, radiusKm: 10 },
  { body: 'earth', name: 'launch: Ka Lae, 30 km about the pad', latDeg: 18.987556, lonDeg: -155.603239, radiusKm: 30 },
  { body: 'earth', name: 'the island of Hawaii, 150 km about the pad', latDeg: 18.987556, lonDeg: -155.603239, radiusKm: 150 },
  { body: 'earth', name: 'splashdown: 30 km about 15.07 N 140.80 W', latDeg: 15.072, lonDeg: -140.803, radiusKm: 30 },
  { body: 'earth', name: 'splashdown: 300 km about 15.07 N 140.80 W', latDeg: 15.072, lonDeg: -140.803, radiusKm: 300 },
  { body: 'moon', name: 'landing: Mare Tranquillitatis, 10 km about the site', latDeg: 0.661471, lonDeg: 23.435999, radiusKm: 10 },
  { body: 'moon', name: 'landing: 100 km about the site', latDeg: 0.661471, lonDeg: 23.435999, radiusKm: 100 },
  { body: 'moon', name: 'approach: latitude -3 to 4.5, 20 degrees of longitude either side of the site', latDeg: 0.661471, lonDeg: 23.435999, radiusKm: 700, box: { lat0: -3, lat1: 4.5, lon0: 3.4, lon1: 43.5 } },
];

interface Place {
  bound: number;
  raw: number;
  level: number;
  face: number;
  x: number;
  y: number;
  latDeg: number;
  lonDeg: number;
  /** The highest ground of the cell the bound stands in, m above the reference radius. */
  ground: number;
}

const dirOf = (latDeg: number, lonDeg: number): { x: number; y: number; z: number } => ({ x: Math.cos(latDeg * DEG) * Math.cos(lonDeg * DEG), y: Math.cos(latDeg * DEG) * Math.sin(lonDeg * DEG), z: Math.sin(latDeg * DEG) });

/** The greatest value of the envelope over a region, by a dense scan of it (a description for the record). */
function envelopeOver(field: SurfaceField, r: Region, radius: number): number {
  let worst = 0;
  if (r.box) {
    for (let a = 0; a <= 200; a++) {
      for (let b = 0; b <= 800; b++) {
        const v = field.at(dirOf(r.box.lat0 + ((r.box.lat1 - r.box.lat0) * a) / 200, r.box.lon0 + ((r.box.lon1 - r.box.lon0) * b) / 800));
        if (v > worst) worst = v;
      }
    }
    return worst;
  }
  const c = dirOf(r.latDeg, r.lonDeg);
  const east = { x: -Math.sin(r.lonDeg * DEG), y: Math.cos(r.lonDeg * DEG), z: 0 };
  const north = { x: c.y * east.z - c.z * east.y, y: c.z * east.x - c.x * east.z, z: c.x * east.y - c.y * east.x };
  for (let ring = 0; ring <= 200; ring++) {
    const angle = ((r.radiusKm * 1000) / radius) * (ring / 200);
    for (let k = 0; k < 360; k++) {
      const e = Math.sin(angle) * Math.cos(k * DEG);
      const n = Math.sin(angle) * Math.sin(k * DEG);
      const v = field.at({ x: Math.cos(angle) * c.x + e * east.x + n * north.x, y: Math.cos(angle) * c.y + e * east.y + n * north.y, z: Math.cos(angle) * c.z + e * east.z + n * north.z });
      if (v > worst) worst = v;
    }
  }
  return worst;
}

async function main(): Promise<void> {
  const defs = await loadDefs(fsDefSource(path.join(repoRoot, 'data', 'defs')));
  const tiles = createFsTileSource(path.join(repoRoot, 'data', 'tiles'));
  const wanted = (arg('bodies') ?? 'earth,moon').split(',');
  const maxLevelArg = arg('max-level') === undefined ? Infinity : Number(arg('max-level'));
  const dump = arg('dump');
  // a run cut short by --max-level proves nothing: it writes its record under out/scratch and no field
  const cutRun = maxLevelArg !== Infinity;
  const recordOut = cutRun ? path.join(repoRoot, 'out', 'scratch', 'terrain-bounds', 'terrain-bounds-home.cut.json') : RECORD;
  const record: { description: string; bodies: Record<string, { contentHash: string } & Record<string, unknown>> } = fs.existsSync(RECORD)
    ? (JSON.parse(fs.readFileSync(RECORD, 'utf8')) as { description: string; bodies: Record<string, { contentHash: string } & Record<string, unknown>> })
    : { description: '', bodies: {} };
  record.description =
    'The proven bound of (ground - stable surface) on the home bodies, by place (tools/bodies/terrain-bounds-home.ts: one streaming pass over every baked height tile of every level above the resident one, each against the stable surface over its own footprint). Metres. src/terrain/provenFieldsHome.ts holds the fields the provider answers stableSurfaceBoundAt from, by content hash.';
  // the fields of the bodies this run does not name stay as they are
  const fields: Record<string, SurfaceFieldRecord> = {};
  if (fs.existsSync(TABLE)) {
    for (const line of fs.readFileSync(TABLE, 'utf8').split('\n')) {
      const m = /^ {2}'([0-9a-f]+)': (\{.*\}),$/.exec(line);
      if (m) fields[m[1]!] = JSON.parse(m[2]!) as SurfaceFieldRecord;
    }
  }
  const fine = new Float64Array(NET_SIZE * NET_SIZE);
  const coarse = new Float64Array(NET_SIZE * NET_SIZE);
  const diff = new Float64Array(NET_SIZE * NET_SIZE);

  for (const id of wanted) {
    const def = defs.bodies[id]!;
    const terrainDef = def.terrain!;
    const manifest = await tiles.manifest(terrainDef.tileset);
    const hl = manifest.layers['height']!;
    const g = hl.globalMaxLevel;
    const R = Math.min(g, manifest.residentHeightLevel, terrainDef.residentLevel ?? Infinity);
    const sparse = Object.keys(hl.coverage).map(Number);
    const deepest = Math.max(g, ...sparse);
    const top = Math.min(deepest, maxLevelArg);
    const sea = def.ocean ? def.ocean.seaLevel : null;
    const radius = def.radius;
    const regions = REGIONS.filter((r) => r.body === id);
    const regionDir = regions.map((r) => dirOf(r.latDeg, r.lonDeg));
    const regionBest: (Place | null)[] = regions.map(() => null);
    const started = process.hrtime.bigint();

    // the amplification: what it raises anywhere (the sea rule needs it), and what it lowers the stable surface itself by
    const store = new TileStore(tiles, 1024 ** 3, null);
    const model = new BodyTerrain(def, manifest, store, Object.values(defs.sites), R).model;
    const amp = amplificationBound(def, g, model);
    const ampRegional = amplificationBound(def, deepest, model);
    const stableDrop = amplificationBound(def, g, model, Math.log2((Math.PI * radius) / 256) - R).drop;

    const read = async (level: number, face: number, x: number, y: number): Promise<Float32Array> => {
      const file = await tiles.tile(terrainDef.tileset, 'height', { face: face as FaceId, level, x, y });
      if (!file) throw new Error(`${id}: height tile ${level}/${face}/${x}/${y} is missing`);
      const t = await decodeTileFile(file);
      if (t.kind !== 'height') throw new Error(`${id}: ${level}/${face}/${x}/${y} is no height tile`);
      return t.heights;
    };
    // The levels up to the stable one, whole: the stable surface, the largest step of each level's nets (the slope
    // across a collision quad) and how far each of these levels stands above each other (a band above the pinned one).
    const low: Map<number, Float32Array>[] = [];
    const step = new Array<number>(R + 1).fill(0);
    const above: number[][] = [];
    for (let c = 0; c <= R; c++) above.push(new Array<number>(R + 1).fill(0));
    for (let j = 0; j <= R; j++) {
      const n = 2 ** j;
      const map = new Map<number, Float32Array>();
      low.push(map);
      for (let face = 0; face < 6; face++) {
        for (let x = 0; x < n; x++) {
          for (let y = 0; y < n; y++) {
            const h = await read(j, face, x, y);
            map.set((face * n + x) * n + y, h);
            bezierNet(h, 1, 0, 0, 0, 1, fine);
            let s = step[j]!;
            for (let my = 0; my < NET_SIZE; my++) {
              const row = my * NET_SIZE;
              for (let mx = 0; mx < NET_SIZE; mx++) {
                const v = fine[row + mx]!;
                if (mx > 0 && Math.abs(v - fine[row + mx - 1]!) > s) s = Math.abs(v - fine[row + mx - 1]!);
                if (my > 0 && Math.abs(v - fine[row - NET_SIZE + mx]!) > s) s = Math.abs(v - fine[row - NET_SIZE + mx]!);
              }
            }
            step[j] = s;
            for (let i = 0; i < j; i++) {
              const d = j - i;
              const per = 2 ** d;
              const ax = x >> d;
              const ay = y >> d;
              bezierNet(low[i]!.get((face * 2 ** i + ax) * 2 ** i + ay)!, 1, 0, ((x - ax * per) * 256) / per, ((y - ay * per) * 256) / per, per, coarse);
              let hi = -Infinity;
              let lo = Infinity;
              for (let k = 0; k < fine.length; k++) {
                const v = fine[k]! - coarse[k]!;
                if (v > hi) hi = v;
                if (v < lo) lo = v;
              }
              if (hi > above[i]![j]!) above[i]![j] = hi;
              if (-lo > above[j]![i]!) above[j]![i] = -lo;
            }
          }
        }
      }
    }
    const stable = low[R]!;
    const nR = 2 ** R;

    const accLevel = Math.max(ACC_LEVEL, FIELD_LEVEL[id] ?? DEFAULT_FIELD_LEVEL);
    const nA = 2 ** accLevel;
    const acc = new Float32Array(6 * nA * nA);
    const places: Place[] = [];
    let count = 0;
    let rawMax = -Infinity;
    const perLevel: { level: number; tiles: number; bound: number; raw: number }[] = [];
    for (let L = R + 1; L <= top; L++) {
      const n = 2 ** L;
      const rects: TileRect[] = L <= g ? [0, 1, 2, 3, 4, 5].map((face) => ({ face: face as FaceId, x0: 0, y0: 0, x1: n - 1, y1: n - 1 })) : (hl.coverage[String(L)] ?? []);
      const d = L - R;
      const per = 2 ** d;
      const cellAngle = (1.5 * (Math.PI / 2)) / (256 * n);
      const tileAngle = 256 * cellAngle;
      let levelBound = 0;
      let levelRaw = -Infinity;
      let levelTiles = 0;
      for (const rect of rects) {
        const face = rect.face;
        for (let x = rect.x0; x <= rect.x1; x++) {
          for (let y = rect.y0; y <= rect.y1; y++) {
            const h = await read(L, face, x, y);
            count++;
            levelTiles++;
            bezierNet(h, 1, 0, 0, 0, 1, fine);
            const ax = x >> d;
            const ay = y >> d;
            bezierNet(stable.get((face * nR + ax) * nR + ay)!, 1, 0, ((x - ax * per) * 256) / per, ((y - ay * per) * 256) / per, per, coarse);
            let maxDiff = -Infinity;
            let maxG = -Infinity;
            for (let k = 0; k < fine.length; k++) {
              const f = fine[k]!;
              const v = f - coarse[k]!;
              diff[k] = v;
              if (v > maxDiff) maxDiff = v;
              if (f > maxG) maxG = f;
            }
            if (maxDiff > rawMax) rawMax = maxDiff;
            if (maxDiff > levelRaw) levelRaw = maxDiff;
            const centre = faceStDir(face, -1 + (2 * (x + 0.5)) / n, -1 + (2 * (y + 0.5)) / n);
            const near: number[] = [];
            for (let r = 0; r < regions.length; r++) {
              const c = regionDir[r]!;
              const angle = Math.acos(Math.max(-1, Math.min(1, centre.x * c.x + centre.y * c.y + centre.z * c.z)));
              if (angle <= (regions[r]!.radiusKm * 1000) / radius + tileAngle) near.push(r);
            }
            // nothing of the tile can stand above the sea: nothing to meet
            const underSea = sea !== null && maxG + amp.rise <= sea;
            const cells = !underSea && (sea !== null || L < accLevel || near.length > 0);
            let bound = underSea ? 0 : Math.max(0, maxDiff);
            let at = { cx: 128, cy: 128, ground: maxG };
            if (cells) {
              bound = 0;
              const toAcc = L < accLevel ? 2 ** (accLevel - L) : 0;
              for (let cy = 0; cy < 256; cy++) {
                for (let cx = 0; cx < 256; cx++) {
                  let dMax = -Infinity;
                  let gMax = -Infinity;
                  for (let j = 0; j < 4; j++) {
                    const row = (3 * cy + j) * NET_SIZE + 3 * cx;
                    for (let i = 0; i < 4; i++) {
                      const dv = diff[row + i]!;
                      if (dv > dMax) dMax = dv;
                      const gv = fine[row + i]!;
                      if (gv > gMax) gMax = gv;
                    }
                  }
                  if (sea !== null && gMax + amp.rise <= sea) continue;
                  const v = dMax;
                  if (!(v > 0)) continue;
                  if (v > bound) {
                    bound = v;
                    at = { cx, cy, ground: gMax };
                  }
                  if (toAcc > 0) {
                    const tx = Math.floor((x + (cx + 0.5) / 256) * toAcc);
                    const ty = Math.floor((y + (cy + 0.5) / 256) * toAcc);
                    const ti = (face * nA + ty) * nA + tx;
                    if (v > acc[ti]!) acc[ti] = v;
                  }
                  if (near.length > 0) {
                    const p = faceStDir(face, -1 + (2 * (x + (cx + 0.5) / 256)) / n, -1 + (2 * (y + (cy + 0.5) / 256)) / n);
                    const lat = Math.asin(p.z) / DEG;
                    const lon = Math.atan2(p.y, p.x) / DEG;
                    for (const r of near) {
                      const reg = regions[r]!;
                      const c = regionDir[r]!;
                      const angle = Math.acos(Math.max(-1, Math.min(1, p.x * c.x + p.y * c.y + p.z * c.z)));
                      // a cell counts when any of it can lie in the region: its centre within the radius and a cell
                      const inside = reg.box
                        ? lat >= reg.box.lat0 - cellAngle / DEG && lat <= reg.box.lat1 + cellAngle / DEG && lon >= reg.box.lon0 - cellAngle / DEG && lon <= reg.box.lon1 + cellAngle / DEG
                        : angle <= (reg.radiusKm * 1000) / radius + cellAngle;
                      if (inside && (regionBest[r] === null || v > regionBest[r]!.bound)) regionBest[r] = { bound: v, raw: dMax, level: L, face, x, y, latDeg: lat, lonDeg: lon, ground: gMax };
                    }
                  }
                }
              }
            }
            if (L >= accLevel) {
              const ti = (face * nA + (y >> (L - accLevel))) * nA + (x >> (L - accLevel));
              if (bound > acc[ti]!) acc[ti] = bound;
            }
            if (bound > levelBound) levelBound = bound;
            const p = faceStDir(face, -1 + (2 * (x + (at.cx + 0.5) / 256)) / n, -1 + (2 * (y + (at.cy + 0.5) / 256)) / n);
            places.push({ bound, raw: maxDiff, level: L, face, x, y, latDeg: Math.asin(p.z) / DEG, lonDeg: Math.atan2(p.y, p.x) / DEG, ground: at.ground });
          }
        }
      }
      perLevel.push({ level: L, tiles: levelTiles, bound: Math.ceil(levelBound), raw: Math.ceil(levelRaw) });
      console.log(`${id} level ${L}: ${levelTiles} tiles, bound ${levelBound.toFixed(0)} m (raw ${levelRaw.toFixed(0)} m), ${(Number(process.hrtime.bigint() - started) / 1e9).toFixed(0)} s`);
    }
    if (dump) {
      fs.mkdirSync(dump, { recursive: true });
      fs.writeFileSync(path.join(dump, `${id}-acc${accLevel}.f32`), Buffer.from(acc.buffer, acc.byteOffset, acc.byteLength));
    }

    // THE FIELD: the cells of the pass at the field's level, as the provider reads them
    const fieldLevel = FIELD_LEVEL[id] ?? DEFAULT_FIELD_LEVEL;
    const nF = 2 ** fieldLevel;
    const shift = accLevel - fieldLevel;
    const cellsOf = new Float32Array(6 * nF * nF);
    for (let face = 0; face < 6; face++) {
      for (let y = 0; y < nA; y++) {
        for (let x = 0; x < nA; x++) {
          const v = acc[(face * nA + y) * nA + x]!;
          const k = (face * nF + (y >> shift)) * nF + (x >> shift);
          if (v > cellsOf[k]!) cellsOf[k] = v;
        }
      }
    }
    places.sort((a, b) => b.bound - a.bound);
    const dataBound = places.length ? places[0]!.bound : 0;
    const unit = fieldUnit(dataBound);
    const quad = collisionQuadReach(radius, terrainDef.maxRenderLevel);
    const slope = step.map((s, c) => Math.ceil(slopeBound(s, radius, c) * 1e4) / 1e4);
    const fieldRecord: SurfaceFieldRecord = {
      stableLevel: R,
      topLevel: top,
      level: fieldLevel,
      unit,
      max: up(dataBound),
      allowance: SEAM_ALLOWANCE,
      coarse: above.map((row, c) => row.map((v, L) => (L === c ? 0 : up(v + SEAM_ALLOWANCE)))),
      slope,
      cells: encodeFieldCells(cellsOf, unit),
    };
    const field = new SurfaceField(fieldRecord);
    // what the provider adds to the envelope at the pinned band (src/terrain/provider.ts)
    const beyond = SEAM_ALLOWANCE + amp.rise + stableDrop + slope[R]! * quad;
    const total = (data: number, rise: number): number => Math.ceil(data + SEAM_ALLOWANCE + rise + stableDrop + slope[R]! * quad);
    const worst: Place[] = [];
    for (const p of places) {
      if (worst.length >= 10) break;
      const dir = dirOf(p.latDeg, p.lonDeg);
      const apart = worst.every((w) => {
        const wd = dirOf(w.latDeg, w.lonDeg);
        return Math.acos(Math.max(-1, Math.min(1, dir.x * wd.x + dir.y * wd.y + dir.z * wd.z))) > DEG;
      });
      if (apart) worst.push(p);
    }
    const round = (p: Place): Place => ({ ...p, bound: Math.ceil(p.bound), raw: Math.ceil(p.raw), latDeg: Math.round(p.latDeg * 1000) / 1000, lonDeg: Math.round(p.lonDeg * 1000) / 1000, ground: Math.round(p.ground) });
    const cut = top < deepest;
    record.bodies[id] = {
      tileset: terrainDef.tileset,
      contentHash: manifest.contentHash,
      residentLevel: R,
      levels: `${R + 1}..${top}${cut ? ' (CUT SHORT by --max-level: not a proof)' : ''}`,
      tiles: count,
      perLevel,
      seaLevel: sea,
      dataBound: Math.ceil(dataBound),
      rawDataBound: Math.ceil(rawMax),
      seamAllowance: SEAM_ALLOWANCE,
      amplification: { rise: Math.ceil(amp.rise), basis: amp.basis, riseInsideTheFinestRegionalLevel: Math.ceil(ampRegional.rise), stableDrop: Math.ceil(stableDrop * 100) / 100 },
      quadTerm: Math.ceil(slope[R]! * quad * 100) / 100,
      bound: total(dataBound, amp.rise),
      worst: worst.map(round),
      regions: regions.map((r, i) => {
        const envelope = envelopeOver(field, r, radius);
        return {
          name: r.name,
          dataBound: regionBest[i] ? Math.ceil(regionBest[i]!.bound) : 0,
          bound: total(regionBest[i] ? regionBest[i]!.bound : 0, amp.rise),
          boundWithRegionalAmplification: total(regionBest[i] ? regionBest[i]!.bound : 0, ampRegional.rise),
          envelopeData: Math.ceil(envelope),
          envelope: Math.ceil(envelope + beyond),
          at: regionBest[i] ? round(regionBest[i]!) : null,
        };
      }),
      field: {
        level: fieldLevel,
        cells: cellsOf.length,
        unit,
        encodedBytes: fieldRecord.cells.length,
        note: 'the envelope of src/terrain/surfaceField.ts over these cells is the data part of stableSurfaceBoundAt; beyond it: the seam allowance, the amplification, what the amplification lowers the stable surface by, the quad term',
        beyondTheEnvelope: Math.ceil(beyond * 100) / 100,
        greatest: Math.ceil(Math.min(field.top, fieldRecord.max) + beyond),
        shareOver1200m: Math.round(field.shareAbove(1200 - beyond) * 1e5) / 1e5,
        shareOver2000m: Math.round(field.shareAbove(2000 - beyond) * 1e5) / 1e5,
        changePerMetreOfGround: Math.ceil(field.slopeBound(radius) * 1e4) / 1e4,
      },
    };
    const b = record.bodies[id] as unknown as { bound: number; dataBound: number; rawDataBound: number; field: Record<string, unknown>; regions: { name: string; dataBound: number; bound: number; envelope: number }[] };
    console.log(`${id}: ${count} tiles, levels ${R + 1}..${top}; data ${b.dataBound} m (raw ${b.rawDataBound} m) + seams ${SEAM_ALLOWANCE} + amplification ${Math.ceil(amp.rise)} (${Math.ceil(ampRegional.rise)} inside the finest regional level) + stable drop ${stableDrop.toFixed(2)} + quad ${(slope[R]! * quad).toFixed(2)} = BOUND ${b.bound} m`);
    for (const p of worst) console.log(`  worst: ${Math.ceil(p.bound)} m at lat ${p.latDeg.toFixed(3)} lon ${p.lonDeg.toFixed(3)}, level ${p.level} tile ${p.face}/${p.x}/${p.y}, ground ${p.ground.toFixed(0)} m`);
    for (const r of b.regions) console.log(`  region "${r.name}": data ${r.dataBound} m -> bound ${r.bound} m; the envelope there ${r.envelope} m`);
    console.log(`  field: ${JSON.stringify(b.field)}`);
    if (cut || cutRun) console.log(`  NOT A PROOF (--max-level ${top}): the field of ${id} is not written`);
    else fields[manifest.contentHash] = fieldRecord;
    fs.mkdirSync(path.dirname(recordOut), { recursive: true });
    fs.writeFileSync(recordOut, `${JSON.stringify(record)}\n`);
  }
  if (cutRun) {
    console.log(`wrote ${path.relative(repoRoot, recordOut)} (cut short: the record and the fields in the tree are untouched)`);
    return;
  }
  // only the fields of the tile sets the record names (a body baked again loses its old field)
  const live = new Set(Object.values(record.bodies).map((b) => b.contentHash));
  const rowsOf = (said: (of: SurfaceFieldRecord) => object): string =>
    Object.keys(fields)
      .filter((hash) => live.has(hash))
      .sort()
      .map((hash) => `  '${hash}': ${JSON.stringify(said(fields[hash]!))},`)
      .join('\n');
  fs.writeFileSync(
    TABLE,
    `// Generated by tools/bodies/terrain-bounds-home.ts from an exhaustive pass over the baked height tiles of the home
// bodies: do not edit (run the tool). The fields of surfaceField.ts by the content hash of the tile set each was
// proven on (\`TileManifest.contentHash\`); tools/bodies/sources/terrain-bounds-home.json is the record.
import type { SurfaceFieldRecord } from './surfaceField';

export const PROVEN_HOME_FIELDS: Readonly<Record<string, SurfaceFieldRecord>> = {
${rowsOf((f) => f)}
};
`,
  );
  fs.writeFileSync(
    BOUNDS,
    `// Generated by tools/bodies/terrain-bounds-home.ts beside provenFieldsHome.ts: do not edit (run the tool). What those
// records say of each body as a whole, without the cells.
import type { SurfaceFieldBounds } from './surfaceField';

export const PROVEN_HOME_BOUNDS: Readonly<Record<string, SurfaceFieldBounds>> = {
${rowsOf(({ cells: _, ...bounds }) => bounds)}
};
`,
  );
  console.log(`wrote ${path.relative(repoRoot, RECORD)}, ${path.relative(repoRoot, TABLE)} and ${path.relative(repoRoot, BOUNDS)}`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
