/**
 * WHY A START WAS TURNED AWAY. The server's limits answer 429 with `{ error }`, a sentence for the player, but a script
 * that did not load says only that it did not. The browser's list of what the page asked for says which request was
 * turned away; asked for again it gives the sentence. Null: none was, or the server says no more. ONLY WHAT A START NEEDS
 * COUNTS, the page's own files and the pack list: a lobby document may be refused all day beside a start that fails of
 * something else.
 */
export async function refusalWords(): Promise<string | null> {
  const needed = (url: URL): boolean => url.origin === location.origin || url.pathname === '/packs.json';
  const turnedAway = (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).filter((e) => e.responseStatus === 429 && needed(new URL(e.name))).pop();
  if (!turnedAway) return null;
  try {
    const answer = await fetch(turnedAway.name, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    const said: unknown = answer.status === 429 ? ((await answer.json()) as { error?: unknown }).error : null;
    return typeof said === 'string' ? said : null;
  } catch {
    return null;
  }
}
