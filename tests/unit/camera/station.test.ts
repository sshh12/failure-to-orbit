/** A seat's view, sitting down and getting up, which views a place has, and what the ears and the ground's detail follow meanwhile. */
import { beforeAll, describe, expect, it } from 'vitest';
import { createChaseRig, createFollowRig, createMapRig, createStationRig, createViewManager, createWalkRig, vesselGroundObserver, type ViewFrame, type ViewManager } from '@/camera';
import type { ButtonAction } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraInput } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { atmosphereAt } from '@/sim/bodies/atmosphere';
import { box, DEG, GROUND, inASea, jolt, most, part, somebody, type Shot, type Thing, Voyage } from './sea';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});

const IDLE: CameraInput = { yaw: 0, pitch: 0, zoom: 1 };
const at = inASea({ roll: 6 * DEG, pitch: 2 * DEG, heave: 1, height: 6, speed: 14 });
const ship: Thing = { id: 'ship', at, boxes: [box([0, 0, -1], [10, 60, 1])], vessel: {} };
const SEAT = { id: 'ship', eye: { x: 3.4, y: 0.8, z: 1.2 } };
const BODY = ['walk', 'follow'];

const aboard = (): Voyage => new Voyage(defs, [ship], somebody(part('ship'), { x: 3, y: 0, z: 0 }));
const manager = (): ViewManager => createViewManager([createChaseRig({ defs }), createMapRig({ defs }), createWalkRig({ defs }), createFollowRig({ defs }), createStationRig({ defs })], { defs, air: (body, height) => atmosphereAt(body, height).pressure });
/** The page's loop: which views the place has, then the picture. `press` is taken once. */
function player(views: ViewManager, place: () => readonly string[]): { look: (s: SimSnapshot, dt: number) => ReturnType<ViewManager['update']>['camera']; press: (key: ButtonAction) => void } {
  let next: ButtonAction | null = null;
  return {
    press: (key) => (next = key),
    look: (s, dt) => {
      views.offer(place(), s);
      const pressed = next === null ? undefined : new Set([next]);
      next = null;
      return views.update(s, IDLE, dt, pressed).camera;
    },
  };
}
const turned = (film: Shot[]): number[] => film.slice(1).map(({ c }, i) => quat.angleBetween(c.qViewToRoot, film[i]!.c.qViewToRoot) / DEG);

describe('in a seat', () => {
  it('looks from the eye of the station and rides with the craft, all of her roll in the picture', () => {
    const v = aboard();
    v.station = SEAT;
    const rig = createStationRig({ defs });
    const film = v.film((s, dt) => rig.update(s, IDLE, dt), 6);
    for (const { t, c } of film) {
      const { p, q } = at(t);
      expect(v3.dist(c.positionRoot, v3.add(p, quat.rotate(q, SEAT.eye)))).toBeLessThan(0.06);
      expect(v3.dot(quat.rotate(c.qViewToRoot, v3.unitX()), quat.rotate(q, v3.unitX()))).toBeGreaterThan(1 - 1e-9);
    }
    expect(jolt(film, at)).toBeLessThan(0.001);
  });

  it('the head turns as far as a neck and a glance go, and is straight again in another seat', () => {
    const v = aboard();
    v.station = SEAT;
    const rig = createStationRig({ defs });
    const s = v.picture(0);
    const ahead = s.viewer!.eyeRoot.q;
    const right = rig.update(s, { ...IDLE, yaw: 99 }, 0);
    expect(quat.angleBetween(right.qViewToRoot, ahead) / DEG).toBeCloseTo(150, 3);
    expect(v3.dot(quat.rotate(rig.update(s, { ...IDLE, yaw: -150 * DEG + 0.5 }, 0).qViewToRoot, v3.neg(v3.unitZ())), quat.rotate(ahead, v3.unitX()))).toBeGreaterThan(0.4);
    const next = { ...s, viewer: { ...s.viewer!, station: { ...s.viewer!.station!, station: 'other' } } };
    expect(quat.angleBetween(rig.update(next, IDLE, 0).qViewToRoot, ahead)).toBeLessThan(1e-6);
  });

  it('is for who sits, and the views on foot are for who does not', () => {
    const v = aboard();
    const [onFoot, seat] = [createWalkRig({ defs }), createStationRig({ defs })];
    expect([onFoot.isAvailable(v.picture(0)), seat.isAvailable(v.picture(0))]).toEqual([true, false]);
    v.station = SEAT;
    expect([onFoot.isAvailable(v.picture(0)), seat.isAvailable(v.picture(0))]).toEqual([false, true]);
    const { viewer: _nobody, ...watching } = v.picture(0);
    expect([onFoot.isAvailable(watching), seat.isAvailable(watching)]).toEqual([false, false]);
  });
});

