/**
 * What the worker makes of a cloud noise volume: a threshold on an equalised channel leaves exactly its share of the
 * volume, the other channels keep their values, and the levels are handed over, not copied.
 */
import { describe, expect, it } from 'vitest';
import { finishNoiseVolume, noiseTransfer, type NoiseVolume } from '@/render/atmosphere/noiseVolume';
import { f16ToF32, f32ToF16 } from '@/render/core/util/gpu';

const f16 = new Float32Array(65536);
for (let i = 0; i < 65536; i++) f16[i] = f16ToF32(i);

/** A volume as the GPU pass hands it back: size^3 texels of four half floats in [0, 1], not uniformly distributed. */
function generated(size: number, seed: number): Uint16Array<ArrayBuffer> {
  const raw = new Uint16Array(size ** 3 * 4);
  let s = seed >>> 0;
  const next = (): number => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  for (let i = 0; i < raw.length; i++) raw[i] = f32ToF16(next() ** (1 + (i & 3)));
  return raw;
}

describe('a cloud noise volume finished in the worker', () => {
  for (const [name, size, equalised] of [['every channel equalised', 32, 4], ['none equalised', 16, 0]] as const) {
    it(`${name}: thresholds leave their share, and the levels cross without a copy`, () => {
      const raw = generated(size, 7 + size);
      const before = Float32Array.from(raw, (h) => f16[h]!);
      // The request crosses with the volume transferred; the answer with its levels transferred.
      const request = structuredClone({ raw, size, equalised, f16 }, { transfer: [raw.buffer] });
      expect(raw.byteLength, 'the volume left the page').toBe(0);
      const made = finishNoiseVolume(request);
      const transfer = noiseTransfer(made);
      const crossed: NoiseVolume = structuredClone(made, { transfer });
      expect(transfer.map((b) => b.byteLength), "the levels left the worker").toEqual(transfer.map(() => 0));
      expect(crossed.levels.length).toBe(Math.log2(size) + 1);
      expect(crossed.levels.map((l) => l.length)).toEqual(crossed.levels.map((_, i) => (size >> i) ** 3 * 4));
      for (let c = 0; c < 4; c++) {
        const values = crossed.levels[0]!.filter((_, i) => (i & 3) === c);
        if (c < equalised) for (const cover of [0.1, 0.3, 0.8]) expect(values.filter((v) => v > (1 - cover) * 255).length / values.length, `cover ${cover}`).toBeCloseTo(cover, 2);
        else expect(values.every((v, i) => Math.abs(v / 255 - before[4 * i + c]!) < 0.0021), `channel ${c}`).toBe(true);
      }
      expect(crossed.fade[0]).toBe(0);
      expect(crossed.fade[crossed.fade.length - 1]).toBe(1);
    });
  }
});
