/**
 * Shadow maps of spot lights. Up to SPOT_SHADOW_MAX spot lights with
 * `castShadow` (chosen by SpotShadowChooser) get a perspective depth map each, rendered every frame from the core mesh system's casters
 * (vehicles, site structures: everything drawn through mesh batches with `castShadow`); the deferred pass looks
 * them up with a 3 x 3 bilinear PCF. Terrain and features with their own geometry receive these shadows but do
 * not cast into them.
 */
import { RENDER_FORMATS, type LocalLight } from '@/core/contracts/render';
import { v3, type Mat4, type Vec3 } from '@/core/math';
import { createTextureChecked } from '../util/gpu';

export const SPOT_SHADOW_MAX = 2;
export const SPOT_SHADOW_SIZE = 1024;
/** Uniform: viewProj per map (16 floats each), then per map (tan of the half field of view, near, far, unused). */
export const SPOT_SHADOW_UNIFORM_BYTES = SPOT_SHADOW_MAX * 64 + SPOT_SHADOW_MAX * 16;

/**
 * Perspective matrix of a spot light's shadow map: camera-relative ROOT position -> clip, looking along `axis`
 * from `posRelCam`, a square field of view of twice `halfAngle`, depth 0 at `near` .. 1 at `far` (standard Z,
 * as the sun cascades: cleared to 1, compare 'less').
 */
export function spotViewProj(posRelCam: Vec3, axis: Vec3, halfAngle: number, near: number, far: number): Mat4 {
  const a = v3.normalize(axis);
  const helper = Math.abs(a.z) < 0.9 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 };
  const r = v3.normalize(v3.cross(helper, a));
  const u = v3.cross(a, r);
  const f = 1 / Math.tan(halfAngle);
  const A = far / (far - near);
  const B = (-near * far) / (far - near);
  const m = new Float64Array(16);
  const row = (i: number, x: number, y: number, z: number, w: number): void => {
    m[i] = x;
    m[4 + i] = y;
    m[8 + i] = z;
    m[12 + i] = w;
  };
  row(0, f * r.x, f * r.y, f * r.z, -f * v3.dot(r, posRelCam));
  row(1, f * u.x, f * u.y, f * u.z, -f * v3.dot(u, posRelCam));
  row(2, A * a.x, A * a.y, A * a.z, -A * v3.dot(a, posRelCam) + B);
  row(3, a.x, a.y, a.z, -v3.dot(a, posRelCam));
  return m;
}

export interface SpotShadowPass {
  light: LocalLight;
  index: number;
  viewProj: Mat4;
  attachment: GPUTextureView;
  bindGroup: GPUBindGroup;
}

/**
 * THE BUDGET OF SHADOWED SPOTS. A scene may register any number of spots with
 * `castShadow` (a pad's floodlight masts, a lander's lamps); SPOT_SHADOW_MAX of them cast per frame and the
 * others light without a shadow. That is the design, not a fault: nothing is logged for it. Which ones cast:
 *
 *   - Only a spot whose beam can reach the picture (SCREEN COVERAGE): the sphere round its cone (source to
 *     `range`, the outer half angle) touches the camera's frustum. A light that cannot light a visible pixel
 *     never takes a map.
 *   - Of those, the BRIGHTEST AT THE CAMERA (DISTANCE): intensity on the axis / squared distance of the
 *     source, floored at a tenth of its range and at 1 m; equal ones in the order of `frame.lights`. It is
 *     the rule the core always had, and it is the right one for a subject lit from all round: the lamps on
 *     the camera's side light the faces the camera sees, and their shadows (a tower's arms on the vehicle,
 *     the vehicle on the tower) are the ones in the picture. So from a fresh start, with every beam in the
 *     picture, the choice is the one the core always made.
 *   - A spot that HOLDS a map keeps it, and its layer, until another is SPOT_SHADOW_KEEP times as bright at
 *     the camera (HYSTERESIS): a camera that glides past the point where two masts are equally near changes
 *     the set once, after that point, and one that sways about it changes nothing.
 *
 * Deterministic; `restart()` forgets what was held, so a frame-exact capture does not depend on where the
 * camera came from, and neither does a shot after a cut (nothing stands where it stood).
 * (A second cut of 2026-12-02, 017cf748, chose by "weight in the picture", intensity x the share of the
 * picture the beam covers, on a misreading of a measurement: a feature may hand `frame.lights` over sorted
 * by distance, so the POSITIONS of the casting lights in it change while the lights do not. On the real pad
 * that measure preferred the masts beyond the vehicle, whose shadows fall on faces the camera does not see.
 * Withdrawn.)
 */
export const SPOT_SHADOW_KEEP = 1.25;

/** The camera as the choice needs it: ROOT -> view rotation and the frustum's side tangents (`frustumTangents`). */
export interface SpotChoiceView {
  view: Mat4;
  side: { left: number; right: number; bottom: number; top: number };
}

