/**
 * THE FLIGHT's LAW (the lead's item 1 of 2026-12-15; mission-pictures review 1, faults 11 and 5): AT THE DEFAULT
 * FRAMING THE CRAFT AND WHAT ITS ENGINE DOES ARE NEVER UNDER THE HUD. A chase rig given the page's free area frames
 * the craft's box together with what it is doing - the first lengths of its plume while an engine burns, the ground
 * under it near a surface, its canopies once a chute is out, the entry's trail - inside the free rectangle
 * (src/camera/chaseSubject.ts `chaseExtent`, `chaseFit`; chaseRig.ts). And item 3: in an entry's sheath the default
 * view stands ahead of the craft and to the side, outside its wake, eased there and back without a cut.
 *
 * Every check projects points with the camera the rig returns (its position, orientation and lens shift), so the fit's
 * algebra is checked by the picture it makes, not by itself.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { CameraInput, CameraState } from '@/core/contracts/render';
import type { DefLibrary } from '@/core/contracts/defs';
import type { ModuleState, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { CHASE_ENTRY_ANGLE, CHASE_FREE_MARGIN, CHASE_PLUME_DIAMETERS, chaseExtent, chaseFit, chaseFreeRect, craftBoxOf, createChaseRig, vesselComRoot, type ChaseFreeArea } from '@/camera';
import { labVehicleParts, tagLabVehicle, withLabVehicle } from '../../../tests/support/labVehicle';

let defs: DefLibrary;
let pad: SimSnapshot;
let entry: SimSnapshot;
beforeAll(async () => {
  defs = withLabVehicle(await loadDefs(fsDefSource()));
  pad = tagLabVehicle(createFakeSim(defs, { scene: 'pad', parts: labVehicleParts(defs) }).snapshot());
  entry = tagLabVehicle(createFakeSim(defs, { scene: 'reentry', parts: labVehicleParts(defs, {}, ['capsule']) }).snapshot());
});

const IDLE: CameraInput = { yaw: 0, pitch: 0, zoom: 1 };
const DT = 1 / 60;

/** The HUD's free area as measured in the game (out/screens/flight-view/free-area.json) and a 5:4 window. */
const AREAS: Record<string, ChaseFreeArea> = {
  '2560x1440': { width: 2560, height: 1440, x0: 387.3, y0: 154.6, x1: 2172.7, y1: 1035.4 },
  '1280x720': { width: 1280, height: 720, x0: 193.7, y0: 78.8, x1: 1086.3, y1: 517.7 },
  '1280x1024': { width: 1280, height: 1024, x0: 194, y0: 78, x1: 1086, y1: 819 },
};

const activeOf = (s: SimSnapshot): VesselSnapshot => s.vessels.find((x) => x.id === s.activeVesselId)!;
function withActive(s: SimSnapshot, patch: (v: VesselSnapshot) => VesselSnapshot, readouts: Partial<SimSnapshot['readouts']> = {}): SimSnapshot {
  return { ...s, vessels: s.vessels.map((v) => (v.id === s.activeVesselId ? patch(v) : v)), readouts: { ...s.readouts, ...readouts } };
}

/** On its mount at Ka Lae's LC-1 the stack's lowest point reads 19.1 m over the terrain (the mission's own pad picture). */
const ON_MOUNT_RADAR = 19.1;

/**
 * The active vessel with its active engines at `throttle` (0: off), flying, its centre of mass at the stack's middle,
 * its radar altitude `radar` (default: standing on the mount).
 */
function burning(s: SimSnapshot, throttle: number, situation: VesselSnapshot['situation'] = 'flying', radar = ON_MOUNT_RADAR): SimSnapshot {
  return withActive(s, (v) => {
    const box = craftBoxOf(defs, v)!;
    return {
      ...v,
      situation,
      comLocal: v3.scale(v3.add(box.lo, box.hi), 0.5),
      parts: v.parts.map((p) => ({
        ...p,
        modules: p.modules.map((m): ModuleState => (m.type === 'engine' && m.active ? { ...m, throttleActual: throttle, thrust: throttle * 1e6 } : m)),
      })),
    };
  }, { altitudeRadar: radar });
}

