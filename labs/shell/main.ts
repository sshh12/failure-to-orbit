/**
 * Shell and menu lab (shell-menu): the menu over the live scene, the deploy flow, the visible launch queue, the
 * transit to the pad and the flight menu, against the menu store fixture (no network) and Practice.
 *
 * Query: &queue=free|busy|full (pad load of the lobby), &live=0 (the lobby's stores at rest; by default they
 * TICK, as a live universe's do), &rules=default|staging|local (the lobby's rules document), &ack=<s> (the
 * spawn's acknowledgement is held that long: the transit's holding drift), &refuse=1 (the first spawn is refused
 * with an alternative), &link=<LinkState state>, &admission=queued, &scale=<ui scale>, &reduced=1, &identity=new
 * (the first Play), &away=0 (nothing was removed while the owner was away), &queuestep=<s> (seconds a step of the
 * launch queue takes), &graphics=fresh|display|browser and &calibration=scripted (Settings > Graphics: settingsHost.ts),
 * &resume=1 (a resume is ACCEPTED: the page's one craft stands in for the ship and the flight goes to it; without it
 * a resume is refused with the reason), &padhour=<local solar hour at the home pad>, &tune=<name>:<value>,... (what the camera asks
 * of the exposure and how it frames a pad by night: `Tuning`), &holdboot=1 (the hangar's data is held back),
 * &planet=1 (the LabPlanet instead of the render packages, for quick looks), &warm=0 (the next screens are not
 * rastered ahead while the title stands: shell-menu-12's A/B), &bare=<pad id> (that pad's structures taken away in
 * memory: the stand-in for a pad the picture cannot draw), plus the lab app's renderer
 * parameters (governor=off, deterministic=1, ...).
 *
 * The camera frames each screen's HERO into the area the shell says is free (`ShellIntent` 'frame'): the craft
 * whole on the turntable (its stages drawn apart on request, the real geometry), a site from above with its
 * pads in view, one pad from a few kilometres (the briefing), and from there the transit down to the chase pose.
 *
 * What this lab cannot do, and says so: it has ONE craft, standing on the first pad of the first site (the fake
 * session's), so a launch from another pad arrives at an empty pad; it has no ship to resume (a resume is
 * refused with that reason), no map and no spectate view.
 *
 * window.__shell: hooks() (state, focus, scrim count, spawn phase, the open card), the fixtures (`fixture`,
 * `practice`), `camera()`, `transit()` and `lastTransit()` (the per-frame camera steps for the motion bound),
 * `hero()` (what is framed and where), `view(hero)` (frame a hero over the whole picture: the card renders),
 * `endFlight(cause)` (the host ends the flight), `setMenuHidden(on)`.
 */
import { fetchDefSource } from '@/core/defs/fetchSource';
import { loadDefs } from '@/core/defs/loader';
import { padLocationOf, padOf, padsOf } from '@/core/defs/sites';
import type { LaunchSiteDef } from '@/core/contracts/defs';
import type { LinkState, UniverseRules } from '@/core/contracts/net';
import type { SpawnRequest } from '@/core/contracts/session';
import type { BodySnapshot } from '@/core/contracts/sim';
import type { VehicleCapabilities } from '@/core/contracts/vehicle';
import { presentableVehicles } from '@/core/access/presentable';
import { createIdentityFixture } from '@/core/fakes/identityFixture';
import { RECORDED_CALIBRATION, RECORDED_CALIBRATION_WALL_MS } from '@/core/fakes/recordedCalibration';
import type { CalibrationResult } from '@/bench';
import { deltaVToOrbit } from '@/sim/nav/reach';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { DIAMETER_TOLERANCE, LIMIT_TOLERANCE } from '@/sim/vessel/validate';
import { assembleVessel, splitForStage, vesselPartSnapshots } from '@/sim/vessel/public';
import { createFakeSession, FAKE_SESSION_DEFAULT_UT } from '@/core/fakes/fakeSession';
import { createMenuFixture, menuRemovedFixture, menuShipsFixture } from '@/core/fakes/menuStores';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { belowHoldExposure, fixedToRoot, holdPointFixed, holdProgress, lookAt, MENU_EXPOSURE, MENU_ORBIT, menuExposureHint, menuEye, menuFraming, padFrameFixed, rootToFixed, transitExposure, transitPace, transitPathLength, transitPose, transitSample, transitTurnIn, type ExposureAsk, type EyePose, type MenuExposure, type TransitPlan } from '@/camera';
import type { ControlScheme } from '@/core/contracts/control';
import { createInputSystem, keyCodesOf, keyHelpEntries, MENU_BINDINGS, TRANSIT_BINDINGS } from '@/input';
import { keyCap } from '@/input/labels';
import { joinScheme } from '@/input/schemes';
import common from '../../data/defs/schemes/common.json';
import rocket from '../../data/defs/schemes/rocket.json';
import { createLabApp, createLabPlanetFeature } from '@/render/core/lab';
import { createSoundSettings } from '@/app/sound';
import { pageStorage, readPrefs, writePrefs } from '@/shell/prefs';
import { createShell, loadShellFonts, menuLibraryOf, solarViewAt, type FlightEnd, type HeroSubject, type SettingsHost, type ShellIntent } from '@/shell';
import { createTerrainProvider, createFetchTileSource } from '@/terrain';
import { createMfdPainter, createNavballRenderer } from '@/ui';
import { formatApsis, formatDeltaV, formatDuration, formatMass, formatNumber } from '@/ui/format';
import { buildFeatures, importPackages, type FeaturePackage } from './features';
import { createLabGraphicsHost } from './settingsHost';

const query = new URLSearchParams(location.search);
const GLIDE_S = 1.8;
const DEG = Math.PI / 180;
/** The hold of the transit and the briefing's view of the pad: this high, this far out (below a fair-weather cloud base, the pad in view). */
const HOLD_ALTITUDE = 600;
const HOLD_RADIUS = 1900;
/** The recovery code of the lab's second account (the identity fixture's KESTREL-41): Settings > Callsign > "Use a recovery code" takes it. */
const LAB_RECOVERY_CODE = '7KQ2-M9XD-4TPW-CC8H-R3NV';
/** Bearing of the last approach, east and north (from the south-south-west). */
const APPROACH = { e: -0.36, n: -0.93 };

/** The briefing's and the hold's distance and height by night, m: closer, so the floodlit apron and stack fill the free area as the pad's ground does by day (chosen by looking: explore.spec.ts). */
const NIGHT_HOLD_ALTITUDE = 135;
const NIGHT_HOLD_RADIUS = 340;
/** Seconds the opening move takes to come round from the home pad's bearing to the menu's framing. */
const OPENING_S = 1.6;
/** The exposure counts as arrived at what a screen wants within this much, EV. */
const ARRIVED_EV = 0.15;
/** A site from above: its pads span this share of the free area's smaller side (the island or the coast the site stands on is in view). */
const SITE_SPAN = 0.2;

/**
 * What the menu's camera asks of the exposure (src/camera `MENU_EXPOSURE`) and how it frames a site and a night
 * pad, as numbers that can be changed on the page (`&tune=<name>:<value>,...` and `window.__shell.tune({...})`), so
 * that each can be chosen BY LOOKING (tests/browser/menu/explore.spec.ts). An EV of null leaves that screen to the
 * meter.
 */
interface Tuning {
  earthEv: number | null;
  siteNightEv: number | null;
  padNightEv: number | null;
  stagesNightBiasEv: number;
  rateEvPerS: number;
  nightHoldRadius: number;
  nightHoldAltitude: number;
  siteSpan: number;
  /** The menu orbit (src/camera `MENU_ORBIT`): its altitude (m), how far into the day it stands and where along the dawn line (deg), and where the limb and the dawn line go in the free area (shares). */
  orbitAltitude: number;
  orbitDayDeg: number;
  orbitAlongDeg: number;
  limbAt: number;
  limbAtQuiet: number;
  dawnAt: number;
}
const TUNE_DEFAULTS: Tuning = {
  earthEv: MENU_EXPOSURE.earthEv,
  siteNightEv: MENU_EXPOSURE.siteNightEv,
  padNightEv: MENU_EXPOSURE.padNightEv,
  stagesNightBiasEv: MENU_EXPOSURE.stagesNightBiasEv,
  rateEvPerS: MENU_EXPOSURE.rateEvPerS,
  nightHoldRadius: NIGHT_HOLD_RADIUS,
  nightHoldAltitude: NIGHT_HOLD_ALTITUDE,
  siteSpan: SITE_SPAN,
  orbitAltitude: MENU_ORBIT.altitude,
  orbitDayDeg: MENU_ORBIT.dayDeg,
  orbitAlongDeg: MENU_ORBIT.alongDeg,
  limbAt: MENU_ORBIT.limbAt,
  limbAtQuiet: MENU_ORBIT.limbAtQuiet,
  dawnAt: MENU_ORBIT.dawnAt,
};

