/**
 * How many CSS pixels a point of the glass is. The menu lays its page out for a desk and has a phone show it smaller, a flight
 * lays it out at the glass's own size: what a finger must hit is as large in both.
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

export function panelSize(page: { innerWidth: number; innerHeight: number; screen?: { width: number; height: number } }, byHand: boolean): PanelSize {
  const { innerWidth: width, innerHeight: height, screen } = page;
  let point = Math.max(1, Math.min(width / DESK.width, height / DESK.height));
  // (A phone may give its screen's sizes as it is held upright, however it is held.)
  if (byHand && screen) point = Math.max(1, width / (width > height ? Math.max(screen.width, screen.height) : Math.min(screen.width, screen.height)));
  return { point, form: width / point < PHONE.across || height / point < PHONE.down ? 'phone' : 'desk' };
}
