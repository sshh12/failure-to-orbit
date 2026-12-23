/**
 * The governor where the device has no timestamp queries: driven by the time between frames.
 *
 * An interval says little: a display shows a frame at its next refresh, so any load under the refresh period looks
 * alike and a load just over it looks like twice as much. So the governor is given one of three answers, not a time:
 * LATE (trim: a step or so over the pressure line, more only by what the interval proves), ON TIME (a step up may be
 * tried; the governor waits longer after each one that fails) and UNSURE (between its two lines: nothing moves), for
 * as long as the frames since the last change are too few to tell.
 *
 * Two things that make frames late are not the GPU's load, and trimming would only spoil the picture. One is a main
 * thread that takes most of the interval. The other is a display or a browser that shows fewer frames than the
 * target (50 Hz, a power saver): its intervals are late and all alike, as a steady load's may be too. A TRIAL tells
 * the two apart: the governor goes to its floor for a third of a second. If the frames come no sooner, the GPU was not
 * what held them: the picture is given back at once and their period is the page's own from then on.
 */
import { GOVERNOR_FRAME_SHARE } from '../quality';
import { governorStep, type GovernorConfig, type GovernorState } from './governor';

/** Frames a verdict is read from. */
const WINDOW = 30;
/** Late frames among them that say the frame is over its time. */
const LATE_FRAMES = 6;
/** Late frames in a row, all alike, before a trial; more of them once the page has shown that its frames can be on time. */
const ALIKE_FRAMES = 12;
const ALIKE_FRAMES_KEPT = 60;
/** How alike: this share of them within this fraction of their median. */
const ALIKE_SHARE = 0.8;
const ALIKE_WITHIN = 0.12;
/** Frames of a trial: those still in flight when it starts, then those that are judged. */
const TRIAL_LEAD = 6;
const TRIAL_FRAMES = 12;
/** Frames from one trial to the next: a load that stays late has had its answer. */
const TRIAL_AGAIN = 600;
/** Frames that come in under this share of a period come sooner. */
const SOONER = 0.9;
/** A longer gap is a hidden page or a stall, unless as many as GAPS follow one another: then it is how long frames take. */
const LONGEST_MS = 250;
const GAPS = 3;
/** How far over the pressure line a late frame is said to be: about one step of the governor. */
const STEP_OVER = 1.15;

const median = (a: readonly number[]): number => [...a].sort((x, y) => x - y)[a.length >> 1]!;

const push = (a: number[], x: number, most: number): void => {
  a.push(x);
  if (a.length > most) a.shift();
};

type Scales = Pick<GovernorState, 'qualityScale' | 'renderScale'>;

export class FrameIntervals {
  /** Since the scales last changed. */
  private intervals: number[] = [];
  private cpu: number[] = [];
  private scales = '';
  /** Whatever the scales were. */
  private recent: number[] = [];
  private gaps = 0;
  /** The page's own period where it was found to be longer than the target's, ms (0: not known to be). */
  private pageMs = 0;
  /** The page has shown that its frames can come at the period they are judged by. */
  private kept = false;
  /** The scales when frames were last on time, which is what a trial may give back. */
  private good: Scales | null = null;
  private trial: { left: number; lateMs: number; from: Scales; seen: number[] } | null = null;
  private trialIn = 0;

