/**
 * THE PROOF OF A BODY'S TERRAIN BOUNDS (review 1 of solar-system-sim, the fix round: "the bounds the simulation
 * relies on are proven, not sampled"). For every body of the staged library whose tile set is baked under
 * data/tiles and has no sparse levels, one EXHAUSTIVE pass over every height tile of every level:
 *
 *   node tools/dev/heavy.mjs --class=bake -- npx tsx tools/bodies/terrain-bounds.ts [--bodies mars,iapetus]
 *
 * Per body it holds the whole pyramid resident (seams reconciled exactly as at run time), builds the Bezier net
 * of every tile (src/terrain/surfaceBounds.ts: a bicubic surface lies inside its net) and, for every tile of a
 * level j and every coarser level i <= 3, the net of level i's surface on the same cells, and records
 *   - per level the least and the greatest value of its surface,
 *   - for i <= 3 the greatest value of (level j - level i) and, for j <= 3, of (level i - level j),
 *   - for i <= 3 the largest step between adjacent control values (the slope bound),
 * rounded outward to the centimetre. With the amplification's bound by construction that is: the proven top and
 * bottom of the ground, and the proven height of the ground above the stable surface of each resident level.
 *
 * It writes
 *   tools/bodies/sources/terrain-bounds.json   the record per body with its provenance (content hash of the
 *                                              tile set, tile count, the parts of every bound); bodies not
 *                                              named by --bodies keep their record
 *   src/terrain/provenSurfaces.ts              the proofs keyed by content hash, which the provider reads
 *   src/terrain/provenFields.ts                the same bound BY PLACE (src/terrain/surfaceField.ts): per cell of a
 *                                              grid of level `fieldLevelOf` the greatest value of (a tile's net - the
 *                                              net of its ancestor of the resident level in use on the same cells)
 *                                              over every tile of every finer level that reaches into the cell
 * and prints the table of the hand-off. No data is downloaded: every number comes from the baked tiles, read in a
 * fixed order: the same tiles give the same files. Run it after every bake of a body (a tile set baked again has
 * neither proof nor field, and the provider answers null for it).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FaceId } from '../../src/core/geo/cubeSphere';
import { fsDefSource } from '../../src/core/defs/fsSource';
import { loadDefs } from '../../src/core/defs/loader';
import { BodyTerrain } from '../../src/terrain/body';
import { createFsTileSource } from '../../src/terrain/fsTileSource';
import { AWAY_RESIDENT_LEVEL } from '../../src/terrain/provider';
import { SEAM_ALL } from '../../src/terrain/seams';
import { amplificationBound, bezierNet, collisionQuadReach, NET_SIZE, PROVEN_STABLE_LEVELS, slopeBound, stableBoundFromProof, type SurfaceProof } from '../../src/terrain/surfaceBounds';
import { encodeFieldCells, fieldUnit, SurfaceField, type SurfaceFieldRecord } from '../../src/terrain/surfaceField';
import { TileStore } from '../../src/terrain/tileStore';
import { tileNumber } from '../../src/terrain/util';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RECORD = path.join(repoRoot, 'tools', 'bodies', 'sources', 'terrain-bounds.json');
const TABLE = path.join(repoRoot, 'src', 'terrain', 'provenSurfaces.ts');
const FIELDS = path.join(repoRoot, 'src', 'terrain', 'provenFields.ts');
/**
 * The level of the field by place of a tile set whose deepest level is g: two levels below it (a cell of the field
 * is 64 x 64 cells of the finest tiles), at most 6 (6 x 64 x 64 cells: a cell is 83 km across on Mars, 149 km on
 * Venus). The stable surface is level 2: what stands above it has no structure finer than this that a trigger
 * of kilometres could use, and the fields are compiled into every client.
 */
const fieldLevelOf = (g: number): number => Math.min(6, g + 2);
const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
/** Outward rounding to the centimetre, with a centimetre for the arithmetic. */
const up = (v: number): number => Math.ceil(v * 100) / 100 + 0.01;
const down = (v: number): number => Math.floor(v * 100) / 100 - 0.01;

