/**
 * A page that fingers work is laid out at the glass's own size, out to its edges, and two quick taps do not enlarge it:
 * fingers are as large as they are, on every screen.
 */
const TRUE_SIZE = 'width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=1, viewport-fit=cover';

export function fitSmallScreen(page: Window): void {
  const meta = page.document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (meta && page.matchMedia('(pointer: coarse)').matches) meta.content = TRUE_SIZE;
}