  /** The governor's next state: `intervalMs` since the frame before, `cpuMs` the main thread's part of it. */
  step(s: GovernorState, intervalMs: number, cpuMs: number, cfg: GovernorConfig): GovernorState {
    this.good ??= s;
    if (this.trialIn > 0) this.trialIn--;
    if (intervalMs > LONGEST_MS) this.gaps++;
    else this.gaps = 0;
    const counts = intervalMs > 0 && (this.gaps === 0 || this.gaps >= GAPS);
    const targetMs = cfg.budgetMs / GOVERNOR_FRAME_SHARE;
    if (this.trial) return this.tryFloor(this.trial, s, counts ? intervalMs : null, targetMs, cfg);
    const scales = `${s.qualityScale}/${s.renderScale}`;
    if (scales !== this.scales) {
      this.scales = scales;
      this.intervals = [];
      this.cpu = [];
    }
    if (!counts) return governorStep(s, unsure(cfg), cfg);
    push(this.intervals, intervalMs, WINDOW);
    push(this.cpu, cpuMs, WINDOW);
    push(this.recent, intervalMs, ALIKE_FRAMES_KEPT);
    const full = this.intervals.length === WINDOW;
    const mid = median(this.intervals);
    if (full && mid < SOONER * this.pageMs) {
      this.pageMs = 0;
      this.intervals = [];
      this.cpu = [];
      this.recent = [];
      return governorStep(s, unsure(cfg), cfg);
    }
    const period = Math.max(targetMs, this.pageMs);

    const mainThread = median(this.cpu) > 0.7 * mid;
    const alikeMs = this.alike(period);
    if (alikeMs > 0 && !mainThread && this.trialIn === 0) {
      this.trial = { left: TRIAL_LEAD + TRIAL_FRAMES, lateMs: alikeMs, from: s, seen: [] };
      return atScales(s, floorOf(cfg));
    }
    // (A page that has not shown yet what it can do is not trimmed before a trial could be due.)
    if (!this.kept && this.trialIn === 0 && this.recent.length < ALIKE_FRAMES) return governorStep(s, unsure(cfg), cfg);
    const late = this.intervals.filter((ms) => ms > 1.5 * period).length;
    if (late >= LATE_FRAMES || (full && mid > 1.1 * period)) {
      // (A frame shown n periods after the last one took more than n - 1 of them.)
      return governorStep(s, mainThread ? unsure(cfg) : cfg.budgetMs * cfg.pressure * Math.max(STEP_OVER, (mid - period) / period), cfg);
    }
    if (!full) return governorStep(s, unsure(cfg), cfg);
    this.good = s;
    this.kept = true;
    return governorStep(s, 0.5 * cfg.budgetMs * cfg.share, cfg);
  }

  /** The length of the last frames where they are late and all alike, ms (0: they are not). */
  private alike(period: number): number {
    const last = this.recent.slice(this.kept ? 0 : -ALIKE_FRAMES);
    if (last.length < (this.kept ? ALIKE_FRAMES_KEPT : ALIKE_FRAMES)) return 0;
    const mid = median(last);
    if (mid <= 1.1 * period) return 0;
    return last.filter((ms) => Math.abs(ms - mid) <= ALIKE_WITHIN * mid).length >= ALIKE_SHARE * last.length ? mid : 0;
  }

  private tryFloor(trial: NonNullable<typeof this.trial>, s: GovernorState, intervalMs: number | null, targetMs: number, cfg: GovernorConfig): GovernorState {
    const floor = floorOf(cfg);
    if (intervalMs === null) return atScales(s, floor);
    if (--trial.left < TRIAL_FRAMES) trial.seen.push(intervalMs);
    if (trial.left > 0) return atScales(s, floor);
    this.trial = null;
    this.trialIn = TRIAL_AGAIN;
    this.kept = true;
    this.recent = [];
    const mid = median(trial.seen);
    // (A load, and one the governor can trim: from where it was.)
    if (mid <= 1.1 * targetMs) return atScales(s, trial.from);
    // The page's frames come no sooner than this. The picture stays at the floor only if that has made them sooner.
    this.pageMs = mid;
    return atScales(s, mid < SOONER * trial.lateMs ? floor : this.good!);
  }
}

const unsure = (cfg: GovernorConfig): number => (cfg.budgetMs * (cfg.pressure + cfg.share)) / 2;
const floorOf = (cfg: GovernorConfig): Scales => ({ qualityScale: cfg.qualityMin, renderScale: cfg.renderScaleMin });
/** The governor at other scales, as if it had stood there: no measurement, wait or failed step behind it. */
const atScales = (s: GovernorState, to: Scales): GovernorState => ({ ...s, qualityScale: to.qualityScale, renderScale: to.renderScale, cooldown: 0, smoothedMs: 0, sinceRaise: Number.MAX_SAFE_INTEGER, retryIn: 0, retrySpan: 0 });