/** The point on the ground under the craft's lowest point (`radar` below it along the local vertical), ROOT. */
function groundUnder(s: SimSnapshot, radar: number): Vec3 {
  const v = activeOf(s);
  const up = v3.normalize(v3.sub(v.rRoot, s.bodies.find((b) => b.id === v.bodyId)!.rRoot));
  let lowest = Infinity;
  for (const p of boxCorners(v)) lowest = Math.min(lowest, v3.dot(v3.sub(p, v.rRoot), up));
  return v3.addScaled(v.rRoot, up, lowest - radar);
}

/** Picture coordinates (NDC: x right, y up), the lens shift included. */
function project(c: CameraState, p: Vec3, aspect: number): { x: number; y: number } {
  const q = quat.rotateInv(c.qViewToRoot, v3.sub(p, c.positionRoot));
  if (q.z >= 0) return { x: Infinity, y: Infinity };
  const t = Math.tan(c.fovY / 2);
  const shift = c.lensShift ?? [0, 0];
  return { x: q.x / (-q.z * t * aspect) + shift[0], y: q.y / (-q.z * t) + shift[1] };
}

/** The free rectangle in NDC, the margin not taken off. */
function ndcOf(a: ChaseFreeArea): { left: number; right: number; top: number; bottom: number } {
  return { left: (2 * a.x0) / a.width - 1, right: (2 * a.x1) / a.width - 1, top: 1 - (2 * a.y0) / a.height, bottom: 1 - (2 * a.y1) / a.height };
}

/** The least distance of the points' pictures inside the free rectangle (negative: outside), and the points' span. */
function inside(c: CameraState, pts: readonly Vec3[], area: ChaseFreeArea): { margin: number; spanX: number; spanY: number } {
  const f = ndcOf(area);
  const aspect = area.width / area.height;
  let margin = Infinity;
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (const p of pts) {
    const q = project(c, p, aspect);
    margin = Math.min(margin, q.x - f.left, f.right - q.x, q.y - f.bottom, f.top - q.y);
    x0 = Math.min(x0, q.x);
    x1 = Math.max(x1, q.x);
    y0 = Math.min(y0, q.y);
    y1 = Math.max(y1, q.y);
  }
  return { margin, spanX: (x1 - x0) / (f.right - f.left), spanY: (y1 - y0) / (f.top - f.bottom) };
}

/** The corners of the craft's box (its parts' envelopes), ROOT. */
function boxCorners(v: VesselSnapshot): Vec3[] {
  const b = craftBoxOf(defs, v)!;
  const out: Vec3[] = [];
  for (const x of [b.lo.x, b.hi.x]) for (const y of [b.lo.y, b.hi.y]) for (const z of [b.lo.z, b.hi.z]) out.push(v3.add(v.rRoot, quat.rotate(v.q, { x, y, z })));
  return out;
}

/** Each running nozzle's exit and the point `diameters` exit diameters down its exhaust, ROOT (from the part definitions). */
function flamePoints(v: VesselSnapshot, diameters: number): Vec3[] {
  const out: Vec3[] = [];
  for (const p of v.parts) {
    const def = defs.parts[p.def]!;
    p.modules.forEach((m, i) => {
      const md = def.modules[i];
      if (m.type !== 'engine' || md?.type !== 'engine' || !(m.thrust > 0)) return;
      for (const n of md.nozzles) {
        const exit = v3.add(v.rRoot, quat.rotate(v.q, v3.add(p.localPos, quat.rotate(p.localRot, v3.fromTuple(n.pos)))));
        const dir = quat.rotate(v.q, quat.rotate(p.localRot, v3.fromTuple(n.dir)));
        out.push(exit, v3.addScaled(exit, v3.normalize(dir), diameters * n.exitDiameter));
      }
    });
  }
  return out;
}

function fly(area: ChaseFreeArea | null, at: (t: number) => SimSnapshot, seconds: number, input: (t: number) => CameraInput = () => IDLE): { s: SimSnapshot; c: CameraState }[] {
  const rig = createChaseRig({ defs, freeArea: () => area });
  rig.activate(null, at(0));
  const out: { s: SimSnapshot; c: CameraState }[] = [];
  const n = Math.round(seconds / DT);
  for (let i = 0; i < n; i++) {
    const s = at(i * DT);
    out.push({ s, c: rig.update(s, input(i * DT), DT) });
  }
  return out;
}

