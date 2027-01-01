/** A report of which nothing is known yet but the browser it is of: what a page that dies early leaves behind. */
import { plainText, type PerfReport } from '@/core/perf/report';

const LETTERS = 'abcdefghijkmnpqrstuvwxyz23456789';

export const newId = (): string => [...crypto.getRandomValues(new Uint8Array(16))].map((n) => LETTERS[n % LETTERS.length]).join('');

export function newReport(from: PerfReport['from'], o: Partial<Pick<PerfReport, 'batch' | 'run' | 'build' | 'at' | 'short'>> = {}): PerfReport {
  return {
    v: 1,
    id: newId(),
    from,
    batch: null,
    run: null,
    build: null,
    short: false,
    at: null,
    ended: null,
    took: 0,
    away: 0,
    device: { browser: plainText(navigator.userAgent, 240), vendor: '', architecture: '', description: '', webgpu: 'none', cls: '', software: false, features: [], limits: {}, screen: [Math.round(innerWidth), Math.round(innerHeight)], density: Math.round(devicePixelRatio * 100) / 100, hz: null, cores: navigator.hardwareConcurrency ?? null, memory: (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? null, touch: (navigator.maxTouchPoints ?? 0) > 0 },
    load: {},
    line: null,
    rounds: [],
    said: [],
    ...o,
  };
}
