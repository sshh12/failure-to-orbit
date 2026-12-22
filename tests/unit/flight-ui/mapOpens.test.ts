/**
 * THE MAP OPENS ON WHERE THE CRAFT IS (flight-view round, 2026-12-08; the lead's finding 1: the mission's maps at
 * the Moon showed the Earth, its zones and its launch site, because the map rig kept the focus of its first
 * opening on the pad). The rule (src/camera/mapRig.ts header, src/camera/mapFraming.ts):
 * - at every opening the focus is the body of the craft's sphere, framed so that the craft and its whole current
 *   orbit (its landed place, its trajectory to the sphere's edge) are in the picture with the body;
 * - a focus, a zoom or a turn the pilot chose herself is kept while the craft stays in that sphere, and let go
 *   when it changes sphere (at the next opening, or at once if the map is open then: a glide, no jump).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { CameraInput, CameraState } from '@/core/contracts/render';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim, type FakeScene } from '@/core/fakes/fakeSim';
import { conicPosition } from '@/core/math/conic';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createChaseRig, createMapRig, createViewManager, mapFraming, sphereKey, vesselComRoot } from '@/camera';
import { labVehicleParts, tagLabVehicle, withLabVehicle } from '../../../tests/support/labVehicle';

let defs: DefLibrary;
beforeAll(async () => {
  defs = withLabVehicle(await loadDefs(fsDefSource()));
});

const IDLE: CameraInput = { yaw: 0, pitch: 0, zoom: 1 };
const DT = 1 / 60;
const ASPECT = 16 / 9;

const snapOf = (scene: FakeScene): SimSnapshot => tagLabVehicle(createFakeSim(defs, { scene, parts: labVehicleParts(defs), renderRoot: 'rootBody' }).snapshot());

/** Normalised picture coordinates of a ROOT point (|x|, |y| <= 1 is inside a 16:9 frame); null behind the eye. */
function project(c: CameraState, p: Vec3): { x: number; y: number } | null {
  const v = quat.rotateInv(c.qViewToRoot, v3.sub(p, c.positionRoot));
  if (v.z >= 0) return null;
  const t = Math.tan(c.fovY / 2);
  return { x: v.x / (-v.z * t * ASPECT), y: v.y / (-v.z * t) };
}
const inside = (q: { x: number; y: number } | null, margin = 1): boolean => q !== null && Math.abs(q.x) <= margin && Math.abs(q.y) <= margin;

/** The craft's current trajectory in this sphere, sampled (ROOT): the whole lap of a closed orbit, else the stretch ahead. */
function trajectoryPoints(s: SimSnapshot): Vec3[] {
  const p = s.patches.current[0];
  // (On the ground or in the air the FakeSim predicts nothing: the craft's place is the picture's subject.)
  if (!p || !(p.conic.p > 0)) return [];
  const body = s.bodies.find((b) => b.id === p.bodyId)!;
  const closed = p.conic.period !== null && (p.endReason === 'closed' || p.endReason === 'maneuver');
  const a = p.nuStart;
  const b = closed ? p.nuStart + 2 * Math.PI : p.nuEnd;
  const pts: Vec3[] = [];
  for (let i = 0; i <= 96; i++) pts.push(v3.add(body.rRoot, conicPosition(p.conic, a + ((b - a) * i) / 96)));
  return pts;
}

/** Open the map the way the key does: the view manager's M from the chase view, then the blend run out. */
function openMap(s: SimSnapshot, vm = createViewManager([createChaseRig({ defs }), createMapRig({ defs })], { defs })): { vm: ReturnType<typeof createViewManager>; camera: CameraState } {
  vm.update(s, IDLE, DT);
  vm.update(s, IDLE, DT, new Set(['toggleMap'] as const));
  let camera = vm.update(s, IDLE, DT).camera;
  for (let i = 0; i < 90; i++) camera = vm.update(s, IDLE, DT).camera;
  expect(vm.blending).toBe(false);
  return { vm, camera };
}

