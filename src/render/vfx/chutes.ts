/**
 * Parachutes: ring-sail canopies (gores, rings with slots, vent, tapes) and their suspension lines, drawn
 * from the parachute module states. Drogues and mains come from the same generator with different styles.
 *
 * A canopy hangs from the simulation (attach point, line direction, inflation) for as long as its lines are taut. From
 * the moment they are not - the craft is down, or has let it go - it moves by itself (canopyModel.ts `stepLoose`),
 * from the place, shape and speed it had: it comes down beside the craft, lies there as cloth, and in water goes under.
 *
 * A canopy is opaque cloth in the G-buffer (MATERIAL_ID.cloth: sheen, wrapped diffuse and light shining
 * through from the far side) and a moving shadow caster. Its shape is a function of `inflation` evaluated in
 * the vertex shader from a table of meridians (canopyModel.ts), with pillowing between the tapes, breathing
 * and skirt flutter. Every point of it is kept over the sea or the ground there (`drape`), whatever its frame says.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { RENDER_FORMATS, type FrameContext, type RenderContext, type ShadowCascadeView } from '@/core/contracts/render';
import type { VesselSnapshot } from '@/core/contracts/sim';
import { isPresentableVessel } from '@/core/access/presentable';
import { partKeyOf } from '@/core/access/snapshotAccess';
import { DEG, mat3, quat, smoothstep, v3, type Quat, type Vec3 } from '@/core/math';
import type { Tracked } from '@/render/core';
import {
  buildCanopyMesh,
  buildProfileTable,
  canopyRadius,
  clearance,
  CLOTH_SOFT,
  CLOTH_WGSL,
  clothDrag,
  clothLift,
  clusterAngle,
  keptProfile,
  Lattice,
  LATTICE_STEP,
  MAX_WAVES,
  PIECE,
  PROFILE_LEVELS,
  PROFILE_SAMPLES,
  seaUnder,
  shore,
  stepLoose,
  surfaceHeight,
  SURFACE_ROWS,
  type LooseCanopy,
  type LooseWorld,
  type Surface,
} from './canopyModel';
import type { VfxCommon } from './common';
import type { CanopyStyleDef, VfxData } from './data';
import { lowestPoint } from './director';
import { applyRebase, EffectDomain, type DomainFrame, type DomainRebase } from './domain';
import type { EmitterDesc } from './particles';

export const MAX_CANOPIES = 12;
const INST_FLOATS = 48 + 4 * SURFACE_ROWS;
const STYLE_FLOATS = 32;
const MAX_LINES = 2048;
const LINE_FLOATS = 12;
/** Straight pieces of a slack line. */
const CORD_PIECES = 6;
type StyleName = 'drogue' | 'main';

const canopyWgsl = (group: number): string => /* wgsl */ `
struct CanopyStyle {
  colors: array<vec4f, 4>,   // rgb = cloth colours
  pattern: vec4f,            // colour index of gores 0..3 (repeated around the canopy)
  band: vec4f,               // rgb = tape colour, a = pattern length
  params: vec4f,             // gores, rings, roughness, translucency
  reserved: vec4f,
}
struct CanopyInst {
  origin: vec4f,      // xyz = centre of the skirt relative to the camera, w = inflated projected radius R (m)
  axisX: vec4f,       // xyz, w = inflation (drag area fraction)
  axisY: vec4f,       // xyz = canopy axis (skirt to apex), w = shred 0..1
  axisZ: vec4f,       // xyz, w = 1 where it lies: no air comes through it, no light stands in it
  prevOrigin: vec4f,  // the same relative to the previous eye; w = seed
  prevX: vec4f,       // w = time (s)
  prevY: vec4f,       // w = flutter gain
  prevZ: vec4f,       // w = height of the centre of the skirt over the surface (m)
  foot: vec4f,        // xyz = a point of the level it comes to rest on, relative to the camera, w = how full of air its folds are
  up: vec4f,          // xyz = local vertical, w = 1: 'waves' holds the relief of the ground (groundHeight)
  prevFoot: vec4f,    // xyz = the same point relative to the previous eye, w = 1; 0: nothing is under it
  before: vec4f,      // a frame ago: time, inflation, flutter gain, height over the surface
  waves: array<vec4f, ${SURFACE_ROWS}>, // two each: wave vector (rad/m), phase over the foot; amplitude (m), phase a frame ago
}
@group(${group}) @binding(0) var<uniform> style: CanopyStyle;
@group(${group}) @binding(1) var<storage, read> canopies: array<CanopyInst, ${MAX_CANOPIES}>;
@group(${group}) @binding(2) var profileTex: texture_2d<f32>;

/// How far down the meridian a vertex is: the air that streams out holds the slots between the rings open.
fn clothS(ii: u32, a: vec3f) -> f32 { return mix(a.x, a.z / style.params.y, canopies[ii].axisZ.w); }
/// Point of the cloth in the canopy frame (y along the axis from the skirt, m): s = 0 at the vent .. 1 at the
/// skirt, gc = gore coordinate (gore index + position across the gore); prev: where it was a frame ago.
fn canopyPoint(ii: u32, s: f32, gc: f32, prev: bool) -> vec3f {
  let R = canopies[ii].origin.w;
  let shape = select(vec3f(canopies[ii].prevX.w, canopies[ii].axisX.w, canopies[ii].prevY.w), canopies[ii].before.xyz, prev);
  let time = shape.x;
  let infl = shape.y;
  let gain = shape.z;
  let seed = canopies[ii].prevOrigin.w;
  let uv = vec2f((s * ${PROFILE_SAMPLES - 1}.0 + 0.5) / ${PROFILE_SAMPLES}.0, (sqrt(saturate(infl)) * ${PROFILE_LEVELS - 1}.0 + 0.5) / ${PROFILE_LEVELS}.0);
  let pr = loadLinear(profileTex, uv).rg;
  let theta = gc / style.params.x * TWO_PI;
  let u = fract(gc);
  let taut = smoothstep(0.02, 0.4, infl);
  var r = pr.x * R;
  var y = pr.y * R;
  // Pillowing between the radial tapes: a shallow scallop, a per cent or two of the radius (a filled canopy
  // is a smooth dome with a fine grid of tapes, not a pumpkin); a canopy that is not filled hangs in pleats,
  // gore by gore, and the pleats are gone when the cloth is taut.
  r *= 1.0 + (0.012 + 0.012 * taut) * sin(PI * u);
  let slack = 1.0 - 0.94 * smoothstep(0.02, 0.6, infl);
  let pleat = (abs(sin(PI * u)) - 0.637) * select(-1.0, 1.0, (u32(floor(gc)) & 1u) == 0u);
  r *= 1.0 + slack * 0.2 * pleat * (0.35 + 0.65 * s);
  // Breathing of the whole canopy (two slow beats), flutter of the skirt (more when slack) and cloth waves
  // that travel down the gores and round the canopy.
  r *= 1.0 + gain * (0.03 * sin(time * 1.9 + seed * 6.28) + 0.014 * sin(time * 3.3 + seed * 2.1));
  let wave = 0.6 * sin(theta * 5.0 + time * 7.0 + seed * 17.0) + 0.4 * sin(theta * 9.0 - time * 11.0 + seed * 5.0);
  r *= 1.0 + gain * (0.03 + 0.1 * slack) * s * s * wave;
  let ripple = 0.6 * sin(s * 15.0 - time * 9.0 + theta * 3.0 + seed * 11.0) + 0.4 * sin(s * 26.0 + time * 13.0 - theta * 7.0 + seed * 5.0);
  r *= 1.0 + gain * (0.011 + 0.03 * slack) * (0.25 + 0.75 * s) * ripple;
  y += gain * (0.012 + 0.06 * slack) * R * s * s * sin(theta * 3.0 + time * 5.0 + seed * 3.0);
  var p = vec3f(cos(theta) * r, y, sin(theta) * r);
  // A streaming canopy whips sideways, most at its free end.
  let whip = (1.0 - smoothstep(0.0, 0.08, infl)) * gain * 0.22 * R * pr.y;
  p.x += whip * sin(pr.y * 2.2 + time * 9.0 + seed * 9.0);
  p.z += whip * cos(pr.y * 1.7 + time * 7.3 + seed * 4.0);
  return p;
}
${CLOTH_WGSL}
fn canopyWorld(ii: u32, p: vec3f) -> vec3f {
  let w = canopies[ii].origin.xyz + canopies[ii].axisX.xyz * p.x + canopies[ii].axisY.xyz * p.y + canopies[ii].axisZ.xyz * p.z;
  return drape(ii, w, canopies[ii].foot.xyz, p.y / canopies[ii].origin.w, false);
}
`;

