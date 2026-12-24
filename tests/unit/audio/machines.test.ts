/**
 * The machines behind every lasting sound, as an ear would judge them: rendered to samples without a browser and measured.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { peakOf, powerSpectrum, rmsOf, spectralCentroid, toDb } from '@/audio/analysis';
import { createSoundAssets } from '@/audio/assets';
import { Field, parseAudioConfig, type AudioConfig } from '@/audio/config';
import type { Channels, Sense } from '@/audio/machines';
import { levelError } from '@/audio/machines/measure';
import { renderSource } from '@/audio/machines/render';
import { makeSamples } from '@/audio/machines/samples';
import { readSource, type SoundSource } from '@/audio/machines/source';
import { retardedDelay } from '@/audio/mapping';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SoundSourceDef } from '@/core/contracts/sound';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';

const RATE = 48000;
let lib: DefLibrary;
let config: AudioConfig;
beforeAll(async () => {
  lib = await loadDefs(fsDefSource());
  config = parseAudioConfig(lib);
});
afterEach(() => void vi.unstubAllGlobals());

/** A source that no vehicle of the game carries. */
function sourceOf(def: Pick<SoundSourceDef, 'machine' | 'params'>): SoundSource {
  const whole: SoundSourceDef = { id: 'one', level: { dB: 100, at: 1, trim: 0 }, cone: 'all', body: { dB: 0, cutoff: 20000 }, ...def };
  const none = (): never => {
    throw new Error('it plays no file');
  };
  const smooth = { peak: 900, road: 2, grainHz: 2000, grain: 0, rumble: 1, squeal: 1 };
  return readSource(new Field('one.json', '', whole), 'one', { surfaces: [smooth], ground: smooth }, { loop: none, takes: none });
}

const steady = (source: SoundSource, channels: Channels, sense?: Sense, seconds = 2): Float32Array => {
  const all = { ...source.idle, ...channels };
  return renderSource(source, seconds + 0.5, () => ({ channels: all, sense })).subarray(RATE / 2);
};
const loudness = (x: Float32Array): number => toDb(rmsOf(x));

/** The strongest tone between two frequencies, Hz, to a fraction of a bin. */
function toneIn(x: Float32Array, lo: number, hi: number, n = 16384, from = 0): number {
  const power = powerSpectrum(x, from, from + n + 1, n);
  const width = RATE / n;
  let best = Math.ceil(lo / width);
  for (let k = best; k <= hi / width; k++) if (power[k]! > power[best]!) best = k;
  const [a, b, c] = [best - 1, best, best + 1].map((k) => Math.log(power[k]! + 1e-30)) as [number, number, number];
  return (best + (a - c) / (2 * (a - 2 * b + c))) * width;
}

