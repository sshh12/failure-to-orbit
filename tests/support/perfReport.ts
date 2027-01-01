/** A report of the performance test as a page sends one: of device number `k`, with what a test wants to be otherwise. */
import { emptyScene, spread, stepsOf, type PerfReport, type SceneReport } from '@/core/perf/report';

export function sceneReport(id: string, ms: number, more: Partial<SceneReport> = {}): SceneReport {
  const times = Array.from({ length: 300 }, (_, i) => ms * (i % 20 === 0 ? 1.5 : 1));
  return { ...emptyScene(id), loaded: 1.2, seconds: 5, frames: times.length, frame: spread(times), steps: stepsOf(times), cpu: { all: [4, 6], render: [2, 3] }, gpu: { by: 'timestamps', all: [ms / 2, ms * 0.6], passes: { 'core.gbuffer': ms / 4 } }, memory: { ground: 40 }, draws: 200, triangles: 400_000, canvas: [1920, 1080], drawn: [1600, 900], quality: { megapixels: 1.5 }, ...more };
}

export function perfReport(k: number, more: Partial<PerfReport> = {}): PerfReport {
  return {
    v: 1,
    id: `report${String(k).padStart(8, '0')}`,
    from: 'game',
    batch: null,
    run: null,
    build: 'build-1',
    short: false,
    at: null,
    ended: 'whole',
    took: 120,
    away: 0,
    device: { browser: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36', vendor: 'intel', architecture: 'gen-12lp', description: '', webgpu: 'core', cls: 'desk-lite', software: false, features: ['timestamp-query'], limits: { maxTextureDimension2D: 8192 }, screen: [1920, 1080], density: 1, hz: 60, cores: 8, memory: 8, touch: false },
    load: { picture: 4200 },
    line: 50,
    rounds: [{ renderer: 'lite', setting: 'automatic', own: true, scenes: [sceneReport('menu', 16.7), sceneReport('pad', 33)], again: sceneReport('menu', 18) }],
    said: [],
    ...more,
  };
}