const GBUFFER_WGSL = /* wgsl */ `
#include "frame"
#include "load_linear"
#include "gbuffer"
${canopyWgsl(1)}
struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) n: vec3f,
  @location(1) coord: vec3f,                 // s, gore coordinate, ring coordinate
  @location(2) currClip: vec4f,
  @location(3) prevClip: vec4f,
  @location(4) @interpolate(flat) inst: u32,
  @location(5) at: vec3f,                    // relative to the camera
}
@vertex fn vs(@location(0) a: vec3f, @builtin(instance_index) ii: u32) -> VOut {
  let s = clothS(ii, a);
  let p = canopyPoint(ii, s, a.y, false);
  let ds = select(0.02, -0.02, s > 0.97);
  let world = canopyWorld(ii, p);
  // (The normal of the cloth as it lies: of the points the surface has lifted.)
  let n = cross(canopyWorld(ii, canopyPoint(ii, s, a.y + 0.1, false)) - world, (canopyWorld(ii, canopyPoint(ii, s + ds, a.y, false)) - world) * sign(ds));
  let was = canopyPoint(ii, s, a.y, true);
  let before = canopies[ii].prevOrigin.xyz + canopies[ii].prevX.xyz * was.x + canopies[ii].prevY.xyz * was.y + canopies[ii].prevZ.xyz * was.z;
  var o: VOut;
  o.clip = frame.viewProj * vec4f(world, 1.0);
  o.currClip = frame.viewProjUnjittered * vec4f(world, 1.0);
  o.prevClip = frame.prevViewProj * vec4f(drape(ii, before, canopies[ii].prevFoot.xyz, was.y / canopies[ii].origin.w, true), 1.0);
  o.n = n / max(length(n), 1e-9);
  o.coord = a;
  o.inst = ii;
  o.at = world;
  return o;
}
fn hash2(a: f32, b: f32) -> f32 { return fract(sin(a * 12.9898 + b * 78.233) * 43758.5453); }
@fragment fn fs(v: VOut, @builtin(front_facing) front: bool) -> GBufferOut {
  let gore = floor(min(v.coord.y, style.params.x - 0.001));
  let ring = floor(min(v.coord.z, style.params.y - 0.001));
  // Shredding: whole panels go, the more the further the canopy is torn.
  let shred = canopies[v.inst].axisY.w;
  if (shred > 0.0 && hash2(gore + canopies[v.inst].prevOrigin.w * 31.0, ring) < shred) { discard; }
  let u = fract(v.coord.y);
  let w = fract(v.coord.z);
  let ci = u32(style.pattern[u32(gore) % u32(style.band.a)]);
  var albedo = style.colors[ci].rgb;
  // Radial tapes along the gore seams, hems at the ring edges. From far away, where a gore or a ring is no
  // wider than a pixel, the pattern is its own mean (stripes that blend, not single saturated pixels).
  let du = fwidth(v.coord.y);
  let dw = fwidth(v.coord.z);
  // The gore stripes are the pattern; the radial tapes are a faint line along the seams and the hems of the
  // rings a few per cent of albedo (a photograph shows smooth stripes with a fine grid, not a quilt of bricks).
  var tape = max(0.22 * (1.0 - smoothstep(0.015, 0.04 + du, min(u, 1.0 - u))), 0.07 * (1.0 - smoothstep(0.03, 0.09 + dw, min(w, 1.0 - w))));
  var mean = vec3f(0.0);
  let np = u32(style.band.a);
  for (var k = 0u; k < np; k++) { mean += style.colors[u32(style.pattern[k])].rgb; }
  albedo = mix(albedo, mean / f32(np), smoothstep(0.3, 0.9, du));
  tape = mix(tape, 0.08, smoothstep(0.25, 0.8, max(du, dw)));
  albedo = mix(albedo, style.band.rgb, tape);
  // The canopy mesh is wound clockwise seen from outside: front-facing fragments are the inside of the cloth.
  let outside = !front;
  // The eye sees the side of the cloth that looks at it. (By the triangle, not by its vertices alone: where a layer turns
  // under another at the hem of cloth that lies, their normals are still those of the one above.)
  let ray = normalize(v.at);
  let facet = cross(dpdx(v.at), dpdy(v.at));
  var n = normalize(v.n);
  if (dot(n, facet) * dot(ray, facet) > 0.0) { n = -n; }
  // Cloth is a little rougher and denser under the tapes; fine pleats run along the gores.
  let pleat = sin(u * TWO_PI * 7.0) * 0.012 * (1.0 - tape);
  let translucency = style.params.w * (1.0 - 0.55 * tape);
  // The canopy is a lantern: sunlight that came in through the cloth on the sunny side fills the cavity and
  // shines out through every surface turned away from the sun (the deferred pass only knows the first pass
  // through one layer). Emitted here as cloth-coloured light, strongest where the surface faces away.
  //  - inside face, sun beyond the sheet: sunlight straight through one layer (the bright, saturated glow of
  //    a canopy seen from below against the light);
  //  - inside face turned to the sun: lit by what came in through the far wall;
  //  - outside face turned away from the sun: cavity light through one more layer.
  // The outside face in the sun is the deferred pass's business. The G-buffer gets translucency 0, so that
  // nothing of this is counted twice where the shadow map lets the core's own transmission term through.
  let sun = frame.sunIlluminance.rgb * frame.misc.y;
  let NoL = dot(n, frame.sunDir.xyz);
  let T = translucency;
  let forward = 0.75 + 0.9 * pow(saturate(dot(ray, frame.sunDir.xyz)), 4.0);
  var g = 0.0;
  // (Against the light a canopy glows: thin nylon passes half of the sunlight, and the cavity behind it is
  // bright with what the sunny side let in. Too little of it, and a canopy between the eye and the sun is a
  // grey lid.)
  if (outside) { g = 1.5 * T * T * saturate(-NoL); }
  else { g = T * (1.35 * saturate(-NoL) * forward + 0.8 * saturate(NoL)); }
  // Light that crossed the cloth takes its colour.
  let tint = albedo * mix(vec3f(1.0), albedo / max(max(albedo.r, max(albedo.g, albedo.b)), 1e-3), 0.6);
  let filled = (0.85 + 0.15 * smoothstep(0.02, 0.5, canopies[v.inst].axisX.w)) * (1.0 - canopies[v.inst].axisZ.w);
  let cavity = tint * sun * (g * filled / PI);
  return gbufferPack(albedo * ((1.0 + pleat) * (1.0 - 0.5 * T)), 1.0, n, style.params.z, 0.0, MATERIAL_CLOTH, 0.0, velocityFromClip(v.currClip, v.prevClip), cavity * frame.exposure.x);
}
`;

