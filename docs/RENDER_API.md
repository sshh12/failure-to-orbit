# Render API

For someone adding a baked planet, a ship, or a visual effect. It covers what you need to plug into the renderer and the
mistakes that cost the most time. The exact types live in the code and are the authority:

| What | Where |
|---|---|
| Feature, frame, camera, material and shared-resource contracts | `src/core/contracts/render.ts` |
| Helpers beyond the contract | `src/render/core/coreApi.ts` |
| WGSL structs and functions | `src/render/core/shaders/chunksFrame.ts`, `chunksLighting.ts` |
| Every feature of the game, in order | `src/app/features.ts` |

Import only from `@/render/core`, and from `@/render/core/lab` in lab pages. A feature never imports another feature's
internals: they exchange GPU data through shared resources (section 9).

Contents: 1 A new planet · 2 A new ship · 3 A new feature · 4 Frame order · 5 Bind groups · 6 Conventions · 7 Shaders ·
8 G-buffer · 9 Shared resources · 10 Lighting · 11 Shadows · 12 Transparents · 13 Meshes · 14 Exposure · 15 Temporal
resolve and captures · 16 Quality and performance · 17 Labs and tests · 18 Checklist

## 1. A new planet

A planet is data. The terrain, atmosphere, ocean, sky and giants features read it from the body's definition; you write
code only for a look none of them can draw.

**A body with a surface** needs three things:

1. **A tile set**, `data/tiles/<tileset>/`: a `manifest.json` (`TileManifest`, `src/core/contracts/terrain.ts`) and the
   layers `height` (required), `albedo`, and optionally `watermask`, `night` and `landcover`. Simple bodies are baked from
   one JSON file, `tools/bake/planet/bodies/<id>.json`:

   ```bash
   node tools/dev/heavy.mjs --class=bake -- python -I tools/bake/planet/bake.py <id>
   python -I tools/bake/planet/verify.py <id>
   ```

   The Earth and the Moon have bakes of their own (`tools/bake/earth`, `tools/bake/moon`).
2. **Terrain numbers**, `data/defs/terrain/<id>.terrain.json` (`BodyTerrainDef`): the tile set's name, the true lowest and
   highest elevation, levels, and the procedural amplification below the data's resolution.
3. **A look**, in the body's `render` block (`BodyRenderDef`): `meanColor` and `geometricAlbedo` always (they drive the far
   image and planetshine), and `surface`. **A body whose `render.surface` is null is not drawn as terrain**, even with tiles
   baked. Most bodies are in that state today.

`render.surface` (`SurfaceRenderDef`) goes in `data/defs/render/<id>.surface.json`. Start from `moon.surface.json` for an
airless body and `earth.surface.json` otherwise:

- `brdf`: `hapke` for bare regolith (with its four parameters), `terrain` for everything else.
- `materialSet`: a directory under `public/assets/terrain/`, the close-up detail textures.
- `params`: every key is required. A missing one is an error that names it.

**An atmosphere** is `render.atmosphere`, **clouds** `render.clouds`, **an ocean** `render.ocean`. Each is optional and
null switches it off. The render atmosphere is separate from the one the physics uses (`BodyDef.atmosphere`); keep their
heights consistent.

**A giant** has `surface: 'none'` on the body, `render.deck` (cloud-top map, winds, photometry) and, with rings,
`render.rings`. `src/render/giants` draws both. Its maps are listed in `data/defs/render/<id>.maps.json`.

Things to know:

- The ground that is drawn is the ground that is collided with. Never add relief in a shader or a material.
- An oblate body has `BodyDef.shape`. In shaders use `bodyToSphere(i, v)` before treating it as a sphere.
- At most 4 bodies are *frame bodies* (section 6). A body outside that list still gets a far image from the sky feature.
- `minElevation` and `maxElevation` size the shadow cascades and the culling. Too tight cuts mountains off.

## 2. A new ship

A ship is data too: `data/defs/vehicles/<id>.json` names an assembly of parts, and each part names its look.

- A part's look is `PartDef.visual`: `{ generator, params }`, normally `data/defs/visuals/parts/<part>.json`. It is null
  until somebody makes it.
- A generator builds the part's meshes from its parameters. Register one with `registerGenerator` and import it from
  `src/render/vehicle/parts/index.ts`. Reuse an existing one if you can (`engine.liquid`, the stage and tank builders).
- A part of `data/defs/things` needs no generator: `parts/kit.ts` makes its models from its `look.json` in four levels of
  detail, one model for each joint and room, and poses them by the joints of its form. A form without a look is drawn as
  its solids, in grey.
- **A craft is drawn from the parts that have a visual or a form.** A part with neither is left out and named in the page's
  log, once, and in `VesselVisualFeature.status()`. What the menu offers is another question: a vehicle is *presentable*
  when every part has a `visual`, and `src/core/access/presentable.ts` alone decides that.

A generator (`PartGenerator` in `parts/types.ts`) returns:

```ts
{
  models: { body: ..., bell: ... },   // PartModel per name: LOD meshes and a shared material list
  pose(input, emit) { ... },          // a pure function of module state: which model goes where this frame
  lights?(input) { ... },             // floodlights
  sootSeconds?, nozzle?,              // how the engine blackens the stage; the wall that glows
}
```