/** No jump: each frame's step of the eye relative to the craft within 2.2 times its neighbours' plus a centimetre. */
function expectSmooth(seq: { s: SimSnapshot; c: CameraState }[]): void {
  const rel = (i: number): Vec3 => v3.sub(seq[i]!.c.positionRoot, vesselComRoot(activeOf(seq[i]!.s)));
  const steps: number[] = [];
  for (let i = 1; i < seq.length; i++) steps.push(v3.dist(rel(i - 1), rel(i)));
  for (let i = 1; i < steps.length - 1; i++) expect(steps[i]!, `frame ${i}`).toBeLessThanOrEqual(2.2 * Math.max(steps[i - 1]!, steps[i + 1]!) + 0.01);
}

describe('THE FIT: exact under perspective', () => {
  it('every point inside the rectangle with its margin, and the fit tight (a point on an edge)', () => {
    let seed = 7;
    const rnd = (): number => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    for (let trial = 0; trial < 200; trial++) {
      const pts: Vec3[] = [];
      for (let i = 0; i < 12; i++) pts.push({ x: (rnd() - 0.5) * 80, y: (rnd() - 0.5) * 30, z: (rnd() - 0.5) * 40 });
      const spheres = [0, 1].map(() => ({ centre: { x: (rnd() - 0.5) * 60, y: (rnd() - 0.5) * 60, z: (rnd() - 0.5) * 40 }, radius: 2 + 15 * rnd() }));
      const q: Quat = quat.normalize({ x: rnd() - 0.5, y: rnd() - 0.5, z: rnd() - 0.5, w: rnd() - 0.5 });
      const area = Object.values(AREAS)[trial % 3]!;
      const rect = chaseFreeRect(area);
      const aspect = area.width / area.height;
      const fovY = (40 + 30 * rnd()) * (Math.PI / 180);
      const f = chaseFit(pts, spheres, q, fovY, aspect, rect, 20);
      // The spheres' surfaces, sampled (their silhouettes lie on them).
      const surface: Vec3[] = [];
      for (const s of spheres) {
        for (let i = 0; i < 400; i++) {
          const u = 2 * rnd() - 1;
          const a = 2 * Math.PI * rnd();
          const r = Math.sqrt(1 - u * u);
          surface.push(v3.addScaled(s.centre, { x: r * Math.cos(a), y: r * Math.sin(a), z: u }, s.radius));
        }
      }
      const right = quat.rotate(q, v3.unitX());
      const up = quat.rotate(q, v3.unitY());
      const target = v3.add(v3.scale(right, f.tx), v3.scale(up, f.ty));
      const eye = v3.addScaled(target, quat.rotate(q, v3.unitZ()), f.d);
      const cam: CameraState = { mode: 'chase', kind: 'external', positionRoot: eye, qViewToRoot: q, fovY, insideVesselId: null, focusVesselId: null, focusBodyId: null, exposureCompensation: 0, minEv100: null, fillLight: 0, lensShift: [rect.cx, rect.cy] };
      const keep = 1 - CHASE_FREE_MARGIN;
      const nd = ndcOf(area);
      const inner: ChaseFreeArea = {
        ...area,
        x0: ((nd.left + (1 - keep) * (nd.right - nd.left) / 2 + 1) / 2) * area.width,
        x1: ((nd.right - (1 - keep) * (nd.right - nd.left) / 2 + 1) / 2) * area.width,
        y0: ((1 - (nd.top - (1 - keep) * (nd.top - nd.bottom) / 2)) / 2) * area.height,
        y1: ((1 - (nd.bottom + (1 - keep) * (nd.top - nd.bottom) / 2)) / 2) * area.height,
      };
      const m = inside(cam, [...pts, ...surface], inner);
      expect(m.margin, `trial ${trial}`).toBeGreaterThan(-1e-9);
      // Tight: unless the nearest item bounds the distance, something stands on (or, for a sampled sphere, within a
      // hair of) an edge of the margin's rectangle.
      const fwd = quat.rotate(q, { x: 0, y: 0, z: -1 });
      const nearest = Math.max(...pts.map((p) => -v3.dot(p, fwd)), ...spheres.map((s) => -v3.dot(s.centre, fwd) + s.radius));
      if (f.d > nearest + 5 + 1e-6) expect(m.margin, `trial ${trial}`).toBeLessThan(0.01);
    }
  });
});

