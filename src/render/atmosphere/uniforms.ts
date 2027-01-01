/**
 * The uniform block shared by every pass of the atmosphere feature (group 1). One table of
 * fields generates both the WGSL struct and the offsets used to fill it, so the two cannot drift apart.
 * Every field is a vec4 (16 bytes).
 */

type FieldType = 'vec4f' | 'vec4i';

const FIELDS = [
  // x, y = frame body index of the (up to) two atmosphere bodies that are marched, nearest first (-1 = none);
  // z = frame body index of the body whose clouds are drawn (-1 = none); w = body of the sky-view table (-1 = none)
  ['bodies', 'vec4i', 'atmosphere bodies 0 / 1, cloud body, sky-view body (frame body indices, -1 = none)'],
  // x, y = table layer of atmosphere bodies 0 / 1; z = number of table layers; w = checkerboard phase 0..3
  ['layers', 'vec4i', 'table layers of bodies 0 / 1, layer count, cloud checkerboard phase'],
  ['lutBody', 'vec4i', 'frame body index of each table layer'],
  ['steps', 'vec4f', 'march samples of bodies 0 / 1, sky-view samples, cloud primary step budget'],
  ['halfSize', 'vec4f', 'half-resolution target: w, h, 1 / w, 1 / h'],
  ['misc', 'vec4f', 'exposure / previous exposure, cloud history valid (0 / 1), most marches of a still pixel that its radiance averages, lower bound of the weight of a fresh march (0..1: how much the light has changed)'],
  ['shadowOrigin', 'vec4f', 'cloud shadow map: origin relative to the camera (ROOT axes), w = half extent in m (0 = no map)'],
  ['shadowU', 'vec4f', 'unit +u axis, w = number of density steps along a line'],
  ['shadowV', 'vec4f', 'unit +v axis, w = optical depth scale (cos of the projection direction to the vertical at the origin)'],
  ['shadowL', 'vec4f', 'unit projection direction (towards the sun); w = angle of the pixel (rad) by which the map tells the clouds it marches from sheets'],
  ['shadowMap', 'vec4f', 'x = refresh phase (0 .. 16 x rounds - 1), y = rounds of the refresh (1 to 12: a 16th to a 192nd of the texels at a time), z = map resolution, w = where the first texel lies on the lattice, modulo 4 rounds: column + 64 x row'],
  ['far', 'vec4f', 'x = radius of the middle of the low layer (m): under it lies the shade of the clouds of which only the cover is known'],
  ['cloudShell', 'vec4f', 'bottom radius, top radius, bottom altitude, top altitude (m)'],
  ['noiseHigh', 'vec4f', 'xyz = camera position in the cloud noise frame modulo the tile of the upper body (m), w = 1 / tile'],
  ['noiseMeso', 'vec4f', 'the same for the mesoscale tile'],
  ['noiseLarge', 'vec4f', 'the same for the weather-scale tile'],
  ['noiseRot', 'vec4f', 'cos, sin of the noise frame angle about the spin axis; w = coverage map width (texels)'],
  ['noiseFadeA', 'vec4f', 'share of the shape-noise amplitude averaged away at mip levels 0..3'],
  ['noiseFadeB', 'vec4f', 'the same at mip levels 4..7'],
  ['reproj0', 'vec4f', 'previous position of a cloud-fixed point: prev = p + M p + t (rows of M)'],
  ['reproj1', 'vec4f', ''],
  ['reproj2', 'vec4f', ''],
  ['reprojT', 'vec4f', 'xyz = t'],
  ['cloudLow', 'vec4f', 'low layer: thickness (m), extinction (1 / m); edge softness of the upper body; coverage gain of the map'],
  ['cloudLow2', 'vec4f', 'x = fair-weather coverage; z, w = erosion of the upper body: strength, fade footprint (m)'],
  ['cloudLow3', 'vec4f', 'low layer: extinction factor of the thinnest cloud the map shows, mesoscale variation of the extinction (octaves, +-); z = how many times longer the march steps of the quality level are (1 = as the definition says); w = no low cloud is higher than this (m)'],
  ['cloudHigh', 'vec4f', 'upper body: thickness min, thickness max (m), middle optical depth of its closed sheets, map coverage round which they close'],
  ['cloudHigh2', 'vec4f', 'x, y = coverage where the upper body starts to reach down to the low layer, where it does; z = width (m) of a pixel from which on clouds are sheets'],
  ['cloudDeep', 'vec4f', 'x = ground albedo for the bounce, y = ambient scale, z = multi-scatter octave gain'],
  ['cloudLight', 'vec4f', 'strength of the diffuse (high-order) sun term, two-stream attenuation coefficient 0.75 (1 - g), relief of the top of the upper body (m), quality scale of the governor'],
  ['cloudPhase', 'vec4f', 'forward g, backward g, lobe mix, sun reach of the cone samples (m)'],
  ['cloudMarch', 'vec4f', 'step factor (step = distance x factor), min step (m), max step (m), angle of a half-resolution pixel (rad)'],
  ['cloudWind', 'vec4f', 'x = how far (m) the high clouds lean to the east per metre of altitude, and the low ones in proportion'],
  ['shadowFilter', 'vec4f', 'x = smallest footprint (m) of the density lookups of the cloud shadow map: what one screen pixel covers under the camera; y = extent of the map along v as a share of its extent along u; w = how many times longer than wide a texel is on the ground'],
  ['shadowBlur', 'vec4f', 'filter of the map the render core reads: x, y = half width of its tent along u, v (texels)'],
  ['cloudJitter', 'vec4f', 'xy = offset of the half-resolution cloud rays inside their pixel this frame (pixels, +-0.5), z = offset of the step phase of this march (0..1, golden-ratio sequence)'],
  ['tile', 'vec4f', 'full-resolution march of a small shell: xy = render-target pixel of texel (0, 0) of the tile targets, zw = size of the marched rectangle (px)'],
  // Airglow of the two marched atmosphere bodies (slot 0 / 1), up to two emitting layers each.
  ['airglow0', 'vec4f', 'slot 0: altitude (m) and Gaussian sigma (m) of layer 0, the same of layer 1 (sigma 0 = no layer)'],
  ['airglow0C0', 'vec4f', 'slot 0, layer 0: rgb luminance emitted per metre of path at the peak (cd/m^2 per m, linear sRGB)'],
  ['airglow0C1', 'vec4f', 'slot 0, layer 1: the same'],
  ['airglow1', 'vec4f', 'slot 1: as airglow0'],
  ['airglow1C0', 'vec4f', 'slot 1, layer 0'],
  ['airglow1C1', 'vec4f', 'slot 1, layer 1'],
  // The frame bodies as ellipsoids (BodyDef.shape; planet-render round 1). A body with a shape is marched in its
  // SPHERE SPACE: ROOT axes scaled by R / a across its spin axis and by R / c along it, which maps the ellipsoid
  // onto the sphere of its radius R (frame.bodies[i].center.w), its shell onto the sphere of the shell's top.
  ['shape0', 'vec4f', 'frame body 0: x = R / a, y = R / c (scales into its sphere space), z = 1 when it has a shape (0: a sphere, the rest unused)'],
  ['shape1', 'vec4f', 'frame body 1: as shape0'],
  ['shape2', 'vec4f', 'frame body 2: as shape0'],
  ['shape3', 'vec4f', 'frame body 3: as shape0'],
  ['shapeCam0', 'vec4f', 'frame body 0, the camera in its sphere space: xyz = unit direction from the centre (ROOT axes), w = distance from the centre (m)'],
  ['shapeCam1', 'vec4f', 'frame body 1: as shapeCam0'],
  ['shapeCam2', 'vec4f', 'frame body 2: as shapeCam0'],
  ['shapeCam3', 'vec4f', 'frame body 3: as shapeCam0'],
  ['shapeAlt', 'vec4f', 'the camera altitude above the sphere R in the sphere space of frame bodies 0 .. 3 (m, from float64)'],
] as const satisfies readonly (readonly [string, FieldType, string])[];

