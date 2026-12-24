import { describe, expect, it } from 'vitest';
import { argsOf, PIECES } from '@/render/vehicle/kit';

const read = (piece: string, args: Record<string, unknown>) => {
  const errors: string[] = [];
  return { args: argsOf(PIECES.get(piece)!, args, 'things/cart/look.json, piece 3', errors), errors };
};

describe('the pieces a look is made of', () => {
  it('take what a look says and fill in what it leaves out', () => {
    expect(read('wheel', { radius: 0.4, width: 0.2 })).toEqual({ args: { radius: 0.4, width: 0.2, tread: 'road' }, errors: [] });
    expect(read('loft', { sections: [[-2, 0.7, 0.5, 1, 12], [2, 0.6, 0.5, 1.1, 9]], smooth: 0 }).errors).toEqual([]);
  });

  it('name the file, the piece and the argument that is wrong', () => {
    const { errors } = read('wheel', { radius: 0, widht: 0.2, tread: 'silk' });
    expect(errors).toHaveLength(4);
    for (const e of errors) expect(e).toContain('things/cart/look.json, piece 3');
    expect(errors.join('\n')).toMatch(/no argument "widht"[^]*"radius"[^]*over 0[^]*"width"[^]*missing[^]*"tread"[^]*road, mud/);
    expect(read('tube', { path: [[0, 0], [1, 1]], radius: 0.1 }).errors[0]).toContain('3 numbers');
  });
});
