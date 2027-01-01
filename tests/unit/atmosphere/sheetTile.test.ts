/**
 * The tiles of the far clouds. They repeat over the whole planet, so a seam would be a straight line across an ocean; and an eye that
 * goes further away sees their smaller copies, which must be as full of clouds and still show them, or the sky changes on the way.
 */
import { describe, expect, it } from 'vitest';
import { bakeSheetTile, SHEET_TILE as SIZE } from '@/render/atmosphere/sheetTile';

const tiles = { wind: bakeSheetTile({ kind: 'wind' }), puffs: bakeSheetTile({ kind: 'puffs' }) };
const channel = (tile: Uint8Array, c: number): number[] => Array.from({ length: tile.length / 4 }, (_, i) => tile[i * 4 + c]! / 255);
const mean = (v: number[]): number => v.reduce((a, b) => a + b, 0) / v.length;
const spread = (v: number[]): number => Math.sqrt(mean(v.map((x) => x * x)) - mean(v) ** 2);

describe.each(['wind', 'puffs'] as const)('the tile of the far clouds: %s', (kind) => {
  it('repeats without a seam', () => {
    for (let c = 0; c < 4; c++) {
      const v = channel(tiles[kind][0]!, c);
      for (const at of [(x: number, y: number) => y * SIZE + x, (x: number, y: number) => x * SIZE + y]) {
        const step = (x: number): number => mean(Array.from({ length: SIZE }, (_, y) => Math.abs(v[at(x, y)]! - v[at((x + 1) % SIZE, y)]!)));
        const inside = Array.from({ length: SIZE - 1 }, (_, x) => step(x)).sort((a, b) => a - b);
        // (Shapes as wide as a third of the tile are steeper here and gentler there.)
        expect(step(SIZE - 1)).toBeLessThan((kind === 'wind' && c === 3 ? 1.7 : 1.3) * inside[SIZE >> 1]!);
      }
    }
  });

  it('holds as much cloud from further away, and still shows its larger shapes', () => {
    for (let c = 0; c < 4; c++) {
      const near = spread(channel(tiles[kind][0]!, c));
      expect(near).toBeGreaterThan(0.15);
      for (const level of [1, 2, 3, 4, 5]) expect(mean(channel(tiles[kind][level]!, c))).toBeCloseTo(0.5, 1.7);
      expect(spread(channel(tiles[kind][3]!, c)) / near).toBeGreaterThan(0.35);
    }
  });
});