export type AtmoField = (typeof FIELDS)[number][0];

export const ATMO_UNIFORM_FLOATS = FIELDS.length * 4;
/** Names of the block's vec4 fields in order (diagnosis: `AtmosphereDebug.uniformBlock`). */
export const ATMO_UNIFORM_FIELDS: readonly string[] = FIELDS.map(([name]) => name);
export const ATMO_UNIFORM_BYTES = ATMO_UNIFORM_FLOATS * 4;

const OFFSETS = new Map<string, { offset: number; type: FieldType }>(FIELDS.map(([name, type], i) => [name, { offset: i * 4, type }]));

/** WGSL declaration of the block; bind it as `var<uniform> atmo: AtmoU;`. */
export const ATMO_UNIFORM_WGSL = `struct AtmoU {\n${FIELDS.map(([name, type, doc]) => `  ${name}: ${type},${doc ? `   // ${doc}` : ''}`).join('\n')}\n}`;

/** CPU copy of the block. */
export class AtmoUniforms {
  readonly buffer = new ArrayBuffer(ATMO_UNIFORM_BYTES);
  private readonly f32 = new Float32Array(this.buffer);
  private readonly i32 = new Int32Array(this.buffer);

  set(name: AtmoField, x: number, y = 0, z = 0, w = 0): void {
    const f = OFFSETS.get(name)!;
    const view = f.type === 'vec4i' ? this.i32 : this.f32;
    view[f.offset] = x;
    view[f.offset + 1] = y;
    view[f.offset + 2] = z;
    view[f.offset + 3] = w;
  }

  get(name: AtmoField): [number, number, number, number] {
    const f = OFFSETS.get(name)!;
    const view = f.type === 'vec4i' ? this.i32 : this.f32;
    return [view[f.offset]!, view[f.offset + 1]!, view[f.offset + 2]!, view[f.offset + 3]!];
  }
}