export interface BodyBoundsRecord {
  tileset: string;
  contentHash: string;
  radius: number;
  globalMaxLevel: number;
  tiles: number;
  proof: SurfaceProof;
  /** The data surfaces of every level together, m. */
  dataMin: number;
  dataMax: number;
  amplification: { rise: number; drop: number; basis: string };
  /** dataMax + rise and dataMin - drop: the proven top and bottom of every height the provider answers. */
  provenTop: number;
  provenBottom: number;
  /**
   * The bound by place at the resident level an away body is held at: the description of the field in
   * src/terrain/provenFields.ts (its level, unit and size, the greatest and the median value of
   * `stableSurfaceBoundAt`, the share of the surface where it exceeds 1,200 m and 2,000 m and the most it changes
   * per metre of ground).
   */
  field: { stableLevel: number; level: number; cells: number; unit: number; encodedBytes: number; beyondTheEnvelope: number; greatest: number; median: number; shareOver1200m: number; shareOver2000m: number; changePerMetreOfGround: number };
  /**
   * Per resident level R: the proven bound of (ground - stable surface) at the pinned band, its data part alone, and
   * that band, m; and the WITNESS of the data part: the level whose surface stands highest above level R's, a
   * direction in the cell where the nets differ most, and the difference the two surfaces really have there (the
   * largest of 81 points of that cell): how close to attained the proven number is.
   */
  stable: Record<string, { band: number; data: number; bound: number; witness: { level: number; dir: [number, number, number]; found: number } | null }>;
}

