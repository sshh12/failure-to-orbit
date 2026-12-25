/** How large the page is to whoever holds it: the sheet's form, and the CSS pixels of a point of the glass. */
export type GoalForm = 'desk' | 'tall' | 'wide';

/** Smaller than this in points, it is a phone. */
const PHONE = { across: 640, down: 500 };

export interface GoalScreen {
  form: GoalForm;
  /** CSS pixels of the page in one point of the glass: over 1 where a page made for a desk is drawn small on a phone. */
  point: number;
}

export function goalScreen(page: Window): GoalScreen {
  // (Drawn at its own size the page has a scale of 1, and a player who zooms in makes nothing smaller.)
  const point = 1 / Math.min(1, page.visualViewport?.scale || 1);
  const [width, height] = [page.innerWidth / point, page.innerHeight / point];
  return { point, form: width < PHONE.across && height > width ? 'tall' : height < PHONE.down && width > height ? 'wide' : 'desk' };
}
