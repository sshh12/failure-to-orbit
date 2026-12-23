/** What this browser and this device say of themselves, and the two ways to hold a device to less than it has. */
import type { GpuHandle } from '@/core/gpu/device';
import type { Who } from './report';

export interface Held {
  /** False: no colour target with more than ten bits, as on a device that cannot draw into one. */
  hdr: boolean;
  /** WebGPU's compatibility mode, whatever the device could do. */
  compat: boolean;
}

/** Limits that decide what a picture may be made of. */
const TOLD = ['maxTextureDimension2D', 'maxTextureArrayLayers', 'maxBindGroups', 'maxBufferSize', 'maxUniformBufferBindingSize', 'maxStorageBuffersPerShaderStage', 'maxStorageBuffersInVertexStage', 'maxSampledTexturesPerShaderStage', 'maxColorAttachments', 'maxColorAttachmentBytesPerSample', 'maxInterStageShaderVariables', 'maxComputeInvocationsPerWorkgroup'] as const;

/** From here on the page's requests for a device are held to `held`; answers which WebGPU the last adapter was asked for with. */
export function holdDevice(gpu: GPU, held: Held): () => 'core' | 'compatibility' {
  let level: 'core' | 'compatibility' = 'core';
  const ask = gpu.requestAdapter.bind(gpu);
  gpu.requestAdapter = async (options) => {
    const asked = { ...options, ...(held.compat ? { featureLevel: 'compatibility' } : {}) } as GPURequestAdapterOptions & { featureLevel?: string };
    const adapter = await ask(asked);
    if (!adapter) return null;
    level = asked.featureLevel === 'compatibility' ? 'compatibility' : 'core';
    if (held.hdr) return adapter;
    const open = adapter.requestDevice.bind(adapter);
    adapter.requestDevice = (d) => open({ ...d, requiredFeatures: [...(d?.requiredFeatures ?? [])].filter((f) => f !== 'rg11b10ufloat-renderable') });
    return adapter;
  };
  return () => level;
}

export function whoIs(gpu: GpuHandle | null, why: string | null, level: 'core' | 'compatibility', edges: Element): Who {
  const limits = gpu?.adapter.limits as unknown as Record<string, number> | undefined;
  const pad = getComputedStyle(edges);
  const inset = (side: string): number => Math.round(parseFloat(pad.getPropertyValue(`padding-${side}`)) || 0);
  return {
    browser: navigator.userAgent.slice(0, 200),
    vendor: gpu?.report.vendor ?? '',
    architecture: gpu?.report.architecture ?? '',
    webgpu: gpu ? level : null,
    why,
    features: gpu ? [...gpu.adapter.features].sort() : [],
    limits: Object.fromEntries(TOLD.flatMap((name) => (limits?.[name] === undefined ? [] : [[name, limits[name]]]))),
    screen: [Math.round(innerWidth), Math.round(innerHeight)],
    density: devicePixelRatio,
    insets: [inset('top'), inset('right'), inset('bottom'), inset('left')],
    cores: navigator.hardwareConcurrency ?? null,
    memory: (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? null,
    touch: navigator.maxTouchPoints > 0,
    beat: null,
    awake: 'wakeLock' in navigator,
  };
}