interface Hero {
  subject: HeroSubject;
  siteId: string | null;
  padId: string | null;
  vehicleId: string | null;
  exploded: boolean;
  /** A reading panel stands over the free area: the planet is framed lower behind it. */
  quiet: boolean;
  free: { x0: number; y0: number; x1: number; y1: number };
}

async function boot(): Promise<void> {
  const canvas = document.getElementById('viewport') as HTMLCanvasElement;
  const uiRoot = document.getElementById('ui-root') as HTMLElement;
  // The title's status line reports these, in the player's words.
  const bootSteps = [
    { label: 'Loading craft and sites', done: 0, total: 1, finished: false },
    { label: 'Loading the type', done: 0, total: 1, finished: false },
    { label: 'Building the scene', done: 0, total: 0, finished: false },
    { label: 'Opening the view from orbit', done: 0, total: 1, finished: false },
  ];
  // &holdboot=1 (the cold-start test): the hangar's data is not resident until the test releases it
  // (`__shell.releaseHangar()`); the title must show the progress and keep Play closed until then.
  const hangarStep = query.get('holdboot') === '1' ? { label: 'Loading the hangar', done: 0, total: 1, finished: false } : null;
  if (hangarStep) bootSteps.push(hangarStep);
  const loaded = await loadDefs(fetchDefSource());
  // &bare=<pad id>: that pad's structures taken away in memory (a stand-in: since the pads' round every pad of the
  // library has its hardware, and the briefing's rule for a pad the picture cannot draw needs one that has none).
  const barePad = query.get('bare');
  const defs: typeof loaded = barePad
    ? { ...loaded, sites: Object.fromEntries(Object.entries(loaded.sites).map(([id, s]) => [id, { ...s, pads: s.pads.map((p) => (p.id === barePad ? { ...p, structures: [] } : p)) }])) }
    : loaded;
  bootSteps[0]!.done = 1;
  bootSteps[0]!.finished = true;
  const sites = Object.values(defs.sites).sort((a, b) => a.name.localeCompare(b.name));
  const site = sites[0]!;
  const homePad = padOf(site);
  const loc = padLocationOf(site);
  const padElevation = typeof loc.padElevation === 'number' ? loc.padElevation : 0;
  // &padhour=<h>: the local solar hour at the pad (a night pad for the exposure at the hand-over); the fake's own start otherwise.
  const padHour = query.get('padhour');
  let ut = FAKE_SESSION_DEFAULT_UT;
  if (padHour !== null) {
    const probe = createFakeSession(defs, { scene: 'pad', siteId: site.id, ground: { height: padElevation, originHeight: 0 } });
    const earth0 = probe.snapshot().bodies.find((b) => b.id === site.bodyId)!;
    const now = solarViewAt(earth0, loc.latDeg, loc.lonDeg).localSolarHours;
    ut += ((((Number(padHour) - now) % 24) + 24) % 24) * 3600;
  }
  // THE TURNTABLE SHOWS THE CHOSEN CRAFT, AS THE PRODUCT'S DOES (menu-round, item 4: until then this lab drew only the
  // first presentable vehicle and framed every other craft as the planet, while its list opens on the Azimuth
  // Pathfinder; the menu's specs that wait for a craft taken apart, or for the hero 'turntable', ran against a lab that
  // could not show the craft they had chosen). Every PRESENTABLE vehicle (every part has a visual) is assembled with
  // the frozen facade when the turntable first asks for it; a vehicle that cannot be shown is never built here. The
  // craft on the home pad - the fake session's one vessel, which the transit flies to - is the one the turntable
  // showed last; the session's figures stay those of the first one (the lab's flight is the first craft's).
  type Parts = ReturnType<typeof vesselPartSnapshots>;
  interface DisplayModel {
    id: string;
    name: string;
    /** The parts the pad's vessel is drawn with, moved apart in the stage view (`applyExplode`). */
    parts: Parts;
    /** Each part's height in the stack, put together (the vessel's frame: +Y up the stack). */
    baseY: number[];
    /** The piece each part leaves with, ranked from the bottom of the stack (0 stays). */
    pieceOf: Map<string, number>;
    pieces: number;
    /** The stack's height, m, put together. */
    height: number;
  }
  const presentable = presentableVehicles(defs);
  const presentableIds = new Set(presentable.map((v) => v.id));
  const displayVehicle = presentable[0] ?? null;
  const displayId = displayVehicle?.id ?? null;
  /** The parts of a vehicle and the height of its lowest and highest point (part bounds along +Y). */
  const partsOf = (id: string): { parts: Parts; low: number; high: number } => {
    const parts = vesselPartSnapshots(assembleVessel(defs, id));
    let low = 0;
    let high = 0;
    for (const p of parts) {
      const bounds = defs.parts[p.def]?.bounds;
      if (!bounds) continue;
      low = Math.min(low, p.localPos.y + bounds.yMin);
      high = Math.max(high, p.localPos.y + bounds.yMax);
    }
    return { parts, low, high };
  };
  // The stack stands on the pad's mount: the first craft's lowest point at the mount height above the pad (the fake
  // session places its vessel so). Every other craft is lifted or lowered to stand on the same mount.
  const first = displayId ? partsOf(displayId) : null;
  const stackLow = first?.low ?? 0;
  /**
   * A craft as the turntable draws it, with its exploded stage view (frontend-ux 3.3): `splitForStage` walked over
   * the whole stage list says which parts leave together; the pieces are then drawn apart along the stack's axis,
   * lowest first. The geometry is the real one: the parts of the vessel, moved.
   */
  const buildModel = (id: string): DisplayModel => {
    const own = id === displayId && first ? first : partsOf(id);
    const lift = stackLow - own.low;
    const parts = own.parts;
    if (lift !== 0) for (const p of parts) p.localPos = { ...p.localPos, y: p.localPos.y + lift };
    const pieceOf = new Map<string, number>();
    let v = assembleVessel(defs, id);
    // The craft's own vehicle as assembled (its stages and name), not a look-up in the table of vehicles.
    const vehicle = v.crafts[0]!.vehicle;
    let next = 0;
    const baseId = (pid: string): string => pid.split('#')[0]!;
    try {
      for (let i = 0; i < vehicle.stages.length; i++) {
        const r = splitForStage(defs, v, i);
        const leaving = r.spawned.flatMap((s) => vesselPartSnapshots(s).map((p) => baseId(p.instanceId))).filter((pid) => !pieceOf.has(pid));
        if (leaving.length > 0) {
          for (const pid of leaving) pieceOf.set(pid, next);
          next++;
        }
        v = r.vessel;
      }
    } catch (err) {
      // A stage that cannot be fired on the ground ends the walk: the pieces found so far are the view.
      console.info(`[shell lab] stage walk of ${id} ended early: ${err instanceof Error ? err.message : String(err)}`);
    }
    for (const p of parts) if (!pieceOf.has(p.instanceId)) pieceOf.set(p.instanceId, next);
    // Rank the pieces by where they sit in the stack (not by when they leave): the lowest stays, each one above is lifted more.
    const heights = new Map<number, { sum: number; n: number }>();
    for (const p of parts) {
      const k = pieceOf.get(p.instanceId)!;
      const h = heights.get(k) ?? { sum: 0, n: 0 };
      h.sum += p.localPos.y;
      h.n++;
      heights.set(k, h);
    }
    const order = [...heights.entries()].sort((a, b) => a[1].sum / a[1].n - b[1].sum / b[1].n).map(([k]) => k);
    for (const p of parts) pieceOf.set(p.instanceId, order.indexOf(pieceOf.get(p.instanceId)!));
    return { id, name: vehicle.name, parts, baseY: parts.map((p) => p.localPos.y), pieceOf, pieces: Math.max(1, order.length), height: Math.max(1, own.high - own.low) };
  };
  const models = new Map<string, DisplayModel>();
  const modelOf = (id: string): DisplayModel => {
    let m = models.get(id);
    if (!m) models.set(id, (m = buildModel(id)));
    return m;
  };
  /** The craft on the home pad: the one the turntable showed last (the first presentable one until then). */
  let shownModel: DisplayModel | null = displayId ? modelOf(displayId) : null;
  const explodedHeight = (k: number): number => (shownModel ? shownModel.height + (shownModel.pieces - 1) * shownModel.height * 0.1 * k : 1);
  let explode = 0;
  const applyExplode = (k: number): void => {
    const m = shownModel;
    if (!m) return;
    m.parts.forEach((p, i) => {
      p.localPos = { ...p.localPos, y: m.baseY[i]! + (m.pieceOf.get(p.instanceId) ?? 0) * m.height * 0.1 * k };
    });
  };

  /**
   * &herodelay=<s>: A CRAFT ARRIVES THAT MANY SECONDS AFTER THE TURNTABLE FIRST ASKS FOR IT (menu-round, item 3: the
   * cold page over a real line, where the craft, its pad and the ground come seconds after "Choose a craft"). Until
   * then the home pad stands empty and the host says so (`heroShown`: the turntable without the craft, its parts
   * arriving as pieces, linearly over the wait - the lab's stand-in for a pack's bytes). A craft that has arrived
   * once stays (as a pack in the page's cache does). 0, the default: every craft at once.
   */
  const heroDelayS = Math.max(0, Number(query.get('herodelay') ?? '0'));
  /** When each craft is (or was) in, performance.now() ms. */
  const arrivesAt = new Map<string, number>();
  const craftHeld = (): boolean => shownModel !== null && (arrivesAt.get(shownModel.id) ?? 0) > performance.now();

  // The craft's own name on every card that names it (the fake's default name is a builder's word, not a craft's).
  const display = displayId && displayVehicle && shownModel ? { vehicleId: displayId, parts: shownModel.parts, vesselName: displayVehicle.name } : {};
  // &scene=lowOrbit: the craft in a low orbit instead of on its pad (the Resume card's picture: a ship in orbit;
  // the menu's flow to a pad means nothing on such a page).
  const sim = createFakeSession(defs, { scene: query.get('scene') === 'lowOrbit' ? 'lowOrbit' : 'pad', siteId: site.id, ut, ground: { height: padElevation, originHeight: -stackLow, clearance: homePad.mountHeight }, ...display });
  // The pad's vessel is drawn as the craft the turntable showed last, and not at all while that craft has not arrived
  // (&herodelay). `baseSnapshot` is the session's own: where the pad's vessel stands, whatever is drawn there.
  const padVesselId = sim.snapshot().activeVesselId;
  const ownSnapshot = sim.snapshot.bind(sim);
  let baseSnapshot = ownSnapshot();
  sim.snapshot = () => {
    const s = (baseSnapshot = ownSnapshot());
    const m = shownModel;
    if (m === null || (m.id === displayId && !craftHeld())) return s;
    const held = craftHeld();
    return { ...s, vessels: s.vessels.flatMap((v) => (v.id !== padVesselId ? [v] : held ? [] : [{ ...v, vehicleId: m.id, name: m.name, parts: m.parts }])) };
  };
  const app = await createLabApp({ canvas, name: 'shell', defs, sim, features: [], autoReady: false });
  const errors = (m: string): void => app.testApi.reportError(m);
  const fonts = loadShellFonts('/assets/ui/fonts/', errors).all.then(() => {
    bootSteps[1]!.done = 1;
    bootSteps[1]!.finished = true;
  });
  // The cards' pictures: renders of this lab (public/assets/ui/cards/cards.json names them and where they came from).
  const cards: Record<string, string> = {};
  try {
    const res = await fetch('/assets/ui/cards/cards.json');
    if (res.ok) for (const c of ((await res.json()) as { cards: { id: string; file: string }[] }).cards) cards[c.id] = `/assets/ui/cards/${c.file}`;
  } catch {
    // No pictures on this page: the cards show none.
  }

  // The lobby: the menu fixture (no network), its stores live. Practice: the same fixture on the local rules, its own pads, never queuing.
  const rulesId = query.get('rules') ?? 'default';
  const fixture = createMenuFixture(defs, {
    rulesId,
    padLoad: (query.get('queue') as 'free' | 'busy' | 'full' | null) ?? 'busy',
    ships: menuShipsFixture(defs, Date.now()),
    // A returning owner is told what was removed while away (My Ships); &away=0: nothing was.
    removed: query.get('away') === '0' ? [] : menuRemovedFixture(defs, Date.now()),
    // &queuestep=<s>: the launch queue moves up one place every so many seconds (a test that steps it itself asks for a long one).
    queueStepSeconds: query.has('queuestep') ? Number(query.get('queuestep')) : undefined,
    ackDelaySeconds: Number(query.get('ack') ?? '0'),
    link: (query.get('link') as LinkState['state'] | null) ?? 'online',
    admission: query.get('admission') === 'queued' ? { status: 'queued', position: 214, etaSeconds: 190 } : undefined,
    live: query.get('live') !== '0',
  });
  // &refuse=1: the first launch is refused with another pad of the first pad's class as the alternative.
  const altPad = padsOf(site).find((p) => p.id !== homePad.id && p.class === homePad.class) ?? homePad;
  if (query.get('refuse') === '1') fixture.refuseNext('The pad was taken a moment before you.', { site: site.id, pad: altPad.id });
  const practice = createMenuFixture(defs, { rulesId: 'local', padLoad: 'free', link: 'local' });

  // ------------------------------------------------------------------------------------------------ camera
  const bodyOf = (s: LaunchSiteDef): BodySnapshot => app.snapshot().bodies.find((b) => b.id === s.bodyId)!;
  const earthOf = (): BodySnapshot => bodyOf(site);
  const radius = defs.bodies[site.bodyId]!.radius;
  // Less motion: the page's &reduced=1, else what the shell says (the player's stored choice or the system's preference).
  let reduced = query.get('reduced') === '1';
  let t0 = performance.now();
  const whole = (): Hero['free'] => ({ x0: 0, y0: 0, x1: window.innerWidth, y1: window.innerHeight });
  let hero: Hero = { subject: 'earth', siteId: null, padId: null, vehicleId: null, exploded: false, quiet: false, free: whole() };
  let lens: [number, number] = [0, 0];
  let lastPose: EyePose | null = null;
  let glide: { from: EyePose; fromLens: [number, number]; t: number } | null = null;
  /** The camera is on its way to a screen's hero, or has reached it and the exposure has not caught up yet (`menuExposureHint`). */
  let arriving = true;

  /** A pad's surface point and frame, body-fixed. A pad the site file has no height for takes the home pad's. */
  const padFrame = (s: LaunchSiteDef, padId?: string): ReturnType<typeof padFrameFixed> => {
    const l = padLocationOf(s, padId);
    return padFrameFixed(defs.bodies[s.bodyId]!.radius, l.latDeg, l.lonDeg, typeof l.padElevation === 'number' ? l.padElevation : padElevation);
  };
  const siteOf = (id: string | null): LaunchSiteDef => sites.find((s) => s.id === id) ?? site;
  const tuning: Tuning = { ...TUNE_DEFAULTS };
  const tune = (patch: Partial<Record<keyof Tuning, number | null>>): Tuning => {
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in TUNE_DEFAULTS)) continue;
      const nullable = k === 'earthEv' || k === 'siteNightEv' || k === 'padNightEv';
      if (v === null && nullable) (tuning as unknown as Record<string, number | null>)[k] = null;
      else if (typeof v === 'number' && Number.isFinite(v)) (tuning as unknown as Record<string, number | null>)[k] = v;
    }
    return { ...tuning };
  };
  for (const part of (query.get('tune') ?? '').split(',')) {
    const [k, v] = part.split(':');
    if (k && v !== undefined) tune({ [k]: v === 'meter' ? null : Number(v) });
  }
  /** The sun's elevation at a pad now, deg. */
  const sunElevation = (s: LaunchSiteDef, padId?: string): number => {
    const body = bodyOf(s);
    const up = quat.rotate(body.qFixedToRoot, padFrame(s, padId).u);
    return Math.asin(Math.min(1, Math.max(-1, v3.dot(up, v3.normalize(body.sunDir))))) / DEG;
  };
  const isNight = (s: LaunchSiteDef, padId?: string): boolean => sunElevation(s, padId) < MENU_EXPOSURE.nightBelowDeg;
  /** The plan of the flight to a pad from `startFixed`: the hold a few kilometres out, the end at the chase pose of a stack of this height. */
  const planTo = (s: LaunchSiteDef, padId: string, startFixed: Vec3, startEv: number, padEv: number): TransitPlan => {
    const l = padLocationOf(s, padId);
    const padHeight = typeof l.padElevation === 'number' ? l.padElevation : padElevation;
    const r = defs.bodies[s.bodyId]!.radius;
    const mount = padOf(s, padId).mountHeight;
    const h0 = Math.max(1, v3.len(startFixed) - (r + padHeight));
    // (The craft on the pad: the one the turntable showed last.)
    const stackHeight = shownModel?.height ?? 1;
    const endZ = mount + stackHeight * 0.42;
    const night = isNight(s, padId);
    return {
      radius: r,
      padLatDeg: l.latDeg,
      padLonDeg: l.lonDeg,
      padHeight,
      startFixed,
      endOffsetEnu: v3.new(APPROACH.e * stackHeight * 1.35, APPROACH.n * stackHeight * 1.35, endZ),
      holdAltitude: night ? tuning.nightHoldAltitude : HOLD_ALTITUDE,
      holdRadius: night ? tuning.nightHoldRadius : HOLD_RADIUS,
      endLookHeight: mount + stackHeight * 0.5,
      startEv,
      padEv,
      // From orbit about ten seconds; from the briefing's view of the pad a short glide.
      duration: Math.min(10, Math.max(4.5, 1.2 + 0.93 * Math.log(h0 / endZ))),
    };
  };

  const fovY = (): number => app.camera.settings.fovY;
  const freeShare = (f: Hero['free']): { cx: number; cy: number; w: number; h: number } => ({ cx: (f.x0 + f.x1) / 2 / window.innerWidth, cy: (f.y0 + f.y1) / 2 / window.innerHeight, w: (f.x1 - f.x0) / window.innerWidth, h: (f.y1 - f.y0) / window.innerHeight });
  /** The lens shift that puts the view axis at the centre of the free area (x right, y up, fractions of the half viewport). */
  const lensFor = (h: Hero): [number, number] => {
    if (h.subject === 'earth' || h.subject === 'flight') return [0, 0];
    const s = freeShare(h.free);
    return [s.cx * 2 - 1, 1 - s.cy * 2];
  };

  /** `drift`: what the turntable has turned by itself, rad. */
  const turntable = { yaw: 2.2, zoom: 1, drift: 0 };
  /**
   * The turntable: the display vessel on its pad seen from a slow orbit about it (the player turns it with J / L
   * and zooms with I / K), at the distance from which the WHOLE stack fills four fifths of the free area's height.
   */
  function turntablePose(earth: BodySnapshot, h: Hero): EyePose | null {
    // (Where the pad's vessel stands, drawn or not: a craft that has not arrived leaves the pad empty, not the camera lost.)
    const snap = baseSnapshot;
    const vessel = snap.vessels.find((v) => v.id === snap.activeVesselId);
    if (!vessel || !shownModel) return null;
    const up = v3.normalize(v3.sub(vessel.rRoot, earth.rRoot));
    const north = v3.normalize(v3.reject(quat.rotate(earth.qFixedToRoot, v3.new(0, 0, 1)), up));
    const east = v3.cross(north, up);
    const yaw = turntable.yaw + turntable.drift;
    const tall = explodedHeight(explode);
    const share = freeShare(h.free);
    const fill = 0.88 * Math.max(0.2, share.h);
    const dist = (tall / (2 * Math.tan(fovY() / 2) * fill)) * turntable.zoom;
    const pitch = 0.07;
    // On the pad the stack stands along the local up from its foot; in orbit (&scene=lowOrbit) it lies along its
    // flight and the camera looks at its middle.
    const target = query.get('scene') === 'lowOrbit' ? vessel.rRoot : v3.add(vessel.rRoot, v3.scale(up, stackLow + tall / 2));
    const around = v3.add(v3.scale(east, Math.cos(yaw)), v3.scale(north, Math.sin(yaw)));
    const eye = v3.add(target, v3.add(v3.scale(around, dist * Math.cos(pitch)), v3.scale(up, dist * Math.sin(pitch))));
    return { positionRoot: eye, qViewToRoot: lookAt(eye, target, up) };
  }
  /** A site from above: all of its pads in view, north up, the view tilted a little toward the horizon. */
  function sitePose(s: LaunchSiteDef): EyePose {
    const body = bodyOf(s);
    const frames = padsOf(s).map((p) => padFrame(s, p.id));
    const centre = v3.scale(frames.reduce((a, f) => v3.add(a, f.position), v3.zero()), 1 / frames.length);
    const u = v3.normalize(centre);
    const spread = Math.max(...frames.map((f) => v3.len(v3.sub(f.position, centre))));
    const share = freeShare(hero.free);
    // The pads span about two fifths of the free area's smaller side.
    const altitude = Math.min(400_000, Math.max(60_000, spread / (Math.tan(fovY() / 2) * tuning.siteSpan * Math.max(0.2, Math.min(share.h, share.w * (window.innerWidth / window.innerHeight))))));
    const n = v3.normalize(v3.reject(v3.new(0, 0, 1), u));
    const eyeFixed = v3.add(centre, v3.add(v3.scale(u, altitude), v3.scale(n, -altitude * 0.35)));
    const eye = fixedToRoot(body, eyeFixed);
    return { positionRoot: eye, qViewToRoot: lookAt(eye, fixedToRoot(body, centre), quat.rotate(body.qFixedToRoot, n)) };
  }
  /** One pad from the transit's own hold: the briefing's view, and where the flight down begins. */
  function padPose(s: LaunchSiteDef, padId: string): EyePose {
    const body = bodyOf(s);
    const plan = planTo(s, padId, v3.zero(), 0, 0);
    const f = padFrame(s, padId);
    const eye = fixedToRoot(body, holdPointFixed(plan));
    return { positionRoot: eye, qViewToRoot: lookAt(eye, fixedToRoot(body, v3.add(f.position, v3.scale(f.u, plan.holdAltitude * 0.15))), quat.rotate(body.qFixedToRoot, f.u)) };
  }
  /** The exposure numbers in force: the shipped ones with the page's changes (an EV left to the meter is null in `tuning`). */
  const exposureNow = (): MenuExposure => ({ ...MENU_EXPOSURE, earthEv: tuning.earthEv ?? MENU_EXPOSURE.earthEv, siteNightEv: tuning.siteNightEv ?? MENU_EXPOSURE.siteNightEv, padNightEv: tuning.padNightEv ?? MENU_EXPOSURE.padNightEv, stagesNightBiasEv: tuning.stagesNightBiasEv, rateEvPerS: tuning.rateEvPerS });
  /** What a screen's hero asks of the exposure; null = the meter's own reading. */
  const heroHint = (h: Hero): ExposureAsk | null => {
    if ((h.subject === 'earth' && tuning.earthEv === null) || (h.subject === 'site' && tuning.siteNightEv === null) || (h.subject === 'pad' && tuning.padNightEv === null)) return null;
    const night = h.subject === 'site' ? isNight(siteOf(h.siteId)) : h.subject === 'pad' ? isNight(siteOf(h.siteId), h.padId ?? undefined) : h.subject === 'turntable' ? isNight(site) : false;
    const hint = menuExposureHint(h, night, app.renderer.exposureInfo().targetEv100, exposureNow(), arriving);
    // Arrived: the glide is over and the exposure stands on what the screen wants (the meter's reading for a sunlit hero).
    if (arriving && glide === null && Math.abs(ev() - (hint ? hint.targetEv100 : app.renderer.exposureInfo().targetEv100)) < ARRIVED_EV) arriving = false;
    return hint;
  };
  const eyeFor = (h: Hero): EyePose => {
    const earth = earthOf();
    if (h.subject === 'site') return sitePose(siteOf(h.siteId));
    if (h.subject === 'pad' && h.padId !== null) return padPose(siteOf(h.siteId), h.padId);
    if (h.subject === 'turntable') {
      const pose = turntablePose(earth, h);
      if (pose) return pose;
    }
    // The hub's backdrop: the lit planet at the dawn line, the limb and the line where the free area wants them.
    const orbit = { ...MENU_ORBIT, altitude: tuning.orbitAltitude, dayDeg: tuning.orbitDayDeg, alongDeg: tuning.orbitAlongDeg, limbAt: tuning.limbAt, limbAtQuiet: tuning.limbAtQuiet, dawnAt: tuning.dawnAt };
    const framing = menuFraming(h.free, { width: window.innerWidth, height: window.innerHeight }, fovY(), h.quiet, orbit);
    return menuEye(earth, radius, { altitude: orbit.altitude, dayDeg: orbit.dayDeg, alongDeg: orbit.alongDeg, rateDegPerS: orbit.rateDegPerS, ...framing, t: (performance.now() - t0) / 1000, drift: !reduced });
  };
  const current = (): EyePose => lastPose ?? eyeFor(hero);
  const smooth = (x: number): number => x * x * x * (x * (6 * x - 15) + 10);
  const place = (pose: EyePose, shift: [number, number], hint: { targetEv100: number; rateEvPerS: number } | null): void => {
    lastPose = pose;
    lens = shift;
    app.camera.spec = { type: 'free', positionRoot: pose.positionRoot, qViewToRoot: pose.qViewToRoot };
    app.camera.settings.exposureHint = hint;
    app.camera.settings.lensShift = shift[0] !== 0 || shift[1] !== 0 ? shift : null;
  };
  /** Where a ROOT point is on the screen, CSS px; null when it is behind the camera or off the frame. */
  const toScreen = (p: Vec3, margin = 1): { x: number; y: number } | null => {
    if (!lastPose) return null;
    const v = quat.rotateInv(lastPose.qViewToRoot, v3.sub(p, lastPose.positionRoot));
    if (v.z >= -1) return null;
    const t = Math.tan(fovY() / 2);
    const ndcX = v.x / -v.z / (t * (window.innerWidth / window.innerHeight)) + lens[0];
    const ndcY = v.y / -v.z / t + lens[1];
    if (Math.abs(ndcX) > margin || Math.abs(ndcY) > margin) return null;
    return { x: ((ndcX + 1) / 2) * window.innerWidth, y: ((1 - ndcY) / 2) * window.innerHeight };
  };

  /** True when a pad is in the picture now: on this side of the globe and inside the frame. */
  const padOnScreen = (s: LaunchSiteDef, padId: string): boolean => {
    if (!lastPose) return false;
    const body = bodyOf(s);
    const f = padFrame(s, padId);
    const p = fixedToRoot(body, f.position);
    return v3.dot(quat.rotate(body.qFixedToRoot, f.u), v3.sub(lastPose.positionRoot, p)) > 0 && toScreen(p) !== null;
  };

  /** The transit, and what a test reads of it: per frame the camera's step (m, body-fixed), its bound from the path, the frame time and the exposure. */
  interface TransitRun {
    plan: TransitPlan;
    site: LaunchSiteDef;
    /** The view the flight begins in, as the shell's transit intent carries it; a resume begins outside. */
    startView: 'chase' | 'cockpit';
    u: number;
    speed: number;
    holdAngle: number;
    acknowledged: boolean;
    /** The vessel the flight goes to: the seat's (from the shell's acknowledgement) or the resumed ship's; null until known. */
    vesselId: string | null;
    /** The flight of a resume (&resume=1): to a ship, not to a seat. */
    resume: boolean;
    practice: boolean;
    request: SpawnRequest;
    steps: number[];
    bounds: number[];
    frameMs: number[];
    last: { u: number; angle: number; fixed: Vec3 } | null;
    holding: boolean;
    /** True once the path is at or below the hold: the pad's exposure is the meter's reading from then on. */
    metering: boolean;
    /** The lens shift of the screen the flight began on. */
    lens0: [number, number];
    /** The pad's sun is down: the dive is exposed as the night screens are, not by a meter that sees a black sea. */
    night: boolean;
    /** The altitude the flight began at, m above the pad. */
    startAltitude: number;
    /** Below the hold: the meter's reading as the exposure follows it to the hand-over, EV100. */
    belowEv: number;
    /** How fast the path runs now, as a factor of its own speed (`transitPace`, eased). */
    pace: number;
    /** Where the camera looked when the flight began (view to ROOT), and the seconds since: the view turns onto the path from it. */
    q0: EyePose['qViewToRoot'];
    elapsed: number;
  }
  let transit: TransitRun | null = null;
  /** The last transit's record and the exposure at its hand-over (EV100), kept for the test after the transit ends. */
  let lastTransit: (TransitRun & { handOverEv: number | null; handOverTarget: number | null; handOverAt: number | null }) | null = null;
  let flightCamera = false;
  /** The vessel that is flown (from the hand-over until the camera is back at the menu); null in the menu. */
  let flown: string | null = null;
  /** Every vessel the shell acknowledged a spawn for, in order (test hook: a seat is acknowledged only to the flight that goes to it). */
  const acknowledged: string[] = [];
  /** The transit's last point, body-fixed: the lab's flight camera stands there (it turns with the Earth). */
  let flightView: { site: LaunchSiteDef; sample: ReturnType<typeof transitSample> } | null = null;

  const ev = (): number => app.renderer.exposureInfo().ev100;
  /** A first estimate of a pad's exposure: sunny 16 by the sun's elevation, a flood-lit prior below the horizon. */
  const sunEvAt = (s: LaunchSiteDef, padId: string): number => {
    const body = bodyOf(s);
    const up = quat.rotate(body.qFixedToRoot, padFrame(s, padId).u);
    const sun = v3.dot(up, v3.normalize(body.sunDir));
    return sun > 0.05 ? 14 + Math.min(1, sun) : 5;
  };
  const analyses = new WeakMap<UniverseRules, Map<string, VehicleCapabilities>>();
  let vesselFeature: { status?(): unknown; stats?: unknown } | null = null;
  // The reach ladder's costs: solar-system-sim's deltaVToOrbit from the launch body's parking orbit; passing a
  // body costs the transfer without its last leg (the capture), being bound about it the whole of it.
  const reachCosts = new Map<string, { flyby: number; orbit: number } | null>();
  const reachCost = (bodyId: string, refuelled: boolean): { flyby: number; orbit: number } | null => {
    if (refuelled) return null;
    if (!reachCosts.has(bodyId)) {
      const r = deltaVToOrbit(defs, bodyId);
      const capture = r.legs[r.legs.length - 1]?.deltaV ?? 0;
      reachCosts.set(bodyId, Number.isFinite(r.total) ? { flyby: Math.max(0, r.total - capture), orbit: r.total } : null);
    }
    return reachCosts.get(bodyId)!;
  };
  const startGlide = (): void => {
    arriving = true;
    glide = { from: current(), fromLens: lens, t: 0 };
  };
  /** Back at the menu: the reverse of the flight down, then the shell is told. */
  let leaveTimer: number | null = null;
  const riseToMenu = (): void => {
    flightCamera = false;
    flightView = null;
    flown = null;
    startGlide();
    hero = { ...hero, subject: 'earth', quiet: false, free: whole() };
    if (leaveTimer !== null) clearTimeout(leaveTimer);
    leaveTimer = window.setTimeout(() => {
      leaveTimer = null;
      shell.left();
    }, GLIDE_S * 1000);
  };

  // The flight's input system (src/input): the shell's context intent switches it (every held key is released on a
  // switch), its `flightMenu` action opens the flight menu, its capture is the menu's fullscreen control. Created
  // BEFORE the shell, so its key listener runs first: the Esc that closes the flight menu is still the menu's when
  // it sees it, and is not read as the flight's a moment later. This lab has no flight controller: the axes go nowhere.
  const flightKeys = joinScheme(rocket as unknown as ControlScheme, common as unknown as ControlScheme);
  const input = createInputSystem(canvas, { scheme: flightKeys });
  const nobody = { number: 1, profile: null, scheme: flightKeys, values: [], drivers: [], level: '', atRest: false, has: new Set<never>() };
  // Settings > Graphics: capability-settings' model over this page's renderer (settingsHost.ts), in place once the features declare their settings.
  const settingsHost: SettingsHost = { graphics: null, sound: createSoundSettings(null) };
  // The account: an existing one by default (Play goes straight to the deploy flow); &identity=new is the first Play.
  // &callsign=<string>: the account's callsign as the service states it (a test hands in a hostile one).
  // &offer=1: the player was not offered a recovery code yet (the card comes after the first flight).
  if (query.get('offer') !== '1') writePrefs(pageStorage(), { ...readPrefs(pageStorage()), codeOffered: true });
  const identity = createIdentityFixture({ callsign: query.get('identity') === 'new' ? null : (query.get('callsign') ?? 'PLOVER-7'), taken: ['KESTREL-41', 'ORION', 'VEGA'], answerSeconds: 0.25, accounts: [{ callsign: 'KESTREL-41', recoveryCode: LAB_RECOVERY_CODE }] });
  performance.mark('lab:title');
  const shell = createShell({
    root: uiRoot,
    canvas,
    defs: menuLibraryOf(defs),
    format: { number: formatNumber, apsis: formatApsis, duration: formatDuration, deltaV: formatDeltaV, mass: formatMass },
    keys: {
      menu: MENU_BINDINGS,
      transit: TRANSIT_BINDINGS,
      flightMenu: keyCodesOf(flightKeys, 'view.menu'),
      pilotList: keyCodesOf(flightKeys, 'view.people')[0] ?? null,
      label: keyCap,
      flightHelp: keyHelpEntries(flightKeys, { menu: true }).map((e) => ({ group: e.group, keys: e.keys, text: e.text })),
    },
    lobby: fixture,
    practice,
    publishScrim: (rects) => app.setScrim(rects.length > 0 ? rects : null),
    boot: () => ({ steps: bootSteps, mayClick: bootSteps.every((s) => s.finished), pictureFinal: bootSteps.every((s) => s.finished), trouble: null }),
    snapshot: () => app.snapshot(),
    // &warm=0: the next screens are not rastered ahead while the title stands (the A/B of shell-menu-12).
    warmAhead: query.get('warm') !== '0',
    padLimitTolerance: { massShare: LIMIT_TOLERANCE, diameter: DIAMETER_TOLERANCE },
    capabilities: (vehicle, rules) => {
      // fleet-data's analysis of the definition the menu lists, under the rules in force (its pad class from the
      // rules' class limits), once per vehicle and rules document.
      let byVehicle = analyses.get(rules);
      if (!byVehicle) analyses.set(rules, (byVehicle = new Map()));
      let caps = byVehicle.get(vehicle.id);
      if (!caps) byVehicle.set(vehicle.id, (caps = analyzeVehicle(defs, defs.vehicles[vehicle.id]!, { rules, reachCost })));
      return caps;
    },
    settings: settingsHost,
    identity,
    capacityReport: () => null,
    wallNow: () => Date.now(),
    captured: () => input.fullscreen,
    reportError: errors,
    // What the page states wins over what the menu has stored; without a parameter the stored values stand.
    reducedMotion: query.has('reduced') ? reduced : undefined,
    uiScale: query.has('scale') ? Number(query.get('scale')) : undefined,
    cards,
    // What the stage shows (menu-round, item 3): the turntable with the craft on the home pad once it has arrived,
    // the pad empty and its parts arriving as pieces until then (&herodelay); a site and a pad at once (this lab
    // cannot hold back their ground).
    heroShown: () => {
      if (hero.subject !== 'turntable') return { subject: hero.subject, vehicleId: null, siteId: hero.siteId, padId: hero.padId, arriving: null };
      const m = shownModel;
      if (m === null || !craftHeld()) return { subject: 'turntable', vehicleId: m?.id ?? null, siteId: null, padId: null, arriving: null };
      const left = ((arrivesAt.get(m.id) ?? 0) - performance.now()) / 1000;
      const total = m.parts.length;
      return { subject: 'turntable', vehicleId: null, siteId: null, padId: null, arriving: { unit: 'pieces', done: Math.floor(total * Math.min(1, Math.max(0, 1 - left / Math.max(heroDelayS, 1e-3)))), total } };
    },
    project: (siteId, padId) => {
      const s = sites.find((x) => x.id === siteId);
      if (!s || !lastPose) return null;
      const body = bodyOf(s);
      const f = padFrame(s, padId);
      const p = fixedToRoot(body, f.position);
      // A pad on the far side of the globe is not in view, whatever the projection says.
      if (v3.dot(quat.rotate(body.qFixedToRoot, f.u), v3.sub(lastPose.positionRoot, p)) <= 0) return null;
      return toScreen(p);
    },
    projectGeo: (siteId, latDeg, lonDeg) => {
      const s = sites.find((x) => x.id === siteId);
      if (!s || !lastPose) return null;
      const body = bodyOf(s);
      const f = padFrameFixed(defs.bodies[s.bodyId]!.radius, latDeg, lonDeg, 0);
      const p = fixedToRoot(body, f.position);
      if (v3.dot(quat.rotate(body.qFixedToRoot, f.u), v3.sub(lastPose.positionRoot, p)) <= 0) return null;
      return toScreen(p, 1.6);
    },
    intent(i) {
      switch (i.kind) {
        case 'frame': {
          if (transit || flightCamera) return;
          // The turntable shows the craft the screen names (any presentable vehicle: the shell offers no other), on the
          // home pad; it comes &herodelay seconds after it was first asked for.
          const wanted = i.subject === 'turntable' && i.vehicleId !== null && presentableIds.has(i.vehicleId) ? i.vehicleId : null;
          if (wanted !== null) {
            if (!arrivesAt.has(wanted)) arrivesAt.set(wanted, performance.now() + heroDelayS * 1000);
            if (shownModel?.id !== wanted) {
              shownModel = modelOf(wanted);
              applyExplode(smooth(explode));
            }
          }
          const subject: HeroSubject = i.subject === 'flight' || (i.subject === 'turntable' && wanted === null) ? 'earth' : i.subject;
          const next: Hero = { subject, siteId: i.siteId, padId: i.padId, vehicleId: i.vehicleId, exploded: i.exploded && subject === 'turntable', quiet: i.quiet, free: i.free };
          // A new subject is glided to; the same subject in another free area or state only moves its target. The
          // planet is one subject with a framing per screen (the title, the hub, behind a reading panel): it is glided between them too.
          const reframed = subject === 'earth' && (next.quiet !== hero.quiet || Math.abs(next.free.x0 - hero.free.x0) + Math.abs(next.free.y0 - hero.free.y0) + Math.abs(next.free.x1 - hero.free.x1) + Math.abs(next.free.y1 - hero.free.y1) > 8);
          if (next.subject !== hero.subject || next.siteId !== hero.siteId || next.padId !== hero.padId || reframed) startGlide();
          hero = next;
          return;
        }
        case 'transit': {
          const s = siteOf(i.request.site);
          const body = bodyOf(s);
          const startFixed = rootToFixed(body, current().positionRoot);
          transit = { plan: planTo(s, i.request.pad, startFixed, ev(), sunEvAt(s, i.request.pad)), site: s, startView: i.startView, u: 0, speed: 1, holdAngle: 0, acknowledged: false, vesselId: null, resume: false, practice: i.practice, request: i.request, steps: [], bounds: [], frameMs: [], last: null, holding: false, metering: false, lens0: lens, night: isNight(s, i.request.pad), startAltitude: Math.max(1, v3.len(startFixed) - v3.len(padFrame(s, i.request.pad).position)), belowEv: 0, pace: 1, q0: current().qViewToRoot, elapsed: 0 };
          lastTransit = null;
          glide = null;
          return;
        }
        case 'spawnAcknowledged':
          acknowledged.push(i.vesselId);
          if (transit) {
            transit.acknowledged = true;
            transit.vesselId = i.vesselId;
          }
          return;
        case 'riseBack':
          if (transit && i.reason === 'skip') transit.speed = 4;
          else if (transit) {
            transit = null;
            startGlide();
          }
          return;
        case 'leave':
          riseToMenu();
          return;
        case 'resume': {
          if (query.get('resume') !== '1') {
            // This lab's session holds one craft, on its pad: there is no ship to fly to, and it says so.
            window.setTimeout(() => shell.flightEnded({ cause: 'resumeRefused', craftName: null, reason: 'That ship cannot be reached right now.' }), 600);
            return;
          }
          // &resume=1: the resume is ACCEPTED. This page's one craft stands in for the ship: the flight goes to it,
          // with no spawn and no seat (an attach has nothing to wait for), and hands over as a launch's does.
          const body = bodyOf(site);
          const startFixed = rootToFixed(body, current().positionRoot);
          const request: SpawnRequest = { vehicleId: displayId ?? '', site: site.id, pad: homePad.id, slot: { kind: 'live' }, name: '' };
          transit = { plan: planTo(site, homePad.id, startFixed, ev(), sunEvAt(site, homePad.id)), site, startView: 'chase', u: 0, speed: 1, holdAngle: 0, acknowledged: true, vesselId: i.vesselId, resume: true, practice: false, request, steps: [], bounds: [], frameMs: [], last: null, holding: false, metering: false, lens0: lens, night: isNight(site, homePad.id), startAltitude: Math.max(1, v3.len(startFixed) - v3.len(padFrame(site, homePad.id).position)), belowEv: 0, pace: 1, q0: current().qViewToRoot, elapsed: 0 };
          lastTransit = null;
          glide = null;
          return;
        }
        case 'turntable':
          turntable.yaw += i.turn * (Math.PI / 6);
          turntable.zoom = Math.min(2.5, Math.max(0.45, turntable.zoom * 0.8 ** i.zoom));
          return;
        case 'motion':
          reduced = i.reduced;
          return;
        case 'context':
          input.setContext(i.context);
          return;
        case 'capture':
          if (i.on) void input.requestKeyboardCapture();
          else input.releaseKeyboardCapture();
          return;
        default:
          return;
      }
    },
  });
  // THE SHELL TICKS DURING THE BOOT, AS THE APP'S DOES (src/app/game.ts: its own requestAnimationFrame from the title
  // until the frame loop takes it; menu-round, item 7): the title stands, with its progress, while the scene is built,
  // and what the shell does at the title (its warm-up of the next screens) happens where it happens in the app. Until
  // this round the lab's shell was first updated with the frame loop, after the scene was built.
  let bootTicking = true;
  let bootLast = performance.now();
  const bootTick = (now: number): void => {
    if (!bootTicking) return;
    shell.update(Math.min(0.1, Math.max(0, (now - bootLast) / 1000)));
    bootLast = now;
    requestAnimationFrame(bootTick);
  };
  requestAnimationFrame(bootTick);

  // A seat nobody flew to inside its hold: the directory rolled the craft back and tells the session; the shell
  // explains. While ANOTHER craft is flown (a resumed ship, with a seat that came up under its flight) the
  // roll-back is not that flight's end: the shell keeps its own count of the hold and says so at the menu.
  for (const f of [fixture, practice])
    f.onRolledBack((vesselId, craftName) => {
      if (flown !== null && flown !== vesselId) return;
      shell.flightEnded({ cause: 'rolledBack', craftName, reason: null });
    });

  // Features: the render packages of the integration lab (opaque geometry, sky, atmosphere, ocean), or the LabPlanet.
  const wanted: FeaturePackage[] = ['terrain', 'vehicle', 'ocean', 'sky', 'atmosphere'];
  if (query.get('planet') === '1') {
    bootSteps[2]!.total = 1;
    await app.renderer.addFeature(createLabPlanetFeature({ defaultMap: 'tileset' }));
    bootSteps[2]!.done = 1;
  } else {
    const terrain = await createTerrainProvider(defs, createFetchTileSource('/tiles'));
    const imported = await importPackages(wanted);
    const navball = createNavballRenderer(app.gpu);
    app.renderer.context.resources.publish('ui.navball', navball.view);
    const built = buildFeatures(imported.modules, { defs, sim, ctx: app.renderer.context, gpu: app.gpu, terrain, navball, mfdPainter: createMfdPainter(), query });
    for (const p of [...imported.problems, ...built.problems]) errors(p);
    // The vessel feature warms and draws presentable vehicles only (src/core/access/presentable.ts).
    vesselFeature = (built.handles['vehicle.createVesselVisualFeature'] as { status?(): unknown; stats?: unknown } | undefined) ?? null;
    const features = built.features;
    bootSteps[2]!.total = features.length;
    for (const f of features) {
      await app.renderer.addFeature(f);
      bootSteps[2]!.done++;
    }
  }
  // Graphics settings: after every feature has declared its settings (the model's rows are theirs).
  const graphicsAs = query.get('graphics');
  try {
    settingsHost.graphics = await createLabGraphicsHost({
      gpu: app.gpu,
      canvas,
      settings: () => app.renderer.core.quality.settings(),
      setQuality: (profile) => app.renderer.setQuality!(profile),
      recorded: graphicsAs === 'fresh' ? null : { result: RECORDED_CALIBRATION as CalibrationResult, wallMs: RECORDED_CALIBRATION_WALL_MS },
      staleAs: graphicsAs === 'display' || graphicsAs === 'browser' ? graphicsAs : null,
      scriptedCalibration: query.get('calibration') === 'scripted',
      reportError: errors,
    });
  } catch (err) {
    errors(`shell lab: the graphics settings did not start: ${err instanceof Error ? err.message : String(err)}`);
  }
  bootSteps[2]!.finished = true;
  // The lab's boot in the page's timeline (tests/browser/menu/warmAhead.spec.ts): the title (`lab:title`), the scene
  // built - every feature started, the lab's stand-in for the app's first frame of the scene (`lab:scene`) - and Play
  // offered (`lab:play`).
  performance.mark('lab:scene');
  await fonts;

  // ------------------------------------------------------------------------------------------- the loop
  shell.booted();
  shell.gatePassed();
  let idleFrames = 0;
  /** The opening move of the boot's last step: `k` = 1 on the home pad's bearing, 0 on the menu's framing. */
  const opening: { phase: 'warm' | 'settle' | 'done'; k: number } = { phase: 'warm', k: 1 };
  let lastFrameAt: number | null = null;
  let frameMs = 0;
  /** True while a test measures the page without the menu: the shell is not updated and its root is hidden. */
  let menuHidden = false;
  bootTicking = false;
  app.onFrame((_s, dt) => {
    const now = performance.now();
    frameMs = lastFrameAt === null ? 0 : now - lastFrameAt;
    lastFrameAt = now;
    if (!bootSteps[3]!.finished) {
      // THE OPENING MOVE (the boot's last step, "Opening the view from orbit"): the view first stands on the
      // bearing a dive to the home pad begins with, until the scene there is resident; then it comes round to the
      // dawn line. What the dive shows first is then loaded BEFORE the title offers a key: measured without it,
      // the first time the view reached that part of the globe cost one frame of 460 to 625 ms inside the dive.
      idleFrames = app.testApi.api.isIdle() ? idleFrames + 1 : 0;
      if (opening.phase === 'warm' && idleFrames > 6) {
        opening.phase = 'settle';
        idleFrames = 0;
      } else if (opening.phase === 'settle') {
        // Less motion: the view is on the menu's framing at once (the warm look has done its work).
        opening.k = reduced ? 0 : Math.max(0, opening.k - dt / OPENING_S);
        if (opening.k === 0) opening.phase = 'done';
      } else if (opening.phase === 'done' && idleFrames > 6) {
        bootSteps[3]!.done = 1;
        bootSteps[3]!.finished = true;
        performance.mark('lab:play');
      }
    }
    // The turntable turns by itself, but for those who asked for less motion.
    if (hero.subject === 'turntable' && !reduced) turntable.drift += dt * 3 * DEG;
    // The stages come apart and together over about half a second.
    const want = hero.subject === 'turntable' && hero.exploded && !transit && !flightCamera ? 1 : 0;
    if (explode !== want) {
      explode = reduced ? want : want > explode ? Math.min(1, explode + dt / 0.5) : Math.max(0, explode - dt / 0.5);
      applyExplode(smooth(explode));
    }
    if (transit) {
      const tr = transit;
      const body = bodyOf(tr.site);
      const hold = holdProgress(tr.plan);
      const gatesOpen = !tr.acknowledged;
      tr.holding = gatesOpen && tr.u >= hold;
      if (tr.holding) tr.holdAngle += 0.5 * DEG * dt;
      else {
        // The dive's first part crosses the night side under the menu orbit: nothing of its goal is in the picture
        // there, and it is flown faster (src/camera `transitPace`), eased over a fifth of a second.
        const pace = tr.u < hold ? transitPace(tr.plan, tr.night, padOnScreen(tr.site, tr.request.pad), app.renderer.exposureInfo().targetEv100, exposureNow()) : 1;
        tr.pace += (pace - tr.pace) * Math.min(1, dt * 5);
        tr.u = Math.min(1, tr.u + (dt * tr.speed * tr.pace) / tr.plan.duration);
      }
      if (gatesOpen && tr.u > hold) tr.u = hold;
      shell.transitStatus(tr.holding ? 'Securing the range · waiting for the launch to be confirmed' : tr.u < hold ? null : 'Pad clear', tr.holding);
      // At and below the hold the pad is in view: the exposure heads for what the meter reads there (it keeps
      // metering under a hint), so the hand-over lands on the pad's settled exposure, by day or by night.
      if (tr.u >= hold) {
        const metered = app.renderer.exposureInfo().targetEv100;
        const lead = belowHoldExposure(metered, tr.night, exposureNow());
        if (!tr.metering) {
          tr.metering = true;
          tr.belowEv = lead;
        } else tr.belowEv += (lead - tr.belowEv) * Math.min(1, dt * 4);
      }
      const sample = transitSample(tr.plan, tr.u, tr.holdAngle);
      // The dive turns in: over its first seconds the view goes from where the menu looked onto the path's own
      // direction (src/camera `transitTurnIn`: a cut showed an unloaded quarter of the globe in one frame of 600 ms).
      tr.elapsed += dt;
      const onPath = transitPose(body, sample);
      const turned = transitTurnIn(tr.elapsed);
      const pose: EyePose = turned < 1 ? { positionRoot: onPath.positionRoot, qViewToRoot: quat.normalize(slerp(tr.q0, onPath.qViewToRoot, turned)) } : onPath;
      const fixed = rootToFixed(body, pose.positionRoot);
      if (tr.last) {
        tr.steps.push(v3.len(v3.sub(fixed, tr.last.fixed)));
        tr.bounds.push(transitPathLength(tr.plan, tr.last.u, tr.last.angle, tr.u, tr.holdAngle));
        tr.frameMs.push(frameMs);
      }
      tr.last = { u: tr.u, angle: tr.holdAngle, fixed };
      // The lens shift of the screen the flight left eases to none over its first second.
      const ease = smooth(Math.max(0, 1 - tr.steps.length / 60));
      // Below the hold the floodlit or sunlit pad is in view: the exposure may move as fast as an eye adapts
      // (8 EV a second) so it is on the pad's reading at the hand-over.
      place(pose, [tr.lens0[0] * ease, tr.lens0[1] * ease], tr.metering && tr.u > hold ? { targetEv100: tr.belowEv, rateEvPerS: 8 } : transitExposure({ startEv: tr.plan.startEv, padEv: tr.plan.padEv, startAltitude: tr.startAltitude }, sample.altitude, tr.night && tuning.padNightEv !== null, app.renderer.exposureInfo().targetEv100, exposureNow()));
      if (tr.u >= 1) {
        transit = null;
        lastTransit = { ...tr, handOverEv: ev(), handOverTarget: app.renderer.exposureInfo().targetEv100, handOverAt: performance.now() };
        // This lab has no flight controller and no chase rig: its flight camera holds the transit's last pose (the
        // pose the app's chase rig must start from: TransitPlan.endOffsetEnu), so the hand-over has no cut and the
        // meter settles on the view the transit's exposure was led to.
        flightCamera = true;
        flightView = { site: tr.site, sample };
        app.camera.settings.exposureHint = null;
        // The session has flown to its craft: the seat's hold is over (the pad's longest stay runs from here). A
        // resume flew to a ship: a seat that waits meanwhile is still held, and still nobody's flight.
        if (!tr.resume) (tr.practice ? practice : fixture).arrived();
        flown = tr.vesselId;
        shell.handOver();
      }
    } else if (flightCamera) {
      // Held body-fixed: ROOT moves with the Earth's orbit and spin, the pad with the Earth.
      if (flightView) place(transitPose(bodyOf(flightView.site), flightView.sample), [0, 0], null);
    } else {
      const earth = earthOf();
      let target = eyeFor(hero);
      const shift = lensFor(hero);
      if (opening.phase !== 'done' && hero.subject === 'earth') {
        // The opening move: from the bearing of a dive to the home pad round to the menu's own framing.
        const body = bodyOf(site);
        const first = transitPose(body, transitSample(planTo(site, homePad.id, rootToFixed(body, target.positionRoot), 0, 0), 0));
        target = { positionRoot: target.positionRoot, qViewToRoot: quat.normalize(slerp(target.qViewToRoot, first.qViewToRoot, smooth(opening.k))) };
      }
      if (glide) {
        glide.t += dt / GLIDE_S;
        const k = smooth(Math.min(1, glide.t));
        const from = glide.from;
        const ra = v3.sub(from.positionRoot, earth.rRoot);
        const rb = v3.sub(target.positionRoot, earth.rRoot);
        const la = Math.log(v3.len(ra));
        const lb = Math.log(v3.len(rb));
        // Across the globe the camera rises on the way (two sites half a world apart are not flown between through the ground).
        const arc = Math.acos(Math.min(1, Math.max(-1, v3.dot(v3.normalize(ra), v3.normalize(rb)))));
        const lift = Math.sin(Math.PI * k) * Math.max(0, Math.log(radius * (1 + 0.35 * arc)) - Math.max(la, lb));
        const dir = v3.normalize(slerpDir(v3.normalize(ra), v3.normalize(rb), k));
        const pos = v3.add(earth.rRoot, v3.scale(dir, Math.exp(la + (lb - la) * k + lift)));
        place({ positionRoot: pos, qViewToRoot: quat.normalize(slerp(from.qViewToRoot, target.qViewToRoot, k)) }, [glide.fromLens[0] + (shift[0] - glide.fromLens[0]) * k, glide.fromLens[1] + (shift[1] - glide.fromLens[1]) * k], heroHint(hero));
        if (glide.t >= 1) glide = null;
      } else place(target, shift, heroHint(hero));
    }
    // The flight's `flightMenu` (Esc) opens the menu over the flight; in the menu and the transit the keys are the shell's.
    if (input.sample(performance.now() / 1000, { place: nobody, person: null }).pressed.has('flightMenu') && shell.hooks().main === 'flight') shell.openFlightMenu();
    fixture.advance(dt);
    practice.advance(dt);
    identity.advance(dt);
    if (!menuHidden) shell.update(dt);
  });

  const w = window as unknown as Record<string, unknown>;
  w['__shell'] = {
    hooks: () => shell.hooks(),
    shell,
    fixture,
    practice,
    sites: sites.map((s) => ({ id: s.id, name: s.name, pads: padsOf(s).map((p) => ({ id: p.id, name: p.name, class: p.class })) })),
    camera: () => app.cameraState(),
    exposure: () => app.renderer.exposureInfo(),
    /** What is framed, the free area it is framed into, the lens shift, and where the stack's ends are on the screen. */
    hero: () => {
      const snap = app.snapshot();
      const vessel = snap.vessels.find((v) => v.id === snap.activeVesselId);
      const up = vessel ? v3.normalize(v3.sub(vessel.rRoot, earthOf().rRoot)) : null;
      const end = (h: number): { x: number; y: number } | null => (vessel && up ? toScreen(v3.add(vessel.rRoot, v3.scale(up, h))) : null);
      // `shown`: the craft on the home pad; `held`: it has not arrived yet (&herodelay), the pad stands empty, for `heldFor` seconds more.
      const heldFor = shownModel ? Math.max(0, ((arrivesAt.get(shownModel.id) ?? 0) - performance.now()) / 1000) : 0;
      return { ...hero, lens, gliding: glide !== null, arriving: arriving && !transit && !flightCamera, explode, pieces: shownModel?.pieces ?? 1, shown: shownModel?.id ?? null, held: craftHeld(), heldFor, stackTop: end(stackLow + explodedHeight(explode)), stackBase: end(stackLow) };
    },
    /** Frame a hero over the whole picture (the card renders): the menu is hidden and not updated meanwhile. */
    view: (h: { subject: HeroSubject; siteId?: string; padId?: string }) => {
      menuHidden = true;
      uiRoot.style.display = 'none';
      app.setScrim(null);
      glide = null;
      arriving = true;
      hero = { subject: h.subject, siteId: h.siteId ?? null, padId: h.padId ?? null, vehicleId: displayId, exploded: false, quiet: false, free: whole() };
    },
    /** The host ends the flight (finding 6): the camera rises back and the shell explains. */
    endFlight: (cause: FlightEnd['cause'], reason: string | null = null) => {
      const snap = app.snapshot();
      const vessel = snap.vessels.find((v) => v.id === snap.activeVesselId);
      shell.flightEnded({ cause, craftName: vessel?.name ?? null, reason });
    },
    /** What the vessel feature drew and passed over (its stats and status), and the snapshot's active vessel and its part count. */
    vessel: () => {
      const snap = app.snapshot();
      const v = snap.vessels.find((x) => x.id === snap.activeVesselId);
      return { feature: vesselFeature ? { status: vesselFeature.status?.(), stats: vesselFeature.stats } : null, active: v ? { id: v.id, vehicleId: v.vehicleId, parts: v.parts.length, crafts: v.crafts.length } : null };
    },
    transit: () => (transit ? { u: transit.u, holding: transit.holding, steps: transit.steps.slice(), acknowledged: transit.acknowledged, site: transit.request.site, pad: transit.request.pad } : null),
    /** The vessels the shell acknowledged a spawn for, in order, and the vessel that is flown now. */
    acknowledged: () => acknowledged.slice(),
    flown: () => flown,
    /** The last finished transit: per-frame steps and their bounds (m), frame times (ms), the exposure at the hand-over and now. */
    lastTransit: () =>
      lastTransit ? { steps: lastTransit.steps.slice(), bounds: lastTransit.bounds.slice(), frameMs: lastTransit.frameMs.slice(), handOverEv: lastTransit.handOverEv, handOverTarget: lastTransit.handOverTarget, secondsSince: lastTransit.handOverAt === null ? null : (performance.now() - lastTransit.handOverAt) / 1000, evNow: ev(), site: lastTransit.request.site, pad: lastTransit.request.pad, vehicleId: lastTransit.request.vehicleId, startView: lastTransit.startView } : null,
    /** Measure the page without the menu (the CDP A/B): the shell is not updated and its DOM is hidden; the scene is unchanged. */
    setMenuHidden: (on: boolean) => {
      menuHidden = on;
      uiRoot.style.display = on ? 'none' : '';
    },
    releaseHangar: () => {
      if (!hangarStep) return;
      hangarStep.done = 1;
      hangarStep.finished = true;
    },
    resetClock: () => (t0 = performance.now()),
    /** The input system's context (the shell's intent switches it) and the key codes it holds. */
    input: () => ({ context: input.context, held: input.heldCodes() }),
    /** The identity fixture (its count of callsign checks, a check that fails once) and the quality profile the renderer has in force. */
    identity,
    quality: () => app.renderer.core.quality.profile(),
    /** Change what the menu's camera asks of the exposure and how it frames a pad by night (see Tuning); returns the values in force. */
    tune,
    /** The sun's elevation at a site's first pad (or at a pad), deg, and whether the menu treats it as night. */
    sun: (siteId?: string, padId?: string) => {
      const s = siteOf(siteId ?? null);
      return { elevationDeg: sunElevation(s, padId), night: isNight(s, padId) };
    },
  };
  app.testApi.markReady(true);
}

