/**
 * A page that opened from this device's own store (src/sw/keeper.ts marks it), because the network was away or slow. It has
 * its menu and nothing behind it: the game is loaded when the page's server answers.
 */

/** How often the server is tried, ms. */
const TRY_MS = 5000;

export const openedFromStore = (doc: Document = document): boolean => doc.documentElement.dataset['kept'] !== undefined;

/** Resolves when the page's own server answers: tried now, every few seconds, and at once when the browser is on a network again or the page is looked at again. */
export function serverAnswers(get: typeof fetch = window.fetch.bind(window), page: Window = window): Promise<void> {
  return new Promise((resolve) => {
    let asking = false;
    const ask = async (): Promise<void> => {
      if (asking || page.document.hidden) return;
      asking = true;
      const answered = await get('/version.json', { cache: 'no-store', signal: AbortSignal.timeout(TRY_MS) }).then(
        (res) => res.ok,
        () => false,
      );
      asking = false;
      if (!answered) return;
      page.clearInterval(timer);
      page.removeEventListener('online', now);
      page.document.removeEventListener('visibilitychange', now);
      resolve();
    };
    const now = (): void => void ask();
    const timer = page.setInterval(now, TRY_MS);
    page.addEventListener('online', now);
    page.document.addEventListener('visibilitychange', now);
    now();
  });
}
