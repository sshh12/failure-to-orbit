/** What this browser and this device say of themselves, as a report of the performance test holds it: what they are, never whose. */
import { plainText, type PerfDevice } from '@/core/perf/report';
import type { GpuHandle } from '@/core/gpu/device';

/** Limits that decide what a picture may be made of. */
const TOLD = ['maxTextureDimension2D', 'maxTextureArrayLayers', 'maxBindGroups', 'maxBufferSize', 'maxUniformBufferBindingSize', 'maxStorageBuffersPerShaderStage', 'maxStorageBuffersInVertexStage', 'maxSampledTexturesPerShaderStage', 'maxColorAttachments', 'maxColorAttachmentBytesPerSample', 'maxInterStageShaderVariables', 'maxComputeInvocationsPerWorkgroup'] as const;

export function deviceOf(gpu: GpuHandle, kind: { cls: string; software: boolean; hz: number | null }): PerfDevice {
  const limits = (gpu.device.limits ?? {}) as unknown as Record<string, unknown>;
  const features = [...(gpu.device.features ?? [])].map((f) => plainText(f, 64)).sort();
  const { vendor, architecture, description } = gpu.report;
  return {
    browser: plainText(navigator.userAgent, 240),
    vendor: plainText(vendor, 64),
    architecture: plainText(architecture, 64),
    description: plainText(description, 160),
    webgpu: gpu.tier === 'full' || features.includes('core-features-and-limits') ? 'core' : 'compatibility',
    cls: kind.cls,
    software: kind.software,
    features: features.slice(0, 64),
    limits: Object.fromEntries(TOLD.flatMap((name) => (typeof limits[name] === 'number' ? [[name, limits[name]]] : []))),
    screen: [Math.round(innerWidth), Math.round(innerHeight)],
    density: Math.round(devicePixelRatio * 100) / 100,
    hz: kind.hz,
    cores: navigator.hardwareConcurrency ?? null,
    memory: (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? null,
    touch: navigator.maxTouchPoints > 0,
  };
}
