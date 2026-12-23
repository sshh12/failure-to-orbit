/**
 * Reentry plasma: the bow-shock layer wrapped around the windward side of a vessel, the sheath of glowing
 * gas that leaves its shoulder and the streaked wake it closes into, marched at half resolution in a box
 * aligned with the air flow.
 *
 * The vessel is represented by a shape proxy (`reentryProxy`, plasmaModel.ts): a blunt body of revolution, a
 * spherical cap of the nose radius on a tapering afterbody. It comes from PartVisualDef.reentryShape of the
 * windward part when present (a capsule: heat shield, shoulder, back shell), else from the parts' bounds (a
 * cylinder with a shallow cap turned into the wind). The shock stands off the wall by `standoff x nose
 * radius` at the stagnation point and further where the wall turns away from the flow; the gas in the layer
 * streams from the stagnation point outwards along the wall, and its streaks move with it. Emission follows
 * the heat flux, the colour runs from orange through pink to white-violet with the air speed, and the whole
 * flickers at 8 - 30 Hz. `plasmaIntensity` shapes it: a faint rim of orange at 0.3, a white-hot cap with a
 * long streaming wake at 1.
 */
import { isPresentableVessel } from '@/core/access/presentable';
import { PLASMA_WINDOW_BYTES, type FrameContext, type LocalLight, type RenderContext } from '@/core/contracts/render';
import { hashToUnit, hashU32, quat, v3, type Vec3 } from '@/core/math';
import type { Tracked } from '@/render/core';
import type { VfxCommon } from './common';
import type { VfxData } from './data';
import { BASE_GLOW, capHeight, plasmaColor, plasmaLuminance, plasmaSources, plasmaWindowRadiance, reentryProxy } from './plasmaModel';
import { boxRegion, createVolumePipeline, type EmitterHint, type VolumeItem } from './volumes';

export const MAX_PLASMA = 4;
const INST_FLOATS = 40;
/** Seconds one cycle of the flow maps of the shock layer takes. */
const FLOW_CYCLE = 0.4;
/** Smooth value noise in [-1, 1] for the flicker. */
function flickerNoise(x: number, seed: number): number {
  const i = Math.floor(x);
  const f = x - i;
  const a = hashToUnit(hashU32((i + seed * 7919) >>> 0)) * 2 - 1;
  const b = hashToUnit(hashU32((i + 1 + seed * 7919) >>> 0)) * 2 - 1;
  return a + (b - a) * f * f * (3 - 2 * f);
}

