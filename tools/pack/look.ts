/**
 * What a thing looks like, as triangles the bakers can work on, and its coarser levels: from the generator of a part or of a
 * structure, from a look put together from pieces (./thing.ts), and a whole vehicle from its parts.
 */
import type { DefLibrary } from '../../src/core/contracts/defs';
import type { QuatTuple } from '../../src/core/math/quat';
import type { Vec3Tuple } from '../../src/core/math/vec3';
import { FAR_TRIANGLES, LEVEL_ERROR_PIXELS, LEVEL_PIXELS, MID_TRIANGLES, type Level } from '../../src/core/packs';
import { padsOf } from '../../src/core/defs/sites';
import { paintedAs } from '../../src/render/shared/paint';
import { buildModels, hollowPart, hollowStructure, type BuiltModels, type ModelRequest } from '../../src/render/vehicle/modelBuild';
import { NEUTRAL_ANIM } from '../../src/render/vehicle/parts/types';
import { assembleVessel, vesselPartSnapshots } from '../../src/sim/vessel/public';
import { contentHashOf } from './packer';
import { HERE, isCut, isMarking, isTwoSided, MEAN, Numbering, shapeOf, type Piece, type Place } from './piece';
import { ballOf, joined, partOf, trianglesOf, turning, type Shape } from './shape';
import { outline, simplified, visible } from './simplify';
import { thingPieces } from './thing';

export interface Look {
  id: string;
  materials: string[];
  pieces: Piece[];
  centre: Vec3Tuple;
  radius: number;
}

export interface LookLevel {
  look: Look;
  level: Level;
}

// ----------------------------------------------------------------------------------------------- the sources

function finished(id: string, numbers: Numbering, pieces: Piece[]): Look {
  const all = joined(pieces.flatMap((x) => x.rest.map((at) => ({ shape: x.shape, at }))));
  return { id, materials: numbers.list, pieces, ...(all.p.length > 0 ? ballOf(all.p) : { centre: [0, 0, 0] as Vec3Tuple, radius: 1e-3 }) };
}

/** Every model of a generator, and where its pose puts it. */
function generated(id: string, models: BuiltModels, pose: (emit: (model: string, at: Place) => void) => void): Look {
  const rest = new Map<string, Place[]>();
  pose((model, at) => rest.set(model, [...(rest.get(model) ?? []), at]));
  const numbers = new Numbering();
  const pieces = Object.entries(models)
    .filter(([, m]) => m.lods[0]!.indices.length > 0)
    .map(([name, m]): Piece => ({ joint: name, zone: null, glass: false, rest: rest.get(name) ?? [], shape: shapeOf(m.lods[0]!, numbers) }));
  return finished(id, numbers, pieces);
}

/** The states of a part's modules where a vehicle of the library has it. */
function modulesOf(defs: DefLibrary, part: string): ReturnType<typeof vesselPartSnapshots>[number]['modules'] {
  const v = Object.values(defs.vehicles).find((x) => x.parts.some((p) => p.def === part));
  return v ? vesselPartSnapshots(assembleVessel(defs, v.id)).find((p) => p.def === part)!.modules : [];
}

export function partLook(defs: DefLibrary, id: string): Look {
  const def = defs.parts[id];
  if (!def) throw new Error(`there is no part "${id}"`);
  const model = def.look?.model;
  if (def.form && (model ? !('generator' in model) : !def.visual)) {
    const numbers = new Numbering();
    return finished(id, numbers, thingPieces(def.form, def.look ?? null, numbers));
  }
  if (model && 'generator' in model) return partLook({ ...defs, parts: { ...defs.parts, [id]: { ...def, look: null, visual: model as NonNullable<typeof def.visual> } } }, id);
  const visual = hollowPart(defs, id);
  return generated(id, buildModels(defs, { kind: 'part', defId: id }), (emit) =>
    visual.pose({ def, modules: modulesOf(defs, id), panel: null, anim: NEUTRAL_ANIM }, (model, p, q) => emit(model, { p: p ?? HERE.p, q: q ?? HERE.q })),
  );
}

export const structureLookId = (site: string, pad: string, index: number): string => `structure:${site}/${pad}/${index}`;

