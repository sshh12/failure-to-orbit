/** Where somebody taps the ground is where they are taken, on the ground as it is drawn and driven on, and dry land is no water. */
import { expect, it } from 'vitest';
import { groundAt, onPicture, type Spot, spotUnder } from '@/app/goalTargets';
import type { BodyDef } from '@/core/contracts/defs';
import type { Capabilities } from '@/core/contracts/plan';
import type { CameraState } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import { dirToLatLon } from '@/core/geo/cubeSphere';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { offersFor } from '@/plan/offers';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import type { TerrainAuthority } from '@/terrain';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';

const defs = await loadDefs(fsDefSource('data/defs'));
const [W, H] = [1280, 720];
const FOV = 50 * DEG;
type Height = (dir: Vec3) => number;

/** Ground that is known roughly for the whole body, and truly where it was fetched. */
const terrainOf = (real: Height, rough: Height, known: (dir: Vec3) => boolean = () => true): TerrainAuthority =>
  ({ bodyLoaded: (_: string, dir?: Vec3) => dir === undefined || known(dir), heightAt: (_: string, dir: Vec3) => (known(dir) ? real(dir) : 11_000), stableHeightAt: (_: string, dir: Vec3) => rough(dir), elevationRange: () => ({ min: -9000, max: 11_000 }) }) as unknown as TerrainAuthority;

const up = v3.normalize({ x: 0.6, y: -0.5, z: 0.4 });
const north = v3.normalize(v3.reject(v3.unitZ(), up));
const east = v3.cross(north, up);
/** The place so many metres ahead of the one the picture is taken from, and to the right of it. */
const placeAt = ({ radius }: BodyDef, ahead: number, right: number): Vec3 => v3.normalize(v3.addScaled(v3.addScaled(up, north, ahead / radius), east, right / radius));

/** Looking ahead from so far above the ground, so steeply down. */
function looks(def: BodyDef, terrain: TerrainAuthority, real: Height, above: number, down: number) {
  const ahead = v3.addScaled(v3.scale(north, Math.cos(down)), up, -Math.sin(down));
  const camera = { positionRoot: v3.scale(up, def.radius + real(up) + above), qViewToRoot: quat.fromBasis(east, v3.cross(east, ahead), v3.neg(ahead)), fovY: FOV, insideVesselId: null } as unknown as CameraState;
  const s = { bodies: [{ id: def.id, rRoot: v3.zero(), qFixedToRoot: quat.identity() }] } as unknown as SimSnapshot;
  return {
    /** Where the ground of a place is drawn. */
    drawn: (dir: Vec3): [number, number] => {
      const p = quat.rotateInv(camera.qViewToRoot, v3.sub(v3.scale(dir, def.radius + real(dir)), camera.positionRoot));
      const focal = H / 2 / Math.tan(FOV / 2);
      return [W / 2 - (focal * p.x) / p.z, H / 2 + (focal * p.y) / p.z];
    },
    tap: (x: number, y: number) => spotUnder(s, defs, terrain, camera, x, y, W, H),
    flag: (spot: Spot) => onPicture(s, defs, terrain, camera, spot, W, H),
  };
}

/** Long hills, a few metres high, some hundred metres apart. */
const hills = (dir: Vec3): number => 4 * Math.sin((dir.z * 1.7e6) / 90) * Math.cos((dir.x * 1.7e6) / 130);

