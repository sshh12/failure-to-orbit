/**
 * THE FIELD BY PLACE BUILT IN THE LOAD (`TerrainProviderOptions.fieldAtLoad`):
 * the Earth's field (393,216 cells) was built by the first `stableSurfaceBoundAt` that needed it, 4 to 10 ms of
 * one synchronous call (the spawn's slice "the bound by place"). With the option it is built when the body is
 * loaded, in steps (`buildSurfaceField`), each step a slice of its own of the intake when the host gave a turn.
 * In COUNTS and in answers - no line here is a time:
 *
 *   - the field built in steps is the field built at once (every node, the top, the envelope), and the text
 *     decodes the same in pieces as whole, whatever its padding;
 *   - with the option the field is built before `loadBody` resolves (at the creation for a preloaded body), with a
 *     turn in as many slices of the intake as the build has steps, none shared with a tile, without a turn at
 *     once; and every bound by place and of the body is what a provider without the option answers;
 *   - a page that does not get the field holds the body's own bound at every place.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fsDefSource } from '../../../src/core/defs/fsSource';
import { loadDefs } from '../../../src/core/defs/loader';
import type { Vec3 } from '../../../src/core/math/vec3';
import { createFsTileSource } from '../../../src/terrain/fsTileSource';
import { INTAKE_SLICE_BYTES, type YieldTurn } from '../../../src/terrain/intake';
import { PROVEN_HOME_FIELDS } from '../../../src/terrain/provenFieldsHome';
import { createTerrainProvider, type TerrainAuthority } from '../../../src/terrain/provider';
import { buildSurfaceField, decodeFieldCells, encodeFieldCells, fieldCode, fieldUnit, SurfaceField, type SurfaceFieldRecord } from '../../../src/terrain/surfaceField';
import { REPO_ROOT } from './helpers';

const TILES = path.join(REPO_ROOT, 'data', 'tiles');
const HAS_HOME = ['earth', 'moon'].every((id) => existsSync(path.join(TILES, id, 'manifest.json')));
const turn: YieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** mulberry32. */
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function lattice(n: number): Vec3[] {
  const golden = Math.PI * (3 - Math.sqrt(5));
  return Array.from({ length: n }, (_, i) => {
    const z = 1 - (2 * (i + 0.5)) / n;
    const r = Math.sqrt(1 - z * z);
    return { x: r * Math.cos(golden * i), y: r * Math.sin(golden * i), z };
  });
}

/** The steps of a field's build: `next()` calls to the end, and the field. */
function stepsOf(record: SurfaceFieldRecord): { steps: number; field: SurfaceField } {
  const build = buildSurfaceField(record);
  for (let steps = 1; ; steps++) {
    const r = build.next();
    if (r.done) return { steps, field: r.value };
  }
}

describe('a field built in steps', () => {
  it('the text decodes the same in pieces as whole, at every padding; the field built in steps is the field built at once', () => {
    const paddings = new Set<number>();
    for (let seed = 1; seed < 40 && paddings.size < 3; seed++) {
      const rand = generator(seed);
      // level 8 of noise: no runs, text of about 530,000 characters (nine pieces)
      const values = new Float32Array(6 * 256 * 256 - Math.floor(rand() * 7));
      for (let k = 0; k < values.length; k++) values[k] = rand() * 4000;
      const u = fieldUnit(4000);
      const text = encodeFieldCells(values, u);
      const pad = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
      if (paddings.has(pad)) continue;
      paddings.add(pad);
      expect(text.length).toBeGreaterThan(4 * 65536);
      const codes = decodeFieldCells(text, values.length);
      for (let k = 0; k < values.length; k += 1) if (codes[k] !== fieldCode(values[k]!, u)) expect(codes[k], `cell ${k}`).toBe(fieldCode(values[k]!, u));
    }
    expect([...paddings].sort()).toEqual([0, 1, 2]);

    // the home bodies' own fields: every node, the top and the envelope the same, in as many steps as the text, the cells and the faces make
    for (const record of Object.values(PROVEN_HOME_FIELDS)) {
      const whole = new SurfaceField(record);
      const { steps, field } = stepsOf(record);
      expect(steps).toBeGreaterThanOrEqual(Math.ceil(record.cells.length / 65536) + 6 + 1);
      expect(field.top).toBe(whole.top);
      const n = 2 ** record.level;
      for (let face = 0; face < 6; face++)
        for (let j = 0; j <= n; j++)
          for (let i = 0; i <= n; i++) {
            if (field.node(face, i, j) !== whole.node(face, i, j)) expect(field.node(face, i, j), `node ${face}/${i}/${j}`).toBe(whole.node(face, i, j));
          }
      for (const d of lattice(2000)) expect(field.at(d)).toBe(whole.at(d));
    }
  });
});

