/** The launch cloud where more than one rocket, place or eye has to do with it: what one sees from picture to picture. The card does nothing. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { FrameContext, RenderContext } from '@/core/contracts/render';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { DEG, quat, v3, type Vec3 } from '@/core/math';
import { loadVfxData, type VfxData } from '@/render/vfx';
import { BILLOW_FLOATS } from '@/render/vfx/billows';
import type { VfxCommon } from '@/render/vfx/common';
import type { PlacedCluster } from '@/render/vfx/plumes';
import { SmokeSystem } from '@/render/vfx/smoke';

interface Pad { bodyId: string; dir: Vec3; radius: number; mount: number; flat: number }
interface Craft { id: string; pad: Pad; up: number; east?: number; thrust: number }
interface Seen { x: number; y: number; z: number; r: number; gas: number }

let defs: DefLibrary;
let data: VfxData;
/** Two pads of one site, some kilometres apart. */
let first: Pad;
let second: Pad;

const eastOf = (p: Pad): Vec3 => v3.normalize(v3.cross(v3.unitZ(), p.dir));
const middleOf = (p: Pad): Vec3 => v3.scale(p.dir, p.radius);
const over = (p: Pad, east: number, up: number): Vec3 => v3.addScaled(v3.scale(p.dir, p.radius + up), eastOf(p), east);

beforeAll(async () => {
  vi.stubGlobal('GPUBufferUsage', { COPY_DST: 8, UNIFORM: 64, STORAGE: 128 });
  vi.stubGlobal('GPUTextureUsage', { TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 });
  vi.stubGlobal('GPUShaderStage', { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 });
  defs = await loadDefs(fsDefSource());
  data = loadVfxData(defs);
  for (const site of Object.values(defs.sites)) {
    const pads = padsOf(site).flatMap((pad): Pad[] => {
      const at = padLocationOf(site, pad.id);
      if (typeof at.padElevation !== 'number' || !pad.structures.some((s) => data.padSmoke.trenchModels.includes(s.model))) return [];
      return [{ bodyId: site.bodyId, dir: latLonToDir(at.latDeg * DEG, at.lonDeg * DEG), radius: defs.bodies[site.bodyId]!.radius + at.padElevation, mount: pad.mountHeight, flat: pad.flatRadius }];
    });
    const [a] = pads;
    const b = pads.find((p) => v3.dist(middleOf(p), middleOf(a!)) > 3000);
    if (a && b) [first, second] = [a, b];
  }
});
afterAll(() => { vi.unstubAllGlobals(); });

/** The cloud as the page draws it, on a card that only counts. */
class Page {
  dispatches = 0;
  private billows = new Float32Array(0);
  private readonly smoke: SmokeSystem;
  constructor(level: { billows: number; cells: number } = { billows: 448, cells: 0.6 }) {
    const texture = { createView: () => ({}), destroy: () => undefined };
    const device = {
      createBuffer: (d: GPUBufferDescriptor) => ({ ...d, destroy: () => undefined }), createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createBindGroup: () => ({}),
      queue: { writeBuffer: (b: GPUBufferDescriptor, _at: number, from: Float32Array, _start = 0, n = from.length) => { if (b.label === 'vfx.smoke.billows') this.billows = from.slice(0, n); } },
    };
    const core = { createTextureChecked: () => texture, createTarget: () => ({ size: [640, 360], version: 1, view: {} }), quality: { params: () => level } };
    const common = { core, layout: {}, pipes: { add: () => ({ get: () => ({}) }) }, bindGroup: () => ({}), noise: { domes: {} } };
    this.smoke = new SmokeSystem({ device, defs, frameBindGroupLayout: {}, perf: { gpuPass: () => undefined } } as unknown as RenderContext, common as unknown as VfxCommon, data);
  }

