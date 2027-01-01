/** What somebody sees who only looks on: the camera that flies by itself and the one that goes round a thing, by thumb, over ground that is uneven and turns. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Pose } from '@/core/contracts/frames';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { StandingSnapshot } from '@/core/contracts/viewer';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { flatTerrain, loadLibrary } from '../session/fixtures';
import { menuCamera, Onlook } from './onlook';

let defs: DefLibrary;
let base: SimSnapshot;
beforeAll(async () => {
  defs = await loadLibrary();
  base = createFakeSim(defs, { scene: 'pad' }).snapshot();
});

const DT = 1 / 60;
const HOME = 'earth';
const SPIN = v3.new(0, 0, 7.292e-5);
const radius = (): number => defs.bodies[HOME]!.radius;
/** The pad on the equator; the garden so many metres to the east, and halfway a ridge. */
const PAD = v3.unitX();
const AWAY = 3000;
const east = (m: number): Vec3 => ({ x: Math.cos(m / radius()), y: Math.sin(m / radius()), z: 0 });
const along = (dir: Vec3): number => Math.atan2(dir.y, dir.x) * radius();
const ground = (dir: Vec3): number => 20 + 140 * Math.exp(-(((along(dir) - AWAY / 2) / 250) ** 2));
const hills = (): TerrainProvider => ({ ...flatTerrain(defs), heightAt: (_body: string, dir: Vec3) => ground(dir), bodyLoaded: () => true });

/** A station on a ring 400 km up, which turns about itself. */
const HIGH = 400_000;
const station = (t: number, t0 = 0): Pose => {
  const r = radius() + HIGH;
  const a = (Math.sqrt(3.986e14 / r) / r) * (t - t0);
  return { p: { x: r * Math.cos(a), y: 0, z: r * Math.sin(a) }, q: quat.fromAxisAngle(v3.normalize(v3.new(1, 2, 0)), 0.01 * t) };
};

/** The world at `t`. `origin`: where the picture's own origin is, as the server may move it at any time. */
function world(t: number, o: { origin?: Vec3; gone?: boolean } = {}): SimSnapshot {
  const origin = o.origin ?? v3.zero();
  const turned = quat.fromAxisAngle(v3.unitZ(), SPIN.z * t);
  const like = base.vessels[0]!;
  const vessel = (id: string, at: Pose, v: Vec3, size: number, more: Partial<VesselSnapshot>): VesselSnapshot => ({
    ...like, id, name: id, bodyId: HOME, rRoot: v3.sub(at.p, origin), r: at.p, vRoot: v, v, q: at.q, w: v3.zero(), comLocal: v3.zero(), boundingRadius: size,
    crafts: [{ ...like.crafts[0]!, id }], parts: [{ ...like.parts[0]!, instanceId: 'hull', craftId: id, localPos: v3.zero(), localRot: quat.identity() }], ...more,
  });
  const onGround = (dir: Vec3): Pose => ({ p: quat.rotate(turned, v3.scale(dir, radius() + ground(dir) + 2)), q: turned });
  const s = station(t);
  const spin = quat.rotateInv(s.q, v3.scale(v3.normalize(v3.new(1, 2, 0)), 0.01));
  const speed = v3.scale(v3.sub(station(t + 0.01).p, station(t - 0.01).p), 50);
  const pad = onGround(PAD);
  const garden = onGround(east(AWAY));
  const earth = base.bodies.find((b) => b.id === HOME)!;
  return {
    ...base, ut: base.ut + t, activeVesselId: null, followedVesselId: null, time: { ...base.time, clockId: 'live', rate: 1 },
    vessels: [vessel('rocket', pad, v3.cross(SPIN, pad.p), 40, { situation: 'prelaunch' }), ...(o.gone ? [] : [vessel('station', s, speed, 50, { situation: 'orbiting', w: spin })])],
    standing: [{ craft: 'garden', settlement: 'town', vehicleId: 'garden', body: HOME, poseRoot: { ...garden, p: v3.sub(garden.p, origin) }, radius: 14, parts: [], channels: {}, revision: 1, name: 'Garden' } satisfies StandingSnapshot],
    bodies: base.bodies.map((b) => (b.id === HOME ? { ...b, rRoot: v3.neg(origin), vRoot: v3.zero(), qFixedToRoot: turned, spinRoot: SPIN } : { ...b, rRoot: v3.sub(v3.sub(b.rRoot, earth.rRoot), origin) })),
    viewer: { mode: 'free', frame: { kind: 'body', body: HOME }, eye: pad, eyeRoot: { p: v3.sub(pad.p, origin), q: quat.identity() }, personId: null, station: null, offers: [], person: null, next: null },
  };
}

