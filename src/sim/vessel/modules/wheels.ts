/** Wheels on struts: what drives, steers and brakes over the ground, and an aircraft's gear. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const wheels: ModuleKind<'wheels'> = {
  ...flat('wheels', ({ wheels: { length } }) => {
    const zeros = (): number[] => new Array<number>(length).fill(0);
    return { type: 'wheels', travel: zeros(), travelRate: zeros(), spin: zeros(), ux: zeros(), uy: zeros(), steer: 0, crab: 0, broken: new Array<boolean>(length).fill(false) };
  }),
};