describe('a jet', () => {
  it('flies over: its fan falls from 1,294 to 595 Hz, and it is loudest behind, just after it has passed', () => {
    const airliner = sourceOf({ machine: 'jet', params: { blades: 22, fan: 2.8, rpm1: 2550, rpm2: 11000, nozzle: 1.6, jetSpeed: 330, fanDb: 0, jetDb: 0 } });
    const speed = 130;
    const height = 120;
    const overhead = 6;
    const heard = (t: number): { delay: number; ahead: number; distance: number } => {
      const x = speed * (overhead - t);
      const { delay } = retardedDelay({ x, y: -height, z: 0 }, { x: speed, y: 0, z: 0 }, 340, 60, 0);
      // Where it was when what is heard now left it.
      const then = x + speed * delay;
      return { delay, ahead: then, distance: Math.hypot(then, height) };
    };
    const x = renderSource(airliner, 12, (t) => {
      const doppler = 1 - (heard(t + 5e-4).delay - heard(t - 5e-4).delay) / 1e-3;
      const { ahead, distance } = heard(t);
      return { channels: { n1: 0.86, n2: 0.92, thrust: 0.7, reheat: 0 }, sense: { doppler, aft: 0.5 - (0.5 * ahead) / distance } };
    });
    const n = 8192;
    expect(toneIn(x, 900, 1700, n, 2 * RATE - n / 2)).toBeCloseTo(1294, -1);
    expect(toneIn(x, 400, 800, n, 9 * RATE - n / 2)).toBeCloseTo(595, -1);
    let loudest = 0;
    let most = 0;
    for (let t = 1; t < 11.5; t += 0.1) {
      const level = rmsOf(x, Math.round((t - 0.15) * RATE), Math.round((t + 0.15) * RATE)) / heard(t).distance;
      if (level > most) [most, loudest] = [level, t];
    }
    expect(loudest).toBeGreaterThan(overhead + 0.2);
    expect(loudest).toBeLessThan(overhead + 2);
  });

  it('is some 23 dB louder at full power than idling, and gains 8 to 9 more in reheat', () => {
    const at = (n2: number, reheat: number): number => {
      const channels = { n1: (n2 - 0.28) / 0.72, n2, thrust: ((n2 - 0.6) / 0.4) ** 2.2 * 0.96 + 0.04, reheat };
      // A fighter carries both: its jet and its intake.
      const power = ['jet-turbofan', 'jet-inlet'].map((id) => {
        const source = config.sources[id]!;
        return 10 ** ((source.level.dB + loudness(steady(source, channels, { doppler: 1, aft: 0.6 }, 4))) / 10);
      });
      return 10 * Math.log10(power[0]! + power[1]!);
    };
    const [idle, full, reheat] = [at(0.64, 0), at(1, 0), at(1, 1)];
    expect(full - idle).toBeGreaterThan(18);
    expect(full - idle).toBeLessThan(28);
    expect(reheat - full).toBeGreaterThan(7.5);
    expect(reheat - full).toBeLessThan(10);
  });

  it('whines ahead and roars behind', () => {
    const airliner = sourceOf({ machine: 'jet', params: { blades: 22, fan: 2.8, rpm1: 2550, rpm2: 11000, nozzle: 1.6, jetSpeed: 330, fanDb: 0, jetDb: 0 } });
    const channels = { n1: 0.9, n2: 0.9, thrust: 0.8 };
    const [ahead, behind] = [0, 1].map((aft) => steady(airliner, channels, { doppler: 1, aft }));
    expect(loudness(behind!)).toBeGreaterThan(loudness(ahead!) + 6);
    expect(spectralCentroid(ahead!, RATE)).toBeGreaterThan(2 * spectralCentroid(behind!, RATE));
  });
});

describe('engines that turn something', () => {
  it('gives two blades at 2,700 rpm their 90 Hz, and half of it at half the speed', () => {
    const blades = sourceOf({ machine: 'rotor', params: { blades: 2, rpm: 2700, fall: 7, washHz: 900, wash: 0.2 } });
    expect(toneIn(steady(blades, { rpm: 2700, tip: 0.8 }), 30, 300)).toBeCloseTo(90, 0);
    expect(toneIn(steady(blades, { rpm: 1350, tip: 0.4 }), 30, 300)).toBeCloseTo(45, 0);
    const flatFour = sourceOf({ machine: 'piston', params: { cylinders: 4, refRpm: 2700, redline: 2700, sharp: 0.6, pipes: [[95, 2, 6], [240, 2.5, 7], [620, 2, 4]], intakeHz: 420, clatter: 0.15, propeller: [2, 7, 1] } });
    expect(toneIn(steady(flatFour, { rpm: 2700, load: 1, tip: 0.8 }), 50, 300)).toBeCloseTo(90, 0);
  });

  it('makes a propeller louder the nearer its tips come to the speed of sound', () => {
    const turboprop = config.sources['prop-turbine']!;
    const at = (tip: number): number => loudness(steady(turboprop, { rpm: 2200, load: 0.5, tip }));
    expect(at(0.8) - at(0.6)).toBeGreaterThan(4);
  });

  it('lets a piston engine pull harder with its throttle open at the same speed', () => {
    const car = config.sources['engine-petrol-6']!;
    const [coasting, pulling] = [0, 1].map((load) => steady(car, { rpm: 3000, load }));
    expect(loudness(pulling!)).toBeGreaterThan(loudness(coasting!) + 3);
  });
});

describe('tyres', () => {
  const surface = (id: string): number => Object.keys(lib.surfaces.classes).indexOf(id);
  const rolling = (id: string, speed: number, slip = 0): Float32Array => steady(config.sources['tyres-road']!, { speed, slip, surface: surface(id) }, undefined, 4);

  it('sound of what they roll over', () => {
    // Stones come singly: far above the noise between them.
    const crest = (x: Float32Array): number => toDb(peakOf(x) / rmsOf(x));
    expect(crest(rolling('gravel', 8))).toBeGreaterThan(crest(rolling('concrete', 8)) + 3);
    expect(spectralCentroid(rolling('regolith', 8), RATE)).toBeLessThan(0.7 * spectralCentroid(rolling('concrete', 8), RATE));
  });

  it('squeal when they slide on a hard road, and not on gravel', () => {
    const more = (id: string): number => loudness(rolling(id, 6, 1)) - loudness(rolling(id, 6, 0));
    expect(more('asphalt')).toBeGreaterThan(6);
    expect(more('gravel')).toBeLessThan(0.5);
  });
});