const SHADOW_WGSL = /* wgsl */ `
#include "frame"
#include "load_linear"
#include "shadow_pass"
${canopyWgsl(2)}
@vertex fn vs(@location(0) a: vec3f, @builtin(instance_index) ii: u32) -> @builtin(position) vec4f {
  return shadowPass.viewProj * vec4f(canopyWorld(ii, canopyPoint(ii, clothS(ii, a), a.y, false)), 1.0);
}
`;

const LINES_WGSL = /* wgsl */ `
#include "vfx_common"
struct Line {
  a: vec4f,      // xyz = end A relative to the camera, w = diameter (m)
  b: vec4f,      // xyz = end B
  color: vec4f,  // rgb = albedo, a = opacity
}
@group(2) @binding(0) var<storage, read> lines: array<Line>;
struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) across: f32,
  @location(1) @interpolate(flat) color: vec4f,
  @location(2) dist: f32,
}
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VOut {
  let L = lines[ii];
  let end = f32(vi & 1u);
  let sideSign = f32((vi >> 1u) & 1u) * 2.0 - 1.0;
  let p = mix(L.a.xyz, L.b.xyz, end);
  let dir = normalize(L.b.xyz - L.a.xyz);
  var side = cross(dir, normalize(p));
  if (dot(side, side) < 1e-8) { side = frame.cameraRight.xyz; }
  side = normalize(side);
  // Never thinner than a pixel: widen and dim instead.
  let viewZ = max(dot(p, frame.cameraForward.xyz), 0.05);
  let pixel = 2.0 * frame.cameraUp.w * frame.renderSize.w * viewZ;
  let half = max(0.5 * L.a.w, 0.6 * pixel);
  var o: VOut;
  o.clip = frame.viewProj * vec4f(p + side * (sideSign * half), 1.0);
  o.across = sideSign;
  // Lit like a thin cylinder of cord: the eye sees the half that faces it, and the sun lights as much of that
  // half as it faces too (all of it with the sun behind the eye, none of it against the light).
  let probe = vfxProbes[0];
  let sunSide = saturate(0.5 - 0.5 * dot(normalize(p), frame.sunDir.xyz));
  let lum = L.color.rgb * (probe.sun.rgb * (sunSide / PI) + vfxProbeAmbient(0u) * (0.6 / PI) + vfxLocalLights(p) * (0.5 / PI));
  o.color = vec4f(lum * frame.exposure.x, L.color.a * min(1.0, 0.5 * L.a.w / half));
  o.dist = length(p);
  return o;
}
@fragment fn fs(v: VOut) -> @location(0) vec4f {
  let a = v.color.a * (1.0 - smoothstep(0.6, 1.0, abs(v.across)));
  let c = vfxAtmosphere(v.clip.xy * frame.renderSize.zw, v.dist, v.color.rgb * a, a);
  return vec4f(writeHdr(c.rgb), saturate(c.a));
}
`;

interface StyleGpu {
  def: CanopyStyleDef;
  vertexBuffer: GPUBuffer;
  indexBuffer: GPUBuffer;
  indexCount: number;
  instanceData: Float32Array;
  instanceBuffer: GPUBuffer;
  group: GPUBindGroup;
  count: number;
}

/** One canopy as it is drawn: camera-relative, ROOT axes. */
export interface CanopyPlacement {
  style: StyleName;
  /** Radius R of the fully open canopy, m. */
  radius: number;
  inflation: number;
  /** Skirt centre and frame, now and one frame ago. The cloth ends up where `clothLift` leaves it over `surface`. */
  origin: Vec3;
  X: Vec3;
  Y: Vec3;
  Z: Vec3;
  prevOrigin: Vec3;
  prevX: Vec3;
  prevY: Vec3;
  prevZ: Vec3;
  surface: Surface | null;
  /** Height of the skirt's centre over it, m. */
  high: number;
  /** Where the shader measures from, now and relative to the previous eye: the foot, or the corner of the piece of the ground's lattice whose `heights` it gets. */
  foot: Vec3;
  prevFoot: Vec3;
  heights: number[] | null;
  /** Air left in the folds 0..1, and whether it lies as a sheet, 0..1. */
  puff: number;
  lies: number;
  /** Where the lines meet, where the riser ends, and how long both are, m. */
  knot: Vec3;
  end: Vec3;
  suspension: number;
  riser: number;
  /** How far slack lines can have fallen by now, m, and their opacity (on water they sink before the cloth). */
  sag: number;
  lineFade: number;
  shred: number;
  seed: number;
  /** What moves the cloth in itself: the time, s, and how much. */
  time: number;
  flutter: number;
  /** The same a frame ago, with what filled it and how high it was. */
  before: Moved;
}

/** The centre of the skirt and the axes, relative to an eye, ROOT axes. */
interface Axes {
  origin: Vec3;
  X: Vec3;
  Y: Vec3;
  Z: Vec3;
}

/** What gives the cloth its shape, beside its axes. */
type Moved = Pick<CanopyPlacement, 'time' | 'inflation' | 'flutter' | 'high'>;

/** The key a canopy's state is kept under: its vessel, the part key of the part that carries it, the parachute module and the canopy's index in the cluster. */
export const canopyKey = (vesselId: string, ownerPartKey: string, module: number, canopy: number): string => `${vesselId}|${ownerPartKey}|${module}|${canopy}`;

/** A canopy from its deployment until it shows no more, in domain coordinates. */
interface Canopy extends LooseCanopy {
  styleName: StyleName;
  /** The lines are slack: it moves by itself. */
  loose: boolean;
  /** Seconds since the craft let go of it (-1: it has not). */
  released: number;
  load: NonNullable<LooseWorld['load']> | null;
  /** Speed of the craft through the air before it touched anything, m/s, and the air's density there. */
  fell: number;
  air: number;
  /** The level under it as its craft has it (null: the sea, or not known), and whether it is down there already. Both grounds stand on the turning body. */
  ground: Surface | null;
  landed: boolean;
  /** The ground there by the terrain's own heights, and when it was last looked at. */
  own: (Surface & { relief: { ground: Lattice } }) | null;
  looked: number;
  /** Whether its craft touches the ground or the sea, and what it stands on, dry. */
  touches: boolean;
  stand: Surface | null;
  /** How it was drawn last. */
  drawn: Moved | null;
  /** The last frame its craft had it. */
  frame: number;
}

