/**
 * WHEN THE PICTURE AT THE START IS FINAL. The frame loop runs under the loading screen from the moment every part exists,
 * with the simulation held; the screen goes when nothing is pending any more for SETTLE_FRAMES frames: every feature idle
 * (the tiles the camera's selection wants resident, nothing fading, sky data and probe in place, tables built, textures
 * loaded), no shader module compiling, no ground load of the simulation outstanding, the exposure at its target.
 *
 * On the menu path the picture is the title's, over which the player may already go on: it is final when what the menu's
 * view needs is in, and what still arrives behind it is not waited for.
 */
import type { RenderFeature } from '@/core/contracts/render';
import { followedVesselOf } from '@/core/access/snapshotAccess';
import type { GameScene } from '../gamePart';
import type { StepProgress } from '../loading';
import type { PicturePart } from '../picture';
import type { StagedStart } from '../stagedStart';
import { keyPipeline } from '../startStages';

/** Consecutive frames with nothing pending before the loading screen fades (a stable picture, not one lucky frame). */
const SETTLE_FRAMES = 12;
/** The exposure counts as settled within this many EV of the meter's target... */
const EXPOSURE_SETTLED_EV = 0.25;
/**
 * ...or, further off, once it no longer moves towards it faster than this, EV per second: the eye-like dark
 * adaptation of the renderer is the camera's behaviour, not loading, and an exposure that stands still (an override, a
 * floor) must never hold the screen.
 */
const EXPOSURE_MOVING_EV_PER_S = 0.3;
/** Tile uploads per frame while the loading screen is up (tiles, ms): nobody sees those frames, so the terrain's own budget is lifted and put back at the reveal. */
const LOADING_UPLOAD_BUDGET = { tiles: 64, ms: 12 };
/** Words for the render packages on the loading screen. */
const PACKAGE_LABEL: Record<string, string> = { terrain: 'terrain', vehicle: 'vehicle and site', ocean: 'ocean', sky: 'sky', atmosphere: 'atmosphere and clouds', vfx: 'effects', cockpit: 'cockpit', map: 'map view' };

const count = (n: number): string => Math.round(n).toLocaleString('en-US');

/** A feature in the loading screen's words. */
export const featureWords = (picture: PicturePart, id: string): string => PACKAGE_LABEL[picture.features.packageOf[id] ?? ''] ?? id;

export interface FirstPicture {
  /** After a frame under the loading screen was drawn: tell its steps, and uncover the picture when it is final. */
  frame(realDt: number): void;
}