export function structureLook(defs: DefLibrary, siteId: string, padId: string, index: number): Look {
  const request: ModelRequest = { kind: 'structure', siteId, padId, index, levelGround: false };
  const visual = hollowStructure(defs, request);
  const models = buildModels(defs, request);
  const drawn = new Set<string>();
  const look = generated(structureLookId(siteId, padId, index), models, (emit) =>
    visual.pose(
      { night: 0, arms: 1, crewArm: 1 },
      (model, p, q, opts) => {
        if (opts?.shadowProxy) return;
        drawn.add(model);
        emit(model, { p: p ?? HERE.p, q: q ?? HERE.q });
      },
      { arms: false, crewArm: false },
    ),
  );
  // What only casts a shadow is no part of a picture.
  return finished(look.id, Object.assign(new Numbering(), { list: look.materials }), look.pieces.filter((x) => drawn.has(x.joint!)));
}

export const vehicleLookId = (id: string): string => `vehicle:${id}`;

/** A whole vehicle as it stands on a pad: one piece, each part in its own colours. */
export function vehicleLook(defs: DefLibrary, id: string, partOfLibrary: (part: string) => Look): Look {
  const numbers = new Numbering();
  const parts: { shape: Shape; at: Place }[] = [];
  for (const part of vesselPartSnapshots(assembleVessel(defs, id))) {
    const look = partOfLibrary(part.def);
    const renumber = look.materials.map((m) => numbers.of(paintedAs(m, defs.parts[part.def]!.look?.paint)));
    const { x, y, z, w } = part.localRot;
    const turn = turning([x, y, z, w]);
    for (const piece of look.pieces) {
      const shape: Shape = { ...piece.shape, material: Uint16Array.from(piece.shape.material, (m) => renumber[m]!) };
      for (const at of piece.rest) {
        const p = new Float64Array(3);
        turn(Float64Array.from(at.p), 0, p, 0);
        parts.push({ shape, at: { p: [p[0]! + part.localPos.x, p[1]! + part.localPos.y, p[2]! + part.localPos.z], q: product([x, y, z, w], at.q) } });
      }
    }
  }
  return finished(vehicleLookId(id), numbers, [{ joint: null, zone: null, glass: false, rest: [HERE], shape: joined(parts) }]);
}