const gardenAt = (s: SimSnapshot): Vec3 => s.standing![0]!.poseRoot.p;
const shipAt = (s: SimSnapshot, id: string): Vec3 => s.vessels.find((v) => v.id === id)!.rRoot;
/** Metres over the ground of the hills. */
const over = (s: SimSnapshot, eye: Vec3): number => {
  const b = s.bodies.find((x) => x.id === HOME)!;
  const from = v3.sub(eye, b.rRoot);
  return v3.len(from) - radius() - ground(quat.rotateInv(b.qFixedToRoot, v3.normalize(from)));
};
/** A place as something sees it that moves and turns. */
const seenBy = (at: Pose, p: Vec3): Vec3 => quat.rotateInv(at.q, v3.sub(p, at.p));
/** From over the pad. */
const from = (s: SimSnapshot): ReturnType<typeof menuCamera> => menuCamera(v3.scale(shipAt(s, 'rocket'), 1 + 2e6 / radius()), quat.identity());

/** Pictures, sixty a second from `t`, until `done` or for so long. */
function film(eye: Onlook, t: number, seconds: number, each: (s: SimSnapshot, t: number) => void | boolean, o: Parameters<typeof world>[1] = {}): number {
  for (const end = t + seconds; t < end; ) {
    t += DT;
    const s = world(t, o);
    eye.see(s, DT);
    if (each(s, t) === true) break;
  }
  return t;
}

/** From the menu to the pad. */
function atPad(eye: Onlook): number {
  const s = world(0);
  eye.looking.begin(from(s), { site: Object.keys(defs.sites)[0]!, pad: defs.sites[Object.keys(defs.sites)[0]!]!.pads[0]!.id }, 'the pad', s, eye.views);
  // (The sites of the library lie elsewhere: here the pad is where the rocket stands.)
  eye.looking.choose({ kind: 'place', body: HOME, dir: PAD, height: ground(PAD), name: 'pad' }, 'pad', s, eye.views);
  return film(eye, 0, 6, () => undefined);
}