/** `final`: the picture stands, right after the screen has begun to fade. */
export function createFirstPicture(g: GameScene, starts: StagedStart, final: () => void): FirstPicture {
  const { loading } = g.deps;
  const { picture, sim } = g;
  let settled = 0;
  let lastEv100 = Number.NaN;
  /**
   * What the camera's selection of the body in view wants and has (tiles, and the deepest level wanted / complete), the
   * stream's counters, and the deepest resident tile under the vehicle.
   */
  const ground = { wanted: 0, resident: 0, wantedLevel: 0, residentLevel: 0, queued: 0, baking: 0, uploading: 0, deepestLevel: 0, levelUnderVehicle: null as number | null };

  const readGround = ({ features }: PicturePart): void => {
    const { debug } = features.terrain;
    const t = debug.stats();
    const s = g.snapshot();
    const active = followedVesselOf(s);
    // (The menu's universe has no craft before a launch: its view is of the sites' own body.)
    const viewBody = active?.bodyId ?? (g.menu ? g.homeBodies[0] : undefined);
    const res = viewBody !== undefined ? debug.residency(viewBody) : null;
    ground.wanted = res ? res.wanted.reduce((a, n) => a + n, 0) : 0;
    ground.resident = res ? res.resident.reduce((a, n) => a + n, 0) : 0;
    ground.wantedLevel = res?.wantedLevel ?? 0;
    ground.residentLevel = Math.max(0, res?.residentLevel ?? 0);
    ground.queued = t.stream.queued;
    ground.baking = t.stream.loading;
    ground.uploading = t.stream.uploading;
    ground.deepestLevel = (viewBody !== undefined ? t.bodies[viewBody]?.deepestLevel : undefined) ?? 0;
    const r = s.readouts;
    ground.levelUnderVehicle = active ? (debug.readyTileAt(active.bodyId, (r.latitude * 180) / Math.PI, (r.longitude * 180) / Math.PI)?.level ?? null) : null;
  };

  const groundProgress = (): StepProgress => {
    const parts = [ground.queued > 0 ? `${count(ground.queued)} queued` : '', ground.baking > 0 ? `${count(ground.baking)} baking` : '', ground.uploading > 0 ? `${count(ground.uploading)} uploading` : ''].filter((x) => x !== '');
    return { detail: `level ${ground.residentLevel} of ${ground.wantedLevel} · ${parts.length > 0 ? parts.join(', ') : 'tiles of the view resident'}`, done: ground.resident, total: ground.wanted };
  };

  if (picture) {
    const { features, work } = picture;
    loading.watch('sky', () => {
      const st = features.sky.status();
      const parts = [st.starsLoaded, st.milkyWayLoaded, features.sky.probe().completed >= 1];
      const words = ['star catalogue', st.milkyWayLoaded ? `Milky Way cube (${st.milkyWayFaceSize} px faces)` : 'Milky Way cube', 'light probe'];
      const next = parts.findIndex((x) => !x);
      return { detail: next < 0 ? words.join(', ') : words[next]!, done: parts.filter(Boolean).length, total: parts.length };
    });
    // (The tables and the noise as one flag each, the coverage maps as loaded / total: the feature counts nothing inside them.)
    loading.watch('atmosphere', () => {
      const a = features.atmosphere.status();
      const done = (a.tablesReady ? 1 : 0) + (a.noiseReady ? 1 : 0) + a.coverage.loaded;
      const detail = !a.tablesReady ? 'scattering tables' : !a.noiseReady ? 'cloud noise' : a.coverage.loaded < a.coverage.total ? 'cloud coverage maps' : 'scattering tables, cloud noise, coverage maps';
      return { detail, done, total: 2 + a.coverage.total };
    });
    loading.watch('terrain', groundProgress);
    loading.watch('models', () => {
      const l = work.meshes.loads();
      return { detail: 'textures loaded', done: l.total - l.pending, total: l.total };
    });
    features.terrain.debug.setUploadBudget(LOADING_UPLOAD_BUDGET.tiles, LOADING_UPLOAD_BUDGET.ms);
  }

  /** Update the steps and return the names of what is still pending for the view to be final. */
  const viewPending = (realDt: number): string[] => {
    const out: string[] = [];
    if (!picture) return sim.terrainPending() !== null ? ['simulation terrain'] : out;
    const { features, work } = picture;
    readGround(picture);
    // (A feature that has not started yet is not idle, and is not asked.)
    const idle = (f: RenderFeature): boolean => starts.started(f.id) && (f.isIdle === undefined || f.isIdle());
    // THE TITLE'S PICTURE IS FINAL WHEN THE MENU'S DATA IS IN, not when every feature is idle: the shaders, the star
    // catalogue and the light probe, the air, the clouds, the tiles the view from the menu's orbit wants. NOT the home
    // bodies' heights (what stands on a body waits for them itself), NOT the Milky Way's faces (nothing of them shows on
    // the sunlit planet), not the craft's, the pads' and the cockpit's textures (the turntable and the transit have gates
    // of their own), not the level the terrain loads ahead of the view. What still arrives is in the reveal's record.
    const menuPath = g.menu !== null;
    const compiling = menuPath ? work.shaders.compilingOnly(keyPipeline) : work.shaders.pendingCompilations() > 0;

    const notStarted = starts.starting();
    if (notStarted.length > 0) out.push(`the start of ${notStarted.map((id) => featureWords(picture, id)).filter((name, i, all) => all.indexOf(name) === i).join(', ')}`);
    else if (!compiling) loading.finish('pipelines', { detail: `render core and ${features.list.length} features · shader modules compiled` });
    else out.push('shaders');

    loading.begin('sky');
    if (idle(features.sky)) loading.finish('sky');
    else if (menuPath && features.sky.status().starsLoaded && features.sky.probe().completed >= 1) loading.finish('sky', { detail: 'star catalogue, light probe; the Milky Way is still arriving' });
    else out.push('sky');

    loading.begin('atmosphere');
    // (Menu path: the cloud layer draws from a map's reduced cover while the full map is on its way, `coverage.refining`.)
    const air = features.atmosphere.status();
    const airForTheKey = menuPath && air.tablesReady && air.noiseReady && air.coverage.loaded >= air.coverage.total;
    if ((idle(features.atmosphere) || airForTheKey) && (menuPath || idle(features.ocean))) loading.finish('atmosphere', airForTheKey && air.coverage.refining > 0 ? { detail: 'scattering tables, cloud noise, the cloud cover; the full cloud map is still arriving' } : undefined);
    else out.push('atmosphere');

    loading.begin('models');
    if (work.meshes.isIdle() && idle(features.vessels) && idle(features.site) && idle(features.cockpit)) loading.finish('models');
    else if (!menuPath) out.push('models');

    loading.begin('terrain');
    // (The menu's view: every tile it wants is resident; `isIdle` also waits for the level loaded ahead.)
    if (idle(features.terrain) || (menuPath && ground.wanted > 0 && ground.residentLevel >= ground.wantedLevel && ground.resident >= ground.wanted)) loading.finish('terrain');
    else out.push('terrain');
    if (sim.terrainPending() !== null) out.push('simulation terrain');
    if (g.embodiment && !g.embodiment.rest().atRest) out.push('camera');
    if (loading.state('audio') !== 'done') out.push('sound');

    // Anything a step above does not name (effects, map) and anything that became busy again after its step.
    const judged: readonly RenderFeature[] = [features.sky, features.atmosphere, features.ocean, features.terrain, features.vessels, features.site, features.cockpit];
    for (const f of features.list) {
      if (!starts.started(f.id) || idle(f)) continue;
      // (Menu path: those named above are judged there by what the menu needs of them.)
      if (menuPath && judged.includes(f)) continue;
      const name = featureWords(picture, f.id);
      if (!out.some((x) => name.startsWith(x) || (x === 'models' && (name === 'vehicle and site' || name === 'cockpit')))) out.push(name);
    }
    const e = picture.renderer.exposureInfo();
    const evRate = realDt > 0 && !Number.isNaN(lastEv100) ? Math.abs(e.ev100 - lastEv100) / realDt : Number.POSITIVE_INFINITY;
    lastEv100 = e.ev100;
    if (e.override === null && Math.abs(e.ev100 - e.targetEv100) > EXPOSURE_SETTLED_EV && evRate > EXPOSURE_MOVING_EV_PER_S) out.push('exposure');
    return out;
  };

  return {
    frame(realDt) {
      const { menu } = g;
      const pending = viewPending(realDt);
      settled = pending.length === 0 ? settled + 1 : 0;
      if (pending.length === 0 || loading.state('view') !== 'waiting') {
        loading.begin('view');
        loading.update('view', { detail: pending.length === 0 ? 'consecutive frames with nothing pending' : `waiting for ${pending.join(', ')}`, done: Math.min(settled, SETTLE_FRAMES), total: SETTLE_FRAMES });
      }
      loading.refresh();
      // (A player who has gone on from the title: its picture is nobody's any more, and what the page did for it alone ends.)
      const left = menu?.leftTitle ?? false;
      if (settled < SETTLE_FRAMES && !left) return;
      if (menu && !menu.opened && !left) {
        // The view at the home pad's bearing is final, so the menu's camera comes round to the menu's framing; the title's
        // view is final when the scene has settled there as well.
        menu.viewSettled();
        settled = 0;
        return;
      }
      const e = picture?.renderer.exposureInfo();
      picture?.features.terrain.debug.setUploadBudget(picture.uploadBudget.tiles, picture.uploadBudget.ms);
      // (Menu path: a step whose rest arrives behind the picture is over as a step of the boot.)
      if (menu) loading.finish('models', { detail: picture?.work.meshes.isIdle() === false ? 'the craft and the pads are still arriving' : 'textures loaded' });
      loading.finish('view', { detail: 'the view is final' });
      loading.reveal({ frame: g.frames, busy: picture?.busy(starts.started) ?? [], terrain: { ...ground }, ev100: e?.ev100 ?? 0, targetEv100: e?.targetEv100 ?? 0, settledFrames: settled });
      final();
    },
  };
}
