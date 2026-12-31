/** Where the sheet stands: beside the flight on a desk, from below on a phone held upright, over one half of it held across. */
export type GoalForm = 'desk' | 'tall' | 'wide';

/** Smaller than this in points, it is a phone. Under fingers the head of the glass has to be free beside the sheet. */
const PHONE = { across: 640, held: 728, down: 500 };

export function goalForm({ innerWidth: width, innerHeight: height }: Pick<Window, 'innerWidth' | 'innerHeight'>, held: boolean): GoalForm {
  return width < (held ? PHONE.held : PHONE.across) && height > width ? 'tall' : height < PHONE.down && width > height ? 'wide' : 'desk';
}