/** The lines go slack when what they carry is slowed below this share of its fall by what it touches; and at this speed in any case, m/s. */
const SLACK_SHARE = 0.9;
const SLACK_SPEED = 1.5;
/** A canopy first seen on a craft that is down, s after it opened, came down before: it is found lying. */
const FOUND_LYING = 5;
/** kg/m^3 */
const STANDARD_AIR = 1.225;
/** Share of the light that is left of cloth under water when it shows no more. */
const UNSEEN = 0.02;
/** A plane under a canopy whose ground nobody has told, m. */
const FAR_BELOW = 1e4;
/** The director's ground is the sea's surface when it is no higher than this over it, m. */
const AT_SEA = 0.5;
/** After so long the ground is looked at again, s, and it is another one when it differs by this, m: finer heights come in late. */
const STALE = 1;
const SAME = 0.02;
/** The terrain's height over the reference radius under a unit direction in the axes of the turning body, m; null: not known now. */
export type GroundHeight = (bodyId: string, dir: Vec3) => number | null;

/** The canopies of the scene: which there are, where each is, and when it goes. No GPU. */
export class CanopyField {
  private readonly canopies = new Map<string, Canopy>();
  private frame = 0;

  constructor(
    private readonly defs: DefLibrary,
    private readonly data: VfxData,
    /** Without it, and where it does not know, the ground is one level: the one the craft stands on, or under the viewer's in the air. */
    private readonly groundHeight?: GroundHeight,
  ) {}

  clear(): void {
    this.canopies.clear();
  }

  rebase(rb: DomainRebase): void {
    const point = (p: Vec3): Vec3 => applyRebase(rb, p, v3.zero()).p;
    const axis = (d: Vec3): Vec3 => v3.normalize(mat3.mulVec(rb.A, d));
    for (const c of this.canopies.values()) {
      for (const [p, v] of [['pos', 'vel'], ['knot', 'knotVel'], ['end', 'endVel']] as const) {
        const r = applyRebase(rb, c[p], c[v]);
        c[p] = r.p;
        c[v] = r.v;
      }
      c.X = axis(c.X);
      c.Y = axis(c.Y);
      c.Z = axis(c.Z);
      if (c.load) c.load.pos = point(c.load.pos);
    }
  }