type Q = { x: number; y: number; z: number; w: number };
function slerp(a: Q, b: Q, t: number): Q {
  let d = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w;
  const s = d < 0 ? -1 : 1;
  d = Math.abs(d);
  if (d > 0.9995) return { x: a.x + (s * b.x - a.x) * t, y: a.y + (s * b.y - a.y) * t, z: a.z + (s * b.z - a.z) * t, w: a.w + (s * b.w - a.w) * t };
  const th = Math.acos(d);
  const ka = Math.sin((1 - t) * th) / Math.sin(th);
  const kb = (s * Math.sin(t * th)) / Math.sin(th);
  return { x: ka * a.x + kb * b.x, y: ka * a.y + kb * b.y, z: ka * a.z + kb * b.z, w: ka * a.w + kb * b.w };
}

/** Between two unit directions along the great circle (a plain mix passes through the globe for directions far apart). */
function slerpDir(a: Vec3, b: Vec3, t: number): Vec3 {
  const d = Math.min(1, Math.max(-1, v3.dot(a, b)));
  const th = Math.acos(d);
  if (th < 1e-4) return v3.lerp(a, b, t);
  if (Math.PI - th < 1e-3) {
    // Opposite points: any great circle will do; take the one through an orthogonal direction.
    const mid = v3.normalize(v3.anyOrthogonal(a));
    return t < 0.5 ? slerpDir(a, mid, t * 2) : slerpDir(mid, b, t * 2 - 1);
  }
  return v3.add(v3.scale(a, Math.sin((1 - t) * th) / Math.sin(th)), v3.scale(b, Math.sin(t * th) / Math.sin(th)));
}

boot().catch((err: unknown) => {
  const t = (window as unknown as { __test?: { reportError(m: string): void; markReady?(ok: boolean): void } }).__test;
  t?.reportError(err instanceof Error ? (err.stack ?? err.message) : String(err));
});
