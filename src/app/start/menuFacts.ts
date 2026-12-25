/** The menu's file of ships and places (src/shell/facts.ts), at the address the page names. Part of the entry chunk: it imports nothing at run time. */
import type { MenuFacts } from '../../shell/facts';

/** The `name` of the meta element that holds its address. */
export const MENU_FACTS_META = 'fto-menu-facts';

export async function menuFactsOfPage(doc: Pick<Document, 'querySelector'> = document, get: typeof fetch = fetch): Promise<MenuFacts> {
  const url = doc.querySelector(`meta[name="${MENU_FACTS_META}"]`)?.getAttribute('content');
  if (!url) throw new Error('This page names no list of ships and places.');
  const res = await get(url);
  if (!res.ok) throw new Error(`The list of ships and places did not load (${res.status}).`);
  return (await res.json()) as MenuFacts;
}