describe.skipIf(!HAS_HOME)('THE FIELD BUILT IN THE LOAD, on the baked Earth and Moon', () => {
  it('built before loadBody resolves - with a turn in a slice of its own a step, without one at once - and every bound the same as built by the first question', async () => {
    const defs = await loadDefs(fsDefSource(path.join(REPO_ROOT, 'data', 'defs')));
    const source = createFsTileSource(TILES);
    const plain = await createTerrainProvider(defs, source, { preload: [], fieldAtLoad: false });
    // (the default)
    const atOnce = await createTerrainProvider(defs, source, { preload: [] });
    const sliced = await createTerrainProvider(defs, source, { preload: [], yieldTurn: turn });
    const bodies = ['earth', 'moon'];
    let expectedSteps = 0;
    for (const id of bodies) {
      const record = PROVEN_HOME_FIELDS[(await source.manifest(defs.bodies[id]!.terrain!.tileset)).contentHash];
      expect(record, `${id} has a field`).toBeDefined();
      expectedSteps += stepsOf(record!).steps;
      for (const tp of [plain, atOnce, sliced]) expect(await tp.loadBody(id, `home:${id}`)).toEqual({ ok: true });
      // nothing has been asked yet: built in the load with the option, not without it
      expect(plain.diagnostics().fieldsBuilt).toEqual([]);
      expect(atOnce.diagnostics().fieldsBuilt).toContain(id);
      expect(sliced.diagnostics().fieldsBuilt).toContain(id);
    }
    expect(atOnce.diagnostics().intake).toBe(null);
    const intake = sliced.diagnostics().intake!;
    // as many slices of their own as the builds have steps; no slice above the bound, so none shared a step with a tile
    expect(intake.steps).toBe(expectedSteps);
    expect(intake.longestSliceBytes).toBe(INTAKE_SLICE_BYTES);
    expect(intake.tiles).toBe(1530);
    const answers = (tp: TerrainAuthority, id: string): (number | null)[] => {
      const out: (number | null)[] = [];
      for (const band of [0, tp.pinnedBand(id), 1000, 30000, 1e6]) {
        out.push(tp.stableSurfaceBound(id, band));
        for (const d of lattice(400)) out.push(tp.stableSurfaceBoundAt(id, d, band));
      }
      return out;
    };
    for (const id of bodies) {
      const want = answers(plain, id);
      expect(want.filter((v) => v !== null).length).toBeGreaterThan(400);
      expect(answers(atOnce, id)).toEqual(want);
      expect(answers(sliced, id)).toEqual(want);
    }
    expect(plain.diagnostics().fieldsBuilt).toEqual(['earth', 'moon']);

    // a preloaded body: built at the creation
    const preloaded = await createTerrainProvider(defs, source, { preload: ['moon'], yieldTurn: turn });
    expect(preloaded.diagnostics().fieldsBuilt).toEqual(['moon']);
    expect(preloaded.diagnostics().intake!.steps).toBe(stepsOf(PROVEN_HOME_FIELDS[(await source.manifest(defs.bodies.moon!.terrain!.tileset)).contentHash]!).steps);
  }, 120_000);

  afterEach(() => {
    vi.doUnmock('../../../src/terrain/provenFieldsHome');
    vi.resetModules();
  });

  it('a field that does not come over the line: the body is there, and its own bound holds at every place', async () => {
    const defs = await loadDefs(fsDefSource(path.join(REPO_ROOT, 'data', 'defs')));
    const source = createFsTileSource(TILES);
    const whole = await createTerrainProvider(defs, source, { preload: [] });
    vi.resetModules();
    vi.doMock('../../../src/terrain/provenFieldsHome', () => {
      throw new TypeError('Failed to fetch dynamically imported module');
    });
    const { createTerrainProvider: onABrokenLine } = await import('../../../src/terrain/provider');
    const broken = await onABrokenLine(defs, source, { preload: [] });
    for (const id of ['earth', 'moon']) {
      for (const tp of [whole, broken]) expect(await tp.loadBody(id, `home:${id}`)).toEqual({ ok: true });
      for (const band of [0, whole.pinnedBand(id), 30000]) {
        const bound = whole.stableSurfaceBound(id, band);
        expect(bound).not.toBeNull();
        expect(broken.stableSurfaceBound(id, band)).toBe(bound);
        for (const d of lattice(50)) expect(broken.stableSurfaceBoundAt(id, d, band)).toBe(bound);
      }
    }
  }, 120_000);
});