- **Part frame:** +Y towards the nose, +X starboard, +Z dorsal, metres. The vessel frame (VES) has the same axes.
- `body` is the static shell. Anything that moves or is repeated (gimbal, leg, fairing petal) is its own model.
- Author UVs in metres, `u` around the part and `v` along it. Soot and frost streaks use them.
- Vertex masks (rgba8): r = edge wear, g = baked occlusion, b = soot weight, a = frost weight.
- Plumes and sounds are chosen by the engine definition (`data/defs/visuals/plumes.json`, `data/defs/audio/engines.json`).
- A cabin is `data/defs/visuals/cockpits/<id>.json`. With the cockpit feature loaded the windows belong to it, so the
  vessel feature is created with `exteriorGlass: false`; otherwise an opaque pane hides the cabin from outside.

A feature that prepares something per vehicle walks `presentableVehicles(ctx.defs)`, never all vehicles. A feature that
draws something on a vessel asks `isPresentableVessel(ctx.defs, vessel)` first.

**What stands about and is no vessel** (`SimSnapshot.standing`: ships on their routes, jets on a deck, jeeps on their stands) is
drawn by the vessel feature too, and `frame.vesselPose(craft)` has its pose. No message tells of it: `src/sim/world/standing.ts`
works out where the world's things at home are, as the server does; the modules of a town are in the list too. Hundreds may stand
about, so all that share one list of `parts` are planned once between them, and a joint that moves is told by `channels`: only the
parts it says something new of are posed again. A room with every door shut gets a tenth of the sky's light until it has its own. They come in behind the first picture of a flight, which never waits for them.

**People** (`SimSnapshot.people`) are drawn by the vessel feature as well (`src/render/vehicle/people.ts`), for they stand and sit in
what it draws: nobody is in a picture before the craft that carries them is. Where a body is and how it holds itself is worked out in
`src/render/shared/people.ts`, without a renderer; what a suit looks like and in which colours people come is
`data/defs/render/people.json`. Every piece of a body says where it was drawn in the last picture, whatever carried it then. Their limbs
move by the clock on the wall at any warp, as their steps do. Options of the feature: `people` (there is room for no more than so many:
oneself, then the nearest in the view, then those who only cast a shadow into it), and `groundHeight` (as the effects have it: the height of
the ground over the reference radius), without which feet stand on uneven ground as on a floor. One's own head is left out where the
camera's mode is `walk`, `eyes` or `cockpit`, unless the camera is still on its way there, and in every other view one's own body gives way
to an eye that comes too near; both keep their shadow. `head()` says how far the head was drawn from `viewer.eyeRoot`, for a camera that
goes along with it. Nobody is drawn in the one cabin that the cockpit draws (`cabinsInTurn`): whoever goes in is gone in a third of a
second. The snapshot also tells of a lamp that is on and of a tool in the hand, which are not drawn yet, and the crew of the craft the view
follows is not seen from outside when its cabin is the one the cockpit draws.

A feature that brings something in behind the first picture leaves it out of its `isIdle()`, asks for its textures with `requestTextures(true)`, and
says with `coreOf(ctx).completeWhen(...)` how to ask whether all of it is in. Whoever takes a picture of the whole scene waits for both
(`CoreRenderer.isIdle`).

## 3. A new feature

```ts
import { coreOf, instanceInFrame, type MeshBatch, type ModelHandle } from '@/render/core';

export function createMyFeature(): RenderFeature {
  let ctx: RenderContext, batch: MeshBatch, model: ModelHandle;
  return {
    id: 'my-feature',                 // unique; also the prefix of your pass names
    order: 0,                         // ascending within each hook, then registration order
    init(c) {
      ctx = c;
      batch = coreOf(c).meshes.createBatch('my-feature');
      model = coreOf(c).meshes.createModel(myModelData);
    },
    prepare(frame) {
      batch.begin(frame);
      const v = frame.vesselPose(frame.snapshot.activeVesselId);
      if (v) batch.add(model, instanceInFrame(v, { x: 0, y: 0, z: 0 }, null, { bodyFixed: false }));
      batch.finish();
    },
    drawGBuffer: (_frame, pass) => batch.drawGBuffer(pass),
    drawShadow: (_frame, pass, cascade) => batch.drawShadow(pass, cascade),
    isIdle: () => coreOf(ctx).meshes.isIdle(),
  };
}
```

Add it to `createGameFeatures` in `src/app/features.ts`. All hooks are optional. `init` may be async.

## 4. Frame order

`renderer.render(snapshot, camera, observers, realDt)` runs the hooks in this order. In every pass the core opens, group 0
is already bound.

