/**
 * The sounds of the game as they arrive (src/audio/assets.ts): each when it is first wanted, the others when the page has
 * time for them, and one that is missing silences itself alone.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSoundAssets } from '@/audio/assets';
import type { AudioConfig } from '@/audio/config';

const config = { assets: { wind: { file: 'wind.webm' }, engine: { file: 'engine.webm' }, clank: { file: 'clank.webm' } } } as unknown as AudioConfig;
const context = { decodeAudioData: (bytes: ArrayBuffer) => Promise.resolve({ duration: bytes.byteLength } as AudioBuffer) } as unknown as BaseAudioContext;

afterEach(() => void vi.unstubAllGlobals());

function site(missing: string[] = []): string[] {
  const asked: string[] = [];
  vi.stubGlobal('fetch', (url: string) => {
    asked.push(url);
    return Promise.resolve(missing.some((m) => url.includes(m)) ? new Response('', { status: 404 }) : new Response(new Uint8Array(8)));
  });
  return asked;
}

describe('the sounds as they arrive', () => {
  it('fetches a sound once, when it is first wanted, and plays it as soon as it is in', async () => {
    const asked = site();
    const bank = createSoundAssets(context, config, '/audio/', () => undefined);
    expect(asked).toEqual([]);
    const played = await new Promise<AudioBuffer>((resolve) => bank.whenHere('engine', resolve));
    expect(bank.get('engine')).toBe(played);
    await bank.rest();
    expect(asked).toEqual(['/audio/engine.webm', '/audio/wind.webm', '/audio/clank.webm']);
  });

  it('leaves every other sound playing when one is missing, and says which', async () => {
    site(['engine']);
    const said: string[] = [];
    const bank = createSoundAssets(context, config, '/audio', (m) => said.push(m));
    const heard: string[] = [];
    bank.whenHere('engine', () => heard.push('engine'));
    bank.whenHere('wind', () => heard.push('wind'));
    await bank.rest();
    expect(heard).toEqual(['wind']);
    expect(bank.get('clank')).toBeDefined();
    expect(bank.get('engine')).toBeUndefined();
    expect(said).toEqual([expect.stringContaining('"engine" stays silent')]);
    expect(bank.counts()).toEqual({ here: 2, failed: 1, total: 3 });
  });
});