  /**
   * The canopies of this frame. `floor`: height of the ground or the sea under the focus vessel along the domain's
   * vertical, null = not known. Returns what to draw, and the scraps of a canopy that tore.
   */
  update(frame: FrameContext, dom: DomainFrame, effectTime: number, floor: number | null): { drawn: CanopyPlacement[]; scraps: EmitterDesc[] } {
    this.frame++;
    const snap = frame.snapshot;
    // (All of the time that has passed: in a warped clock a canopy is down as soon as its craft is.)
    const dt = Math.max(0, snap.ut - frame.prevSnapshot.ut);
    const { cutDrift, shred } = this.data.parachutes;
    const drawn: CanopyPlacement[] = [];
    const scraps: EmitterDesc[] = [];
    const eye = v3.sub(dom.originRoot, frame.camera.positionRoot);
    const toDom = (rel: Vec3): Vec3 => quat.rotateInv(dom.q, v3.sub(rel, eye));
    const toEye = (p: Vec3): Vec3 => v3.add(eye, quat.rotate(dom.q, p));
    const dirDom = (d: Vec3): Vec3 => quat.rotateInv(dom.q, d);
    const dirRoot = (d: Vec3): Vec3 => quat.rotate(dom.q, d);
    /** What stands still in the domain was here a frame ago, seen from the eye of then. */
    const passed = v3.addScaled(frame.prevEyeOffset, dom.velocityRoot, dt);
    /** Where a canopy was then (its state is still that of then). */
    const wasAt = (c: Canopy): Axes => ({ origin: v3.sub(toEye(c.pos), passed), X: dirRoot(c.X), Y: dirRoot(c.Y), Z: dirRoot(c.Z) });
    const land = this.land(frame, dom, floor, toDom);
    const time = frame.animate ? effectTime : 0;
    const world = (c: Canopy): LooseWorld => ({
      surface: this.under(c, dom, snap.ut),
      gravity: dom.gravity,
      air: c.air / STANDARD_AIR,
      wind: this.wind(dom, c.pos),
      load: c.load,
      sinkSpeed: cutDrift.sinkSpeed,
      collapseTime: cutDrift.collapseTime,
    });
    const goOn = (c: Canopy, seconds: number): void => {
      this.lookDown(c, dom, snap.ut);
      const w = world(c);
      stepLoose(c, w, seconds);
      // (In shallow water it comes to lie on the bed.)
      if (w.surface?.water && c.own) c.depth = Math.min(c.depth, this.waterOver(c.own, dom, c.pos));
      c.landed ||= w.surface !== null && clearance(c.pos, w.surface) < 0;
    };
    const loosen = (c: Canopy): void => {
      c.loose = true;
      c.filled = c.inflation;
    };
    const letGo = (c: Canopy, state: 'cut' | 'failed'): void => {
      if (c.load) c.load.tied = false;
      if (!c.loose) loosen(c);
      c.released = 0;
      if (state === 'cut') return;
      c.failed = true;
      scraps.push({
        kind: 'chip',
        shape: 'sphere',
        pos: v3.addScaled(c.pos, c.Y, 0.3 * c.radius),
        axis: c.Y,
        radius: 0.6 * c.radius * canopyRadius(c.style, c.inflation),
        vel: c.vel,
        speed: [1, 14],
        polar: [0, Math.PI],
        life: [2, 7],
        size: [0.08, 0.3],
        color: c.style.colors[0]!,
        opacity: 1,
        count: Math.round(shred.pieces / Math.max(1, c.style.pattern.length)),
        seed: Math.round(c.seed * 1e6) + 17,
      });
    };

    for (const vessel of snap.vessels) {
      // (A vessel that is not presentable is not drawn by the vessel feature, src/core/access/presentable.ts: nothing of it is drawn here either.)
      if (!isPresentableVessel(this.defs, vessel)) continue;
      const pose = frame.vesselPose(vessel.id);
      if (!pose) continue;
      for (const part of vessel.parts) {
        const def = this.defs.parts[part.def];
        if (!def) continue;
        for (let mi = 0; mi < part.modules.length; mi++) {
          const state = part.modules[mi]!;
          const md = def.modules[mi];
          if (state.type !== 'parachute' || md?.type !== 'parachute' || state.state === 'stowed') continue;
          // (By part key: two craft of one vehicle in a vessel carry parts with the same instance ids.)
          const ownerKey = partKeyOf(vessel, part);
          const attachVes = v3.add(part.localPos, quat.rotate(part.localRot, v3.fromTuple(md.attach)));
          const attachAt = (origin: Vec3, q: Quat): Vec3 => v3.add(origin, quat.rotate(q, attachVes));
          const attach = attachAt(pose.originRelCam, pose.q);
          const here = dom.state.kind === 'surface' && vessel.bodyId === dom.state.bodyId;
          const wet = vessel.situation === 'splashed' || vessel.contact.waterSubmersion > 0;
          const touches = here && (wet || vessel.situation === 'landed' || vessel.contact.anyContact);
          const vel = here ? EffectDomain.velToDomain(dom, snap, vessel.rRoot, vessel.vRoot) : quat.rotateInv(dom.q, v3.sub(vessel.vRoot, dom.velocityRoot));
          const speed = v3.len(vel);
          const stand = touches && !wet ? this.standsOn(vessel, dom, toDom(pose.originRelCam)) : null;
          const ground = stand ?? (wet || vessel.id !== snap.activeVesselId ? null : land);
          const style = this.data.parachutes[md.mode];
          const R = md.canopyDiameter / 2;
          const L = md.lineLength;
          for (let k = 0; k < md.count; k++) {
            const key = canopyKey(vessel.id, ownerKey, mi, k);
            const old = this.canopies.get(key);
            if (old) {
              old.frame = this.frame;
              old.air = vessel.aero.airDensity;
              old.touches = touches;
              old.stand = stand;
              if (!old.landed) old.ground = ground;
            }
            if (state.state === 'cut' || state.state === 'failed') {
              if (!old) continue;
              if (old.released < 0) letGo(old, state.state);
              old.load = { pos: toDom(attach), radius: vessel.boundingRadius, tied: false };
              continue;
            }
            const seed = ((k * 37 + mi * 11) % 97) / 97;
            const inflation = old?.loose ? old.inflation : state.inflation;
            const psi = (2 * Math.PI * k) / md.count + 0.08 * Math.sin(effectTime * 0.35 + k * 2.1);
            // The canopies of a cluster lean on each other and never pass through each other: they stand apart
            // by their radius plus what the cloth moves (pillowing, breathing, and the flutter of a slack skirt).
            const slack = 1 - 0.75 * smoothstep(0.02, 0.4, inflation);
            const alpha = clusterAngle(style, md.count, R * canopyRadius(style, inflation) * (1.22 + 0.25 * slack), L) * (1 + 0.03 * Math.sin(effectTime * 0.5 + k * 1.3));
            const place = (from: Vec3, q: Quat, line: Vec3): Axes => {
              const c = v3.normalize(line);
              let ref = quat.rotate(q, v3.unitX());
              if (Math.abs(v3.dot(ref, c)) > 0.9) ref = quat.rotate(q, v3.unitZ());
              const e1 = v3.normalize(v3.reject(ref, c));
              const e2 = v3.cross(c, e1);
              const lateral = v3.add(v3.scale(e1, Math.cos(psi)), v3.scale(e2, Math.sin(psi)));
              const Y = v3.normalize(v3.add(v3.scale(c, Math.cos(alpha)), v3.scale(lateral, Math.sin(alpha))));
              const X = v3.normalize(v3.reject(v3.lenSq(v3.reject(e1, Y)) > 1e-6 ? e1 : e2, Y));
              return { origin: v3.addScaled(from, Y, L), X, Y, Z: v3.cross(X, Y) };
            };
            const load = { pos: toDom(attach), radius: vessel.boundingRadius, tied: true };
            const hang = (c: Canopy, at: Axes): void => {
              const pos = toDom(at.origin);
              // (The speed it has when its lines go slack is its own: what the craft does to a touch is not in it.)
              if (dt > 0 && !touches && old) c.vel = v3.lerp(c.vel, v3.scale(v3.sub(pos, c.pos), 1 / dt), 1 - Math.exp(-dt / 0.1));
              c.pos = pos;
              c.X = dirDom(at.X);
              c.Y = dirDom(at.Y);
              c.Z = dirDom(at.Z);
              c.knot = v3.addScaled(load.pos, c.Y, L * (1 - style.suspensionFraction));
              c.knotVel = c.vel;
              c.end = load.pos;
              c.endVel = vel;
              c.inflation = state.inflation;
              if (!touches) c.fell = speed;
            };
            const c: Canopy = old ?? {
              style, styleName: md.mode, radius: R, lineLength: L, seed, failed: false, loose: false, released: -1, frame: this.frame,
              pos: v3.zero(), vel, X: v3.unitX(), Y: v3.unitY(), Z: v3.unitZ(), knot: v3.zero(), knotVel: vel, end: v3.zero(), endVel: vel,
              inflation: state.inflation, filled: state.inflation, flutter: 1, age: 0, lain: 0, depth: 0,
              load, fell: 0, air: vessel.aero.airDensity, ground, landed: false, own: null, looked: 0, touches, stand, drawn: null,
            };
            this.canopies.set(key, c);
            c.load = load;
            const slackens = touches && speed < Math.max(SLACK_SPEED, SLACK_SHARE * c.fell);
            if (!old && slackens && state.deployAge > FOUND_LYING) {
              hang(c, place(attach, pose.q, dirRoot(dom.up)));
              loosen(c);
              goOn(c, 60);
              c.lain = 0;
              c.depth = 0;
            } else if (!c.loose && slackens && old) loosen(c);
            if (c.loose) continue;
            const was = old ? wasAt(c) : place(attachAt(pose.prevOriginRelCam, pose.prevQ), pose.prevQ, quat.rotate(pose.prevQ, state.lineDir));
            hang(c, place(attach, pose.q, quat.rotate(pose.q, state.lineDir)));
            drawn.push(this.placed(c, dom, snap.ut, time, toEye, dirRoot, passed, was));
          }
        }
      }
    }

    for (const [key, c] of this.canopies) {
      if (c.frame !== this.frame) {
        // Its craft is not there any more. One that hung from it goes with it, one that lies there stays.
        if (!c.loose) {
          this.canopies.delete(key);
          continue;
        }
        c.load = null;
        if (c.released < 0) c.released = 0;
      }
      if (!c.loose) continue;
      const was = wasAt(c);
      goOn(c, dt);
      if (c.released >= 0) c.released += dt;
      const at = toEye(c.pos);
      if (c.released > cutDrift.fadeTime && (c.depth > this.murk(dom) || !shows(frame, at, 2 * c.radius))) {
        this.canopies.delete(key);
        continue;
      }
      drawn.push(this.placed(c, dom, snap.ut, time, toEye, dirRoot, passed, was));
    }
    // Room for new ones: the one that was let go of first makes it.
    const free = [...this.canopies].filter(([, c]) => c.released >= 0).sort((a, b) => b[1].released - a[1].released);
    for (const [key] of free.slice(0, Math.max(0, free.length - MAX_CANOPIES))) this.canopies.delete(key);
    return { drawn, scraps };
  }

