/**
 * GPU load governor + dynamic resolution. Pure state machine: unit-tested in vitest.
 *
 * TRIMMING, when the smoothed GPU time is over the pressure line (`pressure` x budget): first lower
 * FrameContext.qualityScale (features scale their march steps and particle counts with it), and only when
 * that is at its minimum lower the internal render resolution.
 *
 * RESTORING runs in the opposite order and by ONE RULE SHARED WITH THE CALIBRATION'S SOLVER (lead decision A
 * of the second fix round of capability-settings): a step up is made when the PREDICTED frame time after it
 * is at or under `share` x budget, the share of the budget the solver fills a profile to. The prediction is
 * the measured time scaled by the cost model the solver uses: by the ratio of the pixel counts to the power
 * `pixelExponent` for a resolution step, by the ratio of the quality scales to the power `qualityExponent`
 * for a quality step. So a profile the solver chose (predicted at or under the share at its own cap) is a
 * fixed point: whatever trimmed it, it comes back to its cap when the load is what the solver measured, and
 * nothing moves while the load sits between the two lines (a step up is only made where the model says the
 * frame stays under the share, which is under the pressure line).
 *
 * A model can be wrong for a machine. A step up that is followed by a trim within `retryWindow` frames has
 * FAILED: the next step up waits `retryFrames`, twice as long after every further failure up to
 * `retryFramesMax`, and the wait is forgotten once a step up has held. So a wrong exponent costs a trim every
 * `retryFramesMax` frames at worst, never a resolution that pumps.
 */
export interface GovernorConfig {
  /** GPU frame budget, ms (11 ms). */
  budgetMs: number;
  /** Trim when the smoothed GPU time exceeds this fraction of the budget. */
  pressure: number;
  /** Restore while the predicted time after the step is at or under this fraction of the budget: the solver's share. */
  share: number;
  /** How the frame's GPU time follows the internal pixel count: time ~ pixels ^ pixelExponent (the cost model's, for the frame as a whole). */
  pixelExponent: number;
  /** How it follows the quality scale: time ~ qualityScale ^ qualityExponent. */
  qualityExponent: number;
  qualityMin: number;
  renderScaleMin: number;
  renderScaleMax: number;
  /** Render scale quantum (targets are reallocated on change). */
  renderScaleStep: number;
  /** Frames to wait after a quality / resolution change before judging again. */
  qualityCooldown: number;
  resolutionCooldown: number;
  /** A trim within this many frames of a step up means the step failed. */
  retryWindow: number;
  /** Frames the next step up waits after a failed one, and the most it ever waits. */
  retryFrames: number;
  retryFramesMax: number;
}

/**
 * The values without a profile. `pressure`, `share` and the two exponents are the governor block of
 * data/defs/render/quality.json (tests/unit/bench/table.test.ts holds the two equal); a profile made from
 * that table carries them (`ResolutionProfile.governor`), with the pixel exponent of its own calibration.
 */
export const DEFAULT_GOVERNOR: GovernorConfig = {
  budgetMs: 11,
  pressure: 0.92,
  share: 0.85,
  pixelExponent: 0.5,
  qualityExponent: 0.14,
  qualityMin: 0.5,
  renderScaleMin: 0.5,
  renderScaleMax: 1,
  renderScaleStep: 1 / 16,
  qualityCooldown: 6,
  resolutionCooldown: 20,
  retryWindow: 90,
  retryFrames: 300,
  retryFramesMax: 4800,
};

/** The four numbers of the governor's rule: what a quality profile may carry (`ResolutionProfile.governor`). */
export type GovernorRuleConfig = Pick<GovernorConfig, 'pressure' | 'share' | 'pixelExponent' | 'qualityExponent'>;

/**
 * The rule a profile runs under: its own, or THE DEFAULTS where it carries none, never the rule of the
 * profile that was in force before it (review 2 of capability-settings, finding 10: a profile without a rule
 * applied after a calibrated one kept that machine's pixel exponent, where the documents said defaults).
 */
export function governorRuleOf(rule: Partial<GovernorRuleConfig> | undefined): GovernorRuleConfig {
  return { pressure: DEFAULT_GOVERNOR.pressure, share: DEFAULT_GOVERNOR.share, pixelExponent: DEFAULT_GOVERNOR.pixelExponent, qualityExponent: DEFAULT_GOVERNOR.qualityExponent, ...rule };
}

export interface GovernorState {
  qualityScale: number;
  renderScale: number;
  /** Frames left before the next decision. */
  cooldown: number;
  /** Exponentially smoothed GPU time, ms (0 = no measurement yet). */
  smoothedMs: number;
  /** Frames since the last step up (a large number: none that could still fail). */
  sinceRaise?: number;
  /** Frames the next step up still waits after a failed one, and the length of that wait (0 = none). */
  retryIn?: number;
  retrySpan?: number;
}

export const initialGovernorState = (cfg: GovernorConfig): GovernorState => ({ qualityScale: 1, renderScale: cfg.renderScaleMax, cooldown: 0, smoothedMs: 0, sinceRaise: Number.MAX_SAFE_INTEGER, retryIn: 0, retrySpan: 0 });

const quantise = (x: number, step: number): number => Math.round(x / step) * step;

