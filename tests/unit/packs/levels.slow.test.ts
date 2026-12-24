import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { padsOf } from '@/core/defs/sites';
import { FAR_TRIANGLES, LEVEL_ERROR_PIXELS, LEVEL_PIXELS, MID_TRIANGLES, openPiece, type MeshEntry } from '@/core/packs';
import { structureLookId, structuresOf, vehicleLookId, type Look } from '../../../tools/pack/look';
import { LookStore } from '../../../tools/pack/lookStore';
import { isCut, isMarking, isTwoSided } from '../../../tools/pack/piece';
import { farthest, joined, Nearest, partOf, samplesOf, sightOf, trianglesOf, type Shape } from '../../../tools/pack/shape';
import type { Content } from '../../../tools/pack/writePack';
import { loadLibrary } from '../../../tools/sim/realWorld';

let defs: DefLibrary;
let store: LookStore;
beforeAll(async () => {
  defs = await loadLibrary();
  store = new LookStore(defs);
});

/** A level as the renderer gets it, at rest. */
function drawn({ entry, bytes }: Content): Shape {
  const mesh = entry as unknown as MeshEntry;
  const data = Uint8Array.from(bytes);
  return joined(
    mesh.pieces.flatMap((p) => {
      const o = openPiece(mesh, p, data);
      const shape: Shape = { p: Float64Array.from(o.positions), n: o.normals, uv: o.uvs, mask: new Float32Array(o.positions.length), index: Uint32Array.from(o.indices), material: new Uint16Array(o.indices.length / 3) };
      return p.rest.map((at) => ({ shape, at }));
    }),
  );
}

const POINTS = 3000;
const SPOTS = 40_000;

interface Near {
  whole: Shape;
  /** Without what is painted on it, and of that what one cannot look through. */
  plain: Shape;
  solid: Shape;
  twoSided: (material: number) => boolean;
}

function nearOf(look: Look): Near {
  const whole = joined(look.pieces.flatMap((x) => x.rest.map((at) => ({ shape: x.shape, at }))));
  const those = (is: (id: string) => boolean): Shape => partOf(whole, [...whole.material.keys()].filter((t) => is(look.materials[whole.material[t]!]!)));
  return { whole, plain: those((id) => !isMarking(id)), solid: those((id) => !isMarking(id) && !isCut(id)), twoSided: (m) => isTwoSided(look.materials[m]!) };
}

/** Places on the near level that pictures of `side` pixels from all sides show, evenly fewer of them than there are. */
function seen(near: Near, side: number): Float64Array {
  const out: number[] = [];
  for (const shape of new Set([near.solid, near.plain])) if (trianglesOf(shape) > 0) sightOf(shape, side, near.twoSided, (x, y, z) => out.push(x, y, z));
  const every = Math.max(1, Math.ceil(out.length / 3 / SPOTS));
  return Float64Array.from({ length: Math.floor(out.length / 3 / every) * 3 }, (_, i) => out[Math.floor(i / 3) * every * 3 + (i % 3)]!);
}

/**
 * The worst of a level against the near one in pixels at the largest size it is drawn at: how far what one saw is from what one
 * sees now, and how far that stands off the thing.
 */
function pixelsOff(near: Near, far: Shape, size: number, level: number): number {
  const pixels = LEVEL_PIXELS[level - 1]!;
  const off = Math.max(farthest(seen(near, pixels), new Nearest(far.p, far.index)), farthest(samplesOf(far, POINTS), new Nearest(near.whole.p, near.whole.index)));
  return (off / size) * pixels;
}

function holds(id: string): void {
  const look = store.look(id);
  const { levels } = store.levels(id);
  const near = nearOf(look);
  if (trianglesOf(near.plain) === 0) return;
  let before = look.pieces.reduce((s, x) => s + trianglesOf(x.shape), 0);
  for (const content of levels) {
    const { level, radius } = content.entry as unknown as MeshEntry;
    const far = drawn(content);
    expect(pixelsOff(near, far, 2 * radius, level), `level ${level} of ${id}, pixels`).toBeLessThanOrEqual(LEVEL_ERROR_PIXELS);
    expect(trianglesOf(far)).toBeLessThanOrEqual(before);
    if (level > 1) expect(trianglesOf(far), `triangles of level ${level} of ${id}`).toBeLessThanOrEqual(level === 2 ? MID_TRIANGLES : FAR_TRIANGLES);
    before = trianglesOf(far);
  }
}

describe('every coarser level of what flies and stands today is within 1.5 pixels of the thing itself at the size it is drawn at, with few enough triangles', () => {
  it('the parts', { timeout: 600_000 }, () => {
    for (const id of Object.keys(defs.parts)) holds(id);
  });

  it('the structures of a launch pad', { timeout: 300_000 }, () => {
    const site = Object.values(defs.sites)[0]!;
    const pad = padsOf(site).reduce((a, b) => (b.structures.length > a.structures.length ? b : a));
    for (const i of structuresOf(defs, site.id, pad.id)) holds(structureLookId(site.id, pad.id, i));
  });

  it('the whole vehicles, so that a sky full of them can be drawn', { timeout: 600_000 }, () => {
    for (const id of Object.keys(defs.vehicles)) holds(vehicleLookId(id));
  });
});
