/**
 * A game server with nobody on it sleeps, and is some seconds in waking: it does that while the page loads, asked before
 * anything else runs. Where it is stands in the page (the shell writes the endpoint document into it, deploy/roles/shell.ts);
 * a page without the document asks later (src/app/deliveryAhead.ts). Nobody waits for the answer.
 */
export function wakeServer(): void {
  const element = document.getElementById('fto-endpoints');
  if (!element) return;
  try {
    const api: unknown = JSON.parse(element.textContent || '').api[0];
    if (typeof api === 'string') fetch(new URL('/wake', new URL(api, location.href)).href).catch(() => undefined);
  } catch (e) {
    // (A document that is none: the page says so where it needs it.)
  }
}
