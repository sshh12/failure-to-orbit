/**
 * Giants lab (planet-render): a camera at a chosen distance, phase angle and tilt about any body, the
 * universe's time frozen and settable. The frame's origin is put at the body (as a vessel in its sphere of
 * influence has it), so the body and its system are the frame's bodies. Features: the solid bodies as the lab
 * planet's spheres, the sky (stars, sun, far images), the atmosphere (the giants' shells) and the giants (decks,
 * rings).
 *
 *   ?giant=<body id>          the body (default jupiter)
 *   &radii=<n>                camera distance from the centre in equatorial radii (default 20)
 *   &alt=<m>                  ... or the camera's height over the deck (m): then it looks at the limb
 *   &phase=<deg>              phase angle (angle between the Sun and the camera seen from the body; default 0)
 *   &tilt=<deg>               the camera turned about the Sun's direction towards the body's north (default 0)
 *   &ut=<s>                   the universe's time (seconds since J2000; default the fake's)
 *   &giants=0 &atmosphere=0 &sky=0    switch a feature off (A/B)
 *   &ringFilter=0             the rings sampled as round 1 sampled them (full resolution, hard edges; A/B)
 *   &detail=0                 the deck without its detail below the map (round 2's deck; A/B)
 * plus every parameter of createLabApp (paused=1 freezes the time, deterministic, ev, fov, scale, governor, perf).
 * Specs drive the rest through window.__giants.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { RenderFeature } from '@/core/contracts/render';
import { boxMesh, coreOf, type MeshBatch, type ModelHandle } from '@/render/core';
import { materialDef } from '@/render/vehicle';
import type { SimSnapshot } from '@/core/contracts/sim';
import { createFakeSession, type FakeSession } from '@/core/fakes/fakeSession';
import { DEG, quat, v3, type Vec3 } from '@/core/math';
import { createAtmosphereFeature, type AtmosphereFeature } from '@/render/atmosphere';
import { createGiantsFeature, limbOutline, spheroidOf, type GiantsFeature } from '@/render/giants';
import { cameraBasis } from '@/render/core';
import { createLabApp, createLabPlanetFeature, lookRotation, type LabApp } from '@/render/core/lab';
import { createSkyFeature, type SkyFeature } from '@/render/sky';
import { createLabHeavy, type LabHeavy } from '../atmosphere/probes';

export interface GiantView {
  /** Distance from the centre in equatorial radii, or `altitude` (m over the deck's equator) for a view of the limb. */
  radii?: number;
  altitude?: number;
  phaseDeg: number;
  tiltDeg?: number;
  /**
   * Instead of phase and tilt: the camera at this elevation above the body's equatorial plane (deg; the ring
   * plane of a ringed body) and this azimuth from the Sun's meridian (deg, eastward).
   */
  ring?: { elevationDeg: number; azimuthDeg: number };
  /** Instead of phase and tilt: the camera over this body-fixed point (planetocentric latitude, longitude east; deg), the map's own coordinates. */
  nadirDeg?: [number, number];
  fovDeg?: number;
  /** Where the camera looks: the body's centre (default), its limb (with `altitude`), or a point given by its offset from the centre in radii along the camera's right / up. */
  look?: 'centre' | 'limb';
  /** Turn the view from the centre (deg, right / up). */
  aimDeg?: [number, number];
}

export interface GiantsLab {
  app: LabApp;
  giants: GiantsFeature;
  atmosphere: AtmosphereFeature;
  sky: SkyFeature | null;
  heavy: LabHeavy;
  bodyId: string;
  view(v: GiantView): void;
  /** The limb of the deck in render pixels (x right, y down) under the unjittered projection of the last frame. */
  outline(n: number): { x: number; y: number }[];
  /** Luminance (cd/m^2) of render pixels: the HDR target before TAA, divided by the exposure. */
  readLuminance(rect: { x: number; y: number; width: number; height: number }, target?: 'hdr' | 'resolved'): Promise<{ width: number; height: number; data: Float32Array }>;
  /**
   * The deck as the camera sees it now (round 2, decisions D1 and D2): every render pixel whose view ray meets the
   * ellipsoid, its I/F per channel (pi L / E, E the sun's illuminance at the body per channel) and mu (the cosine of
   * the angle between the ellipsoid's normal and the way to the eye; at full phase mu = mu0). The centre: mu > 0.97;
   * the geometric albedo: the mean I/F over the deck's projected disc (the shell beyond the limb not counted); the
   * profile: the mean I/F in `bins` bins of mu.
   */
  measureDisc(bins: number): Promise<DiscMeasure>;
  /**
   * A test hull for the rings' shadow: a 6 m box of concrete placed where the sunlight reaches it
   * through the ring plane at `ringRadiusKm` from the centre (a quarter turn from the Sun's meridian, 20,000 km from the plane on its
   * unlit side), the camera `viewM` metres from it towards the planet's side; null takes it away. Returns the
   * Sun's elevation over the ring plane (deg).
   */
  placeCraft(ringRadiusKm: number | null, viewM?: number): number;
  /** The Sun's body-fixed planetocentric longitude (deg, east) now: the noon meridian. */
  subSolarLonDeg(): number;
}

