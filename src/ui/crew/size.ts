/**
 * How many CSS pixels a point of the panel is: under fingers one, for they are as large on every glass; on a desk more in a
 * larger window.
 */
export type PanelForm = 'desk' | 'phone';

export interface PanelSize {
  point: number;
  form: PanelForm;
}

/** The desk's window the sizes were chosen in; a larger one shows them larger, a smaller one never smaller. */
const DESK = { width: 1280, height: 720 };
/** Smaller than this in points, it is a phone. */
const PHONE = { across: 640, down: 500 };

export function panelSize(page: { innerWidth: number; innerHeight: number }, byHand: boolean): PanelSize {
  const { innerWidth: width, innerHeight: height } = page;
  const point = byHand ? 1 : Math.max(1, Math.min(width / DESK.width, height / DESK.height));
  return { point, form: width / point < PHONE.across || height / point < PHONE.down ? 'phone' : 'desk' };
}