  /** One picture; the bodies of gas in it, and where its place is from the eye. */
  picture(dt: number, craft: readonly Craft[], eye: Vec3, bodies: readonly string[] = [first.bodyId]): { gas: Seen[]; place: Vec3 | null; told: number } {
    const view = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const frame = {
      snapshot: { bodies: bodies.map((id) => ({ id })), vessels: craft.map((c) => ({ id: c.id, bodyId: c.pad.bodyId, aero: { airDensity: 1.2 * Math.exp(-c.up / 8500), pressure: 101325 * Math.exp(-c.up / 8500) } })) },
      bodyPose: (id: string) => { if (!bodies.includes(id)) throw new Error(`unknown body ${id}`); return { centerRelCam: v3.neg(eye), qFixedToRoot: quat.identity() }; },
      sun: { dirRoot: v3.unitZ() }, view, projUnjittered: view, frameBindGroup: {},
    } as unknown as FrameContext;
    const look = { ground: { smoke: 1, dust: 1 }, light: { efficacy: 10, color: [1, 0.6, 0.3], vacuum: 1 } };
    const clusters = craft.filter((c) => c.thrust > 0).map((c) => ({
      cluster: { key: `${c.id}|e`, kind: 'engine', vesselId: c.id, look, thrust: c.thrust, massFlow: c.thrust / 2900, merged: null, nozzles: [{ exitRadius: 4, shape: { coreLength: 40 } }] },
      originRelCam: v3.sub(over(c.pad, c.east ?? 0, c.up), eye), axisX: v3.neg(c.pad.dir),
    })) as unknown as PlacedCluster[];
    const place = this.smoke.update(frame, clusters, dt);
    const pass = { setBindGroup: () => undefined, setPipeline: () => undefined, dispatchWorkgroups: () => { this.dispatches++; }, end: () => undefined };
    this.smoke.compute(frame, { beginComputePass: () => pass } as unknown as GPUCommandEncoder);
    const gas: Seen[] = [];
    for (let i = 0; i < this.smoke.count; i++) {
      const o = i * BILLOW_FLOATS;
      // (The bodies: the billows on them have their gas.)
      if (this.billows[o + 10]! >= 1) gas.push({ x: this.billows[o]!, y: this.billows[o + 1]!, z: this.billows[o + 2]!, r: this.billows[o + 3]!, gas: this.billows[o + 8]! + this.billows[o + 9]! });
    }
    return { gas, place, told: this.smoke.hint?.luminance ?? 0 };
  }
}

/** (Half as many as on a screen: what is left of a leap in one of them is half as much there.) */
const FPS = 30;
/** A heavy rocket `t` seconds after its engines light: three in the clamps, then up at 3 m/s^2, leaning over as it goes; it burns for 160 s. */
const rocket = (id: string, pad: Pad, t: number): Craft => {
  const s = Math.max(0, t - 3);
  return { id, pad, up: pad.mount + 1.5 * s * s, east: 0.004 * s ** 3, thrust: t > 0 && t < 160 ? 37.6e6 * (1 - Math.exp(-t / 1.2)) : 0 };
};
/** Share of what is behind the thickest of it that the cloud hides. */
const hides = (gas: readonly Seen[]): number => Math.max(0, ...gas.map((b) => 1 - Math.exp(-1.3 * b.r * b.gas)));
const width = (gas: readonly Seen[]): number => { const s = gas.filter((b) => b.gas * b.r > 0.4); return Math.max(...s.map((b) => b.z + b.r)) - Math.min(...s.map((b) => b.z - b.r)); };
/** Which pad the cloud is at. */
const at = (place: Vec3, eye: Vec3): Pad | undefined => [first, second].find((p) => v3.dist(v3.add(place, eye), middleOf(p)) < 5);

describe('two rockets from two pads', () => {
  it.each([[70, 20], [170, 20], [20, 70]])('do not make the cloud flash for one who comes %i and %i s after they were lit: it comes once, and stays', (a, b) => {
    const page = new Page();
    const eye = over(first, 400, 60);
    let shown = 0;
    let comes = 0;
    let largest = 0;
    for (let n = 0; n < 12 * FPS; n++) {
      const t = n / FPS;
      const now = hides(page.picture(n ? 1 / FPS : 0, [rocket('a', first, a + t), rocket('b', second, b + t)], eye).gas);
      if (now > 0.02 && shown <= 0.02) comes++;
      largest = Math.max(largest, Math.abs(now - shown));
      shown = now;
    }
    expect(comes).toBe(1);
    expect(shown).toBeGreaterThan(0.3);
    expect(largest).toBeLessThan(0.15);
  });

  it('let the first cloud thin out before the second has its place, and one who goes back finds the first again', () => {
    const page = new Page();
    const [here, there] = [over(first, 400, 60), over(second, 400, 60)];
    let shown = 0;
    let largest = 0;
    const places: (Pad | undefined)[] = [];
    for (let n = 0; n <= 75 * FPS; n++) {
      const t = n / FPS;
      const eye = t < 25 || t > 55 ? here : there;
      const { gas, place } = page.picture(1 / FPS, [rocket('a', first, t), rocket('b', second, t - 25)], eye);
      const now = hides(gas);
      largest = Math.max(largest, Math.abs(now - shown));
      shown = now;
      if (place && at(place, eye) !== places.at(-1)) places.push(at(place, eye));
      if (n === 50 * FPS) expect(shown).toBeGreaterThan(0.9);
    }
    expect(places).toEqual([first, second, first]);
    expect(shown).toBeGreaterThan(0.5);
    expect(largest).toBeLessThan(0.15);
  });
});

