/**
 * THE LITE RENDERER'S PACE. No phone tells a page how long its graphics card works, so what is read is the time between two
 * frames and the time the page's own script takes in one. Too slow: one step down of what is drawn. Fast for a while: one step up
 * again, but a step that proved too much is not tried again for minutes, so that the picture does not go up and down.
 *
 * A device that warms up slows down before a frame is missed: when frames or script take a fifth longer than in its best minute,
 * for a minute and with as much to draw, a step is taken ahead of the stutter. A browser that saves power gives thirty frames a
 * second whatever is drawn: that is a pace of its own, not a load to take away from. So is a display whose beat allows no pace
 * nearer to the one wanted.
 */
export interface LiteLoad {
  /** Pixels of the scene, millions. */
  megapixels: number;
  lamps: number;
  /** Frames a second, at most. */
  hz: 30 | 60;
}

export interface GovernorLimits extends LiteLoad {
  leastMegapixels: number;
}

export interface GovernedFrame {
  /** The page's clock, ms. */
  now: number;
  /** Since the frame before it, and the page's script in it, ms. */
  intervalMs: number;
  /** The least the display allows between two frames at the pace of `load`, ms. */
  leastMs: number;
  scriptMs: number;
  /** Triangles drawn: the measure of what there was to draw. */
  triangles: number;
}

export interface LiteGovernor {
  readonly load: LiteLoad;
  /** Steps taken down from what the device's class begins with. */
  readonly steps: number;
  /** Nothing is left to take away and it is still too slow. */
  readonly atFloor: boolean;
  /** The browser gives thirty frames a second and no more. */
  readonly saving: boolean;
  /** True when `load` is another from here on. */
  frame(f: GovernedFrame): boolean;
}

/** Frames are judged over so long, ms, and this many of them at least. */
const WINDOW_MS = 2000;
const LEAST_FRAMES = 12;
/** A frame this long is a page that was away or a chunk that arrived, not a load, ms. */
const GAP_MS = 400;
const SLOW = 1.25;
const SLOW_WINDOWS = 2;
const FAST = 1.1;
const FAST_WINDOWS = 10;
/** A step up is taken only while the script leaves this share of a frame free. */
const FAST_SCRIPT = 0.5;
const NOT_AGAIN_MS = 5 * 60_000;
const PIXEL_STEP = 0.8;
const LAMP_STEPS = [0.5];

const WARMER = 1.2;
const MINUTE_WINDOWS = 30;
/** Two minutes had as much to draw when their triangles are this near each other. */
const SAME_LOAD = 1.15;

/** The frames of a browser that saves power, and the script that shows the page is not the reason, ms. */
const SAVING_MS = [31, 36] as const;
const SAVING_SCRIPT_MS = 10;

const median = (values: readonly number[]): number => {
  const s = [...values].sort((a, b) => a - b);
  return s[s.length >> 1] ?? 0;
};

/** What is drawn after 0, 1, 2 ... steps down: fewer pixels, fewer lamps, half the frames. */
export function stepsOf(o: GovernorLimits): LiteLoad[] {
  const steps: LiteLoad[] = [{ megapixels: o.megapixels, lamps: o.lamps, hz: o.hz }];
  const down = (change: Partial<LiteLoad>): void => void steps.push({ ...steps[steps.length - 1]!, ...change });
  for (let mp = o.megapixels * PIXEL_STEP; ; mp *= PIXEL_STEP) {
    if (mp <= o.leastMegapixels) {
      if (o.leastMegapixels < o.megapixels) down({ megapixels: o.leastMegapixels });
      break;
    }
    down({ megapixels: mp });
  }
  for (const share of LAMP_STEPS) down({ lamps: Math.round(o.lamps * share) });
  if (o.hz === 60) down({ hz: 30 });
  return steps;
}

export function createLiteGovernor(limits: GovernorLimits): LiteGovernor {
  const steps = stepsOf(limits);
  let at = 0;
  let slow = 0;
  let fast = 0;
  let atFloor = false;
  let saving = false;
  /** One step was taken to find out whether the browser saves power: back to this one if it does. */
  let trying: number | null = null;
  /** When each step proved too much. */
  const failed = new Map<number, number>();

  let from: number | null = null;
  let least = 0;
  let intervals: number[] = [];
  let scripts: number[] = [];
  let triangles: number[] = [];

  let minute: { interval: number; script: number; triangles: number }[] = [];
  let best: { interval: number; script: number; triangles: number; step: number } | null = null;

  const go = (to: number): boolean => {
    at = to;
    slow = 0;
    fast = 0;
    atFloor = false;
    minute = [];
    return true;
  };
  const down = (now: number): boolean => {
    if (at >= steps.length - 1) {
      atFloor = true;
      return false;
    }
    failed.set(at, now);
    return go(at + 1);
  };

  const judge = (now: number): boolean => {
    const interval = median(intervals);
    const script = median(scripts);
    const drawn = median(triangles);
    const looksSaving = interval >= SAVING_MS[0] && interval <= SAVING_MS[1] && script < SAVING_SCRIPT_MS;
    if (saving && interval < SAVING_MS[0] * 0.8) saving = false;
    const target = Math.max(1000 / (saving ? 30 : steps[at]!.hz), least);

    if (interval > target * SLOW) {
      fast = 0;
      if (++slow < SLOW_WINDOWS) return false;
      if (trying !== null && looksSaving) {
        // (Fewer pixels changed nothing: it is the browser that gives no more.)
        const back = trying;
        trying = null;
        saving = true;
        failed.delete(back);
        return go(back);
      }
      trying = looksSaving && at < steps.length - 1 ? at : null;
      return down(now);
    }
    slow = 0;
    atFloor = false;
    trying = null;

    // A device that warms up: its last minute against its best one of as much to draw.
    minute.push({ interval, script, triangles: drawn });
    if (minute.length >= MINUTE_WINDOWS) {
      const m = { interval: median(minute.map((x) => x.interval)), script: median(minute.map((x) => x.script)), triangles: median(minute.map((x) => x.triangles)), step: at };
      minute = [];
      const alike = best !== null && best.step === at && Math.max(m.triangles, best.triangles) <= Math.max(1, Math.min(m.triangles, best.triangles)) * SAME_LOAD;
      if (alike && (m.interval > best!.interval * WARMER || (m.script > best!.script * WARMER && m.script > target * 0.25))) {
        best = null;
        return down(now);
      }
      if (!alike || m.script < best!.script) best = m;
    }

    if (at === 0 || interval > target * FAST || script > target * FAST_SCRIPT) {
      fast = 0;
      return false;
    }
    if (++fast < FAST_WINDOWS) return false;
    const tried = failed.get(at - 1);
    if (tried !== undefined && now - tried < NOT_AGAIN_MS) return false;
    return go(at - 1);
  };

  return {
    get load() {
      return steps[at]!;
    },
    get steps() {
      return at;
    },
    get atFloor() {
      return atFloor;
    },
    get saving() {
      return saving;
    },
    frame({ now, intervalMs, leastMs, scriptMs, triangles: drawn }) {
      least = leastMs;
      if (intervalMs > GAP_MS || from === null) {
        from = now;
        intervals = [];
        scripts = [];
        triangles = [];
        return false;
      }
      intervals.push(intervalMs);
      scripts.push(scriptMs);
      triangles.push(drawn);
      if (now - from < WINDOW_MS || intervals.length < LEAST_FRAMES) return false;
      const changed = judge(now);
      from = now;
      intervals = [];
      scripts = [];
      triangles = [];
      return changed;
    },
  };
}
