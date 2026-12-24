/** Wheels on struts: what drives, steers and brakes over the ground, and an aircraft's gear. */
import { fast, inner, type KindOf } from './kind';

export const wheels: KindOf<'wheels'> = {
  type: 'wheels',
  create: ({ wheels: { length } }) => {
    const zeros = (): number[] => new Array<number>(length).fill(0);
    return { type: 'wheels', travel: zeros(), travelRate: zeros(), spin: zeros(), ux: zeros(), uy: zeros(), steer: 0, crab: 0, broken: new Array<boolean>(length).fill(false) };
  },
  fields: () => [
    fast('travel', 'f32', { length: -1, quantum: 1e-3, save: true }),
    inner('travelRate', 'f32', { length: -1 }),
    fast('spin', 'f32', { length: -1, quantum: 0.05 }),
    inner('ux', 'f32', { length: -1 }),
    inner('uy', 'f32', { length: -1 }),
    fast('steer', 'f32', { quantum: 1e-3, save: true }),
    fast('crab', 'f32', { quantum: 1e-3, save: true }),
    fast('broken', 'bool', { length: -1, save: true }),
  ],
};