describe('THE FLIGHT\'S LAW: the craft and what it is doing inside the free area', () => {
  for (const [name, area] of Object.entries(AREAS)) {
    it(`${name}: on the pad the whole stack and the mount under it inside the free area, filling it`, () => {
      const seq = fly(area, () => burning(pad, 0, 'prelaunch'), 3);
      const { s, c } = seq[seq.length - 1]!;
      const m = inside(c, [...boxCorners(activeOf(s)), groundUnder(s, ON_MOUNT_RADAR)], area);
      expect(m.margin).toBeGreaterThan(0);
      expect(Math.max(m.spanX, m.spanY), 'the stack on its mount fills the free area along one side (with the margin)').toBeGreaterThan(0.8);
      expect(c.lensShift, 'the view axis at the free area\'s centre').toBeDefined();
    });

    it(`${name}: at lift-off the flame's first lengths inside the free area as well (eased out to them)`, () => {
      const seq = fly(area, (t) => burning(pad, t < 0.5 ? 0 : 1), 6);
      const { s, c } = seq[seq.length - 1]!;
      const v = activeOf(s);
      // (The flame spreads on the ground under the mount: a point below the ground is taken onto it.)
      const ground = groundUnder(s, ON_MOUNT_RADAR);
      const up = v3.normalize(v3.sub(v.rRoot, s.bodies.find((b) => b.id === v.bodyId)!.rRoot));
      const flame = flamePoints(v, 0.95 * CHASE_PLUME_DIAMETERS).map((p) => {
        const below = v3.dot(v3.sub(ground, p), up);
        return below > 0 ? v3.addScaled(p, up, below) : p;
      });
      expect(flame.length).toBeGreaterThan(0);
      expect(inside(c, [...boxCorners(v), ...flame], area).margin).toBeGreaterThan(0);
      expectSmooth(seq);
    });

    it(`${name}: within a few craft heights of the ground the ground under it inside the free area`, () => {
      const radar = 10;
      const seq = fly(area, () => burning(pad, 0.15, 'flying', radar), 4);
      const { s, c } = seq[seq.length - 1]!;
      expect(inside(c, [...boxCorners(activeOf(s)), groundUnder(s, radar)], area).margin).toBeGreaterThan(0);
    });
  }

  it('near the ground the lowest point framed is the ground itself - not a plume\'s length under it (the browser\'s first descent framed both)', () => {
    const radar = 10;
    const s = burning(pad, 1, 'flying', radar);
    const v = activeOf(s);
    const up = v3.normalize(v3.sub(v.rRoot, s.bodies.find((b) => b.id === v.bodyId)!.rRoot));
    const ext = chaseExtent(defs, v, { radarAltitude: radar, up });
    const com = vesselComRoot(v);
    const lowestFramed = Math.min(...ext.points.map((p) => v3.dot(p, up)));
    expect(lowestFramed).toBeCloseTo(v3.dot(v3.sub(groundUnder(s, radar), com), up), 6);
  });

  it('the player\'s zoom stays a factor on the law\'s distance; her turn the angles', () => {
    const area = AREAS['2560x1440']!;
    const rig = createChaseRig({ defs, freeArea: () => area });
    const s = burning(pad, 0, 'prelaunch');
    rig.activate(null, s);
    for (let i = 0; i < 60; i++) rig.update(s, IDLE, DT);
    for (let i = 0; i < 15; i++) rig.update(s, { ...IDLE, zoom: 1.03 }, DT);
    const zoom = rig.offsets.zoom;
    expect(zoom).toBeGreaterThan(1.3);
    // An ignition grows what is framed: the distance follows, her factor stays.
    const lit = burning(pad, 1);
    for (let i = 0; i < 240; i++) rig.update(lit, IDLE, DT);
    expect(rig.offsets.zoom).toBeCloseTo(zoom, 9);
    rig.resetView();
    for (let i = 0; i < 240; i++) rig.update(lit, IDLE, DT);
    expect(rig.offsets.zoom).toBe(1);
  });

  it('a rig without a free area frames as before the law (no lens shift for the craft alone)', () => {
    const seq = fly(null, () => burning(pad, 1), 1);
    const plain = createChaseRig({ defs });
    plain.activate(null, burning(pad, 1));
    let c: CameraState | null = null;
    for (let i = 0; i < 60; i++) c = plain.update(burning(pad, 1), IDLE, DT);
    expect(c!.lensShift).toBeUndefined();
    // (With a free area function that states none - a hidden HUD - the law frames in the whole picture: no shift.)
    expect(seq[seq.length - 1]!.c.lensShift).toBeUndefined();
  });
});

