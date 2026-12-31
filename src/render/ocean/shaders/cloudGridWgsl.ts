/**
 * The near field's cloud grid: what the sea's mirror under cloud asks of the scene's lighting, per SCREEN CELL instead of
 * per pixel.
 *
 * The forward pass mirrors the sky the clouds leave (brdf_water's waterSkyRadiance): how closed the cover is over the region
 * (waterCloudClosed) and, under a deck, the cloud light where the sea's mirrored ray meets the layer (waterCloudLook,
 * cloudLight). Worked out per pixel, that arithmetic costs the pass 0.08 ms under any sky, a clear one too (the regional
 * cover's direction with its atan2 and acos, the mirrored ray). Here a small compute pass asks the same questions with the
 * same functions (WATER_CLOUD_LOOK_WGSL) for the FLAT sea's water point under the centre of each cell of a CLOUD_GRID_W x
 * CLOUD_GRID_H grid over the screen, and the forward pass reads the answer with one bilinear tap (waterCloudFromGrid): r =
 * closed, and the three factors of waterCloudMirror that the clouds decide: g = the share of the clear sky's mean luminance
 * (a veil), b = the share of the sun's illuminance the cloud base passes on, a = the share of the published sky.
 *
 * NOT ONE RAY A CELL BUT THE SEA'S IMAGE: a rough sea does not mirror the sky along one ray. The facets the eye sees
 * tilt differently and each turns the ray by twice its tilt, so the sky stands in the water smeared along the
 * vertical, by 10 to 16 degrees at 7 m/s (waterCloudSpread). A cell holds the mean of the three factors over
 * sixteen rays (CLOUD_GRID_TURNS: strata of equal weight of that spread about the mean ray). With the mean ray alone a
 * deck's gaps stand in the sea as pale blue films with drawn edges, and on the grid as blocks of cells; smeared, they are a
 * change of the sea's sheen without an outline. The far sheet beyond the near field mirrors the mean ray (the deferred
 * variant, per pixel).
 *
 * A cell whose ray passes over the horizon holds the answer of the horizon under it (the sea's last point at that
 * bearing), so the tap of a crest that stands above the flat horizon reads on. Under an open or broken sky every
 * cell holds closed = 0 exactly and the forward pass's mirror is the published sky to the bit.
 */
import { WATER_CLOUD_LOOK_WGSL } from './waterBrdf';

/** Cells of the grid (16 : 9; 20 px a cell at 2560 x 1440, 10 px at 1280 x 720). */
export const CLOUD_GRID_W = 128;
export const CLOUD_GRID_H = 72;
/**
 * The rays of a cell: the middles of sixteen strata of equal weight of a standard normal law (the upper eight; the
 * lower eight are their negatives), in standard deviations of the mirrored ray's elevation (waterCloudSpread).
 */
export const CLOUD_GRID_TURNS = [0.0784, 0.2372, 0.4023, 0.5791, 0.7764, 1.01, 1.318, 1.8627] as const;

/** `sceneBindings`: the binding set 'cloudShadow' at group 1 (the maps cloudLight reads). */
export const CLOUD_GRID_WGSL = (sceneBindings: string): string => /* wgsl */ `
#include "frame"
${sceneBindings}
#include "cloud_shadow"
struct CloudGridParams {
  // x = the ocean body's index in the frame's list, y = the sea's radius (m), z = the camera's height above the
  // sea (m; prepared in float64), w unused.
  body: vec4f,
}
@group(2) @binding(0) var<uniform> grid: CloudGridParams;
@group(2) @binding(1) var gridOut: texture_storage_2d<rgba16float, write>;

// What the shared functions read of a water point (the chunk "brdf" has the full one).
struct Surface { pos: vec3f, up: vec3f, v: vec3f, bodyIndex: i32 }
const CLOUD_GRID_TURNS = array<f32, ${CLOUD_GRID_TURNS.length}>(${CLOUD_GRID_TURNS.map((z) => z.toFixed(4)).join(', ')});
${WATER_CLOUD_LOOK_WGSL}

@compute @workgroup_size(8, 8)
fn cloudGrid(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= ${CLOUD_GRID_W}u || id.y >= ${CLOUD_GRID_H}u) { return; }
  let bi = i32(grid.body.x);
  let b = frame.bodies[bi];
  let radius = grid.body.y;
  let h = max(grid.body.z, 0.01);
  let uv = (vec2f(id.xy) + 0.5) / vec2f(${CLOUD_GRID_W}.0, ${CLOUD_GRID_H}.0);
  var d = normalize(viewRay(uv));
  // The camera from the body's centre: its direction from the frame, its length from the height (the difference of
  // two lengths of 6,371 km in f32 would be good to half a metre).
  let upCam = normalize(-b.center.xyz);
  let rc = radius + h;
  // |o + t d| = radius: t^2 + 2 t (o.d) + (2 radius h + h^2) = 0.
  let c = 2.0 * radius * h + h * h;
  var bq = rc * dot(upCam, d);
  var t = 0.0;
  let disc = bq * bq - c;
  if (bq < 0.0 && disc > 0.0) {
    t = c / (-bq + sqrt(disc));
  } else {
    // Over the horizon: the sea's last point at this bearing (the tangent point).
    let flat = d - upCam * dot(d, upCam);
    let bearing = flat / max(length(flat), 1e-6);
    t = sqrt(c);
    d = bearing * (radius / rc) - upCam * (t / rc);
  }
  var s: Surface;
  s.pos = d * t;
  s.up = normalize(upCam * rc + s.pos);
  s.v = -d;
  s.bodyIndex = bi;
  var out = vec4f(0.0, 0.0, 0.0, 1.0);
  let closed = waterCloudClosed(s);
  if (closed > 0.0) {
    // The rays of the sea's image through this cell: the mean ray turned by the middles of ${2 * CLOUD_GRID_TURNS.length} strata of
    // equal weight of the elevation's spread (a normal law). Each asks the lighting for the cloud it meets; what
    // the forward pass needs of the answers is linear in them and is averaged here (waterCloudMirror's three
    // factors: a veil's share of the clear sky's mean, the cloud base's share of the sun, the published sky's share).
    let sunDir = b.sunDir.xyz;
    let spread = waterCloudSpread(s);
    var sum = vec3f(0.0);
    for (var k = 0u; k < ${CLOUD_GRID_TURNS.length}u; k++) {
      for (var side = -1.0; side < 2.0; side += 2.0) {
        let look = waterCloudLookTurned(s, radius, sunDir, side * CLOUD_GRID_TURNS[k] * spread);
        let cl = cloudLight(look.xyz, bi, s.up, length(look.xyz - b.center.xyz), sunDir);
        let show = pow(clamp(cl.x, 0.0, 1.0), look.w);
        let clear = smoothstep(0.6, 1.0, show);
        sum += vec3f((1.0 - clear) * show, max(cl.y - cl.x, 0.0), clear * show);
      }
    }
    out = vec4f(closed, sum / ${2 * CLOUD_GRID_TURNS.length}.0);
  }
  textureStore(gridOut, vec2i(id.xy), out);
}
`;