| Hook | You draw into | Notes |
|---|---|---|
| `prepare(frame)` | nothing | CPU work: culling, uploads, `frame.lights.push(...)`, exposure hints. Frame uniforms are written after all `prepare` hooks. |
| `compute(frame, encoder)` | your own passes | `scene.*` still holds the previous frame. |
| `drawShadow(frame, pass, cascade)` | one shadow cascade | Depth only; section 11. |
| `drawGBuffer(frame, pass)` | six colour targets and depth | Compare `greater`; section 8. |
| *core* | | Copies depth to `scene.depthOpaque`; occlusion, contact shadows, deferred lighting; copies colour to `scene.colorCopy` if someone requires it. |
| `drawWater(frame, pass)` | HDR, velocity and `SUN_LIT_FORMAT` (green alone) | Depth writable, compare `greater-equal`. The pass is skipped when every feature with the hook answers `hasWater()` false. |
| *core* | | Copies depth to `scene.depth` and builds `scene.depthHalf`. |
| `drawBackground(frame, pass)` | HDR | Depth read-only; compare `equal` at clip z = 0 touches sky pixels only. |
| `compositeAtmosphere(frame, encoder, hdrTarget)` | your own passes, the last into `hdrTarget` | Load it, never clear it. |
| `preTransparent(frame, encoder)` | your own targets | Half-resolution volumes. Never touch the HDR target here. |
| *core* | | Copies colour to `scene.colorCopyTransparent` if required; meters the exposure. |
| `drawTransparent(frame, pass)` | HDR, blended | Premultiplied alpha, depth read-only, compare `greater-equal`; section 12. |
| *core* | | Temporal resolve, bloom, tone map. |
| `drawOverlay(frame, pass)` | the canvas | Display resolution, sRGB-encoded values, no depth. |

Rules that hold everywhere:

- **Never sample a live attachment.** Use the published copies. WebGPU rejects the whole pass otherwise.
- **Every HDR write goes through `writeHdr()`.** One NaN spreads through bloom and the temporal history.
- Pipelines must match the pass exactly: six colour targets in `drawGBuffer`, three in `drawWater`, one elsewhere, formats
  from `RENDER_FORMATS`.
- Restore the scissor and viewport if you change them in a pass the core opened.
- The internal resolution changes while the game runs. Size your targets with `core.createTarget` and rebuild bind groups
  when a resource's version changes.
- Colour copies exist only if a feature lists them in `requires`. Otherwise you get a 1 x 1 black texture.

## 5. Bind groups

WebGPU gives four:

| Group | Content |
|---|---|
| 0 | The core's: frame uniforms, samplers, blue noise (`ctx.frameBindGroupLayout`) |
| 1 | In `drawShadow` the cascade (`coreOf(ctx).shadowPassLayout`, already bound). Elsewhere yours: put shared resources here |
| 2, 3 | Yours: material, then object or instances |

`#include "frame"` declares group 0:

| Binding | Name | |
|---|---|---|
| 0 | `frame` | `FrameUniforms`, 2016 bytes |
| 1, 2 | `linearClamp`, `linearRepeat` | trilinear |
| 3 | `nearestClamp` | for depth and integer lookups |
| 4 | `shadowCompare` | comparison sampler |
| 5 | `blueNoiseTex` | 64 x 64, four channels; read it with `blueNoise(pixel)` |
| 6 | `anisoRepeat` | 8x anisotropic; fragment stage only |
| 7 | `lightGrid` | the frame's local lights and which of them reach where, 36864 bytes; declared by the chunk `local_lights` |

Members of `frame` used most:

| Member | |
|---|---|
| `viewProj` | Rasterise with this. Carries the temporal jitter |
| `viewProjUnjittered`, `prevViewProj` | For motion vectors |
| `renderSize`, `displaySize` | width, height, 1/width, 1/height |
| `exposure` | x = exposure multiplier, y = EV100, z = quality scale, w = render scale |
| `time` | x = seconds, y = frame time, z = frame index, w = 1 if noise may animate |
| `sunDir`, `sunIlluminance` | Sun at the camera, unoccluded, lux |
| `counts` | x = bodies, y = lights, z = frame index, w = index of the star |
| `bodies[4]` | `BodyUniform`: centre, axes, sun direction, atmosphere, ocean, shape, rings |

The struct is mirrored in `src/render/core/frame/uniforms.ts`. Change both together.

**Shared resources in your group.** `createSceneBindings` writes the declarations, layout and entries for you:

```ts
const scene = coreOf(ctx).createSceneBindings(1, firstBinding, ['shadow', 'cloudShadow']);
// paste scene.wgsl into the shader, spread scene.layoutEntries into the layout,
// and rebuild the bind group from scene.entries() whenever scene.version() changes
```

| Set | Declares |
|---|---|
| `shadow` | `shadowCascades`, `shadowU` |
| `transparency` | `aerialPerspectiveTex`, `cloudsScreenTex`, `cloudsDepthTex`, `aerialTransmittanceTex`, `shellScatterTex` |
| `sceneDepth`, `sceneDepthOpaque`, `sceneDepthHalf` | `sceneDepthTex`, `sceneDepthOpaqueTex`, `sceneDepthHalfTex` |
| `sceneColor`, `sceneColorTransparent` | `sceneColorTex`, `sceneColorTransparentTex` |
| `atmosphereLuts` | `transmittanceLut`, `skyIrradianceLut`, `skyViewLut` |
| `env` | `envProbeCube`, `envSh9` |
| `cloudShadow` | `cloudShadowMapTex`, `cloudCoverageMapTex` |
| `rings` | `ringDepthTex` |
| `oceanNearField`, `oceanWetness`, `plasmaWindow` | the uniform of the same name |
| `gbuffer` | `gbufferAlbedoTex`, `gbufferNormalTex`, `gbufferMaterialTex` |