export function product(a: QuatTuple, b: QuatTuple): QuatTuple {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

/** The structures of a pad, as numbers of its list. */
export function structuresOf(defs: DefLibrary, siteId: string, padId: string): number[] {
  const pad = padsOf(defs.sites[siteId]!).find((p) => p.id === padId);
  if (!pad) throw new Error(`site "${siteId}" has no pad "${padId}"`);
  return pad.structures.map((_, i) => i);
}

// ------------------------------------------------------------------------------------------------ the print

/** What a look is, in a word: its shape to a tenth of a millimetre and its materials. */
export function printOf(look: Look): string {
  const chunks: Buffer[] = [Buffer.from(JSON.stringify([look.materials, look.pieces.map((x) => [x.joint, x.zone, x.glass, x.rest.map((r) => [r.p, r.q].flat().map((c) => Math.round(c * 1e4)))])]))];
  const whole = (a: ArrayLike<number>, k: number): Buffer => Buffer.from(Int32Array.from({ length: a.length }, (_, i) => Math.round(a[i]! * k)).buffer);
  for (const { shape: s } of look.pieces) chunks.push(whole(s.p, 1e4), whole(s.n, 100), whole(s.uv, 1000), whole(s.mask, 15), whole(s.index, 1), whole(s.material, 1));
  return contentHashOf(Buffer.concat(chunks));
}

// ----------------------------------------------------------------------------------------------- the levels

/** How far a level may be from the near one, m. */
export const reachOf = (look: Look, level: Exclude<Level, 0>): number => (LEVEL_ERROR_PIXELS / LEVEL_PIXELS[level - 1]!) * 2 * look.radius;

/** Side of the picture on which must be seen what a level keeps, px. */
const SIGHT = 1024;
const MID_SIGHT = 512;
const FAR_SIGHT = 128;

const drawnTriangles = (pieces: readonly Piece[]): number => pieces.reduce((s, x) => s + trianglesOf(x.shape) * x.rest.length, 0);

/** Levels 1, 2 and 3. */
export function levelsOf(near: Look): LookLevel[] {
  const twoSided = near.materials.map(isTwoSided);
  const open = near.materials.map((id) => isCut(id) || isMarking(id));
  const all = near.pieces.map((x) => ({ ...x, shape: x.zone === null ? visible(x.shape, SIGHT, (m) => twoSided[m]!, (m) => open[m]!) : x.shape }));
  /** Of what a finer level left over, which may be `spent` off already. */
  const coarser = (pieces: readonly Piece[], level: 1 | 2, spent: number): Piece[] =>
    pieces
      .map((x) => ({ ...x, shape: simplified(x.shape, reachOf(near, level) - spent) }))
      // A piece of its own that is under a pixel is left out.
      .filter((x) => trianglesOf(x.shape) > 0 && 2 * ballOf(x.shape.p).radius > reachOf(near, level) / 2);
  const out: LookLevel[] = [];
  const first = coarser(all, 1, 0);
  if (first.length > 0) out.push({ look: { ...near, pieces: first }, level: 1 });
  const second = coarser(first, 2, reachOf(near, 1));
  if (second.length > 0) out.push({ look: drawnTriangles(second) > MID_TRIANGLES ? midLevel(near, first, second) : { ...near, pieces: second }, level: 2 });
  let far = farLevel(near, second, twoSided, reachOf(near, 3) - reachOf(near, 2));
  // Thin things that stand apart need every bit of the way they may be off.
  if (far && drawnTriangles(far.pieces) > FAR_TRIANGLES) far = farLevel(near, all, twoSided, reachOf(near, 3));
  if (far) out.push({ look: far, level: 3 });
  return out;
}

/** What a level without maps calls a material. A slot of paint has none. */
const meanOf = (id: string): string => (id.startsWith('@') ? id : id + MEAN);

/**
 * Level 2 of a thing of many maps and materials, whose edges `simplified` must keep: its solid faces grow together over
 * them, each piece by itself since it moves by itself, and are drawn with the means of their maps. What is cut out or
 * painted on keeps its map: without it a fence is a wall.
 */
function midLevel(near: Look, finer: readonly Piece[], second: readonly Piece[]): Look {
  const twoSided = near.materials.map(isTwoSided);
  const fine = near.materials.map((id) => isCut(id) || isMarking(id));
  const those = (s: Shape, are: boolean): Shape => partOf(s, [...s.material.keys()].filter((t) => fine[s.material[t]!] === are));
  const holes = second.map((x) => ({ ...x, shape: those(x.shape, true) }));
  const reach = reachOf(near, 2) - reachOf(near, 1);
  const plain = finer
    .map((x) => ({ ...x, shape: those(x.shape, false) }))
    .map((x) => ({ ...x, shape: x.zone === null && trianglesOf(x.shape) > 0 ? visible(x.shape, MID_SIGHT, (m) => twoSided[m]!) : x.shape }))
    // What a small piece needs beyond its share the larger ones do without.
    .sort((a, b) => drawnTriangles([a]) - drawnTriangles([b]));
  let room = MID_TRIANGLES - drawnTriangles(holes);
  let left = drawnTriangles(plain);
  const pieces = plain.map((x): Piece => {
    const share = Math.max(0, Math.min(1, room / Math.max(1, left)));
    left -= drawnTriangles([x]);
    const solid = outline(x.shape, reach, Math.floor(trianglesOf(x.shape) * share));
    room -= trianglesOf(solid) * x.rest.length;
    const own = holes.find((h) => h.joint === x.joint && h.zone === x.zone && h.glass === x.glass);
    const plainNumbers = { ...solid, material: solid.material.map((m) => m + near.materials.length) };
    return { ...x, shape: joined([plainNumbers, ...(own ? [own.shape] : [])].map((shape) => ({ shape, at: HERE }))) };
  });
  return { ...near, materials: [...near.materials, ...near.materials.map(meanOf)], pieces: pieces.filter((x) => trianglesOf(x.shape) > 0 && 2 * ballOf(x.shape.p).radius > reachOf(near, 2) / 2) };
}

/** The whole thing at rest in one piece of few triangles, without maps and markings. */
function farLevel(near: Look, pieces: readonly Piece[], twoSided: readonly boolean[], reach: number): Look | null {
  const whole = joined(pieces.flatMap((x) => x.rest.map((at) => ({ shape: x.shape, at }))));
  const plain = near.materials.map((id) => !isMarking(id));
  const keep: number[] = [];
  whole.material.forEach((m, t) => void (plain[m] && keep.push(t)));
  if (keep.length === 0) return null;
  const shape = outline(visible(partOf(whole, keep), FAR_SIGHT, (m) => twoSided[m]!), reach, FAR_TRIANGLES);
  if (trianglesOf(shape) === 0) return null;
  return { ...near, materials: near.materials.map(meanOf), pieces: [{ joint: null, zone: null, glass: false, rest: [HERE], shape }] };
}
