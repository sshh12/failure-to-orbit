/**
 * THE CHANGE OF HERO IS A CROSS-FADE OF THE STAGE, NEVER A CUT (the lead's word on request app-integration-41).
 *
 * The menu's stage changes in one frame where something it was waiting for arrives: the turntable's craft (the
 * camera comes from the planet, where it waits while the craft's ground is on its way, to the craft on its pad), a
 * craft swapped on the turntable for another, the ground of a site or a pad. The shell's DOM lies over the canvas
 * and cannot hold the canvas's frames; this host can: while a change is pending, every frame is KEPT once it is
 * drawn (a copy of the canvas, taken in the frame's own task while it is the canvas's current picture, into a 2D
 * canvas laid between the scene and the shell), and in the frame that changed the stage the kept frame - the one
 * before the change - is shown over it and blended away over `seconds` (the compositor's animation of its opacity).
 * The kept frame and the changed one are presented together: the stage is never seen to cut.
 *
 * Nothing is copied while no change is pending (the menu says so: `MenuHost.stageMayChange`), and the overlay is
 * hidden and takes no pointer.
 *
 * THE COVER (builder 7; the turntable's arrival on a cold page, menuScene.ts `stageHeld`): the kept frame may also be HELD
 * over the canvas at full opacity for as long as the menu says, while the frames drawn under it go to a stage that is
 * still arriving (the camera at the turntable, where alone the terrain loads the ground of its view); `begin` then
 * blends the held frame away as it does any kept frame.
 */

export interface StageFadeStats {
  /** Frames kept (copies of the canvas) and fades begun since the page began. */
  kept: number;
  fades: number;
  /** True while a fade runs. */
  fading: boolean;
  /** Covers held since the page began (`hold`), and whether the kept frame is held over the canvas now. */
  holds: number;
  holding: boolean;
}

export interface StageFade {
  /** Keep the frame just drawn; call in the frame's own task, AFTER it is drawn (before, the canvas reads empty). */
  keep(): void;
  /**
   * The frame just drawn goes to a stage that is not to be seen yet: the kept frame is shown over it at full opacity
   * (from the first call on, until `begin` or `idle`); nothing more is kept meanwhile. False when nothing was kept.
   */
  hold(): boolean;
  /** The frame just drawn changed the stage: the kept frame (the one before it) is laid over it and blended away. False when nothing was kept. */
  begin(): boolean;
  /** No change is pending: what was kept is let go (no copy is made until the next `keep`). */
  idle(): void;
  stats(): StageFadeStats;
  /** The mean luma (0..255) of the frame kept last, sampled small (a test's check that the copy holds the picture); null when none is kept. */
  keptLuma(): number | null;
  dispose(): void;
}

/** `over`: the canvas the kept frame is laid over; `drawn`: the one on the screen (one under it, once the renderer has changed). */
export function createStageFade(over: HTMLCanvasElement, drawn: () => HTMLCanvasElement, opts: { seconds: number }): StageFade {
  const overlay = document.createElement('canvas');
  overlay.setAttribute('aria-hidden', 'true');
  overlay.dataset['stageFade'] = '';
  Object.assign(overlay.style, { position: 'fixed', inset: '0', width: '100vw', height: '100vh', display: 'block', pointerEvents: 'none', opacity: '0', visibility: 'hidden' });
  over.insertAdjacentElement('afterend', overlay);
  const ctx = overlay.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('stageFade: the browser gives no 2D context for the stage\'s cross-fade');
  let held = false;
  let animation: Animation | null = null;
  const stats: StageFadeStats = { kept: 0, fades: 0, fading: false, holds: 0, holding: false };

  return {
    keep() {
      // (A fade under way, or a cover, shows the kept frame: it is not written over until the fade is done.)
      if (stats.fading || stats.holding) return;
      const canvas = drawn();
      if (overlay.width !== canvas.width || overlay.height !== canvas.height) {
        overlay.width = canvas.width;
        overlay.height = canvas.height;
      }
      ctx.drawImage(canvas, 0, 0, overlay.width, overlay.height);
      held = true;
      stats.kept++;
    },
    hold() {
      if (!held || stats.fading) return false;
      if (!stats.holding) {
        stats.holding = true;
        stats.holds++;
        animation?.cancel();
        animation = null;
        overlay.style.opacity = '1';
        overlay.style.visibility = 'visible';
      }
      return true;
    },
    begin() {
      if (!held || stats.fading) return false;
      held = false;
      stats.holding = false;
      stats.fades++;
      stats.fading = true;
      overlay.style.visibility = 'visible';
      animation?.cancel();
      animation = overlay.animate([{ opacity: 1 }, { opacity: 0 }], { duration: opts.seconds * 1000, easing: 'ease-in-out', fill: 'forwards' });
      const done = (): void => {
        stats.fading = false;
        overlay.style.visibility = 'hidden';
        overlay.style.opacity = '0';
      };
      animation.finished.then(done, done);
      return true;
    },
    idle() {
      held = false;
      // (A cover is ended by `begin`; one left without it is taken away at once rather than left over the stage.)
      if (stats.holding) {
        stats.holding = false;
        overlay.style.visibility = 'hidden';
        overlay.style.opacity = '0';
      }
    },
    stats: () => ({ ...stats }),
    keptLuma() {
      if (!held && !stats.fading) return null;
      const probe = document.createElement('canvas');
      probe.width = 32;
      probe.height = 18;
      const p = probe.getContext('2d', { willReadFrequently: true });
      if (!p) return null;
      p.drawImage(overlay, 0, 0, probe.width, probe.height);
      const d = p.getImageData(0, 0, probe.width, probe.height).data;
      let sum = 0;
      for (let i = 0; i < d.length; i += 4) sum += 0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]!;
      return sum / (d.length / 4);
    },
    dispose() {
      animation?.cancel();
      overlay.remove();
    },
  };
}
