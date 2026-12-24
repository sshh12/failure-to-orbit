/**
 * One picture of everything a thing's author has to look at: it from five sides beside somebody 1.80 m tall, what it is made of for whoever
 * runs into it, people in its seats, its coarse levels as large as they are seen, every room, every seat's view, every joint at both ends.
 */
import { PNG } from 'pngjs';
import type { FormDef, LookPiece } from '../../src/core/contracts/form';
import { v3, type Vec3Tuple as V } from '../../src/core/math/vec3';
import { jointPosition } from '../../src/core/form/pose';
import { newHuman, HUMAN_SIZE, PIECE_SIZE, PIECES as BODY_PIECES, poseHuman, type HumanSeat } from '../../src/render/shared/human';
import { MeshBuilder, xf, type BuiltMesh, type Xf } from '../../src/render/vehicle/geom/builder';
import { add, boundsOf, cross, dot, endsOf, hangsOn, long, placeAt, solidBody, sub, unit, type Body, type State } from '../../src/render/vehicle/kit/bodies';
import { doorwaysOf, middleOf, solidsAt, uprightOf } from '../../src/render/vehicle/kit/check';
import { makeLook } from '../../src/render/vehicle/kit/make';
import { View, type Camera } from './raster';
import type { Loaded } from './load';

const CELL = [640, 420] as const;
const COLUMNS = 4;
const RED: V = [0.9, 0.08, 0.05];
const GREEN: V = [0.1, 0.8, 0.15];
const YELLOW: V = [1, 0.75, 0.05];
const BLUE: V = [0.15, 0.4, 1];
const AMBER: V = [1, 0.35, 0.03];
/** The largest a level is seen at, pixels across. */
const SEEN_AT = [Infinity, 220, 60, 20] as const;

interface Mesh {
  joint: string | null;
  mesh: BuiltMesh;
}

/** Solids as something to look at. */
function solidMesh(bodies: readonly Body[]): BuiltMesh {
  const b = new MeshBuilder(0);
  b.mat('paint-grey').masks(0, 1, 0, 0);
  for (const { faces } of bodies) {
    b.begin(true, 'solid');
    for (const { n, corners } of faces) {
      const t = unit(sub(corners[1]!, corners[0]!));
      const ids = corners.map((p) => b.v(...p, ...n, ...t, 0, 0));
      for (let i = 1; i + 1 < ids.length; i++) b.tri(ids[0]!, ids[i]!, ids[i + 1]!);
    }
  }
  return b.build();
}

/** What is drawn at a level: its look, or without one its solids in grey and the pieces its kits brought. */
function meshesOf({ part, pieces, id }: Loaded, level: 0 | 1 | 2 | 3): Mesh[] {
  const model = part.look?.model;
  if (model && 'kit' in model) return makeLook(model.kit, level, id);
  const form = part.form!;
  const joints = new Set(form.solids.map((s) => s.on ?? null));
  const grey = [...joints].map((joint): Mesh => ({ joint, mesh: solidMesh(form.solids.filter((s) => (s.on ?? null) === joint && !s.when && !s.hullOnly).map(solidBody)) }));
  return [...grey, ...(pieces.length > 0 ? makeLook(pieces, level, id) : [])];
}

/** Somebody in clothes: at `p` with the soles, or the hips when they sit. */
function person(p: V, ahead: V, up: V, seat: HumanSeat | null): { mesh: BuiltMesh; at: Xf } {
  const out = new Float32Array(HUMAN_SIZE);
  poseHuman(
    { mode: seat ? 'station' : 'stand', suited: false, v: v3.zero(), moved: v3.zero(), turned: 0, g: 9.81, down: v3.new(0, 0, -1), look: { yaw: 0, pitch: 0 }, hold: null, path: null, seat, reach: null, floor: [0, 0], seed: 3, t: 0, dt: 1 },
    newHuman(),
    out,
  );
  const kit = BODY_PIECES.map((part, i): LookPiece => {
    const k = i * PIECE_SIZE;
    return { piece: 'person-part', zone: null, at: [out[k]!, out[k + 1]!, out[k + 2]!], turn: [out[k + 3]!, out[k + 4]!, out[k + 5]!, out[k + 6]!], mirrored: false, materials: { '*': 'paint-amber' }, args: { part, wear: 'clothes' } };
  });
  const left = cross(up, ahead);
  const at = new Float64Array([ahead[0], left[0], up[0], p[0], ahead[1], left[1], up[1], p[1], ahead[2], left[2], up[2], p[2]]);
  return { mesh: makeLook(kit, 1, 'person')[0]!.mesh, at };
}