async function main(): Promise<void> {
  const defs = await loadDefs(fsDefSource(path.join(repoRoot, 'data', 'defs')));
  const tiles = createFsTileSource(path.join(repoRoot, 'data', 'tiles'));
  const wanted = arg('bodies')?.split(',');
  const record: { description: string; bodies: Record<string, BodyBoundsRecord> } = fs.existsSync(RECORD)
    ? (JSON.parse(fs.readFileSync(RECORD, 'utf8')) as { description: string; bodies: Record<string, BodyBoundsRecord> })
    : { description: '', bodies: {} };
  record.description =
    'Proven bounds of the baked terrain of each body (tools/bodies/terrain-bounds.ts: an exhaustive pass over every height tile of every level; src/terrain/surfaceBounds.ts states what is proven and how). Heights in metres above the reference radius. The staged terrain sections take maxElevation from provenTop; src/terrain/provenSurfaces.ts holds the proofs by content hash.';
  const ids = Object.keys(defs.bodies)
    .filter((id) => defs.bodies[id]!.terrain !== null && (!wanted || wanted.includes(id)))
    .sort();
  const fine = new Float64Array(NET_SIZE * NET_SIZE);
  const coarse = new Float64Array(NET_SIZE * NET_SIZE);
  // the fields of the bodies this run does not name stay as they are
  const fields: Record<string, SurfaceFieldRecord> = {};
  if (fs.existsSync(FIELDS)) {
    for (const line of fs.readFileSync(FIELDS, 'utf8').split('\n')) {
      const m = /^ {2}'([0-9a-f]+)': (\{.*\}),$/.exec(line);
      if (m) fields[m[1]!] = JSON.parse(m[2]!) as SurfaceFieldRecord;
    }
  }
  for (const id of ids) {
    const def = defs.bodies[id]!;
    const manifest = await tiles.manifest(def.terrain!.tileset);
    const hl = manifest.layers['height']!;
    const g = hl.globalMaxLevel;
    if (Object.values(hl.coverage).some((rects) => rects.length > 0)) {
      console.log(`${id.padEnd(10)} NOT PROVEN: its tile set has sparse levels above ${g} (this pass proves tile sets of global levels only)`);
      continue;
    }
    const started = process.hrtime.bigint();
    const store = new TileStore(tiles, 3 * 1024 ** 3, null);
    const terrain = new BodyTerrain(def, manifest, store, Object.values(defs.sites), g);
    if (!terrain.works.empty) {
      console.log(`${id.padEnd(10)} NOT PROVEN: it has earthworks (their level is outside this pass)`);
      continue;
    }
    await store.ensure(terrain.pyramidRequests(g), null, true);
    const stableLevels = Math.min(g, PROVEN_STABLE_LEVELS);
    const levelMin = new Array<number>(g + 1).fill(Infinity);
    const levelMax = new Array<number>(g + 1).fill(-Infinity);
    const above: number[][] = [];
    for (let c = 0; c <= stableLevels; c++) above.push(new Array<number>(g + 1).fill(-Infinity));
    const step = new Array<number>(stableLevels + 1).fill(0);
    /** Where above[i][j] was found: the tile of level j and the position in its net. */
    const where: ({ face: number; x: number; y: number; k: number } | null)[][] = above.map((row) => row.map(() => null));
    let count = 0;
    // the field by place, of the stable level an away body is held at (the provider's own rule for it)
    const fieldStable = Math.min(g, manifest.residentHeightLevel, def.terrain!.residentLevel ?? Infinity, AWAY_RESIDENT_LEVEL);
    const FIELD_LEVEL = fieldLevelOf(g);
    const nF = 2 ** FIELD_LEVEL;
    const cellsOf = new Float32Array(6 * nF * nF);
    for (let j = 0; j <= g; j++) {
      const n = 2 ** j;
      for (let face = 0; face < 6; face++) {
        for (let x = 0; x < n; x++) {
          for (let y = 0; y < n; y++) {
            const e = terrain.heightRef.maps[j]!.get(tileNumber(j, face, x, y));
            if (!e || e.state !== 'resident' || !e.q) throw new Error(`${id}: height tile ${j}/${face}/${x}/${y} is not resident`);
            if (e.seamDone !== SEAM_ALL) throw new Error(`${id}: the seams of height tile ${j}/${face}/${x}/${y} are not reconciled (${e.seamDone.toString(2)})`);
            count++;
            bezierNet(e.q, e.scale, e.offset, 0, 0, 1, fine);
            let lo = Infinity;
            let hi = -Infinity;
            for (let k = 0; k < fine.length; k++) {
              const v = fine[k]!;
              if (v < lo) lo = v;
              if (v > hi) hi = v;
            }
            if (lo < levelMin[j]!) levelMin[j] = lo;
            if (hi > levelMax[j]!) levelMax[j] = hi;
            if (j <= stableLevels) {
              let s = step[j]!;
              for (let my = 0; my < NET_SIZE; my++) {
                const row = my * NET_SIZE;
                for (let mx = 0; mx < NET_SIZE; mx++) {
                  const v = fine[row + mx]!;
                  if (mx > 0) {
                    const d = Math.abs(v - fine[row + mx - 1]!);
                    if (d > s) s = d;
                  }
                  if (my > 0) {
                    const d = Math.abs(v - fine[row - NET_SIZE + mx]!);
                    if (d > s) s = d;
                  }
                }
              }
              step[j] = s;
            }
            for (let i = 0; i < j && i <= stableLevels; i++) {
              const d = j - i;
              const ax = x >> d;
              const ay = y >> d;
              const a = terrain.heightRef.maps[i]!.get(tileNumber(i, face, ax, ay));
              if (!a || a.state !== 'resident' || !a.q) throw new Error(`${id}: height tile ${i}/${face}/${ax}/${ay} is not resident`);
              const per = 2 ** d;
              bezierNet(a.q, a.scale, a.offset, (x - (ax << d)) * (256 / per), (y - (ay << d)) * (256 / per), per, coarse);
              let dLo = Infinity;
              let dHi = -Infinity;
              let kHi = 0;
              for (let k = 0; k < fine.length; k++) {
                const v = fine[k]! - coarse[k]!;
                if (v < dLo) dLo = v;
                if (v > dHi) {
                  dHi = v;
                  kHi = k;
                }
              }
              if (dHi > above[i]![j]!) {
                above[i]![j] = dHi;
                where[i]![j] = { face, x, y, k: kHi };
              }
              if (i === fieldStable) {
                if (j >= FIELD_LEVEL) {
                  const ti = (face * nF + (y >> (j - FIELD_LEVEL))) * nF + (x >> (j - FIELD_LEVEL));
                  if (dHi > cellsOf[ti]!) cellsOf[ti] = dHi;
                } else {
                  // a cell of the tile lies in one cell of the field: the greatest of its 16 control values there
                  const toField = 2 ** (FIELD_LEVEL - j);
                  for (let cy = 0; cy < 256; cy++) {
                    const ty = Math.floor((y + (cy + 0.5) / 256) * toField);
                    for (let cx = 0; cx < 256; cx++) {
                      let dMax = -Infinity;
                      for (let b = 0; b < 4; b++) {
                        const row = (3 * cy + b) * NET_SIZE + 3 * cx;
                        for (let a = 0; a < 4; a++) {
                          const v = fine[row + a]! - coarse[row + a]!;
                          if (v > dMax) dMax = v;
                        }
                      }
                      const ti = (face * nF + ty) * nF + Math.floor((x + (cx + 0.5) / 256) * toField);
                      if (dMax > cellsOf[ti]!) cellsOf[ti] = dMax;
                    }
                  }
                }
              }
              if (j <= stableLevels && -dLo > above[j]![i]!) above[j]![i] = -dLo;
            }
          }
        }
      }
    }
    const proof: SurfaceProof = {
      levelMin: levelMin.map(down),
      levelMax: levelMax.map(up),
      above: above.map((row, c) => row.map((v, L) => (L === c ? 0 : up(v)))),
      slope: step.map((s, c) => Math.ceil(slopeBound(s, def.radius, c) * 1e4) / 1e4),
    };
    const amp = amplificationBound(def, g, terrain.model);
    const dataMin = Math.min(...proof.levelMin);
    const dataMax = Math.max(...proof.levelMax);
    const lambda0 = (Math.PI * def.radius) / 256;
    const quad = collisionQuadReach(def.radius, def.terrain!.maxRenderLevel);
    // THE FIELD: its greatest value is the proof's own (the top code stands for it), its coarse part the proof's
    let fieldMax = 0;
    for (let L = fieldStable + 1; L <= g; L++) fieldMax = Math.max(fieldMax, proof.above[fieldStable]![L]!);
    const unit = fieldUnit(fieldMax);
    const fieldRecord: SurfaceFieldRecord = {
      stableLevel: fieldStable,
      topLevel: g,
      level: FIELD_LEVEL,
      unit,
      max: fieldMax,
      allowance: 0,
      coarse: proof.above.slice(0, fieldStable + 1).map((row) => row.slice(0, fieldStable + 1)),
      slope: proof.slope.slice(0, fieldStable + 1),
      cells: encodeFieldCells(cellsOf, unit),
    };
    fields[manifest.contentHash] = fieldRecord;
    const field = new SurfaceField(fieldRecord);
    // what the provider adds to the envelope at the pinned band (src/terrain/provider.ts)
    const fieldBeyond = amp.rise + amplificationBound(def, g, terrain.model, terrain.log2Lambda0 - fieldStable).drop + proof.slope[fieldStable]! * quad;
    const sortedCells = Array.from(cellsOf).sort((a, b) => a - b);
    const stable: BodyBoundsRecord['stable'] = {};
    for (let R = 0; R <= stableLevels; R++) {
      let witness: BodyBoundsRecord['stable'][string]['witness'] = null;
      let L = -1;
      for (let j = R + 1; j <= g; j++) if (L < 0 || above[R]![j]! > above[R]![L]!) L = j;
      const w = L < 0 ? null : where[R]![L]!;
      if (w) {
        const cx = Math.min(255, Math.floor((w.k % NET_SIZE) / 3));
        const cy = Math.min(255, Math.floor(Math.floor(w.k / NET_SIZE) / 3));
        const ev = terrain.main;
        let found = -Infinity;
        let dir: [number, number, number] = [0, 0, 0];
        for (let a = 0; a <= 8; a++) {
          for (let b = 0; b <= 8; b++) {
            ev.setFaceSt(w.face as FaceId, -1 + (2 * (w.x + (cx + a / 8) / 256)) / 2 ** L, -1 + (2 * (w.y + (cy + b / 8) / 256)) / 2 ** L);
            const d = ev.dataChain(terrain.log2Lambda0 - L) - ev.dataChain(terrain.log2Lambda0 - R);
            if (d > found) {
              found = d;
              dir = [ev.dx, ev.dy, ev.dz];
            }
          }
        }
        witness = { level: L, dir, found: Math.round(found * 100) / 100 };
      }
      stable[String(R)] = {
        witness,
        band: Math.round(lambda0 * 2 ** -R * 100) / 100,
        data: up(stableBoundFromProof(proof, R, R, 0, 0)!),
        bound: up(stableBoundFromProof(proof, R, R, amp.rise, quad, amplificationBound(def, g, terrain.model, terrain.log2Lambda0 - R).drop)!),
      };
    }
    record.bodies[id] = {
      tileset: def.terrain!.tileset,
      contentHash: manifest.contentHash,
      radius: def.radius,
      globalMaxLevel: g,
      tiles: count,
      proof,
      dataMin,
      dataMax,
      amplification: { rise: up(amp.rise), drop: up(amp.drop), basis: amp.basis },
      // from the rounded parts, so that the record's own numbers add up
      provenTop: up(dataMax + up(amp.rise)),
      provenBottom: down(dataMin - up(amp.drop)),
      field: {
        stableLevel: fieldStable,
        level: FIELD_LEVEL,
        cells: cellsOf.length,
        unit,
        encodedBytes: fieldRecord.cells.length,
        beyondTheEnvelope: Math.ceil(fieldBeyond * 100) / 100,
        greatest: Math.ceil(Math.min(field.top, fieldMax) + fieldBeyond),
        median: Math.ceil(sortedCells[sortedCells.length >> 1]! + fieldBeyond),
        shareOver1200m: Math.round(field.shareAbove(1200 - fieldBeyond) * 1e5) / 1e5,
        shareOver2000m: Math.round(field.shareAbove(2000 - fieldBeyond) * 1e5) / 1e5,
        changePerMetreOfGround: Math.ceil(field.slopeBound(def.radius) * 1e4) / 1e4,
      },
      stable,
    };
    const seconds = Number(process.hrtime.bigint() - started) / 1e9;
    const r = record.bodies[id]!;
    const t = def.terrain!;
    console.log(
      `${id.padEnd(10)} g ${g} tiles ${String(count).padStart(5)} data ${r.dataMin.toFixed(0).padStart(7)}..${r.dataMax.toFixed(0).padStart(6)} amp +${r.amplification.rise.toFixed(0)}/-${r.amplification.drop.toFixed(0)} proven ${r.provenBottom.toFixed(0)}..${r.provenTop.toFixed(0)} declared ${t.minElevation}..${t.maxElevation} | above stable: ` +
        Object.entries(stable)
          .map(([R, s]) => `L${R} data ${s.data.toFixed(0)}${s.witness ? ` (found ${s.witness.found.toFixed(0)})` : ''} bound ${s.bound.toFixed(0)}`)
          .join(', ') +
        ` | field L${FIELD_LEVEL} unit ${unit} m, ${fieldRecord.cells.length} B, median ${r.field.median} greatest ${r.field.greatest}, over 1,200 m ${(100 * r.field.shareOver1200m).toFixed(1)} % over 2,000 m ${(100 * r.field.shareOver2000m).toFixed(1)} % | ${seconds.toFixed(0)} s`,
    );
  }
  const sorted: typeof record = { description: record.description, bodies: {} };
  for (const id of Object.keys(record.bodies).sort()) sorted.bodies[id] = record.bodies[id]!;
  fs.writeFileSync(RECORD, `${JSON.stringify(sorted, null, 2)}\n`);
  const byHash = Object.values(sorted.bodies).sort((a, b) => (a.contentHash < b.contentHash ? -1 : 1));
  const rows = byHash.map((r) => `  '${r.contentHash}': ${JSON.stringify(r.proof)},`).join('\n');
  fs.writeFileSync(
    TABLE,
    `// Generated by tools/bodies/terrain-bounds.ts from an exhaustive pass over the baked height tiles: do not edit
// (run the tool). The proofs of surfaceBounds.ts by the content hash of the tile set each was proven on
// (\`TileManifest.contentHash\`); tools/bodies/sources/terrain-bounds.json is the record with its provenance.
import type { SurfaceProof } from './surfaceBounds';

export const PROVEN_SURFACES: Readonly<Record<string, SurfaceProof>> = {
${rows}
};
`,
  );
  // only the fields of the tile sets the record names (a body baked again loses its old field)
  const live = new Set(byHash.map((r) => r.contentHash));
  const fieldRows = Object.keys(fields)
    .filter((hash) => live.has(hash))
    .sort()
    .map((hash) => `  '${hash}': ${JSON.stringify(fields[hash])},`)
    .join('\n');
  fs.writeFileSync(
    FIELDS,
    `// Generated by tools/bodies/terrain-bounds.ts from an exhaustive pass over the baked height tiles: do not edit
// (run the tool). The fields of surfaceField.ts (the bound of the stable surface by place, at the resident level an
// away body is held at) by the content hash of the tile set each was proven on (\`TileManifest.contentHash\`);
// tools/bodies/sources/terrain-bounds.json is the record.
import type { SurfaceFieldRecord } from './surfaceField';

export const PROVEN_FIELDS: Readonly<Record<string, SurfaceFieldRecord>> = {
${fieldRows}
};
`,
  );
  console.log(`wrote ${path.relative(repoRoot, RECORD)}, ${path.relative(repoRoot, TABLE)} and ${path.relative(repoRoot, FIELDS)} (${byHash.length} tile sets)`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
