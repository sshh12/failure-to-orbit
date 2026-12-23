/**
 * Crowd lab: the game's own features over a busy pad, to look at and to measure many craft and many lamps.
 *
 * Query: &scenario=<id> (default bench-pad-dawn), &hour=<local solar hour at the pad> (default 23), &craft=<n>
 * (default 60: the library's vehicles in turn, parked body-fixed around the pad), &lamps=<n> (default 200, spots and
 * points in turn), &spacing=<m>, plus the lab kit's camera and renderer parameters.
 */
import { createMfdPainter, createNavballRenderer } from '@/ui';
import { createGameFeatures } from '@/app/features';
import { pressureAtCamera } from '@/camera';
import type { DefLibrary } from '@/core/contracts/defs';
import type { FrameContext, LocalLight, RenderFeature } from '@/core/contracts/render';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { fetchDefSource } from '@/core/defs/fetchSource';
import { loadDefs } from '@/core/defs/loader';
import { padLocationOf, padOf } from '@/core/defs/sites';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createMapView } from '@/map';
import { createLabApp } from '@/render/core/lab';
import { createSession, presentationVessel } from '@/session';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { solarViewAt } from '@/shell';
import { createFetchTileSource, createTerrainProvider } from '@/terrain';

const query = new URLSearchParams(location.search);
const number = (key: string, fallback: number): number => (query.has(key) ? Number(query.get(key)) : fallback);
const CRAFT = number('craft', 60);
const LAMPS = number('lamps', 200);
const SPACING = number('spacing', 48);
/** Nothing is parked nearer the pad's middle than this, m: its own stack and tower stand there. */
const CLEAR_RADIUS = 95;
const LAMP_HEIGHT = 14;

/** The first `n` points of a square grid outside the clear radius, nearest first: east and north of the pad, m. */
function places(n: number, spacing: number, clear: number): { e: number; n: number }[] {
  const all: { e: number; n: number }[] = [];
  const reach = Math.ceil(clear / spacing) + Math.ceil(Math.sqrt(n)) + 2;
  for (let i = -reach; i <= reach; i++) for (let j = -reach; j <= reach; j++) if (Math.hypot(i, j) * spacing > clear) all.push({ e: i * spacing, n: j * spacing });
  return all.sort((a, b) => Math.hypot(a.e, a.n) - Math.hypot(b.e, b.n) || a.e - b.e || a.n - b.n).slice(0, n);
}

/** A parked craft in the axes of its body: every frame states it anew from this, down to its modules, as a session does. */
interface Parked {
  of: VesselSnapshot;
  rFixed: Vec3;
  qFixed: Quat;
}