describe('everybody sees the same cloud', () => {
  /** The cloud at `end`, for one who comes at `from` or does not look between two times. */
  const seen = (end: number, from = 0, asleep: readonly [number, number] = [0, 0]): Seen[] => {
    const page = new Page();
    const eye = over(first, 400, 60);
    let last = from;
    let gas: Seen[] = [];
    for (let n = from * FPS; n <= end * FPS; n++) {
      const t = n / FPS;
      if (t > asleep[0] && t < asleep[1]) continue;
      gas = page.picture(t - last, [rocket('a', first, t)], eye).gas;
      last = t;
    }
    return gas;
  };

  it.each([[24, [3, 20]], [40, [8, 36]]] as const)('%i s after ignition, also one whose page slept meanwhile', (end, asleep) => {
    const ratio = width(seen(end, 0, asleep)) / width(seen(end));
    expect(ratio).toBeGreaterThan(0.85);
    expect(ratio).toBeLessThan(1.15);
  });

  it('and it is still there for one who looked away for three seconds', () => {
    const page = new Page();
    const eye = over(first, 400, 60);
    let before = 0;
    for (let n = 0; n <= 12 * FPS; n++) before = hides(page.picture(n ? 1 / FPS : 0, [rocket('a', first, n / FPS)], eye).gas);
    expect(before).toBeGreaterThan(0.9);
    expect(hides(page.picture(3, [rocket('a', first, 15)], eye).gas)).toBeGreaterThan(0.9 * before);
    expect(hides(page.picture(1 / FPS, [rocket('a', first, 15 + 1 / FPS)], eye).gas)).toBeGreaterThan(0.9 * before);
  });

  it('a minute and a half after ignition also one who has just come, whose rocket is far away to the side', () => {
    const ratio = width(seen(95, 90)) / width(seen(95));
    expect(ratio).toBeGreaterThan(0.8);
    expect(ratio).toBeLessThan(1.25);
  });
});

it('a craft that comes down beside a pad raises a cloud where it stands', () => {
  const page = new Page();
  const eye = over(first, 700, 60);
  const east = first.flat + 300;
  let last: ReturnType<Page['picture']> | null = null;
  for (let n = 0; n < 6 * FPS; n++) last = page.picture(1 / FPS, [{ id: 'lander', pad: first, up: Math.max(4, 60 - 12 * (n / FPS)), east, thrust: 8e5 }], eye);
  expect(last!.gas.length).toBeGreaterThan(5);
  expect(v3.dist(v3.add(last!.place!, eye), over(first, east, 0))).toBeLessThan(30);
});

it('a paused game costs the card nothing for its cloud, and another quality is seen all the same', () => {
  const level = { billows: 448, cells: 0.6 };
  const page = new Page(level);
  const eye = over(first, 400, 60);
  for (let n = 0; n < 6 * FPS; n++) page.picture(1 / FPS, [rocket('a', first, n / FPS)], eye);
  page.dispatches = 0;
  for (let n = 0; n < 10; n++) page.picture(0, [rocket('a', first, 6)], eye);
  expect(page.dispatches).toBe(0);
  Object.assign(level, { billows: 256, cells: 0.5 });
  page.picture(0, [rocket('a', first, 6)], eye);
  expect(page.dispatches).toBeGreaterThan(0);
});

it('by night the first gas about the flame does not darken the picture: the meter is told no more of it than of the cloud it becomes', () => {
  const page = new Page();
  const eye = over(first, 400, 60);
  const told: number[] = [];
  for (let n = 1; n <= 6 * FPS; n++) told.push(page.picture(1 / FPS, [rocket('a', first, n / FPS)], eye).told);
  expect(told.at(-1)).toBeGreaterThan(0);
  expect(Math.max(...told) / told.at(-1)!).toBeLessThan(4);
});

it('a scene whose body is gone has no cloud', () => {
  const page = new Page();
  const eye = over(first, 400, 60);
  for (let n = 0; n < 5 * FPS; n++) page.picture(1 / FPS, [rocket('a', first, n / FPS)], eye);
  expect(page.picture(1 / FPS, [], eye, []).gas).toHaveLength(0);
});
