/** How loud a source is at full, on its louder side: what `level` in its file speaks of. */
import { rmsOf, toDb } from '../analysis';
import { renderSource, type LoopSamples } from './render';
import { OUTPUT_AT_FULL, type SoundSource } from './source';

/** Long enough for the slowest gusts of a source to even out, s; the first of them is left out, for its filters to settle. */
const SECONDS = 12;
const SETTLE = 0.5;

/** dB over what a source at full must put out; 0 = its `trim` is right. */
export function levelError(source: SoundSource, sampleRate = 48000, files?: LoopSamples): number {
  const side = (aft: number): number => {
    const x = renderSource(source, SECONDS, () => ({ channels: source.full, sense: { doppler: 1, aft } }), { sampleRate, files });
    return rmsOf(x, Math.round(SETTLE * sampleRate));
  };
  return toDb((source.machine === 'jet' ? Math.max(side(0), side(1)) : side(1)) / OUTPUT_AT_FULL);
}