  private placed(c: Canopy, dom: DomainFrame, ut: number, time: number, toEye: (p: Vec3) => Vec3, dirRoot: (d: Vec3) => Vec3, passed: Vec3, was: Axes): CanopyPlacement {
    const { shred } = this.data.parachutes;
    const s = this.under(c, dom, ut);
    const relief = s?.relief ?? null;
    const surface: Surface | null = s && {
      water: s.water,
      up: dirRoot(s.up),
      foot: toEye(s.foot),
      waves: s.waves.map((w) => ({ ...w, k: dirRoot(w.k) })),
      relief: relief && { i: dirRoot(relief.i), j: dirRoot(relief.j), ground: relief.ground },
    };
    let foot = surface?.foot ?? v3.zero();
    let heights: number[] | null = null;
    if (s && relief) {
      // (It comes to lie to the side it leans to.)
      const d = v3.sub(v3.addScaled(c.pos, v3.reject(c.Y, s.up), 0.5 * c.radius), s.foot);
      const from = (side: Vec3): number => Math.round(v3.dot(d, side)) - (PIECE - 1) / 2;
      const [i0, j0] = [from(relief.i), from(relief.j)];
      heights = relief.ground.piece(i0, j0);
      const corner = v3.add(v3.scale(relief.i, i0 / v3.lenSq(relief.i)), v3.scale(relief.j, j0 / v3.lenSq(relief.j)));
      foot = toEye(v3.add(s.foot, corner));
    }
    const riser = c.lineLength * (1 - c.style.suspensionFraction);
    const now: Moved = { time, inflation: c.inflation, flutter: c.flutter, high: s ? clearance(c.pos, s) : FAR_BELOW };
    const before = c.drawn ?? now;
    c.drawn = now;
    return {
      ...now,
      before,
      style: c.styleName,
      radius: c.radius,
      origin: toEye(c.pos),
      X: dirRoot(c.X),
      Y: dirRoot(c.Y),
      Z: dirRoot(c.Z),
      prevOrigin: was.origin,
      prevX: was.X,
      prevY: was.Y,
      prevZ: was.Z,
      surface,
      foot,
      prevFoot: v3.sub(foot, passed),
      heights,
      puff: 1 - 0.6 * smoothstep(0, 30, c.lain),
      lies: smoothstep(0, 4, c.lain),
      knot: toEye(c.knot),
      end: toEye(c.end),
      suspension: c.lineLength - riser,
      riser,
      sag: 0.5 * dom.gravity * c.age * c.age,
      lineFade: s?.water ? 1 - smoothstep(0, 8, c.lain) : 1,
      shred: c.failed ? Math.min(0.92, 0.25 + 0.7 * (c.released / shred.time)) : 0,
      seed: c.seed,
    };
  }

  /**
   * What a canopy comes to rest on, domain coordinates: the ground, or the sea as deep as it has sunk in it. Null in space,
   * and for one that hangs from a craft in the air: what lies under that one is not known, and it touches nothing.
   */
  private under(c: Canopy, dom: DomainFrame, ut: number): Surface | null {
    const { kind, bodyId, origin } = dom.state;
    if (kind !== 'surface' || !(c.loose || c.touches)) return null;
    const body = this.defs.bodies[bodyId]!;
    const p = v3.add(origin, c.pos);
    const deep = c.own ? this.waterOver(c.own, dom, c.pos) : Infinity;
    // (Its craft is dry over water: it stands on something the terrain does not know, a deck.)
    const deck = c.own && deep > 0 && c.stand && c.load && this.waterOver(c.own, dom, c.load.pos) > 0 ? c.stand : null;
    let s = deck ?? c.own ?? c.ground;
    if (!s && !body.ocean) s = level(p, v3.normalize(p), -FAR_BELOW);
    if (!s || (!deck && c.own && body.ocean)) {
      const sea = seaUnder(body.ocean!, body.mu, body.radius, p, ut, c.depth, deep);
      s = s ? shore(s, sea, p, deep > 0) : sea;
    }
    return { ...s, foot: v3.sub(s.foot, origin) };
  }

  /** Depth of the calm sea at a point, m: over the ground `s` that stands on the body. */
  private waterOver(s: Surface, dom: DomainFrame, p: Vec3): number {
    const { ocean, radius } = this.defs.bodies[dom.state.bodyId]!;
    const at = v3.add(dom.state.origin, p);
    return ocean ? radius + ocean.seaLevel - v3.len(at) + clearance(at, s) : 0;
  }

  /** Has the terrain tell the ground a loose canopy comes down on: its own, not its craft's. */
  private lookDown(c: Canopy, dom: DomainFrame, ut: number): void {
    const { kind, bodyId, origin } = dom.state;
    const ask = this.groundHeight;
    if (!ask || kind !== 'surface' || (c.own && Math.abs(ut - c.looked) < STALE)) return;
    c.looked = ut;
    const p = v3.add(origin, c.pos);
    if (c.own) {
      const { i, j, ground } = c.own.relief;
      const d = v3.sub(p, c.own.foot);
      return ground.check(Math.round(v3.dot(d, i)), Math.round(v3.dot(d, j)), SAME);
    }
    const up = v3.normalize(p);
    const height = ask(bodyId, up);
    if (height === null) return;
    const { radius } = this.defs.bodies[bodyId]!;
    const foot = v3.scale(up, radius + height);
    const step = LATTICE_STEP * c.radius;
    const e1 = v3.anyOrthogonal(up);
    const e2 = v3.cross(up, e1);
    const ground = new Lattice((i, j) => {
      const dir = v3.normalize(v3.addScaled(v3.addScaled(foot, e1, i * step), e2, j * step));
      const h = ask(bodyId, dir);
      return h === null ? null : v3.dot(v3.sub(v3.scale(dir, radius + h), foot), up);
    });
    c.own = { up, foot, water: false, waves: [], relief: { i: v3.scale(e1, 1 / step), j: v3.scale(e2, 1 / step), ground } };
  }

  /** The ground under the focus vessel, level; null: it is over the sea, or nobody knows. */
  private land(frame: FrameContext, dom: DomainFrame, floor: number | null, toDom: (rel: Vec3) => Vec3): Surface | null {
    if (floor === null || dom.state.kind !== 'surface') return null;
    const { ocean, mu, radius } = this.defs.bodies[dom.state.bodyId]!;
    const { activeVesselId } = frame.snapshot;
    const pose = activeVesselId === null ? undefined : frame.vesselPose(activeVesselId);
    const p = pose ? toDom(pose.originRelCam) : v3.zero();
    const ground = level(v3.add(dom.state.origin, p), dom.up, floor - v3.dot(dom.up, p));
    if (!ocean) return ground;
    const s = seaUnder(ocean, mu, radius, v3.add(dom.state.origin, p), frame.snapshot.ut);
    const d = v3.sub(ground.foot, s.foot);
    // (Over water the floor is the higher of the calm sea and the wave there.)
    return v3.dot(d, s.up) - Math.max(0, surfaceHeight(s, d)) > AT_SEA ? ground : null;
  }

  /** The ground a vessel stands on, level: at its lowest point. */
  private standsOn(vessel: VesselSnapshot, dom: DomainFrame, pos: Vec3): Surface {
    return level(v3.add(dom.state.origin, pos), dom.up, lowestPoint(this.defs, vessel, quat.rotateInv(vessel.q, quat.rotate(dom.q, dom.up))));
  }

  /** The wind that raises the body's waves, domain axes, m/s. (The simulation's air stands still: the craft comes down plumb.) */
  private wind(dom: DomainFrame, p: Vec3): Vec3 {
    const look = this.defs.bodies[dom.state.bodyId]!.render?.ocean;
    if (!look || dom.state.kind !== 'surface') return v3.zero();
    const up = v3.normalize(v3.add(dom.state.origin, p));
    const east = v3.normalize(v3.cross(v3.unitZ(), up));
    const to = look.windDirDeg * DEG;
    return v3.scale(v3.add(v3.scale(east, Math.sin(to)), v3.scale(v3.cross(up, east), Math.cos(to))), look.windSpeed);
  }

  /** Depth at which white cloth is lost in the water, m: the light goes down to it and back. */
  private murk(dom: DomainFrame): number {
    const look = this.defs.bodies[dom.state.bodyId]!.render?.ocean;
    return look ? -Math.log(UNSEEN) / (2 * Math.min(...look.absorption)) : 0;
  }
}