## 6. Conventions

**Units.** Metres, radians, seconds. Luminance in cd/m², illuminance in lux, linear sRGB. Multiply by `frame.exposure.x`
before writing to the HDR target ("pre-exposed").

**Positions are camera-relative, in ROOT axes.** Subtract the eye from the object in float64 on the CPU, then narrow to
float32. `frame.bodyPose(id)` and `frame.vesselPose(id)` have done it. Never send an absolute position to the GPU: at the
Moon's distance float32 steps by 32 m.

**View and depth.** Right-handed, +Y up, the camera looks down -Z. Depth is reversed with an infinite far plane:
`depth = 0.05 / distance along the view axis`, and the sky is exactly 0.

**Screen.** UV (0, 0) is top left. For a ray from a pixel call `viewRay(uv)`, never build it from the camera axes: a camera
may carry a lens shift (`CameraState.lensShift`), which moves the picture off the axis. For the same reason cull with
`frustumTangents`, not with a symmetric frustum.

**Motion.** `prev*` members of a pose are relative to the *previous* eye, so
`prevClip = frame.prevViewProj * vec4f(prevPosRelPrevEye, 1)` is exact.

**Frame bodies.** `frame.bodies` is not every body: it is the origin's body, its ancestors up to the star and its children,
at most 4, ordered by id. Find an index by id every frame; it may be missing. `frame.bodyPose(id)` works for every body.

**The origin moves.** ROOT positions are relative to `snapshot.frame.origin`, which changes when the ship enters another
body's sphere of influence. Within a frame nothing needs doing. If you keep a ROOT position *between* frames you must move
it, or it jumps by hundreds of thousands of kilometres:

```ts
import { observeFrame, rebaseHeldAt } from '@/core/access/frameAccess';
import { FrameEpochTracker, rebasePoint } from '@/core/math/frame';

const change = observeFrame(epochs, frame.snapshot.frame);     // epochs = new FrameEpochTracker()
if (change.kind === 'drop') held = null;
else if (change.kind === 'rebase') held.rRoot = rebasePoint(held.rRoot, rebaseHeldAt(change.rebase, frame.snapshot.ut - held.ut));
```

Better: keep state relative to a body or a vessel.

**Precision near a planet.** Use `bodies[i].cameraUp.w` (camera distance) and `bodies[i].sunDir.w` (camera altitude), which
come from float64, and `altitudeAt()` of `atmosphere_common`. `length(center) - radius` loses metres.

## 7. Shaders

`ctx.shaders.createModule(label, wgsl)` expands `#include "name"`, each chunk once. Compile errors go to
`window.__test.errors` with the line. `ctx.shaders.register(name, wgsl)` adds or replaces a chunk.

| Chunk | Gives you |
|---|---|
| `frame` | Section 5, plus `writeHdr`, `viewRay`, `positionFromDepth`, `projectToUv`, `velocityFromClip`, `blueNoise`, `nearestBody`, `rootToFixed`, `bodyToSphere`, `luminance` |
| `fullscreen` | `FullscreenOut`, `fullscreenVs` |
| `hash`, `noise` | `hash4` (same bits as the TypeScript), `valueNoise3`, `gradientNoise3`, `fbm3` |
| `gbuffer` | Section 8 |
| `brdf` | `Surface`, `AmbientInput`, GGX, Burley, clearcoat, cloth |
| `brdf_terrain`, `brdf_regolith`, `brdf_water` | The surface models. A feature may replace them |
| `eclipse` | `sunVisibility(pos, sunDir)`: every planet's shadow, night sides included |
| `rings` | `ringSunTransmittance(pos, sunDir)` |
| `atmosphere_common` | Table mappings, `altitudeAt`, `atmosphereSunTransmittance`; `skyShineIrradiance`, `shineOnLevel` for what a moon or planet gives through the air; `cloudFarLight`: what clouds known by their cover alone leave of a light |
| `far_atmosphere` | `farShellTransmittance`, for something behind a planet's limb |
| `shadows` | `sampleSunShadow`, `sampleSunShadowSoft`, `sampleSunShadowHard`; `sampleShineShadow` for the light of a moon or planet |
| `shadow_pass` | `shadowPass.viewProj`, for casters |
| `cloud_shadow` | `cloudLight`, `cloudShadow`; `cloudBeamShare` for a light from any direction |
| `transparency` | `applyAtmosphere`, `shellScatterAt` |
| `upsample` | `upsampleDepthAware` |
| `local_lights` | `localLightSample` |

**Pipelines.** `core.fullscreenPipeline({ label, fragment, targets, layouts, depthStencil })` draws one triangle with your
`fs(in: FullscreenOut)`; `frame` and `fullscreen` are included. Wrap any other pipeline in `core.shaders.tracked(() => ...)`.
Both are rebuilt when a chunk they include is replaced, so call `.get()` where you draw and do not keep the result.

**Compile ahead.** A pipeline created at first use freezes the game for up to a second. Start them all in `init`:

