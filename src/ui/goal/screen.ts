/** Where the sheet stands: beside the flight on a desk, from below on a phone held upright, over one half of it held across. */
export type GoalForm = 'desk' | 'tall' | 'wide';

/** Smaller than this in points, it is a phone. */
const PHONE = { across: 640, down: 500 };

export function goalForm({ innerWidth: width, innerHeight: height }: Window): GoalForm {
  return width < PHONE.across && height > width ? 'tall' : height < PHONE.down && width > height ? 'wide' : 'desk';
}
