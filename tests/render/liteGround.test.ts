/** The ground a phone is shown: whole at the speed one goes, where the wheels are, with the sea ships ride and the rocks they hit. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { BodyDef, DefLibrary } from '@/core/contracts/defs';
import type { BodyPose } from '@/core/contracts/render';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { dirToTile, tileUvToDir, type TileKey } from '@/core/geo/cubeSphere';
import { seaHeight, type Calm } from '@/core/geo/oceanSwell';
import { quat, v3, type Vec3 } from '@/core/math';
import { originOf, QUADS, ROCK_FLOATS, TileMaker, VERTS } from '@/render/lite/ground/tile';
import { CALMS, waveRows, WAVES } from '@/render/lite/ground/waves';
import { createTerrainProvider } from '@/terrain';
import { createFsTileSource } from '@/terrain/fsTileSource';
import { hasGround, ride, TILES, travel, wayOf } from './groundRide';

const defs: DefLibrary = await loadDefs(fsDefSource('data/defs'));
const home = defs.bodies[Object.values(defs.sites)[0]!.bodyId]!;
const rocky = Object.values(defs.bodies).find((b) => b.terrain && !b.ocean && hasGround(b));

describe.skipIf(!hasGround(home))('on a phone, over the ground of the home body', () => {
  it('a road has no hole at 15 m/s, the wheels stand on it, and a worker has time to spare', async () => {
    const trip = await travel(await ride(defs, home), home, wayOf(defs, home), 15, 100, 2.2);
    expect(trip.looks).toBeGreaterThan(200);
    expect(trip.holes).toBe(0);
    expect(trip.wheels).toBeLessThan(0.03);
    expect(trip.load).toBeLessThan(0.5);
  }, 60_000);
});

describe.skipIf(!rocky)('tiles', () => {
  it('of two sizes meet without a step', async () => {
    const body = rocky as BodyDef;
    const authority = await createTerrainProvider(defs, createFsTileSource(TILES), { bodies: [body.id] });
    const maker = new TileMaker(authority, defs.bodies);
    const none = (): Promise<() => [number, number, number]> => Promise.resolve(() => [0, 0, 0]);
    /** Vertices of a tile's grid, as it is itself and as it is where it gives way to its parent. */
    const meshOf = async (key: TileKey): Promise<{ own: Vec3[]; giving: Vec3[] }> => {
      const t = await maker.make(body.id, key, none);
      const f = new Float32Array(t.vertices);
      const o = originOf(key, body.radius, t.h0);
      const own = Array.from({ length: VERTS * VERTS }, (_, i) => v3.add(o, { x: f[i * 8]!, y: f[i * 8 + 1]!, z: f[i * 8 + 2]! }));
      return { own, giving: own.map((p, i) => v3.add(p, { x: f[i * 8 + 3]!, y: f[i * 8 + 4]!, z: f[i * 8 + 5]! })) };
    };
    for (const level of [6, 11, 16]) {
      const wide = dirToTile(v3.normalize({ x: 0.9, y: 0.4, z: 0.1 }), level).key;
      const parent = await meshOf(wide);
      const child = await meshOf({ ...wide, level: level + 1, x: wide.x * 2 + 1, y: wide.y * 2 });
      for (let k = 0; k <= QUADS; k++) {
        // (The child's edge at u = 1 is the lower half of the parent's.)
        const mine = child.giving[k * VERTS + QUADS]!;
        const [a, b] = [Math.floor(k / 2), Math.ceil(k / 2)].map((j) => parent.own[j * VERTS + QUADS]!) as [Vec3, Vec3];
        expect(v3.dist(mine, v3.scale(v3.add(a, b), 0.5))).toBeLessThan(0.01 + body.radius * 1e-7);
      }
    }
  }, 60_000);
});