describe('sitting down and getting up', () => {
  it('no jump when she sits down on a ship under way in a sea, nor when she gets up', () => {
    const v = aboard();
    const views = manager();
    const { look } = player(views, () => (v.station ? ['eyes'] : BODY));
    const before = v.film(look, 1).at(-1)!;
    for (const seat of [SEAT, null]) {
      v.station = seat;
      const film = v.film(look, 1.5);
      expect(views.mode).toBe(seat ? 'eyes' : 'walk');
      expect(jolt([before, ...film].slice(1), at)).toBeLessThan(0.01);
      expect(most(turned(film))).toBeLessThan(5);
      const { p, q } = at(film[0]!.t);
      const was = seat ? { x: 3, y: 0, z: 1.68 } : SEAT.eye;
      // In the first picture the eye is where it was on board, though she has gone on by a quarter of a metre.
      expect(v3.dist(film[0]!.c.positionRoot, v3.add(p, quat.rotate(q, was)))).toBeLessThan(0.06);
      expect(views.blending).toBe(false);
    }
  });

  it('who is put somewhere else sees that at once: the view does not fly there', () => {
    const v = aboard();
    const views = manager();
    const { look } = player(views, () => (v.station ? ['eyes'] : BODY));
    v.film(look, 1);
    v.station = { id: 'ship', eye: { x: 0, y: 55, z: 1.2 } };
    const [first] = v.film(look, 1 / 60);
    const { p, q } = at(first!.t);
    expect(v3.dist(first!.c.positionRoot, v3.add(p, quat.rotate(q, v.station.eye)))).toBeLessThan(0.06);
  });
});

describe('the views of a place', () => {
  it('C goes through the views of the place and no others, and each kind of place has back the view last used there', () => {
    const v = aboard();
    const views = manager();
    let place = BODY;
    const { look, press } = player(views, () => place);
    const seen = (key?: ButtonAction): string => {
      if (key) press(key);
      v.film(look, 1);
      return views.mode;
    };
    expect(seen()).toBe('walk');
    expect([seen('cycleCamera'), seen('cycleCamera'), seen('cycleCamera')]).toEqual(['follow', 'walk', 'follow']);
    v.station = SEAT;
    place = ['eyes'];
    expect([seen(), seen('cycleCamera')]).toEqual(['eyes', 'eyes']);
    v.station = null;
    place = BODY;
    expect(seen()).toBe('follow');
  });

  it('takes the best view that is there; one that is said before it can be had comes when it can', () => {
    const v = aboard();
    const views = manager();
    let place = ['nowhere', 'chase', 'eyes'];
    const { look } = player(views, () => place);
    v.station = SEAT;
    v.film(look, 0.5);
    expect(views.mode).toBe('eyes');
    v.followed = 'ship';
    place = ['chase', 'eyes'];
    v.film(look, 0.5);
    expect(views.mode).toBe('chase');
    // The scheme of the feet is on already and they are still in the seat, with their ship in view.
    place = BODY;
    v.film(look, 0.2);
    expect(views.mode).toBe('chase');
    v.station = null;
    v.film(look, 0.2);
    expect(views.mode).toBe('walk');
  });

  it('a view of a seat that was still up while the feet were announced is not taken for one of the feet', () => {
    const v = aboard();
    const views = manager();
    let place = ['chase', 'eyes'];
    const { look } = player(views, () => place);
    v.station = SEAT;
    v.followed = 'ship';
    // They ask to get up, are kept in the seat, and get up later, their ship in view all the time.
    for (const said of [['chase', 'eyes'], BODY, ['chase', 'eyes']]) {
      place = said;
      v.film(look, 0.2);
    }
    expect(views.mode).toBe('chase');
    v.station = null;
    place = BODY;
    v.film(look, 0.2);
    expect(views.mode).toBe('walk');
  });

  it('a new origin of the picture in the middle of a move from view to view is not seen, on board and ashore', () => {
    for (const v of [aboard(), new Voyage(defs, [], somebody(GROUND, { x: 0, y: 0, z: 0 }))]) {
      const views = manager();
      const { look, press } = player(views, () => BODY);
      v.film(look, 1);
      press('cycleCamera');
      v.film(look, 0.2);
      const s = v.picture(v.t);
      const here = look(s, 0);
      const offset = { x: 3e6, y: -2e6, z: 1e6 };
      const move = (x: Vec3): Vec3 => v3.add(x, offset);
      const { epoch } = s.frame;
      const next: SimSnapshot = {
        ...s,
        frame: { ...s.frame, epoch: epoch + 1, rebase: { offset, velocity: v3.zero() }, previous: [{ epoch, offset, velocity: v3.zero() }] },
        bodies: s.bodies.map((x) => ({ ...x, rRoot: move(x.rRoot) })),
        vessels: s.vessels.map((x) => ({ ...x, rRoot: move(x.rRoot) })),
        viewer: { ...s.viewer!, eyeRoot: { ...s.viewer!.eyeRoot, p: move(s.viewer!.eyeRoot.p) } },
      };
      const there = look(next, 0);
      expect(views.blending).toBe(true);
      expect(v3.dist(there.positionRoot, move(here.positionRoot))).toBeLessThan(1e-6);
    }
  });

  it('the map stays open while somebody sits down under it, and leads back to the seat', () => {
    const v = aboard();
    const views = manager();
    const { look, press } = player(views, () => (v.station ? ['eyes'] : BODY));
    v.film(look, 0.5);
    press('toggleMap');
    v.film(look, 1);
    expect(views.camera!.kind).toBe('map');
    v.station = SEAT;
    v.film(look, 1);
    expect(views.camera!.kind).toBe('map');
    press('toggleMap');
    v.film(look, 1);
    expect(views.mode).toBe('eyes');
  });
});