export interface DiscMeasure {
  centreIF: [number, number, number];
  geometricAlbedo: [number, number, number];
  profile: { mu: number; iF: [number, number, number]; n: number }[];
  pixels: number;
}

declare global {
  interface Window {
    __giants?: GiantsLab;
  }
}

const query = new URLSearchParams(location.search);
const num = (key: string, fallback: number): number => {
  const v = Number(query.get(key));
  return query.has(key) && Number.isFinite(v) ? v : fallback;
};

async function boot(): Promise<void> {
  const canvas = document.getElementById('viewport') as HTMLCanvasElement;
  const info = document.getElementById('info') as HTMLDivElement;
  const bodyId = query.get('giant') ?? 'jupiter';
  let giants!: GiantsFeature;
  let atmosphere!: AtmosphereFeature;
  let sky: SkyFeature | null = null;
  let heavy!: LabHeavy;
  let session!: FakeSession;
  // The test hull of the rings' shadow (placeCraft): its offset from the body's centre (ROOT axes, m), or none.
  let craftOffset: Vec3 | null = null;
  let craftBatch: MeshBatch;
  let craftModel: ModelHandle;
  const craftFeature: RenderFeature = {
    id: 'lab-craft',
    init(ctx) {
      const core = coreOf(ctx);
      craftBatch = core.meshes.createBatch('lab-craft');
      craftModel = core.meshes.createModel({ name: 'lab-craft', lods: [boxMesh(6, 6, 6)], materials: [{ ...materialDef('concrete-wall'), name: 'lab-craft', baseColor: [0.7, 0.7, 0.68] }] });
    },
    prepare(frame) {
      craftBatch.begin(frame);
      if (craftOffset) {
        const pose = frame.bodyPose(bodyId);
        const q = quat.fromAxisAngle(v3.normalize({ x: 1, y: 2, z: 3 }), 0.6);
        craftBatch.add(craftModel, { originRelCam: v3.add(pose.centerRelCam, craftOffset), q, prevOriginRelCam: v3.add(pose.prevCenterRelCam, craftOffset), prevQ: q, bodyFixed: false });
      }
      craftBatch.finish();
    },
    drawGBuffer: (_f, pass) => craftBatch.drawGBuffer(pass),
    drawShadow: (_f, pass, cascade) => craftBatch.drawShadow(pass, cascade),
  };

  const app = await createLabApp({
    canvas,
    name: 'giants',
    autoReady: false,
    sim: (defs: DefLibrary) => {
      if (!defs.bodies[bodyId]) throw new Error(`giants lab: no body "${bodyId}"`);
      session = createFakeSession(defs, { scene: 'lowOrbit', ...(query.has('ut') ? { ut: num('ut', 0) } : {}) });
      // The frame's origin at the body: it and its system are the frame's bodies (render core, frame/bodies.ts).
      session.setRenderRoot(bodyId);
      return session;
    },
    features: (defs) => {
      const list: RenderFeature[] = [];
      // Every body with a surface as a lab sphere (a backdrop); the bodies without one are the giants feature's.
      const solid = Object.values(defs.bodies).filter((b) => b.surface !== 'none' && !b.emission).map((b) => b.id);
      list.push(createLabPlanetFeature({ bodies: solid }));
      if (query.get('sky') !== '0') {
        // (stars=0: no stars and no Milky Way, for measures of a body's light against a black sky.)
        sky = query.get('stars') === '0' ? createSkyFeature({ stars: false, milkyWay: false }) : createSkyFeature();
        list.push(sky);
      }
      atmosphere = createAtmosphereFeature();
      if (query.get('atmosphere') !== '0') list.push(atmosphere);
      // The maps at /defs/render/<id>/ like the definitions (the frozen server reads them
      // through, the build ships them).
      giants = createGiantsFeature({ ringFilter: query.get('ringFilter') !== '0', deckDetail: query.get('detail') !== '0', deckRelief: query.get('relief') !== '0' });
      if (query.get('giants') !== '0') list.push(giants);
      // Ballast for perf specs (a GPU at the clock of a real frame).
      heavy = createLabHeavy(num('heavy', 0));
      list.push(heavy.feature);
      list.push(craftFeature);
      return list;
    },
    camera: { type: 'free', positionRoot: { x: 1e9, y: 0, z: 0 }, qViewToRoot: quat.identity() },
  });

  const place = (v: GiantView) => (snapshot: SimSnapshot): void => {
    const b = snapshot.bodies.find((x) => x.id === bodyId)!;
    const def = app.defs.bodies[bodyId]!;
    const a = def.shape?.equatorialRadius ?? def.radius;
    const axis = quat.rotate(b.qFixedToRoot, { x: 0, y: 0, z: 1 });
    const sun = b.sunDir;
    // A direction across the Sun's, as near to the equatorial plane as it gets; the phase turns the camera from the
    // Sun towards it, the tilt turns it about the Sun's direction towards the north.
    let across = v3.cross(axis, sun);
    if (v3.len(across) < 1e-6) across = v3.cross({ x: 1, y: 0, z: 0 }, sun);
    across = v3.normalize(across);
    const north = v3.cross(sun, across);
    const tilt = (v.tiltDeg ?? 0) * DEG;
    const side = v3.add(v3.scale(across, Math.cos(tilt)), v3.scale(north, Math.sin(tilt)));
    const ph = v.phaseDeg * DEG;
    let out = v3.normalize(v3.add(v3.scale(sun, Math.cos(ph)), v3.scale(side, Math.sin(ph))));
    if (v.ring) {
      const meridian = v3.normalize(v3.sub(sun, v3.scale(axis, v3.dot(sun, axis))));
      const east = v3.cross(axis, meridian);
      const el = v.ring.elevationDeg * DEG;
      const az = v.ring.azimuthDeg * DEG;
      out = v3.normalize(v3.add(v3.scale(v3.add(v3.scale(meridian, Math.cos(az)), v3.scale(east, Math.sin(az))), Math.cos(el)), v3.scale(axis, Math.sin(el))));
    }
    if (v.nadirDeg) {
      const la = v.nadirDeg[0] * DEG;
      const lo = v.nadirDeg[1] * DEG;
      out = quat.rotate(b.qFixedToRoot, { x: Math.cos(la) * Math.cos(lo), y: Math.cos(la) * Math.sin(lo), z: Math.sin(la) });
    }
    const dist = v.altitude !== undefined ? a + v.altitude : (v.radii ?? 20) * a;
    const eye = v3.addScaled(b.rRoot, out, dist);
    let forward = v3.neg(out);
    if (v.look === 'limb') {
      // Towards the deck's horizon, across the line to the Sun.
      const dip = Math.asin(Math.min(a / dist, 1));
      const level = v3.normalize(v3.sub(side, v3.scale(out, v3.dot(side, out))));
      forward = v3.normalize(v3.add(v3.scale(v3.neg(out), Math.cos(dip)), v3.scale(level, Math.sin(dip))));
    }
    // (Over the limb the local vertical is up: the horizon lies across the picture.)
    const upHint = v.look === 'limb' ? out : Math.abs(v3.dot(forward, axis)) > 0.98 ? side : axis;
    let q = lookRotation(forward, upHint);
    if (v.aimDeg) {
      const right = quat.rotate(q, { x: 1, y: 0, z: 0 });
      const up = quat.rotate(q, { x: 0, y: 1, z: 0 });
      const turned = quat.rotate(quat.mul(quat.fromAxisAngle(up, -v.aimDeg[0] * DEG), quat.fromAxisAngle(right, v.aimDeg[1] * DEG)), forward);
      q = lookRotation(turned, upHint);
    }
    app.camera.spec = { type: 'free', positionRoot: eye, qViewToRoot: q };
  };

  const lab: GiantsLab = {
    app,
    giants,
    atmosphere,
    sky,
    heavy,
    bodyId,
    view(v) {
      if (v.fovDeg) app.camera.settings.fovY = v.fovDeg * DEG;
      const at = place(v);
      at(app.snapshot());
      app.onFrame(at);
    },
    outline(n) {
      const f = app.renderer.frameContext!;
      const pose = f.bodyPose(bodyId);
      const pts = limbOutline(pose, spheroidOf(app.defs.bodies[bodyId]!), n);
      // Project with the frame's unjittered matrices (column-major; the view is a rotation of camera-relative points).
      const mul = (m: ArrayLike<number>, p: [number, number, number, number]): [number, number, number, number] => [0, 1, 2, 3].map((r) => m[r]! * p[0] + m[4 + r]! * p[1] + m[8 + r]! * p[2] + m[12 + r]! * p[3]) as [number, number, number, number];
      return pts.map((p: Vec3) => {
        const c = mul(f.projUnjittered, mul(f.view, [p.x, p.y, p.z, 1]));
        return { x: ((c[0] / c[3]) * 0.5 + 0.5) * f.renderSize[0], y: (0.5 - (c[1] / c[3]) * 0.5) * f.renderSize[1] };
      });
    },
    async readLuminance(rect, target = 'hdr') {
      const px = await app.renderer.readHdrPixels(target, rect);
      const e = app.renderer.exposureInfo().exposure;
      const data = new Float32Array(px.data.length);
      for (let i = 0; i < data.length; i++) data[i] = (i & 3) === 3 ? px.data[i]! : px.data[i]! / e;
      return { width: px.width, height: px.height, data };
    },
    subSolarLonDeg() {
      const b = app.snapshot().bodies.find((x) => x.id === bodyId)!;
      const s = quat.rotate(quat.conj(b.qFixedToRoot), b.sunDir);
      return (Math.atan2(s.y, s.x) * 180) / Math.PI;
    },
    placeCraft(ringRadiusKm, viewM = 30) {
      const snap = app.snapshot();
      const b = snap.bodies.find((x) => x.id === bodyId)!;
      const axis = quat.rotate(b.qFixedToRoot, { x: 0, y: 0, z: 1 });
      const s = v3.dot(b.sunDir, axis);
      const elevation = (Math.asin(s) * 180) / Math.PI;
      if (ringRadiusKm === null) {
        craftOffset = null;
        return elevation;
      }
      // Where the sunlight crosses the plane: at the given radius a quarter turn from the Sun's meridian (so that
      // the hull, 20,000 km down the ray on the plane's other side, is clear of the planet and of its shadow).
      const meridian = v3.normalize(v3.sub(b.sunDir, v3.scale(axis, s)));
      const crossing = v3.scale(v3.normalize(v3.cross(axis, meridian)), ringRadiusKm * 1000);
      craftOffset = v3.addScaled(crossing, b.sunDir, -2.0e7 / Math.abs(s));
      const offset = v3.scale(v3.normalize(v3.cross(axis, b.sunDir)), viewM);
      const eye = v3.add(v3.add(b.rRoot, craftOffset), offset);
      app.camera.spec = { type: 'free', positionRoot: eye, qViewToRoot: lookRotation(v3.neg(v3.normalize(offset)), axis) };
      app.onFrame(null);
      return elevation;
    },
    async measureDisc(bins) {
      const f = app.renderer.frameContext!;
      const [w, h] = f.renderSize;
      const pose = f.bodyPose(bodyId);
      const s = spheroidOf(app.defs.bodies[bodyId]!);
      const z = quat.rotate(pose.qFixedToRoot, { x: 0, y: 0, z: 1 });
      const toS = (v: Vec3): Vec3 => {
        const along = v3.dot(v, z);
        return v3.add(v3.scale(v3.sub(v, v3.scale(z, along)), s.R / s.a), v3.scale(z, (along * s.R) / s.c));
      };
      const basis = cameraBasis(f.camera);
      const tanY = Math.tan(f.camera.fovY / 2);
      const tanX = (tanY * w) / h;
      // The disc's box from its outline (plus a pixel).
      const pts = lab.outline(256);
      const x0 = Math.max(0, Math.floor(Math.min(...pts.map((p) => p.x))) - 1);
      const y0 = Math.max(0, Math.floor(Math.min(...pts.map((p) => p.y))) - 1);
      const x1 = Math.min(w, Math.ceil(Math.max(...pts.map((p) => p.x))) + 1);
      const y1 = Math.min(h, Math.ceil(Math.max(...pts.map((p) => p.y))) + 1);
      const lum = await lab.readLuminance({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
      const e = f.sun.color.map((c) => c * f.sun.illuminance);
      const oS = toS(v3.neg(pose.centerRelCam));
      const oo = v3.dot(oS, oS) - s.R * s.R;
      const sum = [0, 0, 0];
      const centre = [0, 0, 0];
      let nCentre = 0;
      let n = 0;
      const prof = Array.from({ length: bins }, () => ({ s: [0, 0, 0], n: 0 }));
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const nx = ((x + 0.5) / w) * 2 - 1;
          const ny = 1 - ((y + 0.5) / h) * 2;
          const d = v3.normalize(v3.add(basis.forward, v3.add(v3.scale(basis.right, nx * tanX), v3.scale(basis.up, ny * tanY))));
          const dS = toS(d);
          const a = v3.dot(dS, dS);
          const b = v3.dot(oS, dS);
          const disc = b * b - a * oo;
          if (disc <= 0) continue;
          const t = (-b - Math.sqrt(disc)) / a;
          if (t <= 0) continue;
          const q = v3.sub(v3.scale(d, t), pose.centerRelCam);
          const along = v3.dot(q, z);
          const nrm = v3.normalize(v3.add(v3.scale(v3.sub(q, v3.scale(z, along)), 1 / (s.a * s.a)), v3.scale(z, along / (s.c * s.c))));
          const mu = -v3.dot(nrm, d);
          const k = ((y - y0) * lum.width + (x - x0)) * 4;
          const iF = [0, 1, 2].map((c) => (Math.PI * lum.data[k + c]!) / e[c]!);
          n++;
          const bin = prof[Math.min(bins - 1, Math.max(0, Math.floor(mu * bins)))]!;
          bin.n++;
          for (let c = 0; c < 3; c++) {
            sum[c]! += iF[c]!;
            bin.s[c]! += iF[c]!;
          }
          if (mu > 0.97) {
            nCentre++;
            for (let c = 0; c < 3; c++) centre[c]! += iF[c]!;
          }
        }
      }
      const mean = (v: number[], k: number): [number, number, number] => [v[0]! / Math.max(k, 1), v[1]! / Math.max(k, 1), v[2]! / Math.max(k, 1)];
      return {
        centreIF: mean(centre, nCentre),
        geometricAlbedo: mean(sum, n),
        profile: prof.map((p, i) => ({ mu: (i + 0.5) / bins, iF: mean(p.s, p.n), n: p.n })),
        pixels: n,
      };
    },
  };
  window.__giants = lab;
  lab.view({ radii: query.has('alt') ? undefined : num('radii', 20), altitude: query.has('alt') ? num('alt', 3e6) : undefined, phaseDeg: num('phase', 0), tiltDeg: num('tilt', 0), look: query.has('alt') ? 'limb' : 'centre' });

  if (query.get('hud') !== '0') {
    setInterval(() => {
      const p = app.renderer.perfSnapshot();
      const e = app.renderer.exposureInfo();
      const st = giants.status().find((s) => s.bodyId === bodyId);
      info.textContent =
        `giants lab   ${bodyId}   EV100 ${e.ev100.toFixed(2)}   gpu ${p.gpu.p50.toFixed(2)} ms\n` +
        `deck: ${st ? `${st.state}${st.error ? ` (${st.error})` : ''}, gamma ${st.unprint?.gamma.map((v) => v.toFixed(2)).join(' / ') ?? '-'}${st.unprint?.short.some((s) => s) ? ' (the light short under the ceiling)' : ''}` : 'not a frame body'}`;
    }, 250);
  }
  await app.testApi.api.waitFrames(3);
  app.testApi.markReady(app.testApi.api.errors.length === 0);
}

boot().catch((err: unknown) => {
  console.error(err);
  window.__test?.errors.push(`giants lab boot: ${err instanceof Error ? err.message : String(err)}`);
});
