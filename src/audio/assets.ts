/**
 * The sound assets of audio/assets.json: each is fetched from `assetsUrl` and decoded when it is first wanted, or
 * with the others by `rest()`, all but those that belong to something the player may never come near (`load: 'near'`).
 * A sound that cannot be had is reported once and stays silent; the others play.
 */
import type { AudioConfig } from './config';

/** What the graph plays from. */
export interface AssetBank {
  /** The decoded sound; undefined while it is not here (it is asked for by this call) or when it cannot be had. */
  get(id: string): AudioBuffer | undefined;
  /** Calls `use` with the sound: at once when it is here, else when it comes, never when it cannot be had. */
  whenHere(id: string, use: (buffer: AudioBuffer) => void): void;
}

export interface SoundAssets extends AssetBank {
  /** Everything the page fetches by itself and nobody asked for yet, a few at a time. Resolves when each is here or has failed. */
  rest(): Promise<void>;
  /** Of what the page fetches by itself: sounds that are here, sounds that will not come, and all of them. */
  counts(): { here: number; failed: number; total: number };
}

const AT_ONCE = 4;

export function createSoundAssets(ctx: BaseAudioContext, config: AudioConfig, assetsUrl: string, onFailure: (message: string) => void): SoundAssets {
  const base = assetsUrl.replace(/\/+$/, '');
  const here = new Map<string, AudioBuffer>();
  const asked = new Map<string, Promise<void>>();
  const waiting = new Map<string, ((buffer: AudioBuffer) => void)[]>();
  const failed = new Set<string>();
  const order = (id: string): number => (config.assets[id]!.load === 'first' ? 0 : 1);
  const ofItself = Object.keys(config.assets)
    .filter((id) => config.assets[id]!.load !== 'near')
    .sort((a, b) => order(a) - order(b));

  const load = async (id: string): Promise<void> => {
    const url = `${base}/${config.assets[id]!.file}`;
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buffer = await ctx.decodeAudioData(await res.arrayBuffer());
      here.set(id, buffer);
      for (const use of waiting.get(id) ?? []) use(buffer);
      waiting.delete(id);
    } catch (e) {
      failed.add(id);
      waiting.delete(id);
      onFailure(`the sound "${id}" stays silent: ${url}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const ask = (id: string): Promise<void> => {
    let p = asked.get(id);
    if (!p) asked.set(id, (p = load(id)));
    return p;
  };

  return {
    get(id) {
      const buffer = here.get(id);
      if (!buffer) void ask(id);
      return buffer;
    },
    whenHere(id, use) {
      const buffer = here.get(id);
      if (buffer) return use(buffer);
      waiting.set(id, [...(waiting.get(id) ?? []), use]);
      void ask(id);
    },
    async rest() {
      const ids = ofItself[Symbol.iterator]();
      await Promise.all(
        Array.from({ length: AT_ONCE }, async () => {
          for (const id of ids) await ask(id);
        }),
      );
    },
    counts: () => ({ here: ofItself.filter((id) => here.has(id)).length, failed: ofItself.filter((id) => failed.has(id)).length, total: ofItself.length }),
  };
}