const flat = (d: V, up: V): V => unit(add(d, up, -dot(d, up)));

export function sheetOf(thing: Loaded): Buffer {
  const form: FormDef = thing.part.form!;
  const up = uprightOf(form, thing.kind);
  // Ahead on a level: +Y for what lies on its keel, a side of what stands on its tail.
  const ahead: V = Math.abs(up[1]) > 0.9 ? [0, 0, 1] : flat([0, 1, 0], up);
  const right = cross(ahead, up);
  const levels = ([0, 1, 2, 3] as const).map((l) => meshesOf(thing, l));
  const meshes = levels[0]!;
  const paints = thing.part.look?.paint ?? {};
  const paint = (slot: string): V => thing.paints[paints[slot]?.default ?? '']?.color ?? [0.3, 0.32, 0.2];

  const cells: { w: number; h: number; draw: () => View }[] = [];
  const all: V[] = [];
  for (const { joint, mesh } of meshes) all.push(...cornersIn(mesh, placeAt(form, joint, form.rest)));
  const { min, max } = boundsOf(all);
  const middle = add(min, sub(max, min), 0.5);
  const radius = long(sub(max, min)) / 2;
  const half = (d: V): number => Math.abs(d[0] * (max[0] - min[0])) / 2 + Math.abs(d[1] * (max[1] - min[1])) / 2 + Math.abs(d[2] * (max[2] - min[2])) / 2;
  const ground = dot(middle, up) - half(up);

  /** Draws the thing in a state; what hangs on `tinted` in another colour. Panes come last. */
  const draw = (view: View, state: State, of: readonly Mesh[] = meshes, tinted?: string): void => {
    for (const { joint, mesh } of of) view.mesh(mesh, placeAt(form, joint, state), { paint, ...(tinted !== undefined && hangsOn(form, joint, tinted) ? { tint: AMBER } : {}) });
  };
  const cell = (caption: string, camera: Camera, paintOn: (view: View) => void, [w, h]: readonly [number, number] = CELL): void => {
    cells.push({
      w,
      h,
      draw: () => {
        const view = new View(w, h, camera);
        paintOn(view);
        view.words(caption, 8, h - 12, 10);
        return view;
      },
    });
  };
  const from = (dir: V, fill = 1.15, of = middle, r = radius, fov = 30): Camera => {
    const d = unit(dir);
    const height = Math.abs(dot(d, up)) > 0.95 ? ahead : up;
    return { eye: add(of, d, View.fit(r, 2 * fill * 210, 420, fov)), look: of, up: height, fov };
  };
  const mix = (a: number, b: number, c: number): V => add(add(add([0, 0, 0], right, a), ahead, b), up, c);

  // Beside it, where it hides nothing.
  const beside = add(add(add(middle, right, half(right) + 0.6), ahead, half(ahead) * 0.6), up, ground - dot(middle, up));
  const scale = person(beside, ahead, up, null);
  const whole = (view: View): void => {
    draw(view, form.rest);
    view.mesh(scale.mesh, scale.at);
  };
  const facing = `${thing.part.name}, ${[right, ahead, up].map((d) => (2 * half(d)).toFixed(2)).join(' x ')} m`;
  cell(`${facing}, from ahead`, from(mix(-0.75, 1, 0.45)), whole);
  cell('from behind', from(mix(0.75, -1, 0.45)), whole);
  cell('from the left', from(mix(-1, 0, 0.02)), whole);
  cell('from the right', from(mix(1, 0, 0.02)), whole);
  cell('from above', from(up), whole);
  cell('from below', from(mix(-0.3, 0.4, -1)), (view) => draw(view, form.rest));

  const solids = solidsAt(form, form.rest);
  cell('solids red, floors for wheels green, ways in yellow, sockets blue', from(mix(-0.75, 1, 0.6)), (view) => {
    draw(view, form.rest);
    for (const s of solids) for (const f of s.body.faces) f.corners.forEach((p, i) => view.line(p, f.corners[(i + 1) % f.corners.length]!, RED));
    lines(view, form);
  });
  if (form.stations.length > 0) {
    const sat = form.stations.map((s) => {
      const [u, a] = [unit(s.up), flat(s.look, unit(s.up))];
      const l = cross(u, a);
      const own = (p: V) => v3.new(dot(sub(p, s.at), a), dot(sub(p, s.at), l), dot(sub(p, s.at), u));
      const pair = (x: [V, V] | null) => (x ? ([own(x[0]), own(x[1])] as const) : null);
      return person(s.at, a, u, { pose: s.pose ?? 'sit', back: s.back, hands: pair(s.hands), feet: pair(s.feet) });
    });
    // What is nearer to the eye than they are is left out.
    const side = Math.max(...form.stations.map((s) => -dot(sub(s.at, middle), right))) + 0.4;
    const near = View.fit(radius, 480, 420, 30);
    cell('who sits in it, cut open', { eye: add(middle, mix(-1, 0.25, 0.2), near), look: middle, up, fov: 30, near: near - side }, (view) => {
      draw(view, form.rest);
      for (const s of sat) view.mesh(s.mesh, s.at);
    });
  }
  cells.push({ w: CELL[0], h: CELL[1], draw: () => levelsOf(levels, from(mix(-0.75, 1, 0.45)), middle, radius, (view, of) => draw(view, form.rest, of)) });

  for (const z of form.zones) {
    const state: State = { ...form.rest, ...z.when };
    const u = z.up ? unit(z.up) : up;
    const mid = middleOf(z);
    const { min: lo, max: hi } = boundsOf(z.pieces.flatMap((p) => [add(p.at, p.size, -0.5), add(p.at, p.size, 0.5)]));
    const door = doorwaysOf(thing).find((w) => w.rooms.includes(z));
    if (door) {
      const side = dot(sub(mid, door.sill), door.through) > 0 ? 1 : -1;
      const eye = add(add(door.sill, door.through, side * 0.15), u, Math.min(1.6, door.height * 0.8));
      cell(`room "${z.id}" from its ${door.name}`, { eye, look: add(mid, u, -0.2), up: u, fov: 80 }, (view) => draw(view, state));
      const far = add(add(mid, sub(mid, eye), 0.8), u, 0);
      cell(`room "${z.id}", looking back`, { eye: far, look: add(eye, u, -0.4), up: u, fov: 80 }, (view) => draw(view, state));
    }
    const across = long(sub(hi, lo)) / 2;
    const above = View.fit(across, 400, 420, 40);
    const top = Math.max(dot(lo, u), dot(hi, u)) - dot(mid, u);
    cell(`room "${z.id}" from above, its ceiling off`, { eye: add(mid, u, above), look: mid, up: flat(Math.abs(u[1]) > 0.9 ? [0, 0, 1] : [0, 1, 0], u), fov: 40, near: above - top + 0.5 }, (view) => {
      draw(view, state);
      lines(view, form);
    });
  }
  for (const s of form.stations) cell(`what one sees from "${s.id}"`, { eye: s.eye, look: add(s.eye, s.look), up: s.up, fov: 75 }, (view) => draw(view, form.rest));

  for (const j of form.joints) {
    const ends = endsOf(j);
    if (!ends || jointPosition(j, ends[0]) === jointPosition(j, ends[1])) continue;
    const spots = ends.map((x) => {
      const state = { ...form.rest, [j.channel]: x };
      return [...meshes.filter((m) => hangsOn(form, m.joint, j.id)).flatMap((m) => cornersIn(m.mesh, placeAt(form, m.joint, state))), ...solidsAt(form, state).filter((s) => hangsOn(form, s.def.on, j.id)).flatMap((s) => s.body.points)];
    });
    if (spots.flat().length === 0) continue;
    const b = boundsOf(spots.flat());
    const mid = add(b.min, sub(b.max, b.min), 0.5);
    const out = add(sub(mid, middle), up, 0.5 * radius);
    for (const x of ends) {
      const camera = from(add(unit(out), mix(-0.3, 0.45, 0.1)), 0.55, mid, Math.max(0.15, long(sub(b.max, b.min)) / 2));
      cell(`${j.id}: ${j.channel} ${Math.round(x * 100) / 100}`, camera, (view) => draw(view, { ...form.rest, [j.channel]: x }, meshes, j.id), [CELL[0] / 2, CELL[1] / 2]);
    }
  }
  return compose(cells);
}