/** A level plane `height` over p. */
const level = (p: Vec3, up: Vec3, height: number): Surface => ({ up, foot: v3.addScaled(p, up, height), water: false, waves: [], relief: null });

/** Whether anything within `reach` of a camera-relative point can be on the screen, and more than a pixel of it. */
function shows(frame: FrameContext, at: Vec3, reach: number): boolean {
  const { qViewToRoot, fovY, lensShift } = frame.camera;
  const v = quat.rotateInv(qViewToRoot, at);
  const [width, height] = frame.displaySize;
  const tan = Math.tan(fovY / 2);
  if (v3.len(at) > (reach * height) / tan) return false;
  const inside = (off: number, half: number, shift: number): boolean => Math.abs(off) - reach * Math.hypot(1, half) < -v.z * half * (1 + Math.abs(shift));
  return inside(v.x, (tan * width) / height, lensShift?.[0] ?? 0) && inside(v.y, tan, lensShift?.[1] ?? 0);
}

export class ChuteSystem {
  private readonly device: GPUDevice;
  private readonly styles: Record<StyleName, StyleGpu>;
  private readonly gbufferPipeline: Tracked<GPURenderPipeline>;
  private readonly shadowPipeline: Tracked<GPURenderPipeline>;
  private readonly linesPipeline: Tracked<GPURenderPipeline>;
  private readonly lineData = new Float32Array(MAX_LINES * LINE_FLOATS);
  private readonly lineBuffer: GPUBuffer;
  private readonly lineGroup: GPUBindGroup;
  private lineCount = 0;
  private readonly field: CanopyField;
  /** Canopies drawn in the last frame. */
  canopyCount = 0;

