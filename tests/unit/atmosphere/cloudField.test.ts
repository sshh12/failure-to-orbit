import { describe, expect, it } from 'vitest';
import type { Vec3 } from '@/core/math';
import type { FrameContext, RenderContext } from '@/core/contracts/render';
import type { CoreApi, PipelineSet } from '@/render/core';
import { CloudField, type CloudFieldViews } from '@/render/atmosphere/cloudField';
import { resolveCloudParams } from '@/render/atmosphere/params';
import { ATMOSPHERE_QUALITY } from '@/render/atmosphere/quality';
import { FIELD_PLUMES, FIELD_REACH, FIELD_RINGS, FIELD_WEATHER_RINGS } from '@/render/atmosphere/shaders/cloudField';

Object.assign(globalThis, {
  GPUShaderStage: { FRAGMENT: 2, COMPUTE: 4 },
  GPUBufferUsage: { COPY_DST: 8, UNIFORM: 64, STORAGE: 128 },
  GPUTextureUsage: { TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
});

const R = 6.371e6;
const params = resolveCloudParams({ coverageMap: 'c', bottomAltitude: 1000, topAltitude: 12000, params: {} }).params;
const over = (lat: number, lon: number, altitude: number, radius = R): Vec3 => {
  const r = radius + altitude;
  return { x: r * Math.cos(lat) * Math.cos(lon), y: r * Math.cos(lat) * Math.sin(lon), z: r * Math.sin(lat) };
};
const mod = (x: number, m: number): number => ((x % m) + m) % m;

/** The rings of the lowest level of quality, which have the least room to spare. */
const { ringSize, ringTexelM, rings } = ATMOSPHERE_QUALITY.settings.find((s) => s.id === 'clouds')!.levels[0]!.params as { ringSize: number; ringTexelM: number; rings: number };

/** What was drawn at once: of which ring, where that stood, in which plane and from which map. */
interface Drawn { ring: number; x: number; y: number; plane: string; map: number }

/** The cache on a device that draws nothing and remembers of every texel in which draw it was written. */
class Sky {
  private readonly size = ringSize;
  private readonly kept = rings;
  private readonly draws: Drawn[] = [{ ring: -1, x: 0, y: 0, plane: '', map: 0 }];
  private uniform = new Float32Array(0);
  private rows = new Float32Array(0);
  private readonly texels = Array.from({ length: this.kept }, () => new Uint32Array(this.size * this.size));
  private readonly weatherDrawn: Drawn[] = [];
  private readonly field: CloudField;

  constructor(private readonly radius = R) {
    const made = (d: object): object => ({ ...d, destroy: () => undefined, createView: (v: object) => v });
    const make = (d: object): object => d;
    const device = {
      createBuffer: made, createBindGroupLayout: make, createPipelineLayout: make, createBindGroup: make, createComputePipeline: make, createRenderPipeline: make,
      queue: { writeBuffer: (to: { label?: string }, _at: number, data: Float32Array) => {
        if (to.label === 'sky.cloudField') this.uniform = data.slice();
        if (to.label === 'sky.cloudField.rows') this.rows = data.slice();
      } },
    };
    const pipes = { add: (build: (module: () => object) => object) => ({ get: () => build(() => ({})) }) };
    this.field = new CloudField({ device, frameBindGroupLayout: {}, perf: { gpuPass: () => undefined } } as unknown as RenderContext, { createTextureChecked: made } as unknown as CoreApi, 'sky', pipes as unknown as PipelineSet);
    this.field.configure(this.size, ringTexelM, this.kept, 1);
  }

  /** The place that a texel at `at` of a ring round `centre` stands for. */
  private placeOf(at: number, centre: number): number {
    return centre - this.size / 2 + mod(at - centre + this.size / 2, this.size);
  }
  plane(): string {
    return [...this.uniform.slice(0, 3), ...this.uniform.slice(8, 11)].join();
  }
  /** The same of a ring of the weather. */
  private weather(i: number): number[] {
    return [...this.uniform.slice(4 * (11 + FIELD_RINGS + i), 4 * (12 + FIELD_RINGS + i))];
  }
  /** Centre (texels), texel (m) and reach (m) of a ring. */
  private ring(i: number): number[] {
    return [...this.uniform.slice(4 * (11 + i), 4 * (12 + i))];
  }

  frame(eye: Vec3, map = 1): void {
    this.field.place(eye, this.radius, params, 0);
    const beginRenderPass = (d: { label: string; colorAttachments: [{ view: { baseArrayLayer: number } }] }): object => {
      const i = Number(/\d+$/.exec(d.label)![0]);
      const [cx, cy] = this.ring(i) as [number, number];
      const layer = this.texels[d.colorAttachments[0].view.baseArrayLayer]!;
      const id = this.draws.push({ ring: i, x: cx, y: cy, plane: this.plane(), map }) - 1;
      let rect = [0, 0, 0, 0] as [number, number, number, number];
      return {
        setPipeline: () => undefined, setBindGroup: () => undefined, end: () => undefined,
        setScissorRect: (...r: [number, number, number, number]) => void (rect = r),
        draw: () => {
          for (let y = rect[1]; y < rect[1] + rect[3]; y++) layer.fill(id, y * this.size + rect[0], y * this.size + rect[0] + rect[2]);
        },
      };
    };
    const beginComputePass = (): object => {
      let own = { label: '', ring: 0 };
      return {
        setPipeline: () => undefined, end: () => undefined,
        setBindGroup: (at: number, g: { layout?: { label: string }; entries?: { binding: number; resource: { offset?: number } }[] }) => {
          if (at === 2) own = { label: g.layout!.label, ring: g.entries!.find((e) => e.binding === 1)!.resource.offset! / 256 };
        },
        dispatchWorkgroups: () => {
          if (own.label !== 'sky.cloudField.weather') return;
          const [x, y] = this.weather(own.ring) as [number, number];
          this.weatherDrawn[own.ring] = { ring: own.ring, x, y, plane: this.plane(), map };
        },
      };
    };
    this.field.render({} as FrameContext, { beginRenderPass, beginComputePass } as unknown as GPUCommandEncoder, { version: map } as CloudFieldViews);
  }

  /** The cells of the lattice that clouds are placed in round the eye: which one, and its corner (m, as a point of the sphere). */
  cells(): Map<string, Vec3> {
    const u = this.uniform;
    const lat0 = Math.atan2(u[12]!, u[13]!);
    const lon0 = Math.atan2(-u[0]!, u[1]!);
    const cells = new Map<string, Vec3>();
    const sizes = FIELD_PLUMES.length;
    const at = 11 + FIELD_RINGS + FIELD_WEATHER_RINGS;
    for (let k = 0; k < sizes; k++) {
      const [south, height, table, number] = u.slice(4 * (at + sizes + k), 4 * (at + sizes + 1 + k));
      for (let j = 0; j < u[4 * (at + k) + 1]!; j++) {
        const [round, first, west, width, , count] = this.rows.slice(8 * (table! + j), 8 * (table! + j) + 6);
        for (let c = 0; c < count!; c++) cells.set(`${k} ${number! + j} ${(first! + c) % round!}`, over(lat0 + south! + j * height!, lon0 + west! + c * width!, 0, this.radius));
      }
    }
    return cells;
  }

  /** How many places within the reach of the rings in use were looked up, and how many of them show another place, plane or map. */
  look(map = 1): { places: number; wrong: number } {
    const first = Math.floor(this.uniform[27]!);
    const count = this.uniform[29]!;
    const eye = [this.uniform[3]! * this.uniform[19]!, this.uniform[7]! * this.uniform[19]!] as const;
    const plane = this.plane();
    let places = 0;
    let wrong = 0;
    for (let i = first; i < count; i++) {
      const [, , texel, reach] = this.ring(i) as [number, number, number, number];
      for (let k = 0; k < 800; k++) {
        const r = reach * Math.sqrt(Math.min((k + 0.5) / 400, 1));   // (all over the disc, and along its rim)
        const x = Math.floor((eye[0] + r * Math.cos(2.4 * k)) / texel - 0.5) + (k & 1);
        const y = Math.floor((eye[1] + r * Math.sin(2.4 * k)) / texel - 0.5) + ((k >> 1) & 1);
        places++;
        const [px, py] = [mod(x, this.size), mod(y, this.size)];
        const d = this.draws[this.texels[i % this.kept]![py * this.size + px]!]!;
        if (d.ring !== i || d.map !== map || d.plane !== plane || this.placeOf(px, d.x) !== x || this.placeOf(py, d.y) !== y) wrong++;
      }
    }
    // (A ring of the weather is drawn whole: it holds what is read as long as its centre has not moved by more than its margin.)
    const margin = (0.5 - FIELD_REACH) * this.uniform[30]! - 1;
    for (let i = 0; i < FIELD_WEATHER_RINGS && count > 0; i++) {
      const [x, y] = this.weather(i) as [number, number];
      const d = this.weatherDrawn[i];
      places++;
      if (!d || d.map !== map || d.plane !== plane || Math.max(Math.abs(d.x - x), Math.abs(d.y - y)) > margin) wrong++;
    }
    return { places, wrong };
  }
}

describe('the clouds round the eye', () => {
  it('are those of the place it is at: in flight, after a cut, on the way to orbit and back, over a pole', () => {
    const sky = new Sky();
    const flights: [string, number, (k: number) => Vec3][] = [
      ['a jet', 200, (k) => over(0.4, 1 + (k * 5) / R, 1500)],
      ['a cut to another place', 3, () => over(-0.9, 4, 300)],
      ['a rocket', 400, (k) => over(-0.9, 4 + (k * k * 0.2) / R, 300 + k * k)],
      ['and down', 400, (k) => over(-0.88, 4, 160300 - k * 400)],
      ['along under an orbit, in few pictures a second', 300, (k) => over(0, 1 + (k * 325) / R, 60000)],
      ['the pole', 200, (k) => over(Math.PI / 2 - Math.abs(k - 100) / R - 1e-9, k < 100 ? 1 : 1 + Math.PI, 2000)],
      ['a third of the way round in steps', 60, (k) => over(0.2, 0.03 * k, 9000)],
    ];
    for (const [name, frames, eye] of flights) {
      for (let k = 0; k < frames; k++) {
        sky.frame(eye(k));
        const { places, wrong } = sky.look();
        expect(places, `${name}, frame ${k}`).toBeGreaterThan(0);
        expect(wrong, `${name}, frame ${k}`).toBe(0);
      }
    }
  });
  it('are those of the finer map from the frame on in which it arrives', () => {
    const sky = new Sky();
    for (let k = 0; k < 5; k++) sky.frame(over(0.4, 1, 1500), 1);
    sky.frame(over(0.4, 1, 1500), 2);
    expect(sky.look(2).wrong).toBe(0);
  });
  it('are not drawn one by one from very far away, and are there again in the frame of a cut to the ground', () => {
    const sky = new Sky();
    sky.frame(over(0.4, 1, 1500));
    for (let k = 0; k < 3; k++) sky.frame(over(0.4, 1, 2e7));
    expect(sky.look().places).toBe(0);
    sky.frame(over(0.4, 1, 1500));
    expect(sky.look()).toMatchObject({ wrong: 0 });
    expect(sky.look().places).toBeGreaterThan(0);
  });
  it('look the same down to the last wisp to two players a few kilometres apart, and after a cut there and back', () => {
    const [one, other] = [new Sky(), new Sky()];
    one.frame(over(0.4031, 1.0007, 1500));
    other.frame(over(0.4035, 1.0001, 900));
    const seen = one.plane();
    expect(other.plane()).toBe(seen);
    one.frame(over(-0.9, 4, 300));
    expect(one.plane()).not.toBe(seen);
    one.frame(over(0.4031, 1.0007, 1500));
    expect(one.plane()).toBe(seen);
  });
  it('stand where they stand, whoever looks: on both sides of the date line and of a pole, from another anchor, on a small body', () => {
    const far = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
    const small = 3e5;
    const pairs: [string, number, Vec3[], Vec3[]][] = [
      ['the date line', R, [over(0.4, Math.PI - 1e-5, 1500)], [over(0.4, 1e-5 - Math.PI, 1500)]],
      ['longitude zero', R, [over(-0.7, -1e-5, 1500)], [over(-0.7, 1e-5, 1500)]],
      ['a pole', R, [over(Math.PI / 2 - 2e-5, 1, 1500)], [over(Math.PI / 2 - 2e-5, 1 + Math.PI, 1500)]],
      ['another anchor', R, [over(0.4, 1, 1500)], [over(0.43, 1, 1500), over(0.4, 1, 1500)]],
      ['a small body', small, [over(1.2, 3.14, 800, small)], [over(1.21, -3.14, 800, small)]],
    ];
    for (const [name, radius, one, other] of pairs) {
      const [a, b] = [one, other].map((eyes) => {
        const sky = new Sky(radius);
        for (const eye of eyes) sky.frame(eye);
        return sky.cells();
      }) as [Map<string, Vec3>, Map<string, Vec3>];
      expect(new Set([...a.keys()].map((cell) => cell.split(' ')[0])).size, `${name}: sizes of clouds`).toBe(FIELD_PLUMES.length);
      const near = [...a].filter(([, at]) => far(at, one.at(-1)!) < 2600 && far(at, other.at(-1)!) < 2600);
      expect(near.length, name).toBeGreaterThan(20);
      for (const [cell, at] of near) {
        const same = b.get(cell);
        expect(same, `${name}: ${cell}`).toBeDefined();
        expect(far(same!, at), `${name}: ${cell}`).toBeLessThan(radius * 3e-7);
      }
    }
  });
});