describe('ears and ground', () => {
  /** The first picture of somebody on foot. */
  const first = (v: Voyage, views = manager()): ViewFrame => {
    const s = v.picture(0);
    views.offer(BODY, s);
    return views.update(s, IDLE, 1 / 60);
  };

  it('the ears are in the head: where the view is, facing as it faces, with the ship under their feet', () => {
    const { camera, listener } = first(aboard());
    expect(listener).toMatchObject({ mode: 'walk', kind: 'external', insideVesselId: null, attachedVesselId: 'ship' });
    expect(v3.dist(listener.positionVes, camera.positionRoot)).toBeLessThan(1e-9);
    expect(v3.dist(listener.forwardVes, quat.rotate(camera.qViewToRoot, v3.neg(v3.unitZ())))).toBeLessThan(1e-9);
    expect(v3.dist(listener.upVes, quat.rotate(camera.qViewToRoot, v3.unitY()))).toBeLessThan(1e-9);
  });

  it('in a room of a ship they are in that ship, with the air of the place outside; in a room of a house in no ship', () => {
    const cabin: Thing = { ...ship, zone: () => 'cabin' };
    const { camera, listener } = first(new Voyage(defs, [cabin], somebody(part('ship'), { x: 3, y: 0, z: 0 })));
    expect(listener).toMatchObject({ kind: 'interior', insideVesselId: 'ship', attachedVesselId: null });
    expect(v3.dist(listener.positionVes, camera.positionRoot)).toBeLessThan(1e-9);
    expect(listener.ambientPressure).toBeGreaterThan(100_000);
    const { vessel: _none, ...house } = cabin;
    expect(first(new Voyage(defs, [house], somebody(part('ship'), { x: 3, y: 0, z: 0 }))).listener).toMatchObject({ kind: 'interior', insideVesselId: null, attachedVesselId: null });
  });

  it('ashore they tell near from far, and the air is that of the height, whatever is about', () => {
    const near = first(new Voyage(defs, [ship], somebody(GROUND, { x: 100, y: 0, z: 0 }))).listener;
    const far = first(new Voyage(defs, [ship], somebody(GROUND, { x: 900, y: 0, z: 0 }))).listener;
    expect([near.positionVes.x, far.positionVes.x]).toEqual([expect.closeTo(100, 1), expect.closeTo(900, 1)]);
    expect([near.insideVesselId, near.attachedVesselId]).toEqual([null, null]);
    const alone = (height: number): number => first(new Voyage(defs, [{ id: 'rock', at: () => ({ p: { x: 0, y: 0, z: height }, q: quat.identity() }), boxes: [box([0, 0, -1], [5, 5, 1])] }], somebody(part('rock'), v3.zero()))).listener.ambientPressure;
    // (Sea level, a high mountain, and above all air.)
    expect(near.ambientPressure).toBeCloseTo(alone(0), 0);
    expect(alone(0) / 101_325).toBeCloseTo(1, 2);
    expect(alone(5500) / alone(0)).toBeCloseTo(0.5, 1);
    expect(alone(200_000)).toBe(0);
  });

  it('who opens the map hears on where they stand', () => {
    const v = aboard();
    const views = manager();
    const before = first(v, views).listener;
    const s = v.picture(0);
    views.setMode('map', s);
    const { camera, listener } = views.update(s, IDLE, 1);
    expect(camera.kind).toBe('map');
    expect(v3.dist(camera.positionRoot, listener.positionVes)).toBeGreaterThan(10_000);
    expect(v3.dist(before.positionVes, listener.positionVes)).toBeLessThan(0.1);
    expect(listener).toMatchObject({ insideVesselId: null, attachedVesselId: 'ship', ambientPressure: expect.closeTo(before.ambientPressure, -1) as number });
  });

  it('a view that is asked for before the seat has said which it has is the one they get; with nothing asked it is the seat\'s first', () => {
    for (const asks of [true, false]) {
      const v = aboard();
      v.station = SEAT;
      v.followed = 'ship';
      const views = manager();
      const s = v.picture(0);
      views.update(s, IDLE, 0);
      if (asks) expect(views.setMode('eyes', s)).toBe(true);
      views.offer(['chase', 'eyes'], s);
      for (let i = 0; i < 90; i++) views.update(s, IDLE, 1 / 30);
      expect(views.mode).toBe(asks ? 'eyes' : 'chase');
    }
  });

  it('the ground under somebody on foot keeps its detail while they look at the map', () => {
    const v = new Voyage(defs, [], somebody(GROUND, { x: 0, y: 0, z: 0 }));
    const views = manager();
    const s = v.picture(0);
    const under = (): number => views.update(s, IDLE, 1).observers.filter((o) => v3.dist(o.positionRoot, s.viewer!.eyeRoot.p) < 0.01).length;
    views.offer(BODY, s);
    expect(under()).toBe(1);
    expect(views.setMode('map', s)).toBe(true);
    expect([under(), under()]).toEqual([1, 1]);
  });

  it('from a seat it is the ground under the craft that keeps its detail, with others about; under a crane that stands it is their own', () => {
    const beside = (id: string, x: number): Thing => ({ id, at: () => ({ p: { x, y: 0, z: 6 }, q: quat.identity() }), boxes: [], vessel: {} });
    const crane: Thing = { id: 'crane', at: () => ({ p: { x: 200, y: 0, z: 0 }, q: quat.identity() }), boxes: [] };
    const v = new Voyage(defs, [beside('a', 80), beside('b', -80), ship, crane], somebody(part('ship'), { x: 3, y: 0, z: 0 }));
    v.station = SEAT;
    v.followed = 'ship';
    const views = manager();
    let s = v.picture(0);
    views.offer(['chase', 'eyes'], s);
    const { camera, observers } = views.update(s, IDLE, 1);
    expect([camera.mode, v3.dist(camera.positionRoot, s.viewer!.eyeRoot.p) > 20]).toEqual(['chase', true]);
    // The terrain takes four observers.
    expect(observers.slice(0, 4)).toContainEqual(vesselGroundObserver(defs, s.vessels.find((x) => x.id === 'ship')!));
    v.station = { id: 'crane', eye: { x: 0, y: 0, z: 30 } };
    v.followed = null;
    s = v.picture(0);
    views.setMode('map', s);
    expect(views.update(s, IDLE, 1).observers[1]).toEqual({ positionRoot: s.viewer!.eyeRoot.p, radiusBias: 0 });
  });
});