  constructor(
    ctx: RenderContext,
    private readonly common: VfxCommon,
    data: VfxData,
    groundHeight?: GroundHeight,
  ) {
    const device = (this.device = ctx.device);
    this.field = new CanopyField(ctx.defs, data, groundHeight);
    const layout = device.createBindGroupLayout({
      label: 'vfx.canopy',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.VERTEX, texture: { sampleType: 'unfilterable-float' } },
      ],
    });
    const mkStyle = (name: StyleName): StyleGpu => {
      const def = data.parachutes[name];
      const mesh = buildCanopyMesh(def);
      const vertexBuffer = device.createBuffer({ label: `vfx.canopy.${name}.vb`, size: mesh.vertices.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(vertexBuffer, 0, mesh.vertices);
      const indexBuffer = device.createBuffer({ label: `vfx.canopy.${name}.ib`, size: mesh.indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(indexBuffer, 0, mesh.indices);
      const table = buildProfileTable(def);
      const texture = common.core.createTextureChecked({ label: `vfx.canopy.${name}.profile`, format: 'rgba32float', size: [PROFILE_SAMPLES, PROFILE_LEVELS], usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      device.queue.writeTexture({ texture }, table, { bytesPerRow: PROFILE_SAMPLES * 16 }, [PROFILE_SAMPLES, PROFILE_LEVELS]);
      const su = new Float32Array(STYLE_FLOATS);
      def.colors.slice(0, 4).forEach((c, i) => su.set([c[0], c[1], c[2], 1], i * 4));
      const pattern = [0, 1, 2, 3].map((i) => def.pattern[i % def.pattern.length]!);
      su.set(pattern, 16);
      su.set([def.bandColor[0], def.bandColor[1], def.bandColor[2], Math.min(4, def.pattern.length)], 20);
      su.set([def.gores, def.rings, def.roughness, def.translucency], 24);
      const styleBuffer = device.createBuffer({ label: `vfx.canopy.${name}.style`, size: STYLE_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(styleBuffer, 0, su);
      const instanceData = new Float32Array(MAX_CANOPIES * INST_FLOATS);
      const instanceBuffer = device.createBuffer({ label: `vfx.canopy.${name}.instances`, size: instanceData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      const group = device.createBindGroup({
        label: `vfx.canopy.${name}`,
        layout,
        entries: [{ binding: 0, resource: { buffer: styleBuffer } }, { binding: 1, resource: { buffer: instanceBuffer } }, { binding: 2, resource: texture.createView() }],
      });
      return { def, vertexBuffer, indexBuffer, indexCount: mesh.indices.length, instanceData, instanceBuffer, group, count: 0 };
    };
    this.styles = { drogue: mkStyle('drogue'), main: mkStyle('main') };
    const vertexLayout: GPUVertexBufferLayout = { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] };
    const core = common.core;
    // (Every pipeline is added to the feature's set and created ahead with it: common.ts.)
    this.gbufferPipeline = common.pipes.add((moduleOf) => {
      const module = moduleOf('vfx.canopy.gbuffer', GBUFFER_WGSL);
      return device.createRenderPipeline({
        label: 'vfx.canopy.gbuffer',
        layout: device.createPipelineLayout({ label: 'vfx.canopy.gbuffer', bindGroupLayouts: [ctx.frameBindGroupLayout, layout] }),
        vertex: { module, entryPoint: 'vs', buffers: [vertexLayout] },
        fragment: {
          module,
          entryPoint: 'fs',
          targets: [RENDER_FORMATS.gbufferAlbedo, RENDER_FORMATS.gbufferNormal, RENDER_FORMATS.gbufferMaterial, RENDER_FORMATS.gbufferVelocity, RENDER_FORMATS.gbufferExtra, RENDER_FORMATS.hdr].map((format) => ({ format })),
        },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: { format: RENDER_FORMATS.depth, depthWriteEnabled: true, depthCompare: 'greater' },
      });
    });
    this.shadowPipeline = common.pipes.add((moduleOf) => {
      const module = moduleOf('vfx.canopy.shadow', SHADOW_WGSL);
      return device.createRenderPipeline({
        label: 'vfx.canopy.shadow',
        layout: device.createPipelineLayout({ label: 'vfx.canopy.shadow', bindGroupLayouts: [ctx.frameBindGroupLayout, core.shadowPassLayout, layout] }),
        vertex: { module, entryPoint: 'vs', buffers: [vertexLayout] },
        primitive: { topology: 'triangle-list', cullMode: 'none', unclippedDepth: true },
        depthStencil: { format: RENDER_FORMATS.shadow, depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 1.5 },
      });
    });
    this.lineBuffer = device.createBuffer({ label: 'vfx.canopy.lines', size: this.lineData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const lineLayout = device.createBindGroupLayout({ label: 'vfx.canopy.lines', entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } }] });
    this.lineGroup = device.createBindGroup({ label: 'vfx.canopy.lines', layout: lineLayout, entries: [{ binding: 0, resource: { buffer: this.lineBuffer } }] });
    this.linesPipeline = common.pipes.add((moduleOf) => {
      const module = moduleOf('vfx.canopy.lines', LINES_WGSL);
      return device.createRenderPipeline({
        label: 'vfx.canopy.lines',
        layout: device.createPipelineLayout({ label: 'vfx.canopy.lines', bindGroupLayouts: [ctx.frameBindGroupLayout, common.layout, lineLayout] }),
        vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint: 'fs', targets: [{ format: RENDER_FORMATS.hdr, blend: { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } } }] },
        primitive: { topology: 'triangle-strip', cullMode: 'none' },
        depthStencil: { format: RENDER_FORMATS.depth, depthWriteEnabled: false, depthCompare: 'greater-equal' },
      });
    });
  }

  rebase(rb: DomainRebase): void {
    this.field.rebase(rb);
  }

  clear(): void {
    this.field.clear();
  }

  /** Place the canopies of this frame and upload them with their lines. Returns particle emitters (cloth scraps of a canopy that failed). */
  update(frame: FrameContext, dom: DomainFrame, effectTime: number, floor: number | null): EmitterDesc[] {
    const { drawn, scraps } = this.field.update(frame, dom, effectTime, floor);
    const dt = Math.max(0, frame.snapshot.ut - frame.prevSnapshot.ut);
    for (const s of Object.values(this.styles)) s.count = 0;
    const L = this.lineData;
    let lines = 0;
    const addLine = (a: Vec3, b: Vec3, width: number, alpha: number, color: readonly number[]): void => {
      if (lines >= MAX_LINES) return;
      L.set([a.x, a.y, a.z, width, b.x, b.y, b.z, 0, color[0]!, color[1]!, color[2]!, alpha], lines * LINE_FLOATS);
      lines++;
    };
    // (The nearest first: they keep their place and their lines when there are more than there is room for.)
    drawn.sort((a, b) => v3.lenSq(a.origin) - v3.lenSq(b.origin));
    for (const p of drawn) {
      const s = this.styles[p.style];
      if (s.count >= MAX_CANOPIES) continue;
      const o = s.count * INST_FLOATS;
      const D = s.instanceData;
      const put = (at: number, v: Vec3, w: number): void => {
        D[o + at] = v.x;
        D[o + at + 1] = v.y;
        D[o + at + 2] = v.z;
        D[o + at + 3] = w;
      };
      put(0, p.origin, p.radius);
      put(4, p.X, p.inflation);
      put(8, p.Y, p.shred);
      put(12, p.Z, p.lies);
      put(16, p.prevOrigin, p.seed);
      put(20, p.prevX, p.time);
      put(24, p.prevY, p.flutter);
      put(28, p.prevZ, p.high);
      const { surface } = p;
      put(32, p.foot, p.puff);
      put(36, surface?.up ?? v3.zero(), p.heights ? 1 : 0);
      put(40, p.prevFoot, surface ? 1 : 0);
      D.set([p.before.time, p.before.inflation, p.before.flutter, p.before.high], o + 44);
      if (surface?.relief && p.heights) {
        put(48, surface.relief.i, 0);
        put(52, surface.relief.j, 0);
        D.set(p.heights, o + 56);
      } else {
        for (let i = 0; i < MAX_WAVES; i++) {
          const w = surface?.waves[i];
          put(48 + 8 * i, w?.k ?? v3.zero(), w?.phase ?? 0);
          put(52 + 8 * i, v3.new(w?.amplitude ?? 0, w ? w.phase + w.omega * dt : 0, 0), 0);
        }
      }
      s.count++;
      if (p.lineFade < 0.01) continue;

      /** A point of the lines, over the surface as the cloth is. (On land higher: between its points a line is straight, and the ground is not.) */
      const soft = CLOTH_SOFT * p.radius;
      const bumps = surface?.relief ? soft : 0;
      const clear = (at: Vec3): Vec3 => (surface ? v3.addScaled(at, surface.up, clothLift(clearance(at, surface) - bumps, soft)) : at);
      const down = surface?.up ?? v3.zero();
      // A cord of a given length between two points: straight when it is taut, else it hangs through to one side.
      const cord = (a: Vec3, b: Vec3, length: number, turn: number, width: number): void => {
        const span = v3.sub(b, a);
        const chord = v3.len(span);
        const spare = length - chord;
        const sag = Math.min(p.sag, 0.45 * length, Math.sqrt(0.375 * chord * Math.max(0, spare)));
        if (sag < 0.01) return addLine(a, b, width, p.lineFade, s.def.lineColor);
        const side = v3.normalize(v3.cross(span, down));
        const hang = v3.add(v3.scale(down, -sag * Math.cos(turn)), v3.scale(side, sag * Math.sin(turn)));
        let from = a;
        for (let k = 1; k <= CORD_PIECES; k++) {
          const u = k / CORD_PIECES;
          const to = k === CORD_PIECES ? b : clear(v3.addScaled(v3.addScaled(a, span, u), hang, 4 * u * (1 - u)));
          addLine(from, to, width, p.lineFade, s.def.lineColor);
          from = to;
        }
      };
      // One line per gore from the knot to the skirt, and the riser.
      const mouth = keptProfile(s.def, p.inflation).r[PROFILE_SAMPLES - 1]! * p.radius;
      const { gores, lineWidth } = s.def;
      for (let g = 0; g < gores; g++) {
        const th = (g / gores) * 2 * Math.PI;
        const held = v3.add(p.origin, v3.add(v3.scale(p.X, Math.cos(th) * mouth), v3.scale(p.Z, Math.sin(th) * mouth)));
        // (High up the cloth has its own shape.)
        const at = surface && p.high < p.radius ? clear(v3.add(held, clothDrag(p, surface.up, held))) : held;
        cord(p.knot, at, Math.hypot(p.suspension, mouth), 0.9 * Math.sin(g * 1.7 + 9 * p.seed) + 0.2 * (1 - p.lies) * Math.sin(effectTime * 1.3 + g * 2.3), lineWidth);
      }
      cord(p.end, p.knot, p.riser, 0.3, 3 * lineWidth);
    }
    this.lineCount = lines;
    this.canopyCount = drawn.length;
    for (const s of Object.values(this.styles)) if (s.count > 0) this.device.queue.writeBuffer(s.instanceBuffer, 0, s.instanceData, 0, s.count * INST_FLOATS);
    if (lines > 0) this.device.queue.writeBuffer(this.lineBuffer, 0, L, 0, lines * LINE_FLOATS);
    return scraps;
  }

  private drawMeshes(pass: GPURenderPassEncoder, groupIndex: number): void {
    for (const s of Object.values(this.styles)) {
      if (s.count === 0) continue;
      pass.setBindGroup(groupIndex, s.group);
      pass.setVertexBuffer(0, s.vertexBuffer);
      pass.setIndexBuffer(s.indexBuffer, 'uint32');
      pass.drawIndexed(s.indexCount, s.count);
    }
  }

  drawGBuffer(pass: GPURenderPassEncoder): void {
    if (this.canopyCount === 0) return;
    pass.setPipeline(this.gbufferPipeline.get());
    this.drawMeshes(pass, 1);
  }

  /** Canopies move: they cast only into cascades that are re-rendered every frame. */
  drawShadow(pass: GPURenderPassEncoder, cascade: ShadowCascadeView): void {
    if (this.canopyCount === 0 || !cascade.everyFrame) return;
    pass.setPipeline(this.shadowPipeline.get());
    this.drawMeshes(pass, 2);
  }

  drawLines(pass: GPURenderPassEncoder): void {
    if (this.lineCount === 0) return;
    pass.setPipeline(this.linesPipeline.get());
    pass.setBindGroup(1, this.common.bindGroup());
    pass.setBindGroup(2, this.lineGroup);
    pass.draw(4, this.lineCount);
  }

  dispose(): void {
    for (const s of Object.values(this.styles)) {
      s.vertexBuffer.destroy();
      s.indexBuffer.destroy();
      s.instanceBuffer.destroy();
    }
    this.lineBuffer.destroy();
  }
}
