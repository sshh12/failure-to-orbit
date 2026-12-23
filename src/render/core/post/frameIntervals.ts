/**
 * The governor's load where the device has no timestamp queries: read from the time between frames.
 *
 * An interval says little: a display shows a frame at its next refresh, so any load under the refresh period looks
 * alike and a load just over it looks like twice as much. So this gives the governor one of three answers, not a
 * time: LATE (trim: a step or so over the pressure line, more only by what the interval proves), ON TIME (a step up
 * may be tried; the governor waits longer after each one that fails) and UNSURE (between its two lines: nothing
 * moves), for as long as the frames since the last change are too few to tell.
 *
 * Two things that make frames late are not the GPU's load, and trimming would only spoil the picture: a main thread
 * that takes most of the interval, and a display or a browser that shows fewer frames than the target (a power
 * saver). The second is known by the governor being at its floor with the frames still as late: their period is the
 * page's from then on.
 */
import { GOVERNOR_FRAME_SHARE } from '../quality';
import type { GovernorConfig, GovernorState } from './governor';

/** Frames a verdict is read from. */
const WINDOW = 30;
/** Late frames among them that say the frame is over its time. */
const LATE_FRAMES = 6;
/** Frames at the floor, still late, after which the period is taken for the display's own. */
const FLOOR_FRAMES = 120;
/** A longer gap is a page that was hidden or a stall, not a frame. */
const LONGEST_MS = 250;
/** How far over the pressure line a late frame is said to be: about one step of the governor. */
const STEP_OVER = 1.15;

const median = (a: readonly number[]): number => [...a].sort((x, y) => x - y)[a.length >> 1]!;

export class FrameIntervals {
  private intervals: number[] = [];
  private cpu: number[] = [];
  private scales = '';
  private atFloor = 0;
  /** The display's own period where it was found to be longer than the target's, ms (0: not known to be). */
  private displayMs = 0;

  /**
   * The load to hand `governorStep` this frame, ms: `intervalMs` since the frame before, `cpuMs` the main thread's
   * part of it, `s` and `cfg` the governor as it stands.
   */
  load(intervalMs: number, cpuMs: number, s: GovernorState, cfg: GovernorConfig): number {
    const unsure = (cfg.budgetMs * (cfg.pressure + cfg.share)) / 2;
    const scales = `${s.qualityScale}/${s.renderScale}`;
    if (scales !== this.scales) {
      this.scales = scales;
      this.intervals = [];
      this.cpu = [];
      this.atFloor = 0;
    }
    if (intervalMs <= 0 || intervalMs > LONGEST_MS) return unsure;
    this.intervals.push(intervalMs);
    this.cpu.push(cpuMs);
    if (this.intervals.length > WINDOW) {
      this.intervals.shift();
      this.cpu.shift();
    }
    const targetMs = cfg.budgetMs / GOVERNOR_FRAME_SHARE;
    const mid = median(this.intervals);
    if (this.intervals.length === WINDOW && mid < 0.7 * this.displayMs) this.displayMs = 0;
    const period = Math.max(targetMs, this.displayMs);
    const late = this.intervals.filter((ms) => ms > 1.5 * period).length;
    if (late >= LATE_FRAMES || (this.intervals.length === WINDOW && mid > 1.1 * period)) {
      if (median(this.cpu) > 0.7 * mid) return unsure;
      if (s.qualityScale <= cfg.qualityMin + 1e-6 && s.renderScale <= cfg.renderScaleMin + 1e-6 && ++this.atFloor >= FLOOR_FRAMES) {
        this.displayMs = mid;
        this.atFloor = 0;
      }
      // (A frame shown n periods after the last one took more than n - 1 of them.)
      return cfg.budgetMs * cfg.pressure * Math.max(STEP_OVER, (mid - period) / period);
    }
    return this.intervals.length === WINDOW ? 0.5 * cfg.budgetMs * cfg.share : unsure;
  }
}