export interface SpotChoice {
  light: LocalLight;
  /** Layer of the map array, 0 .. SPOT_SHADOW_MAX - 1. */
  slot: number;
}

const luminousIntensity = (l: LocalLight): number => 0.2126 * l.intensity[0] + 0.7152 * l.intensity[1] + 0.0722 * l.intensity[2];
const outerAngle = (l: LocalLight): number => l.cone?.[1] ?? Math.PI / 4;

/** The smallest sphere round a spot's lit cone (apex at the source, slant length `range`), camera-relative. */
export function spotReachSphere(l: LocalLight): { center: Vec3; radius: number } {
  const outer = outerAngle(l);
  const axis = l.dirRelCam ? v3.normalize(l.dirRelCam) : { x: 0, y: 0, z: 0 };
  if (!(outer < Math.PI / 2)) return { center: l.posRelCam, radius: l.range };
  const c = Math.cos(outer);
  // Under 45 degrees the sphere through the apex and the rim; from there on the rim's own circle is the widest part.
  return outer <= Math.PI / 4 ? { center: v3.addScaled(l.posRelCam, axis, l.range / (2 * c)), radius: l.range / (2 * c) } : { center: v3.addScaled(l.posRelCam, axis, l.range * c), radius: l.range * Math.sin(outer) };
}

/** Share of the picture (0 .. 1) that a camera-relative sphere covers; 0 when it is wholly outside the frustum. */
export function sphereCoverage(center: Vec3, radius: number, x: SpotChoiceView): number {
  const m = x.view;
  const vx = m[0]! * center.x + m[4]! * center.y + m[8]! * center.z;
  const vy = m[1]! * center.x + m[5]! * center.y + m[9]! * center.z;
  const depth = -(m[2]! * center.x + m[6]! * center.y + m[10]! * center.z);
  const s = x.side;
  const inside =
    depth > -radius &&
    vx < depth * s.right + radius * Math.hypot(1, s.right) &&
    -vx < depth * s.left + radius * Math.hypot(1, s.left) &&
    vy < depth * s.top + radius * Math.hypot(1, s.top) &&
    -vy < depth * s.bottom + radius * Math.hypot(1, s.bottom);
  if (!inside) return 0;
  const d = Math.hypot(center.x, center.y, center.z);
  if (d <= radius) return 1;
  // The disc's solid angle against the frustum's (small-angle form; a sphere that hangs over the edge counts whole).
  const t = radius / Math.sqrt(d * d - radius * radius);
  return Math.min(1, (Math.PI * t * t) / ((s.left + s.right) * (s.bottom + s.top)));
}

/** True when a spot's beam can reach the picture: the sphere round its cone touches the camera's frustum. */
export function spotReachesPicture(l: LocalLight, x: SpotChoiceView): boolean {
  const reach = spotReachSphere(l);
  return sphereCoverage(reach.center, reach.radius, x) > 0;
}

/** A spot's brightness at the camera (the order in which free maps are given). */
export function spotBrightnessAtCamera(l: LocalLight): number {
  return luminousIntensity(l) / Math.max(v3.dot(l.posRelCam, l.posRelCam), l.range * l.range * 0.01, 1);
}

interface HeldSpot {
  slot: number;
  pos: Vec3;
  dir: Vec3;
  light: LocalLight;
}

/** Chooses the spots that cast this frame and remembers them for the next (see THE BUDGET OF SHADOWED SPOTS). */
export class SpotShadowChooser {
  private held: HeldSpot[] = [];

  /** Forget what was held (a frame-exact capture, a new sequence). */
  restart(): void {
    this.held = [];
  }