describe('the sea', () => {
  const sea = Object.values(defs.bodies).find((b) => b.ocean && b.ocean.swell.length > 0)!;
  /** Height of the drawn sea at a place, metres: the sum the vertex stage makes, from the numbers it is given. */
  const drawn = (rows: ArrayBuffer, rel: Vec3): number => {
    const f = new Float32Array(rows);
    const view = new DataView(rows);
    let h = 0;
    for (let i = 0; i < WAVES; i++) h += half(view, i * 16 + 12) * Math.cos(f[i * 4]! * rel.x + f[i * 4 + 1]! * rel.y + f[i * 4 + 2]! * rel.z + half(view, i * 16 + 14));
    for (let i = 0; i < CALMS; i++) {
      const [x, y, z, less, inner, outer] = f.subarray((WAVES + 2 * i) * 4) as unknown as [number, number, number, number, number, number];
      if (!(less > 0)) continue;
      const t = Math.min(1, Math.max(0, (Math.hypot(rel.x - x, rel.y - y, rel.z - z) - inner) / (outer - inner)));
      h *= 1 - less * (1 - t * t * (3 - 2 * t));
    }
    return h;
  };
  const half = (v: DataView, at: number): number => {
    const b = v.getUint16(at, true);
    const e = (b >> 10) & 31;
    return (b & 0x8000 ? -1 : 1) * (e === 0 ? ((b & 1023) / 1024) * 2 ** -14 : (1 + (b & 1023) / 1024) * 2 ** (e - 15));
  };

  it.each([0, 86_400 * 365 * 40])('stands under a ship as the ship rides it, at %d s', (ut) => {
    const up = v3.normalize({ x: 0.3, y: -0.8, z: 0.4 });
    const east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, up));
    const at = (e: number, n: number): Vec3 => v3.normalize(v3.addScaled(v3.addScaled(v3.scale(up, sea.radius), east, e), v3.cross(up, east), n));
    const calms: Calm[] = [{ dir: at(300, 0), inner: 60, outer: 200, factor: 0.3 }];
    const eye = v3.scale(up, sea.radius + 12);
    const turn = quat.fromAxisAngle(v3.normalize({ x: 1, y: 2, z: 3 }), 1.1);
    const rows = waveRows(sea, calms, { cameraFixed: eye, qFixedToRoot: turn } as unknown as BodyPose, ut);
    for (const [e, n] of [[0, 0], [40, -25], [180, 60], [300, 10], [-700, 400]] as const) {
      const dir = at(e, n);
      const rides = seaHeight(sea.ocean!.swell, calms, sea.mu / sea.radius ** 2, sea.radius, dir, ut);
      expect(drawn(rows, quat.rotate(turn, v3.sub(v3.scale(dir, sea.radius), eye)))).toBeCloseTo(rides, 1.7);
    }
  });
});

describe.skipIf(!rocky)('rocks', () => {
  it('stand where a wheel hits them, each on one tile, and reach as high', async () => {
    const body = rocky as BodyDef;
    const authority = await createTerrainProvider(defs, createFsTileSource(TILES), { bodies: [body.id] });
    const maker = new TileMaker(authority, defs.bodies);
    const level = Math.round(Math.log2((body.radius * Math.PI) / 2 / 80));
    const middle = dirToTile(v3.normalize({ x: 0.9, y: 0.4, z: 0.1 }), level).key;
    const drawn: { foot: Vec3; radius: number; height: number }[] = [];
    let across = 0;
    for (let y = -3; y <= 3; y++) {
      for (let x = -3; x <= 3; x++) {
        const key = { ...middle, x: middle.x + x, y: middle.y + y };
        const tile = await maker.make(body.id, key, () => Promise.resolve(() => [0.2, 0.2, 0.2]));
        const origin = originOf(key, body.radius, tile.h0);
        across = body.radius * v3.dist(tileUvToDir(key, 0, 0), tileUvToDir(key, 0, 1));
        for (let i = 0; tile.rocks && i < tile.rocks.length; i += ROCK_FLOATS) drawn.push({ foot: v3.add(origin, { x: tile.rocks[i]!, y: tile.rocks[i + 1]!, z: tile.rocks[i + 2]! }), radius: tile.rocks[i + 7]!, height: tile.rocks[i + 8]! });
      }
    }
    const centre = tileUvToDir(middle, 0.5, 0.5);
    await authority.loadDisc(body.id, centre, 5 * across, 'rocks');
    const hit = authority.rocksNear(body.id, centre, 3 * across, 0.4);
    expect(hit.length).toBeGreaterThan(3);
    for (const rock of hit) {
      const foot = v3.scale(rock.dir, body.radius + rock.baseHeight);
      const same = drawn.filter((d) => v3.dist(d.foot, foot) < 0.05 && Math.abs(d.radius - rock.radius) < 0.01);
      expect(same).toHaveLength(1);
      expect(same[0]!.height).toBeGreaterThan(authority.heightAt(body.id, rock.dir) - rock.baseHeight - 0.05);
    }
  }, 60_000);
});
