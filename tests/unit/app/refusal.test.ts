/** What a start that failed tells the player (src/gate/refusal.ts): the words of the limit that held back what it needs, and no other's. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { refusalWords } from '@/gate/refusal';

const DAY = 'The game has sent out all it may in a day. This opens again at 00:00 UTC, in 5 h.';

/** A browser on https://page whose page asked for these, each answered with its status. */
function asked(requests: Record<string, number>): void {
  vi.stubGlobal('location', { origin: 'https://page' });
  vi.stubGlobal('performance', { getEntriesByType: () => Object.entries(requests).map(([name, responseStatus]) => ({ name, responseStatus })) });
  vi.stubGlobal('fetch', (url: string) => Promise.resolve({ status: requests[url], json: () => Promise.resolve({ error: DAY }) }));
}

afterEach(() => vi.unstubAllGlobals());

describe('why a start was turned away', () => {
  it('is the limit that refused a file of the page or the pack list', async () => {
    asked({ 'https://page/assets/main.js': 429, 'https://game/live.json': 200 });
    expect(await refusalWords()).toBe(DAY);
    asked({ 'https://page/assets/main.js': 200, 'https://game/packs.json': 429 });
    expect(await refusalWords()).toBe(DAY);
  });

  it('is not the limit of a lobby document that is asked for again and again beside it', async () => {
    asked({ 'https://page/assets/main.js': 200, 'https://game/packs.json': 200, 'https://game/live.json': 429, 'https://game/census/moon': 429 });
    expect(await refusalWords()).toBeNull();
  });
});
