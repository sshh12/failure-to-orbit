/**
 * The CPU score sent in hello (frontend-ux 3.6 and 9.3; `UniverseRules.planning.weakClientCpuScore`):
 *
 *   cpuScore = 100 x sqrt( (frameRef / frame) x (simRef / sim) )
 *
 *  - `frame`: the p95 of the main thread's frame time over one second of the lift-off at a FIXED profile
 *    (calibration.ts `cpuFrameProfile`: the minimum preset's pixel cap and live levels, no attribution, the
 *    same main-thread work on every machine whatever profile the calibration chose): the page's 'frame' zone
 *    as the renderer's perf reports it (`PerfSnapshot.cpu.p95` over exactly those frames). ONE statistic,
 *    read the same way whether the device has timestamp queries or not.
 *  - `sim`: the wall time of `simSteps` steps of a local session flying the lift-off scenario headless, as
 *    the BEST of several warm probes (`bestProbe`: the first run of a page compiles the code and is 13 to
 *    15 % slower; it is flown and not counted).
 *  - `frameRef` and `simRef`: the same two numbers on the reference machine (quality.json `cpuReference`).
 *    The reference scores 100 on the page it was recorded on, and a client half as fast in both scores 50.
 *    The frame zone of the APP holds more than the bench lab's (the HUD, the map, the audio): the reference
 *    must be recorded on the app's own calibration host once app-integration-1 has one (the hand-off says
 *    how; until then it is the bench lab's). The geometric mean keeps one slow half from hiding behind a fast one.
 *
 * The score is a capacity hint for the server, never a gate, and it is sent only from a calibration that
 * measured both numbers (`null` otherwise: src/bench/calibration.ts). How it relates to a client's own
 * frame time and prediction step under CPU throttling, and the threshold proposed from that, are in
 * docs/handoff/capability-settings.md (the rules field `weakClientCpuScore` is the lead's to set).
 */
export interface CpuReference {
  frameP95Ms: number;
  simMs: number;
  /** Steps of the simulation workload (the host's `cpuProbe` runs exactly this many). */
  simSteps: number;
}

export function cpuScoreOf(m: { frameP95Ms: number; simMs: number }, ref: CpuReference): number {
  const f = ref.frameP95Ms / Math.max(1e-3, m.frameP95Ms);
  const s = ref.simMs / Math.max(1e-3, m.simMs);
  return Math.round(100 * Math.sqrt(f * s) * 10) / 10;
}

/** The simulation probe's number from several runs: the first is the warm-up and is left out; the best (least) of the rest. NaN when no warm run is a positive finite time. */
export function bestProbe(runsMs: readonly number[]): number {
  const warm = runsMs.slice(1).filter((x) => Number.isFinite(x) && x > 0);
  return warm.length > 0 ? Math.min(...warm) : Number.NaN;
}