const WGSL = /* wgsl */ `
#include "vfx_common"
#include "vfx_volume"
struct PlasmaInst {
  origin: vec4f,    // xyz = centre of the proxy's shoulder plane relative to the camera, w = length of the box downstream (m)
  windX: vec4f,     // xyz = unit direction of the air flow (ROOT axes), w = radius of the box (m)
  windY: vec4f,     // xyz, w = start of the box upstream (m, negative)
  windZ: vec4f,     // xyz, w = march steps
  bodyAxis: vec4f,  // xyz = axis of the proxy in the wind frame (windward cap -> lee end), w = shoulder radius (m)
  bodyDim: vec4f,   // x = nose radius of the cap (m), y = length of the afterbody (m), z = radius of its lee end (m), w = shock standoff at the stagnation point (m)
  color: vec4f,     // rgb = colour x luminance (cd/m^2), w = flicker gain
  params: vec4f,    // x = scroll of the wake streaks (m), y = intensity 0..1, z = seed, w = e-folding length of the wake (m)
  flow: vec4f,      // x = phase of the flow maps of the shock layer (cycles), y = emission of the wake relative to the layer, zw unused
  sat: vec4f,       // the parts' source brightness: x, y, z = 1 / (cd/m^2) of the shock layer, the skirt and the wake's core; w = the share of the band the gas's lines take
}
@group(2) @binding(0) var<storage, read> plasmaInst: array<PlasmaInst, ${MAX_PLASMA}>;

struct VOut { @builtin(position) pos: vec4f, @location(0) @interpolate(flat) inst: u32 }
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VOut {
  let I = plasmaInst[ii];
  var o: VOut;
  o.pos = volumeBoxVertex(vi, I.origin.xyz, I.windX.xyz, I.windY.xyz, I.windZ.xyz, vec3f(I.windY.w, -I.windX.w, -I.windX.w), vec3f(I.origin.w, I.windX.w, I.windX.w));
  o.inst = ii;
  return o;
}

struct BodyAt {
  sd: f32,     // distance to the wall (m, negative inside)
  n: vec3f,    // unit direction away from the wall (wind frame)
}
/// The blunt body of revolution at 'p' (wind frame, origin at the centre of the shoulder plane): a spherical
/// cap on the windward side of the plane, a frustum on the lee side.
fn plasmaBody(I: PlasmaInst, p: vec3f) -> BodyAt {
  let a = I.bodyAxis.xyz;
  let Rb = I.bodyAxis.w;
  let Rn = I.bodyDim.x;
  let hh = 0.5 * I.bodyDim.y;
  let Rt = I.bodyDim.z;
  let h = dot(p, a);
  let radial = p - a * h;
  let rho = length(radial);
  let rdir = radial / max(rho, 1e-4);
  var o: BodyAt;
  // Cap: the nearest point of the sphere when that lies on the cap, else the rim.
  let cz = sqrt(max(Rn * Rn - Rb * Rb, 0.0));
  let toC = p - a * cz;
  let lc = max(length(toC), 1e-4);
  var dCap: f32;
  var nCap: vec3f;
  if (h <= 0.0 && Rn * rho <= Rb * lc) {
    dCap = lc - Rn;
    nCap = toC / lc;
  } else {
    // On the lee side of the plane the cap ends in the disc that the afterbody stands on.
    let e = vec2f(max(rho - Rb, 0.0), h);
    dCap = length(e);
    nCap = normalize(rdir * e.x + a * e.y + a * 1e-5);
  }
  // Afterbody: a capped cone from (Rb, 0) to (Rt, 2 hh).
  let q = vec2f(rho, h - hh);
  let k1 = vec2f(Rt, hh);
  let k2 = vec2f(Rt - Rb, 2.0 * hh);
  let ca = vec2f(q.x - min(q.x, select(Rt, Rb, q.y < 0.0)), abs(q.y) - hh);
  let cb = q - k1 + k2 * clamp(dot(k1 - q, k2) / dot(k2, k2), 0.0, 1.0);
  let inside = cb.x < 0.0 && ca.y < 0.0;
  let da = dot(ca, ca);
  let db = dot(cb, cb);
  let dF = select(1.0, -1.0, inside) * sqrt(min(da, db));
  if (dCap < dF) {
    o.sd = dCap;
    o.n = nCap;
  } else {
    o.sd = dF;
    let e = select(cb, vec2f(ca.x, ca.y * sign(q.y)), da < db);
    o.n = normalize(rdir * e.x + a * e.y + rdir * 1e-5);
  }
  return o;
}

@fragment fn fs(in: VOut) -> VolumeOut {
  let I = plasmaInst[in.inst];
  let R = volumeRay(in.pos, I.origin.xyz, I.windX.xyz, I.windY.xyz, I.windZ.xyz, vec3f(I.windY.w, -I.windX.w, -I.windX.w), vec3f(I.origin.w, I.windX.w, I.windX.w));
  if (R.t1 <= R.t0) { return volumeNone(); }
  let Rb = I.bodyAxis.w;
  let d0s = I.bodyDim.w;
  let k = I.params.y;
  let wakeLen = I.params.w;
  let boxLen = I.origin.w;
  let tc = clamp(-dot(R.ro, R.rd), R.t0, R.t1);
  let dc = length(R.ro + R.rd * tc);
  let d0 = max(0.12 * Rb, 0.3 * dc);
  let s0 = R.t0 - tc;
  let s1 = R.t1 - tc;
  let w0 = sign(s0) * log(1.0 + abs(s0) / d0);
  let w1 = sign(s1) * log(1.0 + abs(s1) / d0);
  let steps = max(10.0, floor(I.windZ.w * vfx.time.w + 0.5));
  let jitter = vfxBlueNoise(vec2u(in.pos.xy)).b;
  let seed = vec3f(I.params.z, I.params.z * 1.7, I.params.z * 0.3);
  let hot = vec3f(luminance(I.color.rgb)) * vec3f(1.3, 1.22, 1.12);
  let fp = 2.0 * frame.cameraUp.w * vfx.half.w;      // footprint of a pixel per metre of distance
  let ph = fract(vec2f(I.flow.x, I.flow.x + 0.5));
  let wa = 1.0 - abs(2.0 * ph.x - 1.0);
  // Is the eye in the vessel itself (a cabin camera)? Then the hull and the cabin stop every ray but those
  // that leave through a window, and those see the layer and the sheath streaming past right outside it.
  let inBody = select(0.0, 1.0, plasmaBody(I, R.ro).sd < 0.0);
  let wakeGain = I.flow.y;
  let a = I.bodyAxis.xyz;
  // AN EMITTING VOLUME IS NEVER BRIGHTER SEEN FROM INSIDE THAN ITS BRIGHTEST PART SEEN FROM OUTSIDE (the lead's law of round
  // 3, 2026-12-15): the gas has a source brightness and an optical depth in its own lines, and its radiance saturates at
  // the source's. Each part of it - the shock layer, the skirt, the wake's core - has ONE source brightness, that of its
  // hottest gas (I.sat: what that gas shows straight across, over the depth reentry.opticalDepth it has there), and
  // its depth goes with its emission (kap = j / S): where it is hot it is as deep as it glows, where it has cooled it is
  // thin and hides nothing (cold gas downstream does not swallow the hot ring at the shoulder). So a part seen across is
  // much as the thin glow was, its long views - the layer's limb, the skirt's ring from behind, the wake along its axis
  // from inside it - saturate at its source, and from inside the wake the eye does not see the sum of the wake's whole
  // length (a white frame, peak g of the mission's chase camera of 2026-12-03). What lies behind the gas - the capsule
  // seen from inside its own wake - is hidden only in the gas's lines: exp(-lineShare x the depth in them).
  let invS = I.sat.xyz;
  var L = vec3f(0.0);
  var Tl = 1.0;
  var tauAll = 0.0;
  var wsum = 0.0;
  var tsum = 0.0;
  for (var i = 0.0; i < steps; i += 1.0) {
    let w = mix(w0, w1, (i + jitter) / steps);
    let ew = exp(abs(w));
    let t = tc + sign(w) * d0 * (ew - 1.0);
    let dt = d0 * ew * (w1 - w0) / steps;
    let p = R.ro + R.rd * t;
    let B = plasmaBody(I, p);
    if (B.sd <= 0.0) { continue; }
    // j: the emission of the parts that saturate (cd/m^2 per m), kap: their depth in their lines (1/m); jThin: the faint
    // gas that is thin from every side (the envelope round the head, the base flow).
    var j = vec3f(0.0);
    var kap = 0.0;
    var jThin = vec3f(0.0);
    // How far round to the windward side this point lies, from a point inside the body (smooth across the
    // shoulder, where the wall normal of the proxy jumps): 1 at the stagnation point, about 0.6 at the
    // windward shoulder of a capsule flying at its trim angle, near 0 at the lee shoulder and behind.
    let m = normalize(p - a * (0.4 * Rb));
    let e = saturate(-m.x);
    // Shock layer: the gas between the bow shock and the wall. Its glow is concentrated where the flow
    // stagnates (density and temperature are highest there: a few hundredths of a radius from the wall, it
    // falls off as e^3 round the face), and it fades out smoothly with the distance from the wall over the
    // standoff, thicker towards the shoulder. Seen face-on it is brightest in the middle (no rim ring); from
    // the side a compact clipped head whose glare the bloom carries. Its turbulence is carried along the
    // wall by the flow (two phases of a flow map, cross-faded): at the stagnation point, where the flow
    // stands still, it only boils; streaks form where the gas runs fast.
    let delta = d0s * (1.0 + 2.0 * (1.0 - e)) * (0.65 + 0.35 * k);
    if (B.sd < 6.0 * delta + 1.6 * Rb && e > 0.0) {
      let v = vec3f(1.0, 0.0, 0.0) - m * m.x;
      let adv = 1.6 * Rb;
      let qa = p - v * (ph.x * adv);
      let qb = p - v * (ph.y * adv);
      let lod = max(t * fp, 0.5 * dt) * 1.2 / Rb;
      // (Drawn out along the flow, six to one: streaks, not blotches.)
      let na = vfxNoiseLod((qa - v * (dot(qa, v) * 0.84)) * (1.5 / Rb) + seed, lod);
      let nb = vfxNoiseLod((qb - v * (dot(qb, v) * 0.84)) * (1.5 / Rb) + seed + vec3f(0.37, 0.71, 0.13), lod);
      let stream = 1.0 - e;
      // AN EMITTER HAS NO DARK PARTS: the structure is brighter streaks in a dimmer glow. The noise's
      // swing below its mean is held to a quarter of its swing above (it went down to 0.15 of the glow: holes in the
      // layer, darker than the gas round them, that read as smoke at night); the glow under the streaks is 0.8 of
      // the layer's, and the mean of the two is about the old mean.
      let swing = (0.6 + 1.0 * stream) * (mix(nb.g, na.g, wa) - 0.5) + (0.45 + 0.9 * stream) * (mix(nb.r, na.r, wa) - 0.5);
      let tex = 0.94 + max(swing, 0.0) + 0.25 * max(min(swing, 0.0), -0.56);
      // (Brightest at the stagnation point, but the layer wraps the whole windward face: from the side it is a
      // crescent that hugs the shield from shoulder to shoulder, not a ball in front of its middle.)
      let face = e * e * (0.3 + 0.7 * e);
      // The gas glows from the bow shock inwards. In front of the shock the air is cold and dark: the layer has
      // a clean outer edge the standoff away from the wall, it is brightest right behind that edge and dimmer
      // towards the cooler wall. (A bell curve about the wall had no edge at all: an airbrushed lobe.)
      let xs_ = B.sd / (1.6 * delta);
      let layer = (1.0 - smoothstep(0.78, 1.0, xs_)) * (0.3 + 0.7 * xs_ * xs_) * (1.5 / delta);
      let heat = saturate(e * e * (0.35 + 0.65 * k));
      // By temperature: white-hot where the flow stagnates, the colour of the gas over the face, towards orange
      // where it has expanded round the shoulder.
      let warm = mix(vec3f(1.0, 0.5, 0.22) * (1.15 * luminance(I.color.rgb)), I.color.rgb, smoothstep(0.25, 0.8, e));
      let jL = mix(warm, hot, heat) * (face * layer * tex * (0.55 + 0.45 * k));
      j += jL;
      // (Along the layer - its limb, the crescent seen from the side - it saturates: a thin, hard-edged layer on the
      // shield, not a lobe of glare.)
      kap += luminance(jL) * invS.x;
      // The hot gas around the head: a faint envelope that reaches a third of a radius out on the windward
      // side (the glare round the head is the bloom's business: a bright envelope would be a halo disc).
      jThin += I.color.rgb * (0.003 * (0.3 + 0.7 * k) * exp(-B.sd / (0.3 * Rb)) * (0.05 + 0.95 * e * e * e) / (0.3 * Rb));
    }
    // Behind the shoulder: the gas leaves the wall as a skirt that is hot where the windward shoulder was hot,
    // necks down behind the body into a filled wake (brighter on its axis than at its edge), and streams away
    // narrowing, dimming and cooling: its glow falls to a twentieth of the layer's within a radius or two
    // (wakeGain) and by as much again within a few body lengths, its colour runs from white-hot through the
    // colour of the gas and orange to dull red, where the trail takes over.
    let xw = p.x;
    if (xw > -0.5 * Rb) {
      let rw = length(p.yz);
      let xs = max(xw, 0.0);
      let Rw = Rb * (0.28 + 0.8 * exp(-xs / (1.3 * Rb))) * (1.0 + 0.012 * xs / Rb);
      // The skirt where it leaves the shoulder: as hot as the shoulder at that azimuth.
      let radial = p - a * dot(p, a);
      let sh = radial * (Rb / max(length(radial), 1e-4));
      let msh = normalize(sh - a * (0.4 * Rb));
      let eSh = saturate(-msh.x);
      let skirtHeat = 0.3 + 2.4 * eSh * eSh;
      let shell = exp(-xs / Rb);
      let wS = 0.14 * Rw + 0.04 * Rb;
      let skirt = exp(-sq((rw - Rw) / wS)) * smoothstep(-0.45 * Rb, 0.2 * Rb, xw) * shell * skirtHeat;
      let core = exp(-sq(rw / (0.62 * Rw))) * smoothstep(0.2 * Rb, 1.6 * Rb, xw);
      // Streamers: the gas is drawn out along the flow into filaments far longer than they are wide, at three
      // scales, in coordinates that shrink with the wake (they converge with it), pushed sideways by a slow
      // warp (they kink), and of very different brightness; what the march cannot resolve is left out (it
      // averages to 1), not turned into grain.
      let foot = max(t * fp, 0.4 * dt);
      let kink = vfxNoiseLod(vec3f((xw - I.params.x * 0.5) * 0.045 / Rb, 0.31, 0.77) + seed * 1.9, foot * 0.045 / Rb);
      let yz = (p.yz + (vec2f(kink.r, kink.g) - 0.5) * (0.5 * Rw)) / Rw;
      let s1 = vfxNoiseLod(vec3f((xw - I.params.x) * 0.05 / Rb, yz.x * 1.6, yz.y * 1.6) + seed * 2.3, foot * 1.6 / Rw);
      let s2 = vfxNoiseLod(vec3f((xw - I.params.x * 1.4) * 0.11 / Rb, yz.x * 4.1, yz.y * 4.1) + seed * 3.7, foot * 4.1 / Rw);
      let s3 = vfxNoiseLod(vec3f((xw - I.params.x * 2.1) * 0.23 / Rb, yz.x * 9.5, yz.y * 9.5) + seed * 5.1, foot * 9.5 / Rw);
      // (Streamers ON a glow, never holes in it - request vfx-16: the three scales' product went down to a fiftieth of
      // its mean, and the sheath's rim stood in dark mottled patches at night; now half the mean glows under them.)
      let lines = 0.44 + 0.5 * (0.12 + 2.6 * s1.r * s1.r) * (0.3 + 1.4 * s2.a) * (0.45 + 1.1 * s3.g);
      let cool = xs / (6.0 * Rb);
      var tint = mix(I.color.rgb, vec3f(1.0, 0.38, 0.15) * luminance(I.color.rgb) * 1.25, smoothstep(0.15, 1.0, cool));
      tint = mix(tint, vec3f(1.0, 0.22, 0.07) * luminance(I.color.rgb) * 1.1, smoothstep(1.0, 3.0, cool));
      // (White-hot only where it leaves the shoulder, and in the middle more than at the edge.)
      tint = mix(tint, hot, saturate(0.45 * k * (1.0 - smoothstep(0.0, 1.4 * Rb, xs)) * (0.4 + 0.6 * exp(-sq(rw / Rw)))));
      // (The skirt keeps the glow of the layer round the shoulder a little longer than the wake core: it is the
      // gas that has just left it, and what wraps the back shell's rim.)
      let along = (0.75 * exp(-xs / (2.0 * Rb)) + 0.25 * exp(-xs / wakeLen)) * (1.0 - smoothstep(0.75, 1.0, xs / boxLen));
      let gSkirt = mix(1.0, wakeGain, smoothstep(-0.3 * Rb, 1.6 * Rb, xw));
      let gCore = mix(1.0, wakeGain, smoothstep(-0.3 * Rb, 1.0 * Rb, xw));
      let jSk = tint * (0.9 * skirt * gSkirt * lines * along * (0.3 / Rb));
      let jC = tint * (core * gCore * lines * along * (0.3 / Rb));
      j += jSk + jC;
      kap += luminance(jSk) * invS.y + luminance(jC) * invS.z;
      // The base flow: the gas that turns in behind the back shell, inside the converging sheath. It is far
      // cooler than the layer, but there is a body length of it: at peak heating the back shell is seen through
      // a streaming glow from every side, and from straight behind the capsule is not a black disc in a ring
      // of fire. (plasmaWindowRadiance counts it: BASE_GLOW.)
      let baseGas = (1.0 - smoothstep(0.7 * Rw, 1.05 * Rw, rw)) * smoothstep(-0.35 * Rb, 0.25 * Rb, xw) * exp(-xs / (1.2 * Rb));
      jThin += tint * (${BASE_GLOW} * k * k * baseGas * (0.5 + 0.5 * lines) / Rb);
    }
    // Only what touches the lens is left out (one in the cabin has the hull between it and the gas).
    let lens = max(smoothstep(0.3 * Rb, 2.0 * Rb, t), inBody);
    let kd = kap * lens * dt;
    let ek = exp(-kd);
    // Over the stretch the gas gives its source (j / kap) times what it takes of the light (1 - e^-kd) - its emission
    // where it is thin, its source where it is deep - and the faint gas its emission; both through what the gas between
    // the stretch and the eye takes in its lines.
    var c = jThin * (lens * dt);
    if (kd > 1e-6) { c += j * ((1.0 - ek) / kap); } else { c += j * (lens * dt); }
    c *= I.color.w * Tl;
    Tl *= ek;
    tauAll += kd;

    let lw = luminance(c) + 1e-12;
    L += c;
    wsum += lw;
    tsum += lw * t;
  }
  if (wsum < 1e-9) { return volumeNone(); }
  return volumeOut(R.uv, L, exp(-I.sat.w * tauAll), clamp(tsum / wsum, R.t0, R.t1));
}
`;