describe('the map opens on where the craft is', () => {
  it.each([
    ['pad', 'earth', 'above'],
    ['ascent', 'earth', 'above'],
    ['lowOrbit', 'earth', 'orbit'],
    ['translunar', 'earth', 'orbit'],
    ['lunarOrbit', 'moon', 'orbit'],
    ['lunarSurface', 'moon', 'above'],
    ['reentry', 'earth', 'above'],
    ['chutes', 'earth', 'above'],
  ] as const)('%s: focused on the %s, the craft, the body and the whole current orbit in the picture (%s)', (scene, bodyId, view) => {
    const s = snapOf(scene);
    const fr = mapFraming(defs, s)!;
    expect(fr.bodyId).toBe(bodyId);
    expect(fr.view).toBe(view);
    const { camera } = openMap(s);
    expect(camera.focusBodyId).toBe(bodyId);
    const v = s.vessels.find((x) => x.id === s.followedVesselId)!;
    const body = s.bodies.find((b) => b.id === bodyId)!;
    expect(inside(project(camera, vesselComRoot(v)), 0.9), 'the craft').toBe(true);
    expect(inside(project(camera, body.rRoot), 0.9), 'the body').toBe(true);
    // The orbit: every point of it within the frame (a body-centred sphere of the reach fits the height).
    const pts = trajectoryPoints(s);
    for (const p of pts) {
      if (v3.dist(p, body.rRoot) < fr.reach * (1 + 1e-9)) expect(inside(project(camera, p)), `orbit point ${JSON.stringify(project(camera, p))}`).toBe(true);
    }
    // Seen from above its plane, an orbit is an orbit, not a line through the body: its picture is at least half as
    // tall as wide (a low orbit seen along the craft's vertical is a line).
    if (view === 'orbit' && scene !== 'translunar') {
      const qs = pts.map((p) => project(camera, p)!).filter((q) => q !== null);
      const w = Math.max(...qs.map((q) => q.x * ASPECT)) - Math.min(...qs.map((q) => q.x * ASPECT));
      const h = Math.max(...qs.map((q) => q.y)) - Math.min(...qs.map((q) => q.y));
      expect(Math.min(w, h) / Math.max(w, h)).toBeGreaterThan(0.5);
      // ...and the craft is in the picture's upper half where the navball's housing is not.
      expect(project(camera, vesselComRoot(v))!.y).toBeGreaterThan(0);
    }
  });

  it('opened on the Earth, then at the Moon: on the Moon (the rig no longer keeps the focus of its first opening)', () => {
    const map = createMapRig({ defs });
    const chase = createChaseRig({ defs });
    const vm = createViewManager([chase, map], { defs });
    const earth = snapOf('lowOrbit');
    expect(openMap(earth, vm).camera.focusBodyId).toBe('earth');
    vm.update(earth, IDLE, DT, new Set(['toggleMap'] as const));
    for (let i = 0; i < 60; i++) vm.update(earth, IDLE, DT);
    expect(vm.mode).toBe('chase');
    const moon = snapOf('lunarOrbit');
    const { camera } = openMap(moon, vm);
    expect(camera.focusBodyId).toBe('moon');
    expect(map.focus).toEqual({ kind: 'body', id: 'moon' });
    const R = defs.bodies['moon']!.radius;
    // Framed on the Moon: at a few radii from it, not at the Earth's distance.
    const m = moon.bodies.find((b) => b.id === 'moon')!;
    expect(v3.dist(camera.positionRoot, m.rRoot)).toBeLessThan(6 * R);
  });

  it("keeps the pilot's own zoom, turn and focus while the craft stays in the sphere, and lets them go when it changes sphere", () => {
    const map = createMapRig({ defs });
    const moon = snapOf('lunarOrbit');
    map.activate(null, moon);
    const framed = map.update(moon, IDLE, DT);
    const framedDistance = map.distance;
    // She zooms out and turns the view.
    for (let i = 0; i < 30; i++) map.update(moon, { yaw: 0.01, pitch: 0, zoom: 1.05 }, DT);
    for (let i = 0; i < 120; i++) map.update(moon, IDLE, DT);
    const mine = map.update(moon, IDLE, DT);
    const myDistance = map.distance;
    expect(myDistance).toBeGreaterThan(framedDistance * 3);
    expect(map.ownChoice?.sphere).toBe(sphereKey(moon));
    // Closed and opened again in the same sphere: hers, to the metre and the micro-radian.
    map.activate(framed, moon);
    const again = map.update(moon, IDLE, DT);
    expect(Math.abs(map.distance - myDistance)).toBeLessThan(1e-3 * myDistance);
    expect(quat.angleBetween(again.qViewToRoot, mine.qViewToRoot)).toBeLessThan(1e-6);
    // Her focus: the Earth, by a double click. Kept at the next opening in the Moon's sphere.
    map.update(moon, { ...IDLE, focusBodyId: 'earth' }, DT);
    expect(map.focus).toEqual({ kind: 'body', id: 'earth' });
    map.activate(framed, moon);
    expect(map.update(moon, IDLE, DT).focusBodyId).toBe('earth');
    // The craft leaves the Moon's sphere (the same craft, now in the Earth's): let go, framed on the Earth.
    const home = snapOf('translunar');
    expect(sphereKey(home)).not.toBe(sphereKey(moon));
    map.activate(again, home);
    const c = map.update(home, IDLE, DT);
    expect(map.ownChoice).toBeNull();
    expect(c.focusBodyId).toBe('earth');
    expect(Math.abs(map.distance - mapFraming(defs, home)!.distance)).toBeLessThan(1);
  });

  it('a change of sphere while the map is open: let go at once and glided to the new framing without a jump', () => {
    const map = createMapRig({ defs });
    const earth = snapOf('translunar');
    const moon = snapOf('lunarOrbit');
    map.activate(null, earth);
    let prev = map.update(earth, IDLE, DT);
    for (let i = 0; i < 10; i++) prev = map.update(earth, { yaw: 0, pitch: 0, zoom: 0.97 }, DT);
    expect(map.ownChoice).not.toBeNull();
    // The craft is in the Moon's sphere from this frame on (the bodies stand where they stood: the step is the rig's alone).
    const steps: number[] = [];
    let c = prev;
    for (let i = 0; i < 120; i++) {
      c = map.update(moon, IDLE, DT);
      steps.push(v3.dist(prev.positionRoot, c.positionRoot));
      prev = c;
    }
    expect(map.ownChoice).toBeNull();
    expect(c.focusBodyId).toBe('moon');
    const fr = mapFraming(defs, moon)!;
    const m = moon.bodies.find((b) => b.id === 'moon')!;
    expect(Math.abs(v3.dist(c.positionRoot, m.rRoot) - (defs.bodies['moon']!.radius + fr.distance)) / fr.distance).toBeLessThan(0.02);
    // The first frame barely moves; no frame jumps against its neighbours (the glide's smooth step).
    const total = steps.reduce((a, b) => a + b, 0);
    expect(steps[0]!).toBeLessThan(total * 1e-4);
    for (let i = 1; i < steps.length - 1; i++) expect(steps[i]!).toBeLessThanOrEqual(2.2 * Math.max(steps[i - 1]!, steps[i + 1]!) + 1);
  });
});
