/**
 * THE MEASURE'S SWITCHES OF B11 (vfx round 2 of 2026-12-15: the night lift-off blinks, the project's fault B11).
 *
 * Each switch takes away ONE thing of the effects - or of what they read from the frame - that changes from one frame
 * to the next while the scene itself does not, so that a measure of the blinks can be flown with that thing off alone
 * and with all of them off together on one commit. They are read once, when the feature is made, from the page's
 * address `vfxoff=<name>[,<name>...]` on a page opened with the measurement handle (`coredebug=1`), as the core reads
 * its own `corelook` and `corespec`; without the handle the address is not read and the game is drawn as it is.
 *   noise    the marches' start offsets (every volume's ray starts at a blue-noise fraction of its first step) are
 *            taken from the noise tile at a fixed place: the core turns its blue noise to another place every frame
 *            (FrameUniforms.noiseOffset, frame.misc.zw)
 *   boil     the boiling of the plumes' and the cloud's noise and the flames' flicker stand still (the noise clock;
 *            the cloud's flow still moves the cloud)
 *   stagger  a particle's sun-shadow tap is taken on every step instead of one step in four (particles.ts; the same
 *            smoothing time)
 *   denoise  the composite reads the half-resolution volume image before its depth-aware filter (as
 *            VfxDebug.setVolumeDenoise(false))
 *   updepth  the composite's upsample of the half-resolution image is plain bilinear: the depths it compares (the
 *            full-resolution and the half-resolution scene depth, both drawn under the frame's jitter) are not read
 *   lights   the effects hand the frame none of their lights (the flame's light on the ground, the towers, the sea):
 *            what is left blinking is what the effects draw themselves
 * The core's own switch for its jitter is its own (`__core.renderer.setJitter(false)`, the spec's `jitter`).
 */
export const STABILITY_SWITCHES = ['noise', 'boil', 'stagger', 'denoise', 'updepth', 'lights'] as const;
export type StabilitySwitch = (typeof STABILITY_SWITCHES)[number];

/** The switches the shaders read, as bits of `vfx.misc.w` (common.ts). */
export const STABILITY_SHADER_BITS = { noise: 1, stagger: 2, updepth: 4 } as const;

/** The switches asked for by a page address (its `search`): none without `coredebug=1`; an unknown name is an error. */
export function stabilitySwitchesOf(search: string): ReadonlySet<StabilitySwitch> {
  const q = new URLSearchParams(search);
  if (q.get('coredebug') !== '1') return new Set();
  const asked = (q.get('vfxoff') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const s of asked) if (!(STABILITY_SWITCHES as readonly string[]).includes(s)) throw new Error(`vfx: vfxoff names no switch "${s}" (${STABILITY_SWITCHES.join(', ')})`);
  return new Set(asked as StabilitySwitch[]);
}

/** The bits of `vfx.misc.w` for a set of switches. */
export function stabilityShaderBits(off: ReadonlySet<StabilitySwitch>): number {
  let bits = 0;
  for (const [name, bit] of Object.entries(STABILITY_SHADER_BITS)) if (off.has(name as StabilitySwitch)) bits |= bit;
  return bits;
}
