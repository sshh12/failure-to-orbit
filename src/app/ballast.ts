/**
 * THE GPU BALLAST FLAG (`&ballast=<iterations>`, settings.ts): a slower graphics card, simulated. A march of
 * `iterations` steps over every pixel of the INTERNAL resolution in a pass of its own, in `preTransparent`, into
 * a target of its own: its cost follows the pixel count as the frame's own screen-space work does, so the
 * calibration counts it as fixed cost and must choose a lower profile that still holds the frame rate.
 *
 * It draws nothing a player sees and exists only on a page that asks for it; `window.__ballast` sets the
 * iterations while the page runs (a spec sizes the load on the machine it runs on).
 */
import type { FrameContext, RenderContext, RenderFeature } from '@/core/contracts/render';
import { coreOf, type ManagedTarget, type Tracked } from '@/render/core';

const BALLAST_PASS = 'bench-slow-gpu.march';

export interface GpuBallast {
  feature: RenderFeature;
  /** The name its pass is timed under. */
  readonly pass: string;
  setIterations(n: number): void;
  iterations(): number;
}

export function createGpuBallast(initial: number): GpuBallast {
  let iterations = Math.max(0, Math.round(initial));
  let ctx: RenderContext;
  let pipeline: Tracked<GPURenderPipeline>;
  let uniform: GPUBuffer;
  let group: GPUBindGroup;
  let target: ManagedTarget;
  return {
    setIterations(n) {
      iterations = Math.max(0, Math.round(n));
    },
    iterations: () => iterations,
    pass: BALLAST_PASS,
    feature: {
      id: 'bench-slow-gpu',
      init(c) {
        ctx = c;
        uniform = c.device.createBuffer({ label: 'bench-slow-gpu', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        const layout = c.device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }] });
        group = c.device.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer: uniform } }] });
        target = coreOf(c).createTarget('bench-slow-gpu', 'r8unorm', 1);
        pipeline = coreOf(c).fullscreenPipeline({
          label: BALLAST_PASS,
          layouts: [layout],
          fragment: /* wgsl */ `struct SlowU { v: vec4f }
            @group(1) @binding(0) var<uniform> slow: SlowU;
            @fragment fn fs(in: FullscreenOut) -> @location(0) vec4f {
              var a = vec3f(in.uv, 0.5);
              for (var i = 0; i < i32(slow.v.x); i++) { a = fract(sin(a.yzx * 12.9898 + a.zxy * 78.233 + f32(i)) * 43758.5453); }
              return vec4f(a.x, 0.0, 0.0, 1.0);
            }`,
          targets: [{ format: 'r8unorm' }],
        });
        return coreOf(c).shaders.warm([pipeline]);
      },
      prepare() {
        ctx.device.queue.writeBuffer(uniform, 0, new Float32Array([iterations, 0, 0, 0]));
      },
      preTransparent(frame: FrameContext, encoder: GPUCommandEncoder) {
        if (iterations <= 0) return;
        const pass = encoder.beginRenderPass({
          label: BALLAST_PASS,
          colorAttachments: [{ view: target.view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
          timestampWrites: ctx.perf.gpuPass(BALLAST_PASS) as GPURenderPassTimestampWrites | undefined,
        });
        pass.setPipeline(pipeline.get());
        pass.setBindGroup(0, frame.frameBindGroup);
        pass.setBindGroup(1, group);
        pass.draw(3);
        pass.end();
      },
    },
  };
}
