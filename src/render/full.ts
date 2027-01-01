/** The full renderer's one door: the render core and every feature it draws with. What is behind it is a chunk of its own. */
import type { DefLibrary } from '@/core/contracts/defs';
import { GpuUnavailableError, type GpuHandle } from '@/core/gpu/device';
import { createRenderer, type CoreRenderer } from '@/render/core';

export { coreOf } from '@/render/core';
export { createAtmosphereFeature, type AtmosphereFeature } from '@/render/atmosphere';
export { createCockpitFeature, type CockpitFeature } from '@/render/cockpit';
export { createGiantsFeature, type GiantsFeature } from '@/render/giants';
export { createOceanFeature, type OceanFeature } from '@/render/ocean';
export { createSkyFeature, type SkyFeature } from '@/render/sky';
export { createTerrainFeature, DEFAULT_STREAMER_OPTIONS, type TerrainFeature } from '@/render/terrain';
export { createSiteFeature, createVesselVisualFeature, type SiteFeature, type VesselVisualFeature } from '@/render/vehicle';
export { createVfxFeature, type VfxFeature } from '@/render/vfx';

export async function createFullRenderer(canvas: HTMLCanvasElement, gpu: GpuHandle, defs: DefLibrary, options: Parameters<typeof createRenderer>[3]): Promise<CoreRenderer> {
  if (gpu.tier !== 'full') throw new GpuUnavailableError('This graphics card lacks what the full graphics need.');
  return createRenderer(canvas, gpu, defs, options);
}