describe('every source of the game', () => {
  it('has the level its file states', () => {
    for (const source of Object.values(config.sources)) {
      // A recording is not here to be measured: its loop was made as loud as all others.
      if (source.machine !== 'loop') expect(Math.abs(levelError(source)), source.id).toBeLessThan(1);
    }
  }, 60_000);

  it('is silent when what makes it stands still', () => {
    for (const source of Object.values(config.sources)) {
      const nothing = Object.fromEntries(Object.keys(source.idle).map((name) => [name, 0]));
      expect(rmsOf(steady(source, nothing, undefined, 0.5)), source.id).toBeLessThan(1e-5);
    }
  });

  it('goes round its loops without a click', () => {
    for (const source of Object.values(config.sources)) {
      for (const node of source.patch.nodes) {
        if (node.kind !== 'loop' || node.samples.from === 'asset') continue;
        const x = makeSamples(node.samples, RATE);
        let usual = 0;
        for (let i = 1; i < x.length; i++) usual = Math.max(usual, Math.abs(x[i]! - x[i - 1]!));
        expect(Math.abs(x[0]! - x[x.length - 1]!), source.id).toBeLessThanOrEqual(usual);
      }
    }
  });

  it('is not in step with another of its kind', () => {
    const source = config.sources['tyres-road']!;
    const channels = { ...source.idle, speed: 15 };
    const [a, b] = [3, 8000].map((seed) => renderSource(source, 2, () => ({ channels }), { seed })) as [Float32Array, Float32Array];
    const both = a.map((v, i) => v + b[i]!);
    // Two in step would be 6 dB louder than one.
    expect(loudness(both) - loudness(a)).toBeLessThan(4);
  });
});

describe('sound files', () => {
  function site(missing: string[]): string[] {
    const asked: string[] = [];
    vi.stubGlobal('fetch', (url: string) => {
      asked.push(url.slice(url.lastIndexOf('/') + 1));
      return Promise.resolve(missing.some((m) => url.endsWith(`/${m}`)) ? new Response('', { status: 404 }) : new Response(new Uint8Array(8)));
    });
    return asked;
  }
  const context = { decodeAudioData: () => Promise.resolve({} as AudioBuffer) } as unknown as BaseAudioContext;

  it('of one craft are not fetched until somebody comes near it', async () => {
    const asked = site([]);
    const bank = createSoundAssets(context, config, '/audio', () => undefined);
    await bank.rest();
    const shot = config.sources['catapult']!.events['start']!;
    expect(shot.length).toBeGreaterThan(0);
    for (const id of shot) expect(asked).not.toContain(config.assets[id]!.file);
    const { here, failed, total } = bank.counts();
    expect([here, failed]).toEqual([total, 0]);
    await new Promise<void>((resolve) => bank.whenHere(shot[0]!, () => resolve()));
    expect(asked).toContain(config.assets[shot[0]!]!.file);
  });

  it('come with the steps and the switches first', async () => {
    const asked = site([]);
    await createSoundAssets(context, config, '/audio', () => undefined).rest();
    const when = asked.map((file) => Object.values(config.assets).find((a) => a.file === file)!.load);
    expect(when.indexOf('last')).toBeGreaterThan(0);
    expect(when.lastIndexOf('first')).toBeLessThan(when.indexOf('last'));
  });

  it('silence only themselves when one is gone', async () => {
    const [gone] = config.sources['catapult']!.events['start']!;
    site([config.assets[gone!]!.file]);
    const said: string[] = [];
    const bank = createSoundAssets(context, config, '/audio', (m) => said.push(m));
    const heard: string[] = [];
    for (const id of Object.keys(config.assets)) bank.whenHere(id, () => heard.push(id));
    await vi.waitFor(() => expect(heard.length + said.length).toBe(Object.keys(config.assets).length));
    expect(Object.keys(config.assets).filter((id) => !heard.includes(id))).toEqual([gone]);
    expect(said).toEqual([expect.stringContaining(`"${gone}" stays silent`)]);
  });
});
