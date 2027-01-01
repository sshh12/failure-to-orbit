/**
 * LOOKING ON WITHOUT FLYING: the scenes of the performance test (src/perf) and the calibration's shots, which are drawn in place
 * of the game's scene (calibration.ts); picture
 * stops, which hold the simulation in the frame a named moment of the flight is reached (pictureStops.ts); and the lens of
 * footage (cinema.ts). Nothing here writes simulation state.
 */
import type { ViewFrame } from '@/camera';
import type { CameraState } from '@/core/contracts/render';
import type { LocalSession } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import { createCinema, type Cinema } from './cinema';
import type { GameFrame, GamePart, GameScene } from './gamePart';
import { createPictureStops, type PictureStop, type PictureStopHit } from './pictureStops';

/** A scene that is drawn in place of the game's own, from a session and a camera of its own. */
export interface DrawnScene {
  readonly session: Pick<LocalSession, 'advance' | 'snapshot'>;
  view(snapshot: SimSnapshot, realDt: number): ViewFrame;
}

export interface Watching extends GamePart {
  /** The footage's lens; null where there are no rigs or no sky to set. */
  readonly cinema: Cinema | null;
  /** A shot has this frame: it was drawn, and the game's own scene is not. */
  shot(f: GameFrame): boolean;
  /** The stop the simulation is held at; null = running. */
  readonly stoppedAt: PictureStopHit | null;
  /** After the simulation has moved: a stop that is due holds it from the next frame on. */
  frame(f: GameFrame): void;
  /** Right before the game's view is drawn. */
  beforeRender(camera: CameraState): void;
  setPictureStops(stops: readonly PictureStop[]): void;
  resume(): void;
  fired(): PictureStopHit[];
}

export function createWatching(g: GameScene): Watching {
  const { embodiment, picture } = g;
  const cinema = embodiment && picture ? createCinema(g.deps.settings, { chase: embodiment.chase, map: embodiment.map, sky: { get parts() { return g.picture!.features.sky.parts; } } }) : null;
  const stops = createPictureStops();
  let stoppedAt: PictureStopHit | null = null;
  return {
    cinema,
    shot(f) {
      const shot: DrawnScene | null = g.performance?.scene() ?? g.picture?.graphics?.calibration.runner.scene() ?? null;
      if (!shot || !g.picture || g.picture.blind) return false;
      // The universe's session is not advanced meanwhile (nobody is seated: a page in flight refuses the run), the menu's
      // camera rests, the sound is held; the shell's plate is ticked as in every frame.
      const { timings } = g;
      for (const stage of ['map', 'controls'] as const) timings.mark(stage);
      shot.session.advance(f.realDt);
      const flown = shot.session.snapshot();
      timings.mark('sim');
      const view = (g.view = shot.view(flown, f.realDt));
      timings.mark('views');
      timings.mark('hud');
      g.audio.update({ snapshot: flown, listener: view.listener, realDt: f.realDt, warpFactor: flown.warp.factor, paused: true });
      timings.mark('audio');
      g.picture.renderer.render(flown, view.camera, view.observers, f.realDt);
      timings.mark('render');
      g.menu?.update(f.realDt, false);
      timings.mark('shell');
      return true;
    },
    get stoppedAt() {
      return stoppedAt;
    },
    frame(f) {
      if (f.advancing) stoppedAt = stops.check(g.snapshot());
    },
    beforeRender: (camera) => cinema?.beforeRender(camera),
    setPictureStops: (list) => stops.set(list),
    resume() {
      stoppedAt = null;
    },
    fired: () => stops.fired(),
  };
}
