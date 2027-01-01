/**
 * The lamps along runways and taxiways in the lite renderer: the same lamps as the full one's (terrain/lampRows.ts), each a glow
 * never less than a few pixels wide that sends to the eye what the lamp's intensity sends. They light nothing around them.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { FrameContext } from '@/core/contracts/render';
import { quat, v3, type Vec3 } from '@/core/math';
import { bodyStrips } from '@/terrain/earthworks';
import { exposureFromEv100 } from '../../shared/exposure';
import type { Lamp } from '../../shared/lamps';
import { LAMP_FLOATS, LAMP_RANGE_M, lampsLit, lampsOf, lampStrips, type LampRow } from '../../terrain/lampRows';

/** Radius of a far lamp's glow, px, and of a near one's, m. */
const GLOW_PIXELS = 2.2;
const GLOW_M = 0.14;
/** The area of a glow's profile (the `sprites` pipeline's): 0.6 of the square of its radius. */
const PROFILE = 0.6;
/**
 * A lamp is there to be seen: beside a floodlit pad, where a small screen's picture is set for the pad, it is shown as an eye
 * used to the dark sees it.
 */
const NIGHT_EXPOSURE = exposureFromEv100(-1);
/** Pre-exposed light under which a lamp's middle is not seen on any ground. */
const FAINTEST = 0.002;
/** And the most a lamp's middle has: more only smears the glow of so small a point. */
const BRIGHTEST = 2.5;

export class LiteLamps {
  private readonly bodies = new Map<string, LampRow[]>();

  constructor(
    private readonly defs: DefLibrary,
    private readonly groundHeight: (bodyId: string, dir: Vec3) => number | null,
  ) {}

  /** Null until the heights the lamps stand on are known. */
  private rowsOf(bodyId: string): LampRow[] | null {
    const known = this.bodies.get(bodyId);
    if (known) return known;
    const def = this.defs.bodies[bodyId];
    if (!def?.terrain) return null;
    const strips = bodyStrips(def, Object.values(this.defs.sites));
    const lined = lampStrips(strips);
    if (lined.length > 0 && this.groundHeight(bodyId, lined[0]!.frame.origin) === null) return null;
    const rows = lined.map((s) => lampsOf(s, strips, def.radius, (dir) => this.groundHeight(bodyId, dir) ?? 0));
    this.bodies.set(bodyId, rows);
    return rows;
  }

  /** The lamps that are lit, near enough and in front of the eye, as rows of the `sprites` pipeline. */
  draw(frame: FrameContext, sprite: (row: ArrayLike<number>) => void): number {
    const forward = quat.rotate(frame.camera.qViewToRoot, { x: 0, y: 0, z: -1 });
    const pixel = (2 * Math.tan(frame.camera.fovY / 2)) / frame.renderSize[1];
    let count = 0;
    for (const pose of frame.bodies) {
      if (pose.cameraAltitude > LAMP_RANGE_M) continue;
      for (const row of this.rowsOf(pose.id) ?? []) {
        if (v3.dist(pose.cameraFixed, row.anchor) > LAMP_RANGE_M + row.radius) continue;
        const anchor = quat.rotate(pose.qFixedToRoot, row.anchor);
        const lit = lampsLit(v3.dot(v3.normalize(anchor), pose.sunDir));
        if (lit <= 0) continue;
        for (let i = 0; i < row.count; i++) {
          const f = row.lamps.subarray(i * LAMP_FLOATS, (i + 1) * LAMP_FLOATS);
          const at = v3.add(v3.add(pose.centerRelCam, anchor), quat.rotate(pose.qFixedToRoot, { x: f[0]!, y: f[1]!, z: f[2]! }));
          if (v3.dot(at, forward) <= 0) continue;
          const far = Math.max(v3.len(at), 0.1);
          // (A lamp that faces one way is one colour from in front and another from behind; the others say the same twice.)
          const side = v3.dot(quat.rotate(pose.qFixedToRoot, { x: f[4]!, y: f[5]!, z: f[6]! }), at) < 0 ? 8 : 12;
          const radius = Math.max(GLOW_M, GLOW_PIXELS * pixel * far);
          const colour = Math.max(f[side]!, f[side + 1]!, f[side + 2]!);
          const level = Math.min((lit * Math.max(frame.exposure, NIGHT_EXPOSURE)) / (PROFILE * radius * radius), BRIGHTEST / colour);
          if (colour * level < FAINTEST) continue;
          // Drawn a little nearer than it stands: far off, the ground's own triangles rise over it by a pixel.
          const near = 1 - Math.min(0.5, 0.3 / far + 0.006);
          sprite([at.x * near, at.y * near, at.z * near, radius * near, f[side]!, f[side + 1]!, f[side + 2]!, level, 2, 0, 0, 0]);
          count++;
        }
      }
    }
    return count;
  }
}

/** The glow by which a lamp of a thing is seen, from as far as it is bright enough: a lamp that faces one way from before it. */
export function glowOfLamps(frame: FrameContext, { at, dir, cone, intensity, halo }: Lamp, sprite: (row: ArrayLike<number>) => void): void {
  if (halo === 0) return;
  const forward = quat.rotate(frame.camera.qViewToRoot, { x: 0, y: 0, z: -1 });
  const far = Math.max(v3.len(at), 0.1);
  if (v3.dot(at, forward) <= 0 || (dir && -v3.dot(at, dir) < far * Math.cos(cone[1]))) return;
  const pixel = (2 * Math.tan(frame.camera.fovY / 2)) / frame.renderSize[1];
  const radius = Math.max(halo, GLOW_PIXELS * pixel * far);
  const colour = Math.max(...intensity);
  const level = Math.min(frame.exposure / (PROFILE * radius * radius), BRIGHTEST / colour);
  if (colour * level < FAINTEST) return;
  // (A little before the glass it shines through.)
  const near = 1 - Math.min(0.5, halo / far);
  sprite([at.x * near, at.y * near, at.z * near, radius * near, ...intensity, level, 2, 0, 0, 0]);
}