describe('THE ENTRY: the default view outside the wake', () => {
  /** The capsule in an entry's sheath of intensity `p`, flying against `air` (ROOT). */
  const sheath = (p: number, air: Vec3): SimSnapshot => withActive(entry, (v) => ({ ...v, situation: 'flying', aero: { ...v.aero, plasmaIntensity: p, airVelocity: air } }));
  const airOf = (s: SimSnapshot): Vec3 => {
    const v = activeOf(s);
    const up = v3.normalize(v3.sub(v.rRoot, s.bodies.find((b) => b.id === v.bodyId)!.rRoot));
    const h = v3.normalize(v3.cross(up, v3.cross(v3.unitZ(), up)));
    return v3.add(v3.scale(h, 7500), v3.scale(up, -300));
  };

  it('in the sheath the eye stands CHASE_ENTRY_ANGLE off the air-relative velocity, ahead and to the side, never in the wake; the trail and the craft inside the free area', () => {
    const area = AREAS['2560x1440']!;
    const air = airOf(entry);
    const seq = fly(area, () => sheath(0.8, air), 10);
    const { s, c } = seq[seq.length - 1]!;
    const v = activeOf(s);
    // The view's axis (from the look point to the eye) stands CHASE_ENTRY_ANGLE off the velocity; the eye is ahead.
    const axis = v3.neg(quat.rotate(c.qViewToRoot, { x: 0, y: 0, z: -1 }));
    const off = Math.acos(v3.dot(axis, v3.normalize(air)));
    expect(Math.abs(off - CHASE_ENTRY_ANGLE) * (180 / Math.PI)).toBeLessThan(1);
    expect(v3.dot(v3.sub(c.positionRoot, vesselComRoot(v)), air), 'ahead of the craft: not in its wake').toBeGreaterThan(0);
    expect(inside(c, boxCorners(v), area).margin).toBeGreaterThan(0);
    const trail = v3.addScaled(vesselComRoot(v), v3.normalize(air), -2 * 3);
    expect(inside(c, [trail], area).margin, 'the trail\'s first lengths in frame').toBeGreaterThan(0);
  });

  it('eased there and back without a cut; the player takes hold of the view on screen', () => {
    const area = AREAS['2560x1440']!;
    const air = airOf(entry);
    const p = (t: number): number => (t < 2 ? 0 : t < 6 ? (t - 2) / 4 : t < 14 ? 1 : t < 18 ? 1 - (t - 14) / 4 : 0);
    const seq = fly(area, (t) => sheath(0.8 * p(t), air), 24);
    expectSmooth(seq);
    // At the end the view is the orbit's default again: the same as a rig that never saw the entry.
    const calm = fly(area, () => sheath(0, air), 1);
    const a = v3.normalize(v3.sub(seq[seq.length - 1]!.c.positionRoot, vesselComRoot(activeOf(seq[seq.length - 1]!.s))));
    const b = v3.normalize(v3.sub(calm[calm.length - 1]!.c.positionRoot, vesselComRoot(activeOf(calm[calm.length - 1]!.s))));
    expect(v3.dot(a, b)).toBeGreaterThan(0.9995);
    // Her turn in the middle of the entry starts from the view on screen: the first frame of it moves the eye by no
    // more than the turn itself would (the entry's view is not dropped for the orbit's).
    const yaw = 0.002;
    const turned = fly(area, () => sheath(0.8, air), 8, (t) => (t > 6 ? { ...IDLE, yaw } : IDLE));
    const first = turned.findIndex((_, i) => i * DT > 6);
    const rel = (i: number): Vec3 => v3.sub(turned[i]!.c.positionRoot, vesselComRoot(activeOf(turned[i]!.s)));
    const d = v3.len(rel(first - 1));
    expect(v3.dist(rel(first - 1), rel(first))).toBeLessThan(2 * d * yaw + 0.01);
  });
});