/** The predicted GPU time after the resolution goes from `scale` to `up` (scales of the display: the pixels go with their square). */
export const predictAtScale = (ms: number, scale: number, up: number, cfg: GovernorConfig): number => ms * ((up * up) / (scale * scale)) ** cfg.pixelExponent;
/** The predicted GPU time after the quality scale goes from `q` to `up`. */
export const predictAtQuality = (ms: number, q: number, up: number, cfg: GovernorConfig): number => ms * (up / q) ** cfg.qualityExponent;

/**
 * Advance the governor by one frame. `gpuMs` is the latest measured sum of GPU pass times (null when no
 * new measurement arrived this frame).
 */
export function governorStep(s: GovernorState, gpuMs: number | null, cfg: GovernorConfig): GovernorState {
  const next: GovernorState = { ...s };
  next.renderScale = Math.max(cfg.renderScaleMin, Math.min(cfg.renderScaleMax, next.renderScale));
  let sinceRaise = Math.min(Number.MAX_SAFE_INTEGER, (s.sinceRaise ?? Number.MAX_SAFE_INTEGER) + 1);
  let retryIn = Math.max(0, (s.retryIn ?? 0) - 1);
  let retrySpan = s.retrySpan ?? 0;
  // A step up that has outlived the window has held: the next failure starts from the shortest wait again.
  if (sinceRaise === cfg.retryWindow + 1) retrySpan = 0;
  const done = (): GovernorState => ({ ...next, sinceRaise, retryIn, retrySpan });
  if (gpuMs !== null && Number.isFinite(gpuMs)) {
    // While waiting for a change to take effect the raw value is tracked (old measurements must not
    // linger); otherwise rising load is believed quickly and falling load slowly.
    const k = next.smoothedMs === 0 || next.cooldown > 0 ? 1 : gpuMs > next.smoothedMs ? 0.5 : 0.15;
    next.smoothedMs += (gpuMs - next.smoothedMs) * k;
  }
  if (next.cooldown > 0) {
    next.cooldown--;
    return done();
  }
  if (next.smoothedMs === 0) return done();
  const high = cfg.budgetMs * cfg.pressure;
  const limit = cfg.budgetMs * cfg.share;
  const ms = next.smoothedMs;
  if (ms > high) {
    const over = ms / high;
    let trimmed = false;
    if (next.qualityScale > cfg.qualityMin + 1e-9) {
      // Proportional step, at least 0.05: a 30 % overshoot drops quality by 0.15 in one decision.
      next.qualityScale = Math.max(cfg.qualityMin, next.qualityScale - Math.max(0.05, 0.5 * (over - 1)));
      next.cooldown = cfg.qualityCooldown;
      trimmed = true;
    } else if (next.renderScale > cfg.renderScaleMin + 1e-9) {
      const wanted = next.renderScale / Math.sqrt(over);
      next.renderScale = Math.max(cfg.renderScaleMin, Math.min(next.renderScale - cfg.renderScaleStep, quantise(wanted, cfg.renderScaleStep)));
      next.cooldown = cfg.resolutionCooldown;
      trimmed = true;
    }
    if (trimmed && sinceRaise <= cfg.retryWindow) {
      retrySpan = Math.min(cfg.retryFramesMax, Math.max(cfg.retryFrames, 2 * retrySpan));
      retryIn = retrySpan;
      sinceRaise = Number.MAX_SAFE_INTEGER;
    }
  } else if (retryIn === 0) {
    if (next.renderScale < cfg.renderScaleMax - 1e-9) {
      const up = Math.min(cfg.renderScaleMax, next.renderScale + cfg.renderScaleStep);
      if (predictAtScale(ms, next.renderScale, up, cfg) <= limit) {
        next.renderScale = up;
        next.cooldown = cfg.resolutionCooldown;
        sinceRaise = 0;
      }
    } else if (next.qualityScale < 1 - 1e-9) {
      const up = Math.min(1, next.qualityScale + 0.05);
      if (predictAtQuality(ms, next.qualityScale, up, cfg) <= limit) {
        next.qualityScale = up;
        next.cooldown = cfg.qualityCooldown;
        sinceRaise = 0;
      }
    }
  }
  return done();
}

/**
 * The state under new limits (a profile, a resize, a change of view). The scale follows a LOWER cap at
 * once. A cap the player RAISED (`capRaised`: `Renderer.setQuality` with a higher pixel cap) takes effect at
 * once as well: the scale goes to the new cap and the governor judges it from there after its cooldown (lead
 * decision B); a cap that rose for another reason (a smaller window, the cabin's minimum) is approached by
 * the restore rule. New limits are a new situation: a pending wait after a failed step up is dropped.
 */
export function governorRetarget(s: GovernorState, cfg: GovernorConfig, capRaised: boolean): GovernorState {
  const clamped = Math.max(cfg.renderScaleMin, Math.min(cfg.renderScaleMax, s.renderScale));
  if (!capRaised) return { ...s, renderScale: clamped };
  return { ...s, renderScale: cfg.renderScaleMax, cooldown: cfg.resolutionCooldown, sinceRaise: Number.MAX_SAFE_INTEGER, retryIn: 0, retrySpan: 0 };
}