  choose(lights: readonly LocalLight[], x: SpotChoiceView): SpotChoice[] {
    const candidates = lights.filter((l) => l.kind === 'spot' && l.castShadow === true && l.dirRelCam !== undefined);
    // Last frame's holders among this frame's lights. A light has no id: it is the same light when it is the
    // same lamp (range, cone, source radius), points the same way within 0.2 rad and stands, AGAINST THE
    // CAMERA, where it stood within a tenth of its range (2 m at least). A camera is near what it looks at
    // and moves with it (on the ground at a pad, with the vessel in flight), so that is a frame's worth of
    // glide whatever the ground does in ROOT axes. After a cut of the camera nothing stands where it stood,
    // and the choice starts afresh, as it should: nothing can pop in a picture that changes whole.
    const slotOf = new Map<LocalLight, number>();
    for (const h of this.held) {
      let best: LocalLight | null = null;
      let bestMiss = Math.max(2, 0.1 * h.light.range);
      for (const l of candidates) {
        if (slotOf.has(l) || !sameLamp(l, h.light) || v3.dot(v3.normalize(l.dirRelCam!), h.dir) < 0.98) continue;
        const miss = v3.dist(l.posRelCam, h.pos);
        if (miss < bestMiss) {
          best = l;
          bestMiss = miss;
        }
      }
      if (best) slotOf.set(best, h.slot);
    }
    // The brightest at the camera among those whose beam reaches the picture; a holder counts SPOT_SHADOW_KEEP times.
    const chosen = candidates
      .map((light, order) => ({ light, order, rank: spotBrightnessAtCamera(light) * (slotOf.has(light) ? SPOT_SHADOW_KEEP : 1) }))
      .filter((c) => spotReachesPicture(c.light, x))
      .sort((a, b) => b.rank - a.rank || a.order - b.order)
      .slice(0, SPOT_SHADOW_MAX);
    // Holders keep their layers; a newcomer takes the lowest free one.
    const taken = new Set(chosen.map((c) => slotOf.get(c.light)).filter((s): s is number => s !== undefined));
    let free = 0;
    const out: SpotChoice[] = chosen.map((c) => {
      let slot = slotOf.get(c.light);
      if (slot === undefined) {
        while (taken.has(free)) free++;
        slot = free;
        taken.add(slot);
      }
      return { light: c.light, slot };
    });
    out.sort((a, b) => a.slot - b.slot);
    this.held = out.map((c) => ({ slot: c.slot, pos: c.light.posRelCam, dir: v3.normalize(c.light.dirRelCam!), light: c.light }));
    return out;
  }
}

/** The lamp's build: range, source radius and cone (not the intensity: a lamp that is being dimmed is the same lamp). */
function sameLamp(a: LocalLight, b: LocalLight): boolean {
  return a.range === b.range && a.radius === b.radius && a.cone?.[0] === b.cone?.[0] && a.cone?.[1] === b.cone?.[1];
}

export class SpotShadows {
  readonly arrayView: GPUTextureView;
  readonly uniform: GPUBuffer;
  private readonly layerViews: GPUTextureView[] = [];
  private readonly passBuffers: GPUBuffer[] = [];
  private readonly passGroups: GPUBindGroup[] = [];
  private readonly data = new Float32Array(SPOT_SHADOW_UNIFORM_BYTES / 4);
  private readonly passData = new Float32Array(20);

  constructor(
    private readonly device: GPUDevice,
    passLayout: GPUBindGroupLayout,
    reportError: (m: string) => void,
  ) {
    const texture = createTextureChecked(
      device,
      { label: 'shadow.spots', format: RENDER_FORMATS.shadow, size: [SPOT_SHADOW_SIZE, SPOT_SHADOW_SIZE, SPOT_SHADOW_MAX], usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING },
      reportError,
    );
    for (let l = 0; l < SPOT_SHADOW_MAX; l++) {
      this.layerViews.push(texture.createView({ label: `shadow.spot${l}`, dimension: '2d', baseArrayLayer: l, arrayLayerCount: 1 }));
      const buffer = device.createBuffer({ label: `shadow.spotPass${l}`, size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.passBuffers.push(buffer);
      this.passGroups.push(device.createBindGroup({ label: `shadow.spotPass${l}`, layout: passLayout, entries: [{ binding: 0, resource: { buffer } }] }));
    }
    this.arrayView = texture.createView({ label: 'shadow.spots', dimension: '2d-array' });
    this.uniform = device.createBuffer({ label: 'shadow.spotUniforms', size: SPOT_SHADOW_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }

  /** Plan this frame's maps for the chosen lights (each in its layer) and upload their matrices. */
  update(chosen: readonly SpotChoice[]): SpotShadowPass[] {
    this.data.fill(0);
    const out: SpotShadowPass[] = [];
    chosen.forEach(({ light, slot: index }) => {
      const outer = Math.min(Math.max(light.cone?.[1] ?? Math.PI / 4, 0.02), 1.3);
      const far = Math.max(light.range, 1);
      const near = Math.max(0.05, far * 2e-4);
      const viewProj = spotViewProj(light.posRelCam, light.dirRelCam!, outer, near, far);
      this.data.set(viewProj, index * 16);
      this.data.set([Math.tan(outer), near, far, 0], SPOT_SHADOW_MAX * 16 + index * 4);
      this.passData.fill(0);
      this.passData.set(viewProj, 0);
      // params: texel size at the far end (m, for the mesh system's small-caster rule), depth range (m), layer, every frame.
      this.passData.set([(2 * far * Math.tan(outer)) / SPOT_SHADOW_SIZE, far - near, index, 1], 16);
      this.device.queue.writeBuffer(this.passBuffers[index]!, 0, this.passData);
      out.push({ light, index, viewProj, attachment: this.layerViews[index]!, bindGroup: this.passGroups[index]! });
    });
    this.device.queue.writeBuffer(this.uniform, 0, this.data);
    return out;
  }
}