```ts
const ahead = core.shaders.warm([march, composite]);
await loadMyData();          // runs beside the compilation
await ahead;
```

Include the pipelines of rare events (the first splash). A pipeline used inside `init` itself is a plain `.get()`.

**Replacing a surface model.** Register a chunk with the same name and the same two functions, `brdfTerrainDirect(s, l)` and
`brdfTerrainAmbient(s, a)` (or `Regolith`, `Water`). `Direct` returns BRDF times the cosine; the caller multiplies by lux.
Prefix your helper functions, since all three live in one module. Register before the first `await` of `init`, or the
lighting is compiled twice.

## 8. G-buffer

| Target | Content |
|---|---|
| RT0 `rgba8unorm-srgb` | Base colour (write linear), a = baked occlusion |
| RT1 `rg16float` | `octEncode(normal)` in ROOT axes |
| RT2 `rgba8unorm` | Roughness, metallic, material id, material parameter |
| RT3 `rg16float` | Screen velocity in UV, current minus previous |
| RT4 `rgba8unorm` | Tangent angle, anisotropy, clearcoat, clearcoat roughness |
| RT5 `rgba16float` | Emitted light, pre-exposed |

```wgsl
#include "gbuffer"
let vel = velocityFromClip(in.currClip, in.prevClip);    // both unjittered
var o = gbufferPack(albedo, ao, n, roughness, metallic, MATERIAL_STANDARD, wetness, vel, emissive * frame.exposure.x);
o.extra = gbufferExtra(n, tangent, anisotropy, clearcoat, clearcoatRoughness);   // MATERIAL_STANDARD only
return o;
```

| Material | Parameter (RT2.a) | For |
|---|---|---|
| `STANDARD` | wetness | Hardware |
| `TERRAIN` | wetness | Ground on a body with air; a giant's cloud deck |
| `REGOLITH` | crater freshness | Airless ground (Hapke) |
| `WATER` | `encodeWaterDepth(metres)` | The far sea |
| `CLOTH` | translucency | Parachutes |
| `DISPLAY` | brightness | Screens: write the image at full brightness to RT5, do not multiply the brightness in |
| `INTERIOR` | unused | A cabin lit by its own feature. RT5 is all of its light, pre-exposed by `frame.cabinExposure` |

- Terrain and regolith use RT4 differently: b belongs to the terrain's own shading and a is the smallest shadow blur,
  `encodeShadowSoftness(metres)`. Write 0 close to the camera, or a ship's shadow blurs too.
- `gbuffer.albedo`, `gbuffer.normal` and `gbuffer.material` can be read from `drawWater` on. **Never set a bind group that
  contains them inside `drawGBuffer`**, even unused. Give them a group of their own.
- Missing or wrong velocity shows as ghosting. Write it for everything that moves on the screen.

**The sea** has two halves. The terrain writes the far sheet as `MATERIAL_WATER`; the ocean draws waves near the camera in
`drawWater`. `ocean.nearField` holds the distances of the hand-over, and whoever draws the sheet discards it inside
`fadeStart`, so the G-buffer holds the seabed there.

## 9. Shared resources

```ts
ctx.resources.publish('atmosphere.skyViewLut', texture.createView());   // the same object again costs nothing
const view = ctx.resources.get('ui.navball');                            // always usable: a neutral default until published
ctx.resources.version('ui.navball');                                     // rebuild your bind group when it changes
```

| Keys | Published by |
|---|---|
| `atmosphere.transmittanceLut`, `.skyViewLut`, `.skyIrradianceLut`, `.aerialPerspective`, `.aerialTransmittance`, `.shellScatter` | atmosphere |
| `clouds.shadowMap`, `.coverageMap`, `.screen`, `.depth` | atmosphere |
| `env.probeCube`, `env.sh9` | sky |
| `ocean.displacement`, `.derivatives`, `.nearField`, `.wetness` | ocean |
| `vfx.plasmaWindow` | vfx |
| `ui.navball`, `ui.mfd`, `ui.scrimRects` | user interface |
| `scene.*`, `gbuffer.*`, `shadow.*`, `rings.opticalDepth`, `post.reactive` | core |

The comment on each key in `render.ts` states its format, units and validity. Notes:

- Do not hold a view across frames without watching its version.
- What the lighting reads (`atmosphere.*`, `env.*`, cloud shadows) must be up to date by the end of `compute`.
- Where the cloud shadow maps lie is CPU data: `coreOf(ctx).setCloudShadowParams({ near, far })`, every frame.
- `ui.scrimRects` blurs the picture behind menu panels. Write it with `writeScrimRects` before the frame, at most 8
  rectangles. CSS `backdrop-filter` over the canvas is too slow to use.
- A value only you read does not need a key.

## 10. Lighting

For every G-buffer pixel the core computes: sun x eclipses x air x clouds x rings x cascade shadow x contact shadow, plus
ambient light, planetshine, local lights and RT5. Your surface gets all of it for free.

**A shader that lights itself** (water, a lit particle) must do the same, with the same functions:

```wgsl
let e = frame.bodies[bi].sunDir.xyz;
let rel = pos - frame.bodies[bi].center.xyz;
let r = length(rel);
let cloud = cloudLight(pos, i32(bi), rel / r, r, e);     // x = share left in the beam, y = share that arrives at all
let sun = frame.sunIlluminance.rgb * sunVisibility(pos, e)
        * atmosphereSunTransmittance(transmittanceLut, bi, r, dot(rel / r, e))
        * sampleSunShadow(pos, n, pixel) * cloud.x;
```

- `cloud.y - cloud.x` is light the cloud base scatters: add it as ambient, without cast shadows.
- `atmosphereSunTransmittance` does not contain the planet's own shadow. That is `sunVisibility`.
- **Ambient has two sources and they are alternatives.** Terrain and water take the sky table, hardware takes the
  environment probe, which already contains the sky. Adding both lights the surface twice.
- Planetshine: by night, where the star gives nothing, the cascades serve the brightest other body in the sky
  (`sampleShineShadow`). By day the baked occlusion in RT0.a holds it off. A closed interior must write 0 there.
  Where a body has air, that light passes it and the air scatters it as it does the star's: the beam is dimmed by the same
  table, and what the sky gives of it (`skyShineIrradiance`) is ambient, so a shadow by moonlight is blue and not black.

**Local lights.** Push a `LocalLight` in `prepare`: point, capsule (a line) or spot, intensity in candela. Push every
lamp there is: the core drops the ones whose range is out of the picture and keeps 256, the brightest at the camera first,
and a crowd past 192 dims towards the last place, so none comes or goes at once. A pixel evaluates only the lights whose
range reaches its tile and depth, so `range` is what a lamp costs. `radius` softens a light close to a surface. Only the two
brightest spots with `castShadow` cast shadows. In a forward shader:

```wgsl
#include "local_lights"
var near = lightsNear(posRelCam);
for (var i = nextLight(&near); i != NO_LIGHT; i = nextLight(&near)) { /* localLightSample(i, ...) */ }
```

**Reference levels** (sunny 16: EV100 = log2(lux / 3.77)):

| | cd/m² |
|---|---|
| Sun's disc | 1.9e9 |
| White paint in full sun (128,000 lux) | 32,600 |
| Sunlit ground on Earth | about 8,000 |
| Sunlit lunar regolith | 4,900 |
| A bright display | 300: invisible in sunlight, right in a cabin |
| Regolith under a full Earth | 0.57 |

## 11. Shadows

One set of maps: the star's by day, the brightest planet's or moon's by night (`frame.shadowDirRoot` is then the direction to
it; choose casters by it). Up to 8 cascades, with radii from 12 m to 1500 km around the camera (`CASCADE_RADII`), and one for a whole distant body.
Near ones are drawn every frame, far ones every few frames.

`frame.sunShare` (`frame.misc.y` in WGSL) is how much of the star's disc lights what stands at the camera, behind bodies and
behind far ground. Ask it whether it is day; multiply by it what is lit near the camera without a shadow lookup of its own.

**To receive** in a forward shader: binding set `shadow`, `#include "shadows"`, then
`sampleSunShadow(posRelCam, normal, vec2u(fragCoord.xy))`. `sampleSunShadowHard` is one tap, for surfaces whose own detail
hides the edge.

**To cast,** use a mesh batch, which follows the rules below. By hand:

- Depth-only pipeline: `depth32float`, `depthCompare: 'less'` (not reversed here), `unclippedDepth: true`, `cullMode: 'none'`,
  `depthBias: 2`, `depthBiasSlopeScale: 1.5`. Groups 0 and 1 are bound. Output `shadowPass.viewProj * vec4f(posRelCam, 1)`.
- **Things that move draw only when `cascade.everyFrame` is true.** The other cascades are kept for several frames, and a
  ship in one leaves its shadow behind. A craft that stands still on its body (`VesselPose.atRest`) counts as fixed, and so does a
  ship under way in a map as coarse as `heldInTurn` says (`VesselPose.moved`; a mesh batch asks it for each instance).
- Things fixed to the ground draw into every cascade whose `anchor` is their body.
- Cull against `cascade.viewProj` in x and y only. Do not cull by distance from the camera (the footprint is a band at low
  sun) and do not cull by z towards the sun.
- Skip casters smaller than half of `cascade.texelSize`.

## 12. Transparents

The atmosphere is already in the picture when `drawTransparent` runs, so each fragment applies it itself:

```wgsl
#include "transparency"
// + the binding set 'transparency'
let c = applyAtmosphere(uv, distanceFromEye, premultipliedPreExposedColour, alpha);
return vec4f(writeHdr(c.rgb), c.a);          // blend: one, one-minus-src-alpha
```

It also hides what is behind a cloud. Its volume reaches 3,277 km. Something further away behind a planet's limb needs
`farShellTransmittance` and `shellScatterAt`: blend `alpha * (T * colour + S)` instead.

**A volume (plume, smoke, plasma)** is marched at half resolution and composited:

```ts
init(c) {
  target = core.createTarget('my-vfx.half', 'rgba16float', 0.5);
  march = core.fullscreenPipeline({ label: 'my-vfx.march', layouts: [marchLayout], targets: [{ format: 'rgba16float' }], fragment: MARCH });
  comp = core.fullscreenPipeline({ label: 'my-vfx.composite', layouts: [compLayout], fragment: COMPOSITE,
    targets: [{ format: RENDER_FORMATS.hdr, blend: PREMULTIPLIED }],
    depthStencil: { format: RENDER_FORMATS.depth, depthWriteEnabled: false, depthCompare: 'always' } });
},
preTransparent(frame, encoder) {
  const pass = encoder.beginRenderPass({ colorAttachments: [{ view: target.view, loadOp: 'clear', storeOp: 'store' }],
    timestampWrites: ctx.perf.gpuPass('my-vfx.march') });
  pass.setBindGroup(0, frame.frameBindGroup);
  pass.setPipeline(march.get()); pass.setBindGroup(1, marchGroup); pass.draw(3);
  pass.end();
},
drawTransparent(_frame, pass) { pass.setPipeline(comp.get()); pass.setBindGroup(1, compGroup); pass.draw(3); },
```

```wgsl
// march: stop at the farthest depth of the 2 x 2 block
let ray = viewRay(in.uv); let len = length(ray);
let tScene = viewZFromDepth(textureLoad(sceneDepthHalfTex, vec2i(in.position.xy), 0).r) * len;
let steps = max(4, i32(f32(BASE_STEPS) * frame.exposure.z));
// composite
let d = textureLoad(sceneDepthTex, vec2i(in.position.xy), 0);
let v = upsampleDepthAware(volumeTex, sceneDepthHalfTex, in.uv, d, false);
let c = applyAtmosphere(in.uv, distanceToVolume, v.rgb, v.a);
```

For refraction, require `scene.colorCopyTransparent`, or
`scene.colorCopy` in `drawWater`.

## 13. Meshes

`coreOf(ctx).meshes` draws instanced models with levels of detail, shadows and textures.

```ts
batch.begin(frame);
batch.add(model, instanceInFrame(vesselPose, localPos, localRot, { bodyFixed: false, soot: 0.3 }));
batch.finish();          // once per frame, in prepare
```

- `bodyFixed` decides the shadow cascades (section 11): true for structures on the ground and craft at rest
  (`VesselPose.atRest`), false for anything that flies.
- For a body, pass `{ originRelCam: p.centerRelCam, q: p.qFixedToRoot, prevOriginRelCam: p.prevCenterRelCam, prevQ: p.prevQFixedToRoot }`.
- Per instance: `temperature` (glows above 500 K), `soot`, `frost`, `wetness`, `fade`, `emissiveScale`, `sky` (how much of the sky's light comes
  to where it is), `tint` (a livery: linear rgb over the paint of `standard` materials, and its strength; bare metal keeps its colour).
- `addRows` takes the place as a 3x4 matrix, for a caller that keeps its items' matrices.
- What stands in numbers (a town, a parked fleet) goes into `meshes.createStands(label)` and not into a batch: a `stand()` a thing, whose
  pieces are `put` in its own axes and stay on the card. `draw` lists what each layer (`SEEN`, `FINE`, `COARSE`) takes of it, again only after
  `clear()`; a frame says where the thing is (`show`). Its models have one level each: whoever lists picks it.
- `ModelData`: LOD 0 first, all sharing one material list, counter-clockwise front faces. The switches are by projected size
  (220, 60 and 16 pixels unless you pass `lodPixels`) and are dithered.
- `PbrMaterialDef`: `emissive` in cd/m². Normal maps have +Y up. `orm` is occlusion, roughness, metal. `alphaCutoff` makes a
  grating, `doubleSided` a thin sheet. `laid` is paint that lies ON another surface (a line on a deck): its faces are drawn just over
  what they lie on, blended into its colour and roughness as they cover a pixel, with their own clear coat, and change nothing else of it.
- A texture is a URL under `public/assets` or an id given to `registerProceduralTexture`. Until it has loaded, the material's
  factors are used.
- Hulls get a wet line at the water by themselves.

**Uploads are budgeted.** The texture store writes at most 2 MiB a frame, because a large upload stalls the GPU process for
hundreds of milliseconds. A feature that uploads geometry or textures while the game runs asks first:
`if (meshes.takeUploadBytes(bytes, 'my-feature')) write();`, else it tries again next frame.

## 14. Exposure

The camera adapts by itself. It meters **lit geometry, water and clouds, before transparents are drawn**, so it cannot see
a plume or a ring. Tell it, in `prepare`, every frame the thing is in view:

| Call | For |
|---|---|
| `core.addEmissiveHint(luminance, coverage)` | Something that glows: a plume, a fireball. cd/m² and the share of the frame it covers |
| `core.addEmissiveHint(0, 0, true)` | One may stand in a cabin's windows: the meter measures how bright they show it |
| `core.addEmissiveHint(l, c, false, region, lights)` | `region` lets the meter measure what was drawn; `lights` says it lights the scene around it, so at night the flame may clip |
| `core.addLitHint(luminance, coverage)` | A transparent surface the sun lights, such as rings |
| `core.addLitHint(l, c, true)` | An opaque one that should set the exposure, such as a giant's disc |

What to expect:

- In sunlight the exposure stays within half a stop of sunny 16, so white paint is near white and a flame clips.
- Interior views meter the cabin within 8 m, and tone down what is seen through the windows so it is not a white sheet.
- A change of view kind adapts in a fraction of a second. Within a view it opens slowly and stops down slowly.
- A camera rig can take over with `CameraState.exposureHint`; `exposureCompensation` and `minEv100` adjust the metered value.

The rules are in `src/render/core/post/exposure.ts` and the display curve in `post/tonemap.ts`. `renderer.exposureInfo()`
says what the meter decided and why. To look at a scene without the meter use `?ev=<EV100>` in a lab.

## 15. Temporal resolve and captures

The picture is jittered and accumulated over frames. A pattern that changes without moving (wind waves, turbulent smoke)
blurs into its own history: require `post.reactive` and draw into it from `compositeAtmosphere` or `preTransparent` with
`loadOp: 'load'` and blend operation `max`. 0.3 to 0.5 is usually enough.

A light smaller than a pixel that flickers under the jitter is rejected as noise and does not bloom. Keep it stable.

**Reference images** use `window.__test.renderExact(frames)`, which restarts every sequence and renders exactly that many
frames, so the picture is the same on every load. If your feature accumulates over frames, implement `resetTemporal()`:

- drop every history (reprojected clouds, foam, progressive maps) and snap smoothed values to their targets;
- take phases from `coreOf(ctx).sequenceIndex()`, not from `frame.frameIndex`;
- do not animate noise when `frame.animate` is false;
- report loading in `isIdle()`: a capture waits for it.

## 16. Quality and performance

**`frame.qualityScale`** (0.5 to 1, `frame.exposure.z` in shaders) falls when the GPU is late. Multiply step and particle
counts by it. Scale counts, never the look, and do not branch on a threshold: the switch pops. Resolution drops only after
this has reached 0.5.

**A quality setting** is a `FeatureQualityDecl` on `RenderFeature.quality`: levels from `low` to `ultra` with your own
parameters, a cost model and a weight for the automatic choice (`src/render/atmosphere/quality.ts` is a short example).
Read it where it is used, every frame: `coreOf(ctx).quality.params('mySetting', MY_QUALITY)['steps']`.
Ultra is the reference look. A setting that reallocates memory is `apply: 'rebuild'` and handles `quality.onRebuild`.

**Measuring.** Name your passes `<feature>.<pass>` and give each `timestampWrites: ctx.perf.gpuPass(name)`. `window.__perf`
holds the results. Then:

- `?perf=features` puts each feature's draws in a pass of its own, for an exact cost.
- `?governor=off&scale=1` pins quality and resolution. Where the GPU has no timestamp queries the governor goes by the
  intervals between frames, and steps down only when the CPU cannot be what is late. Late frames that are all alike may
  be the display's: the governor tries its floor for a third of a second, once, and gives the picture back if that
  brings the frames no sooner.
- `labs/crowd/` is the game's own features over a pad with parked craft and lamps (`&craft=60&lamps=200&hour=23`).
- **Measure with the GPU busy.** A fast card clocks down on a light scene and reports two to five times too much.
  `src/app/ballast.ts` (`&ballast=`) loads it.
- Compare medians over several windows; one hitch from another program is a window's 99th percentile.

## 17. Labs and tests

A lab is a page with your feature, a fake simulation and no game around it, made with `createLabApp` of
`@/render/core/lab`; `labs/shell` is one, with every feature. `createLabPlanetFeature` is a
smooth stand-in planet. Addresses take:

| Parameter | |
|---|---|
| `body=&lat=&lon=&alt=&heading=&pitch=` | Stand on a body (degrees, metres) |
| `vessel=<id or active>&offset=x,y,z` | Relative to a ship |
| `orbit=<yaw>,<pitch>,<distance>` | Around the active ship |
| `fov=`, `kind=interior\|external\|map` | The camera |
| `ev=`, `ec=`, `minev=` | Exposure: forced, compensation, lower bound |
| `scale=`, `governor=off`, `perf=features` | Measuring |
| `deterministic=1`, `paused=1` | Fixed steps, frozen time |
| `frameorigin=<body>` | The same frame about another origin. A feature that keeps ROOT positions looks different |

Browser specs live in `tests/browser/<package>` and run in the installed Chrome.
Only one WebGPU browser may run on a machine at a time: start them through `node tools/dev/heavy.mjs --class=gpu -- ...`.

## 18. Checklist

- [ ] Unique `id`, passes named `<id>.<pass>` with timestamps.
- [ ] Positions camera-relative from float64. Nothing in ROOT kept between frames.
- [ ] Velocity written for everything that moves.
- [ ] HDR writes through `writeHdr`; transparents through `applyAtmosphere`.
- [ ] Copies sampled, never attachments; bind groups rebuilt when versions change.
- [ ] Moving casters only in `everyFrame` cascades.
- [ ] Pipelines warmed in `init`; uploads inside the frame's budget.
- [ ] Counts scale with `qualityScale`; no animation when `frame.animate` is false; `resetTemporal` drops histories.
- [ ] `isIdle()` reports loading.
- [ ] A lab page, and pictures you have looked at.