function lines(view: View, form: FormDef): void {
  for (const d of form.drive) {
    const m = placeAt(form, d.on, form.rest);
    d.outline.forEach((p, i) => view.line(xf.apply(m, p), xf.apply(m, d.outline[(i + 1) % d.outline.length]!), GREEN, 3));
  }
  for (const s of form.stations) for (const p of s.paths) p.points.slice(1).forEach((q, i) => view.line(p.points[i]!, q, YELLOW, 4));
  for (const l of form.ladders) {
    const m = placeAt(form, l.on, form.rest);
    const at = [l.foot, l.from, l.to, l.head].flatMap((p) => (p ? [xf.apply(m, p)] : []));
    at.slice(1).forEach((q, i) => view.line(at[i]!, q, YELLOW, 4));
  }
  for (const r of form.rails) {
    const m = placeAt(form, r.on, form.rest);
    r.points.slice(1).forEach((q, i) => view.line(xf.apply(m, r.points[i]!), xf.apply(m, q), YELLOW, 2));
  }
  for (const s of form.sockets) {
    view.dot(s.at, BLUE);
    view.line(s.at, add(s.at, s.out, 0.4), BLUE, 3);
  }
}

/** The coarse levels side by side, none larger than it is ever seen. */
function levelsOf(levels: readonly (readonly Mesh[])[], camera: Camera, middle: V, radius: number, draw: (view: View, of: readonly Mesh[]) => void): View {
  const [w, h] = CELL;
  const back = new View(w, h, camera);
  back.words('levels 1, 2 and 3 as large as they are seen at most', 8, h - 12, 10);
  const dir = unit(sub(camera.eye, middle));
  [1, 2, 3].forEach((l, i) => {
    const size = [340, 160, 100][i]!;
    const view = new View(size, size, { ...camera, eye: add(middle, dir, View.fit(radius, SEEN_AT[l]!, size, camera.fov)) });
    draw(view, levels[l]!);
    back.inset(view, [0, 340, 520][i]!, [20, 110, 140][i]!);
  });
  return back;
}

function cornersIn(mesh: BuiltMesh, m: Xf): V[] {
  const { min, max } = mesh.bounds;
  return [0, 1, 2, 3, 4, 5, 6, 7].map((i) => xf.apply(m, [i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]]));
}

/** Cells left to right, small ones two on top of each other. */
function compose(cells: readonly { w: number; h: number; draw: () => View }[]): Buffer {
  const [w, h] = CELL;
  const large = cells.filter((c) => c.w === w);
  const small = cells.filter((c) => c.w !== w);
  const rows = Math.ceil(large.length / COLUMNS);
  const png = new PNG({ width: w * COLUMNS, height: rows * h + Math.ceil(small.length / (2 * COLUMNS)) * (h / 2) });
  png.data.fill(255);
  large.forEach((c, i) => c.draw().into(png, (i % COLUMNS) * w, Math.floor(i / COLUMNS) * h));
  small.forEach((c, i) => c.draw().into(png, (i % (2 * COLUMNS)) * c.w, rows * h + Math.floor(i / (2 * COLUMNS)) * c.h));
  return PNG.sync.write(png, { deflateLevel: 3, filterType: 1 });
}
