/** What somebody sees who only looks on: the camera that flies by itself and the one that goes round a thing, by thumb, over ground that is uneven and turns. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Pose } from '@/core/contracts/frames';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { craftOfView } from '@/core/contracts/view';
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

interface Told {
  /** Where the picture's own origin is, as the server may move it at any time. */
  origin?: Vec3;
  /** The station is not in the picture. */
  gone?: boolean;
  /** It is over the other side of the world. */
  beyond?: boolean;
  /** There is nothing at all. */
  empty?: boolean;
  /** There is nothing but the station. */
  lone?: boolean;
}

/** The world at `t`. */
function world(t: number, o: Told = {}): SimSnapshot {
  const origin = o.origin ?? v3.zero();
  const turned = quat.fromAxisAngle(v3.unitZ(), SPIN.z * t);
  const like = base.vessels[0]!;
  const vessel = (id: string, at: Pose, v: Vec3, size: number, more: Partial<VesselSnapshot>): VesselSnapshot => ({
    ...like, id, name: id, bodyId: HOME, rRoot: v3.sub(at.p, origin), r: at.p, vRoot: v, v, q: at.q, w: v3.zero(), comLocal: v3.zero(), boundingRadius: size,
    crafts: [{ ...like.crafts[0]!, id }], parts: [{ ...like.parts[0]!, instanceId: 'hull', craftId: id, localPos: v3.zero(), localRot: quat.identity() }], ...more,
  });
  const onGround = (dir: Vec3): Pose => ({ p: quat.rotate(turned, v3.scale(dir, radius() + ground(dir) + 2)), q: turned });
  const over = station(t);
  const s = o.beyond ? { p: v3.neg(over.p), q: over.q } : over;
  const spin = quat.rotateInv(s.q, v3.scale(v3.normalize(v3.new(1, 2, 0)), 0.01));
  const speed = v3.scale(v3.sub(station(t + 0.01).p, station(t - 0.01).p), o.beyond ? -50 : 50);
  const pad = onGround(PAD);
  const garden = onGround(east(AWAY));
  const earth = base.bodies.find((b) => b.id === HOME)!;
  return {
    ...base, ut: base.ut + t, activeVesselId: null, followedVesselId: null, time: { ...base.time, clockId: 'live', rate: 1 },
    vessels: o.empty ? [] : [...(o.lone ? [] : [vessel('rocket', pad, v3.cross(SPIN, pad.p), 40, { situation: 'prelaunch' })]), ...(o.gone ? [] : [vessel('station', s, speed, 50, { situation: 'orbiting', w: spin })])],
    standing: o.empty || o.lone ? [] : [{ craft: 'garden', settlement: 'town', vehicleId: 'garden', body: HOME, poseRoot: { ...garden, p: v3.sub(garden.p, origin) }, radius: 14, parts: [], channels: {}, revision: 1, name: 'Garden' } satisfies StandingSnapshot],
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
function film(eye: Onlook, t: number, seconds: number, each: (s: SimSnapshot, t: number) => void | boolean, o: Told | (() => Told) = {}): number {
  for (const end = t + seconds; t < end; ) {
    t += DT;
    const s = world(t, typeof o === 'function' ? o() : o);
    eye.see(s, DT);
    if (each(s, t) === true) break;
  }
  return t;
}

/** From the menu to the pad. */
function atPad(eye: Onlook, o: Told = {}): number {
  const s = world(0);
  eye.looking.begin(from(s), { site: Object.keys(defs.sites)[0]!, pad: defs.sites[Object.keys(defs.sites)[0]!]!.pads[0]!.id }, 'the pad', s, eye.views);
  // (The sites of the library lie elsewhere: here the pad is where the rocket stands.)
  eye.looking.choose({ kind: 'place', body: HOME, dir: PAD, height: ground(PAD), name: 'pad' }, 'pad', s, eye.views);
  return film(eye, 0, 6, () => undefined, o);
}

/** As the server tells it: the station while the camera is beside it, or asks for it, and not when it looks elsewhere. */
const asAsked = (eye: Onlook) => (): Told => ({ gone: eye.asked !== null && craftOfView(eye.asked) !== 'station' });
/** Beside the station, where the stick took the camera. */
function besideStation(eye: Onlook): number {
  const s0 = world(0);
  eye.looking.begin(from(s0), { craft: 'station' }, 'the station', s0, eye.views);
  let t = film(eye, 0, 8, () => undefined);
  eye.stick(1, 0);
  t = film(eye, t, 1, () => undefined);
  eye.letGo();
  return film(eye, t, 1, () => undefined);
}
/** Hills whose heights come when they are let in. */
function lateHills(): TerrainProvider & { come: boolean } {
  const late = { ...hills(), come: false, bodyLoaded: () => late.come };
  late.heightAt = (_body, dir) => (late.come ? ground(dir) : expect.unreachable('no heights are in yet'));
  return late;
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

  it('reads how high it is also while it goes round something', () => {
    const eye = new Onlook(defs, hills());
    let t = atPad(eye);
    eye.press('auto');
    t = film(eye, t, 0.1, () => undefined);
    eye.release();
    t = film(eye, t, 6, () => undefined);
    expect(eye.views.mode).toBe('orbit');
    const began = eye.looking.reading.height;
    // Over it, and then down to the ground.
    const wipe = (up: number): void => {
      eye.player.finger(2, { x: 450, y: 180 });
      t = film(eye, t, 1, (s) => {
        eye.player.drag(2, 0, up);
        expect(eye.looking.reading.height).toBeCloseTo(over(s, eye.camera!.positionRoot), 1);
      });
      eye.player.lift(2);
    };
    wipe(-2);
    expect(eye.looking.reading.height).toBeGreaterThan(began + 20);
    wipe(4);
    expect(eye.looking.reading.height).toBeLessThan(2);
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

  it('stands beside a station as it did when one camera takes over from the other', () => {
    const eye = new Onlook(defs, hills());
    const s0 = world(0);
    eye.looking.begin(from(s0), { craft: 'station' }, 'the station', s0, eye.views);
    let t = film(eye, 0, 8, () => undefined);
    for (const to of ['free', 'orbit'] as const) {
      const stood = seenBy(station(t), eye.camera!.positionRoot);
      // (From one picture to the next the station goes on by 128 m.)
      expect(eye.views.setMode(to, world(t + DT))).toBe(true);
      t = film(eye, t, 1, () => undefined);
      expect(v3.dist(seenBy(station(t), eye.camera!.positionRoot), stood)).toBeLessThan(5);
    }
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

  it('leaves a station for the ground on one way, though the station is gone from the picture on it, and Back leads to where it was beside it', () => {
    const eye = new Onlook(defs, hills());
    let t = besideStation(eye);
    const stood = seenBy(station(t), eye.camera!.positionRoot);
    const pad = (s: SimSnapshot): number => v3.dist(eye.camera!.positionRoot, shipAt(s, 'rocket'));
    const to = (s: SimSnapshot): void => eye.looking.choose({ kind: 'place', body: HOME, dir: PAD, height: ground(PAD), name: 'pad' }, 'pad', s, eye.views);
    to(world(t));
    let was = pad(world(t));
    let left = false;
    t = film(eye, t, 7, (s) => {
      left ||= s.vessels.length === 1;
      // (A picture brings it nearer by a small share of the way, never by all of it.)
      expect(pad(s)).toBeGreaterThan(0.7 * was);
      was = pad(s);
    }, asAsked(eye));
    expect(left).toBe(true);
    expect(was).toBeLessThan(150);

    eye.looking.hands({ view: {}, page: ['view.back'] }, eye.camera, world(t, { gone: true }), eye.views);
    t = film(eye, t, 7, () => undefined, asAsked(eye));
    expect(eye.notes).toEqual([]);
    expect(eye.asked).toMatchObject({ mode: 'free', frame: { kind: 'part', craft: 'station' } });
    expect(v3.dist(seenBy(station(t), eye.camera!.positionRoot), stood)).toBeLessThan(0.1);
    // And from there to the ground again.
    eye.looking.hands({ view: {}, page: ['view.back'] }, eye.camera, world(t), eye.views);
    t = film(eye, t, 7, () => undefined, asAsked(eye));
    expect(pad(world(t))).toBeLessThan(150);
  });

  it('says that what it was sent to cannot be seen, and is beside the station again that it left for it', () => {
    const eye = new Onlook(defs, hills());
    let t = besideStation(eye);
    const stood = seenBy(station(t), eye.camera!.positionRoot);
    eye.looking.choose({ kind: 'craft', craft: 'nowhere' }, 'Nowhere', world(t), eye.views);
    t = film(eye, t, 16, () => undefined, asAsked(eye));
    expect(eye.notes).toEqual(['Nowhere cannot be seen now.']);
    expect(v3.dist(seenBy(station(t), eye.camera!.positionRoot), stood)).toBeLessThan(0.1);
  });

  it('goes round the world to what is over its other side, not through it or along its ground', () => {
    const eye = new Onlook(defs, hills());
    const t = atPad(eye, { beyond: true });
    eye.looking.choose({ kind: 'craft', craft: 'station' }, 'the station', world(t, { beyond: true }), eye.views);
    let between = 0;
    const end = film(eye, t, 7, (s) => {
      const at = eye.camera!.positionRoot;
      if (Math.min(v3.dist(at, shipAt(s, 'rocket')), v3.dist(at, shipAt(s, 'station'))) < 1e6) return;
      between++;
      expect(over(s, at)).toBeGreaterThan(100_000);
    }, { beyond: true });
    expect(between).toBeGreaterThan(10);
    expect(v3.dist(eye.camera!.positionRoot, shipAt(world(end, { beyond: true }), 'station'))).toBeLessThan(300);
  });

  it('comes no lower over ground whose heights are not in yet, says so, and goes on down when they are', () => {
    const terrain = lateHills();
    terrain.come = true;
    const eye = new Onlook(defs, terrain);
    let t = atPad(eye);
    eye.press('c');
    eye.player.hands.set('view.speed', 1);
    t = film(eye, t, 20, () => eye.looking.reading.height > 2500);
    eye.release();
    t = film(eye, t, 1, () => undefined);
    const high = over(world(t), eye.camera!.positionRoot);
    terrain.come = false;
    eye.press('a');
    t = film(eye, t, 5, (s) => expect(over(s, eye.camera!.positionRoot)).toBeGreaterThan(high - 1));
    expect(eye.looking.reading.height).toBeNaN();
    terrain.come = true;
    let was = high;
    t = film(eye, t, 20, (s) => {
      const now = over(s, eye.camera!.positionRoot);
      expect(now).toBeGreaterThan(Math.max(1.5, 0.9 * was - 1));
      was = now;
    });
    expect(was).toBeLessThan(3);
  });

  it('on its way to a place waits above the highest ground there may be until the heights are in, and then ends at it', () => {
    const terrain = lateHills();
    const eye = new Onlook(defs, terrain);
    const highest = terrain.elevationRange(HOME).max;
    const s0 = world(0);
    eye.looking.begin(from(s0), null, '', s0, eye.views);
    eye.looking.choose({ kind: 'place', body: HOME, dir: PAD, height: ground(PAD), name: 'pad' }, 'pad', s0, eye.views);
    let t = film(eye, 0, 10, (s) => expect(over(s, eye.camera!.positionRoot) + ground(PAD)).toBeGreaterThan(highest));
    expect(over(world(t), eye.camera!.positionRoot)).toBeLessThan(2 * highest);
    terrain.come = true;
    let was = v3.dist(eye.camera!.positionRoot, shipAt(world(t), 'rocket'));
    t = film(eye, t, 6, (s) => {
      const now = v3.dist(eye.camera!.positionRoot, shipAt(s, 'rocket'));
      expect(now).toBeGreaterThan(0.7 * was);
      was = now;
    });
    expect(was).toBeLessThan(150);
  });

  it.each([
    ['nothing else is', { empty: true }],
    ['the only other thing flies far overhead', { lone: true }],
    ['the only other thing is beyond the world', { lone: true, beyond: true }],
  ])('kept with the world below it where %s, it stays over its place while the world turns', (_, told: Told) => {
    const eye = new Onlook(defs, hills());
    let t = atPad(eye, told);
    const at = (): Vec3 => seenBy({ p: v3.zero(), q: world(t).bodies.find((b) => b.id === HOME)!.qFixedToRoot }, eye.camera!.positionRoot);
    const stood = at();
    eye.looking.hands({ view: {}, page: ['view.keep'] }, eye.camera, world(t, told), eye.views);
    t = film(eye, t, 5, () => undefined, told);
    expect(eye.notes).toEqual(['You go with Earth now.']);
    expect(v3.dist(at(), stood)).toBeLessThan(0.01);
  });

  it('is sent off also while the other thumb still pushes the stick; only a new push calls it back', () => {
    const eye = new Onlook(defs, hills());
    let t = atPad(eye);
    const rocket = (): number => v3.dist(eye.camera!.positionRoot, shipAt(world(t), 'rocket'));
    eye.press('c');
    t = film(eye, t, 5, () => undefined);
    eye.release();
    eye.stick(0, -1);
    t = film(eye, t, 1, () => undefined);
    expect(rocket()).toBeGreaterThan(400);
    eye.press('use');
    t = film(eye, t, 0.1, () => undefined);
    eye.release();
    t = film(eye, t, 6, () => undefined);
    const there = rocket();
    expect(there).toBeLessThan(120);
    eye.letGo();
    t = film(eye, t, 1, () => undefined);
    expect(rocket()).toBeCloseTo(there, 3);
    eye.stick(0, -1);
    t = film(eye, t, 1, () => undefined);
    expect(rocket()).toBeGreaterThan(there + 5);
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
    expect([...visited].sort()).toEqual(['garden', 'rocket', 'station']);
    // (From the second to the third it set off last.)
    const there = eye.camera!.positionRoot;
    word('view.back');
    const s = world(t);
    expect(Math.min(...visited.slice(0, 2).map((id) => near(id, s)))).toBeLessThan(200);
    expect(v3.dist(eye.camera!.positionRoot, there)).toBeGreaterThan(1000);
    word('view.follow');
    expect(eye.views.mode).toBe('orbit');
    word('view.follow');
    expect(eye.views.mode).toBe('free');
  });
});