interface PlacedPlasma {
  originRelCam: Vec3;
  distance: number;
}

export class PlasmaRenderer {
  private readonly device: GPUDevice;
  private readonly data = new Float32Array(MAX_PLASMA * INST_FLOATS);
  private readonly buffer: GPUBuffer;
  private readonly group: GPUBindGroup;
  private readonly pipeline: Tracked<GPURenderPipeline>;
  private placed: PlacedPlasma[] = [];
  /** 'vfx.plasmaWindow': what a lee-side cabin window of the active vessel sees of the sheath. */
  private readonly windowBuffer: GPUBuffer;
  private readonly windowData = new Float32Array(PLASMA_WINDOW_BYTES / 4);
  private windowWritten = false;
  readonly lights: { light: LocalLight; power: number }[] = [];
  readonly hints: EmitterHint[] = [];

  constructor(
    private readonly ctx: RenderContext,
    common: VfxCommon,
    private readonly vfx: VfxData,
  ) {
    const device = (this.device = ctx.device);
    this.buffer = device.createBuffer({ label: 'vfx.plasma', size: this.data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const layout = device.createBindGroupLayout({ label: 'vfx.plasma', entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } }] });
    this.group = device.createBindGroup({ label: 'vfx.plasma', layout, entries: [{ binding: 0, resource: { buffer: this.buffer } }] });
    this.pipeline = createVolumePipeline(ctx, common, 'vfx.plasma', WGSL, layout);
    this.windowBuffer = device.createBuffer({ label: 'vfx.plasmaWindow', size: PLASMA_WINDOW_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    ctx.resources.publish('vfx.plasmaWindow', this.windowBuffer);
  }

  /** Gather the vessels with plasma, pack the instances and prepare their lights. */
  update(frame: FrameContext, effectTime: number, noiseTime: number): void {
    const R = this.vfx.reentry;
    const D = this.data;
    this.placed = [];
    this.lights.length = 0;
    this.hints.length = 0;
    const list = frame.snapshot.vessels.filter((v) => v.aero.plasmaIntensity >= R.minIntensity && v3.len(v.aero.airVelocity) > 500 && isPresentableVessel(this.ctx.defs, v)).sort((x, y) => y.aero.plasmaIntensity - x.aero.plasmaIntensity);
    for (const vessel of list.slice(0, MAX_PLASMA)) {
      const pose = frame.vesselPose(vessel.id);
      if (!pose) continue;
      const speed = v3.len(vessel.aero.airVelocity);
      const wind = v3.scale(vessel.aero.airVelocity, -1 / speed);
      const windVes = quat.rotateInv(pose.q, wind);
      const proxy = reentryProxy(this.ctx.defs, vessel, windVes);
      const origin = v3.add(pose.originRelCam, quat.rotate(pose.q, proxy.centreVes));
      let ref = quat.rotate(pose.q, v3.unitZ());
      if (Math.abs(v3.dot(ref, wind)) > 0.95) ref = quat.rotate(pose.q, v3.unitX());
      const wy = v3.normalize(v3.reject(ref, wind));
      const wz = v3.cross(wind, wy);
      const axisRoot = quat.rotate(pose.q, proxy.axisVes);
      const axisWind = { x: v3.dot(axisRoot, wind), y: v3.dot(axisRoot, wy), z: v3.dot(axisRoot, wz) };
      const intensity = Math.min(1, Math.max(0, vessel.aero.plasmaIntensity));
      const luminance = plasmaLuminance(R, vessel.aero.heatFlux, intensity);
      const color = plasmaColor(R, speed);
      const seed = hashU32(vessel.id.length * 131 + vessel.id.charCodeAt(0)) % 64;
      const flicker = 1 + R.flicker.amount * (0.6 * flickerNoise(effectTime * R.flicker.lowHz, seed) + 0.4 * flickerNoise(effectTime * R.flicker.highHz, seed + 11));
      const sag = capHeight(proxy.noseRadius, proxy.radius);
      const extent = Math.hypot(proxy.radius, Math.max(proxy.afterLength, sag));
      const standoff = R.standoff * proxy.noseRadius;
      const wakeLength = R.wakeLengthRadii * proxy.radius * (0.3 + 0.7 * intensity);
      const boxLength = proxy.afterLength + 2.5 * wakeLength;
      // The sheath is Rw + 3 wS wide at the far end (see the shader).
      // ... and the envelope of hot gas around the head reaches a radius and a half beyond the body.
      const boxRadius = 1.15 * Math.max(extent + 1.5 * proxy.radius, 0.5 * proxy.radius * (1 + (0.02 * boxLength) / proxy.radius) + 3 * (0.12 * proxy.radius + 0.012 * boxLength));
      // (The shock layer is what a camera exposes for in the dark: seen square on it is held one stop over the
      // meter's white whatever the hour, so that only the stagnation region and the limb, where the eye looks
      // along the layer, clip, and the rest keeps its colour and its streaks. Capped like a flame, at a night
      // exposure it was six hundred times over: one white ball of glare a quarter of the frame wide; at three
      // stops over, still one airbrushed white lobe.)
      // (Told by day too: a sheath that fills the frame is the scene under any sun, METER2 rules 4 and 7; round
      // picture-stability 2, the sunlit entry at 16 m was one white ball while the meter exposed for the sunlit cloud.)
      // (Round picture-stability 3: with the part of the frame its box covers, where the meter measures what is drawn -
      // the layer seen along its edge, the glow, the skirt - against the ellipse of the body: METER2 rules 4 and 7.)
      const corners: Vec3[] = [];
      for (const sx of [-(extent + 1.5 * proxy.radius), boxLength]) for (const sy of [-boxRadius, boxRadius]) for (const sz of [-boxRadius, boxRadius]) corners.push(v3.add(origin, v3.add(v3.scale(wind, sx), v3.add(v3.scale(wy, sy), v3.scale(wz, sz)))));
      const region = boxRegion(corners, frame.view, frame.projUnjittered);
      this.hints.push({ rel: origin, a: extent + standoff, b: extent + standoff, luminance, clipStops: 1, cap: Infinity, daylight: true, ...(region ? { region } : {}) });
      const o = this.placed.length * INST_FLOATS;
      D.set([origin.x, origin.y, origin.z, boxLength], o);
      D.set([wind.x, wind.y, wind.z, boxRadius], o + 4);
      D.set([wy.x, wy.y, wy.z, -(extent + 1.5 * proxy.radius)], o + 8);
      D.set([wz.x, wz.y, wz.z, R.steps], o + 12);
      D.set([axisWind.x, axisWind.y, axisWind.z, proxy.radius], o + 16);
      D.set([proxy.noseRadius, proxy.afterLength, proxy.tipRadius, standoff], o + 20);
      D.set([color[0] * luminance, color[1] * luminance, color[2] * luminance, flicker], o + 24);
      // The streaks of the wake stream away at a speed the eye can follow (the gas itself is far faster).
      const period = 64 * proxy.radius;
      D.set([(noiseTime * R.streakSpeed) % period, intensity, seed / 64, wakeLength], o + 28);
      D.set([noiseTime / FLOW_CYCLE, R.wakeGain, 0, 0], o + 32);
      const src = plasmaSources(R, luminance * (0.2126 * color[0] + 0.7152 * color[1] + 0.0722 * color[2]), intensity);
      D.set([1 / src.layer, 1 / src.skirt, 1 / src.core, R.lineShare], o + 36);
      this.placed.push({ originRelCam: origin, distance: v3.len(origin) });

      // The glow lights the vessel and its cabin: a sphere of glowing gas just ahead of the windward face, as
      // wide as the shield (LocalLight.radius), so that the rim of the back shell, which faces away from its
      // centre, still sees the part of it beside the shoulder and glows orange there.
      const power = R.light.efficacy * luminance * Math.PI * proxy.radius * proxy.radius * flicker;
      const at = v3.addScaled(origin, wind, -(sag + 2 * standoff + 0.3 * proxy.radius));
      const lum = 0.2126 * color[0] + 0.7152 * color[1] + 0.0722 * color[2];
      this.lights.push({ power: power * lum, light: { kind: 'point', posRelCam: at, intensity: [color[0] * power, color[1] * power, color[2] * power], range: R.light.range, radius: 1.1 * proxy.radius } });
      // ... and the sheath lights the flanks (the critic of the mission's pictures, fault 8: "the capsule's body stays black
      // beside its own fire"): the skirt streams along the back shell a little off it, all round, from the shoulder to
      // where it closes behind the body, and the base flow fills the space behind. A tube of light on the body's axis
      // from the shoulder past the back cover, wider than the body (LocalLight.radius): every point of the back shell
      // and the cover faces the part of it beside it and is lit as by a glowing sleeve, E = I / radius^2 (round 3 of
      // 2026-12-15; it was a dim point behind the body, which reached the cover and hardly the flanks). Redder than the
      // layer: the gas has cooled round the shoulder.
      const sheath = R.light.sheath * power * (0.2 + 0.8 * intensity);
      const tail = v3.addScaled(origin, wind, proxy.afterLength + 0.3 * proxy.radius);
      this.lights.push({
        power: sheath * lum,
        light: { kind: 'capsule', posRelCam: origin, endRelCam: tail, intensity: [color[0] * sheath, color[1] * sheath * 0.7, color[2] * sheath * 0.5], range: R.light.range, radius: 1.15 * proxy.radius },
      });
    }
    if (this.placed.length > 0) this.device.queue.writeBuffer(this.buffer, 0, D, 0, this.placed.length * INST_FLOATS);

    // The light the sheath throws into the cabin of the vessel the view follows (`followedVesselId`: the cabin the
    // cockpit feature draws first; its cabin light reads this, so that what the windows show and what they light
    // agree): the mean over streaks and flicker, zero without a sheath.
    const W = this.windowData;
    const active = frame.snapshot.vessels.find((v) => v.id === frame.snapshot.followedVesselId);
    const before = [W[0], W[1], W[2], W[3]];
    W.fill(0);
    if (active && list.includes(active)) {
      const k = Math.min(1, Math.max(0, active.aero.plasmaIntensity));
      const seen = plasmaWindowRadiance(R, active.aero.heatFlux, k, v3.len(active.aero.airVelocity));
      W.set([seen.color[0] * seen.luminance, seen.color[1] * seen.luminance, seen.color[2] * seen.luminance, seen.luminance > 0 ? k : 0]);
    }
    if (!this.windowWritten || before.some((x, i) => x !== W[i])) {
      this.device.queue.writeBuffer(this.windowBuffer, 0, W);
      this.windowWritten = true;
    }
  }

  get count(): number {
    return this.placed.length;
  }

  items(): VolumeItem[] {
    return this.placed.map((p, i) => ({
      distance: p.distance,
      draw: (pass: GPURenderPassEncoder) => {
        pass.setPipeline(this.pipeline.get());
        pass.setBindGroup(2, this.group);
        pass.draw(36, 1, 0, i);
      },
    }));
  }

  dispose(): void {
    this.buffer.destroy();
    this.windowBuffer.destroy();
  }
}
