import { describe, expect, it } from 'vitest';
import { LEVEL_PIXELS, type Level } from '@/core/packs';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { LookStore, type LookMesh, type LookSource } from '@/render/shared/looks';
import { ThingPlacer, type PlaceView, type Thing } from '@/render/shared/placeThings';

const VIEW: PlaceView = { forward: { x: 0, y: 0, z: 1 }, cone: 0.7, scale: 1000 };
const FREE = { nearest: 100, triangles: Infinity };
const WEIGHT = [0, 9000, 3000, 300];
const weigh = (_: string, level: Level): number => WEIGHT[level]!;

/** A craft of one part, `radius` metres round, so far ahead and to the right. */
const craft = (id: string, ahead: number, right = 0, radius = 5): Thing => ({ id, origin: { x: right, y: 0, z: ahead }, q: quat.identity(), centre: v3.zero(), radius, parts: [{ look: 'hull', centre: v3.zero(), radius }], whole: { look: 'craft', from: 3 } });
const levelAt = (placer: ThingPlacer, distance: number): Level | null | undefined => {
  const p = placer.place([craft('a', distance)], VIEW, FREE, weigh).get('a');
  return p && (p.whole ?? p.levels[0]);
};

describe('what of a crowd is drawn', () => {
  it('is what is in the picture and larger than a dot, finer the nearer it is', () => {
    const drawn = new ThingPlacer().place([craft('near', 40), craft('far', 1000), craft('behind', -40), craft('beside', 40, 80), craft('dot', 10_000)], VIEW, FREE, weigh);
    expect([...drawn.keys()].sort()).toEqual(['far', 'near']);
    expect(drawn.get('near')!.levels).toEqual([1]);
    expect(drawn.get('far')!.whole).toBe(3);
  });

  it('does not flicker where a craft hovers at the distance two levels meet', () => {
    const meet = 10_000 / LEVEL_PIXELS[1];
    const placer = new ThingPlacer();
    const seen = [meet * 0.9, meet * 1.02, meet * 0.99, meet * 1.03, meet * 0.98].map((d) => levelAt(placer, d));
    expect(new Set(seen).size).toBe(1);
    expect(levelAt(placer, meet * 1.4)).toBe(2);
  });

  it('is cheaper from the smallest up when all of it is too much, and nobody disappears', () => {
    const crowd = Array.from({ length: 40 }, (_, i) => craft(`c${i}`, 30 + i));
    const drawn = new ThingPlacer().place(crowd, VIEW, { nearest: 4, triangles: 60_000 }, weigh);
    expect(drawn.size).toBe(40);
    expect([...drawn.values()].reduce((sum, p) => sum + p.triangles, 0)).toBeLessThanOrEqual(60_000);
    const levels = crowd.map((t) => drawn.get(t.id)!.whole ?? drawn.get(t.id)!.levels[0]!);
    expect(levels).toEqual([...levels].sort());
    expect(levels[0]).toBeLessThan(levels[39]!);
  });

  it('stays as it is while the room for it goes a little up and down, and is finer once there is clearly more', () => {
    const crowd = Array.from({ length: 40 }, (_, i) => craft(`c${i}`, 30 + i));
    const placer = new ThingPlacer();
    const levels = (triangles: number): string => [...placer.place(crowd, VIEW, { nearest: 4, triangles }, weigh)].map(([id, p]) => `${id}:${p.whole ?? p.levels[0]}`).sort().join();
    const first = levels(60_000);
    expect(new Set([64_000, 60_000, 63_000].map(levels))).toEqual(new Set([first]));
    expect(levels(120_000)).not.toBe(first);
  });
});

const mesh = (look: string, level: Level): LookMesh => ({ key: `${look}/${level}`, level, centre: [0, 0, 0], radius: 1, materials: [], pieces: [], triangles: 1 });

describe('the looks of things', () => {
  it('come from the next place when the first does not have them or cannot be reached, and the operator is told of the fault', async () => {
    const said: string[] = [];
    const lost: LookSource = { ask: (look) => (look === 'hull' ? Promise.reject(new Error('404')) : Promise.resolve(null)) };
    const store = new LookStore([lost, { ask: (look, level) => Promise.resolve(look === 'nothing' ? null : mesh(look, level)) }], (m) => said.push(m));
    expect((await store.ask('hull', 1))?.level).toBe(1);
    expect((await store.ask('tank', 1))?.level).toBe(1);
    expect(await store.ask('nothing', 1)).toBeNull();
    expect(store.missing('nothing', 1)).toBe(true);
    expect(said).toEqual(['the look of "hull": 404']);
  });

  it('stand in for one another: a craft that comes near is drawn as it was until its finer look is there', async () => {
    let arrive = (): void => undefined;
    const store = new LookStore([{ ask: (look, level) => (level === 1 ? new Promise((done) => (arrive = () => done(mesh(look, level)))) : Promise.resolve(mesh(look, level))) }], () => undefined);
    await store.ask('hull', 3);
    expect(store.at('hull', 1)?.level).toBe(3);
    arrive();
    await store.ask('hull', 1);
    expect(store.at('hull', 1)?.level).toBe(1);
  });
});