async function boot(): Promise<void> {
  const loaded = await loadDefs(fetchDefSource());
  const scenarioId = query.get('scenario') ?? 'bench-pad-dawn';
  const scenario = loaded.scenarios[scenarioId]!;
  const site = loaded.sites[scenario.site]!;
  const padDef = padOf(site, scenario.pad);
  const pad = padLocationOf(site, padDef.id);
  const terrain = await createTerrainProvider(loaded, createFetchTileSource('/tiles'));

  const open = (defs: DefLibrary) => createSession(defs, scenarioId, { terrain });
  let sim = open(loaded);
  await sim.ready;
  const bodyOf = (s: SimSnapshot) => s.bodies.find((b) => b.id === site.bodyId)!;
  const hour = solarViewAt(bodyOf(sim.snapshot()), pad.latDeg, pad.lonDeg).localSolarHours;
  const later = ((((number('hour', 23) - hour) % 24) + 24) % 24) * 3600;
  const startUt = Math.round((scenario.startUt + later) * TICKS_PER_SECOND) / TICKS_PER_SECOND;
  sim.dispose();
  sim = open({ ...loaded, scenarios: { ...loaded.scenarios, [scenarioId]: { ...scenario, startUt } } });
  await sim.ready;

  const first = bodyOf(sim.snapshot());
  const toFixed = (p: Vec3): Vec3 => quat.rotateInv(first.qFixedToRoot, v3.sub(p, first.rRoot));
  const parked: Parked[] = [];
  const vehicles = Object.keys(loaded.vehicles).sort();
  let up: Vec3 = v3.zero();
  let east: Vec3 = v3.zero();
  let north: Vec3 = v3.zero();
  let ground: Vec3 = v3.zero();
  places(CRAFT, SPACING, CLEAR_RADIUS).forEach((at, i) => {
    const base = presentationVessel(loaded, vehicles[i % vehicles.length]!, { body: first, site: scenario.site, pad: padDef.id });
    const r = toFixed(base.rRoot);
    const id = `parked-${i}`;
    up = v3.normalize(r);
    east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, up));
    north = v3.cross(up, east);
    const rFixed = v3.addScaled(v3.addScaled(v3.addScaled(r, east, at.e), north, at.n), up, -padDef.mountHeight);
    parked.push({
      of: { ...base, id, presentation: false, crafts: base.crafts.map((c) => ({ ...c, id })), parts: base.parts.map((p) => ({ ...p, craftId: id })) },
      rFixed,
      qFixed: quat.mul(quat.conj(first.qFixedToRoot), base.q),
    });
  });
  const radius = loaded.bodies[site.bodyId]!.radius + (typeof pad.padElevation === 'number' ? pad.padElevation : 0);
  const lat = (pad.latDeg * Math.PI) / 180;
  const lon = (pad.lonDeg * Math.PI) / 180;
  up = { x: Math.cos(lat) * Math.cos(lon), y: Math.cos(lat) * Math.sin(lon), z: Math.sin(lat) };
  east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, up));
  north = v3.cross(up, east);
  ground = v3.scale(up, radius);

  // The crowd stands in every snapshot the page draws.
  const own = sim.snapshot.bind(sim);
  let stated: { from: SimSnapshot; with: SimSnapshot } | null = null;
  sim.snapshot = () => {
    const s = own();
    if (stated?.from === s) return stated.with;
    const b = bodyOf(s);
    const crowd = parked.map((p) => {
      const r = quat.rotate(b.qFixedToRoot, p.rFixed);
      const v = v3.cross(b.spinRoot, r);
      const rRoot = v3.add(b.rRoot, r);
      const pressure = pressureAtCamera(loaded, s, s.vessels[0]!, rRoot);
      const parts = p.of.parts.map((part) => ({
        ...part,
        localPos: { ...part.localPos },
        localRot: { ...part.localRot },
        modules: part.modules.map((m) => (m.type === 'engine' ? { ...m, ambientPressure: pressure } : { ...m })),
      }));
      return { ...p.of, parts, r, v, rRoot, vRoot: v3.add(b.vRoot, v), q: quat.mul(b.qFixedToRoot, p.qFixed) };
    });
    stated = { from: s, with: { ...s, vessels: [...s.vessels, ...crowd] } };
    return stated.with;
  };

  const lampPlaces = places(LAMPS, SPACING * 0.62, 30).map((at, i) => ({ fixed: v3.addScaled(v3.addScaled(v3.addScaled(ground, east, at.e), north, at.n), up, LAMP_HEIGHT), spot: i % 2 === 0, warm: i % 3 }));
  const lamps: RenderFeature = {
    id: 'crowd.lamps',
    init: () => undefined,
    prepare(frame: FrameContext) {
      const b = bodyOf(frame.snapshot);
      const down = v3.neg(quat.rotate(b.qFixedToRoot, up));
      for (const l of lampPlaces) {
        const posRelCam = v3.sub(v3.add(b.rRoot, quat.rotate(b.qFixedToRoot, l.fixed)), frame.camera.positionRoot);
        const k = l.spot ? 400_000 : 70_000;
        const intensity: LocalLight['intensity'] = l.warm === 0 ? [k, k * 0.72, k * 0.4] : l.warm === 1 ? [k, k * 0.95, k * 0.9] : [k * 0.55, k * 0.75, k];
        frame.lights.push(l.spot ? { kind: 'spot', posRelCam, dirRelCam: down, cone: [0.6, 0.95], intensity, range: 55, radius: 0.15 } : { kind: 'point', posRelCam, intensity, range: 34, radius: 0.15 });
      }
    },
  };

  const app = await createLabApp({ canvas: document.getElementById('viewport') as HTMLCanvasElement, name: 'crowd', defs: loaded, sim, features: [], autoReady: false });
  const ctx = app.renderer.context;
  const navball = createNavballRenderer(app.gpu);
  ctx.resources.publish('ui.navball', navball.view);
  const features = createGameFeatures({
    ctx,
    gpu: app.gpu,
    defs: loaded,
    terrain,
    tileSource: { kind: 'fetch', baseUrl: '/tiles' },
    readerReady: Promise.resolve(),
    navball,
    mfdPainter: createMfdPainter(),
    uiRoot: document.getElementById('ui-root')!,
    createMapView,
  });
  for (const f of [...features.list, lamps]) await app.renderer.addFeature(f);
  await app.renderer.warm();
  Object.assign(window, { __features: features });
  app.testApi.markReady(app.testApi.api.errors.length === 0);
}

void boot();