describe('the camera of whoever only looks on', () => {
  it('goes by thumb from a pad over a ridge to a garden three kilometres off in under a minute, never through the ground, and stands still there though the world turns', () => {
    const eye = new Onlook(defs, hills());
    const start = atPad(eye);
    expect(v3.dist(eye.camera!.positionRoot, shipAt(world(start), 'rocket'))).toBeLessThan(150);
    let lowest = Infinity;
    let fastest = 0;
    const watch = (s: SimSnapshot): void => {
      lowest = Math.min(lowest, over(s, eye.camera!.positionRoot));
      fastest = Math.max(fastest, eye.looking.reading.speed);
    };
    // Up, until the garden is seen over the ridge; then toward it with the stick until it is near; the button for the rest.
    eye.press('c');
    let t = film(eye, start, 20, (s) => (watch(s), eye.looking.reading.height > 400));
    eye.release();
    t = film(eye, t, 10, (s) => (watch(s), eye.turnTo(gardenAt(s))));
    eye.stick(0, 1);
    t = film(eye, t, 40, (s) => (watch(s), v3.dist(eye.camera!.positionRoot, gardenAt(s)) < 200));
    eye.letGo();
    eye.press('use');
    t = film(eye, t, 0.1, watch);
    eye.release();
    t = film(eye, t, 5, watch);
    expect(t - start).toBeLessThan(60);
    expect(fastest).toBeGreaterThan(100);
    expect(lowest).toBeGreaterThan(1.5);
    const s = world(t);
    expect(v3.dist(eye.camera!.positionRoot, gardenAt(s))).toBeLessThan(50);
    const ahead = quat.rotate(eye.camera!.qViewToRoot, v3.neg(v3.unitZ()));
    expect(v3.angle(ahead, v3.sub(gardenAt(s), eye.camera!.positionRoot))).toBeLessThan(0.02);
    const stood = seenBy({ p: gardenAt(s), q: s.bodies.find((b) => b.id === HOME)!.qFixedToRoot }, eye.camera!.positionRoot);
    t = film(eye, t, 10, watch);
    const later = world(t);
    expect(v3.dist(seenBy({ p: gardenAt(later), q: later.bodies.find((b) => b.id === HOME)!.qFixedToRoot }, eye.camera!.positionRoot), stood)).toBeLessThan(0.01);
    expect(eye.looking.reading.speed).toBe(0);
  });

  it('full speed at a hillside ends over it: slower the nearer the ground is, and never in it', () => {
    const eye = new Onlook(defs, hills());
    let t = atPad(eye);
    eye.press('c');
    t = film(eye, t, 20, () => eye.looking.reading.height > 300);
    eye.release();
    eye.player.hands.set('view.speed', 1);
    const ridge = (s: SimSnapshot): Vec3 => quat.rotate(s.bodies.find((b) => b.id === HOME)!.qFixedToRoot, v3.scale(east(AWAY / 2), radius() + 100));
    t = film(eye, t, 10, (s) => eye.turnTo(ridge(s)));
    eye.stick(0, 1);
    film(eye, t, 20, (s) => {
      const height = over(s, eye.camera!.positionRoot);
      expect(height).toBeGreaterThan(1.5);
      expect(eye.looking.reading.speed).toBeLessThan(Math.max(3.1, 1.2 * height + 1));
    });
  });

  it('comes along with a station at eight kilometres a second, which then stands still in the picture, and leaves it again without a jump', () => {
    const eye = new Onlook(defs, hills());
    const s0 = world(0);
    eye.looking.begin(from(s0), { craft: 'station' }, 'the station', s0, eye.views);
    let t = film(eye, 0, 8, () => undefined);
    expect(eye.views.mode).toBe('orbit');
    expect(eye.asked).toEqual({ mode: 'follow', craft: 'station' });
    // The stick: the camera flies by itself from here, beside the station.
    const steps: number[] = [];
    let was: Vec3 | null = null;
    const note = (_s: SimSnapshot, now: number): void => {
      const at = seenBy({ p: station(now).p, q: quat.identity() }, eye.camera!.positionRoot);
      if (was) steps.push(v3.dist(at, was));
      was = at;
    };
    eye.stick(1, 0);
    t = film(eye, t, 1, note);
    eye.letGo();
    t = film(eye, t, 1, note);
    expect(eye.views.mode).toBe('free');
    const stood = seenBy(station(t), eye.camera!.positionRoot);
    t = film(eye, t, 10, () => undefined);
    expect(v3.dist(seenBy(station(t), eye.camera!.positionRoot), stood)).toBeLessThan(0.01);
    expect(eye.asked).toMatchObject({ mode: 'free', frame: { kind: 'part', craft: 'station' }, vel: [0, 0, 0] });
    // Away from it, until it is left behind.
    was = null;
    eye.player.hands.set('view.speed', 0.5);
    eye.stick(0, -1);
    t = film(eye, t, 20, note);
    eye.letGo();
    t = film(eye, t, 2, () => undefined);
    expect(eye.asked).toMatchObject({ frame: { kind: 'body' } });
    // And after it at full speed, until it has the camera again.
    eye.player.hands.set('view.speed', 1);
    eye.stick(0, 1);
    film(eye, t, 20, (s) => (eye.turnTo(shipAt(s, 'station')), eye.asked?.mode === 'free' && eye.asked.frame.kind === 'part'));
    expect(eye.asked).toMatchObject({ frame: { kind: 'part', craft: 'station' } });
    // (Nothing in between goes further in a picture than the picture before and what the stick, or eight kilometres a second, add to it.)
    const jump = Math.max(...steps.slice(1).map((x, i) => x - steps[i]!));
    expect(jump).toBeLessThan(40);
  });

  it('goes on from where it was when the ship it is with is gone', () => {
    const eye = new Onlook(defs, hills());
    const s0 = world(0);
    eye.looking.begin(from(s0), { craft: 'station' }, 'the station', s0, eye.views);
    let t = film(eye, 0, 8, () => undefined);
    eye.stick(1, 0);
    t = film(eye, t, 0.5, () => undefined);
    eye.letGo();
    const at = eye.camera!.positionRoot;
    t = film(eye, t, 0.5, () => undefined, { gone: true });
    expect(v3.dist(eye.camera!.positionRoot, at)).toBeLessThan(5000);
    expect(eye.asked).toMatchObject({ mode: 'free', frame: { kind: 'body', body: HOME } });
  });

  it('sees nothing move when the picture is told from another origin', () => {
    const eye = new Onlook(defs, hills());
    const t = atPad(eye);
    const a = seenBy({ p: gardenAt(world(t)), q: quat.identity() }, eye.camera!.positionRoot);
    const origin = v3.new(4e7, -3e7, 1e6);
    const s = world(t + DT, { origin });
    eye.see({ ...s, frame: { ...s.frame, epoch: s.frame.epoch + 1, origin: { ...s.frame.origin } } } as SimSnapshot, DT);
    expect(v3.dist(seenBy({ p: gardenAt(s), q: quat.identity() }, eye.camera!.positionRoot), a)).toBeLessThan(0.1);
  });

  it('Next goes from one thing to the next, Back to where one was, and Follow goes round a thing and comes off it again', () => {
    const eye = new Onlook(defs, hills());
    let t = atPad(eye);
    const near = (id: string, s: SimSnapshot): number => v3.dist(eye.camera!.positionRoot, id === 'garden' ? gardenAt(s) : shipAt(s, id));
    const word = (w: string): void => {
      const s = world(t);
      eye.looking.hands({ view: {}, page: [w] }, eye.camera, s, eye.views);
      t = film(eye, t, 6, () => undefined);
    };
    const visited: string[] = [];
    for (let i = 0; i < 3; i++) {
      word('view.target');
      const s = world(t);
      visited.push(['rocket', 'garden', 'station'].sort((a, b) => near(a, s) - near(b, s))[0]!);
    }
    expect(visited.sort()).toEqual(['garden', 'rocket', 'station']);
    word('view.back');
    word('view.follow');
    expect(eye.views.mode).toBe('orbit');
    word('view.follow');
    expect(eye.views.mode).toBe('free');
  });
});