it.each([
  ['at a wheel on high ground', 'moon', 64, 0, 3, 15],
  ['at a wheel on ground below the mean of its world', 'moon', -2500, 0, 3, 15],
  ['at a wheel where the rough surface lies over the ground', 'moon', -2980, 20, 3, 15],
  ['at a wheel on a coast whose rough surface lies under the sea', 'earth', 60, -190, 3, 15],
  ['low over high ground', 'moon', 1800, -30, 300, 20],
  ['from orbit', 'moon', -2500, 40, 100_000, 60],
])('whoever taps a place is taken to that place, and the flag stands there: %s', (_, body, height, rough, above, down) => {
  const def = defs.bodies[body]!;
  const real: Height = (dir) => height + hills(dir);
  const { drawn, tap, flag } = looks(def, terrainOf(real, (dir) => real(dir) + rough), real, above, down * DEG);
  // (In metres ahead and to the right, for somebody whose eyes are one metre over the ground.)
  for (const [ahead, right] of [[2.5, 0], [4, 2], [4, -2.5], [1.5, 0.5]] as const) {
    const place = placeAt(def, ahead * above * (down > 45 ? 0.2 : 1), right * above * (down > 45 ? 0.1 : 1));
    const [x, y] = drawn(place);
    expect(x > 0 && x < W && y > 0 && y < H, `${x}, ${y} is on the picture`).toBe(true);
    const spot = tap(x, y);
    expect(spot, `${x}, ${y}`).not.toBeNull();
    expect(v3.dist(dirFromLatLon(spot!.lat, spot!.lon), place) * def.radius, `m from ${ahead}, ${right}`).toBeLessThan(0.1 + above / 300);
    const at = flag(spot!);
    expect(at && Math.hypot(at.x - x, at.y - y), `flag of ${ahead}, ${right}`).toBeLessThan(2);
  }
});

it('the flag stands on a hillside above the eye too, and is gone once its place is over the edge of the world', () => {
  const def = defs.bodies['moon']!;
  const slope: Height = (dir) => 0.2 * def.radius * v3.dot(dir, north);
  const { drawn, tap, flag } = looks(def, terrainOf(slope, slope), slope, 3, 5 * DEG);
  const [x, y] = drawn(placeAt(def, 60, 5));
  expect(flag(tap(x, y)!)).toMatchObject({ x: expect.closeTo(x, 0), y: expect.closeTo(y, 0) });

  const level: Height = () => 0;
  const over = looks(def, terrainOf(level, level), level, 3, 0);
  expect(over.flag({ body: 'moon', ...dirToLatLon(placeAt(def, 2000, 0)) })).not.toBeNull();
  expect(over.flag({ body: 'moon', ...dirToLatLon(placeAt(def, 6000, 0)) })).toBeNull();
});

it('a tap on the sky is no place', () => {
  const level = (): number => 64;
  expect(looks(defs.bodies['moon']!, terrainOf(level, level), level, 3, 0).tap(640, 100)).toBeNull();
});

/** What a car is offered at a place. */
function drive(terrain: TerrainAuthority, dir: Vec3): string | null {
  const def = defs.bodies['earth']!;
  const spot = { body: def.id, ...dirToLatLon(dir) };
  const { water, slope } = groundAt(terrain, def, spot);
  const car = { ground: { grade: 26 * DEG } } as Capabilities;
  const [offer] = offersFor({ kind: 'point', ...spot, water, slope }, { craft: 'car', body: def.id, landed: true, loads: [], heldBy: null, carries: null }, car, defs.bodies);
  expect(offer!.label).toBe('Drive here');
  return offer!.blocked;
}

it('a car is offered dry and level land where the rough surface is under the sea or a cliff, and no water or cliff that is really there', () => {
  const { radius } = defs.bodies['earth']!;
  const level: Height = () => 60;
  const cliff: Height = (dir) => 60 + 3 * radius * v3.dot(dir, north);
  const sea: Height = () => -40;
  const here = placeAt(defs.bodies['earth']!, 30, 0);
  expect(drive(terrainOf(level, sea), here)).toBeNull();
  expect(drive(terrainOf(level, cliff), here)).toBeNull();
  expect(drive(terrainOf(sea, level), here)).toBe('There is water.');
  expect(drive(terrainOf(cliff, level), here)).toBe('Too steep there.');
});

it('of ground that is not here yet nothing is said, and whoever taps it is taken to where they see it', () => {
  const def = defs.bodies['moon']!;
  const level: Height = () => 0;
  const terrain = terrainOf(level, level, () => false);
  const { drawn, tap, flag } = looks(def, terrain, level, 300, 20 * DEG);
  const place = placeAt(def, 900, 100);
  const [x, y] = drawn(place);
  const spot = tap(x, y)!;
  expect(v3.dist(dirFromLatLon(spot.lat, spot.lon), place) * def.radius).toBeLessThan(1);
  expect(groundAt(terrain, def, spot)).toEqual({ height: null, slope: null, water: false });
  expect(flag(spot)).toMatchObject({ x: expect.closeTo(x, 0), y: expect.closeTo(y, 0) });
});
